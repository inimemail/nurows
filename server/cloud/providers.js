import { createSign } from 'node:crypto';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { CloudProxyConnectionError, CLOUD_REQUEST_TIMEOUT, createCloudTransport } from './transport.js';
import { createTencentCloudProvider } from './tencent.js';

const enc = encodeURIComponent;
const ARM = 'https://management.azure.com';
const COMPUTE = 'https://compute.googleapis.com/compute/v1';
const TOKEN = 'https://oauth2.googleapis.com/token';
const TRANSIENT_HTTP = new Set([408, 500, 502, 503, 504]);
const TRANSIENT_NETWORK = new Set(['EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_SOCKET']);
const NETWORK_TIMEOUT = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const TLS_ERRORS = new Set(['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'EPROTO']);
const PROVISIONING = new Set(['provisioning', 'pending', 'staging', 'creating', 'new', 'booting', 'starting', 'updating', 'restarting', 'rebooting', 'stopping', 'deallocating', 'suspending', 'repairing']);

export class CloudError extends Error {
  constructor(status, code = '', retryAfter = '', networkCode = '') {
    const key = String(code).toLowerCase().replace(/[\s_-]/g, '');
    const kind = status === 401 || /unauthorizedclient|invalidclient|invalidgrant|authfailure|invalidclienttoken|invalidauthentication|unrecognizedclient|expiredtoken|signaturedoesnotmatch/.test(key) ? 'bad_credentials'
      : status === 429 || /throttl|ratelimit|requestlimitexceeded|toomanyrequests/.test(key) ? 'limited'
      : status === 403 ? 'permission'
      : status >= 500 || status === 0 || status === 408 ? 'uncertain'
      : status === 404 || status === 400 && /^(?:client\.)?invalidinstanceid\.notfound$/.test(key) ? 'missing' : status === 409 ? 'conflict'
      : key === 'rotationunsupported' ? 'rotation_unsupported' : key === 'instanceidentitychanged' ? 'identity_changed'
      : key === 'ipv6subnet' ? 'ipv6_subnet' : key === 'ipv6subnetselection' ? 'ipv6_subnet_selection'
      : key === 'operationaddressbusy' ? 'address_busy'
      : key === 'operationevidencechanged' ? 'evidence_changed'
      : key === 'apicooldown' ? 'api_cooldown'
      : key === 'tencentclock' ? 'clock_error' : key === 'tencentbalance' ? 'billing'
      : key === 'tencentreturnlimit' ? 'return_denied' : key === 'tencentstate' ? 'instance_state'
      : key === 'tencentimage' ? 'image_incompatible' : key === 'tencentprice' ? 'price_limit'
      : ['proxyconnect', 'proxychanged'].includes(key) ? 'proxy_error' : key === 'proxymissing' ? 'proxy_missing'
      : /quota|limitexceeded|limitreached|overlimit|vcpu|addresslimit/.test(key) ? 'quota'
      : /capacity|outofstock|resourcepoolexhausted|skunotavailable/.test(key) ? 'capacity'
      : /resourceexhausted/.test(key) ? 'limited'
      : /association|conflict|alreadyexists/.test(key) ? 'conflict' : 'invalid';
    super({
      quota: '云账号配额不足', capacity: '所选区域或机型容量不足', bad_credentials: '云账号凭证无效或已过期',
      permission: '云账号缺少该操作权限', conflict: '云资源状态冲突，请等待当前操作完成后同步',
      missing: '云端资源不存在', limited: '云 API 限流，稍后重试',
      uncertain: key === 'requesttimeout' || status === 408 ? '云 API 请求超时'
        : status >= 500 ? '云 API 返回 HTTP ' + status
        : key === 'invalidresponse' ? '云 API 响应格式异常'
        : key === 'connectionfailed' ? '云 API 连接中断'
        : key === 'dnsfailed' ? '云 API 域名解析失败'
        : key === 'tlsfailed' ? '云 API TLS 连接失败' : '云端结果暂未确认',
      rotation_unsupported: '该实例的网络配置不支持自动更换 IPv4',
      identity_changed: '云端同名实例的资源 ID 已变化，已保留待核对',
      ipv6_subnet: '所用子网不支持本次配置要求的公网 IPv4 和 IPv6，请选择兼容的双栈子网',
      ipv6_subnet_selection: '有多个兼容的公网双栈子网，请为该区域明确选择子网',
      address_busy: '公网地址新增占用，已取消本次云操作',
      evidence_changed: '补机规则或检测结果已变更，重新验收后再决定',
      api_cooldown: '云 API 暂时不可用，等待自动复测',
      clock_error: '云 API 签名时间无效，请核对面板服务器时间',
      billing: '腾讯云账号余额不足，请检查账单后重新测活',
      return_denied: '腾讯云当前不允许退还此实例，请在控制台核对退还资格和额度',
      instance_state: '腾讯云当前实例状态不支持此操作',
      image_incompatible: '这个地区的镜像与选定套餐不兼容或已下线',
      price_limit: '当前报价超过已批准金额或规则预算',
      proxy_error: key === 'proxychanged' ? '云 API 代理配置已变更，请重试' : '无法通过所选代理连接云 API',
      proxy_missing: '所选代理已删除，请重新选择代理或设为直连',
      invalid: '云商拒绝了配置，请核对区域、机型、镜像、网络和密钥设置'
    }[kind]);
    this.kind = kind;
    this.status = status;
    this.retryable = kind === 'uncertain' && (TRANSIENT_HTTP.has(status) || key === 'requesttimeout' || TRANSIENT_NETWORK.has(networkCode));
    if ((status === 0 && ['requesttimeout', 'connectionfailed', 'dnsfailed', 'tlsfailed'].includes(key)) || (kind === 'proxy_error' && networkCode)) {
      this.transportFailure = true;
      if (TRANSIENT_NETWORK.has(networkCode) || NETWORK_TIMEOUT.has(networkCode) || TLS_ERRORS.has(networkCode) || networkCode === 'ENOTFOUND') {
        this.message += '（' + networkCode + '）';
      }
    }
    if ((kind === 'limited' || this.retryable) && retryAfter) {
      if (/^\d+$/.test(retryAfter)) this.retryAfterMs = Number(retryAfter) * 1000;
      else if (Number.isFinite(Date.parse(retryAfter))) this.retryAt = Date.parse(retryAfter);
    }
  }
}

async function boundedCloudRequest(request, allowRetry) {
  if (!allowRetry) return request(AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT));
  try {
    return await request(AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT));
  } catch (error) {
    if (!error?.retryable || error.retryAt !== undefined || error.retryAfterMs !== undefined) throw error;
    await delay(200 + Math.floor(Math.random() * 201));
    return request(AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT));
  }
}

