import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, CircleAlert, Cloud, Copy, Database, Eye, EyeOff, History, Layers, Plus, RefreshCw, Server, ShieldCheck, X } from 'lucide-react';
import { startPolling } from '../shared/polling.js';
import { CLOUD_NETWORK, CLOUD_PROVIDERS, CLOUD_STATES, DEFAULT_CLOUD_CHECK_INTERVAL, DEFAULT_LINODE_RULE_TARGET, MAX_CLOUD_RULE_ACCOUNTS, cloudRepairAction } from '../shared/cloud-providers.js';
import { copyNoteText } from './note-clipboard.js';
import { readWorkspaceLocation, saveWorkspaceLocation } from './workspace-location.js';
import Select from './CloudSelect.jsx';
import { supportsPoolHealthCheck } from '../shared/probe-capabilities.js';
import './cloud.css';

const ROOT = '/api/cloud';
const CatalogCache = createContext(null);
const EMPTY_OPTIONS = {};
const sections = [
  ['rules', '补机规则', Layers], ['accounts', '云账号', Cloud], ['instances', '虚拟机', Server], ['events', '运行记录', History]
];
const providerName = id => CLOUD_PROVIDERS[id]?.label || id;
const stateName = phase => CLOUD_STATES[phase] || phase || '—';
const when = date => date ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : '—';
const PROVIDERS = Object.entries(CLOUD_PROVIDERS).map(([id, info]) => ({ id, name: info.label }));
const EMPTY = { accounts: [], pools: [], probes: [], bots: [], tasks: [], rules: [], proxies: [] };
const ACTIONS = [['start', '开机'], ['stop', '关机'], ['reboot', '重启'], ['rotate', '更换 IPv4'], ['delete', '删除']];
const newAccount = provider => ({ name: '', provider: provider || 'linode', region: '', proxyId: '', maxInstances: 6, enabled: true, credentials: {}, botIds: [] });
const newSpec = () => ({ size: '', image: '', network: '', firewall: '', keyName: '', sshKey: '', username: '', ipv6: false, autoPassword: true, password: '' });
const newProfile = accountId => ({ accountId, regions: [], spec: newSpec() });
const newRule = accountId => ({ name: '', poolId: '', family: 4, port: 22, interval: DEFAULT_CLOUD_CHECK_INTERVAL, parallel: 1, dailyLimit: '', rotationLimit: 1,
  targetMode: 'instances', checkType: 'ping', timeout: 5, checkRounds: 3, attemptsPerRound: 3, failuresRequired: 2,
  repair: 'rotate', taskId: '', profiles: [newProfile(accountId || '')], probeIds: [], botIds: [] });
const editRule = item => ({ ...item, targetMode: item.targetMode ?? 'inventory', checkType: item.checkType ?? 'tcp',
  interval: item.interval ?? DEFAULT_CLOUD_CHECK_INTERVAL, timeout: item.timeout ?? 5, checkRounds: item.checkRounds ?? 3,
  attemptsPerRound: item.attemptsPerRound ?? (item.checkType === 'ping' ? 3 : 2), failuresRequired: item.failuresRequired ?? 2,
  profiles: item.profiles.map(p => ({ ...p, spec: { ...p.spec, password: '' } })) });

