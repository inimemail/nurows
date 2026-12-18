import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { createAuthenticatorStore, registerAuthenticatorRoutes } from './authenticator.js';
import { HISTORY_RETENTION_DAYS, HISTORY_KEYS, HISTORY_STATE_KEYS, pruneHistory } from './history.js';
import { createTelegramWorkspace } from './telegram-workspace.js';
import { createTelegramActions } from './telegram-actions.js';
import { telegramScopeAllowed } from '../shared/telegram-permissions.js';
import { orderedRecords } from '../shared/orchestration-order.js';
import { createDynamicGuardService, registerDynamicGuardRoutes, sanitizeDynamicGuard } from './dynamic-guard.js';
import { createSharedIpHealth } from './shared-ip-health.js';
import { createRenewalService, registerRenewalRoutes, normalizeRenewalState, renewalSnapshot } from './renewals.js';
import { createNotesService, registerNotesRoutes } from './notes.js';
import { createWebhookService, registerWebhookRoutes } from './webhooks.js';
import { createEpayService, registerEpayRoutes } from './epay.js';
import { createTgHostingService, registerTgHostingRoutes } from './tg-hosting.js';
import { registerConfigBulkDeleteRoutes } from './config-bulk-delete.js';
import { registerServerExportRoutes } from './server-export.js';
import { createCloudService } from './cloud/service.js';
import { canonicalCloudIp } from './cloud/probes.js';
import { registerCloudRoutes } from './cloud/routes.js';
import { automationJobFailure } from './automation-failure.js';
import { tokenizeServerImportRow } from '../shared/server-export.js';
import { runLocalWebhook, runSshWebhook } from './webhook-runtime.js';
import { poolHealthSummary, poolHealthProbeState, poolHealthSchedule, clonePoolHealthPools } from './pool-health-check.js';
import { parseStoredRecord } from './storage-validation.js';
import { loadStorageKey, defaultMasterKeyFile } from './storage-key.js';
import { createSessionSocketRegistry, createWebSocketUpgradeHandler, createWebSocketTickets } from './websocket-security.js';
import { commandJobDelta, workspaceResultPreviews, COMMAND_HISTORY_LIMIT } from '../shared/command-output.js';
import express from 'express';
import cors from 'cors';
import Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';
import { Client as SSHClient } from 'ssh2';
import { createProxySocket } from './proxy-socket.js';
import { v4 as uuidv4 } from 'uuid';
import { hasExactPerServerInputs } from '../shared/command-input.js';
import {
  addIpsToPool,
  createPoolWithIps,
  crossedInventoryThresholds,
  dnsRecordLayout,
  importIpAssets,
  migratePoolAlertBotSelections,
  parseIpBatch,
  normalizeOrchestrationState,
  orchestrationDefaults,
  runningAutomationIpUses,
  registerOrchestrationRoutes,
  registerProbePublicRoutes,
  registerPoolPublicRoutes,
  scanOfflineProbes,
  processPoolHealthChecks,
  clearFinishedIncidents,
  requestWaitingDnsGuardChecks,
  requestWaitingDnsGuardProbeChecks,
  requestWaitingIncidentRechecks,
  protectedIpAssets,
  retireCloudPoolAddress,
  retireCloudPoolAddresses,
  isForbiddenProbeIp,
  runDueDnsGuards,
  processReadyDnsGuards,
  invalidateChangedDnsGuardSource,
  retryWaitingIpIncidents,
  runIncidentWorkflow,
  rollbackIncident,
  saveDnsBindingConfiguration,
  sanitizeOrchestrationState,
  syncDnsBinding
} from './orchestration.js';

loadRuntimeEnv();

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 38471);
const configuredDevServerPort = Number(process.env.VITE_DEV_SERVER_PORT || 5173);
const DEV_SERVER_PORT = Number.isInteger(configuredDevServerPort) && configuredDevServerPort > 0 && configuredDevServerPort <= 65535
  ? String(configuredDevServerPort)
  : '5173';
const ROOT_DIR = process.cwd();
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const LEGACY_STATE_FILE = path.join(DATA_DIR, 'state.json');
const LEGACY_AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const LEGACY_SECRET_FILE = path.join(DATA_DIR, 'secret.key');
const SQLITE_FILE = resolveSqlitePath(process.env.SQLITE_DB_PATH || path.join(DATA_DIR, 'app.db'));
const SQLITE_KV_TABLE = 'app_kv';
const STORAGE_KEYS = {
  auth: 'auth',
  state: 'state',
  secret: 'secret'
};
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7;
const SSH_KEEPALIVE_INTERVAL_MS = readDurationMs(process.env.SSH_KEEPALIVE_INTERVAL || process.env.SSH_KEEPALIVE_INTERVAL_MS, 15000);
const SSH_KEEPALIVE_COUNT_MAX = clampInteger(process.env.SSH_KEEPALIVE_COUNT_MAX, 3, 1, 100);
const WEBSOCKET_PING_INTERVAL_MS = readDurationMs(process.env.WEBSOCKET_PING_INTERVAL || process.env.WEBSOCKET_PING_INTERVAL_MS, 20000);
const TERMINAL_REATTACH_GRACE_MS = 1000 * 60 * 60 * 12;
const TERMINAL_HISTORY_LIMIT = 1000 * 1000;
const sessions = new Map();
const sessionSockets = createSessionSocketRegistry(sessions);
const webSocketTickets = createWebSocketTickets(sessions);
const webSocketOriginOptions = {
  production: process.env.NODE_ENV === 'production', devPort: DEV_SERVER_PORT,
  allowedOrigins: String(process.env.ALLOWED_ORIGINS || '').split(',').map((origin) => origin.trim()).filter(Boolean)
};
const terminalSessions = new Map();
const authAttempts = new Map();
const probeRegistrationAttempts = new Map();
const commandJobs = new Map();
const dnsGuardRetryTimers = new Map();
const telegramRuntime = {
  timer: null,
  offsets: new Map(),
  token: '',
  pending: new Map(),
  progressTimers: new Map(),
  dnsNotificationRecipients: new Map(),
  generation: 0
};
const DNS_GUARD_NOTIFICATION_COLLECT_MS = 3000;
const DNS_GUARD_NOTIFICATION_MERGE_MS = 60000;
const DNS_GUARD_NOTIFICATION_EDIT_DEBOUNCE_MS = 1000;
let sqliteDb = null;
let cachedAuth = null;
let cachedState = null;
let cachedSecretHex = '';
let storageInitialized = false;
let sqliteReadStatement = null;
let sqliteWriteStatement = null;
const MAX_AUTH_ATTEMPTS = 6;
const AUTH_WINDOW_MS = 1000 * 60 * 10;
const COMMAND_EXIT_MARKER = '__NUROSSH_EXIT__';
const COMMAND_PROMPT_PATTERNS = [
  /\[(?:Y\/n|y\/N|yes\/no)\]\s*$/i,
  /\((?:yes\/no)\)\s*$/i,
  /password[^\n]*:\s*$/i,
  /passphrase[^\n]*:\s*$/i,
  /(continue|confirm|proceed)[^\n]*\?\s*$/i,
  /(input|enter|type)[^\n]*:\s*$/i,
  /请输入[^\n]*[:：]?\s*$/u,
  /是否[^\n]*[?？]\s*$/u,
  /验证码[^\n]*[:：]?\s*$/u
];
const SHELL_PROMPT_PATTERNS = [
  /^[^@\s]+@[^:\s]+(?::.*)?[#$]\s*$/,
  /^\[[^@\]]+@[^ \]]+[^\]]*\][#$]\s*$/,
  /^[A-Za-z]:\\.*>\s*$/
];

const sharedIpHealth = createSharedIpHealth();
const orchestrationDeps = {
  sharedIpHealth,
  readState,
  readProbeState,
  readPoolHealthSchedule,
  updatePoolHealthState,
  readDnsGuardStatusState,
  readListOrderState,
  writeListOrderState,
  readOrchestrationStatusState,
  updateState,
  sanitizeState: sanitizeStateForClient,
  encryptSecret,
  decryptSecret,
  executeAutomation: executeAutomationForIncident,
  waitAutomation: waitForAutomationJob,
  runningAutomationIpUses: () => runningAutomationIpUses(commandJobs.values()),
  runIncident: (incidentId, encryptionKey) => runIncidentWorkflow(incidentId, orchestrationDeps, encryptionKey),
  notifyIncident: notifyIncidentViaTelegram,
  notifyDnsGuard: notifyDnsGuardViaTelegram,
  notifyProbePresence: notifyProbePresenceViaTelegram,
  onTelegramChanged: () => restartTelegramPolling(),
  onIpAvailabilityChanged: (change) => { requestWaitingIncidentRechecks(orchestrationDeps); requestWaitingDnsGuardChecks(orchestrationDeps, change); },
  onDnsGuardChanged: (guardId) => runDueDnsGuards(orchestrationDeps, guardId).catch(() => {}),
  onProbeAvailable: (probeId, state) => requestWaitingDnsGuardProbeChecks(orchestrationDeps, probeId, state),
  onDnsGuardRetry: (guardId) => scheduleDnsGuardRetry(guardId),
  syncDnsBinding
};

let webhookService;
const dynamicGuardService = createDynamicGuardService({
  sharedIpHealth,
  onDynamicResolved: invalidateChangedDnsGuardSource,
  readState, updateState, updateDynamicGuardState, encryptSecret, decryptSecret, readDynamicGuard, readDynamicGuardSchedule, readDynamicProbeStatus,
  notifyDynamicGuard: notifyDynamicGuardViaTelegram,
  executeWebhook: (id, guard) => webhookService.executeForGuard(id, guard),
  webhookTimeout: (id) => webhookService.store.task(id)?.timeout,
  webhookEnabled: (id) => webhookService.store.task(id)?.enabled === true,
  logError: (error) => console.error('Dynamic IP guard:', error.message)
});

const renewalDeps = {
  read: () => readState(['renewals', 'renewalSettings', 'renewalRevision']),
  update: updateRenewalState,
  bots: () => readState(['telegramBots']).telegramBots,
  send: async (bot, chatId, text, replyMarkup) => {
    let token;
    try { token = decryptSecret(bot.tokenEnc); } catch { throw Object.assign(new Error('机器人凭证不可用'), { definite: true }); }
    await telegramCall(token, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) }, { signal: AbortSignal.timeout(10000) });
  },
  logError: (error) => console.error('Renewal reminders:', error.message)
};
const renewalService = createRenewalService(renewalDeps);
const telegramActions = createTelegramActions({ ...orchestrationDeps, renewalDeps, renewalService, updateDynamicGuardState, readDynamicGuardHistory, readDynamicGuardStatus, webhookService: () => webhookService, webhookTasks: () => webhookService.choices(), webhookActive: (id) => webhookService.store.active(id) }, dynamicGuardService);
const telegramWorkspace = createTelegramWorkspace({
  readState, readGuardHistoryPage, invoke: telegramActions, call: telegramCall, authorized: telegramAuthorized,
  webhookTasks: () => webhookService.telegramTasks(),
  epayAccounts: () => epayService.telegramAccounts(),
  clearFinishedIncidents: (ids, actor) => clearFinishedIncidents(orchestrationDeps, ids, actor),
  role: (settings, from, chat) => resolveTelegramRole(null, settings, from, chat),
  liveJob: (id) => commandJobs.get(id), cancelJob: (id) => { const job = commandJobs.get(id); if (job?.type !== 'automation') throw new Error('任务已结束或不存在'); cancelCommandJob(job); },
  publicUrl: /^https?:\/\//i.test(process.env.PUBLIC_APP_URL || '') ? process.env.PUBLIC_APP_URL : '',
  cancelLegacy: (settings, chat, from) => telegramRuntime.pending.delete(telegramSessionKey(chat, from, settings))
});

function scheduleDnsGuardRetry(guardId) {
  if (dnsGuardRetryTimers.has(guardId)) return;
  const timer = setTimeout(() => {
    dnsGuardRetryTimers.delete(guardId);
    processReadyDnsGuards(orchestrationDeps).catch(() => {});
  }, 5000);
  timer.unref();
  dnsGuardRetryTimers.set(guardId, timer);
}
orchestrationDeps.allowProbeRegistration = (ip) => {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const current = probeRegistrationAttempts.get(key);
  if (!current || current.until <= now) {
    probeRegistrationAttempts.set(key, { count: 1, until: now + 10 * 60 * 1000 });
    return true;
  }
  if (current.count >= 12) return false;
  current.count += 1;
  return true;
};

const defaultState = {
  groups: [
    {
      id: 'group-default',
      name: '默认分组',
      note: '自动创建',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  ],
  servers: [],
  commands: [],
  proxies: [],
  automationTasks: [],
  automationRuns: [],
  telegram: {
    enabled: false,
    tokenEnc: null,
    userIds: [],
    allowGroups: true
  },
  ...orchestrationDefaults(),
  workspaces: {}
};

function loadRuntimeEnv() {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    if (process.env[key] !== undefined) {
      continue;
    }
    const value = rawValue.trim().replace(/^(['"])(.*)\1$/, '$2');
    process.env[key] = value;
  }
}

ensureStorage();
cleanupExpiredSessions();
const notesService = createNotesService({ dataDir: DATA_DIR, key: getAppSecretKey() });
webhookService = createWebhookService({
  db: getSqliteDb(), encrypt: encryptSecret, decrypt: decryptSecret,
  servers: () => (cachedState.servers || []).map(({ id, name, host }) => ({ id, name, host })),
  bots: () => cachedState.telegramBots || [],
  guards: () => (cachedState.dynamicGuards || []).map(({ id, webhookTaskId, enabled, flow, manualRequested, pendingChange, status, message }) => ({ id, webhookTaskId, enabled, flow, manualRequested, pendingChange, status, message })),
  requestGuard: (id) => dynamicGuardService.request(id, true),
  stopGuard: (id) => updateDynamicGuardState((draft) => {
    const guard = draft.dynamicGuards.find((item) => item.id === id);
    if (guard) { guard.enabled = false; guard.revision++; guard.manualRequested = false; guard.pendingChange = null; guard.cycle = null;
      const history = draft.dynamicGuardRuns?.find((run) => run.id === guard.flow?.id);
      if (history) Object.assign(history, { status: 'cancelled', finishedAt: new Date().toISOString(), message: 'Webhook 执行已停止' });
      guard.flow = null; guard.status = 'disabled'; guard.message = '已停止任务；已提交的 API 请求无法撤回'; }
  }, true),
  execute: async (config, signal, onOutput) => {
    const command = decryptSecret(config.commandEnc);
    const secrets = [decryptSecret(config.tokenEnc)];
    for (const match of command.matchAll(/(?:Bearer\s+|(?:token|secret|password|api[_-]?key)[=:]\s*["']?)([^\s"'&;]+)/gi)) secrets.push(match[1]);
    if (!config.serverId) return runLocalWebhook(command, config.timeout, { signal, secrets, onOutput });
    const { servers, proxies } = readState(['servers', 'proxies']);
    const target = servers.find((item) => item.id === config.serverId);
    if (!target) return { ok: false, status: 'failed', uncertain: false, error: '执行服务器已删除' };
    const proxy = proxies.find((item) => item.id === target.proxyId);
    const password = getStoredSecretValue(target); secrets.push(password);
    const proxyPassword = proxy ? getStoredSecretValue(proxy) : ''; secrets.push(proxyPassword);
    return runSshWebhook(command, config.timeout, { server: target, options: buildConnectOptions(target, password), signal, secrets, onOutput,
      proxySocket: proxy ? () => createProxySocket({ ...proxy, password: proxyPassword }, target.host, target.port) : null });
  },
  notify: async (task, run) => {
    if (!task?.botIds.length) return;
    const { telegramBots, servers } = readState(['telegramBots', 'servers']);
    const labels = { success: '✅ 执行成功', failed: '❌ 执行失败', timeout: '⏳ 执行超时', uncertain: '⚠️ 结果待确认', cancelled: '⏹ 已停止' };
    const elapsed = Math.max(0, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt || new Date(run.created).toISOString())) / 1000));
    const text = telegramNotice('⚡ Webhook 任务', [`📌 任务：${telegramNoticeValue(run.taskName)}`, labels[run.status] || run.status,
      `🖥 执行位置：${telegramNoticeValue(run.serverId ? servers.find((item) => item.id === run.serverId)?.name || '已删除服务器' : '面板本机')}`,
      `📨 来源：${{ panel: '手动执行', webhook: '外部调用', telegram: 'Telegram' }[run.source] || run.source}`, `⏱ 耗时：${elapsed} 秒`], `🕒 完成：${telegramNoticeTime(run.finishedAt)}`);
    for (const bot of telegramBots.filter((item) => task.botIds.includes(item.id) && item.enabled !== false && item.tokenEnc)) {
      const token = decryptSecret(bot.tokenEnc);
      await Promise.allSettled([...new Set(bot.userIds || [])].map((chatId) => sendTelegramNotice(token, chatId, text)));
    }
  },
  logError: (error) => console.error('Webhook:', error.message)
});

const epayService = createEpayService({ db: getSqliteDb(), encrypt: encryptSecret, decrypt: decryptSecret,
  bots: () => cachedState.telegramBots || [], send: renewalDeps.send });
const tgHostingService = createTgHostingService({ db: getSqliteDb(), key: getAppSecretKey(), restoreMarker: path.join(DATA_DIR, '.tg-hosting-restored.json') });
function cloudIpProtection(state) {
  const result = protectedIpAssets(state, orchestrationDeps);
  const connected = new Set([...terminalSessions.values()].filter(runtime => !runtime.closed).map(runtime => runtime.serverId));
  if (connected.size) {
    for (const item of cachedState.servers) if (connected.has(item.id)) result.addresses.add(item.host);
  }
  return result;
}

const cloudService = createCloudService({
  db: getSqliteDb(), readState: readCloudState, encrypt: encryptSecret, decrypt: decryptSecret,
  getProxy: id => cachedState?.proxies.find(proxy => proxy.id === id),
  connectProxy: (proxy, host, port, timeout) => createProxySocket({ ...proxy, password: getStoredSecretValue(proxy) }, host, port, timeout),
  readTarget: id => cachedState.probeTargets.find(target => target.id === id),
  readTargets: () => cachedState?.probeTargets,
  currentProtection: cloudIpProtection,
  publicIp: address => !isForbiddenProbeIp(address, false),
  suspendPoolAddresses: (addresses, instanceId) => {
    const selected = new Set(addresses.map(canonicalCloudIp).filter(Boolean));
    const shouldSuspend = asset => asset.enabled !== false && selected.has(canonicalCloudIp(asset.address))
      && (!asset.cloudInstanceId || asset.cloudInstanceId === instanceId);
    if (!selected.size || !cachedState.ipAssets.some(shouldSuspend)) return;
    updateState(draft => {
      for (const asset of draft.ipAssets) {
        if (shouldSuspend(asset)) {
          Object.assign(asset, { enabled: false, health: 'unhealthy', cloudSuspendedBy: instanceId, updatedAt: new Date().toISOString() });
        }
      }
      return draft;
    });
  },
  retirePoolAddress: vm => {
    if (!cachedState.ipAssets.some(asset => asset.id === vm.assetId)) return;
    updateState(draft => {
      retireCloudPoolAddress(draft, vm, cloudIpProtection(draft));
      return draft;
    });
  },
  retirePoolAddresses: (instances, options = { detach: true }) => {
    updateState(draft => {
      retireCloudPoolAddresses(draft, instances, cloudIpProtection(draft), Date.now(), options);
      return draft;
    });
  },
  registerSsh: ({ name, host, username, password }) => {
    const matches = item => canonicalCloudIp(item.host) === host && item.username === username && item.port === 22;
    const existing = cachedState.servers.find(matches);
    if (existing) return { server: sanitizeServerForClient(existing) };
    const item = prepareServerForStorage({ name, host, username, password, port: 22 });
    updateState(draft => { draft.servers.push(item); return draft; });
    return { server: sanitizeServerForClient(item) };
  },
  publish: (poolId, address, vm) => {
    let assetId;
    updateState(draft => {
      const pool = draft.ipPools.find(item => item.id === poolId && item.enabled !== false);
      if (!pool?.probeIds?.length) throw new Error('备用池或探针已变更');
      let asset = draft.ipAssets.find(item => canonicalCloudIp(item.address) === address);
      if (asset?.cloudInstanceId && asset.cloudInstanceId !== vm.id || asset?.cloudSuspendedBy && asset.cloudSuspendedBy !== vm.id) {
        throw new Error('对应 IP 资产已关联其他实例');
      }
      if (asset?.enabled === false && asset.cloudSuspendedBy !== vm.id) throw new Error('对应 IP 资产已经停用');
      if (!pool.assetIds.includes(asset?.id) && pool.assetIds.length >= 5000) throw new Error('备用池已满');
      if (!asset) {
        const result = importIpAssets(draft, [address], { region: vm.region, health: 'healthy', note: '自动补机 ' + vm.name }, 'cloud-replenishment');
        asset = draft.ipAssets.find(item => item.id === result.assetIds[0]);
      }
      assetId = asset.id;
      delete asset.cloudSuspendedBy;
      Object.assign(asset, { enabled: true, health: 'healthy', cloudInstanceId: vm.id, updatedAt: new Date().toISOString() });
      pool.assetIds = [...new Set([...pool.assetIds, asset.id])];
      pool.updatedAt = asset.updatedAt;
      return draft;
    });
    try { orchestrationDeps.onIpAvailabilityChanged({ poolIds: [poolId] }); }
    catch { console.error('自动补机备用池通知失败'); }
    return assetId;
  },
  initialize: async (taskId, vm, address) => {
    const state = readState(['automationTasks', 'proxies']);
    const task = state.automationTasks.find(item => item.id === taskId && item.enabled !== false);
    if (!task) throw new Error('初始化任务不存在或已停用');
    const target = vm.privateKeyEnc ? { ...task, username: vm.spec.username, privateKeyEnc: vm.privateKeyEnc }
      : vm.passwordEnc ? { ...task, username: vm.spec.username, passwordEnc: vm.passwordEnc } : task;
    const job = startAutomationTaskWithContext(target, [address], state, undefined, {
      CLOUD_INSTANCE: vm.name, CLOUD_IP: address, CLOUD_REGION: vm.region, CLOUD_PROVIDER: vm.provider
    });
    await waitForAutomationJob(job.id);
  },
  notify: async event => {
    const { telegramBots, ipPools } = readState(['telegramBots', 'ipPools']);
    const detail = [event.ruleName, event.accountName, event.region, event.name].filter(Boolean).join(' · ');
    const pool = ipPools.find(item => item.id === event.poolId);
    const message = telegramNotice('☁️ 自动补机', [detail, event.message, pool ? '备用池 · ' + pool.name : '', event.addresses.join('、')]);
    const recipients = telegramBots.filter(bot => event.botIds.includes(bot.id) && bot.enabled !== false && bot.tokenEnc)
      .flatMap(bot => [...new Set(bot.userIds || [])].map(chatId => [bot, chatId]));
    if (!recipients.length) throw new Error('通知没有可用的接收人');
    const results = await Promise.allSettled(recipients.map(([bot, chatId]) =>
      sendTelegramNotice(decryptSecret(bot.tokenEnc), chatId, message, null, { signal: AbortSignal.timeout(10000) })));
    if (results.some(item => item.status === 'rejected' || item.value?.ok === false)) throw new Error('通知发送失败');
  },
  log: message => console.error(message)
});

app.use(express.json({ limit: '2mb' }));
app.use((req, res, next) => {
  // This authenticated endpoint verifies browser Fetch Metadata and Origin itself;
  // upstream Host rewriting must not reject it before that check can run.
  if (req.method === 'POST' && req.path === '/api/auth/ws-ticket') { next(); return; }
  const origin = String(req.headers.origin || '');
  if (origin) {
    try {
      const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const allowedOrigins = new Set(String(process.env.ALLOWED_ORIGINS || '').split(',').map((item) => item.trim()).filter(Boolean));
      const originUrl = new URL(origin);
      const localDevOrigin = process.env.NODE_ENV !== 'production' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(originUrl.hostname) &&
        originUrl.port === DEV_SERVER_PORT;
      if (originUrl.host !== expectedHost && !allowedOrigins.has(origin) && !localDevOrigin) {
        res.status(403).json({ error: '请求来源校验失败' });
        return;
      }
    } catch (_error) {
      res.status(403).json({ error: '请求来源校验失败' });
      return;
    }
  }
  next();
});
app.use(cors());
registerWebhookRoutes(app, webhookService, { publicOnly: true });
registerPoolPublicRoutes(app, orchestrationDeps);
registerProbePublicRoutes(app, {
  ...orchestrationDeps,
  cloudProbeTargets: cloudService.targets,
  onCloudProbeReports: cloudService.reports,
  onCloudTargetFailures: cloudService.observeTargetFailures,
  logCloudTargetFailure: () => console.error('自动补机同步检查目标结果失败'),
  onIncidentCreated: (incidentId) => runIncidentWorkflow(incidentId, orchestrationDeps),
  onProbeReport: (state) => retryWaitingIpIncidents(orchestrationDeps, null, state),
  onDnsGuardReport: (state) => processReadyDnsGuards(orchestrationDeps, state).catch(() => {}),
  onDynamicGuardReport: () => dynamicGuardService.tick()
});
app.use('/api', authGuard);

async function verifyPrivatePassword(req, scope = 'authenticator') {
  enforceAuthRateLimit(req, scope);
  const auth = readAuth();
  const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
  const hash = password.length <= 1024 && auth.configured
    ? await new Promise((resolve, reject) => crypto.scrypt(password, auth.salt, 64, (error, key) => error ? reject(error) : resolve(key))) : null;
  const expected = Buffer.from(auth.hash || '', 'hex');
  const valid = hash && hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
  hash?.fill(0);
  if (!valid) {
    registerAuthFailure(req, scope);
    const error = new Error('密码错误'); error.statusCode = 403; throw error;
  }
  const currentAuth = readAuth();
  if (getSessionFromRequest(req) !== req.auth || req.auth.username !== currentAuth.username || auth.hash !== currentAuth.hash) {
    const error = new Error('登录已失效，请重新登录'); error.statusCode = 401; throw error;
  }
  clearAuthRateLimit(req, scope);
}
registerAuthenticatorRoutes(app, createAuthenticatorStore(getSqliteDb(), encryptSecret, decryptSecret), verifyPrivatePassword, { sessionValid: req => getSessionFromRequest(req) === req.auth });
const tgHostingRoutes = registerTgHostingRoutes(app, tgHostingService, req => verifyPrivatePassword(req, 'tg-hosting'), { sessionValid: req => getSessionFromRequest(req) === req.auth });

app.get('/api/auth/status', (req, res) => {
  if (!notesService.ready()) {
    const failed = notesService.failed();
    res.status(503).json({ error: failed ? '笔记安全存储校验失败，请检查服务日志' : '笔记安全存储正在初始化，请稍后重试', code: failed ? 'STORAGE_FAILED' : 'STORAGE_INITIALIZING' }); return;
  }
  const auth = readAuth();
  const session = getSessionFromRequest(req);
  res.json({
    configured: auth.configured,
    authenticated: Boolean(session),
    username: session?.username || ''
  });
});

app.post('/api/auth/ws-ticket', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ ticket: webSocketTickets.issue(req, req.auth, req.body?.path, webSocketOriginOptions) });
});

app.post('/api/auth/setup', (req, res) => {
  enforceAuthRateLimit(req, 'setup');
  const current = readAuth();
  if (current.configured) {
    res.status(400).json({ error: '管理员账户已初始化' });
    return;
  }

  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '').trim();
  if (!username) {
    res.status(400).json({ error: '请输入用户名' });
    return;
  }
  if (password.length < 4) {
    res.status(400).json({ error: '密码至少 4 位' });
    return;
  }

  const auth = createAuthRecord(username, password);
  writeAuth(auth);
  const session = createSession(username, deriveEncryptionKey(password, auth.salt));
  setSessionCookie(req, res, session.token);
  clearAuthRateLimit(req, 'setup');
  res.json({
    ok: true,
    configured: true,
    authenticated: true,
    username
  });
});

