const tables = { accounts: 'cloud_accounts', rules: 'cloud_rules', instances: 'cloud_instances', events: 'cloud_events' };
const instanceTerminal = "'deleted','failed','missing'";
const pooledPhases = "'ready','verifying','allocated','waiting_release'";
const monitoredPhases = "'ready','verifying','allocated','waiting_release','in_service'";
const visibleEvent = "coalesce(json_extract(body,'$.cleared'),0)=0";
const retainedEvent = `(coalesce(json_extract(body,'$.notification'),'')='pending'
  OR (phase='creating' AND created>=?) OR (created>=? AND coalesce(json_extract(body,'$.dedupe'),'')<>''))`;

export function createCloudStore(db) {
  const statements = new Map();
  function sql(query) {
    if (!statements.has(query)) statements.set(query, db.prepare(query));
    return statements.get(query);
  }
  for (const table of Object.values(tables)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${table} (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, account_id TEXT NOT NULL,
        rule_id TEXT NOT NULL, phase TEXT NOT NULL, due INTEGER NOT NULL, created INTEGER NOT NULL,
        search TEXT NOT NULL, body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${table}_account ON ${table}(account_id);
      CREATE INDEX IF NOT EXISTS ${table}_rule ON ${table}(rule_id);
      CREATE INDEX IF NOT EXISTS ${table}_due ON ${table}(phase,due);
      CREATE INDEX IF NOT EXISTS ${table}_time ON ${table}(created DESC);
    `);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS cloud_events_notification ON cloud_events(due)
      WHERE json_extract(body,'$.notification')='pending';
    CREATE INDEX IF NOT EXISTS cloud_events_daily ON cloud_events(rule_id,phase,created);
    CREATE INDEX IF NOT EXISTS cloud_events_dedupe ON cloud_events(account_id,rule_id,phase,json_extract(body,'$.dedupe'),created)
      WHERE json_extract(body,'$.dedupe') <> '';
    CREATE INDEX IF NOT EXISTS cloud_instances_account_work ON cloud_instances(account_id,due);
    CREATE INDEX IF NOT EXISTS cloud_instances_check ON cloud_instances(json_extract(body,'$.check.id'))
      WHERE phase='verifying' AND json_extract(body,'$.check.id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS cloud_instances_target_ip ON cloud_instances(json_extract(body,'$.lastPooledAddress'))
      WHERE phase IN (${pooledPhases});
    CREATE INDEX IF NOT EXISTS cloud_instances_verified_ip ON cloud_instances(json_extract(body,'$.verifiedAddress'))
      WHERE phase IN (${monitoredPhases});
    CREATE INDEX IF NOT EXISTS cloud_accounts_health_due ON cloud_accounts(due)
      WHERE json_extract(body,'$.enabled')=1;
  `);
  const decode = row => row && JSON.parse(row.body);
  function save(kind, item) {
    const table = tables[kind];
    sql(`INSERT INTO ${table} VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT (id) DO UPDATE SET provider=excluded.provider,account_id=excluded.account_id,rule_id=excluded.rule_id,
      phase=excluded.phase,due=excluded.due,search=excluded.search,body=excluded.body`).run(
      item.id, item.provider || '', item.accountId || '', item.ruleId || '', item.phase || '',
      item.due || 0, item.created || Date.now(), [
        item.name, item.provider, item.remoteId, item.region, item.message, item.accountName, item.ruleName,
        ...(item.addresses || [])
      ].filter(Boolean).join(' ').toLowerCase(), JSON.stringify(item)
    );
    return item;
  }
  function filterRows(filters) {
    const where = [], args = [];
    for (const [column, value] of Object.entries({ account_id: filters.accountId, rule_id: filters.ruleId, provider: filters.provider })) {
      if (value) { where.push(column + '=?'); args.push(value); }
    }
    if (filters.phases?.length) { where.push(`phase IN (${filters.phases.map(() => '?').join(',')})`); args.push(...filters.phases); }
    if (filters.exclude?.length) { where.push(`phase NOT IN (${filters.exclude.map(() => '?').join(',')})`); args.push(...filters.exclude); }
    if (filters.region) { where.push("json_extract(body,'$.region')=?"); args.push(filters.region); }
    if (Number.isFinite(filters.due)) { where.push('due<=?'); args.push(filters.due); }
    if (filters.search) { where.push('instr(search, ?) > 0'); args.push(String(filters.search).trim().slice(0, 150).toLowerCase()); }
    return { where, args };
  }
  function list(kind, filters = {}, paginate = false) {
    const table = tables[kind];
    const { where, args } = filterRows(filters);
    if (kind === 'events' && !filters.includeCleared) where.push(visibleEvent);
    const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
    if (!paginate) {
      return sql(`SELECT body FROM ${table}${clause} ORDER BY ${filters.due !== undefined ? 'due, created' : 'created DESC'} LIMIT ?`).all(...args, filters.limit || 10000).map(decode);
    }
    const total = sql(`SELECT count(*) AS n FROM ${table}${clause}`).get(...args).n;
    const pages = Math.max(1, Math.ceil(total / 40));
    const page = Math.min(pages, Math.max(1, Math.trunc(Number(filters.page)) || 1));
    return { items: sql(`SELECT body FROM ${table}${clause} ORDER BY created DESC,rowid DESC LIMIT 40 OFFSET ?`).all(...args, (page - 1) * 40).map(decode), total, page, pages };
  }
  return {
    save, list,
    get: (kind, id) => decode(sql(`SELECT body FROM ${tables[kind]} WHERE id=?`).get(id)),
    delete: (kind, id) => sql(`DELETE FROM ${tables[kind]} WHERE id=?`).run(id),
    accountInstanceAssets: id => sql(`SELECT id, json_extract(body,'$.assetId') AS assetId,
      json_extract(body,'$.lastPooledAddress') AS lastPooledAddress FROM cloud_instances WHERE account_id=?`).all(id),
    deleteAccountInstances: id => sql('DELETE FROM cloud_instances WHERE account_id=?').run(id).changes,
    transaction: fn => db.transaction(fn)(),
    prune: (cutoff, countFrom, dedupeFrom) => sql(`DELETE FROM cloud_events
      WHERE (created<? OR NOT (${visibleEvent})) AND NOT ${retainedEvent}`).run(cutoff, countFrom, dedupeFrom),
    clearEvents(filters, countFrom, dedupeFrom) {
      const { where, args } = filterRows(filters);
      where.push(visibleEvent);
      const scope = where.join(' AND ');
      return db.transaction(() => {
        const removed = sql(`DELETE FROM cloud_events WHERE ${scope} AND NOT ${retainedEvent}`).run(...args, countFrom, dedupeFrom);
        const hidden = sql(`UPDATE cloud_events SET body=json_set(body,'$.cleared',1) WHERE ${scope}`).run(...args);
        return removed.changes + hidden.changes;
      })();
    },
    hasRecentEvent: (accountId, ruleId, phase, key, after) => Boolean(sql(`SELECT 1 FROM cloud_events
      WHERE account_id=? AND rule_id=? AND phase=? AND json_extract(body,'$.dedupe')=?
      AND json_extract(body,'$.dedupe')<>'' AND created>? LIMIT 1`).get(accountId, ruleId, phase, key, after)),
    notifications: now => sql("SELECT body FROM cloud_events WHERE json_extract(body,'$.notification')='pending' AND due<=? ORDER BY due LIMIT 10").all(now).map(decode),
    accountCounts: id => sql(`SELECT count(*) AS total,
      count(*) FILTER (WHERE json_extract(body,'$.managed')=1) AS managed FROM cloud_instances
      WHERE account_id=? AND phase NOT IN (${instanceTerminal})`).get(id),
    accountRegions: (id, recent) => sql(`SELECT json_extract(body,'$.region') AS region, max(created) AS lastUsed,
      count(*) FILTER (WHERE phase NOT IN (${instanceTerminal},'deleting','unhealthy')
        AND coalesce(json_extract(body,'$.operation.kind'),'') <> 'delete'
        AND (json_extract(body,'$.status') IN ('running','provisioning')
          OR phase IN ('creating','provisioning','awaiting_verification','initializing','verifying','rotating')
          OR (phase='uncertain' AND json_extract(body,'$.submitted')=1 AND json_extract(body,'$.verifiedAt') IS NULL))) AS total
      FROM cloud_instances WHERE account_id=? AND (created>=? OR phase NOT IN (${instanceTerminal})) GROUP BY region`).all(id, recent),
    accountChoices: () => sql(`SELECT id,provider,json_extract(body,'$.name') AS name,
      json_extract(body,'$.enabled') AS enabled, json_extract(body,'$.proxyId') AS proxyId FROM cloud_accounts ORDER BY created DESC`).all(),
    ruleChoices: () => sql(`SELECT id,json_extract(body,'$.name') AS name,
      json_extract(body,'$.family') AS family FROM cloud_rules ORDER BY created DESC LIMIT 10000`).all(),
    ruleInstances: id => sql(`SELECT id, phase, account_id AS accountId, json_extract(body,'$.status') AS status,
      json_extract(body,'$.managed') AS managed, json_extract(body,'$.observationOnly') AS observationOnly,
      json_extract(body,'$.verifiedAddress') AS verifiedAddress,
      json_extract(body,'$.syncedAdoption') AS syncedAdoption,
      json_extract(body,'$.poolId') AS poolId, json_extract(body,'$.assetId') AS assetId,
      json_extract(body,'$.initStarted') AS initStarted, json_extract(body,'$.initialized') AS initialized,
      json_extract(body,'$.initializationBlocked') AS initializationBlocked,
      json_extract(body,'$.message') AS message,
      json_extract(body,'$.lastPooledAddress') AS lastPooledAddress, json_extract(body,'$.monitoring') AS monitoring,
      json_extract(body,'$.operation.kind') AS operationKind,
      json_extract(body,'$.operation.automatic') AS automaticOperation,
      (json_extract(body,'$.operation.kind')='delete'
        AND (json_extract(body,'$.operation.cancelingCreation')=1
          OR (coalesce(json_extract(body,'$.remoteId'),'')='' AND json_extract(body,'$.submitted')=1))) AS cancelingCreation,
      json_extract(body,'$.monthlyPrice') AS monthlyPrice FROM cloud_instances
      WHERE rule_id=? AND phase NOT IN (${instanceTerminal})`).all(id),
    syncedCandidates: accountIds => accountIds.length ? sql(`SELECT body FROM cloud_instances
      WHERE account_id IN (${accountIds.map(() => '?').join(',')}) AND rule_id='' AND phase='running'
      AND coalesce(json_extract(body,'$.held'),0)=0 AND json_extract(body,'$.operation') IS NULL
      AND coalesce(json_extract(body,'$.cloudOperation'),'')='' ORDER BY account_id,created,rowid`).all(...accountIds).map(decode) : [],
    unsubmittedCreations: ruleId => sql(`SELECT body FROM cloud_instances WHERE rule_id=? AND phase='creating'
      AND coalesce(json_extract(body,'$.submitted'),0)=0 AND json_extract(body,'$.createCleanup') IS NULL
      ORDER BY created DESC,rowid DESC`).all(ruleId).map(decode),
    trafficAlertRules: after => sql(`SELECT body FROM cloud_rules WHERE id>? AND phase='online'
      AND json_extract(body,'$.bundleId')<>'' AND json_extract(body,'$.trafficAlertPercent')>0 ORDER BY id LIMIT 1`).all(after).map(decode),
    trafficInstances: ruleId => sql(`SELECT body FROM cloud_instances WHERE rule_id=? AND provider='tencent'
      AND phase IN ('ready','in_service','verifying','allocated') AND json_extract(body,'$.status')='running'`).all(ruleId).map(decode),
    watchedAccount: (now, busy) => {
      const excluded = busy.length ? `AND account.id NOT IN (${busy.map(() => '?').join(',')})` : '';
      return decode(sql(`SELECT account.body FROM cloud_accounts AS account
        WHERE json_extract(account.body,'$.enabled')=1 AND account.due<=? ${excluded}
        AND account.phase NOT IN ('bad_credentials','permission','billing','restricted')
        AND (account.phase IN ('limited','error','proxy_error','api_unavailable','clock_error') OR json_array_length(account.body,'$.botIds')>0 OR EXISTS (
          SELECT 1 FROM cloud_rules AS rule, json_each(rule.body,'$.profiles') AS profile
          WHERE rule.phase='online' AND json_extract(profile.value,'$.accountId')=account.id
        )) ORDER BY account.due LIMIT 1`).get(now, ...busy));
    },
    regions: () => sql("SELECT DISTINCT json_extract(body,'$.region') AS id FROM cloud_instances WHERE json_extract(body,'$.region')<>'' ORDER BY id").all().map(row => ({ id: row.id, name: row.id })),
    ownedAddress: (address, except) => Boolean(sql(`SELECT 1 FROM cloud_instances
      WHERE id<>? AND phase IN (${pooledPhases}) AND json_extract(body,'$.lastPooledAddress')=?
      AND coalesce(json_extract(body,'$.assetId'),'')<>'' LIMIT 1`).get(except, address)),
    checkedInstances: address => sql(`SELECT body FROM cloud_instances
      WHERE phase IN (${pooledPhases}) AND json_extract(body,'$.lastPooledAddress')=?
      UNION SELECT body FROM cloud_instances
      WHERE phase IN (${monitoredPhases}) AND json_extract(body,'$.verifiedAddress')=?`).all(address, address).map(decode),
    checks: (probeId, now) => sql(`SELECT json_extract(body,'$.check') AS body FROM cloud_instances
      WHERE phase='verifying' AND json_extract(body,'$.check.deadline')>?
      AND EXISTS (SELECT 1 FROM json_each(body,'$.check.probeIds') WHERE value=?)
      ORDER BY due LIMIT 500`).all(now, probeId).map(decode),
    check: id => decode(sql(`SELECT body FROM cloud_instances WHERE phase='verifying'
      AND json_extract(body,'$.check.id') IS NOT NULL AND json_extract(body,'$.check.id')=?`).get(id)),
    dueJobs: (phases, now, busy, limit) => {
      const excluded = busy.length ? `AND account_id NOT IN (${busy.map(() => '?').join(',')})` : '';
      const working = alias => `${alias}.phase IN (${phases.map(() => '?').join(',')},'uncertain','unknown')
        AND (${alias}.phase NOT IN ('uncertain','unknown')
          OR (${alias}.phase='uncertain' AND json_extract(${alias}.body,'$.operation.kind')='delete')
          OR (
          json_extract(${alias}.body,'$.operation') IS NULL AND json_extract(${alias}.body,'$.createCleanup') IS NULL
          AND (json_extract(${alias}.body,'$.pollCreation')=1 OR coalesce(json_extract(${alias}.body,'$.cloudOperation'),'')<>''
            OR (coalesce(json_extract(${alias}.body,'$.remoteId'),'')='' AND (json_extract(${alias}.body,'$.submitted')=1
              OR (${alias}.phase='unknown' AND json_extract(${alias}.body,'$.held')=1
                AND json_extract(${alias}.body,'$.managed')=0 AND json_type(${alias}.body,'$.spec')='object')))
          )
        ))`;
      const query = `SELECT body FROM cloud_instances AS item
        WHERE ${working('item')} AND due<=? ${excluded}
        AND NOT EXISTS (SELECT 1 FROM cloud_accounts WHERE id=item.account_id AND phase IN ('limited','proxy_error','api_unavailable','billing','clock_error','restricted'))
        AND NOT EXISTS (
          SELECT 1 FROM cloud_instances AS earlier WHERE earlier.account_id=item.account_id
            AND ${working('earlier')}
            AND (earlier.due<item.due OR (earlier.due=item.due AND earlier.rowid<item.rowid))
        ) ORDER BY due, rowid LIMIT ?`;
      return sql(query).all(...phases, now, ...busy, ...phases, limit).map(decode);
    },
    countCreated: (ruleId, after) => sql('SELECT count(*) AS n FROM cloud_events WHERE rule_id=? AND phase=? AND created>=?').get(ruleId, 'creating', after).n
  };
}
