import { useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle, Plus, ScanSearch, Trash2 } from 'lucide-react';
import { startPolling } from '../shared/polling.js';
import { TELEGRAM_FEATURES, telegramScopes, telegramBotSelections } from '../shared/telegram-permissions.js';
import { WORKSPACE_SEARCH, filterWorkspaceRecords } from '../shared/workspace-search.js';
import { ORCHESTRATION_ORDERS, orderedRecords } from '../shared/orchestration-order.js';
import { supportsPoolHealthCheck, POOL_HEALTH_PROBE_VERSION } from '../shared/probe-capabilities.js';
import DynamicGuardWorkspace from './DynamicGuardWorkspace.jsx';
import GuardSortableList from './GuardSortableList.jsx';
import PoolExternalAccessDialog from './PoolExternalAccessDialog.jsx';
import DnsGuardBatchDialog from './DnsGuardBatchDialog.jsx';
import { copyName } from './copy-name.js';
import { copyNoteText as copyText } from './note-clipboard.js';

const PROVIDERS = {
  huawei: '华为云 DNS', aliyun: '阿里云 DNS', tencent: '腾讯云 DNSPod API', dnspod: 'DNSPod 独立 API', cloudflare: 'Cloudflare',
  godaddy: 'GoDaddy', porkbun: 'Porkbun', cloudns: 'ClouDNS', callback: '自定义 HTTPS 回调',
  aliyun_esa: '阿里云 ESA', baidu: '百度云', namecheap: 'Namecheap', namesilo: 'NameSilo', dynadot: 'Dynadot',
  dnsla: 'DNSLA', era: '时代互联 / Eranet', tndns: 'Tnethk', gcore: 'Gcore', edgeone: '腾讯 EdgeOne',
  ns1: 'IBM NS1 Connect', rainyun: '雨云', dynv6: 'Dynv6', vercel: 'Vercel DNS', spaceship: 'Spaceship'
};
const STATUS = { online: '在线', offline: '离线', pending: '待接入', revoked: '已吊销', healthy: '正常', unhealthy: '异常', down: '故障', observing: '观察中', unknown: '未检测', queued: '等待执行', checking: '检查中', waiting_probe: '等待探针', waiting_ip: '等待可用 IP', replaced: '已完成补位', degraded: '容量不足', error: '执行异常', waiting_for_ip: '等待备用 IP', recovered: '目标已恢复', pending_approval: '待确认', allocating: '分配 IP', automating: '执行任务', dns_updating: '更新 DNS', verifying: '验证中', stabilizing: '等待 DNS 生效', processing: '处理中', discarded: '检测不可用，已丢弃', consumed: '成功消耗', returned: '已退回原池', succeeded: '已完成', failed: '失败保留', rolled_back: '已回滚' };

const BULK_SECTIONS = { nodes: ['probes', '探针节点'], targets: ['probe-targets', '检查目标'],
  guards: ['dns-guards', 'DNS 守护'], policies: ['failover-policies', '切换策略'], bots: ['telegram-bots', 'Telegram 机器人'],
  assets: ['ip-assets', 'IP 资产'], pools: ['ip-pools', '备用池'], accounts: ['dns-accounts', '服务商账号'], bindings: ['dns-bindings', '解析绑定'] };
const listOrderKeys = Object.values(ORCHESTRATION_ORDERS).map(({ orderKey }) => orderKey);

const EMPTY = {
  probe: { name: '', region: '', carrier: '', maxConcurrency: 100, enabled: true, alertBotIds: [] },
  target: { name: '', address: '', allowPrivate: false, checkType: 'ping', port: 443, interval: 30, timeout: 5, checkRounds: 3, attemptsPerRound: 3, probeIds: [], policyId: '', enabled: true },
  guard: { name: '', accountId: '', domain: '', recordType: 'A', recordLine: '默认', ttl: 60, maxActiveIps: 50, poolFillMode: 'repair', poolTargetCount: 50, poolSelectionMode: 'ordered', poolRebalanceEnabled: false, poolRebalanceIntervalMinutes: 30, probeIds: [], poolIds: [], alertBotIds: [], checkType: 'ping', port: 443, interval: 30, timeout: 5, checkRounds: 3, attemptsPerRound: 3, maxParallel: 20, pruneStale: true, sourcesEnabled: true, sourcesFallbackOnly: false, sources: [], enabled: true },
  asset: { name: '', address: '', region: '', carrier: '', labels: '', health: 'unknown', enabled: true, note: '' },
  pool: { name: '', probeIds: [], assetIds: [], newAssetAddresses: '', allocationMode: 'one', allocationCount: 1, selectionMode: 'ordered', enabled: true, alertEnabled: false, alertThresholds: [5, 3, 1, 0], alertBotIds: [], note: '' },
  account: { name: '', provider: 'huawei', enabled: true, credentials: {} },
  binding: { name: '', accountId: '', domain: '', recordType: 'A', recordValues: [], recordLine: '默认', ttl: 60, updateMode: 'managed_replace', ddnsSources: [], backupIps: '', maxActiveIps: 50, pruneStale: true, healthEnabled: true, healthInterval: 30, maxParallel: 20, enabled: true },
  policy: { name: '', poolIds: [], automationTaskId: '', automationHosts: 'allocated', automationTimeout: 1800, dnsBindingIds: [], approvalMode: 'automatic', autoRollback: true, enabled: true, businessKey: '' }
  ,bot: { name: '', token: '', enabled: true, userIds: '', rolesText: '', automationTaskIds: [], automationTaskCatalog: [], menuScopeVersion: 2, menuScopes: [], menuScopeCatalog: [] }
};