app.post('/api/auth/login', (req, res) => {
  enforceAuthRateLimit(req, 'login');
  const auth = readAuth();
  if (!auth.configured) {
    res.status(400).json({ error: '管理员账户尚未初始化' });
    return;
  }

  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '').trim();
  if (username !== auth.username || !verifyPassword(password, auth.salt, auth.hash)) {
    registerAuthFailure(req, 'login');
    res.status(401).json({ error: '账号或密码错误' });
    return;
  }

  const session = createSession(username, deriveEncryptionKey(password, auth.salt));
  setSessionCookie(req, res, session.token);
  clearAuthRateLimit(req, 'login');
  res.json({
    ok: true,
    configured: true,
    authenticated: true,
    username
  });
});

app.post('/api/auth/logout', (req, res) => {
  const token = getCookie(req.headers.cookie || '', 'nurossh_session');
  if (token) {
    sessionSockets.revoke(token);
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.post('/api/auth/account', (req, res) => {
  enforceAuthRateLimit(req, 'account');
  const auth = readAuth();
  const currentPassword = String(req.body.currentPassword || '').trim();
  const nextUsername = String(req.body.username || '').trim() || auth.username;
  const nextPassword = String(req.body.newPassword || '').trim();
  const finalPassword = nextPassword || currentPassword;

  if (!verifyPassword(currentPassword, auth.salt, auth.hash)) {
    registerAuthFailure(req, 'account');
    res.status(401).json({ error: '当前密码错误' });
    return;
  }

  if (nextPassword && nextPassword.length < 4) {
    res.status(400).json({ error: '新密码至少 4 位' });
    return;
  }

  const nextAuth = createAuthRecord(nextUsername, finalPassword);
  const state = readState();
  if (
    auth.username !== nextUsername &&
    state.workspaces &&
    typeof state.workspaces === 'object' &&
    state.workspaces[auth.username] &&
    !state.workspaces[nextUsername]
  ) {
    state.workspaces[nextUsername] = state.workspaces[auth.username];
    delete state.workspaces[auth.username];
    writeState(state);
  }
  writeAuth(nextAuth);
  sessionSockets.revokeAll();

  const session = createSession(nextUsername, deriveEncryptionKey(finalPassword, nextAuth.salt));
  setSessionCookie(req, res, session.token);
  clearAuthRateLimit(req, 'account');

  res.json({
    ok: true,
    configured: true,
    authenticated: true,
    username: nextUsername
  });
});

app.get('/api/state', (req, res) => {
  const view = req.query.view;
  if (view === 'servers') {
    const { groups, servers, proxies } = readState(['groups', 'servers', 'proxies']);
    return res.json({ groups, servers: servers.map(sanitizeServerForClient), proxies: proxies.map(sanitizeProxyForClient) });
  }
  if (view === 'commands') return res.json(readState(['commands']));
  if (view === 'automation') {
    const { automationTasks } = readState(['automationTasks']);
    return res.json({ automationTasks: automationTasks.map(sanitizeAutomationTaskForClient) });
  }
  if (view === 'proxies') {
    const { proxies } = readState(['proxies']);
    return res.json({ proxies: proxies.map(sanitizeProxyForClient) });
  }
  res.json(sanitizeStateForClient(readState(), req.auth));
});

app.get('/api/history/:scope', (req, res) => {
  const { scope } = req.params;
  if (!HISTORY_KEYS.includes(scope)) return res.status(400).json({ error: '未知历史记录类别' });
  const state = readState([scope]);
  const records = ['automationRuns', 'dynamicGuardRuns'].includes(scope) ? state[scope] || [] : sanitizeOrchestrationState(state)[scope];
  const pageSize = 50;
  const pages = Math.max(1, Math.ceil(records.length / pageSize));
  const requestedPage = Number(req.query.page);
  const page = Math.min(pages, Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1);
  res.json({ records: records.slice((page - 1) * pageSize, page * pageSize), total: records.length, page, pages });
});

app.delete('/api/history', (req, res) => {
  if (req.body?.confirm !== 'clear-history') return res.status(400).json({ error: '请确认清空历史记录' });
  const scope = req.body.scope === undefined ? 'all' : req.body.scope;
  if (scope !== 'all' && !HISTORY_KEYS.includes(scope)) return res.status(400).json({ error: '未知历史记录类别' });
  const activeJobIds = new Set([...commandJobs.values()].filter((job) => job.status !== 'done').map((job) => job.id));
  let result;
  const state = updateState((draft) => {
    result = pruneHistory(draft, { all: true, scope, activeJobIds });
    return draft;
  });
  res.json({ ok: true, ...result, retentionDays: HISTORY_RETENTION_DAYS, state: sanitizeStateForClient(state, req.auth) });
});

registerOrchestrationRoutes(app, orchestrationDeps);
registerCloudRoutes(app, cloudService, {
  verifyPassword: req => verifyPrivatePassword(req, 'cloud-instance-password'),
  sessionValid: req => getSessionFromRequest(req) === req.auth
});
registerConfigBulkDeleteRoutes(app, { updateState, jobs: () => commandJobs.values(), webhookTasks: () => webhookService.store.taskSummaries(),
  webhookRuns: () => webhookService.store.activeSummaries(), sanitizeState: sanitizeStateForClient, onTelegramChanged: restartTelegramPolling });
registerDynamicGuardRoutes(app, { ...orchestrationDeps, updateDynamicGuardState, readDynamicGuardHistory, readDynamicGuardStatus, webhookTasks: () => webhookService.choices(), webhookActive: (id) => webhookService.store.active(id) }, dynamicGuardService);
registerWebhookRoutes(app, webhookService);
registerEpayRoutes(app, epayService);
registerRenewalRoutes(app, renewalDeps, renewalService);
registerNotesRoutes(app, notesService, { dataDir: DATA_DIR });

app.post('/api/workspace', (req, res) => {
  const workspaceInput = normalizeWorkspaceInput(req.body);
  // Running output already lives in commandJobs. Never round-trip it through
  // the large application state on each poll.
  workspaceInput.executionResults = workspaceResultPreviews(workspaceInput.executionResults);
  const state = updateState((draft) => {
    if (!draft.workspaces || typeof draft.workspaces !== 'object') {
      draft.workspaces = {};
    }
    draft.workspaces[req.auth.username] = {
      ...workspaceInput,
      updatedAt: new Date().toISOString()
    };
    return draft;
  });
  res.json({
    ok: true,
    updatedAt: state.workspaces[req.auth.username].updatedAt
  });
});

app.post('/api/groups', (req, res) => {
  const group = normalizeGroup(req.body);
  const state = updateState((draft) => {
    ensureUniqueGroupName(draft, group.name);
    draft.groups.push(group);
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth), item: group });
});

app.put('/api/groups/:id', (req, res) => {
  const state = updateState((draft) => {
    const item = draft.groups.find((group) => group.id === req.params.id);
    if (!item) {
      throw new Error('未找到分组');
    }

    const nextName = String(req.body.name || '').trim() || item.name;
    ensureUniqueGroupName(draft, nextName, item.id);
    item.name = nextName;
    item.note = String(req.body.note || '').trim();
    item.updatedAt = new Date().toISOString();
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

registerServerExportRoutes(app, { readState, passwordFor: getStoredSecretValue });

app.delete('/api/groups/:id/servers', (req, res) => {
  const { confirm, serverIds } = req.body || {};
  if (confirm !== 'clear-group-servers' || !Array.isArray(serverIds) || !serverIds.length ||
      serverIds.some((id) => typeof id !== 'string' || !id.trim())) {
    return res.status(400).json({ error: '请确认要清空的服务器' });
  }
  const targetIds = new Set(serverIds);
  let deletedCount = 0;
  const state = updateState((draft) => {
    if (!draft.groups.some((group) => group.id === req.params.id)) {
      throw new Error('未找到分组');
    }
    // Restrict deletion to the confirmed IDs that still belong to this group.
    // Servers added or moved after confirmation must not be deleted accidentally.
    draft.servers = draft.servers.filter((item) => {
      if (item.groupId !== req.params.id || !targetIds.has(item.id)) return true;
      deletedCount += 1;
      return false;
    });
    return draft;
  });
  res.json({ ok: true, deletedCount, state: sanitizeStateForClient(state, req.auth) });
});

app.delete('/api/groups/:id', (req, res) => {
  const state = updateState((draft) => {
    if (req.params.id === 'group-default') {
      throw new Error('默认分组不能删除');
    }

    draft.groups = draft.groups.filter((group) => group.id !== req.params.id);
    draft.servers = draft.servers.filter((serverItem) => serverItem.groupId !== req.params.id);
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/servers', (req, res) => {
  const state = updateState((draft) => {
    const serverItem = prepareServerForStorage(req.body, null, req.auth);
    ensureGroupExists(draft, serverItem.groupId);
    ensureProxyExists(draft, serverItem.proxyId);
    draft.servers.push(serverItem);
    req.createdItem = serverItem;
    return draft;
  });
  res.json({
    ok: true,
    state: sanitizeStateForClient(state, req.auth),
    item: sanitizeServerForClient(req.createdItem)
  });
});

app.put('/api/servers/:id', (req, res) => {
  const state = updateState((draft) => {
    const item = draft.servers.find((serverItem) => serverItem.id === req.params.id);
    if (!item) {
      throw new Error('未找到服务器');
    }

    const next = prepareServerForStorage(req.body, item, req.auth);
    ensureGroupExists(draft, next.groupId);
    ensureProxyExists(draft, next.proxyId);
    Object.assign(item, next, {
      id: item.id,
      createdAt: item.createdAt,
      updatedAt: new Date().toISOString()
    });
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.get('/api/servers/:id/password', (req, res) => {
  const state = readState();
  const item = state.servers.find((serverItem) => serverItem.id === req.params.id);
  if (!item) {
    res.status(404).json({ error: '未找到服务器配置' });
    return;
  }
  try {
    const password = getStoredSecretValue(item, req.auth.encryptionKey);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, password: password || '' });
  } catch (error) {
    res.status(400).json({ error: error.message || '密码无法解密，请重新保存密码' });
  }
});

app.get('/api/automation-tasks/:id/password', (req, res) => {
  const state = readState();
  const item = state.automationTasks.find((task) => task.id === req.params.id);
  if (!item) {
    res.status(404).json({ error: '未找到自动化任务' });
    return;
  }
  try {
    const password = getStoredSecretValue(item, req.auth.encryptionKey);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, password: password || '' });
  } catch (error) {
    res.status(400).json({ error: error.message || '密码无法解密，请重新保存密码' });
  }
});

app.delete('/api/terminal-sessions/:id', (req, res) => {
  const runtime = terminalSessions.get(sanitizeTerminalRuntimeId(req.params.id));
  if (runtime) {
    closeTerminalRuntime(runtime, true);
  }
  res.json({ ok: true });
});

app.delete('/api/servers/:id', (req, res) => {
  const state = updateState((draft) => {
    draft.servers = draft.servers.filter((serverItem) => serverItem.id !== req.params.id);
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/commands', (req, res) => {
  const item = normalizeCommand(req.body);
  const state = updateState((draft) => {
    draft.commands.push(item);
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth), item });
});

app.put('/api/commands/:id', (req, res) => {
  const state = updateState((draft) => {
    const item = draft.commands.find((commandItem) => commandItem.id === req.params.id);
    if (!item) {
      throw new Error('未找到命令');
    }

    item.name = String(req.body.name || '').trim() || item.name;
    item.command = String(req.body.command || '').trim() || item.command;
    item.updatedAt = new Date().toISOString();
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.delete('/api/commands/:id', (req, res) => {
  const state = updateState((draft) => {
    draft.commands = draft.commands.filter((commandItem) => commandItem.id !== req.params.id);
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/automation-tasks', (req, res) => {
  const state = updateState((draft) => {
    const item = normalizeAutomationTask(req.body);
    const password = String(req.body.password || '').trim();
    if (password) item.passwordEnc = encryptSecret(password);
    draft.automationTasks.push(item);
    req.createdAutomationTask = item;
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth), item: sanitizeAutomationTaskForClient(req.createdAutomationTask) });
});

app.put('/api/automation-tasks/:id', (req, res) => {
  const state = updateState((draft) => {
    const item = draft.automationTasks.find((task) => task.id === req.params.id);
    if (!item) throw new Error('未找到自动化任务');
    const next = normalizeAutomationTask(req.body, item);
    const password = String(req.body.password || '').trim();
    next.passwordEnc = password ? encryptSecret(password) : item.passwordEnc;
    Object.assign(item, next, { id: item.id, createdAt: item.createdAt });
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.delete('/api/automation-tasks/:id', (req, res) => {
  const state = updateState((draft) => {
    draft.automationTasks = draft.automationTasks.filter((task) => task.id !== req.params.id);
    for (const bot of draft.telegramBots || []) {
      bot.automationTaskIds = (bot.automationTaskIds || []).filter((id) => id !== req.params.id);
    }
    return draft;
  });
  restartTelegramPolling();
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/automation-tasks/:id/execute', (req, res) => {
  const state = readState();
  const task = state.automationTasks.find((item) => item.id === req.params.id);
  if (!task) { res.status(404).json({ error: '自动化任务不存在' }); return; }
  const hosts = [...new Set(String(req.body.hosts || '').split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean))].slice(0, 5000);
  if (!hosts.length) { res.status(400).json({ error: '请输入至少一个 IP 或主机地址' }); return; }
  const password = getStoredSecretValue(task, req.auth.encryptionKey);
  if (!password) { res.status(400).json({ error: '请先为自动化任务设置 SSH 密码' }); return; }
  const commandSteps = task.steps.filter((step) => step.type === 'command' && step.value.trim());
  const command = commandSteps.map((step) => step.value.trim()).join('\n');
  if (!command) { res.status(400).json({ error: '请至少配置一个命令步骤' }); return; }
  const job = startAutomationTask(task, hosts, state, req.auth.encryptionKey);
  res.json({ ok: true, jobId: job.id, taskId: task.id, results: job.results });
});

app.post('/api/automation-jobs/:id/cancel', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job || job.type !== 'automation') { res.status(404).json({ error: '自动化任务不存在或已过期' }); return; }
  cancelCommandJob(job);
  res.json({ ok: true, results: job.results });
});

app.post('/api/automation-jobs/:id/pause', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job || job.type !== 'automation') { res.status(404).json({ error: '自动化任务不存在或已过期' }); return; }
  job.paused = true;
  res.json({ ok: true, status: 'paused' });
});

app.post('/api/automation-jobs/:id/resume', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job || job.type !== 'automation') { res.status(404).json({ error: '自动化任务不存在或已过期' }); return; }
  job.paused = false;
  res.json({ ok: true, status: 'running' });
});

app.post('/api/automation-jobs/:id/retry-failed', (req, res) => {
  const previous = commandJobs.get(req.params.id);
  if (!previous || previous.type !== 'automation') { res.status(404).json({ error: '自动化任务不存在或已过期' }); return; }
  const hosts = previous.results.filter((item) => item.status === 'error').map((item) => item.host);
  if (!hosts.length) { res.status(400).json({ error: '没有失败主机' }); return; }
  const state = readState();
  const task = state.automationTasks.find((item) => item.id === previous.taskId);
  if (!task) { res.status(404).json({ error: '自动化配置不存在' }); return; }
  const retryAttemptsByHost = Object.fromEntries(previous.results
    .filter((item) => hosts.includes(item.host))
    .map((item) => [item.host, Number(item.retryAttempt) || 0]));
  const job = startAutomationTask(task, hosts, state, req.auth.encryptionKey, { retryAttemptsByHost });
  res.json({ ok: true, jobId: job.id, results: job.results });
});

app.post('/api/proxies', (req, res) => {
  const state = updateState((draft) => {
    const item = prepareProxyForStorage(req.body, null, req.auth);
    draft.proxies.push(item);
    req.createdProxy = item;
    return draft;
  });
  res.json({
    ok: true,
    state: sanitizeStateForClient(state, req.auth),
    item: sanitizeProxyForClient(req.createdProxy)
  });
});

app.put('/api/proxies/:id', (req, res) => {
  const state = updateState((draft) => {
    const item = draft.proxies.find((proxyItem) => proxyItem.id === req.params.id);
    if (!item) {
      throw new Error('未找到代理');
    }

    const next = prepareProxyForStorage(req.body, item, req.auth);
    Object.assign(item, next, {
      id: item.id,
      createdAt: item.createdAt,
      updatedAt: new Date().toISOString()
    });
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.delete('/api/proxies/:id', (req, res) => {
  const state = updateState((draft) => {
    draft.proxies = draft.proxies.filter((proxyItem) => proxyItem.id !== req.params.id);
    draft.servers = draft.servers.map((serverItem) =>
      serverItem.proxyId === req.params.id
        ? { ...serverItem, proxyId: '', updatedAt: new Date().toISOString() }
        : serverItem
    );
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/proxies/:id/assign', (req, res) => {
  const serverIds = Array.isArray(req.body.serverIds) ? req.body.serverIds : [];
  const state = updateState((draft) => {
    ensureProxyExists(draft, req.params.id);
    draft.servers = draft.servers.map((serverItem) =>
      serverIds.includes(serverItem.id)
        ? { ...serverItem, proxyId: req.params.id, updatedAt: new Date().toISOString() }
        : serverItem
    );
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/proxies/:id/unassign', (req, res) => {
  const serverIds = Array.isArray(req.body.serverIds) ? req.body.serverIds : [];
  const clearAll = Boolean(req.body.clearAll);
  const state = updateState((draft) => {
    draft.servers = draft.servers.map((serverItem) => {
      const shouldClear = clearAll
        ? serverItem.proxyId === req.params.id
        : serverItem.proxyId === req.params.id && serverIds.includes(serverItem.id);
      return shouldClear
        ? { ...serverItem, proxyId: '', updatedAt: new Date().toISOString() }
        : serverItem;
    });
    return draft;
  });
  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/import/preview', (req, res) => {
  const state = readState();
  const rows = parseImportText(String(req.body.text || ''));
  const preview = rows.map((item) => {
    const duplicate = findDuplicateServer(state.servers, item);
    return {
      ...item,
      duplicateId: duplicate?.id || '',
      duplicateName: duplicate?.name || '',
      duplicate: Boolean(duplicate)
    };
  });
  res.json({
    ok: true,
    total: preview.length,
    duplicateCount: preview.filter((item) => item.duplicate).length,
    items: preview
  });
});

app.post('/api/import/apply', (req, res) => {
  const items = Array.isArray(req.body.items) ? req.body.items : [];
  const overwriteDuplicates = Boolean(req.body.overwriteDuplicates);

  const state = updateState((draft) => {
    for (const rawItem of items) {
      const item = prepareServerForStorage(rawItem, null, req.auth);
      const groupId = ensureGroupByNameOrId(draft, rawItem.groupName, item.groupId);
      item.groupId = groupId;
      ensureProxyExists(draft, item.proxyId);

      const duplicate = findDuplicateServer(draft.servers, item);
      if (duplicate) {
        if (!overwriteDuplicates) {
          continue;
        }
        Object.assign(
          duplicate,
          item,
          {
            id: duplicate.id,
            createdAt: duplicate.createdAt,
            updatedAt: new Date().toISOString()
          }
        );
      } else {
        draft.servers.push(item);
      }
    }

    return draft;
  });

  res.json({ ok: true, state: sanitizeStateForClient(state, req.auth) });
});

app.post('/api/commands/execute', async (req, res) => {
  const state = readState();
  const serverIds = Array.isArray(req.body.serverIds) ? req.body.serverIds : [];
  const commandText = String(req.body.commandText || '').trim();
  const commandId = String(req.body.commandId || '').trim();
  const interactiveKeywords = Array.isArray(req.body.interactiveKeywords)
    ? req.body.interactiveKeywords.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const commandItem = state.commands.find((item) => item.id === commandId);
  const finalCommand = commandText || commandItem?.command || '';

  if (!finalCommand) {
    res.status(400).json({ error: '命令不能为空' });
    return;
  }

  const selectedServers = state.servers.filter((item) => serverIds.includes(item.id));
  const job = createCommandJob(selectedServers, finalCommand, interactiveKeywords);
  job.serverById = new Map(selectedServers.map((item) => [item.id, item]));
  commandJobs.set(job.id, job);
  runInteractiveCommandJob(job, state.proxies, req.auth.encryptionKey);

  res.json({
    ok: true,
    jobId: job.id,
    command: finalCommand,
    interactiveKeywords: job.interactiveKeywords,
    results: job.results
  });
});

app.get('/api/commands/jobs/:id', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job) {
    res.status(404).json({ error: '执行任务不存在或已过期' });
    return;
  }

  for (const resultItem of job.results) {
    if (resultItem.status === 'done' || resultItem.status === 'error') {
      continue;
    }
    const runtime = job.sessions.get(resultItem.serverId) || null;
    tryFinalizeCommandResult(job, runtime, resultItem);
  }

  res.json({
    ok: true,
    jobId: job.id,
    command: job.command,
    interactiveKeywords: job.interactiveKeywords,
    status: job.status,
    ...(['summary', 'delta'].includes(req.query.view)
      ? commandJobDelta(job, req.query.since, req.query.view === 'delta') : { results: job.results }),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt
  });
});

app.get('/api/commands/jobs/:id/results/:serverId', (req, res) => {
  const job = commandJobs.get(req.params.id);
  const result = job?.results.find((item) => item.serverId === req.params.serverId);
  if (!result) return res.status(404).json({ error: '执行结果不存在或已过期' });
  res.json({ result });
});

app.post('/api/commands/jobs/:id/input', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job) {
    res.status(404).json({ error: '任务不存在或已过期' });
    return;
  }

  if (Array.isArray(req.body.inputs)) {
    const inputs = req.body.inputs;
    const resultByServerId = new Map(job.results.map((item) => [item.serverId, item]));
    const awaitingResults = job.results.filter(
      (item) => item.status === 'awaiting_input' || item.awaitingInput
    );
    const awaitingServerIds = awaitingResults.map((item) => item.serverId);

    if (!hasExactPerServerInputs(inputs, awaitingServerIds)) {
      res.status(400).json({ error: '输入行数与服务器数量不一致' });
      return;
    }

    const targets = inputs.map((item) => ({
      runtime: job.sessions.get(item.serverId),
      resultItem: resultByServerId.get(item.serverId),
      data: normalizeCommandInput(item.data)
    }));
    if (targets.some(({ runtime, resultItem }) => !runtime || !resultItem || !runtime.shellStream || runtime.closed)) {
      res.status(400).json({ error: '当前没有可写入输入的执行会话' });
      return;
    }

    for (const target of targets) {
      writeCommandSessionInput(job, target.runtime, target.resultItem, target.data);
    }
    res.json({ ok: true, sent: targets.length });
    return;
  }

  const requestedServerIds = Array.isArray(req.body.serverIds)
    ? req.body.serverIds.filter((item) => typeof item === 'string')
    : [];
  const payload = typeof req.body.data === 'string' ? req.body.data : '';
  const raw = Boolean(req.body.raw);
  const resultByServerId = new Map(job.results.map((item) => [item.serverId, item]));
  const targetServerIds = [...new Set(requestedServerIds.length ? requestedServerIds : job.results.map((item) => item.serverId))]
    .filter((serverId) => {
      const resultItem = resultByServerId.get(serverId);
      return resultItem && (resultItem.status === 'running' || resultItem.status === 'awaiting_input');
    });

  if (!targetServerIds.length) {
    res.status(400).json({ error: '当前没有可写入输入的执行会话' });
    return;
  }

  const normalizedInput = raw ? payload : normalizeCommandInput(payload);
  const sentServerIds = [];

  for (const serverId of targetServerIds) {
    const runtime = job.sessions.get(serverId);
    const resultItem = resultByServerId.get(serverId);
    if (!runtime || !resultItem || !runtime.shellStream || runtime.closed) {
      continue;
    }
    writeCommandSessionInput(job, runtime, resultItem, normalizedInput);
    sentServerIds.push(serverId);
  }

  res.json({ ok: true, sent: sentServerIds.length, serverIds: sentServerIds });
});

app.post('/api/commands/jobs/:id/cancel', (req, res) => {
  const job = commandJobs.get(req.params.id);
  if (!job) {
    res.json({ ok: true, cancelled: false });
    return;
  }
  cancelCommandJob(job);
  commandJobs.delete(job.id);
  res.json({ ok: true, cancelled: true });
});

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get(/^(?!\/api|\/ws).*/, (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) {
      next();
      return;
    }
    res.sendFile(path.join(DIST_DIR, 'index.html'));
  });
}

app.use((error, _req, res, _next) => {
  res.status(error.statusCode || 400).json({ error: error.message || '请求失败' });
});

server.on('upgrade', createWebSocketUpgradeHandler({
  wss, getSession: getSessionFromRequest, sessionSockets, tickets: webSocketTickets,
  originOptions: webSocketOriginOptions
}));

wss.on('connection', (ws, req) => {
  attachWebSocketHeartbeat(ws);

  const url = new URL(req.url || '', 'http://localhost');
  if (url.pathname === '/ws/tg-hosting') {
    req.auth = getSessionFromRequest(req);
    tgHostingRoutes.connect(ws, req, sessionSockets);
    return;
  }
  if (url.pathname === '/ws/command-job') {
    handleCommandJobConnection(ws, req);
    return;
  }
  handleTerminalConnection(ws, req, url);
  return;
  const serverId = url.searchParams.get('serverId') || '';
  const state = readState();
  const session = getSessionFromRequest(req);
  const serverItem = state.servers.find((item) => item.id === serverId);

  if (!serverItem) {
    ws.send(JSON.stringify({ type: 'error', message: '未找到服务器配置' }));
    ws.close();
    return;
  }

  const proxy = state.proxies.find((item) => item.id === serverItem.proxyId) || null;
  let serverPassword = '';
  let proxyPassword = '';
  try {
    serverPassword = getStoredSecretValue(serverItem, session.encryptionKey);
    proxyPassword = proxy ? getStoredSecretValue(proxy, session.encryptionKey) : '';
  } catch (error) {
    ws.send(JSON.stringify({ type: 'error', message: error.message || '密码无法解密，请重新保存密码' }));
    ws.close();
    return;
  }
  const ssh = new SSHClient();
  let shellStream = null;

  const closeAll = () => {
    if (shellStream) {
      shellStream.end();
      shellStream = null;
    }
    ssh.end();
    if (ws.readyState === ws.OPEN) {
      ws.close();
    }
  };

  ws.on('message', (raw) => {
    if (!shellStream) {
      return;
    }

    try {
      const message = JSON.parse(String(raw));
      if (message.type === 'input') {
        shellStream.write(message.data);
      }
      if (message.type === 'resize' && Number.isFinite(message.cols) && Number.isFinite(message.rows)) {
        shellStream.setWindow(message.rows, message.cols, 0, 0);
      }
    } catch (_error) {
      shellStream.write(String(raw));
    }
  });

  ws.on('close', () => {
    closeAll();
  });

  ws.on('error', () => {
    closeAll();
  });

  const connectOptions = buildConnectOptions(serverItem, serverPassword);
  if (proxy) {
    createProxySocket({ ...proxy, password: proxyPassword }, serverItem.host, serverItem.port)
      .then((socket) => {
        ssh.connect({ ...connectOptions, sock: socket });
      })
      .catch((error) => {
        ws.send(JSON.stringify({ type: 'error', message: `代理连接失败: ${error.message}` }));
        ws.close();
      });
  } else {
    ssh.connect(connectOptions);
  }

  ssh.on('ready', () => {
    ws.send(JSON.stringify({ type: 'ready' }));
    ssh.shell(
      {
        cols: 120,
        rows: 36,
        term: 'xterm-256color'
      },
      (error, stream) => {
        if (error) {
          ws.send(JSON.stringify({ type: 'error', message: error.message || '终端打开失败' }));
          ws.close();
          return;
        }

        shellStream = stream;
        stream.on('data', (chunk) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'output', data: chunk.toString('utf8') }));
          }
        });
        stream.stderr?.on('data', (chunk) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'output', data: chunk.toString('utf8') }));
          }
        });
        stream.on('close', () => {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: 'closed' }));
          }
          closeAll();
        });
      }
    );
  });

  ssh.on('error', (error) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', message: error.message || 'SSH 连接失败' }));
    }
    ws.close();
  });

  ssh.on('close', () => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'closed' }));
      ws.close();
    }
  });
});

