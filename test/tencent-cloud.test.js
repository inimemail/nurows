import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createCloudProvider } from '../server/cloud/providers.js';
import { createCloudService } from '../server/cloud/service.js';

const credentials = { secretId: 'AKIDFixture0123456789', secretKey: 'fixtureSecret0123456789', sessionToken: 'fixture-session' };
const backupCredentials = { ...credentials, secretId: 'AKIDBackup01234567890' };
const standard = { size: 'bundle2022_gen_02', image: 'lhbp-linux', period: 1 };
const success = data => Response.json({ Response: { RequestId: 'fixture-request', ...data } });
const failure = Code => success({ Error: { Code, Message: 'private vendor diagnostic' } });
const collection = (key, rows) => success({ [key]: rows, TotalCount: rows.length });
const hash = text => createHash('sha256').update(text).digest('hex');
const hmac = (key, text) => createHmac('sha256', key).update(text).digest();
const publicAddress = '178.128.12.10';
const tokyo = 'ap-tokyo', singapore = 'ap-singapore';
const regionRows = [tokyo, singapore].map(Region => ({ Region, RegionName: Region, RegionState: 'AVAILABLE', IsChinaMainland: false }));
const imageRow = { BlueprintId: standard.image, DisplayTitle: 'Debian', BlueprintState: 'NORMAL', PlatformType: 'LINUX_UNIX', RequiredSystemDiskSize: 20 };
const ubuntuImage = { ...imageRow, BlueprintId: 'lhbp-ubuntu', DisplayTitle: 'Ubuntu', OsName: 'Ubuntu 24.04 LTS' };
const bundleRow = { BundleId: standard.size, BundleSalesState: 'AVAILABLE', SupportLinuxUnixPlatform: true, BundleType: 'STARTER_BUNDLE',
  CPU: 2, Memory: 2, SystemDiskSize: 40, InternetMaxBandwidthOut: 20, MonthlyTraffic: 512, TrafficUnlimited: false };