function httpCloudError(response, data) {
  const code = data?.error?.errors?.[0]?.reason || data?.error?.code || data?.error || data?.errors?.[0]?.reason || data?.id;
  let retryAfter = response.headers.get('retry-after');
  if (!retryAfter && response.status === 429) {
    const reset = response.headers.get('ratelimit-reset') || response.headers.get('x-ratelimit-reset');
    if (/^\d{10}$/.test(reset || '')) retryAfter = String(Math.max(1, Number(reset) - Math.floor(Date.now() / 1000)));
  }
  return new CloudError(response.status, code, retryAfter);
}

function requestFailure(error, signal) {
  const proxyError = error instanceof CloudProxyConnectionError ? error : error?.cause instanceof CloudProxyConnectionError ? error.cause : null;
  if (proxyError) {
    const cause = proxyError.cause;
    const code = [cause, cause?.cause].some(item => item?.name === 'TimeoutError') ? 'ETIMEDOUT' : cause?.code;
    const wrapped = new CloudError(400, 'proxy_connect', '', code);
    wrapped.retryable = TRANSIENT_NETWORK.has(code) || NETWORK_TIMEOUT.has(code);
    return wrapped;
  }
  const code = signal.aborted ? 'ETIMEDOUT' : error?.cause?.code || error?.code;
  if (signal.aborted || error?.name === 'TimeoutError' || NETWORK_TIMEOUT.has(code)) return new CloudError(0, 'request_timeout', '', code);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return new CloudError(0, 'dns_failed', '', code);
  if (TLS_ERRORS.has(code)) return new CloudError(0, 'tls_failed', '', code);
  return new CloudError(0, 'connection_failed', '', code);
}