server.listen(PORT, HOST, () => {
  const tickCloud = () => cloudService.tick().catch(() => console.error('自动补机调度失败'));
  setInterval(tickCloud, 5000).unref();
  cleanupHistoryRecords();
  restartTelegramPolling();
  renewalService.tick();
  void epayService.tick().catch(() => {});
  void tgHostingService.runtime(true).catch(() => {});
  setInterval(() => { void epayService.tick().catch(() => {}); }, 1000).unref();
  setInterval(() => { try { webhookService.tick(); } catch (error) { console.error('Webhook:', error.message); } }, 1000).unref();
  setInterval(() => renewalService.tick(), 60000).unref();
  checkProbePresence();
  processPoolHealthChecks(orchestrationDeps, true);
  setInterval(() => {
    try { processPoolHealthChecks(orchestrationDeps); }
    catch (error) { console.error('Pool health check:', error.message); }
  }, 5000).unref();
  setInterval(() => telegramWorkspace.cleanup(), 60000).unref();
  resumePendingIncidents();
  dynamicGuardService.tick();
  setInterval(() => { try { dynamicGuardService.tick(); } catch (error) { console.error('Dynamic IP guard:', error.message); } }, 1000).unref();
  runDueDnsGuards(orchestrationDeps).catch(() => {});
  processReadyDnsGuards(orchestrationDeps).catch(() => {});
  setInterval(() => runDueDnsGuards(orchestrationDeps).catch(() => {}), 5000).unref();
  setInterval(cleanupRuntimeCaches, 60000).unref();
  setInterval(checkProbePresence, 10000).unref();
  setInterval(cleanupHistoryRecords, 60 * 60 * 1000).unref();
  console.log(`NuroSSH server running at http://localhost:${PORT}`);
});

function resumePendingIncidents() {
  const state = readState();
  for (const incident of state.incidents || []) {
    if (['queued', 'observing', 'allocating', 'automating', 'dns_updating', 'verifying'].includes(incident.status)) {
      updateState((draft) => {
        const item = draft.incidents.find((entry) => entry.id === incident.id);
        if (item && !['succeeded', 'rolled_back'].includes(item.status)) Object.assign(item, { status: 'queued', executionId: '', message: '服务已恢复，继续执行', updatedAt: new Date().toISOString() });
        return draft;
      });
      orchestrationDeps.runIncident(incident.id).catch?.(() => {});
    }
  }
  requestWaitingIncidentRechecks(orchestrationDeps);
}

function handleTerminalConnection(ws, req, url) {
  const serverId = url.searchParams.get('serverId') || '';
  const terminalId = sanitizeTerminalRuntimeId(url.searchParams.get('terminalId') || serverId);
  const state = readState(['servers', 'proxies']);
  const session = getSessionFromRequest(req);
  const serverItem = state.servers.find((item) => item.id === serverId);

  if (!serverItem) {
    ws.send(JSON.stringify({ type: 'error', message: '未找到服务器配置' }));
    ws.close();
    return;
  }

  const proxy = state.proxies.find((item) => item.id === serverItem.proxyId) || null;
  let serverPassword = '';
  let proxyPassword = '';
  try {
    serverPassword = getStoredSecretValue(serverItem, session.encryptionKey);
    proxyPassword = proxy ? getStoredSecretValue(proxy, session.encryptionKey) : '';
  } catch (error) {
    ws.send(JSON.stringify({ type: 'error', message: error.message || '密码无法解密，请重新保存密码' }));
    ws.close();
    return;
  }

  let runtime = terminalSessions.get(terminalId);
  if (runtime && runtime.serverId !== serverId) {
    closeTerminalRuntime(runtime, true);
    runtime = null;
  }
  if (!runtime || runtime.closed) {
    runtime = createTerminalRuntime({
      id: terminalId,
      serverId,
      serverItem,
      serverPassword,
      proxy,
      proxyPassword
    });
    if (!runtime.closed) terminalSessions.set(terminalId, runtime);
  }

  attachTerminalClient(runtime, ws);
}

function createTerminalRuntime({ id, serverId, serverItem, serverPassword, proxy, proxyPassword }) {
  const ssh = new SSHClient();
  const runtime = {
    id,
    serverId,
    ssh,
    shellStream: null,
    clients: new Set(),
    history: '',
    closed: false,
    closeTimer: null,
    ready: false,
    errorMessage: ''
  };

  const appendOutput = (text) => {
    runtime.history = `${runtime.history}${text}`.slice(-TERMINAL_HISTORY_LIMIT);
    broadcastTerminalSession(runtime, { type: 'output', data: text });
  };

  const markClosed = (message = '') => {
    if (runtime.closed) {
      return;
    }
    runtime.closed = true;
    runtime.errorMessage = message;
    broadcastTerminalSession(runtime, message ? { type: 'error', message } : { type: 'closed' });
    closeTerminalRuntime(runtime, false);
  };

  const connectOptions = { ...buildConnectOptions(serverItem, serverPassword), readyTimeout: 60_000 };
  const connect = (socket) => {
    if (runtime.closed) {
      socket?.destroy();
      return;
    }
    try {
      ssh.connect(socket ? { ...connectOptions, sock: socket } : connectOptions);
      ssh.setNoDelay(true);
    } catch (error) {
      socket?.destroy();
      markClosed(error.message || 'SSH 连接失败');
    }
  };

  ssh.on('ready', () => {
    ssh.shell(
      {
        cols: 120,
        rows: 36,
        term: 'xterm-256color'
      },
      (error, stream) => {
        if (runtime.closed) {
          stream?.end();
          return;
        }
        if (error) {
          markClosed(error.message || '终端打开失败');
          return;
        }

        runtime.ready = true;
        runtime.shellStream = stream;
        broadcastTerminalSession(runtime, { type: 'ready' });

        stream.on('data', (chunk) => {
          appendOutput(chunk.toString('utf8'));
        });
        stream.stderr?.on('data', (chunk) => {
          appendOutput(chunk.toString('utf8'));
        });
        stream.on('close', () => {
          runtime.shellStream = null;
          markClosed();
        });
      }
    );
  });

  ssh.on('error', (error) => {
    if (error.level === 'client-authentication') {
      markClosed('SSH 认证失败，请核对该服务器在面板中保存的用户名和密码，以及服务器是否允许密码登录');
    } else if (error.level === 'client-timeout') {
      markClosed(`SSH 握手超时（${connectOptions.readyTimeout / 1000} 秒），请检查端口、网络和代理`);
    } else {
      markClosed(error.message || 'SSH 连接失败');
    }
  });

  ssh.on('close', () => {
    markClosed();
  });

  if (proxy) {
    createProxySocket({ ...proxy, password: proxyPassword }, serverItem.host, serverItem.port)
      .then(connect)
      .catch((error) => markClosed(`代理连接失败: ${error.message}`));
  } else {
    connect(null);
  }

  return runtime;
}

function attachTerminalClient(runtime, ws) {
  if (runtime.closeTimer) {
    clearTimeout(runtime.closeTimer);
    runtime.closeTimer = null;
  }

  ws.on('message', (raw) => {
    if (!sessionSockets.authorized(ws)) return;
    if (!runtime.shellStream || runtime.closed) {
      return;
    }

    try {
      const message = JSON.parse(String(raw));
      if (message.type === 'input') {
        runtime.shellStream.write(message.data);
      }
      if (message.type === 'resize' && Number.isFinite(message.cols) && Number.isFinite(message.rows)) {
        runtime.shellStream.setWindow(message.rows, message.cols, 0, 0);
      }
    } catch (_error) {
      runtime.shellStream.write(String(raw));
    }
  });

  const cleanupClient = () => {
    runtime.clients.delete(ws);
    if (!runtime.closed && !runtime.clients.size && !runtime.closeTimer) {
      runtime.closeTimer = setTimeout(() => {
        closeTerminalRuntime(runtime, true);
      }, TERMINAL_REATTACH_GRACE_MS);
    }
  };
  ws.on('close', cleanupClient);
  ws.on('error', cleanupClient);

  runtime.clients.add(ws);
  if (runtime.ready) {
    ws.send(JSON.stringify({ type: 'ready' }));
  }
  if (runtime.history) {
    ws.send(JSON.stringify({ type: 'history', data: runtime.history }));
  }
  if (runtime.closed) {
    ws.send(JSON.stringify(runtime.errorMessage ? { type: 'error', message: runtime.errorMessage } : { type: 'closed' }));
  }
}

function closeTerminalRuntime(runtime, notifyClients) {
  if (runtime.closeTimer) {
    clearTimeout(runtime.closeTimer);
    runtime.closeTimer = null;
  }
  runtime.closed = true;
  try {
    runtime.shellStream?.end();
  } catch (_error) {
    // Ignore best-effort cleanup failures.
  }
  runtime.shellStream = null;
  try {
    runtime.ssh.end();
  } catch (_error) {
    // Ignore best-effort cleanup failures.
  }
  if (terminalSessions.get(runtime.id) === runtime) terminalSessions.delete(runtime.id);

  if (notifyClients) {
    broadcastTerminalSession(runtime, { type: 'closed' });
  }
}

function broadcastTerminalSession(runtime, payload) {
  let message;
  for (const client of runtime.clients) {
    if (client.readyState === client.OPEN && sessionSockets.authorized(client)) {
      message ??= JSON.stringify(payload);
      client.send(message);
    }
  }
}

function sanitizeTerminalRuntimeId(value) {
  const id = String(value || '').trim();
  if (/^[A-Za-z0-9:_-]{1,120}$/.test(id)) {
    return id;
  }
  return uuidv4();
}

function resolveSqlitePath(targetPath) {
  if (path.isAbsolute(targetPath)) {
    return targetPath;
  }
  return path.join(ROOT_DIR, targetPath);
}

function readDurationMs(value, fallbackMs) {
  if (value === undefined || value === null || value === '') {
    return fallbackMs;
  }
  const input = String(value).trim();
  if (/^\d+$/.test(input)) {
    return Number(input);
  }
  const match = input.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (!match) {
    return fallbackMs;
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 1000 * 60,
    h: 1000 * 60 * 60,
    d: 1000 * 60 * 60 * 24
  };
  const result = Math.round(amount * multipliers[unit]);
  return Number.isFinite(result) && result > 0 ? result : fallbackMs;
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(number)));
}

function attachWebSocketHeartbeat(ws) {
  if (!WEBSOCKET_PING_INTERVAL_MS) {
    return;
  }
  let alive = true;
  const markAlive = () => {
    alive = true;
  };
  const timer = setInterval(() => {
    if (!sessionSockets.authorized(ws)) { clearInterval(timer); return; }
    if (ws.readyState !== ws.OPEN) {
      clearInterval(timer);
      return;
    }
    if (!alive) {
      ws.terminate();
      clearInterval(timer);
      return;
    }
    alive = false;
    ws.ping();
  }, WEBSOCKET_PING_INTERVAL_MS);

  ws.on('pong', markAlive);
  ws.on('close', () => clearInterval(timer));
  ws.on('error', () => clearInterval(timer));
}

function ensureStorage() {
  if (storageInitialized) return;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(path.dirname(SQLITE_FILE))) {
    fs.mkdirSync(path.dirname(SQLITE_FILE), { recursive: true });
  }

  const db = getSqliteDb();
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${SQLITE_KV_TABLE} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  migrateLegacyStorage();
  storageInitialized = true;
}

function getSqliteDb() {
  if (!sqliteDb) {
    sqliteDb = new Database(SQLITE_FILE);
  }
  return sqliteDb;
}

function migrateLegacyStorage() {
  const db = getSqliteDb();
  db.pragma('secure_delete=ON');
  db.transaction(() => {
    const existingState = dbGetRaw(STORAGE_KEYS.state);
    const existingAuth = dbGetRaw(STORAGE_KEYS.auth);
    if (existingState !== null) parseStoredRecord(existingState, 'state');
    if (existingAuth !== null) parseStoredRecord(existingAuth, 'auth');
    if (existingState !== null && existingAuth === null && !fs.existsSync(LEGACY_AUTH_FILE)) {
      throw new Error('现有数据库缺少认证记录，禁止重新初始化账户，请恢复备份。');
    }
    if (dbGetRaw(STORAGE_KEYS.state) === null) {
      const legacyState = fs.existsSync(LEGACY_STATE_FILE)
        ? parseStoredRecord(fs.readFileSync(LEGACY_STATE_FILE, 'utf8'), 'state')
        : defaultState;
      dbSetJson(STORAGE_KEYS.state, normalizeStateRecord(legacyState));
    }

    if (dbGetRaw(STORAGE_KEYS.auth) === null) {
      const legacyAuth = fs.existsSync(LEGACY_AUTH_FILE)
        ? parseStoredRecord(fs.readFileSync(LEGACY_AUTH_FILE, 'utf8'), 'auth')
        : getDefaultAuthRecord();
      dbSetJson(STORAGE_KEYS.auth, normalizeAuthRecord(legacyAuth));
    }

    if (dbGetRaw(STORAGE_KEYS.secret) === null) {
      if (existingAuth !== null && parseStoredRecord(existingAuth, 'auth').configured && !fs.existsSync(LEGACY_SECRET_FILE)) {
        throw new Error('现有数据库缺少应用密钥，请恢复原密钥，禁止生成替代密钥。');
      }
      const legacySecret =
        fs.existsSync(LEGACY_SECRET_FILE)
          ? String(fs.readFileSync(LEGACY_SECRET_FILE, 'utf8') || '').trim()
          : '';
      dbSetRaw(STORAGE_KEYS.secret, legacySecret || crypto.randomBytes(32).toString('hex'));
    }

    cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
    cachedAuth = dbGetJson(STORAGE_KEYS.auth, getDefaultAuthRecord(), normalizeAuthRecord);
    const storedKey = dbGetRaw(STORAGE_KEYS.secret);
    const loadedKey = loadStorageKey(storedKey, process.env.MASTER_KEY_FILE || defaultMasterKeyFile(storedKey, ROOT_DIR));
    if (loadedKey.stored !== storedKey) {
      dbSetRaw(STORAGE_KEYS.secret, loadedKey.stored);
    }
    if (loadedKey.stored.startsWith('wrapped-v1:') && dbGetRaw('key_hygiene') !== 'done') dbSetRaw('key_hygiene', 'pending');
    cachedSecretHex = loadedKey.key;
  })();
  if (dbGetRaw('key_hygiene') === 'pending') {
    // Remove the old unwrapped key from free pages and WAL after the commit.
    db.exec('VACUUM');
    if (db.pragma('wal_checkpoint(TRUNCATE)')[0]?.busy) throw Error('应用密钥迁移尚未完成，请停止其他进程后重试');
    if (fs.existsSync(LEGACY_SECRET_FILE)) {
      if (fs.readFileSync(LEGACY_SECRET_FILE, 'utf8').trim() === cachedSecretHex) fs.unlinkSync(LEGACY_SECRET_FILE);
      else console.warn('发现不匹配的旧版 secret.key，已保留原文件；当前数据库继续使用独立主密钥。');
    }
    dbSetRaw('key_hygiene', 'done');
  }
}

function dbGetRaw(key) {
  sqliteReadStatement ||= getSqliteDb().prepare(`SELECT value FROM ${SQLITE_KV_TABLE} WHERE key = ? LIMIT 1`);
  const row = sqliteReadStatement.get(key);
  return row?.value ?? null;
}

function dbSetRaw(key, value) {
  const now = new Date().toISOString();
  sqliteWriteStatement ||= getSqliteDb().prepare(`
      INSERT INTO ${SQLITE_KV_TABLE} (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `);
  sqliteWriteStatement.run(key, value, now);
}

function dbGetJson(key, fallback, normalizer = (value) => value) {
  const raw = dbGetRaw(key);
  if (raw === null) {
    return normalizer(structuredClone(fallback));
  }
  return normalizer(parseStoredRecord(raw, key));
}

function dbSetJson(key, value) {
  dbSetRaw(key, JSON.stringify(value));
}

function getDefaultAuthRecord() {
  return {
    configured: false,
    username: '',
    salt: '',
    hash: '',
    updatedAt: ''
  };
}

function normalizeAuthRecord(auth) {
  return {
    configured: Boolean(auth?.configured),
    username: auth?.username || '',
    salt: auth?.salt || '',
    hash: auth?.hash || '',
    updatedAt: auth?.updatedAt || ''
  };
}

function readAuth() {
  ensureStorage();
  if (!cachedAuth) {
    cachedAuth = dbGetJson(STORAGE_KEYS.auth, getDefaultAuthRecord(), normalizeAuthRecord);
  }
  return structuredClone(cachedAuth);
}

function writeAuth(auth) {
  ensureStorage();
  const next = normalizeAuthRecord(auth);
  dbSetJson(STORAGE_KEYS.auth, next);
  cachedAuth = next;
}

function deriveEncryptionKey(password, salt) {
  return crypto.scryptSync(password, `nurossh:${salt}`, 32);
}

function getAppSecretKey() {
  ensureStorage();
  if (!cachedSecretHex) {
    const stored = dbGetRaw(STORAGE_KEYS.secret);
    cachedSecretHex = loadStorageKey(stored, process.env.MASTER_KEY_FILE || defaultMasterKeyFile(stored, ROOT_DIR)).key;
  }
  return Buffer.from(cachedSecretHex, 'hex');
}

function createAuthRecord(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return {
    configured: true,
    username,
    salt,
    hash: hashPassword(password, salt),
    updatedAt: new Date().toISOString()
  };
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, salt, hash) {
  const nextHash = hashPassword(password, salt);
  return crypto.timingSafeEqual(Buffer.from(nextHash, 'hex'), Buffer.from(hash, 'hex'));
}

function encryptSecret(value, encryptionKeyHex) {
  const secret = String(value || '');
  if (!secret) {
    return null;
  }
  const key = encryptionKeyHex
    ? (Buffer.isBuffer(encryptionKeyHex) ? encryptionKeyHex : Buffer.from(encryptionKeyHex, 'hex'))
    : getAppSecretKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('hex')
  };
}

function decryptSecret(secretObject, encryptionKeyHex) {
  if (!secretObject?.iv || !secretObject?.tag || !secretObject?.data) {
    return '';
  }
  const keys = [getAppSecretKey()];
  if (encryptionKeyHex) {
    try {
      keys.push(Buffer.isBuffer(encryptionKeyHex) ? encryptionKeyHex : Buffer.from(encryptionKeyHex, 'hex'));
    } catch (_error) {
      // Ignore malformed fallback keys.
    }
  }

  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(secretObject.iv, 'hex')
      );
      decipher.setAuthTag(Buffer.from(secretObject.tag, 'hex'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(secretObject.data, 'hex')),
        decipher.final()
      ]);
      return decrypted.toString('utf8');
    } catch (_error) {
      // Try next available key.
    }
  }

  throw new Error('密码无法解密，请重新保存密码');
}

function createSession(username, encryptionKey) {
  const token = crypto.randomBytes(32).toString('hex');
  const record = {
    token,
    username,
    expiresAt: Date.now() + SESSION_TTL_MS,
    encryptionKey: encryptionKey.toString('hex')
  };
  sessions.set(token, record);
  return record;
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (session.expiresAt <= now) {
      sessionSockets.revoke(token);
    }
  }
}

function cleanupRuntimeCaches() {
  cleanupExpiredSessions();
  webSocketTickets.cleanup();
  const now = Date.now();
  for (const cache of [authAttempts, probeRegistrationAttempts]) {
    for (const [key, entry] of cache) if (entry.until <= now) cache.delete(key);
  }
  for (const [key, entry] of telegramRuntime.pending) {
    if (Number(entry.expiresAt || 0) <= now) telegramRuntime.pending.delete(key);
  }
}

function cleanupHistoryRecords() {
  try {
    const activeJobIds = new Set([...commandJobs.values()].filter((job) => job.status !== 'done').map((job) => job.id));
    const history = readState(HISTORY_STATE_KEYS);
    const result = pruneHistory(history, { activeJobIds });
    // Do not rewrite the database on an idle maintenance tick.
    if (!result.changed) return result;
    updateState((draft) => {
      for (const key of HISTORY_STATE_KEYS) if (Object.hasOwn(history, key)) draft[key] = history[key];
      return draft;
    });
    return result;
  } catch (error) {
    console.error('History cleanup failed:', error.message);
    return null;
  }
}

function getSessionFromRequest(req) {
  const token = getCookie(req.headers.cookie || '', 'nurossh_session');
  if (!token) {
    return null;
  }
  const session = sessions.get(token);
  if (!session) {
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    sessionSockets.revoke(token);
    return null;
  }
  session.expiresAt = Date.now() + SESSION_TTL_MS;
  return session;
}

