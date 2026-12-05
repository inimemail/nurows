import { createHash, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const HOST = 'lighthouse.intl.tencentcloudapi.com';
const SERVICE = 'lighthouse';
const VERSION = '2020-03-24';
const CATALOG_TTL = 2 * 60_000;
const BUNDLE_REQUEST_INTERVAL = 225;
const digest = text => createHash('sha256').update(text).digest('hex');
const sign = (key, text) => createHmac('sha256', key).update(text).digest();
const money = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const adminUser = row => /\bubuntu\b/i.test([row.Platform, row.OsName, row.DisplayTitle].filter(Boolean).join(' ')) ? 'ubuntu' : 'root';
const purchase = (spec, count = 1) => ({
  BundleId: spec.size, BlueprintId: spec.image, InstanceCount: count,
  InstanceChargePrepaid: { Period: spec.period || 1, RenewFlag: 'NOTIFY_AND_MANUAL_RENEW' }
});
const quotaNames = {
  GENERAL_BUNDLE: 'GENERAL_BUNDLE_INSTANCE', STORAGE_BUNDLE: 'STORAGE_BUNDLE_INSTANCE',
  ENTERPRISE_BUNDLE: 'ENTERPRISE_BUNDLE_INSTANCE', EXCLUSIVE_BUNDLE: 'EXCLUSIVE_BUNDLE_INSTANCE', BEFAST_BUNDLE: 'BEFAST_BUNDLE_INSTANCE'
};
const defaultQuota = { RAZOR_SPEED_BUNDLE: 5, STARTER_BUNDLE: 20, GENERAL_BUNDLE: 20 };

export function tencentCloudHeaders(credentials, action, region, body, timestamp = Math.floor(Date.now() / 1000)) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const signed = 'content-type;host;x-tc-action';
  const canonical = ['POST', '/', '', 'content-type:' + contentType + '\nhost:' + HOST + '\nx-tc-action:' + action.toLowerCase() + '\n',
    signed, digest(JSON.stringify(body))].join('\n');
  const scope = date + '/' + SERVICE + '/tc3_request';
  const material = ['TC3-HMAC-SHA256', timestamp, scope, digest(canonical)].join('\n');
  const key = sign(sign(sign('TC3' + credentials.secretKey, date), SERVICE), 'tc3_request');
  const signature = sign(key, material).toString('hex');
  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${credentials.secretId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    'Content-Type': contentType, 'X-TC-Action': action, 'X-TC-Version': VERSION, 'X-TC-Timestamp': String(timestamp),
    ...(region ? { 'X-TC-Region': region } : {}), ...(credentials.sessionToken ? { 'X-TC-Token': credentials.sessionToken } : {})
  };
}