export async function cloudRequest(url, { token, body, method = 'GET', fetchImpl = fetch, includeHeaders = false, headers = {}, tokenRequest = false, readOnly = false, decode } = {}) {
  const options = {
    method, redirect: 'error',
    headers: { ...(body !== undefined ? { 'Content-Type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json' } : {}),
      ...headers, ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : body instanceof URLSearchParams ? body : JSON.stringify(body)
  };
  return boundedCloudRequest(async signal => {
    let response, raw;
    try {
      response = await fetchImpl(url, { ...options, signal });
      raw = await response.text();
    } catch (error) {
      // Preserve failure statuses even if reading the accompanying error body fails.
      if (response && !response.ok) throw httpCloudError(response);
      throw requestFailure(error, signal);
    }
    let data;
    try {
      data = raw ? JSON.parse(raw) : {};
      if (!data || typeof data !== 'object') throw new Error('Invalid provider response');
    } catch {
      if (response.ok) throw new CloudError(0, 'invalid_response');
      data = {};
    }
    if (!response.ok) throw httpCloudError(response, data);
    if (decode) return decode(data, response.headers);
    return includeHeaders ? { data, headers: response.headers, status: response.status } : data;
  }, method === 'GET' || tokenRequest || readOnly);
}

async function pages(get, path, key, next) {
  const items = [];
  for (let page = 1; page <= 100; page++) {
    const response = await get(path);
    if (!Array.isArray(response[key])) throw new CloudError(0);
    items.push(...response[key]);
    path = next(response, page);
    if (!path) return items;
  }
  throw new CloudError(0);
}

export function cloudInstance(id, name, region, size, image, status, addresses = [], extra = {}) {
  if (!id || !region) throw new CloudError(0);
  const key = String(status || '').toLowerCase();
  return {
    remoteId: String(id), name: String(name || id), region, size, image,
    status: ['running', 'active', 'succeeded'].includes(key) ? 'running'
      : ['stopped', 'offline', 'off', 'terminated', 'deallocated', 'suspended'].includes(key) ? 'stopped'
        : PROVISIONING.has(key) || key === 'shutting-down' ? 'provisioning'
          : ['launch_failed', 'restricted'].includes(key) ? key : 'unknown',
    addresses: [...new Set(addresses.filter(Boolean).map(ip => String(ip).split('/')[0]))], ...extra
  };
}

const choices = (items, id = 'id', label = 'label') => items.map(item => ({ id: String(item[id]), label: item[label] || String(item[id]) }));
const direct = task => task();
const bearer = (base, token, fetchImpl, dispatch) => (path, method, body, beforeMutation, headers) => dispatch(() => {
  beforeMutation?.();
  return cloudRequest(base + path, { token, method, body, fetchImpl, headers });
});
const optional = (error, fallback) => {
  if (error.kind === 'permission' || error.kind === 'missing') return fallback();
  throw error;
};
const named = (items, field = 'name') => choices(items, field, field);
const regionOption = (id, label, unavailable) => ({ id, label, ...(unavailable ? { disabled: true, detail: unavailable } : {}) });
const sizePrice = (monthly, hourly) => {
  const price = {};
  if (typeof monthly === 'number' && Number.isFinite(monthly) && monthly >= 0) price.monthly = monthly;
  if (typeof hourly === 'number' && Number.isFinite(hourly) && hourly >= 0) price.hourly = hourly;
  return Object.keys(price).length ? { price } : {};
};

function azureDualStack(subnet) {
  const properties = subnet.properties || {};
  const prefixes = [...(properties.addressPrefixes || []), properties.addressPrefix].filter(Boolean);
  return [4, 6].every(family => prefixes.some(prefix => net.isIP(prefix.split('/')[0]) === family));
}

const gcpPublicDualStack = subnet => subnet.stackType === 'IPV4_IPV6' && subnet.ipv6AccessType === 'EXTERNAL';
const awsPublicDualStack = subnet => !subnet.Ipv6Native && Boolean(subnet.CidrBlock)
  && (subnet.Ipv6CidrBlockAssociationSet || []).some(range => range.Ipv6CidrBlockState?.State === 'associated'
    && range.Ipv6AddressAttribute !== 'private');

function linode(credentials, fetchImpl, dispatch) {
  const request = bearer('https://api.linode.com/v4', credentials.token, fetchImpl, dispatch);
  const list = (path, key = 'data', headers) => pages(url => request(url, undefined, undefined, undefined, headers), path + '?page_size=100&page=1', key,
    (data, p) => {
      if (!Number.isInteger(data.pages) || data.pages < 0 || (data.page !== undefined && data.page !== p)) throw new CloudError(0);
      return p < data.pages ? path + '?page_size=100&page=' + (p + 1) : '';
    });
  const map = vm => cloudInstance(vm.id, vm.label, vm.region, vm.type, vm.image, vm.status, [...(vm.ipv4 || []), vm.ipv6]);
  return {
    test: async () => {
      const result = await request('/linode/instances?page_size=25&page=1');
      if (!Array.isArray(result.data)) throw new CloudError(0);
    },
    get: async vm => map(await request('/linode/instances/' + enc(vm.remoteId))),
    list: async () => (await list('/linode/instances')).map(map),
    findCreated: async vm => {
      const rows = await list('/linode/instances', 'data', { 'X-Filter': JSON.stringify({ label: vm.name }) });
      const matches = rows.filter(row => row.label === vm.name && row.region === vm.region);
      if (matches.length > 1) throw new CloudError(0, 'invalid_response');
      return matches[0] ? map(matches[0]) : null;
    },
    catalogs: async (region, { instanceType } = {}) => {
      if (!region) {
        const rows = await list('/regions');
        const availability = instanceType ? await list('/regions/availability', 'data', { 'X-Filter': JSON.stringify({ plan: instanceType }) }) : null;
        const stock = new Map((availability || []).filter(item => item.plan === instanceType).map(item => [item.region, item.available]));
        return { regions: rows.map(item => {
          const label = item.label || item.id;
          if (item.status === 'outage') return regionOption(item.id, label, '云商报告区域故障');
          if (stock.get(item.id) === false) return { ...regionOption(item.id, label, '当前机型不可用'), typeUnavailable: true };
          return { id: item.id, label, ...(availability && stock.get(item.id) !== true ? { detail: '当前机型库存待核实' } : {}) };
        }) };
      }
      const [sizes, images, availability] = await Promise.all([
        list('/linode/types'),
        list('/images', 'data', { 'X-Filter': JSON.stringify({ is_public: true }) }),
        request('/regions/' + enc(region) + '/availability').catch(error => optional(error, () => null))
      ]);
      const plans = Array.isArray(availability) ? availability : availability?.data;
      const available = Array.isArray(plans) ? new Set(plans.filter(item => item.available === true).map(item => item.plan)) : null;
      return { sizes: sizes.filter(item => !available || available.has(item.id)).map(item => {
        const price = item.region_prices?.find(entry => entry.id === region) || item.price;
        return { id: item.id, label: item.label || item.id, ...sizePrice(price?.monthly, price?.hourly),
          detail: [item.id, item.vcpus ? item.vcpus + ' 核' : '', item.memory ? item.memory + ' MB' : ''].filter(Boolean).join(' · ') };
      }), images: choices(images.filter(item => item.is_public === true && !item.deprecated && !['pending', 'creating', 'unavailable'].includes(item.status)
        && (!item.regions?.length || item.regions.some(entry => (entry.region || entry) === region && (!entry.status || entry.status === 'available'))))) };
    },
    create: async (spec, name, password, _requestId, beforeMutation) => map(await request('/linode/instances', 'POST', {
      label: name, region: spec.region, image: spec.image, type: spec.size, booted: true,
      ...(password ? { root_pass: password } : {}),
      ...(spec.sshKey ? { authorized_keys: [spec.sshKey] } : {}), tags: ['nurossh']
    }, beforeMutation)),
    action: (vm, action, beforeMutation) => request('/linode/instances/' + enc(vm.remoteId)
      + (action === 'delete' ? '' : '/' + ({ start: 'boot', stop: 'shutdown', reboot: 'reboot' })[action]),
      action === 'delete' ? 'DELETE' : 'POST', undefined, beforeMutation)
  };
}

function digitalocean(credentials, fetchImpl, dispatch) {
  const request = bearer('https://api.digitalocean.com/v2', credentials.token, fetchImpl, dispatch);
  const list = (path, key) => pages(request, path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=1', key,
    (data, p) => data.links?.pages?.next ? path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + (p + 1) : '');
  const map = vm => cloudInstance(vm?.id, vm?.name, vm?.region?.slug, vm?.size_slug, vm?.image?.slug || vm?.image?.id, vm?.status,
    [...(vm?.networks?.v4 || []), ...(vm?.networks?.v6 || [])].filter(ip => ip.type === 'public').map(ip => ip.ip_address));
  return {
    test: async () => {
      const result = await request('/droplets?per_page=1&page=1');
      if (!Array.isArray(result.droplets)) throw new CloudError(0);
    },
    get: async vm => map((await request('/droplets/' + enc(vm.remoteId))).droplet),
    list: async () => (await list('/droplets', 'droplets')).map(map),
    findCreated: async vm => {
      const rows = await list('/droplets?name=' + enc(vm.name), 'droplets');
      const matches = rows.filter(row => row.name === vm.name && row.region?.slug === vm.region);
      if (matches.length > 1) throw new CloudError(0, 'invalid_response');
      return matches[0] ? map(matches[0]) : null;
    },
    catalogs: async (region, { instanceType } = {}) => {
      if (!region) {
        const rows = await list('/regions', 'regions');
        const size = instanceType ? (await list('/sizes', 'sizes')).find(item => item.slug === instanceType) : null;
        return { regions: rows.map(item => regionOption(item.slug, item.name || item.slug,
          item.available === false ? '区域暂不可用' : instanceType && (!size || size.available === false || !size.regions?.includes(item.slug)) ? '当前机型不可用' : '')) };
      }
      const [sizes, images, privateImages, keys] = await Promise.all([list('/sizes', 'sizes'), list('/images?type=distribution', 'images'),
        list('/images?private=true', 'images').catch(error => optional(error, () => [])),
        list('/account/keys', 'ssh_keys').catch(error => optional(error, () => []))]);
      return { sizes: sizes.filter(item => item.available !== false && item.regions?.includes(region)).map(item => ({
        id: item.slug, label: item.slug, ...sizePrice(item.price_monthly, item.price_hourly)
      })),
        images: choices([...new Map([...images, ...privateImages].filter(x => x.regions?.includes(region)).map(x => [x.slug || x.id, x])).values()]
          .map(x => ({ id: x.slug || x.id, label: [x.distribution, x.name].filter(Boolean).join(' ') }))),
        keys: choices(keys, 'fingerprint', 'name') };
    },
    create: async (spec, name, _password, _requestId, beforeMutation) => map((await request('/droplets', 'POST', {
      name, region: spec.region, size: spec.size, image: /^\d+$/.test(spec.image) ? Number(spec.image) : spec.image,
      ipv6: spec.ipv6 === true, ssh_keys: spec.keyName ? [spec.keyName] : [], tags: ['nurossh'],
      ...(spec.sshKey ? { user_data: '#cloud-config\nssh_authorized_keys:\n  - ' + JSON.stringify(spec.sshKey) } : {})
    }, beforeMutation)).droplet),
    action: (vm, action, beforeMutation) => request('/droplets/' + enc(vm.remoteId) + (action === 'delete' ? '' : '/actions'),
      action === 'delete' ? 'DELETE' : 'POST', action === 'delete' ? undefined : { type: ({ start: 'power_on', stop: 'shutdown', reboot: 'reboot' })[action] },
      beforeMutation)
  };
}

function azure(credentials, fetchImpl, dispatch) {
  const sub = '/subscriptions/' + enc(credentials.subscriptionId);
  const group = sub + '/resourceGroups/' + enc(credentials.resourceGroup);
  const vmPath = name => group + '/providers/Microsoft.Compute/virtualMachines' + (name ? '/' + enc(name) : '');
  const nicPath = name => group + '/providers/Microsoft.Network/networkInterfaces/' + enc(name);
  const ipPath = name => group + '/providers/Microsoft.Network/publicIPAddresses/' + enc(name);
  const vmVersion = '?api-version=2024-07-01', netVersion = '?api-version=2024-05-01';
  const networkVersion = id => id + netVersion;
  const readToken = tokenCache(() => dispatch(() => cloudRequest('https://login.microsoftonline.com/' + enc(credentials.tenantId) + '/oauth2/v2.0/token', {
    method: 'POST', fetchImpl, tokenRequest: true, body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret,
      grant_type: 'client_credentials', scope: ARM + '/.default' })
  })));
  const request = (path, method, body, includeHeaders, beforeMutation) =>
    oauthResourceRequest(readToken, dispatch, ARM + path, { fetchImpl, method, body, includeHeaders }, beforeMutation);
  const list = path => pages(request, path, 'value', data => {
    if (!data.nextLink) return '';
    const link = new URL(data.nextLink);
    if (link.origin !== ARM) throw new CloudError(0);
    return link.pathname + link.search;
  });
  function map(vm, addresses = []) {
    const p = vm.properties || {};
    const power = p.instanceView?.statuses?.find(s => s.code?.startsWith('PowerState/'))?.code.split('/')[1];
    const status = p.provisioningState === 'Succeeded' ? power || 'unknown' : p.provisioningState || 'creating';
    const image = p.storageProfile?.imageReference || {};
    return cloudInstance(vm.name, vm.name, vm.location, p.hardwareProfile?.vmSize || '', [image.publisher, image.offer, image.sku, image.version].filter(Boolean).join(':'),
      status, addresses,
      { ...(p.vmId ? { resourceIdentity: p.vmId } : {}) });
  }
  async function instances() {
    const [vms, nics, ips] = await Promise.all([
      list(vmPath() + vmVersion),
      list(group + '/providers/Microsoft.Network/networkInterfaces' + netVersion),
      list(group + '/providers/Microsoft.Network/publicIPAddresses' + netVersion)
    ]);
    const byNic = new Map(nics.map(item => [item.id.toLowerCase(), item]));
    const byIp = new Map(ips.map(item => [item.id.toLowerCase(), item.properties?.ipAddress]));
    const needsPowerState = vms.filter(vm => vm.properties?.provisioningState === 'Succeeded' && !vm.properties.instanceView);
    for (let offset = 0; offset < needsPowerState.length; offset += 6) {
      await Promise.all(needsPowerState.slice(offset, offset + 6).map(async vm => {
        try {
          const instanceView = await request(vmPath(vm.name) + '/instanceView' + vmVersion);
          vm.properties = { ...vm.properties, instanceView };
        } catch (error) {
          if (!['missing', 'permission'].includes(error.kind)) throw error;
        }
      }));
    }
    return vms.map(vm => map(vm, (vm.properties?.networkProfile?.networkInterfaces || []).flatMap(nic =>
      (byNic.get(nic.id.toLowerCase())?.properties?.ipConfigurations || []).map(config => byIp.get(config.properties?.publicIPAddress?.id?.toLowerCase())))));
  }
  async function getInstance(vm, owner) {
    const path = vmPath(vm.remoteId);
    const value = await findResource(path + vmVersion + '&$expand=instanceView');
    if (!value) return null;
    if (owner && value.tags?.nurossh !== owner) throw new CloudError(400, 'instance_identity_changed');
    const readAttached = async path => {
      try { return await request(path); }
      catch (error) { if (error.kind === 'missing') throw new CloudError(0); throw error; }
    };
    const p = value.properties || {};
    p.instanceView ||= await readAttached(path + '/instanceView' + vmVersion);
    const nics = await Promise.all((p.networkProfile?.networkInterfaces || []).map(nic => readAttached(networkVersion(nic.id))));
    const ipIds = nics.flatMap(nic => (nic.properties?.ipConfigurations || []).map(config => config.properties?.publicIPAddress?.id).filter(Boolean));
    const ips = await Promise.all(ipIds.map(id => readAttached(networkVersion(id))));
    return map({ ...value, properties: p }, ips.map(ip => ip.properties?.ipAddress));
  }
  async function putNetwork(path, spec, beforeMutation) {
    let result = await request(path, 'PUT', spec, false, beforeMutation);
    const waiting = state => !state || PROVISIONING.has(String(state).toLowerCase());
    for (let i = 0; i < 15 && waiting(result.properties?.provisioningState); i++) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      result = await findResource(path) || {};
    }
    if (result.properties?.provisioningState !== 'Succeeded') throw new CloudError(0);
  }
  async function findResource(path) {
    try { return await request(path); }
    catch (error) { if (error.kind === 'missing') return null; throw error; }
  }
  async function removeUnattached(path, owner, attachment) {
    const resource = await findResource(path);
    if (!resource) return true;
    if (resource.tags?.nurossh !== owner || resource.properties?.[attachment]) return false;
    await request(path, 'DELETE');
    return !await findResource(path);
  }
  return {
    test: () => request(group + '?api-version=2021-04-01'),
    accountOptions: async () => {
      const { subscriptionId, resourceGroup } = credentials;
      const subscriptions = await list('/subscriptions?api-version=2022-12-01').catch(error => {
        if (subscriptionId && resourceGroup && error.kind === 'permission') return [];
        throw error;
      });
      const enabled = subscriptions.filter(item => item.state === 'Enabled');
      const selectedSubscription = subscriptionId || (enabled.length === 1 ? enabled[0].subscriptionId : '');
      let resourceGroups = selectedSubscription ? await list('/subscriptions/' + enc(selectedSubscription) + '/resourcegroups?api-version=2021-04-01').catch(error => {
        if (resourceGroup && error.kind === 'permission') return [];
        throw error;
      }) : [];
      if (subscriptionId && resourceGroup && !resourceGroups.some(item => item.name?.toLowerCase() === resourceGroup.toLowerCase())) {
        resourceGroups = [...resourceGroups, await request(group + '?api-version=2021-04-01')];
      }
      if (subscriptionId && resourceGroup && !enabled.some(item => item.subscriptionId.toLowerCase() === subscriptionId.toLowerCase())) {
        enabled.push({ subscriptionId });
      }
      return { subscriptions: choices(enabled, 'subscriptionId', 'displayName'), selectedSubscription, selectedResourceGroup: resourceGroup || '',
        resourceGroups: named(resourceGroups) };
    },
    get: getInstance,
    findCreated: vm => getInstance({ ...vm, remoteId: vm.name }, vm.name),
    list: instances,
    catalogs: async (region, spec = {}) => {
      if (!region) return { regions: choices(await list(sub + '/locations?api-version=2022-12-01'), 'name', 'displayName') };
      const location = sub + '/providers/Microsoft.Compute/locations/' + enc(region);
      const publishersPath = location + '/publishers';
      const offersPath = publishersPath + '/' + enc(spec.publisher || '') + '/artifacttypes/vmimage/offers';
      const skusPath = offersPath + '/' + enc(spec.offer || '') + '/skus';
      const imagePath = spec.sku ? skusPath + '/' + enc(spec.sku) + '/versions'
        : spec.offer ? skusPath : spec.publisher ? offersPath : publishersPath;
      const images = await request(imagePath + vmVersion).then(data => Array.isArray(data) ? data : data.value || []);
      if (spec.publisher) return { [spec.sku ? 'versions' : spec.offer ? 'skus' : 'offers']: named(images) };
      const regionOnly = items => items.filter(item => item.location === region);
      const [sizes, networks, firewalls] = await Promise.all([
        list(location + '/vmSizes' + vmVersion),
        list(sub + '/providers/Microsoft.Network/virtualNetworks' + netVersion)
          .catch(error => optional(error, () => list(group + '/providers/Microsoft.Network/virtualNetworks' + netVersion))),
        list(sub + '/providers/Microsoft.Network/networkSecurityGroups' + netVersion)
          .catch(error => optional(error, () => list(group + '/providers/Microsoft.Network/networkSecurityGroups' + netVersion)))
      ]);
      return { sizes: named(sizes), publishers: named(images),
        networks: regionOnly(networks).flatMap(network => (network.properties?.subnets || []).map(item => ({
          id: item.id, label: network.name + ' / ' + item.name, publicIpv6: azureDualStack(item)
        }))),
        firewalls: choices(regionOnly(firewalls), 'id', 'name') };
    },
    create: async (spec, name, password, _requestId, beforeMutation) => {
      if (spec.ipv6 && !azureDualStack(await request(networkVersion(spec.network)))) throw new CloudError(400, 'ipv6_subnet');
      const [publisher, offer, sku, version] = spec.image.split(':');
      const tags = { nurossh: name };
      const netId = (namespace, type, label) => group + '/providers/' + namespace + '/' + type + '/' + label;
      const ipIds = [];
      for (const family of spec.ipv6 ? ['IPv4', 'IPv6'] : ['IPv4']) {
        const ipName = name + '-ip' + family.at(-1), ipId = netId('Microsoft.Network', 'publicIPAddresses', ipName);
        await putNetwork(ipPath(ipName) + netVersion, {
          location: spec.region, tags, sku: { name: 'Standard' }, properties: { publicIPAllocationMethod: 'Static', publicIPAddressVersion: family }
        }, family === 'IPv4' ? beforeMutation : undefined);
        ipIds.push({ id: ipId, family });
      }
      const nicId = netId('Microsoft.Network', 'networkInterfaces', name);
      await putNetwork(nicPath(name) + netVersion, {
        location: spec.region, tags, properties: {
          ...(spec.firewall ? { networkSecurityGroup: { id: spec.firewall } } : {}),
          ipConfigurations: ipIds.map(({ id, family }, index) => ({
            name: 'public-' + family.toLowerCase(), properties: { primary: index === 0,
              privateIPAddressVersion: family, privateIPAllocationMethod: 'Dynamic', subnet: { id: spec.network },
              publicIPAddress: { id, properties: { deleteOption: 'Delete' } } }
          }))
        }
      });
      const ssh = spec.sshKey ? { publicKeys: [{ path: '/home/' + spec.username + '/.ssh/authorized_keys', keyData: spec.sshKey }] } : undefined;
      const response = await request(vmPath(name) + vmVersion, 'PUT', {
        location: spec.region, tags, properties: { hardwareProfile: { vmSize: spec.size },
          storageProfile: { imageReference: { publisher, offer, sku, version }, osDisk: { createOption: 'FromImage', deleteOption: 'Delete' } },
          osProfile: { computerName: name, adminUsername: spec.username, ...(password ? { adminPassword: password } : {}),
            linuxConfiguration: { disablePasswordAuthentication: !password, ...(ssh ? { ssh } : {}) } },
          networkProfile: { networkInterfaces: [{ id: nicId, properties: { primary: true, deleteOption: 'Delete' } }] }
        }
      }, true);
      const statusUrl = response.headers.get('azure-asyncoperation') || response.headers.get('operation-location');
      const tracking = statusUrl || (response.status === 202 ? response.headers.get('location') : '');
      const cloudOperation = tracking ? armOperationPath(tracking) : '';
      return { ...map({ name, location: spec.region, ...response.data }), cloudOperation, operationUsesHttpStatus: Boolean(tracking && !statusUrl) };
    },
    creationStatus: async vm => {
      const response = await request(armOperationPath(vm.cloudOperation), 'GET', undefined, true);
      const operation = response.data;
      const status = String(operation.status || operation.properties?.provisioningState || '').toLowerCase();
      if (status === 'failed' || status === 'canceled' || status === 'cancelled') throw new CloudError(400, operation.error?.code);
      if (vm.operationUsesHttpStatus && !status) return response.status !== 202;
      return status === 'succeeded';
    },
    action: (vm, action, beforeMutation) => request(vmPath(vm.remoteId)
      + (action === 'delete' ? '' : '/' + ({ start: 'start', stop: 'deallocate', reboot: 'restart' })[action]) + vmVersion,
      action === 'delete' ? 'DELETE' : 'POST', undefined, false, beforeMutation),
    cleanupCreate: async vm => {
      if (await findResource(vmPath(vm.name) + vmVersion)) return false;
      if (!await removeUnattached(nicPath(vm.name) + netVersion, vm.name, 'virtualMachine')) return false;
      for (const suffix of vm.spec.ipv6 ? ['4', '6'] : ['4']) {
        if (!await removeUnattached(ipPath(vm.name + '-ip' + suffix) + netVersion, vm.name, 'ipConfiguration')) return false;
      }
      return true;
    }
  };
}

