import net from 'node:net';
import { generateKeyPair, randomBytes, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { CLOUD_INSTANCE_ACTIONS, CLOUD_NETWORK, CLOUD_PROVIDERS, DEFAULT_CLOUD_CHECK_INTERVAL, DEFAULT_LINODE_RULE_TARGET, MAX_CLOUD_RULE_ACCOUNTS, MAX_CLOUD_RULE_REGIONS,
  MAX_CLOUD_RULE_TARGET, MAX_CLOUD_RULE_PARALLEL, cloudPrimaryRegionCount, cloudProfileWithDefaults,
  cloudInstanceActionReason, cloudRepairAction } from '../../shared/cloud-providers.js';
import { availableIpAddresses, lookupIpUsage, IP_USAGE_KEYS } from '../ip-usage-lookup.js';
import { orderedRecords } from '../../shared/orchestration-order.js';
import { HISTORY_RETENTION_DAYS } from '../history.js';
import { CloudError, createCloudProvider } from './providers.js';
import { createCloudStore } from './store.js';
import { accountCredentials, fail, integer, listIds, normalizeCloudSpec, required, safeSpec, tencentPeriod, text } from './config.js';
import { applyCloudReport, canonicalCloudIp, cloudPingSucceeded, cloudProbeConfig, cloudProbeTarget, cloudTargetFailure,
  indexCloudCheckTargets, matchesCloudTargetFailure, newCloudCheck, selectedCloudProbes, sharedCloudTargetCheck } from './probes.js';

const SECOND = 1000, MINUTE = 60 * SECOND, DAY = 24 * 60 * MINUTE;
const EVENT_DEDUPE_WINDOW = 20 * MINUTE;
const VERIFICATION_RETRY_DELAY = MINUTE;
const CREATION_LOOKUP_INTERVAL = 30 * SECOND;
const creationConfirmAt = vm => (vm.submittedAt || vm.created)
  + (['azure', 'tencent'].includes(vm.provider) ? 10 : 5) * MINUTE;
const CREATION_RECHECK_INTERVAL = 5 * MINUTE;
const PROVISIONING_TIMEOUT = 12 * MINUTE;
const TENCENT_DELETE_RECHECK = 2 * MINUTE;
const DELETE_RECEIPT_RECHECK = 2 * MINUTE;
const API_FAILURE_WINDOW = 2 * MINUTE;
const WORK = ['creating', 'provisioning', 'awaiting_verification', 'initializing', 'verifying', 'ready', 'in_service', 'waiting_release', 'deleting', 'rotating', 'operating'];
const PENDING = new Set(['creating', 'provisioning', 'awaiting_verification', 'initializing', 'verifying', 'rotating', 'uncertain']);
const UNCONFIRMED_CREATION_PHASES = ['creating', 'uncertain', 'unknown'];
const POOLED_SYNC_PHASES = new Set(['ready', 'verifying', 'allocated', 'in_service', 'stopped']);
const WAITING_FOR_RULE = '实例已运行，等待补机规则恢复后验收';
const TERMINAL = ['deleted', 'failed', 'missing'];
// A candidate is reserved while failover is still reversible. DNS stabilization
// starts after the write and continues to use actual probe evidence.
const RESERVING_INCIDENT = new Set(['allocating', 'automating', 'dns_updating', 'verifying', 'rolling_back']);
function failoverCandidates(state) {
  const addresses = new Set(), active = new Set();
  for (const incident of state.incidents || []) {
    if (!RESERVING_INCIDENT.has(incident.status)) continue;
    active.add(incident.id);
    for (const address of incident.allocatedIps || []) addresses.add(canonicalCloudIp(address));
  }
  if (active.size && state.ipLeases?.length) {
    const ids = new Set(state.ipLeases.filter(lease => active.has(lease.incidentId)
      && ['locked', 'active'].includes(lease.status)).map(lease => lease.assetId));
    if (ids.size) for (const asset of state.ipAssets) if (ids.has(asset.id)) addresses.add(canonicalCloudIp(asset.address));
  }
  addresses.delete('');
  return addresses;
}

// A short automation can start and finish between cloud ticks. Its last
// failed attempt still invalidates checks that started before it released the IP.
function releasedAfterCheck(state, vm, time) {
  let after = Math.max(vm.verifiedAt || 0, vm.probeAfter || 0);
  const previous = after;
  for (const incident of state.incidents || []) {
    if (!['failed', 'rolled_back', 'recovered'].includes(incident.status) || !incident.allocatedIps?.length) continue;
    const finished = Date.parse(incident.finishedAt);
    if (finished > after && finished <= time && incident.allocatedIps.some(ip => vm.addresses.includes(canonicalCloudIp(ip)))) after = finished;
  }
  return after > previous ? after : 0;
}
const accountBlocked = phase => ['bad_credentials', 'permission', 'billing', 'clock_error', 'restricted'].includes(phase);
const primaryAccountUnavailable = account => !account?.enabled || accountBlocked(account.phase) && account.phase !== 'clock_error';
const stableBackupAccount = account => account?.enabled && ['online', 'untested'].includes(account.phase);
const generateSshKey = promisify(generateKeyPair);
const providerLabel = key => CLOUD_PROVIDERS[key]?.label || key;
const unique = values => [...new Set(values)];
const sameSecret = (left, right) => Boolean(left && right
  && left.iv === right.iv && left.tag === right.tag && left.data === right.data);
const delayError = error => error instanceof CloudError ? error.kind : 'uncertain';
const publicError = error => error instanceof CloudError ? error.message : '操作未能完成，请检查状态后重试';
const usesInstanceName = provider => provider === 'azure' || provider === 'gcp';
const canRotate = vm => Boolean(CLOUD_NETWORK[vm.provider]?.rotation && vm.status === 'running' && vm.addresses.some(net.isIPv4));
const passwordReady = vm => Boolean(vm.passwordEnc && (vm.provider !== 'tencent' || vm.passwordSetup?.ready));
const initializationNeedsAttention = vm => Boolean(vm.initStarted && !vm.initialized && (
  vm.initializationBlocked || vm.phase === 'uncertain' && /^(初始化失败|面板重启时初始化尚未确认)/.test(vm.message || '')
));
const creationRouteBlock = (rule, accountId, region, time) => {
  const block = rule.routeCooldowns?.[accountId + ':' + region];
  if (!(block?.until > time) || ['missing', 'uncertain'].includes(block.kind) || block.message?.startsWith('两次复核均未找到')) return null;
  if (block.message === '该地区的新实例未通过首次验收') {
    const until = block.until - 5 * MINUTE + VERIFICATION_RETRY_DELAY;
    return until > time ? { kind: 'verification', until, message: '上一台实例未通过验收，稍后重试该区域' } : null;
  }
  return block;
};
const regionUnavailable = block => Boolean(block && ['capacity', 'quota', 'price_limit', 'image_incompatible'].includes(block.kind));
const canAutoReclaim = vm => vm.provider !== 'tencent' || Boolean(isAutomaticCreation(vm) || vm.allowAutoReclaim);
const isAutomaticCreation = vm => vm.submitted && vm.managed && Number.isInteger(vm.routeIndex) && !vm.held;
const failedProvisioning = (vm, rule) => Boolean(rule?.enabled && rule.repair !== 'notify'
  && rule.profiles.some(profile => profile.accountId === vm.accountId)
  && isAutomaticCreation(vm) && !vm.verifiedAt && !vm.assetId
  && vm.remoteId && !vm.cloudOperation && ['running', 'stopped'].includes(vm.status)
  && !vm.addresses.some(ip => net.isIP(ip) === rule.family));

export function createCloudService(deps) {
  const store = createCloudStore(deps.db);
  const now = deps.now || Date.now;
  const factory = deps.factory || createCloudProvider;
  const locks = new Set(), clients = new Map(), catalogCache = new Map(), catalogRequests = new Map();
  const accountRequests = new Map();
  const accountNetworkFailures = new Map();
  const syncingAccounts = new Set();
  const runningInitializations = new Set();
  const activeJobs = new Set();
  let checkTargets, checkTargetsByAddress;
  let checkingAccount = false, checkingTraffic = false, notifying = false, lastPrune = 0, trafficDue = 0, trafficCursor = '';

  function get(kind, id) {
    const item = store.get(kind, id);
    if (!item) fail('对应记录不存在或已删除', 404);
    return item;
  }
  const listInstances = (filters = {}) => store.list('instances', { ...filters, exclude: TERMINAL });
  const inventoryState = () => deps.readState([...IP_USAGE_KEYS, 'probes']);
  function checkTargetsFor(address) {
    const targets = deps.readTargets?.();
    if (!targets) return indexCloudCheckTargets(deps.readState(['probeTargets']).probeTargets || []).get(address);
    if (targets !== checkTargets) {
      checkTargets = targets;
      checkTargetsByAddress = indexCloudCheckTargets(targets);
    }
    return checkTargetsByAddress.get(address);
  }
  const accountState = item => store.accountCounts(item.id);
  const publicAccount = ({ credentialsEnc, ...account }) => ({ ...account, ...accountState(account), credentialsConfigured: Boolean(credentialsEnc) });
  const publicRule = ({ profiles, ...rule }) => ({ ...rule, profiles: profiles.map(({ spec, regionOverrides, ...profile }) => ({ ...profile, regionOverrides, spec: safeSpec(spec) })) });
  function migrateInheritedCredentials() {
    store.transaction(() => {
      for (const rule of store.list('rules')) {
        let changed = false;
        const profiles = rule.profiles.map(profile => {
          if (!profile.inheritFrom) return profile;
          const source = rule.profiles.find(item => item.accountId === profile.inheritFrom);
          if (!source) return profile;
          const spec = { ...profile.spec };
          let profileChanged = false;
          if (!spec.passwordEnc && source.spec?.passwordEnc) {
            spec.passwordEnc = source.spec.passwordEnc;
            profileChanged = true;
          }
          if (profile.spec?.autoPasswordOverride !== true && Object.hasOwn(source.spec || {}, 'autoPassword')) {
            if (spec.autoPassword !== source.spec.autoPassword) {
              spec.autoPassword = source.spec.autoPassword;
              profileChanged = true;
            }
          }
          changed ||= profileChanged;
          return profileChanged ? { ...profile, spec } : profile;
        });
        if (changed) {
          store.save('rules', { ...rule, profiles, revision: randomUUID(), updated: now(), due: now() });
        }
      }
    });
  }
  migrateInheritedCredentials();
  const needsCreationLookup = vm => !vm.remoteId && !vm.createCleanup && (vm.submitted || vm.phase === 'unknown' && vm.held && !vm.managed && vm.spec);
  const isReconcilingCreation = vm => !vm.operation && UNCONFIRMED_CREATION_PHASES.includes(vm.phase) && needsCreationLookup(vm);
  const isDeletingUnconfirmedCreation = vm => vm.operation?.kind === 'delete' && !vm.remoteId && vm.submitted;
  function creationRetryAt(vm) {
    const account = store.get('accounts', vm.accountId);
    if (!account?.enabled || accountBlocked(account.phase) && account.phase !== 'clock_error') return null;
    return ['limited', 'proxy_error', 'api_unavailable', 'clock_error'].includes(account.phase) ? Math.max(account.due, vm.due) : vm.due;
  }
  const publicVm = ({ spec, passwordEnc, passwordSetup, privateKeyEnc, check, operation, cloudOperation, operationUsesHttpStatus, resourceIdentity, createToken, submitted, targetFailure, createCleanup, creationMissingAt, sharedCheckDeadline, probeAfter, ...vm }) => ({
    ...vm, passwordConfigured: passwordReady({ ...vm, passwordEnc, passwordSetup }), username: spec?.username || vm.username || '',
    autoReclaimAllowed: vm.provider === 'tencent' && canAutoReclaim({ ...vm, submitted }),
    createdByRule: vm.provider === 'tencent' && Boolean(isAutomaticCreation({ ...vm, submitted, held: false })),
    deleteStage: operation?.deleteStage,
    privateKeyAvailable: Boolean(privateKeyEnc),
    canCancel: vm.phase === 'creating' && !submitted,
    creationUnconfirmed: Boolean(UNCONFIRMED_CREATION_PHASES.includes(vm.phase)
      && needsCreationLookup({ ...vm, submitted, spec, createCleanup }) && !operation),
    ...(isDeletingUnconfirmedCreation({ ...vm, operation, submitted })
      || isReconcilingCreation({ ...vm, operation, submitted, spec, createCleanup }) ? {
        checkingCreation: true, creationRetryAt: creationRetryAt(vm)
      } : {}),
    cloudCreatePending: Boolean(cloudOperation || createCleanup),
    healthReports: check ? Object.keys(check.reports).length : undefined,
    healthProbes: check?.probeIds.length,
    operationPending: Boolean(operation), canRotate: canRotate(vm)
  });

  function event(phase, message, { account, rule, vm, notify = false, dedupe = '', botIds } = {}) {
    const created = now();
    const accountId = account?.id || vm?.accountId || '';
    const ruleId = rule?.id || vm?.ruleId || '';
    if (dedupe && store.hasRecentEvent(accountId, ruleId, phase, dedupe, created - EVENT_DEDUPE_WINDOW)) return;
    store.save('events', {
      id: randomUUID(), phase, created, message, provider: account?.provider || vm?.provider || '',
      accountId, accountName: account?.name || '', ruleId,
      ruleName: rule?.name || '', name: vm?.name || '', instanceId: vm?.id || '',
      remoteId: vm?.remoteId || '', addresses: vm?.addresses || [], region: vm?.region || '', poolId: vm?.poolId || rule?.poolId || '', dedupe,
      ...(vm?.cloudRequestId ? { cloudRequestId: vm.cloudRequestId } : {}),
      ...(notify ? { notification: 'pending', botIds: unique(botIds || [...(account?.botIds || []), ...(rule?.botIds || [])]), due: created } : {})
    });
  }

  function accountProxy(proxyId) {
    if (!proxyId) return null;
    const proxy = deps.getProxy?.(proxyId);
    if (!proxy || !deps.connectProxy) throw new CloudError(400, 'proxy_missing');
    return proxy;
  }

  function requestedProxyId(input, old) {
    const value = input.proxyId === undefined ? old?.proxyId || '' : input.proxyId;
    if (typeof value !== 'string' || value.length > 100) fail('请选择有效的代理');
    return value.trim();
  }

  const proxyVersion = proxy => proxy ? proxy.id + ':' + proxy.updatedAt : '';
  function createClient(provider, credentials, region, proxy, account) {
    const version = proxyVersion(proxy);
    const dispatch = account ? task => {
      const request = (accountRequests.get(account.id) || Promise.resolve()).then(async () => {
        const current = store.get('accounts', account.id);
        if (!current || current.credentialVersion !== account.credentialVersion || current.enabled !== account.enabled) {
          throw new CloudError(409);
        }
        if (current.phase === 'limited' && current.due > now()) {
          const error = new CloudError(429);
          error.rateLimitRecorded = true;
          throw error;
        }
        if (current.phase === 'api_unavailable' && current.due > now()) throw new CloudError(400, 'api_cooldown');
        if (proxy && proxyVersion(accountProxy(proxy.id)) !== version) throw new CloudError(400, 'proxy_changed');
        try {
          const result = await task();
          accountNetworkFailures.delete(account.id);
          return result;
        } catch (error) {
          if (delayError(error) === 'limited') {
            updateAccountStatus(account, 'limited', publicError(error), error);
            error.rateLimitRecorded = true;
          } else if (error?.kind === 'uncertain' && (error.retryable || error.transportFailure)) {
            const latest = accountNetworkFailures.get(account.id);
            const time = now();
            const count = latest && time - latest.at <= API_FAILURE_WINDOW ? latest.count + 1 : 1;
            accountNetworkFailures.set(account.id, { count, at: time });
            if (count >= 3 || current.phase === 'api_unavailable' || error.retryAfterMs !== undefined || error.retryAt !== undefined) {
              updateAccountStatus(account, 'api_unavailable', publicError(error), error);
            }
          } else {
            accountNetworkFailures.delete(account.id);
          }
          throw error;
        }
      });
      const queue = request.then(() => {}, () => {});
      accountRequests.set(account.id, queue);
      return request.finally(() => {
        if (accountRequests.get(account.id) === queue) accountRequests.delete(account.id);
      });
    } : undefined;
    return factory(provider, credentials, region, undefined,
      proxy ? (host, port, timeout) => deps.connectProxy(proxy, host, port, timeout) : undefined, dispatch);
  }

  function client(account, proxy = accountProxy(account.proxyId)) {
    const anonymous = !account.enabled && account.provider === 'linode';
    if (!account.enabled && !anonymous) fail('云账号已停用', 409);
    const version = JSON.stringify([account.credentialVersion, account.enabled, proxyVersion(proxy)]);
    const entry = clients.get(account.id);
    if (entry?.version === version) return entry.client;
    if (entry) dropClient(account.id);
    const credentials = anonymous ? {} : JSON.parse(deps.decrypt(account.credentialsEnc));
    const result = createClient(account.provider, credentials, account.region, proxy, account);
    clients.set(account.id, { client: result, version });
    return result;
  }
  function dropClient(id) {
    clients.get(id)?.client.dispose?.();
    clients.delete(id);
    accountNetworkFailures.delete(id);
    for (const key of catalogCache.keys()) if (key.startsWith(id + ':')) catalogCache.delete(key);
  }
  async function locked(id, fn) {
    if (locks.has(id)) fail('该云账号有操作正在执行，请稍后重试', 409);
    locks.add(id);
    try { return await fn(); }
    finally { locks.delete(id); }
  }

  function updateAccountStatus(account, phase, message, error) {
    if (phase === 'limited' && error?.rateLimitRecorded) return;
    const current = store.get('accounts', account.id);
    if (!current?.enabled || current.credentialVersion !== account.credentialVersion) return;
    const was = current.phase;
    const checkedAt = now();
    if (was === 'limited' && current.due > checkedAt && phase !== 'limited') return;
    const retryAfter = error?.retryAt === undefined ? error?.retryAfterMs : error.retryAt - checkedAt;
    const limited = phase === 'limited' || phase === 'api_unavailable';
    const networkBackoff = phase === 'api_unavailable' ? Math.min(5 * MINUTE, 2 * (current.networkBackoff || 30 * SECOND)) : undefined;
    const delay = limited && Number.isFinite(retryAfter) ? Math.max(5 * SECOND, retryAfter)
      : networkBackoff ?? (phase === 'online' ? 15 : 5) * MINUTE;
    const due = phase === 'limited' && was === 'limited' ? Math.max(current.due, checkedAt + delay) : checkedAt + delay;
    store.save('accounts', { ...current, phase, message, checkedAt, due, networkBackoff });
    if (was === phase) return;
    if (accountBlocked(phase)) {
      for (const rule of store.list('rules').filter(rule => rule.profiles.some(profile => profile.accountId === account.id))) {
        event(phase, message, { account: current, rule, notify: true, dedupe: phase });
      }
      event(phase, message, { account: current, notify: true, dedupe: phase });
    } else if (phase === 'online' && accountBlocked(was)) {
      const botIds = [...current.botIds, ...store.list('rules').filter(rule => rule.profiles.some(profile => profile.accountId === account.id)).flatMap(rule => rule.botIds)];
      event('online', '云账号已恢复可用', { account: current, notify: true, botIds });
    } else if (phase === 'api_unavailable' || phase === 'online' && was === 'api_unavailable') {
      const botIds = [...current.botIds, ...adoptionRules(account.id).flatMap(rule => rule.botIds)];
      event(phase, phase === 'online' ? '云 API 连接已恢复' : message + '，已暂停该账号的 API 请求，等待自动复测',
        { account: current, notify: true, dedupe: 'api-availability', botIds });
    }
  }

  function ensureAccountCooldownElapsed(account) {
    if (account.phase === 'limited' && account.due > now()) fail('云 API 限流，等待自动重试', 429);
    if (account.phase === 'api_unavailable' && account.due > now()) fail('云 API 暂时不可用，等待自动复测', 503);
  }

  function updateProxyStatus(account, error) {
    if (['proxy_error', 'proxy_missing'].includes(delayError(error))) updateAccountStatus(account, 'proxy_error', publicError(error), error);
  }

  function saveAccount(input, id) {
    const old = id ? get('accounts', id) : null;
    if (old && locks.has(id)) fail('云账号正在操作，暂时无法编辑', 409);
    const provider = input.provider || old?.provider;
    if (!Object.hasOwn(CLOUD_PROVIDERS, provider) || (old && old.provider !== provider)) fail('请选择云厂商，已保存账号的云厂商不可更改');
    const previous = old ? JSON.parse(deps.decrypt(old.credentialsEnc)) : {};
    const credentials = accountCredentials(provider, input.credentials, previous);
    if (provider === 'tencent' && credentials.secretId !== previous.secretId
      && store.list('accounts', { provider }).some(account => account.id !== old?.id && JSON.parse(deps.decrypt(account.credentialsEnc)).secretId === credentials.secretId)) {
      fail('这个 SecretId 已绑定到一个云账号，请编辑已有账号');
    }
    if (credentials.token && credentials.token !== previous.token) {
      const duplicate = store.list('accounts', { provider }).some(account => account.id !== old?.id && JSON.parse(deps.decrypt(account.credentialsEnc)).token === credentials.token);
      if (duplicate) fail('这个 API Token 已绑定到一个云账号，请编辑已有账号');
    }
    const region = text(input.region, 80) || (provider === 'aws' ? 'us-east-1' : '');
    if (region && !/^[a-z][a-z0-9-]*$/.test(region)) fail('默认区域格式不正确');
    const identity = provider === 'azure' ? [credentials.subscriptionId, credentials.resourceGroup]
      : provider === 'gcp' ? [credentials.serviceAccount.project_id] : [];
    const priorIdentity = provider === 'azure' ? [previous.subscriptionId, previous.resourceGroup]
      : provider === 'gcp' ? [previous.serviceAccount?.project_id] : [];
    if (old && listInstances({ accountId: id }).length && JSON.stringify(identity) !== JSON.stringify(priorIdentity)) fail('账号已有实例，请另建账号以管理不同的订阅、资源组或项目');
    const proxyId = requestedProxyId(input, old);
    if (proxyId && proxyId !== old?.proxyId && !deps.getProxy?.(proxyId)) fail('所选代理不存在');
    const changed = !old || JSON.stringify(previous) !== JSON.stringify(credentials) || old.region !== region
      || (old.proxyId || '') !== proxyId || (old.enabled === false && input.enabled !== false);
    const resetStatus = changed && !(old?.phase === 'limited' && old.due > now());
    const account = store.save('accounts', {
      ...old, id: old?.id || randomUUID(), provider, name: required(input.name, '账号备注', 120), region,
      enabled: input.enabled !== false, proxyId, maxInstances: integer(input.maxInstances, 6, 1, 100), botIds: listIds(input.botIds).slice(0, 30),
      credentialsEnc: changed ? deps.encrypt(JSON.stringify(credentials)) : old.credentialsEnc,
      credentialVersion: changed ? randomUUID() : old.credentialVersion,
      phase: resetStatus ? 'untested' : old.phase, message: resetStatus ? '' : old.message,
      due: resetStatus ? now() : old.due,
      created: old?.created || now(), updated: now()
    });
    if (changed || old?.enabled !== account.enabled) dropClient(account.id);
    return publicAccount(account);
  }

  function removeAccount(id) {
    const account = get('accounts', id);
    if (locks.has(id)) fail('该云账号有操作正在执行，请稍后移除', 409);
    const instances = store.accountInstanceAssets(id);
    const ownedIds = new Set(instances.map(vm => vm.id));
    const assets = new Map(instances.filter(vm => vm.assetId && vm.lastPooledAddress).map(vm => [vm.assetId, vm]));
    if (ownedIds.size) {
      for (const asset of deps.readState(['ipAssets']).ipAssets) {
        const owner = asset.cloudInstanceId || asset.cloudSuspendedBy;
        if (ownedIds.has(asset.cloudInstanceId)) assets.set(asset.id, { id: owner, assetId: asset.id, lastPooledAddress: asset.address });
        else if (owner && !ownedIds.has(owner)) assets.delete(asset.id);
      }
    }
    const result = store.transaction(() => {
      let updatedRules = 0, pausedRules = 0;
      for (const rule of store.list('rules')) {
        const profiles = rule.profiles.filter(profile => profile.accountId !== id)
          .map(profile => profile.inheritFrom === id ? { ...profile, inheritFrom: undefined, regionPoolMode: 'custom' } : profile);
        if (profiles.length === rule.profiles.length) continue;
        const enabled = rule.enabled && profiles.length > 0;
        const routeCooldowns = rule.routeCooldowns && Object.fromEntries(Object.entries(rule.routeCooldowns)
          .filter(([key]) => !key.startsWith(id + ':')));
        store.save('rules', { ...rule, profiles, routeCooldowns, revision: randomUUID(),
          enabled, phase: enabled ? 'online' : 'disabled', message: profiles.length ? '' : '请重新选择云账号',
          due: 0, updated: now() });
        updatedRules++;
        if (rule.enabled && !enabled) pausedRules++;
      }
      const removedInstances = store.deleteAccountInstances(id);
      store.delete('accounts', id);
      event('success', '已移除云账号及面板实例记录', { account });
      const retired = [...assets.values()].filter(vm => !store.ownedAddress(canonicalCloudIp(vm.lastPooledAddress), vm.id));
      if (retired.length) deps.retirePoolAddresses(retired);
      return { removedInstances, updatedRules, pausedRules };
    });
    dropClient(id);
    return result;
  }

  function normalizeRule(input, old, copySource) {
    if (!Array.isArray(input.profiles) || !input.profiles.length || input.profiles.length > MAX_CLOUD_RULE_ACCOUNTS) {
      fail('请为规则配置 1 至 ' + MAX_CLOUD_RULE_ACCOUNTS + ' 个云账号');
    }
    const priorProfiles = new Map(((old || copySource)?.profiles || []).map(p => [p.accountId, p]));
    const configuredPrimaryCount = input.primaryAccountTarget === undefined
      ? (old || copySource)?.primaryAccountTarget : input.primaryAccountTarget;
    const primaryAccountTarget = configuredPrimaryCount == null || configuredPrimaryCount === '' ? null
      : integer(typeof configuredPrimaryCount === 'number' || typeof configuredPrimaryCount === 'string' ? configuredPrimaryCount : NaN,
        undefined, 1, MAX_CLOUD_RULE_ACCOUNTS);
    const grouped = primaryAccountTarget !== null || input.profiles.some(profile => profile?.role !== undefined)
      || Boolean(old?.profiles.some(profile => profile.role));
    const listed = input.profiles.map(profile => {
      const account = get('accounts', text(profile?.accountId, 100));
      return { account, profile };
    });
    const inputsByAccount = new Map(listed.map(row => [row.account.id, row]));
    if (inputsByAccount.size !== listed.length) fail('同一账号只需配置一次，可填写多个区域');
    const profiles = listed.map(({ account, profile: entry }, index) => {
      const inheritFrom = text(entry.inheritFrom, 100);
      const source = inheritFrom && inputsByAccount.get(inheritFrom);
      if (inheritFrom && (!source || inheritFrom === account.id || source.account.provider !== account.provider || source.profile.inheritFrom)) {
        fail('请选择本规则内同平台、独立配置的账号作为默认配置');
      }
      const profile = cloudProfileWithDefaults(entry, source?.profile);
      const regions = listIds(profile.regions);
      if (!regions.length || regions.length > MAX_CLOUD_RULE_REGIONS || regions.some(region => !/^[a-z][a-z0-9-]*$/.test(region))) fail('请选择有效的补机区域');
      const allPrimaryRegions = profile.allPrimaryRegions === true;
      const primaryRegionCount = allPrimaryRegions ? regions.length : profile.primaryRegionCount ?? 1;
      if (!Number.isInteger(primaryRegionCount) || primaryRegionCount < 1 || primaryRegionCount > regions.length) fail('请至少选择一个首选区域');
      const priorProfile = priorProfiles.get(account.id);
      const priorSource = priorProfiles.get(priorProfile?.inheritFrom);
      const inheritedBefore = priorProfile?.inheritFrom
        && sameSecret(priorProfile.spec?.passwordEnc, priorSource?.spec?.passwordEnc);
      const hasOwnPassword = Boolean(text(entry.spec?.password, 128));
      const clearsPassword = entry.spec?.clearPassword === true;
      const sourceHasPassword = Boolean(text(source?.profile?.spec?.password, 128)
        || priorProfiles.get(inheritFrom)?.spec?.passwordEnc);
      const canInheritPassword = inheritFrom && !hasOwnPassword && !clearsPassword
        && (!priorProfile?.spec?.passwordEnc || inheritedBefore);
      const oldSpec = canInheritPassword && sourceHasPassword
        ? { ...priorProfile?.spec, passwordEnc: priorProfile?.spec?.passwordEnc || { configured: true } }
        : priorProfile?.spec;
      const spec = normalizeCloudSpec(account.provider, profile.spec, deps.encrypt, oldSpec);
      const regionOverrides = {};
      for (const region of regions) {
        const override = profile.regionOverrides?.[region];
        if (!override) continue;
        if (account.provider === 'tencent' && override.size) fail('腾讯云国际站的备用地区使用规则套餐');
        const fields = Object.fromEntries((account.provider === 'tencent' ? ['image'] : ['network', 'subnet', 'firewall', 'size', 'image', 'imageSource', 'keyName'])
          .map(key => [key, text(override[key], 500)]).filter(([, value]) => value));
        if (Object.keys(fields).length) {
          normalizeCloudSpec(account.provider, { ...spec, ...fields }, deps.encrypt, spec);
          regionOverrides[region] = fields;
        }
      }
      const regionPoolOverrides = {};
      if (profile.regionPoolOverrides && typeof profile.regionPoolOverrides === 'object' && !Array.isArray(profile.regionPoolOverrides)) {
        for (const [region, poolId] of Object.entries(profile.regionPoolOverrides)) {
          if (!regions.includes(region)) continue;
          const destination = text(poolId, 100);
          if (!destination) continue;
          regionPoolOverrides[region] = destination;
        }
      }
      for (const [index, region] of regions.slice(1).entries()) {
        const tier = index + 1 < primaryRegionCount ? '首选区域' : '备用区域';
        if (account.provider === 'aws' && !regionOverrides[region]?.image) fail('请给 AWS ' + tier + ' ' + region + ' 选择该区域的 AMI');
        if (account.provider === 'azure' && !regionOverrides[region]?.network) fail('请给 Azure ' + tier + ' ' + region + ' 选择该区域的子网');
      }
      const monthlyPrice = Number(profile.monthlyPrice || 0);
      if (!Number.isFinite(monthlyPrice) || monthlyPrice < 0 || monthlyPrice > 100000) fail('月费估值格式不正确');
      const role = profile.role ?? priorProfiles.get(account.id)?.role ?? (index === 0 ? 'primary' : 'backup');
      if (grouped && !['primary', 'backup'].includes(role)) fail('请选择首选或备用账号组');
      return { accountId: account.id, regions, primaryRegionCount, allPrimaryRegions, spec, regionOverrides, regionPoolOverrides,
        regionPoolMode: inheritFrom && profile.regionPoolMode !== 'custom' ? 'inherit' : 'custom', monthlyPrice, ...(grouped ? { role } : {}),
        ...(inheritFrom ? { inheritFrom } : {}) };
    });
    const profilesByAccount = new Map(profiles.map(profile => [profile.accountId, profile]));
    for (const profile of profiles) {
      if (!profile.inheritFrom) continue;
      const sourceProfile = profilesByAccount.get(profile.inheritFrom);
      const submittedProfile = inputsByAccount.get(profile.accountId)?.profile;
      const priorProfile = priorProfiles.get(profile.accountId);
      const priorSource = priorProfiles.get(priorProfile?.inheritFrom);
      const inheritedBefore = priorProfile?.inheritFrom
        && sameSecret(priorProfile.spec?.passwordEnc, priorSource?.spec?.passwordEnc);
      const hasOwnPassword = Boolean(text(submittedProfile?.spec?.password, 128));
      const clearsPassword = submittedProfile?.spec?.clearPassword === true;
      if (hasOwnPassword || clearsPassword || priorProfile?.spec?.passwordEnc && !inheritedBefore) continue;
      profile.spec.passwordEnc = sourceProfile?.spec?.passwordEnc || null;
    }
    if (grouped) profiles.sort((a, b) => Number(a.role === 'backup') - Number(b.role === 'backup'));
    const tencentProfiles = profiles.filter(profile => inputsByAccount.get(profile.accountId).account.provider === 'tencent');
    const tencent = tencentProfiles.length > 0;
    if (tencent && (tencentProfiles.length !== profiles.length || new Set(tencentProfiles.map(profile => profile.spec.size)).size !== 1)) {
      fail('腾讯云国际站规则的所有账号须使用同一个套餐');
    }
    const state = deps.readState(['ipPools', 'automationTasks']);
    const pool = state.ipPools.find(item => item.id === input.poolId);
    if (!pool) fail('请选择目标备用池');
    for (const profile of profiles) for (const poolId of Object.values(profile.regionPoolOverrides || {})) {
      if (!state.ipPools.some(item => item.id === poolId)) fail('区域备用池已删除，请重新选择');
    }
    const probeIds = listIds(input.probeIds);
    if (probeIds.some(id => !pool.probeIds?.includes(id))) fail('只能选择绑定到目标池的探针');
    const family = input.family === 6 || input.family === '6' ? 6 : 4;
    if (tencent && family !== 4) fail('腾讯云国际站规则请选择 IPv4 备用池');
    if (family === 6) for (const profile of profiles) profile.spec.ipv6 = true;
    const taskId = text(input.taskId, 100);
    if (taskId && !state.automationTasks?.some(task => task.id === taskId)) fail('初始化任务已删除');
    if (old && (old.poolId !== pool.id || old.family !== family || old.bundleId !== tencentProfiles[0]?.spec.size)
      && listInstances({ ruleId: old.id }).length) fail('规则仍有托管实例，移交实例后才能更改目标池、地址类型或套餐', 409);
    const monthlyBudget = Number(input.monthlyBudget || 0);
    if (!Number.isFinite(monthlyBudget) || monthlyBudget < 0 || monthlyBudget > 100000) fail('月费预算格式不正确');
    if (monthlyBudget && profiles.some(profile => !profile.monthlyPrice)) fail('启用月费预算时，请填写每个账号的单台月费估值');
    const checkType = input.checkType === 'tcp' || input.checkType === undefined && old && old.checkType !== 'ping' ? 'tcp' : 'ping';
    const targetMode = !tencent && (input.targetMode === 'inventory' || input.targetMode === undefined && old && old.targetMode !== 'instances') ? 'inventory' : 'instances';
    const target = input.target ?? old?.target;
    const defaultTarget = targetMode === 'instances' && get('accounts', profiles[0].accountId).provider === 'linode' ? DEFAULT_LINODE_RULE_TARGET : undefined;
    if (target === '' || target === undefined && defaultTarget === undefined) fail(targetMode === 'inventory' ? '请填写目标可分配 IP 数' : '请填写要保持的备用机台数');
    const dailyLimit = input.dailyLimit === undefined ? old?.dailyLimit : input.dailyLimit;
    return {
      ...old, id: old?.id || randomUUID(), name: required(input.name, '规则名称', 120), poolId: pool.id, family,
      profiles, primaryAccountTarget, probeIds, taskId, monthlyBudget, botIds: listIds(input.botIds).slice(0, 30), bundleId: tencentProfiles[0]?.spec.size,
      ...(tencent ? { trafficAlertPercent: integer(input.trafficAlertPercent, 0, 0, 99) } : {}),
      target: integer(target, defaultTarget, 1, MAX_CLOUD_RULE_TARGET), port: integer(input.port, 22, 1, 65535), targetMode,
      checkType, timeout: integer(input.timeout, 5, 1, 30), checkRounds: integer(input.checkRounds, 3, 1, 10),
      attemptsPerRound: integer(input.attemptsPerRound, checkType === 'ping' ? 3 : 2, 1, 10),
      failuresRequired: integer(input.failuresRequired, 2, 2, 5),
      parallel: grouped && (input.parallel === '' || input.parallel == null)
        ? null : integer(input.parallel, 1, 1, MAX_CLOUD_RULE_PARALLEL),
      dailyLimit: dailyLimit == null || dailyLimit === '' ? null : integer(dailyLimit, undefined, 1, 100),
      rotationLimit: integer(input.rotationLimit, 1, 0, 10),
      interval: integer(input.interval ?? old?.interval, DEFAULT_CLOUD_CHECK_INTERVAL, 60, 86400),
      repair: input.repair === 'notify' ? 'notify' : tencent || input.repair === 'rebuild' ? 'rebuild' : 'rotate',
      enabled: Boolean(old?.enabled), created: old?.created || now(), updated: now(), revision: randomUUID(),
      due: 0, phase: old?.enabled ? 'online' : 'disabled', message: '', routeCooldowns: {}
    };
  }

  function probeSet(rule, state, pool, allowPartial = false) {
    return pool?.enabled !== false && pool ? selectedCloudProbes(pool, state.probes, rule, now(), allowPartial) : [];
  }
  function pooledAsset(vm, pool, inventory) {
    if (!pool || pool.enabled === false || !vm.lastPooledAddress) return;
    const address = canonicalCloudIp(vm.lastPooledAddress);
    if (!address) return;
    const { assets, memberSets, state } = inventory;
    if (memberSets && !memberSets.has(pool.id)) memberSets.set(pool.id, new Set(pool.assetIds || []));
    const member = id => memberSets ? memberSets.get(pool.id).has(id) : pool.assetIds?.includes(id);
    let asset = member(vm.assetId) && (assets ? assets.get(vm.assetId) : state.ipAssets.find(item => item.id === vm.assetId));
    if (!asset || canonicalCloudIp(asset.address) !== address) {
      // Deleting and importing the same IP gives it a new asset ID. Only
      // consider a replacement in the original destination pool.
      if (assets) inventory.byAddress ??= new Map(state.ipAssets.map(item => [canonicalCloudIp(item.address), item]));
      asset = inventory.byAddress?.get(address) || (!assets && state.ipAssets.find(item => canonicalCloudIp(item.address) === address));
      if (!asset || !member(asset.id) || store.ownedAddress(address, vm.id)) return;
    }
    if (asset.enabled === false || asset.health === 'unhealthy'
      || asset.cloudInstanceId && asset.cloudInstanceId !== vm.id
      || asset.cloudSuspendedBy && asset.cloudSuspendedBy !== vm.id) return;
    return asset;
  }
  const destinationPoolId = (rule, accountId, region) => {
    const profile = rule.profiles.find(item => item.accountId === accountId);
    return profile?.regionPoolOverrides?.[region] || rule.poolId;
  };
  function routeProbeSet(rule, state, accountId, region, allowPartial = false) {
    const pool = state.ipPools.find(item => item.id === destinationPoolId(rule, accountId, region));
    const selectedRule = pool?.id === rule.poolId ? rule : { ...rule, probeIds: [] };
    return { pool, probes: probeSet(selectedRule, state, pool, allowPartial && rule.checkType === 'ping') };
  }
  function instanceProbeSet(rule, state, vm, allowPartial = false) {
    const poolId = vm.poolId || rule.poolId;
    const pool = state.ipPools.find(item => item.id === poolId);
    return probeSet(poolId === rule.poolId ? rule : { ...rule, probeIds: [] }, state, pool, allowPartial);
  }
  function inventoryFor(rules, { listOnly = false } = {}) {
    const rulePools = rule => unique([rule.poolId, ...rule.profiles.flatMap(profile => Object.values(profile.regionPoolOverrides || {}))]);
    const addressPools = new Set(rules.filter(rule => rule.targetMode !== 'instances').flatMap(rulePools));
    const state = listOnly && !addressPools.size ? deps.readState(['ipPools', 'probes', 'ipAssets']) : inventoryState();
    const selectedPools = new Set(rules.flatMap(rulePools));
    const pools = new Map(state.ipPools.filter(pool => selectedPools.has(pool.id)).map(pool => [pool.id, pool]));
    const assets = new Map(state.ipAssets.map(asset => [asset.id, asset]));
    const canonical = new Map();
    const candidates = new Map();
    for (const pool of pools.values()) {
      if (!addressPools.has(pool.id)) continue;
      const grouped = { 4: new Set(), 6: new Set() };
      for (const id of pool.assetIds || []) {
        const asset = assets.get(id);
        if (!asset || asset.enabled === false || asset.health !== 'healthy') continue;
        if (!canonical.has(id)) canonical.set(id, canonicalCloudIp(asset.address));
        const address = canonical.get(id);
        grouped[net.isIP(address)]?.add(address);
      }
      candidates.set(pool.id, grouped);
    }
    const addresses = new Set([...canonical.values()].filter(Boolean));
    const available = addresses.size ? availableIpAddresses(state, addresses, deps.currentProtection(state), now()) : addresses;
    return { state, pools, candidates, available, assets, failover: addressPools.size ? failoverCandidates(state) : null,
      poolsById: new Map(state.ipPools.map(pool => [pool.id, pool])), memberSets: new Map() };
  }

  function creationRegions(rule, profile, time) {
    const primary = profile.regions.slice(0, cloudPrimaryRegionCount(profile));
    const primaryBlocks = primary.map(region => creationRouteBlock(rule, profile.accountId, region, time));
    const fallback = primary.length > 0 && primaryBlocks.every(regionUnavailable);
    const candidates = fallback ? profile.regions.slice(primary.length) : primary;
    const fallbackReason = fallback ? primary.slice(0, 3).map((region, index) => region + ' · ' + primaryBlocks[index].message).join('；') : '';
    return {
      eligible: candidates.filter(region => !regionUnavailable(creationRouteBlock(rule, profile.accountId, region, time))),
      ready: candidates.filter(region => !creationRouteBlock(rule, profile.accountId, region, time)),
      fallbackReason: fallback && primary.length > 3 ? '全部 ' + primary.length + ' 个首选区域暂不可创建。' + fallbackReason : fallbackReason
    };
  }

  function leastUsedRegion(profile, regions, time) {
    if (regions.length < 2) return regions[0];
    const usage = new Map(store.accountRegions(profile.accountId, time - 7 * DAY).map(row => [row.region, row]));
    const unused = { total: 0, lastUsed: 0 };
    return regions.reduce((best, region) => {
      const left = usage.get(region) || unused;
      const right = usage.get(best) || unused;
      return left.total < right.total || left.total === right.total && left.lastUsed < right.lastUsed ? region : best;
    });
  }

  function preview(rule, inventory = inventoryFor([rule]), accountSnapshots = new Map(), existingToVerify = 0, includeRoutes = true) {
    const { state, pools, candidates, available: free } = inventory;
    const pool = pools.get(rule.poolId);
    const routeChecks = new Map();
    const routeCheckFor = (accountId, region) => {
      const key = accountId + '\0' + region;
      if (!routeChecks.has(key)) routeChecks.set(key, routeProbeSet(rule, state, accountId, region, rule.checkType === 'ping'));
      return routeChecks.get(key);
    };
    const poolAddresses = [...new Set(rulePoolIds(rule).filter(id => pools.get(id)?.enabled !== false)
      .flatMap(id => [...(candidates.get(id)?.[rule.family] || [])]))];
    const jobs = store.ruleInstances(rule.id);
    const grouped = Boolean(rule.profiles[0]?.role);
    const primaryCount = grouped ? rule.profiles.filter(profile => profile.role === 'primary').length : 1;
    const primaryAccountTarget = rule.primaryAccountTarget;
    const primaryIds = primaryAccountTarget && new Set(rule.profiles.filter(profile => profile.role === 'primary').map(profile => profile.accountId));
    const parallel = rule.parallel ?? Math.min(MAX_CLOUD_RULE_PARALLEL, Math.max(1, primaryAccountTarget || primaryCount,
      primaryAccountTarget ? 0 : rule.profiles.length - primaryCount));
    const isMachineTarget = rule.targetMode === 'instances';
    const perAccount = isMachineTarget && grouped && (primaryAccountTarget || primaryCount) > 0;
    const stock = new Map(rule.profiles.map(profile => [profile.accountId, { available: 0, pending: 0 }]));
    const loadByAccount = new Map(), creatingAccounts = new Set();
    const initializationIssues = new Set(rule.taskId ? jobs.filter(initializationNeedsAttention).map(vm => vm.accountId) : []);
    if (grouped && includeRoutes) for (const vm of jobs) {
      loadByAccount.set(vm.accountId, (loadByAccount.get(vm.accountId) || 0) + 1);
      if (vm.phase === 'creating') creatingAccounts.add(vm.accountId);
    }
    let pending = 0;
    const pendingPoolAddresses = new Set();
    for (const vm of jobs) {
      const count = stock.get(vm.accountId);
      if (primaryIds && !primaryIds.has(vm.accountId) || perAccount && !count) continue;
      const isPending = (isMachineTarget || !vm.observationOnly) && !vm.monitoring && !initializationNeedsAttention(vm)
      && (PENDING.has(vm.phase) && vm.operationKind !== 'delete' || vm.cancelingCreation
        || vm.phase === 'deleting' && (vm.automaticOperation || rule.bundleId && vm.operationKind === 'delete'));
      if (!isPending) continue;
      pending++;
      if (!isMachineTarget && vm.lastPooledAddress) pendingPoolAddresses.add(vm.lastPooledAddress);
      if (count) count.pending++;
    }
    const waitingForSynced = jobs.filter(vm => (!primaryIds || primaryIds.has(vm.accountId)) && (!perAccount || stock.has(vm.accountId))
      && (isMachineTarget || !vm.observationOnly) && vm.syncedAdoption && !vm.monitoring
      && ['provisioning', 'awaiting_verification', 'verifying'].includes(vm.phase)).length;
    const readyAddresses = new Set();
    const readyByAccount = new Map();
    const removed = new Set();
    const readyJobs = [];
    if (isMachineTarget) for (const vm of jobs) {
      const address = vm.observationOnly ? vm.verifiedAddress : vm.lastPooledAddress;
      if (primaryIds && !primaryIds.has(vm.accountId) || vm.status !== 'running' || net.isIP(address) !== rule.family || !stock.has(vm.accountId)) continue;
      if (vm.phase !== 'ready' && vm.phase !== 'in_service' && !vm.monitoring) continue;
      if (vm.observationOnly) {
        readyJobs.push({ vm, address, pooled: false });
        continue;
      }
      const dest = vm.poolId || rule.poolId;
      const targetPool = inventory.poolsById.get(dest);
      const pooled = Boolean(pooledAsset(vm, targetPool, inventory));
      if (!pooled) removed.add(address);
      readyJobs.push({ vm, address, pooled });
    }
    // A consumed address can still count as a managed machine pending its next
    // verification. Recheck its current use before scheduling a replacement.
    const usageState = removed.size ? (inventory.usageState ??= state.dnsBindings ? state : inventoryState()) : null;
    const unused = usageState ? availableIpAddresses(usageState, removed, deps.currentProtection(usageState), now()) : removed;
    for (const { vm, address, pooled } of readyJobs) {
      if (!vm.observationOnly && !pooled && unused.has(address)) continue;
      if (perAccount) {
        if (!readyByAccount.has(vm.accountId)) readyByAccount.set(vm.accountId, new Set());
        readyByAccount.get(vm.accountId).add(address);
      } else readyAddresses.add(address);
    }
    if (perAccount) {
      for (const [id, count] of stock) for (const address of readyByAccount.get(id) || []) {
        if (readyAddresses.has(address)) continue;
        readyAddresses.add(address);
        count.available++;
      }
    }
    const reservedMonthly = ruleMonthlyCost(rule, jobs);
    const probes = unique(rule.profiles.flatMap(profile => profile.regions.flatMap(region =>
      routeCheckFor(profile.accountId, region).probes)));
    const syncing = rule.profiles.some(profile => (!primaryIds || primaryIds.has(profile.accountId)) && syncingAccounts.has(profile.accountId));
    const today = new Date(now() + 8 * 60 * MINUTE);
    today.setUTCHours(0, 0, 0, 0);
    const attempts = store.countCreated(rule.id, today.getTime() - 8 * 60 * MINUTE);
    const remainingToday = rule.dailyLimit == null ? Infinity : rule.dailyLimit - attempts;
    const accounts = new Map(rule.profiles.map(profile => {
      if (!accountSnapshots.has(profile.accountId)) {
        const account = store.get('accounts', profile.accountId);
        accountSnapshots.set(profile.accountId, account ? { ...account, ...accountState(account),
          proxyMissing: Boolean(account.proxyId && !deps.getProxy?.(account.proxyId)) } : null);
      }
      return [profile.accountId, accountSnapshots.get(profile.accountId)];
    }));
    const accountRoutes = rule.profiles.map(profile => {
      const account = accounts.get(profile.accountId);
      const managed = account?.managed || 0;
      const problem = !account?.enabled ? '账号已停用'
        : account.proxyMissing || account.phase === 'proxy_error' ? '云账号代理不可用，等待恢复'
        : account.phase === 'limited' ? '云账号限流，等待自动重试'
        : account.phase === 'api_unavailable' ? '云 API 暂时不可用，等待自动复测'
        : account.phase === 'error' ? (account.message || '云 API 暂时不可用') + '，等待自动复测'
        : accountBlocked(account.phase) ? account.message || '云账号需要恢复'
        : primaryIds && !primaryIds.has(profile.accountId) ? '备用账号，等待晋升'
        : initializationIssues.has(profile.accountId) ? '有实例的初始化待处理，请在虚拟机中重试或处理'
        : managed >= account.maxInstances ? '已达账号托管上限'
        : rule.monthlyBudget && reservedMonthly + profile.monthlyPrice > rule.monthlyBudget ? '已达规则月费预算' : '';
      return { accountId: profile.accountId, accountName: account?.name || '已移除账号', provider: account?.provider || '',
        usable: !problem, ...(problem ? { problem } : {}),
        managed, maxInstances: account?.maxInstances || 0,
        ...(grouped ? { role: profile.role, monthlyPrice: profile.monthlyPrice, load: loadByAccount.get(profile.accountId) || 0,
          creating: creatingAccounts.has(profile.accountId) } : {}),
        repairAction: cloudRepairAction(account?.provider, rule.family, rule.repair, 0, rule.rotationLimit) };
    });
    const routeAt = now();
    const regionPlans = rule.profiles.map(profile => creationRegions(rule, profile, routeAt));
    const routeReady = (route, region) => {
      const { pool: targetPool, probes } = routeCheckFor(route.accountId, region);
      return Boolean(targetPool && targetPool.enabled !== false && probes.length);
    };
    const hasRoute = (route, index) => route.usable && regionPlans[index].eligible.some(region => routeReady(route, region));
    const hasReadyRoute = (route, index) => route.usable && regionPlans[index].ready.some(region => routeReady(route, region));
    const target = perAccount ? rule.target * (primaryAccountTarget || primaryCount) : rule.target;
    const primaryAccountShortage = primaryAccountTarget ? Math.max(0, primaryAccountTarget - primaryCount) : 0;
    let available = readyAddresses.size;
    let reserved = 0;
    if (!isMachineTarget) for (const address of poolAddresses) {
      if (pendingPoolAddresses.has(address)) continue;
      if (free.has(address)) available++;
      else if (inventory.failover.has(address)) reserved++;
    }
    let shortage = Math.max(0, target - available - pending - reserved - existingToVerify);
    let backupRoom = 0;
    if (perAccount) {
      let primaryAvailable = 0, primaryShortage = primaryAccountShortage * rule.target;
      let blockedTarget = 0, blockedShortage = 0, backupAvailable = 0, backupPending = 0;
      accountRoutes.forEach((route, index) => {
        const count = stock.get(route.accountId);
        if (route.role === 'backup') {
          backupAvailable += count.available;
          backupPending += count.pending;
          return;
        }
        const uncovered = Math.max(0, rule.target - count.available);
        const needed = Math.max(0, uncovered - count.pending);
        primaryAvailable += rule.target - uncovered;
        primaryShortage += needed;
        if (!hasRoute(route, index)) {
          blockedTarget += uncovered;
          blockedShortage += needed;
        }
        route.target = rule.target;
        route.available = count.available;
        route.pending = count.pending;
        route.needsInstances = needed > 0;
      });
      backupRoom = primaryAccountTarget ? 0 : blockedShortage - backupAvailable - backupPending;
      shortage = Math.max(0, primaryShortage - Math.min(blockedShortage, backupAvailable + backupPending) - existingToVerify);
      available = primaryAvailable + Math.min(blockedTarget, backupAvailable);
    }
    const canStart = accountRoutes.some((route, index) => hasReadyRoute(route, index)
      && (!perAccount || (route.role === 'primary' ? route.needsInstances : backupRoom > 0)));
    const blockedRoutes = !canStart && shortage ? accountRoutes.map((route, index) => {
      if (perAccount && (route.role === 'primary' ? !route.needsInstances : backupRoom <= 0)) return '';
      return route.problem || rule.profiles[index].regions.map(region => creationRouteBlock(rule, route.accountId, region, routeAt))
        .find(Boolean)?.message;
    }).filter(Boolean) : [];
    const hasRoutePools = rule.profiles.some(profile => profile.regions.some(region =>
      state.ipPools.some(item => item.id === destinationPoolId(rule, profile.accountId, region))));
    const hasRouteProbes = rule.profiles.some(profile => profile.regions.some(region =>
      routeCheckFor(profile.accountId, region).probes.length > 0));
    const hasRegionPoolOverride = rule.profiles.some(profile => Object.values(profile.regionPoolOverrides || {}).length > 0);
    const reason = !rule.profiles.length ? '请重新选择云账号'
      : !hasRoutePools ? '区域对应的备用池已删除' : !hasRouteProbes ? hasRegionPoolOverride ? '区域对应的备用池已停用或没有在线探针' : '没有符合条件的在线探针'
      : !shortage ? '' : remainingToday <= 0 ? '已达每日创建上限'
      : canStart ? '' : unique(blockedRoutes).join(' · ') || (primaryAccountShortage ? '备用账号不足，等待补齐首选组' : '等待可用的补机账号');
    const startLimit = reason || syncing || existingToVerify || waitingForSynced ? 0 : Math.max(0, Math.min(shortage, parallel - pending, remainingToday));
    const primaryRouteAvailable = grouped && !perAccount && accountRoutes.some((route, index) => route.role === 'primary' && hasRoute(route, index));
    const routes = includeRoutes ? accountRoutes.flatMap((route, index) => {
      const profile = rule.profiles[index];
      const canQueue = startLimit > 0 && route.usable && !locks.has(route.accountId) && !route.creating
        && (perAccount ? (route.role === 'primary' ? route.needsInstances : backupRoom > 0) : !primaryRouteAvailable || route.role === 'primary');
      const { fallbackReason } = regionPlans[index];
      const ready = regionPlans[index].ready.filter(region => routeReady(route, region));
      const selectedRegion = canQueue ? leastUsedRegion(profile, ready, routeAt) : undefined;
      const regions = includeRoutes === 'schedule' ? (selectedRegion ? [selectedRegion] : []) : profile.regions;
      const primaryRegions = new Set(profile.regions.slice(0, cloudPrimaryRegionCount(profile)));
      return regions.map(region => {
        const blocked = creationRouteBlock(rule, route.accountId, region, routeAt);
        const targetPoolId = destinationPoolId(rule, route.accountId, region);
        const targetPool = pools.get(targetPoolId) || state.ipPools.find(item => item.id === targetPoolId);
        const { probes: targetProbes } = routeCheckFor(route.accountId, region);
        const targetPoolProblem = !targetPool ? '区域备用池已删除' : targetPool.enabled === false ? '区域备用池已停用'
          : !targetProbes.length ? '区域备用池没有符合条件的在线探针' : '';
        const primaryRegion = primaryRegions.has(region);
        const waitingForPrimary = !primaryRegion && !fallbackReason;
        return { ...route, region, targetPoolId, targetPoolName: targetPool?.name || '', targetPoolReady: Boolean(targetPool?.enabled !== false && targetProbes.length),
          ...(targetPoolProblem ? { targetPoolProblem } : {}),
          usable: route.usable && !blocked && !waitingForPrimary && Boolean(targetPool?.enabled !== false && targetProbes.length), primaryRegion,
          ...(waitingForPrimary ? { waitingForPrimary } : {}),
          ...(!primaryRegion && fallbackReason && region === selectedRegion ? { fallbackReason } : {}),
          selectedRegion: region === selectedRegion, ...(blocked ? { blocked } : {}),
          ...(rule.bundleId ? { bundleId: rule.bundleId, image: profile.regionOverrides?.[region]?.image || profile.spec.image, period: profile.spec.period } : {}) };
      });
    }) : [];
    const firstRoute = !grouped && startLimit ? routes.findIndex(route => route.selectedRegion) : -1;
    const selectedRoutes = grouped && includeRoutes ? groupedCreationRoutes(routes, startLimit, rule.monthlyBudget, reservedMonthly,
      perAccount ? backupRoom : null) : firstRoute >= 0 ? [firstRoute] : [];
    return { revision: rule.revision, poolName: pool?.name || '', target, available, pending: pending + reserved, shortage, probes, hasRouteProbes, attempts, routes, reason, existingToVerify, waitingForSynced, syncing,
      ...(!includeRoutes ? { initializationIssues } : {}),
      ...(perAccount ? { perAccountTarget: rule.target, ...(includeRoutes ? {} : { stock, backupRoom }) } : {}),
      ...(grouped ? { primaryCount, backupCount: rule.profiles.length - primaryCount, parallel } : {}),
      ...(primaryAccountTarget ? { primaryAccountTarget, primaryAccountShortage } : {}),
      selectedRoutes,
      ...(rule.bundleId && rule.repair !== 'notify' ? { tencentRebuild: true } : {}),
      active: jobs.some(vm => !vm.monitoring && (PENDING.has(vm.phase) && vm.phase !== 'uncertain'
        || rule.bundleId && vm.phase === 'deleting')),
      targetMode: isMachineTarget ? 'instances' : 'inventory',
      reservedMonthly, monthlyBudget: rule.monthlyBudget || 0,
      starts: includeRoutes ? selectedRoutes.length : startLimit };
  }

  function groupedCreationRoutes(routes, limit, monthlyBudget, reservedMonthly, backupRoom) {
    if (!limit) return [];
    const byAccount = new Map();
    routes.forEach((route, index) => {
      if (route.selectedRegion) byAccount.set(route.accountId, { ...route, index });
    });
    const accounts = [...byAccount.values()];
    const primary = accounts.filter(route => route.role === 'primary' && (backupRoom === null || route.needsInstances));
    const candidates = backupRoom === null && primary.length ? primary
      : [...primary, ...accounts.filter(route => route.role === 'backup')];
    const selected = [];
    for (const route of candidates.sort((a, b) => Number(a.role === 'backup') - Number(b.role === 'backup') || a.load - b.load)) {
      if (locks.has(route.accountId) || route.creating || monthlyBudget && reservedMonthly + route.monthlyPrice > monthlyBudget) continue;
      if (route.role === 'backup' && backupRoom !== null && backupRoom-- <= 0) break;
      selected.push(route.index);
      reservedMonthly += route.monthlyPrice;
      if (selected.length === limit) break;
    }
    return selected;
  }

  function ensureRulePoolAvailable(rule) {
    const destinations = rulePoolIds(rule);
    if (store.list('rules', { phases: ['online'] }).some(item => item.id !== rule.id && item.enabled && item.family === rule.family
      && rulePoolIds(item).some(id => destinations.includes(id)))) {
      fail('同一个备用池的同一种地址只能启用一条补机规则', 409);
    }
  }
  function rulePoolIds(rule) { return unique([rule.poolId, ...rule.profiles.flatMap(profile => Object.values(profile.regionPoolOverrides || {}))]); }

  function setRuleEnabled(rule, enabled) {
    if (enabled) {
      if (!rule.profiles.length) fail('请先编辑规则并选择云账号');
      ensureRulePoolAvailable(rule);
      const plan = preview(rule);
      if (!plan.probes.length && !plan.hasRouteProbes) fail('请先给规则默认池或区域备用池绑定可用探针再启用规则');
      if (rule.trafficAlertPercent) {
        trafficDue = 0;
        trafficCursor = '';
      }
    }
    return store.transaction(() => {
      const saved = store.save('rules', { ...rule, enabled, phase: enabled ? 'online' : 'disabled', due: 0, updated: now() });
      if (enabled) {
        applySyncedAdoptions(syncedAdoptionsOnEnable(saved), '规则启用后纳入已同步实例，等待探针验收');
        for (const vm of store.list('instances', { ruleId: rule.id, phases: ['awaiting_verification'] })) {
          store.save('instances', { ...vm, due: now() });
        }
      } else resetRuleChecks(rule.id);
      return publicRule(saved);
    });
  }

  function newInstance(account, spec, region, rule, prefix, poolId) {
    const id = randomUUID();
    const base = (text(prefix, 60) || 'nr').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+|[-]+$/g, '').slice(0, 27) || 'nr';
    const name = base + '-' + id.replaceAll('-', '').slice(0, 12);
    const password = spec.passwordEnc || (spec.autoPassword ? deps.encrypt('NrA9!' + randomBytes(account.provider === 'tencent' ? 15 : 18).toString('base64url')) : null);
    const vm = store.save('instances', {
      id, name, accountId: account.id, provider: account.provider, ruleId: rule?.id || '',
      ...(poolId || rule?.poolId ? { poolId: poolId || rule.poolId } : {}),
      spec: { ...spec, passwordEnc: undefined }, passwordEnc: password, managed: true, addresses: [], region, size: spec.size, image: spec.image,
      ruleRevision: rule?.revision,
      phase: 'creating', status: 'unknown', message: '等待向云商提交创建', created: now(), due: now(), submitted: false
    });
    event('creating', '已排队创建实例', { account, rule, vm });
    return vm;
  }

  function queueManual(input) {
    const account = get('accounts', text(input.accountId, 100));
    if (!account.enabled || accountBlocked(account.phase)) fail('请先验证云账号可用');
    const quantity = integer(input.quantity, 1, 1, 20);
    const region = required(input.region, '区域', 80);
    if (!/^[a-z][a-z0-9-]*$/.test(region)) fail('区域格式不正确');
    const spec = normalizeCloudSpec(account.provider, input.spec, deps.encrypt);
    if (account.provider === 'tencent' && (input.confirm !== true || !Number.isFinite(input.approvedUpfront) || input.approvedUpfront < 0)) {
      fail('请先核对并确认腾讯云预付报价');
    }
    if (account.provider === 'tencent') spec.approvedUpfront = input.approvedUpfront;
    if (accountState(account).managed + quantity > account.maxInstances) fail('已达到该账号的托管实例上限', 409);
    return store.transaction(() => Array.from({ length: quantity }, () => publicVm(newInstance(account, spec, region, null, input.name))));
  }

  function stateUse(vm, state = inventoryState(), selectedAddress) {
    const addresses = unique((selectedAddress ? [selectedAddress] : vm.addresses || []).map(canonicalCloudIp).filter(Boolean));
    if (!addresses.length) return { used: false, pools: [] };
    const data = lookupIpUsage(state, addresses.join(' '), deps.currentProtection(state), now());
    return { used: data.results.some(item => item.status !== 'unused'), pools: unique(data.results.flatMap(item => item.pools.map(pool => pool.id))), details: data.results };
  }

  function retirePoolAddress(vm, gone = false) {
    const previous = canonicalCloudIp(vm.lastPooledAddress);
    if (!previous && !gone) return;
    const current = new Set((vm.addresses || []).map(canonicalCloudIp).filter(Boolean));
    if (!previous && !current.size) return;
    const state = deps.readState(['ipAssets', 'ipPools']);
    const pool = state.ipPools.find(item => item.id === vm.poolId);
    const retired = [];
    for (const asset of state.ipAssets) {
      if (asset.cloudInstanceId && asset.cloudInstanceId !== vm.id
        || asset.cloudSuspendedBy && asset.cloudSuspendedBy !== vm.id) continue;
      const address = canonicalCloudIp(asset.address);
      const pooled = address && address === previous && (asset.id === vm.assetId || asset.cloudInstanceId === vm.id
        || !vm.operation?.sent && current.has(address) && pool?.assetIds?.includes(asset.id));
      // A delete suspends all the VM's addresses, including manually added
      // IPv4/IPv6 assets which never had an automatic publication ID.
      const suspended = gone && asset.cloudSuspendedBy === vm.id && current.has(address);
      if ((!pooled && !suspended) || store.ownedAddress(address, vm.id)) continue;
      retired.push({ id: vm.id, assetId: asset.id, lastPooledAddress: address });
    }
    if (retired.length) retireAssets(retired);
  }

  function retireAssets(assets) {
    if (assets.length > 1 && deps.retirePoolAddresses) deps.retirePoolAddresses(assets, { detach: false });
    else for (const asset of assets) deps.retirePoolAddress(asset);
  }

  function sweepSuspendedAssets(accountId) {
    const retired = [];
    for (const asset of deps.readState(['ipAssets']).ipAssets) {
      if (asset.enabled !== false || !asset.cloudSuspendedBy
        || asset.cloudInstanceId && asset.cloudInstanceId !== asset.cloudSuspendedBy) continue;
      const vm = store.get('instances', asset.cloudSuspendedBy);
      if (!vm || accountId && vm.accountId !== accountId) continue;
      const address = canonicalCloudIp(asset.address);
      const previous = canonicalCloudIp(vm.lastPooledAddress);
      const original = vm.assetId === asset.id && address === previous;
      const gone = ['deleted', 'missing'].includes(vm.phase);
      const matches = gone ? original || vm.addresses?.includes(address) : vm.phase === 'unhealthy' && original;
      if (!address || !matches || store.ownedAddress(address, vm.id)) continue;
      retired.push({ id: vm.id, assetId: asset.id, lastPooledAddress: address });
    }
    if (!retired.length) return;
    const state = inventoryState();
    const free = availableIpAddresses(state, retired.map(item => item.lastPooledAddress), deps.currentProtection(state), now());
    retireAssets(retired.filter(item => free.has(item.lastPooledAddress)));
  }

  function adoptionRules(accountId) {
    return store.list('rules', { phases: ['online'] }).filter(rule => rule.enabled && rule.profiles.some(profile => profile.accountId === accountId));
  }

  function ruleMonthlyCost(rule, jobs) {
    const prices = new Map(rule.profiles.map(profile => [profile.accountId, profile.monthlyPrice || 0]));
    return jobs.reduce((total, vm) => vm.observationOnly && !vm.managed ? total : total + (vm.monthlyPrice || prices.get(vm.accountId) || 0), 0);
  }

  function matchingAdoptions(vm, rules, poolIds) {
    if (!vm.remoteId || vm.status !== 'running') return [];
    return rules.filter(rule => {
      const profile = rule.profiles.find(item => item.accountId === vm.accountId);
      if (!profile || rule.primaryAccountTarget && profile.role !== 'primary' || (rule.bundleId && rule.bundleId !== vm.size)
        || !vm.addresses.some(ip => net.isIP(ip) === rule.family)) return false;
      return poolIds.every(id => id === destinationPoolId(rule, vm.accountId, vm.region));
    });
  }

  function adoptInstance(vm, rule, message, syncedAdoption = false, observationOnly = false) {
    const profile = rule.profiles.find(profile => profile.accountId === vm.accountId);
    return setPhase(vm, 'provisioning', message, now(), { managed: vm.managed || !observationOnly, observationOnly, held: false, ruleId: rule.id,
      poolId: vm.poolId || destinationPoolId(rule, vm.accountId, vm.region), initialized: true, syncedAdoption,
      ...(vm.provider === 'tencent' ? { allowAutoReclaim: vm.allowAutoReclaim ?? true } : {}),
      monthlyPrice: profile.monthlyPrice, spec: vm.spec || { username: profile.spec.username } });
  }

  function setPhase(vm, phase, message, due = 0, patch = {}) {
    const next = { ...vm, stepErrors: 0, ...patch, phase, message, due, updated: now() };
    if (phase !== 'verifying') {
      delete next.recheckingPool;
      delete next.waitingFailover;
    }
    if (phase !== 'held') delete next.poolRemoved;
    return store.save('instances', next);
  }

  function resetRuleChecks(ruleId) {
    for (const vm of store.list('instances', { ruleId, phases: ['verifying'] })) {
      store.save('instances', { ...vm, check: null, targetFailure: null, sharedCheckDeadline: null, probeAfter: now(), failures: 0, due: now() });
    }
  }

  function cancelUnsubmittedCreation(vm, rule, message) {
    setPhase(vm, 'failed', message, 0, { passwordEnc: null, privateKeyEnc: null });
    event('held', message, { rule, vm });
  }
  function scheduleAction(vm, kind, automatic = false, failedAddress) {
    if (!CLOUD_INSTANCE_ACTIONS.some(([action]) => action === kind)) fail('不支持此操作');
    const instance = publicVm(automatic ? { ...vm, managed: true } : vm);
    const reason = cloudInstanceActionReason(instance, kind);
    if (reason) fail(reason, 409);
    if (locks.has(vm.accountId) && !automatic) fail('该账号有操作正在执行，请稍后重试', 409);
    const account = get('accounts', vm.accountId);
    if (!account.enabled || accountBlocked(account.phase)) fail('请先恢复云账号');
    if (vm.held && automatic) fail('实例要求人工保留');
    if (automatic && !vm.ruleId) fail('实例未纳入补机规则');
    if (kind !== 'start' && !automatic) {
      const use = stateUse(vm);
      if (use.used) fail(cloudInstanceActionReason(instance, kind, true), 409);
    }
    const phase = kind === 'delete' ? 'deleting' : kind === 'rotate' ? 'rotating' : 'operating';
    const due = now() + (automatic && kind !== 'delete' && !vm.targetFailure ? 2 * MINUTE : 0);
    return setPhase(vm, phase, instance.creationUnconfirmed ? '已排队核对云端创建结果' : '已排队执行云操作', due, {
      operation: { kind, automatic, oldAddresses: vm.addresses, priorPhase: vm.phase, started: now(), sent: false,
        ...(instance.creationUnconfirmed ? { cancelingCreation: true } : {}),
        ...(automatic ? { failedAddress, ruleRevision: store.get('rules', vm.ruleId)?.revision } : {}) },
      ...(instance.creationUnconfirmed ? { submitted: true } : {}),
      check: null, monitoring: false, targetFailure: automatic ? vm.targetFailure : null
    });
  }

  async function remote(vm, api) {
    if (vm.remoteId && api.get) {
      try {
        const info = await api.get(vm);
        if (info && (info.remoteId !== vm.remoteId || info.region !== vm.region)) throw new CloudError(0, 'invalid_response');
        if (info && vm.resourceIdentity) {
          if (!info.resourceIdentity) throw new CloudError(0);
          if (info.resourceIdentity !== vm.resourceIdentity) throw new CloudError(400, 'instance_identity_changed');
        }
        return info;
      }
      catch (error) { if (delayError(error) === 'missing') return null; throw error; }
    }
    if (!vm.remoteId && api.findCreated && (vm.submitted || needsCreationLookup(vm))) return api.findCreated(vm);
    const rows = await api.list(vm.region);
    const matches = rows.filter(item => item.region === vm.region && (vm.remoteId ? item.remoteId === vm.remoteId : item.name === vm.name));
    if (matches.length > 1) throw new CloudError(0);
    return matches[0];
  }

  function withRemote(vm, info) {
    return { ...vm, ...info, name: vm.managed ? vm.name : info.name,
      ...(vm.provider === 'tencent' && vm.spec && info.username ? { spec: { ...vm.spec, username: info.username } } : {}),
      region: info.region || vm.region, addresses: unique(info.addresses.map(canonicalCloudIp).filter(ip => ip && deps.publicIp(ip))) };
  }

  function reconcilePooledAddress(vm, updated) {
    const address = canonicalCloudIp(vm.lastPooledAddress);
    if (!vm.assetId || !address || updated.addresses.includes(address)) return updated;
    retirePoolAddress(vm);
    return { ...updated, assetId: '', lastPooledAddress: '' };
  }

  function creationStillNeeded(vm, ruleId) {
    if (store.get('instances', vm.id)?.phase !== 'creating') return false;
    const rule = store.get('rules', ruleId);
    if (!rule?.enabled) {
      setPhase(vm, 'creating', '规则已暂停，等待恢复', now() + 30 * SECOND);
      return false;
    }
    const profile = rule.profiles.find(item => item.accountId === vm.accountId);
    if (rule.primaryAccountTarget && profile?.role !== 'primary') {
      cancelUnsubmittedCreation(vm, rule, '账号已移至备用组，已取消尚未提交的创建');
      return false;
    }
    const plan = preview(rule, undefined, undefined, 0, false);
    const adopted = plan.probes.length && considerSyncedMachines(rule, plan);
    if (plan.syncing || plan.waitingForSynced || adopted || !plan.probes.length) {
      const message = plan.syncing ? '等待云账号同步完成' : plan.waitingForSynced || adopted ? '等待已同步实例完成探针验收' : '等待可用探针后补机';
      setPhase(vm, 'creating', message, now() + 15 * SECOND);
      return false;
    }
    if (plan.initializationIssues.has(vm.accountId)) {
      cancelUnsubmittedCreation(vm, rule, '此账号有实例的初始化待处理，已取消尚未提交的创建');
      return false;
    }
    if (!instanceProbeSet(rule, deps.readState(['ipPools', 'probes']), vm, rule.checkType === 'ping').length) {
      cancelUnsubmittedCreation(vm, rule, '目标备用池暂无可用探针，已取消尚未提交的创建');
      store.save('rules', { ...rule, due: now() });
      return false;
    }
    const stock = plan.stock?.get(vm.accountId);
    const enough = plan.perAccountTarget
      ? profile?.role === 'backup' ? plan.backupRoom < 0 : stock && stock.available + stock.pending > plan.perAccountTarget
      : plan.available + plan.pending - 1 >= plan.target;
    if (!profile || enough) {
      cancelUnsubmittedCreation(vm, rule, '备用机数量已达标，已取消尚未提交的创建');
      return false;
    }
    if (!creationRegions(rule, profile, now()).ready.includes(vm.region)) {
      store.transaction(() => {
        cancelUnsubmittedCreation(vm, rule, '区域优先顺序已重新评估，按当前可用区域重新排队');
        store.save('rules', { ...rule, due: now() });
      });
      return false;
    }
    return true;
  }

  function recordRecoveredCreation(vm, info) {
    const phase = vm.managed ? 'provisioning' : info.status;
    setPhase(withRemote(vm, info), phase, '已找到原创建请求对应的云端实例', vm.managed ? now() : 0, { creationMissingAt: null });
  }

  function recheckCreation(vm, account, rule, detail) {
    const deleting = isDeletingUnconfirmedCreation(vm);
    const time = now();
    const confirmAt = creationConfirmAt(vm);
    const overdue = time >= confirmAt;
    const failures = detail ? (vm.stepErrors || 0) + 1 : 0;
    const currentAccount = store.get('accounts', account.id);
    const firstMissing = overdue && !detail ? vm.creationMissingAt || time : null;
    const due = detail
      ? Math.max(time + Math.min(120, 20 * failures) * SECOND,
        ['limited', 'proxy_error', 'api_unavailable', 'clock_error'].includes(currentAccount?.phase) ? currentAccount.due : 0)
      : firstMissing ? firstMissing + CREATION_LOOKUP_INTERVAL : Math.min(confirmAt, time + CREATION_LOOKUP_INTERVAL);
    const message = detail ? detail + '，等待再次核对创建结果'
      : firstMissing ? '首次复核未找到云端实例，等待第二次确认'
        : '暂未查到云端实例，等待云商确认创建结果';
    setPhase(vm, deleting ? 'deleting' : overdue ? 'uncertain' : 'creating', message, due,
      { submitted: true, creationMissingAt: firstMissing, stepErrors: failures });
    if (detail && overdue) event('uncertain', message, { account, vm, rule, notify: true, dedupe: vm.id });
  }

  async function reconcileCreation(vm, api, account, rule) {
    const info = await remote(vm, api);
    if (info) {
      recordRecoveredCreation(vm, info);
      return;
    }
    await confirmMissingCreation(vm, api, account, rule);
  }

  async function confirmMissingCreation(vm, api, account, rule) {
    if (now() < creationConfirmAt(vm) || !vm.creationMissingAt || now() - vm.creationMissingAt < CREATION_LOOKUP_INTERVAL) {
      recheckCreation(vm, account, rule);
      return;
    }
    if (!isDeletingUnconfirmedCreation(vm)) {
      closeMissingCreation(vm, api, account, rule);
      return;
    }
    if (api.cleanupCreate && !await api.cleanupCreate(vm)) {
      setPhase(vm, 'deleting', '正在核对 Azure 创建时分配的网络资源', now() + CREATION_LOOKUP_INTERVAL);
      return;
    }
    finishDeletion(vm, account, rule, '两次核对均未找到云端实例，已清理创建记录');
  }

  function closeMissingCreation(vm, api, account, rule) {
    const message = '两次复核均未找到云端实例，已清理创建记录';
    if (api.cleanupCreate) {
      setPhase(vm, 'creating', '两次复核均未找到云端实例，等待清理创建网络资源', now(), {
        cloudOperation: '', pollCreation: false, creationMissingAt: null, createCleanup: { message, kind: 'missing' }
      });
      return;
    }
    finishFailedCreate(vm, account, rule, { message, kind: 'missing' });
  }

  async function create(vm, api, account, rule) {
    if (vm.createCleanup) {
      if (await api.cleanupCreate(vm)) {
        finishFailedCreate(vm, account, rule, vm.createCleanup);
      } else if (vm.createCleanup.kind === 'missing') {
        const info = await remote(vm, api);
        if (!info) throw new CloudError(0);
        recordRecoveredCreation({ ...vm, createCleanup: null }, info);
      } else throw new CloudError(0);
      return;
    }
    if (rule && !creationStillNeeded(vm, rule.id)) return;
    if (['aws', 'gcp', 'digitalocean'].includes(vm.provider) && !vm.spec.sshKey && !vm.spec.keyName) {
      const { publicKey, privateKey } = await generateSshKey('rsa', { modulusLength: 2048 });
      const { n, e } = publicKey.export({ format: 'jwk' });
      const pack = bytes => {
        const length = Buffer.alloc(4);
        length.writeUInt32BE(bytes.length);
        return Buffer.concat([length, bytes]);
      };
      const int = value => {
        const data = Buffer.from(value, 'base64url');
        return data[0] & 0x80 ? Buffer.concat([Buffer.alloc(1), data]) : data;
      };
      const sshKey = 'ssh-rsa ' + Buffer.concat([pack(Buffer.from('ssh-rsa')), pack(int(e)), pack(int(n))]).toString('base64') + ' nurossh';
      vm = { ...vm, spec: { ...vm.spec, sshKey }, privateKeyEnc: deps.encrypt(privateKey.export({ format: 'pem', type: 'pkcs1' })) };
    }
    const deferred = new Error('创建延后');
    let orderQuote;
    const approveQuote = price => {
      const latestRule = rule && store.get('rules', rule.id);
      const cap = vm.spec.priceLimit;
      if (cap && price.upfront > cap || vm.spec.approvedUpfront !== undefined && price.upfront > vm.spec.approvedUpfront
        || latestRule?.monthlyBudget && ruleMonthlyCost(latestRule,
        store.ruleInstances(latestRule.id).filter(item => item.id !== vm.id)) + price.monthly > latestRule.monthlyBudget) {
        throw new CloudError(400, 'tencent_price');
      }
      orderQuote = price;
    };
    const beforeMutation = () => {
      if (rule && !creationStillNeeded(vm, rule.id)) throw deferred;
      if (orderQuote) approveQuote(orderQuote);
      vm = setPhase(vm, 'creating', '已提交创建请求', now() + 20 * SECOND, {
        submitted: true, submittedAt: now(), ...(orderQuote ? { monthlyPrice: orderQuote.monthly, orderUpfront: orderQuote.upfront } : {})
      });
    };
    try {
      const info = await api.create({ ...vm.spec, region: vm.region }, vm.name, vm.passwordEnc ? deps.decrypt(vm.passwordEnc) : '', vm.id, beforeMutation, approveQuote);
      setPhase(withRemote(vm, info), 'provisioning', '云端已接收，等待开机', now() + 5 * SECOND);
    } catch (error) {
      if (error === deferred || TERMINAL.includes(store.get('instances', vm.id)?.phase)) return;
      await failCreate(vm, api, account, rule, error);
    }
  }

  async function failCreate(vm, api, account, rule, error) {
    const kind = delayError(error);
    if (vm.submitted && !vm.remoteId && ['uncertain', 'conflict', 'proxy_error'].includes(kind)) {
      updateProxyStatus(account, error);
      recheckCreation(vm, account, rule, publicError(error));
      event('uncertain', '创建回执待确认。' + publicError(error), { account, rule, vm, dedupe: vm.id + ':create' });
      return;
    }
    if (['uncertain', 'conflict', 'api_cooldown'].includes(kind)) throw error;
    if (!vm.submitted && ['limited', 'proxy_error', 'proxy_missing'].includes(kind)) throw error;
    const message = publicError(error);
    if (accountBlocked(kind) || kind === 'limited') updateAccountStatus(account, kind, message, error);
    updateProxyStatus(account, error);
    if (vm.cloudOperation) {
      const info = await remote(vm, api);
      if (info) {
        const current = withRemote({ ...vm, cloudOperation: '', pollCreation: false }, info);
        const detail = '云商报告创建失败，但原实例仍存在';
        const canReclaim = failedProvisioning(current, rule);
        setPhase(current, canReclaim ? 'provisioning' : 'held', detail + (canReclaim ? '，将继续核对公网地址' : '，已保留待核对'),
          canReclaim ? now() : 0, { held: !canReclaim, creationMissingAt: null });
        event('uncertain', detail, { account, rule, vm: current, notify: true, dedupe: vm.id });
        return;
      }
    }
    if (api.cleanupCreate && vm.submitted && kind !== 'ipv6_subnet') {
      setPhase(vm, 'creating', message + '，等待核对本次创建的网络资源', now(),
        { cloudOperation: '', pollCreation: false, createCleanup: { message, kind } });
      return;
    }
    finishFailedCreate(vm, account, rule, { message, kind });
  }

  function finishFailedCreate(vm, account, rule, { message, kind }) {
    store.transaction(() => {
      setPhase(vm, 'failed', message, 0, { cloudOperation: '', createCleanup: null, creationMissingAt: null,
        passwordEnc: null, privateKeyEnc: null });
      if (rule) {
        const live = get('rules', rule.id);
        const matchingRevision = vm.ruleRevision ? vm.ruleRevision === live.revision : vm.created >= live.updated;
        const routeCooldowns = matchingRevision && ['capacity', 'quota', 'price_limit', 'image_incompatible', 'invalid'].includes(kind)
          ? coolCreationRoute(live, vm, message, ['price_limit', 'image_incompatible', 'invalid'].includes(kind) ? 30 : 5, kind)
          : live.routeCooldowns;
        store.save('rules', { ...live, routeCooldowns, due: matchingRevision ? now() + 10 * SECOND : now() });
      }
      event('failed', message, { account, rule, vm, notify: true, dedupe: kind + ':' + vm.region });
    });
  }

  function launchInitialization(vm, rule, address) {
    if (vm.initStarted) {
      if (!runningInitializations.has(vm.id)) setPhase(vm, 'held', '初始化结果未确认，请检查自动化记录后重试', 0, { initializationBlocked: true });
      return;
    }
    const saved = setPhase(vm, 'initializing', '正在执行初始化任务', now() + 30 * SECOND, { initStarted: true, check: null, failures: 0 });
    runningInitializations.add(vm.id);
    void Promise.resolve().then(() => {
      if (store.get('instances', vm.id)) return deps.initialize(rule.taskId, saved, address);
    }).then(() => {
      const current = store.get('instances', vm.id);
      if (current?.phase === 'initializing') setPhase(current, 'verifying', '初始化完成，等待探针复验', now(), { initialized: true, probeAfter: now() });
    })
      .catch(error => {
        const current = store.get('instances', vm.id);
        if (current?.phase !== 'initializing') return;
        const reason = text(error?.message, 500) || '请查看自动化运行记录';
        const message = '初始化失败，IP 未入池。' + reason;
        setPhase(current, 'held', message, 0, { initializationBlocked: true });
        event('failed', message, { rule, vm, notify: true, dedupe: vm.id + ':' + reason });
      }).finally(() => runningInitializations.delete(vm.id));
  }

  function prepareFailoverCheck(vm, state) {
    const reserved = failoverCandidates(state);
    if (vm.addresses.some(ip => reserved.has(ip))) {
      // A leased candidate can be rebooting during automation. Drop any
      // overlapping checks, then collect new evidence once the lease ends.
      setPhase(vm, 'verifying', '故障切换临时占用，结束后重新检查', now() + 10 * SECOND, {
        waitingFailover: true, check: null, targetFailure: null, sharedCheckDeadline: null, failures: 0,
        monitoring: Boolean(vm.monitoring || vm.phase === 'ready' || vm.phase === 'in_service')
      });
      return null;
    }
    const released = releasedAfterCheck(state, vm, now());
    if (vm.waitingFailover || released) {
      const after = vm.waitingFailover ? now() : released;
      vm = setPhase(vm, 'verifying', '故障切换已结束，正在重新检查', now(), {
        waitingFailover: false, probeAfter: after, failures: 0, sharedCheckDeadline: null,
        check: vm.check?.startedAt >= after ? vm.check : null,
        targetFailure: vm.targetFailure?.startedAt >= after ? vm.targetFailure : null,
        monitoring: Boolean(vm.monitoring || vm.phase === 'ready' || vm.phase === 'in_service')
      });
    }
    return vm;
  }

  function verify(vm, rule, account, state) {
    const ping = rule.checkType === 'ping';
    const previous = vm.observationOnly ? vm.verifiedAddress : vm.lastPooledAddress;
    const address = net.isIP(previous) === rule.family && vm.addresses.includes(previous)
      ? previous : vm.addresses.find(ip => net.isIP(ip) === rule.family);
    if (!address) {
      setPhase(vm, 'provisioning', '公网地址缺失，等待重新查询云端', now() + 15 * SECOND,
        { check: null, targetFailure: null, sharedCheckDeadline: null, monitoring: false, failures: 0, probeAfter: now() });
      return;
    }
    const destinationPoolId = vm.poolId || rule.poolId;
    const pool = state.ipPools.find(item => item.id === destinationPoolId);
    const probes = probeSet(destinationPoolId === rule.poolId ? rule : { ...rule, probeIds: [] }, state, pool, ping);
    if (!probes.length) {
      const message = !pool ? '目标备用池已删除，IP 未入池'
        : pool.enabled === false ? '目标备用池已停用，等待重新启用' : '等待目标池的在线探针';
      setPhase(vm, 'verifying', message, now() + 30 * SECOND, { check: null });
      return;
    }
    const check = vm.check;
    const config = cloudProbeConfig(rule);
    const time = now();
    const interval = (rule.interval ?? DEFAULT_CLOUD_CHECK_INTERVAL) * SECOND;
    const localCheck = check && check.address === address && JSON.stringify(check.config) === JSON.stringify(config) && check.probeIds.join() === probes.join();
    const localSuccess = localCheck && (cloudPingSucceeded(check) || probes.every(id => check.reports[id] === true));
    const localFailure = localCheck && probes.every(id => check.reports[id] === false);
    const shared = localSuccess ? null : sharedCloudTargetCheck(checkTargetsFor(address), address, state.probes, probes, config, time,
      Math.max(vm.probeAfter || 0, localFailure ? check.startedAt : 0));
    if (shared?.failure && shared.failure.startedAt > (vm.verifiedAt || 0)) {
      repairFailedAddress({ ...vm, targetFailure: shared.failure }, rule, account, true);
      return;
    }
    if (!localCheck && !shared?.healthy) {
      const waitUntil = shared?.pendingUntil && Math.min(shared.pendingUntil, vm.sharedCheckDeadline || time + interval);
      if (waitUntil > time) {
        setPhase(vm, 'verifying', '等待检查目标报告 ' + address, Math.min(time + 5 * SECOND, waitUntil),
          { check: null, sharedCheckDeadline: vm.sharedCheckDeadline || waitUntil });
        return;
      }
      const next = newCloudCheck(address, probes, config, now());
      setPhase(vm, 'verifying', '等待探针检查 ' + address, next.deadline, { check: next, sharedCheckDeadline: null, failures: check ? 0 : vm.failures || 0 });
      return;
    }
    if (!shared?.healthy && !localSuccess && Object.keys(check.reports).length !== probes.length) {
      if (now() < check.deadline) return;
      setPhase(vm, 'verifying', '探针缺报，重新等待验收', now() + 30 * SECOND, { check: null, failures: 0 });
      event('uncertain', '探针缺报，已保留实例等待复查', { rule, vm, notify: true, dedupe: vm.id + ':probe' });
      return;
    }
    if (shared?.healthy || localSuccess) {
      const nextCheck = shared?.healthy ? Math.min(time + interval, shared.healthy.expiresAt)
        : ping ? Math.max(time, (check.startedAt ?? time) + interval) : time + interval;
      const verifiedAt = Math.max(vm.verifiedAt || 0, shared?.healthy?.observedAt || time);
      const message = shared?.healthy ? '复用检查目标，验收通过' : '探针验收通过';
      const accepted = { check: null, sharedCheckDeadline: null, monitoring: false, failures: 0, verifiedAt, syncedAdoption: false, targetFailure: null };
      const use = !vm.monitoring || vm.observationOnly ? stateUse(vm, state, address) : null;
      if (use?.used && rule.targetMode === 'instances') {
        setPhase(vm, 'in_service', 'IP 在用或被保留，' + message, nextCheck, { ...accepted, observationOnly: true, verifiedAddress: address });
        return;
      }
      if (use) {
        if (use.used) {
          setPhase(vm, 'allocated', '地址已被占用，本次验收未发布到备用池', 0, { check: null, monitoring: false });
          return;
        }
        if (use.pools.some(id => id !== destinationPoolId) && !(vm.recheckingPool && use.pools.includes(destinationPoolId))) {
          setPhase(vm, 'held', '地址已关联其他备用池，已保留实例', 0, { check: null, monitoring: false });
          return;
        }
        const existing = state.ipAssets.find(item => canonicalCloudIp(item.address) === address);
        if (store.ownedAddress(address, vm.id) || existing?.cloudInstanceId && existing.cloudInstanceId !== vm.id
          || existing?.cloudSuspendedBy && existing.cloudSuspendedBy !== vm.id) {
          setPhase(vm, 'held', '公网地址已登记给另一台实例，请核对后再加入备用池', 0, { check: null, monitoring: false });
          event('uncertain', '检测到实例公网地址重复，已保留待核对', { account, rule, vm, notify: true, dedupe: vm.id });
          return;
        }
        if (rule.taskId && !vm.initialized) {
          launchInitialization(vm, rule, address);
          return;
        }
        const reason = existing?.enabled === false && existing.cloudSuspendedBy !== vm.id ? '对应 IP 资产已停用'
          : pool.assetIds?.length >= 5000 && !pool.assetIds.includes(existing?.id) ? '目标备用池已满' : '';
        if (reason) {
          setPhase(vm, 'awaiting_verification', reason + '，等待重新入池', now() + MINUTE, { check: null, failures: 0 });
          event('held', reason + '，IP 未入池', { account, rule, vm, notify: true, dedupe: vm.id + ':' + reason });
          return;
        }
        const assetId = deps.publish(destinationPoolId, address, vm);
        vm = { ...vm, assetId, lastPooledAddress: address };
        event('success', '探针验收通过，IP 已加入备用池', { account, rule, vm, notify: true });
      }
      setPhase(vm, 'ready', message, nextCheck, { ...accepted, observationOnly: false, verifiedAddress: address });
      return;
    }
    if (!probes.every(id => check.reports[id] === false)) {
      setPhase(vm, 'verifying', '探针结果不一致，等待复查', now() + MINUTE, { check: null, failures: 0 });
      event('uncertain', '探针结果不一致，已保留实例等待复查', { rule, vm, notify: true, dedupe: vm.id + ':split' });
      return;
    }
    if (ping && !instanceProbeSet(rule, state, vm).length) {
      setPhase(vm, 'verifying', '等待所有探针恢复后复查', now() + 30 * SECOND, { check: null, failures: 0 });
      return;
    }
    const failures = (vm.failures || 0) + 1;
    const requiredFailures = ping ? 1 : rule.failuresRequired || 2;
    if (failures < requiredFailures) {
      setPhase(vm, 'verifying', `探针连续失败 ${failures}/${requiredFailures} 轮，等待复查`, now() + 30 * SECOND, { check: null, failures });
      return;
    }
    repairFailedAddress(vm, rule, account, false);
  }

  function repairFailedAddress(vm, rule, account, fromTarget) {
    const source = fromTarget ? '已复用检查目标对同一 IP 的失败结果' : '备用地址多轮验收均失败';
    const failedAddress = vm.targetFailure?.address || vm.check?.address || vm.addresses.find(ip => net.isIP(ip) === rule.family);
    if (failedAddress) {
      if (vm.assetId && failedAddress === canonicalCloudIp(vm.lastPooledAddress)) retirePoolAddress(vm);
      else if (!store.ownedAddress(failedAddress, vm.id)) deps.suspendPoolAddresses([failedAddress], vm.id);
    }
    if (vm.held || !rule.profiles.some(profile => profile.accountId === vm.accountId) || !canAutoReclaim(vm)) {
      setPhase(vm, 'held', source + '，实例已保留', 0,
        { check: null, sharedCheckDeadline: null, monitoring: false, targetFailure: null });
      event('unhealthy', !canAutoReclaim(vm) ? '同步实例未通过验收，已撤下备用 IP。允许自动退还后可重新检查' : '托管地址未通过验收，机器已保留',
        { account, rule, vm, notify: true, dedupe: vm.id });
      return;
    }
    const quarantine = setPhase(vm, 'unhealthy', source, 0, { check: null, sharedCheckDeadline: null, monitoring: false });
    event('unhealthy', source, { account, rule, vm, notify: true, dedupe: vm.id });
    const repairAction = cloudRepairAction(vm.provider, rule.family, rule.repair, vm.rotations, rule.rotationLimit);
    if (repairAction) scheduleAction(quarantine, repairAction, true, failedAddress);
  }

  function repairEvidenceIsCurrent(vm, rule, probes, state) {
    const evidence = vm.targetFailure;
    const config = cloudProbeConfig(rule);
    if (evidence && (evidence.expiresAt <= now() || evidence.startedAt < (vm.probeAfter || 0) || !vm.addresses.includes(evidence.address)
      || !matchesCloudTargetFailure(evidence, deps.readTarget?.(evidence.targetId), config, probes))) return false;
    const address = evidence?.address || vm.operation?.failedAddress || vm.operation?.oldAddresses.find(ip => net.isIP(ip) === rule.family);
    const reserved = failoverCandidates(state);
    if (!address || vm.addresses.some(ip => reserved.has(ip))
      || releasedAfterCheck(state, vm, now()) > (evidence?.startedAt ?? vm.operation?.started)) return false;
    const since = evidence?.observedAt ?? vm.operation?.started;
    const shared = sharedCloudTargetCheck(checkTargetsFor(address), address, state.probes, probes, config, now(), 0);
    return !shared?.healthy || shared.healthy.observedAt < since;
  }

  function resetTargetFailure(vm) {
    const phase = vm.held ? 'held' : 'verifying';
    setPhase(vm, phase, vm.held ? '实例已设为人工保留' : '原检查目标结果已失效，重新验收', vm.held ? 0 : now(),
      { targetFailure: null, operation: null, check: null, sharedCheckDeadline: null, failures: 0, monitoring: false });
  }

  function processTargetFailure(vm, rule, account, state) {
    const probes = instanceProbeSet(rule, state, vm);
    if (vm.held || !vm.targetFailure || !repairEvidenceIsCurrent(vm, rule, probes, state)) {
      resetTargetFailure(vm);
    } else {
      repairFailedAddress(vm, rule, account, true);
    }
  }

  function deferDeleteConfirmation(vm, account, rule, detail) {
    const message = detail + '，后台将继续核对删除结果';
    setPhase(vm, 'uncertain', message, now() + CREATION_RECHECK_INTERVAL, { operation: { ...vm.operation, missing: false } });
    event('uncertain', message, { account, rule, vm, notify: true, dedupe: vm.id + ':delete' });
  }

  function finishDeletion(vm, account, rule, message) {
    retirePoolAddress(vm, true);
    setPhase(vm, 'deleted', message, 0, { operation: null, targetFailure: null, creationMissingAt: null,
      ...(!vm.remoteId ? { passwordEnc: null, privateKeyEnc: null } : {}) });
    if (vm.operation.cancelingCreation || isDeletingUnconfirmedCreation(vm)) {
      const current = rule && store.get('rules', rule.id);
      if (current?.enabled) store.save('rules', { ...current, due: now() });
    }
    if (vm.operation.automatic && isAutomaticCreation(vm) && !vm.verifiedAt && !vm.assetId) {
      const current = store.get('rules', vm.ruleId);
      if (current?.enabled && current.revision === vm.operation.ruleRevision) {
        const detail = vm.operation.provisioningFailed ? '上一台实例未获所需公网地址' : '上一台实例的公网地址未通过验收';
        const routeCooldowns = (!vm.ruleRevision || vm.ruleRevision === current.revision)
          && !regionUnavailable(creationRouteBlock(current, vm.accountId, vm.region, now()))
          ? coolCreationRoute(current, vm, detail + '，稍后重试该区域', VERIFICATION_RETRY_DELAY / MINUTE, 'verification') : current.routeCooldowns;
        store.save('rules', { ...current, routeCooldowns, due: now() });
      }
    }
    event('deleted', message, { account, rule, vm, notify: true });
  }

  function coolCreationRoute(rule, vm, message, minutes, kind) {
    return { ...rule.routeCooldowns, [vm.accountId + ':' + vm.region]: { kind, message, until: now() + minutes * MINUTE } };
  }

  function holdTencentInstance(vm, rule, account, message) {
    retirePoolAddress(vm);
    setPhase(vm, 'held', message, 0, { held: true, operation: null, check: null, targetFailure: null, monitoring: false });
    if (vm.status === 'restricted') updateAccountStatus(account, 'restricted', message);
    event('held', message, { account, rule, vm, notify: true, dedupe: vm.id + ':tencent-hold' });
  }

  function rejectTencentDeletion(vm, rule, account, message) {
    const op = vm.operation;
    if (op.automatic || op.deleteStage === 'TerminateInstances' || !['RUNNING', 'STOPPED'].includes(vm.cloudState)) {
      holdTencentInstance(vm, rule, account, message);
      return;
    }
    const recheck = op.sent && vm.status === 'running' && rule && !vm.held;
    setPhase(vm, recheck ? 'provisioning' : op.priorPhase, message, recheck ? now() : now() + 30 * SECOND,
      { operation: null, targetFailure: null, ...(recheck ? { probeAfter: now(), check: null, monitoring: false } : {}) });
    event('failed', message, { account, rule, vm, notify: true, dedupe: vm.id + ':return' });
  }

  async function continueTencentDeletion(vm, info, api, account, rule) {
    const op = vm.operation;
    const current = withRemote(vm, info);
    if (current.status === 'restricted') {
      holdTencentInstance(current, rule, account, '腾讯云限制了原实例，请在控制台核对');
      return true;
    }
    const matchesRequest = op.deleteStage && current.cloudLatestAction === op.deleteStage
      && (current.cloudLatestRequestId === op.cloudRequestId && op.cloudRequestId
        || (!op.cloudRequestId && Date.parse(current.cloudLatestStartedAt) >= op.sentAt - 5000));
    if (matchesRequest && current.cloudLatestState === 'FAILED') {
      rejectTencentDeletion(current, rule, account, (op.deleteStage === 'IsolateInstances' ? '腾讯云退还实例失败' : '腾讯云销毁实例失败')
        + (current.cloudLatestRequestId ? '（' + current.cloudLatestRequestId + '）' : ''));
      return true;
    }
    if (current.cloudLatestState === 'OPERATING') return false;
    const noReceipt = !matchesRequest && !op.accepted && now() - op.sentAt >= TENCENT_DELETE_RECHECK;
    if (op.deleteStage === 'IsolateInstances' && ['RUNNING', 'STOPPED'].includes(current.cloudState)
      && noReceipt && !op.returnRetried && (!op.automatic || store.get('rules', vm.ruleId)?.enabled)) {
      setPhase(current, 'deleting', '云端尚未退还，等待复核后重试一次', now(), {
        operation: { ...op, sent: false, missing: false, returnRetried: true }
      });
      return true;
    }
    const retryDestroy = op.deleteStage === 'TerminateInstances' && noReceipt && !op.destroyRetried;
    if (current.cloudState !== 'SHUTDOWN' || op.deleteStage !== 'IsolateInstances' && !retryDestroy) return false;
    let live = vm;
    try {
      const result = await api.action(current, 'delete', update => {
        live = setPhase(current, 'deleting', '已提交彻底销毁，等待云端确认', now() + 8 * SECOND, {
          operation: { ...op, ...update, sentAt: now(), missing: false, cloudRequestId: '', accepted: false,
            destroyRetried: Boolean(retryDestroy) }
        });
      });
      store.save('instances', { ...live, cloudRequestId: result.RequestId, operation: { ...live.operation, cloudRequestId: result.RequestId, accepted: true } });
    } catch (error) {
      const kind = delayError(error);
      if (['limited', 'proxy_error', 'proxy_missing', 'api_cooldown'].includes(kind)) {
        store.save('instances', { ...live, operation: op });
      } else if (!['uncertain', 'conflict', 'missing'].includes(kind)) {
        if (accountBlocked(kind)) updateAccountStatus(account, kind, publicError(error));
        holdTencentInstance(live, rule, account, publicError(error));
        return true;
      }
      throw error;
    }
    return true;
  }

  async function prepareTencentPassword(vm, api, account, rule) {
    const setup = vm.passwordSetup;
    const resuming = Boolean(setup?.resumeStarted);
    const started = resuming ? setup.resumeStarted : setup?.started;
    const requestId = resuming ? setup.resumeRequestId : setup?.requestId;
    const action = resuming ? 'StartInstances' : 'ResetInstancesPassword';
    const matched = requestId ? vm.cloudLatestRequestId === requestId
      : Boolean(started && vm.cloudLatestAction === action && Date.parse(vm.cloudLatestStartedAt) >= started - 5000);
    const passwordSet = resuming || matched && vm.cloudLatestState === 'SUCCESS';
    if (passwordSet && vm.status === 'running' && !(resuming && matched && vm.cloudLatestState === 'FAILED')) {
      return { ...vm, passwordSetup: { ...setup, ready: true } };
    }
    const needsStart = passwordSet && !resuming && vm.cloudState === 'STOPPED';
    if (!setup || needsStart && (!vm.ruleId || rule?.enabled)) {
      return submitTencentPasswordStep(vm, api, account, rule, needsStart);
    }
    if (needsStart) {
      setPhase(vm, 'awaiting_verification', '密码已设置，等待规则恢复后开机', now() + 30 * SECOND);
      return null;
    }
    if (matched && vm.cloudLatestState === 'FAILED' || now() - started >= 10 * MINUTE) {
      holdTencentInstance(vm, rule, account, resuming ? '密码设置后未能恢复开机，请在腾讯云控制台核对'
        : '实例密码设置结果待核对，请在腾讯云控制台检查');
      return null;
    }
    setPhase(vm, 'provisioning', resuming ? '正在核对密码设置后的开机结果' : '正在核对腾讯云密码设置结果', now() + 15 * SECOND);
    return null;
  }

  async function submitTencentPasswordStep(vm, api, account, rule, start) {
    let live = vm;
    const submitted = () => {
      const passwordSetup = start ? { ...vm.passwordSetup, resumeStarted: now() } : { started: now() };
      live = setPhase(vm, 'provisioning', start ? '密码已设置，等待腾讯云恢复开机' : '已提交密码设置，等待腾讯云确认',
        now() + 8 * SECOND, { passwordSetup });
    };
    try {
      const result = await (start ? api.action(vm, 'start', submitted) : api.resetPassword(vm, deps.decrypt(vm.passwordEnc), submitted));
      const idField = start ? 'resumeRequestId' : 'requestId';
      store.save('instances', { ...live, passwordSetup: { ...live.passwordSetup, [idField]: result.RequestId } });
    } catch (error) {
      const kind = delayError(error);
      if (['limited', 'proxy_error', 'proxy_missing', 'api_cooldown'].includes(kind)) {
        store.save('instances', { ...live, passwordSetup: vm.passwordSetup });
      } else if (start && kind === 'conflict' && now() - vm.passwordSetup.started < 10 * MINUTE) {
        setPhase(vm, 'provisioning', '腾讯云仍在处理上一项操作，稍后重新开机', now() + 15 * SECOND);
        return null;
      } else if (!['uncertain', 'conflict'].includes(kind)) {
        if (accountBlocked(kind)) updateAccountStatus(account, kind, publicError(error));
        holdTencentInstance(vm, rule, account, (start ? '密码设置后开机失败。' : '实例密码设置失败。') + publicError(error));
        return null;
      }
      throw error;
    }
    return null;
  }

  async function runOperation(vm, api, account, rule) {
    let op = vm.operation;
    if (!op) return;
    if (!op.sent) {
      const initialState = op.automatic && inventoryState();
      const recoveryProbes = (currentRule, state) => instanceProbeSet(currentRule, state, vm, op.provisioningFailed && currentRule.checkType === 'ping');
      const initialProbes = op.automatic && rule?.enabled ? recoveryProbes(rule, initialState) : [];
      if (op.automatic && (!rule?.enabled || !initialProbes.length)) {
        setPhase(vm, vm.phase, '等待补机规则和验收探针恢复', now() + 30 * SECOND);
        return;
      }
      if (op.automatic && !op.provisioningFailed && !repairEvidenceIsCurrent(vm, rule, initialProbes, initialState)) {
        resetTargetFailure(vm);
        return;
      }
      if (op.automatic && (now() - op.started > 5 * MINUTE || op.ruleRevision && rule.revision !== op.ruleRevision)) {
        setPhase(vm, op.provisioningFailed ? 'provisioning' : 'verifying', '原检测证据或规则已变更，重新验收后再决定', now(),
          { operation: null, targetFailure: null, check: null, failures: 0 });
        return;
      }
      const info = await remote(vm, api);
      if (!info) {
        if (isDeletingUnconfirmedCreation(vm)) {
          await confirmMissingCreation(vm, api, account, rule);
          return;
        }
        if (!op.missing) {
          setPhase(vm, vm.phase, '云端暂未找到实例，等待第二次确认', now() + 15 * SECOND, { operation: { ...op, missing: true } });
          return;
        }
        const message = vm.remoteId ? '云端已确认实例不存在' : '两次核对均未找到云端实例，已清理创建记录';
        if (op.kind === 'delete') {
          finishDeletion(vm, account, rule, message);
          return;
        }
        retirePoolAddress(vm, true);
        setPhase(vm, 'missing', message, 0, { operation: null, targetFailure: null,
          ...(!vm.remoteId ? { passwordEnc: null, privateKeyEnc: null } : {}) });
        event('missing', message, { account, rule, vm, notify: true });
        return;
      }
      const current = withRemote(vm, info);
      if (current.provider === 'tencent' && ['restricted', 'launch_failed'].includes(current.status)) {
        holdTencentInstance(current, rule, account, current.status === 'restricted'
          ? '腾讯云限制了原实例，请在控制台核对' : '腾讯云报告原实例启动失败，请在控制台核对');
        return;
      }
      const state = inventoryState();
      const latestRule = op.automatic ? store.get('rules', rule.id) : rule;
      const latestProbes = op.automatic && latestRule?.enabled ? recoveryProbes(latestRule, state) : [];
      if (op.automatic && (!latestRule?.enabled || !latestProbes.length)) {
        setPhase(vm, vm.phase, '规则或探针状态已变更，暂缓云操作', now() + 30 * SECOND);
        return;
      }
      if (op.automatic && op.ruleRevision && latestRule.revision !== op.ruleRevision && !vm.targetFailure) {
        setPhase(current, op.provisioningFailed ? 'provisioning' : 'verifying', '补机规则已变更，重新验收后再决定', now(), { operation: null, check: null, failures: 0 });
        return;
      }
      if (op.automatic && !canAutoReclaim(current)) {
        holdTencentInstance(current, latestRule, account, '实例等待授权自动退还和销毁');
        return;
      }
      if (vm.targetFailure && op.ruleRevision && latestRule.revision !== op.ruleRevision) {
        resetTargetFailure(vm);
        return;
      }
      if (op.provisioningFailed && !failedProvisioning(current, latestRule)) {
        setPhase(current, 'provisioning', '云端实例状态已变化，重新核对公网地址', now(), { operation: null, pollCreation: false, probeAfter: now() });
        return;
      }
      if (op.automatic && !op.provisioningFailed && !repairEvidenceIsCurrent(current, latestRule, latestProbes, state)) {
        resetTargetFailure(current);
        return;
      }
      if (op.automatic && !op.provisioningFailed && current.status !== 'running') {
        setPhase(current, 'held', '云端实例当前未运行，已保留等待人工核对', 0, { operation: null, targetFailure: null });
        return;
      }
      const stateReason = cloudInstanceActionReason(publicVm({ ...current, managed: current.managed || op.automatic, phase: op.priorPhase, operation: null }), op.kind);
      if (stateReason) {
        const phase = current.status === 'running' ? rule ? 'provisioning' : 'running'
          : current.status === 'stopped' ? 'stopped' : 'uncertain';
        const message = '云端状态已变化，已取消操作。' + stateReason;
        if (current.status === 'stopped') deps.suspendPoolAddresses(current.addresses, current.id);
        setPhase(current, phase, message, phase === 'provisioning' ? now() : 0, { operation: null, targetFailure: null });
        event('held', message, { account, rule, vm: current });
        return;
      }
      const checkedAddress = op.automatic && (vm.targetFailure?.address || op.failedAddress || op.oldAddresses.find(ip => net.isIP(ip) === rule.family));
      if (op.automatic && !op.provisioningFailed && (!checkedAddress || !current.addresses.includes(checkedAddress))) {
        setPhase(current, 'held', '实例地址已发生变化，等待人工核对', 0, { operation: null, targetFailure: null });
        return;
      }
      const guardedAddresses = unique([...op.oldAddresses, ...current.addresses]);
      const protectInUse = (!op.automatic || op.provisioningFailed) && op.kind !== 'start';
      if (protectInUse && stateUse({ ...current, addresses: guardedAddresses }, state).used) {
        setPhase(current, 'allocated', '地址已被占用，已取消本次云操作', 0, { operation: null, targetFailure: null });
        return;
      }
      op = { ...op, missing: false, oldAddresses: current.addresses };
      vm = { ...current, creationMissingAt: null };
      const beforeMutation = rotation => {
        const latest = inventoryState();
        if (protectInUse && stateUse({ ...vm, addresses: guardedAddresses }, latest).used) throw new CloudError(400, 'operation_address_busy');
        if (op.automatic) {
          const currentRule = store.get('rules', rule.id);
          const probes = currentRule?.enabled ? recoveryProbes(currentRule, latest) : [];
          if (!currentRule?.enabled || !currentRule.profiles.some(profile => profile.accountId === vm.accountId)
            || now() - op.started > 5 * MINUTE || op.ruleRevision && currentRule.revision !== op.ruleRevision
            || !probes.length || !(op.provisioningFailed ? failedProvisioning(vm, currentRule) : repairEvidenceIsCurrent(vm, currentRule, probes, latest))) {
            throw new CloudError(400, 'operation_evidence_changed');
          }
        }
        if (op.kind !== 'start') deps.suspendPoolAddresses(op.kind === 'rotate' ? vm.addresses.filter(net.isIPv4) : vm.addresses, vm.id);
        vm = setPhase(vm, vm.phase, '已向云商提交操作', now() + 8 * SECOND, {
          operation: { ...op, ...rotation, sent: true, sentAt: now() }
        });
      };
      let result;
      try {
        if (op.kind === 'rotate') {
          if (api.restoreRotationAddress) op.requestId ||= randomUUID();
          await api.rotate(vm, beforeMutation, op.requestId);
        }
        else result = await api.action(vm, op.kind, beforeMutation);
      } catch (error) {
        const kind = delayError(error);
        if (op.kind === 'delete' && error?.operationAccepted) {
          vm = store.save('instances', { ...vm, operation: { ...vm.operation, accepted: true } });
        }
        if (kind === 'api_cooldown') throw error;
        if (op.kind === 'delete' && error?.operationAccepted && !['uncertain', 'conflict', 'limited', 'proxy_error'].includes(kind)) {
          setPhase(vm, 'deleting', '云商已受理删除，等待核对实例状态', now() + 8 * SECOND);
          return;
        }
        if (kind === 'address_busy') {
          setPhase(vm, 'allocated', publicError(error), 0, { operation: null });
          return;
        }
        if (kind === 'evidence_changed') {
          setPhase(vm, op.provisioningFailed ? 'provisioning' : 'verifying', publicError(error), now(), { operation: null, targetFailure: null, check: null, failures: 0 });
          return;
        }
        if (op.kind === 'delete' && kind === 'missing') {
          setPhase(vm, vm.phase, '云端已返回不存在，等待核对', now());
          return;
        }
        if (op.kind === 'rotate' && kind === 'rotation_unsupported') {
          if (!op.automatic) {
            const recheck = rule && ['ready', 'verifying'].includes(op.priorPhase);
            setPhase(vm, recheck ? 'verifying' : op.priorPhase, publicError(error), recheck ? now() : 0,
              { operation: null, check: null, failures: 0 });
            event('failed', publicError(error), { account, rule, vm });
            return;
          }
          const info = await remote(vm, api);
          const current = info && withRemote(vm, info);
          if (current?.addresses.length === op.oldAddresses.length && current.addresses.every(ip => op.oldAddresses.includes(ip))) {
            scheduleAction(setPhase(vm, 'unhealthy', '当前实例不支持换 IP，改用重建', 0, { operation: null }), 'delete', true, checkedAddress);
            return;
          }
        }
        if (kind === 'limited' || kind === 'proxy_error') {
          // GCP can accept the action before a polling request fails.
          if (vm.operation.sent && !error.operationAccepted && op.kind !== 'rotate') {
            vm = store.save('instances', { ...vm, operation: { ...vm.operation, sent: false } });
          }
          throw error;
        }
        if (accountBlocked(kind)) updateAccountStatus(account, kind, publicError(error));
        if (vm.provider === 'tencent' && op.kind === 'delete' && ['return_denied', 'instance_state', 'billing', 'permission'].includes(kind)) {
          rejectTencentDeletion(vm, rule, account, publicError(error));
          return;
        }
        if (!['uncertain', 'conflict'].includes(kind) && op.kind !== 'rotate') {
          setPhase(vm, 'uncertain', publicError(error), 0, { operation: null });
          event('failed', publicError(error), { account, rule, vm, notify: true, dedupe: op.kind + ':' + vm.id });
          return;
        }
        if (op.kind === 'delete' && vm.provider !== 'tencent' && vm.operation.sent && kind === 'uncertain' && !vm.operation.accepted) {
          store.save('instances', { ...vm, operation: { ...vm.operation, receiptUnknown: true } });
        }
        throw error;
      }
      if (vm.provider === 'tencent' && vm.operation.deleteStage && result) {
        const message = vm.operation.deleteStage === 'IsolateInstances' ? '已提交退还，等待进入待回收状态' : '已提交彻底销毁，等待云端确认';
        setPhase(vm, 'deleting', message, now() + 8 * SECOND, {
          cloudRequestId: result.RequestId, operation: { ...vm.operation, accepted: true, cloudRequestId: result.RequestId }
        });
      } else if (op.kind === 'delete') {
        setPhase(vm, 'deleting', '云商已受理删除，等待核对实例状态', now() + 8 * SECOND,
          { operation: { ...vm.operation, accepted: true, receiptUnknown: false } });
      }
      if (op.kind === 'reboot') {
        setPhase(vm, 'provisioning', '重启请求已受理，等待实例就绪', now() + 25 * SECOND, { operation: null, monitoring: false });
        event('success', '云商已受理重启请求', { account, rule, vm });
      }
      if (op.kind === 'rotate') {
        store.save('instances', { ...vm, operation: { ...vm.operation, rotationAcceptedAt: now() } });
      }
      return;
    }
    const info = await remote(vm, api);
    const sentAt = op.sentAt || op.started;
    if (op.kind === 'delete' && !info) {
      if (!op.missing) {
        setPhase(vm, vm.phase, '正在复核云端删除结果', now() + 15 * SECOND, { operation: { ...op, missing: true } });
        return;
      }
      finishDeletion(vm, account, rule, '已确认云端实例删除');
      return;
    }
    if (op.kind === 'delete' && vm.provider === 'tencent' && info && await continueTencentDeletion(vm, info, api, account, rule)) return;
    if (op.kind === 'delete' && vm.provider !== 'tencent' && info && !op.accepted && !op.retried
      && (!usesInstanceName(vm.provider) || vm.resourceIdentity)
      && ['running', 'stopped'].includes(info.status) && now() - sentAt >= DELETE_RECEIPT_RECHECK) {
      const current = withRemote(vm, info);
      const canRetry = op.provisioningFailed ? failedProvisioning(current, rule)
        : op.receiptUnknown && (!op.automatic || rule?.enabled && now() - op.started <= 5 * MINUTE);
      if (canRetry) {
        setPhase(current, 'deleting', '云端仍存在，等待复核后重试一次删除', now(), {
          operation: { ...op, sent: false, sentAt: null, missing: false, receiptUnknown: false, retried: true,
            started: op.provisioningFailed ? now() : op.started }
        });
        return;
      }
    }
    if (op.kind === 'rotate' && api.resumeRotation && info?.status === 'stopped'
      && (!op.startSent || now() - (op.startSentAt || op.rotationAcceptedAt || sentAt) >= MINUTE)
      && now() - sentAt < 10 * MINUTE) {
      vm = setPhase(vm, 'rotating', '云端已关机，重新启动获取地址', now() + 10 * SECOND,
        { operation: { ...op, startSent: true, startSentAt: now() } });
      try { await api.resumeRotation(vm); }
      catch (error) {
        if (delayError(error) === 'limited') store.save('instances', { ...vm, operation: { ...vm.operation, startSent: false } });
        throw error;
      }
      store.save('instances', { ...vm, operation: { ...vm.operation, rotationAcceptedAt: now() } });
      return;
    }
    if (op.kind === 'rotate' && api.restoreRotationAddress && info?.status === 'running' && !info.addresses.some(net.isIPv4)
      && now() - sentAt < 10 * MINUTE) {
      const requestId = op.requestId || randomUUID();
      vm = store.save('instances', { ...vm, operation: { ...op, requestId }, message: '正在恢复公网 IPv4', due: now() + 15 * SECOND });
      await api.restoreRotationAddress(vm, requestId, op.accessConfig);
      store.save('instances', { ...vm, operation: { ...vm.operation, rotationAcceptedAt: now() }, stepErrors: 0 });
      return;
    }
    if (info) {
      const updated = withRemote(vm, info);
      const rotationReady = op.kind === 'rotate' && info.status === 'running'
        && updated.addresses.some(ip => net.isIPv4(ip) && !op.oldAddresses.includes(ip));
      if (rotationReady || op.kind === 'start' && info.status === 'running' || op.kind === 'stop' && info.status === 'stopped') {
        const phase = op.kind === 'stop' ? 'stopped' : rule ? 'provisioning' : 'running';
        setPhase(reconcilePooledAddress(vm, updated), phase, rotationReady ? '已取得新公网地址' : '云操作已完成', now(), {
          operation: null, targetFailure: null, failures: 0, monitoring: false,
          ...(rotationReady || op.kind === 'start' ? { probeAfter: now(), verifiedAddress: '', sharedCheckDeadline: null } : {}),
          rotations: (vm.rotations || 0) + (rotationReady ? 1 : 0)
        });
        const prior = op.oldAddresses.join('、');
        event('success', rotationReady ? '已更换公网 IP，等待验收。旧地址 ' + prior : '云操作已完成', { account, rule, vm: updated, notify: rotationReady });
        return;
      }
      if (op.kind === 'rotate' && op.automatic && rule && info.status === 'running' && (!api.resumeRotation || op.startSent)
        && (op.rotationAcceptedAt || op.startSentAt) && now() - (op.startSentAt || op.rotationAcceptedAt) >= MINUTE && updated.addresses.some(net.isIPv4)
        && updated.addresses.every(ip => op.oldAddresses.includes(ip))) {
        setPhase(updated, 'verifying', '云商未分配新 IPv4，重新检查后按规则重建', now(), {
          operation: null, check: null, failures: 0, rotations: Math.max(vm.rotations || 0, rule.rotationLimit)
        });
        return;
      }
    }
    if (now() - sentAt >= 10 * MINUTE) {
      if (op.kind === 'delete') {
        deferDeleteConfirmation(vm, account, rule, '云商尚未确认删除');
        return;
      }
      setPhase(vm, 'uncertain', '云操作结果待确认，请同步实例', 0);
      event('uncertain', '云操作结果待确认', { account, rule, vm, notify: true, dedupe: vm.id + ':' + op.kind });
    } else setPhase(vm, vm.phase, '核对云端操作结果', now() + 15 * SECOND, { operation: { ...vm.operation, missing: false } });
  }

  async function step(vm) {
    const account = get('accounts', vm.accountId);
    const rule = vm.ruleId ? store.get('rules', vm.ruleId) : null;
    const reconciling = isReconcilingCreation(vm);
    const pollingCreation = vm.phase === 'uncertain' && Boolean(vm.pollCreation || vm.cloudOperation) && !vm.operation && !vm.createCleanup;
    const canFinish = vm.operation ? vm.operation.sent || !vm.operation.automatic
      : reconciling || pollingCreation || vm.phase === 'creating' && vm.submitted || vm.phase === 'provisioning';
    if (!account.enabled || accountBlocked(account.phase)
      || vm.ruleId && !rule?.enabled && !canFinish) {
      if (vm.phase === 'awaiting_verification') {
        store.save('instances', { ...vm, due: now() + 30 * SECOND });
        return;
      }
      setPhase(vm, vm.phase, '规则或云账号已暂停', now() + 30 * SECOND);
      return;
    }
    try {
      const api = client(account);
      if (vm.operation) { await runOperation(vm, api, account, rule); return; }
      if (reconciling) { await reconcileCreation(vm, api, account, rule); return; }
      if (vm.phase === 'creating') { await create(vm, api, account, rule); return; }
      if (vm.phase === 'provisioning' || vm.phase === 'awaiting_verification' || pollingCreation) {
        const overdue = now() - (vm.submittedAt || vm.updated || vm.created) >= PROVISIONING_TIMEOUT;
        if (vm.cloudOperation && api.creationStatus) {
          let done, trackingMissing = false;
          try {
            done = await api.creationStatus(vm);
          } catch (error) {
            if (error instanceof CloudError && error.kind === 'missing' && overdue && vm.remoteId) {
              // Expired operation records can disappear while the VM remains available.
              trackingMissing = true;
            } else {
              if (!(error instanceof CloudError) || error.status !== 400) throw error;
              await failCreate(vm, api, account, rule, error);
              return;
            }
          }
          if (done) {
            vm = store.save('instances', { ...vm, cloudOperation: '' });
          } else if (!trackingMissing) {
            if (overdue) {
              const message = '云商仍在创建实例，后台将继续查询';
              setPhase(vm, 'uncertain', message, now() + CREATION_RECHECK_INTERVAL, { pollCreation: true, creationMissingAt: null });
              if (!pollingCreation) event('uncertain', message, { account, rule, vm, notify: true, dedupe: vm.id });
            } else store.save('instances', { ...vm, due: now() + 12 * SECOND, stepErrors: 0 });
            return;
          }
        }
        const info = await remote(vm, api);
        let updated = info && withRemote({ ...vm, pollCreation: false, creationMissingAt: null }, info);
        if (updated && ['running', 'stopped'].includes(updated.status)) updated.cloudOperation = '';
        if (updated?.status === 'running' && updated.addresses.some(ip => net.isIP(ip) === net.isIP(vm.lastPooledAddress))) {
          updated = reconcilePooledAddress(vm, updated);
        }
        const currentRule = rule && store.get('rules', rule.id);
        if (updated?.provider === 'tencent' && ['restricted', 'launch_failed'].includes(updated.status)) {
          holdTencentInstance(updated, currentRule, account, updated.status === 'restricted'
            ? '腾讯云限制了实例，请在控制台核对' : '腾讯云报告实例创建失败，请在控制台核对');
          return;
        }
        if (updated?.status === 'running' && rule && !currentRule?.enabled) {
          setPhase(updated, 'awaiting_verification', WAITING_FOR_RULE, now() + 30 * SECOND);
          return;
        }
        const addressMissing = updated?.status === 'running' && (rule
          ? !updated.addresses.some(ip => net.isIP(ip) === rule.family)
          : vm.provider === 'tencent' ? !updated.addresses.some(net.isIPv4) : vm.spec?.ipv6 === true && !updated.addresses.some(net.isIPv6));
        if (api.resetPassword && updated?.passwordEnc && !passwordReady(updated)
          && (updated.passwordSetup || updated.status === 'running' && !addressMissing)) {
          updated = await prepareTencentPassword(updated, api, account, currentRule);
          if (!updated) return;
        }
        if (!updated || updated.status !== 'running' || addressMissing) {
          const message = addressMissing ? '实例已运行，等待云商分配公网 IPv' + (rule?.family || (vm.provider === 'tencent' ? 4 : 6)) : '等待云端实例启动';
          if (!updated && overdue && isAutomaticCreation(vm) && !vm.verifiedAt && !vm.assetId
            && vm.creationMissingAt && now() - vm.creationMissingAt >= CREATION_RECHECK_INTERVAL) {
            closeMissingCreation(vm, api, account, rule);
            return;
          }
          if (overdue && updated && failedProvisioning(updated, currentRule)) {
            const reason = '开机等待已超时，云端未分配所需公网 IPv' + currentRule.family;
            setPhase(updated, 'deleting', reason + '，等待复核后回收', now(), {
              operation: { kind: 'delete', automatic: true, provisioningFailed: true, priorPhase: 'uncertain',
                oldAddresses: unique([...vm.addresses, ...updated.addresses]), started: now(), sent: false, ruleRevision: currentRule.revision },
              pollCreation: false, syncedAdoption: false
            });
            event('unhealthy', reason, { account, rule: currentRule, vm: updated, notify: true, dedupe: vm.id + ':provisioning' });
            return;
          }
          if (pollingCreation || overdue) {
            const timeout = (addressMissing ? message : '实例启动超时') + '，后台将继续查询';
            setPhase(updated || vm, 'uncertain', timeout, now() + CREATION_RECHECK_INTERVAL, {
              pollCreation: true, creationMissingAt: !updated && overdue ? now() : null
            });
            if (!pollingCreation) event('uncertain', timeout, { account, rule, vm, notify: true, dedupe: vm.id });
          } else store.save('instances', { ...(updated || vm), phase: 'provisioning', message, due: now() + 12 * SECOND, stepErrors: 0 });
          return;
        }
        if (!rule) {
          setPhase(updated, 'running', '实例已运行');
          event('success', '云实例创建成功', { account, vm: updated, notify: true });
        } else {
          const probeAfter = updated.probeAfter || (updated.submitted && !updated.verifiedAt ? now() : 0);
          const state = inventoryState();
          const candidate = prepareFailoverCheck({ ...updated, probeAfter }, state);
          if (candidate) verify(candidate, currentRule, account, state);
        }
        return;
      }
      if (vm.phase === 'initializing') {
        if (!runningInitializations.has(vm.id)) launchInitialization(vm, rule, vm.addresses.find(ip => net.isIP(ip) === rule.family));
        else store.save('instances', { ...vm, due: now() + 30 * SECOND });
        return;
      }
      const state = inventoryState();
      vm = prepareFailoverCheck(vm, state);
      if (!vm) return;
      if (vm.phase === 'waiting_release' || vm.targetFailure && vm.phase === 'verifying') {
        processTargetFailure(vm, rule, account, state);
        return;
      }
      if (vm.phase === 'in_service' || vm.observationOnly && vm.monitoring) {
        if (vm.status !== 'running' || !vm.addresses.some(ip => net.isIP(ip) === rule?.family)) {
          setPhase(vm, 'in_service', '实例未运行或缺少所需公网地址，等待云账号同步', now() + MINUTE,
            { verifiedAddress: '', check: null, monitoring: false, syncedAdoption: false });
          return;
        }
        if (vm.phase === 'in_service') vm = setPhase(vm, 'verifying', '正在复查在用实例', now(), { monitoring: true });
      } else if (vm.phase === 'ready' || vm.monitoring || vm.recheckingPool) {
        const pool = state.ipPools.find(item => item.id === (vm.poolId || rule?.poolId));
        const use = stateUse(vm, state, vm.lastPooledAddress);
        const asset = !use.used && pooledAsset(vm, pool, { state });
        if (use.used && rule?.targetMode === 'instances') {
          vm = setPhase(vm, 'verifying', '正在复查在用实例', now(),
            { observationOnly: true, verifiedAddress: vm.lastPooledAddress, monitoring: true, recheckingPool: false });
        } else if (use.used || !asset) {
          if (!use.used && pool?.enabled === false) {
            setPhase(vm, vm.phase, '目标备用池已停用，等待重新启用', now() + 30 * SECOND, { check: null });
            return;
          }
          const attached = pool?.assetIds?.includes(vm.assetId);
          setPhase(vm, use.used ? 'allocated' : 'held', use.used ? 'IP 已领用，保留实例'
            : attached ? '备用池中的 IP 资产不可分配，待人工核对' : '地址已从池移除，重新加入原池后自动复查', 0,
          { check: null, monitoring: false, poolRemoved: !use.used });
          event(use.used ? 'allocated' : 'held', use.used ? 'IP 已领用，继续补充备用库存' : '备用 IP 不可分配，机器已保留', { account, rule, vm });
          return;
        }
        if (asset.id !== vm.assetId) {
          vm = recheckPoolMember(vm, asset);
        } else if (vm.phase === 'ready') vm = setPhase(vm, 'verifying', '正在复查备用地址', now(), { monitoring: true });
      }
      if (rule) verify(vm, rule, account, state);
    } catch (error) {
      const kind = delayError(error);
      if (accountBlocked(kind)) updateAccountStatus(account, kind, publicError(error));
      const attempts = (vm.stepErrors || 0) + 1;
      const live = store.get('instances', vm.id);
      if (!live || TERMINAL.includes(live.phase)) return;
      if (isReconcilingCreation(live) || isDeletingUnconfirmedCreation(live)) {
        if (kind === 'limited') updateAccountStatus(account, kind, publicError(error), error);
        updateProxyStatus(account, error);
        if (kind === 'identity_changed') {
          setPhase(live, 'held', publicError(error), 0, { held: true, operation: null, creationMissingAt: null });
          event('uncertain', publicError(error), { account, rule, vm, notify: true, dedupe: vm.id + ':identity' });
        } else recheckCreation(live, account, rule, '核对创建结果时，' + publicError(error));
        return;
      }
      if (live.creationMissingAt) live.creationMissingAt = null;
      if (live.operation?.missing) live.operation = { ...live.operation, missing: false };
      if (rule?.profiles[0]?.role && live.phase === 'creating' && !live.submitted
        && ['api_cooldown', 'limited', 'proxy_error', 'proxy_missing'].includes(kind)) {
        if (kind === 'limited') updateAccountStatus(account, kind, publicError(error), error);
        else updateProxyStatus(account, error);
        finishFailedCreate(live, account, rule, { message: '创建请求未提交。' + publicError(error), kind });
        return;
      }
      if (kind === 'api_cooldown') {
        setPhase(live, live.phase, publicError(error), Math.max(now() + 5 * SECOND, store.get('accounts', account.id)?.due || 0));
        return;
      }
      if (kind === 'limited') {
        updateAccountStatus(account, kind, publicError(error), error);
        setPhase(live, live.phase, publicError(error), now());
        return;
      }
      if (['proxy_error', 'proxy_missing'].includes(kind)) {
        updateProxyStatus(account, error);
        setPhase(live, live.phase, publicError(error), now());
        return;
      }
      if (kind === 'identity_changed') {
        setPhase(live, 'held', publicError(error), 0, { held: true, operation: null, check: null, monitoring: false, targetFailure: null });
        event('uncertain', publicError(error), { account, rule, vm, notify: true, dedupe: vm.id + ':identity' });
        return;
      }
      const until = live.operation?.sentAt || live.operation?.started || live.created;
      const exhausted = attempts >= 12 || (live.operation && now() - until >= 10 * MINUTE);
      if (exhausted && live.operation?.kind === 'delete' && ['uncertain', 'conflict'].includes(kind)) {
        deferDeleteConfirmation(live, account, rule, publicError(error));
        return;
      }
      if (exhausted && live.phase === 'creating' && !live.submitted) {
        finishFailedCreate(live, account, rule, { message: '创建请求未提交。' + publicError(error), kind });
        return;
      }
      if (pollingCreation || exhausted && live.phase === 'provisioning' && !live.operation && live.remoteId) {
        const message = '云端状态查询失败。' + publicError(error);
        setPhase(live, 'uncertain', message, now() + CREATION_RECHECK_INTERVAL, { pollCreation: true });
        if (!pollingCreation) event('uncertain', message, { account, rule, vm, notify: true, dedupe: vm.id });
        return;
      }
      if (live.createCleanup) {
        const retry = exhausted ? CREATION_RECHECK_INTERVAL : 20 * SECOND;
        setPhase(live, 'creating', 'Azure 网络资源待核对。' + publicError(error), now() + retry, { stepErrors: attempts });
        if (exhausted) event('uncertain', 'Azure 网络资源待核对，已保留创建记录', { account, rule, vm, notify: true, dedupe: vm.id + ':cleanup' });
        return;
      }
      if (exhausted) setPhase(live, 'uncertain', publicError(error), 0, { stepErrors: attempts });
      const transientApiFailure = error instanceof CloudError && (error.transportFailure || error.retryable);
      const retryDelay = transientApiFailure ? Math.min(120, 20 * attempts) : 20;
      const detail = publicError(error);
      const preparing = live.phase === 'creating' && !live.submitted;
      const context = live.operation ? live.operation.sent ? '核对云操作结果时' : '云操作预检时'
        : preparing ? '创建准备失败。' : '查询实例状态时';
      const message = transientApiFailure ? context + detail + (exhausted ? '，结果待确认' : '，将自动重试')
        : preparing ? '创建准备失败，等待重试。' + detail : detail;
      if (!exhausted) setPhase(live, live.phase, message, now() + retryDelay * SECOND, { stepErrors: attempts });
      const notify = exhausted || ((!transientApiFailure || attempts >= 3) && store.get('accounts', account.id)?.phase !== 'api_unavailable');
      event(exhausted ? 'uncertain' : 'error', message,
        { account, rule, vm, notify, dedupe: vm.id + ':' + kind + (notify ? '' : ':retry') });
    }
  }

  function maintainPrimaryAccounts(rule, pools, probes) {
    if (!rule.primaryAccountTarget) return rule;
    const kept = rule.profiles.filter(profile => profile.role === 'primary' && !primaryAccountUnavailable(store.get('accounts', profile.accountId)))
      .slice(0, rule.primaryAccountTarget);
    const retained = new Set(kept.map(profile => profile.accountId));
    const promoted = new Set();
    const details = [];
    let vacancies = rule.primaryAccountTarget - retained.size;
    for (const profile of rule.profiles) {
      if (!vacancies) break;
      if (profile.role !== 'backup') continue;
      const account = store.get('accounts', profile.accountId);
      if (!stableBackupAccount(account)
        || account.proxyId && !deps.getProxy?.(account.proxyId) || syncingAccounts.has(account.id)) continue;
      const { eligible } = creationRegions(rule, profile, now());
      if (!eligible.some(region => {
        const poolId = destinationPoolId(rule, account.id, region);
        const pool = pools.get(poolId);
        return probeSet(poolId === rule.poolId ? rule : { ...rule, probeIds: [] }, { probes }, pool, rule.checkType === 'ping').length;
      })) continue;
      promoted.add(account.id);
      details.push(account.name);
      vacancies--;
    }
    const demoted = rule.profiles.filter(profile => profile.role === 'primary' && !retained.has(profile.accountId));
    if (!demoted.length && !promoted.size) return rule;
    const demotedIds = new Set(demoted.map(profile => profile.accountId));
    const profiles = [
      ...kept,
      ...rule.profiles.filter(profile => promoted.has(profile.accountId)).map(profile => ({ ...profile, role: 'primary' })),
      ...rule.profiles.filter(profile => profile.role === 'backup' && !promoted.has(profile.accountId)),
      ...demoted.map(profile => ({ ...profile, role: 'backup' }))
    ];
    const saved = { ...rule, profiles, revision: randomUUID(), updated: now() };
    return store.transaction(() => {
      store.save('rules', saved);
      for (const vm of store.unsubmittedCreations(rule.id)) {
        if (demotedIds.has(vm.accountId) && !locks.has(vm.accountId)) {
          cancelUnsubmittedCreation(vm, saved, '账号已移至备用组，已取消尚未提交的创建');
        }
      }
      const summary = [
        details.length ? '已晋升首选账号：' + details.slice(0, 5).join('、') + (details.length > 5 ? ' 等 ' + details.length + ' 个' : '') : '',
        demoted.length ? '已移至备用组 ' + demoted.length + ' 个账号' : '',
        vacancies ? '首选账号仍缺 ' + vacancies + ' 个' : ''
      ].filter(Boolean).join('。');
      event('success', summary, { rule: saved, notify: true });
      return saved;
    });
  }

  function recheckPoolMember(vm, asset) {
    return setPhase(vm, 'verifying', '地址已重新入池，等待探针复查', now(), {
      assetId: asset.id, recheckingPool: true, monitoring: false, check: null, failures: 0,
      targetFailure: null, sharedCheckDeadline: null, probeAfter: now()
    });
  }

  function resumeReturnedAssets(rule, inventory) {
    for (const vm of store.list('instances', { ruleId: rule.id, phases: ['held', 'allocated'] })) {
      if (!vm.managed || vm.held || vm.operation || vm.status !== 'running' || locks.has(vm.accountId)
        || !vm.lastPooledAddress || !vm.addresses.includes(vm.lastPooledAddress) || net.isIP(vm.lastPooledAddress) !== rule.family
        || initializationNeedsAttention(vm) || !rule.profiles.some(profile => profile.accountId === vm.accountId)) continue;
      // Older held records only identified the reason in the message.
      if (!vm.poolRemoved && !['地址已从池移除，待人工核对', '备用池中的 IP 资产不可分配，待人工核对',
        'IP 已领用，保留实例'].includes(vm.message)) continue;
      const pool = inventory.poolsById.get(vm.poolId || rule.poolId);
      const asset = pooledAsset(vm, pool, inventory);
      if (asset && !stateUse(vm, inventory.state, vm.lastPooledAddress).used) recheckPoolMember(vm, asset);
    }
  }

  function scheduleRules() {
    const rules = store.list('rules', { due: now(), phases: ['online'], limit: 50 });
    if (!rules.length) return;
    const inventory = inventoryFor(rules);
    const accountSnapshots = new Map();
    for (const scheduled of rules) {
      if (!scheduled.enabled) continue;
      const rule = maintainPrimaryAccounts(scheduled, inventory.poolsById, inventory.state.probes);
      resumeReturnedAssets(rule, inventory);
      const grouped = Boolean(rule.profiles[0]?.role);
      if (grouped) for (const vm of store.unsubmittedCreations(rule.id)) {
        if (locks.has(vm.accountId)) continue;
        const account = store.get('accounts', vm.accountId);
        if (account?.enabled && !accountBlocked(account.phase) && !['limited', 'proxy_error', 'api_unavailable', 'error'].includes(account.phase)
          && (!account.proxyId || deps.getProxy?.(account.proxyId))) continue;
        cancelUnsubmittedCreation(vm, rule, '云账号暂不可用，已释放尚未提交的补机名额');
        accountSnapshots.delete(vm.accountId);
      }
      const plan = preview(rule, inventory, accountSnapshots, 0, 'schedule');
      if (plan.probes.length && considerSyncedMachines(rule, plan, inventory.state)) {
        for (const { accountId } of rule.profiles) accountSnapshots.delete(accountId);
        continue;
      }
      if (plan.reason && plan.shortage) event('held', plan.reason, { rule, notify: true, dedupe: plan.reason });
      const { routes } = plan;
      store.transaction(() => {
        store.save('rules', { ...rule, due: now() + (plan.reason ? 30 : 10) * SECOND, message: plan.reason });
        for (const index of plan.selectedRoutes) {
          const { accountId, region, primaryRegion, fallbackReason } = routes[index];
          const profile = rule.profiles.find(item => item.accountId === accountId);
          const account = get('accounts', accountId);
          const vm = newInstance(account, { ...profile.spec, ...profile.regionOverrides?.[region] }, region, rule, undefined,
            routes[index].targetPoolId || rule.poolId);
          accountSnapshots.delete(accountId);
          store.save('instances', { ...vm, poolId: routes[index].targetPoolId || rule.poolId, routeIndex: index, monthlyPrice: profile.monthlyPrice || 0 });
          if (!primaryRegion) {
            event('success', '已排队使用备用区域补机。' + fallbackReason, { rule, account, vm, notify: true, dedupe: account.id + ':' + region });
          } else if (profile.role === 'backup' || !grouped && profile !== rule.profiles[0]) {
            event('success', '已排队使用备用账号补机', { rule, account, vm, notify: true, dedupe: account.id + ':' + region });
          }
        }
      });
    }
  }

  function saveNotification(id, update) {
    const item = store.get('events', id);
    if (item) store.save('events', { ...item, ...update });
  }

  async function deliverNotifications() {
    if (notifying) return;
    const events = store.notifications(now());
    if (!events.length) return;
    notifying = true;
    await Promise.allSettled(events.map(async item => {
      if (!item.botIds.length) {
        saveNotification(item.id, { notification: 'skipped' });
        return;
      }
      try {
        await deps.notify(item);
        saveNotification(item.id, { notification: 'success' });
      } catch {
        const attempt = (item.notifyAttempts || 0) + 1;
        saveNotification(item.id, { notifyAttempts: attempt, due: now() + attempt * MINUTE, notification: attempt < 4 ? 'pending' : 'failed' });
      }
    })).finally(() => { notifying = false; });
  }

  async function checkAccountHealth() {
    if (checkingAccount) return;
    const account = store.watchedAccount(now(), [...locks]);
    if (!account) return;
    checkingAccount = true;
    try { await testAccount(account.id, false); }
    finally { checkingAccount = false; }
  }

  async function checkTencentTraffic() {
    if (checkingTraffic || now() < trafficDue) return;
    const rules = store.trafficAlertRules(trafficCursor);
    if (!rules.length) {
      trafficCursor = '';
      trafficDue = now() + 30 * MINUTE;
      return;
    }
    const rule = rules[0];
    trafficCursor = rule.id;
    trafficDue = now() + MINUTE;
    checkingTraffic = true;
    try {
      const groups = new Map();
      for (const vm of store.trafficInstances(rule.id)) {
        const key = vm.accountId + ':' + vm.region;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(vm);
      }
      for (const rows of groups.values()) {
        const account = store.get('accounts', rows[0].accountId);
        if (!account?.enabled || accountBlocked(account.phase) || ['limited', 'proxy_error', 'api_unavailable'].includes(account.phase)
          || locks.has(account.id)) continue;
        await locked(account.id, async () => {
          const api = client(account);
          for (let offset = 0; offset < rows.length; offset += 100) {
            const batch = rows.slice(offset, offset + 100);
            const usage = await api.traffic(batch[0].region, batch.map(vm => vm.remoteId));
            for (const vm of batch) {
              const live = store.get('instances', vm.id);
              const period = usage.get(vm.remoteId)?.find(item => item.total > 0 && Number.isFinite(item.remaining)
                && Date.parse(item.start) <= now() && Date.parse(item.end) > now());
              if (!live || !period || period.remaining * 100 > period.total * rule.trafficAlertPercent
                || live.trafficAlertPeriod === period.end) continue;
              store.save('instances', { ...live, trafficAlertPeriod: period.end });
              const left = Math.max(0, Math.floor(period.remaining * 100 / period.total));
              event('traffic_low', '公网流量剩余 ' + left + '%，周期截止 ' + new Date(period.end).toISOString(),
                { account, rule, vm, notify: true, dedupe: vm.id + ':' + period.end });
            }
          }
        }).catch(error => updateProxyStatus(account, error));
      }
    } finally { checkingTraffic = false; }
  }

  async function tick() {
    scheduleRules();
    const slots = MAX_CLOUD_RULE_PARALLEL - activeJobs.size;
    const jobs = slots > 0 ? store.dueJobs(WORK, now(), [...locks], slots) : [];
    const tasks = jobs.map(vm => {
      activeJobs.add(vm.id);
      return locked(vm.accountId, () => step(vm)).catch(() => deps.log?.('自动补机调度失败'))
        .finally(() => activeJobs.delete(vm.id));
    });
    if (now() - lastPrune >= 60 * MINUTE) {
      const time = now();
      store.prune(time - HISTORY_RETENTION_DAYS * DAY, time - DAY, time - EVENT_DEDUPE_WINDOW);
      sweepSuspendedAssets();
      lastPrune = time;
    }
    const notices = deliverNotifications();
    const health = checkAccountHealth();
    await Promise.all(tasks);
    await notices;
    await Promise.all([deliverNotifications(), health, checkTencentTraffic()]);
  }

  async function testAccount(id, manual = true) {
    const account = get('accounts', id);
    if (!account.enabled) fail('请先启用账号');
    ensureAccountCooldownElapsed(account);
    return locked(id, async () => {
      try {
        await client(account).test();
        updateAccountStatus(account, 'online', '凭证验证通过');
      } catch (error) {
        const kind = delayError(error);
        const current = store.get('accounts', id);
        const phase = accountBlocked(kind) || kind === 'limited' ? kind
          : ['proxy_error', 'proxy_missing'].includes(kind) ? 'proxy_error' : ['limited', 'proxy_error', 'api_unavailable'].includes(current.phase) ? current.phase : 'error';
        if (phase !== 'api_unavailable' || current.due <= now()) updateAccountStatus(account, phase, publicError(error), error);
      }
      const checked = get('accounts', id);
      if (manual) event(checked.phase, checked.message, { account: checked });
      return publicAccount(checked);
    });
  }

  async function syncAccount(id, region) {
    const account = get('accounts', id);
    if (!account.enabled) fail('请先启用账号');
    ensureAccountCooldownElapsed(account);
    region = text(region, 80) || account.region;
    return locked(id, async () => {
      let rows;
      const existing = store.list('instances', { accountId: id, exclude: ['deleted', 'failed'] });
      const instanceKey = vm => vm.region + ':' + vm.remoteId;
      const regionalSync = account.provider === 'aws' || account.provider === 'tencent' && Boolean(region);
      const inScope = vm => vm.remoteId && (!regionalSync || vm.region === region);
      const usesIntent = ['aws', 'tencent'].includes(account.provider);
      const requiresOwnershipCheck = usesInstanceName(account.provider);
      const byIntent = new Map(existing.filter(needsCreationLookup)
        .map(vm => [vm.region + ':' + (usesIntent ? vm.id : vm.name), vm]));
      const intentFor = info => byIntent.get(info.region + ':' + (usesIntent ? info.createToken : info.name));
      const verifiedIntents = new Map();
      const confirmedMissing = [];
      const refreshed = new Map();
      syncingAccounts.add(id);
      try {
        const api = client(account);
        rows = await api.list(region);
        if (rows.length <= 10000) {
          const listed = new Map(rows.map(info => [instanceKey(info), info]));
          for (const vm of existing) {
            if (!inScope(vm) || vm.operation) continue;
            const listing = listed.get(instanceKey(vm));
            const pooled = vm.assetId && vm.lastPooledAddress;
            const resumed = vm.phase === 'stopped' && vm.ruleId && listing?.status === 'running';
            const pooledChanged = pooled && (!listing || POOLED_SYNC_PHASES.has(vm.phase) && ['running', 'stopped'].includes(listing.status)
              && (listing.status !== vm.status || !listing.addresses.map(canonicalCloudIp).includes(canonicalCloudIp(vm.lastPooledAddress))));
            const missingSettled = !listing && !vm.cloudOperation && !vm.pollCreation && !vm.createCleanup
              && ['running', 'stopped', 'held', 'allocated', 'ready', 'in_service'].includes(vm.phase);
            const missingSynced = !listing && !vm.managed && vm.phase === 'unknown';
            if (!resumed && !pooledChanged && !missingSettled && !missingSynced) continue;
            const info = await remote(vm, api);
            if (info) refreshed.set(vm.id, info);
            else confirmedMissing.push(vm);
          }
          if (requiresOwnershipCheck) {
            for (const info of rows) {
              const intent = intentFor(info);
              if (!intent || verifiedIntents.has(intent.id)) continue;
              const found = await remote(intent, api);
              if (found && instanceKey(found) !== instanceKey(info)) throw new CloudError(0, 'invalid_response');
              verifiedIntents.set(intent.id, found);
            }
          }
        }
      } catch (error) {
        const kind = delayError(error);
        if (accountBlocked(kind) || kind === 'limited') updateAccountStatus(account, kind, publicError(error), error);
        else if (kind === 'uncertain' && store.get('accounts', id).phase !== 'api_unavailable') updateAccountStatus(account, 'error', publicError(error), error);
        else updateProxyStatus(account, error);
        fail(publicError(error), 502);
      } finally { syncingAccounts.delete(id); }
      if (rows.length > 10000) fail('该账号实例过多，请按区域同步');
      for (const vm of confirmedMissing) {
        retirePoolAddress(vm, true);
        setPhase(get('instances', vm.id), 'missing', '同步已确认云端实例不存在', 0, {
          status: 'unknown', assetId: '', lastPooledAddress: '', verifiedAddress: '', check: null, monitoring: false, targetFailure: null
        });
      }
      sweepSuspendedAssets(id);
      const missingIds = new Set(confirmedMissing.map(vm => vm.id));
      for (const [vmId, info] of refreshed) {
        const vm = get('instances', vmId);
        if (!['running', 'stopped'].includes(info.status) || !POOLED_SYNC_PHASES.has(vm.phase)) continue;
        const current = withRemote(vm, info);
        const hasPooledAddress = current.addresses.includes(canonicalCloudIp(vm.lastPooledAddress));
        if (vm.status === current.status && (!vm.lastPooledAddress || hasPooledAddress)) continue;
        // A running VM can temporarily return no IPs while its network is updating.
        if (vm.lastPooledAddress && !hasPooledAddress && current.status === 'running'
          && !current.addresses.some(ip => net.isIP(ip) === net.isIP(vm.lastPooledAddress))) continue;
        const updated = reconcilePooledAddress(vm, current);
        if (current.status === 'stopped' && hasPooledAddress) deps.suspendPoolAddresses([vm.lastPooledAddress], vm.id);
        const rule = vm.ruleId && store.get('rules', vm.ruleId);
        const running = current.status === 'running';
        setPhase(updated, running && rule && !vm.held ? 'provisioning' : current.status,
          running ? '云端公网地址或运行状态已变化' : '云端实例已关机', running && rule && !vm.held ? now() : 0,
          { check: null, targetFailure: null, verifiedAddress: '', monitoring: false, probeAfter: now(), failures: 0, sharedCheckDeadline: null,
            syncedAdoption: Boolean(running && rule && !vm.held) });
      }
      const seen = new Set();
      const byKey = new Map(existing.filter(v => v.remoteId).map(vm => [vm.region + ':' + vm.remoteId, vm]));
      const rules = adoptionRules(id);
      const candidates = [];
      const managed = accountState(account).managed;
      let adopted = 0;
      store.transaction(() => {
        for (const listed of rows) {
          const intent = intentFor(listed);
          const info = intent && requiresOwnershipCheck ? verifiedIntents.get(intent.id) : listed;
          if (!info) continue;
          const key = info.region + ':' + info.remoteId;
          if (seen.has(key)) continue;
          seen.add(key);
          const vm = byKey.get(key) || intent;
          if (!vm) {
            const updated = store.save('instances', withRemote({ id: randomUUID(), accountId: id, provider: account.provider, ruleId: '',
              created: now(), managed: false, phase: info.status, due: 0 }, info));
            if (rules.length && info.status === 'running') candidates.push(updated);
          } else if (vm.createCleanup || missingIds.has(vm.id) || refreshed.has(vm.id) || vm.resourceIdentity && vm.resourceIdentity !== info.resourceIdentity) {
            continue;
          } else if (!vm.remoteId && vm.operation?.kind === 'delete') {
            setPhase(withRemote(vm, info), 'deleting', '同步已找到云端实例，等待执行删除', now(), {
              operation: { ...vm.operation, started: now(), missing: false }
            });
          } else if (vm.phase === 'uncertain' && vm.operation) {
            setPhase(vm, vm.operation.kind === 'delete' ? 'deleting' : vm.operation.kind === 'rotate' ? 'rotating' : 'operating',
              '同步后继续核实云端操作', now(), { operation: { ...vm.operation, missing: false } });
          } else if (isReconcilingCreation(vm)) {
            recordRecoveredCreation(vm, info);
          } else if (vm.phase === 'provisioning' && !vm.cloudOperation && vm.ruleId && info.status === 'running'
            && !store.get('rules', vm.ruleId)?.enabled) {
            setPhase(withRemote(vm, info), 'awaiting_verification', WAITING_FOR_RULE, now() + 30 * SECOND);
          } else if (vm.provider === 'tencent' && vm.ruleId && !vm.operation && ['restricted', 'launch_failed'].includes(info.status)) {
            setPhase(withRemote(vm, info), 'provisioning', '腾讯云实例状态待核对', now(), { monitoring: false, check: null });
          } else if (vm.observationOnly && vm.ruleId && !vm.operation) {
            const updated = withRemote(vm, info);
            if (vm.status !== updated.status || vm.addresses.join() !== updated.addresses.join()) {
              const running = updated.status === 'running' && updated.addresses.some(ip => net.isIP(ip) === store.get('rules', vm.ruleId)?.family);
              setPhase(updated, running ? 'provisioning' : 'in_service', running ? '实例信息已更新，等待探针复查' : '实例未运行或缺少所需公网地址',
                running ? now() : now() + MINUTE, { verifiedAddress: '', check: null, monitoring: false, syncedAdoption: running });
            }
          } else if (!vm.operation && !vm.ruleId && (!vm.managed || !WORK.includes(vm.phase))) {
            const updated = store.save('instances', { ...withRemote(vm, info), phase: info.status, updated: now() });
            if (rules.length && !vm.held && !vm.ruleId && !vm.operation && !vm.cloudOperation && info.status === 'running') candidates.push(updated);
          }
        }
        for (const vm of existing) {
          if (vm.phase === 'uncertain' && vm.createCleanup) {
            const key = vm.region + ':' + (vm.remoteId || vm.name);
            if (!seen.has(key)) setPhase(vm, 'creating', '同步后重新核对待清理的网络资源', now());
            continue;
          }
          if (!inScope(vm) || seen.has(instanceKey(vm)) || missingIds.has(vm.id) || refreshed.has(vm.id)) continue;
          if (vm.phase === 'uncertain' && vm.operation?.kind === 'delete') {
            setPhase(vm, 'deleting', '同步时未找到实例，等待查询确认', now(), { operation: { ...vm.operation, missing: false }, stepErrors: 0 });
          }
        }
        if (candidates.length) {
          const matches = syncedAdoptionPlan(candidates, rules, new Map([[id, account.maxInstances - managed]]), inventoryState());
          applySyncedAdoptions(matches, '同步后已纳入补机规则，等待探针验收');
          adopted = matches.length;
        }
      });
      if (!['billing', 'restricted'].includes(account.phase)) updateAccountStatus(account, 'online', '云端实例已同步');
      event('success', '已同步 ' + seen.size + ' 台实例' + (adopted ? '，纳入补机 ' + adopted + ' 台' : ''), { account });
      return { synced: seen.size, adopted };
    });
  }

  function syncedAdoptionsOnEnable(rule, state = inventoryState()) {
    const slots = new Map();
    for (const { accountId, role } of rule.profiles) {
      if (rule.primaryAccountTarget && role !== 'primary') continue;
      const account = store.get('accounts', accountId);
      if (!account?.enabled || accountBlocked(account.phase) || ['limited', 'proxy_error', 'api_unavailable'].includes(account.phase)
        || account.proxyId && !deps.getProxy?.(account.proxyId)) continue;
      slots.set(accountId, account.maxInstances - accountState(account).managed);
    }
    const candidatesByAccount = new Map();
    for (const vm of store.syncedCandidates([...slots.keys()])) {
      if (!candidatesByAccount.has(vm.accountId)) candidatesByAccount.set(vm.accountId, []);
      candidatesByAccount.get(vm.accountId).push(vm);
    }
    const candidates = [...slots.keys()].flatMap(id => candidatesByAccount.get(id) || []);
    if (!candidates.length) return [];
    const otherRules = store.list('rules', { phases: ['online'] }).filter(item => item.enabled && item.id !== rule.id);
    return syncedAdoptionPlan(candidates, [rule, ...otherRules], slots, state, rule.id);
  }

  function considerSyncedMachines(rule, plan, state) {
    if (rule.targetMode !== 'instances' || plan.available >= plan.target || plan.syncing || plan.waitingForSynced) return false;
    state ||= inventoryState();
    const matches = syncedAdoptionsOnEnable(rule, state);
    const accountIds = new Set(rule.profiles.filter(profile => !rule.primaryAccountTarget || profile.role === 'primary').map(profile => profile.accountId));
    const allocated = store.list('instances', { ruleId: rule.id, phases: ['allocated'] })
      .filter(vm => !vm.held && !vm.operation && vm.status === 'running' && accountIds.has(vm.accountId)
        && vm.addresses.some(ip => net.isIP(ip) === rule.family) && stateUse(vm, state).used);
    if (!matches.length && !allocated.length) return false;
    store.transaction(() => {
      applySyncedAdoptions(matches, '已同步实例先验收，再按缺口补机');
      for (const vm of allocated) adoptInstance(vm, rule, '已有在用实例等待探针验收', true, true);
    });
    return true;
  }

  function syncedAdoptionPlan(candidates, rules, slots, state, targetRuleId) {
    const enabledPools = new Set(state.ipPools.filter(pool => pool.enabled !== false).map(pool => pool.id));
    const usableRules = rules.filter(rule => rulePoolIds(rule).some(id => enabledPools.has(id)));
    if (!usableRules.length) return [];
    const addresses = new Set(candidates.flatMap(vm => vm.addresses));
    const free = availableIpAddresses(state, addresses, deps.currentProtection(state), now());
    const assets = new Map(state.ipAssets.map(asset => [asset.id, canonicalCloudIp(asset.address)]));
    const poolsByAddress = new Map();
    for (const pool of state.ipPools) {
      for (const id of pool.assetIds || []) {
        const address = assets.get(id);
        if (!free.has(address)) continue;
        if (!poolsByAddress.has(address)) poolsByAddress.set(address, []);
        poolsByAddress.get(address).push(pool.id);
      }
    }
    const priceByRule = new Map();
    const queuedByRule = new Map();
    const adopted = [];
    for (const vm of candidates) {
      const remaining = slots.get(vm.accountId);
      const observationOnly = !vm.addresses.every(ip => free.has(ip));
      const matches = matchingAdoptions(vm, observationOnly ? usableRules.filter(rule => rule.targetMode === 'instances') : usableRules,
        vm.addresses.flatMap(ip => poolsByAddress.get(ip) || []));
      if (matches.length !== 1) continue;
      const [rule] = matches;
      if (targetRuleId && rule.id !== targetRuleId) continue;
      if (observationOnly) {
        adopted.push({ vm, rule, observationOnly });
        continue;
      }
      const profile = rule.profiles.find(item => item.accountId === vm.accountId);
      const total = rule.monthlyBudget ? priceByRule.get(rule.id) ?? ruleMonthlyCost(rule, store.ruleInstances(rule.id)) : 0;
      let projectedCost = total + profile.monthlyPrice;
      let replaced;
      const needsSlot = !vm.managed && remaining <= 0;
      if (needsSlot || rule.monthlyBudget && projectedCost > rule.monthlyBudget) {
        if (!queuedByRule.has(rule.id)) queuedByRule.set(rule.id, store.unsubmittedCreations(rule.id));
        const queued = queuedByRule.get(rule.id);
        const index = queued.findIndex(item => item.accountId === vm.accountId && !activeJobs.has(item.id));
        if (index === -1 || needsSlot && remaining < 0) continue;
        projectedCost -= queued[index].monthlyPrice || profile.monthlyPrice;
        if (rule.monthlyBudget && projectedCost > rule.monthlyBudget) continue;
        [replaced] = queued.splice(index, 1);
      }
      if (rule.monthlyBudget) priceByRule.set(rule.id, projectedCost);
      adopted.push({ vm, rule, replaced });
      slots.set(vm.accountId, remaining + (replaced ? 1 : 0) - (vm.managed ? 0 : 1));
    }
    return adopted;
  }

  function applySyncedAdoptions(matches, message) {
    for (const { vm, rule, replaced, observationOnly } of matches) {
      if (replaced) cancelUnsubmittedCreation(replaced, rule, '已有同步实例可验收，已取消尚未提交的创建');
      adoptInstance(vm, rule, message, true, observationOnly);
    }
  }

  async function catalog(id, query) {
    const account = get('accounts', id);
    const region = text(query.region, 80);
    const options = Object.fromEntries(['publisher', 'offer', 'sku', 'imageSource', 'instanceType', 'image'].map(field => [field, text(query[field], 120)]));
    if (account.provider === 'tencent') options.period = tencentPeriod(text(query.period, 3));
    if (region && !/^[a-z][a-z0-9-]*$/.test(region)) fail('云区域格式不正确');
    let proxy;
    try { proxy = accountProxy(account.proxyId); }
    catch (error) {
      updateProxyStatus(account, error);
      fail(publicError(error), 409);
    }
    const key = id + ':' + account.credentialVersion + ':' + JSON.stringify([proxyVersion(proxy), region, options]);
    const saved = catalogCache.get(key);
    if (saved && saved.expires > now()) return saved.data;
    if (catalogRequests.has(key)) return catalogRequests.get(key);
    ensureAccountCooldownElapsed(account);
    const request = (async () => {
      let data;
      try {
        data = await client(account, proxy).catalogs(region, options);
      }
      catch (error) {
        if (delayError(error) === 'limited') updateAccountStatus(account, 'limited', publicError(error), error);
        else updateProxyStatus(account, error);
        fail(publicError(error), 502);
      }
      for (const [field, rows] of Object.entries(data)) data[field] = rows.slice(0, 2000);
      if (catalogCache.size >= 50) catalogCache.delete(catalogCache.keys().next().value);
      const stockLookup = !region && options.instanceType || account.provider === 'linode' && region;
      catalogCache.set(key, { data, expires: now() + (account.provider === 'tencent' || stockLookup ? 2 : 10) * MINUTE });
      return data;
    })().finally(() => catalogRequests.delete(key));
    catalogRequests.set(key, request);
    return request;
  }

  async function discoverAccount(input) {
    const old = input.id ? get('accounts', input.id) : null;
    if (old) ensureAccountCooldownElapsed(old);
    const provider = input.provider || old?.provider;
    if (!Object.hasOwn(CLOUD_PROVIDERS, provider) || (old && old.provider !== provider)) fail('请选择云厂商');
    const credentials = accountCredentials(provider, input.credentials,
      old ? JSON.parse(deps.decrypt(old.credentialsEnc)) : {}, { discovery: true });
    let source;
    try {
      const proxy = accountProxy(requestedProxyId(input, old));
      source = createClient(provider, credentials, text(input.region, 80) || undefined, proxy, old);
      if (source.accountOptions) return await source.accountOptions();
      await source.test();
      return { ok: true };
    } catch (error) {
      const kind = delayError(error);
      const message = kind === 'uncertain' ? '面板未能从云 API 获取有效响应，请检查服务器网络或所选代理'
        : provider === 'linode' && kind === 'permission' ? 'Linode 拒绝读取实例，请检查 Token 的 Linodes 权限和账号角色'
          : publicError(error);
      fail(message, kind === 'limited' ? 429 : 424);
    } finally { source?.dispose?.(); }
  }

  function targets(probeId) {
    const time = now();
    return store.checks(probeId, time)
      .map(check => cloudProbeTarget(check, probeId, time)).filter(Boolean);
  }
  function reports(probeId, raw) {
    const candidates = raw.filter(row => typeof row?.targetId === 'string' && row.targetId.startsWith('cloud-'));
    if (!candidates.length) return;
    store.transaction(() => {
      const time = now();
      for (const result of candidates) {
        const vm = store.check(result.targetId);
        if (!vm || !applyCloudReport(vm.check, probeId, result, time)) continue;
        const complete = cloudPingSucceeded(vm.check) || Object.keys(vm.check.reports).length === vm.check.probeIds.length;
        store.save('instances', { ...vm, due: complete ? time : vm.due });
      }
    });
  }

  function observeTargetFailures(targets, probes) {
    const time = now();
    let state;
    for (const target of targets) {
      const evidence = cloudTargetFailure(target, probes, time);
      if (!evidence) continue;
      for (const vm of store.checkedInstances(evidence.address)) {
        if (activeJobs.has(vm.id) || !vm.ruleId || vm.status !== 'running' || vm.held || vm.operation || vm.waitingFailover || vm.phase === 'verifying' && !vm.monitoring
          || evidence.startedAt <= (vm.verifiedAt || 0) || evidence.startedAt < (vm.probeAfter || 0) || evidence.observedAt <= (vm.targetFailure?.observedAt || 0)
          || !vm.addresses.includes(evidence.address)) continue;
        const rule = store.get('rules', vm.ruleId);
        if (!rule?.enabled || net.isIP(evidence.address) !== rule.family || !rule.profiles.some(profile => profile.accountId === vm.accountId)) continue;
        state ||= { ipPools: deps.readState(['ipPools']).ipPools, probes };
        if (!matchesCloudTargetFailure(evidence, target, cloudProbeConfig(rule), instanceProbeSet(rule, state, vm))) continue;
        setPhase(vm, 'verifying', '检查目标已确认实例地址不可用', time,
          { targetFailure: evidence, check: null, sharedCheckDeadline: null, monitoring: false });
      }
    }
  }

  function choices() {
    const state = deps.readState(['ipPools', 'ipPoolOrder', 'probes', 'probeOrder', 'telegramBots', 'telegramBotOrder', 'automationTasks', 'automationTaskOrder', 'proxies']);
    return {
      accounts: store.accountChoices().map(item => ({ ...item, enabled: Boolean(item.enabled) })),
      pools: orderedRecords(state, 'pools').map(({ id, name, enabled, probeIds }) => ({ id, name, enabled, probeIds })),
      probes: orderedRecords(state, 'nodes').map(({ id, name, status, enabled, region, agentVersion }) => ({ id, name, status, enabled, region, agentVersion })),
      bots: orderedRecords(state, 'bots').map(({ id, name, enabled }) => ({ id, name, enabled })),
      proxies: (state.proxies || []).map(({ id, name, type }) => ({ id, name, type })),
      tasks: orderedRecords(state, 'automation').map(({ id, name }) => ({ id, name })),
      rules: store.ruleChoices(),
      regions: store.regions()
    };
  }

  return {
    store, tick, targets, reports, observeTargetFailures, choices, saveAccount, removeAccount, testAccount, syncAccount, catalog, discoverAccount,
    clearEvents(input) {
      if (input.provider !== undefined && typeof input.provider !== 'string'
        || input.search !== undefined && typeof input.search !== 'string') fail('请选择有效的记录筛选条件');
      const provider = text(input.provider, 30);
      if (provider && !Object.hasOwn(CLOUD_PROVIDERS, provider)) fail('请选择有效的云厂商');
      const time = now();
      return { removed: store.clearEvents({ provider, search: input.search }, time - DAY, time - EVENT_DEDUPE_WINDOW) };
    },
    accountToken(id) {
      const account = get('accounts', id);
      if (!['linode', 'digitalocean'].includes(account.provider)) fail('此账号没有 API Token', 404);
      const { token } = JSON.parse(deps.decrypt(account.credentialsEnc));
      if (!token) fail('此账号没有 API Token', 404);
      return token;
    },
    list(section, query) {
      if (!['accounts', 'rules', 'instances', 'events'].includes(section)) fail('未知列表', 404);
      const live = section === 'instances' && !['deleted', 'failed', 'missing'].includes(query.status);
      const result = store.list(section, { provider: text(query.provider, 30), accountId: text(query.accountId, 100),
        ruleId: text(query.ruleId, 100), search: query.search, page: query.page,
        region: text(query.region, 80),
        exclude: live ? TERMINAL : [],
        phases: text(query.status, 30) ? [query.status] : [] }, true);
      const inventory = section === 'rules' && result.items.length ? inventoryFor(result.items, { listOnly: true }) : null;
      const accountSnapshots = new Map();
      let freeAddresses;
      if (section === 'instances') {
        const addresses = new Set(result.items.flatMap(vm => vm.addresses));
        if (addresses.size) {
          const state = inventoryState();
          freeAddresses = availableIpAddresses(state, addresses, deps.currentProtection(state), now());
        }
      }
      result.items = result.items.map(item => {
        if (section === 'accounts') return publicAccount(item);
        if (section === 'instances') return { ...publicVm(item), addressInUse: item.addresses.some(ip => !freeAddresses?.has(ip)) };
        if (section === 'rules') {
          const plan = preview(item, inventory, accountSnapshots, 0, query.summary !== '1');
          if (query.summary === '1') {
            return { id: item.id, name: item.name, family: item.family, phase: item.phase, enabled: item.enabled,
              target: plan.target, message: item.message, accountCount: item.profiles.length,
              ...(plan.primaryCount !== undefined ? { primaryCount: plan.primaryCount, backupCount: plan.backupCount } : {}),
              ...(plan.primaryAccountTarget ? { primaryAccountTarget: plan.primaryAccountTarget, primaryAccountShortage: plan.primaryAccountShortage } : {}),
              regionSummary: item.profiles.map(profile => {
                const account = accountSnapshots.get(profile.accountId);
                const primaryCount = cloudPrimaryRegionCount(profile);
                return { accountName: account?.name || profile.accountId,
                  primary: profile.allPrimaryRegions ? `全部首选 ${profile.regions.length}` : `首选 ${primaryCount} 个`,
                  backup: `备用 ${Math.max(0, profile.regions.length - primaryCount)} 个` };
              }),
              regions: item.profiles.map(profile => profile.allPrimaryRegions ? `全部首选 · ${profile.regions.length} 个`
                : profile.regions[0] + (profile.regions.length > 1 ? ` +${profile.regions.length - 1}` : '')).join(' / '),
              plan: { poolName: plan.poolName, reason: plan.reason, available: plan.available, pending: plan.pending, waitingForSynced: plan.waitingForSynced,
                targetMode: plan.targetMode, active: plan.active } };
          }
          return { ...publicRule(item), plan };
        }
        return item;
      });
      result.active = result.items.some(item => section === 'rules' ? item.enabled && item.plan.active
        : section === 'instances' ? WORK.includes(item.phase) && !['ready', 'in_service'].includes(item.phase)
          : section === 'events' && item.notification === 'pending');
      return result;
    },
    saveRule(input, id) {
      const previous = id ? get('rules', id) : null;
      if (previous && (previous.primaryAccountTarget || input.primaryAccountTarget) && input.revision && input.revision !== previous.revision) {
        fail('补机规则已变更，请重新打开编辑后保存', 409);
      }
      const copySource = !id && input.copyFrom ? get('rules', text(input.copyFrom, 100)) : null;
      const rule = normalizeRule(input, previous, copySource);
      if (rule.enabled) ensureRulePoolAvailable(rule);
      store.transaction(() => {
        store.save('rules', rule);
        if (previous) {
          resetRuleChecks(id);
          for (const vm of store.unsubmittedCreations(id)) cancelUnsubmittedCreation(vm, rule, '补机规则已更新，已取消尚未提交的旧创建');
        }
        event('success', id ? '已保存规则设置' : '已新增暂停的补机规则', { rule });
      });
      return publicRule(rule);
    },
    preview(id) {
      const rule = get('rules', id);
      const inventory = inventoryFor([rule]);
      const existingToVerify = rule.enabled ? 0 : syncedAdoptionsOnEnable(rule, inventory.state).length;
      return preview(rule, inventory, new Map(), existingToVerify);
    },
    rule(id) { return publicRule(get('rules', id)); },
    enable(id, enabled, revision) {
      const rule = get('rules', id);
      if (enabled && revision !== rule.revision) fail('规则已变更，请重新预演', 409);
      return setRuleEnabled(rule, enabled);
    },
    wake(id) {
      const rule = get('rules', id);
      if (!rule.enabled) fail('请先启用补机规则');
      store.save('rules', { ...rule, due: now() });
      for (const vm of store.list('instances', { ruleId: rule.id, phases: ['ready', 'in_service'] })) {
        if (!locks.has(vm.accountId)) store.save('instances', { ...vm, due: now() });
      }
      return preview(rule);
    },
    deleteRule(id) {
      get('rules', id);
      if (listInstances({ ruleId: id }).length) fail('该规则还有托管实例，请移交或回收后再删除');
      store.delete('rules', id);
    },
    queueManual,
    async traffic(id) {
      const vm = get('instances', id);
      if (vm.provider !== 'tencent' || !vm.remoteId || TERMINAL.includes(vm.phase)) fail('当前实例没有可查询的流量统计', 404);
      const account = get('accounts', vm.accountId);
      ensureAccountCooldownElapsed(account);
      try {
        return { packages: (await client(account).traffic(vm.region, [vm.remoteId])).get(vm.remoteId) || [] };
      } catch (error) {
        updateProxyStatus(account, error);
        fail(publicError(error), 502);
      }
    },
    inspect(id) {
      const vm = get('instances', id);
      const state = inventoryState();
      const usage = stateUse(vm, state);
      const rule = vm.ruleId && store.get('rules', vm.ruleId);
      const account = get('accounts', vm.accountId);
      const pools = new Set(state.ipPools.filter(pool => pool.enabled !== false).map(pool => pool.id));
      const canAdopt = account.enabled && !vm.ruleId && !vm.operation && !usage.used && (vm.managed || accountState(account).managed < account.maxInstances);
      const adoptRules = canAdopt ? matchingAdoptions(vm, adoptionRules(vm.accountId).filter(item => rulePoolIds(item).some(id => pools.has(id))), usage.pools)
        .map(({ id, name, family }) => ({ id, name, family })) : [];
      const targetPool = state.ipPools.find(pool => pool.id === (vm.poolId || rule?.poolId));
      const canRetryInitialization = Boolean(initializationNeedsAttention(vm) && account.enabled && rule?.enabled && rule.taskId
        && vm.status === 'running' && !usage.used && !vm.operation && !runningInitializations.has(vm.id));
      return { ...publicVm(vm), usage, adoptRules, ruleName: rule?.name || '', accountName: account.name,
        targetPoolName: targetPool?.name || '', canRetryInitialization };
    },
    password(id) {
      const vm = get('instances', id);
      if (!passwordReady(vm) || vm.phase === 'deleted') fail('该实例没有已设置的密码', 404);
      return deps.decrypt(vm.passwordEnc);
    },
    privateKey(id) {
      const vm = get('instances', id);
      if (!vm.privateKeyEnc || vm.phase === 'deleted') fail('该实例没有面板生成的私钥', 404);
      return deps.decrypt(vm.privateKeyEnc);
    },
    ssh(id, address) {
      const vm = get('instances', id);
      const host = canonicalCloudIp(address);
      if (!passwordReady(vm) || vm.status !== 'running' || vm.operation || !host || !vm.addresses.includes(host)) fail('该实例当前无法使用网页密码终端');
      return deps.registerSsh({ name: vm.name, host, username: vm.spec?.username || 'root', password: deps.decrypt(vm.passwordEnc) });
    },
    act(ids, action) {
      return listIds(ids).map(id => {
        try { return { id, ok: true, instance: publicVm(scheduleAction(get('instances', id), action)) }; }
        catch (error) { return { id, ok: false, message: error.statusCode ? error.message : '提交失败' }; }
      });
    },
    manage(id, kind, ruleId) {
      const vm = get('instances', id);
      if (kind === 'cancel' && vm.phase === 'creating' && !vm.submitted) {
        if (locks.has(vm.accountId)) fail('实例正在提交，请稍后同步云端确认');
        event('held', '已取消尚未提交的创建请求', { vm });
        return publicVm(setPhase(vm, 'failed', '未提交的创建请求已取消', 0, { passwordEnc: null }));
      }
      if (kind === 'detach' && (!vm.remoteId || vm.cloudOperation || vm.createCleanup)) fail('请先核对云端创建结果，再移出托管', 409);
      if (vm.operation || locks.has(vm.accountId) || WORK.includes(vm.phase) && !['ready', 'in_service', 'awaiting_verification', 'verifying', 'waiting_release'].includes(vm.phase)) fail('实例正在操作，请等处理完成');
      if (kind === 'hold') return publicVm(store.save('instances', { ...vm, held: true }));
      if (kind === 'allow-reclaim' || kind === 'disallow-reclaim') {
        if (vm.provider !== 'tencent' || !vm.ruleId || !vm.remoteId || isAutomaticCreation(vm)) fail('该实例使用规则的自动回收设置');
        const allowAutoReclaim = kind === 'allow-reclaim';
        const saved = store.save('instances', { ...vm, allowAutoReclaim });
        return publicVm(saved.phase === 'held' && !saved.held && allowAutoReclaim
          ? setPhase(saved, 'provisioning', '已授权自动回收，等待重新验收', now(), { probeAfter: now() }) : saved);
      }
      if (kind === 'release') {
        if (stateUse(vm).used) fail('地址仍在使用，暂时不能解除保留');
        if (initializationNeedsAttention(vm) && vm.ruleId && store.get('rules', vm.ruleId)?.taskId) fail('请通过“重试初始化”完成配置');
        return publicVm(setPhase(vm, vm.ruleId ? 'provisioning' : vm.status, '已解除保留，等待核对', now(), { held: false, initialized: true, targetFailure: null, check: null, monitoring: false }));
      }
      if (kind === 'retry-initialization') {
        const rule = vm.ruleId && get('rules', vm.ruleId);
        if (!initializationNeedsAttention(vm) || !get('accounts', vm.accountId).enabled || !rule?.enabled || !rule.taskId || vm.status !== 'running'
          || runningInitializations.has(vm.id) || stateUse(vm).used) fail('实例或初始化任务当前无法重试');
        return publicVm(setPhase(vm, 'provisioning', '等待重新验收并执行初始化', now(), {
          initStarted: false, initializationBlocked: false, check: null, targetFailure: null, monitoring: false, probeAfter: now()
        }));
      }
      if (kind === 'detach') return publicVm(setPhase(vm, vm.status, '已移出自动补机托管', 0,
        { ruleId: '', managed: false, observationOnly: false, verifiedAddress: '', held: true, allowAutoReclaim: false, targetFailure: null, check: null, monitoring: false }));
      if (kind === 'adopt') {
        const rule = get('rules', ruleId);
        const account = get('accounts', vm.accountId);
        const profile = rule.profiles.find(profile => profile.accountId === vm.accountId);
        if (!profile || !vm.remoteId || !vm.addresses.some(ip => net.isIP(ip) === rule.family) || vm.status !== 'running') fail('实例账号或地址不符合规则，或实例尚未运行');
        if (rule.primaryAccountTarget && profile.role !== 'primary') fail('账号在备用组，晋升首选后可纳入补机规则');
        if (rule.bundleId && vm.size !== rule.bundleId) fail('实例套餐与补机规则不一致');
        if (!vm.managed && accountState(account).managed >= account.maxInstances) fail('账号已到托管实例上限');
        if (vm.ruleId && vm.ruleId !== rule.id) fail('请先解除当前规则关联');
        if (stateUse(vm).used) fail('该实例的地址仍在使用');
        return publicVm(adoptInstance(vm, rule, '已纳入补机规则，等待探针验收'));
      }
      fail('未知托管操作');
    }
  };
}