export default function CloudWorkspace({ api, toast, Dialog, username, search = '', initialSection, onSectionChange, onSearchScopeChange, onConnect }) {
  const [saved] = useState(() => readWorkspaceLocation(username, 'cloud-filters') || {});
  const [section, setSection] = useState(() => sections.some(([id]) => id === initialSection) ? initialSection : 'rules');
  const [data, setData] = useState(null);
  const [choices, setChoices] = useState(EMPTY);
  const [provider, setProvider] = useState(saved.provider || '');
  const [accountFilter, setAccountFilter] = useState(saved.accountFilter || '');
  const [regionFilter, setRegionFilter] = useState(saved.regionFilter || '');
  const [instanceStatus, setInstanceStatus] = useState(saved.instanceStatus || '');
  const [page, setPage] = useState(saved.page || 1);
  const [selected, setSelected] = useState([]);
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState(search);
  const [editor, setEditor] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [details, setDetails] = useState(null);
  const [result, setResult] = useState(null);
  const [credential, setCredential] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const lock = useRef(false);
  const version = useRef(0);
  const latest = useRef('');
  const mounted = useRef(false);
  const catalogCache = useMemo(() => new Map(), [username]);
  const dialogOpen = Boolean(editor || confirm || details || result || credential);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { onSearchScopeChange?.({ tab: 'cloud', section: 'cloud' }); }, [onSearchScopeChange]);
  useEffect(() => {
    saveWorkspaceLocation(username, 'cloud-filters', { provider, accountFilter, regionFilter, instanceStatus, page });
  }, [username, provider, accountFilter, regionFilter, instanceStatus, page]);
  useEffect(() => {
    if (search === query) return;
    const timer = setTimeout(() => { setQuery(search); setPage(1); setSelected([]); }, 240);
    return () => clearTimeout(timer);
  }, [search, query]);
  useEffect(() => {
    if (dialogOpen) return;
    const qs = new URLSearchParams({ provider, accountId: section === 'instances' ? accountFilter : '', region: section === 'instances' ? regionFilter : '',
      status: section === 'instances' ? instanceStatus : '', search: query, page, summary: '1' });
    let active = true;
    let interval = 20000;
    const stop = startPolling(async signal => {
      if (lock.current) return;
      const before = version.current;
      const next = await api(ROOT + '/list/' + section + '?' + qs, { signal });
      if (!active || signal.aborted || before !== version.current) return;
      interval = next.active ? 5000 : 20000;
      const signature = JSON.stringify(next);
      if (latest.current !== signature) { latest.current = signature; setData(next); }
      setError('');
    }, () => interval, { onError: err => { interval = 20000; if (active) setError(err.message); } });
    return () => { active = false; stop(); };
  }, [api, section, provider, accountFilter, regionFilter, instanceStatus, query, page, revision, dialogOpen]);
  useEffect(() => {
    const controller = new AbortController();
    api(ROOT + '/choices', { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) setChoices(value);
    }).catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [api, revision]);

  function resetPage() { setData(null); latest.current = ''; setPage(1); setSelected([]); }
  function openEditor(value) { setFormError(''); setEditor(value); }
  function switchSection(next) {
    if (next === section) return;
    setSection(next); resetPage(); setProvider(''); setAccountFilter(''); setRegionFilter(''); setInstanceStatus('');
    onSectionChange?.(next);
  }
  const reload = () => setRevision(value => value + 1);
  const request = (path, method = 'GET', body) => api(ROOT + path, {
    method, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  async function run(fn, refresh = true) {
    if (lock.current) return;
    lock.current = true; version.current++; setBusy(true); setFormError('');
    try { await fn(); }
    catch (err) { if (mounted.current) { setFormError(err.message); toast(err.message); } }
    finally {
      lock.current = false; version.current++;
      if (mounted.current) { setBusy(false); if (refresh) reload(); }
    }
  }
  const ask = (title, content, accept, danger = false) => {
    setFormError(''); setConfirm({ title, content, accept, danger });
  };
  function askAction(action, rows) {
    const label = ACTIONS.find(([key]) => key === action)?.[1];
    ask('确认' + label, <><p>涉及 {rows.length} 台虚拟机。操作提交后可在运行记录查看结果。</p>
      {['delete', 'rotate'].includes(action) ? <p>执行前会重新检查所有地址的 DNS、任务和租约引用。</p> : null}
      <ul className="cloud-confirm-list">{rows.map(row => <li key={row.id}>{row.name} · {row.region} · {row.addresses.join(' / ') || '无公网地址'}</li>)}</ul></>,
    async () => {
      const response = await request('/instances/action', 'POST', { ids: rows.map(row => row.id), action, confirm: true });
      const failed = response.results.filter(item => !item.ok);
      toast(`已提交 ${response.results.length - failed.length} 项`);
      if (failed.length) setResult({ title: '操作提交结果', rows: failed.map(f => ({ label: rows.find(i => i.id === f.id)?.name, message: f.message })) });
      setSelected([]);
    }, action === 'delete');
  }
  async function showPreview(item, enable = false) {
    await run(async () => {
      const plan = await request('/rules/' + item.id + '/preview');
      const content = <Plan plan={plan} />;
      if (enable) ask('确认启用 · ' + item.name, <>{content}<p>确认后按这条规则自动创建实例，并按替换策略处理故障机。云资源可能产生费用。</p></>, async () => {
        await request('/rules/' + item.id + '/enable', 'POST', { enabled: true, confirm: true, revision: plan.revision });
        toast('自动补机已启用');
      });
      else setResult({ title: '补机预演 · ' + item.name, content });
    }, false);
  }
  function openRule(item, duplicate = false) {
    return run(async () => {
      const rule = await request('/rules/' + item.id);
      openEditor({ kind: 'rules', value: editRule(duplicate ? { ...rule, id: undefined, enabled: false, name: rule.name + ' 副本' } : rule) });
    }, false);
  }
  function saveEditor() {
    return run(async () => {
      const { kind, value } = editor;
      if (kind === 'import') {
        let accounts;
        const source = value.json.trim();
        if (!source.startsWith('[') && ['linode', 'digitalocean'].includes(value.provider)) {
          accounts = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map((line, index) => {
            const parts = line.split(/\s*---\s*/);
            if (parts.length > 2 || parts.some(part => !part)) throw new Error(`第 ${index + 1} 行请使用「备注---API Token」，或只填写 Token`);
            return { name: parts.length === 2 ? parts[0] : providerName(value.provider) + ' ' + (index + 1), credentials: { token: parts.at(-1) } };
          });
        } else {
          try { accounts = JSON.parse(source); } catch { throw new Error('请粘贴有效的 JSON 账号数组'); }
        }
        if (!Array.isArray(accounts)) throw new Error('请粘贴 JSON 账号数组');
        const response = await request('/accounts/import', 'POST', { accounts: accounts.map(row => ({ ...row, provider: row.provider || value.provider })) });
        const failures = response.results.filter(row => !row.ok);
        if (failures.length) setResult({ title: '账号导入结果', rows: failures.map(f => ({ label: '第 ' + f.line + ' 项', message: f.message })) });
        toast('已导入 ' + (response.results.length - failures.length) + ' 个账号');
      } else {
        const body = kind === 'rules' ? { ...value, profiles: value.profiles.map(profile => ({
          accountId: profile.accountId, regions: profile.regions, spec: profile.spec,
          regionOverrides: profile.regionOverrides, monthlyPrice: profile.monthlyPrice
        })) } : value;
        await request('/' + kind + (value.id ? '/' + value.id : ''), value.id ? 'PUT' : 'POST', body);
        toast(kind === 'instances' ? '创建请求已排队' : '已保存');
      }
      if (kind === 'accounts') {
        for (const key of catalogCache.keys()) if (key.startsWith('/accounts/' + value.id + '/catalog?')) catalogCache.delete(key);
      }
      setEditor(null);
    });
  }
  const patch = update => setEditor(previous => ({ ...previous, value: { ...previous.value, ...update } }));
  const rows = data?.items || [];
  const picked = rows.filter(row => selected.includes(row.id));
  const title = sections.find(([key]) => key === section)?.[1];
  const actionLabel = { rules: '新建规则', accounts: '添加账号', instances: '创建实例' }[section];
  const filterOptions = choices.accounts.filter(item => !provider || item.provider === provider);
  const copy = value => copyNoteText(value).then(() => toast('已复制')).catch(err => toast(err.message));
  const openDetails = row => run(async () => { setDetails(await request('/instances/' + row.id)); }, false);
  function manage(row, action, ruleId) {
    const label = { hold: '禁止自动回收', release: '解除保留', detach: '移出托管', adopt: '纳入补机规则', cancel: '取消排队创建' }[action];
    ask(label, <p>{row.name} · {row.addresses.join(' / ')}</p>, async () => {
      await request('/instances/' + row.id + '/manage', 'POST', { action, ruleId, confirm: true });
      setDetails(null); toast('已更新托管设置');
    });
  }
  const closeEditor = () => { if (!busy) setEditor(null); };
  const openAccountToken = () => {
    setFormError('');
    setCredential({ kind: 'token', accountId: editor.value.id, input: '', value: '' });
  };

  return <CatalogCache.Provider value={catalogCache}><section className="ops-workspace cloud-workspace">
    <header className="surface ops-header cloud-header">
      <div><span className="ops-eyebrow">云资源管理 · 备用池补充</span><strong>自动补机</strong></div>
      <button type="button" className="ghost" onClick={reload} aria-label="刷新自动补机"><RefreshCw size={16} />刷新</button>
    </header>
    <nav className="ops-tabs" aria-label="自动补机菜单">
      {sections.map(([id, label, Icon]) => <button type="button" key={id} className={id === section ? 'active' : ''} aria-current={id === section ? 'page' : undefined} onClick={() => switchSection(id)}><Icon size={16} />{label}</button>)}
    </nav>
    <div className="surface ops-content cloud-content">
      <div className="ops-content-head cloud-list-head">
        <div><strong>{title}</strong><span>{data ? '共 ' + data.total + ' 项' : '正在读取…'}</span></div>
        <div className="ops-content-actions cloud-actions">
          {section !== 'rules' && <Select label="云厂商" hideLabel value={provider} none="全部云厂商" items={PROVIDERS}
            onChange={value => { setProvider(value); setAccountFilter(''); setRegionFilter(''); resetPage(); }} />}
          {section === 'instances' && <>
            <Select label="账号" hideLabel value={accountFilter} none="全部账号" items={filterOptions} onChange={value => { setAccountFilter(value); resetPage(); }} />
            <Select label="区域" hideLabel value={regionFilter} none="全部区域" items={choices.regions || []}
              onChange={value => { setRegionFilter(value); resetPage(); }} />
            <Select label="虚拟机状态" hideLabel value={instanceStatus} none="全部状态" items={Object.entries(CLOUD_STATES).filter(([key]) => ['creating', 'provisioning', 'initializing', 'verifying', 'running', 'ready', 'allocated', 'waiting_release', 'held', 'stopped', 'uncertain', 'unhealthy', 'deleting', 'rotating', 'deleted'].includes(key)).map(([id, name]) => ({ id, name }))} onChange={value => { setInstanceStatus(value); resetPage(); }} />
          </>}
          {section === 'accounts' && <button className="ghost" onClick={() => openEditor({ kind: 'import', value: { json: '', provider: provider || 'linode' } })}>批量导入</button>}
          {actionLabel && <button className="primary" onClick={() => openEditor({ kind: section, value: section === 'accounts' ? newAccount(provider) : section === 'rules' ? newRule(filterOptions[0]?.id) : {
            accountId: accountFilter || filterOptions[0]?.id || '', quantity: 1, name: '', region: '', spec: newSpec()
          } })}><Plus size={16} />{actionLabel}</button>}
        </div>
      </div>
      {error && <p className="auth-error" role="alert">{error}</p>}
      {rows.length > 0 && ['accounts', 'instances'].includes(section) &&
        <div className={'cloud-bulk ' + (picked.length ? 'has-selection' : '')}>
          <label><input type="checkbox" checked={picked.length === rows.length} onChange={() => setSelected(picked.length === rows.length ? [] : rows.map(row => row.id))} /> 全选本页</label>
          <span>已选 {picked.length} 项</span>
          {picked.length > 0 && (section === 'accounts' ? <><button className="ghost" disabled={busy || picked.length > 20} onClick={() => run(async () => {
            const response = await request('/accounts/test', 'POST', { ids: picked.map(row => row.id) });
            setResult({ title: '批量测活', rows: response.results.map(entry => ({ label: picked.find(row => row.id === entry.id)?.name, message: entry.result?.message || entry.message })) });
          })}>批量测活</button><button className="ghost" disabled={busy || !picked.length || picked.length > 20} onClick={() => run(async () => {
            const response = await request('/accounts/sync', 'POST', { ids: picked.map(row => row.id) });
            setResult({ title: '批量同步实例', rows: response.results.map(entry => ({ label: picked.find(row => row.id === entry.id)?.name, message: entry.message || '已同步 ' + entry.synced + ' 台' })) });
          })}>同步所选账号</button></> : ACTIONS.filter(([id]) => id !== 'rotate' || rows.some(row => row.canRotate && row.managed))
            .map(([id, label]) => <button key={id} className={'ghost ' + (id === 'delete' ? 'danger-text-button' : '')} disabled={busy || id === 'rotate' && picked.some(row => !row.canRotate || !row.managed)} onClick={() => askAction(id, picked)}>批量{label}</button>))}
        </div>}
      {rows.length ? <div className="cloud-list">{rows.map(item => {
        const account = choices.accounts.find(entry => entry.id === item.accountId);
        const proxy = section === 'accounts' && item.proxyId ? choices.proxies?.find(entry => entry.id === item.proxyId) : null;
        const secondary = section === 'accounts' ? `${providerName(item.provider)} · ${item.proxyId ? proxy?.name || '代理不可用' : '直连'} · 托管 ${item.managed}/${item.maxInstances} 台 · 同步 ${item.total} 台`
          : section === 'instances' ? [providerName(item.provider), account?.name, item.region, item.size].filter(Boolean).join(' · ')
          : [item.accountName, item.ruleName, item.region, when(item.created)].filter(Boolean).join(' · ');
        const rowName = section === 'events' ? item.message : item.name;
        const cooling = section === 'accounts' && item.phase === 'limited' && item.due > Date.now();
        return <article className="cloud-row" key={item.id}>
          <div className="cloud-row-main">
            {['accounts', 'instances'].includes(section) && <input type="checkbox" aria-label={'选择 ' + item.name} checked={selected.includes(item.id)} onChange={() => setSelected(prev => prev.includes(item.id) ? prev.filter(id => id !== item.id) : [...prev, item.id])} />}
            {section === 'rules' ? <div className="cloud-rule-info">
              <strong>{rowName}</strong>
              <div className="cloud-rule-meta">
                <span className="cloud-rule-pool"><Database size={13} aria-hidden="true" />{item.plan.poolName || '备用池不可用'}</span>
                <span className="cloud-rule-family">IPv{item.family}</span>
                <span>{item.accountCount} 个账号</span>
              </div>
              {item.plan.reason ? <small className="cloud-rule-reason"><CircleAlert size={13} aria-hidden="true" />{item.plan.reason}</small>
                : (item.message || item.regions) && <small>{item.message || item.regions}</small>}
            </div> : <div><strong>{rowName}</strong><span>{secondary}</span>
              {section === 'instances' && <small>{item.addresses.join(' / ') || '等待公网地址'} {item.held ? '· 已保留' : item.ruleId ? '· 自动托管' : item.managed ? '· 手动创建' : '· 云端同步'}</small>}
              {item.message && section !== 'events' && <small>{item.message}</small>}
              {section === 'events' && <small>{[item.name, item.addresses.join(' / '), item.notification && item.notification !== 'skipped' ? 'TG ' + stateName(item.notification) : ''].filter(Boolean).join(' · ')}</small>}
            </div>}
          </div>
          <div className="cloud-row-state">
            <Badge phase={item.enabled === false ? 'disabled' : item.phase} />
            {section === 'accounts' && item.enabled && item.phase === 'limited' && <small>
              {cooling ? '预计重试 ' + when(item.due) : '等待自动重试'}
            </small>}
            {section === 'rules' && <div className="cloud-stock"><b>{item.plan.available}/{item.target}</b> {item.plan.targetMode === 'instances' ? '台可用' : '个可分配 IP'} {item.plan.pending ? '· 补充中 ' + item.plan.pending : ''}</div>}
            {section === 'instances' && item.healthProbes ? <small>探针 {item.healthReports}/{item.healthProbes}</small> : null}
          </div>
          <div className="cloud-row-actions">
            {section === 'accounts' && <>
              <button className="ghost" disabled={busy || !item.enabled || cooling} onClick={() => run(async () => { const test = await request('/accounts/' + item.id + '/test', 'POST'); toast(test.message); })}>测活</button>
              <button className="ghost" disabled={busy || !item.enabled || cooling} onClick={() => {
                setFormError('');
                setEditor({ kind: 'sync', value: { id: item.id, name: item.name, provider: item.provider, region: item.region } });
              }}>同步实例</button>
              <button className="ghost" onClick={() => openEditor({ kind: 'accounts', value: { ...item, credentials: {} } })}>编辑</button>
              <button className="ghost danger-text-button" onClick={() => ask('移除云账号', <p>{item.name} · 移除后从面板清除保存的凭证。</p>, () => request('/accounts/' + item.id, 'DELETE', { confirm: true }), true)}>移除</button>
            </>}
            {section === 'rules' && <>
              <button className="ghost" disabled={busy} onClick={() => showPreview(item)}>预演</button>
              <button className={item.enabled ? 'ghost' : 'primary'} disabled={busy} onClick={() => item.enabled
                ? run(() => request('/rules/' + item.id + '/enable', 'POST', { enabled: false }))
                : showPreview(item, true)}>{item.enabled ? '暂停' : '启用'}</button>
              {item.enabled && <button className="ghost" disabled={busy} onClick={() => run(async () => { await request('/rules/' + item.id + '/check', 'POST'); toast('已安排检查'); })}>立即检查</button>}
              <button className="ghost" disabled={busy} onClick={() => openRule(item)}>编辑</button>
              <button className="ghost" disabled={busy} onClick={() => openRule(item, true)}>复制</button>
              <button className="ghost danger-text-button" onClick={() => ask('删除补机规则', <p>确认删除「{item.name}」？需要先解除所有托管实例。</p>, () => request('/rules/' + item.id, 'DELETE', { confirm: true }), true)}>删除</button>
            </>}
            {section === 'instances' && <>
              {item.addresses.length > 0 && <button className="ghost" onClick={() => copy(item.addresses.join('\n'))}><Copy size={14} />IP</button>}
              {item.addresses.length > 0 && <button className="ghost" onClick={() => copy('ssh ' + (item.username || 'root') + '@' + item.addresses[0])}>复制 SSH</button>}
              <button className="ghost" disabled={busy} onClick={() => openDetails(item)}>管理</button>
            </>}
          </div>
        </article>;
      })}</div> : <div className="ops-empty"><Cloud size={32} /><strong>{data ? '没有匹配的' + title : '正在读取…'}</strong></div>}
      {data?.pages > 1 && <div className="cloud-pagination">
        <button className="ghost" disabled={data.page <= 1} onClick={() => { setPage(data.page - 1); setSelected([]); }}>上一页</button>
        <span>{data.page} / {data.pages}</span><button className="ghost" disabled={data.page >= data.pages} onClick={() => { setPage(data.page + 1); setSelected([]); }}>下一页</button>
      </div>}
    </div>

    {editor && <Dialog className="cloud-editor-dialog" title={editor.kind === 'import' ? '批量导入云账号' : editor.kind === 'sync' ? '同步云端虚拟机' : editor.value.id ? '编辑' + title : actionLabel} wide onClose={closeEditor}
      footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={busy} onClick={closeEditor}>取消</button><button className="primary" type="submit" form="cloud-editor" disabled={busy}>{busy ? '处理中…' : editor.kind === 'sync' ? '同步' : editor.kind === 'instances' ? '确认创建' : '保存'}</button></div></>}>
      <form id="cloud-editor" className="cloud-form" onSubmit={e => { e.preventDefault(); if (editor.kind === 'sync') run(async () => {
        const response = await request('/accounts/' + editor.value.id + '/sync', 'POST', { region: editor.value.region });
        toast('已同步 ' + response.synced + ' 台实例'); setEditor(null);
      }); else saveEditor(); }}>
        {editor.kind === 'accounts' && <AccountForm value={editor.value} patch={patch} bots={choices.bots} proxies={choices.proxies || []} api={api} onViewToken={openAccountToken} />}
        {editor.kind === 'rules' && <RuleForm value={editor.value} patch={patch} choices={choices} api={api} />}
        {editor.kind === 'instances' && <InstanceForm value={editor.value} patch={patch} accounts={choices.accounts} api={api} />}
        {editor.kind === 'sync' && <><p>{editor.value.name}</p>{editor.value.provider === 'aws' && <SyncRegion value={editor.value} patch={patch} api={api} />}</>}
        {editor.kind === 'import' && <>
          <Select label="未指定 provider 时使用" items={Object.entries(CLOUD_PROVIDERS).map(([id, info]) => ({ id, name: info.label }))} value={editor.value.provider} onChange={provider => patch({ provider })} />
          <label className="cloud-field"><span>{['linode', 'digitalocean'].includes(editor.value.provider)
            ? '每行填「备注---API Token」或单个 Token。混合云商可粘贴 JSON 数组。'
            : '粘贴 JSON 数组，每条填写 name 和 credentials，可选 provider、region、maxInstances'}</span>
            <textarea rows={8} autoComplete="off" spellCheck={false} placeholder={'[{"name":"账号一","credentials":{"token":"本地填入"}}]'} value={editor.value.json} onChange={e => patch({ json: e.target.value })} required /></label>
        </>}
        {!credential && formError && <p className="auth-error" role="alert">{formError}</p>}
      </form>
    </Dialog>}

    {details && !confirm && !credential && <Dialog title={details.name} wide onClose={() => setDetails(null)}>
      <div className="cloud-detail">
        <div className="cloud-detail-meta"><Badge phase={details.phase} /><span>{details.accountName} · {details.region} · {details.remoteId || '尚无云端 ID'}</span></div>
        <div>{details.addresses.join(' / ') || '暂无公网地址'}</div>
        {details.message && <p>{details.message}</p>}
        {details.usage.details?.some(ip => ip.references.length) && <ul className="cloud-confirm-list">{details.usage.details.flatMap(ip => ip.references.map(ref => <li key={ip.address + ref.id}>{ip.address} · {ref.name} · {ref.detail}</li>))}</ul>}
        <div className="cloud-actions">{ACTIONS.filter(([id]) => id !== 'rotate' || details.canRotate && details.managed).map(([id, name]) => <button className={'ghost ' + (id === 'delete' ? 'danger-text-button' : '')}
          key={id} disabled={busy || !details.remoteId || id !== 'start' && details.usage.used || id === 'rotate' && (!details.canRotate || !details.managed)} onClick={() => askAction(id, [details])}>{name}</button>)}</div>
        <div className="cloud-actions">
          {details.canCancel && <button className="ghost" onClick={() => manage(details, 'cancel')}>取消排队创建</button>}
          <button className="ghost" onClick={() => manage(details, details.held || details.phase === 'allocated' ? 'release' : 'hold')}>{details.held || details.phase === 'allocated' ? '解除保留' : '禁止自动回收'}</button>
          {details.managed && <button className="ghost" onClick={() => manage(details, 'detach')}>移出托管</button>}
          {details.passwordConfigured && <button className="ghost" onClick={() => setCredential({ kind: 'password', input: '', value: '' })}>查看实例密码</button>}
          {details.privateKeyAvailable && <button className="ghost" onClick={() => setCredential({ kind: 'private-key', input: '', value: '' })}>查看连接私钥</button>}
          {details.passwordConfigured && details.status === 'running' && details.addresses.length > 0 && <button className="ghost" onClick={() =>
            ask('连接网页终端', <p>将 {details.addresses[0]} 加入服务器列表并打开 SSH 终端。</p>, async () => {
              const { server } = await request('/instances/' + details.id + '/ssh', 'POST', { address: details.addresses[0], confirm: true });
              onConnect?.(server);
            })}>连接网页终端</button>}
        </div>
        {!details.ruleId && <Select label="纳入补机规则" none="请选择" items={choices.rules} value="" onChange={ruleId => { if (ruleId) manage(details, 'adopt', ruleId); }} />}
      </div>
    </Dialog>}
    {confirm && <Dialog title={confirm.title} onClose={() => { if (!busy) setConfirm(null); }} footer={<><span /><div className="dialog-actions">
      <button className="ghost" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
      <button className={'primary ' + (confirm.danger ? 'danger-action' : '')} disabled={busy} onClick={() => run(async () => {
        await confirm.accept(); setConfirm(null); setDetails(null);
      })}>{busy ? '提交中…' : '确认执行'}</button>
    </div></>}>
      <div className="cloud-detail">{confirm.content}{formError && <p className="auth-error" role="alert">{formError}</p>}</div>
    </Dialog>}
    {result && <Dialog title={result.title} wide onClose={() => setResult(null)}>
      <div className="cloud-detail">{result.content || <ul className="cloud-confirm-list">{result.rows.map((row, index) => <li key={index}>{row.label} · {row.message}</li>)}</ul>}</div>
    </Dialog>}
    {credential && <Dialog title={credential.kind === 'token' ? '查看已保存的 API Token' : credential.kind === 'private-key' ? '实例连接私钥' : '实例密码'}
      onClose={() => { if (!busy) { setCredential(null); setFormError(''); } }}>
      <form className="cloud-form" onSubmit={e => { e.preventDefault(); run(async () => {
        const path = credential.kind === 'token' ? '/accounts/' + credential.accountId + '/token' : '/instances/' + details.id + '/' + credential.kind;
        const response = await request(path, 'POST', { password: credential.input });
        setCredential({ ...credential, input: '', value: response.token || response.privateKey || response.password });
      }, false); }}>
        {credential.value ? <>{credential.kind === 'private-key' ? <textarea rows={6} readOnly aria-label="实例连接私钥" value={credential.value} />
          : <input readOnly aria-label={credential.kind === 'token' ? '已保存的 API Token' : '实例连接凭证'} value={credential.value} />}<button type="button" className="ghost" onClick={() => copy(credential.value)}>复制凭证</button></>
          : <><Input label="验证面板密码" type="password" autoComplete="current-password" required value={credential.input} onChange={input => setCredential({ ...credential, input, value: '' })} /><button className="primary" disabled={busy}>验证</button></>}
        {formError && <p className="auth-error" role="alert">{formError}</p>}
      </form>
    </Dialog>}
  </section></CatalogCache.Provider>;
}