function armOperationPath(value) {
  const target = new URL(value, ARM);
  if (target.origin !== ARM) throw new CloudError(0);
  return target.pathname + target.search;
}

function tokenCache(load) {
  let token, expires = 0, pending;
  const read = async () => {
    if (token && Date.now() < expires) return token;
    pending ||= load().then(result => {
      if (typeof result.access_token !== 'string' || !result.access_token) throw new CloudError(0, 'invalid_response');
      token = result.access_token;
      expires = Date.now() + Math.max(0, (Number(result.expires_in) || 3600) - 90) * 1000;
      return token;
    }).finally(() => { pending = null; });
    return pending;
  };
  read.invalidate = rejected => { if (token === rejected) expires = 0; };
  return read;
}

async function oauthResourceRequest(readToken, dispatch, url, options, beforeMutation) {
  const send = token => dispatch(() => {
    beforeMutation?.();
    return cloudRequest(url, { ...options, token });
  });
  const token = await readToken();
  try {
    return await send(token);
  } catch (error) {
    if (error?.status !== 401) throw error;
    readToken.invalidate(token);
    if (options.method && options.method !== 'GET') throw error;
    return send(await readToken());
  }
}

function gcp(credentials, fetchImpl, dispatch) {
  const p = credentials.serviceAccount;
  const base = '/projects/' + enc(p.project_id), zone = region => base + '/zones/' + enc(region);
  const vmPath = vm => zone(vm.region) + '/instances/' + enc(vm.remoteId);
  const readToken = tokenCache(() => {
    const now = Math.floor(Date.now() / 1000);
    const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    const assertion = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({ iss: p.client_email,
      scope: 'https://www.googleapis.com/auth/compute', aud: TOKEN, iat: now, exp: now + 3600 });
    let signed;
    try { signed = createSign('RSA-SHA256').update(assertion).sign(p.private_key, 'base64url'); }
    catch { throw new CloudError(401); }
    return dispatch(() => cloudRequest(TOKEN, { method: 'POST', fetchImpl, tokenRequest: true,
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertion + '.' + signed }) }));
  });
  const request = (path, method, body, beforeMutation) =>
    oauthResourceRequest(readToken, dispatch, COMPUTE + path, { method, body, fetchImpl }, beforeMutation);
  const list = (path, map = r => r.items || []) => pages(async url => {
    const data = await request(url);
    return { ...data, rows: map(data) };
  }, path, 'rows', data => data.nextPageToken ? path + (path.includes('?') ? '&' : '?') + 'pageToken=' + enc(data.nextPageToken) : '');
  const subnetsPath = zoneName => base + '/regions/' + enc(zoneName.replace(/-[a-z]$/, '')) + '/subnetworks';
  const map = vm => cloudInstance(vm.name, vm.name, vm.zone?.split('/').at(-1), vm.machineType?.split('/').at(-1),
    vm.disks?.find(d => d.boot)?.licenses?.[0]?.split('/').at(-1), vm.status,
    (vm.networkInterfaces || []).flatMap(nic => [
      ...(nic.accessConfigs || []).flatMap(config => [config.natIP, config.externalIpv6]),
      ...(nic.ipv6AccessConfigs || []).map(config => config.externalIpv6)
    ]),
    { ...(vm.id ? { resourceIdentity: String(vm.id) } : {}) });
  async function wait(op) {
    for (let i = 0; i < 16 && op?.status !== 'DONE'; i++) {
      if (!op?.name || !op.zone) throw new CloudError(0);
      await new Promise(resolve => setTimeout(resolve, 1500));
      op = await request(zone(op.zone.split('/').at(-1)) + '/operations/' + enc(op.name));
    }
    if (op?.error?.errors?.length) {
      throw Object.assign(new CloudError(400, op.error.errors[0].code), { operationFailed: op.status === 'DONE' });
    }
    if (op?.status !== 'DONE') throw new CloudError(0);
  }
  async function addRotationAddress(path, nic, accessConfig, requestId) {
    const params = new URLSearchParams({ networkInterface: nic.name });
    if (requestId) params.set('requestId', requestId);
    await wait(await request(path + '/addAccessConfig?' + params, 'POST', {
      name: accessConfig?.name || 'External NAT', type: 'ONE_TO_ONE_NAT',
      ...(accessConfig?.networkTier ? { networkTier: accessConfig.networkTier } : {})
    }));
  }
  return {
    test: async () => {
      const result = await request(base + '/zones?maxResults=1');
      if (!Array.isArray(result.items) && result.kind !== 'compute#zoneList') throw new CloudError(0);
    },
    get: async vm => map(await request(vmPath(vm))),
    findCreated: async vm => {
      try {
        const result = await request(vmPath({ ...vm, remoteId: vm.name }));
        if (result.labels?.nurossh !== vm.name) throw new CloudError(400, 'instance_identity_changed');
        return map(result);
      } catch (error) {
        if (error.kind === 'missing') return null;
        throw error;
      }
    },
    list: async () => (await list(base + '/aggregated/instances?returnPartialSuccess=true', r => {
      if (!r.items && r.kind !== 'compute#instanceAggregatedList') throw new CloudError(0);
      const scopes = Object.values(r.items || {});
      if (scopes.some(scope => scope.warning && scope.warning.code !== 'NO_RESULTS_ON_PAGE')
        || r.unreachables?.length) throw new CloudError(0);
      return scopes.flatMap(item => item.instances || []);
    })).map(map),
    catalogs: async (region, { instanceType } = {}) => {
      if (!region) {
        const zones = await list(base + '/zones');
        const filter = new URLSearchParams({ filter: 'name = ' + JSON.stringify(instanceType), returnPartialSuccess: 'true' });
        const offerings = instanceType ? await list(base + '/aggregated/machineTypes?' + filter, data => {
          if (data.unreachables?.length || Object.values(data.items || {}).some(scope => scope.warning && scope.warning.code !== 'NO_RESULTS_ON_PAGE')) throw new CloudError(0);
          return Object.entries(data.items || {}).filter(([, scope]) => scope.machineTypes?.some(type => type.name === instanceType)).map(([name]) => name.split('/').at(-1));
        }) : null;
        const available = offerings && new Set(offerings);
        return { regions: zones.map(item => regionOption(item.name, item.name,
          item.status && item.status !== 'UP' ? '可用区暂不可用' : available && !available.has(item.name) ? '当前机型不可用' : '')) };
      }
      const projects = [p.project_id, 'debian-cloud', 'ubuntu-os-cloud', 'rocky-linux-cloud', 'rhel-cloud', 'cos-cloud'];
      const [types, networks, subnets, ...imageGroups] = await Promise.all([
        list(zone(region) + '/machineTypes'), list(base + '/global/networks'),
        list(subnetsPath(region)),
        ...projects.map(project => list('/projects/' + enc(project) + '/global/images').catch(error => optional(error, () => [])))
      ]);
      const images = imageGroups.flatMap((group, index) => group.filter(item => !item.deprecated && item.status === 'READY').map(item => ({
        id: item.selfLink, label: item.name, detail: projects[index], architecture: item.architecture
      })));
      return { sizes: named(types), networks: named(networks),
        subnets: subnets.map(item => ({
          id: item.name, label: item.name, network: item.network?.split('/').at(-1), publicIpv6: gcpPublicDualStack(item)
        })), images };
    },
    create: async (spec, name, _password, requestId, beforeMutation) => {
      const network = base.slice(1) + '/global/networks/' + (spec.network || 'default');
      const config = { network, accessConfigs: [{ name: 'External NAT', type: 'ONE_TO_ONE_NAT' }] };
      let subnet = spec.subnet;
      if (spec.ipv6) {
        const subnets = subnet ? [await request(subnetsPath(spec.region) + '/' + enc(subnet))] : await list(subnetsPath(spec.region));
        const compatible = subnets.filter(row => row.name && gcpPublicDualStack(row)
          && (row.network === network || row.network?.endsWith('/' + network)));
        if (!compatible.length) throw new CloudError(400, 'ipv6_subnet');
        if (compatible.length > 1) throw new CloudError(400, 'ipv6_subnet_selection');
        subnet = compatible[0].name;
        config.stackType = 'IPV4_IPV6';
        config.ipv6AccessConfigs = [{ name: 'External IPv6', type: 'DIRECT_IPV6', networkTier: 'PREMIUM' }];
      }
      if (subnet) config.subnetwork = subnetsPath(spec.region).slice(1) + '/' + enc(subnet);
      const op = await request(zone(spec.region) + '/instances?requestId=' + enc(requestId), 'POST', {
        name, machineType: 'zones/' + spec.region + '/machineTypes/' + spec.size, labels: { nurossh: name },
        disks: [{ boot: true, autoDelete: true, initializeParams: { sourceImage: spec.image } }],
        networkInterfaces: [config],
        metadata: { items: [{ key: 'ssh-keys', value: spec.username + ':' + spec.sshKey }, { key: 'block-project-ssh-keys', value: 'true' }] }
      }, beforeMutation);
      if (op.error?.errors?.length) throw new CloudError(400, op.error.errors[0].code);
      if (!['PENDING', 'RUNNING', 'DONE'].includes(op.status)) throw new CloudError(0);
      return cloudInstance(name, name, spec.region, spec.size, spec.image, 'creating', [], {
        cloudOperation: op.status !== 'DONE' && op.name ? op.name : '',
        ...(op.targetId ? { resourceIdentity: String(op.targetId) } : {})
      });
    },
    creationStatus: async vm => {
      const op = await request(zone(vm.region) + '/operations/' + enc(vm.cloudOperation));
      if (op.error?.errors?.length) throw new CloudError(400, op.error.errors[0].code);
      return op.status === 'DONE';
    },
    action: async (vm, action, beforeMutation) => {
      const operation = await request(vmPath(vm) + (action === 'delete' ? '' : '/' + ({ start: 'start', stop: 'stop', reboot: 'reset' })[action]),
        action === 'delete' ? 'DELETE' : 'POST', undefined, beforeMutation);
      try { await wait(operation); }
      catch (error) {
        if (error instanceof CloudError && !error.operationFailed) error.operationAccepted = true;
        throw error;
      }
    },
    rotate: async (vm, beforeMutation, requestId) => {
      const path = vmPath(vm), current = await request(path), nic = current.networkInterfaces?.[0];
      if (!nic?.name || current.networkInterfaces.length !== 1 || nic.accessConfigs?.length > 1) throw new CloudError(400, 'rotation_unsupported');
      if (vm.resourceIdentity && String(current.id) !== vm.resourceIdentity) throw new CloudError(400, 'instance_identity_changed');
      const existing = nic.accessConfigs?.[0];
      if (existing?.natIP && !vm.addresses.includes(existing.natIP)) throw new CloudError(0);
      // The address is released by Compute Engine only when it is ephemeral.
      if (existing) {
        const region = vm.region.replace(/-[a-z]$/, '');
        const reserved = await list(base + '/regions/' + enc(region) + '/addresses');
        if (reserved.some(address => address.address === existing.natIP)) throw new CloudError(400, 'rotation_unsupported');
      }
      if (!existing) throw new CloudError(0);
      const accessConfig = { name: existing.name, networkTier: existing.networkTier };
      await wait(await request(path + '/deleteAccessConfig?networkInterface=' + enc(nic.name) + '&accessConfig=' + enc(existing.name),
        'POST', undefined, () => beforeMutation?.({ accessConfig })));
      await addRotationAddress(path, nic, accessConfig, requestId);
    },
    restoreRotationAddress: async (vm, requestId, accessConfig) => {
      const path = vmPath(vm), current = await request(path);
      if (vm.resourceIdentity && String(current.id) !== vm.resourceIdentity) throw new CloudError(400, 'instance_identity_changed');
      const nic = current.networkInterfaces?.[0];
      if (!nic?.name || current.networkInterfaces.length !== 1 || current.status !== 'RUNNING'
        || !Array.isArray(nic.accessConfigs ?? [])) throw new CloudError(0);
      if (nic.accessConfigs?.length) return;
      await addRotationAddress(path, nic, accessConfig, requestId);
    }
  };
}