function setSessionCookie(req, res, token) {
  const secure = isSecureRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `nurossh_session=${token}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`
  );
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'nurossh_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0');
}

function isSecureRequest(req) {
  return Boolean(req.secure || req.headers['x-forwarded-proto'] === 'https');
}

function getCookie(cookieHeader, name) {
  const cookies = String(cookieHeader || '').split(';');
  for (const item of cookies) {
    const [key, ...rest] = item.trim().split('=');
    if (key === name) {
      try { return decodeURIComponent(rest.join('=')); } catch { return ''; }
    }
  }
  return '';
}

function isPublicAuthRoute(req) {
  return (
    req.path === '/auth/status' ||
    req.path === '/auth/setup' ||
    req.path === '/auth/login'
  );
}

function getRateLimitKey(req, scope) {
  return `${scope}:${req.ip || req.socket?.remoteAddress || 'unknown'}`;
}

function enforceAuthRateLimit(req, scope) {
  const key = getRateLimitKey(req, scope);
  const current = authAttempts.get(key);
  if (!current) {
    return;
  }
  if (current.until > Date.now() && current.count >= MAX_AUTH_ATTEMPTS) {
    const error = new Error('尝试次数过多，请稍后再试');
    error.statusCode = 429;
    throw error;
  }
  if (current.until <= Date.now()) {
    authAttempts.delete(key);
  }
}

function registerAuthFailure(req, scope) {
  const key = getRateLimitKey(req, scope);
  const now = Date.now();
  const current = authAttempts.get(key);
  if (!current || current.until <= now) {
    authAttempts.set(key, { count: 1, until: now + AUTH_WINDOW_MS });
    return;
  }
  current.count += 1;
  authAttempts.set(key, current);
}

function clearAuthRateLimit(req, scope) {
  authAttempts.delete(getRateLimitKey(req, scope));
}

function authGuard(req, res, next) {
  try {
    if (isPublicAuthRoute(req)) {
      next();
      return;
    }

    const auth = readAuth();
    if (!auth.configured) {
      res.status(401).json({ error: '请先初始化管理员账户', code: 'AUTH_SETUP_REQUIRED' });
      return;
    }

    const session = getSessionFromRequest(req);
    if (!session) {
      res.status(401).json({ error: '请先登录', code: 'AUTH_REQUIRED' });
      return;
    }

    if (!session.secretsMigrated) {
      migrateLegacySecrets(session);
      session.secretsMigrated = true;
    }
    req.auth = session;
    next();
  } catch (error) {
    res.status(429).json({ error: error.message || '请求过于频繁' });
  }
}

function normalizeStateRecord(parsed) {
  const orchestration = normalizeOrchestrationState(parsed);
  const legacyTelegram = normalizeTelegramSettings(parsed?.telegram);
  if (!orchestration.telegramBots.length && legacyTelegram.tokenEnc) {
    orchestration.telegramBots.push({
      id: 'telegram-primary', name: '统一机器人', tokenEnc: legacyTelegram.tokenEnc,
      enabled: legacyTelegram.enabled, userIds: legacyTelegram.userIds, groupIds: [], roles: {},
      menuScopes: legacyTelegram.menuScopes.length ? legacyTelegram.menuScopes : ['overview', 'probes', 'incidents', 'pools', 'dns', 'automation'],
      automationTaskIds: (parsed?.automationTasks || []).map((item) => String(item?.id || '')).filter(Boolean), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
    });
    legacyTelegram.enabled = false;
  }
  if (orchestration.telegramBots.length) legacyTelegram.enabled = false;
  migratePoolAlertBotSelections(orchestration);
  return {
    groups: Array.isArray(parsed?.groups) && parsed.groups.length ? parsed.groups : defaultState.groups,
    servers: Array.isArray(parsed?.servers) ? parsed.servers : [],
    commands: Array.isArray(parsed?.commands) ? parsed.commands : [],
    proxies: Array.isArray(parsed?.proxies) ? parsed.proxies : [],
    automationTasks: Array.isArray(parsed?.automationTasks) ? parsed.automationTasks.map(normalizeAutomationTask) : [],
    automationRuns: Array.isArray(parsed?.automationRuns) ? parsed.automationRuns.slice(0, 30) : [],
    telegram: legacyTelegram,
    ...orchestration,
    ...normalizeRenewalState(parsed),
    workspaces: parsed?.workspaces && typeof parsed.workspaces === 'object' ? parsed.workspaces : {}
  };
}

function normalizeTelegramSettings(input = {}) {
  return {
    enabled: Boolean(input?.enabled),
    tokenEnc: input?.tokenEnc || null,
    userIds: Array.isArray(input?.userIds)
      ? input.userIds.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 100)
      : [],
    menuScopes: Array.isArray(input?.menuScopes) ? input.menuScopes.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 30) : [],
    allowGroups: input?.allowGroups !== false
  };
}

function normalizeAutomationTask(input = {}, existing = null) {
  const now = new Date().toISOString();
  const steps = Array.isArray(input.steps)
    ? input.steps.map((step, index) => ({
        id: String(step?.id || uuidv4()),
        type: ['command', 'wait', 'input', 'enter', 'delay', 'ctrl_c', 'finish'].includes(step?.type) ? step.type : 'command',
        label: String(step?.label || '').trim(),
        value: String(step?.value ?? ''),
        inputMode: step?.inputMode === 'per-server' ? 'per-server' : 'broadcast',
        timeout: Math.min(3600, Math.max(1, Number(step?.timeout) || 120)),
        order: index
      }))
    : [];
  return {
    id: existing?.id || input.id || uuidv4(),
    name: String(input.name || '').trim() || '未命名自动化',
    username: String(input.username || 'root').trim() || 'root',
    port: clampPort(input.port),
    passwordEnc: input.passwordEnc || existing?.passwordEnc || null,
    proxyId: String(input.proxyId || '').trim(),
    concurrency: Math.min(300, Math.max(1, Number(input.concurrency) || 100)),
    connectTimeout: Math.min(120, Math.max(3, Number(input.connectTimeout) || 15)),
    stepTimeout: Math.min(3600, Math.max(1, Number(input.stepTimeout) || 120)),
    retryCount: Math.min(5, Math.max(0, Number(input.retryCount) || 0)),
    steps,
    createdAt: existing?.createdAt || input.createdAt || now,
    updatedAt: now
  };
}

function sanitizeAutomationTaskForClient(item) {
  const { password, passwordEnc, ...safe } = item || {};
  return safe;
}

function sanitizeTelegramForClient(item) {
  return {
    enabled: Boolean(item?.enabled),
    configured: Boolean(item?.tokenEnc),
    userIds: Array.isArray(item?.userIds) ? item.userIds : [],
    allowGroups: item?.allowGroups !== false
  };
}

function readState(keys = null) {
  ensureStorage();
  if (!cachedState) {
    cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
  }
  return structuredClone(keys ? Object.fromEntries(keys.map((key) => [key, cachedState[key]])) : cachedState);
}

function readCloudState(keys) {
  ensureStorage();
  if (!cachedState) cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
  const state = Object.fromEntries(keys.map(key => [key, cachedState[key]]));
  if (state.ipPools) state.ipPools = state.ipPools.map(({ id, name, enabled, probeIds, assetIds }) => ({ id, name, enabled, probeIds, assetIds }));
  return structuredClone(state);
}

function readListOrderState(recordsKey, orderKey) {
  ensureStorage();
  return {
    [recordsKey]: (cachedState[recordsKey] || []).map(({ id }) => ({ id })),
    [orderKey]: [...(cachedState[orderKey] || [])]
  };
}

function writeListOrderState(orderKey, order) {
  ensureStorage();
  const next = { ...cachedState, [orderKey]: order };
  // Publish only after persistence succeeds. Runtime collections keep their storage order.
  dbSetJson(STORAGE_KEYS.state, next);
  cachedState = next;
}

function updateRenewalState(mutator) {
  ensureStorage();
  const selected = structuredClone({ renewals: cachedState.renewals || [], renewalSettings: cachedState.renewalSettings, renewalRevision: cachedState.renewalRevision || 0 });
  mutator(selected);
  selected.renewalRevision += 1;
  const next = { ...cachedState, ...selected };
  dbSetJson(STORAGE_KEYS.state, next);
  cachedState = next;
}

function readDynamicGuard(id) {
  ensureStorage();
  return structuredClone(cachedState?.dynamicGuards?.find((guard) => guard.id === id));
}

function readDynamicGuardSchedule() {
  ensureStorage();
  return (cachedState?.dynamicGuards || []).map((guard) => ({ id: guard.id, revision: guard.revision,
    enabled: guard.enabled, nextAt: guard.nextAt, manualRequested: guard.manualRequested, pendingChange: Boolean(guard.pendingChange), cycle: guard.cycle ? { result: guard.cycle.result, startedAt: guard.cycle.startedAt } : null,
    flow: guard.flow ? { commandState: guard.flow.commandState } : null }));
}

function readDynamicProbeStatus() {
  ensureStorage();
  return (cachedState?.probes || []).map(({ id, enabled, status, lastSeenAt }) => ({ id, enabled, status, lastSeenAt }));
}

function readDynamicGuardStatus() {
  ensureStorage();
  // Sanitize before cloning, avoiding encrypted commands and probe secrets in
  // frequently polled snapshots. Histories are loaded separately by page.
  return structuredClone({ guards: (cachedState.dynamicGuards || []).map((guard) => sanitizeDynamicGuard(guard)),
    dynamicGuardOrder: cachedState.dynamicGuardOrder || [],
    probeOrder: cachedState.probeOrder || [], telegramBotOrder: cachedState.telegramBotOrder || [],
    probes: (cachedState.probes || []).map(({ id, name, enabled, status, lastSeenAt }) => ({ id, name, enabled, status, lastSeenAt })),
    bots: (cachedState.telegramBots || []).map(({ id, name, enabled, tokenEnc }) => ({ id, name, enabled, configured: Boolean(tokenEnc) })),
    serverTime: Date.now() });
}

function readDynamicGuardHistory(id) {
  ensureStorage();
  // Read-only route projection; the response serializer never mutates records.
  return (cachedState?.dynamicGuardRuns || []).filter((run) => run.guardId === id);
}

function readGuardHistoryPage(key, guardId, requestedPage = 0) {
  if (!['dnsGuardRuns', 'dynamicGuardRuns'].includes(key)) throw new Error('不支持的守护记录类型');
  ensureStorage();
  const matches = (cachedState?.[key] || []).filter((run) => run.guardId === guardId);
  const pages = Math.max(1, Math.ceil(matches.length / 8));
  const page = Math.min(pages - 1, Math.max(0, Math.trunc(Number(requestedPage)) || 0));
  // Project only one page before cloning; large probe evidence and API output
  // stay in the cache and are never copied just to display a history summary.
  const records = matches.slice(page * 8, page * 8 + 8).map(({ id, startedAt, finishedAt, status, message }) =>
    ({ id, startedAt, finishedAt, status, message: String(message || '').slice(0, 180) }));
  return { records, page, pages, total: matches.length };
}

// Keep unrelated collections shared and publish only after persistence succeeds.
function updateDynamicGuardState(mutator, withHistory = false, guardId = null) {
  ensureStorage();
  const selected = { dynamicGuards: (cachedState.dynamicGuards || []).map((guard) =>
    !guardId || guard.id === guardId ? structuredClone(guard) : guard) };
  if (withHistory) selected.dynamicGuardRuns = structuredClone(cachedState.dynamicGuardRuns || []);
  mutator(selected);
  if (cachedState.dynamicGuardOrder?.length && selected.dynamicGuards.length < cachedState.dynamicGuards.length) {
    const remaining = new Set(selected.dynamicGuards.map(({ id }) => id));
    selected.dynamicGuardOrder = cachedState.dynamicGuardOrder.filter(id => remaining.has(id));
  }
  const next = { ...cachedState, ...selected };
  dbSetJson(STORAGE_KEYS.state, next);
  cachedState = next;
}

function readProbeState() {
  ensureStorage();
  if (!cachedState) cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
  // Probe polling happens every second. Keep this snapshot deliberately
  // narrow so credentials, history and provider payloads are not cloned or
  // serialized on every poll.
  const probes = (cachedState.probes || []).map(({ id, enabled, status, lastSeenAt, agentSecretHash, agentVersion, maxConcurrency }) =>
    ({ id, enabled, status, lastSeenAt, agentSecretHash, agentVersion, maxConcurrency }));
  const dynamicGuards = (cachedState.dynamicGuards || []).filter((guard) => guard.enabled !== false && guard.cycle).map((guard) => {
    const cycle = guard.cycle;
    return {
      id: guard.id, enabled: guard.enabled, checkType: guard.checkType, port: guard.port,
      timeout: guard.timeout, checkRounds: guard.checkRounds, attemptsPerRound: guard.attemptsPerRound,
      cycle: {
        id: cycle.id, address: cycle.address, probeIds: cycle.probeIds,
        result: cycle.result || '',
        observations: Object.fromEntries(Object.entries(cycle.observations || {}).map(([probeId, evidence]) =>
          [probeId, { ok: Boolean(evidence?.ok) }]))
      }
    };
  });
  const dnsGuards = (cachedState.dnsGuards || []).filter((guard) => guard.enabled !== false && guard.cycle && !guard.cycle.finalResults).map((guard) => ({
    id: guard.id, enabled: guard.enabled, status: guard.status, probeIds: guard.probeIds,
    checkType: guard.checkType, port: guard.port, timeout: guard.timeout,
    checkRounds: guard.checkRounds, attemptsPerRound: guard.attemptsPerRound, maxParallel: guard.maxParallel,
    cycle: {
      id: guard.cycle.id, phase: guard.cycle.phase, expectedProbeIds: guard.cycle.expectedProbeIds,
      replacementNeeded: guard.cycle.replacementNeeded,
      checks: (guard.cycle.checks || []).map((check) => ({
        id: check.id,
        ...(check.address !== undefined ? { address: check.address } : {}),
        observations: check.observations || {}
      }))
    }
  }));
  return structuredClone({
    probes,
    ipPools: poolHealthProbeState(cachedState.ipPools),
    dynamicGuards,
    probeTargets: (cachedState.probeTargets || []).map((target) => ({
      id: target.id,
      enabled: target.enabled,
      probeIds: target.probeIds,
      address: target.address,
      allowPrivate: target.allowPrivate,
      checkType: target.checkType,
      port: target.port,
      timeout: target.timeout,
      checkRounds: target.checkRounds,
      attemptsPerRound: target.attemptsPerRound,
      interval: target.interval,
      checkNowAt: target.checkNowAt
    })),
    dnsGuards
  });
}

function readDnsGuardStatusState() {
  ensureStorage();
  if (!cachedState) cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
  const latestRunByGuard = new Map();
  for (const run of cachedState.dnsGuardRuns || []) {
    if (run.guardId && !latestRunByGuard.has(run.guardId)) latestRunByGuard.set(run.guardId, run);
  }
  return structuredClone({
    dnsGuards: (cachedState.dnsGuards || []).map((guard) => ({
      ...guard,
      cycle: guard.cycle ? {
        id: guard.cycle.id,
        phase: guard.cycle.phase,
        startedAt: guard.cycle.startedAt
      } : null
    })),
    dnsGuardRuns: [...latestRunByGuard.values()]
  });
}

function readPoolHealthSchedule() {
  ensureStorage();
  return { schedule: poolHealthSchedule(cachedState.ipPools), probes: (cachedState.probes || []).map(({ id, status, enabled, lastSeenAt, agentVersion }) => ({ id, status, enabled, lastSeenAt, agentVersion })) };
}

function readOrchestrationStatusState(keys) {
  ensureStorage();
  if (!cachedState) cachedState = dbGetJson(STORAGE_KEYS.state, defaultState, normalizeStateRecord);
  const selected = Object.fromEntries(keys.map((key) => [key, cachedState[key]]));
  if (selected.ipPools) selected.ipPools = selected.ipPools.map(pool => ({ ...pool, healthCheck: poolHealthSummary(pool.healthCheck) }));
  if (selected.dnsGuards) selected.dnsGuards = selected.dnsGuards.map((guard) => ({
    ...guard, cycle: guard.cycle ? { id: guard.cycle.id, phase: guard.cycle.phase, startedAt: guard.cycle.startedAt } : null
  }));
  if (selected.dnsGuardRuns) {
    const latest = new Map();
    for (const run of selected.dnsGuardRuns) if (!latest.has(run.guardId)) latest.set(run.guardId, run);
    selected.dnsGuardRuns = [...latest.values()];
  }
  const countKeys = ['probes', 'probeTargets', 'dnsGuards', 'failoverPolicies', 'incidents', 'telegramBots', 'ipAssets', 'ipPools', 'ipUsageRecords', 'dnsAccounts', 'dnsBindings', 'dnsChanges'];
  const counts = Object.fromEntries(countKeys.map((key) => [key, cachedState[key]?.length || 0]));
  counts.incidents = Math.min(counts.incidents, 200);
  counts.dnsChanges = Math.min(counts.dnsChanges, 300);
  const now = Date.now();
  selected.orchestrationSummary = {
    counts,
    onlineProbes: (cachedState.probes || []).filter((item) => item.status === 'online' && item.lastSeenAt && now - Date.parse(item.lastSeenAt) <= 90000).length,
    enabledGuards: (cachedState.dnsGuards || []).filter((item) => item.enabled !== false).length,
    checkingGuards: (cachedState.dnsGuards || []).filter((item) => item.cycle).length,
    activeIncidents: (cachedState.incidents || []).slice(0, 200).filter((item) => !['succeeded', 'recovered', 'rolled_back'].includes(item.status)).length,
    enabledBots: (cachedState.telegramBots || []).filter((item) => item.enabled && item.tokenEnc).length
  };
  return structuredClone(selected);
}

function writeState(state) {
  ensureStorage();
  const next = normalizeStateRecord(state);
  dbSetJson(STORAGE_KEYS.state, next);
  cachedState = next;
}

function updateState(mutator) {
  const draft = readState();
  const previousPoolInventory = snapshotPoolInventory(draft);
  const next = mutator(draft);
  writeState(next);
  const saved = readState();
  notifyPoolThresholdDrops(previousPoolInventory, saved);
  return saved;
}

function updatePoolHealthState(mutator) {
  ensureStorage();
  const before = cachedState;
  const draft = { ...before, ipPools: clonePoolHealthPools(before.ipPools),
    probes: structuredClone(before.probes || []), auditLogs: [...(before.auditLogs || [])] };
  const next = mutator(draft);
  const durable = next.ipAssets !== before.ipAssets || next.ipLeases !== before.ipLeases
    || next.auditLogs.length !== (before.auditLogs || []).length || next.auditLogs[0] !== before.auditLogs?.[0];
  if (durable) {
    const inventory = next.ipAssets !== before.ipAssets ? snapshotPoolInventory(before) : new Map();
    // Publish only after persistence succeeds. Asset removal and its summary
    // remain one durable transaction; a failed write leaves the live cache intact.
    writeState(next);
    notifyPoolThresholdDrops(inventory, cachedState);
  } else {
    // Successful/incomplete checks and fresh heartbeats are ephemeral progress.
    // Restarts interrupt scans; no deletion relies on unpersisted evidence.
    cachedState = next;
  }
  return { probes: cachedState.probes, ipPools: cachedState.ipPools };
}

function sanitizeStateForClient(state, auth = null) {
  return {
    groups: state.groups,
    commands: state.commands,
    servers: state.servers.map(sanitizeServerForClient),
    proxies: state.proxies.map(sanitizeProxyForClient),
    automationTasks: state.automationTasks.map(sanitizeAutomationTaskForClient),
    automationRuns: state.automationRuns || [],
    ...sanitizeOrchestrationState(state, { compact: true }),
    ...renewalSnapshot(state),
    workspace: getWorkspaceForUser(state, auth)
  };
}

function getWorkspaceForUser(state, auth = null) {
  const username = String(auth?.username || '').trim();
  if (!username) {
    return {
      tab: 'servers',
      search: '',
      selectedServerId: '',
      selectedCommandId: '',
      selectedProxyId: '',
      selectedServerIds: [],
      commandText: '',
      temporaryCommandText: '',
      collapsedGroups: {},
      executionResults: [],
      lastExecutedCommand: '',
      commandJobId: '',
      commandInteractiveKeywords: [],
      commandJobStatus: 'idle',
      sessions: [],
      activeTerminalId: '',
      updatedAt: ''
    };
  }
  const source = state.workspaces?.[username];
  if (!source || typeof source !== 'object') {
    return {
      tab: 'servers',
      search: '',
      selectedServerId: '',
      selectedCommandId: '',
      selectedProxyId: '',
      selectedServerIds: [],
      commandText: '',
      temporaryCommandText: '',
      collapsedGroups: {},
      executionResults: [],
      lastExecutedCommand: '',
      commandJobId: '',
      commandInteractiveKeywords: [],
      commandJobStatus: 'idle',
      sessions: [],
      activeTerminalId: '',
      updatedAt: ''
    };
  }
  return {
    tab: ['commands', 'webhooks', 'automation', 'proxies', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(source.tab) ? source.tab : 'servers',
    search: typeof source.search === 'string' ? source.search : '',
    selectedServerId: typeof source.selectedServerId === 'string' ? source.selectedServerId : '',
    selectedCommandId: typeof source.selectedCommandId === 'string' ? source.selectedCommandId : '',
    selectedProxyId: typeof source.selectedProxyId === 'string' ? source.selectedProxyId : '',
    selectedServerIds: Array.isArray(source.selectedServerIds)
      ? source.selectedServerIds.filter((item) => typeof item === 'string')
      : [],
    commandText: typeof source.commandText === 'string' ? source.commandText : '',
    temporaryCommandText: typeof source.temporaryCommandText === 'string' ? source.temporaryCommandText
      : (!source.selectedCommandId && typeof source.commandText === 'string' ? source.commandText : ''),
    collapsedGroups: source.collapsedGroups && typeof source.collapsedGroups === 'object'
      ? Object.fromEntries(
          Object.entries(source.collapsedGroups).filter(([, value]) => typeof value === 'boolean')
        )
      : {},
    executionResults: Array.isArray(source.executionResults)
      ? source.executionResults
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
    lastExecutedCommand: typeof source.lastExecutedCommand === 'string' ? source.lastExecutedCommand : '',
    commandJobId: typeof source.commandJobId === 'string' ? source.commandJobId : '',
    commandInteractiveKeywords: Array.isArray(source.commandInteractiveKeywords)
      ? source.commandInteractiveKeywords
          .map((item) => String(item || '').trim())
          .filter(Boolean)
      : [],
    commandJobStatus:
      source.commandJobStatus === 'running' || source.commandJobStatus === 'done'
        ? source.commandJobStatus
        : 'idle',
    sessions: Array.isArray(source.sessions)
      ? source.sessions
          .filter((item) => item && typeof item.id === 'string' && typeof item.serverId === 'string')
          .map((item) => ({
            id: item.id,
            serverId: item.serverId,
            title: typeof item.title === 'string' ? item.title : item.serverId
          }))
      : [],
    activeTerminalId: typeof source.activeTerminalId === 'string' ? source.activeTerminalId : '',
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : ''
  };
}

function normalizeWorkspaceInput(input = {}) {
  return {
    tab: ['commands', 'webhooks', 'automation', 'proxies', 'probes', 'pools', 'cloud', 'dns', 'renewals', 'telegram', 'notes', 'authenticator', 'epay', 'tgHosting'].includes(input.tab) ? input.tab : 'servers',
    search: typeof input.search === 'string' ? input.search : '',
    selectedServerId: typeof input.selectedServerId === 'string' ? input.selectedServerId : '',
    selectedCommandId: typeof input.selectedCommandId === 'string' ? input.selectedCommandId : '',
    selectedProxyId: typeof input.selectedProxyId === 'string' ? input.selectedProxyId : '',
    selectedServerIds: Array.isArray(input.selectedServerIds)
      ? input.selectedServerIds.filter((item) => typeof item === 'string')
      : [],
    commandText: typeof input.commandText === 'string' ? input.commandText : '',
    temporaryCommandText: typeof input.temporaryCommandText === 'string' ? input.temporaryCommandText
      : (!input.selectedCommandId && typeof input.commandText === 'string' ? input.commandText : ''),
    collapsedGroups: input.collapsedGroups && typeof input.collapsedGroups === 'object'
      ? Object.fromEntries(
          Object.entries(input.collapsedGroups).filter(([, value]) => typeof value === 'boolean')
        )
      : {},
    executionResults: Array.isArray(input.executionResults)
      ? input.executionResults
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
    lastExecutedCommand: typeof input.lastExecutedCommand === 'string' ? input.lastExecutedCommand : '',
    commandJobId: typeof input.commandJobId === 'string' ? input.commandJobId : '',
    commandInteractiveKeywords: Array.isArray(input.commandInteractiveKeywords)
      ? input.commandInteractiveKeywords
          .map((item) => String(item || '').trim())
          .filter(Boolean)
      : [],
    commandJobStatus:
      input.commandJobStatus === 'running' || input.commandJobStatus === 'done'
        ? input.commandJobStatus
        : 'idle',
    sessions: Array.isArray(input.sessions)
      ? input.sessions
          .filter((item) => item && typeof item.id === 'string' && typeof item.serverId === 'string')
          .map((item) => ({
            id: item.id,
            serverId: item.serverId,
            instanceNo: Number.isInteger(item.instanceNo) && item.instanceNo >= 0 ? item.instanceNo : 0,
            title: typeof item.title === 'string' ? item.title : item.serverId
          }))
      : [],
    activeTerminalId: typeof input.activeTerminalId === 'string' ? input.activeTerminalId : ''
  };
}

function createCommandJob(selectedServers, command, interactiveKeywords = []) {
  const now = new Date().toISOString();
  return {
    id: uuidv4(),
    command,
    interactiveKeywords: Array.isArray(interactiveKeywords)
      ? interactiveKeywords.map((item) => String(item || '').trim()).filter(Boolean)
      : [],
    status: 'running',
    startedAt: now,
    finishedAt: '',
    cancelled: false,
    sessions: new Map(),
    pendingClients: new Map(),
    cleanupTimer: null,
    results: selectedServers.map((serverItem) => ({
      serverId: serverItem.id,
      name: serverItem.name,
      host: serverItem.host,
      ok: false,
      status: 'queued',
      stdout: '',
      stderr: '',
      exitCode: null,
      error: '',
      awaitingInput: false,
      inputRequestCount: 0
    }))
  };
}

async function runCommandJob(job, proxies, encryptionKeyHex) {
  const tasks = job.results.map(async (resultItem) => {
    resultItem.status = 'running';
    try {
      const serverItem = readState().servers.find((item) => item.id === resultItem.serverId);
      if (!serverItem) {
        throw new Error('服务器不存在');
      }

      const output = await execOnServer(serverItem, proxies, job.command, encryptionKeyHex);
      Object.assign(resultItem, output, {
        ok: true,
        status: 'done',
        error: ''
      });
    } catch (error) {
      Object.assign(resultItem, {
        ok: false,
        status: 'error',
        stdout: '',
        stderr: '',
        exitCode: null,
        error: error.message || '执行失败'
      });
    }
  });

  Promise.allSettled(tasks).then(() => {
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
    setTimeout(() => {
      commandJobs.delete(job.id);
    }, 1000 * 60 * 10);
  });
}

function runInteractiveCommandJob(job, proxies, encryptionKeyHex) {
  for (const resultItem of job.results) {
    const serverItem = job.serverById?.get(resultItem.serverId) || readState().servers.find((item) => item.id === resultItem.serverId);
    if (!serverItem) {
      Object.assign(resultItem, {
        ok: false,
        status: 'error',
        error: '服务器不存在',
        awaitingInput: false
      });
      continue;
    }
    startInteractiveCommandSession(job, resultItem, serverItem, proxies, encryptionKeyHex);
  }

  refreshCommandJobStatus(job);
}

function createAutomationJob(task, temporaryServers, command, context = {}, options = {}) {
  const waitKeywords = task.steps.filter((step) => step.type === 'wait' && step.value.trim()).map((step) => interpolateAutomationValue(step.value.trim(), context));
  const job = createCommandJob(temporaryServers, command, waitKeywords);
  job.type = 'automation';
  job.taskId = task.id;
  job.taskName = task.name;
  job.concurrency = Math.min(300, Math.max(1, Number(task.concurrency) || 100));
  job.serverById = new Map(temporaryServers.map((item) => [item.id, item]));
  job.automationSteps = task.steps;
  job.retryCount = Number(task.retryCount) || 0;
  job.stepTimeout = task.stepTimeout;
  job.automationResponders = [];
  task.steps.forEach((step, index) => {
    if (step.type !== 'wait' || !step.value.trim()) return;
    const next = task.steps[index + 1];
    if (['input', 'enter', 'ctrl_c', 'finish'].includes(next?.type)) {
      job.automationResponders.push({
        waitText: interpolateAutomationValue(step.value.trim(), context),
        action: next.type,
        input: next.type === 'enter' ? '' : interpolateAutomationValue(next.value, context),
        inputMode: next.type === 'input' && next.inputMode === 'per-server' ? 'per-server' : 'broadcast'
      });
    }
  });
  job.automationInterval = null;
  job.paused = false;
  job.runRecorded = false;
  return job;
}

function startAutomationTask(task, hosts, state, encryptionKeyHex, options = {}) {
  return startAutomationTaskWithContext(task, hosts, state, encryptionKeyHex, {}, options);
}

function startAutomationTaskWithContext(task, hosts, state, encryptionKeyHex, context = {}, options = {}) {
  const password = getStoredSecretValue(task, encryptionKeyHex);
  const temporaryServers = hosts.map((host) => ({
    id: uuidv4(), name: host, host, port: task.port, username: task.username,
    passwordEnc: encryptSecret(password), proxyId: task.proxyId, connectTimeout: task.connectTimeout,
    ...(task.privateKeyEnc ? { privateKeyEnc: task.privateKeyEnc } : {})
  }));
  const command = task.steps
    .flatMap((step) => {
      if (step.type === 'command' && step.value.trim()) return [interpolateAutomationValue(step.value.trim(), context)];
      if (step.type === 'delay') {
        const seconds = Math.min(3600, Math.max(0, Number(step.value) || 0));
        return seconds ? [`sleep ${Math.floor(seconds)}`] : [];
      }
      return [];
    })
    .join('\n');
  const job = createAutomationJob(task, temporaryServers, command, context, options);
  for (const result of job.results) {
    result.retryAttempt = Number(options.retryAttemptsByHost?.[result.host]) || 0;
    result.executionAttempt = result.retryAttempt + 1;
  }
  commandJobs.set(job.id, job);
  updateState((draft) => {
    draft.automationRuns = [{ id: job.id, taskId: task.id, taskName: task.name, total: hosts.length, ok: 0, error: 0, status: 'running', startedAt: job.startedAt, finishedAt: '' }, ...(draft.automationRuns || [])].slice(0, 30);
    return draft;
  });
  runAutomationJob(job, state.proxies, encryptionKeyHex);
  return job;
}

function interpolateAutomationValue(value, context = {}) {
  return String(value || '').replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (match, key) => {
    if (!Object.prototype.hasOwnProperty.call(context, key)) return match;
    return String(context[key] ?? '');
  });
}