function Badge({ phase }) {
  const tone = ['online', 'ready', 'running', 'success'].includes(phase) ? 'good'
    : ['bad_credentials', 'permission', 'failed', 'unhealthy', 'proxy_error', 'error'].includes(phase) ? 'bad'
      : ['stopped', 'disabled', 'deleted', 'missing', 'unknown'].includes(phase) ? 'muted' : 'pending';
  return <span className={'cloud-badge ' + tone}>{stateName(phase)}</span>;
}
function Plan({ plan }) {
  return <div className="cloud-plan">
    <div><ShieldCheck size={18} /><strong>{plan.poolName || '目标池不可用'}</strong></div>
    <div className="cloud-plan-counts">
      <span><b>{plan.available}/{plan.target}</b>{plan.targetMode === 'instances' ? '台可用备用机' : '可分配 IP'}</span><span><b>{plan.pending}</b>补充中</span><span><b>{plan.starts}</b>可新建</span>
    </div>
    {plan.reason && <p>{plan.reason}</p>}
    <p>{plan.probes.length} 个验收探针 · 今日已排队创建 {plan.attempts} 台</p>
    {plan.monthlyBudget > 0 && <p>按录入单价估算月费 ${plan.reservedMonthly.toFixed(2)} / ${plan.monthlyBudget.toFixed(2)} USD</p>}
    <ol className="cloud-confirm-list">{plan.routes.map(row => <li key={row.accountId + row.region}>{row.accountName} · {row.region} · {row.managed}/{row.maxInstances} 台
      {row.usable ? '' : ' · 暂不可用'}{row.repairAction === 'delete' ? ' · 销毁重建' : row.repairAction === 'rotate' ? ' · 支持时先换 IPv4' : ''}</li>)}</ol>
  </div>;
}

