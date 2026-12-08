import { dnsGuardOrder } from './dns-guard-order.js';

export const ORCHESTRATION_ORDERS = {
  nodes: { resource: 'probes', recordsKey: 'probes', orderKey: 'probeOrder', label: '探针节点' },
  targets: { resource: 'probe-targets', recordsKey: 'probeTargets', orderKey: 'probeTargetOrder', label: '检查目标' },
  guards: { resource: 'dns-guards', recordsKey: 'dnsGuards', orderKey: 'dnsGuardOrder', label: '守护任务' },
  dynamic: { resource: 'dynamic-guards', recordsKey: 'dynamicGuards', orderKey: 'dynamicGuardOrder', label: '动态 IP 守护任务' },
  policies: { resource: 'failover-policies', recordsKey: 'failoverPolicies', orderKey: 'failoverPolicyOrder', label: '切换策略' },
  pools: { resource: 'ip-pools', recordsKey: 'ipPools', orderKey: 'ipPoolOrder', label: '备用池' },
  accounts: { resource: 'dns-accounts', recordsKey: 'dnsAccounts', orderKey: 'dnsAccountOrder', label: '服务商账号' },
  bindings: { resource: 'dns-bindings', recordsKey: 'dnsBindings', orderKey: 'dnsBindingOrder', label: '解析绑定' },
  bots: { resource: 'telegram-bots', recordsKey: 'telegramBots', orderKey: 'telegramBotOrder', label: 'Telegram 机器人' },
  automation: { resource: 'automation-tasks', recordsKey: 'automationTasks', orderKey: 'automationTaskOrder', label: '自动化任务' }
};
export const DISPLAY_ORDER_KEYS = Object.values(ORCHESTRATION_ORDERS).map(({ orderKey }) => orderKey);

export function mergeDisplayOrders(current, incoming) {
  const changed = {};
  for (const key of DISPLAY_ORDER_KEYS) {
    const ids = incoming[key];
    const previous = current?.[key];
    if (Array.isArray(ids) && (ids.length !== previous?.length || ids.some((id, index) => id !== previous[index]))) {
      changed[key] = ids;
    }
  }
  return Object.keys(changed).length ? { ...current, ...changed } : current;
}

export function recordsInDisplayOrder(records = [], order) {
  if (!order?.length || records.length < 2) return records;
  const byId = new Map(records.map(record => [record.id, record]));
  return dnsGuardOrder(records, order).map(id => byId.get(id));
}

export function orderedRecords(state, section) {
  const { recordsKey, orderKey } = ORCHESTRATION_ORDERS[section];
  return recordsInDisplayOrder(state[recordsKey], state[orderKey]);
}