function aws(credentials, defaultRegion, transport, dispatch) {
  let sdk;
  const clients = new Map();
  const call = (region, command, input, beforeMutation) => dispatch(async () => {
    sdk ||= await import('@aws-sdk/client-ec2');
    const selected = region || defaultRegion || 'us-east-1';
    if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(selected)) throw new CloudError(400);
    if (!clients.has(selected)) clients.set(selected, new sdk.EC2Client({
      region: selected, credentials, maxAttempts: 1, ignoreConfiguredEndpointUrls: true,
      requestHandler: { httpsAgent: transport.agent, httpAgent: transport.httpAgent,
        connectionTimeout: CLOUD_REQUEST_TIMEOUT, socketTimeout: CLOUD_REQUEST_TIMEOUT }
    }));
    beforeMutation?.();
    return boundedCloudRequest(async signal => {
      try {
        return await clients.get(selected).send(new sdk[command + 'Command'](input), { abortSignal: signal });
      } catch (error) {
        const status = error.$metadata?.httpStatusCode;
        if (!status && (signal.aborted || error.name === 'TimeoutError' || error.code || error.cause || error instanceof CloudProxyConnectionError)) {
          throw requestFailure(error, signal);
        }
        throw new CloudError(status || 0, error.name, error.$response?.headers?.['retry-after']);
      }
    }, command.startsWith('Describe'));
  });
  const regions = async () => (await call('', 'DescribeRegions', {})).Regions || [];
  const regionOptions = async () => ({ regions: named(await regions(), 'RegionName') });
  const paged = async (region, command, input, field) => pages(async path => {
    const result = await call(region, command, { ...input, ...(path === '-' ? {} : { NextToken: path }) });
    return { ...result, [field]: result[field] ?? [] };
  }, '-', field, data => data.NextToken || '');
  const map = (vm, region) => cloudInstance(vm.InstanceId, vm.Tags?.find(x => x.Key === 'Name')?.Value, region, vm.InstanceType, vm.ImageId, vm.State?.Name,
    [vm.PublicIpAddress, ...(vm.NetworkInterfaces || []).flatMap(nic => [
      nic.Association?.PublicIp, ...(nic.PrivateIpAddresses || []).map(ip => ip.Association?.PublicIp),
      ...(nic.Ipv6Addresses || []).map(ip => ip.Ipv6Address)
    ])], { ...(vm.ClientToken ? { createToken: vm.ClientToken } : {}) });
  return {
    test: regions,
    accountOptions: regionOptions,
    findCreated: async vm => {
      const rows = await paged(vm.region, 'DescribeInstances', {
        Filters: [{ Name: 'client-token', Values: [vm.id] }], MaxResults: 100
      }, 'Reservations');
      const matches = rows.flatMap(row => row.Instances || []).filter(instance => instance.State?.Name !== 'terminated');
      if (matches.length > 1 || matches.some(instance => instance.ClientToken !== vm.id)) throw new CloudError(0, 'invalid_response');
      return matches[0] ? map(matches[0], vm.region) : null;
    },
    get: async vm => {
      const result = await call(vm.region, 'DescribeInstances', { InstanceIds: [vm.remoteId] });
      const found = result.Reservations?.[0]?.Instances?.[0];
      return found && found.State?.Name !== 'terminated' ? map(found, vm.region) : null;
    },
    list: async region => (await paged(region || defaultRegion, 'DescribeInstances', { Filters: [{ Name: 'instance-state-name', Values: ['pending', 'running', 'stopping', 'stopped', 'shutting-down'] }], MaxResults: 100 }, 'Reservations')).flatMap(r => r.Instances || []).map(vm => map(vm, region || defaultRegion)),
    catalogs: async (region, spec = {}) => {
      if (!region) return regionOptions();
      if (spec.imageSource) {
        const sources = { amazon: 'amazon', debian: '136693071363', ubuntu: '099720109477', custom: 'self' };
        const owner = sources[spec.imageSource];
        if (!owner) throw new CloudError(400);
        const filters = [{ Name: 'state', Values: ['available'] }, { Name: 'is-public', Values: [owner === 'self' ? 'false' : 'true'] }];
        if (spec.instanceType) {
          const result = await call(region, 'DescribeInstanceTypes', { InstanceTypes: [spec.instanceType] });
          const architectures = result.InstanceTypes?.[0]?.ProcessorInfo?.SupportedArchitectures;
          if (architectures?.length) filters.push({ Name: 'architecture', Values: architectures });
        }
        if (owner === 'amazon') filters.push({ Name: 'name', Values: ['al2023-ami-2023*-kernel-*'] });
        if (owner === sources.ubuntu) filters.push({ Name: 'name', Values: ['ubuntu/images/hvm-ssd*/ubuntu-*-server-*'] });
        const images = await paged(region, 'DescribeImages', { Owners: [owner], Filters: filters, MaxResults: 100 }, 'Images');
        return { images: images.filter(x => !x.Platform && x.RootDeviceType === 'ebs')
          .sort((a, b) => (b.CreationDate || '').localeCompare(a.CreationDate || '')).map(x => ({ id: x.ImageId, label: x.Name || x.ImageId, architecture: x.Architecture })) };
      }
      const [sizes, networks, keys, firewalls] = await Promise.all([
        paged(region, 'DescribeInstanceTypeOfferings', { LocationType: 'region', MaxResults: 100 }, 'InstanceTypeOfferings'),
        paged(region, 'DescribeSubnets', { MaxResults: 100 }, 'Subnets'), call(region, 'DescribeKeyPairs', {}).catch(error => optional(error, () => ({}))),
        paged(region, 'DescribeSecurityGroups', { MaxResults: 100 }, 'SecurityGroups')
      ]);
      return { sizes: named(sizes, 'InstanceType'),
        networks: networks.filter(item => item.State === 'available').map(item => ({ id: item.SubnetId,
          label: item.Tags?.find(tag => tag.Key === 'Name')?.Value || item.SubnetId, detail: item.AvailabilityZone, network: item.VpcId,
          publicIpv6: awsPublicDualStack(item), autoIpv6: item.AssignIpv6AddressOnCreation === true })),
        keys: named(keys.KeyPairs || [], 'KeyName'),
        firewalls: firewalls.map(item => ({ id: item.GroupId, label: item.GroupName, network: item.VpcId })) };
    },
    create: async (spec, name, _password, requestId, beforeMutation) => {
      if (spec.ipv6 && spec.network) {
        const { Subnets } = await call(spec.region, 'DescribeSubnets', { SubnetIds: [spec.network] });
        if (!Subnets?.[0]) throw new CloudError(0);
        if (!awsPublicDualStack(Subnets[0])) throw new CloudError(400, 'ipv6_subnet');
      }
      const result = await call(spec.region, 'RunInstances', {
        ImageId: spec.image, InstanceType: spec.size, MinCount: 1, MaxCount: 1, ClientToken: requestId,
        ...(spec.keyName ? { KeyName: spec.keyName } : {}),
        ...(spec.sshKey ? { UserData: Buffer.from('#cloud-config\nssh_authorized_keys:\n  - ' + JSON.stringify(spec.sshKey)).toString('base64') } : {}),
        NetworkInterfaces: [{ DeviceIndex: 0, DeleteOnTermination: true, AssociatePublicIpAddress: true,
          ...(spec.network ? { SubnetId: spec.network } : {}), ...(spec.firewall ? { Groups: [spec.firewall] } : {}), ...(spec.ipv6 ? { Ipv6AddressCount: 1 } : {}) }],
        TagSpecifications: [{ ResourceType: 'instance', Tags: [{ Key: 'Name', Value: name }, { Key: 'nurossh', Value: name }] }]
      }, beforeMutation);
      if (!result.Instances?.[0]) throw new CloudError(0);
      return map(result.Instances[0], spec.region);
    },
    action: (vm, action, beforeMutation) => call(vm.region,
      ({ start: 'StartInstances', stop: 'StopInstances', reboot: 'RebootInstances', delete: 'TerminateInstances' })[action],
      { InstanceIds: [vm.remoteId] }, beforeMutation),
    rotate: async (vm, beforeMutation) => {
      const current = await call(vm.region, 'DescribeInstances', { InstanceIds: [vm.remoteId] });
      const instance = current.Reservations?.[0]?.Instances?.[0];
      if (!instance || instance.State?.Name !== 'running') throw new CloudError(0);
      if (instance.PublicIpAddress && !vm.addresses.includes(instance.PublicIpAddress)) throw new CloudError(0);
      if (instance.RootDeviceType !== 'ebs' || instance.InstanceLifecycle === 'spot'
        || !instance.PublicIpAddress || instance.NetworkInterfaces?.length !== 1) throw new CloudError(400, 'rotation_unsupported');
      const elastic = await call(vm.region, 'DescribeAddresses', { Filters: [{ Name: 'instance-id', Values: [vm.remoteId] }] });
      if (elastic.Addresses?.length) throw new CloudError(400, 'rotation_unsupported');
      await call(vm.region, 'StopInstances', { InstanceIds: [vm.remoteId] }, beforeMutation);
    },
    resumeRotation: vm => call(vm.region, 'StartInstances', { InstanceIds: [vm.remoteId] }),
    dispose: () => {
      for (const client of clients.values()) client.destroy();
      transport.dispose();
    }
  };
}

export function createCloudProvider(provider, credentials, region, fetchImpl, connect, dispatch = direct) {
  const factories = { linode, digitalocean, azure, gcp };
  const transport = connect || !fetchImpl || provider === 'aws' ? createCloudTransport(connect) : null;
  if (provider === 'aws') return aws(credentials, region, transport, dispatch);
  const request = transport?.fetch || fetchImpl;
  const source = provider === 'tencent' ? createTencentCloudProvider(credentials, request, dispatch, { CloudError, cloudRequest, cloudInstance })
    : factories[provider](credentials, request, dispatch);
  if (transport) source.dispose = () => transport.dispose();
  return source;
}