function Input({ label, onChange, ...props }) {
  return <label className="cloud-field"><span>{label}</span><input {...props} value={props.value ?? ''} onChange={e => onChange(e.target.value)} /></label>;
}
function Toggle({ label, checked, onChange }) { return <label className="cloud-toggle"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />{label}</label>; }
function Checklist({ label, items, value, onChange, empty = '暂无可选项' }) {
  return <fieldset className="cloud-checklist"><legend>{label}</legend>{items.length ? items.map(item => <Toggle key={item.id} label={item.name}
    checked={value.includes(item.id)} onChange={checked => onChange(checked ? [...value, item.id] : value.filter(id => id !== item.id))} />) : <small>{empty}</small>}</fieldset>;
}
function AccountForm({ value, patch, bots, proxies, api, onViewToken }) {
  const meta = CLOUD_PROVIDERS[value.provider];
  const [showToken, setShowToken] = useState(false);
  const [manualAzureScope, setManualAzureScope] = useState(false);
  const hasSavedToken = Boolean(value.id && !value.credentials.token);
  const tokenAction = hasSavedToken ? '查看已保存的 API Token' : showToken ? '隐藏 API Token' : '显示输入的 API Token';
  const [options, setOptions] = useState({});
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef(null);
  const current = useRef(value);
  current.current = value;
  useEffect(() => () => request.current?.abort(), []);

  async function discover(next = value) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setNotice('');
    setPending(true);
    try {
      const result = await api(ROOT + '/accounts/discover', {
        method: 'POST', body: JSON.stringify(next), signal: controller.signal
      });
      if (controller.signal.aborted) return;
      setOptions(result);
      if (next.provider === 'azure' && result.selectedSubscription) {
        const credentials = current.current.credentials;
        patch({ credentials: { ...credentials, subscriptionId: credentials.subscriptionId || result.selectedSubscription,
          resourceGroup: credentials.resourceGroup || result.selectedResourceGroup || '' } });
      }
      const text = next.provider === 'azure' ? result.resourceGroups?.length ? '已读取 Azure 资源组' : '请选择订阅或填写资源组来验证访问权限'
        : next.provider === 'linode' || next.provider === 'digitalocean' ? 'Token 验证通过，可以读取实例' : '凭证验证通过';
      setNotice({ text });
    } catch (error) {
      if (!controller.signal.aborted) {
        const text = !error.status ? '无法连接面板，请检查网络后重试'
          : error.message === '请求失败' ? `验证请求未返回详细结果（HTTP ${error.status}），请检查面板网关或服务日志` : error.message;
        setNotice({ text, error: true });
        setOptions({});
      }
    } finally { if (!controller.signal.aborted) setPending(false); }
  }

  function changeCredential(id, next) {
    request.current?.abort();
    setOptions({});
    setPending(false);
    setNotice('');
    patch({ credentials: { ...value.credentials, [id]: next,
      ...(value.provider === 'azure' && ['tenantId', 'clientId', 'clientSecret', 'subscriptionId'].includes(id) ? { resourceGroup: '' } : {}),
      ...(value.provider === 'azure' && ['tenantId', 'clientId', 'clientSecret'].includes(id) ? { subscriptionId: '' } : {}) } });
  }
  function selectSubscription(subscriptionId) {
    const credentials = { ...value.credentials, subscriptionId, resourceGroup: '' };
    patch({ credentials });
    setOptions(current => ({ ...current, resourceGroups: [] }));
    void discover({ ...value, credentials });
  }

  return <>
    <section className="cloud-section">
      <h3>账号信息</h3>
      <div className="cloud-form-grid">
        {value.id ? <div className="cloud-field"><span>云厂商</span><strong>{meta.label}</strong></div>
          : <Select label="云厂商" value={value.provider} onChange={provider => {
            request.current?.abort(); setOptions({}); setPending(false); setNotice(''); setShowToken(false);
            setManualAzureScope(false);
            patch({ provider, credentials: {}, region: '' });
          }} items={PROVIDERS} />}
        <Input label="账号名称" required value={value.name} onChange={name => patch({ name })} maxLength={120} placeholder="例如 Linode 新加坡" />
        <Select label="云 API 代理" value={value.proxyId || ''} none="直连（默认）"
          selectedLabel={value.proxyId ? '所选代理已删除' : undefined}
          items={proxies.map(proxy => ({ ...proxy, detail: proxy.type === 'socks5' ? 'SOCKS5' : 'HTTP CONNECT' }))}
          onChange={proxyId => {
            request.current?.abort(); setOptions({}); setPending(false); setNotice('');
            patch({ proxyId });
          }} />
      </div>
      <Toggle label="启用账号" checked={value.enabled} onChange={enabled => patch({ enabled })} />
    </section>
    <section className="cloud-section">
      <h3>{value.provider === 'linode' || value.provider === 'digitalocean' ? 'API Token' : '云账号凭证'}</h3>
      <p>{value.provider === 'linode' ? '填写个人 API Token。自动开机和回收需要 Linodes 读写权限。'
        : value.provider === 'digitalocean' ? '填写云平台生成的 API Token。' : '填入云平台生成的凭证后，可以先验证。'}</p>
      <div className="cloud-form-grid">
        {meta.credentials.filter(([id]) => !['subscriptionId', 'resourceGroup'].includes(id)).map(([id, name]) => id === 'serviceAccount'
          ? <label key={id} className="cloud-field cloud-span"><span>{name}</span><textarea rows={5} spellCheck={false} autoComplete="off" required={!value.id}
            value={value.credentials[id] || ''} onChange={event => changeCredential(id, event.target.value)} /></label>
          : id === 'token' ? <div className="cloud-field" key={id}>
            <label htmlFor="cloud-account-token">{name}</label>
            <div className="cloud-token-field password-field">
              <input id="cloud-account-token" type={showToken ? 'text' : 'password'} required={!value.id} autoComplete="off" spellCheck={false} autoCapitalize="off"
                value={value.credentials.token || ''} placeholder={value.id ? '留空沿用已保存的 Token' : undefined} onChange={event => changeCredential(id, event.target.value)} />
              <button type="button" className="ghost icon-button password-toggle" aria-label={tokenAction}
                title={tokenAction} onClick={() => hasSavedToken ? onViewToken() : setShowToken(visible => !visible)}>
                {showToken && !hasSavedToken ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>
          : <Input key={id} label={name} value={value.credentials[id]} required={!value.id && id !== 'sessionToken'} type={/secret|token/i.test(id) ? 'password' : 'text'}
            autoComplete="off" onChange={data => changeCredential(id, data)} />)}
        {value.provider === 'azure' && (manualAzureScope ? <>
          <Input label="Azure 订阅 ID" value={value.credentials.subscriptionId} required={!value.id} onChange={subscriptionId => changeCredential('subscriptionId', subscriptionId)} />
          <Input label="Azure 资源组名称" value={value.credentials.resourceGroup} required={!value.id} onChange={resourceGroup => changeCredential('resourceGroup', resourceGroup)} />
        </> : <>
          <Select label="Azure 订阅" value={value.credentials.subscriptionId || ''} items={options.subscriptions} required
            placeholder={value.id ? '沿用已保存订阅' : '先读取 Azure 订阅'} onChange={selectSubscription} />
          <Select label="Azure 资源组" value={value.credentials.resourceGroup || ''} items={options.resourceGroups} required
            placeholder={value.id ? '沿用已保存资源组' : '先选择订阅'} onChange={resourceGroup => patch({ credentials: { ...value.credentials, resourceGroup } })} />
        </>)}
        {value.provider === 'aws' && <Select label="AWS 默认区域" value={value.region} items={options.regions}
          placeholder={pending ? '正在读取…' : '默认 us-east-1，可验证后选择'} onChange={region => patch({ region })} />}
      </div>
      <div className="cloud-actions">
        <button type="button" className="ghost" disabled={pending} onClick={() => discover()}>
          <ShieldCheck size={15} />{pending ? '正在读取…' : value.provider === 'azure' && !manualAzureScope ? '读取 Azure 订阅' : '验证凭证'}
        </button>
        {value.provider === 'azure' && <button type="button" className="ghost" onClick={() => setManualAzureScope(value => !value)}>
          {manualAzureScope ? '从列表选择' : '手动填写订阅和资源组'}
        </button>}
        {notice && <span role={notice.error ? 'alert' : 'status'} className={notice.error ? 'auth-error' : 'cloud-catalog-status'}>{notice.text}</span>}
      </div>
    </section>
    <details className="cloud-form-advanced" open>
      <summary>托管上限与告警</summary>
      <div className="cloud-form cloud-advanced-fields">
        <Input label="账号托管实例上限" type="number" min={1} max={100} required value={value.maxInstances} onChange={maxInstances => patch({ maxInstances })} />
        {value.provider === 'aws' && value.id && <Toggle label="清除旧 Session Token" checked={Boolean(value.credentials.clearSessionToken)} onChange={clearSessionToken => patch({ credentials: { ...value.credentials, clearSessionToken } })} />}
        <Checklist label="账号告警机器人" empty="未设置可用机器人" items={bots.filter(bot => bot.enabled !== false)} value={value.botIds} onChange={botIds => patch({ botIds })} />
      </div>
    </details>
  </>;
}