export default function OrchestrationWorkspace({ tab, state, stateReady = true, orderChangeRef, displayOrders, onOrder, onOrderSaving: publishOrderSaving, dynamicGuardCache, search = '', onSearchChange, onSearchScopeChange, initialSection, onSectionChange, api: requestApi, onState: publishState, toast, Dialog, onHistoryCleanup, onOpenHistory, historyRevision, historyClearing }) {
  const [sectionsByTab, setSectionsByTab] = useState(() => {
    const link = typeof window !== 'undefined' ? new URLSearchParams(window.location.search).get('tgSection') : '';
    const linked = ({ probes: 'nodes', targets: 'targets', policies: 'policies', guards: 'guards', dynamic: 'dynamic', incidents: 'incidents', assets: 'assets', pools: 'pools', usage: 'usage', dns: 'bindings' })[link];
    return linked ? { [tab]: linked } : {};
  });
  const section = sectionsByTab[tab] || initialSection;
  const setSection = (next) => {
    setSectionsByTab(current => ({ ...current, [tab]: next }));
    onSectionChange?.(next);
  };
  const [editor, setEditor] = useState({ open: false, type: '', value: null });
  const [editorBusy, setEditorBusy] = useState(false);
  const editorSaving = useRef(false);
  const [dnsCopyConfirmation, setDnsCopyConfirmation] = useState(null);
  const probeDeletingRef = useRef(new Set());
  const [dnsDeletion, setDnsDeletion] = useState(null);
  const dnsDeletingRef = useRef(false);
  const [bulkDeletion, setBulkDeletion] = useState(null);
  const bulkDeletingRef = useRef(false);
  const bulkMutationVersion = useRef(0);
  const [install, setInstall] = useState(null);
  const [assetImport, setAssetImport] = useState({ open: false, addresses: '', region: '', carrier: '', labels: '' });
  const [incidentCleanup, setIncidentCleanup] = useState({ open: false, id: '', all: false, busy: false });
  const [assetDeletion, setAssetDeletion] = useState(null);
  const assetDeletingRef = useRef(false);
  const [poolCleanup, setPoolCleanup] = useState(null);
  const [poolExternalId, setPoolExternalId] = useState('');
  const poolCleaningRef = useRef(false);
  const [poolHealth, setPoolHealth] = useState(null);
  const poolHealthProbeIds = state.ipPools?.find(pool => pool.id === poolHealth?.id)?.probeIds || [];
  const poolHealthProbes = poolHealth ? orderedRecords(state, 'nodes').filter(probe => poolHealthProbeIds.includes(probe.id)) : [];
  const poolHealthBusy = useRef(false);
  const [poolStopping, setPoolStopping] = useState([]);
  const poolStoppingRef = useRef(new Set());
  const [guardView, setGuardView] = useState(null);
  const [ipLookupOpen, setIpLookupOpen] = useState(false);
  const [guardBatchOpen, setGuardBatchOpen] = useState(null);
  const [guardRemote, setGuardRemote] = useState({ open: false, guardId: '', name: '', recordType: 'A', values: '', expectedValues: [], busy: false, saving: false, ready: false, error: '' });
  const guardRemoteRequest = useRef(0);
  const guardSyncingRef = useRef(new Set());
  const [guardSyncingIds, setGuardSyncingIds] = useState([]);
  const guardSourcesTogglingRef = useRef(new Set());
  const [guardSourcesTogglingIds, setGuardSourcesTogglingIds] = useState([]);
  const localOrderChange = useRef({ version: 0, saving: false });
  const orderChange = orderChangeRef || localOrderChange;
  const staleOrderStates = useRef(new WeakSet());
  const api = useMemo(() => async (...args) => {
    const version = orderChange.current.version;
    const data = await requestApi(...args);
    if (data?.state && (orderChange.current.saving || version !== orderChange.current.version)) {
      staleOrderStates.current.add(data.state);
    }
    return data;
  }, [requestApi, orderChange]);
  const onState = useMemo(() => next => {
    // A remote read or edit can return a snapshot taken before the latest move.
    if (next && typeof next === 'object' && staleOrderStates.current.has(next)) {
      publishState(current => ({ ...next, ...Object.fromEntries(listOrderKeys.map(key => [key, current[key]])) }));
    } else publishState(next);
  }, [publishState]);
  const onOrderSaving = publishOrderSaving || ((saving) => {
    if (saving && orderChange.current.saving) return false;
    orderChange.current = { version: orderChange.current.version + 1, saving };
    return true;
  });
  const sections = tab === 'probes'
    ? [['nodes', '探针节点'], ['targets', '检查目标'], ['guards', 'DNS 守护'], ['dynamic', '动态 IP 守护'], ['policies', '切换策略'], ['incidents', '故障事件']]
    : tab === 'pools'
      ? [['assets', 'IP 资产'], ['pools', '备用池'], ['usage', '使用记录']]
      : tab === 'telegram'
        ? [['bots', '机器人配置']]
        : [['accounts', '服务商账号'], ['bindings', '解析绑定'], ['changes', '变更记录']];
  const active = sections.some(([key]) => key === section) ? section : sections[0][0];
  useEffect(() => { onSearchScopeChange?.({ tab, section: active }); }, [tab, active, onSearchScopeChange]);
  const newestAssets = useMemo(() => active === 'assets' ? sortAssetsNewestFirst(state.ipAssets || []) : [], [active, state.ipAssets]);
  const visibleRecords = useMemo(() => ['dynamic', 'usage'].includes(active) ? [] : filterWorkspaceRecords(active, active === 'assets' ? newestAssets : state[WORKSPACE_SEARCH[active]?.key] || [], search, state, PROVIDERS), [active, state, search, newestAssets]);
  const guardCheckActive = tab === 'probes' && Boolean(state.orchestrationSummary
    ? state.orchestrationSummary.checkingGuards : state.dnsGuards?.some((guard) => Boolean(guard.cycle)));
  const poolCheckActive = tab === 'pools' && state.ipPools?.some(pool => pool.healthCheck?.status === 'running');

  useEffect(() => {
    if (!stateReady || historyClearing || active === 'dynamic') return;
    const stop = startPolling(async (signal) => {
      if (bulkDeletingRef.current || assetDeletingRef.current || poolCleaningRef.current || poolHealthBusy.current || poolStoppingRef.current.size) return;
      const mutationVersion = bulkMutationVersion.current;
      const orderVersion = orderChange.current.version;
      const data = await api(`/api/orchestration/status/${active}`, { signal });
      if (signal?.aborted || bulkDeletingRef.current || mutationVersion !== bulkMutationVersion.current) return;
      if (orderChange.current.saving || orderVersion !== orderChange.current.version) {
        for (const key of listOrderKeys) delete data[key];
      }
      onOrder?.(data);
      onState((current) => ({ ...current, ...data }));
    }, guardCheckActive || poolCheckActive ? 5000 : 10000);
    return stop;
  }, [api, onState, onOrder, stateReady, active, guardCheckActive, poolCheckActive, historyRevision, historyClearing]);

  useEffect(() => {
    if (!stateReady || !Array.isArray(state.probes)) return;
    const ids = new Set(state.probes.map(probe => probe.id));
    setEditor(current => current.open && ['target', 'guard', 'pool'].includes(current.type)
      && current.value.probeIds?.some(id => !ids.has(id))
      ? { ...current, value: { ...current.value, probeIds: current.value.probeIds.filter(id => ids.has(id)) } } : current);
    setPoolHealth(current => current?.probeIds.some(id => !ids.has(id))
      ? { ...current, probeIds: current.probeIds.filter(id => ids.has(id)) } : current);
  }, [state.probes, stateReady]);

  const openCreate = (type) => { setEditorBusy(false); setEditor({ open: true, type, value: type === 'bot' ? { ...structuredClone(EMPTY.bot), ...telegramBotSelections(EMPTY.bot, state.automationTasks) } : structuredClone(EMPTY[type]) }); };
  const openEdit = (type, value) => { setEditorBusy(false); setEditor({ open: true, type, value: normalizeDraft(type, value) }); };
  const telegramLinkOpened = useRef(false);
  useEffect(() => {
    if (telegramLinkOpened.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const id = params.get('tgItem');
    const config = { guards: ['guard', 'dnsGuards'], probes: ['probe', 'probes'], targets: ['target', 'probeTargets'], policies: ['policy', 'failoverPolicies'], pools: ['pool', 'ipPools'], dns: ['binding', 'dnsBindings'] }[params.get('tgSection')];
    if (!id || !config) return;
    const item = state[config[1]]?.find((entry) => entry.id === id);
    if (!item) return;
    telegramLinkOpened.current = true;
    openEdit(config[0], item);
  }, [state]);
  const duplicateRecord = async (type, source) => {
    setEditorBusy(false);
    const next = { ...normalizeDraft(type, source), id: '', name: copyName(source.name, 200), createdAt: '', updatedAt: '' };
    if (type === 'target') Object.assign(next, { health: 'unknown', observations: {}, lastCheckAt: '', checkNowAt: '' });
    if (type === 'guard') Object.assign(next, { status: 'queued', message: '', currentValues: [], ownedValues: [], sourceOwnedValues: [], sourceState: {}, cycle: null, lastCheckAt: '', nextCheckAt: '', lastError: '', providerRecordIds: [] });
    if (type === 'binding') {
      const addressRecord = ['A', 'AAAA'].includes(next.recordType);
      if (addressRecord && !next.backupIps?.length && !next.ddnsSources?.length) {
        next.backupIps = [...(source.currentValues?.length ? source.currentValues : source.managedValues || [])];
      } else if (!addressRecord && !next.recordValues?.length) {
        next.recordValues = [...(source.currentValues || [])];
      }
      Object.assign(next, { zoneId: '', recordName: '', providerRecordId: '', providerRecordIds: [], currentValues: [], managedValues: [], lastSyncAt: '', lastSyncError: '' });
    }
    if (type === 'account') Object.assign(next, { credentials: {}, configured: false, status: 'untested', lastTestAt: '', lastError: '' });
    const credentialSource = type === 'account' && source.configured ? source.id : '';
    setEditor({ open: true, type, value: next, copied: true, credentialSource });
    if (credentialSource) await loadCopyCredentials(credentialSource);
  };
  const loadCopyCredentials = async (id) => {
    const request = Symbol();
    setEditor(current => ({ ...current, credentialRequest: request, credentialError: '' }));
    try {
      const data = await api(`/api/dns-accounts/${encodeURIComponent(id)}/credentials`, { timeoutMs: 15000 });
      setEditor(current => current.credentialRequest === request
        ? { ...current, credentialRequest: null, value: { ...current.value, credentials: { ...data.credentials, ...current.value.credentials }, configured: true } }
        : current);
    } catch (error) {
      setEditor(current => current.credentialRequest === request
        ? { ...current, credentialRequest: null, credentialError: error.message }
        : current);
    }
  };
  const patchEditor = (patch) => setEditor(current => {
    const value = { ...current.value, ...patch };
    if (patch.provider && patch.provider !== current.value.provider) {
      return { ...current, value, credentialRequest: null, credentialSource: '', credentialError: '' };
    }
    return { ...current, value };
  });
  const checkTargetNow = async (id) => {
    try {
      const data = await api(`/api/probe-targets/${id}/check-now`, { method: 'POST' });
      onState(data.state);
      toast('已请求立即检查');
    } catch (error) { toast(error.message); }
  };
  const checkGuardNow = async (id) => {
    try {
      const data = await api(`/api/dns-guards/${id}/check-now`, { method: 'POST' });
      onState(data.state);
      toast('已请求立即检查并修复');
    } catch (error) { toast(error.message); }
  };
  const toggleGuardSources = async guard => {
    if (guardSourcesTogglingRef.current.has(guard.id)) return;
    const enabled = guard.sourcesEnabled === false;
    guardSourcesTogglingRef.current.add(guard.id);
    setGuardSourcesTogglingIds([...guardSourcesTogglingRef.current]);
    bulkMutationVersion.current++;
    try {
      const data = await api(`/api/dns-guards/${encodeURIComponent(guard.id)}/sources-enabled`, {
        method: 'PUT', body: JSON.stringify({ enabled })
      });
      onState(current => ({ ...current, dnsGuards: (current.dnsGuards || []).map(item => item.id === guard.id ? data.guard : item) }));
      setEditor(current => current.open && current.type === 'guard' && current.value.id === guard.id
        ? { ...current, value: { ...current.value, sourcesEnabled: data.guard.sourcesEnabled } } : current);
      toast(enabled ? '域名来源已启用' : '域名来源已禁用，现有健康解析保留');
    } catch (error) { toast(error.message); }
    finally {
      bulkMutationVersion.current++;
      guardSourcesTogglingRef.current.delete(guard.id);
      setGuardSourcesTogglingIds([...guardSourcesTogglingRef.current]);
    }
  };
  const syncGuardRemote = async (id, notify = true) => {
    if (guardSyncingRef.current.has(id)) throw new Error('正在读取这条远程记录，请稍候');
    guardSyncingRef.current.add(id);
    setGuardSyncingIds([...guardSyncingRef.current]);
    try {
      const data = await api(`/api/dns-guards/${id}/sync`, { method: 'POST' });
      onState(data.state);
      if (notify) toast(`已读取远程 ${data.values?.length || 0} 个 IP`);
      return data;
    } finally {
      guardSyncingRef.current.delete(id);
      setGuardSyncingIds([...guardSyncingRef.current]);
    }
  };
  const closeGuardRemote = () => {
    guardRemoteRequest.current += 1;
    setGuardRemote({ open: false, guardId: '', name: '', recordType: 'A', values: '', expectedValues: [], busy: false, saving: false, ready: false, error: '' });
  };
  const openGuardRemote = (guard) => {
    guardRemoteRequest.current += 1;
    const latestGuard = state.dnsGuards?.find((item) => item.id === guard.id) || guard;
    const cachedValues = latestGuard.currentValues || [];
    setGuardRemote({
      open: true, guardId: latestGuard.id, name: latestGuard.name, recordType: latestGuard.recordType,
      values: cachedValues.join('\n'), expectedValues: cachedValues, busy: false, saving: false, ready: true, error: ''
    });
  };
  const refreshGuardRemote = async () => {
    if (!guardRemote.guardId || guardRemote.busy) return;
    const requestId = guardRemoteRequest.current + 1;
    guardRemoteRequest.current = requestId;
    setGuardRemote((current) => ({ ...current, busy: true, error: '' }));
    try {
      const data = await syncGuardRemote(guardRemote.guardId, false);
      if (guardRemoteRequest.current !== requestId) return;
      setGuardRemote((current) => ({ ...current, values: (data.values || []).join('\n'), expectedValues: data.values || [], busy: false, ready: true, error: '' }));
      toast(`已重新读取远程 ${data.values?.length || 0} 个 IP`);
    } catch (error) {
      if (guardRemoteRequest.current !== requestId) return;
      setGuardRemote((current) => ({ ...current, busy: false, error: error.message }));
      toast(error.message);
    }
  };
  const saveGuardRemote = async () => {
    if (!guardRemote.guardId || guardRemote.busy || !guardRemote.ready) return;
    const values = [...new Set(String(guardRemote.values || '').split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean))];
    guardRemoteRequest.current += 1;
    setGuardRemote((current) => ({ ...current, busy: true, saving: true, error: '' }));
    try {
      const data = await api(`/api/dns-guards/${guardRemote.guardId}/remote-values`, { method: 'PUT', body: JSON.stringify({ values, expectedValues: guardRemote.expectedValues }) });
      onState(data.state);
      closeGuardRemote();
      toast(data.verificationPending
        ? '写入请求已提交，后台正在重新读取远程 IP 确认结果'
        : `已写入远程 ${data.values?.length || 0} 个 IP，等待检查并修复`);
    } catch (error) {
      const stale = error.message.includes('远程 IP 已发生变化');
      setGuardRemote((current) => ({ ...current, busy: false, saving: false, ready: !stale, error: error.message }));
      toast(error.message);
    }
  };
  const closeEditor = () => {
    setDnsCopyConfirmation(null);
    setEditor({ open: false, type: '', value: null });
  };
  const deleteProbe = async (probe) => {
    if (probeDeletingRef.current.has(probe.id)) return;
    probeDeletingRef.current.add(probe.id);
    setEditorBusy(true);
    try {
      const data = await api(`/api/orchestration/probes/${encodeURIComponent(probe.id)}`, { method: 'DELETE' });
      onState(data.state);
      setEditor(current => current.type === 'probe' && current.value?.id === probe.id ? { open: false, type: '', value: null } : current);
      toast('探针已删除，已取消所有关联选择');
    } catch (error) { toast(error.message); }
    finally { probeDeletingRef.current.delete(probe.id); setEditorBusy(false); }
  };
  const save = async (confirmedValue = null) => {
    if (editorBusy || editorSaving.current || editor.credentialRequest || editor.credentialError || (!confirmedValue && dnsCopyConfirmation)) return;
    if (editor.type === 'pool' && !validPoolProbes(editor.value, state.probes)) { toast('请选择 1–20 个有效探针，并确认其支持池内 IP 的 IPv4 / IPv6 网络'); return; }
    editorSaving.current = true;
    setEditorBusy(true);
    let value;
    try {
      const resource = resourceFor(editor.type);
      value = confirmedValue || serializeDraft(editor.type, editor.type === 'bot' ? { ...editor.value, ...telegramBotSelections(editor.value, state.automationTasks) } : editor.value);
      if (editor.copied && (editor.type === 'binding' || editor.type === 'guard')) value.copy = true;
      const data = await api(`/api/orchestration/${resource}${value.id ? `/${value.id}` : ''}`, { method: value.id ? 'PUT' : 'POST', body: JSON.stringify(value) });
      onState(data.state);
      closeEditor();
      toast(editor.type === 'pool' && data.ignoredAssetCount ? `已保存，已跳过 ${data.ignoredAssetCount} 个已消耗或删除的旧 IP 关联` : editor.type === 'binding' ? '已保存并写入远端' : editor.type === 'guard' ? '守护规则已保存，等待检查并修复' : '已保存');
    } catch (error) {
      if (value && error.code === 'dns_copy_conflict') setDnsCopyConfirmation({ message: error.message, value });
      else toast(error.message);
    } finally { editorSaving.current = false; setEditorBusy(false); }
  };
  const remove = async () => {
    if (editorBusy) return;
    if (editor.type === 'probe') return deleteProbe(editor.value);
    if (editor.type === 'asset') { setAssetDeletion({ id: editor.value.id, address: editor.value.address, busy: false }); return; }
    if (['guard', 'account', 'binding'].includes(editor.type)) {
      setDnsDeletion({ type: editor.type, id: editor.value.id, name: editor.value.name || editor.value.domain, domain: editor.value.domain || '', busy: false });
      return;
    }
    setEditorBusy(true);
    try {
      const data = await api(`/api/orchestration/${resourceFor(editor.type)}/${editor.value.id}`, { method: 'DELETE' });
      onState(data.state);
      closeEditor();
      toast('已删除');
    } catch (error) { toast(error.message); }
    finally { setEditorBusy(false); }
  };
  const requestBulkDelete = () => {
    if (bulkDeletingRef.current || !stateReady) return;
    const [resource, label] = BULK_SECTIONS[active];
    const ids = (state[WORKSPACE_SEARCH[active].key] || []).map(item => item.id);
    if (ids.length) setBulkDeletion({ resource, label, ids, busy: false });
  };
  const confirmBulkDelete = async () => {
    if (!bulkDeletion || bulkDeletingRef.current) return;
    const target = bulkDeletion;
    bulkDeletingRef.current = true;
    bulkMutationVersion.current++;
    setBulkDeletion(current => ({ ...current, busy: true }));
    try {
      const data = await api(`/api/orchestration/${target.resource}/delete-all`, { method: 'POST', body: JSON.stringify({ confirm: 'delete-records', ids: target.ids }) });
      onState(data.state);
      const deleted = new Set(data.deletedIds);
      setEditor(current => deleted.has(current.value?.id) ? { open: false, type: '', value: null } : current);
      toast(`已删除 ${data.deletedCount} 项${data.skippedCount ? `，保留 ${data.skippedCount} 项` : ''}`);
      setBulkDeletion(data.skippedCount ? { ...target, busy: false, result: data } : null);
    } catch (error) { setBulkDeletion(current => current ? { ...current, busy: false } : null); toast(error.message); }
    finally { bulkDeletingRef.current = false; bulkMutationVersion.current++; }
  };
  const closeDnsDeletion = () => { if (!dnsDeletingRef.current) setDnsDeletion(null); };
  const confirmDnsDeletion = async () => {
    if (!dnsDeletion || dnsDeletingRef.current) return;
    const target = dnsDeletion;
    dnsDeletingRef.current = true;
    setEditorBusy(true);
    setDnsDeletion(current => ({ ...current, busy: true }));
    try {
      const data = await api(`/api/orchestration/${resourceFor(target.type)}/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      onState(data.state);
      setEditor(current => current.type === target.type && current.value?.id === target.id
        ? { open: false, type: '', value: null } : current);
      setDnsDeletion(null);
      toast('已删除');
    } catch (error) {
      setDnsDeletion(current => current ? { ...current, busy: false } : null);
      toast(error.message);
    } finally { dnsDeletingRef.current = false; setEditorBusy(false); }
  };
  const closeAssetDeletion = () => { if (!assetDeletingRef.current) setAssetDeletion(null); };
  const confirmAssetDeletion = async () => {
    if (!assetDeletion || assetDeletingRef.current) return;
    assetDeletingRef.current = true;
    bulkMutationVersion.current++;
    setAssetDeletion((current) => ({ ...current, busy: true }));
    try {
      const data = await api(`/api/orchestration/ip-assets/${encodeURIComponent(assetDeletion.id)}`, { method: 'DELETE' });
      onState(data.state);
      setEditor((current) => current.type === 'asset' && current.value?.id === assetDeletion.id
        ? { open: false, type: '', value: null } : current);
      setAssetDeletion(null);
      toast('IP 资产已删除，并已从所有关联备用池移除');
    } catch (error) {
      setAssetDeletion((current) => current ? { ...current, busy: false } : null);
      toast(error.message);
    } finally { assetDeletingRef.current = false; }
  };
  const requestPoolCleanup = (pool) => {
    if (editorBusy || poolCleaningRef.current) return;
    const saved = state.ipPools?.find((item) => item.id === pool.id);
    if (!saved) { toast('请先保存备用池'); return; }
    setPoolCleanup({ id: saved.id, name: saved.name, assetIds: [...new Set(saved.assetIds || [])], busy: false });
  };
  const closePoolCleanup = () => { if (!poolCleaningRef.current) setPoolCleanup(null); };
  const confirmPoolCleanup = async () => {
    if (!poolCleanup || poolCleaningRef.current) return;
    poolCleaningRef.current = true;
    bulkMutationVersion.current++;
    setPoolCleanup((current) => ({ ...current, busy: true }));
    try {
      const data = await api(`/api/ip-pools/${encodeURIComponent(poolCleanup.id)}/delete-unused`, {
        method: 'POST', body: JSON.stringify({ confirm: 'delete-unused-pool-assets', assetIds: poolCleanup.assetIds })
      });
      onState(data.state);
      const remaining = new Set((data.state.ipAssets || []).map((item) => item.id));
      setEditor((current) => current.open && current.type === 'pool'
        ? { ...current, value: { ...current.value, assetIds: (current.value.assetIds || []).filter((id) => remaining.has(id)) } } : current);
      setPoolCleanup(null);
      toast(`已删除 ${data.deletedCount} 个，跳过 ${data.skippedCount} 个（占用 ${data.occupiedCount} 个，已移出或不存在 ${data.changedCount} 个），本池剩余 ${data.remainingCount} 个`);
    } catch (error) {
      setPoolCleanup((current) => current ? { ...current, busy: false } : null);
      toast(error.message);
    } finally { poolCleaningRef.current = false; }
  };
  const requestPoolHealth = (pool) => {
    if (poolHealthBusy.current || editorBusy) return;
    const saved = state.ipPools?.find(item => item.id === pool.id);
    if (!saved) { toast('请先保存备用池'); return; }
    if (saved.healthCheck?.status === 'running') { toast('本池正在检测'); return; }
    if (!validPoolProbes(saved, state.probes)) { toast('请先编辑备用池，绑定支持池内 IPv4 / IPv6 网络的探针'); return; }
    const previous = saved.healthCheck || {};
    const probeIds = previous.probeIds?.filter(id => saved.probeIds.includes(id)) || [];
    const assets = new Set((state.ipAssets || []).map(asset => asset.id));
    const assetIds = [...new Set(saved.assetIds || [])].filter(id => assets.has(id));
    if (!assetIds.length) { toast('本池没有可检测的 IP'); return; }
    setPoolHealth({ id: saved.id, name: saved.name, assetIds,
      probeIds: probeIds.length ? probeIds : [...saved.probeIds],
      checkType: previous.checkType || 'ping', port: previous.port || 443, timeout: previous.timeout || 5,
      checkRounds: previous.checkRounds || 3, attemptsPerRound: previous.attemptsPerRound || 3,
      maxParallel: previous.maxParallel || 50, busy: false, error: '' });
  };
  const closePoolHealth = () => { if (!poolHealthBusy.current) setPoolHealth(null); };
  const confirmPoolHealth = async () => {
    if (!poolHealth || poolHealthBusy.current) return;
    if (!validPoolHealthSettings(poolHealth, poolHealthProbes)) return;
    poolHealthBusy.current = true;
    bulkMutationVersion.current++;
    setPoolHealth(current => ({ ...current, busy: true, error: '' }));
    try {
      const members = new Set(state.ipPools?.find(item => item.id === poolHealth.id)?.assetIds || []);
      const assets = new Set((state.ipAssets || []).map(asset => asset.id));
      const assetIds = poolHealth.assetIds.filter(id => members.has(id) && assets.has(id));
      if (!assetIds.length) throw new Error('本池已没有本次可检测的 IP，请关闭后重新选择');
      const data = await api(`/api/ip-pools/${encodeURIComponent(poolHealth.id)}/health-check`, {
        method: 'POST', body: JSON.stringify({ ...poolHealth, assetIds, confirm: 'check-and-delete-unreachable' })
      });
      onState(data.state);
      setPoolHealth(null);
      toast('已开始后台检测，仅删除确认不通的空闲 IP');
    } catch (error) { setPoolHealth(current => current ? { ...current, busy: false, error: error.message } : null); }
    finally { poolHealthBusy.current = false; }
  };
  const stopPoolHealth = async (pool) => {
    if (poolStoppingRef.current.has(pool.id)) return;
    poolStoppingRef.current.add(pool.id);
    bulkMutationVersion.current++;
    setPoolStopping([...poolStoppingRef.current]);
    try {
      const data = await api(`/api/ip-pools/${encodeURIComponent(pool.id)}/health-check/stop`, {
        method: 'POST', body: JSON.stringify({ jobId: pool.healthCheck.id })
      });
      onState(data.state);
      toast('已停止检测，未确认的 IP 已保留');
    } catch (error) { toast(error.message); }
    finally { poolStoppingRef.current.delete(pool.id); setPoolStopping([...poolStoppingRef.current]); }
  };
  const openProbeInstall = async (id) => {
    try {
      const data = await api(`/api/probes/${id}/install-command`);
      setInstall(data);
    } catch (error) { toast(error.message); }
  };
  const rotateProbe = async (id) => {
    try {
      const data = await api(`/api/probes/${id}/rotate-token`, { method: 'POST' });
      onState(data.state);
      setInstall(data);
    } catch (error) { toast(error.message); }
  };
  const executeIncident = async (id) => {
    try {
      const data = await api(`/api/incidents/${id}/execute`, { method: 'POST' });
      onState(data.state);
      toast('故障编排已启动');
    } catch (error) { toast(error.message); }
  };
  const rollbackIncident = async (id) => {
    try {
      const data = await api(`/api/incidents/${id}/rollback`, { method: 'POST' });
      onState(data.state);
      toast('已执行回滚');
    } catch (error) { toast(error.message); }
  };
  const confirmIncidentCleanup = async () => {
    setIncidentCleanup((current) => ({ ...current, busy: true }));
    try {
      const data = await api(incidentCleanup.all ? '/api/incidents' : `/api/incidents/${incidentCleanup.id}`, { method: 'DELETE' });
      onState(data.state);
      setIncidentCleanup({ open: false, id: '', all: false, busy: false });
      toast(incidentCleanup.all ? `已清理 ${data.removed} 条，保留 ${data.kept} 条执行中事件` : '故障事件已删除');
    } catch (error) {
      setIncidentCleanup((current) => ({ ...current, busy: false }));
      toast(error.message);
    }
  };
  const importAssets = async () => {
    try {
      const data = await api('/api/ip-assets/batch', { method: 'POST', body: JSON.stringify(assetImport) });
      onState(data.state);
      setAssetImport({ open: false, addresses: '', region: '', carrier: '', labels: '' });
      toast(`已导入 ${data.created} 个 IP，复用 ${data.reused} 个`);
    } catch (error) { toast(error.message); }
  };

  return (
    <section className="ops-workspace">
      <header className="surface ops-header">
        <div><span className="ops-eyebrow">{tab === 'probes' ? '可用性与故障编排' : tab === 'pools' ? '一次性备用地址' : tab === 'telegram' ? '统一通知与远程操作' : '多云 DNS 控制平面'}</span><strong>{tab === 'probes' ? '探针管理' : tab === 'pools' ? '备用 IP 池' : tab === 'telegram' ? 'Telegram' : '解析管理'}</strong></div>
        <div className="ops-health"><i /><span>{summary(tab, state)}</span></div>
      </header>
      <div className="ops-tabs" role="tablist">{sections.map(([key, label]) => <button key={key} className={active === key ? 'active' : ''} onClick={() => setSection(key)}>{label}<em>{countFor(key, state)}</em></button>)}</div>
      <div className="surface ops-content">
        {active === 'dynamic' ? <DynamicGuardWorkspace initialState={stateReady ? state : null} cache={dynamicGuardCache} displayOrders={displayOrders} onOrder={onOrder} onOrderSaving={onOrderSaving} search={search} onState={onState} api={api} toast={toast} Dialog={Dialog} onOpenHistory={onOpenHistory} /> : renderSection(active, { state, stateReady, requestBulkDelete, bulkDeleting: Boolean(bulkDeletion?.busy), search, onOrder, onOrderSaving, onSearchChange, visibleRecords, onHistoryCleanup, onOpenHistory, historyClearing, guardSyncingIds, guardSourcesTogglingIds, toggleGuardSources, editorBusy, deleteProbe, openCreate, openEdit, duplicateRecord, checkTargetNow, checkGuardNow, syncGuardRemote, openGuardRemote, openGuardView: setGuardView, openGuardBatch: () => setGuardBatchOpen(true), openIpLookup: () => setIpLookupOpen(true), openProbeInstall, rotateProbe, executeIncident, rollbackIncident, requestPoolCleanup, openPoolExternal: setPoolExternalId, requestPoolHealth, stopPoolHealth, poolStopping, requestAssetDelete: (item) => setAssetDeletion({ id: item.id, address: item.address, busy: false }), requestIncidentDelete: (id) => setIncidentCleanup({ open: true, id, all: false, busy: false }), requestIncidentClear: () => onHistoryCleanup('incidents'), openAssetImport: () => setAssetImport((current) => ({ ...current, open: true })), api, onState, toast })}
      </div>

      {guardBatchOpen !== null ? <DnsGuardBatchDialog open={guardBatchOpen} state={state} api={api} toast={toast} Dialog={Dialog} initialQuery={search} onClose={() => setGuardBatchOpen(false)} onFinished={async () => {
        bulkMutationVersion.current++;
        try {
          const data = await api('/api/orchestration/status/guards');
          for (const key of listOrderKeys) delete data[key];
          onState(current => ({ ...current, ...data }));
        } catch (error) { toast(error.message); }
      }} /> : null}
      {editor.open ? <Dialog title={`${editor.value.id ? '编辑' : '新增'}${typeLabel(editor.type)}`} className="ops-editor-dialog" wide={editor.type !== 'target' && editor.type !== 'policy' && editor.type !== 'guard'} xwide={editor.type === 'target' || editor.type === 'policy' || editor.type === 'guard'} onClose={() => !editorBusy && closeEditor()} footer={<><div>{editor.value.id ? <button className="danger-text" disabled={editorBusy} onClick={remove}>删除</button> : null}</div><div className="dialog-actions"><button className="ghost" disabled={editorBusy} onClick={closeEditor}>取消</button><button className="primary" disabled={editorBusy || Boolean(editor.credentialRequest || editor.credentialError) || (editor.type === 'pool' && !validPoolProbes(editor.value, state.probes))} onClick={() => save()}>{editor.credentialRequest ? '读取凭证中...' : editorBusy ? (editor.type === 'binding' ? '写入远端中...' : '保存中...') : editor.type === 'guard' ? '保存规则' : '保存'}</button></div></>}>{editor.credentialError ? <p className="auth-error" role="alert">原账号凭证读取失败。{editor.credentialError} <button className="ghost" onClick={() => loadCopyCredentials(editor.credentialSource)}>重新读取</button></p> : null}
        {renderEditor(editor.type, editor.value, patchEditor, state, api, toast, requestPoolCleanup)}
      </Dialog> : null}
      {dnsCopyConfirmation && editor.open ? <Dialog title="确认保存 DNS 副本" onClose={() => !editorBusy && setDnsCopyConfirmation(null)}
        footer={<div className="dialog-actions">
          <button className="ghost" disabled={editorBusy} onClick={() => setDnsCopyConfirmation(null)}>返回编辑</button>
          <button className="primary" disabled={editorBusy} onClick={() => save({ ...dnsCopyConfirmation.value, confirmSharedDns: true })}>{editorBusy ? '保存中...' : '确认保存副本'}</button>
        </div>}>
        <p className="confirm-copy">{dnsCopyConfirmation.message}</p>
      </Dialog> : null}
      {guardView ? <GuardDetails guard={state.dnsGuards?.find((item) => item.id === guardView.id) || guardView} runs={(state.dnsGuardRuns || []).filter((item) => item.guardId === guardView.id)} Dialog={Dialog} onClose={() => setGuardView(null)} onCheck={() => { checkGuardNow(guardView.id); setGuardView(null); }} onManage={() => { openGuardRemote(guardView); setGuardView(null); }} /> : null}
      {ipLookupOpen ? <IpUsageLookup Dialog={Dialog} api={api} toast={toast} onClose={() => setIpLookupOpen(false)} /> : null}
      {guardRemote.open ? <Dialog title={`管理远程 IP · ${guardRemote.name}`} className="ops-editor-dialog" wide onClose={() => !guardRemote.saving && closeGuardRemote()} footer={<><button className="ghost" disabled={guardRemote.busy} onClick={refreshGuardRemote}>{guardRemote.busy && !guardRemote.saving ? '读取中...' : '重新读取远程'}</button><div className="dialog-actions"><button className="ghost" disabled={guardRemote.saving} onClick={closeGuardRemote}>取消</button><button className="primary" disabled={guardRemote.busy || !guardRemote.ready} onClick={saveGuardRemote}>{guardRemote.saving ? '写入中...' : '写入远程'}</button></div></>}><div className="guard-remote-editor"><div className="confirm-copy">{guardRemote.busy && !guardRemote.saving ? '正在读取服务商记录...' : guardRemote.ready ? (guardRemote.expectedValues.length ? `当前快照包含 ${guardRemote.expectedValues.length} 个 ${guardRemote.recordType} 地址。` : `当前没有活动 ${guardRemote.recordType} 地址，可直接填写。`) : '远程快照已变化，请重新读取。'}</div>{guardRemote.error ? <div className="guard-error">{guardRemote.error}</div> : null}<Field label={`${guardRemote.recordType} 地址（每行一个）`} full><textarea rows="14" readOnly={!guardRemote.ready || guardRemote.busy} value={guardRemote.values} onChange={(event) => setGuardRemote((current) => ({ ...current, values: event.target.value }))} placeholder={guardRemote.recordType === 'AAAA' ? '2001:db8::1' : '1.1.1.1'} /></Field></div></Dialog> : null}
      {poolExternalId && state.ipPools?.some(pool => pool.id === poolExternalId) ? <PoolExternalAccessDialog key={poolExternalId} pool={state.ipPools.find(pool => pool.id === poolExternalId)} api={api} toast={toast} Dialog={Dialog} onClose={() => setPoolExternalId('')} onChange={access => onState(current => ({ ...current, ipPools: (current.ipPools || []).map(pool => pool.id === poolExternalId ? { ...pool, ...access } : pool) }))} /> : null}
      {install ? <Dialog title="探针安装 / 升级" onClose={() => setInstall(null)} footer={<><span /><button className="primary" onClick={() => setInstall(null)}>完成</button></>}><div className="ops-install"><CommandBlock label="安装 / 升级命令" value={install.installCommand} toast={toast} /><CommandBlock label="卸载命令" value={install.uninstallCommand} toast={toast} /><span>重复执行安装命令会下载最新代理并重启探针服务，现有长期注册令牌继续使用。</span></div></Dialog> : null}
      {assetImport.open ? <Dialog title="批量导入 IP 资产" className="ops-editor-dialog" wide onClose={() => setAssetImport((current) => ({ ...current, open: false }))} footer={<><span /><div className="dialog-actions"><button className="ghost" onClick={() => setAssetImport((current) => ({ ...current, open: false }))}>取消</button><button className="primary" onClick={importAssets}>导入</button></div></>}><EditorGrid><Field label="IP 地址" full><textarea className="ops-batch-ip-input" rows="12" value={assetImport.addresses} onChange={(e) => setAssetImport((current) => ({ ...current, addresses: e.target.value }))} placeholder={'每行一个，也支持空格或逗号分隔\n1.1.1.1\n2001:db8::1'} /></Field><Field label="地区（选填，批量设置）"><input value={assetImport.region} onChange={(e) => setAssetImport((current) => ({ ...current, region: e.target.value }))} /></Field><Field label="运营商（选填，批量设置）"><input value={assetImport.carrier} onChange={(e) => setAssetImport((current) => ({ ...current, carrier: e.target.value }))} /></Field><Field label="标签（选填，逗号分隔）" full><input value={assetImport.labels} onChange={(e) => setAssetImport((current) => ({ ...current, labels: e.target.value }))} /></Field></EditorGrid></Dialog> : null}
      {incidentCleanup.open ? <Dialog title={incidentCleanup.all ? '清理故障事件' : '删除故障事件'} onClose={() => !incidentCleanup.busy && setIncidentCleanup({ open: false, id: '', all: false, busy: false })} footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={incidentCleanup.busy} onClick={() => setIncidentCleanup({ open: false, id: '', all: false, busy: false })}>取消</button><button className="primary danger-action" disabled={incidentCleanup.busy} onClick={confirmIncidentCleanup}>{incidentCleanup.busy ? '清理中...' : '确认清理'}</button></div></>}><div className="confirm-copy">{incidentCleanup.all ? '将清理全部非执行中的故障事件，正在运行的自动化、DNS 更新和回滚事件会自动保留。' : '将删除这条故障事件；IP 使用记录、DNS 变更记录和审计记录仍会保留。'}</div></Dialog> : null}
      {dnsDeletion ? <Dialog title={`删除${typeLabel(dnsDeletion.type)}`} onClose={closeDnsDeletion} footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={dnsDeletion.busy} onClick={closeDnsDeletion}>取消</button><button className="primary danger-action" disabled={dnsDeletion.busy} onClick={confirmDnsDeletion}>{dnsDeletion.busy ? '删除中...' : '确认删除'}</button></div></>}>
        <div className="confirm-copy"><p>确定删除「{dnsDeletion.name}」{dnsDeletion.domain && dnsDeletion.domain !== dnsDeletion.name ? `（${dnsDeletion.domain}）` : ''}吗？</p><p>{dnsDeletion.type === 'guard' ? '删除后停止此任务的自动检查和补位。' : dnsDeletion.type === 'binding' ? '仅删除面板中的解析绑定配置。' : '将删除此服务商账号及保存的凭证；有关联任务或解析绑定时无法删除。'}远程 DNS 记录不会删除，此操作无法撤销。</p></div>
      </Dialog> : null}
      {assetDeletion ? <Dialog title="删除 IP 资产" onClose={closeAssetDeletion} footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={assetDeletion.busy} onClick={closeAssetDeletion}>取消</button><button className="primary danger-action" disabled={assetDeletion.busy} onClick={confirmAssetDeletion}>{assetDeletion.busy ? '删除中...' : '确认删除'}</button></div></>}>
        <div className="confirm-copy">确定删除 IP「{assetDeletion.address}」吗？将从所有关联备用池移除该资产。备用池、历史使用记录及远程 DNS 记录保留。仅正在执行的任务或正在提交、尚未确认的 DNS 写入会暂时阻止删除。</div>
      </Dialog> : null}
      {poolCleanup ? <Dialog title="删除本池空闲 IP" onClose={closePoolCleanup} footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={poolCleanup.busy} onClick={closePoolCleanup}>取消</button><button className="primary danger-action" disabled={poolCleanup.busy || !poolCleanup.assetIds.length} onClick={confirmPoolCleanup}>{poolCleanup.busy ? '删除中...' : '确认删除空闲 IP'}</button></div></>}>
        <div className="confirm-copy"><p>备用池「{poolCleanup.name}」：检查已保存的 {poolCleanup.assetIds.length} 个 IP，删除其中未占用的资产。</p><p>这是永久删除 IP 资产，并会同步从所有关联备用池移除，不只是取消选择。备用池、历史记录和远程 DNS 记录保留。</p><p>正在执行的任务及尚未确认的 DNS 均衡写入涉及的 IP 自动跳过；仅有 DNS 配置关联不影响删除。未保存的勾选不参与本次删除；确认期间新加入本池的 IP 不会被删除。</p></div>
      </Dialog> : null}
      {poolHealth ? <Dialog title="检测并删除不通 IP" className="ops-editor-dialog ops-pool-health-dialog" wide onClose={closePoolHealth} footer={<><span /><div className="dialog-actions"><button className="ghost" disabled={poolHealth.busy} onClick={closePoolHealth}>取消</button><button className="primary danger-action" disabled={poolHealth.busy || !validPoolHealthSettings(poolHealth, poolHealthProbes)} onClick={confirmPoolHealth}>{poolHealth.busy ? '启动中...' : '确认检测并删除'}</button></div></>}>
        <PoolHealthFields value={poolHealth} patch={patch => setPoolHealth(current => ({ ...current, ...patch }))} probes={poolHealthProbes} />
      </Dialog> : null}
      {bulkDeletion ? <Dialog title={`${bulkDeletion.result ? '删除结果' : '全部删除'} · ${bulkDeletion.label}`} onClose={() => !bulkDeletingRef.current && setBulkDeletion(null)} footer={<div className="dialog-actions">
        <button className="ghost" disabled={bulkDeletion.busy} onClick={() => setBulkDeletion(null)}>{bulkDeletion.result ? '完成' : '取消'}</button>
        {!bulkDeletion.result ? <button className="primary danger-action" disabled={bulkDeletion.busy} onClick={confirmBulkDelete}>{bulkDeletion.busy ? '删除中...' : '确认全部删除'}</button> : null}
      </div>}>
        {bulkDeletion.result ? <div className="confirm-copy"><p>已删除 {bulkDeletion.result.deletedCount} 项，保留 {bulkDeletion.result.skippedCount} 项。</p><ul>{bulkDeletion.result.reasons.map(item => <li key={item.reason}>{item.reason}：{item.count} 项</li>)}</ul></div>
          : <div className="confirm-copy"><p>确认删除全部 {bulkDeletion.ids.length} 项{bulkDeletion.label}？包含搜索未显示的记录，删除后不可恢复。</p>
            <p>{bulkDeletion.resource === 'ip-assets' ? '将永久删除空闲 IP 资产，并从所有备用池移除对应关联。' : bulkDeletion.resource === 'ip-pools' ? '只删除备用池配置，池内 IP 资产保留。' : '只删除面板内的配置，远程 DNS 记录和执行历史保留。'}</p>
            <p>运行中或仍被其他配置引用的记录会自动保留并显示原因。本次确认后新建的记录不会删除。</p></div>}
      </Dialog> : null}
    </section>
  );
}

function sortAssetsNewestFirst(records) {
  // Sort only the view; pool allocation still uses the original storage order.
  return records.map((item, index) => ({ item, index, time: Date.parse(item.createdAt || '') || 0 }))
    .sort((a, b) => b.time - a.time || b.index - a.index).map(({ item }) => item);
}

function renderSection(section, ctx) {
  const { state, search = '', visibleRecords = filterWorkspaceRecords(section, state[WORKSPACE_SEARCH[section]?.key] || [], search, state, PROVIDERS) } = ctx;
  const bulkProps = BULK_SECTIONS[section] ? { dangerAction: '全部删除',
    dangerDisabled: ctx.stateReady === false || ctx.bulkDeleting || !(state[WORKSPACE_SEARCH[section].key] || []).length,
    onDangerAction: ctx.requestBulkDelete } : {};
  const list = ORCHESTRATION_ORDERS[section];
  const renderList = renderRow => visibleRecords.length ? <GuardSortableList key={section}
    items={visibleRecords} records={state[list.recordsKey] || []} order={state[list.orderKey]}
    scope={search} api={ctx.api} onState={ctx.onState} onOrder={ctx.onOrder} toast={ctx.toast} onSaving={ctx.onOrderSaving}
    resource={list.resource} orderKey={list.orderKey} disabled={ctx.bulkDeleting}>
    {renderRow}
  </GuardSortableList> : null;
  if (section === 'nodes') return <DataView {...bulkProps} search={search} title="探针节点" copy="一台探针可承载多个检查目标" action="新增探针" onAction={() => ctx.openCreate('probe')} empty="还没有探针节点">{renderList((item) => <Row key={item.id} title={item.name} subtitle={`${item.region || '未设置地区'} · ${item.carrier || '未设置线路'} · ${probeVersionLabel(item.agentVersion)} · 最后心跳 ${formatTime(item.lastSeenAt)}`} status={STATUS[item.status] || item.status} tone={item.status === 'online' ? 'ok' : 'muted'} actions={<><button className="ghost" onClick={() => ctx.openProbeInstall(item.id)}>{probeVersionCurrent(item.agentVersion) || !item.agentVersion ? '安装命令' : '升级命令'}</button><button className="ghost" onClick={() => ctx.rotateProbe(item.id)}>轮转令牌</button><button className="ghost" onClick={() => ctx.openEdit('probe', item)}>编辑</button><button className="ghost danger-text-button" disabled={ctx.editorBusy} onClick={() => ctx.deleteProbe(item)}>删除</button></>} />)}</DataView>;
  if (section === 'targets') return <DataView {...bulkProps} search={search} title="检查目标" copy="轮数和每轮次数按目标配置；任一探针任意一次成功即正常" action="新增目标" onAction={() => ctx.openCreate('target')} empty="还没有检查目标">{renderList((item) => <Row key={item.id} title={item.name} subtitle={targetSubtitle(item)} status={STATUS[item.health] || item.health} tone={item.health === 'healthy' ? 'ok' : item.health === 'down' ? 'bad' : 'warn'} onTripleClick={() => ctx.duplicateRecord('target', item)} actions={<><button className="ghost" onClick={() => ctx.checkTargetNow(item.id)}>立即检查</button><button className="ghost" onClick={() => ctx.openEdit('target', item)}>编辑</button></>} />)}</DataView>;
  if (section === 'guards') return <DataView {...bulkProps} search={search} title="DNS 多 IP 守护" copy="解析 DDNS 主备来源，逐 IP 检查并从备用池自动补位" extraActions={<><button className="ghost guard-advanced-button" onClick={ctx.openGuardBatch}><Plus size={14} aria-hidden="true" />高级操作</button><button className="ghost" onClick={ctx.openIpLookup}>批量查 IP</button></>} action="新增守护任务" secondaryAction="检查记录" onSecondaryAction={() => ctx.onOpenHistory('dnsGuardRuns')} onAction={() => ctx.openCreate('guard')} empty="还没有 DNS 守护任务">{renderList((item) => { const tone = item.status === 'healthy' || item.status === 'replaced' ? 'ok' : ['error', 'waiting_ip'].includes(item.status) ? 'bad' : 'warn'; const busy = Boolean(item.cycle); const syncing = ctx.guardSyncingIds.includes(item.id); return <Row key={item.id} className="ops-guard-row" title={item.name} subtitle={`${item.recordType} · ${item.domain} · ${item.currentValues?.length || 0}/${item.maxActiveIps || 50} 个活动 IP · ${item.sources?.length || 0} 个来源${item.sourcesEnabled === false ? '（已禁用）' : ''} · ${probeCountLabel(item.probeIds)} · ${formatTime(item.lastCheckAt)}`} status={STATUS[item.status] || item.status} tone={tone} onTripleClick={() => ctx.duplicateRecord('guard', item)} actions={<><button className="ghost" onClick={() => ctx.openGuardView(item)}>查看</button><button className="ghost" disabled={syncing} onClick={() => ctx.syncGuardRemote(item.id).catch((error) => ctx.toast(error.message))}>{syncing ? '读取中...' : '读取远程'}</button><button className="ghost" onClick={() => ctx.openGuardRemote(item)}>管理 IP</button><button className="ghost" disabled={busy} onClick={() => ctx.checkGuardNow(item.id)}>检查并修复</button><button className={`ghost guard-sources-button ${item.sourcesEnabled === false ? 'sources-off' : ''}`} disabled={ctx.guardSourcesTogglingIds?.includes(item.id)} aria-label={`${item.sourcesEnabled === false ? '启用' : '禁用'}域名来源 · ${item.name}`} title="只切换域名来源，保留配置和现有健康解析" onClick={() => ctx.toggleGuardSources(item)}>{ctx.guardSourcesTogglingIds?.includes(item.id) ? '切换中…' : item.sourcesEnabled === false ? '启用域名来源' : '禁用域名来源'}</button><button className="ghost" onClick={() => ctx.openEdit('guard', item)}>编辑规则</button></>} />; })}</DataView>;
  if (section === 'policies') return <DataView {...bulkProps} search={search} title="切换策略" copy="把检查目标、备用池、自动化和 DNS 串成一条可回滚流程" action="新增策略" onAction={() => ctx.openCreate('policy')} empty="还没有切换策略">{renderList((item) => <Row key={item.id} title={item.name} subtitle={`${item.poolIds?.length || 0} 个池 · ${item.dnsBindingIds?.length || 0} 条解析 · ${item.approvalMode === 'telegram' ? '需确认' : '自动执行'}`} status={item.enabled ? '已启用' : '已停用'} tone={item.enabled ? 'ok' : 'muted'} onTripleClick={() => ctx.duplicateRecord('policy', item)} actions={<button className="ghost" onClick={() => ctx.openEdit('policy', item)}>编辑</button>} />)}</DataView>;
  if (section === 'incidents') return <DataView {...bulkProps} search={search} title="故障事件" copy="无备用 IP 时保持等待，补入后重新确认故障并预检候选 IP" dangerAction="清理全部" dangerDisabled={ctx.historyClearing} onDangerAction={ctx.requestIncidentClear} empty="还没有故障事件">{visibleRecords.map((item) => { const deletable = !item.executionId && !['allocating', 'automating', 'dns_updating', 'verifying', 'stabilizing', 'rolling_back'].includes(item.status); const detail = item.status === 'failed' ? item.error : item.message; return <Row key={item.id} title={item.targetName} subtitle={`${formatTime(item.startedAt)} · ${detail || item.policyName}`} status={STATUS[item.status] || item.status} tone={['succeeded', 'recovered'].includes(item.status) ? 'ok' : ['failed', 'waiting_for_ip'].includes(item.status) ? 'bad' : 'warn'} actions={<>{['pending_approval', 'failed', 'observing'].includes(item.status) ? <button className="primary" onClick={() => ctx.executeIncident(item.id)}>执行</button> : null}{item.dnsChangeIds?.length && item.status !== 'rolled_back' ? <button className="ghost" onClick={() => ctx.rollbackIncident(item.id)}>回滚</button> : null}{deletable ? <button className="ghost danger-text-button" onClick={() => ctx.requestIncidentDelete(item.id)}>删除</button> : null}</>} />; })}</DataView>;
  if (section === 'bots') return <DataView {...bulkProps} search={search} title="Telegram 机器人" copy="每个机器人可独立配置授权用户、菜单功能和关联任务" action="新增机器人" onAction={() => ctx.openCreate('bot')} empty="还没有配置 Telegram 机器人">{renderList((item) => <Row key={item.id} title={item.name || '未命名机器人'} subtitle={`${item.userIds?.length || 0} 个授权用户 · ${item.automationTaskIds?.length || 0} 个自动化任务`} status={item.enabled && item.configured ? '运行中' : item.configured ? '已停用' : '未配置 Token'} tone={item.enabled && item.configured ? 'ok' : 'muted'} actions={<button className="ghost" onClick={() => ctx.openEdit('bot', item)}>编辑</button>} />)}</DataView>;
  if (section === 'assets') return <DataView {...bulkProps} search={search} title="IP 资产" copy="支持批量导入；删除空闲 IP 时自动从所有关联备用池移除" action="批量导入 IP" secondaryAction="单个新增" onAction={ctx.openAssetImport} onSecondaryAction={() => ctx.openCreate('asset')} empty="还没有 IP 资产">{visibleRecords.map((item) => <Row key={item.id} title={item.name || item.address} subtitle={assetSubtitle(item)} status={STATUS[item.health] || item.health} tone={item.health === 'healthy' ? 'ok' : item.health === 'unhealthy' ? 'bad' : 'muted'} actions={<><button className="ghost" onClick={() => ctx.openEdit('asset', item)}>编辑</button><button className="ghost danger-text-button" onClick={() => ctx.requestAssetDelete(item)}>删除</button></>} />)}</DataView>;
  if (section === 'pools') return <DataView {...bulkProps} search={search} title="备用池" copy="IP 可加入多个备用池；成功切换后会自动消耗并删除" action="新增备用池" onAction={() => ctx.openCreate('pool')} empty="还没有备用池">{renderList((item) => <Row key={item.id} className="ops-pool-row" title={item.name} subtitle={`${item.assetIds?.length || 0} 个 IP · ${poolProbeLabel(item, state.probes)} · ${allocationLabel(item)}`} status={item.enabled ? '可分配' : '已停用'} tone={item.enabled ? 'ok' : 'muted'} details={item.healthCheck ? <PoolHealthProgress job={item.healthCheck} /> : null} actions={<><button className="ghost" onClick={() => ctx.openPoolExternal(item.id)}>外部调用</button><button className="ghost" onClick={() => ctx.openEdit('pool', item)}>编辑</button>{item.healthCheck?.status === 'running' ? <button className="ghost" disabled={ctx.poolStopping.includes(item.id)} onClick={() => ctx.stopPoolHealth(item)}>{ctx.poolStopping.includes(item.id) ? '停止中...' : '停止检测'}</button> : <button className="ghost" disabled={!item.assetIds?.length} onClick={() => ctx.requestPoolHealth(item)}>检测并删除不通 IP</button>}<button className="ghost danger-text-button" disabled={!item.assetIds?.length} onClick={() => ctx.requestPoolCleanup(item)}>删除本池空闲 IP</button></>} />)}</DataView>;
  if (section === 'usage') return <UsageRecordsView records={state.ipUsageRecords || []} query={search} onQueryChange={ctx.onSearchChange} onClear={() => ctx.onHistoryCleanup('ipUsageRecords')} clearing={ctx.historyClearing} />;
  if (section === 'accounts') return <DataView {...bulkProps} search={search} title="服务商账号" copy="保存凭证后，系统按完整域名自动识别托管域和解析记录" action="新增账号" onAction={() => ctx.openCreate('account')} empty="还没有 DNS 服务商账号">{renderList((item) => <Row key={item.id} title={item.name} subtitle={PROVIDERS[item.provider] || item.provider} status={item.configured ? (item.status === 'healthy' ? '连接正常' : '待测试') : '未配置凭证'} tone={item.status === 'healthy' ? 'ok' : 'warn'} onTripleClick={() => ctx.duplicateRecord('account', item)} actions={<><button className="ghost" onClick={async () => { try { const data = await ctx.api(`/api/dns-accounts/${item.id}/test`, { method: 'POST' }); ctx.onState(data.state); ctx.toast('连接测试成功'); } catch (error) { ctx.toast(error.message); } }}>测试</button><button className="ghost" onClick={() => ctx.openEdit('account', item)}>编辑</button></>} />)}</DataView>;
  if (section === 'bindings') return <DataView {...bulkProps} search={search} title="解析绑定" copy="拖动手柄调整顺序，连续点按同一行三次复制配置" action="新增解析绑定" onAction={() => ctx.openCreate('binding')} empty="还没有解析绑定">
    {renderList((item) => {
      const addressRecord = ['A', 'AAAA'].includes(item.recordType);
      const configuredValues = addressRecord ? (item.managedValues?.length ? item.managedValues : item.backupIps || []) : item.recordValues || [];
      const values = item.currentValues?.length ? item.currentValues : configuredValues;
      const sync = async () => {
        try {
          const data = await ctx.api(`/api/dns-bindings/${encodeURIComponent(item.id)}/sync`, { method: 'POST' });
          ctx.onState(data.state);
          ctx.toast(`已读取远端 ${data.values?.length || 0} 个记录值`);
        } catch (error) { ctx.toast(error.message); }
      };
      return <Row key={item.id} title={item.name} subtitle={`${item.recordType} · ${item.domain} · ${values.length} 个记录值${values.length ? ` · ${values.join(', ')}` : ''}`}
        status={item.enabled ? '已启用' : '已停用'} tone={item.enabled ? 'ok' : 'muted'}
        onTripleClick={() => ctx.duplicateRecord('binding', item)} actions={<>
          <button className="ghost" onClick={sync}>读取远端</button>
          <button className="ghost" onClick={() => ctx.openEdit('binding', item)}>编辑</button>
        </>} />;
    })}
  </DataView>;
  return <DataView search={search} title="解析记录变更" dangerAction="清理全部" dangerDisabled={ctx.historyClearing} onDangerAction={() => ctx.onHistoryCleanup('dnsChanges')} copy="记录每次远端 DNS 写入的变更前后值；故障事件可整组回滚" empty="还没有解析记录变更" emptyCopy="保存解析绑定或执行故障切换后会自动生成记录。">{visibleRecords.map((item) => {
    const binding = state.dnsBindings?.find((entry) => entry.id === item.bindingId);
    const account = state.dnsAccounts?.find((entry) => entry.id === item.accountId);
    return <DnsChangeRow key={item.id} item={item} binding={binding} account={account} />;
  })}</DataView>;
}

function DataView({ search = '', title, copy, action, secondaryAction, extraActions, dangerAction, dangerDisabled, onAction, onSecondaryAction, onDangerAction, empty, emptyCopy = '使用右上角操作开始配置。', children }) {
  const items = Array.isArray(children) ? children.filter(Boolean) : children ? [children] : [];
  return <><div className="ops-content-head"><div><strong>{title}</strong><span>{copy}</span></div>{action || secondaryAction || dangerAction || extraActions ? <div className="ops-content-actions">{dangerAction ? <button className="ghost danger-text-button" disabled={dangerDisabled} onClick={onDangerAction}>{dangerAction}</button> : null}{extraActions}{secondaryAction ? <button className="ghost" onClick={onSecondaryAction}>{secondaryAction}</button> : null}{action ? <button className="primary" onClick={onAction}>{action}</button> : null}</div> : null}</div><div className="ops-list">{items.length ? items : <div className="ops-empty"><strong>{search.trim() ? '没有匹配结果' : empty}</strong><span>{search.trim() ? '请更换关键词或清空顶部搜索。' : emptyCopy}</span></div>}</div></>;
}

const IP_USAGE_LABELS = { all: '全部', used: '正在使用', reserved: '任务占用', unused: '未发现使用', invalid: '无效输入' };
const IP_USAGE_PAGE_SIZE = 50;

export function IpUsageLookup({ Dialog, api, toast, onClose }) {
  const [addresses, setAddresses] = useState('');
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [expandedAddresses, setExpandedAddresses] = useState(new Set());
  const request = useRef(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);
  const filtered = useMemo(() => (result?.results || []).filter(item => filter === 'all' || item.status === filter), [result, filter]);
  const pages = Math.max(1, Math.ceil(filtered.length / IP_USAGE_PAGE_SIZE));
  const pageItems = filtered.slice((page - 1) * IP_USAGE_PAGE_SIZE, page * IP_USAGE_PAGE_SIZE);
  const copyable = useMemo(() => filtered.filter(item => item.status !== 'invalid').map(item => item.address), [filtered]);
  const changeInput = (value) => {
    request.current?.abort(); request.current = null;
    setBusy(false); setAddresses(value); setResult(null); setError(''); setPage(1); setExpandedAddresses(new Set());
  };
  const query = async () => {
    if (request.current || !addresses.trim()) return;
    const controller = new AbortController();
    request.current = controller;
    const timeout = setTimeout(() => {
      if (request.current !== controller) return;
      controller.abort(); request.current = null;
      setBusy(false); setError('查询超时，请重试');
    }, 15000);
    controller.signal.addEventListener('abort', () => clearTimeout(timeout), { once: true });
    setBusy(true); setError(''); setResult(null); setExpandedAddresses(new Set());
    try {
      const data = await api('/api/dns-guards/ip-usage', { method: 'POST', signal: controller.signal, body: JSON.stringify({ addresses }) });
      if (request.current !== controller) return;
      setResult(data); setFilter('all'); setPage(1);
    } catch (failure) {
      if (!controller.signal.aborted && request.current === controller) setError(failure.message || '查询失败，请重试');
    } finally {
      clearTimeout(timeout);
      if (request.current === controller) { request.current = null; setBusy(false); }
    }
  };
  const copy = async () => {
    if (!copyable.length) return;
    try { await copyText(copyable.join('\n')); toast(`已复制 ${copyable.length} 个 IP`); }
    catch (failure) { toast(failure.message || '复制失败，请选中 IP 后手动复制'); }
  };
  const close = () => { request.current?.abort(); request.current = null; onClose(); };
  return <Dialog title="批量查 IP" className="ops-ip-lookup-dialog" wide onClose={close} footer={<><span className="ip-lookup-footer-note">查询不会触发健康检查或修改解析</span><div className="dialog-actions"><button className="ghost" onClick={close}>关闭</button><button className="primary" disabled={busy || !addresses.trim()} onClick={query}>{busy ? '查询中…' : result ? '重新查询' : '查询使用情况'}</button></div></>}>
    <div className="ip-lookup-layout">
      <label className="ops-field"><span>IP 地址 · 每行一个</span><textarea className="ops-batch-ip-input" rows="6" maxLength={524288} value={addresses} onChange={event => changeInput(event.target.value)} placeholder={'粘贴要区分的 IP，单次最多 5000 个\n1.1.1.1\n2001:db8::1'} /><span>支持 IPv4 / IPv6、空格和逗号分隔，自动去重。</span></label>
      <p className="ip-lookup-note">依据本地最近同步的 DNS 记录及任务占用情况。云端手动修改后，请先读取远程；未发现使用不代表云端一定空闲。</p>
      {error ? <div className="guard-error" role="alert">{error}</div> : null}
      {busy ? <div className="ip-lookup-empty" role="status">正在查询 IP 使用情况…</div> : result ? <>
        <div className="ip-lookup-summary"><span>查询 {result.summary.total} 项{result.summary.duplicates ? ` · 已去重 ${result.summary.duplicates} 项` : ''}</span><span>快照 · {formatTime(result.checkedAt)}</span></div>
        <div className="ip-lookup-tools"><div className="ip-lookup-filters" role="group" aria-label="筛选 IP 使用状态">{Object.entries(IP_USAGE_LABELS).map(([key, label]) => <button key={key} className={filter === key ? 'active' : ''} aria-pressed={filter === key} onClick={() => { setFilter(key); setPage(1); }}>{label}<em>{key === 'all' ? result.summary.total : result.summary[key]}</em></button>)}</div><button className="ghost" disabled={!copyable.length} onClick={copy}>复制{filter === 'all' ? '全部 IP' : filter === 'invalid' ? ' IP' : `${IP_USAGE_LABELS[filter]} IP`}</button></div>
        <div className="ip-lookup-results" aria-live="polite">{pageItems.length ? pageItems.map(item => <article className="ip-lookup-row" key={item.address}>
          <div className="ip-lookup-address"><code>{item.address}</code><span className={`ip-lookup-badge ${item.status}`}>{IP_USAGE_LABELS[item.status]}</span></div>
          <div className="ip-lookup-detail">{item.references.length ? item.references.slice(0, expandedAddresses.has(item.address) ? undefined : 3).map(ref => <div key={`${ref.type}:${ref.id}:${ref.kind}`} className="ip-lookup-reference"><strong>{ref.name}</strong>{ref.domain ? <span>{ref.domain}</span> : null}<small>{({ guard: 'DNS 守护', binding: '解析绑定', incident: '故障任务' })[ref.type]} · {ref.detail}{ref.enabled ? '' : ' · 已停用'}</small></div>) : <span>{item.status === 'invalid' ? '不是有效的 IPv4 / IPv6 地址' : item.status === 'unused' ? '本地记录未发现活动解析或任务占用' : '任务处理中，暂不可视为空闲'}</span>}{item.references.length > 3 ? <button className="ip-lookup-expand" aria-expanded={expandedAddresses.has(item.address)} onClick={() => setExpandedAddresses(current => { const next = new Set(current); if (next.has(item.address)) next.delete(item.address); else next.add(item.address); return next; })}>{expandedAddresses.has(item.address) ? '收起关联' : `展开其余 ${item.references.length - 3} 个关联`}</button> : null}{item.pools.length ? <div className="ip-lookup-pools">{item.pools.map(pool => <span key={pool.id}>备用池 · {pool.name}{pool.enabled ? '' : '（已停用）'}</span>)}</div> : null}</div>
        </article>) : <div className="ip-lookup-empty">没有{IP_USAGE_LABELS[filter]}的 IP</div>}</div>
        {filtered.length > IP_USAGE_PAGE_SIZE ? <div className="ip-lookup-pagination"><span>共 {filtered.length} 项 · 第 {page} / {pages} 页</span><div><button className="ghost" disabled={page <= 1} onClick={() => setPage(current => current - 1)}>上一页</button><button className="ghost" disabled={page >= pages} onClick={() => setPage(current => current + 1)}>下一页</button></div></div> : null}
      </> : <div className="ip-lookup-empty">粘贴 IP，快速查看在用域名、任务占用与备用池归属</div>}
    </div>
  </Dialog>;
}

function displayChangeValues(value) {
  const values = Array.isArray(value) ? value : String(value || '').split(/[\n,，;；]+/);
  return values.map((item) => String(item || '').trim()).filter(Boolean).join(', ') || '空';
}

function DnsChangeRow({ item, binding, account }) {
  const rolledBack = item.status === 'rolled_back';
  const recoveryPending = item.status === 'recovery_pending';
  const domain = item.domain || binding?.domain || '未知域名';
  const recordType = item.recordType || binding?.recordType || 'DNS';
  const provider = PROVIDERS[item.provider || account?.provider] || account?.name || '服务商';
  const tone = recoveryPending ? 'bad' : rolledBack ? 'muted' : 'ok';
  return <article className="dns-change-row"><div className="dns-change-title"><span className={`ops-dot ${tone}`} /><div><strong>{domain}</strong><span>{recordType} · {provider} · {formatTime(item.createdAt)}</span></div></div><div className="dns-change-values"><div><span>变更前</span><code>{displayChangeValues(item.beforeValues)}</code></div><div><span>变更后</span><code>{displayChangeValues(item.afterValues)}</code></div></div><em className={`ops-status ${tone}`}>{recoveryPending ? '待恢复' : rolledBack ? '已回滚' : '已应用'}</em></article>;
}

function UsageRecordsView({ records, onClear, clearing, query = '', onQueryChange }) {
  const [status, setStatus] = useState('all');
  const keyword = query.trim().toLowerCase();
  const filtered = useMemo(() => records.filter((item) => {
    if (status !== 'all' && item.status !== status) return false;
    if (!keyword) return true;
    const domains = (item.bindings || []).map((binding) => binding.domain).join(' ');
    return [item.address, item.poolName, item.targetName, item.guardName, item.policyName, item.automationTaskName, domains, item.error]
      .some((value) => String(value || '').toLowerCase().includes(keyword));
  }), [keyword, records, status]);
  return <><div className="ops-content-head ops-usage-head">
    <div><strong>IP 使用记录</strong><span>默认保留 7 天，执行中及恢复依赖记录会保留</span></div>
    <div className="ops-usage-filters">
      <input aria-label="搜索 IP 使用记录" value={query} onChange={(event) => onQueryChange?.(event.target.value)} placeholder="搜索 IP、池、目标或域名" />
      <select aria-label="使用记录状态" value={status} onChange={(event) => setStatus(event.target.value)}><option value="all">全部状态</option><option value="processing">处理中</option><option value="discarded">检测不可用</option><option value="consumed">成功消耗</option><option value="returned">已退回原池</option><option value="failed">失败保留</option><option value="rolled_back">已回滚</option></select>
      <button className="ghost danger-text-button ops-usage-clear" disabled={clearing} onClick={onClear}>
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V4h6v2M5 6l1 14h12l1-14M10 10v6M14 10v6" /></svg>
        {clearing ? '清理中...' : '清理全部'}
      </button>
    </div>
  </div><div className="ops-list">{filtered.length ? filtered.map((item) => { const domains = (item.bindings || []).map((binding) => binding.domain).filter(Boolean).join(', '); const preflight = item.preflight?.attempts ? `Ping ${item.preflight.attempts} 次${item.preflight.ok ? '通过' : '失败'}` : ''; const details = [item.poolName || '未知备用池', item.targetName, preflight, domains, item.automationTaskName ? `任务：${item.automationTaskName}` : '', item.message, item.error, formatTime(item.finishedAt || item.startedAt)].filter(Boolean).join(' · '); const tone = ['consumed', 'returned'].includes(item.status) ? 'ok' : ['failed', 'discarded'].includes(item.status) ? 'bad' : 'warn'; return <Row key={item.id} title={item.address} subtitle={details} status={STATUS[item.status] || item.status} tone={tone} />; }) : <div className="ops-empty"><strong>{(records.length || query.trim()) ? '没有匹配的使用记录' : '还没有 IP 使用记录'}</strong><span>故障切换取用备用 IP 后会自动生成记录。</span></div>}</div></>;
}

function Row({ title, subtitle, status, tone = 'muted', actions, onTripleClick, details, className = '' }) {
  const clicks = useRef(null);
  const handleClick = (event) => {
    if (event.detail === 0 || event.target.closest('button, a, input, select, textarea, label')) {
      clicks.current = null;
      return;
    }
    const previous = clicks.current;
    const count = previous && event.timeStamp - previous.lastClick <= 500
      ? previous.count + 1 : 1;
    clicks.current = { count, lastClick: event.timeStamp };
    if (count === 3) {
      clicks.current = null;
      onTripleClick();
    }
  };
  return <article className={`ops-row ${className}${onTripleClick ? ' ops-row-copyable' : ''}`} onClick={onTripleClick ? handleClick : undefined}><div className="ops-row-main"><span className={`ops-dot ${tone}`} /><div><strong>{title}</strong>{subtitle ? <span>{subtitle}</span> : null}</div></div><div className="ops-row-side"><em className={`ops-status ${tone}`}>{status}</em>{actions ? <div className="ops-row-actions">{actions}</div> : null}</div>{details}</article>;
}

function validPoolProbes(value, probes = []) {
  return Array.isArray(value.probeIds) && value.probeIds.length > 0 && value.probeIds.length <= 20
    && value.probeIds.every(id => probes.some(probe => probe.id === id && probe.enabled !== false && probe.status !== 'revoked'));
}

function probeCountLabel(ids) { return ids?.length ? `${ids.length} 个探针` : '无探针'; }

function poolProbeLabel(pool, probes = []) {
  return pool.probeIds?.length ? `探针：${pool.probeIds.map(id => probes.find(probe => probe.id === id)?.name || '探针已失效').join('、')}` : '无探针';
}

function onlinePoolProbes(probes = []) {
  return probes.filter(probe => probe.enabled !== false && probe.status === 'online' && probe.lastSeenAt && Date.now() - Date.parse(probe.lastSeenAt) <= 90000 && supportsPoolHealthCheck(probe.agentVersion));
}

function validPoolHealthSettings(value, probes) {
  const online = new Set(onlinePoolProbes(probes).map(probe => probe.id));
  return value.assetIds.length > 0 && value.probeIds.length > 0 && value.probeIds.length <= 20 && value.probeIds.every(id => online.has(id))
    && [['timeout', 1, 30], ['checkRounds', 1, 10], ['attemptsPerRound', 1, 10], ['maxParallel', 1, 100], ['port', 1, 65535]]
      .every(([key, min, max]) => Number.isInteger(Number(value[key])) && Number(value[key]) >= min && Number(value[key]) <= max);
}

function PoolHealthFields({ value, patch, probes }) {
  return <div className="ops-pool-check-form">
    <div className="ops-pool-check-scope"><strong>{value.name}</strong><span>{value.assetIds.length} 个已保存 IP</span></div>
    <fieldset disabled={value.busy}><EditorGrid>
      <Field label="检测方式"><select value={value.checkType} onChange={e => patch({ checkType: e.target.value })}><option value="ping">Ping</option><option value="tcp">TCP</option></select></Field>
      {value.checkType === 'tcp' ? <Field label="TCP 端口"><input type="number" min="1" max="65535" value={value.port} onChange={e => patch({ port: e.target.value })} /></Field> : null}
      <Field label="并发 IP 数量"><input type="number" min="1" max="100" value={value.maxParallel} onChange={e => patch({ maxParallel: e.target.value })} /></Field>
      <Field label="每轮超时（秒）"><input type="number" min="1" max="30" value={value.timeout} onChange={e => patch({ timeout: e.target.value })} /></Field>
      <Field label="检查轮数"><input type="number" min="1" max="10" value={value.checkRounds} onChange={e => patch({ checkRounds: e.target.value })} /></Field>
      <Field label="每轮次数"><input type="number" min="1" max="10" value={value.attemptsPerRound} onChange={e => patch({ attemptsPerRound: e.target.value })} /></Field>
      <Multi label="检测探针（仅本池绑定）" items={probes || []} value={value.probeIds} onChange={probeIds => patch({ probeIds })} secondary={probe => [STATUS[probe.status] || probe.status, probe.enabled === false ? '已停用' : '', probe.region, probe.carrier, supportsPoolHealthCheck(probe.agentVersion) ? '' : '需升级'].filter(Boolean).join(' · ')} emptyLabel="请先在备用池编辑中绑定探针" />
      <div className="guard-notification-hint">仅可选择本池绑定的探针，需在线且版本不低于 {POOL_HEALTH_PROBE_VERSION}；请确认所选探针支持池内 IP 的 IPv4 / IPv6 网络。</div>
      {probes?.some(probe => probe.enabled !== false && !supportsPoolHealthCheck(probe.agentVersion)) ? <div className="guard-notification-hint">部分探针版本过旧，请在探针管理中获取升级命令，升级至 {POOL_HEALTH_PROBE_VERSION} 后可选。</div> : null}
    </EditorGrid></fieldset>
    <p className="ops-pool-check-warning">任一探针成功即保留；全部所选探针完成失败轮次后，永久删除该空闲资产，并从所有关联池移除。探针异常、占用中的 IP 和未保存的勾选不删除，远程 DNS 不变。{value.checkType === 'ping' ? '禁 Ping 的 IP 请改用 TCP 检测。' : '请确认所选端口应当开放；端口不通也会判为失败。'}</p>
    {value.error ? <div className="guard-error" role="alert">{value.error}</div> : null}
  </div>;
}

function PoolHealthProgress({ job }) {
  const [expiredJob, setExpiredJob] = useState(null);
  const active = job.status === 'running';
  const expiresAt = Date.parse(job.finishedAt) + 30000;
  useEffect(() => {
    const remaining = expiresAt - Date.now();
    if (active || !Number.isFinite(remaining) || remaining <= 0) return;
    const timer = setTimeout(() => setExpiredJob(job.id), remaining);
    return () => clearTimeout(timer);
  }, [active, expiresAt, job.id]);
  if (!active && (!Number.isFinite(expiresAt) || expiredJob === job.id || expiresAt <= Date.now())) return null;
  const label = ({ running: job.checkingCount ? '检测中' : '等待检测', completed: '检测完成', stopped: '已停止', interrupted: '检测中断' })[job.status] || job.status;
  return <div className="ops-pool-check-progress">
    <div><strong>{label}</strong><span>{job.completedCount} / {job.total}</span><time>{formatTime(job.finishedAt || job.startedAt)}</time></div>
    {active ? <progress value={job.completedCount} max={Math.max(1, job.total)} aria-label="备用池检测进度" /> : null}
    <div className="ops-pool-check-counts"><span>正常 <b>{job.healthyCount}</b></span><span>删除 <b>{job.deletedCount}</b></span>{job.skippedCount > 0 && <span title="IP 已占用、已停用、地址发生变化或正在其他池检测">跳过 <b>{job.skippedCount}</b></span>}<span>不确定 <b>{job.uncertainCount}</b></span><span>池内剩余 <b>{job.remainingCount}</b></span>{job.total > job.completedCount ? <span>未完成 <b>{job.total - job.completedCount}</b></span> : null}</div>
    {job.status === 'interrupted' ? <span className="ops-pool-check-message">{job.message}</span> : null}
  </div>;
}

function CommandBlock({ label, value, toast }) {
  return <div className="ops-command-block"><div><label>{label}</label><button className="ghost" type="button" onClick={async () => { await navigator.clipboard.writeText(value); toast('已复制'); }}>复制</button></div><pre>{value}</pre></div>;
}

function renderEditor(type, value, patch, state, api, toast, onPoolCleanup) {
  // Sort the choices independently of the saved IDs and their execution order.
  state = { ...state,
    probes: orderedRecords(state, 'nodes'),
    ipPools: orderedRecords(state, 'pools'),
    dnsAccounts: orderedRecords(state, 'accounts'),
    dnsBindings: orderedRecords(state, 'bindings'),
    failoverPolicies: orderedRecords(state, 'policies'),
    telegramBots: orderedRecords(state, 'bots'),
    automationTasks: orderedRecords(state, 'automation')
  };
  if (type === 'probe') return <EditorGrid>
    <Field label="探针名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field>
    <Field label="地区"><input value={value.region} onChange={(e) => patch({ region: e.target.value })} placeholder="例如：上海" /></Field>
    <Field label="运营商/线路"><input value={value.carrier} onChange={(e) => patch({ carrier: e.target.value })} placeholder="例如：电信" /></Field>
    <Field label="最大检查并发"><input type="number" min="1" max="1000" value={value.maxConcurrency} onChange={(e) => patch({ maxConcurrency: e.target.value })} /></Field>
    <Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用探针</Toggle>
    <Multi label="上下线通知机器人（不选则不通知）" items={state.telegramBots || []} value={value.alertBotIds || []} onChange={(alertBotIds) => patch({ alertBotIds })} secondary={(item) => item.enabled === false ? '已停用' : !item.configured ? '未配置 Token' : !item.userIds?.length ? '未配置接收 ID' : '发送到机器人配置的接收 ID'} emptyLabel="请先在 Telegram 中添加机器人" />
    <div className="guard-notification-hint">首次上线、离线及恢复时通知，同一状态不重复发送。90 秒无心跳视为离线。</div>
  </EditorGrid>;
  if (type === 'target') return <EditorGrid><Field label="目标名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field><Field label="地址"><input value={value.address} onChange={(e) => patch({ address: e.target.value })} placeholder="IP 或域名" /></Field><Field label="检查类型"><select value={value.checkType} onChange={(e) => patch({ checkType: e.target.value })}><option value="ping">Ping</option><option value="tcp">TCPing</option></select></Field>{value.checkType === 'tcp' ? <Field label="TCP 端口"><input type="number" min="1" max="65535" value={value.port} onChange={(e) => patch({ port: e.target.value })} /></Field> : null}<Field label="检查间隔（秒）"><input type="number" min="5" max="3600" value={value.interval} onChange={(e) => patch({ interval: e.target.value })} /></Field><Field label="每轮超时（秒）"><input type="number" min="1" max="60" value={value.timeout} onChange={(e) => patch({ timeout: e.target.value })} /></Field><Field label="检查轮数"><input type="number" min="1" max="10" value={value.checkRounds} onChange={(e) => patch({ checkRounds: e.target.value })} /></Field><Field label="每轮次数"><input type="number" min="1" max="10" value={value.attemptsPerRound} onChange={(e) => patch({ attemptsPerRound: e.target.value })} /></Field><Multi label="负责探针（任意一个成功即正常）" items={state.probes} value={value.probeIds} onChange={(probeIds) => patch({ probeIds })} /><Field label="切换策略"><select value={value.policyId} onChange={(e) => patch({ policyId: e.target.value })}><option value="">仅监控，不触发</option>{state.failoverPolicies?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Toggle checked={value.allowPrivate} onChange={(allowPrivate) => patch({ allowPrivate })}>允许检查私网地址</Toggle><Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用检查</Toggle></EditorGrid>;
  if (type === 'guard') return <GuardEditor value={value} patch={patch} state={state} api={api} />;
  if (type === 'asset') return <EditorGrid><Field label="资产名称（选填）"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field><Field label="IP 地址"><input value={value.address} onChange={(e) => patch({ address: e.target.value })} /></Field><Field label="地区（选填）"><input value={value.region} onChange={(e) => patch({ region: e.target.value })} /></Field><Field label="运营商（选填）"><input value={value.carrier} onChange={(e) => patch({ carrier: e.target.value })} /></Field><Field label="健康状态"><select value={value.health} onChange={(e) => patch({ health: e.target.value })}><option value="unknown">未检测</option><option value="healthy">正常</option><option value="unhealthy">异常</option></select></Field><Field label="标签（选填）"><input value={value.labels} onChange={(e) => patch({ labels: e.target.value })} placeholder="逗号分隔" /></Field><Field label="备注（选填）" full><textarea value={value.note} onChange={(e) => patch({ note: e.target.value })} /></Field><Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>允许加入备用池</Toggle></EditorGrid>;
  if (type === 'pool') return <PoolEditor value={value} patch={patch} state={state} onCleanup={onPoolCleanup} />;
  if (type === 'account') return <AccountEditor value={value} patch={patch} api={api} toast={toast} />;
  if (type === 'binding') return <BindingEditor value={value} patch={patch} state={state} />;
  if (type === 'bot') return <BotEditor value={value} patch={patch} state={state} api={api} toast={toast} />;
  return <EditorGrid><Field label="策略名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field><Field label="业务标识"><input value={value.businessKey} onChange={(e) => patch({ businessKey: e.target.value })} placeholder="用于同业务共享 IP" /></Field><Multi label="备用池（按顺序兜底）" items={state.ipPools} value={value.poolIds} onChange={(poolIds) => patch({ poolIds })} /><Field label="自动化任务"><select value={value.automationTaskId} onChange={(e) => patch({ automationTaskId: e.target.value })}><option value="">不执行自动化</option>{state.automationTasks?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field><Field label="自动化目标"><select value={value.automationHosts} onChange={(e) => patch({ automationHosts: e.target.value })}><option value="allocated">分配出来的备用 IP</option><option value="target">故障目标地址</option></select></Field><Field label="任务超时（秒）"><input type="number" value={value.automationTimeout} onChange={(e) => patch({ automationTimeout: e.target.value })} /></Field><Multi label="A/AAAA 解析绑定" items={state.dnsBindings?.filter((item) => ['A', 'AAAA'].includes(item.recordType))} value={value.dnsBindingIds} onChange={(dnsBindingIds) => patch({ dnsBindingIds })} secondary={(item) => item.domain} /><Field label="执行方式"><select value={value.approvalMode} onChange={(e) => patch({ approvalMode: e.target.value })}><option value="automatic">自动执行</option><option value="telegram">Telegram / Web 确认</option></select></Field><Toggle checked={value.autoRollback} onChange={(autoRollback) => patch({ autoRollback })}>失败时自动回滚</Toggle><Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用策略</Toggle></EditorGrid>;
}

function GuardEditor({ value, patch, state, api }) {
  const sources = Array.isArray(value.sources) ? value.sources : [];
  const poolCounts = new Map();
  for (const address of new Set(value.currentValues || [])) {
    const poolId = value.poolOrigins?.[address];
    if (poolId) poolCounts.set(poolId, (poolCounts.get(poolId) || 0) + 1);
  }
  const [sourceChecks, setSourceChecks] = useState({});
  const updateSource = (index, next) => {
    const key = sources[index]?.id || index;
    const sourceState = { ...(value.sourceState || {}) };
    if (Object.prototype.hasOwnProperty.call(next, 'domain') || Object.prototype.hasOwnProperty.call(next, 'backupDomain')) {
      setSourceChecks((current) => ({ ...current, [`${key}:primary`]: null, [`${key}:backup`]: null }));
      delete sourceState[key];
    }
    patch({ sources: sources.map((item, current) => current === index ? { ...item, ...next } : item), sourceState });
  };
  const checkSource = async (index, side = 'primary') => {
    const source = sources[index];
    const field = side === 'backup' ? 'backupDomain' : 'domain';
    const domain = String(source?.[field] || '').trim();
    if (!domain) return;
    const key = `${source.id || index}:${side}`;
    const requestId = crypto.randomUUID();
    setSourceChecks((current) => ({ ...current, [key]: { domain, requestId, checking: true, addresses: [] } }));
    try {
      const data = await api('/api/dns-sources/resolve', { method: 'POST', body: JSON.stringify({ domain, recordType: value.recordType }) });
      setSourceChecks((current) => current[key]?.requestId === requestId
        ? { ...current, [key]: { domain, checking: false, addresses: data.addresses || [] } } : current);
    } catch (error) {
      setSourceChecks((current) => current[key]?.requestId === requestId
        ? { ...current, [key]: { domain, checking: false, addresses: [], error: error.message || '域名解析失败' } } : current);
    }
  };
  return <EditorGrid className="ops-guard-editor">
    <EditorSection title="托管记录" />
    <Field label="任务名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field>
    <Field label="DNS 服务商账号"><select value={value.accountId} onChange={(e) => patch({ accountId: e.target.value })}><option value="">选择账号</option>{state.dnsAccounts?.filter((item) => item.enabled !== false).map((item) => <option key={item.id} value={item.id}>{item.name} · {PROVIDERS[item.provider] || item.provider}</option>)}</select></Field>
    <Field label="被守护完整域名"><input value={value.domain} onChange={(e) => patch({ domain: e.target.value })} placeholder="node.example.com" /></Field>
    <Field label="记录类型"><select value={value.recordType} onChange={(e) => patch({ recordType: e.target.value })}><option value="A">A · IPv4</option><option value="AAAA">AAAA · IPv6</option></select></Field>
    <Field label="TTL（秒）"><input type="number" min="1" max="86400" value={value.ttl} onChange={(e) => patch({ ttl: e.target.value })} /></Field>
    <Field label="活动解析上限"><input type="number" min="1" max="50" value={value.maxActiveIps} onChange={(e) => patch({ maxActiveIps: e.target.value })} /></Field>

    <EditorSection title="探针检查" />
    <Field label="检查类型"><select value={value.checkType} onChange={(e) => patch({ checkType: e.target.value })}><option value="ping">Ping</option><option value="tcp">TCPing</option></select></Field>
    {value.checkType === 'tcp' ? <Field label="TCP 端口"><input type="number" min="1" max="65535" value={value.port} onChange={(e) => patch({ port: e.target.value })} /></Field> : null}
    <Field label="单探针检查并发"><input type="number" min="1" max="300" value={value.maxParallel} onChange={(e) => patch({ maxParallel: e.target.value })} /></Field>
    <Field label="检查间隔（秒）"><input type="number" min="10" max="86400" value={value.interval} onChange={(e) => patch({ interval: e.target.value })} /></Field>
    <Field label="每轮超时（秒）"><input type="number" min="1" max="60" value={value.timeout} onChange={(e) => patch({ timeout: e.target.value })} /></Field>
    <Field label="检查轮数"><input type="number" min="1" max="10" value={value.checkRounds} onChange={(e) => patch({ checkRounds: e.target.value })} /></Field>
    <Field label="每轮次数"><input type="number" min="1" max="10" value={value.attemptsPerRound} onChange={(e) => patch({ attemptsPerRound: e.target.value })} /></Field>
    <Multi label="负责探针（任意一个成功即正常）" items={state.probes || []} value={value.probeIds || []} onChange={(probeIds) => patch({ probeIds })} secondary={(item) => item.region || item.carrier} searchable selectable />

    <EditorSection title="DDNS 来源域名" />
    <div className={`guard-sources-control ${value.sourcesEnabled === false ? 'is-disabled' : ''}`}><div><strong>域名来源</strong><span>{value.sourcesEnabled === false ? '已关闭 · 来源配置已保留' : '已启用 · 按主备域名补充 IP'}</span></div><Toggle className="ops-source-fallback guard-sources-master" switchControl checked={value.sourcesEnabled !== false} onChange={(sourcesEnabled) => patch({ sourcesEnabled })}>启用域名来源</Toggle><p>关闭后暂停解析和补充来源 IP，保留现有健康解析；活动 IP 检查和备用池补位继续运行。</p></div>
    <div className={`ops-multi ops-sources ${value.sourcesEnabled === false ? 'sources-disabled' : ''}`}><div className="ops-multi-head ops-sources-head"><div><strong>来源域名</strong><span>{sources.length} 个来源</span></div><button type="button" className="ghost ops-add-source" onClick={() => patch({ sources: [...sources, { id: crypto.randomUUID(), name: '', domain: '', backupDomain: '', fallbackOnly: false }] })}><Plus size={14} aria-hidden="true" />添加来源</button></div><div className="ops-source-list">{sources.map((source, index) => { const key = source.id || index; const primaryCheck = sourceChecks[`${key}:primary`]; const backupCheck = sourceChecks[`${key}:backup`]; const sourceStatus = value.sourcesEnabled === false ? { status: 'disabled' } : value.sourceState?.[key]; return <div className="ops-source-item" key={key}><div className="ops-source-header"><input className="ops-source-name" aria-label={`来源 ${index + 1} 名称`} value={source.name || ''} placeholder="来源名称（选填）" onChange={(e) => updateSource(index, { name: e.target.value })} /><div className="ops-source-options"><Toggle className="ops-source-fallback" title="有健康的手动或备用池 IP 时，此来源跳过解析；否则恢复主备来源检查" switchControl checked={(source.fallbackOnly ?? value.sourcesFallbackOnly) === true} onChange={(fallbackOnly) => updateSource(index, { fallbackOnly })}>仅作兜底</Toggle><button type="button" className="icon-button ops-source-delete" title="删除来源" aria-label={`删除来源 ${index + 1}`} onClick={() => patch({ sources: sources.filter((_, current) => current !== index) })}><Trash2 size={16} aria-hidden="true" /></button></div></div><div className="ops-source-row"><div className="ops-source-field"><span>主域名</span><div className="ops-source-domain"><input aria-label={`来源 ${index + 1} 主域名`} value={source.domain || ''} placeholder="主 DDNS 完整域名" onChange={(e) => updateSource(index, { domain: e.target.value })} /><button type="button" className="ghost ops-source-check" disabled={value.sourcesEnabled === false || !source.domain || primaryCheck?.checking} onClick={() => checkSource(index, 'primary')}>{primaryCheck?.checking ? <LoaderCircle size={15} className="ops-source-spinner" aria-hidden="true" /> : <ScanSearch size={15} aria-hidden="true" />}<span>{primaryCheck?.checking ? '检测中' : '检测主'}</span></button></div></div><div className="ops-source-field"><span>备用域名<span className="ops-source-optional">选填</span></span><div className="ops-source-domain"><input aria-label={`来源 ${index + 1} 备用域名`} value={source.backupDomain || ''} placeholder="备用 DDNS 域名（选填）" onChange={(e) => updateSource(index, { backupDomain: e.target.value })} /><button type="button" className="ghost ops-source-check" disabled={value.sourcesEnabled === false || !source.backupDomain || backupCheck?.checking} onClick={() => checkSource(index, 'backup')}>{backupCheck?.checking ? <LoaderCircle size={15} className="ops-source-spinner" aria-hidden="true" /> : <ScanSearch size={15} aria-hidden="true" />}<span>{backupCheck?.checking ? '检测中' : '检测备'}</span></button></div></div></div>{primaryCheck || backupCheck || sourceStatus ? <div className="ops-source-addresses">{primaryCheck?.addresses?.map((address) => <span key={`primary-${address}`}>主 · {address}</span>)}{backupCheck?.addresses?.map((address) => <span key={`backup-${address}`}>备 · {address}</span>)}{primaryCheck?.error ? <em className="warn">主：{primaryCheck.error}</em> : null}{backupCheck?.error ? <em className="warn">备：{backupCheck.error}</em> : null}{sourceStatus ? <em className={`ops-source-status ${sourceStatusTone(sourceStatus)}`}>{sourceStatusLabel(sourceStatus)}</em> : null}</div> : null}</div>; })}</div></div>
    <Toggle checked={value.pruneStale} onChange={(pruneStale) => patch({ pruneStale })}>移除来源已不再提供的旧 IP</Toggle>

    <EditorSection title="备用池补位" />
    <div className="ops-editor-grid guard-pool-settings">
      <div className="guard-pool-setting">
        <Field label="补位方式"><select value={value.poolFillMode || 'repair'} onChange={(e) => patch({ poolFillMode: e.target.value, poolTargetCount: Math.min(Number(value.poolTargetCount) || Number(value.maxActiveIps) || 50, Number(value.maxActiveIps) || 50) })}><option value="repair">故障补位</option><option value="fill">补满指定数量</option></select></Field>
        {value.poolFillMode === 'fill' ? <Field label="目标 IP 数量"><input type="number" min="1" max={value.maxActiveIps || 50} step="1" value={value.poolTargetCount ?? value.maxActiveIps ?? 50} onChange={(e) => patch({ poolTargetCount: e.target.value })} /></Field> : null}
        <div className="guard-notification-hint">{value.poolFillMode === 'fill' ? '按健康 IP 数量补足目标；库存不足先补一部分，后续有库存继续补。调低目标不会删除健康 IP。' : '删除不健康 IP 后补回缺口；库存不足时保留缺口，后续继续补。'}</div>
      </div>
      <div className="guard-pool-setting">
        <Field label="备用池取用方式"><select value={value.poolSelectionMode || 'ordered'} onChange={(e) => patch({ poolSelectionMode: e.target.value, poolRebalanceEnabled: e.target.value === 'balanced' })}><option value="ordered">按顺序取用</option><option value="balanced">均衡取用</option></select></Field>
        <div className="guard-notification-hint">{value.poolSelectionMode === 'balanced'
          ? '按当前来源池占比补位，优先补数量少的池；库存不足或检查失败由其他池补足。'
          : '按选择顺序优先取用，当前池不足或检查失败时由后面的池补足。'}</div>
      </div>
      {value.poolSelectionMode === 'balanced' ? <div className="guard-rebalance-settings">
        <Toggle className="guard-rebalance-toggle" switchControl checked={Boolean(value.poolRebalanceEnabled)} onChange={(poolRebalanceEnabled) => patch({ poolRebalanceEnabled })}>自动调整已有 IP</Toggle>
        {value.poolRebalanceEnabled ? <Field label="自动调整间隔（分钟）"><input type="number" inputMode="numeric" min="1" max="1440" step="1" required value={value.poolRebalanceIntervalMinutes ?? 30} onChange={(e) => patch({ poolRebalanceIntervalMinutes: e.target.value })} /></Field> : null}
        <div className="guard-notification-hint">{value.poolRebalanceEnabled
          ? '保存后安排评估，故障补位优先；新 IP 通过检查并确认远程替换后，健康旧 IP 退回原池。'
          : '仅均衡补充缺口，不调整已有健康 IP。'}</div>
      </div> : null}
    </div>
    <Multi label={value.poolSelectionMode === 'balanced' ? '备用池（均衡取用）' : '备用池（按选择顺序兜底）'} items={(state.ipPools || []).filter((item) => item.enabled !== false)} value={value.poolIds || []} onChange={(poolIds) => patch({ poolIds })} secondary={(item) => `库存 ${item.assetIds?.length || 0} 个 · 当前域名 ${poolCounts.get(item.id) || 0} 个`} searchable selectable />
    <EditorSection title="TG 通知" />
    <Multi label="通知机器人（不选则不通知）" items={state.telegramBots || []} value={value.alertBotIds || []} onChange={(alertBotIds) => patch({ alertBotIds })} secondary={(item) => item.enabled === false ? '已停用' : !item.configured ? '未配置 Token' : !item.userIds?.length ? '未配置接收 ID' : '发送到机器人配置的接收 ID'} emptyLabel="请先在 Telegram 中添加机器人" />
    <div className="guard-notification-hint">删除不健康 IP 时通知，并显示剩余数量；正常检查不通知。</div>
    <Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用 DNS 守护任务</Toggle>
  </EditorGrid>;
}

function PoolEditor({ value, patch, state, onCleanup }) {
  const [thresholdText, setThresholdText] = useState((value.alertThresholds || []).join(' '));
  const setThresholds = (text) => { setThresholdText(text); patch({ alertThresholds: [...new Set(text.split(/[,，\s]+/).map(Number).filter((item) => Number.isInteger(item) && item >= 0))].sort((a, b) => b - a) }); };
  return <EditorGrid className="ops-pool-editor">
    <EditorSection title="分配规则" />
    <Field label="备用池名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field>
    <Multi label="检测探针（必选，最多 20 个）" items={state.probes || []} value={value.probeIds || []} onChange={(probeIds) => patch({ probeIds })} secondary={(probe) => [STATUS[probe.status] || probe.status, probe.enabled === false ? '已停用' : '', probe.region, probe.carrier].filter(Boolean).join(' · ')} searchable emptyLabel="请先在探针管理中添加探针" />
    <div className="guard-notification-hint">请为 IPv4 / IPv6 地址选择具有对应网络连通性的探针。清理检测只使用本池绑定的探针，不会自动选择其他在线探针。</div>
    <Field label="DNS 守护取用"><div className="ops-pool-follow">跟随守护设置</div></Field>
    <Field label="故障切换取用"><select value={value.allocationMode} onChange={(e) => patch({ allocationMode: e.target.value })}><option value="one">每次取一个</option><option value="count">每次取指定数量</option><option value="all">取全部可用 IP</option></select></Field>
    {value.allocationMode === 'count' ? <Field label="取用数量"><input type="number" min="1" value={value.allocationCount} onChange={(e) => patch({ allocationCount: e.target.value })} /></Field> : null}
    <Field label="选择顺序"><select value={value.selectionMode} onChange={(e) => patch({ selectionMode: e.target.value })}><option value="ordered">固定顺序</option><option value="random">随机</option></select></Field>
    <Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用备用池并允许新分配</Toggle>

    <EditorSection title="库存" />
    <Field label="直接批量加入 IP" full><textarea className="ops-batch-ip-input" rows="7" value={value.newAssetAddresses || ''} onChange={(e) => patch({ newAssetAddresses: e.target.value })} placeholder={'每行一个，也支持空格或逗号分隔\n1.1.1.1\n2001:db8::1'} /></Field>
    <Multi label="已有 IP 资产" items={state.ipAssets || []} value={value.assetIds || []} onChange={(assetIds) => patch({ assetIds })} secondary={(item) => item.address} searchable selectable />
    {value.id ? <div className="ops-pool-cleanup"><button type="button" className="ghost danger-text-button" disabled={!state.ipPools?.find((item) => item.id === value.id)?.assetIds?.length} onClick={() => onCleanup(value)}>删除本池空闲 IP</button></div> : null}

    <EditorSection title="Telegram 库存预警" />
    <Toggle checked={value.alertEnabled} onChange={(alertEnabled) => patch({ alertEnabled })}>启用库存下降通知</Toggle>
    {value.alertEnabled ? <><Field label="预警数量"><input value={thresholdText} onChange={(e) => setThresholds(e.target.value)} placeholder="5 3 1 0" /></Field><Multi label="发送机器人" items={state.telegramBots || []} value={value.alertBotIds || []} onChange={(alertBotIds) => patch({ alertBotIds })} secondary={(item) => item.enabled === false ? '已停用' : !item.configured ? '未配置 Token' : !item.userIds?.length ? '未配置接收 ID' : '使用机器人配置的接收 ID'} emptyLabel="还没有机器人" /></> : null}
    <Field label="备注（选填）" full><textarea value={value.note} onChange={(e) => patch({ note: e.target.value })} /></Field>
  </EditorGrid>;
}

function EditorSection({ title }) { return <div className="ops-editor-section"><strong>{title}</strong></div>; }

function sourceStatusLabel(current) {
  if (!current) return '未解析';
  if (current.status === 'synced' && current.failedValues?.length) return `已同步 · ${current.failedValues.length} 个 IP 待复检`;
  const labels = { resolving: '正在解析', checking: '等待探针检查', resolve_error: '解析失败 · 待重试',
    probe_failed: '检查失败 · 待重试', disabled: '域名来源已禁用', capacity: '达到 IP 上限', ready: '检查通过 · 待写入', fallback_idle: '兜底待命 · 已有其他健康 IP' };
  return labels[current.status] || (current.pending ? '待重试' : current.activeSide === 'backup' ? '备用来源已同步' : '主来源已同步');
}

function sourceStatusTone(current) {
  if (current?.status === 'disabled') return 'muted';
  if (current?.status === 'fallback_idle') return 'ok';
  return !current || current.pending || current.failedValues?.length || ['resolving', 'checking', 'capacity', 'ready'].includes(current.status) ? 'warn' : 'ok';
}

function GuardDetails({ guard, runs, Dialog, onClose, onCheck, onManage }) {
  const latest = runs[0];
  const sourceOwned = new Set(guard.sourceOwnedValues || []);
  const owned = new Set(guard.ownedValues || []);
  return <Dialog title={guard.name} className="ops-guard-dialog" wide onClose={onClose} footer={<><button className="ghost" onClick={onManage}>管理远程 IP</button><div className="dialog-actions"><button className="ghost" onClick={onClose}>关闭</button><button className="primary" disabled={Boolean(guard.cycle)} onClick={onCheck}>检查并修复</button></div></>}><div className="guard-detail-summary"><div><span>当前状态</span><strong>{STATUS[guard.status] || guard.status}</strong></div><div><span>活动解析</span><strong>{guard.currentValues?.length || 0} / {guard.maxActiveIps || 50}</strong></div><div><span>最近检查</span><strong>{formatTime(guard.lastCheckAt)}</strong></div></div><div className="guard-detail-section"><strong>服务商当前记录</strong><div className="guard-ip-grid">{guard.currentValues?.length ? guard.currentValues.map((address) => <div key={address}><i className="ops-dot ok" /><span>{address}</span><em>{sourceOwned.has(address) ? '域名来源' : owned.has(address) ? '备用池' : '手工/外部'}</em></div>) : <p>尚未读取到记录</p>}</div></div><div className="guard-detail-section"><strong>DDNS 来源状态</strong><div className="guard-source-status">{guard.sources?.length ? guard.sources.map((source) => { const current = guard.sourcesEnabled === false ? { status: 'disabled' } : guard.sourceState?.[source.id || source.domain]; return <div key={source.id || source.domain}><div><strong>{source.name || source.domain}</strong><span>主：{source.domain}{source.backupDomain ? ` · 备：${source.backupDomain}` : ''}</span></div><em className={sourceStatusTone(current)}>{sourceStatusLabel(current)}</em>{current?.lastError ? <p>{current.lastError}</p> : null}</div>; }) : <p>未配置来源域名</p>}</div></div><div className="guard-detail-section"><strong>最近执行</strong>{latest ? <div className="guard-run"><span>{formatTime(latest.finishedAt)} · {STATUS[latest.status] || latest.status}</span><p>{latest.message}</p>{latest.failedValues?.length ? <em>故障：{latest.failedValues.join(', ')}</em> : null}</div> : <div className="guard-run"><p>尚无执行记录</p></div>}</div>{guard.lastError ? <div className="guard-error">{guard.lastError}</div> : null}</Dialog>;
}

function AccountEditor({ value, patch, api, toast }) {
  const [revealing, setRevealing] = useState(false);
  const loadedAccountId = useRef('');
  const revealCredentials = async () => {
    if (!value.id || !value.configured) return value.credentials || {};
    setRevealing(true);
    try {
      const data = await api(`/api/dns-accounts/${value.id}/credentials`);
      patch({ credentials: data.credentials || {} });
      return data.credentials || {};
    } catch (error) {
      toast(error.message);
      return {};
    } finally {
      setRevealing(false);
    }
  };
  useEffect(() => {
    if (!value.id || !value.configured || loadedAccountId.current === value.id) return;
    loadedAccountId.current = value.id;
    revealCredentials();
  }, [api, value.id, value.configured]);
  return <EditorGrid><Field label="账号名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field><Field label="服务商"><select value={value.provider} onChange={(e) => patch({ provider: e.target.value, credentials: {}, configured: false })}>{Object.entries(PROVIDERS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>{credentialFields(value, patch, revealCredentials, revealing)}<Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用账号</Toggle></EditorGrid>;
}

function credentialFields(value, patch, revealCredentials, revealing = false) {
  const update = (key, next) => patch({ credentials: { ...(value.credentials || {}), [key]: next } });
  const reveal = async (key) => (await revealCredentials())?.[key] || '';
  const placeholder = value.configured && revealing ? '正在读取已保存值' : '';
  if (value.provider === 'cloudflare') return <Field label="API Token" full><SecretInput value={value.credentials?.apiToken || ''} onChange={(next) => update('apiToken', next)} onReveal={() => reveal('apiToken')} placeholder={placeholder} /></Field>;
  if (value.provider === 'tencent') return <><Field label="Secret ID"><SecretInput value={value.credentials?.secretId || ''} onChange={(next) => update('secretId', next)} onReveal={() => reveal('secretId')} /></Field><Field label="Secret Key"><SecretInput value={value.credentials?.secretKey || ''} onChange={(next) => update('secretKey', next)} onReveal={() => reveal('secretKey')} /></Field></>;
  if (value.provider === 'dnspod') return <><Field label="DNSPod Token ID"><SecretInput value={value.credentials?.tokenId || ''} onChange={(next) => update('tokenId', next)} onReveal={() => reveal('tokenId')} /></Field><Field label="DNSPod Token Secret"><SecretInput value={value.credentials?.tokenSecret || ''} onChange={(next) => update('tokenSecret', next)} onReveal={() => reveal('tokenSecret')} /></Field></>;
  if (value.provider === 'godaddy') return <><Field label="API Key"><SecretInput value={value.credentials?.apiKey || ''} onChange={(next) => update('apiKey', next)} onReveal={() => reveal('apiKey')} /></Field><Field label="API Secret"><SecretInput value={value.credentials?.apiSecret || ''} onChange={(next) => update('apiSecret', next)} onReveal={() => reveal('apiSecret')} /></Field></>;
  if (value.provider === 'porkbun') return <><Field label="API Key"><SecretInput value={value.credentials?.apiKey || ''} onChange={(next) => update('apiKey', next)} onReveal={() => reveal('apiKey')} /></Field><Field label="Secret API Key"><SecretInput value={value.credentials?.secretApiKey || ''} onChange={(next) => update('secretApiKey', next)} onReveal={() => reveal('secretApiKey')} /></Field></>;
  if (value.provider === 'cloudns') return <><Field label="Auth ID"><SecretInput value={value.credentials?.authId || ''} onChange={(next) => update('authId', next)} onReveal={() => reveal('authId')} /></Field><Field label="Auth Password"><SecretInput value={value.credentials?.authPassword || ''} onChange={(next) => update('authPassword', next)} onReveal={() => reveal('authPassword')} /></Field></>;
  if (value.provider === 'callback' || ['aliyun_esa','baidu','namecheap','namesilo','dynadot','dnsla','era','tndns','gcore','edgeone','ns1','rainyun','dynv6','vercel','spaceship'].includes(value.provider)) return <><Field label="HTTPS API 地址" full><input value={value.credentials?.endpoint || ''} onChange={(e) => update('endpoint', e.target.value)} placeholder="https://example.com/ddns" /></Field><Field label="访问令牌 / API Key" full><SecretInput value={value.credentials?.token || ''} onChange={(next) => update('token', next)} onReveal={() => reveal('token')} /></Field><Field label="自定义请求头（JSON）" full><textarea rows="3" value={value.credentials?.headers || ''} onChange={(e) => update('headers', e.target.value)} placeholder='{"Authorization":"Bearer ..."}' /></Field></>;
  return <><Field label="Access Key"><SecretInput value={value.credentials?.accessKey || ''} onChange={(next) => update('accessKey', next)} onReveal={() => reveal('accessKey')} /></Field><Field label="Secret Key"><SecretInput value={value.credentials?.secretKey || ''} onChange={(next) => update('secretKey', next)} onReveal={() => reveal('secretKey')} /></Field></>;
}

function BotEditor({ value, patch, state, api, toast }) {
  const features = TELEGRAM_FEATURES.map(([id, name]) => ({ id, name }));
  const selections = telegramBotSelections(value, state.automationTasks);
  const loadedBotId = useRef('');
  const revealToken = async () => {
    if (!value.id || !value.configured) return '';
    try {
      const data = await api(`/api/telegram-bots/${value.id}/token`);
      patch({ token: data.token || '' });
      return data.token || '';
    } catch (error) {
      toast(error.message);
      return '';
    }
  };
  useEffect(() => {
    if (!value.id || !value.configured || loadedBotId.current === value.id) return;
    loadedBotId.current = value.id;
    revealToken();
  }, [api, value.id, value.configured]);
  return <EditorGrid><Field label="机器人名称" full><input value={value.name} onChange={(e) => patch({ name: e.target.value })} placeholder="例如：运维机器人" /></Field><Field label="Bot Token" full><SecretInput value={value.token} onChange={(token) => patch({ token })} onReveal={revealToken} placeholder={value.configured ? '正在读取已保存 Token' : 'BotFather Token'} /></Field><Field label="授权用户 / 通知群 ID" full><textarea rows="5" value={value.userIds} onChange={(e) => patch({ userIds: e.target.value })} placeholder={'每行一个 ID\n用户 ID：123456789\n通知群 ID：-1001234567890'} /></Field><Field label="角色分配" full><textarea rows="5" value={value.rolesText} onChange={(e) => patch({ rolesText: e.target.value })} placeholder={'每行：用户ID=角色\n角色：owner / admin / operator / approver / viewer / auditor'} /></Field>
    <div className="tg-feature-picker"><Multi label="TG 可用管理功能" items={features} value={telegramScopes(value)} onChange={(menuScopes) => patch({ menuScopes, menuScopeVersion: 2, menuScopeCatalog: features.map(item => item.id) })} selectable /></div>
    <div className="guard-notification-hint">全部取消即关闭所有管理入口。各任务的通知机器人独立设置，可只收通知、不开放管理。新增管理功能会自动勾选，手动取消的现有功能保持取消。</div>
    <Multi label="允许执行的自动化任务" items={state.automationTasks} value={selections.automationTaskIds} onChange={(automationTaskIds) => patch({ automationTaskIds, automationTaskCatalog: (state.automationTasks || []).map(task => task.id) })} searchable selectable /><div className="guard-notification-hint">新增自动化任务会自动勾选，手动取消的现有任务保持取消。</div><Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用机器人</Toggle></EditorGrid>;
}

function SecretInput({ value, onChange, onReveal, placeholder = '' }) {
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const toggle = async () => {
    if (!visible && !value && onReveal) {
      setLoading(true);
      try { await onReveal(); } finally { setLoading(false); }
    }
    setVisible((current) => !current);
  };
  return <div className="password-field ops-secret-field"><input type={visible ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete="off" /><button type="button" className="icon-button password-toggle" onClick={toggle} title={visible ? '隐藏' : '查看'} disabled={loading}>{visible ? <EyeOffIcon /> : <EyeIcon />}</button></div>;
}

function EyeIcon() { return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6z" /><circle cx="12" cy="12" r="3" /></svg>; }
function EyeOffIcon() { return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M3 3l18 18" /><path d="M10.6 10.6A3 3 0 0012 15a3 3 0 002.4-4.8" /><path d="M6.7 6.8C4.2 8.5 2.5 12 2.5 12s3.5 6 9.5 6c2 0 3.7-.5 5.2-1.3" /><path d="M9.9 4.5A11 11 0 0112 4c6 0 9.5 6 9.5 6a18 18 0 01-2.6 3.5" /></svg>; }

function BindingEditor({ value, patch, state }) {
  const addressRecord = ['A', 'AAAA'].includes(value.recordType);
  return <EditorGrid>
    <Field label="绑定名称"><input value={value.name} onChange={(e) => patch({ name: e.target.value })} /></Field>
    <Field label="服务商账号"><select value={value.accountId} onChange={(e) => patch({ accountId: e.target.value })}><option value="">请选择</option>{state.dnsAccounts?.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
    <Field label="完整域名" full><input value={value.domain} onChange={(e) => patch({ domain: e.target.value })} placeholder="例如：www.example.com" /></Field>
    <Field label="记录类型"><select value={value.recordType} onChange={(e) => patch({ recordType: e.target.value })}><option>A</option><option>AAAA</option><option>CNAME</option><option>TXT</option><option>NS</option><option>CAA</option></select></Field>
    <Field label="TTL"><input type="number" value={value.ttl} onChange={(e) => patch({ ttl: e.target.value })} /></Field>
    {addressRecord ? <Field label="更新方式"><select value={value.updateMode} onChange={(e) => patch({ updateMode: e.target.value })}><option value="append">追加 IP</option><option value="managed_replace">覆盖托管值</option><option value="replace">完全替换</option></select></Field> : null}
    {addressRecord ? <Field label={`${value.recordType} 记录值（每行一个）`} full><textarea rows="7" value={(value.backupIps || []).join?.('\n') || value.backupIps || ''} onChange={(e) => patch({ backupIps: e.target.value.split(/[,，\n]+/).map((item) => item.trim()).filter(Boolean) })} placeholder={value.recordType === 'AAAA' ? '2001:db8::1' : '1.1.1.1'} /></Field> : <Field label={value.recordType === 'CNAME' ? '记录值（单个域名）' : '记录值（每行一个）'} full><textarea rows="7" value={(value.recordValues || []).join?.('\n') || value.recordValues || ''} onChange={(e) => patch({ recordValues: e.target.value.split(/\n+/).map((item) => item.trim()).filter(Boolean) })} /></Field>}
    <Toggle checked={value.enabled} onChange={(enabled) => patch({ enabled })}>启用解析绑定</Toggle>
  </EditorGrid>;
}

function EditorGrid({ children, className = '' }) { return <div className={`ops-editor-grid ${className}`.trim()}>{children}</div>; }
function Field({ label, children, full }) { return <label className={full ? 'ops-field full' : 'ops-field'}><span>{label}</span>{children}</label>; }
function Toggle({ checked, onChange, children, className = '', switchControl = false, title }) { return <label className={`ops-toggle ${className}`} title={title}><input type="checkbox" role={switchControl ? 'switch' : undefined} checked={Boolean(checked)} onChange={(e) => onChange(e.target.checked)} /><span>{children}</span></label>; }
function Multi({ label, items = [], value = [], onChange, secondary, searchable = false, selectable = false, emptyLabel = '没有匹配项' }) {
  const [query, setQuery] = useState('');
  const normalized = query.trim().toLowerCase();
  const visibleItems = normalized ? items.filter((item) => [item.name, item.address, secondary?.(item)].some((text) => String(text || '').toLowerCase().includes(normalized))) : items;
  const visibleIds = visibleItems.map((item) => item.id);
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => value.includes(id));
  return <div className="ops-multi"><div className="ops-multi-head"><strong>{label}</strong><span>{label.includes('探针') && !value.length ? '无探针 · ' : ''}已选 {value.length} / {items.length}</span></div>{searchable || selectable ? <div className="ops-multi-tools">{searchable ? <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="搜索名称或 IP" /> : null}{selectable ? <><button type="button" className="ghost" disabled={!visibleIds.length} onClick={() => onChange(allVisibleSelected ? value.filter((id) => !visibleIds.includes(id)) : [...new Set([...value, ...visibleIds])])}>{allVisibleSelected ? '取消当前' : '全选当前'}</button><button type="button" className="ghost" disabled={!value.length} onClick={() => onChange([])}>取消全部选择</button></> : null}</div> : null}<div className="ops-multi-options">{visibleItems.length ? visibleItems.map((item) => <label key={item.id}><input type="checkbox" checked={value.includes(item.id)} onChange={() => onChange(value.includes(item.id) ? value.filter((id) => id !== item.id) : [...value, item.id])} /><span>{item.name || item.address}<em>{secondary?.(item)}</em></span></label>) : <span className="ops-multi-empty">{emptyLabel}</span>}</div></div>;
}

function resourceFor(type) { return ({ probe: 'probes', target: 'probe-targets', guard: 'dns-guards', asset: 'ip-assets', pool: 'ip-pools', account: 'dns-accounts', binding: 'dns-bindings', policy: 'failover-policies', bot: 'telegram-bots' })[type]; }
function typeLabel(type) { return ({ probe: '探针', target: '检查目标', guard: 'DNS 守护任务', asset: 'IP 资产', pool: '备用池', account: 'DNS 账号', binding: '解析绑定', policy: '切换策略', bot: 'Telegram 机器人' })[type]; }
function normalizeDraft(type, value) { const draft = { ...structuredClone(EMPTY[type]), ...structuredClone(value) }; if (type === 'target') { delete draft.failureThreshold; delete draft.recoveryThreshold; } if (type === 'guard') { draft.sources = Array.isArray(draft.sources) ? draft.sources.map((source) => ({ ...source, fallbackOnly: (source.fallbackOnly ?? draft.sourcesFallbackOnly) === true })) : []; draft.sourcesFallbackOnly = false; draft.probeIds = Array.isArray(draft.probeIds) ? draft.probeIds : []; draft.poolIds = Array.isArray(draft.poolIds) ? draft.poolIds : []; } if (type === 'asset') draft.labels = (value.labels || []).join(', '); if (type === 'pool') { draft.probeIds = Array.isArray(draft.probeIds) ? draft.probeIds : []; delete draft.alertChatIds; if (!['ordered', 'random'].includes(draft.selectionMode)) draft.selectionMode = 'ordered'; draft.assetIds = Array.isArray(draft.assetIds) ? draft.assetIds : []; draft.alertThresholds = Array.isArray(draft.alertThresholds) ? draft.alertThresholds : []; draft.alertBotIds = Array.isArray(draft.alertBotIds) ? draft.alertBotIds : []; } if (type === 'account') draft.credentials = {}; if (type === 'bot') { Object.assign(draft, telegramBotSelections(value)); draft.name = value.name || ''; draft.token = ''; draft.userIds = (value.userIds || []).join('\n'); draft.rolesText = Object.entries(value.roles || {}).map(([id, role]) => `${id}=${role}`).join('\n'); } return draft; }
function serializeDraft(type, value) { const draft = structuredClone(value); if (type === 'target') { delete draft.failureThreshold; delete draft.recoveryThreshold; } if (type === 'guard') { draft.sources = Array.isArray(draft.sources) ? draft.sources.filter((item) => item.domain?.trim()).map((source) => ({ ...source, fallbackOnly: (source.fallbackOnly ?? draft.sourcesFallbackOnly) === true })) : []; draft.sourcesFallbackOnly = false; draft.probeIds = Array.isArray(draft.probeIds) ? draft.probeIds : []; draft.poolIds = Array.isArray(draft.poolIds) ? draft.poolIds : []; } if (type === 'asset') draft.labels = String(draft.labels || '').split(/[,，\n]+/).map((item) => item.trim()).filter(Boolean); if (type === 'pool') { draft.probeIds = Array.isArray(draft.probeIds) ? draft.probeIds : []; delete draft.alertChatIds; draft.alertThresholds = Array.isArray(draft.alertThresholds) ? draft.alertThresholds : []; draft.alertBotIds = Array.isArray(draft.alertBotIds) ? draft.alertBotIds : []; } if (type === 'bot') { draft.userIds = String(draft.userIds || '').split(/[,，\n]+/).map((item) => item.trim()).filter(Boolean); draft.roles = Object.fromEntries(String(draft.rolesText || '').split(/\n+/).map((line) => line.split('=').map((part) => part.trim())).filter(([id, role]) => id && role)); } return draft; }
function countFor(section, state) {
  if (section === 'dynamic') return state.dynamicGuardsCount ?? state.dynamicGuards?.length ?? 0;
  const key = { nodes: 'probes', targets: 'probeTargets', guards: 'dnsGuards', dynamic: 'dynamicGuards', policies: 'failoverPolicies', incidents: 'incidents', bots: 'telegramBots', assets: 'ipAssets', pools: 'ipPools', usage: 'ipUsageRecords', accounts: 'dnsAccounts', bindings: 'dnsBindings', changes: 'dnsChanges' }[section];
  return state.orchestrationSummary?.counts[key] ?? state[key]?.length ?? 0;
}
function summary(tab, state) {
  const current = state.orchestrationSummary;
  if (current) {
    if (tab === 'probes') return `${current.onlineProbes} 个在线探针 · ${current.activeIncidents} 个活动事件`;
    if (tab === 'pools') return `${current.counts.ipAssets} 个可用 IP · ${current.counts.ipUsageRecords} 条使用记录`;
    if (tab === 'telegram') return `${current.enabledBots} 个运行中机器人`;
    return `${current.counts.dnsAccounts} 个账号 · ${current.counts.dnsBindings} 条解析绑定`;
  }
  if (tab === 'probes') return `${state.probes?.filter((item) => item.status === 'online').length || 0} 个在线探针 · ${state.incidents?.filter((item) => !['succeeded', 'recovered', 'rolled_back'].includes(item.status)).length || 0} 个活动事件`; if (tab === 'pools') return `${state.ipAssets?.length || 0} 个可用 IP · ${state.ipUsageRecords?.length || 0} 条使用记录`; if (tab === 'telegram') return `${state.telegramBots?.filter((item) => item.enabled && item.configured).length || 0} 个运行中机器人`; return `${state.dnsAccounts?.length || 0} 个账号 · ${state.dnsBindings?.length || 0} 条解析绑定`;
}
function allocationLabel(item) { return `DNS 守护跟随规则 · 故障切换${item.allocationMode === 'all' ? '取全部' : item.allocationMode === 'count' ? `取 ${item.allocationCount} 个` : '取一个'}`; }
function assetSubtitle(item) { return [item.name && item.name !== item.address ? item.address : '', item.region, item.carrier].filter(Boolean).join(' · '); }
function targetSubtitle(item) { const rounds = Number(item.checkRounds) || 3; const perRound = Number(item.attemptsPerRound) || 3; const expectedAttempts = rounds * perRound; const observations = Object.values(item.observations || {}).sort((a, b) => Date.parse(b.checkedAt || 0) - Date.parse(a.checkedAt || 0)); const latest = observations[0]; const result = !latest ? '尚未检查' : latest.ok ? `第 ${latest.successfulRound || 1} 轮第 ${latest.successfulAttempt || 1} 次成功` : latest.attempts === expectedAttempts ? `${expectedAttempts} 次全部失败` : '等待探针升级'; return `${item.checkType === 'ping' ? 'PING' : `TCP:${item.port}`} · ${item.address || '未填写地址'} · ${probeCountLabel(item.probeIds)} · ${rounds}轮×${perRound}次 · ${result} · ${formatTime(item.lastCheckAt)}`; }
function probeVersionCurrent(version) { return supportsPoolHealthCheck(version); }
function probeVersionLabel(version) { return version ? `${version}${probeVersionCurrent(version) ? '' : '（需升级）'}` : '未接入'; }
function updateModeLabel(mode) { return ({ append: '追加 IP', managed_replace: '覆盖托管值', replace: '完全替换' })[mode] || mode; }
function formatTime(value) { if (!value) return '-'; return new Date(value).toLocaleString('zh-CN', { hour12: false }); }