export function createTencentCloudProvider(credentials, fetchImpl, dispatch, { CloudError, cloudRequest, cloudInstance }) {
  const catalog = new Map();
  let nextBundleRequest = 0;
  const cache = (key, load) => {
    const entry = catalog.get(key);
    if (entry?.expires > Date.now()) return entry.pending;
    const pending = load().catch(error => {
      if (catalog.get(key)?.pending === pending) catalog.delete(key);
      throw error;
    });
    if (catalog.size >= 160 && !catalog.has(key)) catalog.delete(catalog.keys().next().value);
    catalog.set(key, { expires: Date.now() + CATALOG_TTL, pending });
    return pending;
  };

  function responseError({ Error: error, RequestId }, readOnly, headers) {
    const rawCode = String(error?.Code || '');
    const code = /^[A-Za-z0-9_.-]{1,100}$/.test(rawCode) ? rawCode : 'Unknown';
    const status = /^(InternalError|ServiceUnavailable|FailedOperation\.TradeCallBillingGatewayFailed)(\.|$)/.test(code) || (!readOnly && code === 'FailedOperation') ? 503
      : /^(AuthFailure\.UnauthorizedOperation|UnauthorizedOperation|IpInBlacklist|IpNotInWhitelist)(\.|$)/.test(code) ? 403
        : /^RequestLimitExceeded(\.|$)/.test(code) ? 429
          : /^ResourceNotFound\.Instance(?:Id)?NotFound$/.test(code) ? 404
            : /\.(InstanceCreating|InstanceOperationInProgress|LatestOperationUnfinished|IdempotentParameterMismatch)$/.test(code) ? 409 : 400;
    let classified = code;
    if (/^(ResourcesSoldOut\.|ResourceUnavailable\.BundleUnavailable|AuthFailure\.InvalidRegion|UnsupportedRegion|InvalidParameter\.BundleIdNotFound)/.test(code)) classified = 'capacity';
    if (/BundleAndBlueprintNotMatch|BundleNotSupportBlueprintPlatform|InvalidBundleBlueprintCombination|Blueprint(?:Id)?NotFound/.test(code)) classified = 'tencent_image';
    if (/SignatureExpire|RequestExpired/.test(code)) classified = 'tencent_clock';
    if (/InsufficientBalance|BalanceInsufficient/.test(code)) classified = 'tencent_balance';
    if (/\.(IsolateResourcesLimitExceeded|ResourceNotReturnable)$/.test(code)) classified = 'tencent_return_limit';
    if (code === 'UnsupportedOperation.InvalidInstanceState') classified = 'tencent_state';
    if (/^AuthFailure\.(TokenFailure|InvalidSecretId|SecretIdNotFound|InvalidAuthorization|SignatureFailure)$/.test(code)
      || code === 'UnauthorizedOperation.TokenInvalid') classified = 'invalidclient';
    if (code === 'AuthFailure.UnauthorizedOperation') classified = 'unauthorized_operation';
    const result = new CloudError(status, classified, headers.get('retry-after'));
    if (status === 503) result.message = '腾讯云 API 暂时无法处理请求';
    if (['IpInBlacklist', 'IpNotInWhitelist'].includes(code)) result.message = '腾讯云 API 拒绝当前出口 IP，请核对账号访问名单和代理';
    result.providerCode = code;
    result.requestId = /^[A-Za-z0-9-]{1,100}$/.test(RequestId || '') ? RequestId : '';
    result.message += '（' + code + (result.requestId ? ' · ' + result.requestId : '') + '）';
    return result;
  }

  function request(action, region, body = {}, { readOnly = true, beforeMutation } = {}) {
    return dispatch(async () => {
      if (action === 'DescribeBundles') {
        const time = performance.now();
        const wait = Math.max(0, nextBundleRequest - time);
        nextBundleRequest = time + wait + BUNDLE_REQUEST_INTERVAL;
        if (wait > 0) await delay(wait);
      }
      const headers = tencentCloudHeaders(credentials, action, region, body);
      beforeMutation?.();
      return cloudRequest('https://' + HOST + '/', { method: 'POST', body, headers, fetchImpl, readOnly, decode(data, responseHeaders) {
        const result = data.Response;
        if (!result || typeof result.RequestId !== 'string' || !result.RequestId) throw new CloudError(0, 'invalid_response');
        if (result.Error) {
          if (action === 'CreateInstances' && body.DryRun === true && result.Error.Code === 'DryRunOperation') return { RequestId: result.RequestId };
          throw responseError(result, readOnly, responseHeaders);
        }
        return result;
      } });
    });
  }

  async function list(action, region, input, field) {
    const items = [];
    let expected;
    for (let page = 0; page < 100; page++) {
      const result = await request(action, region, { ...input, Limit: 100, Offset: items.length });
      const rows = result[field];
      if (!Array.isArray(rows) || !Number.isSafeInteger(result.TotalCount) || result.TotalCount < 0) throw new CloudError(0, 'invalid_response');
      expected ??= result.TotalCount;
      if (expected !== result.TotalCount) throw new CloudError(0, 'invalid_response');
      items.push(...rows);
      if (items.length === expected) return items;
      if (!rows.length || items.length > expected) throw new CloudError(0, 'invalid_response');
    }
    throw new CloudError(0, 'invalid_response');
  }

  const regions = () => cache('regions', async () => {
    const data = await request('DescribeRegions');
    if (!Array.isArray(data.RegionSet) || !data.RegionSet.length || data.RegionSet.some(row => !row.Region)) throw new CloudError(0, 'invalid_response');
    return data.RegionSet.filter(row => row.IsChinaMainland !== true && row.RegionState === 'AVAILABLE')
      .map(row => ({ id: row.Region, label: row.RegionName || row.Region }));
  });
  const bundles = region => cache('bundles:' + region, () => list('DescribeBundles', region, {}, 'BundleSet'));
  const blueprints = region => cache('blueprints:' + region, () => list('DescribeBlueprints', region, {}, 'BlueprintSet'));
  const mapBundle = row => {
    const unit = row.Price?.InstancePrice?.OriginalBundlePrice;
    const traffic = row.TrafficUnlimited === true ? '不限流量'
      : Number.isFinite(row.MonthlyTraffic) && row.MonthlyTraffic > 0 ? row.MonthlyTraffic + ' GB/月' : '流量待核实';
    const hardware = [row.CPU && row.CPU + ' 核', row.Memory && row.Memory + ' GB 内存', row.SystemDiskSize && row.SystemDiskSize + ' GB 磁盘'].filter(Boolean);
    const reason = row.BundleSalesState !== 'AVAILABLE' ? row.BundleSalesState === 'SOLD_OUT' ? '套餐售罄' : '套餐可售状态待核实'
      : row.SupportLinuxUnixPlatform !== true ? '当前支持 Linux 镜像' : '';
    return { id: row.BundleId, label: [row.BundleTypeDescription || row.BundleType || '套餐', ...hardware.slice(0, 2)].join(' · '),
      detail: [...hardware.slice(2), row.InternetMaxBandwidthOut && row.InternetMaxBandwidthOut + ' Mbps', traffic,
        row.BundleDisplayLabel === 'ACTIVITY' ? '活动套餐' : '', reason].filter(Boolean).join(' · '),
      bundleType: row.BundleType, bandwidth: row.InternetMaxBandwidthOut, monthlyTraffic: row.MonthlyTraffic, unlimited: row.TrafficUnlimited === true,
      memory: row.Memory, disk: row.SystemDiskSize, disabled: Boolean(reason), ...(money(unit) ? { price: { unit } } : {}) };
  };
  const mapImage = row => ({
    id: row.BlueprintId, label: [row.DisplayTitle || row.OsName || row.BlueprintName || row.BlueprintId, row.DisplayVersion].filter(Boolean).join(' '),
    platform: row.PlatformType, username: row.PlatformType === 'LINUX_UNIX' ? adminUser(row) : '',
    disk: row.RequiredSystemDiskSize, memory: row.RequiredMemorySize,
    disabled: row.BlueprintState !== 'NORMAL' || row.PlatformType !== 'LINUX_UNIX',
    detail: row.PlatformType === 'WINDOWS' ? '当前支持 Linux 镜像' : row.BlueprintState !== 'NORMAL' ? '镜像当前不可用' : ''
  });
  const compatible = (bundle, image) => !bundle?.disabled && !image?.disabled && bundle && image
    && (!image.disk || bundle.disk >= image.disk) && (!image.memory || bundle.memory >= image.memory);

  function instance(row, region) {
    const state = row.InstanceState;
    if (!state || !row.InstanceId || (row.PublicAddresses != null && !Array.isArray(row.PublicAddresses))) throw new CloudError(0, 'invalid_response');
    const status = row.InstanceRestrictState === 'NETWORK_RESTRICT' || ['FREEZING', 'NETWORK_RESTRICT'].includes(state) ? 'restricted'
      : ['TERMINATING', 'DELETING', 'PENDING', 'REBOOTING', 'STARTING', 'STOPPING'].includes(state) ? 'provisioning'
        : state === 'SHUTDOWN' ? 'stopped' : state === 'LAUNCH_FAILED' ? 'launch_failed' : state;
    const addresses = state === 'SHUTDOWN' ? [] : row.PublicAddresses || [];
    return cloudInstance(row.InstanceId, row.InstanceName, region, row.BundleId, row.BlueprintId, status, addresses, {
      ...(row.Uuid ? { resourceIdentity: row.Uuid } : {}),
      ...(row.PlatformType !== 'WINDOWS' && (row.OsName || row.Platform) ? { username: adminUser(row) } : {}),
      cloudState: state, zone: row.Zone, expiresAt: row.ExpiredTime,
      cloudLatestAction: row.LatestOperation, cloudLatestState: row.LatestOperationState,
      cloudLatestRequestId: row.LatestOperationRequestId, cloudLatestStartedAt: row.LatestOperationStartedTime,
      createToken: row.Tags?.find(tag => tag.Key === 'nurossh-intent')?.Value
    });
  }
  const instances = async (region, input = {}) => {
    const rows = await list('DescribeInstances', region, input, 'InstanceSet');
    if (new Set(rows.map(row => row.InstanceId)).size !== rows.length) throw new CloudError(0, 'invalid_response');
    return rows.map(row => instance(row, region));
  };
  const get = async vm => {
    const rows = await instances(vm.region, { InstanceIds: [vm.remoteId] });
    if (rows.some(row => row.remoteId !== vm.remoteId)) throw new CloudError(0, 'invalid_response');
    return rows[0] || null;
  };

  async function quote(spec, count = 1) {
    const result = await request('InquirePriceCreateInstances', spec.region, purchase(spec, count));
    const price = result.Price?.InstancePrice;
    const upfront = price?.DiscountPrice ?? price?.OriginalPrice;
    if (!money(upfront) || (price.Currency && price.Currency !== 'USD')) throw new CloudError(0, 'invalid_response');
    return { upfront, monthly: upfront / (spec.period || 1) / count, currency: 'USD', requestId: result.RequestId };
  }

  async function offer(spec) {
    if (!(await regions()).some(region => region.id === spec.region)) throw new CloudError(400, 'capacity');
    const raw = (await bundles(spec.region)).find(row => row.BundleId === spec.size);
    const bundle = raw && mapBundle(raw);
    const image = (await blueprints(spec.region)).map(mapImage).find(row => row.id === spec.image);
    if (!bundle || bundle.disabled) throw new CloudError(400, 'capacity');
    if (!compatible(bundle, image)) throw new CloudError(400, 'tencent_image');
    const name = quotaNames[bundle.bundleType];
    let quota;
    if (name) {
      try {
        const result = await cache('quota:' + spec.region + ':' + name,
          () => request('DescribeGeneralResourceQuotas', spec.region, { ResourceNames: [name] }));
        const row = result.GeneralResourceQuotaSet?.find(item => item.ResourceName === name);
        if (Number.isSafeInteger(row?.ResourceQuotaTotal) && Number.isSafeInteger(row.ResourceQuotaAvailable)
          && row.ResourceQuotaAvailable >= 0 && row.ResourceQuotaAvailable <= row.ResourceQuotaTotal) {
          quota = { total: row.ResourceQuotaTotal, available: row.ResourceQuotaAvailable };
        }
      } catch (error) {
        if (!['invalid', 'permission'].includes(error.kind)) throw error;
      }
    }
    return { image, quota, documentedQuota: defaultQuota[bundle.bundleType] };
  }

  return {
    test: async () => {
      const [region] = await regions();
      if (!region) throw new CloudError(0, 'invalid_response');
      await request('DescribeInstances', region.id, { Offset: 0, Limit: 1 }).then(result => {
        if (!Array.isArray(result.InstanceSet)) throw new CloudError(0, 'invalid_response');
      });
    },
    get,
    list: async region => {
      const scope = region ? [region] : (await regions()).map(row => row.id);
      const rows = [];
      for (const id of scope) rows.push(...await instances(id));
      return rows;
    },
    findCreated: async vm => {
      const rows = await instances(vm.region, { Filters: [{ Name: 'tag:nurossh-intent', Values: [vm.id] }] });
      const matches = rows.filter(row => row.createToken === vm.id && row.name === vm.name);
      if (matches.length > 1 || (rows.length && !matches.length)) throw new CloudError(0, 'invalid_response');
      return matches[0] || null;
    },
    catalogs: async (region, { instanceType, image, period } = {}) => {
      if (!region) {
        const rows = await regions();
        if (!instanceType) return { regions: rows };
        const results = [];
        for (const row of rows) {
          try {
            const match = (await bundles(row.id)).find(bundle => bundle.BundleId === instanceType);
            results.push(match && !mapBundle(match).disabled ? row
              : { ...row, disabled: true, detail: match ? '同款套餐当前不可售' : '该地区没有同款套餐' });
          } catch (error) {
            if (['limited', 'permission', 'bad_credentials', 'api_cooldown', 'proxy_error', 'proxy_missing'].includes(error.kind)) throw error;
            results.push({ ...row, disabled: true, detail: '套餐库存待核实' });
          }
        }
        return { regions: results };
      }
      if (instanceType && image) {
        const spec = { region, size: instanceType, image, period: period || 1 };
        const details = await offer(spec);
        const price = await cache('quote:' + JSON.stringify(spec), () => quote(spec));
        return { quotes: [{ ...price, quota: details.quota, documentedQuota: details.documentedQuota }] };
      }
      const [sizes, images] = await Promise.all([bundles(region), blueprints(region)]);
      return { sizes: sizes.map(mapBundle), images: images.map(mapImage) };
    },
    create: async (spec, name, _password, requestId, beforeMutation, approveQuote) => {
      const { image } = await offer(spec);
      const input = { ...purchase(spec), InstanceName: name, AutoVoucher: false,
        Tags: [{ Key: 'nurossh-intent', Value: requestId }] };
      const price = await quote(spec);
      approveQuote?.(price);
      await request('CreateInstances', spec.region, { ...input, DryRun: true });
      const result = await request('CreateInstances', spec.region, { ...input, ClientToken: requestId }, { readOnly: false, beforeMutation });
      const id = result.InstanceIdSet?.[0];
      if (result.InstanceIdSet?.length !== 1 || !/^lhins-[a-z0-9]+$/i.test(id || '')) throw new CloudError(0, 'invalid_response');
      return cloudInstance(id, name, spec.region, spec.size, spec.image, 'creating', [], { cloudState: 'PENDING', monthlyPrice: price.monthly,
        orderUpfront: price.upfront, cloudRequestId: result.RequestId, createToken: requestId, username: image.username });
    },
    action: async (vm, action, beforeMutation) => {
      const body = { InstanceIds: [vm.remoteId] };
      let method = { start: 'StartInstances', stop: 'StopInstances', reboot: 'RebootInstances' }[action];
      if (action === 'delete') {
        if (vm.cloudState === 'SHUTDOWN') method = 'TerminateInstances';
        else if (['RUNNING', 'STOPPED'].includes(vm.cloudState)) {
          const result = await request('DescribeInstancesReturnable', vm.region, body);
          const eligibility = result.InstanceReturnableSet?.find(row => row.InstanceId === vm.remoteId);
          if (!eligibility || typeof eligibility.IsReturnable !== 'boolean') throw new CloudError(0, 'invalid_response');
          if (!eligibility.IsReturnable) {
            const error = new CloudError(400, 'tencent_return_limit');
            error.requestId = result.RequestId;
            const details = [Number.isInteger(eligibility.ReturnFailCode) ? String(eligibility.ReturnFailCode) : '',
              /^[A-Za-z0-9-]{1,100}$/.test(result.RequestId) ? result.RequestId : ''].filter(Boolean);
            if (details.length) error.message += '（' + details.join(' · ') + '）';
            throw error;
          }
          method = 'IsolateInstances';
          body.IsolateDataDisk = false;
        } else throw new CloudError(400, 'tencent_state');
      }
      if (!method) throw new CloudError(400);
      return request(method, vm.region, body, { readOnly: false,
        beforeMutation: () => beforeMutation?.(action === 'delete' ? { deleteStage: method } : undefined) });
    },
    resetPassword: (vm, password, beforeMutation) => request('ResetInstancesPassword', vm.region, {
      InstanceIds: [vm.remoteId], Password: password, ...(vm.username ? { UserName: vm.username } : {})
    }, { readOnly: false, beforeMutation }),
    traffic: (region, ids) => cache('traffic:' + region + ':' + ids.join(','), async () => {
      const result = await list('DescribeInstancesTrafficPackages', region, { InstanceIds: ids }, 'InstanceTrafficPackageSet');
      return new Map(result.map(row => [row.InstanceId, (row.TrafficPackageSet || []).map(item => ({
        id: item.TrafficPackageId, used: item.TrafficUsed, total: item.TrafficPackageTotal, remaining: item.TrafficPackageRemaining, overflow: item.TrafficOverflow,
        start: item.StartTime, end: item.EndTime
      }))]));
    })
  };
}