function mockTencent() {
  const instances = new Map(), calls = [], soldOut = new Set();
  const controls = { denyReturn: false, rejectReturn: false, price: 6, loseReturn: false, loseCreate: false,
    dropTerminateOnce: false, usage: null, quotaDenied: new Set(), dryRunCode: false, resetStops: false, startBusy: false, restrictCreated: false };
  async function fetchImpl(url, request) {
    assert.equal(url, 'https://lighthouse.intl.tencentcloudapi.com/');
    const headers = request.headers;
    const keyId = headers.Authorization.match(/Credential=([^/]+)/)?.[1];
    assert.ok([credentials.secretId, backupCredentials.secretId].includes(keyId));
    assert.equal(headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(headers['X-TC-Version'], '2020-03-24');
    assert.equal(headers['X-TC-Token'], credentials.sessionToken);
    const action = headers['X-TC-Action'];
    const region = headers['X-TC-Region'];
    const timestamp = Number(headers['X-TC-Timestamp']);
    const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
    const scope = date + '/lighthouse/tc3_request';
    const signedHeaders = 'content-type;host;x-tc-action';
    const canonical = 'POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:lighthouse.intl.tencentcloudapi.com\nx-tc-action:'
      + action.toLowerCase() + '\n\n' + signedHeaders + '\n' + hash(request.body);
    const key = hmac(hmac(hmac('TC3' + credentials.secretKey, date), 'lighthouse'), 'tc3_request');
    const signature = hmac(key, ['TC3-HMAC-SHA256', timestamp, scope, hash(canonical)].join('\n')).toString('hex');
    assert.equal(headers.Authorization, 'TC3-HMAC-SHA256 Credential=' + keyId + '/' + scope
      + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature);
    const body = JSON.parse(request.body);
    calls.push({ action, region, body, keyId });
    if (action === 'DescribeRegions') {
      assert.equal(region, undefined);
      return collection('RegionSet', regionRows);
    }
    assert.ok([tokyo, singapore].includes(region));
    if (action === 'DescribeBundles') return collection('BundleSet', [bundleRow, { ...bundleRow, BundleId: 'bundle_razor_fixture',
      BundleType: 'RAZOR_SPEED_BUNDLE', InternetMaxBandwidthOut: 200, MonthlyTraffic: 0, TrafficUnlimited: true }]);
    if (action === 'DescribeBlueprints') return collection('BlueprintSet', [imageRow, ubuntuImage]);
    if (action === 'InquirePriceCreateInstances') return success({ Price: { InstancePrice: { DiscountPrice: controls.price, Currency: 'USD' } } });
    if (action === 'DescribeInstances') {
      const rows = [...instances.values()].filter(item => item.Region === region && (!body.InstanceIds || body.InstanceIds.includes(item.InstanceId))
        && (!body.Filters || item.Tags?.some(tag => body.Filters[0].Values.includes(tag.Value))));
      return collection('InstanceSet', rows);
    }
    if (action === 'CreateInstances') {
      if (controls.quotaDenied.has(keyId)) return failure('LimitExceeded.InstanceQuotaLimitExceeded');
      if (soldOut.has(region)) return failure('ResourcesSoldOut.BundleSoldOut');
      if (body.DryRun) {
        assert.equal(body.ClientToken, undefined);
        return controls.dryRunCode ? failure('DryRunOperation') : success({});
      }
      const id = 'lhins-fixture' + (calls.filter(call => call.action === action && !call.body.DryRun).length);
      instances.set(id, { InstanceId: id, Region: region, Uuid: 'uuid-' + id, InstanceName: body.InstanceName, BundleId: body.BundleId,
        BlueprintId: body.BlueprintId, OsName: body.BlueprintId === ubuntuImage.BlueprintId ? ubuntuImage.OsName : 'Debian 12',
        InstanceState: 'RUNNING', InstanceRestrictState: controls.restrictCreated ? 'NETWORK_RESTRICT' : 'NORMAL',
        PublicAddresses: [publicAddress], Tags: body.Tags });
      assert.equal(body.Tags[0].Value, body.ClientToken);
      if (controls.loseCreate) throw new Error('lost create reply');
      return success({ InstanceIdSet: [id] });
    }
    if (action === 'DescribeInstancesReturnable') return collection('InstanceReturnableSet', [{
      InstanceId: body.InstanceIds[0], IsReturnable: !controls.denyReturn, ReturnFailCode: controls.denyReturn ? 2 : 0
    }]);
    if (action === 'DescribeInstancesTrafficPackages') return collection('InstanceTrafficPackageSet', body.InstanceIds.map(id => ({
      InstanceId: id, TrafficPackageSet: controls.usage ? [controls.usage] : []
    })));
    const vm = instances.get(body.InstanceIds[0]);
    assert.ok(vm);
    if (action === 'IsolateInstances') {
      assert.equal(vm.InstanceState, 'RUNNING');
      assert.equal(body.IsolateDataDisk, false);
      if (controls.rejectReturn) return failure('UnsupportedOperation.ResourceNotReturnable');
      vm.InstanceState = 'SHUTDOWN';
      vm.LatestOperation = 'IsolateInstances';
      vm.LatestOperationState = 'SUCCESS';
      if (controls.loseReturn) throw new Error('lost return reply');
      return success({});
    }
    if (action === 'TerminateInstances') {
      assert.equal(vm.InstanceState, 'SHUTDOWN');
      if (controls.dropTerminateOnce) {
        controls.dropTerminateOnce = false;
        throw new Error('connection lost before dispatch');
      }
      instances.delete(vm.InstanceId);
      return success({});
    }
    if (action === 'ResetInstancesPassword') {
      assert.equal(body.UserName, vm.BlueprintId === ubuntuImage.BlueprintId ? 'ubuntu' : 'root');
      assert.ok(body.Password.length <= 30);
      if (controls.resetStops) vm.InstanceState = 'STOPPED';
      vm.LatestOperation = 'ResetInstancesPassword';
      vm.LatestOperationState = 'SUCCESS';
      vm.LatestOperationRequestId = 'fixture-request';
      return success({});
    }
    if (action === 'StartInstances') {
      assert.equal(vm.InstanceState, 'STOPPED');
      if (controls.startBusy) {
        controls.startBusy = false;
        return failure('UnsupportedOperation.LatestOperationUnfinished');
      }
      vm.InstanceState = 'RUNNING';
      vm.LatestOperation = 'StartInstances';
      vm.LatestOperationState = 'SUCCESS';
      vm.LatestOperationRequestId = 'start-request';
      return success({ RequestId: 'start-request' });
    }
    assert.fail('Unexpected action ' + action);
  }
  return { fetchImpl, instances, calls, soldOut, controls };
}

function fixture(t) {
  const vendor = mockTencent();
  const db = new Database(':memory:');
  t.after(() => db.close());
  let now = Date.parse('2026-12-05T01:00:00Z');
  const state = { ipAssets: [], ipPools: [{ id: 'pool', name: '测试池', enabled: true, probeIds: ['probe'], assetIds: [] }], ipLeases: [],
    probes: [{ id: 'probe', agentVersion: '1.4.10', status: 'online', lastSeenAt: new Date(now).toISOString() }] };
  const deps = {
    db, now: () => now, readState: () => state, encrypt: value => ({ value }), decrypt: secret => secret.value,
    factory: (provider, creds, region, _fetch, _connect, dispatch) => createCloudProvider(provider, creds, region, vendor.fetchImpl, undefined, dispatch),
    publicIp: () => true, currentProtection: () => ({ ids: new Set(), addresses: new Set() }),
    publish: (_pool, address) => {
      state.ipAssets.push({ id: 'asset', address, enabled: true, health: 'healthy' });
      state.ipPools[0].assetIds.push('asset');
      return 'asset';
    },
    retirePoolAddress: () => { state.ipAssets.length = 0; state.ipPools[0].assetIds.length = 0; },
    suspendPoolAddresses: () => {},
    registerSsh: entry => entry,
    notify: async () => {}
  };
  let cloud = createCloudService(deps);
  const account = cloud.saveAccount({ provider: 'tencent', name: '国际站测试', credentials });
  const newRule = (spec = standard, patch = {}) => cloud.saveRule({ name: '测试规则', poolId: 'pool', target: 1,
    profiles: [{ accountId: account.id, regions: [tokyo, singapore], spec }], ...patch });
  const enable = rule => cloud.enable(rule.id, true, cloud.preview(rule.id).revision);
  const tick = async (ms = 0) => {
    now += ms;
    state.probes[0].lastSeenAt = new Date(now).toISOString();
    await cloud.tick();
  };
  const instances = () => cloud.list('instances', {}).items;
  const report = ok => {
    const [target] = cloud.targets('probe');
    assert.ok(target);
    cloud.reports('probe', [{ targetId: target.id, checkMarker: target.checkNowAt, ok, rounds: target.checkRounds,
      attemptsPerRound: target.attemptsPerRound, roundsCompleted: ok ? 1 : target.checkRounds,
      attempts: ok ? 1 : target.checkRounds * target.attemptsPerRound, resolvedAddresses: [target.address],
      successfulAddress: ok ? target.address : '', error: ok ? '' : 'ping failed' }]);
  };
  return { vendor, state, account, newRule, enable, tick, instances, report, get cloud() { return cloud; },
    restart() { cloud = createCloudService(deps); } };
}

test('international Tencent catalogs include limited and unlimited bundles, and redact HTTP 200 errors', async () => {
  const vendor = mockTencent();
  const adapter = createCloudProvider('tencent', credentials, '', vendor.fetchImpl);
  const result = await adapter.catalogs(tokyo);
  assert.match(result.sizes[0].detail, /20 Mbps.*512 GB/);
  assert.match(result.sizes[1].detail, /200 Mbps.*不限流量/);
  const quote = await adapter.catalogs(tokyo, { instanceType: standard.size, image: standard.image, period: 1 });
  assert.equal(quote.quotes[0].upfront, 6);
  const rejected = createCloudProvider('tencent', credentials, '', async () => failure('AuthFailure.SignatureFailure'));
  await assert.rejects(rejected.test, error => error.kind === 'bad_credentials' && error.requestId === 'fixture-request'
    && !error.message.includes('private vendor'));
});

test('Tencent distinguishes CAM denial, a bad temporary token and a throttled HTTP 200 response', async () => {
  const reject = (Code, headers) => createCloudProvider('tencent', credentials, '', async () => Response.json({
    Response: { RequestId: 'fixture-request', Error: { Code, Message: 'private vendor diagnostic' } }
  }, { headers })).test();
  await assert.rejects(reject('AuthFailure.UnauthorizedOperation'), error => error.kind === 'permission');
  await assert.rejects(reject('UnauthorizedOperation.TokenInvalid'), error => error.kind === 'bad_credentials');
  await assert.rejects(reject('IpNotInWhitelist'), error => error.kind === 'permission' && /出口 IP/.test(error.message));
  await assert.rejects(reject('RequestLimitExceeded.UinLimitExceeded', { 'Retry-After': '120' }),
    error => error.kind === 'limited' && error.retryAfterMs === 120000);
});

test('Tencent accepts DryRunOperation preflight and restores power after setting an Ubuntu password', async t => {
  const f = fixture(t);
  f.vendor.controls.dryRunCode = true;
  f.vendor.controls.resetStops = true;
  f.vendor.controls.startBusy = true;
  f.enable(f.newRule({ ...standard, image: ubuntuImage.BlueprintId, autoPassword: true, username: 'root' }));
  await f.tick();
  await f.tick(6000);
  const [vm] = f.instances();
  assert.equal(f.vendor.instances.get(vm.remoteId).InstanceState, 'STOPPED');
  assert.equal(vm.username, 'ubuntu');
  assert.equal(vm.passwordConfigured, false);
  assert.equal(f.cloud.targets('probe').length, 0);
  f.restart();
  await f.tick(9000);
  assert.equal(f.vendor.calls.filter(call => call.action === 'StartInstances').length, 1);
  assert.equal(f.cloud.targets('probe').length, 0);
  assert.equal(f.vendor.instances.get(vm.remoteId).InstanceState, 'STOPPED');
  await f.tick(15000);
  assert.equal(f.vendor.calls.filter(call => call.action === 'StartInstances').length, 2);
  await f.tick(9000);
  f.report(true); await f.tick();
  assert.equal(f.cloud.inspect(vm.id).passwordConfigured, true);
  assert.equal(f.cloud.ssh(vm.id, publicAddress).username, 'ubuntu');
  assert.equal(f.vendor.calls.filter(call => call.action === 'CreateInstances' && !call.body.DryRun).length, 1);
});

test('Tencent follows the documented instance pagination limits while preserving all returned IDs', async () => {
  const items = Array.from({ length: 101 }, (_, i) => ({
    InstanceId: 'lhins-page' + i, InstanceState: 'RUNNING', Platform: 'DEBIAN', PlatformType: 'LINUX_UNIX'
  }));
  const offsets = [];
  const adapter = createCloudProvider('tencent', credentials, '', async (_url, { body }) => {
    const { Limit, Offset } = JSON.parse(body);
    assert.equal(Limit, 100);
    offsets.push(Offset);
    return success({ TotalCount: items.length, InstanceSet: items.slice(Offset, Offset + Limit) });
  });
  assert.deepEqual((await adapter.list(tokyo)).map(item => item.remoteId), items.map(item => item.InstanceId));
  assert.deepEqual(offsets, [0, 100]);
});

test('Tencent blocks probe admission and reclaim when the independent network restriction flag is set', async t => {
  const f = fixture(t);
  f.vendor.controls.restrictCreated = true;
  f.enable(f.newRule());
  await f.tick(); await f.tick(6000);
  const [vm] = f.instances();
  assert.equal(vm.cloudState, 'RUNNING');
  assert.equal(vm.status, 'restricted');
  assert.equal(vm.phase, 'held');
  assert.equal(f.cloud.list('accounts', {}).items[0].phase, 'restricted');
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.cloud.targets('probe'), []);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, false);
  assert.equal(f.vendor.calls.some(call => call.action === 'IsolateInstances'), false);
});