function useCatalog(api, accountId, params = {}, enabled = true) {
  const cache = useContext(CatalogCache);
  const requestKey = enabled && accountId ? '/accounts/' + accountId + '/catalog?' + new URLSearchParams(params) : '';
  const cached = requestKey && cache.get(requestKey);
  const fresh = cached && cached.expires > Date.now() ? cached.data : null;
  const [result, setResult] = useState(() => ({ key: requestKey, data: fresh, error: '' }));
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!requestKey || fresh) return;
    const controller = new AbortController();
    api(ROOT + requestKey, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) {
        if (!cache.has(requestKey) && cache.size >= 24) cache.delete(cache.keys().next().value);
        cache.set(requestKey, { data, expires: Date.now() + 120000 });
        setResult({ key: requestKey, data, error: '' });
      }
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ key: requestKey, data: null, error: error.message });
    });
    return () => controller.abort();
  }, [api, cache, requestKey, revision]);
  const current = requestKey && result.key === requestKey ? result : EMPTY_OPTIONS;
  return { data: fresh || current.data || EMPTY_OPTIONS, error: current.error || '', pending: Boolean(requestKey && !fresh && !current.data && !current.error),
    retry: () => { cache.delete(requestKey); setResult({ key: '', data: null, error: '' }); setRevision(value => value + 1); } };
}