function executeAutomationForIncident(taskId, hosts, context, encryptionKey) {
  const state = readState();
  const task = state.automationTasks.find((item) => item.id === taskId);
  if (!task) throw new Error('关联的自动化任务不存在');
  const job = startAutomationTaskWithContext(task, hosts, state, encryptionKey, context);
  return { jobId: job.id, results: job.results };
}

function waitForAutomationJob(jobId, timeoutSeconds = 1800) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const job = commandJobs.get(jobId);
      if (!job) {
        clearInterval(timer);
        reject(new Error('自动化任务执行记录已过期'));
        return;
      }
      if (job.results.every((item) => ['done', 'error'].includes(item.status))) {
        clearInterval(timer);
        const failed = job.results.filter((item) => item.status === 'error' || !item.ok);
        if (failed.length) reject(new Error(automationJobFailure(job)));
        else resolve(job.results);
        return;
      }
      if (Date.now() - startedAt > timeoutSeconds * 1000) {
        clearInterval(timer);
        const message = automationJobFailure(job, { timedOut: true, timeoutSeconds });
        cancelCommandJob(job);
        reject(new Error(message));
      }
    }, 500);
  });
}

function checkProbePresence() {
  try { scanOfflineProbes(orchestrationDeps); }
  catch (error) { console.error('Probe presence:', error.message); }
}

function telegramNoticeValue(value, fallback = '未填写', max = 240) {
  const text = String(value ?? '').replace(/[\r\n\t]+/g, ' ').trim();
  if (!text) return fallback;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function telegramNoticeTime(value) {
  if (!value) return '时间未知';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? telegramNoticeValue(value, '时间未知', 80)
    : date.toLocaleString('zh-CN', { hour12: false });
}

function telegramNotice(title, rows, footer = '') {
  return [title, '━━━━━━━━━━━━', ...rows.filter(Boolean), footer].filter(Boolean).join('\n');
}

function sendTelegramNotice(token, chatId, text, replyMarkup, options = {}) {
  return telegramCall(token, 'sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {})
  }, options);
}

function notifyProbePresenceViaTelegram(events) {
  const selectedEvents = events.filter((event) => event.alertBotIds?.length);
  if (!selectedEvents.length) return;
  const { telegramBots = [] } = readState(['telegramBots']);
  const bots = new Map(telegramBots.filter((bot) => bot.enabled !== false && bot.tokenEnc).map((bot) => [bot.id, bot]));
  // Send each batch in order without delaying heartbeats or waiting on Telegram.
  void (async () => {
    for (const event of selectedEvents) {
      const label = event.status === 'offline' ? '🔴 探针离线' : event.previousStatus === 'offline' ? '🟢 探针恢复上线' : '🔵 探针上线';
      const text = telegramNotice(label, [
        `📡 探针：${telegramNoticeValue(event.name || event.probeId)}`,
        `🌐 地区 / 线路：${telegramNoticeValue([event.region, event.carrier].filter(Boolean).join(' / '))}`,
        `🕒 事件时间：${telegramNoticeTime(event.at)}`,
        `💓 最后心跳：${telegramNoticeTime(event.lastSeenAt)}`,
        event.status === 'offline' ? '⚠️ 已超过 90 秒未收到心跳' : '✅ 当前已收到有效心跳'
      ]);
      for (const botId of new Set(event.alertBotIds)) {
        const bot = bots.get(botId);
        if (!bot) continue;
        let token;
        try { token = decryptSecret(bot.tokenEnc); } catch { continue; }
        for (const chatId of new Set(bot.userIds || [])) {
          try {
            await sendTelegramNotice(token, chatId, text, null, { signal: AbortSignal.timeout(10000) });
          } catch { /* Notification failures must not interfere with probe processing. */ }
        }
      }
    }
  })();
}

function notifyIncidentViaTelegram(incidentId) {
  const state = readState();
  const incident = state.incidents?.find((item) => item.id === incidentId);
  if (!incident) return;
  const configs = (state.telegramBots || []).filter((bot) => bot.enabled && bot.tokenEnc);
  const status = STATUS_LABELS[incident.status] || incident.status;
  const text = telegramNotice('🚨 故障事件', [
    `🎯 目标：${telegramNoticeValue(incident.targetName)}`,
    `📌 状态：${telegramNoticeValue(status)}`,
    `💬 说明：${telegramNoticeValue(incident.status === 'failed' ? incident.error || incident.message : incident.message || incident.error, '暂无说明', 1000)}`,
    `🧩 备用 IP：${telegramNoticeValue(incident.allocatedIps?.join(', '), '尚未分配', 500)}`
  ], `🕒 更新时间：${telegramNoticeTime(incident.updatedAt || incident.finishedAt || incident.startedAt)}`);
  for (const settings of configs) {
    let token = '';
    try { token = decryptSecret(settings.tokenEnc); } catch (_error) { continue; }
    for (const chatId of [...new Set(settings.userIds || [])]) {
      sendTelegramNotice(token, chatId, text).catch(() => {});
    }
  }
}

async function notifyDynamicGuardViaTelegram(guard, message) {
  const { telegramBots = [] } = readState(['telegramBots']);
  const bots = telegramBots.filter((bot) => guard.botIds?.includes(bot.id) && bot.enabled !== false && bot.tokenEnc);
  await Promise.allSettled(bots.flatMap((bot) => {
    let token;
    try { token = decryptSecret(bot.tokenEnc); } catch { return []; }
    const text = telegramNotice('🛡️ 动态 IP 守护', [
      `📌 任务：${telegramNoticeValue(guard.name)}`,
      `🌐 域名：${telegramNoticeValue(guard.domain)}`,
      `💬 结果：${telegramNoticeValue(message, '暂无说明', 1000)}`
    ]);
    return [...new Set(bot.userIds || [])].map((chatId) => sendTelegramNotice(token, chatId, text));
  }));
}

function dnsGuardNotificationText(batch) {
  const eventsByDomain = new Map();
  for (const event of batch.events.values()) {
    const key = `${String(event.domain || '').toLowerCase()}|${event.recordType}`;
    const previous = eventsByDomain.get(key);
    eventsByDomain.set(key, previous ? { ...event, removed: [...new Set([...previous.removed, ...event.removed])] } : event);
  }
  const events = [...eventsByDomain.values()];
  const uniqueIps = [...batch.removed].slice(0, 40);
  const totalRemoved = events.reduce((sum, event) => sum + event.removed.length, 0);
  const lines = events.slice(0, 30).map((event) => {
    const label = event.name ? `${event.name} · ${event.domain}` : event.domain;
    return `✅ ${label} · 删除 ${event.removed.length} 个 · 当前 ${event.remaining} 个`;
  });
  const omitted = events.length - lines.length;
  return [
    `🛡️ DNS 守护 · 已处理 ${events.length} 个域名`,
    '━━━━━━━━━━━━',
    `📉 故障 IP：${uniqueIps.length} 个唯一 IP · 共移除 ${totalRemoved} 条记录`,
    `🌐 IP：${uniqueIps.join(', ')}${batch.removed.size > uniqueIps.length ? ' …' : ''}`,
    ...lines,
    omitted > 0 ? `其余 ${omitted} 个域名请在 DNS 守护记录中查看` : '',
    events.some((event) => event.remaining === 0) ? '⚠️ 有域名当前没有活动 IP，正在等待可用来源或备用 IP' : ''
  ].filter(Boolean).join('\n').slice(0, 3900);
}

function dnsGuardNotificationMarkup(settings, batch) {
  if (!telegramMenuAllowed(settings, 'guards')) return undefined;
  const events = [...batch.events.values()];
  const guardIds = new Set(events.map((event) => event.guardId));
  const rows = [];
  if (guardIds.size === 1) rows.push([{ text: '立即检查', callback_data: `guard_check:${events[0].guardId}` }]);
  rows.push([{ text: 'DNS 守护', callback_data: 'menu:guards' }]);
  return { inline_keyboard: rows };
}

function dnsGuardNotificationHasOverlap(batch, event) {
  return event.removed.some((address) => batch.removed.has(address));
}

function dnsGuardNotificationScheduleEdit(key, batch) {
  if (batch.editTimer) return;
  batch.editTimer = setTimeout(() => {
    batch.editTimer = null;
    dnsGuardNotificationEdit(key, batch).catch(() => {});
  }, DNS_GUARD_NOTIFICATION_EDIT_DEBOUNCE_MS);
  batch.editTimer.unref?.();
}

async function dnsGuardNotificationEdit(key, batch) {
  if (!batch.messageId || batch.sending) { batch.dirty = true; return; }
  batch.zeroNotified ||= new Set();
  const state = readState(['dnsGuards', 'telegramBots']);
  const guardById = new Map((state.dnsGuards || []).map((guard) => [guard.id, guard]));
  for (const [eventId, event] of batch.events) {
    const guard = guardById.get(event.guardId);
    if (!guard || !guard.alertBotIds?.includes(batch.botId)) batch.events.delete(eventId);
  }
  batch.removed = new Set([...batch.events.values()].flatMap((event) => event.removed));
  if (!batch.events.size || !batch.removed.size) { dropDnsGuardNotificationBatch(key, batch); return; }
  const newlyEmpty = [...new Map([...batch.events.values()]
    .filter((event) => event.remaining === 0 && !batch.zeroNotified.has(event.guardId))
    .map((event) => [event.guardId, event])).values()];
  const settings = state.telegramBots?.find((bot) => bot.id === batch.botId && bot.enabled !== false && bot.tokenEnc);
  if (!settings || !telegramRuntime.dnsNotificationRecipients.has(key)) { dropDnsGuardNotificationBatch(key, batch); return; }
  let token;
  try { token = decryptSecret(settings.tokenEnc); } catch { return; }
  batch.dirty = false;
  batch.sending = true;
  try {
    await telegramCall(token, 'editMessageText', {
      chat_id: batch.chatId, message_id: batch.messageId, text: dnsGuardNotificationText(batch), disable_web_page_preview: true,
      ...(dnsGuardNotificationMarkup(settings, batch) ? { reply_markup: dnsGuardNotificationMarkup(settings, batch) } : {})
    }, { signal: AbortSignal.timeout(10000) });
    if (newlyEmpty.length) {
      await telegramCall(token, 'sendMessage', {
        chat_id: batch.chatId, disable_web_page_preview: true,
        text: telegramNotice('🚨 DNS 守护 · 暂无可用 IP', [
          `🌐 ${newlyEmpty.map((event) => `${telegramNoticeValue(event.name || event.domain)} 当前没有活动 IP`).join('\n')}`,
          '⏳ 正在等待可用来源或备用 IP 补入'
        ]),
        ...(dnsGuardNotificationMarkup(settings, batch) ? { reply_markup: dnsGuardNotificationMarkup(settings, batch) } : {})
      }, { signal: AbortSignal.timeout(10000) });
      for (const event of newlyEmpty) batch.zeroNotified.add(event.guardId);
    }
  } finally {
    batch.sending = false;
    if (batch.dirty) { batch.dirty = false; dnsGuardNotificationScheduleEdit(key, batch); }
  }
}

function dnsGuardNotificationScheduleCleanup(key, batch) {
  setTimeout(() => {
    const batches = telegramRuntime.dnsNotificationRecipients.get(key);
    if (!batches) return;
    const index = batches.indexOf(batch);
    if (index >= 0 && Date.now() - batch.sentAt >= DNS_GUARD_NOTIFICATION_MERGE_MS) batches.splice(index, 1);
    if (!batches.length) telegramRuntime.dnsNotificationRecipients.delete(key);
  }, DNS_GUARD_NOTIFICATION_MERGE_MS + 1000).unref?.();
}

function dropDnsGuardNotificationBatch(key, batch) {
  if (batch.collectTimer) clearTimeout(batch.collectTimer);
  if (batch.editTimer) clearTimeout(batch.editTimer);
  const batches = telegramRuntime.dnsNotificationRecipients.get(key);
  if (!batches) return;
  const index = batches.indexOf(batch);
  if (index >= 0) batches.splice(index, 1);
  if (!batches.length) telegramRuntime.dnsNotificationRecipients.delete(key);
}

async function dnsGuardNotificationFlush(key, batch) {
  const state = readState(['dnsGuards', 'telegramBots']);
  const guardById = new Map((state.dnsGuards || []).map((guard) => [guard.id, guard]));
  for (const [eventId, event] of batch.events) {
    const guard = guardById.get(event.guardId);
    if (!guard || !guard.alertBotIds?.includes(batch.botId)) batch.events.delete(eventId);
  }
  batch.removed = new Set([...batch.events.values()].flatMap((event) => event.removed));
  if (!batch.events.size || !batch.removed.size) { dropDnsGuardNotificationBatch(key, batch); return; }
  const settings = state.telegramBots?.find((bot) => bot.id === batch.botId && bot.enabled !== false && bot.tokenEnc);
  if (!settings) { dropDnsGuardNotificationBatch(key, batch); return; }
  let token;
  try { token = decryptSecret(settings.tokenEnc); } catch { dropDnsGuardNotificationBatch(key, batch); return; }
  batch.zeroNotified ||= new Set();
  batch.sending = true;
  try {
    const result = await telegramCall(token, 'sendMessage', {
      chat_id: batch.chatId, text: dnsGuardNotificationText(batch), disable_web_page_preview: true,
      ...(dnsGuardNotificationMarkup(settings, batch) ? { reply_markup: dnsGuardNotificationMarkup(settings, batch) } : {})
    }, { signal: AbortSignal.timeout(10000) });
    batch.messageId = result?.message_id;
    batch.sentAt = Date.now();
    for (const event of batch.events.values()) if (event.remaining === 0) batch.zeroNotified.add(event.guardId);
    batch.sending = false;
    dnsGuardNotificationScheduleCleanup(key, batch);
    if (batch.dirty) { batch.dirty = false; dnsGuardNotificationScheduleEdit(key, batch); }
  } catch {
    batch.sending = false;
    dropDnsGuardNotificationBatch(key, batch);
  }
}

function enqueueDnsGuardNotification(event) {
  const state = readState(['telegramBots']);
  const botIds = new Set(event.botIds || []);
  for (const bot of state.telegramBots || []) {
    if (!botIds.has(bot.id) || bot.enabled === false || !bot.tokenEnc) continue;
    for (const chatId of [...new Set(bot.userIds || [])]) {
      const key = `${bot.id}:${String(chatId)}`;
      const batches = telegramRuntime.dnsNotificationRecipients.get(key) || [];
      const now = Date.now();
      let batch = batches.find((item) => dnsGuardNotificationHasOverlap(item, event)
        && (!item.sentAt || now - item.sentAt <= DNS_GUARD_NOTIFICATION_MERGE_MS));
      if (!batch) {
        batch = { botId: bot.id, chatId, events: new Map(), removed: new Set(), zeroNotified: new Set(), sentAt: 0, sending: false, dirty: false };
        batches.push(batch);
        telegramRuntime.dnsNotificationRecipients.set(key, batches);
      }
      if (batch.events.has(event.id)) continue;
      batch.events.set(event.id, { ...event, removed: [...new Set(event.removed)] });
      if (event.remaining > 0) batch.zeroNotified.delete(event.guardId);
      for (const address of event.removed) batch.removed.add(address);
      if (!batch.sentAt && !batch.sending) {
        batch.collectTimer ||= setTimeout(() => {
          batch.collectTimer = null;
          dnsGuardNotificationFlush(key, batch).catch(() => {});
        }, DNS_GUARD_NOTIFICATION_COLLECT_MS);
        batch.collectTimer.unref?.();
      } else if (batch.sending || batch.sentAt + DNS_GUARD_NOTIFICATION_MERGE_MS >= now) {
        batch.dirty = true;
        if (batch.sentAt) dnsGuardNotificationScheduleEdit(key, batch);
      }
    }
  }
}

function notifyDnsGuardViaTelegram(guardId, event = null) {
  if (!event) {
    const state = readState(['dnsGuards', 'dnsGuardRuns']);
    const guard = state.dnsGuards?.find((item) => item.id === guardId);
    const latestRun = state.dnsGuardRuns?.find((item) => item.guardId === guardId);
    const removed = latestRun?.failedValues?.filter((address) => !guard?.currentValues?.includes(address)) || [];
    if (!guard || !removed.length) return;
    event = { id: latestRun.id || `${guardId}:${Date.now()}`, guardId, name: guard.name, domain: guard.domain,
      recordType: guard.recordType, removed, remaining: guard.currentValues?.length || 0,
      maxActiveIps: guard.maxActiveIps || 50, message: guard.message || '', finishedAt: latestRun.finishedAt,
      botIds: [...(guard.alertBotIds || [])] };
  }
  if (!event?.removed?.length || !event.botIds?.length) return;
  enqueueDnsGuardNotification(event);
}

function snapshotPoolInventory(state) {
  const alertPools = (state.ipPools || []).filter((pool) => pool.alertEnabled);
  if (!alertPools.length) return new Map();
  const assets = new Map((state.ipAssets || []).map((item) => [item.id, item]));
  return new Map(alertPools.map((pool) => [
    pool.id,
    (pool.assetIds || []).filter((id) => {
      const asset = assets.get(id);
      return asset?.enabled !== false && asset?.health !== 'unhealthy';
    }).length
  ]));
}

function notifyPoolThresholdDrops(previousInventory, next) {
  if (!previousInventory.size) return;
  const nextAssets = new Map((next.ipAssets || []).map((item) => [item.id, item]));
  const available = (pool) => (pool?.assetIds || []).filter((id) => {
    const asset = nextAssets.get(id);
    return asset?.enabled !== false && asset?.health !== 'unhealthy';
  }).length;
  for (const pool of next.ipPools || []) {
    if (!pool.alertEnabled) continue;
    const before = previousInventory.get(pool.id);
    if (before === undefined) continue;
    const after = available(pool);
    if (after >= before) continue;
    const crossed = crossedInventoryThresholds(before, after, pool.alertThresholds);
    if (!crossed.length) continue;
    const selectedBotIds = new Set(pool.alertBotIds || []);
    const bots = (next.telegramBots || []).filter((bot) => bot.enabled !== false && bot.tokenEnc && selectedBotIds.has(bot.id));
    for (const settings of bots) {
      let token = '';
      try { token = decryptSecret(settings.tokenEnc); } catch (_error) { continue; }
      const recipients = settings.userIds || [];
      const text = telegramNotice('📦 备用池库存预警', [
        `📌 备用池：${telegramNoticeValue(pool.name)}`,
        `📉 本次减少：${before - after} 个`,
        `📊 当前可用：${after} 个`,
        `🎯 触达阈值：${crossed.join('、')}`,
        `状态：${pool.enabled === false ? '⏸️ 已停用' : '✅ 可分配'}`
      ], '请及时补充库存，避免守护任务等待备用 IP。');
      for (const chatId of [...new Set(recipients)]) {
        sendTelegramNotice(token, chatId, text, { inline_keyboard: [[{ text: '查看备用池', callback_data: `pool:${pool.id}` }, { text: '批量补充 IP', callback_data: `pool_add:${pool.id}` }], [{ text: pool.enabled === false ? '启用备用池' : '暂停备用池', callback_data: `pool_toggle_confirm:${pool.id}` }]] }).catch(() => {});
      }
    }
  }
}

function runAutomationJob(job, proxies, encryptionKeyHex) {
  let active = 0;
  let cursor = 0;
  const startMore = () => {
    if (job.cancelled || job.paused) return;
    while (active < job.concurrency && cursor < job.results.length) {
      const resultItem = job.results[cursor++];
      const serverItem = job.serverById.get(resultItem.serverId);
      active += 1;
      resultItem.status = 'running';
      startInteractiveCommandSession(job, resultItem, serverItem, proxies, encryptionKeyHex, resultItem.executionAttempt || 1);
    }
  };
  job.automationInterval = setInterval(() => {
    active = job.results.filter((item) => ['running', 'awaiting_input'].includes(item.status)).length;
    startMore();
    if (cursor >= job.results.length && job.results.every((item) => ['done', 'error'].includes(item.status))) {
      clearInterval(job.automationInterval);
      job.automationInterval = null;
      refreshCommandJobStatus(job);
      recordAutomationRun(job);
    }
  }, 300);
  startMore();
}