test('Tencent regional fallback uses the exact same bundle and accepts its public IP only after probing', async t => {
  const f = fixture(t);
  f.vendor.soldOut.add(tokyo);
  const rule = f.newRule();
  f.enable(rule);
  await f.tick();
  assert.equal(f.cloud.preview(rule.id).routes[0].usable, false);
  await f.tick(10000);
  const orders = f.vendor.calls.filter(call => call.action === 'CreateInstances');
  assert.deepEqual(orders.map(call => [call.region, call.body.DryRun || false, call.body.BundleId]), [
    [tokyo, true, standard.size], [singapore, true, standard.size], [singapore, false, standard.size]
  ]);
  await f.tick(6000);
  assert.deepEqual(f.state.ipAssets, []);
  f.report(true); await f.tick();
  assert.equal(f.cloud.preview(rule.id).available, 1);
  assert.deepEqual(f.state.ipAssets.map(item => item.address), [publicAddress]);
  assert.throws(() => f.cloud.saveRule({ ...rule, profiles: [{ ...rule.profiles[0], regionOverrides: {
    [singapore]: { size: 'bundle_razor_fixture' }
  } }] }, rule.id), /备用地区使用规则套餐/);
});

test('Tencent does not purchase above the approved upfront amount', async t => {
  const f = fixture(t);
  const rule = f.newRule({ ...standard, priceLimit: 5 });
  f.enable(rule);
  await f.tick();
  assert.equal(f.vendor.calls.some(call => call.action === 'CreateInstances' && !call.body.DryRun), false);
  assert.match(f.cloud.preview(rule.id).routes[0].blocked.message, /报价超过/);
});

