import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from 'xterm';
import { FitAddon } from '@xterm/addon-fit';
import { parsePerServerInputLines } from '../shared/command-input.js';
import { openAuthenticatedWebSocket } from '../shared/websocket-client.js';
import { workspaceSearchPlaceholder } from '../shared/workspace-search.js';
import { filterPickerServers } from '../shared/server-picker-search.js';
import { workspaceResultPreviews, mergeCommandDelta } from '../shared/command-output.js';
import { BookOpen, CalendarClock, Webhook, ShieldCheck, Wallet, MessagesSquare, Cloud } from 'lucide-react';
import { HISTORY_LABELS } from './HistoryRecords.jsx';
import Dialog from './Dialog.jsx';
import ServerGroupExportDialog from './ServerGroupExportDialog.jsx';
import { copyNoteText } from './note-clipboard.js';
import { copyName } from './copy-name.js';
import { ORCHESTRATION_ORDERS, mergeDisplayOrders, orderedRecords, recordsInDisplayOrder } from '../shared/orchestration-order.js';
import { startPolling } from '../shared/polling.js';
import GuardSortableList from './GuardSortableList.jsx';
import { trackMobileViewport } from './mobile-viewport.js';
import { canAutoFocusTerminal, isTerminalSubmitKey, terminalCopyText } from './terminal-interaction.js';
import SettingsDialog, { HistoryBrowser } from './SettingsDialog.jsx';
import { readWorkspaceLocation, saveWorkspaceLocation } from './workspace-location.js';
const OrchestrationWorkspace = lazy(() => import('./OrchestrationWorkspace.jsx'));
const RenewalWorkspace = lazy(() => import('./RenewalWorkspace.jsx'));
const CloudWorkspace = lazy(() => import('./CloudWorkspace.jsx'));
const NotesWorkspace = lazy(() => import('./NotesWorkspace.jsx'));
const WebhookWorkspace = lazy(() => import('./WebhookWorkspace.jsx'));
const AuthenticatorWorkspace = lazy(() => import('./AuthenticatorWorkspace.jsx'));
const EpayWorkspace = lazy(() => import('./EpayWorkspace.jsx'));
const TgHostingWorkspace = lazy(() => import('./TgHostingWorkspace.jsx'));

const copyPasswordMissing = draft => Boolean(draft.passwordCopyError && !draft.password?.trim());
const EMPTY_AUTOMATION_TASKS = [];
const CONFIG_TAB_VIEWS = { servers: ['groups', 'servers', 'proxies'], commands: ['commands'], automation: ['automationTasks'], proxies: ['proxies'] };

const EMPTY_SERVER = {
  id: '',
  name: '',
  host: '',
  port: 22,
  username: 'root',
  password: '',
  groupId: 'group-default',
  proxyId: '',
  note: ''
};
const EMPTY_RESULTS = [];

const EMPTY_COMMAND = {
  id: '',
  name: '',
  command: ''
};

const EMPTY_AUTOMATION_TASK = {
  id: '', name: '', username: 'root', port: 22, password: '', proxyId: '',
  concurrency: 100, connectTimeout: 15, stepTimeout: 120, retryCount: 0,
  steps: [{ id: crypto.randomUUID(), type: 'command', label: '主命令', value: '', timeout: 120 }]
};

const EMPTY_PROXY = {
  id: '',
  name: '',
  type: 'http',
  host: '',
  port: 1080,
  username: '',
  password: ''
};

const EMPTY_GROUP = {
  id: '',
  name: '',
  note: ''
};

const EMPTY_BATCH_INPUT_DIALOG = {
  open: false,
  mode: 'choice',
  value: '',
  awaitingServerIds: [],
  signature: ''
};

const EMPTY_QUICK_IMPORT_DIALOG = {
  open: false,
  hosts: '',
  name: '',
  port: 22,
  username: 'root',
  password: '',
  groupName: ''
};

const INTERACTIVE_KEYWORDS_STORAGE_KEY = 'nurossh-interactive-keywords';
const DEFAULT_INTERACTIVE_KEYWORDS = ['请', '请输入', '请选择', '按回车'];

const TABS = [
  { key: 'servers', label: '服务器', icon: ServerIcon },
  { key: 'commands', label: '命令中心', icon: CommandIcon },
  { key: 'webhooks', label: 'Webhook 任务', icon: Webhook },
  { key: 'automation', label: '自动化任务', icon: AutomationIcon },
  { key: 'proxies', label: '代理网络', icon: ProxyIcon },
  { key: 'probes', label: '探针管理', icon: ProbeIcon },
  { key: 'pools', label: '备用 IP 池', icon: PoolIcon },
  { key: 'cloud', label: '自动补机', icon: Cloud },
  { key: 'dns', label: '解析管理', icon: DnsIcon },
  { key: 'renewals', label: '续费管理', icon: CalendarClock },
  { key: 'telegram', label: 'Telegram', icon: TelegramIcon },
  { key: 'notes', label: '笔记', icon: BookOpen },
  { key: 'authenticator', label: '2FA 验证器', icon: ShieldCheck },
  { key: 'epay', label: '易支付', icon: Wallet },
  { key: 'tgHosting', label: 'TG 托管', icon: MessagesSquare }
];

const TERMINAL_SESSIONS_STORAGE_KEY = 'nurossh-terminal-sessions';
const ACTIVE_TERMINAL_STORAGE_KEY = 'nurossh-active-terminal-id';
const BATCH_INPUT_SERVER_BUTTON_LIMIT = 12;
const LOCAL_SHELL_PROMPT_PATTERNS = [
  /^[^@\s]+@[^:\s]+(?::.*)?[#$]\s*$/,
  /^\[[^@\]]+@[^ \]]+[^\]]*\][#$]\s*$/,
  /^[A-Za-z]:\\.*>\s*$/
];

function sanitizeInteractiveKeywords(items, { fallbackToDefault = true } = {}) {
  const cleaned = Array.isArray(items)
    ? items
        .map((item) => String(item || '').trim())
        .filter(Boolean)
    : [];
  return cleaned.length || !fallbackToDefault ? cleaned : DEFAULT_INTERACTIVE_KEYWORDS;
}

function parseInteractiveKeywordsText(value, options) {
  return sanitizeInteractiveKeywords(String(value || '').split(/\r?\n/), options);
}

function looksLikeQuickImportHostToken(value) {
  const token = String(value || '').trim().replace(/^\[|\]$/g, '');
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(token)) {
    return token.split('.').every((part) => Number(part) >= 0 && Number(part) <= 255);
  }
  if (/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(token)) {
    return true;
  }
  return token.includes(':') && /^[a-f0-9:]+$/i.test(token);
}