function recordAutomationRun(job) {
  if (job.runRecorded) return;
  job.runRecorded = true;
  updateState((draft) => {
    const record = (draft.automationRuns || []).find((item) => item.id === job.id);
    if (record) Object.assign(record, { ok: job.results.filter((item) => item.ok).length, error: job.results.filter((item) => item.status === 'error').length, status: job.cancelled ? 'cancelled' : 'done', finishedAt: job.finishedAt || new Date().toISOString() });
    return draft;
  });
}

function telegramAuthorized(settings, from, chat) {
  const userId = String(from?.id || '');
  if (!settings?.enabled || !(settings?.tokenEnc || settings?.configured) || !settings.userIds?.includes(userId)) return false;
  if (chat?.type === 'group' || chat?.type === 'supergroup') return settings.allowGroups !== false;
  return true;
}

function telegramMenuAllowed(settings, scope) {
  return telegramScopeAllowed(settings, scope);
}

function telegramPendingIsFresh(pending) {
  return pending && Number(pending.expiresAt || 0) > Date.now();
}

function telegramApiUrl(token, method) {
  return `https://api.telegram.org/bot${token}/${method}`;
}

async function telegramCall(token, method, body = {}, { signal } = {}) {
  const response = await fetch(telegramApiUrl(token, method), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: signal || AbortSignal.timeout(15000)
  });
  const payload = await response.json();
  if (!payload.ok) throw Object.assign(new Error(payload.description || 'Telegram API error'), { definite: true, retryAfter: payload.parameters?.retry_after });
  return payload.result;
}

function telegramButtons(tasks, prefix) {
  return tasks.slice(0, 20).map((task) => ([{ text: task.name, callback_data: `${prefix}:${task.id}` }]));
}

function telegramAutomationTasks(state, settings) {
  const allowed = Array.isArray(settings?.automationTaskIds) ? settings.automationTaskIds : [];
  return orderedRecords(state, 'automation').filter((item) => allowed.includes(item.id));
}

function telegramSessionKey(chat, from, settings) {
  return `${String(settings?.id || '')}:${String(chat?.id || '')}:${String(from?.id || '')}`;
}

function telegramLegacyScope(action, pending) {
  if (['confirm', 'task', 'run', 'canceljob'].includes(action)) return 'automation';
  if (action === 'confirm_write') return telegramLegacyScope(pending?.action || '', null);
  if (action.startsWith('asset')) return 'assets';
  if (action.startsWith('pool')) return 'pools';
  if (action.startsWith('dns')) return 'dns';
  if (action.startsWith('guard')) return 'guards';
  if (action.startsWith('incident')) return 'incidents';
  return '';
}

async function handleTelegramUpdate(update, token, botSettings = null) {
  if (!botSettings) return;
  let settings = readState(['telegramBots']).telegramBots.find((bot) => bot.id === botSettings.id);
  const message = update.message;
  const callback = update.callback_query;
  const from = message?.from || callback?.from;
  const chat = message?.chat || callback?.message?.chat;
  if (!telegramAuthorized(settings, from, chat)) return;
  if (await telegramWorkspace.handle(update, token, settings)) return;
  let state = callback ? null : readState();
  const chatId = chat.id;
  const sessionKey = telegramSessionKey(chat, from, settings);
  const activePending = telegramRuntime.pending.get(sessionKey);
  if (activePending && !telegramPendingIsFresh(activePending)) telegramRuntime.pending.delete(sessionKey);
  if (callback) {
    await telegramCall(token, 'answerCallbackQuery', { callback_query_id: callback.id });
    settings = readState(['telegramBots']).telegramBots.find((bot) => bot.id === botSettings.id);
    if (!telegramAuthorized(settings, from, chat)) return;
    state = readState();
    const [action, value] = String(callback.data || '').split(':');
    const pending = telegramRuntime.pending.get(sessionKey);
    if (pending && !telegramPendingIsFresh(pending)) {
      telegramRuntime.pending.delete(sessionKey);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '输入已过期，请重新操作。' });
    }
    const scope = telegramLegacyScope(action, pending);
    if (action !== 'menu' && action !== 'cancel') {
      if (!scope || !telegramMenuAllowed(settings, scope)) return telegramPermissionDenied(token, chatId);
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      if (scope === 'automation') {
        const taskId = action === 'task' ? value : pending?.taskId || state.automationRuns?.find((run) => run.id === value)?.taskId;
        if (!settings.automationTaskIds?.includes(taskId)) return telegramPermissionDenied(token, chatId);
      }
      if (['confirm', 'confirm_write', 'dns_create_confirm'].includes(action) && (!pending || pending.confirmMessageId !== callback.message?.message_id)) {
        return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '确认已过期，请重新操作。' });
      }
      if (['confirm', 'confirm_write', 'dns_create_confirm'].includes(action)) telegramRuntime.pending.delete(sessionKey);
    }
    if (['asset_add', 'pool_add', 'pool_create', 'pool_alert', 'dns_create', 'dns_add', 'dns_replace', 'task', 'menu', 'cancel'].includes(action)) telegramRuntime.pending.delete(sessionKey);
    if (pending && !telegramPendingIsFresh(pending)) telegramRuntime.pending.delete(sessionKey);
    if (action === 'menu') {
      if (value === 'root') return sendTelegramMenu(token, chatId, settings);
      const scope = value === 'assets' ? 'pools' : value === 'runs' ? 'automation' : value;
      if (!telegramMenuAllowed(settings, scope)) return;
      if (value === 'overview') return telegramCall(token, 'sendMessage', { chat_id: chatId, text: telegramOverview(state), reply_markup: telegramOverviewButtons() });
      if (value === 'incidents') return sendTelegramIncidents(token, chatId, state);
      if (value === 'probes') return sendTelegramProbes(token, chatId, state);
      if (value === 'assets') return sendTelegramAssets(token, chatId, state);
      if (value === 'pools') return sendTelegramPools(token, chatId, state);
      if (value === 'dns') return sendTelegramDns(token, chatId, state);
      if (value === 'automation') return sendTelegramAutomation(token, chatId, state, settings);
      if (value === 'runs') return sendTelegramAutomationRuns(token, chatId, state);
    }
    if (action === 'asset_add') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      telegramRuntime.pending.set(sessionKey, { action: 'asset_add', expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '请发送要添加的 IP，每行一个。', reply_markup: telegramCancelButtons('menu:assets') });
    }
    if (action === 'pool') return sendTelegramPool(token, chatId, state, value);
    if (action === 'pool_add') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const pool = state.ipPools?.find((item) => item.id === value);
      if (!pool) return;
      telegramRuntime.pending.set(sessionKey, { action: 'pool_add', poolId: pool.id, expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `向“${pool.name}”添加 IP，每行一个。`, reply_markup: telegramCancelButtons('menu:pools') });
    }
    if (action === 'pool_toggle_confirm') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const pool = state.ipPools?.find((item) => item.id === value);
      if (!pool) return;
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `确认${pool.enabled === false ? '启用' : '暂停'}备用池“${pool.name}”？`, reply_markup: { inline_keyboard: [[{ text: '确认', callback_data: `pool_toggle:${pool.id}` }, { text: '取消', callback_data: `pool:${pool.id}` }]] } });
    }
    if (action === 'pool_toggle') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      orchestrationDeps.updateState((draft) => {
        const pool = draft.ipPools.find((item) => item.id === value);
        if (pool) { pool.enabled = pool.enabled === false; pool.updatedAt = new Date().toISOString(); }
        return draft;
      });
      return sendTelegramPool(token, chatId, readState(), value);
    }
    if (action === 'pool_alert') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const pool = state.ipPools?.find((item) => item.id === value);
      if (!pool) return;
      telegramRuntime.pending.set(sessionKey, { action: 'pool_alert', poolId: pool.id, expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `发送“${pool.name}”的预警数量，例如：5 3 1 0。发送“关闭”可停用通知。`, reply_markup: telegramCancelButtons('menu:pools') });
    }
    if (action === 'guard_check') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      orchestrationDeps.updateState((draft) => {
        const guard = draft.dnsGuards.find((item) => item.id === value);
        if (guard) Object.assign(guard, { cycle: null, nextCheckAt: '', status: 'queued', message: 'Telegram 请求立即检查', updatedAt: new Date().toISOString() });
        return draft;
      });
      runDueDnsGuards(orchestrationDeps, value).catch(() => {});
      return sendTelegramGuard(token, chatId, readState(), value, '已请求立即检查');
    }
    if (action === 'guard') return sendTelegramGuard(token, chatId, state, value);
    if (action === 'guard_toggle_confirm') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const guard = state.dnsGuards?.find((item) => item.id === value);
      if (!guard) return;
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `确认${guard.enabled === false ? '启用' : '暂停'} DNS 守护“${guard.name}”？`, reply_markup: { inline_keyboard: [[{ text: '确认', callback_data: `guard_toggle:${guard.id}` }, { text: '取消', callback_data: `guard:${guard.id}` }]] } });
    }
    if (action === 'guard_toggle') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      orchestrationDeps.updateState((draft) => {
        const guard = draft.dnsGuards.find((item) => item.id === value);
        if (guard) Object.assign(guard, { enabled: guard.enabled === false, cycle: null, nextCheckAt: '', status: guard.enabled === false ? 'queued' : guard.status, message: guard.enabled === false ? '已启用，等待检查' : '已暂停', updatedAt: new Date().toISOString() });
        return draft;
      });
      const current = readState().dnsGuards?.find((item) => item.id === value);
      if (current?.enabled !== false) runDueDnsGuards(orchestrationDeps, value).catch(() => {});
      return sendTelegramGuard(token, chatId, readState(), value);
    }
    if (action === 'pool_create') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      telegramRuntime.pending.set(sessionKey, { action: 'pool_create_name', expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '请发送新备用池名称。', reply_markup: telegramCancelButtons('menu:pools') });
    }
    if (action === 'dns') return sendTelegramDnsBinding(token, chatId, state, value);
    if (action === 'dns_create') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const accounts = (state.dnsAccounts || []).filter((item) => item.enabled !== false && item.credentialsEnc);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: accounts.length ? '选择 DNS 账号：' : '请先在网页配置 DNS 账号。', reply_markup: { inline_keyboard: [...accounts.slice(0, 20).map((item) => ([{ text: item.name, callback_data: `dns_account:${item.id}` }])), [{ text: '返回解析', callback_data: 'menu:dns' }]] } });
    }
    if (action === 'dns_account') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const account = state.dnsAccounts?.find((item) => item.id === value && item.enabled !== false);
      if (!account) return;
      telegramRuntime.pending.set(sessionKey, { action: 'dns_create_domain', accountId: account.id, expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `账号：${account.name}\n请发送完整域名。`, reply_markup: telegramCancelButtons('menu:dns') });
    }
    if (action === 'dns_type') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const currentPending = telegramRuntime.pending.get(sessionKey);
      if (!currentPending || currentPending.action !== 'dns_create_type') return;
      currentPending.action = 'dns_create_values'; currentPending.recordType = value; currentPending.expiresAt = Date.now() + 10 * 60 * 1000;
      telegramRuntime.pending.set(sessionKey, currentPending);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: ['A', 'AAAA'].includes(value) ? `请发送 ${value} 地址，每行一个。` : value === 'CNAME' ? '请发送一个目标域名。' : `请发送 ${value} 记录值，每行一个。`, reply_markup: telegramCancelButtons('menu:dns') });
    }
    if (action === 'dns_create_confirm' && pending?.action === 'dns_create_confirm') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      try {
        const addressRecord = ['A', 'AAAA'].includes(pending.recordType);
        const result = await saveDnsBindingConfiguration({
          name: `${pending.domain} ${pending.recordType}`,
          accountId: pending.accountId,
          domain: pending.domain,
          recordType: pending.recordType,
          backupIps: addressRecord ? pending.values : [],
          recordValues: addressRecord ? [] : pending.values,
          updateMode: 'replace',
          enabled: true
        }, '', orchestrationDeps, `telegram:${from.id}`);
        telegramRuntime.pending.delete(sessionKey);
        return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已创建并写入远端\n${result.item.domain} · ${result.item.recordType}\n记录值：${result.values.length}`, reply_markup: telegramBackButtons('menu:dns') });
      } catch (error) {
        return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `创建解析失败\n${error.message}`, reply_markup: telegramCancelButtons('menu:dns') });
      }
    }
    if (action === 'dns_add' || action === 'dns_replace') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const binding = state.dnsBindings?.find((item) => item.id === value);
      if (!binding) return;
      telegramRuntime.pending.set(sessionKey, { action, bindingId: binding.id, expiresAt: Date.now() + 10 * 60 * 1000 });
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `${action === 'dns_replace' ? '替换' : '添加'} ${binding.domain} 的 ${binding.recordType} 地址，每行一个。`, reply_markup: telegramCancelButtons('menu:dns') });
    }
    if (action === 'dns_sync') {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      try {
        const result = await syncDnsBinding(value, orchestrationDeps, `telegram:${from.id}`);
        return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已读取远端解析\n记录值：${result.values.length}`, reply_markup: telegramBackButtons('menu:dns') });
      } catch (error) {
        return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `读取远端解析失败\n${error.message}`, reply_markup: telegramBackButtons('menu:dns') });
      }
    }
    if (action === 'run') return sendTelegramAutomationRun(token, chatId, state, value);
    if (action === 'incident') {
      if (!telegramMenuAllowed(settings, 'incidents')) return;
      const incident = state.incidents?.find((item) => item.id === value);
      if (!incident) return;
      const canExecute = ['pending_approval', 'failed', 'observing'].includes(incident.status);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `故障事件：${incident.targetName}\n状态：${STATUS_LABELS[incident.status] || incident.status}\n${incident.message || incident.error || ''}\n备用 IP：${incident.allocatedIps?.join(', ') || '尚未分配'}`, reply_markup: { inline_keyboard: [canExecute ? [{ text: '确认执行', callback_data: `incident_execute:${incident.id}` }] : [], incident.dnsChangeIds?.length ? [{ text: '回滚', callback_data: `incident_rollback:${incident.id}` }] : [], [{ text: '返回事件', callback_data: 'menu:incidents' }]].filter((row) => row.length) } });
    }
    if (action === 'incident_execute') {
      if (!telegramMenuAllowed(settings, 'incidents')) return;
      if (!['owner', 'admin', 'operator', 'approver'].includes(resolveTelegramRole(state, settings, from, chat))) return;
      const incident = state.incidents?.find((item) => item.id === value);
      if (!incident || !['pending_approval', 'failed', 'observing'].includes(incident.status)) return;
      if (!updateIncidentFromTelegram(value, 'queued', `Telegram ${from.id} 确认执行`)) return;
      orchestrationDeps.runIncident(value);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '已确认，故障编排开始执行。' });
    }
    if (action === 'incident_rollback') {
      if (!telegramMenuAllowed(settings, 'incidents')) return;
      if (!['owner', 'admin', 'operator', 'approver'].includes(resolveTelegramRole(state, settings, from, chat))) return;
      await rollbackIncidentFromTelegram(value);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '已开始回滚。' });
    }
    if (action === 'task') {
      if (!telegramMenuAllowed(settings, 'automation')) return;
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      const task = telegramAutomationTasks(state, settings).find((item) => item.id === value);
      if (!task) return;
      telegramRuntime.pending.set(sessionKey, { taskId: task.id, hosts: '', awaitingHosts: true, messageId: callback.message.message_id, expiresAt: Date.now() + 10 * 60 * 1000 });
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已选择：${task.name}\n请发送 IP 列表，每行一个。` });
      return;
    }
    if (action === 'confirm' && pending?.hosts) {
      if (!telegramMenuAllowed(settings, 'automation')) return;
      const task = state.automationTasks.find((item) => item.id === pending.taskId);
      if (!task) return;
      const job = startAutomationTask(task, pending.hosts, state, undefined);
      telegramRuntime.pending.delete(sessionKey);
      const sent = await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已启动：${task.name}\n总数：${job.results.length}\n并发：${job.concurrency}`, reply_markup: { inline_keyboard: [[{ text: '取消任务', callback_data: `canceljob:${job.id}` }]] } });
      scheduleTelegramProgress(chatId, sent.message_id, job.id, token, { botId: settings.id, from, chat, taskId: task.id });
      return;
    }
    if (action === 'confirm_write' && pending?.addresses) {
      if (!telegramCanOperate(state, settings, from, chat)) return telegramPermissionDenied(token, chatId);
      if (pending.action === 'dns_add' || pending.action === 'dns_replace') {
        try {
          const binding = state.dnsBindings.find((item) => item.id === pending.bindingId);
          if (!binding) throw new Error('解析绑定不存在');
          const backupIps = pending.action === 'dns_replace'
            ? pending.addresses
            : [...new Set([...(binding.backupIps || []), ...pending.addresses])];
          const result = await saveDnsBindingConfiguration({ ...binding, backupIps, updateMode: pending.action === 'dns_replace' ? 'replace' : 'append' }, binding.id, orchestrationDeps, `telegram:${from.id}`);
          telegramRuntime.pending.delete(sessionKey);
          return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已保存并写入远端\n${binding.domain}\n记录值：${result.values.length}`, reply_markup: telegramBackButtons('menu:dns') });
        } catch (error) {
          return telegramCall(token, 'sendMessage', { chat_id: chatId, text: `写入远端失败\n${error.message}`, reply_markup: telegramCancelButtons('menu:dns') });
        }
      }
      let resultText = '';
      let inventoryChange;
      orchestrationDeps.updateState((draft) => {
        if (pending.action === 'asset_add') {
          const result = importIpAssets(draft, pending.addresses, {}, `telegram:${from.id}`);
          inventoryChange = { assetIds: result.assetIds };
          resultText = `IP 资产已更新\n新增：${result.created}\n复用：${result.reused}`;
        } else if (pending.action === 'pool_add') {
          const result = addIpsToPool(draft, pending.poolId, pending.addresses, `telegram:${from.id}`);
          inventoryChange = { poolIds: [result.pool.id] };
          resultText = `已加入备用池“${result.pool.name}”\n当前 IP：${result.pool.assetIds.length}`;
        } else if (pending.action === 'pool_create_ips') {
          const result = createPoolWithIps(draft, pending.poolName, pending.addresses, `telegram:${from.id}`, pending.probeIds);
          inventoryChange = { poolIds: [result.pool.id] };
          resultText = `已创建备用池“${result.pool.name}”\nIP 数量：${result.pool.assetIds.length}`;
        }
        return draft;
      });
      if (inventoryChange) orchestrationDeps.onIpAvailabilityChanged?.(inventoryChange);
      telegramRuntime.pending.delete(sessionKey);
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: resultText, reply_markup: telegramBackButtons(pending.action.startsWith('pool_') ? 'menu:pools' : 'menu:assets') });
    }
    if (action === 'canceljob') {
      if (!telegramMenuAllowed(settings, 'automation')) return;
      const job = commandJobs.get(value);
      if (job?.type === 'automation') cancelCommandJob(job);
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: job ? '任务已取消。' : '任务已结束或过期。' });
      return;
    }
    if (action === 'cancel') { telegramRuntime.pending.delete(sessionKey); await telegramCall(token, 'sendMessage', { chat_id: chatId, text: '已取消。', reply_markup: telegramBackButtons(`menu:${value || 'root'}`) }); }
    return;
  }
  const text = String(message?.text || '').trim();
  if (/^\/(?:start|menu)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text) || text === '菜单') {
    await sendTelegramMenu(token, chatId, settings);
    return;
  }
  if (/^\/(?:run)(?:@[A-Za-z0-9_]+)?(?:\s|$)/.test(text) || text === '执行自动化') {
    if (!telegramMenuAllowed(settings, 'automation')) return;
    await telegramCall(token, 'sendMessage', { chat_id: chatId, text: '选择一个自动化任务：', reply_markup: { inline_keyboard: telegramButtons(telegramAutomationTasks(state, settings), 'task') } });
    return;
  }
  if (text === '/status' || text === '总览') {
    if (!telegramMenuAllowed(settings, 'overview')) return;
    await telegramCall(token, 'sendMessage', { chat_id: chatId, text: telegramOverview(state), reply_markup: telegramOverviewButtons() });
    return;
  }
  if (text === '/incidents' || text === '故障事件') {
    if (!telegramMenuAllowed(settings, 'incidents')) return;
    await sendTelegramIncidents(token, chatId, state);
    return;
  }
  if (text === '/probes' || text === '探针管理') {
    if (!telegramMenuAllowed(settings, 'probes')) return;
    await sendTelegramProbes(token, chatId, state);
    return;
  }
  if (text === '/pools' || text === '备用 IP 池') {
    if (!telegramMenuAllowed(settings, 'pools')) return;
    await sendTelegramPools(token, chatId, state);
    return;
  }
  if (text === '/dns' || text === '解析管理') {
    if (!telegramMenuAllowed(settings, 'dns')) return;
    await sendTelegramDns(token, chatId, state);
    return;
  }
  const pending = telegramRuntime.pending.get(sessionKey);
  if (pending && !telegramPendingIsFresh(pending)) {
    telegramRuntime.pending.delete(sessionKey);
    return;
  }
  if (pending) {
    const scope = pending.taskId ? 'automation' : telegramLegacyScope(pending.action || '', null);
    if (!scope || !telegramMenuAllowed(settings, scope) || !telegramCanOperate(state, settings, from, chat)
      || (pending.taskId && !settings.automationTaskIds?.includes(pending.taskId))) {
      telegramRuntime.pending.delete(sessionKey);
      return telegramPermissionDenied(token, chatId);
    }
  }
  if (pending?.awaitingHosts && text) {
    const hosts = [...new Set(text.split(/[\s,，;；]+/).filter(Boolean))].slice(0, 5000);
    pending.hosts = hosts; pending.awaitingHosts = false;
    telegramRuntime.pending.set(sessionKey, pending);
    const preview = await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已接收 ${hosts.length} 个地址，确认执行？`, reply_markup: { inline_keyboard: [[{ text: '确认执行', callback_data: 'confirm:yes' }, { text: '取消', callback_data: 'cancel:no' }]] } });
    pending.confirmMessageId = preview.message_id;
    return;
  }
  if (pending?.action === 'pool_create_name' && text) {
    const probes = (state.probes || []).filter(probe => probe.enabled !== false && probe.status !== 'revoked');
    if (!probes.length) {
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: '请先在网页添加有效探针，再创建备用池。', reply_markup: telegramCancelButtons('menu:pools') });
      return;
    }
    pending.action = 'pool_create_probes'; pending.poolName = text.slice(0, 200); pending.expiresAt = Date.now() + 10 * 60 * 1000;
    pending.probeChoices = probes.slice(0, 50).map(probe => probe.id);
    telegramRuntime.pending.set(sessionKey, pending);
    await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `备用池名称：${pending.poolName}\n请选择检测探针（必选，最多 20 个），发送序号，多个用空格分隔。请确认探针支持池内 IPv4 / IPv6 网络。\n${probes.slice(0, 50).map((probe, index) => `${index + 1}. ${probe.name}`).join('\n')}`, reply_markup: telegramCancelButtons('menu:pools') });
    return;
  }
  if (pending?.action === 'pool_create_probes' && text) {
    const choices = [...new Set(text.split(/[,，\s]+/).filter(Boolean).map(Number))];
    const probeIds = choices.map(choice => Number.isInteger(choice) && choice > 0 ? pending.probeChoices[choice - 1] : undefined);
    if (!probeIds.length || probeIds.length > 20 || probeIds.some(id => !id || !state.probes.some(probe => probe.id === id && probe.enabled !== false && probe.status !== 'revoked'))) {
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: '请选择 1–20 个有效的探针序号。', reply_markup: telegramCancelButtons('menu:pools') });
      return;
    }
    pending.action = 'pool_create_ips'; pending.probeIds = probeIds; pending.expiresAt = Date.now() + 10 * 60 * 1000;
    telegramRuntime.pending.set(sessionKey, pending);
    await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `备用池名称：${pending.poolName}\n请发送初始 IP，每行一个。`, reply_markup: telegramCancelButtons('menu:pools') });
    return;
  }
  if (pending?.action === 'pool_alert' && text) {
    try {
      const disabled = text === '关闭';
      const thresholds = disabled ? [] : [...new Set(text.split(/[,，\s]+/).map(Number).filter((item) => Number.isInteger(item) && item >= 0 && item <= 100000))].sort((a, b) => b - a).slice(0, 30);
      if (!disabled && !thresholds.length) throw new Error('请输入有效的非负整数预警数量');
      orchestrationDeps.updateState((draft) => {
        const pool = draft.ipPools.find((item) => item.id === pending.poolId);
        if (!pool) throw new Error('备用池不存在');
        pool.alertEnabled = !disabled;
        pool.alertThresholds = thresholds;
        pool.alertBotIds = [settings.id];
        pool.updatedAt = new Date().toISOString();
        return draft;
      });
      telegramRuntime.pending.delete(sessionKey);
      return sendTelegramPool(token, chatId, readState(), pending.poolId);
    } catch (error) {
      return telegramCall(token, 'sendMessage', { chat_id: chatId, text: error.message, reply_markup: telegramCancelButtons('menu:pools') });
    }
  }
  if (pending?.action === 'dns_create_domain' && text) {
    try {
      const domain = normalizeTelegramDomain(text);
      pending.action = 'dns_create_type'; pending.domain = domain; pending.expiresAt = Date.now() + 10 * 60 * 1000;
      telegramRuntime.pending.set(sessionKey, pending);
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `域名：${domain}\n选择记录类型：`, reply_markup: { inline_keyboard: [[{ text: 'A', callback_data: 'dns_type:A' }, { text: 'AAAA', callback_data: 'dns_type:AAAA' }], [{ text: 'CNAME', callback_data: 'dns_type:CNAME' }, { text: 'TXT', callback_data: 'dns_type:TXT' }], [{ text: 'NS', callback_data: 'dns_type:NS' }, { text: 'CAA', callback_data: 'dns_type:CAA' }], [{ text: '取消', callback_data: 'cancel:dns' }]] } });
    } catch (error) {
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: error.message, reply_markup: telegramCancelButtons('menu:dns') });
    }
    return;
  }
  if (pending?.action === 'dns_create_values' && text) {
    try {
      let values;
      if (['A', 'AAAA'].includes(pending.recordType)) {
        values = parseIpBatch(text);
        const family = pending.recordType === 'AAAA' ? 6 : 4;
        if (values.some((address) => net.isIP(address) !== family)) throw new Error(`${pending.recordType} 记录的地址类型不匹配`);
      } else {
        values = [...new Set(text.split(/\n+/).map((item) => item.trim()).filter(Boolean))].slice(0, pending.recordType === 'CNAME' ? 1 : 5000);
        if (!values.length) throw new Error('请至少输入一个记录值');
        if (pending.recordType === 'CNAME') values[0] = normalizeTelegramDomain(values[0]);
      }
      pending.values = values; pending.action = 'dns_create_confirm'; pending.expiresAt = Date.now() + 10 * 60 * 1000;
      telegramRuntime.pending.set(sessionKey, pending);
      const preview = await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `确认新建解析？\n${pending.domain} · ${pending.recordType}\n记录值：${values.length}`, reply_markup: { inline_keyboard: [[{ text: '确认新建', callback_data: 'dns_create_confirm:yes' }, { text: '取消', callback_data: 'cancel:dns' }]] } });
      pending.confirmMessageId = preview.message_id;
    } catch (error) {
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: error.message, reply_markup: telegramCancelButtons('menu:dns') });
    }
    return;
  }
  if (pending?.action && text) {
    try {
      const addresses = parseIpBatch(text);
      if (['dns_add', 'dns_replace'].includes(pending.action)) {
        const binding = state.dnsBindings.find((item) => item.id === pending.bindingId);
        const family = binding?.recordType === 'AAAA' ? 6 : 4;
        if (!binding || addresses.some((address) => net.isIP(address) !== family)) throw new Error(`${binding?.recordType || 'DNS'} 记录的地址类型不匹配`);
      }
      pending.addresses = addresses;
      telegramRuntime.pending.set(sessionKey, pending);
      const preview = await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `已识别 ${addresses.length} 个 IP，确认写入？`, reply_markup: { inline_keyboard: [[{ text: '确认写入', callback_data: 'confirm_write:yes' }, { text: '取消', callback_data: 'cancel:root' }]] } });
      pending.confirmMessageId = preview.message_id;
    } catch (error) {
      await telegramCall(token, 'sendMessage', { chat_id: chatId, text: error.message, reply_markup: telegramCancelButtons('menu:root') });
    }
  }
}