test('Tencent skips a quota-blocked account and returns to the first account after cooldown', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'tencent', name: '备用账号', credentials: backupCredentials });
  const rule = f.newRule(standard, { profiles: [f.account, backup].map(account => ({
    accountId: account.id, regions: [tokyo], spec: standard
  })) });
  f.enable(rule);
  f.vendor.controls.quotaDenied.add(credentials.secretId);
  await f.tick();
  assert.equal(f.cloud.preview(rule.id).routes[0].usable, false);
  await f.tick(10000);
  await f.tick(6000);
  f.report(true); await f.tick();
  assert.equal(f.cloud.preview(rule.id).available, 1);
  const [vm] = f.instances();
  assert.equal(vm.accountId, backup.id);
  f.vendor.controls.quotaDenied.clear();
  f.cloud.enable(rule.id, false);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.tick();
  await f.tick(9000);
  await f.tick(9000);
  await f.tick(15000);
  await f.tick(301000);
  f.enable(rule);
  await f.tick();
  const orders = f.vendor.calls.filter(call => call.action === 'CreateInstances' && !call.body.DryRun);
  assert.deepEqual(orders.map(call => [call.keyId, call.body.BundleId]), [
    [backupCredentials.secretId, standard.size], [credentials.secretId, standard.size]
  ]);
});

