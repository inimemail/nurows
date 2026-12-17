import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Check, ChevronDown, CircleAlert, Cloud, Copy, Database, Eye, EyeOff, History, Layers, Plus, RefreshCw, Search, Server, ShieldCheck, X } from 'lucide-react';
import { startPolling } from '../shared/polling.js';
import { CLOUD_INSTANCE_ACTIONS as ACTIONS, CLOUD_NETWORK, CLOUD_PROVIDERS, CLOUD_STATES, DEFAULT_CLOUD_CHECK_INTERVAL, DEFAULT_LINODE_RULE_TARGET,
  MAX_CLOUD_RULE_ACCOUNTS, MAX_CLOUD_RULE_REGIONS, MAX_CLOUD_RULE_TARGET, MAX_CLOUD_RULE_PARALLEL,
  cloudInstanceActionReason, cloudPrimaryRegionCount, cloudProfileWithDefaults, cloudProfileWithRegions, cloudRepairAction } from '../shared/cloud-providers.js';
import { copyNoteText } from './note-clipboard.js';
import { copyName } from './copy-name.js';
import { recordsInDisplayOrder } from '../shared/orchestration-order.js';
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
const listUrl = (section, { provider = '', accountId = '', region = '', status = '', search = '', page = 1 } = {}) =>
  '/list/' + section + '?' + new URLSearchParams({ provider, accountId, region, status, search, page, summary: '1' });

function rememberList(lists, path, data) {
  const signature = JSON.stringify(data);
  const cached = lists.get(path);
  const entry = cached?.signature === signature ? cached : { data, signature };
  lists.delete(path);
  lists.set(path, entry);
  if (lists.size > 12) lists.delete(lists.keys().next().value);
  return entry;
}
const providerName = id => CLOUD_PROVIDERS[id]?.label || id;
const stateName = phase => CLOUD_STATES[phase] || phase || '—';
function instanceBadgePhase(item) {
  if (item.creationUnconfirmed) return item.phase === 'creating' ? 'confirming' : 'uncertain';
  if (item.cloudState === 'SHUTDOWN' && item.phase === 'stopped') return 'shutdown';
  return item.canCancel ? 'queued' : item.phase;
}
const when = date => date ? new Date(date).toLocaleString('zh-CN', { hour12: false }) : '—';
const syncedInstances = ({ synced, adopted }) => `已同步 ${synced} 台${adopted === undefined ? '' : ` · 纳入补机 ${adopted} 台`}`;
const PROVIDERS = Object.entries(CLOUD_PROVIDERS).map(([id, info]) => ({ id, name: info.label }));
const EMPTY = { accounts: [], pools: [], probes: [], bots: [], tasks: [], rules: [], proxies: [] };
const newAccount = provider => ({ name: '', provider: provider || 'linode', region: '', proxyId: '', maxInstances: 6, enabled: true, credentials: {}, botIds: [] });
const newSpec = () => ({ size: '', image: '', network: '', firewall: '', keyName: '', sshKey: '', username: '', ipv6: false, password: '' });
const newProfile = (accountId, role = 'primary') => ({ accountId, role, regions: [], regionPoolMode: 'custom', regionPoolOverrides: {}, spec: newSpec() });
const newRule = () => ({ name: '', poolId: '', family: 4, port: 22, interval: DEFAULT_CLOUD_CHECK_INTERVAL, parallel: '', primaryAccountTarget: '', dailyLimit: '', rotationLimit: 1,
  targetMode: 'instances', checkType: 'ping', timeout: 5, checkRounds: 3, attemptsPerRound: 3, failuresRequired: 2,
  repair: 'rotate', taskId: '', profiles: [], probeIds: [], botIds: [] });
const editRule = item => ({ ...item, targetMode: item.targetMode ?? 'inventory', checkType: item.checkType ?? 'tcp',
  interval: item.interval ?? DEFAULT_CLOUD_CHECK_INTERVAL, timeout: item.timeout ?? 5, checkRounds: item.checkRounds ?? 3,
  attemptsPerRound: item.attemptsPerRound ?? (item.checkType === 'ping' ? 3 : 2), failuresRequired: item.failuresRequired ?? 2,
  parallel: item.parallel === 1 && !item.profiles[0]?.role ? '' : item.parallel ?? '',
  profiles: item.profiles.map((p, index) => ({
    ...p, role: p.role || (index ? 'backup' : 'primary'), spec: { ...p.spec, password: '' }
  })) });