function CatalogStatus({ query }) {
  if (query.pending) return <div className="cloud-catalog-status" role="status"><RefreshCw size={14} className="cloud-syncing" />正在同步云端选项…</div>;
  if (query.error) return <div className="cloud-catalog-status" role="status"><span>{query.error}</span><button className="ghost" type="button" onClick={query.retry}>重试同步</button></div>;
  return null;
}

function SyncRegion({ value, patch, api }) {
  const query = useCatalog(api, value.id);
  return <><Select label="同步区域" value={value.region} items={query.data.regions} none="账号默认区域" onChange={region => patch({ region })} /><CatalogStatus query={query} /></>;
}

const accountChoices = accounts => accounts.map(item => ({ id: item.id, name: item.name,
  detail: providerName(item.provider) + (item.enabled ? '' : ' · 已停用') }));

function InstanceForm({ value, patch, accounts, api }) {
  const account = accounts.find(item => item.id === value.accountId);
  return <>
    <section className="cloud-section">
      <h3>选择云账号</h3>
      <div className="cloud-form-grid">
        <Select label="云账号" value={value.accountId} required items={accountChoices(accounts)} onChange={accountId => patch({ accountId, region: '', spec: newSpec() })} />
        <Input label="创建数量" type="number" min={1} max={20} required value={value.quantity} onChange={quantity => patch({ quantity })} />
      </div>
    </section>
    {account && <section className="cloud-section">
      <h3>选择实例配置</h3>
      <SpecFields key={account.id} account={account} api={api} value={value.spec} regions={value.region ? [value.region] : []}
        onRegions={regions => patch({ region: regions[0] || '', spec: resetRegionSpec(value.spec) })} onChange={spec => patch({ spec })} />
      <details className="cloud-form-advanced"><summary>自定义名称</summary>
        <Input label="名称前缀" value={value.name} onChange={name => patch({ name })} placeholder="nr" /></details>
    </section>}
  </>;
}