function parseQuickImportHosts(value) {
  const seen = new Set();
  return String(value || '')
    .split(/\r?\n|[,，;；]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const tokens = line.match(/[^\s,，|]+/g) || [];
      return tokens.find(looksLikeQuickImportHostToken) || tokens[0] || '';
    })
    .map((host) => host.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean)
    .filter((host) => {
      const key = host.toLowerCase();
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function formatImportField(value) {
  const text = String(value ?? '').trim();
  if (!text) {
    return '';
  }
  if (!/[\s,|]/.test(text)) {
    return text;
  }
  if (!text.includes('"')) {
    return `"${text}"`;
  }
  if (!text.includes("'")) {
    return `'${text}'`;
  }
  return `"${text.replace(/"/g, '')}"`;
}

function readInteractiveKeywords() {
  try {
    const raw = localStorage.getItem(INTERACTIVE_KEYWORDS_STORAGE_KEY);
    const parsed = JSON.parse(raw || '[]');
    return sanitizeInteractiveKeywords(parsed);
  } catch (_error) {
    return DEFAULT_INTERACTIVE_KEYWORDS;
  }
}

function formatTerminalSessionTitle(serverName, instanceNo = 0) {
  return instanceNo > 0 ? `${serverName}(${instanceNo})` : serverName;
}

function cleanTerminalOutput(value) {
  const normalized = String(value || '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/(?:^|\r?\n).*__NUROSSH_EXIT__.*(?:\r?\n|$)/g, '\n')
    .replace(/(?:^|\r?\n).*printf '\\n__NUROSSH_EXIT__:%s\\n' \"\\\$\\?\".*(?:\r?\n|$)/g, '\n')
    .replace(/(?:^|\r?\n).*(?:__NUROSSH_STATUS=\$\?|__NUROSSH_FINAL_STATUS=|unset __NUROSSH_STATUS|unset -f __nurossh_run|exit "\$__NUROSSH_FINAL_STATUS"|exit "\$__NUROSSH_STATUS").*(?:\r?\n|$)/g, '\n')
    .replace(/\r/g, '');

  const lines = normalized.split('\n');
  const cleanedLines = [];
  let skippingWrapperDefinition = false;

  for (const rawLine of lines) {
    const line = String(rawLine || '');
    const trimmed = line.trim();

    if (
      /(?:^|\s)__nurossh_run\(\)\s*\{$/.test(trimmed) ||
      /(?:^|\s)__nurossh_run\s*$/.test(trimmed)
    ) {
      skippingWrapperDefinition = trimmed.endsWith('{');
      continue;
    }

    if (skippingWrapperDefinition) {
      if (/^>\s*}\s*$/.test(trimmed) || trimmed === '}') {
        skippingWrapperDefinition = false;
      }
      continue;
    }

    if (
      /^>\s*$/.test(trimmed) ||
      /^>\s*}\s*$/.test(trimmed) ||
      /^root@localhost:.*#\s*$/.test(trimmed) ||
      /^logout\s*$/.test(trimmed)
    ) {
      continue;
    }

    cleanedLines.push(line);
  }

  return cleanedLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

function getLastNonEmptyOutputLine(value) {
  const lines = String(value || '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] || '';
}

function looksLikeLocalShellPrompt(value) {
  const line = String(value || '').trim();
  return LOCAL_SHELL_PROMPT_PATTERNS.some((pattern) => pattern.test(line));
}

function reconcileExecutionResults(items) {
  return (Array.isArray(items) ? items : []).map((item) => {
    if (!item || item.status === 'done' || item.status === 'error') {
      return item;
    }
    const output = cleanTerminalOutput([item.stdout, item.stderr, item.error].filter(Boolean).join('\n'));
    const lastLine = getLastNonEmptyOutputLine(output);
    const hasWrapperCleanupTrace = /__NUROSSH_STATUS=\$\?|__NUROSSH_FINAL_STATUS=|unset -f __nurossh_run|logout/.test(output);
    if ((item.inputRequestCount > 0 || hasWrapperCleanupTrace) && looksLikeLocalShellPrompt(lastLine)) {
      return {
        ...item,
        ok: !item.error,
        status: 'done',
        exitCode: Number.isFinite(item.exitCode) ? item.exitCode : 0,
        awaitingInput: false
      };
    }
    return item;
  });
}

function formatExecutionResultOutput(resultItem, serverItem, commandText = '') {
  if (!resultItem && !serverItem) {
    return '[系统] 暂无可显示的执行结果。';
  }

  const name = resultItem?.name || serverItem?.name || '执行结果';
  const host = resultItem?.host || serverItem?.host || '';
  const username = serverItem?.username || 'root';
  const promptHost = host || 'localhost';
  const prompt = `${username}@${promptHost}:~#`;
  const commandLine = String(commandText || '').trim();

  if (resultItem?.status === 'queued' || resultItem?.status === 'running') {
    return [
      `[系统] 已连接 ${name}${host ? ` (${host})` : ''}`,
      `${prompt}${commandLine ? ` ${commandLine}` : ''}`,
      '[系统] 命令仍在执行中，请等待返回日志。'
    ].join('\r\n');
  }

  const outputText = resultItem?.error
    ? resultItem.error
    : cleanTerminalOutput([resultItem?.stdout, resultItem?.stderr].filter(Boolean).join('\n'));

  const transcript = [
    `[系统] 已连接 ${name}${host ? ` (${host})` : ''}`,
    `${prompt}${commandLine ? ` ${commandLine}` : ''}`
  ];
  if (resultItem?.outputTruncated) transcript.push('[系统] 当前显示最近日志，较早输出未包含在此预览中。');

  if (resultItem?.error) {
    transcript.push(outputText || '[错误] 执行失败');
    transcript.push(prompt);
    return transcript.join('\r\n');
  }

  transcript.push(outputText || '[系统] 命令已执行完成，但没有返回任何日志。');
  transcript.push(prompt);
  return transcript.join('\r\n');
}

function normalizeTerminalSessions(items) {
  const instanceCounters = new Map();
  return items
    .filter((item) => item && typeof item.id === 'string' && typeof item.serverId === 'string')
    .map((item) => {
      const nextFallbackIndex = instanceCounters.get(item.serverId) || 0;
      const instanceNo =
        Number.isInteger(item.instanceNo) && item.instanceNo >= 0
          ? item.instanceNo
          : nextFallbackIndex;
      instanceCounters.set(item.serverId, Math.max(nextFallbackIndex, instanceNo + 1));
      return {
        id: item.id,
        serverId: item.serverId,
        instanceNo,
        title: typeof item.title === 'string' ? item.title : item.serverId
      };
    });
}

function readStoredTerminalSessions() {
  try {
    const raw = localStorage.getItem(TERMINAL_SESSIONS_STORAGE_KEY);
    const parsed = JSON.parse(raw || '[]');
    if (!Array.isArray(parsed)) {
      return [];
    }
    return normalizeTerminalSessions(parsed);
  } catch (_error) {
    return [];
  }
}

function readStoredActiveTerminalId() {
  try {
    return localStorage.getItem(ACTIVE_TERMINAL_STORAGE_KEY) || '';
  } catch (_error) {
    return '';
  }
}

function normalizeWorkspacePayload(workspace = {}) {
  return {
    tab: ['commands', 'webhooks', 'automation', 'proxies', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(workspace.tab) ? workspace.tab : 'servers',
    search: typeof workspace.search === 'string' ? workspace.search : '',
    selectedServerId: typeof workspace.selectedServerId === 'string' ? workspace.selectedServerId : '',
    selectedCommandId: typeof workspace.selectedCommandId === 'string' ? workspace.selectedCommandId : '',
    selectedProxyId: typeof workspace.selectedProxyId === 'string' ? workspace.selectedProxyId : '',
    selectedServerIds: Array.isArray(workspace.selectedServerIds)
      ? workspace.selectedServerIds.filter((item) => typeof item === 'string')
      : [],
    commandText: typeof workspace.commandText === 'string' ? workspace.commandText : '',
    temporaryCommandText: typeof workspace.temporaryCommandText === 'string' ? workspace.temporaryCommandText
      : (!workspace.selectedCommandId && typeof workspace.commandText === 'string' ? workspace.commandText : ''),
    collapsedGroups: workspace.collapsedGroups && typeof workspace.collapsedGroups === 'object'
      ? Object.fromEntries(
          Object.entries(workspace.collapsedGroups).filter(([, value]) => typeof value === 'boolean')
        )
      : {},
    executionResults: Array.isArray(workspace.executionResults)
      ? workspace.executionResults
          .filter((item) => item && typeof item.serverId === 'string')
          .map((item) => ({
            serverId: item.serverId,
            name: typeof item.name === 'string' ? item.name : item.serverId,
            host: typeof item.host === 'string' ? item.host : '',
            ok: Boolean(item.ok),
            status: typeof item.status === 'string' ? item.status : 'done',
            stdout: typeof item.stdout === 'string' ? item.stdout : '',
            stderr: typeof item.stderr === 'string' ? item.stderr : '',
            exitCode: Number.isFinite(item.exitCode) ? item.exitCode : null,
            error: typeof item.error === 'string' ? item.error : '',
            awaitingInput: Boolean(item.awaitingInput),
            inputRequestCount: Number.isInteger(item.inputRequestCount) ? item.inputRequestCount : 0,
            outputTruncated: Boolean(item.outputTruncated)
          }))
      : [],
    lastExecutedCommand: typeof workspace.lastExecutedCommand === 'string' ? workspace.lastExecutedCommand : '',
    commandJobId: typeof workspace.commandJobId === 'string' ? workspace.commandJobId : '',
    commandInteractiveKeywords: sanitizeInteractiveKeywords(workspace.commandInteractiveKeywords, { fallbackToDefault: false }),
    commandJobStatus:
      workspace.commandJobStatus === 'running' || workspace.commandJobStatus === 'done'
        ? workspace.commandJobStatus
        : 'idle',
    sessions: Array.isArray(workspace.sessions) ? normalizeTerminalSessions(workspace.sessions) : [],
    activeTerminalId: typeof workspace.activeTerminalId === 'string' ? workspace.activeTerminalId : ''
  };
}

export default function App() {
  useEffect(() => trackMobileViewport(), []);
  const restoringWorkspaceRef = useRef(false);
  const [theme, setTheme] = useState(() => {
    try { return localStorage.getItem('nurossh-theme') === 'nuro-dark' ? 'nuro-dark' : 'hbx-light'; }
    catch { return 'hbx-light'; }
  });
  const [auth, setAuth] = useState({ loading: true, configured: false, authenticated: false, username: '' });
  // In-memory, login-scoped list cache; never persist task/API data in browser storage.
  const dynamicGuardCache = useRef(null);
  const webhookCache = useRef(null);
  const cloudCache = useMemo(() => ({ lists: new Map(), catalogs: new Map(), choices: null }), [auth.authenticated, auth.username]);
  const [authForm, setAuthForm] = useState({ username: '', password: '', confirmPassword: '' });
  const [authError, setAuthError] = useState('');
  const [settingsDialogOpen, setSettingsDialogOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState('');
  const [historyRevision, setHistoryRevision] = useState(0);
  const [confirmDialog, setConfirmDialog] = useState({ open: false, title: '', message: '', onConfirm: null });
  const configBulkDeleting = useRef(false);
  const [configDeletionResult, setConfigDeletionResult] = useState(null);
  const [accountForm, setAccountForm] = useState({
    username: '',
    currentPassword: '',
    newPassword: '',
    confirmPassword: ''
  });
  const [accountError, setAccountError] = useState('');

  const [configState, setState] = useState({ groups: [], servers: [], commands: [], proxies: [], automationTasks: [], telegram: {}, probes: [], probeTargets: [], failoverPolicies: [], incidents: [], ipAssets: [], ipPools: [], ipLeases: [], ipUsageRecords: [], dnsAccounts: [], dnsZones: [], dnsBindings: [], dnsChanges: [], auditLogs: [], telegramBots: [] });
  const [displayOrders, setDisplayOrders] = useState(null);
  const state = useMemo(() => displayOrders ? { ...configState, ...displayOrders } : configState, [configState, displayOrders]);
  const latestConfigState = useRef(configState);
  latestConfigState.current = configState;
  const [tab, setTab] = useState('servers');
  const notesBeforeLeave = useRef(null);
  const [search, setSearch] = useState('');
  const navigationVersion = useRef(0);
  const [workspaceSearchScope, setWorkspaceSearchScope] = useState(null);
  const [busy, setBusy] = useState({});
  const editorSaves = useRef({ server: false, automation: false });
  const orderChange = useRef({ version: 0, saving: false });
  const onOrderSaving = saving => {
    if (saving && orderChange.current.saving) return false;
    orderChange.current = { version: orderChange.current.version + 1, saving };
    return true;
  };
  const [selectedServerId, setSelectedServerId] = useState('');
  const [selectedCommandId, setSelectedCommandId] = useState('');
  const [selectedProxyId, setSelectedProxyId] = useState('');
  const [selectedServerIds, setSelectedServerIds] = useState([]);
  const [commandText, setCommandText] = useState('');
  const [temporaryCommandText, setTemporaryCommandText] = useState('');
  const [automationTaskId, setAutomationTaskId] = useState('');
  const [automationDraft, setAutomationDraft] = useState(EMPTY_AUTOMATION_TASK);
  const [automationHosts, setAutomationHosts] = useState('');
  const [automationJobId, setAutomationJobId] = useState('');
  const [automationResults, setAutomationResults] = useState([]);
  const [automationPaused, setAutomationPaused] = useState(false);
  const [automationExpandedServerId, setAutomationExpandedServerId] = useState('');
  const automationResultListRef = useRef(null);
  const automationCompletionNotifiedJobIdRef = useRef('');
  const [automationInputDialog, setAutomationInputDialog] = useState({ open: false, mode: 'choice', value: '', awaitingServerIds: [] });
  const [automationEditorOpen, setAutomationEditorOpen] = useState(false);
  const [draggedAutomationStepId, setDraggedAutomationStepId] = useState('');
  const [dragOverAutomationStepId, setDragOverAutomationStepId] = useState('');
  const [executionResults, setExecutionResults] = useState([]);
  const [lastExecutedCommand, setLastExecutedCommand] = useState('');
  const [commandJobId, setCommandJobId] = useState('');
  const [commandInteractiveKeywords, setCommandInteractiveKeywords] = useState(() => readInteractiveKeywords());
  const [commandJobStatus, setCommandJobStatus] = useState('idle');
  const [serverDraft, setServerDraft] = useState(EMPTY_SERVER);
  const [showServerPassword, setShowServerPassword] = useState(false);
  const [commandDraft, setCommandDraft] = useState(EMPTY_COMMAND);
  const [proxyDraft, setProxyDraft] = useState(EMPTY_PROXY);
  const [editorDialog, setEditorDialog] = useState({ open: false, type: 'server', mode: 'edit' });
  const [groupDialog, setGroupDialog] = useState({ open: false, value: EMPTY_GROUP });
  const [exportGroup, setExportGroup] = useState(null);
  const [importDialog, setImportDialog] = useState({
    open: false,
    text: '',
    preview: null,
    confirmOverwrite: false,
    loading: false
  });
  const [quickImportDialog, setQuickImportDialog] = useState(EMPTY_QUICK_IMPORT_DIALOG);
  const [serverPickerOpen, setServerPickerOpen] = useState(false);
  const [serverPickerMode, setServerPickerMode] = useState('command');
  const [pickerSearch, setPickerSearch] = useState('');
  const [pickerGroupId, setPickerGroupId] = useState('all');
  const [pickerSelectedIds, setPickerSelectedIds] = useState([]);
  const [collapsedGroups, setCollapsedGroups] = useState({});
  const [terminalSessions, setTerminalSessions] = useState([]);
  const [activeTerminalId, setActiveTerminalId] = useState('');
  const [terminalFullscreenOpen, setTerminalFullscreenOpen] = useState(false);
  const [resultTerminalServerId, setResultTerminalServerId] = useState('');
  const [batchInputDialog, setBatchInputDialog] = useState(EMPTY_BATCH_INPUT_DIALOG);
  const batchInputValueRef = useRef('');
  const batchInputSendingRef = useRef(false);
  const runCommandSendingRef = useRef(false);
  const automationInputSendingRef = useRef(false);
  const automationServerInputSendingRef = useRef(new Set());
  const commandInputEpochRef = useRef(0);
  const [resultHistory, setResultHistory] = useState(null);
  const [handledBatchInputSignature, setHandledBatchInputSignature] = useState('');
  const [interactiveKeywordsDialogOpen, setInteractiveKeywordsDialogOpen] = useState(false);
  const [interactiveKeywordsText, setInteractiveKeywordsText] = useState(() => readInteractiveKeywords().join('\n'));
  const [interactiveKeywords, setInteractiveKeywords] = useState(() => readInteractiveKeywords());
  const [runCommandConfirmOpen, setRunCommandConfirmOpen] = useState(false);
  const [temporaryKeywordsDialogOpen, setTemporaryKeywordsDialogOpen] = useState(false);
  const [temporaryInteractiveKeywordsText, setTemporaryInteractiveKeywordsText] = useState('');
  const [assetDrawerOpen, setAssetDrawerOpen] = useState(() => {
    if (typeof window === 'undefined') {
      return true;
    }
    return !window.matchMedia('(max-width: 760px)').matches;
  });
  const [toasts, setToasts] = useState([]);
  const [stateLoaded, setStateLoaded] = useState(false);
  useEffect(() => {
    if (!auth.authenticated || !stateLoaded) return;
    const keys = CONFIG_TAB_VIEWS[tab];
    if (!keys) return;
    const controller = new AbortController();
    const baseline = latestConfigState.current;
    api(`/api/state?view=${tab}`, { signal: controller.signal, timeoutMs: 15000 })
      .then(data => {
        if (controller.signal.aborted) return;
        const changed = keys.filter(key => Array.isArray(data[key]) && JSON.stringify(data[key]) !== JSON.stringify(baseline[key]));
        if (!changed.length) return;
        setState(current => {
          let next = current;
          for (const key of changed) {
            // Keep any edits or newer snapshots committed while the request was in flight.
            if (current[key] === baseline[key]) next = { ...next, [key]: data[key] };
          }
          return next;
        });
      })
      .catch(error => { if (!controller.signal.aborted) toast(`列表刷新失败：${error.message}`); });
    return () => controller.abort();
  }, [auth.authenticated, auth.username, stateLoaded, tab]);
  useEffect(() => { setDisplayOrders(null); }, [auth.authenticated, auth.username]);
  const pollOrdersSeparately = ['automation', 'cloud', 'webhooks', 'renewals'].includes(tab)
    || (tab === 'probes' && workspaceSearchScope?.tab === tab && workspaceSearchScope.section === 'dynamic');
  useEffect(() => {
    if (!auth.authenticated || !stateLoaded || !pollOrdersSeparately) return;
    return startPolling(async signal => {
      if (orderChange.current.saving) return;
      const version = orderChange.current.version;
      const next = await api('/api/orchestration/orders', { signal });
      if (!signal.aborted && !orderChange.current.saving && version === orderChange.current.version) {
        setDisplayOrders(current => mergeDisplayOrders(current, next));
      }
    }, 10000);
  }, [auth.authenticated, auth.username, stateLoaded, tab, pollOrdersSeparately]);
  const publishOrder = useMemo(() => next => setDisplayOrders(current => mergeDisplayOrders(current, next)), []);
  const topTabsRef = useRef(null);
  const initialSection = useMemo(() => readWorkspaceLocation(auth.username, tab)?.section, [auth.username, tab]);

  useEffect(() => {
    if (window.matchMedia('(max-width: 760px)').matches) return;
    const tabs = topTabsRef.current, active = tabs?.querySelector('.active');
    if (!tabs || !active) return;
    const container = tabs.getBoundingClientRect(), button = active.getBoundingClientRect();
    if (button.right > container.right) tabs.scrollLeft += button.right - container.right;
    else if (button.left < container.left) tabs.scrollLeft -= container.left - button.left;
  }, [tab, stateLoaded]);

  useEffect(() => {
    bootstrap();
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('nurossh-theme', theme); } catch { /* Theme still works when browser storage is unavailable. */ }
  }, [theme]);

  useEffect(() => {
    localStorage.setItem(INTERACTIVE_KEYWORDS_STORAGE_KEY, JSON.stringify(interactiveKeywords));
  }, [interactiveKeywords]);

  useEffect(() => {
    if (commandJobId) {
      return;
    }
    setCommandInteractiveKeywords(interactiveKeywords);
  }, [commandJobId, interactiveKeywords]);

  useEffect(() => {
    dynamicGuardCache.current = null;
    webhookCache.current = null;
    if (!auth.authenticated) {
      return;
    }
    setStateLoaded(false);
    setTerminalSessions([]);
    setActiveTerminalId('');
    loadState();
  }, [auth.authenticated]);

  useEffect(() => {
    setAccountForm((current) => ({
      ...current,
      username: auth.username || 'admin'
    }));
  }, [auth.username]);

  useEffect(() => {
    if (!state.groups.length) {
      return;
    }
    setCollapsedGroups((current) => {
      const next = { ...current };
      for (const group of state.groups) {
        if (!(group.id in next)) {
          next[group.id] = false;
        }
      }
      return next;
    });
  }, [state.groups]);

  useEffect(() => {
    if (editorDialog.open && editorDialog.type === 'server') {
      return;
    }
    const selected = state.servers.find((item) => item.id === selectedServerId);
    setServerDraft(selected ? { ...selected } : { ...EMPTY_SERVER, groupId: state.groups[0]?.id || 'group-default' });
  }, [selectedServerId, state.servers, state.groups, editorDialog]);

  useEffect(() => {
    if (editorDialog.open && editorDialog.type === 'command') {
      return;
    }
    const selected = state.commands.find((item) => item.id === selectedCommandId);
    setCommandDraft(selected ? { ...selected } : { ...EMPTY_COMMAND });
  }, [selectedCommandId, state.commands, editorDialog]);

  useEffect(() => {
    if (editorDialog.open && editorDialog.type === 'proxy') {
      return;
    }
    const selected = state.proxies.find((item) => item.id === selectedProxyId);
    setProxyDraft(selected ? { ...selected } : { ...EMPTY_PROXY });
  }, [selectedProxyId, state.proxies, editorDialog]);

  useEffect(() => {
    if (!stateLoaded) {
      return;
    }
    if (selectedServerId && !state.servers.some((item) => item.id === selectedServerId)) {
      setSelectedServerId('');
    }
    if (selectedProxyId && !state.proxies.some((item) => item.id === selectedProxyId)) {
      setSelectedProxyId('');
    }
    setSelectedServerIds((current) => current.filter((id) => state.servers.some((item) => item.id === id)));
    setTerminalSessions((current) => current.filter((session) => state.servers.some((item) => item.id === session.serverId)));
  }, [state, selectedServerId, selectedCommandId, selectedProxyId, stateLoaded]);

  useEffect(() => {
    if (stateLoaded && selectedCommandId && !state.commands.some((item) => item.id === selectedCommandId)) {
      setSelectedCommandId('');
      setCommandText(temporaryCommandText);
    }
  }, [state.commands, selectedCommandId, stateLoaded, temporaryCommandText]);

  useEffect(() => {
    if (!terminalSessions.some((item) => item.id === activeTerminalId)) {
      setActiveTerminalId(terminalSessions[0]?.id || '');
    }
  }, [terminalSessions, activeTerminalId]);

  useEffect(() => {
    const instanceCounters = new Map();
    const nextSessions = terminalSessions
      .map((session) => {
        const serverItem = state.servers.find((item) => item.id === session.serverId);
        if (!serverItem) {
          return null;
        }
        const nextFallbackIndex = instanceCounters.get(session.serverId) || 0;
        const instanceNo =
          Number.isInteger(session.instanceNo) && session.instanceNo >= 0
            ? session.instanceNo
            : nextFallbackIndex;
        instanceCounters.set(session.serverId, Math.max(nextFallbackIndex, instanceNo + 1));
        return {
          ...session,
          instanceNo,
          title: formatTerminalSessionTitle(serverItem.name, instanceNo)
        };
      })
      .filter(Boolean);

    const changed =
      nextSessions.length !== terminalSessions.length ||
      nextSessions.some((session, index) =>
        session.id !== terminalSessions[index]?.id ||
        session.serverId !== terminalSessions[index]?.serverId ||
        session.instanceNo !== terminalSessions[index]?.instanceNo ||
        session.title !== terminalSessions[index]?.title
      );

    if (changed) {
      setTerminalSessions(nextSessions);
    }
  }, [state.servers, terminalSessions]);

  useEffect(() => {
    localStorage.setItem(TERMINAL_SESSIONS_STORAGE_KEY, JSON.stringify(terminalSessions));
  }, [terminalSessions]);

  useEffect(() => {
    localStorage.setItem(ACTIVE_TERMINAL_STORAGE_KEY, activeTerminalId);
  }, [activeTerminalId]);

  const workspaceExecutionResults = useMemo(() => commandJobStatus === 'running'
    ? EMPTY_RESULTS : workspaceResultPreviews(executionResults), [commandJobStatus, executionResults]);

  useEffect(() => {
    if (!auth.authenticated || !stateLoaded) {
      return;
    }
    const timer = window.setTimeout(() => {
      api('/api/workspace', {
        method: 'POST',
        body: JSON.stringify({
          tab,
          search,
          selectedServerId,
          selectedCommandId,
          selectedProxyId,
          selectedServerIds,
          commandText,
          temporaryCommandText,
          collapsedGroups,
          executionResults: workspaceExecutionResults,
          lastExecutedCommand,
          commandJobId,
          commandInteractiveKeywords,
          commandJobStatus,
          sessions: terminalSessions,
          activeTerminalId
        }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      }).catch(() => undefined);
    }, 750);
    return () => window.clearTimeout(timer);
  }, [
    auth.authenticated,
    stateLoaded,
    tab,
    search,
    selectedServerId,
    selectedCommandId,
    selectedProxyId,
    selectedServerIds,
    commandText,
    temporaryCommandText,
    collapsedGroups,
    workspaceExecutionResults,
    lastExecutedCommand,
    commandJobId,
    commandInteractiveKeywords,
    commandJobStatus,
    terminalSessions,
    activeTerminalId
  ]);

  useEffect(() => {
    if (!toasts.length) {
      return;
    }
    const timer = window.setTimeout(() => {
      setToasts((current) => current.slice(1));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [toasts]);

  useEffect(() => {
    if (!commandJobId || commandJobStatus === 'done') {
      return;
    }

    let cancelled = false;
    let timer;
    let revision = -1;
    let failures = 0;
    const controller = new AbortController();
    const poll = async () => {
      const epoch = commandInputEpochRef.current;
      try {
        const data = await api(`/api/commands/jobs/${commandJobId}?view=summary&since=${revision}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
        });
        if (cancelled) {
          return;
        }
        if (epoch !== commandInputEpochRef.current || batchInputSendingRef.current) {
          timer = window.setTimeout(poll, 700);
          return;
        }
        revision = data.revision;
        failures = 0;
        setExecutionResults((current) => mergeCommandDelta(current, data));
        setLastExecutedCommand(data.command || '');
        setCommandInteractiveKeywords((current) => JSON.stringify(current) === JSON.stringify(data.interactiveKeywords || []) ? current : sanitizeInteractiveKeywords(data.interactiveKeywords, { fallbackToDefault: false }));
        const nextStatus = data.status;
        setCommandJobStatus(nextStatus);
        if (nextStatus === 'done') {
          setBusy((current) => ({ ...current, runCommand: false }));
          return;
        }
      } catch (error) {
        if (cancelled) return;
        if ([401, 404].includes(error.status)) {
          setCommandJobStatus('done');
          setBusy((current) => ({ ...current, runCommand: false }));
          if (error.status === 404) toast('执行会话已过期，保留最后一次结果');
          return;
        }
        failures += 1;
      }
      if (!cancelled) timer = window.setTimeout(poll, Math.min(5000, 700 * (2 ** Math.min(failures, 3))));
    };
    poll();

    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [commandJobId, commandJobStatus]);

  useEffect(() => {
    if (!automationJobId) return;
    let cancelled = false;
    let timer = null;
    let revision = -1;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const data = await api(`/api/commands/jobs/${automationJobId}?view=delta&since=${revision}`, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        });
        if (cancelled) return;
        revision = data.revision;
        setAutomationResults((current) => mergeCommandDelta(current, data));
        if (data.status === 'done') {
          if (automationCompletionNotifiedJobIdRef.current !== automationJobId) {
            automationCompletionNotifiedJobIdRef.current = automationJobId;
            setHistoryRevision(current => current + 1);
            toast('自动化任务执行完成');
          }
          return;
        }
        timer = window.setTimeout(poll, 900);
      } catch (error) {
        if (!cancelled && ![401, 404].includes(error.status)) timer = window.setTimeout(poll, 3000);
      }
    };
    poll();
    return () => { cancelled = true; controller.abort(); if (timer) window.clearTimeout(timer); };
  }, [automationJobId]);

  const visibleServersByGroup = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const groups = new Map();
    for (const item of state.servers) {
      if (keyword && ![item.name, item.host, item.username, item.note].some(value => String(value || '').toLowerCase().includes(keyword))) continue;
      if (!groups.has(item.groupId)) groups.set(item.groupId, []);
      groups.get(item.groupId).push(item);
    }
    return groups;
  }, [search, state.servers]);

  const pickerFilteredServers = useMemo(
    () => filterPickerServers(state.servers, pickerSearch, pickerGroupId),
    [pickerGroupId, pickerSearch, state.servers]
  );

  const filteredCommands = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return state.commands.filter((item) => {
      if (!keyword) {
        return true;
      }
      return [item.name, item.command].some((text) => text.toLowerCase().includes(keyword));
    });
  }, [search, state.commands]);

  const filteredProxies = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return state.proxies.filter((item) => {
      if (!keyword) {
        return true;
      }
      return [item.name, item.host, item.type].some((text) => text.toLowerCase().includes(keyword));
    });
  }, [search, state.proxies]);

  const { automationTasks: automationTaskRecords = EMPTY_AUTOMATION_TASKS, automationTaskOrder } = state;
  const automationTasks = useMemo(() => recordsInDisplayOrder(automationTaskRecords, automationTaskOrder), [automationTaskRecords, automationTaskOrder]);
  const visibleAutomationTasks = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return keyword ? automationTasks.filter(item => item.name.toLowerCase().includes(keyword)) : automationTasks;
  }, [search, automationTasks]);
  const selectedAutomationTask = automationTasks.find((item) => item.id === automationTaskId) || null;
  useEffect(() => {
    if (tab === 'automation' && stateLoaded && !automationEditorOpen && !selectedAutomationTask) {
      setAutomationTaskId(automationTasks[0]?.id || '');
    }
  }, [tab, stateLoaded, automationEditorOpen, selectedAutomationTask, automationTasks]);
  const automationCounts = {
    total: automationResults.length,
    queued: automationResults.filter((item) => item.status === 'queued').length,
    running: automationResults.filter((item) => item.status === 'running').length,
    awaiting: automationResults.filter((item) => item.status === 'awaiting_input' || item.awaitingInput).length,
    success: automationResults.filter((item) => item.ok && item.status === 'done').length,
    failed: automationResults.filter((item) => item.status === 'error').length
  };
  const automationIsRunning = automationResults.some((item) => ['queued', 'running', 'awaiting_input'].includes(item.status));
  const automationAwaitingResults = automationResults.filter((item) => item.status === 'awaiting_input' || item.awaitingInput);
  const automationAwaitingIds = automationAwaitingResults.map((item) => item.serverId);
  const automationInputLines = parsePerServerInputLines(automationInputDialog.value, automationInputDialog.awaitingServerIds.length);

  useEffect(() => {
    if (!automationResults.length) {
      return;
    }
    const resultIds = automationResults.map((item) => item.serverId).filter(Boolean);
    setAutomationExpandedServerId((current) => current && resultIds.includes(current) ? current : resultIds[resultIds.length - 1] || '');
  }, [automationResults]);

  useEffect(() => {
    const element = automationResultListRef.current;
    if (!element || !automationResults.length) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      element.scrollTop = element.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [automationResults, automationExpandedServerId, tab]);

  const activeTerminal = terminalSessions.find((item) => item.id === activeTerminalId) || null;
  const selectedServer = state.servers.find((item) => item.id === selectedServerId) || null;
  const selectedCommand = state.commands.find((item) => item.id === selectedCommandId) || null;
  const selectedProxy = state.proxies.find((item) => item.id === selectedProxyId) || null;
  const resultTerminalResult = executionResults.find((item) => item.serverId === resultTerminalServerId) || null;
  const resultTerminalServer = state.servers.find((item) => item.id === resultTerminalServerId) || null;
  const resultTerminalIsLive = Boolean(
    commandJobId &&
    resultTerminalResult &&
    ['queued', 'running', 'awaiting_input'].includes(resultTerminalResult.status)
  );
  useEffect(() => {
    if (!commandJobId || !resultTerminalServerId || resultTerminalIsLive) return;
    let cancelled = false;
    api(`/api/commands/jobs/${commandJobId}/results/${resultTerminalServerId}`)
      .then(({ result }) => {
        if (!cancelled) setResultHistory({ jobId: commandJobId, serverId: resultTerminalServerId, result });
      })
      .catch(() => { /* The saved preview remains available after job expiry. */ });
    return () => { cancelled = true; };
  }, [commandJobId, resultTerminalServerId, resultTerminalIsLive]);
  const resultTerminalSession = useMemo(() => resultTerminalServerId
    ? {
        id: `result-${resultTerminalServerId}`,
        serverId: resultTerminalServerId,
        title: resultTerminalResult?.name || resultTerminalServer?.name || resultTerminalServerId,
        jobId: resultTerminalIsLive ? commandJobId : '',
        mode: resultTerminalIsLive ? 'command-job' : 'result',
        content: formatExecutionResultOutput(resultHistory?.jobId === commandJobId && resultHistory?.serverId === resultTerminalServerId ? resultHistory.result : resultTerminalResult, resultTerminalServer, lastExecutedCommand)
      }
    : null, [resultTerminalServerId, resultTerminalResult, resultTerminalServer, resultTerminalIsLive, commandJobId, resultHistory, lastExecutedCommand]);
  const proxyUsage = state.servers.filter((item) => item.proxyId === selectedProxyId);
  const boundProxyCount = state.servers.filter((item) => item.proxyId).length;
  const awaitingInputResults = useMemo(() => executionResults.filter((item) => item.status === 'awaiting_input' || item.awaitingInput), [executionResults]);
  const awaitingInputPreview = useMemo(() => batchInputDialog.open && batchInputDialog.mode === 'broadcast' ? (
    awaitingInputResults
      .map((item) => {
        const body = cleanTerminalOutput([item.stdout, item.stderr].filter(Boolean).join('\n').slice(-1200));
        return `# ${item.name} (${item.host})\n${body || '[暂无日志]'}`;
      })
      .join('\n\n')
  ) : '', [awaitingInputResults, batchInputDialog.open, batchInputDialog.mode]);
  const awaitingInputSignature = awaitingInputResults
    .map((item) => `${item.serverId}:${item.inputRequestCount || 0}`)
    .sort()
    .join('|');
  const batchInputAwaitingResults = useMemo(() => batchInputDialog.awaitingServerIds
    .map((serverId) => executionResults.find((item) => item.serverId === serverId))
    .filter(Boolean), [batchInputDialog.awaitingServerIds, executionResults]);
  const perServerInputPreview = useMemo(() => batchInputDialog.open && batchInputDialog.mode === 'per-server' ? (
    batchInputAwaitingResults
      .map((item, index) => {
        const body = cleanTerminalOutput([item.stdout, item.stderr].filter(Boolean).join('\n').slice(-1200));
        return `# ${index + 1}. ${item.name} (${item.host})\n${body || '[暂无日志]'}`;
      })
      .join('\n\n')
  ) : '', [batchInputAwaitingResults, batchInputDialog.open, batchInputDialog.mode]);
  const visibleBatchInputAwaitingResults = batchInputAwaitingResults.slice(0, BATCH_INPUT_SERVER_BUTTON_LIMIT);
  const hiddenBatchInputAwaitingResultsCount = Math.max(0, batchInputAwaitingResults.length - visibleBatchInputAwaitingResults.length);
  const resolvedCommandResultCount = executionResults.filter((item) => ['done', 'error', 'awaiting_input'].includes(item.status)).length;
  const pendingCommandResultCount = Math.max(0, executionResults.length - resolvedCommandResultCount);
  const allCommandResultsPausedOrFinished =
    executionResults.length > 0 &&
    executionResults.every((item) => ['done', 'error', 'awaiting_input'].includes(item.status));
  const batchInputReady = allCommandResultsPausedOrFinished && awaitingInputResults.length > 0;
  const commandProgress = {
    total: executionResults.length,
    running: executionResults.filter((item) => item.status === 'queued' || item.status === 'running' || item.status === 'awaiting_input').length
  };
  const isCommandRunning = commandJobStatus === 'running';
  const hasCommandResults = executionResults.length > 0;
  const canClearCommandResults = hasCommandResults || isCommandRunning;
  const canRunCommand = !isCommandRunning && selectedServerIds.length > 0 && String(commandText || '').trim().length > 0;
  const workspaceFullscreenActive = Boolean(terminalFullscreenOpen && tab === 'servers' && activeTerminal);
  const searchPlaceholder = workspaceSearchPlaceholder(tab, workspaceSearchScope?.tab === tab ? workspaceSearchScope.section : undefined);
  const compactSearchPlaceholder = workspaceSearchPlaceholder(tab, workspaceSearchScope?.tab === tab ? workspaceSearchScope.section : undefined, true);

  useEffect(() => {
    if (!activeTerminal) {
      setTerminalFullscreenOpen(false);
    }
  }, [activeTerminal]);

  useEffect(() => {
    if (resultTerminalServerId && !executionResults.some((item) => item.serverId === resultTerminalServerId)) {
      setResultTerminalServerId('');
    }
  }, [executionResults, resultTerminalServerId]);

  useEffect(() => {
    if (!commandJobId || !awaitingInputSignature || !allCommandResultsPausedOrFinished) {
      return;
    }
    // Keep the draft and its server-to-line mapping stable while the user edits.
    if (batchInputDialog.open && ['broadcast', 'per-server'].includes(batchInputDialog.mode)) return;
    if (batchInputSendingRef.current) return;
    if (awaitingInputSignature === handledBatchInputSignature) {
      return;
    }
    setHandledBatchInputSignature(awaitingInputSignature);
    setBatchInputDialog({
      open: true,
      mode: 'choice',
      value: '',
      awaitingServerIds: awaitingInputResults.map((item) => item.serverId),
      signature: awaitingInputSignature
    });
  }, [
    allCommandResultsPausedOrFinished,
    awaitingInputResults,
    awaitingInputSignature,
    commandJobId,
    handledBatchInputSignature,
    batchInputDialog.open,
    batchInputDialog.mode
  ]);

  async function bootstrap() {
    try {
      const status = await api('/api/auth/status', { authFree: true });
      setAuth({ loading: false, ...status });
    } catch (error) {
      setAuth({ loading: false, configured: false, authenticated: false, username: '' });
      setAuthError(error.message);
    }
  }

  async function loadState() {
    const version = navigationVersion.current;
    const local = readWorkspaceLocation(auth.username, 'main');
    const telegramSection = new URLSearchParams(window.location.search).get('tgSection');
    const telegramTab = { guards: 'probes', dynamic: 'probes', probes: 'probes', targets: 'probes', policies: 'probes', incidents: 'probes', assets: 'pools', pools: 'pools', usage: 'pools', dns: 'dns', automation: 'automation', renewals: 'renewals', epay: 'epay' }[telegramSection];
    const linkedTab = /^#note=[a-f0-9-]{36}$/.test(window.location.hash) ? 'notes' : telegramTab;
    const localTab = TABS.some(item => item.key === local?.tab) ? local.tab : '';
    if (linkedTab || localTab) {
      const nextTab = linkedTab || localTab;
      const nextSearch = !linkedTab && typeof local?.search === 'string' ? local.search : '';
      setTab(nextTab);
      setSearch(nextSearch);
      if (linkedTab) saveWorkspaceLocation(auth.username, 'main', { tab: nextTab, search: nextSearch });
    }
    try {
      const data = await api('/api/state', {
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data);
      const tasks = orderedRecords(data, 'automation');
      setAutomationTaskId((current) => tasks.some((item) => item.id === current) ? current : (tasks[0]?.id || ''));
      if (tasks[0]) setAutomationDraft((current) => current.id ? current : { ...EMPTY_AUTOMATION_TASK, ...tasks[0], password: '' });
      const serverWorkspace = normalizeWorkspacePayload(data.workspace);
      const knownServerIds = new Set((data.servers || []).map((item) => item.id));
      const filteredWorkspaceSessions = serverWorkspace.sessions.filter((item) => knownServerIds.has(item.serverId));
      const filteredStoredSessions = readStoredTerminalSessions().filter((item) => knownServerIds.has(item.serverId));
      const preferredSessions = filteredWorkspaceSessions.length ? filteredWorkspaceSessions : filteredStoredSessions;
      const preferredActiveId =
        filteredWorkspaceSessions.some((item) => item.id === serverWorkspace.activeTerminalId)
          ? serverWorkspace.activeTerminalId
          : (preferredSessions[0]?.id || '');
      const hasServerWorkspace =
        filteredWorkspaceSessions.length > 0 ||
        Boolean(serverWorkspace.activeTerminalId) ||
        serverWorkspace.tab !== 'servers' ||
        Boolean(serverWorkspace.search) ||
        Boolean(serverWorkspace.selectedServerId) ||
        Boolean(serverWorkspace.selectedCommandId) ||
        Boolean(serverWorkspace.selectedProxyId) ||
        serverWorkspace.selectedServerIds.length > 0 ||
        Boolean(serverWorkspace.commandText) || Boolean(serverWorkspace.temporaryCommandText);
      if (hasServerWorkspace || !terminalSessions.length) {
        restoringWorkspaceRef.current = true;
        if (navigationVersion.current === version && !linkedTab && !localTab) {
          setTab(serverWorkspace.tab);
          setSearch(serverWorkspace.search);
        }
        setSelectedServerId(serverWorkspace.selectedServerId);
        setSelectedCommandId('');
        setSelectedProxyId(serverWorkspace.selectedProxyId);
        setSelectedServerIds(serverWorkspace.selectedServerIds);
        setTemporaryCommandText(serverWorkspace.temporaryCommandText);
        setCommandText(serverWorkspace.temporaryCommandText);
        setCollapsedGroups((current) => ({ ...current, ...serverWorkspace.collapsedGroups }));
        setExecutionResults(reconcileExecutionResults(serverWorkspace.executionResults));
        setLastExecutedCommand(serverWorkspace.lastExecutedCommand);
        setCommandJobId(serverWorkspace.commandJobId);
        setCommandInteractiveKeywords(
          serverWorkspace.commandJobId
            ? serverWorkspace.commandInteractiveKeywords
            : readInteractiveKeywords()
        );
        setCommandJobStatus(serverWorkspace.commandJobStatus);
        setTerminalSessions(preferredSessions);
        setActiveTerminalId(preferredActiveId);
        window.setTimeout(() => {
          restoringWorkspaceRef.current = false;
        }, 0);
      }
      setStateLoaded(true);
    } catch (error) {
      setStateLoaded(true);
      toast(error.message);
    }
  }

  function changeNavigation(nextTab, nextSearch) {
    navigationVersion.current++;
    saveWorkspaceLocation(auth.username, 'main', { tab: nextTab, search: nextSearch });
    setTab(nextTab);
    setSearch(nextSearch);
    if (nextTab !== tab) {
      const url = new URL(window.location.href);
      url.searchParams.delete('tgSection');
      url.searchParams.delete('tgItem');
      if (url.hash.startsWith('#note=')) url.hash = '';
      if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    }
  }

  function changeOrchestrationSection(section) {
    changeNavigation(tab, search);
    saveWorkspaceLocation(auth.username, tab, { section });
    const url = new URL(window.location.href);
    url.searchParams.delete('tgSection');
    url.searchParams.delete('tgItem');
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
  }

  function toast(message) {
    setToasts((current) => [...current, { id: crypto.randomUUID(), message }]);
  }

  function openConfirm({ title = '确认操作', message = '确定继续吗？', onConfirm }) {
    setConfirmDialog({ open: true, title, message, onConfirm });
  }

  function closeConfirm() {
    setConfirmDialog({ open: false, title: '', message: '', onConfirm: null });
  }

  function setActionBusy(key, value) {
    setBusy((current) => ({ ...current, [key]: value }));
  }

  async function submitAuth(mode) {
    setAuthError('');
    if (!authForm.username.trim()) {
      setAuthError('请输入用户名');
      return;
    }
    if (mode === 'setup' && authForm.password !== authForm.confirmPassword) {
      setAuthError('两次密码输入不一致');
      return;
    }

    try {
      setActionBusy(mode === 'setup' ? 'setup' : 'login', true);
      const payload = {
        username: authForm.username.trim(),
        password: authForm.password
      };
      const data = await api(mode === 'setup' ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        body: JSON.stringify(payload),
        authFree: true
      });
      setAuth({ loading: false, ...data });
      setAuthForm((current) => ({ ...current, password: '', confirmPassword: '' }));
      toast(mode === 'setup' ? '管理员账户已创建' : '登录成功');
    } catch (error) {
      setAuthError(error.message);
    } finally {
      setActionBusy(mode === 'setup' ? 'setup' : 'login', false);
    }
  }

  async function logout() {
    if (notesBeforeLeave.current && !await notesBeforeLeave.current()) return;
    try {
      await api('/api/auth/logout', {
        method: 'POST',
        onUnauthorized: () => undefined
      });
    } catch (_error) {
      // Ignore logout network errors and still reset local auth.
    }
    setAuth((current) => ({ ...current, authenticated: false }));
    dynamicGuardCache.current = null;
    webhookCache.current = null;
    setTerminalFullscreenOpen(false);
    setStateLoaded(false);
    setSettingsDialogOpen(false);
    for (const key of Object.keys(sessionStorage)) if (key.startsWith('nurossh-note-draft:')) sessionStorage.removeItem(key);
  }

  async function saveAccount() {
    setAccountError('');
    if (!accountForm.currentPassword) {
      setAccountError('请输入当前密码');
      return;
    }
    if (accountForm.newPassword && accountForm.newPassword !== accountForm.confirmPassword) {
      setAccountError('两次新密码不一致');
      return;
    }

    try {
      setActionBusy('account', true);
      const data = await api('/api/auth/account', {
        method: 'POST',
        body: JSON.stringify({
          username: accountForm.username,
          currentPassword: accountForm.currentPassword,
          newPassword: accountForm.newPassword
        }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setAuth((current) => ({ ...current, username: data.username, authenticated: true }));
      setAccountForm((current) => ({
        ...current,
        username: data.username,
        currentPassword: '',
        newPassword: '',
        confirmPassword: ''
      }));
      setSettingsDialogOpen(false);
      toast('账户设置已更新');
    } catch (error) {
      setAccountError(error.message);
    } finally {
      setActionBusy('account', false);
    }
  }

  function requestHistoryCleanup(scope = 'all') {
    if (busy.clearHistory || (scope !== 'all' && !Object.hasOwn(HISTORY_LABELS, scope))) return;
    const label = scope === 'all' ? '所有历史记录' : HISTORY_LABELS[scope];
    setConfirmDialog({
      open: true,
      title: `清空${label}`,
      message: (scope === 'all' ? '将删除自动化执行、DNS 守护检查、动态 IP 守护执行、故障事件、IP 使用、DNS 变更和审计历史。' : `将清理全部${label}，包括当前未显示的记录；其他类别不受影响。`)
        + '删除后不可恢复。' + (['all', 'incidents'].includes(scope) ? '已删除故障事件的历史回滚入口也将移除。' : '')
        + '正在执行、等待处理和故障恢复依赖的记录会保留。服务器、域名、IP 资产、规则配置及当前终端不受影响。',
      onConfirm: async () => {
        setActionBusy('clearHistory', true);
        try {
          const data = await api('/api/history', { method: 'DELETE', body: JSON.stringify({ confirm: 'clear-history', scope }) });
          setState(data.state);
          setHistoryRevision((value) => value + 1);
          toast(`已清理 ${data.removed} 条${label}${data.kept ? `，保留 ${data.kept} 条任务及恢复依赖记录` : ''}`);
        } catch (error) { toast(error.message); }
        finally { setActionBusy('clearHistory', false); }
      }
    });
  }

  function resetCreateDraft(type) {
    if (type === 'server') {
      setServerDraft({ ...EMPTY_SERVER, groupId: state.groups[0]?.id || 'group-default' });
      setEditorDialog({ open: true, type: 'server', mode: 'create' });
    }
    if (type === 'command') {
      setCommandDraft({ ...EMPTY_COMMAND });
      setEditorDialog({ open: true, type: 'command', mode: 'create' });
    }
    if (type === 'proxy') {
      setProxyDraft({ ...EMPTY_PROXY });
      setEditorDialog({ open: true, type: 'proxy', mode: 'create' });
    }
    if (type === 'automation') {
      const next = { ...EMPTY_AUTOMATION_TASK, id: '', steps: [{ id: crypto.randomUUID(), type: 'command', label: '主命令', value: '', timeout: 120 }] };
      setAutomationDraft(next);
      setAutomationTaskId('');
      setAutomationEditorOpen(true);
    }
  }

  function selectAutomationTask(item) {
    if (!item) return;
    setAutomationTaskId(item.id);
    setAutomationDraft({ ...EMPTY_AUTOMATION_TASK, ...item, password: '', steps: item.steps?.length ? item.steps.map((step) => ({ ...step })) : EMPTY_AUTOMATION_TASK.steps });
  }

  async function duplicateAutomationTask(item) {
    if (!item) return;
    const passwordRequest = Symbol();
    const steps = (item.steps?.length ? item.steps : EMPTY_AUTOMATION_TASK.steps).map((step) => ({ ...step, id: crypto.randomUUID() }));
    setAutomationTaskId('');
    setAutomationDraft({ ...EMPTY_AUTOMATION_TASK, ...item, id: '', name: copyName(item.name), createdAt: '', updatedAt: '', password: '', passwordRequest, steps });
    setAutomationEditorOpen(true);
    await loadCopyPassword('automation-tasks', item.id, passwordRequest, setAutomationDraft);
  }


  function editAutomationTask(item = selectedAutomationTask) {
    if (!item) { toast('请先选择任务'); return; }
    selectAutomationTask(item);
    setAutomationEditorOpen(true);
  }

  function moveAutomationStep(sourceId, targetId) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    setAutomationDraft((current) => {
      const steps = [...current.steps];
      const sourceIndex = steps.findIndex((step) => step.id === sourceId);
      const targetIndex = steps.findIndex((step) => step.id === targetId);
      if (sourceIndex < 0 || targetIndex < 0) return current;
      const [moved] = steps.splice(sourceIndex, 1);
      // Dropping on a card places the dragged step before that card.
      steps.splice(sourceIndex < targetIndex ? targetIndex - 1 : targetIndex, 0, moved);
      return { ...current, steps };
    });
  }

  function shiftAutomationStep(stepId, offset) {
    setAutomationDraft((current) => {
      const steps = [...current.steps];
      const currentIndex = steps.findIndex((step) => step.id === stepId);
      const targetIndex = currentIndex + offset;
      if (currentIndex < 0 || targetIndex < 0 || targetIndex >= steps.length) return current;
      const [moved] = steps.splice(currentIndex, 1);
      steps.splice(targetIndex, 0, moved);
      return { ...current, steps };
    });
  }

  function handleAutomationStepDragStart(event, stepId) {
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', stepId);
    setDraggedAutomationStepId(stepId);
  }

  function handleAutomationStepDrop(event, targetId) {
    event.preventDefault();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedAutomationStepId;
    moveAutomationStep(sourceId, targetId);
    setDraggedAutomationStepId('');
    setDragOverAutomationStepId('');
  }

  async function saveAutomationTask() {
    if (editorSaves.current.automation || automationDraft.passwordRequest || copyPasswordMissing(automationDraft)) return;
    if (!automationDraft.name.trim()) { toast('请填写自动化任务名称'); return; }
    editorSaves.current.automation = true;
    try {
      setActionBusy('automationSave', true);
      const data = await api(automationDraft.id ? `/api/automation-tasks/${automationDraft.id}` : '/api/automation-tasks', {
        method: automationDraft.id ? 'PUT' : 'POST',
        body: JSON.stringify({ ...automationDraft, passwordCopyError: undefined })
      });
      setState(data.state);
      setAutomationTaskId(data.item?.id || automationDraft.id);
      if (data.item) setAutomationDraft((current) => ({ ...current, ...data.item, password: '', passwordCopyError: undefined }));
      setAutomationEditorOpen(false);
      toast('自动化任务已保存');
    } catch (error) { toast(error.message); }
    finally { editorSaves.current.automation = false; setActionBusy('automationSave', false); }
  }

  function requestConfigDeleteAll(type) {
    if (configBulkDeleting.current) return;
    const [key, resource, label] = { servers: ['servers', 'servers', '服务器'], commands: ['commands', 'commands', '保存的命令'],
      automation: ['automationTasks', 'automation-tasks', '自动化任务'], proxies: ['proxies', 'proxies', '代理'] }[type];
    const ids = (state[key] || []).map(item => item.id);
    if (!ids.length) return;
    openConfirm({ title: `全部删除${label}`, message: `确认删除全部 ${ids.length} 项${label}？包含搜索未显示的记录，删除后不可恢复。只删除面板配置，历史记录保留；运行中或仍被任务引用的记录自动保留。${type === 'proxies' ? '服务器的对应代理关联会同步解除。' : ''}本次确认后新建的记录不会删除。`, onConfirm: async () => {
      if (configBulkDeleting.current) return;
      configBulkDeleting.current = true; setActionBusy('configBulkDelete', true);
      try {
        const data = await api(`/api/${resource}/delete-all`, { method: 'POST', body: JSON.stringify({ confirm: 'delete-records', ids }) });
        setState(data.state);
        const deleted = new Set(data.deletedIds);
        if (type === 'commands' && deleted.has(selectedCommandId)) { setSelectedCommandId(''); setCommandText(temporaryCommandText); }
        if (type === 'automation' && deleted.has(automationTaskId)) { setAutomationTaskId(data.state.automationTasks?.[0]?.id || ''); setAutomationDraft(data.state.automationTasks?.[0] ? { ...EMPTY_AUTOMATION_TASK, ...data.state.automationTasks[0], password: '' } : EMPTY_AUTOMATION_TASK); }
        if (type === 'servers' && deleted.has(selectedServerId)) setSelectedServerId(data.state.servers[0]?.id || '');
        if (type === 'proxies' && deleted.has(selectedProxyId)) setSelectedProxyId(data.state.proxies[0]?.id || '');
        if (data.skippedCount) setConfigDeletionResult(data);
        toast(`已删除 ${data.deletedCount} 项${data.skippedCount ? `，保留 ${data.skippedCount} 项` : ''}`);
      } catch (error) { toast(error.message); }
      finally { configBulkDeleting.current = false; setActionBusy('configBulkDelete', false); }
    } });
  }

  async function deleteAutomationTask() {
    if (!automationTaskId) return;
    try {
      const data = await api(`/api/automation-tasks/${automationTaskId}`, { method: 'DELETE' });
      setState(data.state);
      setAutomationTaskId(data.state.automationTasks?.[0]?.id || '');
      setAutomationDraft(data.state.automationTasks?.[0] ? { ...EMPTY_AUTOMATION_TASK, ...data.state.automationTasks[0], password: '' } : EMPTY_AUTOMATION_TASK);
      toast('自动化任务已删除');
    } catch (error) { toast(error.message); }
  }

  async function runAutomation() {
    if (!automationTaskId || !automationHosts.trim()) { toast('请选择任务并输入 IP'); return; }
    try {
      setActionBusy('automationRun', true);
      const data = await api(`/api/automation-tasks/${automationTaskId}/execute`, { method: 'POST', body: JSON.stringify({ hosts: automationHosts }) });
      setAutomationJobId(data.jobId); setAutomationResults(data.results || []); toast('自动化任务已启动');
      setAutomationPaused(false);
    } catch (error) { toast(error.message); } finally { setActionBusy('automationRun', false); }
  }

  async function cancelAutomation() {
    if (!automationJobId) return;
    try {
      const data = await api(`/api/automation-jobs/${automationJobId}/cancel`, { method: 'POST' });
      automationCompletionNotifiedJobIdRef.current = automationJobId;
      setAutomationResults(data.results || []); toast('自动化任务已取消');
    } catch (error) { toast(error.message); }
  }

  async function clearAutomationResults() {
    if (!automationResults.length && !automationJobId) return;
    try {
      setActionBusy('clearAutomation', true);
      if (automationJobId && automationIsRunning) {
        await api(`/api/automation-jobs/${automationJobId}/cancel`, { method: 'POST' });
      }
      setAutomationResults([]);
      setAutomationJobId('');
      setAutomationPaused(false);
      setAutomationExpandedServerId('');
      toast(automationIsRunning ? '任务已取消并清空' : '执行结果已清空');
    } catch (error) { toast(error.message); } finally { setActionBusy('clearAutomation', false); }
  }

  async function retryAutomationFailed() {
    if (!automationJobId) return;
    try {
      const data = await api(`/api/automation-jobs/${automationJobId}/retry-failed`, { method: 'POST' });
      setAutomationJobId(data.jobId); setAutomationResults(data.results || []); toast('失败主机已重新排队');
      setAutomationPaused(false);
    } catch (error) { toast(error.message); }
  }

  async function toggleAutomationPause() {
    if (!automationJobId) return;
    try {
      const next = !automationPaused;
      await api(`/api/automation-jobs/${automationJobId}/${next ? 'pause' : 'resume'}`, { method: 'POST' });
      setAutomationPaused(next); toast(next ? '已暂停新连接' : '已继续执行');
    } catch (error) { toast(error.message); }
  }

  async function sendAutomationInput(serverId, data = '') {
    const key = `${automationJobId}:${serverId}`;
    if (automationServerInputSendingRef.current.has(key)) return;
    automationServerInputSendingRef.current.add(key);
    try {
      const response = await api(`/api/commands/jobs/${automationJobId}/input`, { method: 'POST', timeoutMs: 15000, body: JSON.stringify({ serverIds: [serverId], data }) });
      if (response.sent !== 1) throw new Error('当前主机未收到输入，请检查执行状态');
      toast('输入已发送');
    } catch (error) { toast(error.message); } finally { automationServerInputSendingRef.current.delete(key); }
  }

  function openAutomationInputDialog(mode = 'choice') {
    setAutomationInputDialog({ open: true, mode, value: '', awaitingServerIds: automationAwaitingIds });
  }

  function openSingleAutomationInputDialog(serverId) {
    setAutomationInputDialog({ open: true, mode: 'broadcast', value: '', awaitingServerIds: [serverId] });
  }

  function closeAutomationInputDialog() {
    if (automationInputSendingRef.current) return;
    setAutomationInputDialog({ open: false, mode: 'choice', value: '', awaitingServerIds: [] });
  }

  async function submitAutomationBroadcastInput() {
    if (automationInputSendingRef.current) return;
    if (!automationJobId || !automationInputDialog.awaitingServerIds.length) return;
    try {
      automationInputSendingRef.current = true;
      setActionBusy('automationInput', true);
      const data = await api(`/api/commands/jobs/${automationJobId}/input`, { method: 'POST', timeoutMs: 15000, body: JSON.stringify({ serverIds: automationInputDialog.awaitingServerIds, data: automationInputDialog.value }) });
      if (!data.sent) throw new Error('没有可接收输入的会话，内容已保留');
      if (data.sent !== automationInputDialog.awaitingServerIds.length) throw new Error(`仅 ${data.sent} 台主机收到输入，请确认状态后再操作，避免重复发送`);
      automationInputSendingRef.current = false;
      closeAutomationInputDialog();
      toast(`已向 ${data.sent || 0} 台主机发送输入`);
    } catch (error) { toast(error.message); } finally { automationInputSendingRef.current = false; setActionBusy('automationInput', false); }
  }

  async function submitAutomationPerServerInput() {
    if (automationInputSendingRef.current) return;
    if (!automationJobId || !automationInputDialog.awaitingServerIds.length) return;
    if (automationInputLines.length !== automationInputDialog.awaitingServerIds.length) { toast('输入行数与等待输入主机数量不一致'); return; }
    try {
      automationInputSendingRef.current = true;
      setActionBusy('automationInput', true);
      const data = await api(`/api/commands/jobs/${automationJobId}/input`, { method: 'POST', timeoutMs: 15000, body: JSON.stringify({ inputs: automationInputDialog.awaitingServerIds.map((serverId, index) => ({ serverId, data: automationInputLines[index] })) }) });
      if (!data.sent) throw new Error('没有可接收输入的会话，内容已保留');
      if (data.sent !== automationInputDialog.awaitingServerIds.length) throw new Error(`仅 ${data.sent} 台主机收到输入，请确认状态后再操作，避免重复发送`);
      automationInputSendingRef.current = false;
      closeAutomationInputDialog();
      toast(`已向 ${data.sent || 0} 台主机分别发送输入`);
    } catch (error) { toast(error.message); } finally { automationInputSendingRef.current = false; setActionBusy('automationInput', false); }
  }

  function openEditor(type, item = null) {
    if (type === 'server') {
      const next = item ? { ...item } : { ...EMPTY_SERVER, groupId: state.groups[0]?.id || 'group-default' };
      setServerDraft(next);
      setSelectedServerId(next.id || '');
    }
    if (type === 'command') {
      const next = item ? { ...item } : { ...EMPTY_COMMAND };
      setCommandDraft(next);
      setSelectedCommandId(next.id || '');
    }
    if (type === 'proxy') {
      const next = item ? { ...item } : { ...EMPTY_PROXY };
      setProxyDraft(next);
      setSelectedProxyId(next.id || '');
    }
    setEditorDialog({ open: true, type, mode: item ? 'edit' : 'create' });
  }

  async function duplicateServer(item) {
    if (!item) return;
    const passwordRequest = Symbol();
    setServerDraft({ ...EMPTY_SERVER, ...item, id: '', name: copyName(item.name), createdAt: '', updatedAt: '', password: '', passwordRequest });
    setSelectedServerId('');
    setShowServerPassword(false);
    setEditorDialog({ open: true, type: 'server', mode: 'create' });
    await loadCopyPassword('servers', item.id, passwordRequest, setServerDraft);
  }

  async function loadCopyPassword(resource, id, request, setDraft) {
    try {
      const data = await api(`/api/${resource}/${encodeURIComponent(id)}/password`, {
        timeoutMs: 15000,
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setDraft(current => current.passwordRequest === request ? { ...current, password: data.password || '', passwordRequest: undefined } : current);
    } catch (error) {
      setDraft(current => current.passwordRequest === request
        ? { ...current, passwordRequest: undefined, passwordCopyError: error.message }
        : current);
    }
  }

  function closeEditor() {
    if (editorSaves.current.server) return;
    setEditorDialog((current) => ({ ...current, open: false, mode: 'edit' }));
    setShowServerPassword(false);
    setServerDraft(current => ({ ...current, password: '', passwordRequest: undefined, passwordCopyError: undefined }));
  }

  function closeAutomationEditor() {
    if (editorSaves.current.automation) return;
    setAutomationEditorOpen(false);
    setAutomationDraft(current => ({ ...current, password: '', passwordRequest: undefined, passwordCopyError: undefined }));
  }

  function requireSelectedItem(type) {
    if (type === 'server' && !selectedServer) {
      toast('请先选择服务器');
      return false;
    }
    if (type === 'command' && !state.commands.find((item) => item.id === selectedCommandId)) {
      toast('请先选择命令');
      return false;
    }
    if (type === 'proxy' && !selectedProxy) {
      toast('请先选择代理');
      return false;
    }
    return true;
  }

  useEffect(() => {
    if (!editorDialog.open || editorDialog.type !== 'server') {
      return;
    }
    setShowServerPassword(false);
    if (!serverDraft.id) {
      return;
    }
    let cancelled = false;
    api(`/api/servers/${serverDraft.id}/password`, {
      onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
    })
      .then((data) => {
        if (cancelled) {
          return;
        }
        setServerDraft((current) => (current.id === serverDraft.id ? { ...current, password: data.password || '' } : current));
      })
      .catch((error) => {
        if (!cancelled) {
          toast(error.message);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [editorDialog.open, editorDialog.type, serverDraft.id]);

  async function saveServer() {
    if (editorSaves.current.server || serverDraft.passwordRequest || copyPasswordMissing(serverDraft)) return;
    editorSaves.current.server = true;
    try {
      setActionBusy('saveServer', true);
      const payload = { ...serverDraft, passwordCopyError: undefined, port: Number(serverDraft.port) || 22 };
      const data = await api(serverDraft.id ? `/api/servers/${serverDraft.id}` : '/api/servers', {
        method: serverDraft.id ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      setSelectedServerId(serverDraft.id || data.item?.id || '');
      toast(serverDraft.id ? '服务器已保存' : '服务器已新增');
    } catch (error) {
      toast(error.message);
      return;
    } finally {
      editorSaves.current.server = false;
      setActionBusy('saveServer', false);
    }
    closeEditor();
  }

  async function removeServer(ids = []) {
    const targetIds = Array.isArray(ids) && ids.length
      ? ids
      : (selectedServerId ? [selectedServerId] : []);
    if (!targetIds.length) {
      return;
    }
    try {
      let nextState = state;
      for (const id of targetIds) {
        const data = await api(`/api/servers/${id}`, {
          method: 'DELETE',
          onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
        });
        nextState = data.state;
      }
      setState(nextState);
      if (targetIds.includes(selectedServerId)) {
        setSelectedServerId(nextState.servers[0]?.id || '');
      }
      closeEditor();
      toast(targetIds.length === 1 ? '服务器已删除' : `已删除 ${targetIds.length} 台服务器`);
    } catch (error) {
      toast(error.message);
    }
  }

  function selectCommand(item = null) {
    setSelectedCommandId(item?.id || '');
    setCommandText(item ? item.command : temporaryCommandText);
    closeAssetDrawerOnMobile();
  }

  function updateCommandText(value) {
    setCommandText(value);
    if (!selectedCommandId) setTemporaryCommandText(value);
  }

  function saveTemporaryCommandAsTemplate() {
    if (!commandText.trim() || selectedCommandId) return;
    setCommandDraft({ ...EMPTY_COMMAND, command: commandText });
    setEditorDialog({ open: true, type: 'command', mode: 'create' });
  }

  async function saveCommand() {
    try {
      setActionBusy('saveCommand', true);
      const payload = { ...commandDraft };
      const data = await api(commandDraft.id ? `/api/commands/${commandDraft.id}` : '/api/commands', {
        method: commandDraft.id ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      setSelectedCommandId(commandDraft.id || data.item?.id || '');
      setCommandText(payload.command);
      closeEditor();
      toast(commandDraft.id ? '命令已保存' : '命令已新增');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('saveCommand', false);
    }
  }

  async function removeCommand(ids = []) {
    const targetIds = Array.isArray(ids) && ids.length
      ? ids
      : (selectedCommandId ? [selectedCommandId] : []);
    if (!targetIds.length) {
      return;
    }
    try {
      let nextState = state;
      for (const id of targetIds) {
        const data = await api(`/api/commands/${id}`, {
          method: 'DELETE',
          onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
        });
        nextState = data.state;
      }
      setState(nextState);
      if (targetIds.includes(selectedCommandId)) {
        setSelectedCommandId('');
        setCommandText(temporaryCommandText);
      }
      setExecutionResults([]);
      closeEditor();
      toast(targetIds.length === 1 ? '命令已删除' : `已删除 ${targetIds.length} 条命令`);
    } catch (error) {
      toast(error.message);
    }
  }

  async function saveProxy() {
    try {
      setActionBusy('saveProxy', true);
      const payload = { ...proxyDraft, port: Number(proxyDraft.port) || 1080 };
      const data = await api(proxyDraft.id ? `/api/proxies/${proxyDraft.id}` : '/api/proxies', {
        method: proxyDraft.id ? 'PUT' : 'POST',
        body: JSON.stringify(payload),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      setSelectedProxyId(proxyDraft.id || data.item?.id || '');
      closeEditor();
      toast(proxyDraft.id ? '代理已保存' : '代理已新增');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('saveProxy', false);
    }
  }

  async function removeProxy(ids = []) {
    const targetIds = Array.isArray(ids) && ids.length
      ? ids
      : (selectedProxyId ? [selectedProxyId] : []);
    if (!targetIds.length) {
      return;
    }
    try {
      let nextState = state;
      for (const id of targetIds) {
        const data = await api(`/api/proxies/${id}`, {
          method: 'DELETE',
          onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
        });
        nextState = data.state;
      }
      setState(nextState);
      if (targetIds.includes(selectedProxyId)) {
        setSelectedProxyId(nextState.proxies[0]?.id || '');
      }
      closeEditor();
      toast(targetIds.length === 1 ? '代理已删除' : `已删除 ${targetIds.length} 个代理`);
    } catch (error) {
      toast(error.message);
    }
  }

  function confirmSidebarDelete(type) {
    // The legacy no-selection shortcut must use the same confirmed batch
    // request and occupation checks as the explicit "全部删除" button.
    if (type === 'server' && !selectedServerId) { requestConfigDeleteAll('servers'); return; }
    if (type === 'proxy' && !selectedProxyId) { requestConfigDeleteAll('proxies'); return; }
    if (type === 'server') {
      const targetIds = selectedServerId ? [selectedServerId] : state.servers.map((item) => item.id);
      if (!targetIds.length) {
        toast('暂无可删除服务器');
        return;
      }
      openConfirm({
        title: selectedServerId ? '删除服务器' : '全部删除服务器',
        message: selectedServerId
          ? '确认删除当前服务器吗？'
          : `当前未选择服务器，确认删除全部 ${targetIds.length} 台服务器吗？`,
        onConfirm: () => removeServer(targetIds)
      });
      return;
    }

    if (type === 'command') {
      const targetIds = selectedCommandId ? [selectedCommandId] : [];
      if (!targetIds.length) {
        toast('暂无可删除命令');
        return;
      }
      openConfirm({
        title: '删除命令',
        message: '确认删除当前命令吗？',
        onConfirm: () => removeCommand(targetIds)
      });
      return;
    }

    if (type === 'proxy') {
      const targetIds = selectedProxyId ? [selectedProxyId] : state.proxies.map((item) => item.id);
      if (!targetIds.length) {
        toast('暂无可删除代理');
        return;
      }
      openConfirm({
        title: selectedProxyId ? '删除代理' : '全部删除代理',
        message: selectedProxyId
          ? '确认删除当前代理吗？'
          : `当前未选择代理，确认删除全部 ${targetIds.length} 个代理吗？`,
        onConfirm: () => removeProxy(targetIds)
      });
    }
  }

  async function saveGroup() {
    try {
      setActionBusy('saveGroup', true);
      const current = groupDialog.value;
      const data = await api(current.id ? `/api/groups/${current.id}` : '/api/groups', {
        method: current.id ? 'PUT' : 'POST',
        body: JSON.stringify(current),
        onUnauthorized: () => setAuth((currentAuth) => ({ ...currentAuth, authenticated: false }))
      });
      setState(data.state);
      setGroupDialog({ open: false, value: EMPTY_GROUP });
      toast(current.id ? '分组已保存' : '分组已新增');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('saveGroup', false);
    }
  }

  function confirmClearGroup(group) {
    const serverIds = state.servers.filter((item) => item.groupId === group.id).map((item) => item.id);
    if (!serverIds.length || busy.clearGroupServers) return;
    openConfirm({
      title: '清空服务器',
      message: `确定删除「${group.name}」内的全部 ${serverIds.length} 台服务器吗（包含搜索未显示的服务器）？分组将保留。仅删除面板中的服务器配置，不会删除远程机器。此操作不可撤销。`,
      onConfirm: () => clearGroupServers(group.id, serverIds)
    });
  }

  async function clearGroupServers(groupId, serverIds) {
    if (!serverIds.length || busy.clearGroupServers) return;
    try {
      setActionBusy('clearGroupServers', true);
      const data = await api(`/api/groups/${encodeURIComponent(groupId)}/servers`, {
        method: 'DELETE',
        body: JSON.stringify({ confirm: 'clear-group-servers', serverIds }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      toast(`已删除 ${data.deletedCount} 台服务器，分组已保留`);
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('clearGroupServers', false);
    }
  }

  async function removeGroup(id) {
    if (!id) {
      return;
    }
    try {
      const data = await api(`/api/groups/${id}`, {
        method: 'DELETE',
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      toast('分组已删除');
    } catch (error) {
      toast(error.message);
    }
  }

  async function previewImport() {
    setImportDialog((current) => ({ ...current, loading: true, confirmOverwrite: false }));
    try {
      setActionBusy('previewImport', true);
      const data = await api('/api/import/preview', {
        method: 'POST',
        body: JSON.stringify({ text: importDialog.text }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setImportDialog((current) => ({ ...current, loading: false, preview: data }));
    } catch (error) {
      setImportDialog((current) => ({ ...current, loading: false }));
      toast(error.message);
    } finally {
      setActionBusy('previewImport', false);
    }
  }

  async function applyImport(overwriteDuplicates) {
    if (!importDialog.preview) {
      toast('请先预览导入内容');
      return;
    }
    const items = importDialog.preview?.items || [];
    if (!items.length) {
      toast('没有可导入的服务器');
      return;
    }
    try {
      setActionBusy(overwriteDuplicates ? 'applyImportOverwrite' : 'applyImport', true);
      const data = await api('/api/import/apply', {
        method: 'POST',
        body: JSON.stringify({ items, overwriteDuplicates }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      setImportDialog({ open: false, text: '', preview: null, confirmOverwrite: false, loading: false });
      toast(overwriteDuplicates ? '重复服务器已覆盖导入' : '服务器已导入');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy(overwriteDuplicates ? 'applyImportOverwrite' : 'applyImport', false);
    }
  }

  function closeQuickImportDialog() {
    setQuickImportDialog(EMPTY_QUICK_IMPORT_DIALOG);
  }

  function applyQuickImport() {
    const hosts = parseQuickImportHosts(quickImportDialog.hosts);
    const name = formatImportField(quickImportDialog.name);
    const username = formatImportField(quickImportDialog.username || 'root');
    const password = formatImportField(quickImportDialog.password);
    const groupName = formatImportField(quickImportDialog.groupName);
    const port = Number(quickImportDialog.port);
    const safePort = Number.isFinite(port) && port >= 1 && port <= 65535 ? Math.trunc(port) : 22;

    if (!hosts.length) {
      toast('请先填写至少一个 IP');
      return;
    }
    if (!name) {
      toast('请填写统一名称');
      return;
    }

    const lines = hosts.map((host) => {
      const fields = [name, formatImportField(host), safePort, username || 'root'];
      if (groupName) {
        fields.push(password || '""', groupName);
      } else {
        fields.push(password);
      }
      return fields.join(' ');
    });

    setImportDialog((current) => ({
      ...current,
      text: [current.text.trim(), lines.join('\n')].filter(Boolean).join('\n'),
      preview: null,
      confirmOverwrite: false,
      loading: false
    }));
    closeQuickImportDialog();
    toast(`已生成 ${lines.length} 条导入内容`);
  }

  function openRunCommandConfirm() {
    if (!canRunCommand || busy.runCommand) {
      return;
    }
    setRunCommandConfirmOpen(true);
    setTemporaryKeywordsDialogOpen(false);
    setTemporaryInteractiveKeywordsText('');
  }

  async function runCommand(overrideInteractiveKeywords = interactiveKeywords) {
    if (runCommandSendingRef.current || isCommandRunning) return;
    if (!selectedServerIds.length) {
      toast('请先选择至少一台服务器');
      return;
    }
    const nextInteractiveKeywords = sanitizeInteractiveKeywords(overrideInteractiveKeywords, { fallbackToDefault: false });
    try {
      runCommandSendingRef.current = true;
      setActionBusy('runCommand', true);
      setRunCommandConfirmOpen(false);
      setTemporaryKeywordsDialogOpen(false);
      setHandledBatchInputSignature('');
      setBatchInputDialog(EMPTY_BATCH_INPUT_DIALOG);
      setResultTerminalServerId('');
      setCommandInteractiveKeywords(nextInteractiveKeywords);
      const data = await api('/api/commands/execute', {
        method: 'POST',
        body: JSON.stringify({
          serverIds: selectedServerIds,
          commandId: selectedCommandId,
          commandText,
          interactiveKeywords: nextInteractiveKeywords
        }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setExecutionResults(data.results || []);
      setLastExecutedCommand(data.command || commandText.trim());
      setCommandJobId(data.jobId || '');
      setCommandInteractiveKeywords(sanitizeInteractiveKeywords(data.interactiveKeywords, { fallbackToDefault: false }));
      setCommandJobStatus('running');
      toast(`已开始执行 ${data.results.length} 台服务器`);
    } catch (error) {
      toast(error.message);
      setActionBusy('runCommand', false);
    } finally {
      runCommandSendingRef.current = false;
    }
  }

  async function clearCommandResults() {
    if (!canClearCommandResults) {
      return;
    }
    try {
      setActionBusy('clearCommandResults', true);
      if (commandJobId && isCommandRunning) {
        await api(`/api/commands/jobs/${commandJobId}/cancel`, {
          method: 'POST',
          body: JSON.stringify({}),
          onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
        });
      }
      setExecutionResults([]);
      setLastExecutedCommand('');
      setCommandJobId('');
      setCommandInteractiveKeywords(interactiveKeywords);
      setCommandJobStatus('idle');
      setHandledBatchInputSignature('');
      setBatchInputDialog(EMPTY_BATCH_INPUT_DIALOG);
      setBusy((current) => ({ ...current, runCommand: false }));
      toast(isCommandRunning ? '已发送 Ctrl+C 并清空当前执行任务' : '执行结果已清空');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('clearCommandResults', false);
    }
  }

  function toggleServerChecked(serverId) {
    setSelectedServerIds((current) =>
      current.includes(serverId) ? current.filter((id) => id !== serverId) : [...current, serverId]
    );
  }

  function openTerminal(serverItem, options = {}) {
    if (!serverItem) {
      return null;
    }
    const { fullscreen = false } = options;
    const nextInstanceNo = terminalSessions
      .filter((item) => item.serverId === serverItem.id)
      .reduce((max, item) => Math.max(max, Number.isInteger(item.instanceNo) ? item.instanceNo : -1), -1) + 1;
    const session = {
      id: crypto.randomUUID(),
      serverId: serverItem.id,
      instanceNo: nextInstanceNo,
      title: formatTerminalSessionTitle(serverItem.name, nextInstanceNo)
    };
    setTerminalSessions((current) => [...current, session]);
    setActiveTerminalId(session.id);
    if (fullscreen) {
      setTerminalFullscreenOpen(true);
    }
    return session;
  }

  function openResultTerminalByServerId(serverId) {
    if (!serverId) {
      return;
    }
    setTerminalFullscreenOpen(false);
    setResultTerminalServerId(serverId);
  }

  function openResultTerminal(resultItem) {
    openResultTerminalByServerId(resultItem?.serverId || '');
  }

  function closeBatchInputDialog() {
    setBatchInputDialog(EMPTY_BATCH_INPUT_DIALOG);
  }

  function markInputSent(serverIds) {
    const sent = new Set(serverIds);
    setExecutionResults((current) => current.map((item) => sent.has(item.serverId)
      ? { ...item, status: 'running', awaitingInput: false } : item));
  }

  function openBroadcastInputDialog() {
    setBatchInputDialog((current) => ({
      ...current,
      open: true,
      mode: batchInputReady ? 'broadcast' : 'wait',
      value: current.mode === 'broadcast' ? current.value : '',
      awaitingServerIds: awaitingInputResults.map((item) => item.serverId),
      signature: awaitingInputSignature
    }));
  }

  function openPerServerInputDialog() {
    setBatchInputDialog((current) => ({
      ...current,
      open: true,
      mode: batchInputReady ? 'per-server' : 'wait',
      value: current.mode === 'per-server' ? current.value : '',
      awaitingServerIds: awaitingInputResults.map((item) => item.serverId),
      signature: awaitingInputSignature
    }));
  }

  function chooseBatchInputIndividually(serverId) {
    if (!batchInputReady) {
      return;
    }
    const firstServerId = serverId || batchInputDialog.awaitingServerIds[0] || awaitingInputResults[0]?.serverId || '';
    closeBatchInputDialog();
    if (firstServerId) {
      openResultTerminalByServerId(firstServerId);
      toast('已进入服务器会话，继续点击结果卡片即可处理其他服务器。');
    }
  }

  function handleAuthSubmit(event) {
    event.preventDefault();
    void submitAuth(!auth.configured ? 'setup' : 'login');
  }

  async function submitBatchInput() {
    if (batchInputSendingRef.current) return;
    if (!batchInputReady || !commandJobId || !batchInputDialog.awaitingServerIds.length) {
      toast('服务器状态已变化，请等待执行暂停后再发送，输入内容已保留');
      return;
    }
    try {
      batchInputSendingRef.current = true;
      commandInputEpochRef.current += 1;
      setActionBusy('submitBatchInput', true);
      const data = await api(`/api/commands/jobs/${commandJobId}/input`, {
        method: 'POST',
        timeoutMs: 15000,
        body: JSON.stringify({
          serverIds: batchInputDialog.awaitingServerIds,
          data: batchInputValueRef.current
        }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      if (!data.sent) throw new Error('没有可接收输入的会话，内容已保留');
      markInputSent(data.serverIds || batchInputDialog.awaitingServerIds);
      if (data.sent !== batchInputDialog.awaitingServerIds.length) throw new Error(`仅 ${data.sent} 台服务器收到输入，请确认状态后再操作，避免重复发送`);
      closeBatchInputDialog();
      toast(`已向 ${data.sent || 0} 台服务器发送输入`);
    } catch (error) {
      toast(error.message);
    } finally {
      batchInputSendingRef.current = false;
      commandInputEpochRef.current += 1;
      setActionBusy('submitBatchInput', false);
    }
  }

  async function submitPerServerInput() {
    if (batchInputSendingRef.current) return;
    if (!batchInputReady || !commandJobId || !batchInputDialog.awaitingServerIds.length) {
      toast('服务器状态已变化，请等待执行暂停后再发送，输入内容已保留');
      return;
    }
    const lines = parsePerServerInputLines(
      batchInputValueRef.current,
      batchInputDialog.awaitingServerIds.length
    );
    if (lines.length !== batchInputDialog.awaitingServerIds.length) {
      toast('输入行数与服务器数量不一致');
      return;
    }
    try {
      batchInputSendingRef.current = true;
      commandInputEpochRef.current += 1;
      setActionBusy('submitBatchInput', true);
      const data = await api(`/api/commands/jobs/${commandJobId}/input`, {
        method: 'POST',
        body: JSON.stringify({
          inputs: batchInputDialog.awaitingServerIds.map((serverId, index) => ({
            serverId,
            data: lines[index]
          }))
        }),
        timeoutMs: 15000,
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      if (!data.sent) throw new Error('没有可接收输入的会话，内容已保留');
      if (data.sent !== batchInputDialog.awaitingServerIds.length) throw new Error(`仅 ${data.sent} 台服务器收到输入，请确认状态后再操作，避免重复发送`);
      markInputSent(data.serverIds || batchInputDialog.awaitingServerIds);
      closeBatchInputDialog();
      toast(`已向 ${data.sent || 0} 台服务器分别发送输入`);
    } catch (error) {
      toast(error.message);
    } finally {
      batchInputSendingRef.current = false;
      commandInputEpochRef.current += 1;
      setActionBusy('submitBatchInput', false);
    }
  }

  function saveInteractiveKeywords() {
    setInteractiveKeywords(parseInteractiveKeywordsText(interactiveKeywordsText));
    setInteractiveKeywordsDialogOpen(false);
    toast('交互规则已保存');
  }

  async function runCommandWithGlobalKeywords() {
    await runCommand(interactiveKeywords);
  }

  function openTemporaryInteractiveKeywordsDialog() {
    setRunCommandConfirmOpen(false);
    setTemporaryKeywordsDialogOpen(true);
    setTemporaryInteractiveKeywordsText('');
  }

  async function runCommandWithTemporaryKeywords() {
    await runCommand(parseInteractiveKeywordsText(temporaryInteractiveKeywordsText, { fallbackToDefault: false }));
  }

  function openServerPicker() {
    setServerPickerMode('command');
    setPickerSearch('');
    setPickerGroupId('all');
    setPickerSelectedIds(selectedServerIds);
    setServerPickerOpen(true);
  }

  function openProxyServerPicker() {
    if (!requireSelectedItem('proxy')) {
      return;
    }
    setServerPickerMode('proxy');
    setPickerSearch('');
    setPickerGroupId('all');
    setPickerSelectedIds([]);
    setServerPickerOpen(true);
  }

  function pastePickerSearch(event) {
    const text = event.clipboardData.getData('text');
    if (!/[\r\n\t]/.test(text)) return;
    // Single-line inputs otherwise remove newlines and join adjacent IPs.
    // Replace only the selected text and keep the caret after the insertion.
    event.preventDefault();
    const input = event.currentTarget;
    input.setRangeText(text.replace(/\s+/g, ' '), input.selectionStart, input.selectionEnd, 'end');
    setPickerSearch(input.value);
  }

  function toggleGroupChecked(groupId) {
    const ids = state.servers.filter((item) => item.groupId === groupId).map((item) => item.id);
    const fullySelected = ids.length > 0 && ids.every((id) => pickerSelectedIds.includes(id));
    setPickerSelectedIds((current) => {
      if (fullySelected) {
        return current.filter((id) => !ids.includes(id));
      }
      return Array.from(new Set([...current, ...ids]));
    });
  }

  function selectAllServers() {
    setPickerSelectedIds(state.servers.map((item) => item.id));
  }

  function selectCurrentPickerGroup() {
    const ids = pickerFilteredServers.map((item) => item.id);
    setPickerSelectedIds((current) => Array.from(new Set([...current, ...ids])));
  }

  function clearCurrentPickerGroup() {
    const ids = new Set(pickerFilteredServers.map((item) => item.id));
    setPickerSelectedIds((current) => current.filter((id) => !ids.has(id)));
  }

  function togglePickerServerChecked(serverId) {
    setPickerSelectedIds((current) =>
      current.includes(serverId) ? current.filter((id) => id !== serverId) : [...current, serverId]
    );
  }

  async function applySelectedServersToProxy() {
    if (!selectedProxy) {
      toast('请先选择代理');
      return;
    }
    if (!pickerSelectedIds.length) {
      toast('请先选择至少一台服务器');
      return;
    }

    try {
      setActionBusy('applyProxyServers', true);
      const data = await api(`/api/proxies/${selectedProxy.id}/assign`, {
        method: 'POST',
        body: JSON.stringify({ serverIds: pickerSelectedIds }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      setServerPickerOpen(false);
      setPickerSelectedIds([]);
      toast(`已应用到 ${pickerSelectedIds.length} 台服务器`);
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy('applyProxyServers', false);
    }
  }

  async function unassignProxyServers(serverIds = [], clearAll = false) {
    if (!selectedProxy) {
      toast('请先选择代理');
      return;
    }
    if (!clearAll && !serverIds.length) {
      return;
    }

    try {
      setActionBusy(clearAll ? 'clearAllProxyServers' : `unassignProxy:${serverIds.join(',')}`, true);
      const data = await api(`/api/proxies/${selectedProxy.id}/unassign`, {
        method: 'POST',
        body: JSON.stringify({ serverIds, clearAll }),
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      });
      setState(data.state);
      toast(clearAll ? '已全部取消' : '已取消应用');
    } catch (error) {
      toast(error.message);
    } finally {
      setActionBusy(clearAll ? 'clearAllProxyServers' : `unassignProxy:${serverIds.join(',')}`, false);
    }
  }

  async function confirmServerPicker() {
    if (serverPickerMode === 'command') {
      setSelectedServerIds(pickerSelectedIds);
      setServerPickerOpen(false);
      return;
    }

    await applySelectedServersToProxy();
  }

  function closeTerminal(sessionId) {
    api('/api/terminal-sessions/' + encodeURIComponent(sessionId), {
      method: 'DELETE',
      onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
    }).catch(() => undefined);
    setTerminalSessions((current) => {
      const closingIndex = current.findIndex((item) => item.id === sessionId);
      if (closingIndex === -1) {
        return current;
      }
      const nextSessions = current.filter((item) => item.id !== sessionId);
      if (activeTerminalId === sessionId) {
        const fallbackSession = nextSessions[closingIndex] || nextSessions[closingIndex - 1] || null;
        setActiveTerminalId(fallbackSession?.id || '');
      }
      return nextSessions;
    });
  }

  function closeAllTerminals() {
    for (const session of terminalSessions) {
      api('/api/terminal-sessions/' + encodeURIComponent(session.id), {
        method: 'DELETE',
        onUnauthorized: () => setAuth((current) => ({ ...current, authenticated: false }))
      }).catch(() => undefined);
    }
    setTerminalSessions([]);
    setActiveTerminalId('');
    setTerminalFullscreenOpen(false);
  }

  function closeAssetDrawerOnMobile() {
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches) {
      setAssetDrawerOpen(false);
    }
  }

  if (auth.loading) {
    return (
      <div className="auth-shell">
        <div className="auth-card loading-card">
          <div className="brand-mark">N</div>
          <strong>NuroSSH</strong>
          <span>正在加载控制台</span>
        </div>
      </div>
    );
  }

  if (!auth.configured || !auth.authenticated) {
    const isSetup = !auth.configured;
    return (
      <div className="auth-shell auth-welcome">
        <div className="auth-backdrop" aria-hidden="true"><div className="auth-orb auth-orb-one" /><div className="auth-orb auth-orb-two" /><div className="auth-background-grid" /></div>
        <div className="auth-layout">
          <section className="auth-panel">
            <div className="auth-brand">
              <div className="brand-mark">N</div>
              <div>
                <strong>NuroSSH</strong>
                <span>你的服务器工作台</span>
              </div>
            </div>
            <div className="auth-copy">
              <span className="label-chip">{isSetup ? '从这里开始' : '欢迎回来'}</span>
              <h1>{isSetup ? '开启你的运维工作台' : '你的服务器工作台'}</h1>
              <p>终端、批量任务与网络管理，在一个工作台里完成。</p>
            </div>
            <div className="auth-terminal-preview" aria-hidden="true">
              <div className="auth-terminal-top"><span><i /><i /><i /></span><span>NuroSSH / workspace</span></div>
              <div className="auth-terminal-lines"><div><em>~</em> ssh your-server</div><div className="auth-terminal-note">终端 · 自动化 · 探针守护</div><div><em>❯</em> <span className="auth-terminal-cursor" /></div></div>
            </div>
            <div className="auth-grid">
              <div className="auth-kpi"><strong>SSH</strong><span>浏览器终端</span></div>
              <div className="auth-kpi"><strong>Command</strong><span>高级命令执行</span></div>
              <div className="auth-kpi"><strong>Smart Ops</strong><span>智能运维</span></div>
            </div>
          </section>

          <form className="auth-form-card" onSubmit={handleAuthSubmit} aria-labelledby="auth-title" aria-busy={Boolean(busy[isSetup ? 'setup' : 'login'])}>
            <div className="auth-form-head">
              <div className="auth-form-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"><rect x="5" y="10" width="14" height="11" rx="3" /><path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3" /></svg></div>
              <h2 id="auth-title">{isSetup ? '创建管理员账户' : '登录 NuroSSH'}</h2>
              <span>{isSetup ? '设置登录凭证，密码至少 4 位。' : '输入账号和密码，继续进入工作台。'}</span>
            </div>

            <div className="field-grid single">
              <Field label="用户名">
                <input
                  name="username"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={authForm.username}
                  onChange={(event) => setAuthForm((current) => ({ ...current, username: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitAuth(isSetup ? 'setup' : 'login');
                    }
                  }}
                  placeholder="输入用户名"
                />
              </Field>
              <Field label="密码">
                <input
                  type="password"
                  name="password"
                  autoComplete={isSetup ? 'new-password' : 'current-password'}
                  value={authForm.password}
                  onChange={(event) => setAuthForm((current) => ({ ...current, password: event.target.value }))}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      void submitAuth(isSetup ? 'setup' : 'login');
                    }
                  }}
                  placeholder="输入密码"
                />
              </Field>
              {isSetup ? (
                <Field label="确认密码">
                  <input
                    type="password"
                    name="confirmPassword"
                    autoComplete="new-password"
                    value={authForm.confirmPassword}
                    onChange={(event) => setAuthForm((current) => ({ ...current, confirmPassword: event.target.value }))}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void submitAuth(isSetup ? 'setup' : 'login');
                      }
                    }}
                    placeholder="再次输入密码"
                  />
                </Field>
              ) : null}
            </div>

              {authError ? <div className="auth-error" role="alert">{authError}</div> : null}

              <button
                type="submit"
                className={'primary auth-submit ' + (busy[isSetup ? 'setup' : 'login'] ? 'is-loading' : '')}
                disabled={busy[isSetup ? 'setup' : 'login']}
              >
              <span>{busy[isSetup ? 'setup' : 'login'] ? '处理中...' : (isSetup ? '创建并进入控制台' : '登录')}</span>
              {!busy[isSetup ? 'setup' : 'login'] ? <svg className="auth-submit-arrow" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M5 12h14m-6-6 6 6-6 6" /></svg> : null}
            </button>
            <p className="auth-form-footnote">{isSetup ? '此账号用于管理你的服务器与任务。' : '登录你的工作台，接续手边的工作。'}</p>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className={'console-shell ' + (workspaceFullscreenActive ? 'console-shell-terminal-fullscreen' : '')}>
      <header className={'console-topbar ' + (workspaceFullscreenActive ? 'console-topbar-hidden' : '')}>
        <div className="brand-cluster">
          <div className="brand-mark">N</div>
          <div>
            <strong>NuroSSH</strong>
            <span>Server workspace</span>
          </div>
        </div>

        <nav className="top-tabs" ref={topTabsRef}>
          {TABS.map((item) => {
            const Icon = item.icon;
            return (
              <button key={item.key} className={'top-tab ' + (tab === item.key ? 'active' : '')} onClick={async () => { if (tab === 'notes' && item.key !== 'notes' && notesBeforeLeave.current && !await notesBeforeLeave.current()) return; changeNavigation(item.key, search); }}>
                <Icon />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="top-actions">
          <div className="search-shell">
            <SearchIcon />
            <input type="search" value={search} onChange={(event) => changeNavigation(tab, event.target.value)} placeholder={compactSearchPlaceholder} aria-label={searchPlaceholder} title={searchPlaceholder} />
          </div>
          <button
            className="ghost theme-toggle"
            title={theme === 'nuro-dark' ? '切换到 HBX 护眼主题' : '切换到深色主题'}
            onClick={() => setTheme((current) => (current === 'nuro-dark' ? 'hbx-light' : 'nuro-dark'))}
          >
            <ThemeIcon theme={theme} />
          </button>
          {!['webhooks', 'authenticator', 'epay', 'tgHosting'].includes(tab) ? <button className="ghost mobile-only" onClick={() => setAssetDrawerOpen((value) => !value)}>列表</button> : null}
          {tab === 'servers' ? <button className="ghost" onClick={() => setImportDialog((current) => ({ ...current, open: true }))}>导入</button> : null}
          <button className="ghost user-pill" onClick={() => setSettingsDialogOpen(true)}>
            <GearIcon />
            <span>设置</span>
          </button>
        </div>
      </header>

      <div className={'console-body ' + (workspaceFullscreenActive ? 'console-body-terminal-fullscreen' : '') + (tab === 'automation' ? ' automation-layout' : '') + (['webhooks', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(tab) ? ' orchestration-layout' : '')}>
        {!workspaceFullscreenActive ? (
          <button
            className={'mobile-drawer-scrim ' + (assetDrawerOpen ? 'open' : '')}
            type="button"
            aria-label="关闭列表"
            onClick={() => setAssetDrawerOpen(false)}
          />
        ) : null}
        <aside className={'surface side-panel ' + (assetDrawerOpen ? 'open' : '') + ' ' + (workspaceFullscreenActive ? 'side-panel-hidden' : '') + (tab === 'automation' ? ' automation-aside' : '') + (['webhooks', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(tab) ? ' orchestration-aside' : '')}>
            <div className="side-head">
            {tab === 'automation' ? <div className="automation-list-heading">
              <div>
                <strong>自动化任务</strong>
                <span>{automationTasks.length} 个任务</span>
              </div>
            </div> : <div>
              <strong>{tab === 'servers' ? '资产树' : tab === 'commands' ? '命令模板' : tab === 'webhooks' ? 'Webhook 任务' : tab === 'probes' ? '探针管理' : tab === 'pools' ? '备用 IP 池' : tab === 'dns' ? '解析管理' : tab === 'epay' ? '易支付' : '代理列表'}</strong>
              <span>
                {tab === 'servers'
                  ? `${state.servers.length} 台服务器`
                    : tab === 'commands'
                      ? `${state.commands.length} 条命令`
                      : tab === 'webhooks'
                          ? '独立工作区'
                          : tab === 'probes'
                            ? `${state.probes?.length || 0} 个探针`
                            : tab === 'pools'
                              ? `${state.ipPools?.length || 0} 个池`
                              : tab === 'dns'
                                ? `${state.dnsAccounts?.length || 0} 个账号`
                                : tab === 'epay'
                                  ? '商户收款监控'
                                : `${state.proxies.length} 个代理`}
              </span>
            </div>}
            <div className="toolbar">
              {tab === 'servers' ? (
                <>
                  <button className="ghost" onClick={() => {
                    if (requireSelectedItem('server')) {
                      openEditor('server', selectedServer);
                    }
                  }}>编辑</button>
                  <button className="primary" onClick={() => resetCreateDraft('server')}>新增</button>
                  <button className="ghost danger-text-button" onClick={() => confirmSidebarDelete('server')}>删除</button>
                  <button className="ghost danger-text-button" disabled={busy.configBulkDelete || !(state.servers || []).length} onClick={() => requestConfigDeleteAll('servers')}>全部删除</button>
                </>
              ) : null}
              {tab === 'commands' ? (
                <>
                  <button className="ghost" onClick={() => {
                    if (requireSelectedItem('command')) {
                      openEditor('command', selectedCommand);
                    }
                  }} disabled={!selectedCommand}>编辑</button>
                  <button className="primary" onClick={() => resetCreateDraft('command')}>新增</button>
                  <button className="ghost danger-text-button" disabled={!selectedCommand} onClick={() => confirmSidebarDelete('command')}>删除</button>
                  <button className="ghost danger-text-button" disabled={busy.configBulkDelete || !(state.commands || []).length} onClick={() => requestConfigDeleteAll('commands')}>全部删除</button>
                </>
              ) : null}
              {tab === 'automation' ? (
                <>
                  <button className="ghost" onClick={() => editAutomationTask()} disabled={!automationTaskId}>编辑</button>
                  <button className="primary" onClick={() => resetCreateDraft('automation')}>新增</button>
                  <button className="ghost danger-text-button" onClick={() => openConfirm({ title: '删除自动化任务', message: '确认删除当前任务吗？', onConfirm: deleteAutomationTask })} disabled={!automationTaskId}>删除</button>
                  <button className="ghost danger-text-button" disabled={busy.configBulkDelete || !(state.automationTasks || []).length} onClick={() => requestConfigDeleteAll('automation')}>全部删除</button>
                </>
              ) : null}
              {tab === 'proxies' ? (
                <>
                  <button className="ghost" onClick={() => {
                    if (requireSelectedItem('proxy')) {
                      openEditor('proxy', selectedProxy);
                    }
                  }}>编辑</button>
                  <button className="primary" onClick={() => resetCreateDraft('proxy')}>新增</button>
                  <button className="ghost danger-text-button" onClick={() => confirmSidebarDelete('proxy')}>删除</button>
                  <button className="ghost danger-text-button" disabled={busy.configBulkDelete || !(state.proxies || []).length} onClick={() => requestConfigDeleteAll('proxies')}>全部删除</button>
                </>
              ) : null}
            </div>
          </div>

          {tab === 'servers' ? (
            <div className="panel-scroll">
              {state.groups.map((group) => {
                const items = visibleServersByGroup.get(group.id) || [];
                const collapsed = collapsedGroups[group.id];
                return (
                  <div key={group.id} className="tree-group">
                    <div className="tree-group-head">
                      <button className="tree-group-button" onClick={() => setCollapsedGroups((current) => ({ ...current, [group.id]: !current[group.id] }))}>
                        <ChevronIcon collapsed={collapsed} />
                        <strong>{group.name}</strong>
                        <span>{items.length}</span>
                      </button>
                      <div className="row-actions">
                        <button className="icon-button group-export-button" title="导出本组服务器" aria-label={`导出 ${group.name} 的服务器`} onClick={() => setExportGroup({ ...group })}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M12 3v12m-4-4 4 4 4-4M5 15v5h14v-5" /></svg></button>
                        <button className="icon-button" onClick={() => setGroupDialog({ open: true, value: { ...group } })}><EditIcon /></button>
                        {group.id === 'group-default' ? (
                          <button
                            className="icon-button danger"
                            title={busy.clearGroupServers ? '正在清空服务器…' : '清空服务器（保留分组）'}
                            aria-label="清空服务器（保留分组）"
                            disabled={busy.clearGroupServers || !state.servers.some((item) => item.groupId === group.id)}
                            onClick={() => confirmClearGroup(group)}
                          ><TrashIcon /></button>
                        ) : (
                          <button className="icon-button danger" onClick={() => openConfirm({
                            title: '删除分组',
                            message: '确认删除当前分组吗？分组下的服务器也会一起删除。',
                            onConfirm: () => removeGroup(group.id)
                          })}><TrashIcon /></button>
                        )}
                      </div>
                    </div>

                    {!collapsed ? (
                      <div className="tree-list">
                        {items.length ? (
                          items.map((serverItem) => (
                            <div
                              key={serverItem.id}
                              className={'tree-item ' + (selectedServerId === serverItem.id ? 'selected' : '')}
                              onClick={(event) => {
                                if (event.detail === 3) {
                                  duplicateServer(serverItem);
                                  return;
                                }
                                setSelectedServerId(serverItem.id);
                                closeAssetDrawerOnMobile();
                              }}
                            >
                              <div className="tree-copy">
                                <strong>{serverItem.name}</strong>
                                <span>{serverItem.host}:{serverItem.port}</span>
                              </div>
                              <div className="tree-actions">
                                {serverItem.proxyId ? <em>代理</em> : null}
                                <button
                                  className="icon-button"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openEditor('server', serverItem);
                                  }}
                                >
                                  <EditIcon />
                                </button>
                                <button
                                  className="icon-button"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    openTerminal(serverItem);
                                  }}
                                >
                                  <PlayIcon />
                                </button>
                              </div>
                            </div>
                          ))
                        ) : (
                          <div className="empty-line">这个分组下没有服务器</div>
                        )}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {tab === 'commands' ? (
            <div className="panel-scroll stack-list">
              <button
                className={'stack-card temporary-command-card ' + (!selectedCommandId ? 'selected' : '')}
                aria-pressed={!selectedCommandId}
                onClick={() => selectCommand()}
              >
                <strong>临时命令</strong>
                <span>直接输入，无需保存模板</span>
              </button>
              {filteredCommands.map((item) => (
                <button
                  key={item.id}
                  className={'stack-card ' + (selectedCommandId === item.id ? 'selected' : '')}
                  onClick={() => selectCommand(item)}
                >
                  <strong>{item.name}</strong>
                </button>
              ))}
            </div>
          ) : null}

          {tab === 'automation' ? (
            <div className="panel-scroll stack-list automation-task-list">
              {visibleAutomationTasks.length ? <GuardSortableList items={visibleAutomationTasks} records={automationTasks}
                order={automationTaskOrder} scope={search} resource={ORCHESTRATION_ORDERS.automation.resource}
                orderKey={ORCHESTRATION_ORDERS.automation.orderKey} api={api} onOrder={publishOrder} toast={toast}
                onSaving={onOrderSaving} showHandle={false} dragFromContent disabled={busy.automationSave || busy.configBulkDelete}>
                {(item, dragProps) => (
                  <button type="button" {...dragProps} className={'stack-card automation-task-card ' + (automationTaskId === item.id ? 'selected' : '')}
                    onClick={event => {
                      if (event.detail === 3) { duplicateAutomationTask(item); return; }
                      selectAutomationTask(item);
                      closeAssetDrawerOnMobile();
                    }}>
                    <div><span className="automation-task-mark" data-sort-touch-target><AutomationIcon /></span><strong>{item.name}</strong></div>
                    <span>{item.steps?.length || 0} 个步骤</span><em>{item.concurrency} 并发</em>
                  </button>
                )}
              </GuardSortableList> : <div className="empty-line">{automationTasks.length ? '没有匹配的自动化任务' : '还没有自动化任务'}</div>}
            </div>
          ) : null}

          {tab === 'proxies' ? (
            <div className="panel-scroll stack-list">
              {filteredProxies.map((item) => (
                <button
                  key={item.id}
                  className={'stack-card ' + (selectedProxyId === item.id ? 'selected' : '')}
                  onClick={() => {
                    setSelectedProxyId(item.id);
                    closeAssetDrawerOnMobile();
                  }}
                >
                  <strong>{item.name}</strong>
                </button>
              ))}
            </div>
          ) : null}
        </aside>

          <main className={'main-column ' + (workspaceFullscreenActive ? 'main-column-terminal-fullscreen' : '') + (['webhooks', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(tab) ? ' orchestration-main' : '')}>
          {tab === 'webhooks' ? <Suspense fallback={<div className="ops-empty">正在加载 Webhook 任务…</div>}><WebhookWorkspace botOrder={state.telegramBotOrder} api={api} toast={toast} Dialog={Dialog} cache={webhookCache} search={search} onSearchScopeChange={setWorkspaceSearchScope} /></Suspense> : null}
          {['probes', 'pools', 'dns', 'telegram'].includes(tab) ? (
            <Suspense fallback={<div className="ops-empty">正在加载工作区…</div>}>
              <OrchestrationWorkspace tab={tab} state={state} stateReady={stateLoaded} orderChangeRef={orderChange} displayOrders={displayOrders} onOrder={publishOrder} onOrderSaving={onOrderSaving} dynamicGuardCache={dynamicGuardCache} search={search} onSearchChange={value => changeNavigation(tab, value)} initialSection={initialSection} onSectionChange={changeOrchestrationSection} onSearchScopeChange={setWorkspaceSearchScope} api={api} onState={setState} toast={toast} Dialog={Dialog} onHistoryCleanup={requestHistoryCleanup} onOpenHistory={setHistoryScope} historyRevision={historyRevision} historyClearing={busy.clearHistory} />
            </Suspense>
          ) : null}
          {tab === 'cloud' ? <Suspense fallback={<div className="ops-empty">正在加载自动补机…</div>}>
            <CloudWorkspace api={api} toast={toast} Dialog={Dialog} cache={cloudCache} username={auth.username} search={search} initialSection={initialSection} displayOrders={state}
              onSearchScopeChange={setWorkspaceSearchScope} onSectionChange={section => saveWorkspaceLocation(auth.username, 'cloud', { section })}
              onConnect={server => {
                setState(current => current.servers.some(item => item.id === server.id) ? current : { ...current, servers: [...current.servers, server] });
                changeNavigation('servers', '');
                openTerminal(server);
              }} />
          </Suspense> : null}
          {tab === 'renewals' ? (
            <Suspense fallback={<div className="ops-empty">正在加载续费管理…</div>}>
              <RenewalWorkspace state={state} search={search} onSearchScopeChange={setWorkspaceSearchScope} api={api} onState={setState} toast={toast} Dialog={Dialog} />
            </Suspense>
          ) : null}
          {tab === 'notes' ? <Suspense fallback={<div className="surface workspace-panel">正在加载笔记...</div>}><NotesWorkspace key={auth.username} username={auth.username} api={api} toast={toast} search={search} onSearchScopeChange={setWorkspaceSearchScope} onBeforeLeave={handler => { notesBeforeLeave.current = handler; }} /></Suspense> : null}
          {tab === 'authenticator' ? <Suspense fallback={<div className="ops-empty">正在加载验证器…</div>}><AuthenticatorWorkspace api={api} toast={toast} Dialog={Dialog} search={search} onSearchScopeChange={setWorkspaceSearchScope} /></Suspense> : null}
          {tab === 'epay' ? <Suspense fallback={<div className="ops-empty">正在加载易支付…</div>}><EpayWorkspace api={api} toast={toast} Dialog={Dialog} search={search} onSearchScopeChange={setWorkspaceSearchScope} /></Suspense> : null}
          {tab === 'tgHosting' ? <Suspense fallback={<div className="ops-empty">正在加载 TG 托管…</div>}><TgHostingWorkspace api={api} toast={toast} search={search} onSearchScopeChange={setWorkspaceSearchScope} /></Suspense> : null}
          {tab === 'automation' ? (
            <section className="automation-board">
              <div className="automation-page-head surface">
                <div className="automation-title-block"><span className="automation-kicker">批量工作台</span><strong>{selectedAutomationTask?.name || '自动化任务'}</strong><span>{selectedAutomationTask ? `${selectedAutomationTask.steps?.length || 0} 个步骤 · 并发 ${selectedAutomationTask.concurrency}` : '从左侧选择一个任务开始执行'}</span></div>
                <div className="toolbar"><button className="ghost" onClick={() => setHistoryScope('automationRuns')}>执行记录</button></div>
              </div>

              <div className="automation-workspace-grid">
                <div className="automation-right-column">
                  {!automationTasks.length ? <div className="surface automation-no-task-panel"><span className="automation-empty-icon"><AutomationIcon /></span><strong>还没有自动化任务</strong><span>从左侧新增一个任务，配置 SSH、命令和交互步骤。</span><button className="primary" onClick={() => resetCreateDraft('automation')}>新增自动化任务</button></div> : <>
                  <div className="surface automation-run-panel">
                    <div className="workspace-head"><div><strong>批量执行</strong><span>输入 IP 后启动当前任务</span></div><div className="toolbar"><button className={'primary ' + (busy.automationRun ? 'is-loading' : '')} onClick={runAutomation} disabled={busy.automationRun || !automationTaskId || automationIsRunning}>{busy.automationRun ? '启动中...' : '开始执行'}</button>{automationIsRunning ? <button className="ghost" onClick={toggleAutomationPause}>{automationPaused ? '继续' : '暂停'}</button> : null}</div></div>
                    <div className="automation-run-form"><label><span>执行任务</span><select value={automationTaskId} onChange={(e) => selectAutomationTask(automationTasks.find((item) => item.id === e.target.value))}>{automationTasks.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label><span>目标 IP</span><textarea className="automation-hosts" rows={8} value={automationHosts} onChange={(e) => setAutomationHosts(e.target.value)} placeholder="192.168.1.10\n192.168.1.11\n每行一个，也支持逗号分隔" /></label></div>
                  </div>
                  <div className="surface automation-results-panel">
                    <div className="workspace-head"><div><strong>当前执行进度</strong><span>{automationCounts.total ? `已处理 ${automationCounts.success + automationCounts.failed} / ${automationCounts.total}` : '暂无执行结果'}</span></div><div className="toolbar">{automationAwaitingResults.length ? <><button className="ghost" onClick={() => openAutomationInputDialog('per-server')}>按行输入</button><button className="ghost" onClick={() => openAutomationInputDialog('broadcast')}>统一输入</button></> : null}{automationCounts.failed ? <button className="ghost" onClick={retryAutomationFailed} disabled={automationIsRunning}>重试失败</button> : null}<button className={'ghost ' + (busy.clearAutomation ? 'is-loading' : '')} onClick={clearAutomationResults} disabled={!automationResults.length || busy.clearAutomation}>{automationIsRunning ? '取消并清空' : '清空'}</button></div></div>
                    {automationResults.length ? <><div className="automation-progress automation-progress-detailed"><div className="total"><strong>{automationCounts.total}</strong><span>总数</span></div><div className="running"><strong>{automationCounts.queued + automationCounts.running}</strong><span>执行中</span></div><div className="awaiting"><strong>{automationCounts.awaiting}</strong><span>等待输入</span></div><div className="success"><strong>{automationCounts.success}</strong><span>成功</span></div><div className="failed"><strong>{automationCounts.failed}</strong><span>失败</span></div></div><div className="automation-progress-track"><span style={{ width: `${automationCounts.total ? ((automationCounts.success + automationCounts.failed) / automationCounts.total) * 100 : 0}%` }} /></div><div ref={automationResultListRef} className="automation-result-list">{automationResults.map((item) => { const expanded = automationExpandedServerId === item.serverId; const output = expanded ? cleanTerminalOutput([item.stdout, item.stderr, item.error].filter(Boolean).join('\n')) : ''; const statusClass = item.status === 'error' ? 'error' : item.ok ? 'ok' : item.status === 'awaiting_input' ? 'awaiting' : 'running'; return <div key={item.serverId} className={'automation-result-item ' + statusClass}><div className="automation-result-row" onClick={() => setAutomationExpandedServerId(expanded ? '' : item.serverId)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') setAutomationExpandedServerId(expanded ? '' : item.serverId); }} role="button" tabIndex={0}><div className="automation-result-host"><i /><span>{item.host}</span></div><div>{item.status === 'awaiting_input' ? <button className="ghost automation-input-button" onClick={(event) => { event.stopPropagation(); openSingleAutomationInputDialog(item.serverId); }}>输入</button> : null}<em>{item.status === 'queued' ? '排队' : item.status === 'running' ? '执行中' : item.status === 'awaiting_input' ? '等待输入' : item.ok ? '成功' : '失败'}</em><ChevronIcon collapsed={!expanded} /></div></div>{expanded ? <AutoScrollPre text={output || '暂无日志'} /> : null}</div>; })}</div></> : <div className="empty-state automation-result-empty"><span className="automation-empty-icon"><AutomationIcon /></span><strong>等待执行</strong><span>输入目标 IP 并启动任务后，这里显示实时进度。</span></div>}
                  </div>
                  </>}
                </div>
              </div>
            </section>
          ) : null}
          <section className={'surface workspace-panel ' + (tab === 'servers' ? '' : 'workspace-panel-hidden') + ' ' + (workspaceFullscreenActive ? 'workspace-panel-terminal-fullscreen' : '')}>
              {!workspaceFullscreenActive ? <div className="workspace-head">
                <div>
                  <strong>终端工作区</strong>
                  <span>会话</span>
                </div>
                <div className="toolbar">
                  {!activeTerminal && selectedServer ? <button className="ghost" onClick={() => openEditor('server', selectedServer)}>编辑当前服务器</button> : null}
                  {terminalSessions.length ? <button className="ghost danger-text-button" onClick={closeAllTerminals}>清除会话</button> : null}
                </div>
              </div> : null}

              {!workspaceFullscreenActive && terminalSessions.length ? <SessionTabs
                sessions={terminalSessions}
                activeId={activeTerminalId}
                onSelect={setActiveTerminalId}
                onClose={closeTerminal}
              /> : null}

              <div className="workspace-stage">
                {terminalSessions.length ? (
                  <TerminalSessionDeck
                    sessions={terminalSessions}
                    activeId={activeTerminalId}
                    theme={theme}
                    commands={state.commands}
                    fullscreenId={terminalFullscreenOpen ? activeTerminalId : ''}
                    isVisible={tab === 'servers'}
                    onEnterFullscreen={(sessionId) => {
                      setActiveTerminalId(sessionId);
                      setTerminalFullscreenOpen(true);
                    }}
                    onExitFullscreen={() => setTerminalFullscreenOpen(false)}
                  />
                ) : tab === 'servers' ? (
                  <ServerOverview
                    selectedServer={selectedServer}
                    state={state}
                    selectedServerIds={selectedServerIds}
                    openTerminal={openTerminal}
                    onCreateServer={() => resetCreateDraft('server')}
                    onImport={() => setImportDialog((current) => ({ ...current, open: true }))}
                    onCreateGroup={() => setGroupDialog({ open: true, value: EMPTY_GROUP })}
                  />
                ) : null}
              </div>
            </section>

          {tab === 'commands' ? (
            <section className="command-board">
              <div className="surface command-composer">
                <div className="workspace-head">
                  <div>
                    <strong>批量执行中心</strong>
                    <span>{selectedCommand ? selectedCommand.name : '临时命令 · 无需保存模板'}</span>
                  </div>
                  <div className="toolbar command-composer-actions">
                    {!selectedCommandId ? <button className="ghost" onClick={saveTemporaryCommandAsTemplate} disabled={!commandText.trim()}>保存为模板</button> : null}
                    <button className={`primary ${busy.runCommand ? 'is-loading' : ''}`} onClick={openRunCommandConfirm} disabled={!canRunCommand || busy.runCommand}>
                      {busy.runCommand ? '执行中...' : '执行到已选服务器'}
                    </button>
                  </div>
                </div>
                <textarea
                  rows={7}
                  value={commandText}
                  autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  onChange={(event) => updateCommandText(event.target.value)}
                  placeholder="例如：systemctl status nginx && df -h"
                />
              </div>

              <div className="surface command-target-board">
                <div className="workspace-head">
                  <div>
                    <strong>执行目标</strong>
                    <span>{selectedServerIds.length ? ('已选 ' + selectedServerIds.length + ' 台') : '未选择'}</span>
                  </div>
                  <div className="toolbar">
                    <button className="ghost" onClick={openServerPicker} disabled={isCommandRunning}>选择服务器</button>
                    <button className="ghost" onClick={() => setSelectedServerIds([])} disabled={isCommandRunning || !selectedServerIds.length}>清空</button>
                  </div>
                </div>
                <div className="target-summary">
                  <strong>{selectedServerIds.length}</strong>
                  <span>{selectedServerIds.length ? '已选执行目标' : '使用大弹窗选择服务器、分组或全选'}</span>
                </div>
              </div>

              <div className="surface command-result-board">
                <div className="workspace-head">
                  <div>
                    <strong>执行结果</strong>
                    <span>
                      {commandProgress.total
                        ? '已出结果 ' + resolvedCommandResultCount + ' / ' + commandProgress.total + (pendingCommandResultCount ? ('，等待 ' + pendingCommandResultCount + ' 台') : '')
                        : '结果'}
                    </span>
                  </div>
                  <div className="toolbar">
                    <button className="ghost" onClick={() => setInteractiveKeywordsDialogOpen(true)}>
                      交互规则
                    </button>
                    {awaitingInputResults.length ? (
                      <>
                        <button className="ghost" onClick={openBroadcastInputDialog} disabled={!batchInputReady}>
                          {batchInputReady ? '统一输入' : ('等待结果 ' + resolvedCommandResultCount + '/' + commandProgress.total)}
                        </button>
                        <button className="ghost" onClick={openPerServerInputDialog} disabled={!batchInputReady}>
                          按行输入
                        </button>
                      </>
                    ) : null}
                    <button className={'ghost ' + (busy.clearCommandResults ? 'is-loading' : '')} onClick={clearCommandResults} disabled={!canClearCommandResults || busy.clearCommandResults}>
                      {isCommandRunning ? '取消并清空' : '清空'}
                    </button>
                  </div>
                </div>
                <div className="result-list">
                  {executionResults.length ? (
                    executionResults.map((item) => (
                      <article
                        key={item.serverId}
                        className={
                          'result-card result-card-actionable ' +
                          ((!item.ok && item.status !== 'queued' && item.status !== 'running' && item.status !== 'awaiting_input') ? 'error ' : '') +
                          ((item.status === 'running' || item.status === 'queued' || item.status === 'awaiting_input') ? 'running' : '')
                        }
                        onClick={(event) => {
                          if (window.getSelection()?.toString()) return;
                          if (window.matchMedia('(max-width: 760px)').matches && event.target.closest('pre')) return;
                          openResultTerminal(item);
                        }}
                        onKeyDown={(event) => {
                          if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                            event.preventDefault();
                            openResultTerminal(item);
                          }
                        }}
                        role="button"
                        tabIndex={0}
                      >
                        <div className="result-head">
                          <div>
                            <strong>{item.name}</strong>
                            <span>{item.host}</span>
                          </div>
                          <em>
                            {item.status === 'queued' || item.status === 'running'
                              ? '执行中'
                              : item.status === 'awaiting_input'
                                ? '等待输入'
                              : item.ok
                                ? ('Exit ' + (item.exitCode ?? 0))
                                : '失败'}
                          </em>
                        </div>
                        <div className="result-tip">
                          {item.status === 'awaiting_input'
                            ? '这台服务器正在等待输入，点击后可以直接进入真实会话继续输入。'
                            : item.outputTruncated ? '列表显示最近日志，点击查看执行详情' : '点击直接打开当前执行会话'}
                        </div>
                        <button className="ghost mobile-only result-open-terminal" type="button" onClick={(event) => { event.stopPropagation(); openResultTerminal(item); }}>进入会话</button>
                        {(item.status === 'queued' || item.status === 'running') ? (
                          <>
                            <div className="result-pending">
                              <span className="spinner" />
                              <span>执行中，正在实时显示当前 SSH 输出...</span>
                            </div>
                            {(item.stdout || item.stderr || item.error) ? (
                              <AutoScrollPre text={item.error ? item.error : cleanTerminalOutput([item.stdout, item.stderr].filter(Boolean).join('\n'))} />
                            ) : null}
                          </>
                        ) : item.status === 'awaiting_input' ? (
                          <>
                            <div className="result-pending">
                              <span className="spinner" />
                              <span>脚本正在等待输入，你可以统一输入，也可以逐台进入处理。</span>
                            </div>
                            <AutoScrollPre text={item.error ? item.error : cleanTerminalOutput([item.stdout, item.stderr].filter(Boolean).join('\n'))} />
                          </>
                        ) : (
                          <AutoScrollPre text={item.error ? item.error : cleanTerminalOutput([item.stdout, item.stderr].filter(Boolean).join('\n'))} />
                        )}
                      </article>
                    ))
                  ) : (
                    <div className="empty-state result-empty">暂无</div>
                  )}
                </div>
              </div>
            </section>
          ) : null}

          {tab === 'proxies' ? (
            <section className="proxy-board">
              <div className="surface proxy-hero">
                <span className="label-chip">代理绑定</span>
                <strong>{selectedProxy ? selectedProxy.name : '代理工作区'}</strong>
                <p>{selectedProxy ? (selectedProxy.type.toUpperCase() + ' 路 ' + selectedProxy.host + ':' + selectedProxy.port) : 'SOCKS5 / HTTP CONNECT'}</p>
                <div className="hero-actions">
                  <button className="primary" onClick={openProxyServerPicker}>选择服务器快速应用</button>
                  <button
                    className={'ghost ' + (busy.clearAllProxyServers ? 'is-loading' : '')}
                    onClick={() => openConfirm({
                      title: '全部取消',
                      message: '确认取消当前代理绑定的全部服务器吗？',
                      onConfirm: () => unassignProxyServers([], true)
                    })}
                    disabled={!selectedProxy || !proxyUsage.length || busy.clearAllProxyServers}
                  >
                    {busy.clearAllProxyServers ? '取消中...' : '全部取消'}
                  </button>
                </div>
              </div>

              <div className="surface proxy-usage-board">
                <div className="workspace-head">
                  <div>
                    <strong>{selectedProxy ? '使用范围' : '代理列表'}</strong>
                    <span>{selectedProxy ? (proxyUsage.length + ' 台') : '未选择'}</span>
                  </div>
                </div>
                <div className="usage-list">
                  {selectedProxy ? (
                    proxyUsage.length ? (
                      proxyUsage.map((item) => (
                        <div key={item.id} className="usage-card">
                          <div>
                            <strong>{item.name}</strong>
                            <span>{item.host}:{item.port}</span>
                          </div>
                          <button
                            className={'ghost mini-remove ' + (busy['unassignProxy:' + item.id] ? 'is-loading' : '')}
                            onClick={() => openConfirm({
                              title: '取消代理应用',
                                message: '确认取消 ' + item.name + ' 的代理绑定吗？',
                              onConfirm: () => unassignProxyServers([item.id])
                            })}
                            disabled={busy['unassignProxy:' + item.id]}
                          >
                            {busy['unassignProxy:' + item.id] ? '取消中...' : '×'}
                          </button>
                        </div>
                      ))
                    ) : (
                      <div className="empty-state usage-empty">当前代理还没有绑定任何服务器。</div>
                    )
                  ) : (
                    <div className="empty-state usage-empty">从左侧选中一个代理后，这里会列出使用它的服务器。</div>
                  )}
                </div>
              </div>
            </section>
          ) : null}
        </main>

      </div>

      {editorDialog.open && editorDialog.type === 'server' ? (
        <Dialog
          title={serverDraft.id ? '编辑服务器' : '新增服务器'}
          wide
          onClose={closeEditor}
          footer={
            <>
              {serverDraft.id ? <button className="danger-text dialog-danger" onClick={() => openConfirm({
                title: '删除服务器',
                message: '确认删除当前服务器吗？',
                onConfirm: () => removeServer()
              })}>删除</button> : <span />}
              <div className="dialog-actions">
                {serverDraft.id ? <button className="ghost" onClick={() => {
                  closeEditor();
                  openTerminal(selectedServer || serverDraft);
                }}>终端</button> : null}
                <button className="ghost" onClick={closeEditor} disabled={busy.saveServer}>取消</button>
                <button className={'primary ' + (busy.saveServer ? 'is-loading' : '')} onClick={saveServer} disabled={busy.saveServer || Boolean(serverDraft.passwordRequest) || copyPasswordMissing(serverDraft)}>
                  {serverDraft.passwordRequest ? '读取密码中...' : busy.saveServer ? '保存中...' : '保存'}
                </button>
              </div>
            </>
          }
        >
          <div className="field-grid">
            <Field label="名称">
              <input value={serverDraft.name} onChange={(event) => setServerDraft((current) => ({ ...current, name: event.target.value }))} />
            </Field>
            <Field label="IP">
              <input value={serverDraft.host} onChange={(event) => setServerDraft((current) => ({ ...current, host: event.target.value }))} />
            </Field>
            <Field label="端口">
              <input value={serverDraft.port} onChange={(event) => setServerDraft((current) => ({ ...current, port: event.target.value }))} />
            </Field>
            <Field label="用户名">
              <input value={serverDraft.username} onChange={(event) => setServerDraft((current) => ({ ...current, username: event.target.value }))} />
            </Field>
            <Field label="密码">
              <div className="password-field">
                <input
                  type={showServerPassword ? 'text' : 'password'}
                  value={serverDraft.password}
                  disabled={Boolean(serverDraft.passwordRequest)}
                  placeholder={serverDraft.id ? '留空则保持不变' : ''}
                  onChange={(event) => setServerDraft((current) => ({ ...current, password: event.target.value }))}
                />
                <button
                  className="icon-button password-toggle"
                  type="button"
                  onClick={() => setShowServerPassword((value) => !value)}
                  aria-label={showServerPassword ? '隐藏密码' : '显示密码'}
                >
                  {showServerPassword ? <EyeOffIcon /> : <EyeIcon />}
                </button>
              </div>
              {copyPasswordMissing(serverDraft) ? <small className="auth-error" role="alert">原密码读取失败。{serverDraft.passwordCopyError}。请填写密码后保存。</small> : null}
            </Field>
            <Field label="分组">
              <select value={serverDraft.groupId} onChange={(event) => setServerDraft((current) => ({ ...current, groupId: event.target.value }))}>
                {state.groups.map((group) => (
                  <option key={group.id} value={group.id}>{group.name}</option>
                ))}
              </select>
            </Field>
            <Field label="代理">
              <select value={serverDraft.proxyId} onChange={(event) => setServerDraft((current) => ({ ...current, proxyId: event.target.value }))}>
                <option value="">直连</option>
                {state.proxies.map((item) => (
                  <option key={item.id} value={item.id}>{item.name}</option>
                ))}
              </select>
            </Field>
            <Field className="field-span" label="备注">
              <textarea rows={5} value={serverDraft.note} onChange={(event) => setServerDraft((current) => ({ ...current, note: event.target.value }))} />
            </Field>
          </div>
        </Dialog>
      ) : null}

      {automationEditorOpen ? (
        <Dialog
          title={automationDraft.id ? '编辑自动化任务' : '新增自动化任务'}
          xwide
          className="automation-editor-dialog"
          onClose={closeAutomationEditor}
          footer={
            <>
              {automationDraft.id ? <button className="danger-text dialog-danger" onClick={() => openConfirm({ title: '删除自动化任务', message: '确认删除当前任务吗？', onConfirm: async () => { await deleteAutomationTask(); setAutomationEditorOpen(false); } })}>删除任务</button> : <span />}
              <div className="dialog-actions"><button className="ghost" onClick={closeAutomationEditor} disabled={busy.automationSave}>取消</button><button className={'primary ' + (busy.automationSave ? 'is-loading' : '')} onClick={saveAutomationTask} disabled={busy.automationSave || Boolean(automationDraft.passwordRequest) || copyPasswordMissing(automationDraft)}>{automationDraft.passwordRequest ? '读取密码中...' : busy.automationSave ? '保存中...' : '保存任务'}</button></div>
            </>
          }
        >
          <div className="automation-editor-layout">
            <section className="automation-editor-basics">
              <div className="dialog-section-head"><strong>连接与执行</strong><span>保存后执行时只需要输入 IP</span></div>
              <div className="field-grid automation-fields">
                <Field label="任务名称"><input value={automationDraft.name} onChange={(e) => setAutomationDraft((c) => ({ ...c, name: e.target.value }))} placeholder="例如：批量初始化" /></Field>
                <Field label="SSH 用户"><input value={automationDraft.username} onChange={(e) => setAutomationDraft((c) => ({ ...c, username: e.target.value }))} /></Field>
                <Field label="端口"><input type="number" min="1" max="65535" value={automationDraft.port} onChange={(e) => setAutomationDraft((c) => ({ ...c, port: e.target.value }))} /></Field>
                <Field label="密码"><input type="password" value={automationDraft.password} disabled={Boolean(automationDraft.passwordRequest)} onChange={(e) => setAutomationDraft((c) => ({ ...c, password: e.target.value }))} placeholder={automationDraft.id ? '留空保持原密码' : '任务专用密码'} />{copyPasswordMissing(automationDraft) ? <small className="auth-error" role="alert">原密码读取失败。{automationDraft.passwordCopyError}。请填写密码后保存。</small> : null}</Field>
                <Field label="并发数"><input type="number" min="1" max="300" value={automationDraft.concurrency} onChange={(e) => setAutomationDraft((c) => ({ ...c, concurrency: Math.min(300, Math.max(1, Number(e.target.value) || 1)) }))} /></Field>
                <Field label="失败重试"><input type="number" min="0" max="5" value={automationDraft.retryCount} onChange={(e) => setAutomationDraft((c) => ({ ...c, retryCount: e.target.value }))} /></Field>
                <Field label="连接超时（秒）"><input type="number" min="3" max="120" value={automationDraft.connectTimeout} onChange={(e) => setAutomationDraft((c) => ({ ...c, connectTimeout: e.target.value }))} /></Field>
                <Field label="执行超时（秒）"><input type="number" min="1" max="3600" value={automationDraft.stepTimeout} onChange={(e) => setAutomationDraft((c) => ({ ...c, stepTimeout: e.target.value }))} /></Field>
                <Field label="代理"><select value={automationDraft.proxyId} onChange={(e) => setAutomationDraft((c) => ({ ...c, proxyId: e.target.value }))}><option value="">直连</option>{state.proxies.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
              </div>
            </section>
            <section className="automation-editor-steps">
              <div className="automation-steps-head"><div className="dialog-section-head"><strong>执行步骤</strong><span>按顺序执行；“等待输出”后可接输入、Ctrl+C 或结束运行</span></div><div className="automation-step-actions"><button className="ghost" onClick={() => setAutomationDraft((c) => ({ ...c, steps: [...c.steps, { id: crypto.randomUUID(), type: 'command', label: '', value: '', timeout: 120 }] }))}>添加步骤</button><button className="ghost" onClick={() => setAutomationDraft((c) => ({ ...c, steps: [...c.steps, { id: crypto.randomUUID(), type: 'wait', label: '等待提示', value: '', timeout: 120 }, { id: crypto.randomUUID(), type: 'input', label: '自动输入', value: '', timeout: 120 }] }))}>添加等待+输入</button></div></div>
              <div className="automation-step-guide"><span>示例</span><code>执行命令</code><i>→</i><code>等待输出：Password:</code><i>→</i><code>输入文本 / Ctrl+C / 结束运行</code></div>
              <div className="automation-steps">
                {automationDraft.steps.map((step, index) => (
                  <div
                    className={[
                      'automation-step',
                      'automation-step-' + step.type,
                      draggedAutomationStepId === step.id ? 'is-dragging' : '',
                      dragOverAutomationStepId === step.id && draggedAutomationStepId !== step.id ? 'is-drag-over' : ''
                    ].filter(Boolean).join(' ')}
                    key={step.id}
                    onDragOver={(event) => {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                      if (draggedAutomationStepId && draggedAutomationStepId !== step.id) setDragOverAutomationStepId(step.id);
                    }}
                    onDragLeave={(event) => {
                      if (!event.currentTarget.contains(event.relatedTarget)) setDragOverAutomationStepId('');
                    }}
                    onDrop={(event) => handleAutomationStepDrop(event, step.id)}
                  >
                    <span className="step-index">{String(index + 1).padStart(2, '0')}</span>
                    <button
                      type="button"
                      className="automation-step-drag-handle"
                      draggable
                      title="拖动调整顺序"
                      aria-label={`拖动第 ${index + 1} 步调整顺序`}
                      onDragStart={(event) => handleAutomationStepDragStart(event, step.id)}
                      onDragEnd={() => {
                        setDraggedAutomationStepId('');
                        setDragOverAutomationStepId('');
                      }}
                    >
                      <span /><span /><span /><span /><span /><span />
                    </button>
                    <select value={step.type} onChange={(e) => setAutomationDraft((c) => ({ ...c, steps: c.steps.map((s) => s.id === step.id ? { ...s, type: e.target.value, inputMode: e.target.value === 'input' ? (s.inputMode || 'broadcast') : s.inputMode } : s) }))}>
                      <option value="command">执行命令</option>
                      <option value="wait">等待输出</option>
                      <option value="input">输入文本</option>
                      <option value="enter">按回车</option>
                      <option value="ctrl_c">发送 Ctrl+C</option>
                      <option value="finish">结束运行</option>
                      <option value="delay">延迟</option>
                    </select>
                    <input value={step.label || ''} onChange={(e) => setAutomationDraft((c) => ({ ...c, steps: c.steps.map((s) => s.id === step.id ? { ...s, label: e.target.value } : s) }))} placeholder={step.type === 'wait' ? '等待说明（例如密码提示）' : '步骤说明'} />
                    <textarea rows={2} value={step.value || ''} autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={step.type === 'ctrl_c' || step.type === 'finish'} onChange={(e) => setAutomationDraft((c) => ({ ...c, steps: c.steps.map((s) => s.id === step.id ? { ...s, value: e.target.value } : s) }))} placeholder={step.type === 'command' ? '输入命令，例如 passwd' : step.type === 'wait' ? '输入需要匹配的输出文本，例如 Password:' : step.type === 'input' ? '统一模式填固定内容；按行模式可留空，执行时逐台填写' : step.type === 'delay' ? '输入延迟秒数' : step.type === 'ctrl_c' ? '等待输出匹配后发送中断信号' : step.type === 'finish' ? '等待输出匹配后结束当前主机运行' : '此步骤自动发送回车，无需填写'} />
                    {step.type === 'input' ? (
                      <select className="automation-input-mode" value={step.inputMode || 'broadcast'} onChange={(e) => setAutomationDraft((c) => ({ ...c, steps: c.steps.map((s) => s.id === step.id ? { ...s, inputMode: e.target.value } : s) }))}>
                        <option value="broadcast">统一输入（自动发送同一内容）</option>
                        <option value="per-server">按行输入（每台 IP 一行）</option>
                      </select>
                    ) : null}
                    <div className="automation-step-order-actions">
                      <button type="button" className="icon-button" title="上移一步" aria-label={`上移第 ${index + 1} 步`} disabled={index === 0} onClick={() => shiftAutomationStep(step.id, -1)}>↑</button>
                      <button type="button" className="icon-button" title="下移一步" aria-label={`下移第 ${index + 1} 步`} disabled={index === automationDraft.steps.length - 1} onClick={() => shiftAutomationStep(step.id, 1)}>↓</button>
                      <button type="button" className="icon-button danger" title="删除步骤" aria-label={`删除第 ${index + 1} 步`} onClick={() => setAutomationDraft((c) => ({ ...c, steps: c.steps.length > 1 ? c.steps.filter((s) => s.id !== step.id) : c.steps }))}>×</button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </Dialog>
      ) : null}

      {automationInputDialog.open ? (
        <Dialog
          title={automationInputDialog.mode === 'per-server' ? '自动化按行输入' : automationInputDialog.mode === 'broadcast' ? '自动化统一输入' : '自动化交互输入'}
          onClose={closeAutomationInputDialog}
          footer={automationInputDialog.mode === 'per-server' ? <><button className="ghost" onClick={closeAutomationInputDialog}>取消</button><button className="primary" onClick={submitAutomationPerServerInput} disabled={busy.automationInput}>{busy.automationInput ? '发送中...' : `分别发送到 ${automationInputDialog.awaitingServerIds.length} 台主机`}</button></> : automationInputDialog.mode === 'broadcast' ? <><button className="ghost" onClick={closeAutomationInputDialog}>取消</button><button className="primary" onClick={submitAutomationBroadcastInput} disabled={busy.automationInput}>{busy.automationInput ? '发送中...' : `发送到 ${automationInputDialog.awaitingServerIds.length} 台主机`}</button></> : <><button className="ghost" onClick={closeAutomationInputDialog}>取消</button><button className="ghost" onClick={() => setAutomationInputDialog((current) => ({ ...current, mode: 'per-server' }))}>按行输入</button><button className="primary" onClick={() => setAutomationInputDialog((current) => ({ ...current, mode: 'broadcast' }))}>统一输入</button></>}
        >
          {automationInputDialog.mode === 'choice' ? (
            <div className="automation-input-choice">
              <strong>有 {automationInputDialog.awaitingServerIds.length} 台主机正在等待输入</strong>
              <span>可以统一发送同一内容，也可以按当前主机顺序逐行发送。</span>
              <div className="automation-awaiting-hosts">{automationAwaitingResults.map((item) => <div key={item.serverId}><span>{item.host}</span><em>等待输入</em></div>)}</div>
            </div>
          ) : (
            <div className="field-grid single">
              <Field label="当前等待主机"><AutoScrollPre text={automationAwaitingResults.map((item, index) => `# ${index + 1}  ${item.host}`).join('\n')} className="batch-input-preview" /></Field>
              <Field label={automationInputDialog.mode === 'per-server' ? '输入内容（按主机顺序逐行）' : '输入内容'}>
                <textarea rows={7} autoFocus value={automationInputDialog.value} disabled={busy.automationInput}
                  autoCapitalize="none" autoCorrect="off" spellCheck={false}
                  onChange={(event) => setAutomationInputDialog((current) => ({ ...current, value: event.target.value }))}
                  placeholder={automationInputDialog.mode === 'per-server' ? '一行对应一台主机，空行表示回车' : '留空表示统一发送回车'} />
              </Field>
              {automationInputDialog.mode === 'per-server' ? <div className="confirm-copy">当前 {automationInputLines.length} 行，需要 {automationInputDialog.awaitingServerIds.length} 行。</div> : <div className="confirm-copy">这段内容会发送到所有等待输入的主机。</div>}
            </div>
          )}
        </Dialog>
      ) : null}

      {editorDialog.open && editorDialog.type === 'command' ? (
        <Dialog
          title={commandDraft.id ? '编辑命令' : '新增命令'}
          onClose={closeEditor}
          footer={
            <>
              {commandDraft.id ? <button className="danger-text dialog-danger" onClick={() => openConfirm({
                title: '删除命令',
                message: '确认删除当前命令吗？',
                onConfirm: () => removeCommand()
              })}>删除</button> : <span />}
              <div className="dialog-actions">
                <button className="ghost" onClick={closeEditor}>取消</button>
                <button className={'primary ' + (busy.saveCommand ? 'is-loading' : '')} onClick={saveCommand} disabled={busy.saveCommand}>
                  {busy.saveCommand ? '保存中...' : '保存'}
                </button>
              </div>
            </>
          }
        >
          <div className="field-grid single">
            <Field label="命令名称">
              <input value={commandDraft.name} onChange={(event) => setCommandDraft((current) => ({ ...current, name: event.target.value }))} />
            </Field>
            <Field className="field-span" label="执行内容">
              <textarea
                rows={12}
                value={commandDraft.command}
                autoCapitalize="none" autoCorrect="off" spellCheck={false}
                onChange={(event) => {
                  const value = event.target.value;
                  setCommandDraft((current) => ({ ...current, command: value }));
                }}
              />
            </Field>
          </div>
        </Dialog>
      ) : null}

      {editorDialog.open && editorDialog.type === 'proxy' ? (
        <Dialog
          title={proxyDraft.id ? '编辑代理' : '新增代理'}
          onClose={closeEditor}
          footer={
            <>
              {proxyDraft.id ? <button className="danger-text dialog-danger" onClick={() => openConfirm({
                title: '删除代理',
                message: '确认删除当前代理吗？',
                onConfirm: () => removeProxy()
              })}>删除</button> : <span />}
              <div className="dialog-actions">
                <button className="ghost" onClick={closeEditor}>取消</button>
                <button className={'primary ' + (busy.saveProxy ? 'is-loading' : '')} onClick={saveProxy} disabled={busy.saveProxy}>
                  {busy.saveProxy ? '保存中...' : '保存'}
                </button>
              </div>
            </>
          }
        >
          <div className="field-grid">
            <Field label="代理名称">
              <input value={proxyDraft.name} onChange={(event) => setProxyDraft((current) => ({ ...current, name: event.target.value }))} />
            </Field>
            <Field label="类型">
              <select value={proxyDraft.type} onChange={(event) => setProxyDraft((current) => ({ ...current, type: event.target.value }))}>
                <option value="socks5">SOCKS5</option>
                <option value="http">HTTP</option>
              </select>
            </Field>
            <Field label="地址">
              <input value={proxyDraft.host} onChange={(event) => setProxyDraft((current) => ({ ...current, host: event.target.value }))} />
            </Field>
            <Field label="端口">
              <input value={proxyDraft.port} onChange={(event) => setProxyDraft((current) => ({ ...current, port: event.target.value }))} />
            </Field>
            <Field label="用户名">
              <input value={proxyDraft.username} onChange={(event) => setProxyDraft((current) => ({ ...current, username: event.target.value }))} />
            </Field>
            <Field label="密码">
              <input
                type="password"
                value={proxyDraft.password}
                placeholder={proxyDraft.id ? '留空则保持不变' : ''}
                onChange={(event) => setProxyDraft((current) => ({ ...current, password: event.target.value }))}
              />
            </Field>
          </div>
        </Dialog>
      ) : null}

      {settingsDialogOpen ? (
        <SettingsDialog
          accountForm={accountForm} setAccountForm={setAccountForm} accountError={accountError}
          saving={busy.account} onSave={saveAccount} onLogout={logout}
          api={api} historyRevision={historyRevision} historyClearing={busy.clearHistory} onClearHistory={requestHistoryCleanup}
          onClose={() => {
            setSettingsDialogOpen(false);
            setAccountError('');
          }}
        />
      ) : null}

      {serverPickerOpen ? (
        <Dialog
          title={serverPickerMode === 'proxy' ? '选择服务器并应用代理' : '选择服务器'}
          xwide
          className="server-picker-dialog"
          onClose={() => setServerPickerOpen(false)}
          footer={
            <>
              <div className="picker-footer-meta">
                <strong>{pickerSelectedIds.length}</strong>
                <span>已选服务器</span>
              </div>
              <div className="dialog-actions">
                <button className="ghost" onClick={selectAllServers}>全选全部</button>
                <button className="ghost" onClick={() => setPickerSelectedIds([])}>清空全部</button>
                <button
                  className={'primary ' + (busy.applyProxyServers && serverPickerMode === 'proxy' ? 'is-loading' : '')}
                  onClick={confirmServerPicker}
                  disabled={serverPickerMode === 'proxy' ? busy.applyProxyServers : false}
                >
                  {serverPickerMode === 'proxy'
                    ? (busy.applyProxyServers ? '应用中...' : '应用到代理')
                    : '完成'}
                </button>
              </div>
            </>
          }
        >
          <div className="server-picker-layout">
            <aside className="server-picker-groups">
              <div className="picker-side-head">
                <strong>分组</strong>
                <span>{state.groups.length + 1}</span>
              </div>
                <button className={'picker-group-row ' + (pickerGroupId === 'all' ? 'active' : '')} onClick={() => setPickerGroupId('all')}>
                <div>
                  <strong>全部服务器</strong>
                  <span>{state.servers.length} 台</span>
                </div>
              </button>
              {state.groups.map((group) => {
                const groupServers = state.servers.filter((item) => item.groupId === group.id);
                const groupSelected = groupServers.length > 0 && groupServers.every((item) => pickerSelectedIds.includes(item.id));
                return (
                  <div key={group.id} className={'picker-group-row ' + (pickerGroupId === group.id ? 'active' : '')}>
                    <button className="picker-group-main" onClick={() => setPickerGroupId(group.id)}>
                      <div>
                        <strong>{group.name}</strong>
                        <span>{groupServers.length} 台</span>
                      </div>
                    </button>
                    <button className={'ghost mini-toggle ' + (groupSelected ? 'active' : '')} onClick={() => toggleGroupChecked(group.id)}>
                      {groupSelected ? '取消本组' : '选择本组'}
                    </button>
                  </div>
                );
              })}
            </aside>

            <section className="server-picker-list">
              <div className="picker-toolbar">
                <div className="picker-toolbar-copy">
                  <strong>{pickerGroupId === 'all' ? '服务器列表' : (state.groups.find((item) => item.id === pickerGroupId)?.name || '服务器列表')}</strong>
                  <span>{pickerFilteredServers.length} 台</span>
                </div>
                <div className="search-shell picker-search">
                  <SearchIcon />
                  <input value={pickerSearch} onChange={(event) => setPickerSearch(event.target.value)} onPaste={pastePickerSearch} placeholder="名称 / IP，空格多项" aria-label="搜索服务器名称或 IP，多个条件用空格分隔，匹配任意一项" title="多个名称或 IP 用空格分隔，匹配任意一项；支持混合搜索" />
                </div>
                <div className="dialog-actions">
                  <button className="ghost" onClick={selectCurrentPickerGroup}>全选当前</button>
                  <button className="ghost" onClick={clearCurrentPickerGroup}>清空当前</button>
                </div>
              </div>

              <div className="picker-table-head">
                <span />
                <span>名称</span>
                <span>IP:端口</span>
                <span>分组</span>
              </div>

              <div className="picker-table-body">
                {pickerFilteredServers.length ? (
                  pickerFilteredServers.map((item) => (
                    <div key={item.id} className={'picker-server-row ' + (pickerSelectedIds.includes(item.id) ? 'selected' : '')}>
                      <input type="checkbox" checked={pickerSelectedIds.includes(item.id)} onChange={() => togglePickerServerChecked(item.id)} />
                      <div>
                        <strong>{item.name}</strong>
                      </div>
                      <span>{item.host}:{item.port}</span>
                      <em>{state.groups.find((group) => group.id === item.groupId)?.name || '默认分组'}</em>
                    </div>
                  ))
                ) : (
                  <div className="empty-state picker-empty">当前条件下没有服务器</div>
                )}
              </div>
            </section>
          </div>
        </Dialog>
      ) : null}

      {groupDialog.open ? (
        <Dialog
          title={groupDialog.value.id ? '编辑分组' : '新增分组'}
          onClose={() => setGroupDialog({ open: false, value: EMPTY_GROUP })}
          footer={
            <>
              <button className="ghost" onClick={() => setGroupDialog({ open: false, value: EMPTY_GROUP })}>取消</button>
              <button className={'primary ' + (busy.saveGroup ? 'is-loading' : '')} onClick={saveGroup} disabled={busy.saveGroup}>
                {busy.saveGroup ? '保存中...' : '保存分组'}
              </button>
            </>
          }
        >
          <div className="field-grid single">
            <Field label="分组名称">
              <input
                value={groupDialog.value.name}
                onChange={(event) => setGroupDialog((current) => ({ ...current, value: { ...current.value, name: event.target.value } }))}
              />
            </Field>
            <Field className="field-span" label="备注">
              <textarea
                rows={4}
                value={groupDialog.value.note}
                onChange={(event) => setGroupDialog((current) => ({ ...current, value: { ...current.value, note: event.target.value } }))}
              />
            </Field>
          </div>
        </Dialog>
      ) : null}

      {historyScope ? <Dialog title="历史记录" wide className="history-dialog" onClose={() => setHistoryScope('')}>
        <HistoryBrowser key={historyScope} initialScope={historyScope} api={api} revision={historyRevision} clearing={busy.clearHistory} onClear={requestHistoryCleanup} />
      </Dialog> : null}

      {configDeletionResult ? <Dialog title="批量删除结果" onClose={() => setConfigDeletionResult(null)} footer={<button className="primary" onClick={() => setConfigDeletionResult(null)}>完成</button>}><div className="confirm-copy"><p>已删除 {configDeletionResult.deletedCount} 项，保留 {configDeletionResult.skippedCount} 项。</p><ul>{configDeletionResult.reasons.map(item => <li key={item.reason}>{item.reason}：{item.count} 项</li>)}</ul></div></Dialog> : null}

      {confirmDialog.open ? (
        <Dialog
          title={confirmDialog.title}
          onClose={closeConfirm}
          footer={
            <>
              <span />
              <div className="dialog-actions">
                <button className="ghost" onClick={closeConfirm}>取消</button>
                <button
                  className="primary"
                  onClick={async () => {
                    const action = confirmDialog.onConfirm;
                    closeConfirm();
                    if (action) {
                      await action();
                    }
                  }}
                >
                  确认
                </button>
              </div>
            </>
          }
        >
          <div className="confirm-copy">{confirmDialog.message}</div>
        </Dialog>
      ) : null}

      {exportGroup ? <ServerGroupExportDialog key={exportGroup.id} group={exportGroup} servers={state.servers} api={api} toast={toast} onClose={() => setExportGroup(null)} /> : null}

      {importDialog.open ? (
        <Dialog
          title="批量导入服务器"
          wide
          className="import-dialog"
          onClose={() => setImportDialog({ open: false, text: '', preview: null, confirmOverwrite: false, loading: false })}
          footer={
            <>
              <button className={'ghost ' + (busy.previewImport ? 'is-loading' : '')} onClick={previewImport} disabled={busy.previewImport}>
                {busy.previewImport ? '预览中...' : '预览'}
              </button>
              {importDialog.preview?.duplicateCount ? (
                <button className="ghost" onClick={() => setImportDialog((current) => ({ ...current, confirmOverwrite: true }))}>
                  发现重复 {importDialog.preview.duplicateCount} 台
                </button>
              ) : null}
              <button className={'primary ' + (busy.applyImport ? 'is-loading' : '')} onClick={() => applyImport(false)} disabled={busy.applyImport}>
                {busy.applyImport ? '导入中...' : '直接导入'}
              </button>
              {importDialog.confirmOverwrite ? (
                <button className={'primary ' + (busy.applyImportOverwrite ? 'is-loading' : '')} onClick={() => applyImport(true)} disabled={busy.applyImportOverwrite}>
                  {busy.applyImportOverwrite ? '覆盖中...' : '覆盖并继续'}
                </button>
              ) : null}
            </>
          }
        >
          <div className="import-layout">
            <div className="import-input-panel">
              <div className="import-input-head">
                <span>名称 IP 端口 用户名 密码 分组</span>
                <button
                  className="ghost"
                  type="button"
                  onClick={() => setQuickImportDialog((current) => ({ ...current, open: true }))}
                >
                  快捷导入
                </button>
              </div>
              <label className="field field-span">
                <textarea
                  rows={10}
                  value={importDialog.text}
                  onChange={(event) => setImportDialog((current) => ({ ...current, text: event.target.value, preview: null, confirmOverwrite: false }))}
                  placeholder={'server-a 192.0.2.10 22 root password group-a\nserver-b 192.0.2.11 22 root password'}
                />
              </label>
            </div>
            <div className="import-preview surface">
              <div className="workspace-head">
                <div>
                  <strong>导入预览</strong>
                  <span>{importDialog.loading ? '识别中...' : importDialog.preview ? (importDialog.preview.total + ' 条') : '未预览'}</span>
                </div>
              </div>
              <div className="preview-table">
                {(importDialog.preview?.items || []).map((item) => (
                  <div key={item.id} className={'preview-row ' + (item.duplicate ? 'duplicate' : '')}>
                    <strong>{item.name}</strong>
                    <span>{item.host}:{item.port}</span>
                    <em>{item.username}</em>
                      <b>{item.groupName || '默认分组'}</b>
                      <small>{item.duplicate ? ('重复: ' + item.duplicateName) : '新服务器'}</small>
                  </div>
                ))}
                {!importDialog.preview?.items?.length ? <div className="empty-state">导入前会先告诉你哪些条目需要覆盖。</div> : null}
              </div>
            </div>
          </div>
        </Dialog>
      ) : null}

      {quickImportDialog.open ? (
        <Dialog
          title="快捷导入"
          onClose={closeQuickImportDialog}
          footer={
            <>
              <button className="ghost" onClick={closeQuickImportDialog}>取消</button>
              <button className="primary" onClick={applyQuickImport}>确认填入导入框</button>
            </>
          }
        >
          <div className="field-grid">
            <label className="field field-span">
              <span>IP 列表</span>
              <textarea
                rows={7}
                value={quickImportDialog.hosts}
                onChange={(event) => setQuickImportDialog((current) => ({ ...current, hosts: event.target.value }))}
                placeholder={'192.0.2.10\n192.0.2.11\n192.0.2.12'}
              />
            </label>
            <Field label="统一名称">
              <input
                value={quickImportDialog.name}
                onChange={(event) => setQuickImportDialog((current) => ({ ...current, name: event.target.value }))}
                placeholder="服务器名称"
              />
            </Field>
            <Field label="端口">
              <input
                type="number"
                min="1"
                max="65535"
                value={quickImportDialog.port}
                onChange={(event) => setQuickImportDialog((current) => ({ ...current, port: event.target.value }))}
                placeholder="22"
              />
            </Field>
            <Field label="用户名">
              <input
                value={quickImportDialog.username}
                onChange={(event) => setQuickImportDialog((current) => ({ ...current, username: event.target.value }))}
                placeholder="root"
              />
            </Field>
            <Field label="密码">
              <input
                value={quickImportDialog.password}
                onChange={(event) => setQuickImportDialog((current) => ({ ...current, password: event.target.value }))}
                placeholder="所有服务器共用的密码"
              />
            </Field>
            <Field label="分组">
              <QuickImportGroupPicker
                groups={state.groups}
                value={quickImportDialog.groupName}
                onChange={(value) => setQuickImportDialog((current) => ({ ...current, groupName: value }))}
              />
            </Field>
          </div>
        </Dialog>
      ) : null}

      {runCommandConfirmOpen ? (
        <Dialog
          title="临时交互关键字"
          onClose={() => setRunCommandConfirmOpen(false)}
          footer={
            <>
              <button className="ghost" onClick={() => setRunCommandConfirmOpen(false)}>取消</button>
              <button className="ghost" onClick={openTemporaryInteractiveKeywordsDialog}>是，去设置</button>
              <button
                className={'primary ' + (busy.runCommand ? 'is-loading' : '')}
                onClick={() => void runCommandWithGlobalKeywords()}
                disabled={busy.runCommand}
              >
                {busy.runCommand ? '执行中...' : '否，立即执行'}
              </button>
            </>
          }
        >
          <div className="confirm-copy">
            本次执行是否单独设置临时交互关键字？如果不设置，将继续使用当前全局交互规则。
          </div>
        </Dialog>
      ) : null}

      {temporaryKeywordsDialogOpen ? (
        <Dialog
          title="本次临时关键字"
          onClose={() => setTemporaryKeywordsDialogOpen(false)}
          footer={
            <>
              <button className="ghost" onClick={() => setTemporaryKeywordsDialogOpen(false)}>取消</button>
              <button
                className={'primary ' + (busy.runCommand ? 'is-loading' : '')}
                onClick={() => void runCommandWithTemporaryKeywords()}
                disabled={busy.runCommand}
              >
                {busy.runCommand ? '执行中...' : '立即执行'}
              </button>
            </>
          }
        >
          <div className="field-grid single">
            <Field label="临时关键字">
              <textarea
                rows={8}
                value={temporaryInteractiveKeywordsText}
                onChange={(event) => setTemporaryInteractiveKeywordsText(event.target.value)}
                placeholder={'每行一个，默认留空\n留空表示这次不使用自定义关键字'}
              />
            </Field>
            <div className="confirm-copy">设置后仅对本次执行生效，不覆盖全局交互规则。</div>
          </div>
        </Dialog>
      ) : null}

      {batchInputDialog.open ? (
        <Dialog
          title={
            batchInputDialog.mode === 'broadcast'
              ? '统一输入'
              : batchInputDialog.mode === 'per-server'
                ? '按行输入'
                : batchInputDialog.mode === 'wait'
                  ? '等待执行结果'
                  : '检测到交互输入'
          }
          onClose={() => { if (!batchInputSendingRef.current) closeBatchInputDialog(); }}
          footer={
            batchInputDialog.mode === 'broadcast'
              ? (
                <>
                  <button className="ghost" onClick={closeBatchInputDialog} disabled={busy.submitBatchInput}>取消</button>
                  <button
                    className={'primary ' + (busy.submitBatchInput ? 'is-loading' : '')}
                    onClick={submitBatchInput}
                    disabled={busy.submitBatchInput}
                  >
                    {busy.submitBatchInput ? '发送中...' : ('发送到 ' + batchInputDialog.awaitingServerIds.length + ' 台服务器')}
                  </button>
                </>
              )
              : batchInputDialog.mode === 'per-server'
              ? (
                <>
                  <button className="ghost" onClick={closeBatchInputDialog} disabled={busy.submitBatchInput}>取消</button>
                  <button
                    className={'primary ' + (busy.submitBatchInput ? 'is-loading' : '')}
                    onClick={submitPerServerInput}
                    disabled={busy.submitBatchInput}
                  >
                    {busy.submitBatchInput ? '发送中...' : ('分别发送到 ' + batchInputDialog.awaitingServerIds.length + ' 台服务器')}
                  </button>
                </>
              )
              : batchInputDialog.mode === 'wait'
              ? (
                <>
                  <button className="ghost" onClick={closeBatchInputDialog}>取消</button>
                </>
              )
              : (
                <>
                  <button className="ghost" onClick={closeBatchInputDialog}>取消</button>
                  <button className="ghost" onClick={() => chooseBatchInputIndividually()}>进入会话处理</button>
                  <button className="ghost" onClick={openPerServerInputDialog}>按行输入</button>
                  <button className="primary" onClick={openBroadcastInputDialog}>统一输入</button>
                </>
              )
          }
        >
          {batchInputDialog.mode === 'broadcast' ? (
            <form
              className="field-grid single"
              onSubmit={(event) => {
                event.preventDefault();
                void submitBatchInput();
              }}
            >
              {awaitingInputPreview ? (
                <Field label="当前等待输入内容">
                  <AutoScrollPre text={awaitingInputPreview} className="batch-input-preview" />
                </Field>
              ) : null}
              <Field label="输入内容">
                <BatchInputText key={`broadcast:${batchInputDialog.signature}`} valueRef={batchInputValueRef} disabled={busy.submitBatchInput} />
              </Field>
              <div className="confirm-copy">会把这段输入同时发给所有仍在等待输入的服务器。</div>
            </form>
          ) : batchInputDialog.mode === 'per-server' ? (
            <form
              className="field-grid single"
              onSubmit={(event) => {
                event.preventDefault();
                void submitPerServerInput();
              }}
            >
              {perServerInputPreview ? (
                <Field label="当前等待输入内容">
                  <AutoScrollPre text={perServerInputPreview} className="batch-input-preview" />
                </Field>
              ) : null}
              <Field label="输入内容">
                <BatchInputText key={`per-server:${batchInputDialog.signature}`} valueRef={batchInputValueRef} expectedCount={batchInputDialog.awaitingServerIds.length} disabled={busy.submitBatchInput} />
              </Field>
              <div className="confirm-copy">
                输入行数必须与服务器数量一致；空行会发送一个回车。
              </div>
            </form>
          ) : batchInputDialog.mode === 'wait' ? (
            <div className="field-grid single">
              <div className="confirm-copy batch-input-progress-copy">
                当前已出结果 {resolvedCommandResultCount} / {commandProgress.total} 台，剩余 {pendingCommandResultCount} 台还在执行中。全部服务器都有结果后，才可以统一输入、按行输入或进入会话处理。失败也会算作已有结果。
              </div>
            </div>
          ) : (
            <div className="field-grid single">
              <div className="confirm-copy">
                检测到 {batchInputDialog.awaitingServerIds.length} 台服务器正在等待交互输入。当前已出结果 {resolvedCommandResultCount} / {commandProgress.total} 台。你可以统一输入、按服务器顺序逐行输入，或者进入真实会话分别处理。
              </div>
              {visibleBatchInputAwaitingResults.length ? (
                <div className="batch-input-server-list">
                  {visibleBatchInputAwaitingResults.map((item) => (
                    <button
                      key={item.serverId}
                      className="ghost batch-input-server-button"
                      type="button"
                      onClick={() => chooseBatchInputIndividually(item.serverId)}
                    >
                      {item.name}
                      <span>{item.host}</span>
                    </button>
                  ))}
                </div>
              ) : null}
              {hiddenBatchInputAwaitingResultsCount ? (
                <div className="confirm-copy batch-input-server-summary">
                  当前仅展示前 {visibleBatchInputAwaitingResults.length} 台，剩余 {hiddenBatchInputAwaitingResultsCount} 台不再展开，避免数量过多撑满弹窗。
                </div>
              ) : null}
            </div>
          )}
        </Dialog>
      ) : null}

      {interactiveKeywordsDialogOpen ? (
        <Dialog
          title="交互规则"
          onClose={() => setInteractiveKeywordsDialogOpen(false)}
          footer={
            <>
              <button className="ghost" onClick={() => setInteractiveKeywordsDialogOpen(false)}>取消</button>
              <button className="primary" onClick={saveInteractiveKeywords}>保存</button>
            </>
          }
        >
          <div className="field-grid single">
            <Field label="关键字列表">
              <textarea
                rows={8}
                value={interactiveKeywordsText}
                onChange={(event) => setInteractiveKeywordsText(event.target.value)}
                placeholder={'请\n请输入\n请选择\n按回车'}
              />
            </Field>
            <div className="confirm-copy">每行一个关键字。命中这些关键字时，结果会被视为交互式等待输入。</div>
          </div>
        </Dialog>
      ) : null}

      {resultTerminalSession ? (
        <TerminalWorkspace
          key={resultTerminalSession.id}
          session={resultTerminalSession}
          theme={theme}
          commands={state.commands}
          mode={resultTerminalSession.mode}
          content={resultTerminalSession.content}
          isFullscreen
          onEnterFullscreen={() => undefined}
          onExitFullscreen={() => setResultTerminalServerId('')}
        />
      ) : null}

      <div className="toast-stack">
        {toasts.map((item) => (
          <div key={item.id} className="toast">{item.message}</div>
        ))}
      </div>
    </div>
  );
}

function ServerOverview({ selectedServer, state, selectedServerIds, openTerminal, onCreateServer, onImport, onCreateGroup }) {
  return (
    <div className="overview-shell">
      <div className="surface overview-highlight">
        <span className="label-chip">Workspace</span>
        <strong>{selectedServer ? selectedServer.name : 'NuroSSH'}</strong>
        <p>{selectedServer ? (selectedServer.host + ':' + selectedServer.port + ' · ' + selectedServer.username) : '服务器管理与终端工作台'}</p>
        <div className="hero-actions">
          {selectedServer ? <button className="primary" onClick={() => openTerminal(selectedServer)}>打开终端</button> : null}
          <button className="ghost" onClick={onCreateServer}>新增服务器</button>
          <button className="ghost" onClick={onImport}>批量导入</button>
          <button className="ghost" onClick={onCreateGroup}>新建分组</button>
        </div>
      </div>

      <div className="overview-grid">
        <div className="surface overview-card">
          <strong>{state.groups.length}</strong>
          <span>分组</span>
        </div>
        <div className="surface overview-card">
          <strong>{state.servers.length}</strong>
          <span>个服务器</span>
        </div>
        <div className="surface overview-card">
          <strong>{state.commands.length}</strong>
          <span>命令</span>
        </div>
        <div className="surface overview-card">
          <strong>{state.proxies.length}</strong>
          <span>代理</span>
        </div>
      </div>
    </div>
  );
}

function BatchInputText({ valueRef, expectedCount, disabled }) {
  const [value, setValue] = useState('');
  useEffect(() => { valueRef.current = ''; }, [valueRef]);
  return <><textarea rows={5} value={value} disabled={disabled} autoCapitalize="none" autoCorrect="off" spellCheck={false}
    onChange={(event) => { valueRef.current = event.target.value; setValue(event.target.value); }}
    placeholder={expectedCount ? '一行对应一台服务器，空行表示直接发送一个回车' : '留空表示直接发送一个回车'} />
    {expectedCount ? <span>目标 {expectedCount} 台，当前 {parsePerServerInputLines(value, expectedCount).length} 行</span> : null}</>;
}

function AutoScrollPre({ text, className = '' }) {
  const preRef = useRef(null);

  useEffect(() => {
    const element = preRef.current;
    if (!element) {
      return;
    }
    const frameId = window.requestAnimationFrame(() => {
      element.scrollTop = element.scrollHeight;
      element.scrollLeft = element.scrollWidth;
    });
    return () => window.cancelAnimationFrame(frameId);
  }, [text]);

  return <pre ref={preRef} className={className}>{text}</pre>;
}

function canWriteToSocket(socket) {
  return Boolean(socket && socket.readyState === WebSocket.OPEN);
}

function SessionTabs({ sessions, activeId, onSelect, onClose }) {
  const stripRef = useRef(null);
  const [scrollable, setScrollable] = useState({ left: false, right: false });

  useEffect(() => {
    const updateScrollable = () => {
      const element = stripRef.current;
      if (!element) {
        return;
      }
      setScrollable({
        left: element.scrollLeft > 4,
        right: element.scrollLeft + element.clientWidth < element.scrollWidth - 4
      });
    };

    const handleWheel = (event) => {
      const element = stripRef.current;
      if (!element) {
        return;
      }
      if (element.scrollWidth <= element.clientWidth) {
        return;
      }
      const inStrip = element.contains(event.target);
      if (!inStrip) {
        return;
      }
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      element.scrollLeft += delta;
      updateScrollable();
      event.preventDefault();
    };

    const handleScroll = () => updateScrollable();
    const resizeObserver = new ResizeObserver(() => updateScrollable());
    const element = stripRef.current;
    if (element) {
      element.addEventListener('scroll', handleScroll, { passive: true });
      resizeObserver.observe(element);
      updateScrollable();
    }

    window.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    return () => {
      if (element) {
        element.removeEventListener('scroll', handleScroll);
      }
      resizeObserver.disconnect();
      window.removeEventListener('wheel', handleWheel, { capture: true });
    };
  }, []);

  useEffect(() => {
    const element = stripRef.current;
    if (!element) {
      return;
    }
    const activeTab = element.querySelector('.session-tab.active');
    if (!activeTab) {
      return;
    }
    window.requestAnimationFrame(() => {
      const safeGapLeft = 4;
      const safeGapRight = 9;
      const tabLeft = activeTab.offsetLeft;
      const tabRight = tabLeft + activeTab.offsetWidth;
      const viewLeft = element.scrollLeft;
      const viewRight = viewLeft + element.clientWidth;
      if (tabLeft < viewLeft + safeGapLeft) {
        element.scrollTo({
          left: Math.max(0, tabLeft - safeGapLeft),
          behavior: 'smooth'
        });
        return;
      }
      if (tabRight > viewRight - safeGapRight) {
        element.scrollTo({
          left: Math.max(0, tabRight - element.clientWidth + safeGapRight),
          behavior: 'smooth'
        });
      }
    });
  }, [activeId, sessions.length]);

  function scrollTabs(direction) {
    const element = stripRef.current;
    if (!element) {
      return;
    }
    element.scrollBy({
      left: direction * Math.max(180, Math.round(element.clientWidth * 0.45)),
      behavior: 'smooth'
    });
  }

  return (
    <div className="session-strip-shell">
      <button
        className={'icon-button session-scroll-button ' + (scrollable.left ? '' : 'is-hidden')}
        onClick={() => scrollTabs(-1)}
        type="button"
        disabled={!scrollable.left}
        aria-label="向左滚动会话"
      >
        <ArrowLeftIcon />
      </button>
      <div
        ref={stripRef}
        className="session-strip"
        onWheelCapture={(event) => {
          const element = stripRef.current;
          if (!element || element.scrollWidth <= element.clientWidth) {
            return;
          }
          const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
          element.scrollLeft += delta;
          event.preventDefault();
        }}
      >
        {sessions.length ? (
          sessions.map((session) => (
            <button
              key={session.id}
              className={'session-tab ' + (activeId === session.id ? 'active' : '')}
              onClick={() => onSelect(session.id)}
            >
              <span>{session.title}</span>
              <span
                className="session-close"
                onClick={(event) => {
                  event.stopPropagation();
                  onClose(session.id);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    event.stopPropagation();
                    onClose(session.id);
                  }
                }}
              >
                <CloseIcon />
              </span>
            </button>
          ))
        ) : (
          <div className="session-empty">暂无会话</div>
        )}
      </div>
      <button
        className={'icon-button session-scroll-button ' + (scrollable.right ? '' : 'is-hidden')}
        onClick={() => scrollTabs(1)}
        type="button"
        disabled={!scrollable.right}
        aria-label="向右滚动会话"
      >
        <ArrowRightIcon />
      </button>
    </div>
  );
}

function TerminalSessionDeck({
  sessions,
  activeId,
  theme,
  commands,
  fullscreenId,
  isVisible,
  onEnterFullscreen,
  onExitFullscreen
}) {
  return (
    <div className="terminal-deck">
      {sessions.map((session) => (
        <TerminalWorkspace
          key={session.id}
          session={session}
          theme={theme}
          commands={commands}
          isVisible={isVisible && activeId === session.id}
          isFullscreen={fullscreenId === session.id}
          onEnterFullscreen={() => onEnterFullscreen(session.id)}
          onExitFullscreen={onExitFullscreen}
        />
      ))}
    </div>
  );
}

function TerminalWorkspace({
  session,
  theme,
  commands = [],
  mode = 'ssh',
  content = '',
  isVisible = true,
  isFullscreen,
  onEnterFullscreen,
  onExitFullscreen
}) {
  const rootRef = useRef(null);
  const rootShellRef = useRef(null);
  const suggestionRef = useRef(null);
  const terminalRef = useRef(null);
  const fitRef = useRef(null);
  const socketRef = useRef(null);
  const socketReadyRef = useRef(false);
  const lastResizeRef = useRef(null);
  const resizeRef = useRef(() => {});
  const canReconnectRef = useRef(false);
  const visibleRef = useRef(isVisible);
  const suggestionFrame = useRef(null);
  const [status, setStatus] = useState('连接中...');
  const [ready, setReady] = useState(false);
  const [canReconnect, setCanReconnect] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const currentInputRef = useRef('');
  const [currentInput, setCurrentInput] = useState('');
  const [manualInput, setManualInput] = useState('');
  const [manualInputBusy, setManualInputBusy] = useState(false);
  const manualInputSendingRef = useRef(false);
  const manualInputRef = useRef(null);
  const clipboardOperationRef = useRef(0);
  const clipboardReturnFocusRef = useRef(null);
  const mountedRef = useRef(true);
  const [clipboardDialog, setClipboardDialog] = useState(null);
  const [terminalNotice, setTerminalNotice] = useState('');
  const [suggestionTop, setSuggestionTop] = useState(12);
  const [suggestionLeft, setSuggestionLeft] = useState(72);
  const isLiveSession = mode !== 'result';

  const terminalTheme = useMemo(
    () => (theme === 'hbx-light'
      ? {
          background: '#f3f8ef',
          foreground: '#2f4b3d',
          cursor: '#2f4b3d',
          cursorAccent: '#f3f8ef',
          selectionBackground: 'rgba(95, 143, 118, 0.34)',
          selectionInactiveBackground: 'rgba(95, 143, 118, 0.22)',
          selectionForeground: '#1f3128',
          black: '#5f7888',
          red: '#d94653',
          green: '#2f7d5d',
          yellow: '#b7791f',
          blue: '#2563eb',
          magenta: '#7c3aed',
          cyan: '#0f766e',
          white: '#40554d',
          brightBlack: '#7d8f99',
          brightWhite: '#23342d'
        }
      : {
          background: '#08111f',
          foreground: '#dbe4f0',
          cursor: '#f8fafc',
          cursorAccent: '#08111f',
          selectionBackground: 'rgba(125, 211, 252, 0.28)',
          selectionInactiveBackground: 'rgba(125, 211, 252, 0.16)',
          selectionForeground: '#f8fafc',
          black: '#0f172a',
          red: '#ef4444',
          green: '#22c55e',
          yellow: '#f59e0b',
          blue: '#60a5fa',
          magenta: '#a78bfa',
          cyan: '#22d3ee',
          white: '#e2e8f0',
          brightBlack: '#475569',
          brightWhite: '#ffffff'
        }),
    [theme]
  );

  const commandSuggestion = useMemo(() => {
    if (!isLiveSession) {
      return null;
    }
    const prefix = String(currentInput || '').trim().toLowerCase();
    if (!prefix) {
      return null;
    }
    return commands.find((item) => {
      const name = String(item?.name || '').toLowerCase();
      const command = String(item?.command || '').toLowerCase();
      return name.startsWith(prefix) || command.startsWith(prefix);
    }) || null;
  }, [commands, currentInput, isLiveSession]);

  function syncCurrentInput(value) {
    currentInputRef.current = value;
    setCurrentInput(value);
  }

  function updateSuggestionPosition() {
    if (!visibleRef.current || !suggestionRef.current || suggestionFrame.current !== null) return;
    suggestionFrame.current = requestAnimationFrame(() => {
      suggestionFrame.current = null;
      if (visibleRef.current && suggestionRef.current) positionSuggestion();
    });
  }

  function positionSuggestion() {
    const terminal = terminalRef.current;
    const shell = rootShellRef.current;
    if (!terminal || !shell || !terminal.rows) {
      return;
    }
    const lineHeight = shell.clientHeight / terminal.rows;
    const cellWidth = terminal.cols ? shell.clientWidth / terminal.cols : 8;
    const cursorRow = terminal.buffer.active.cursorY || 0;
    const cursorCol = terminal.buffer.active.cursorX || 0;
    const suggestionHeight = suggestionRef.current?.offsetHeight || 34;
    const lineCenterTop = shell.offsetTop + (cursorRow * lineHeight) + (lineHeight / 2);
    const nextTop = lineCenterTop - (suggestionHeight / 2) - 2;
    const nextLeft = shell.offsetLeft + ((cursorCol + 1) * cellWidth) + 10;
    const minTop = shell.offsetTop + 4;
    const maxTop = shell.offsetTop + shell.clientHeight - suggestionHeight - 4;
    setSuggestionTop(Math.round(Math.min(Math.max(nextTop, minTop), Math.max(minTop, maxTop))));
    setSuggestionLeft(Math.max(72, Math.round(nextLeft)));
  }

  function applyInputChunk(data) {
    let next = currentInputRef.current;
    const parts = String(data || '').split(/(\r|\n)/);
    for (const part of parts) {
      if (!part) {
        continue;
      }
      if (part === '\r' || part === '\n') {
        next = '';
        continue;
      }
      if (part.startsWith('\u001b')) {
        continue;
      }
      for (const char of part) {
        if (char === '\u007f') {
          next = next.slice(0, -1);
          continue;
        }
        if (char === '\u0015' || char === '\u0003') {
          next = '';
          continue;
        }
        if (char >= ' ') {
          next += char;
        }
      }
    }
    syncCurrentInput(next);
  }

  function executeSuggestedCommand() {
    if (!commandSuggestion || !socketReadyRef.current || !canWriteToSocket(socketRef.current)) {
      return;
    }
    const clearCurrentInput = '\u007f'.repeat(currentInputRef.current.length);
      socketRef.current.send(JSON.stringify({
        type: 'input',
        data: clearCurrentInput + commandSuggestion.command + '\r'
      }));
    syncCurrentInput('');
    if (canAutoFocusTerminal()) terminalRef.current?.focus();
  }

  async function sendManualCommand(value, options = {}) {
    if (manualInputSendingRef.current) return;
    const { appendEnter = true, clearInput = true } = options;
    const socket = socketRef.current;
    const payload = appendEnter ? (value + '\r') : value;
    manualInputSendingRef.current = true;
    try {
      setManualInputBusy(true);
      setTerminalNotice('');
      if (mode === 'ssh') {
        if (!ready || !canWriteToSocket(socket)) throw new Error('终端尚未连接，输入已保留，请连接后再发送');
        socket.send(JSON.stringify({ type: 'input', data: payload }));
        applyInputChunk(payload);
        // Keep the guard through this event turn, including synchronous double taps.
        await Promise.resolve();
      } else if (mode === 'command-job' && session.jobId && session.serverId) {
        const response = await api('/api/commands/jobs/' + session.jobId + '/input', {
          method: 'POST',
          timeoutMs: 15000,
          body: JSON.stringify({
            serverIds: [session.serverId],
            data: appendEnter ? value : payload,
            raw: !appendEnter
          })
        });
        if (response.sent !== 1) throw new Error('当前会话未收到输入，内容已保留');
      } else {
        throw new Error('当前会话不能接收输入');
      }
      if (!mountedRef.current) return;
      if (appendEnter && clearInput) setManualInput((current) => current === value ? '' : current);
      if (canAutoFocusTerminal()) terminalRef.current?.focus();
    } catch (error) {
      if (mountedRef.current) {
        setTerminalNotice(error.message);
        terminalRef.current?.writeln('\r\n[系统] ' + error.message);
      }
    } finally {
      manualInputSendingRef.current = false;
      if (mountedRef.current) setManualInputBusy(false);
    }
  }

  function reconnectTerminal() {
    if (!canReconnectRef.current) return;
    canReconnectRef.current = false;
    setCanReconnect(false);
    setStatus('重连中...');
    setConnectNonce((current) => current + 1);
  }

  function insertManualText(value) {
    const input = manualInputRef.current;
    const start = input?.selectionStart ?? manualInput.length;
    const end = input?.selectionEnd ?? start;
    setManualInput((current) => current.slice(0, start) + value + current.slice(end));
    input?.focus({ preventScroll: true });
  }

  async function pasteTerminalText() {
    clipboardReturnFocusRef.current = null;
    const operation = ++clipboardOperationRef.current;
    try {
      if (!navigator.clipboard?.readText) throw new Error('clipboard unavailable');
      const value = await navigator.clipboard.readText();
      if (!mountedRef.current || !visibleRef.current || operation !== clipboardOperationRef.current) return;
      insertManualText(value);
      setTerminalNotice('已粘贴到输入框，点击发送后执行');
    } catch {
      if (mountedRef.current && visibleRef.current && operation === clipboardOperationRef.current) setClipboardDialog({ type: 'paste', value: '', error: '' });
    }
  }

  async function copyTerminalText(value) {
    const operation = ++clipboardOperationRef.current;
    try {
      await copyNoteText(value);
      if (mountedRef.current && visibleRef.current && operation === clipboardOperationRef.current) {
        setTerminalNotice('已复制');
        setClipboardDialog(null);
      }
    } catch (error) {
      if (mountedRef.current && visibleRef.current && operation === clipboardOperationRef.current) setClipboardDialog({ type: 'copy', value, error: error.message });
    }
  }

  function closeTerminalClipboard() {
    clipboardOperationRef.current += 1;
    setClipboardDialog(null);
  }

  function openTerminalCopy() {
    clipboardOperationRef.current += 1;
    clipboardReturnFocusRef.current = null;
    const terminal = terminalRef.current;
    if (!terminal) return;
    const value = terminalCopyText(terminal);
    if (terminal.hasSelection()) void copyTerminalText(value);
    else setClipboardDialog({ type: 'copy', value, error: '' });
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; clipboardOperationRef.current += 1; };
  }, []);

  useEffect(() => {
    canReconnectRef.current = canReconnect;
  }, [canReconnect]);

  useEffect(() => {
    visibleRef.current = isVisible;
    if (!isVisible) {
      clipboardOperationRef.current += 1;
      setClipboardDialog(null);
    }
  }, [isVisible]);

  useEffect(() => {
    const terminal = new Terminal({
      fontFamily: '"Cascadia Mono","JetBrains Mono","SFMono-Regular","Consolas",monospace',
      fontSize: 12,
      lineHeight: 1.18,
      scrollback: 20000,
      cursorBlink: true,
      disableStdin: !isLiveSession,
      macOptionClickForcesSelection: true,
      rightClickSelectsWord: true,
      theme: terminalTheme
    });
    const fitAddon = new FitAddon();

    terminal.loadAddon(fitAddon);
    terminal.open(rootRef.current);
    terminal.attachCustomKeyEventHandler((event) => {
      const isPrimary = event.ctrlKey || event.metaKey;
      if (isPrimary && !event.shiftKey && (event.key === 'a' || event.key === 'A')) {
        event.preventDefault();
        terminal.selectAll();
        return false;
      }
      if (isPrimary && (event.key === 'c' || event.key === 'C') && terminal.hasSelection()) {
        event.preventDefault();
        const selection = terminal.getSelection();
        if (selection) void copyTerminalText(selection);
        return false;
      }
      return true;
    });
    terminalRef.current = terminal;
    fitRef.current = fitAddon;
    resizeRef.current = () => {
      if (!visibleRef.current || !fitRef.current || !terminalRef.current) {
        return;
      }
      try {
        fitRef.current.fit();
      } catch (_error) {
        return;
      }
      const socket = socketRef.current;
      const { cols, rows } = terminalRef.current;
      const last = lastResizeRef.current;
      if (socketReadyRef.current && canWriteToSocket(socket) &&
          (last?.socket !== socket || last.cols !== cols || last.rows !== rows)) {
        socket.send(JSON.stringify({ type: 'resize', cols, rows }));
        lastResizeRef.current = { socket, cols, rows };
      }
      updateSuggestionPosition();
    };

    const inputDisposable = terminal.onData((data) => {
      if (socketReadyRef.current && canWriteToSocket(socketRef.current)) {
        socketRef.current.send(JSON.stringify({ type: 'input', data }));
        applyInputChunk(data);
        return;
      }
      reconnectTerminal();
    });
    const cursorDisposable = terminal.onCursorMove(updateSuggestionPosition);

    const observer = new ResizeObserver(() => {
      resizeRef.current();
    });
    observer.observe(rootRef.current);

    return () => {
      observer.disconnect();
      inputDisposable.dispose();
      cursorDisposable.dispose();
      if (suggestionFrame.current !== null) cancelAnimationFrame(suggestionFrame.current);
      suggestionFrame.current = null;
      resizeRef.current = () => {};
      socketRef.current = null;
      fitRef.current = null;
      terminalRef.current = null;
      terminal.dispose();
    };
  }, []);

  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.theme = terminalTheme;
    }
  }, [terminalTheme]);

  useEffect(() => {
    if (!terminalRef.current || isLiveSession) {
      return;
    }

    const terminal = terminalRef.current;
    terminal.reset();
    terminal.write(String(content || '').replace(/\r?\n/g, '\r\n'));
    setReady(true);
    setCanReconnect(false);
    setStatus('执行结果');
  }, [content, isLiveSession]);

  useEffect(() => {
    if (!isLiveSession) {
      return;
    }

    if (!terminalRef.current) {
      return;
    }
    let cleanedUp = false;
    let disconnectHandled = false;
    const terminal = terminalRef.current;
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const buildSocketPath = () => {
      if (mode === 'command-job') {
        return '/ws/command-job?jobId=' + encodeURIComponent(session.jobId || '') + '&serverId=' + encodeURIComponent(session.serverId);
      }
      return '/ws/terminal?serverId=' + encodeURIComponent(session.serverId) + '&terminalId=' + encodeURIComponent(session.id || session.serverId);
    };
    const controller = new AbortController();
    let socket;

    socketReadyRef.current = false;
    syncCurrentInput('');
    setReady(false);
    setCanReconnect(false);
    setStatus(connectNonce ? '重连中...' : '连接中...');
    terminal.writeln('\r\n[系统] ' + (connectNonce ? '正在重连...' : ('正在连接 ' + session.title + ' ...')));

    function handleDisconnect(message) {
      if (disconnectHandled || cleanedUp) {
        return;
      }
      disconnectHandled = true;
      socketReadyRef.current = false;
      setReady(false);
      setCanReconnect(true);
      setStatus(message);
      terminal.writeln('\r\n[系统] ' + message);
    }

    const connect = async () => {
      socket = await openAuthenticatedWebSocket(protocol + '//' + window.location.host + buildSocketPath(), { signal: controller.signal });
      if (cleanedUp) { socket.close(); return; }
      socketRef.current = socket;
      socket.addEventListener('open', () => {
        if (!cleanedUp) {
          setStatus('握手中...');
        }
      });

      socket.addEventListener('message', (event) => {
        if (cleanedUp || disconnectHandled) return;
        const message = JSON.parse(event.data);
        if (message.type === 'ready') {
          socketReadyRef.current = true;
          setStatus('已连接');
          setReady(true);
          setCanReconnect(false);
          if (connectNonce) {
            terminal.writeln('\r\n[系统] 已重新连接。');
          }
          resizeRef.current();
        }
        if (message.type === 'history') {
          terminal.reset();
          terminal.write(String(message.data || ''));
          resizeRef.current();
        }
        if (message.type === 'output') {
          terminal.write(message.data);
        }
        if (message.type === 'state') {
          if (message.awaitingInput) {
            setStatus('等待输入');
          } else if (message.status === 'done') {
            setStatus('已完成');
          } else if (message.status === 'error') {
            setStatus('执行失败');
          }
        }
        if (message.type === 'error') {
          handleDisconnect(message.message || '连接失败，按任意键重连');
        }
        if (message.type === 'closed') {
          if (mode === 'ssh') {
            handleDisconnect('连接已关闭，按任意键重连');
            return;
          }
          disconnectHandled = true;
          socketReadyRef.current = false;
          setReady(false);
          setCanReconnect(false);
          setStatus('会话已结束');
          terminal.writeln('\r\n[系统] 当前执行会话已结束。');
        }
      });

      socket.addEventListener('close', () => {
        handleDisconnect(mode === 'command-job' ? '连接已断开，按任意键恢复执行会话' : '连接已关闭，按任意键重连');
      });

      socket.addEventListener('error', () => {
        handleDisconnect('终端通道连接失败，请检查反向代理是否启用 WebSocket；按任意键重连');
      });
    };
    connect().catch((error) => { if (!cleanedUp) handleDisconnect(error.message || '连接失败，按任意键重连'); });

    return () => {
      cleanedUp = true;
      socketReadyRef.current = false;
      lastResizeRef.current = null;
      controller.abort();
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
      socket?.close();
    };
  }, [connectNonce, isLiveSession, mode, session.jobId, session.serverId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (!visibleRef.current) {
        return;
      }
      resizeRef.current();
      if (canAutoFocusTerminal()) terminalRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(timer);
  }, [isVisible, isFullscreen, ready]);

  useEffect(() => {
    if (!commandSuggestion) {
      return;
    }
    updateSuggestionPosition();
  }, [commandSuggestion, currentInput, isVisible, isFullscreen, ready]);

  return (
    <div className={'terminal-shell ' + (isVisible ? '' : 'terminal-shell-hidden') + ' ' + (isFullscreen ? 'terminal-shell-fullscreen' : '')}>
      {isLiveSession && canReconnect ? <div className="terminal-reconnect-hint">连接失败或关闭后，直接在终端里按任意键即可重连当前会话。</div> : null}
      <div className="terminal-mobile-toolbar">
        <span className="terminal-mobile-status">{status}</span>
        <button className="ghost" type="button" onClick={openTerminalCopy}>复制</button>
        {isLiveSession ? <button className="ghost" type="button" onClick={() => void pasteTerminalText()} disabled={manualInputBusy}>粘贴</button> : null}
        {isLiveSession && canReconnect ? <button className="ghost" type="button" onClick={reconnectTerminal}>重连</button> : null}
      </div>
      <div className="terminal-stage">
        {commandSuggestion ? (
          <button
            ref={suggestionRef}
            className="terminal-command-suggestion"
            onClick={executeSuggestedCommand}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
            style={{ top: String(suggestionTop) + 'px', left: String(suggestionLeft) + 'px' }}
          >
            <CommandIcon />
            <strong>{commandSuggestion.name}</strong>
            <span className="terminal-command-tooltip">{commandSuggestion.command}</span>
          </button>
        ) : null}
        <div className="terminal-stage-actions">
          <button
            className="icon-button"
            onClick={isFullscreen ? onExitFullscreen : onEnterFullscreen}
            aria-label={isFullscreen ? '关闭全屏' : '全屏'}
            type="button"
          >
            {isFullscreen ? <CollapseIcon /> : <ExpandIcon />}
          </button>
        </div>
        <div
          ref={rootShellRef}
          className="terminal-root"
          onMouseDown={(event) => {
            if (event.target.closest('[aria-modal="true"]')) return;
            window.setTimeout(() => { if (canAutoFocusTerminal()) terminalRef.current?.focus(); }, 0);
          }}
        >
          <div ref={rootRef} className="terminal-host" />
        </div>
        {isLiveSession ? (
          <div className={'terminal-manual-input ' + (mode === 'ssh' ? 'terminal-mobile-input' : '')}>
            <textarea
              ref={manualInputRef}
              rows={1}
              aria-label="当前终端输入"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="send"
              value={manualInput}
              onChange={(event) => setManualInput(event.target.value)}
              onKeyDown={(event) => {
                if (isTerminalSubmitKey(event)) {
                  event.preventDefault();
                  void sendManualCommand(manualInput);
                }
              }}
              placeholder="这里可以直接输入，回车发送到当前会话"
            />
            <button className={'ghost ' + (manualInputBusy ? 'is-loading' : '')} type="button" onClick={() => void sendManualCommand(manualInput)} disabled={manualInputBusy}>发送</button>
            <button className={'ghost ' + (manualInputBusy ? 'is-loading' : '')} type="button" onClick={() => void sendManualCommand('', { appendEnter: true, clearInput: false })} disabled={manualInputBusy}>回车</button>
            <button className={'ghost danger-text-button ' + (manualInputBusy ? 'is-loading' : '')} type="button" onClick={() => void sendManualCommand('\u0003', { appendEnter: false })} disabled={manualInputBusy}>Ctrl+C</button>
          </div>
        ) : null}
        {terminalNotice ? <div className="terminal-input-notice" role="status">{terminalNotice}</div> : null}
      </div>
      {clipboardDialog && isVisible ? (
        <Dialog title={clipboardDialog.type === 'copy' ? '复制终端输出' : '粘贴到终端输入框'} className="terminal-clipboard-dialog"
          restoreFocusRef={clipboardReturnFocusRef}
          onClose={closeTerminalClipboard}
          footer={<><button className="ghost" type="button" onClick={closeTerminalClipboard}>取消</button><button className="primary" type="button"
            onClick={() => {
              if (clipboardDialog.type === 'copy') void copyTerminalText(clipboardDialog.value);
              else { clipboardReturnFocusRef.current = manualInputRef.current; insertManualText(clipboardDialog.value); closeTerminalClipboard(); setTerminalNotice('已填入输入框，点击发送后执行'); }
            }}>{clipboardDialog.type === 'copy' ? '复制全部' : '填入输入框'}</button></>}>
          <p className="terminal-clipboard-hint">{clipboardDialog.type === 'copy' ? '可长按选择文字复制；这里显示最近的终端输出。' : '长按下方输入框粘贴内容，填入后再点击发送。'}</p>
          <textarea rows={10} aria-label={clipboardDialog.type === 'copy' ? '终端输出' : '粘贴内容'}
            autoCapitalize="none" autoCorrect="off" spellCheck={false}
            readOnly={clipboardDialog.type === 'copy'} value={clipboardDialog.value}
            onChange={(event) => setClipboardDialog((current) => ({ ...current, value: event.target.value }))} />
          {clipboardDialog.error ? <p className="terminal-input-notice" role="status">{clipboardDialog.error}</p> : null}
        </Dialog>
      ) : null}
    </div>
  );
}

function Field({ label, children, className = '' }) {
  return (
    <label className={'field ' + className}>
      <span>{label}</span>
      {children}
    </label>
  );
}

function QuickImportGroupPicker({ groups, value, onChange }) {
  const [open, setOpen] = useState(false);
  const trimmedValue = value.trim();
  const normalizedValue = trimmedValue.toLowerCase();
  const filteredGroups = groups
    .filter((group) => !normalizedValue || group.name.toLowerCase().includes(normalizedValue));
  const exactGroup = groups.find((group) => group.name.toLowerCase() === normalizedValue);
  const showOptions = open && filteredGroups.length > 0;

  return (
    <div className="quick-group-picker">
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        placeholder="可不填"
      />
      {showOptions ? (
        <div className="quick-group-options" role="listbox">
          {filteredGroups.map((group) => (
            <button
              key={group.id}
              className={'quick-group-option ' + (exactGroup?.id === group.id ? 'active' : '')}
              type="button"
              onMouseDown={(event) => {
                event.preventDefault();
                onChange(group.name);
                setOpen(false);
              }}
            >
              {group.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

async function api(url, options = {}) {
  const { onUnauthorized, authFree, timeoutMs, ...fetchOptions } = options;
  const controller = timeoutMs ? new AbortController() : null;
  const abort = () => controller.abort(fetchOptions.signal?.reason);
  if (controller && fetchOptions.signal?.aborted) abort();
  if (controller) fetchOptions.signal?.addEventListener('abort', abort, { once: true });
  let timedOut = false;
  const timer = controller ? window.setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : null;
  try {
    const response = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json'
      },
      ...fetchOptions,
      ...(controller ? { signal: controller.signal } : {})
    });
    const data = await response.json().catch((error) => {
      if (controller?.signal.aborted || fetchOptions.signal?.aborted) throw error;
      return {};
    });
    if (!response.ok) {
      if (response.status === 401 && !authFree && onUnauthorized) onUnauthorized();
      const error = new Error(data.error || '请求失败');
      error.status = response.status;
      if (typeof data.code === 'string') error.code = data.code;
      throw error;
    }
    return data;
  } catch (error) {
    if (timedOut) throw new Error('发送超时，内容已保留；请先确认服务器是否收到，避免重复执行');
    throw error;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
    if (controller) fetchOptions.signal?.removeEventListener('abort', abort);
  }
}

function SearchIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="11" cy="11" r="6.5" />
      <path d="M16 16l4 4" />
    </svg>
  );
}

function ServerIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <rect x="4" y="4.5" width="16" height="6" rx="2" />
      <rect x="4" y="13.5" width="16" height="6" rx="2" />
      <path d="M8 8h.01M8 17h.01M12 8h4M12 17h4" />
    </svg>
  );
}

function CommandIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M8 8l-4 4 4 4" />
      <path d="M13 16h7" />
      <path d="M10 6h10v12H10" />
    </svg>
  );
}

function AutomationIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="M5 4h14v4H5zM5 16h14v4H5z"/><path d="M8 8v8M16 8v8M8 12h8"/><circle cx="8" cy="12" r="1.5" fill="currentColor"/></svg>;
}

function ProbeIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h4l2-7 4 14 2-7h4" /><path d="M4 19h16" /></svg>;
}

function PoolIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="4" width="16" height="5" rx="1.5" /><rect x="4" y="15" width="16" height="5" rx="1.5" /><path d="M8 9v6M16 9v6" /></svg>;
}

function DnsIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="8" /><path d="M4 12h16M12 4c2 2.2 3 4.9 3 8s-1 5.8-3 8c-2-2.2-3-4.9-3-8s1-5.8 3-8Z" /></svg>;
}

function TelegramIcon() {
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><path d="m21 4-3 16-6-5-4 3 1-5 8-6-10 5-4-2z"/><path d="m9 13 9-7"/></svg>;
}

function ProxyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="18" r="3" />
      <path d="M10 8.4L7.4 15M14 8.4l2.6 6.6M9 18h6" />
    </svg>
  );
}

function ChevronIcon({ collapsed }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" className={collapsed ? 'collapsed' : ''}>
      <path d="M8 10l4 4 4-4" />
    </svg>
  );
}

function EditIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M4 20l4.5-1 9-9a2 2 0 10-3-3l-9 9L4 20z" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M5 7h14M9 7V4h6v3M8 10v7M12 10v7M16 10v7M6 7l1 13h10l1-13" />
    </svg>
  );
}

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor">
      <path d="M8 6.5v11l9-5.5-9-5.5z" />
    </svg>
  );
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M8 4H4v4M16 4h4v4M4 16v4h4M20 16v4h-4" />
      <path d="M9 4H6a2 2 0 00-2 2v3M15 4h3a2 2 0 012 2v3M4 15v3a2 2 0 002 2h3M20 15v3a2 2 0 01-2 2h-3" />
    </svg>
  );
}

function CollapseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M9 4H6a2 2 0 00-2 2v3M15 4h3a2 2 0 012 2v3M4 15v3a2 2 0 002 2h3M20 15v3a2 2 0 01-2 2h-3" />
      <path d="M8 8l-4-4M16 8l4-4M8 16l-4 4M16 16l4 4" />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M15 6l-6 6 6 6" />
    </svg>
  );
}

function ArrowRightIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M10.7 3.4h2.6l.6 2.3a7.9 7.9 0 012 .8l2-1.2 1.8 1.8-1.2 2a7.9 7.9 0 01.8 2l2.3.6v2.6l-2.3.6a7.9 7.9 0 01-.8 2l1.2 2-1.8 1.8-2-1.2a7.9 7.9 0 01-2 .8l-.6 2.3h-2.6l-.6-2.3a7.9 7.9 0 01-2-.8l-2 1.2-1.8-1.8 1.2-2a7.9 7.9 0 01-.8-2l-2.3-.6v-2.6l2.3-.6a7.9 7.9 0 01.8-2l-1.2-2 1.8-1.8 2 1.2a7.9 7.9 0 012-.8l.6-2.3z" />
      <circle cx="12" cy="12" r="3.2" />
    </svg>
  );
}

function EyeIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M3 3l18 18" />
      <path d="M10.6 10.6A3 3 0 0012 15a3 3 0 002.4-4.8" />
      <path d="M6.7 6.8C4.2 8.5 2.5 12 2.5 12s3.5 6 9.5 6c2 0 3.7-.5 5.2-1.3" />
      <path d="M9.9 4.5A11 11 0 0112 4c6 0 9.5 6 9.5 6a18 18 0 01-2.6 3.5" />
    </svg>
  );
}

function ThemeIcon({ theme }) {
  if (theme === 'hbx-light') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
        <circle cx="12" cy="12" r="4.2" />
        <path d="M12 2.8v2.6M12 18.6v2.6M21.2 12h-2.6M5.4 12H2.8M18.6 5.4l-1.8 1.8M7.2 16.8l-1.8 1.8M18.6 18.6l-1.8-1.8M7.2 7.2L5.4 5.4" />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M21 12.8A8.8 8.8 0 1111.2 3 7 7 0 0021 12.8z" />
    </svg>
  );
}