export default function CloudWorkspace({ api, toast, Dialog, cache, username, search = '', initialSection, onSectionChange, onSearchScopeChange, onConnect, displayOrders }) {
  const [saved] = useState(() => readWorkspaceLocation(username, 'cloud-filters') || {});
  const [section, setSection] = useState(() => sections.some(([id]) => id === initialSection) ? initialSection : 'rules');
  const [list, setList] = useState(null);
  const [choiceData, setChoices] = useState(() => cache.choices?.data || EMPTY);
  const { ipPoolOrder, probeOrder, telegramBotOrder, automationTaskOrder } = displayOrders || {};
  const choices = useMemo(() => ({
    ...choiceData,
    pools: recordsInDisplayOrder(choiceData.pools, ipPoolOrder),
    probes: recordsInDisplayOrder(choiceData.probes, probeOrder),
    bots: recordsInDisplayOrder(choiceData.bots, telegramBotOrder),
    tasks: recordsInDisplayOrder(choiceData.tasks, automationTaskOrder)
  }), [choiceData, ipPoolOrder, probeOrder, telegramBotOrder, automationTaskOrder]);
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
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [credential, setCredential] = useState(null);
  const [busy, setBusy] = useState(false);
  const [choicesError, setChoicesError] = useState('');
  const [formError, setFormError] = useState('');
  const lock = useRef(false);
  const version = useRef(0);
  const dialogRequest = useRef(null);
  const mounted = useRef(false);
  const rowClicks = useRef(null);
  const catalogCache = cache.catalogs;
  const editing = Boolean(editor);
  const dialogOpen = Boolean(editor || confirm || details || result || credential || preview);
  const detailId = details?.id;
  const refreshDetails = Boolean(detailId && !details.loading && !confirm && !credential && !busy
    && (details.creationUnconfirmed || details.pollCreation || details.operationPending || ['creating', 'provisioning'].includes(details.phase)));
  const listPath = listUrl(section, { provider, accountId: section === 'instances' ? accountFilter : '',
    region: section === 'instances' ? regionFilter : '', status: section === 'instances' ? instanceStatus : '', search: query, page });
  const listRequest = useMemo(() => ({ path: listPath, revision }), [listPath, revision]);
  const currentList = list?.request === listRequest ? list : null;
  const data = currentList?.entry?.data ?? cache.lists.get(listPath)?.data;
  const error = currentList?.error;
  const refreshingCachedList = Boolean(data && !currentList?.entry && !error);

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; dialogRequest.current?.abort(); }; }, []);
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
    if (dialogOpen || busy) return;
    let interval = 20000;
    return startPolling(async signal => {
      if (lock.current) return;
      const before = version.current;
      const next = await api(ROOT + listRequest.path, { signal });
      if (signal.aborted || before !== version.current) return;
      interval = next.active ? 5000 : 20000;
      const entry = rememberList(cache.lists, listRequest.path, next);
      setList(previous => previous?.request === listRequest && previous.entry === entry && !previous.error
        ? previous : { request: listRequest, entry });
    }, () => interval, { onError: err => {
      interval = 20000;
      setList(previous => ({
        ...(previous?.request === listRequest ? previous : { request: listRequest }),
        error: err.message || '请重试'
      }));
    } });
  }, [api, cache, listRequest, dialogOpen, busy]);
  const activeListLoaded = Boolean(currentList?.entry);
  useEffect(() => {
    if (!activeListLoaded || dialogOpen || busy) return;
    const controller = new AbortController();
    const before = version.current;
    const timer = setTimeout(async () => {
      for (const [id] of sections) {
        if (controller.signal.aborted || before !== version.current) return;
        const path = listUrl(id);
        if (id === section || cache.lists.has(path)) continue;
        try {
          const data = await api(ROOT + path, { signal: controller.signal, timeoutMs: 15000 });
          if (!controller.signal.aborted && before === version.current && !cache.lists.has(path)) rememberList(cache.lists, path, data);
        } catch { /* The active list will retry when opened. */ }
      }
    }, 800);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [api, cache, activeListLoaded, listRequest, section, dialogOpen, busy]);
  useEffect(() => {
    if (!refreshDetails) return;
    return startPolling(async signal => {
      const next = await api(ROOT + '/instances/' + detailId, { signal });
      if (!signal.aborted) setDetails(current => current?.id === detailId && !current.loading ? next : current);
    }, 10000);
  }, [api, detailId, refreshDetails]);
  useEffect(() => {
    if (!editing && cache.choices?.expires > Date.now()) return;
    const controller = new AbortController();
    api(ROOT + '/choices', { signal: controller.signal }).then(value => {
      if (controller.signal.aborted) return;
      cache.choices = { data: value, expires: Date.now() + 30000 };
      setChoices(value);
      setChoicesError('');
    }).catch(err => { if (!controller.signal.aborted) setChoicesError(err.message); });
    return () => controller.abort();
  }, [api, cache, revision, section, editing]);

  function resetPage() { setPage(1); setSelected([]); }
  function openEditor(value) { setFormError(''); setEditor(value); }
  function switchSection(next) {
    if (next === section) return;
    setSection(next); resetPage(); setProvider(''); setAccountFilter(''); setRegionFilter(''); setInstanceStatus('');
    onSectionChange?.(next);
  }
  const reload = () => {
    cache.choices = null;
    setRevision(value => value + 1);
  };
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
  const ask = (title, content, accept, danger = false, actionLabel = '确认执行') => {
    setFormError(''); setConfirm({ title, content, accept, danger, actionLabel });
  };
  function clearRunHistory() {
    const search = query.trim();
    const scope = [provider ? providerName(provider) : '全部云厂商', search && '搜索「' + search + '」'].filter(Boolean).join(' · ');
    ask('清理运行记录', <>
      <p>{scope}</p>
      <p>将清理此范围内所有分页的运行记录。清理后无法恢复。</p>
    </>, async () => {
      const { removed } = await request('/events/clear', 'POST', { provider, search, confirm: true });
      resetPage();
      toast(removed ? '已清理 ' + removed + ' 条运行记录' : '没有符合条件的运行记录');
    }, true, '确认清理');
  }
  function askRemoveAccount(account) {
    ask('移除云账号', <>
      <p><strong>{account.name}</strong></p>
      <p>确认后从面板移除凭证、全部关联实例记录和这些实例加入的备用 IP。补机规则会移除此账号，没有其他账号的规则会暂停。</p>
      <p>云端实例可能继续运行并计费。</p>
    </>, async () => {
      const { removedInstances, pausedRules } = await request('/accounts/' + account.id, 'DELETE', { confirm: true });
      for (const key of catalogCache.keys()) if (key.startsWith('/accounts/' + account.id + '/catalog?')) catalogCache.delete(key);
      resetPage();
      toast('已移除账号及 ' + removedInstances + ' 条实例记录' + (pausedRules ? ' · 暂停 ' + pausedRules + ' 条规则' : ''));
    }, true, '确认移除');
  }
  function askAction(action, rows) {
    const label = ACTIONS.find(([key]) => key === action)?.[1];
    ask('确认' + label, <><p>涉及 {rows.length} 台虚拟机。操作提交后可在运行记录查看结果。</p>
      {['delete', 'rotate'].includes(action) ? <p>执行前会重新检查所有地址的 DNS、任务和租约引用。</p> : null}
      {action === 'delete' && rows.some(row => row.provider === 'tencent') && <p>腾讯云实例将先退还，再彻底销毁。退还资格和退费由腾讯云核定。</p>}
      {action === 'delete' && rows.some(row => row.creationUnconfirmed) && <p>待确认的记录会先核对云端。找到实例就删除该实例，确认未创建后会清理记录。</p>}
      <ul className="cloud-confirm-list">{rows.map(row => <li key={row.id}>{row.name} · {row.region} · {row.addresses.join(' / ') || '无公网地址'}</li>)}</ul></>,
    async () => {
      const response = await request('/instances/action', 'POST', { ids: rows.map(row => row.id), action, confirm: true });
      const failed = response.results.filter(item => !item.ok);
      toast(`已提交 ${response.results.length - failed.length} 项`);
      if (failed.length) setResult({ title: '操作提交结果', rows: failed.map(f => ({ label: rows.find(i => i.id === f.id)?.name, message: f.message })) });
      setSelected([]);
    }, action === 'delete');
  }
  function readDialog(path, apply, onError) {
    dialogRequest.current?.abort();
    const controller = new AbortController();
    dialogRequest.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
    api(ROOT + path, { signal }).then(value => {
      if (!signal.aborted) apply(value);
    }).catch(error => {
      if (!controller.signal.aborted) onError(signal.aborted ? '读取超时，请重试' : error.message);
    });
  }
  function showPreview(item, enable = false) {
    setFormError('');
    const pending = { item, enable };
    setPreview(pending);
    readDialog('/rules/' + item.id + '/preview', plan => setPreview({ ...pending, plan }), error => setPreview({ ...pending, error }));
  }
  function openRule(item, duplicate = false) {
    const pending = { kind: 'rules', value: item, loading: true, duplicate };
    openEditor(pending);
    readDialog('/rules/' + item.id, rule => openEditor({
      kind: 'rules', duplicate,
      value: editRule(duplicate ? { ...rule, id: undefined, copyFrom: rule.id, name: copyName(rule.name, 120) } : rule)
    }),
      error => setEditor({ ...pending, error }));
  }
  function copyRowOnClick(event, item) {
    if (event.detail === 0 || lock.current || dialogOpen || event.target.closest('button, a, input, select, textarea, label')) {
      rowClicks.current = null;
      return;
    }
    const previous = rowClicks.current;
    const count = previous?.row === event.currentTarget && event.timeStamp - previous.time <= 500
      ? previous.count + 1 : 1;
    if (count < 3) {
      rowClicks.current = { row: event.currentTarget, time: event.timeStamp, count };
      return;
    }
    rowClicks.current = null;
    if (section === 'rules') {
      openRule(item, true);
      return;
    }
    const { provider, region, proxyId, maxInstances, enabled, botIds } = item;
    openEditor({ kind: 'accounts', duplicate: true, value: {
      ...newAccount(provider), name: copyName(item.name, 120), region, proxyId, maxInstances, enabled, botIds: [...(botIds || [])]
    } });
  }
  function saveEditor() {
    const value = editor.value;
    const account = editor.kind === 'instances' && choices.accounts.find(item => item.id === value.accountId);
    if (account?.provider === 'tencent') {
      return run(async () => {
        const params = new URLSearchParams({ region: value.region, instanceType: value.spec.size, image: value.spec.image, period: value.spec.period || 1 });
        const { quotes } = await request('/accounts/' + account.id + '/catalog?' + params);
        const quote = quotes[0];
        if (Number(value.spec.priceLimit) > 0 && quote.upfront > Number(value.spec.priceLimit)) throw new Error('当前报价超过单台预付上限');
        ask('确认腾讯云预付订单', <p>{value.region} · {value.quantity} 台 · 本次预计预付 ${(quote.upfront * Number(value.quantity)).toFixed(2)}</p>,
          async () => {
            await request('/instances', 'POST', { ...value, confirm: true, approvedUpfront: quote.upfront });
            setEditor(null);
            toast('创建请求已排队');
          }, false, '确认创建');
      }, false);
    }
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
        if (kind === 'rules') {
          if (!value.profiles.length) {
            setEditor(previous => ({ ...previous, validationTarget: {} }));
            throw new Error('请为规则选择云账号');
          }
          const profilesById = new Map(value.profiles.map(profile => [profile.accountId, profile]));
          const incomplete = value.profiles.find(profile => {
            const source = profilesById.get(profile.inheritFrom) || profile;
            return !profile.accountId || !cloudPrimaryRegionCount(source) || !source.spec.size || !source.spec.image;
          });
          if (incomplete) {
            const name = choices.accounts.find(account => account.id === incomplete.accountId)?.name;
            const accountId = profilesById.get(incomplete.inheritFrom)?.accountId || incomplete.accountId;
            setEditor(previous => ({ ...previous, validationTarget: { accountId } }));
            throw new Error(name ? '请配置「' + name + '」的首选区域、机型和镜像' : '请为规则选择云账号');
          }
          const missingAzureNetwork = value.profiles.find(profile => {
            if (!profile.inheritFrom || choices.accounts.find(account => account.id === profile.accountId)?.provider !== 'azure') return false;
            const effective = cloudProfileWithDefaults(profile, profilesById.get(profile.inheritFrom));
            return !effective.spec.network || effective.regions.slice(1).some(region => !effective.regionOverrides?.[region]?.network);
          });
          if (missingAzureNetwork) {
            const account = choices.accounts.find(row => row.id === missingAzureNetwork.accountId);
            setEditor(previous => ({ ...previous, validationTarget: { accountId: account.id, environment: true } }));
            throw new Error('请在「' + account.name + '」的账号环境中选择各地区的 Azure 子网');
          }
        }
        const body = kind === 'rules' ? { ...value, profiles: value.profiles.map(profile => ({
          accountId: profile.accountId, role: profile.role, inheritFrom: profile.inheritFrom, regions: profile.regions, spec: profile.spec,
          regionOverrides: profile.regionOverrides, monthlyPrice: profile.monthlyPrice,
          regionPoolMode: profile.regionPoolMode, regionPoolOverrides: profile.regionPoolOverrides,
          primaryRegionCount: profile.primaryRegionCount, allPrimaryRegions: profile.allPrimaryRegions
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
  const patch = update => {
    setFormError('');
    setEditor(previous => ({ ...previous, validationTarget: null, value: { ...previous.value, ...update } }));
  };
  const rows = data?.items || [];
  const picked = rows.filter(row => selected.includes(row.id));
  const hasRowResult = section === 'accounts' || section === 'instances';
  const title = sections.find(([key]) => key === section)?.[1];
  const actionLabel = { rules: '新建规则', accounts: '添加账号', instances: '创建实例' }[section];
  const filterOptions = choices.accounts.filter(item => !provider || item.provider === provider);
  const copy = value => copyNoteText(value).then(() => toast('已复制')).catch(err => toast(err.message));
  function openDetails(row) {
    const pending = { ...row, loading: true };
    setDetails(pending);
    readDialog('/instances/' + row.id, setDetails, error => setDetails({ ...pending, error }));
  }
  function manage(row, action, ruleId) {
    const label = { hold: '禁止自动回收', release: '解除保留', detach: '移出托管', adopt: '纳入补机规则', cancel: '取消排队创建',
      'retry-initialization': '重试初始化',
      'allow-reclaim': '允许自动退还和销毁', 'disallow-reclaim': '取消自动退还授权' }[action];
    ask(label, <><p>{row.name} · {row.addresses.join(' / ')}</p>
      {action === 'retry-initialization' && <p>确认后会重新验收 IP，并再次执行规则的初始化任务。上次执行可能已完成部分命令。</p>}
      {action === 'allow-reclaim' && <p>实例今后确认故障时，补机规则可以退还并彻底销毁这台预付费实例，再按缺口补机。</p>}</>, async () => {
      await request('/instances/' + row.id + '/manage', 'POST', { action, ruleId, confirm: true });
      setDetails(null); toast(action === 'retry-initialization' ? '已安排重新验收' : '已更新托管设置');
    }, action === 'allow-reclaim');
  }
  const closeEditor = () => { if (!busy) { dialogRequest.current?.abort(); setEditor(null); } };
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
        <div className="cloud-list-title">
          <strong>{title}</strong>
          <span>{data ? '共 ' + data.total + ' 项' : error ? '读取失败' : '正在读取…'}</span>
          {refreshingCachedList && <span className="cloud-list-refresh" role="status"><RefreshCw size={13} className="cloud-syncing" />正在更新</span>}
        </div>
        <div className="ops-content-actions cloud-actions">
          {section === 'events' && <button type="button" className="ghost danger-text-button" disabled={busy || !data?.total || query !== search}
            onClick={clearRunHistory}>清理记录</button>}
          {section !== 'rules' && <Select label="云厂商" hideLabel value={provider} none="全部云厂商" items={PROVIDERS}
            onChange={value => { setProvider(value); setAccountFilter(''); setRegionFilter(''); resetPage(); }} />}
          {section === 'instances' && <>
            <Select label="账号" hideLabel value={accountFilter} none="全部账号" items={filterOptions} onChange={value => { setAccountFilter(value); resetPage(); }} />
            <Select label="区域" hideLabel value={regionFilter} none="全部区域" items={choices.regions || []}
              onChange={value => { setRegionFilter(value); resetPage(); }} />
            <Select label="虚拟机状态" hideLabel value={instanceStatus} none="全部状态" items={Object.entries(CLOUD_STATES).filter(([key]) => ['creating', 'provisioning', 'awaiting_verification', 'initializing', 'verifying', 'running', 'ready', 'in_service', 'allocated', 'waiting_release', 'held', 'stopped', 'uncertain', 'unhealthy', 'deleting', 'rotating', 'deleted'].includes(key)).map(([id, name]) => ({ id, name }))} onChange={value => { setInstanceStatus(value); resetPage(); }} />
          </>}
          {section === 'accounts' && <button className="ghost" onClick={() => openEditor({ kind: 'import', value: { json: '', provider: provider || 'linode' } })}>批量导入</button>}
          {actionLabel && <button className="primary" onClick={() => openEditor({ kind: section, value: section === 'accounts' ? newAccount(provider) : section === 'rules' ? newRule() : {
            accountId: accountFilter || filterOptions[0]?.id || '', quantity: 1, name: '', region: '', spec: newSpec()
          } })}><Plus size={16} />{actionLabel}</button>}
        </div>
      </div>
      {(error || choicesError) && <p className="auth-error" role="alert">{error
        ? (data ? '刷新失败，当前显示上次结果。' : '列表读取失败。') + error : choicesError}</p>}
      {rows.length > 0 && ['accounts', 'instances'].includes(section) &&
        <div className={'cloud-bulk ' + (picked.length ? 'has-selection' : '')}>
          <label><input type="checkbox" checked={picked.length === rows.length} onChange={() => setSelected(picked.length === rows.length ? [] : rows.map(row => row.id))} /> 全选本页</label>
          <span>已选 {picked.length} 项</span>
          {picked.length > 0 && (section === 'accounts' ? <><button className="ghost" disabled={busy || picked.length > 20} onClick={() => run(async () => {
            const response = await request('/accounts/test', 'POST', { ids: picked.map(row => row.id) });
            setResult({ title: '批量测活', rows: response.results.map(entry => ({ label: picked.find(row => row.id === entry.id)?.name, message: entry.result?.message || entry.message })) });
          })}>批量测活</button><button className="ghost" disabled={busy || !picked.length || picked.length > 20} onClick={() => run(async () => {
            const response = await request('/accounts/sync', 'POST', { ids: picked.map(row => row.id) });
            setResult({ title: '批量同步实例', rows: response.results.map(entry => ({ label: picked.find(row => row.id === entry.id)?.name, message: entry.message || syncedInstances(entry) })) });
          })}>同步所选账号</button></> : ACTIONS.filter(([id]) => id !== 'rotate' || picked.some(row => row.canRotate && row.managed))
            .map(([id, label]) => {
              const reason = picked.map(row => cloudInstanceActionReason(row, id, row.addressInUse)).find(Boolean);
              return <button key={id} className={'ghost ' + (id === 'delete' ? 'danger-text-button' : '')} disabled={busy || Boolean(reason)}
                title={reason ? '部分所选实例无法操作 · ' + reason : undefined} onClick={() => askAction(id, picked)}>批量{label}</button>;
            }))}
        </div>}
      {rows.length ? <div className="cloud-list">{rows.map(item => {
        const account = choices.accounts.find(entry => entry.id === item.accountId);
        const proxy = section === 'accounts' && item.proxyId ? choices.proxies?.find(entry => entry.id === item.proxyId) : null;
        const secondary = section === 'accounts' ? `${providerName(item.provider)} · ${item.proxyId ? proxy?.name || '代理不可用' : '直连'} · 托管 ${item.managed}/${item.maxInstances} 台 · 同步 ${item.total} 台`
          : section === 'instances' ? [providerName(item.provider), account?.name, item.region, item.size].filter(Boolean).join(' · ')
          : [item.accountName, item.ruleName, item.region, when(item.created)].filter(Boolean).join(' · ');
        const rowName = section === 'events' ? item.message : item.name;
        const cooling = section === 'accounts' && item.phase === 'limited' && item.due > Date.now();
        const phase = item.enabled === false ? 'disabled' : section === 'instances' ? instanceBadgePhase(item) : item.phase;
        const accountTone = section === 'accounts' ? badgeTone(phase) : undefined;
        const retry = section === 'accounts' && item.enabled && item.phase === 'limited'
          ? cooling ? '预计重试 ' + when(item.due) : '等待自动重试'
          : '';
        const rowClass = 'cloud-row' + (hasRowResult ? ' cloud-row-with-result' : '') + (section === 'accounts' ? ' cloud-account-row' : '')
          + (section === 'rules' ? ' cloud-rule-row' : '');
        return <article className={rowClass} key={item.id}
          onClick={section === 'rules' || section === 'accounts' ? event => copyRowOnClick(event, item) : undefined}>
          <div className="cloud-row-main">
            {['accounts', 'instances'].includes(section) && <input type="checkbox" aria-label={'选择 ' + item.name} checked={selected.includes(item.id)} onChange={() => setSelected(prev => prev.includes(item.id) ? prev.filter(id => id !== item.id) : [...prev, item.id])} />}
            {section === 'rules' ? <div className="cloud-rule-info">
              <strong>{rowName}</strong>
              <div className="cloud-rule-meta">
                <span className="cloud-rule-pool"><Database size={13} aria-hidden="true" />{item.plan.poolName || '备用池不可用'}</span>
                <span className="cloud-rule-family">IPv{item.family}</span>
                <span>{item.primaryCount === undefined ? item.accountCount + ' 个账号' : '首选 ' + item.primaryCount
                  + (item.primaryAccountTarget ? '/' + item.primaryAccountTarget : '') + ' · 备用 ' + item.backupCount}</span>
                {item.regionSummary?.length > 0 && <details className="cloud-rule-region-details">
                  <summary title={item.regionSummary.map(region => `${region.accountName} · ${region.primary} · ${region.backup}`).join('\n')}>区域配置 · {item.accountCount} 账号</summary>
                  <div className="cloud-rule-region-popover">{item.regionSummary.map((region, index) => <span key={`${region.accountName}-${index}`}>
                    <strong>{region.accountName}</strong><small>{region.primary} · {region.backup}</small>
                  </span>)}</div>
                </details>}
              </div>
              {item.plan.reason ? <small className="cloud-rule-reason"><CircleAlert size={13} aria-hidden="true" />{item.plan.reason}</small>
                : item.message && <small>{item.message}</small>}
              {item.primaryAccountShortage > 0 && !item.plan.reason?.includes('补齐首选组')
                && <small className="cloud-rule-reason">首选账号缺 {item.primaryAccountShortage} 个</small>}
            </div> : <div><strong>{rowName}</strong><span>{secondary}</span>
              {section === 'instances' && <small>{item.addresses.join(' / ') || (item.checkingCreation ? '核对创建结果' : item.status === 'running' || item.operationPending ? '无公网地址' : '等待公网地址')} {item.held ? '· 已保留' : item.ruleId ? '· 自动托管' : item.managed ? '· 手动创建' : '· 云端同步'}
                {item.addressInUse && ' · 公网 IP 已占用'}</small>}
              {section === 'events' && <small>{[item.name, item.addresses.join(' / '), item.notification && item.notification !== 'skipped' ? 'TG ' + stateName(item.notification) : ''].filter(Boolean).join(' · ')}</small>}
            </div>}
          </div>
          {section === 'accounts' && <RowResult label={item.message} note={retry} tone={accountTone}
            icon={accountTone === 'good' ? Check : accountTone === 'bad' ? CircleAlert : undefined} />}
          {section === 'instances' && <InstanceCheckStatus instance={item} />}
          <div className="cloud-row-state">
            <Badge phase={phase} />
            {section === 'rules' && <div className="cloud-stock">
              <span className="cloud-stock-total"><b>{item.plan.available}/{item.target}</b> {item.plan.targetMode === 'instances' ? '台可用' : '个可分配 IP'}</span>
              {item.plan.waitingForSynced > 0 && <span className="cloud-stock-pending" title="同步实例待验收">待验收 {item.plan.waitingForSynced}</span>}
              {item.plan.pending > (item.plan.waitingForSynced || 0) && <span className="cloud-stock-pending">{item.enabled ? '待处理' : '暂停待处理'} {item.plan.pending - (item.plan.waitingForSynced || 0)}</span>}
            </div>}
          </div>
          <div className="cloud-row-actions">
            {section === 'accounts' && <>
              <button className="ghost" disabled={busy || !item.enabled || cooling} onClick={() => run(async () => { const test = await request('/accounts/' + item.id + '/test', 'POST'); toast(test.message); })}>测活</button>
              <button className="ghost" disabled={busy || !item.enabled || cooling} onClick={() => {
                setFormError('');
                setEditor({ kind: 'sync', value: { id: item.id, name: item.name, provider: item.provider, region: item.region } });
              }}>同步实例</button>
              <button className="ghost" onClick={() => openEditor({ kind: 'accounts', value: { ...item, credentials: {} } })}>编辑</button>
              <button className="ghost danger-text-button" disabled={busy} onClick={() => askRemoveAccount(item)}>移除</button>
            </>}
            {section === 'rules' && <>
              <button className="ghost" disabled={busy} onClick={() => showPreview(item)}>预演</button>
              <button className={item.enabled ? 'ghost' : 'primary'} disabled={busy || item.accountCount === 0} onClick={() => item.enabled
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
      })}</div> : <div className="ops-empty"><Cloud size={32} /><strong>{data ? '没有匹配的' + title : error ? '无法读取' + title : '正在读取…'}</strong></div>}
      {data?.pages > 1 && <div className="cloud-pagination">
        <button className="ghost" disabled={data.page <= 1} onClick={() => { setPage(data.page - 1); setSelected([]); }}>上一页</button>
        <span>{data.page} / {data.pages}</span><button className="ghost" disabled={data.page >= data.pages} onClick={() => { setPage(data.page + 1); setSelected([]); }}>下一页</button>
      </div>}
    </div>

    {editor && !confirm && <Dialog className={'cloud-dialog cloud-editor-dialog'
      + (['rules', 'instances'].includes(editor.kind) ? ' cloud-form-dialog' : '')
      + (editor.kind === 'rules' ? ' cloud-rule-editor-dialog' : '')}
      title={editor.duplicate ? (editor.kind === 'rules' ? '复制补机规则' : '复制云账号') : editor.kind === 'import' ? '批量导入云账号' : editor.kind === 'sync' ? '同步云端虚拟机' : editor.value.id ? '编辑' + title : actionLabel} onClose={closeEditor}
      footer={<div className="cloud-editor-footer">
        {!credential && formError && <p className="auth-error cloud-editor-error" role="alert">{formError}</p>}
        <div className="dialog-actions"><button className="ghost" disabled={busy} onClick={closeEditor}>{editor.loading ? '关闭' : '取消'}</button>
          {!editor.loading && <button className="primary" type="submit" form="cloud-editor" disabled={busy}>{busy ? '处理中…' : editor.kind === 'sync' ? '同步' : editor.kind === 'instances' ? '确认创建' : '保存'}</button>}</div>
      </div>}>
      {editor.loading ? <DialogStatus label="正在读取规则设置…" error={editor.error} onRetry={() => openRule(editor.value, editor.duplicate)} /> : <form id="cloud-editor" className="cloud-form" onSubmit={e => { e.preventDefault(); if (editor.kind === 'sync') run(async () => {
        const response = await request('/accounts/' + editor.value.id + '/sync', 'POST', { region: editor.value.region });
        toast(syncedInstances(response)); setEditor(null);
      }); else saveEditor(); }}>
        {editor.kind === 'accounts' && <AccountForm value={editor.value} patch={patch} bots={choices.bots} proxies={choices.proxies || []} api={api} onViewToken={openAccountToken} duplicate={editor.duplicate} />}
        {editor.kind === 'rules' && <RuleForm value={editor.value} patch={patch} choices={choices} api={api} validationTarget={editor.validationTarget} />}
        {editor.kind === 'instances' && <InstanceForm value={editor.value} patch={patch} accounts={choices.accounts} api={api} />}
        {editor.kind === 'sync' && <><p>{editor.value.name} · 匹配唯一启用规则的实例会自动纳入。</p>
          {['aws', 'tencent'].includes(editor.value.provider) && <SyncRegion value={editor.value} patch={patch} api={api} />}</>}
        {editor.kind === 'import' && <>
          <Select label="未指定 provider 时使用" items={Object.entries(CLOUD_PROVIDERS).map(([id, info]) => ({ id, name: info.label }))} value={editor.value.provider} onChange={provider => patch({ provider })} />
          <label className="cloud-field"><span>{['linode', 'digitalocean'].includes(editor.value.provider)
            ? '每行填「备注---API Token」或单个 Token。混合云商可粘贴 JSON 数组。'
            : '粘贴 JSON 数组，每条填写 name 和 credentials，可选 provider、region、maxInstances'}</span>
            <textarea rows={8} autoComplete="off" spellCheck={false} placeholder={editor.value.provider === 'tencent'
              ? '[{"name":"账号一","credentials":{"secretId":"本地填入","secretKey":"本地填入"}}]'
              : '[{"name":"账号一","credentials":{"token":"本地填入"}}]'} value={editor.value.json} onChange={e => patch({ json: e.target.value })} required /></label>
        </>}
      </form>}
    </Dialog>}

    {details && !confirm && !credential && <Dialog title={details.name} className="cloud-dialog cloud-instance-dialog" onClose={() => { dialogRequest.current?.abort(); setDetails(null); }}>
      {details.loading ? <DialogStatus label="正在读取实例状态和地址引用…" error={details.error} onRetry={() => openDetails(details)} /> : <InstanceDetails instance={details} api={api} busy={busy} onCopy={copy} onAction={action => askAction(action, [details])}
        onManage={(action, ruleId) => manage(details, action, ruleId)} onCredential={kind => setCredential({ kind, input: '', value: '' })}
        onTerminal={() => ask('连接网页终端', <p>将 {details.addresses[0]} 加入服务器列表并打开 SSH 终端。</p>, async () => {
          const { server } = await request('/instances/' + details.id + '/ssh', 'POST', { address: details.addresses[0], confirm: true });
          onConnect?.(server);
        })} />}
    </Dialog>}
    {preview && <Dialog title={preview.enable ? '启用补机规则' : '补机预演'} className="cloud-dialog cloud-preview-dialog"
      onClose={() => { if (!busy) { dialogRequest.current?.abort(); setPreview(null); } }}
      footer={<div className="dialog-actions">
        <button className="ghost" disabled={busy} onClick={() => { dialogRequest.current?.abort(); setPreview(null); }}>{preview.enable ? '取消' : '关闭'}</button>
        {preview.enable && <button className="primary" disabled={busy || !preview.plan} onClick={() => run(async () => {
          await request('/rules/' + preview.item.id + '/enable', 'POST', { enabled: true, confirm: true, revision: preview.plan.revision });
          setPreview(null);
          toast('自动补机已启用');
        })}>{busy ? '正在启用…' : '确认启用'}</button>}
      </div>}>
      {preview.plan ? <Plan plan={preview.plan} name={preview.item.name} api={api} /> : <DialogStatus label="正在计算补机预演…" error={preview.error} onRetry={() => showPreview(preview.item, preview.enable)} />}
      {preview.enable && preview.plan && <p className="cloud-preview-note">启用后按规则验收现有实例，并在有缺口时补机。创建新实例可能产生费用。</p>}
      {formError && <p className="auth-error" role="alert">{formError}</p>}
    </Dialog>}
    {confirm && <Dialog title={confirm.title} className="cloud-dialog" onClose={() => { if (!busy) setConfirm(null); }} footer={<div className="dialog-actions">
      <button className="ghost" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
      <button className={'primary ' + (confirm.danger ? 'danger-action' : '')} disabled={busy} onClick={() => run(async () => {
        await confirm.accept(); setConfirm(null); setDetails(null);
      })}>{busy ? '提交中…' : confirm.actionLabel}</button>
    </div>}>
      <div className="cloud-detail">{confirm.content}{formError && <p className="auth-error" role="alert">{formError}</p>}</div>
    </Dialog>}
    {result && <Dialog title={result.title} className="cloud-dialog" onClose={() => setResult(null)}>
      <ul className="cloud-result-list">{result.rows.map((row, index) => <li key={index}><strong>{row.label}</strong><span>{row.message}</span></li>)}</ul>
    </Dialog>}
    {credential && <Dialog className="cloud-dialog" title={credential.kind === 'token' ? '查看已保存的 API Token' : credential.kind === 'private-key' ? '实例连接私钥' : '实例密码'}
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

function InstanceCheckStatus({ instance }) {
  const { message, phase, healthReports = 0, healthProbes } = instance;
  if (phase === 'unhealthy') {
    return <RowResult label="验收失败" detail={message} icon={CircleAlert} tone="bad" />;
  }
  if (healthProbes) {
    return <RowResult label={`探针 ${healthReports}/${healthProbes}`} detail={message} icon={Activity} />;
  }
  if (['ready', 'in_service'].includes(phase) && message?.includes('验收通过')) {
    return <RowResult label={phase === 'ready' ? '已入池' : '在用 · 验收通过'} detail={message} icon={Check} tone="good" />;
  }
  return <RowResult label={message} detail={message} compact />;
}

function RowResult({ label, detail, icon: Icon, tone, compact, note }) {
  return <div className="cloud-row-result" data-tone={tone} data-compact={compact || undefined} title={detail || undefined}>
    {label && <>{Icon && <Icon size={14} aria-hidden="true" />}<span>{label}</span></>}
    {note && <small>{note}</small>}
  </div>;
}

function InstanceDetails({ instance, api, busy, onCopy, onAction, onManage, onCredential, onTerminal }) {
  const { usage, adoptRules = [], addresses, ruleName } = instance;
  const protectedAddress = usage.used;
  const canRelease = instance.held || instance.phase === 'allocated';
  const ruleStatus = ruleName || (protectedAddress ? '地址正在使用，保留现有实例'
    : instance.held ? '已设为人工保留' : adoptRules.length > 1 ? '匹配到多条规则，请选择归属'
      : adoptRules.length === 1 ? '可在账号同步时自动纳入' : '当前无可纳入的补机规则');
  return <div className="cloud-instance-detail">
    <div className="cloud-detail-meta"><Badge phase={instanceBadgePhase(instance)} /><span>{[instance.accountName, instance.region, instance.remoteId].filter(Boolean).join(' · ')}</span></div>
    {instance.provider === 'tencent' && <div className="cloud-detail-meta">
      <span>{instance.size}</span>{instance.expiresAt && <span>到期 {when(instance.expiresAt)}</span>}
      {instance.orderUpfront !== undefined && <span>创建报价 ${instance.orderUpfront.toFixed(2)}</span>}
      {instance.cloudRequestId && <code title="腾讯云请求 ID">{instance.cloudRequestId}</code>}
    </div>}
    <section className="cloud-section cloud-instance-addresses">
      <h3>公网地址</h3>
      {addresses.length ? addresses.map(address => {
        const refs = usage.details?.find(ip => ip.address === address)?.references || [];
        return <div className="cloud-instance-address" key={address}>
          <div><span className="cloud-instance-family">IPv{address.includes(':') ? 6 : 4}</span><code>{address}</code>
            <button type="button" className="ghost icon-button" aria-label={'复制 ' + address} onClick={() => onCopy(address)}><Copy size={15} /></button></div>
          {refs.length > 0 && <ul>{refs.map(ref => <li key={ref.type + ':' + ref.id}><strong>{ref.name}</strong><span>{ref.detail}</span></li>)}</ul>}
        </div>;
      }) : <p>暂无公网地址</p>}
    </section>
    {instance.provider === 'tencent' && instance.remoteId && !['deleted', 'failed', 'missing'].includes(instance.phase)
      && <TencentTraffic api={api} id={instance.id} />}
    <section className="cloud-section">
      <h3>补机托管</h3>
      <p>{ruleStatus}</p>
      {instance.targetPoolName && <p>目标备用池 · {instance.targetPoolName}</p>}
      {instance.message && <p>{instance.message}</p>}
      {adoptRules.length > 1 && <Select label="选择补机规则" hideLabel placeholder="选择补机规则" items={adoptRules.map(rule => ({ ...rule, detail: 'IPv' + rule.family }))}
        value="" onChange={ruleId => onManage('adopt', ruleId)} />}
      <div className="cloud-actions">
        {adoptRules.length === 1 && <button type="button" className="ghost" disabled={busy} onClick={() => onManage('adopt', adoptRules[0].id)}>纳入 {adoptRules[0].name}</button>}
        {instance.canCancel && <button type="button" className="ghost" disabled={busy} onClick={() => onManage('cancel')}>取消排队创建</button>}
        {instance.canRetryInitialization ? <button type="button" className="ghost" disabled={busy} onClick={() => onManage('retry-initialization')}>重试初始化</button>
          : instance.remoteId && <button type="button" className="ghost" disabled={busy || canRelease && protectedAddress} onClick={() => onManage(canRelease ? 'release' : 'hold')}>{canRelease ? '解除保留' : '禁止自动回收'}</button>}
        {(instance.managed || instance.ruleId) && instance.remoteId && !instance.cloudCreatePending && <button type="button" className="ghost" disabled={busy} onClick={() => onManage('detach')}>移出托管</button>}
        {instance.provider === 'tencent' && instance.ruleId && instance.remoteId && !instance.createdByRule && <button type="button" className="ghost"
          disabled={busy || instance.operationPending} onClick={() => onManage(instance.autoReclaimAllowed ? 'disallow-reclaim' : 'allow-reclaim')}>
          {instance.autoReclaimAllowed ? '取消自动退还授权' : '允许自动退还和销毁'}
        </button>}
      </div>
    </section>
    <section className="cloud-instance-controls">
      <h3>实例操作</h3>
      {protectedAddress && <p className="cloud-instance-action-notice"><ShieldCheck size={15} />公网地址正在使用，手动关机、重启、换 IP 和删除受到保护。</p>}
      {instance.checkingCreation && <p className="cloud-instance-action-notice"><CircleAlert size={15} />
        {instance.creationRetryAt == null ? '恢复云账号后会继续核对创建结果。'
          : instance.creationRetryAt > Date.now() ? '预计下次核对 ' + when(instance.creationRetryAt) : '等待后台核对创建结果。'}
      </p>}
      <div className="cloud-actions">
        {ACTIONS.filter(([id]) => id !== 'rotate' || instance.canRotate && instance.managed).map(([id, name]) => {
          const reason = cloudInstanceActionReason(instance, id, protectedAddress);
          return <button type="button" key={id} className={'ghost ' + (id === 'delete' ? 'danger-text-button cloud-instance-delete' : '')}
            disabled={busy || Boolean(reason)} title={reason || undefined} onClick={() => onAction(id)}>{name}</button>;
        })}
        {instance.passwordConfigured && <button type="button" className="ghost" onClick={() => onCredential('password')}>查看实例密码</button>}
        {instance.privateKeyAvailable && <button type="button" className="ghost" onClick={() => onCredential('private-key')}>查看连接私钥</button>}
        {instance.passwordConfigured && instance.status === 'running' && addresses.length > 0 && <button type="button" className="ghost" onClick={onTerminal}>连接网页终端</button>}
      </div>
    </section>
  </div>;
}

function badgeTone(phase) {
  return ['online', 'ready', 'running', 'success'].includes(phase) ? 'good'
    : ['bad_credentials', 'permission', 'failed', 'unhealthy', 'proxy_error', 'error'].includes(phase) ? 'bad'
      : ['stopped', 'disabled', 'deleted', 'missing', 'unknown'].includes(phase) ? 'muted' : 'pending';
}

function Badge({ phase }) {
  return <span className={'cloud-badge ' + badgeTone(phase)}>{stateName(phase)}</span>;
}
function DialogStatus({ label, error, onRetry }) {
  return <div className="cloud-dialog-status" role={error ? 'alert' : 'status'}>
    {error ? <CircleAlert size={20} /> : <RefreshCw size={20} className="cloud-syncing" />}
    <span>{error || label}</span>
    {error && <button className="ghost" type="button" onClick={onRetry}>重试</button>}
  </div>;
}

function Plan({ plan, name, api }) {
  const accounts = new Map();
  const selection = new Set(plan.selectedRoutes);
  for (const [index, route] of plan.routes.entries()) {
    if (!accounts.has(route.accountId)) accounts.set(route.accountId, []);
    accounts.get(route.accountId).push({ ...route, planned: selection.has(index) });
  }
  const accountRoutes = [...accounts.values()];
  return <div className="cloud-plan">
    <section className="cloud-plan-overview">
      <div className="cloud-plan-heading"><span className="cloud-plan-icon"><Database size={18} /></span><div><h3>{name}</h3><p>{plan.poolName || '目标池不可用'}</p></div></div>
      <dl className="cloud-plan-counts">
        <div><dt>{plan.targetMode === 'instances' ? '探针验收通过的实例' : '可分配 IP'}</dt><dd>{plan.available}<small> / {plan.target}</small></dd></div>
        <div><dt>待处理</dt><dd>{plan.pending}</dd></div>
        <div><dt>本次可新建</dt><dd>{plan.starts}</dd></div>
      </dl>
      <progress aria-label="备用库存进度" max={Math.max(1, plan.target)} value={Math.min(plan.available, plan.target)} />
      <div className="cloud-plan-meta"><span>{plan.probes.length} 个验收探针</span><span>今日已排队 {plan.attempts} 台</span>
        {plan.perAccountTarget && <span>每个首选账号 {plan.perAccountTarget} 台 × {plan.primaryAccountTarget || plan.primaryCount} 个</span>}
        {plan.primaryAccountTarget && <span>首选账号 {plan.primaryCount}/{plan.primaryAccountTarget}</span>}
        {plan.parallel && <span>并行上限 {plan.parallel} 台</span>}
        {plan.monthlyBudget > 0 && <span>估算月费 ${plan.reservedMonthly.toFixed(2)} / ${plan.monthlyBudget.toFixed(2)} USD</span>}</div>
    </section>
    {plan.existingToVerify > 0 && <p className="cloud-plan-notice"><ShieldCheck size={16} />已有 {plan.existingToVerify} 台已同步实例可纳入，启用后先进行探针验收。</p>}
    {plan.waitingForSynced > 0 && <p className="cloud-plan-notice"><ShieldCheck size={16} />有 {plan.waitingForSynced} 台已同步实例待验收，验收后按实际缺口补机。</p>}
    {plan.syncing && <p className="cloud-plan-notice"><RefreshCw size={16} />等待云账号同步完成，再计算需要创建的实例。</p>}
    {plan.tencentRebuild && <p className="cloud-plan-notice"><CircleAlert size={16} />规则纳入的腾讯云实例确认故障后会退还并彻底销毁，再按缺口补机。可在实例管理中单独关闭自动回收。</p>}
    {plan.reason && <p className="cloud-plan-notice"><CircleAlert size={16} />{plan.reason}</p>}
    {accounts.size > 0 && <section className="cloud-plan-routes">
      <h3>{plan.primaryCount === undefined ? '补机顺序' : '参与补机的云账号'}</h3>
      {plan.primaryCount === undefined ? accountRoutes.map(routes => <PlanAccount key={routes[0].accountId} routes={routes} api={api} />)
        : ['primary', 'backup'].map(role => (
          <section className="cloud-plan-routes" key={role}>
            <h4>{role === 'primary' ? `首选账号 ${plan.primaryCount} 个` : `备用账号 ${plan.backupCount} 个`}</h4>
            {accountRoutes.filter(routes => routes[0].role === role).map(routes => (
              <PlanAccount key={routes[0].accountId} routes={routes} api={api} collapsible />
            ))}
          </section>
        ))}
    </section>}
  </div>;
}

function PlanAccount({ routes, api, collapsible }) {
  const [open, setOpen] = useState(false);
  const first = routes[0];
  const plannedFallback = routes.find(row => row.planned && row.fallbackReason);
  const summary = <><strong>{first.accountName}</strong><span>{first.target
    ? `${first.available}/${first.target} 台可用${first.pending ? ' · 待处理 ' + first.pending : ''}`
    : `已托管 ${first.managed} / ${first.maxInstances} 台`}</span></>;
  const details = (!collapsible || open) && <>
    <ol><PlanRoute api={api} row={first} /></ol>
    <PlanExtraRegions label="其他首选区域" routes={routes.slice(1).filter(row => row.primaryRegion)} api={api} />
    <PlanExtraRegions label="备用区域" routes={routes.slice(1).filter(row => !row.primaryRegion)} api={api} />
  </>;
  return collapsible ? <details className="cloud-plan-account" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{summary}{plannedFallback && <small>计划使用备用区域 {plannedFallback.region}</small>}<ChevronDown size={14} aria-hidden="true" /></summary>
    {details}
  </details> : <div className="cloud-plan-account"><header>{summary}</header>{details}</div>;
}

function PlanExtraRegions({ label, routes, api }) {
  const [open, setOpen] = useState(false);
  if (!routes.length) return null;
  return <details className="cloud-plan-backups" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{label} · {routes.length} 个{routes.some(row => row.planned) && ' · 本次计划创建'}</summary>
    {open && <ol>{routes.map(row => <PlanRoute key={row.region} api={api} row={row} />)}</ol>}
  </details>;
}

function PlanRoute({ row, api }) {
  const [quoteOpen, setQuoteOpen] = useState(false);
  return <li>
    <div className="cloud-plan-route-name"><code>{row.region}</code>{row.primaryRegion && <small>首选区域</small>}
      {row.targetPoolName && <small>备用池 · {row.targetPoolName}</small>}</div>
    <span className="cloud-plan-route-status" data-blocked={!row.usable || Boolean(row.planned && row.fallbackReason)}>{routeStatus(row)}</span>
    {row.bundleId && (row.planned
      ? <div className="cloud-tencent-route"><TencentRouteQuote api={api} row={row} /></div>
      : <details className="cloud-tencent-route" onToggle={event => setQuoteOpen(event.currentTarget.open)}>
        <summary>查看报价</summary>
        {quoteOpen && <TencentRouteQuote api={api} row={row} />}
      </details>)}
  </li>;
}

function TencentRouteQuote({ api, row }) {
  return <TencentQuote api={api} accountId={row.accountId} region={row.region}
    spec={{ size: row.bundleId, image: row.image, period: row.period }} />;
}

function TencentQuote({ api, accountId, region, spec }) {
  const query = useCatalog(api, accountId, { region, instanceType: spec.size, image: spec.image, period: spec.period || 1 },
    Boolean(region && spec.size && spec.image));
  const quote = query.data.quotes?.[0];
  if (!quote) return <CatalogStatus query={query} />;
  return <div className="cloud-tencent-quote">
    <span>单台预付 <strong>${quote.upfront.toFixed(2)}</strong></span>
    <span>折合 ${quote.monthly.toFixed(2)} / 月</span>
    <span>{quote.quota ? `云端剩余 ${quote.quota.available}/${quote.quota.total} 台`
      : quote.documentedQuota ? `文档默认 ${quote.documentedQuota} 台 · 实际余量待预检` : '实际余量待预检'}</span>
  </div>;
}

function TencentTraffic({ api, id }) {
  const [open, setOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!open || data) return;
    const controller = new AbortController();
    api(ROOT + '/instances/' + id + '/traffic', { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setData(result.packages); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [api, id, open, data, revision]);
  const gb = bytes => typeof bytes === 'number' ? (bytes / (1024 ** 3)).toFixed(2) + ' GB' : '待查询';
  const active = data?.filter(row => Date.parse(row.start) <= Date.now() && Date.now() < Date.parse(row.end));
  return <details className="cloud-form-advanced" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>公网出流量</summary>
    {error ? <DialogStatus error={error} onRetry={() => { setError(''); setRevision(value => value + 1); }} />
      : data ? active.length ? <div className="cloud-tencent-traffic">{active.map(row => <div className="cloud-tencent-quote" key={row.id}>
        <span>已用 <strong>{gb(row.used)}</strong></span><span>剩余 <strong>{gb(row.remaining)}</strong></span>
        <span>超额 {gb(row.overflow)}</span><span>周期结束 {when(row.end)}</span>
      </div>)}</div> : <p>云端未返回当前周期的流量包。</p>
        : open && <DialogStatus label="正在读取流量…" />}
  </details>;
}

const routeStatus = row => row.target && row.available >= row.target ? '已达标'
  : !row.usable ? row.problem || row.blocked?.message || (row.waitingForPrimary ? '首选区域优先' : row.targetPoolProblem || '暂不可用')
    : row.planned ? ['本次计划创建', row.fallbackReason].filter(Boolean).join(' · ')
      : row.repairAction === 'delete' ? '销毁重建' : row.repairAction === 'rotate' ? '优先换 IPv4' : '仅通知';

function Input({ label, onChange, ...props }) {
  return <label className="cloud-field"><span>{label}</span><input {...props} value={props.value ?? ''} onChange={e => onChange(e.target.value)} /></label>;
}
function Toggle({ label, checked, onChange }) { return <label className="cloud-toggle"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />{label}</label>; }
function Checklist({ label, items, value, onChange, empty = '暂无可选项' }) {
  return <fieldset className="cloud-checklist"><legend>{label}</legend>{items.length ? items.map(item => <Toggle key={item.id} label={item.name}
    checked={value.includes(item.id)} onChange={checked => onChange(checked ? [...value, item.id] : value.filter(id => id !== item.id))} />) : <small>{empty}</small>}</fieldset>;
}
function AccountForm({ value, patch, bots, proxies, api, onViewToken, duplicate }) {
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
        <Input label="账号名称" required value={value.name} onChange={name => patch({ name })} maxLength={120}
          placeholder={value.provider === 'tencent' ? '例如 腾讯云东京' : '例如 Linode 新加坡'} />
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
      <p>{duplicate ? '填写新账号的云平台凭证后保存。'
        : value.provider === 'linode' ? '填写个人 API Token。自动开机和回收需要 Linodes 读写权限。'
        : value.provider === 'digitalocean' ? '填写云平台生成的 API Token。'
          : value.provider === 'tencent' ? '填国际站 API 密钥。验证会读取实例，补机和回收还需要相应的云端操作权限。'
            : '填入云平台生成的凭证后，可以先验证。'}</p>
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
          : value.provider === 'tencent' && id === 'secretKey' ? <div className="cloud-field" key={id}>
            <label htmlFor="cloud-tencent-secret-key">{name}</label>
            <div className="cloud-token-field password-field">
              <input id="cloud-tencent-secret-key" type={showToken ? 'text' : 'password'} required={!value.id}
                autoComplete="off" spellCheck={false} autoCapitalize="off" value={value.credentials.secretKey || ''}
                placeholder={value.id ? '留空沿用已保存的 SecretKey' : undefined} onChange={event => changeCredential(id, event.target.value)} />
              <button type="button" className="ghost icon-button password-toggle" aria-label={showToken ? '隐藏 SecretKey' : '显示输入的 SecretKey'}
                disabled={!value.credentials.secretKey} onClick={() => setShowToken(visible => !visible)}>
                {showToken ? <EyeOff size={16} /> : <Eye size={16} />}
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
        {['aws', 'tencent'].includes(value.provider) && value.id && <Toggle label="清除旧临时令牌" checked={Boolean(value.credentials.clearSessionToken)} onChange={clearSessionToken => patch({ credentials: { ...value.credentials, clearSessionToken } })} />}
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
  return <><Select label="同步区域" value={value.region} items={query.data.regions} none={value.provider === 'tencent' ? '全部地区' : '账号默认区域'} onChange={region => patch({ region })} /><CatalogStatus query={query} /></>;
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
      {account.provider === 'tencent' ? <TencentSpecFields key={account.id} account={account} api={api} value={value.spec}
        regions={value.region ? [value.region] : []} onRegions={regions => patch({ region: regions[0] || '' })} onChange={spec => patch({ spec })} />
        : <SpecFields key={account.id} account={account} api={api} value={value.spec} regions={value.region ? [value.region] : []}
        onRegions={regions => patch({ region: regions[0] || '', spec: resetRegionSpec(value.spec) })} onChange={spec => patch({ spec })} />
      }
      <details className="cloud-form-advanced"><summary>自定义名称</summary>
        <Input label="名称前缀" value={value.name} onChange={name => patch({ name })} placeholder="nr" /></details>
    </section>}
  </>;
}

function RuleForm({ value, patch, choices, api, validationTarget }) {
  const [expandedAccount, setExpandedAccount] = useState(value.profiles[0]?.accountId || '');
  const [regionPoolsExpanded, setRegionPoolsExpanded] = useState(false);
  const [regionPoolQuery, setRegionPoolQuery] = useState('');
  const accountSection = useRef(null);
  const accountFields = useRef(null);
  const excludedProfiles = useRef(new Map());
  const configuredAccounts = value.profiles.filter(profile => profile.accountId);
  const accountsById = new Map(choices.accounts.map(account => [account.id, account]));
  const profilesById = new Map(configuredAccounts.map(profile => [profile.accountId, profile]));
  const proxiesById = new Map(choices.proxies?.map(proxy => [proxy.id, proxy.name]));
  const effectiveProfile = profile => cloudProfileWithDefaults(profile, profilesById.get(profile.inheritFrom));
  useEffect(() => { setRegionPoolsExpanded(false); setRegionPoolQuery(''); }, [expandedAccount]);
  const primaryProvider = accountsById.get(value.profiles[0]?.accountId)?.provider;
  const tencent = primaryProvider === 'tencent';
  const bundleProfile = tencent ? configuredAccounts.find(profile => !profile.inheritFrom) : null;
  const bundle = bundleProfile?.spec.size || '';
  const accountAllowed = account => !primaryProvider || (account.provider === 'tencent') === tencent;
  const remainingAccounts = MAX_CLOUD_RULE_ACCOUNTS - configuredAccounts.length;
  const poolOptions = choices.pools.map(item => item.enabled === false ? { ...item, name: item.name + ' · 已停用', disabled: true } : item);
  const pool = choices.pools.find(item => item.id === value.poolId);
  const defaultTarget = value.targetMode === 'instances' && primaryProvider === 'linode' ? DEFAULT_LINODE_RULE_TARGET : '';
  const primaryCount = configuredAccounts.filter(profile => profile.role === 'primary').length;
  const primaryAccountTarget = Number(value.primaryAccountTarget) || 0;
  const targetAccountCount = primaryAccountTarget || primaryCount;
  const perAccount = value.targetMode !== 'inventory' && targetAccountCount > 0;
  const perAccountTarget = Number(value.target ?? defaultTarget);
  const ping = value.checkType === 'ping';
  const canRotate = Number(value.family) === 4 && value.profiles.some(profile => CLOUD_NETWORK[choices.accounts.find(account => account.id === profile.accountId)?.provider]?.rotation);
  const failureLabel = canRotate ? '支持时先换 IPv4，再重建' : '回收故障备用机并重建';
  const boundProbes = choices.probes.filter(probe => pool?.probeIds?.includes(probe.id)).map(probe => ({
    ...probe, name: probe.name + ' · ' + (probe.enabled === false ? '已停用' : probe.status !== 'online' ? '离线' : ping && !supportsPoolHealthCheck(probe.agentVersion) ? '需升级' : '在线')
  }));
  useEffect(() => {
    if (!validationTarget) return;
    const { accountId } = validationTarget;
    if (accountId && expandedAccount !== accountId) {
      setExpandedAccount(accountId);
      return;
    }
    const target = validationTarget.environment ? accountFields.current?.querySelector('.cloud-account-environment > summary')
      : (accountId ? accountFields.current : accountSection.current)?.querySelector('summary, [role="combobox"], input');
    const body = target?.closest('.dialog-body');
    if (!body) return;
    const field = target.getBoundingClientRect();
    const viewport = body.getBoundingClientRect();
    if (field.top < viewport.top) body.scrollTop += field.top - viewport.top;
    else if (field.bottom > viewport.bottom) body.scrollTop += field.bottom - viewport.bottom;
  }, [validationTarget, expandedAccount]);
  function profilePatch(index, update) { patch({ profiles: value.profiles.map((row, i) => i === index ? { ...row, ...update } : row) }); }
  function reorder(index, delta) {
    const profiles = [...value.profiles], target = index + delta;
    [profiles[target], profiles[index]] = [profiles[index], profiles[target]];
    patch({ profiles });
  }
  function setProfiles(profiles) {
    const sources = new Set(profiles.map(profile => profile.accountId));
    const sorted = profiles.map(profile => profile.inheritFrom && !sources.has(profile.inheritFrom)
      ? { ...effectiveProfile(profile), inheritFrom: undefined, regionPoolMode: 'custom' } : profile)
      .sort((a, b) => Number(a.role === 'backup') - Number(b.role === 'backup'));
    const nextTencent = accountsById.get(sorted[0]?.accountId)?.provider === 'tencent';
    patch({ profiles: sorted, ...(nextTencent ? { family: 4, targetMode: 'instances' } : {}) });
    if (!sources.has(expandedAccount)) setExpandedAccount(sorted[0]?.accountId || '');
  }
  function selectAccounts(ids, role) {
    const chosen = new Set(ids);
    const profiles = configuredAccounts.filter(profile => profile.role !== role || chosen.has(profile.accountId));
    const defaults = new Map();
    for (const profile of profiles) {
      const provider = accountsById.get(profile.accountId)?.provider;
      if (!profile.inheritFrom && !defaults.has(provider)) defaults.set(provider, profile.accountId);
    }
    for (const removed of configuredAccounts.filter(profile => profile.role === role && !chosen.has(profile.accountId))) {
      excludedProfiles.current.set(removed.accountId, effectiveProfile(removed));
    }
    for (const id of ids) {
      if (profilesById.has(id)) continue;
      const provider = accountsById.get(id)?.provider;
      const prior = excludedProfiles.current.get(id);
      const inheritFrom = defaults.get(provider);
      const profile = prior ? { ...prior, role } : { ...newProfile(id, role), inheritFrom, regionPoolMode: inheritFrom ? 'inherit' : 'custom' };
      if (!profile.inheritFrom && !defaults.has(provider)) defaults.set(provider, id);
      profiles.push(profile);
    }
    setProfiles(profiles);
  }
  return <>
    {value.enabled && <p>保存后继续运行。后续创建使用更新后的配置，已提交的订单按原地区核对。</p>}
    <section className="cloud-section">
      <h3>保持备用机</h3>
      <div className="cloud-form-grid">
        <Input label="规则名称" required value={value.name} onChange={name => patch({ name })} />
        <div className="cloud-size-field">
          <Input label={value.targetMode === 'inventory' ? '目标可分配 IP 总数' : perAccount ? '每个首选账号的目标台数' : '规则目标可用实例数'}
            required type="number" min={1} max={MAX_CLOUD_RULE_TARGET} value={value.target ?? defaultTarget} onChange={target => patch({ target })} />
          {perAccount && Number.isInteger(perAccountTarget) && perAccountTarget > 0 && <small className="cloud-rule-total" aria-live="polite">
            {targetAccountCount} 个首选账号 × {perAccountTarget} 台 = 共 {targetAccountCount * perAccountTarget} 台
          </small>}
        </div>
        <Select label="通过检测后加入" required placeholder="请选择备用 IP 池" value={value.poolId} items={poolOptions} onChange={poolId => patch({ poolId, probeIds: [] })} />
        <Select label="地址类型" value={tencent ? 4 : value.family} onChange={family => patch({ family: Number(family) })}
          items={tencent ? [{ id: 4, name: 'IPv4' }] : [{ id: 4, name: 'IPv4' }, { id: 6, name: 'IPv6' }]} />
      </div>
    </section>
    <section className="cloud-section" ref={accountSection}>
      <h3>参与补机的云账号</h3>
      <div className="cloud-form-grid">
        <Input label="保持首选账号数" min={1} max={MAX_CLOUD_RULE_ACCOUNTS} type="number" value={value.primaryAccountTarget}
          placeholder="留空沿用手动分组" onChange={primaryAccountTarget => patch({ primaryAccountTarget })} />
        <Input label="同时补机上限" min={1} max={MAX_CLOUD_RULE_PARALLEL} type="number" value={value.parallel}
          placeholder={'自动 · 最多 ' + MAX_CLOUD_RULE_PARALLEL + ' 台'} onChange={parallel => patch({ parallel })} />
      </div>
      <p>{primaryAccountTarget ? '首选账号失效或停用后，按备用组顺序补齐。原账号恢复后留在备用组。'
        : perAccount ? '首选账号各自补足目标台数。首选账号暂时无法创建时，备用组可以补它的缺口。'
          : '账号按规则的总目标补机，备用组按实际缺口接手。'}</p>
      {primaryAccountTarget > configuredAccounts.length && <p>当前共配置 {configuredAccounts.length} 个账号，少于要保持的首选账号数。</p>}
      {!choices.accounts.length && <p>请先在「云账号」中添加账号。</p>}
      {remainingAccounts === 0 && <p>已达到每条规则 {MAX_CLOUD_RULE_ACCOUNTS} 个账号的上限。</p>}
      <div className="cloud-account-groups">
        {['primary', 'backup'].map(role => {
          const group = role === 'primary' ? '首选账号' : '备用账号';
          const members = configuredAccounts.filter(profile => profile.role === role);
          const selected = members.some(profile => profile.accountId === expandedAccount) ? expandedAccount : '';
          return <section className="cloud-account-group" key={role}>
            <RuleAccountPicker label={group} selected={members.map(profile => profile.accountId)}
              items={choices.accounts.filter(account => {
                const existing = profilesById.get(account.id);
                return existing ? existing.role === role : accountAllowed(account);
              })} limit={remainingAccounts + members.length} onChange={ids => selectAccounts(ids, role)} />
            {members.length > 0 && <Select label={'配置' + group} value={selected} none="选择要配置的账号"
              items={members.map(profile => {
                const resolved = profilesById.get(profile.inheritFrom) || profile;
                return { id: profile.accountId, name: accountsById.get(profile.accountId)?.name || '账号不可用',
                  detail: [profile.inheritFrom && '沿用默认', regionSelectionLabel(resolved), resolved.spec.size].filter(Boolean).join(' · ') || '待配置' };
              })} onChange={setExpandedAccount} />}
          </section>;
        })}
      </div>
      {value.profiles.map((profile, index) => {
        if (!profile.accountId || profile.accountId !== expandedAccount) return null;
        const account = accountsById.get(profile.accountId);
        const { role } = profile;
        const inherited = profilesById.get(profile.inheritFrom);
        const effective = effectiveProfile(profile);
        const regionPoolOverrideCount = Object.keys(effective.regionPoolOverrides || {}).filter(region =>
          effective.regions?.includes(region) && effective.regionPoolOverrides[region]).length;
        const matchingPoolRegions = (effective.regions || []).filter(region => !regionPoolQuery
          || region.toLowerCase().includes(regionPoolQuery.trim().toLowerCase())).slice(0, 60);
        const isSource = configuredAccounts.some(row => row.inheritFrom === profile.accountId);
        const templates = configuredAccounts.filter(row => row.accountId !== profile.accountId && !row.inheritFrom
          && accountsById.get(row.accountId)?.provider === account?.provider)
          .map(row => ({ id: row.accountId, name: '沿用 ' + accountsById.get(row.accountId)?.name }));
        const proxyName = account?.proxyId ? proxiesById.get(account.proxyId) || '代理不可用' : '直连';
        const sharedConnection = account ? configuredAccounts.filter(row => {
          const other = accountsById.get(row.accountId);
          return other && other.id !== account.id && other.provider === account.provider && (other.proxyId || '') === (account.proxyId || '');
        }).length : 0;
        return <div className="cloud-profile-fields" key={profile.accountId} ref={accountFields}>
          <div className="cloud-profile-head">
            <div className="cloud-profile-account"><strong>{account?.name || '账号不可用'}</strong>
              <small>{[providerName(account?.provider), 'API：' + proxyName].filter(Boolean).join(' · ')}</small>
              {sharedConnection > 0 && <small>同平台另有 {sharedConnection} 个账号使用相同的 API 连接配置</small>}
            </div>
            <div className="cloud-actions">
              <button type="button" className="ghost" disabled={value.profiles[index - 1]?.role !== role} onClick={() => reorder(index, -1)}>上移</button>
              <button type="button" className="ghost" disabled={value.profiles[index + 1]?.role !== role} onClick={() => reorder(index, 1)}>下移</button>
              <button type="button" className="ghost" onClick={() => {
                const next = role === 'primary' ? 'backup' : 'primary';
                setProfiles(value.profiles.map((row, i) => i === index ? { ...row, role: next } : row));
              }}>{role === 'primary' ? '移到备用' : '移到首选'}</button>
              <button type="button" className="ghost danger-text-button" onClick={() => selectAccounts(configuredAccounts
                .filter(row => row.role === role && row.accountId !== profile.accountId).map(row => row.accountId), role)}>移除</button>
            </div>
          </div>
          {isSource ? <p>同平台已有账号沿用此配置。</p> : templates.length > 0 && <Select label="实例配置" value={profile.inheritFrom || ''} none="单独配置"
            items={templates} onChange={inheritFrom => profilePatch(index, { ...(inheritFrom ? profile : effective), inheritFrom: inheritFrom || undefined,
              regionPoolMode: inheritFrom ? 'inherit' : 'custom' })} />}
          {inherited ? <>
            <div className="cloud-profile-inherited">
              <span>{[regionSelectionLabel(effective), effective.spec.size, effective.spec.image].filter(Boolean).join(' · ') || '请先完成默认账号的实例配置'}</span>
              <button type="button" className="ghost" onClick={() => setExpandedAccount(inherited.accountId)}>编辑默认配置</button>
            </div>
            {account && <InheritedAccountEnvironment account={account} api={api} profile={profile} effective={effective}
              showNetworkError={Boolean(validationTarget?.environment && validationTarget.accountId === profile.accountId)}
              wantsIpv6={Number(value.family) === 6 || effective.spec.ipv6 === true} onChange={next => profilePatch(index, next)} />}
          </> : <>
          {Number(value.monthlyBudget) > 0 && <Input label="这个账号的单台月费估值（USD）" type="number" min="0.01" step="0.01" required value={profile.monthlyPrice} onChange={monthlyPrice => profilePatch(index, { monthlyPrice })} />}
          {account?.provider === 'tencent' ? <TencentSpecFields key={account.id} api={api} account={account}
            value={{ ...profile.spec, size: bundle }} regions={profile.regions} regionProfile={profile} fixedBundle={profile.accountId !== bundleProfile?.accountId}
            onRegions={(regions, selection) => profilePatch(index, cloudProfileWithRegions(profile, regions, account.provider, selection))}
            onChange={spec => patch({ profiles: value.profiles.map((row, i) => i === index ? { ...row, spec }
              : { ...row, spec: { ...row.spec, size: spec.size } }) })}
            overrides={profile.regionOverrides} onOverride={(region, spec) => profilePatch(index, { regionOverrides: { ...profile.regionOverrides, [region]: spec } })} />
            : account && <SpecFields key={account.id} api={api} account={account} value={profile.spec} regions={profile.regions} regionProfile={profile} family={value.family}
            repairAction={cloudRepairAction(account.provider, Number(value.family), value.repair, 0, Number(value.rotationLimit))}
            onRegions={(regions, selection) => profilePatch(index, cloudProfileWithRegions(profile, regions, account.provider, selection))}
            onChange={spec => profilePatch(index, { spec })}
            overrides={profile.regionOverrides || {}} onOverride={(region, spec) => profilePatch(index, { regionOverrides: { ...profile.regionOverrides, [region]: spec } })} />}
          </>}
          {effective.regions?.length > 0 && <div className="cloud-region-pools">
            <div className="cloud-region-pools-head">
              <div><strong>区域备用池分配</strong><small>未指定的区域使用规则默认池「{choices.pools.find(item => item.id === value.poolId)?.name || '未选择'}」。</small></div>
              <div className="cloud-actions">
                {inherited && <button type="button" className="ghost" onClick={() => {
                  const follows = profile.regionPoolMode !== 'custom';
                  profilePatch(index, { regionPoolMode: follows ? 'custom' : 'inherit',
                    ...(follows ? { regionPoolOverrides: { ...effective.regionPoolOverrides } } : {}) });
                  setRegionPoolsExpanded(follows);
                }}>{profile.regionPoolMode === 'custom' ? '跟随实例配置账号' : '单独配置'}</button>}
                {(!inherited || profile.regionPoolMode === 'custom') && <button type="button" className="ghost"
                  onClick={() => setRegionPoolsExpanded(open => !open)}>{regionPoolsExpanded ? '收起区域设置' : '配置区域备用池'}</button>}
              </div>
            </div>
            {(profile.inheritFrom && profile.regionPoolMode !== 'custom')
              ? <p>区域备用池跟随实例配置账号。切换为单独配置后，可为此账号的区域分别指定备用池。</p>
              : <p>{regionPoolsExpanded ? '留空的区域使用规则默认池。' : `已单独指定 ${regionPoolOverrideCount} 个区域，其余使用规则默认池。`}</p>}
            {regionPoolsExpanded && (!profile.inheritFrom || profile.regionPoolMode === 'custom') &&
              <><Input label="搜索区域" type="search" value={regionPoolQuery} onChange={setRegionPoolQuery} placeholder="输入区域代码筛选" />
              <div className="cloud-region-pools-grid">{matchingPoolRegions.map(region => {
                const regionIndex = effective.regions.indexOf(region);
                const primaryRegions = cloudPrimaryRegionCount(effective);
                const label = regionIndex < primaryRegions ? '首选' : '备用';
                return <Select key={region} label={region + ' · ' + label}
                  value={effective.regionPoolOverrides?.[region] || ''} none={'默认池 · ' + (choices.pools.find(item => item.id === value.poolId)?.name || '未选择')}
                  items={poolOptions} onChange={poolId => profilePatch(index, { regionPoolMode: 'custom',
                    regionPoolOverrides: { ...effective.regionPoolOverrides, [region]: poolId } })} />;
              })}</div>{matchingPoolRegions.length < (effective.regions || []).filter(region => !regionPoolQuery
                || region.toLowerCase().includes(regionPoolQuery.trim().toLowerCase())).length && <small>仅展示前 60 个匹配区域，请继续缩小搜索范围。</small>}</>}
          </div>}
        </div>;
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
      {ping && <p>优先复用同一公网 IP 的有效检查结果。自行检查时，任一探针 Ping 通即可结束，全部探针跑完每一轮且都失败时按规则修复。</p>}
    </section>
    <details className="cloud-section cloud-form-advanced">
      <summary>通知、初始化和用量限制</summary>
      <div className="cloud-form-grid">
        {!tencent && <Select label="目标统计" value={value.targetMode} onChange={targetMode => patch({ targetMode })}
          items={[{ id: 'instances', name: '按账号的可用实例（含在用实例）' }, { id: 'inventory', name: '按整个池的可分配 IP' }]} />}
        <Input label="每日创建次数上限" min={1} max={100} type="number" placeholder="留空不限" value={value.dailyLimit} onChange={dailyLimit => patch({ dailyLimit })} />
        <Input label="估算月费上限（USD，可选）" type="number" min={0} step="0.01" value={value.monthlyBudget} onChange={monthlyBudget => patch({ monthlyBudget })} />
        {tencent && <Input label="剩余流量告警（%）" type="number" min={0} max={99} value={value.trafficAlertPercent || ''}
          placeholder="留空关闭" onChange={trafficAlertPercent => patch({ trafficAlertPercent })} />}
        <Select label="首次检测通过后执行的初始化任务" value={value.taskId} none="无需初始化任务" onChange={taskId => patch({ taskId })} items={choices.tasks} />
      </div>
      <Checklist label="补机通知机器人" items={choices.bots.filter(bot => bot.enabled !== false)} value={value.botIds} onChange={botIds => patch({ botIds })} empty="未设置可用机器人" />
    </details>
  </>;
}

function InheritedAccountEnvironment({ account, api, profile, effective, wantsIpv6, onChange, showNetworkError }) {
  const [open, setOpen] = useState(account.provider === 'azure' && !profile.spec.network);
  useEffect(() => { if (showNetworkError) setOpen(true); }, [showNetworkError]);
  const [selectedRegion, setSelectedRegion] = useState('');
  const meta = CLOUD_PROVIDERS[account.provider];
  const { regions } = effective;
  const primaryCount = cloudPrimaryRegionCount(effective);
  const region = regions.includes(selectedRegion) ? selectedRegion : regions[0];
  const localPrimary = profile.regions[0] || regions[0];
  const isPrimary = region === localPrimary;
  const patchSpec = spec => onChange({ spec: { ...profile.spec, ...spec } });
  const hasRegionalSettings = meta.network || meta.keyName || account.provider === 'digitalocean';
  const tencent = account.provider === 'tencent';
  return <details className="cloud-form-advanced cloud-account-environment" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>账号环境</summary>
    {open && <div className="cloud-form">
      {hasRegionalSettings && region && <>
        {regions.length > 1 && <Select label="配置地区" value={region} items={regions.map((id, index) => ({
          id, label: id, detail: index < primaryCount ? '首选地区' : '备用地区'
        }))} onChange={setSelectedRegion} />}
        <RegionSpec key={region} account={account} api={api} region={region} environmentOnly wantsIpv6={wantsIpv6}
          fields={isPrimary ? profile.spec : profile.regionOverrides?.[region] || {}}
          onChange={fields => onChange({
            regions: profile.regions.length ? profile.regions : [localPrimary],
            ...(isPrimary ? { spec: fields } : { regionOverrides: { ...profile.regionOverrides, [region]: fields } })
          })} />
      </>}
      <div className="cloud-form-grid">
        {!tencent && <Input label="SSH 用户名" value={profile.spec.username} onChange={username => patchSpec({ username })} />}
        {meta.password && <Input label="实例登录密码（可选）" type="password" autoComplete="new-password"
          minLength={12} maxLength={tencent ? 30 : 128} value={profile.spec.password}
          placeholder={effective.spec.passwordConfigured
            ? profile.spec.passwordConfigured ? '留空沿用此账号的已保存密码' : '留空沿用默认账号的已保存密码'
            : undefined}
          onChange={password => patchSpec({ password, clearPassword: false, ...(tencent && password ? { autoPassword: false } : {}) })} />}
        {tencent && <Toggle label="自动生成登录密码" checked={(profile.spec.autoPasswordOverride === true
          ? profile.spec.autoPassword : effective.spec.autoPassword) === true}
          onChange={autoPassword => patchSpec({ autoPassword, autoPasswordOverride: true, ...(autoPassword ? { clearPassword: true, password: '' } : {}) })} />}
        {meta.password && profile.spec.passwordConfigured && <Toggle label="清除旧密码" checked={Boolean(profile.spec.clearPassword)}
          onChange={clearPassword => patchSpec({ clearPassword, ...(clearPassword ? { password: '' } : {}) })} />}
      </div>
    </div>}
  </details>;
}

function RuleAccountPicker({ label, selected, items, limit, onChange }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const selectedIds = new Set(selected);
  const itemIds = new Set(items.map(item => item.id));
  const missing = selected.filter(id => !itemIds.has(id)).map(id => ({ id, name: '账号不可用' }));
  const keyword = query.trim().toLowerCase();
  const visible = [...items, ...missing].filter(item => !keyword || [item.name, providerName(item.provider)]
    .some(value => value?.toLowerCase().includes(keyword)));
  const firstMatch = visible.find(item => item.provider)?.provider;
  const matchingIds = visible.filter(item => item.provider && (selected.length || (firstMatch === 'tencent') === (item.provider === 'tencent')))
    .map(item => item.id);
  const allMatchesSelected = matchingIds.length > 0 && matchingIds.every(id => selectedIds.has(id));
  const allSelected = items.length > 0 && selected.length === items.length && items.every(item => selectedIds.has(item.id));
  return <details className="cloud-backup-regions cloud-rule-account-picker" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <strong>{label}</strong>
      <span className="cloud-backup-summary">
        <span className={selected.length ? 'selected' : undefined}>{allSelected ? `已全选 ${selected.length} 个` : selected.length ? `已选 ${selected.length} 个` : '选择账号'}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </span>
    </summary>
    {open && <div className="cloud-backup-body">
      <div className="cloud-backup-toolbar">
        <label className="cloud-backup-search"><Search size={16} aria-hidden="true" />
          <input type="search" value={query} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }}
            placeholder="搜索账号或云厂商" aria-label={'搜索' + label} />
        </label>
        <button type="button" className="ghost" disabled={!matchingIds.length || !allMatchesSelected && selected.length >= limit} onClick={() => {
          const matchingSet = new Set(matchingIds);
          onChange(allMatchesSelected ? selected.filter(id => !matchingSet.has(id)) : [...new Set([...selected, ...matchingIds])].slice(0, limit));
        }}>{allMatchesSelected ? '取消全选' : '全选匹配'}</button>
      </div>
      <div className="cloud-backup-list" role="group" aria-label={'选择' + label}>
        {visible.map(account => <label className="cloud-backup-option" key={account.id}>
          <input type="checkbox" checked={selectedIds.has(account.id)}
            disabled={!selectedIds.has(account.id) && selected.length >= limit}
            onChange={event => onChange(event.target.checked ? [...selected, account.id] : selected.filter(id => id !== account.id))} />
          <span><strong>{account.name}</strong><small>{account.provider && (providerName(account.provider) + (account.enabled ? '' : ' · 已停用'))}</small></span>
        </label>)}
        {!visible.length && <p className="cloud-backup-empty">{keyword ? '没有匹配的账号' : '暂无可选账号'}</p>}
      </div>
    </div>}
  </details>;
}

function resetRegionSpec(value) {
  return { ...value, size: '', image: '', network: '', subnet: '', firewall: '', keyName: '' };
}

function TencentSpecFields({ account, api, value, regions, onRegions, onChange, regionProfile, fixedBundle, overrides = {}, onOverride }) {
  const [overrideRegion, setOverrideRegion] = useState('');
  const region = regionProfile && !cloudPrimaryRegionCount(regionProfile) ? '' : regions[0] || '';
  const discovery = useCatalog(api, account.id);
  const availability = useCatalog(api, account.id, { instanceType: value.size }, Boolean(regionProfile && value.size));
  const regional = useCatalog(api, account.id, { region }, Boolean(region));
  const allRegions = availability.data.regions || discovery.data.regions || [];
  const sizes = regional.data.sizes?.map(item => ({ ...item, detail: [item.detail, item.price && `参考价 ${item.price.unit.toFixed(2)} USD`].filter(Boolean).join(' · ') }));
  const selected = sizes?.find(item => item.id === value.size);
  const currentOverride = regions.slice(1).includes(overrideRegion) ? overrideRegion : '';
  return <>
    {regionProfile && <>
      <RuleRegions profile={regionProfile} options={allRegions} disabled={discovery.pending || availability.pending}
        allDisabled={!value.size || Boolean(availability.error)} onChange={onRegions} />
      <CatalogStatus query={value.size ? availability : discovery} />
    </>}
    <div className="cloud-form-grid">
      {!regionProfile && <Select label="地区" value={region} items={allRegions} required
        placeholder={discovery.pending ? '正在同步官方地区…' : '选择地区'}
        onChange={next => onRegions([next])} />}
      {fixedBundle ? <div className="cloud-field"><span>规则套餐</span><strong className="cloud-tencent-fixed-package">{selected?.label || value.size || '先选择首选账号的套餐'}</strong></div>
        : <Select label="套餐" required value={value.size} items={sizes} disabled={!region} placeholder={region ? '选择官方套餐' : '先选择地区'}
          onChange={size => onChange({ ...value, size, image: '' })} />}
      {region && <TencentImageSelect region={region} query={regional} bundleId={value.size} image={value.image} onChange={image => onChange({ ...value, image })} />}
      <Select label="预付周期" value={value.period || 1} items={[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 24, 36, 48, 60].map(id => ({ id, label: id + ' 个月' }))}
        onChange={period => onChange({ ...value, period: Number(period) })} />
    </div>
    <CatalogStatus query={region ? regional : discovery} />
    {selected && <p className="cloud-tencent-package">{selected.detail}</p>}
    {regional.data.sizes && value.size && (!selected || selected.disabled) && <p role="status">这个地区的同款套餐当前不可售。</p>}
    {region && <TencentQuote api={api} accountId={account.id} region={region} spec={value} />}
    {regionProfile && region && regions.length > 1 && <small className="cloud-region-reference">默认镜像按 {allRegions.find(option => option.id === region)?.label || region} 配置。</small>}
    {regionProfile && region && <>
      {regions.length > 1 && <details className="cloud-form-advanced">
        <summary>单独配置其他地区的镜像</summary>
        <Select label="地区" value={currentOverride} placeholder="选择地区" items={regions.slice(1).map(id => ({
          id, label: allRegions.find(option => option.id === id)?.label || id, detail: overrides[id]?.image ? '已单独配置' : '沿用首选镜像'
        }))} onChange={setOverrideRegion} />
        {currentOverride && <TencentBackupImage key={currentOverride} api={api} accountId={account.id} region={currentOverride}
          image={overrides[currentOverride]?.image || ''} inherited={value.image} spec={value}
          onChange={image => onOverride(currentOverride, image ? { image } : {})} />}
      </details>}
    </>}
    <details className="cloud-form-advanced">
      <summary>扣款上限和登录设置</summary>
      <div className="cloud-form-grid">
        <Input label="单台预付上限（USD）" type="number" min={0} step="0.01" value={value.priceLimit || ''} placeholder="留空使用规则预算"
          onChange={priceLimit => onChange({ ...value, priceLimit })} />
        <Input label="实例登录密码（可选）" type="password" autoComplete="new-password" minLength={12} maxLength={30} value={value.password}
          placeholder={value.passwordConfigured ? '已配置密码' : '开机后由面板设置'} onChange={password => onChange({ ...value, password, clearPassword: false })} />
        <Toggle label="自动生成登录密码" checked={value.autoPassword === true}
          onChange={autoPassword => onChange({ ...value, autoPassword, clearPassword: autoPassword })} />
        {value.passwordConfigured && <Toggle label="清除旧密码" checked={Boolean(value.clearPassword && !value.autoPassword)}
          onChange={clearPassword => onChange({ ...value, clearPassword, autoPassword: false })} />}
        <div className="cloud-field"><span>SSH 用户名</span><strong className="cloud-tencent-fixed-package">
          {regional.data.images?.find(item => item.id === value.image)?.username || '随系统镜像确定'}
        </strong></div>
      </div>
    </details>
  </>;
}

function TencentImageSelect({ region, query, bundleId, image, inherited, onChange }) {
  const bundle = query.data.sizes?.find(row => row.id === bundleId);
  const images = query.data.images?.map(row => {
    const incompatible = bundle && (row.disk > bundle.disk || row.memory > bundle.memory);
    return incompatible ? { ...row, disabled: true, detail: '高于所选套餐的磁盘或内存' } : row;
  });
  const selected = image || inherited;
  return <div className="cloud-size-field">
    <Select label="系统镜像" value={image} items={images} required={!inherited}
      none={inherited ? '沿用首选镜像' : undefined} placeholder="选择官方 Linux 镜像" onChange={onChange} />
    {selected && images && (!images.some(item => item.id === selected && !item.disabled)) && <small role="status">{region} 需要选择兼容的镜像</small>}
  </div>;
}

function TencentBackupImage({ api, accountId, region, image, inherited, spec, onChange }) {
  const query = useCatalog(api, accountId, { region });
  return <>
    <CatalogStatus query={query} />
    <TencentImageSelect region={region} query={query} bundleId={spec.size} image={image} inherited={inherited} onChange={onChange} />
    <TencentQuote api={api} accountId={accountId} region={region} spec={{ ...spec, image: image || inherited }} />
  </>;
}

function SpecFields({ account, api, value, regions, onRegions, onChange, regionProfile, family, repairAction, overrides = {}, onOverride }) {
  const meta = CLOUD_PROVIDERS[account.provider];
  const network = CLOUD_NETWORK[account.provider];
  const wantsIpv6 = Number(family) === 6 || value.ipv6 === true;
  const supportsRegionOfferings = ['linode', 'digitalocean', 'gcp'].includes(account.provider);
  const instanceType = supportsRegionOfferings ? value.size : '';
  const discovery = useCatalog(api, account.id);
  const offerings = useCatalog(api, account.id, { instanceType }, Boolean(instanceType));
  const [overrideRegion, setOverrideRegion] = useState('');
  const region = regionProfile && !cloudPrimaryRegionCount(regionProfile) ? '' : regions[0] || '';
  const allRegions = (offerings.data.regions || discovery.data.regions || []).map(option => {
    const overrideSize = overrides[option.id]?.size;
    return option.typeUnavailable && overrideSize && overrideSize !== instanceType
      ? { ...option, disabled: false, detail: overrideSize + ' 库存待核实' } : option;
  });
  const regionOptions = new Map(allRegions.map(option => [option.id, option]));
  const currentOverride = regions.slice(1).includes(overrideRegion) ? overrideRegion : '';
  return <>
    {regionProfile ? <RuleRegions profile={regionProfile} options={allRegions}
      disabled={offerings.pending || discovery.pending && !allRegions.length} allDisabled={Boolean(offerings.error || discovery.error)}
      onChange={onRegions} /> : <Select label={meta.region} value={region} items={allRegions} required
      disabled={Boolean(offerings.pending || !allRegions.length)}
      placeholder={discovery.pending ? '正在同步官方区域…' : '请选择官方区域'} onChange={next => onRegions([next])} />}
    <CatalogStatus query={instanceType ? offerings : discovery} />
    {regionProfile && region && regions.length > 1 && <small className="cloud-region-reference">默认机型和镜像按 {regionOptions.get(region)?.label || region} 配置。</small>}
    {region && <RegionSpec fields={value} onChange={onChange} account={account} region={region} api={api} wantsIpv6={wantsIpv6} />}
    {regionProfile && region && regions.length > 1 && ['aws', 'azure'].includes(account.provider) &&
      <p>{account.provider === 'aws' ? '其他区域需选当地 AMI。' : '其他区域需选当地 Azure 子网。'}</p>}
    {regionProfile && region && regions.length > 1 && <details className="cloud-form-advanced">
      <summary>单独配置其他区域</summary>
      <Select label="配置区域" value={currentOverride} onChange={setOverrideRegion} placeholder="选择要单独配置的区域"
        items={regions.slice(1).map(id => ({ id, label: regionOptions.get(id)?.label || id, detail: overrides[id] && Object.keys(overrides[id]).length ? '已单独配置' : '' }))} />
      {currentOverride && <RegionOverride key={currentOverride} account={account} api={api} region={currentOverride}
        fields={overrides[currentOverride] || {}} onChange={next => onOverride(currentOverride, next)} inherited={value} wantsIpv6={wantsIpv6} />}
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

function regionSelectionLabel(profile) {
  const count = cloudPrimaryRegionCount(profile);
  return profile.allPrimaryRegions ? '全部首选区域 · ' + count + ' 个' : count > 1 ? count + ' 个首选区域' : count ? profile.regions[0] : '';
}

function RuleRegions({ profile, options, disabled, allDisabled, onChange }) {
  const primaryCount = cloudPrimaryRegionCount(profile);
  const primary = profile.regions.slice(0, primaryCount);
  const backups = profile.regions.slice(primaryCount);
  const primarySet = new Set(primary);
  const changePrimary = (next, all = false) => {
    const selected = new Set(next);
    const fallback = all ? [] : backups.filter(id => !selected.has(id)).slice(0, MAX_CLOUD_RULE_REGIONS - next.length);
    onChange([...next, ...fallback], { primaryRegionCount: next.length, allPrimaryRegions: all });
  };
  return <div className="cloud-form-grid cloud-rule-region-groups">
    <RegionPicker label="首选区域" options={options} selected={primary} disabled={disabled}
      max={MAX_CLOUD_RULE_REGIONS} allDisabled={allDisabled} allPrimary={profile.allPrimaryRegions === true}
      onChange={changePrimary} onSelectAll={changePrimary} />
    {!profile.allPrimaryRegions && <RegionPicker label="备用区域"
      options={options.filter(option => !primarySet.has(option.id))} selected={backups}
      disabled={disabled || !primary.length} max={MAX_CLOUD_RULE_REGIONS - primary.length}
      onChange={next => onChange([...primary, ...next], { primaryRegionCount: primaryCount, allPrimaryRegions: false })} />}
  </div>;
}

function RegionPicker({ label, options, selected, disabled, max, onChange, onSelectAll, allDisabled, allPrimary }) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const disclosure = useRef(null);
  const chosen = new Set(selected);
  const optionIds = new Set(options.map(item => item.id));
  const available = new Set(options.filter(item => !item.disabled).map(item => item.id));
  const allSelected = allPrimary || !onSelectAll && available.size > 0 && selected.length === available.size && selected.every(id => available.has(id));
  const unavailableCount = disabled ? 0 : selected.filter(id => !available.has(id)).length;
  const keyword = query.trim().toLowerCase();
  const missing = selected.filter(id => !optionIds.has(id)).map(id => ({ id, disabled: true, detail: '官方目录暂未返回' }));
  const matches = [...options, ...missing].filter(item => [item.label, item.id].some(value => value?.toLowerCase().includes(keyword)));
  return <details ref={disclosure} className="cloud-backup-regions" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <strong>{label}</strong>
      <span className="cloud-backup-summary">
        <span className={selected.length ? 'selected' : undefined}>{allSelected ? `已全选 ${selected.length} 个` : selected.length ? `已选 ${selected.length} 个` : '选择区域'}</span>
        <ChevronDown size={15} aria-hidden="true" />
      </span>
    </summary>
    {expanded && <div className="cloud-backup-body">
      <div className="cloud-backup-toolbar">
        <label className="cloud-backup-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" aria-label={'搜索' + label} placeholder="搜索区域名称或代码" value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }} />
        </label>
        <button type="button" className="ghost" disabled={!allSelected && (disabled || allDisabled || !available.size || available.size > max)} onClick={() => {
          if (onSelectAll) onSelectAll(allSelected ? selected : [...new Set([...selected.filter(id => available.has(id)), ...available])], !allSelected);
          else onChange(allSelected ? [] : [...available]);
          disclosure.current.open = false;
          disclosure.current.querySelector('summary').focus({ preventScroll: true });
        }}>
          {allPrimary ? '改为手动选择' : allSelected ? '取消全选' : '全选可用区域'}
        </button>
      </div>
      <div className="cloud-backup-list" role="group" aria-label={'选择' + label}>
        {matches.map(option => <label key={option.id} className={'cloud-backup-option' + (option.disabled ? ' unavailable' : '')}>
          <input type="checkbox" checked={chosen.has(option.id)} disabled={disabled || !chosen.has(option.id) && (option.disabled || selected.length >= max)}
            onChange={event => onChange(event.target.checked ? [...selected, option.id] : selected.filter(id => id !== option.id))} />
          <span>
            <strong>{option.label || option.id}</strong>
            {(option.label && option.label !== option.id || option.detail) && <small>{[option.label !== option.id && option.label ? option.id : '', option.detail].filter(Boolean).join(' · ')}</small>}
          </span>
        </label>)}
        {!matches.length && <p className="cloud-backup-empty">{keyword ? '没有匹配的区域' : '暂无可选区域'}</p>}
      </div>
      {unavailableCount > 0 && <p role="status">已选区域中有 {unavailableCount} 个暂不可用，可取消选择。</p>}
    </div>}
  </details>;
}

function RegionOverride({ account, api, region, fields, onChange, inherited, wantsIpv6 }) {
  const [enabled, setEnabled] = useState(Object.keys(fields).length > 0 || ['aws', 'azure'].includes(account.provider));
  return <>
    <Toggle label="为这个区域选择独立的机型、镜像或网络" checked={enabled} onChange={value => { setEnabled(value); if (!value) onChange({}); }} />
    {enabled && <RegionSpec fields={fields} onChange={onChange} account={account} region={region} api={api} inherited={inherited} wantsIpv6={wantsIpv6} />}
  </>;
}

function RegionSpec({ account, api, region, fields, onChange, inherited, wantsIpv6, environmentOnly }) {
  const provider = account.provider;
  const info = useCatalog(api, account.id, { region });
  const { sizes, images, networks, firewalls, subnets, publishers, keys } = info.data;
  const priceText = price => [price?.monthly === undefined ? '' : `$${price.monthly.toFixed(2)} / 月`,
    price?.hourly === undefined ? '' : `$${price.hourly} / 小时`].filter(Boolean).join(' · ');
  const selectedSize = fields.size || inherited?.size;
  const selectedPrice = priceText(sizes?.find(item => item.id === selectedSize)?.price);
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
    <div className="cloud-form-grid cloud-region-spec">
      {!environmentOnly && <><div className="cloud-size-field">
        {field('机型', 'size', sizes?.map(item => ({ ...item, detail: [priceText(item.price), item.detail].filter(Boolean).join(' · ') })), true, provider === 'aws' ? { image: '' } : {})}
        {selectedPrice && <small>官方机型价 {selectedPrice}</small>}
        {sizes && selectedSize && !sizes.some(item => item.id === selectedSize) && <small role="status">当前区域没有此机型，请更换机型。</small>}
      </div>
      {provider === 'azure' ? <AzureImages account={account} api={api} region={region} value={fields.image || ''} inherited={inherited?.image}
        publishers={publishers} onChange={image => patch({ image })} /> :
        provider === 'aws' ? <AwsImages account={account} api={api} region={region} value={fields.image || ''} source={fields.imageSource} size={fields.size || inherited?.size}
          onChange={values => patch(values)} inherited={inherited?.image} /> : field('系统镜像', 'image', images, true)}
      </>}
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
