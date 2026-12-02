export const MAX_CLOUD_RULE_ACCOUNTS = 10;
export const MAX_CLOUD_RULE_REGIONS = 500;
export const DEFAULT_CLOUD_CHECK_INTERVAL = 60;
export const DEFAULT_LINODE_RULE_TARGET = 4;

export const CLOUD_NETWORK = {
  linode: { ipv6: 'default', rotation: '', note: '新机通常自带公网 IPv6，地址以云端分配结果为准。' },
  digitalocean: { ipv6: 'optional', rotation: '', note: 'Droplet 默认分配 IPv4，开启后同时申请公网 IPv6。' },
  aws: { ipv6: 'subnet', rotation: 'restart', note: '公网 IPv6 需要支持公网 IPv6 的双栈子网。关闭此选项时，仍遵循子网的 IPv6 自动分配设置。' },
  azure: { ipv6: 'optional', rotation: '', note: '公网 IPv6 需要双栈子网。面板使用 Standard 公网 IP，安全组需允许探针访问。' },
  gcp: { ipv6: 'optional', rotation: 'access-config', note: '公网 IPv6 需要 IPv6 访问类型为 EXTERNAL 的双栈子网。' }
};

export function cloudRepairAction(provider, family, repair, rotations = 0, rotationLimit = 1) {
  if (repair === 'notify') return '';
  return family === 4 && repair === 'rotate' && CLOUD_NETWORK[provider]?.rotation && rotations < rotationLimit ? 'rotate' : 'delete';
}

export const CLOUD_PROVIDERS = {
  linode: { label: 'Linode', credentials: [['token', 'API Token']], region: '区域', example: 'sg-sin-2', size: '机型', image: '镜像 ID', password: true },
  digitalocean: { label: 'DigitalOcean', credentials: [['token', 'API Token']], region: '区域', example: 'sgp1', size: 'Droplet 机型', image: '镜像 ID 或 slug' },
  aws: { label: 'AWS EC2', credentials: [['accessKeyId', 'Access Key ID'], ['secretAccessKey', 'Secret Access Key'], ['sessionToken', 'Session Token（可选）']], region: '区域', example: 'ap-southeast-1', size: '实例类型', image: 'AMI ID', network: '子网 ID', firewall: '安全组 ID', keyName: 'EC2 密钥对' },
  azure: { label: 'Azure', credentials: [['tenantId', '租户 ID'], ['clientId', '应用 ID'], ['clientSecret', '客户端密钥'], ['subscriptionId', '订阅 ID'], ['resourceGroup', '资源组']], region: '区域', example: 'southeastasia', size: 'VM 机型', image: '发布者:套餐:SKU:版本', network: '子网资源 ID', firewall: '网络安全组资源 ID', password: true },
  gcp: { label: 'GCP', credentials: [['serviceAccount', '服务账号 JSON']], region: '可用区', example: 'asia-east1-b', size: '机器类型', image: '镜像资源路径或镜像族路径', network: 'VPC 网络名称', subnet: 'VPC 子网名称' }
};

export const CLOUD_STATES = {
  untested: '待测活', online: '可用', bad_credentials: '凭证失效', permission: '权限不足', limited: '限流', proxy_error: '代理异常', error: '异常', disabled: '已停用',
  queued: '排队中', creating: '创建中', provisioning: '开机中', initializing: '初始化中', verifying: '探针验收中',
  ready: '可分配', allocated: '已领用', waiting_release: '等待解除占用', held: '已保留', unhealthy: '地址不可用', uncertain: '待确认',
  deleting: '回收中', deleted: '已删除', rotating: '换 IP 中', running: '运行中', stopped: '已关机',
  failed: '失败', success: '成功', pending: '处理中', missing: '云端未找到'
};
