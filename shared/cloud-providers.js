export const MAX_CLOUD_RULE_ACCOUNTS = 200;
export const MAX_CLOUD_RULE_TARGET = 1000;
export const MAX_CLOUD_RULE_PARALLEL = 16;
export const MAX_CLOUD_RULE_REGIONS = 500;
export const DEFAULT_CLOUD_CHECK_INTERVAL = 60;
export const DEFAULT_LINODE_RULE_TARGET = 4;

export const cloudPrimaryRegionCount = profile => profile.allPrimaryRegions
  ? profile.regions.length : profile.primaryRegionCount ?? Math.min(1, profile.regions.length);

export function cloudProfileWithRegions(profile, regions, provider, selection) {
  const [previousPrimary, ...previousBackups] = profile.regions;
  const [primary] = regions;
  const promoted = primary !== previousPrimary && previousBackups.includes(primary);
  if (promoted && !selection) {
    regions = [primary, ...previousBackups.map(region => region === primary ? previousPrimary : region)];
  }
  const regionOverrides = Object.fromEntries(Object.entries(profile.regionOverrides || {}).filter(([region]) => regions.slice(1).includes(region)));
  const updated = { ...selection, regions, regionOverrides };
  if (primary === previousPrimary) return updated;

  const fields = provider === 'tencent' ? ['image'] : ['size', 'image', 'imageSource', 'network', 'subnet', 'firewall', 'keyName'];
  if (regions.includes(previousPrimary)) {
    regionOverrides[previousPrimary] = Object.fromEntries(fields.map(field => [field, profile.spec[field]]).filter(([, value]) => value));
  }
  const resetFields = provider === 'tencent' ? [] : fields.filter(field => provider !== 'linode' || !['size', 'image'].includes(field));
  const spec = { ...profile.spec, ...Object.fromEntries(resetFields.map(field => [field, ''])),
    ...(promoted && selection ? { size: profile.spec.size, image: provider === 'aws' ? '' : profile.spec.image } : {}),
    ...profile.regionOverrides?.[primary] };
  return { ...updated, spec };
}

// Shared launch settings never include account credentials or account-owned network resources.
export function cloudProfileWithDefaults(profile, source) {
  if (!source) return profile;
  const regions = Array.isArray(source.regions) ? source.regions : [];
  const sharedFields = ['size', 'image', 'imageSource', 'period', 'priceLimit', 'ipv6'];
  const regionalFields = ['network', 'subnet', 'firewall', 'keyName'];
  const priorPrimary = profile.regions?.[0];
  const primaryChanged = priorPrimary && priorPrimary !== regions[0];
  const spec = { ...profile.spec };
  if (primaryChanged) for (const field of regionalFields) spec[field] = profile.regionOverrides?.[regions[0]]?.[field];
  for (const field of sharedFields) spec[field] = source.spec?.[field];
  if (profile.spec?.autoPasswordOverride !== true) spec.autoPassword = source.spec?.autoPassword;
  if (!spec.passwordConfigured && source.spec?.passwordConfigured) spec.passwordConfigured = true;
  const followsRegionPools = profile.regionPoolMode !== 'custom';
  const poolOverrides = followsRegionPools ? source.regionPoolOverrides || {} : profile.regionPoolOverrides || {};
  const regionPoolOverrides = Object.fromEntries(Object.entries(poolOverrides).filter(([region]) => regions.includes(region)));
  const regionOverrides = {};
  for (const region of regions.slice(1)) {
    const override = { ...profile.regionOverrides?.[region] };
    if (primaryChanged && region === priorPrimary) {
      for (const field of regionalFields) {
        if (profile.spec?.[field]) override[field] = profile.spec[field];
        else delete override[field];
      }
    }
    for (const field of ['size', 'image', 'imageSource']) {
      const shared = source.regionOverrides?.[region]?.[field];
      if (shared) override[field] = shared;
      else delete override[field];
    }
    if (Object.keys(override).length) regionOverrides[region] = override;
  }
  return { ...profile, regions, primaryRegionCount: cloudPrimaryRegionCount({ ...source, regions }),
    allPrimaryRegions: source.allPrimaryRegions === true, monthlyPrice: source.monthlyPrice, spec, regionOverrides,
    regionPoolMode: followsRegionPools ? 'inherit' : 'custom', regionPoolOverrides };
}

export const CLOUD_NETWORK = {
  linode: { ipv6: 'default', rotation: '', note: '新机通常自带公网 IPv6，地址以云端分配结果为准。' },
  digitalocean: { ipv6: 'optional', rotation: '', note: 'Droplet 默认分配 IPv4，开启后同时申请公网 IPv6。' },
  aws: { ipv6: 'subnet', rotation: 'restart', note: '公网 IPv6 需要支持公网 IPv6 的双栈子网。关闭此选项时，仍遵循子网的 IPv6 自动分配设置。' },
  azure: { ipv6: 'optional', rotation: '', note: '公网 IPv6 需要双栈子网。面板使用 Standard 公网 IP，安全组需允许探针访问。' },
  gcp: { ipv6: 'optional', rotation: 'access-config', note: '公网 IPv6 需要 IPv6 访问类型为 EXTERNAL 的双栈子网。' },
  tencent: { ipv6: 'unsupported', rotation: '', note: '公网地址使用 IPv4。自动修复按退还、销毁、重建的顺序执行。' }
};