test('Tencent resumes a lost create reply by matching the original instance tag', async t => {
  const f = fixture(t);
  f.vendor.controls.loseCreate = true;
  f.enable(f.newRule()); await f.tick();
  assert.equal(f.instances()[0].creationUnconfirmed, true);
  f.restart();
  await f.tick(25000);
  assert.match(f.instances()[0].remoteId, /^lhins-/);
  assert.equal(f.vendor.calls.filter(call => call.action === 'CreateInstances' && !call.body.DryRun).length, 1);
});

test('Tencent waits for password completion and resumes a lost return reply across restart', async t => {
  const f = fixture(t);
  const rule = f.newRule({ ...standard, autoPassword: true });
  f.enable(rule); await f.tick(); await f.tick(6000);
  const vm = f.instances()[0];
  assert.equal(vm.passwordConfigured, false);
  await f.tick(8000);
  f.report(true); await f.tick();
  assert.equal(f.cloud.inspect(vm.id).passwordConfigured, true);
  f.cloud.enable(rule.id, false);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  f.vendor.controls.loseReturn = true;
  await f.tick();
  assert.equal(f.cloud.inspect(vm.id).deleteStage, 'IsolateInstances');
  f.restart();
  await f.tick(25000);
  assert.equal(f.cloud.inspect(vm.id).deleteStage, 'TerminateInstances');
  await f.tick(8000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  await f.tick(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.vendor.calls.filter(call => ['IsolateInstances', 'TerminateInstances'].includes(call.action)).map(call => call.action),
    ['IsolateInstances', 'TerminateInstances']);
  assert.deepEqual(f.state.ipAssets, []);
});

test('Tencent sync adopts matching bundles and honors an instance opt-out before failing probes', async t => {
  const f = fixture(t);
  const rule = f.newRule();
  f.enable(rule);
  for (const [id, bundle] of [['lhins-matching', standard.size], ['lhins-other', 'bundle_razor_fixture']]) {
    f.vendor.instances.set(id, { InstanceId: id, Region: tokyo, InstanceName: id, BundleId: bundle,
      BlueprintId: standard.image, InstanceState: 'RUNNING', PublicAddresses: [id.endsWith('other') ? '178.128.12.20' : publicAddress] });
  }
  assert.deepEqual(await f.cloud.syncAccount(f.account.id, tokyo), { synced: 2, adopted: 1 });
  await f.tick();
  const matching = f.instances().find(item => item.remoteId === 'lhins-matching');
  assert.equal(matching.autoReclaimAllowed, true);
  f.cloud.manage(matching.id, 'disallow-reclaim');
  f.report(false); await f.tick();
  const vm = f.instances().find(item => item.remoteId === 'lhins-matching');
  assert.equal(vm.phase, 'held');
  assert.equal(vm.autoReclaimAllowed, false);
  assert.equal(f.instances().find(item => item.remoteId === 'lhins-other').ruleId, '');
  assert.equal(f.vendor.calls.some(call => call.action === 'IsolateInstances'), false);
});

test('Tencent keeps an instance if the provider denies return eligibility', async t => {
  const f = fixture(t);
  const rule = f.newRule();
  f.enable(rule); await f.tick(); await f.tick(6000);
  f.report(true); await f.tick();
  const [vm] = f.instances();
  f.cloud.enable(rule.id, false);
  f.vendor.controls.denyReturn = true;
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.tick();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.match(f.cloud.inspect(vm.id).message, /不允许退还/);
  assert.equal(f.vendor.instances.has(vm.remoteId), true);
  assert.equal(f.state.ipAssets.length, 1);
  assert.equal(f.vendor.calls.some(call => ['IsolateInstances', 'TerminateInstances'].includes(call.action)), false);
});

test('Tencent resumes a confirmed return when its first terminate request never reaches the cloud', async t => {
  const f = fixture(t);
  const rule = f.newRule();
  f.enable(rule); await f.tick(); await f.tick(6000);
  f.report(true); await f.tick();
  const [vm] = f.instances();
  f.cloud.enable(rule.id, false);
  f.vendor.controls.dropTerminateOnce = true;
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.tick();
  await f.tick(9000);
  assert.equal(f.cloud.inspect(vm.id).deleteStage, 'TerminateInstances');
  assert.equal(f.vendor.instances.get(vm.remoteId).InstanceState, 'SHUTDOWN');
  f.restart();
  await f.tick(121000);
  await f.tick(9000);
  await f.tick(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.vendor.calls.filter(call => ['IsolateInstances', 'TerminateInstances'].includes(call.action)).map(call => call.action),
    ['IsolateInstances', 'TerminateInstances', 'TerminateInstances']);
});

test('Tencent rechecks a healthy instance when a previously eligible manual return is rejected', async t => {
  const f = fixture(t);
  const rule = f.newRule();
  f.enable(rule); await f.tick(); await f.tick(6000);
  f.report(true); await f.tick();
  const [vm] = f.instances();
  f.vendor.controls.rejectReturn = true;
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  assert.equal(f.cloud.preview(rule.id).pending, 1);
  await f.tick();
  assert.equal(Boolean(f.cloud.inspect(vm.id).held), false);
  assert.match(f.cloud.inspect(vm.id).message, /不允许退还/);
  await f.tick();
  f.report(true); await f.tick();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.equal(f.vendor.calls.some(call => call.action === 'TerminateInstances'), false);
  assert.equal(f.vendor.calls.filter(call => call.action === 'CreateInstances' && !call.body.DryRun).length, 1);
});

test('Tencent regional sync confirms a manually created instance was removed outside the panel', async t => {
  const f = fixture(t);
  const [vm] = f.cloud.queueManual({ accountId: f.account.id, region: tokyo, spec: standard, confirm: true, approvedUpfront: 6 });
  await f.tick(); await f.tick(6000);
  const running = f.cloud.inspect(vm.id);
  assert.equal(running.phase, 'running');
  f.vendor.instances.delete(running.remoteId);
  await f.cloud.syncAccount(f.account.id, singapore);
  assert.equal(f.cloud.inspect(vm.id).phase, 'running');
  await f.cloud.syncAccount(f.account.id, tokyo);
  assert.equal(f.cloud.inspect(vm.id).phase, 'missing');
  assert.ok(f.vendor.calls.some(call => call.action === 'DescribeInstances' && call.body.InstanceIds?.[0] === running.remoteId));
});

test('Tencent reclaims an adopted instance after a later failed check and fills the rule shortage', async t => {
  const f = fixture(t);
  const rule = f.newRule();
  f.enable(rule);
  f.vendor.instances.set('lhins-adopted', { InstanceId: 'lhins-adopted', Region: tokyo, InstanceName: 'adopted',
    BundleId: standard.size, BlueprintId: standard.image, InstanceState: 'RUNNING', PublicAddresses: [publicAddress] });
  assert.equal((await f.cloud.syncAccount(f.account.id, tokyo)).adopted, 1);
  const [adopted] = f.instances();
  await f.tick();
  f.report(true); await f.tick();
  assert.equal(f.cloud.preview(rule.id).available, 1);
  await f.tick(61000);
  f.report(false); await f.tick();
  assert.deepEqual(f.state.ipAssets, []);
  await f.tick(120000);
  assert.equal(f.vendor.instances.get('lhins-adopted').InstanceState, 'SHUTDOWN');
  await f.tick(9000);
  await f.tick(9000);
  await f.tick(15000);
  assert.equal(f.cloud.inspect(adopted.id).phase, 'deleted');
  await f.tick(65000);
  assert.equal(f.vendor.calls.filter(call => call.action === 'CreateInstances' && !call.body.DryRun).length, 1);
});

test('Tencent warns once per traffic package period and retains healthy pool members', async t => {
  const f = fixture(t);
  const rule = f.newRule(standard, { trafficAlertPercent: 20, botIds: ['bot'] });
  f.enable(rule); await f.tick(); await f.tick(6000);
  f.report(true); await f.tick();
  const [vm] = f.instances();
  f.vendor.controls.usage = { TrafficPackageId: 'fixture-traffic', TrafficUsed: 90, TrafficPackageTotal: 100,
    TrafficPackageRemaining: 10, TrafficOverflow: 0, StartTime: '2026-12-01T00:00:00Z', EndTime: '2027-01-01T00:00:00Z' };
  const info = await f.cloud.traffic(vm.id);
  assert.equal(info.packages[0].remaining, 10);
  await f.tick(31000 * 60);
  await f.tick();
  await f.tick(31000 * 60);
  await f.tick();
  await f.tick(31000 * 60);
  assert.equal(f.cloud.list('events', { status: 'traffic_low' }).total, 1);
  assert.deepEqual(f.state.ipAssets.map(item => item.address), [publicAddress]);
  assert.equal(f.vendor.calls.some(call => call.action === 'IsolateInstances'), false);
});