async function sendTelegramMenu(token, chatId, settings) {
  const button = (scope, text, callback) => telegramMenuAllowed(settings, scope) ? { text, callback_data: callback } : null;
  const rows = [
    [button('overview', '总览', 'menu:overview'), button('incidents', '故障事件', 'menu:incidents')],
    [button('probes', '探针管理', 'menu:probes'), button('pools', 'IP 资产', 'menu:assets')],
    [button('pools', '备用 IP 池', 'menu:pools'), button('dns', '解析管理', 'menu:dns')],
    [button('automation', '自动化任务管理', 'menu:automation')]
  ].map((row) => row.filter(Boolean)).filter((row) => row.length);
  await telegramCall(token, 'sendMessage', {
    chat_id: chatId,
    text: 'NuroSSH 操作菜单',
    reply_markup: { inline_keyboard: rows }
  });
}

function telegramOverview(state) {
  const activeIncidents = (state.incidents || []).filter((item) => !['succeeded', 'recovered', 'rolled_back', 'cancelled', 'done'].includes(item.status)).length;
  const onlineProbes = (state.probes || []).filter((item) => item.status === 'online').length;
  const availableIps = (state.ipAssets || []).filter((item) => item.enabled !== false && item.health !== 'unhealthy').length;
  return `系统总览\n在线探针：${onlineProbes}\n活动故障：${activeIncidents}\nIP 资产：${state.ipAssets?.length || 0}\n可用 IP：${availableIps}\nDNS 绑定：${state.dnsBindings?.length || 0}`;
}

function telegramOverviewButtons() {
  return { inline_keyboard: [[{ text: '刷新', callback_data: 'menu:overview' }, { text: '打开菜单', callback_data: 'menu:root' }]] };
}