export function cloudRepairAction(provider, family, repair, rotations = 0, rotationLimit = 1) {
  if (repair === 'notify') return '';
  return family === 4 && repair === 'rotate' && CLOUD_NETWORK[provider]?.rotation && rotations < rotationLimit ? 'rotate' : 'delete';
}

const CLOUD_INSTANCE_BUSY_PHASES = new Set(['creating', 'provisioning', 'initializing', 'operating', 'deleting', 'rotating']);
export const CLOUD_INSTANCE_ACTIONS = [['start', '开机'], ['stop', '关机'], ['reboot', '重启'], ['rotate', '更换 IPv4'], ['delete', '删除']];

export function cloudInstanceActionReason(instance, action, addressInUse = false) {
  const deleteDuringCreation = action === 'delete' && !instance.cloudCreatePending && (instance.creationUnconfirmed
    || instance.remoteId && ['creating', 'provisioning', 'uncertain', 'unknown'].includes(instance.phase));
  if (instance.operation || instance.operationPending || !deleteDuringCreation && (CLOUD_INSTANCE_BUSY_PHASES.has(instance.phase)
    || instance.status === 'provisioning')) return '实例正在处理，请等待完成';
  if (action === 'delete' && instance.cloudCreatePending) return '正在核对云商的创建任务，请等待完成';
  if ((!instance.remoteId && !deleteDuringCreation) || ['deleted', 'missing'].includes(instance.phase)) return '当前没有可操作的云端实例';
  if (instance.provider === 'tencent' && ['restricted', 'launch_failed'].includes(instance.status)) return '请在腾讯云控制台核对此实例状态';
  if (instance.provider === 'tencent' && instance.cloudState === 'SHUTDOWN' && action !== 'delete') return '实例已退还，当前可彻底销毁';
  if (action === 'start' && instance.status === 'running') return '实例已开机';
  if (action === 'stop' && instance.status === 'stopped') return '实例已关机';
  if (action === 'reboot' && instance.status !== 'running') return '实例运行中才可重启';
  if (action === 'rotate' && (instance.status !== 'running' || !instance.managed || !instance.canRotate)) return '实例当前无法更换公网 IPv4';
  if (action !== 'delete' && !['running', 'stopped'].includes(instance.status)) return '云端电源状态待确认，请同步实例';
  if (action !== 'start' && addressInUse) return '公网地址仍在使用，操作会影响现有服务';
  return '';
}

export const CLOUD_PROVIDERS = {
  linode: { label: 'Linode', credentials: [['token', 'API Token']], region: '区域', example: 'sg-sin-2', size: '机型', image: '镜像 ID', password: true },
  digitalocean: { label: 'DigitalOcean', credentials: [['token', 'API Token']], region: '区域', example: 'sgp1', size: 'Droplet 机型', image: '镜像 ID 或 slug' },
  aws: { label: 'AWS EC2', credentials: [['accessKeyId', 'Access Key ID'], ['secretAccessKey', 'Secret Access Key'], ['sessionToken', 'Session Token（可选）']], region: '区域', example: 'ap-southeast-1', size: '实例类型', image: 'AMI ID', network: '子网 ID', firewall: '安全组 ID', keyName: 'EC2 密钥对' },
  azure: { label: 'Azure', credentials: [['tenantId', '租户 ID'], ['clientId', '应用 ID'], ['clientSecret', '客户端密钥'], ['subscriptionId', '订阅 ID'], ['resourceGroup', '资源组']], region: '区域', example: 'southeastasia', size: 'VM 机型', image: '发布者:套餐:SKU:版本', network: '子网资源 ID', firewall: '网络安全组资源 ID', password: true },
  gcp: { label: 'GCP', credentials: [['serviceAccount', '服务账号 JSON']], region: '可用区', example: 'asia-east1-b', size: '机器类型', image: '镜像资源路径或镜像族路径', network: 'VPC 网络名称', subnet: 'VPC 子网名称' },
  tencent: { label: '腾讯云国际站', credentials: [['secretId', 'SecretId'], ['secretKey', 'SecretKey'], ['sessionToken', '临时安全令牌（可选）']],
    region: '地区', example: 'ap-tokyo', size: '套餐', image: '系统镜像', password: true }
};

export const CLOUD_STATES = {
  untested: '待测活', online: '可用', bad_credentials: '凭证失效', permission: '权限不足', limited: '限流', proxy_error: '代理异常', api_unavailable: 'API 待复测', error: '异常', disabled: '已停用',
  queued: '排队中', creating: '创建中', confirming: '核对中', provisioning: '开机中', awaiting_verification: '待验收', initializing: '初始化中', verifying: '探针验收中',
  ready: '可分配', in_service: '在用', allocated: '已领用', waiting_release: '待处理', held: '已保留', unhealthy: '地址不可用', uncertain: '待确认',
  deleting: '回收中', deleted: '已删除', rotating: '换 IP 中', running: '运行中', stopped: '已关机',
  failed: '失败', success: '成功', pending: '处理中', missing: '云端未找到', unknown: '状态未知',
  billing: '余额不足', clock_error: '签名时间异常', restricted: '云端限制', launch_failed: '云端创建失败', shutdown: '已退还', traffic_low: '流量不足'
};
