export const ORCHESTRATION_ORDERS = {
  nodes: { resource: 'probes', recordsKey: 'probes', orderKey: 'probeOrder', label: '探针节点' },
  targets: { resource: 'probe-targets', recordsKey: 'probeTargets', orderKey: 'probeTargetOrder', label: '检查目标' },
  guards: { resource: 'dns-guards', recordsKey: 'dnsGuards', orderKey: 'dnsGuardOrder', label: '守护任务' },
  dynamic: { resource: 'dynamic-guards', recordsKey: 'dynamicGuards', orderKey: 'dynamicGuardOrder', label: '动态 IP 守护任务' },
  policies: { resource: 'failover-policies', recordsKey: 'failoverPolicies', orderKey: 'failoverPolicyOrder', label: '切换策略' },
  pools: { resource: 'ip-pools', recordsKey: 'ipPools', orderKey: 'ipPoolOrder', label: '备用池' },
  accounts: { resource: 'dns-accounts', recordsKey: 'dnsAccounts', orderKey: 'dnsAccountOrder', label: '服务商账号' },
  bindings: { resource: 'dns-bindings', recordsKey: 'dnsBindings', orderKey: 'dnsBindingOrder', label: '解析绑定' },
  bots: { resource: 'telegram-bots', recordsKey: 'telegramBots', orderKey: 'telegramBotOrder', label: 'Telegram 机器人' }
};