async function sendTelegramIncidents(token, chatId, state) {
  const incidents = (state.incidents || []).slice(0, 12);
  const text = incidents.length ? `故障事件（${incidents.length}）\n` + incidents.map((item, index) => `${index + 1}. ${item.targetName} · ${STATUS_LABELS[item.status] || item.status}`).join('\n') : '当前没有故障事件';
  const buttons = incidents.map((item) => ([{ text: `${item.targetName} · ${STATUS_LABELS[item.status] || item.status}`, callback_data: `incident:${item.id}` }]));
  await telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...buttons, [{ text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramProbes(token, chatId, state) {
  const probes = (state.probes || []).slice(0, 20);
  const guards = (state.dnsGuards || []).slice(0, 20);
  const probeText = probes.length ? probes.map((item) => `${item.name} · ${STATUS_LABELS[item.status] || item.status} · ${item.region || '未设置地区'}`).join('\n') : '暂无探针节点';
  const guardText = guards.length ? guards.map((item) => `${item.name} · ${STATUS_LABELS[item.status] || item.status} · ${item.currentValues?.length || 0} IP`).join('\n') : '暂无 DNS 守护';
  const guardButtons = guards.map((item) => ([{ text: `${item.enabled === false ? '暂停' : '运行'} · ${item.name}`, callback_data: `guard:${item.id}` }]));
  await telegramCall(token, 'sendMessage', { chat_id: chatId, text: `探针节点\n${probeText}\n\nDNS 守护\n${guardText}`, reply_markup: { inline_keyboard: [...guardButtons, [{ text: '刷新', callback_data: 'menu:probes' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramGuard(token, chatId, state, guardId, notice = '') {
  const guard = state.dnsGuards?.find((item) => item.id === guardId);
  if (!guard) return;
  const values = (guard.currentValues || []).slice(0, 30);
  const text = `${notice ? `${notice}\n\n` : ''}DNS 守护：${guard.name}\n状态：${guard.enabled === false ? '已暂停' : (STATUS_LABELS[guard.status] || guard.status)}\n记录：${guard.domain} · ${guard.recordType}\n活动 IP：${guard.currentValues?.length || 0} / ${guard.maxActiveIps || 50}\n探针：${guard.probeIds?.length || 0}\n来源：${guard.sources?.length || 0}\n最近检查：${guard.lastCheckAt ? new Date(guard.lastCheckAt).toLocaleString('zh-CN', { hour12: false }) : '尚未检查'}\n\n${values.join('\n') || guard.message || '尚未读取到服务商记录'}`;
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: '立即检查', callback_data: `guard_check:${guard.id}` }, { text: guard.enabled === false ? '启用' : '暂停', callback_data: `guard_toggle_confirm:${guard.id}` }], [{ text: '返回探针管理', callback_data: 'menu:probes' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramAssets(token, chatId, state) {
  const assets = (state.ipAssets || []).slice(0, 20);
  const text = assets.length ? `IP 资产（${state.ipAssets.length}）\n${assets.map((item) => `${item.address} · ${STATUS_LABELS[item.health] || item.health}`).join('\n')}` : '当前没有 IP 资产';
  await telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: '批量添加 IP', callback_data: 'asset_add:new' }], [{ text: '刷新', callback_data: 'menu:assets' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramPools(token, chatId, state) {
  const pools = (state.ipPools || []).slice(0, 20);
  const text = pools.length ? `备用 IP 池\n${pools.map((item) => `${item.name} · ${item.assetIds?.length || 0} 个 IP · ${item.enabled === false ? '已停用' : '可分配'}`).join('\n')}` : '当前没有备用 IP 池';
  const buttons = pools.map((item) => ([{ text: `${item.enabled === false ? '暂停' : '运行'} · ${item.name} · ${item.assetIds?.length || 0} IP`, callback_data: `pool:${item.id}` }]));
  await telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...buttons, [{ text: '新建备用池', callback_data: 'pool_create:new' }], [{ text: '刷新', callback_data: 'menu:pools' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramPool(token, chatId, state, poolId) {
  const pool = state.ipPools?.find((item) => item.id === poolId);
  if (!pool) return;
  const addresses = (pool.assetIds || []).map((id) => state.ipAssets.find((item) => item.id === id)?.address).filter(Boolean);
  const text = `备用池：${pool.name}\n状态：${pool.enabled === false ? '已停用' : '可分配'}\nIP 数量：${addresses.length}\n取用方式：${pool.allocationMode === 'all' ? '全部取用' : pool.allocationMode === 'count' ? `取 ${pool.allocationCount} 个` : '一次取一个'}\n库存预警：${pool.alertEnabled ? (pool.alertThresholds || []).join('、') || '未设置' : '已关闭'}\n\n${addresses.slice(0, 30).join('\n') || '暂无 IP'}`;
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [[{ text: '批量加入 IP', callback_data: `pool_add:${pool.id}` }, { text: '修改预警', callback_data: `pool_alert:${pool.id}` }], [{ text: pool.enabled === false ? '启用备用池' : '暂停备用池', callback_data: `pool_toggle_confirm:${pool.id}` }], [{ text: '返回备用池', callback_data: 'menu:pools' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramDns(token, chatId, state) {
  const bindings = (state.dnsBindings || []).slice(0, 20);
  const text = bindings.length ? `解析绑定\n${bindings.map((item) => `${telegramShortText(item.name, 50)} · ${telegramShortText(item.domain, 90)} · ${item.recordType}`).join('\n')}` : '当前没有解析绑定';
  const buttons = bindings.map((item) => ([{ text: `${item.domain} · ${item.recordType}`, callback_data: `dns:${item.id}` }]));
  await telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...buttons, [{ text: '新建解析', callback_data: 'dns_create:new' }], [{ text: '刷新', callback_data: 'menu:dns' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramDnsBinding(token, chatId, state, bindingId) {
  const binding = state.dnsBindings?.find((item) => item.id === bindingId);
  if (!binding) return;
  const account = state.dnsAccounts?.find((item) => item.id === binding.accountId);
  const layout = dnsRecordLayout(account?.provider);
  const values = binding.managedValues?.length ? binding.managedValues : binding.backupIps || [];
  const text = `解析绑定：${telegramShortText(binding.name, 100)}\n域名：${binding.domain}\n类型：${binding.recordType}\n记录值：${values.length}\n供应商写入：${layout === 'recordset' ? '一个记录集，多值' : '多条同名记录，每条一个值'}\n最近同步：${binding.lastSyncAt ? new Date(binding.lastSyncAt).toLocaleString('zh-CN', { hour12: false }) : '尚未同步'}\n\n${telegramValuePreview(values)}`;
  const editRow = ['A', 'AAAA'].includes(binding.recordType) ? [[{ text: '添加 IP', callback_data: `dns_add:${binding.id}` }, { text: '替换全部 IP', callback_data: `dns_replace:${binding.id}` }]] : [];
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...editRow, [{ text: '读取远端', callback_data: `dns_sync:${binding.id}` }], [{ text: '返回解析', callback_data: 'menu:dns' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramAutomation(token, chatId, state, settings) {
  const tasks = telegramAutomationTasks(state, settings);
  const buttons = telegramButtons(tasks, 'task');
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text: tasks.length ? '自动化任务管理\n选择任务后输入批量 IP 执行。' : '当前没有关联的自动化任务', reply_markup: { inline_keyboard: [...buttons, [{ text: '执行记录', callback_data: 'menu:runs' }], [{ text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramAutomationRuns(token, chatId, state) {
  const runs = (state.automationRuns || []).slice(0, 20);
  const buttons = runs.map((item) => ([{ text: `${item.taskName} · ${STATUS_LABELS[item.status] || item.status}`, callback_data: `run:${item.id}` }]));
  const text = runs.length ? `自动化执行记录（${runs.length}）` : '当前没有自动化执行记录';
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...buttons, [{ text: '返回任务', callback_data: 'menu:automation' }, { text: '返回菜单', callback_data: 'menu:root' }]] } });
}

async function sendTelegramAutomationRun(token, chatId, state, runId) {
  const live = commandJobs.get(runId);
  const stored = state.automationRuns?.find((item) => item.id === runId);
  if (!live && !stored) return;
  const total = live?.results.length ?? stored.total;
  const ok = live?.results.filter((item) => item.ok).length ?? stored.ok;
  const failed = live?.results.filter((item) => item.status === 'error').length ?? stored.error;
  const running = live?.results.filter((item) => ['queued', 'running', 'awaiting_input'].includes(item.status)).length ?? 0;
  const text = `自动化：${live?.taskName || stored.taskName}\n状态：${live?.status || stored.status}\n总数：${total}\n成功：${ok}\n失败：${failed}\n执行中：${running}`;
  const actions = live && live.status !== 'done' ? [[{ text: '取消任务', callback_data: `canceljob:${live.id}` }]] : [];
  return telegramCall(token, 'sendMessage', { chat_id: chatId, text, reply_markup: { inline_keyboard: [...actions, [{ text: '刷新', callback_data: `run:${runId}` }], [{ text: '返回记录', callback_data: 'menu:runs' }]] } });
}

function telegramBackButtons(callback) { return { inline_keyboard: [[{ text: '返回', callback_data: callback }]] }; }
function telegramCancelButtons(section) { return { inline_keyboard: [[{ text: '取消', callback_data: `cancel:${String(section).replace(/^menu:/, '')}` }]] }; }
function telegramCanOperate(state, settings, from, chat) { return ['owner', 'admin', 'operator'].includes(resolveTelegramRole(state, settings, from, chat)); }
function telegramPermissionDenied(token, chatId) { return telegramCall(token, 'sendMessage', { chat_id: chatId, text: '当前用户没有写入权限。', reply_markup: telegramBackButtons('menu:root') }); }
function telegramShortText(value, max) { const text = String(value || ''); return text.length > max ? `${text.slice(0, max - 1)}…` : text; }
function telegramValuePreview(values) {
  const lines = [];
  let length = 0;
  for (const value of values || []) {
    const line = telegramShortText(value, 240);
    if (lines.length >= 20 || length + line.length > 3000) break;
    lines.push(line); length += line.length + 1;
  }
  return lines.join('\n') || '暂无记录值';
}
function normalizeTelegramDomain(value) {
  const domain = String(value || '').trim().toLowerCase().replace(/\.$/, '');
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(domain)) throw new Error('域名格式不正确');
  return domain;
}

const STATUS_LABELS = { online: '在线', offline: '离线', pending: '待接入', revoked: '已吊销', healthy: '正常', unhealthy: '异常', down: '故障', observing: '观察中', checking: '检查中', waiting_probe: '等待探针', waiting_ip: '等待可用 IP', replaced: '已完成补位', degraded: '容量不足', error: '执行异常', waiting_for_ip: '等待备用 IP', recovered: '目标已恢复', pending_approval: '待确认', queued: '等待执行', allocating: '分配 IP', automating: '执行任务', dns_updating: '更新 DNS', verifying: '验证中', stabilizing: '等待 DNS 生效', discarded: '检测不可用，已丢弃', succeeded: '已完成', failed: '失败', rolled_back: '已回滚' };

function resolveTelegramRole(state, settings, from, chat) {
  const userId = String(from?.id || '');
  const botRole = settings.roles?.[userId];
  if (botRole) return botRole;
  if (settings.userIds?.includes(userId)) return 'operator';
  if (chat && settings.roles?.[String(chat.id)]) return settings.roles[String(chat.id)];
  return 'viewer';
}

function updateIncidentFromTelegram(id, status, message) {
  let updated = false;
  orchestrationDeps.updateState((draft) => {
    const incident = draft.incidents.find((item) => item.id === id);
    if (incident && ['pending_approval', 'failed', 'observing'].includes(incident.status)) {
      Object.assign(incident, { status, message, updatedAt: new Date().toISOString() });
      updated = true;
    }
    return draft;
  });
  return updated;
}

async function rollbackIncidentFromTelegram(id) {
  return rollbackIncident(id, orchestrationDeps, 'telegram');
}

function scheduleTelegramProgress(chatId, messageId, jobId, token, authorization = null) {
  const key = `${authorization?.botId || token}:${chatId}:${messageId}`;
  if (telegramRuntime.progressTimers.has(key)) clearInterval(telegramRuntime.progressTimers.get(key));
  let busy = false;
  let lastText = '';
  const timer = setInterval(async () => {
    if (busy) return;
    if (authorization) {
      const settings = readState(['telegramBots']).telegramBots.find((bot) => bot.id === authorization.botId);
      if (!telegramAuthorized(settings, authorization.from, authorization.chat) || !telegramMenuAllowed(settings, 'automation') || !settings.automationTaskIds?.includes(authorization.taskId)) {
        clearInterval(timer); telegramRuntime.progressTimers.delete(key); return;
      }
    }
    const job = commandJobs.get(jobId);
    if (!job) { clearInterval(timer); telegramRuntime.progressTimers.delete(key); return; }
    const counts = { total: job.results.length, ok: job.results.filter((item) => item.ok).length, error: job.results.filter((item) => item.status === 'error').length, running: job.results.filter((item) => ['queued', 'running', 'awaiting_input'].includes(item.status)).length };
    const title = job.status === 'done' ? (job.cancelled ? '⏹️ 自动化任务已取消' : '✅ 自动化任务已完成') : '⚙️ 自动化任务执行中';
    const taskLabel = String(job.taskName || '未命名任务').replace(/[\r\n\t]+/g, ' ').slice(0, 240);
    const text = [title, '━━━━━━━━━━━━', `📌 任务：${taskLabel}`,
      `📊 总数：${counts.total}`, `✅ 成功：${counts.ok}`, `❌ 失败：${counts.error}`, `⏳ 执行中：${counts.running}`].join('\n');
    const done = job.status === 'done';
    if (text === lastText && !done) return;
    busy = true;
    try {
      await telegramCall(token, 'editMessageText', { chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true, reply_markup: done ? { inline_keyboard: [] } : { inline_keyboard: [[{ text: '取消任务', callback_data: `canceljob:${job.id}` }]] } });
      lastText = text;
    } catch (_error) { /* stale message */ }
    finally { busy = false; }
    if (done) { clearInterval(timer); telegramRuntime.progressTimers.delete(key); }
  }, 2500);
  telegramRuntime.progressTimers.set(key, timer);
}

function restartTelegramPolling() {
  telegramRuntime.generation += 1;
  const generation = telegramRuntime.generation;
  if (telegramRuntime.timer) { clearTimeout(telegramRuntime.timer); telegramRuntime.timer = null; }
  const state = readState();
  const botConfigs = (state.telegramBots || []).filter((bot) => bot.enabled && bot.tokenEnc);
  if (!botConfigs.length) return;
  const poll = async () => {
    await Promise.all(botConfigs.map(async (settings) => {
      let token = '';
      try { token = decryptSecret(settings.tokenEnc); } catch (_error) { return; }
      const menuSignature = JSON.stringify([settings.menuScopeVersion, settings.menuScopes]);
      if (telegramRuntime.configuredTokens?.get(token) !== menuSignature) {
        telegramRuntime.configuredTokens ||= new Map();
        try {
          await configureTelegramMenu(token, settings);
          telegramRuntime.configuredTokens.set(token, menuSignature);
        } catch (_error) { /* retry on the next poll */ }
      }
      const offset = telegramRuntime.offsets.get(settings.id) || 0;
      try {
        const updates = await telegramCall(token, 'getUpdates', { offset, timeout: 4, allowed_updates: ['message', 'callback_query'] });
        for (const update of updates) {
          if (generation !== telegramRuntime.generation) return;
          telegramRuntime.offsets.set(settings.id, update.update_id + 1);
          await handleTelegramUpdate(update, token, settings);
        }
      } catch (_error) { /* retry below */ }
    }));
    if (generation === telegramRuntime.generation) telegramRuntime.timer = setTimeout(poll, 1000);
  };
  poll();
}

async function configureTelegramMenu(token, settings) {
  const commands = [
    { command: 'menu', description: '打开操作菜单' },
    { command: 'status', description: '系统总览', scope: 'overview' },
    { command: 'guards', description: 'DNS 守护', scope: 'guards' },
    { command: 'dynamic', description: '动态 IP 守护', scope: 'dynamic' },
    { command: 'webhooks', description: 'Webhook 任务', scope: 'webhooks' },
    { command: 'renewals', description: '续费管理', scope: 'renewals' },
    { command: 'probes', description: '探针与检查', scope: 'probes' },
    { command: 'targets', description: '检查目标', scope: 'targets' },
    { command: 'policies', description: '切换策略', scope: 'policies' },
    { command: 'assets', description: 'IP 资产', scope: 'assets' },
    { command: 'run', description: '自动化任务', scope: 'automation' },
    { command: 'incidents', description: '故障事件', scope: 'incidents' },
    { command: 'pools', description: '备用 IP 池', scope: 'pools' },
    { command: 'dns', description: '解析管理', scope: 'dns' }
  ].filter((item) => !item.scope || telegramMenuAllowed(settings, item.scope)).map(({ scope, ...item }) => item);
  await telegramCall(token, 'setMyCommands', { commands });
  await telegramCall(token, 'setChatMenuButton', { menu_button: { type: 'commands' } });
}

function startInteractiveCommandSession(job, resultItem, serverItem, proxies, encryptionKeyHex, executionAttempt = 1) {
  if (job.cancelled) return;
  const proxy = proxies.find((item) => item.id === serverItem.proxyId) || null;
  let serverPassword = '';
  let proxyPassword = '';
  try {
    serverPassword = getStoredSecretValue(serverItem, encryptionKeyHex);
    proxyPassword = proxy ? getStoredSecretValue(proxy, encryptionKeyHex) : '';
  } catch (error) {
    Object.assign(resultItem, {
      ok: false,
      status: 'error',
      error: job.type === 'automation' ? `无法读取 SSH 凭证（第 ${executionAttempt} 次尝试）：${error.message || '密码无法解密，请重新保存密码'}` : error.message || '密码无法解密，请重新保存密码',
      failedAt: new Date().toISOString(),
      awaitingInput: false
    });
    refreshCommandJobStatus(job);
    return;
  }

  const ssh = new SSHClient();
  const runtime = {
    ssh,
    serverId: resultItem.serverId,
    shellStream: null,
    clients: new Set(),
    awaitingTimer: null,
    closeTimer: null,
    executionTimer: null,
    closed: false,
    cancelRequested: false,
    tailText: '',
    commandDispatched: false
  };
  const pendingClients = job.pendingClients.get(resultItem.serverId);
  if (pendingClients?.size) {
    runtime.clients = new Set(pendingClients);
    job.pendingClients.delete(resultItem.serverId);
  }
  job.sessions.set(resultItem.serverId, runtime);
  resultItem.status = 'running';

  const finalizeRuntime = () => {
    if (runtime.closed) {
      return;
    }
    runtime.closed = true;
    if (runtime.awaitingTimer) {
      clearTimeout(runtime.awaitingTimer);
      runtime.awaitingTimer = null;
    }
    if (runtime.closeTimer) {
      clearTimeout(runtime.closeTimer);
      runtime.closeTimer = null;
    }
    if (runtime.executionTimer) {
      clearTimeout(runtime.executionTimer);
      runtime.executionTimer = null;
    }
    if (runtime.shellStream) {
      runtime.shellStream.end();
      runtime.shellStream = null;
    }
    ssh.end();
    broadcastCommandSession(runtime, { type: 'closed' });
  };
  runtime.finish = finalizeRuntime;

  const markRuntimeError = (message) => {
    if (job.cancelled || runtime.cancelRequested) {
      return;
    }
    if (resultItem.status === 'done' || resultItem.status === 'error') {
      return;
    }
    Object.assign(resultItem, {
      ok: false,
      status: 'error',
      error: message || '执行失败',
      failedAt: new Date().toISOString(),
      awaitingInput: false
    });
    if (!resultItem.stdout) {
      resultItem.stdout = `[系统] ${resultItem.error}\r\n`;
    }
    broadcastCommandSession(runtime, { type: 'state', status: resultItem.status, awaitingInput: false });
    refreshCommandJobStatus(job);
  };

  const connectOptions = buildConnectOptions(serverItem, serverPassword);
  let proxyReady = !proxy;
  let sshReady = false;
  const connectWithSocket = (socket) => {
    if (job.cancelled || runtime.cancelRequested || runtime.closed) {
      socket?.destroy();
      return;
    }
    ssh.connect(socket ? { ...connectOptions, sock: socket } : connectOptions);
  };

  if (proxy) {
    createProxySocket({ ...proxy, password: proxyPassword }, serverItem.host, serverItem.port, connectOptions.readyTimeout)
      .then((socket) => { proxyReady = true; connectWithSocket(socket); })
      .catch((error) => {
        markRuntimeError(`代理连接失败: ${error.message}`);
        finalizeRuntime();
      });
  } else {
    connectWithSocket(null);
  }

  runtime.stepTimeout = Math.min(3600, Math.max(1, Number(job.stepTimeout) || 120));
  resultItem.retryAttempt = Number(resultItem.retryAttempt) || 0;

  ssh.on('ready', () => {
    if (job.cancelled || runtime.cancelRequested || runtime.closed) return finalizeRuntime();
    sshReady = true;
    ssh.shell(
      {
        cols: 120,
        rows: 36,
        term: 'xterm-256color'
      },
      (error, stream) => {
        if (job.cancelled || runtime.cancelRequested || runtime.closed) {
          stream?.end();
          finalizeRuntime();
          return;
        }
        if (error) {
          markRuntimeError(error.message || '终端打开失败');
          finalizeRuntime();
          return;
        }

        runtime.shellStream = stream;
        broadcastCommandSession(runtime, { type: 'ready' });

        stream.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          appendCommandRuntimeOutput(job, runtime, resultItem, text);
        });
        stream.stderr?.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          appendCommandRuntimeOutput(job, runtime, resultItem, text);
        });
        stream.on('close', () => {
          runtime.shellStream = null;
          if (resultItem.status !== 'done' && resultItem.status !== 'error') {
            markRuntimeError('连接已关闭');
          }
          finalizeRuntime();
        });

        setTimeout(() => {
          if (!runtime.shellStream || runtime.closed || runtime.commandDispatched || job.cancelled || runtime.cancelRequested) {
            return;
          }
          runtime.commandDispatched = true;
          runtime.shellStream.write(buildInteractiveCommandScript(job.command));
          if (job.type === 'automation') {
            runtime.executionTimer = setTimeout(() => {
              if (!['done', 'error'].includes(resultItem.status)) {
                markRuntimeError(`执行超时（${runtime.stepTimeout} 秒）`);
                finalizeRuntime();
              }
            }, runtime.stepTimeout * 1000);
          }
          scheduleAwaitingInputCheck(job, runtime, resultItem);
        }, 120);
      }
    );
  });

  ssh.on('error', (error) => {
    const definitelyBeforeExecution = job.type === 'automation' && !sshReady && proxyReady && !runtime.commandDispatched
      && !job.cancelled && error.level !== 'client-authentication'
      && resultItem.retryAttempt < (Number(job.retryCount) || 0);
    if (definitelyBeforeExecution) {
      const attempt = (resultItem.executionAttempt || executionAttempt) + 1;
      const clients = new Set([...runtime.clients].filter(client => client.readyState === client.OPEN));
      if (clients.size) job.pendingClients.set(resultItem.serverId, clients);
      resultItem.retryAttempt += 1;
      resultItem.executionAttempt = attempt;
      resultItem.status = 'running';
      resultItem.ok = false;
      resultItem.error = '';
      resultItem.stdout = '';
      resultItem.stderr = '';
      resultItem.exitCode = null;
      runtime.closed = true;
      try { ssh.destroy(); } catch (_error) { /* best effort */ }
      setTimeout(() => {
        if (job.cancelled || resultItem.status !== 'running' || resultItem.executionAttempt !== attempt) return;
        startInteractiveCommandSession(job, resultItem, serverItem, proxies, encryptionKeyHex, attempt);
      }, Math.min(5000, 600 * resultItem.retryAttempt));
      return;
    }
    markRuntimeError(error.message || 'SSH 连接失败');
  });

  ssh.on('close', () => {
    if (!runtime.closed && resultItem.status !== 'done' && resultItem.status !== 'error') {
      markRuntimeError('连接已关闭');
    }
    finalizeRuntime();
  });
  ssh.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
    const prompt = String(prompts[0]?.prompt || '').toLowerCase();
    if (prompts.length === 1 && !prompts[0].echo && /pass(word|phrase)/.test(prompt) && serverPassword) finish([serverPassword]);
    else finish([]);
  });
}

function appendCommandRuntimeOutput(job, runtime, resultItem, text) {
  const output = resultItem.stdout + text;
  if (output.length > COMMAND_HISTORY_LIMIT) resultItem.outputTruncated = true;
  resultItem.stdout = output.slice(-COMMAND_HISTORY_LIMIT);
  // Preserve raw marker bytes across SSH chunks, independently of the short
  // human-readable prompt tail. Scan only new output plus the marker overlap.
  const markerText = (runtime.markerTail || '') + text;
  const exitCode = extractCommandExitCode(markerText);
  runtime.markerTail = markerText.slice(-100);
  runtime.tailText = `${runtime.tailText}${stripAnsi(String(text || ''))}`.slice(-1200);
  broadcastCommandSession(runtime, { type: 'output', data: text });

  if (resultItem.status === 'done' || resultItem.status === 'error') return;
  if (exitCode !== null) {
    resultItem.stdout = stripCommandExitMarker(resultItem.stdout);
    runtime.markerTail = '';
    finalizeCommandResult(job, runtime, resultItem, exitCode);
    return;
  }

  if (job.type === 'automation' && runtime.shellStream && !runtime.closed) {
    if (runtime.awaitingAutomationResponder) return;
    const responderIndex = Number(runtime.automationResponderIndex) || 0;
    const responder = job.automationResponders?.[responderIndex];
    if (responder && runtime.tailText.toLowerCase().includes(responder.waitText.toLowerCase())) {
      runtime.automationResponderIndex = responderIndex + 1;
      runtime.tailText = '';
      if (responder.action === 'finish') {
        finalizeCommandResult(job, runtime, resultItem, 0);
        runtime.finish?.();
        return;
      } else if (responder.action === 'ctrl_c') {
        writeCommandSessionInput(job, runtime, resultItem, '\u0003');
      } else if (responder.inputMode === 'per-server') {
        resultItem.status = 'awaiting_input';
        resultItem.awaitingInput = true;
        resultItem.inputRequestCount += 1;
        runtime.awaitingAutomationResponder = responder;
        broadcastCommandSession(runtime, { type: 'state', status: resultItem.status, awaitingInput: true, inputMode: 'per-server' });
        refreshCommandJobStatus(job);
        return;
      } else {
        writeCommandSessionInput(job, runtime, resultItem, normalizeCommandInput(responder.input));
      }
    }
  }

  if (tryFinalizeCommandResult(job, runtime, resultItem)) {
    return;
  }

  if (resultItem.status !== 'done' && resultItem.status !== 'error') {
    resultItem.status = 'running';
    resultItem.awaitingInput = false;
    scheduleAwaitingInputCheck(job, runtime, resultItem);
  }
}

function scheduleAwaitingInputCheck(job, runtime, resultItem) {
  if (runtime.awaitingTimer) {
    clearTimeout(runtime.awaitingTimer);
  }
  if (resultItem.status === 'done' || resultItem.status === 'error' || runtime.closed) {
    return;
  }

  runtime.awaitingTimer = setTimeout(() => {
    if (resultItem.status !== 'running' || runtime.closed) {
      return;
    }
    if (!looksLikeInteractivePrompt(runtime.tailText, job.interactiveKeywords)) {
      return;
    }
    resultItem.status = 'awaiting_input';
    resultItem.awaitingInput = true;
    resultItem.inputRequestCount += 1;
    broadcastCommandSession(runtime, { type: 'state', status: resultItem.status, awaitingInput: true });
    refreshCommandJobStatus(job);
  }, 1300);
}

function refreshCommandJobStatus(job) {
  const unfinished = job.results.some((item) => !['done', 'error'].includes(item.status));
  if (unfinished) {
    job.status = 'running';
    return;
  }
  if (job.status === 'done') {
    return;
  }
  job.status = 'done';
  job.finishedAt = new Date().toISOString();
  if (job.cleanupTimer) {
    clearTimeout(job.cleanupTimer);
  }
  job.cleanupTimer = setTimeout(() => {
    commandJobs.delete(job.id);
  }, 1000 * 60 * 10);
}

function cancelCommandJob(job) {
  job.cancelled = true;
  job.status = 'done';
  job.finishedAt = new Date().toISOString();
  if (job.cleanupTimer) {
    clearTimeout(job.cleanupTimer);
    job.cleanupTimer = null;
  }
  if (job.automationInterval) {
    clearInterval(job.automationInterval);
    job.automationInterval = null;
  }
  job.cleanupTimer = setTimeout(() => commandJobs.delete(job.id), 1000 * 60 * 10);

  for (const resultItem of job.results) {
    if (!['done', 'error'].includes(resultItem.status)) {
      resultItem.status = 'error';
      resultItem.ok = false;
      resultItem.awaitingInput = false;
      resultItem.error = '已取消';
      if (!resultItem.stdout) {
        resultItem.stdout = '[系统] 已取消当前执行任务。\r\n';
      }
    }
  }

  for (const [, runtime] of job.sessions) {
    runtime.cancelRequested = true;
    if (runtime.executionTimer) {
      clearTimeout(runtime.executionTimer);
      runtime.executionTimer = null;
    }
    if (runtime.awaitingTimer) {
      clearTimeout(runtime.awaitingTimer);
      runtime.awaitingTimer = null;
    }
    if (runtime.closeTimer) {
      clearTimeout(runtime.closeTimer);
      runtime.closeTimer = null;
    }
    try {
      runtime.shellStream?.write('\u0003');
      runtime.shellStream?.end('exit\r');
    } catch (_error) {
      // Ignore best-effort cancellation failures.
    }
    try {
      runtime.ssh.end();
    } catch (_error) {
      // Ignore best-effort cancellation failures.
    }
    broadcastCommandSession(runtime, { type: 'state', status: 'error', awaitingInput: false });
    broadcastCommandSession(runtime, { type: 'closed' });
  }

  for (const [, clients] of job.pendingClients) {
    for (const client of clients) {
      if (client.readyState === client.OPEN) {
        client.send(JSON.stringify({ type: 'closed' }));
        client.close();
      }
    }
  }
  if (job.type === 'automation') recordAutomationRun(job);
}

function handleCommandJobConnection(ws, req) {
  const url = new URL(req.url || '', 'http://localhost');
  const jobId = url.searchParams.get('jobId') || '';
  const serverId = url.searchParams.get('serverId') || '';
  const job = commandJobs.get(jobId);
  const resultItem = job?.results.find((item) => item.serverId === serverId) || null;
  const runtime = job?.sessions.get(serverId) || null;

  if (!job || !resultItem) {
    ws.send(JSON.stringify({ type: 'error', message: '执行会话不存在或已过期' }));
    ws.close();
    return;
  }

  if (runtime) {
    runtime.clients.add(ws);
  } else {
    if (!job.pendingClients.has(serverId)) {
      job.pendingClients.set(serverId, new Set());
    }
    job.pendingClients.get(serverId).add(ws);
  }

  ws.on('message', (raw) => {
    if (!sessionSockets.authorized(ws)) return;
    const activeRuntime = job.sessions.get(serverId);
    if (!activeRuntime || !resultItem) {
      return;
    }
    try {
      const message = JSON.parse(String(raw));
      if (message.type === 'input') {
        writeCommandSessionInput(job, activeRuntime, resultItem, String(message.data || ''));
      }
      if (message.type === 'resize' && Number.isFinite(message.cols) && Number.isFinite(message.rows) && activeRuntime.shellStream) {
        activeRuntime.shellStream.setWindow(message.rows, message.cols, 0, 0);
      }
    } catch (_error) {
      writeCommandSessionInput(job, activeRuntime, resultItem, String(raw));
    }
  });

  const cleanupClient = () => {
    runtime?.clients.delete(ws);
    job.pendingClients.get(serverId)?.delete(ws);
  };
  ws.on('close', cleanupClient);
  ws.on('error', cleanupClient);

  ws.send(JSON.stringify({ type: 'ready' }));
  ws.send(JSON.stringify({ type: 'history', data: resultItem.stdout || '' }));
  ws.send(JSON.stringify({
    type: 'state',
    status: resultItem.status,
    awaitingInput: Boolean(resultItem.awaitingInput)
  }));
  if (runtime?.closed) {
    ws.send(JSON.stringify({ type: 'closed' }));
  }
}

function writeCommandSessionInput(job, runtime, resultItem, data) {
  if (!runtime.shellStream || runtime.closed) {
    return;
  }
  if (runtime.awaitingTimer) {
    clearTimeout(runtime.awaitingTimer);
    runtime.awaitingTimer = null;
  }
  if (resultItem.status !== 'done') {
    resultItem.status = 'running';
    resultItem.awaitingInput = false;
  }
  runtime.tailText = '';
  runtime.awaitingAutomationResponder = null;
  runtime.shellStream.write(data);
  broadcastCommandSession(runtime, { type: 'state', status: resultItem.status, awaitingInput: false });
  if (resultItem.status !== 'done') {
    scheduleAwaitingInputCheck(job, runtime, resultItem);
  }
}

function broadcastCommandSession(runtime, payload) {
  let message;
  for (const client of runtime.clients) {
    if (client.readyState === client.OPEN && sessionSockets.authorized(client)) {
      message ??= JSON.stringify(payload);
      client.send(message);
    }
  }
}

function normalizeCommandInput(value) {
  const text = typeof value === 'string' ? value : '';
  if (!text.length) {
    return '\r';
  }
  return /[\r\n]$/.test(text) ? text.replace(/\n/g, '\r') : `${text}\r`;
}

function extractCommandExitCode(text) {
  const match = String(text || '').match(new RegExp(`${COMMAND_EXIT_MARKER}:(-?\\d+)(?=\\r?\\n)`));
  if (!match) {
    return null;
  }
  return Number(match[1]);
}

function stripCommandExitMarker(text) {
  return String(text || '').replace(new RegExp(`\\r?\\n?${COMMAND_EXIT_MARKER}:-?\\d+\\r?\\n?`, 'g'), '\r\n');
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function getLastNonEmptyLine(text) {
  const lines = String(text || '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] || '';
}

function looksLikeShellPromptLine(text) {
  const line = String(text || '').trim();
  return SHELL_PROMPT_PATTERNS.some((pattern) => pattern.test(line));
}

function finalizeCommandResult(job, runtime, resultItem, exitCode) {
  resultItem.exitCode = exitCode;
  resultItem.ok = exitCode === 0;
  resultItem.status = 'done';
  resultItem.error = '';
  resultItem.awaitingInput = false;
  if (runtime?.awaitingTimer) {
    clearTimeout(runtime.awaitingTimer);
    runtime.awaitingTimer = null;
  }
  if (runtime?.executionTimer) {
    clearTimeout(runtime.executionTimer);
    runtime.executionTimer = null;
  }
  broadcastCommandSession(runtime, { type: 'history', data: resultItem.stdout });
  broadcastCommandSession(runtime, { type: 'state', status: resultItem.status, awaitingInput: false });
  refreshCommandJobStatus(job);
}

function tryFinalizeCommandResult(job, runtime, resultItem) {
  if (resultItem.status === 'done' || resultItem.status === 'error') return true;
  if (runtime?.awaitingAutomationResponder) return false;
  const tailSource = runtime ? runtime.tailText : stripAnsi(resultItem.stdout.slice(-1200));
  const lastLine = getLastNonEmptyLine(tailSource);
  if (resultItem.inputRequestCount > 0 && looksLikeShellPromptLine(lastLine)) {
    finalizeCommandResult(job, runtime, resultItem, 0);
    return true;
  }

  return false;
}

function looksLikeInteractivePrompt(text, interactiveKeywords = []) {
  const keywords = Array.isArray(interactiveKeywords)
    ? interactiveKeywords.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
  const lines = String(text || '')
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-8);
  const lastLine = lines[lines.length - 1] || '';
  if (!lastLine) {
    return false;
  }
  if (SHELL_PROMPT_PATTERNS.some((pattern) => pattern.test(lastLine))) {
    return false;
  }
  if (keywords.some((keyword) => keyword && lastLine.includes(keyword))) {
    return true;
  }
  if (lastLine.includes('\u8bf7')) {
    return true;
  }
  return COMMAND_PROMPT_PATTERNS.some((pattern) => pattern.test(lastLine));
}

function buildInteractiveCommandScript(command) {
  const body = String(command || '').replace(/\r/g, '').trimEnd();
  return `__nurossh_run() {\n${body}\n}\n__nurossh_run; __NUROSSH_STATUS=$?; printf '\\n${COMMAND_EXIT_MARKER}:%s\\n' "$__NUROSSH_STATUS"; unset -f __nurossh_run; exit "$__NUROSSH_STATUS"\n`;
}

function sanitizeServerForClient(serverItem) {
  const { password, passwordEnc, ...safe } = serverItem;
  return safe;
}

function sanitizeProxyForClient(proxyItem) {
  const { password, passwordEnc, ...safe } = proxyItem;
  return safe;
}

function normalizeGroup(input = {}) {
  const now = new Date().toISOString();
  return {
    id: input.id || uuidv4(),
    name: String(input.name || '').trim() || '未命名分组',
    note: String(input.note || '').trim(),
    createdAt: input.createdAt || now,
    updatedAt: now
  };
}

function normalizeServer(input = {}) {
  const now = new Date().toISOString();
  return {
    id: input.id || uuidv4(),
    name: String(input.name || '').trim() || '未命名服务器',
    host: String(input.host || '').trim(),
    port: clampPort(input.port),
    username: String(input.username || 'root').trim() || 'root',
    passwordEnc: input.passwordEnc || null,
    groupId: String(input.groupId || 'group-default').trim() || 'group-default',
    proxyId: String(input.proxyId || '').trim(),
    note: String(input.note || '').trim(),
    createdAt: input.createdAt || now,
    updatedAt: now
  };
}

function prepareServerForStorage(input = {}, existing = null, session = null) {
  const base = normalizeServer({
    ...existing,
    ...input,
    id: existing?.id || input.id,
    createdAt: existing?.createdAt || input.createdAt
  });
  const plainPassword = String(input.password || '').trim();
  if (plainPassword) {
    base.passwordEnc = encryptSecret(plainPassword);
  } else if (existing?.passwordEnc) {
    base.passwordEnc = existing.passwordEnc;
  } else if (existing?.password) {
    base.passwordEnc = encryptSecret(existing.password);
  } else {
    base.passwordEnc = null;
  }
  delete base.password;
  return base;
}

function normalizeCommand(input = {}) {
  const now = new Date().toISOString();
  return {
    id: input.id || uuidv4(),
    name: String(input.name || '').trim() || '未命名命令',
    command: String(input.command || '').trim(),
    createdAt: input.createdAt || now,
    updatedAt: now
  };
}

function normalizeProxy(input = {}) {
  const now = new Date().toISOString();
  const type = ['socks5', 'http'].includes(String(input.type || '').trim()) ? input.type : 'http';
  return {
    id: input.id || uuidv4(),
    name: String(input.name || '').trim() || '未命名代理',
    type,
    host: String(input.host || '').trim(),
    port: clampPort(input.port),
    username: String(input.username || '').trim(),
    passwordEnc: input.passwordEnc || null,
    createdAt: input.createdAt || now,
    updatedAt: now
  };
}

function prepareProxyForStorage(input = {}, existing = null, session = null) {
  const base = normalizeProxy({
    ...existing,
    ...input,
    id: existing?.id || input.id,
    createdAt: existing?.createdAt || input.createdAt
  });
  const plainPassword = String(input.password || '').trim();
  if (plainPassword) {
    base.passwordEnc = encryptSecret(plainPassword);
  } else if (existing?.passwordEnc) {
    base.passwordEnc = existing.passwordEnc;
  } else if (existing?.password) {
    base.passwordEnc = encryptSecret(existing.password);
  } else {
    base.passwordEnc = null;
  }
  delete base.password;
  return base;
}

function clampPort(value) {
  const port = Number(value);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    return 22;
  }
  return port;
}

function ensureGroupExists(state, groupId) {
  const exists = state.groups.some((group) => group.id === groupId);
  if (!exists) {
    throw new Error('分组不存在');
  }
}

function ensureProxyExists(state, proxyId) {
  if (!proxyId) {
    return;
  }
  const exists = state.proxies.some((proxy) => proxy.id === proxyId);
  if (!exists) {
    throw new Error('代理不存在');
  }
}

function findGroupByName(state, name) {
  const normalizedName = String(name || '').trim();
  if (!normalizedName) {
    return null;
  }
  return state.groups.find((group) => group.name === normalizedName) || null;
}

function ensureUniqueGroupName(state, name, ignoredId = '') {
  const existingGroup = findGroupByName(state, name);
  if (existingGroup && existingGroup.id !== ignoredId) {
    throw new Error('分组名称已存在');
  }
}

function ensureGroupByNameOrId(state, groupName, groupId) {
  const nextName = String(groupName || '').trim();
  if (nextName) {
    const existingByName = findGroupByName(state, nextName);
    if (existingByName) {
      return existingByName.id;
    }

    const group = normalizeGroup({ name: nextName });
    state.groups.push(group);
    return group.id;
  }

  const existingById = state.groups.find((group) => group.id === groupId);
  return existingById ? existingById.id : 'group-default';
}

function getStoredSecretValue(item, encryptionKeyHex) {
  if (item?.passwordEnc) {
    return decryptSecret(item.passwordEnc, encryptionKeyHex);
  }
  return String(item?.password || '');
}

function migrateLegacySecrets(session) {
  const state = readState();
  let changed = false;

  for (const serverItem of state.servers) {
    if (serverItem.password && !serverItem.passwordEnc) {
      serverItem.passwordEnc = encryptSecret(serverItem.password);
      delete serverItem.password;
      changed = true;
      continue;
    }

    if (serverItem.passwordEnc) {
      try {
        decryptSecret(serverItem.passwordEnc);
      } catch (_error) {
        try {
          const legacyPassword = decryptSecret(serverItem.passwordEnc, session.encryptionKey);
          serverItem.passwordEnc = encryptSecret(legacyPassword);
          changed = true;
        } catch (_legacyError) {
          // Leave as-is. The user will need to re-save the password if this cannot be recovered.
        }
      }
    }
  }

  for (const proxyItem of state.proxies) {
    if (proxyItem.password && !proxyItem.passwordEnc) {
      proxyItem.passwordEnc = encryptSecret(proxyItem.password);
      delete proxyItem.password;
      changed = true;
      continue;
    }

    if (proxyItem.passwordEnc) {
      try {
        decryptSecret(proxyItem.passwordEnc);
      } catch (_error) {
        try {
          const legacyPassword = decryptSecret(proxyItem.passwordEnc, session.encryptionKey);
          proxyItem.passwordEnc = encryptSecret(legacyPassword);
          changed = true;
        } catch (_legacyError) {
          // Leave as-is. The user will need to re-save the password if this cannot be recovered.
        }
      }
    }
  }

  if (changed) {
    writeState(state);
  }
}

function findDuplicateServer(servers, item) {
  const host = String(item.host || '').trim().toLowerCase();
  const username = String(item.username || 'root').trim().toLowerCase();
  const name = String(item.name || '').trim().toLowerCase();
  const port = clampPort(item.port);

  return (
    servers.find(
      (serverItem) =>
        serverItem.host.trim().toLowerCase() === host &&
        clampPort(serverItem.port) === port &&
        serverItem.username.trim().toLowerCase() === username
    ) ||
    servers.find(
      (serverItem) =>
        serverItem.name.trim().toLowerCase() === name &&
        serverItem.host.trim().toLowerCase() === host
    ) ||
    null
  );
}

function parseImportText(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const tokens = tokenizeRow(line);
      if (tokens.length < 2) {
        throw new Error(`导入格式错误: ${line}`);
      }

      const [name, host, third, fourth, fifth, sixth] = tokens;
      let port = 22;
      let username = 'root';
      let password = '';
      let groupName = '';

      if (third && /^\d+$/.test(third)) {
        port = Number(third);
        username = fourth || 'root';
        password = fifth || '';
        groupName = sixth || '';
      } else {
        username = third || 'root';
        password = fourth || '';
        groupName = fifth || '';
      }

      return {
        id: uuidv4(),
        name,
        host,
        port,
        username,
        password,
        groupId: 'group-default',
        groupName,
        proxyId: '',
        note: ''
      };
    });
}

function tokenizeRow(line) {
  return tokenizeServerImportRow(line);
}

function buildConnectOptions(serverItem, password) {
  return {
    host: serverItem.host,
    port: serverItem.port,
    username: serverItem.username,
    password,
    ...(serverItem.privateKeyEnc ? { privateKey: decryptSecret(serverItem.privateKeyEnc) } : {}),
    readyTimeout: Math.min(120000, Math.max(3000, Number(serverItem.connectTimeout) * 1000 || 15000)),
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    tryKeyboard: true
  };
}

async function execOnServer(serverItem, proxies, command, encryptionKeyHex) {
  const proxy = proxies.find((item) => item.id === serverItem.proxyId) || null;
  const serverPassword = getStoredSecretValue(serverItem, encryptionKeyHex);
  const proxyPassword = proxy ? getStoredSecretValue(proxy, encryptionKeyHex) : '';
  const ssh = new SSHClient();

  return await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (handler, payload) => {
      if (settled) {
        return;
      }
      settled = true;
      ssh.end();
      handler(payload);
    };

    const connect = (socket) => {
      const options = buildConnectOptions(serverItem, serverPassword);
      ssh.connect(socket ? { ...options, sock: socket } : options);
    };

    if (proxy) {
      createProxySocket({ ...proxy, password: proxyPassword }, serverItem.host, serverItem.port)
        .then((socket) => connect(socket))
        .catch((error) => finish(reject, error));
    } else {
      connect(null);
    }

    ssh.on('ready', () => {
      ssh.exec(command, (error, stream) => {
        if (error) {
          finish(reject, error);
          return;
        }

        let stdout = '';
        let stderr = '';
        let exitCode = null;

        stream.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        stream.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
        stream.on('exit', (code) => {
          exitCode = code;
        });
        stream.on('close', () => {
          finish(resolve, { stdout, stderr, exitCode });
        });
      });
    });

    ssh.on('error', (error) => {
      finish(reject, error);
    });
  });
}
