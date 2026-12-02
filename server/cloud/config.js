import { createPrivateKey } from 'node:crypto';
import { CLOUD_PROVIDERS } from '../../shared/cloud-providers.js';

export const text = (value, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : '';
export const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
export const listIds = value => Array.isArray(value) ? [...new Set(value.map(item => text(item, 100)).filter(Boolean))] : [];
export function integer(value, fallback, min, max) {
  const number = value === '' || value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < min || number > max) fail(`请输入 ${min}–${max} 之间的整数`);
  return number;
}
export function required(value, label, max) {
  const result = text(value, max);
  if (!result) fail('请填写' + label);
  return result;
}

export function accountCredentials(provider, input, old = {}, { discovery = false } = {}) {
  const result = {};
  for (const [key, label] of CLOUD_PROVIDERS[provider].credentials) {
    if (key === 'serviceAccount') {
      if (!input?.[key] && old[key]) { result[key] = old[key]; continue; }
      let value = input?.[key];
      try { if (typeof value === 'string') value = JSON.parse(value); } catch { fail('服务账号 JSON 格式无效'); }
      if (!value?.project_id || !value?.client_email || !value?.private_key) fail('服务账号 JSON 缺少项目、邮箱或私钥');
      result[key] = { project_id: text(value.project_id, 100), client_email: text(value.client_email, 300), private_key: text(value.private_key, 12000) };
      if (!/^[a-z][a-z0-9-]{3,62}$/.test(result[key].project_id)) fail('GCP 项目 ID 无效');
      if (!/^[^\s@]+@[^\s@]+$/.test(result[key].client_email)) fail('GCP 服务账号邮箱无效');
      try {
        if (createPrivateKey(result[key].private_key).asymmetricKeyType !== 'rsa') fail('GCP 服务账号私钥必须为 RSA');
      } catch { fail('GCP 服务账号 JSON 私钥格式无效'); }
      continue;
    }
    const changedSubscription = provider === 'azure' && key === 'resourceGroup' && result.subscriptionId !== old.subscriptionId;
    const value = text(input?.[key], 4000) || (changedSubscription ? undefined : old[key]);
    if (!value && key !== 'sessionToken' && !(discovery && provider === 'azure' && ['subscriptionId', 'resourceGroup'].includes(key))) fail('请填写' + label);
    if (key === 'token' && (!/^[A-Za-z0-9._-]+$/.test(value || '') || value.includes('---'))) fail('API Token 格式无效，请只填 Token');
    if (value && !(key === 'sessionToken' && input?.clearSessionToken === true)) result[key] = value;
  }
  if (provider === 'azure') {
    for (const key of ['tenantId', 'clientId', 'subscriptionId']) {
      if (discovery && key === 'subscriptionId' && !result[key]) continue;
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result[key])) fail('Azure 租户、应用和订阅 ID 必须是 UUID');
    }
    if ((!discovery || result.resourceGroup) && (!/^[\w().-]{1,90}$/.test(result.resourceGroup) || /^\.+$/.test(result.resourceGroup))) fail('Azure 资源组名称无效');
  }
  return result;
}

export function normalizeCloudSpec(provider, input = {}, encrypt, old = {}) {
  const options = CLOUD_PROVIDERS[provider];
  const spec = {
    size: required(input.size, '机型', 120), image: required(input.image, '镜像', 500),
    imageSource: ['amazon', 'debian', 'ubuntu', 'custom'].includes(input.imageSource) ? input.imageSource : '',
    network: text(input.network, 500), subnet: text(input.subnet, 100), firewall: text(input.firewall, 500),
    keyName: ['aws', 'digitalocean'].includes(provider) ? text(input.keyName, 200) : '',
    sshKey: text(input.sshKey, 12000), ipv6: input.ipv6 === true,
    username: text(input.username, 30) || ({ aws: 'ec2-user', azure: 'nurossh', gcp: 'nurossh' })[provider] || 'root'
  };
  if (!/^[a-z_][a-z0-9_-]*$/i.test(spec.username)) fail('SSH 用户名格式无效');
  if (spec.sshKey && !/^(?:ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]+(?: [^\r\n]*)?$/.test(spec.sshKey)) fail('请输入单行 SSH 公钥');
  const password = options.password ? text(input.password, 128) : '';
  if (password && password.length < 12) fail('实例密码至少需要 12 个字符');
  const autoPassword = Boolean(options.password && input.autoPassword !== false);
  const passwordEnc = password ? encrypt(password) : input.clearPassword ? null : old.passwordEnc || null;
  if (provider === 'azure') {
    const resource = /^\/subscriptions\/[\w-]+\/resourceGroups\/[\w().-]+\/providers\/Microsoft\.Network\//i;
    if (!resource.test(spec.network) || !/\/virtualNetworks\/[\w.-]+\/subnets\/[\w.-]+$/i.test(spec.network)) fail('请输入 Azure 子网资源 ID');
    if (spec.firewall && (!resource.test(spec.firewall) || !/\/networkSecurityGroups\/[\w.-]+$/i.test(spec.firewall))) fail('请输入 Azure 网络安全组资源 ID');
    if (!/^[\w.-]+:[\w.-]+:[\w.-]+:[\w.-]+$/.test(spec.image)) fail('Azure 镜像用发布者:套餐:SKU:版本格式');
  }
  if (provider === 'aws' && !/^ami-[0-9a-f]+$/.test(spec.image)) fail('请输入 AWS AMI ID');
  if (provider === 'gcp') {
    if (!/^(?:https:\/\/www\.googleapis\.com\/compute\/v1\/)?projects\/[a-z0-9-]+\/global\/images\/(?:family\/)?[a-z0-9-]+$/.test(spec.image)) fail('请输入 GCP 镜像或镜像族的资源路径');
    if (spec.network && !/^[a-z][a-z0-9-]+$/.test(spec.network)) fail('请输入 GCP VPC 网络名称');
    if (spec.subnet && !/^[a-z][a-z0-9-]+$/.test(spec.subnet)) fail('请输入 GCP VPC 子网名称');
  }
  if (provider === 'linode' && !spec.sshKey && !autoPassword && !passwordEnc) fail('请输入实例密码或打开自动生成密码');
  if (provider === 'azure' && !spec.sshKey && !autoPassword && !passwordEnc) fail('Azure 创建实例需要 SSH 公钥或密码');
  return { ...spec, passwordEnc, autoPassword };
}

export function safeSpec({ passwordEnc, ...spec }) {
  return { ...spec, passwordConfigured: Boolean(passwordEnc) };
}