function RuleForm({ value, patch, choices, api }) {
  const [pickedAccounts, setPickedAccounts] = useState([]);
  const configuredAccounts = value.profiles.filter(profile => profile.accountId);
  const availableAccounts = choices.accounts.filter(account => !configuredAccounts.some(profile => profile.accountId === account.id));
  const remainingAccounts = MAX_CLOUD_RULE_ACCOUNTS - configuredAccounts.length;
  const selectedAccounts = pickedAccounts.filter(id => availableAccounts.some(account => account.id === id)).slice(0, remainingAccounts);
  const pool = choices.pools.find(item => item.id === value.poolId);
  const primaryProvider = choices.accounts.find(account => account.id === value.profiles[0]?.accountId)?.provider;
  const defaultTarget = value.targetMode === 'instances' && primaryProvider === 'linode' ? DEFAULT_LINODE_RULE_TARGET : '';
  const ping = value.checkType === 'ping';
  const canRotate = Number(value.family) === 4 && value.profiles.some(profile => CLOUD_NETWORK[choices.accounts.find(account => account.id === profile.accountId)?.provider]?.rotation);
  const failureLabel = canRotate ? '支持时先换 IPv4，再重建' : '回收故障备用机并重建';
  const boundProbes = choices.probes.filter(probe => pool?.probeIds?.includes(probe.id)).map(probe => ({
    ...probe, name: probe.name + ' · ' + (probe.enabled === false ? '已停用' : probe.status !== 'online' ? '离线' : ping && !supportsPoolHealthCheck(probe.agentVersion) ? '需升级' : '在线')
  }));
  function profilePatch(index, update) { patch({ profiles: value.profiles.map((row, i) => i === index ? { ...row, ...update } : row) }); }
  function reorder(index, delta) {
    const profiles = [...value.profiles], target = index + delta;
    [profiles[target], profiles[index]] = [profiles[index], profiles[target]];
    patch({ profiles });
  }
  return <>
    {value.enabled && <p>保存后规则会暂停，重新预演并确认即可继续。</p>}
    <section className="cloud-section">
      <h3>保持备用机</h3>
      <div className="cloud-form-grid">
        <Input label="规则名称" required value={value.name} onChange={name => patch({ name })} />
        <Input label={value.targetMode === 'inventory' ? '目标可分配 IP 数' : '保持几台可用备用机'} required type="number" min={1} max={100} value={value.target ?? defaultTarget} onChange={target => patch({ target })} />
        <Select label="通过检测后加入" required placeholder="请选择备用 IP 池" value={value.poolId} items={choices.pools} onChange={poolId => patch({ poolId, probeIds: [] })} />
        <Select label="地址类型" value={value.family} onChange={family => patch({ family: Number(family) })} items={[{ id: 4, name: 'IPv4' }, { id: 6, name: 'IPv6' }]} />
      </div>
    </section>
    <section className="cloud-section">
      <h3>参与补机的云账号</h3>
      <p>已配置 {configuredAccounts.length} / {MAX_CLOUD_RULE_ACCOUNTS} 个账号，共用本规则的目标台数。按下方顺序补机，账号不可用或已到上限时使用下一个。</p>
      {remainingAccounts > 0 && availableAccounts.length > 0 ? <details className="cloud-rule-account-picker">
        <summary><Plus size={16} aria-hidden="true" />添加云账号（可多选）</summary>
        <fieldset className="cloud-rule-account-options">
          <legend className="cloud-account-picker-label">选择参与补机的账号</legend>
          {accountChoices(availableAccounts).map(account => <label className="cloud-toggle" key={account.id}>
            <input type="checkbox" checked={selectedAccounts.includes(account.id)}
              disabled={selectedAccounts.length >= remainingAccounts && !selectedAccounts.includes(account.id)}
              onChange={event => setPickedAccounts(event.target.checked ? [...selectedAccounts, account.id] : selectedAccounts.filter(id => id !== account.id))} />
            <span><strong>{account.name}</strong><small>{account.detail}</small></span>
          </label>)}
        </fieldset>
        <button type="button" className="ghost cloud-compact-button" disabled={!selectedAccounts.length} onClick={event => {
          event.currentTarget.closest('details').open = false;
          patch({ profiles: [...configuredAccounts, ...selectedAccounts.map(newProfile)] });
          setPickedAccounts([]);
        }}>添加所选账号{selectedAccounts.length ? '（' + selectedAccounts.length + '）' : ''}</button>
      </details> : remainingAccounts > 0 && <p>{choices.accounts.length ? '要加入更多账号，请先在「云账号」中添加。' : '请先在「云账号」中添加账号。'}</p>}
      {value.profiles.map((profile, index) => {
        const account = choices.accounts.find(item => item.id === profile.accountId);
        const used = value.profiles.filter((_, i) => i !== index).map(row => row.accountId);
        return <fieldset className="cloud-form-panel" key={profile.accountId || 'empty'}>
          <legend>{index ? '备用账号 ' + index : '首选账号'}</legend>
          <div className="cloud-profile-head">
            <Select label="云账号" value={profile.accountId} required onChange={accountId => profilePatch(index, newProfile(accountId))}
              items={accountChoices(choices.accounts.filter(item => !used.includes(item.id)))} />
            {value.profiles.length > 1 && <div className="cloud-actions">
              <button type="button" className="ghost" disabled={index === 0} onClick={() => reorder(index, -1)}>上移</button>
              <button type="button" className="ghost" disabled={index === value.profiles.length - 1} onClick={() => reorder(index, 1)}>下移</button>
              <button type="button" className="ghost danger-text-button" onClick={() => patch({ profiles: value.profiles.filter((_, i) => i !== index) })}>移除</button>
            </div>}
          </div>
          {Number(value.monthlyBudget) > 0 && <Input label="这个账号的单台月费估值（USD）" type="number" min="0.01" step="0.01" required value={profile.monthlyPrice} onChange={monthlyPrice => profilePatch(index, { monthlyPrice })} />}
          {account && <SpecFields key={account.id} api={api} account={account} value={profile.spec} regions={profile.regions} multiple family={value.family}
            repairAction={cloudRepairAction(account.provider, Number(value.family), value.repair, 0, Number(value.rotationLimit))}
            onRegions={regions => profilePatch(index, { regions, spec: regions[0] === profile.regions[0] ? profile.spec : resetRegionSpec(profile.spec),
              regionOverrides: Object.fromEntries(Object.entries(profile.regionOverrides || {}).filter(([region]) => regions.slice(1).includes(region))) })}
            onChange={spec => profilePatch(index, { spec })}
            overrides={profile.regionOverrides || {}} onOverride={(region, spec) => profilePatch(index, { regionOverrides: { ...profile.regionOverrides, [region]: spec } })} />}
        </fieldset>;
      })}
    </section>
    <section className="cloud-section">
      <h3><Activity size={16} />连通性检测</h3>
      <div className="cloud-form-grid">
        <Select label="检测方式" value={value.checkType} onChange={checkType => patch({ checkType })} items={[{ id: 'ping', name: 'Ping' }, { id: 'tcp', name: 'TCP 端口' }]} />
        {ping ? <Input label="每轮 Ping 次数" required type="number" min={1} max={10} value={value.attemptsPerRound} onChange={attemptsPerRound => patch({ attemptsPerRound })} /> :
          <Input label="TCP 端口" required type="number" min={1} max={65535} value={value.port} onChange={port => patch({ port })} />}
        <Input label="每轮超时（秒）" required type="number" min={1} max={30} value={value.timeout} onChange={timeout => patch({ timeout })} />
        <Input label="复查间隔（秒）" required type="number" min={60} max={86400} value={value.interval} onChange={interval => patch({ interval })} />
      </div>
      <Checklist label="探针 · 留空使用池内全部绑定探针" items={boundProbes} value={value.probeIds} onChange={probeIds => patch({ probeIds })} empty="先选择有绑定探针的备用池" />
      <details className="cloud-form-advanced">
        <summary>检测与回收条件</summary>
        <div className="cloud-form-grid">
          <Input label="每次检查轮数" required type="number" min={1} max={10} value={value.checkRounds} onChange={checkRounds => patch({ checkRounds })} />
          {!ping && <Input label="连续几次检查失败才处理" required type="number" min={2} max={5} value={value.failuresRequired} onChange={failuresRequired => patch({ failuresRequired })} />}
          {!ping && <Input label="每轮 TCP 尝试次数" required type="number" min={1} max={10} value={value.attemptsPerRound} onChange={attemptsPerRound => patch({ attemptsPerRound })} />}
          <Select label="失败后的操作" value={!canRotate && value.repair === 'rotate' ? 'rebuild' : value.repair} onChange={repair => patch({ repair })}
            items={[...(canRotate ? [{ id: 'rotate', name: failureLabel }] : []), { id: 'rebuild', name: '回收故障备用机并重建' }, { id: 'notify', name: '只通知，保留故障机' }]} />
          {canRotate && value.repair === 'rotate' && <Input label="单实例换 IP 上限" type="number" min={0} max={10} value={value.rotationLimit} onChange={rotationLimit => patch({ rotationLimit })} />}
        </div>
      </details>
      {ping && <p>任一探针 Ping 通即可结束本次检查。全部探针跑完每一轮且都失败时，才会按规则处理。云端防火墙需允许探针的 ICMP。</p>}
    </section>
    <details className="cloud-section cloud-form-advanced">
      <summary>通知、初始化和用量限制</summary>
      <div className="cloud-form-grid">
        <Select label="目标统计" value={value.targetMode} onChange={targetMode => patch({ targetMode })}
          items={[{ id: 'instances', name: '按本规则的可用备用机' }, { id: 'inventory', name: '按整个池的可分配 IP' }]} />
        <Input label="同时补机上限" min={1} max={5} type="number" value={value.parallel} onChange={parallel => patch({ parallel })} />
        <Input label="每日创建次数上限" min={1} max={100} type="number" placeholder="留空不限" value={value.dailyLimit} onChange={dailyLimit => patch({ dailyLimit })} />
        <Input label="估算月费上限（USD，可选）" type="number" min={0} step="0.01" value={value.monthlyBudget} onChange={monthlyBudget => patch({ monthlyBudget })} />
        <Select label="首次检测通过后执行的初始化任务" value={value.taskId} none="无需初始化任务" onChange={taskId => patch({ taskId })} items={choices.tasks} />
      </div>
      <Checklist label="补机通知机器人" items={choices.bots.filter(bot => bot.enabled !== false)} value={value.botIds} onChange={botIds => patch({ botIds })} empty="未设置可用机器人" />
    </details>
  </>;
}

function resetRegionSpec(value) {
  return { ...value, size: '', image: '', network: '', subnet: '', firewall: '', keyName: '' };
}

function SpecFields({ account, api, value, regions, onRegions, onChange, multiple, family, repairAction, overrides = {}, onOverride }) {
  const meta = CLOUD_PROVIDERS[account.provider];
  const network = CLOUD_NETWORK[account.provider];
  const wantsIpv6 = Number(family) === 6 || value.ipv6 === true;
  const discovery = useCatalog(api, account.id);
  const region = regions[0] || '';
  const allRegions = discovery.data.regions || [];
  return <>
    <Select label={multiple ? '首选' + meta.region : meta.region} value={region} items={allRegions} required
      placeholder={discovery.pending ? '正在同步官方区域…' : '请选择官方区域'} onChange={next => onRegions([next, ...regions.slice(1).filter(item => item !== next)])} />
    <CatalogStatus query={discovery} />
    {multiple && region && <>
      <Select label="备用区域" placeholder="从官方列表添加备用区域" value="" items={allRegions.filter(item => !regions.includes(item.id))}
        disabled={regions.length >= 10} onChange={next => onRegions([...regions, next])} />
      {regions.length > 1 && <div className="cloud-region-chips">
        {regions.slice(1).map((item, index) => <button type="button" className="ghost" key={item} onClick={() => onRegions(regions.filter(current => current !== item))}
          aria-label={'移除备用区域 ' + item}>{index + 1}. {allRegions.find(option => option.id === item)?.label || item}<X size={13} /></button>)}
      </div>}
    </>}
    {region && <RegionSpec fields={value} onChange={onChange} account={account} region={region} api={api} wantsIpv6={wantsIpv6} />}
    {multiple && regions.length > 1 && ['aws', 'azure'].includes(account.provider) &&
      <p>{account.provider === 'aws' ? '备用区域需选当地 AMI。' : '备用区域需选当地 Azure 子网。'}</p>}
    {multiple && regions.length > 1 && <details className="cloud-form-advanced">
      <summary>单独配置备用区域</summary>
      {regions.slice(1).map(item => <details key={item} className="cloud-form-panel cloud-region-override">
        <summary>{allRegions.find(option => option.id === item)?.label || item}</summary>
        <RegionOverride account={account} api={api} region={item} fields={overrides[item] || {}} onChange={next => onOverride(item, next)} inherited={value} wantsIpv6={wantsIpv6} />
      </details>)}
    </details>}
    {meta.password && <Input label="实例密码（可选）" type="password" autoComplete="new-password" value={value.password}
      onChange={password => onChange({ ...value, password })} minLength={12} placeholder={value.passwordConfigured ? '留空沿用已保存密码' : '留空自动生成'} />}
    <details className="cloud-form-advanced">
      <summary>登录与网络选项</summary>
      <div className="cloud-form-grid">
        <Input label="SSH 用户名" value={value.username} onChange={username => onChange({ ...value, username })}
          placeholder={account.provider === 'aws' ? '镜像默认用户' : ['azure', 'gcp'].includes(account.provider) ? 'nurossh' : 'root'} />
        {meta.password && value.passwordConfigured && <Toggle label="改为自动生成密码" checked={Boolean(value.clearPassword)}
          onChange={clearPassword => onChange({ ...value, clearPassword, autoPassword: true })} />}
        {network.ipv6 !== 'default' && Number(family) !== 6 && <Toggle label={network.ipv6 === 'subnet' ? '主动申请公网 IPv6' : '同时分配公网 IPv6'}
          checked={value.ipv6 === true} onChange={ipv6 => onChange({ ...value, ipv6 })} />}
      </div>
      <p>{network.note}</p>
    </details>
    {Number(family) === 6 && <p>{network.note}</p>}
    {repairAction && <p>{repairAction === 'delete' ? '需要自动修复时，此账号走销毁重建。'
      : network.rotation === 'restart' ? '临时公网 IPv4 可尝试通过停机再开机更换。'
      : '临时公网 IPv4 可尝试通过替换访问配置更换。'}</p>}
  </>;
}

function RegionOverride({ account, api, region, fields, onChange, inherited, wantsIpv6 }) {
  const [enabled, setEnabled] = useState(Object.keys(fields).length > 0 || ['aws', 'azure'].includes(account.provider));
  return <>
    <Toggle label="为这个区域选择独立的机型、镜像或网络" checked={enabled} onChange={value => { setEnabled(value); if (!value) onChange({}); }} />
    {enabled && <RegionSpec fields={fields} onChange={onChange} account={account} region={region} api={api} inherited={inherited} wantsIpv6={wantsIpv6} />}
  </>;
}

function RegionSpec({ account, api, region, fields, onChange, inherited, wantsIpv6 }) {
  const provider = account.provider;
  const info = useCatalog(api, account.id, { region });
  const { sizes, images, networks, firewalls, subnets, publishers, keys } = info.data;
  const patch = values => onChange({ ...fields, ...values });
  const network = fields.network || inherited?.network;
  const networkChoice = networks?.find(row => row.id === network);
  const matchingSubnets = subnets?.filter(item => item.network === (network || 'default'));
  const subnetChoice = provider === 'gcp' ? matchingSubnets?.find(row => row.id === (fields.subnet || inherited?.subnet)) : networkChoice;
  const subnetOptions = list => list?.map(item => item.publicIpv6 === undefined ? item : {
    ...item, detail: [item.detail, item.publicIpv6 ? (item.autoIpv6 ? '自动分配公网 IPv6' : '支持公网 IPv6') : '无公网双栈'].filter(Boolean).join(' · ')
  });
  const field = (label, key, list, required = false, reset = {}) => <Select key={key} label={label} value={fields[key] || ''} items={list} required={required && !inherited}
    placeholder={info.pending ? '正在同步…' : inherited?.[key] ? '沿用 ' + inherited[key] : '请选择'}
    none={inherited?.[key] ? '沿用 ' + inherited[key] : required ? undefined : '自动／默认'}
    onChange={next => patch({ [key]: next, ...reset })} />;
  return <>
    <CatalogStatus query={info} />
    <div className="cloud-form-grid">
      {field('机型', 'size', sizes, true, provider === 'aws' ? { image: '' } : {})}
      {provider === 'azure' ? <AzureImages account={account} api={api} region={region} value={fields.image || ''} inherited={inherited?.image}
        publishers={publishers} onChange={image => patch({ image })} /> :
        provider === 'aws' ? <AwsImages account={account} api={api} region={region} value={fields.image || ''} source={fields.imageSource} size={fields.size || inherited?.size}
          onChange={values => patch(values)} inherited={inherited?.image} /> : field('系统镜像', 'image', images, true)}
      {CLOUD_PROVIDERS[provider].network && field(provider === 'gcp' ? 'VPC 网络' : '子网', 'network', subnetOptions(networks), provider === 'azure', { subnet: '', firewall: '' })}
      {provider === 'gcp' && field('子网', 'subnet', subnetOptions(matchingSubnets))}
      {CLOUD_PROVIDERS[provider].firewall && field('安全组', 'firewall', firewalls?.filter(item => !networkChoice?.network || !item.network || item.network === networkChoice.network))}
    </div>
    {wantsIpv6 && subnetChoice?.publicIpv6 === false && <p role="status">所选子网缺少公网双栈配置，请选择支持公网 IPv6 的子网。</p>}
    {Boolean(keys?.length) && <details className="cloud-form-advanced">
      <summary>使用已有的云端登录密钥</summary>
      {field('已有云端密钥', 'keyName', keys)}
    </details>}
  </>;
}

function AzureImages({ account, api, region, value, onChange, publishers, inherited }) {
  const [publisher = '', offer = '', sku = '', version = ''] = value.split(':');
  const offers = useCatalog(api, account.id, { region, publisher }, Boolean(publisher));
  const skus = useCatalog(api, account.id, { region, publisher, offer }, Boolean(publisher && offer));
  const versions = useCatalog(api, account.id, { region, publisher, offer, sku }, Boolean(publisher && offer && sku));
  return <>
    <Select label="镜像发布者" value={publisher} items={publishers} none={inherited ? '沿用首选镜像' : undefined} required={!inherited}
      onChange={next => onChange(next ? [next, '', '', ''].join(':') : '')} />
    {publisher && <><Select label="镜像产品" value={offer} items={offers.data.offers} required onChange={next => onChange([publisher, next, '', ''].join(':'))} /><CatalogStatus query={offers} /></>}
    {offer && <><Select label="镜像版本系列" value={sku} items={skus.data.skus} required onChange={next => onChange([publisher, offer, next, 'latest'].join(':'))} /><CatalogStatus query={skus} /></>}
    {sku && <><Select label="镜像版本" value={version} items={[{ id: 'latest', name: '最新版本' }, ...(versions.data.versions || [])]}
      onChange={next => onChange([publisher, offer, sku, next].join(':'))} /><CatalogStatus query={versions} /></>}
  </>;
}

const AWS_IMAGE_SOURCES = [
  { id: 'amazon', name: 'Amazon Linux' }, { id: 'debian', name: 'Debian' },
  { id: 'ubuntu', name: 'Ubuntu' }, { id: 'custom', name: '账号自有镜像' }
];
const AWS_USERS = { amazon: 'ec2-user', debian: 'admin', ubuntu: 'ubuntu' };
function AwsImages({ account, api, region, value, source, size, onChange, inherited }) {
  source ||= 'amazon';
  const query = useCatalog(api, account.id, { region, imageSource: source, instanceType: size }, Boolean(size));
  return <>
    <Select label="镜像来源" value={source} items={AWS_IMAGE_SOURCES}
      onChange={imageSource => onChange({ imageSource, image: '', ...(AWS_USERS[imageSource] && !inherited ? { username: AWS_USERS[imageSource] } : {}) })} />
    <Select label="系统镜像" value={value} items={(query.data.images || []).map(image => ({ ...image, detail: [image.id, image.architecture].filter(Boolean).join(' · ') }))}
      none={inherited ? '沿用首选镜像' : undefined} required={!inherited} disabled={!size} placeholder={size ? '请选择' : '先选择机型'}
      onChange={image => onChange({ image, imageSource: source, ...(AWS_USERS[source] && !inherited ? { username: AWS_USERS[source] } : {}) })} />
    <CatalogStatus query={query} />
  </>;
}
