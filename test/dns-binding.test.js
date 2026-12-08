import assert from 'node:assert/strict';
import test from 'node:test';
import { addIpsToPool, createDnsBinding, createPoolWithIps, dnsBindingDesiredValues, dnsRecordLayout, normalizeRecordName, setDnsBindingIps, withRecordName, orchestrationDefaults, registerOrchestrationRoutes, saveDnsBindingConfiguration } from '../server/orchestration.js';

test('derives the root record from a complete domain', () => {
  assert.equal(withRecordName({ domain: 'example.com' }, 'example.com').recordName, '@');
});

test('derives a multi-level host record from a complete domain', () => {
  assert.equal(withRecordName({ domain: 'a.b.example.com' }, 'example.com').recordName, 'a.b');
});

test('uses one multi-value recordset only for Huawei DNS', () => {
  assert.equal(dnsRecordLayout('huawei'), 'recordset');
  assert.equal(dnsRecordLayout('cloudflare'), 'individual');
  assert.equal(dnsRecordLayout('aliyun'), 'individual');
  assert.equal(dnsRecordLayout('tencent'), 'individual');
});

test('normalizes provider host labels without treating them as full domains', () => {
  assert.equal(normalizeRecordName('@', 'example.com'), '@');
  assert.equal(normalizeRecordName('www', 'example.com'), 'www');
  assert.equal(normalizeRecordName('www.example.com.', 'example.com'), 'www');
  assert.notEqual(normalizeRecordName('www2', 'example.com'), 'www');
});

test('adds imported IP assets to an existing pool without duplicates', () => {
  const state = { ipAssets: [{ id: 'ip-1', address: '1.1.1.1' }], ipPools: [{ id: 'pool-1', name: '备用池', assetIds: ['ip-1'] }], auditLogs: [] };
  const result = addIpsToPool(state, 'pool-1', ['1.1.1.1', '2.2.2.2'], 'tester');
  assert.equal(result.created, 1);
  assert.equal(result.pool.assetIds.length, 2);
});

test('creates a pool and validates DNS address families', () => {
  const state = { probes: [{ id: 'probe' }], ipAssets: [], ipPools: [], dnsBindings: [{ id: 'dns-1', recordType: 'A', backupIps: [] }], auditLogs: [] };
  const result = createPoolWithIps(state, '新池', ['3.3.3.3'], 'tester', ['probe']);
  assert.equal(result.pool.assetIds.length, 1);
  assert.deepEqual(result.pool.probeIds, ['probe']);
  setDnsBindingIps(state, 'dns-1', ['4.4.4.4'], 'append', 'tester');
  assert.deepEqual(state.dnsBindings[0].backupIps, ['4.4.4.4']);
  assert.throws(() => setDnsBindingIps(state, 'dns-1', ['2001:db8::1']), /IPv4/);
});

test('Telegram pool creation rejects missing probe bindings before importing any IP', () => {
  const state = { ...orchestrationDefaults(), probes: [{ id: 'probe' }] };
  const before = structuredClone(state);
  assert.throws(() => createPoolWithIps(state, '新池', ['8.8.8.8'], 'tester'), /必须选择/);
  assert.throws(() => createPoolWithIps(state, '新池', ['8.8.8.8'], 'tester', ['missing']), /探针/);
  assert.deepEqual(state, before);
});

test('creates non-address DNS records and limits CNAME to one target', () => {
  const state = { dnsAccounts: [{ id: 'account-1', enabled: true }], dnsBindings: [], auditLogs: [] };
  const txt = createDnsBinding(state, 'account-1', 'txt.example.com', 'TXT', ['value,with,commas', 'second'], 'tester');
  const cname = createDnsBinding(state, 'account-1', 'www.example.com', 'CNAME', ['target.example.com', 'ignored.example.com'], 'tester');
  assert.deepEqual(txt.recordValues, ['value,with,commas', 'second']);
  assert.deepEqual(cname.recordValues, ['target.example.com']);
});

test('applies DNS editor values according to the selected remote update mode', () => {
  const base = { recordType: 'A', managedValues: ['2.2.2.2'] };
  assert.deepEqual(dnsBindingDesiredValues({ ...base, updateMode: 'append' }, ['1.1.1.1'], ['2.2.2.2']), ['1.1.1.1', '2.2.2.2']);
  assert.deepEqual(dnsBindingDesiredValues({ ...base, updateMode: 'managed_replace' }, ['1.1.1.1', '2.2.2.2'], ['3.3.3.3']), ['1.1.1.1', '3.3.3.3']);
  assert.deepEqual(dnsBindingDesiredValues({ ...base, updateMode: 'replace' }, ['1.1.1.1'], ['4.4.4.4']), ['4.4.4.4']);
  assert.deepEqual(dnsBindingDesiredValues({ recordType: 'TXT' }, ['old'], ['new']), ['new']);
});

test('confirmed DNS writes reject stale remote values and edited configuration before any provider write', async () => {
  for (const scenario of ['match', 'changed-remote', 'changed-config', 'create-empty', 'create-existing']) {
    let state = { ...orchestrationDefaults(), dnsAccounts: [{ id: 'a', enabled: true, provider: 'cloudflare', credentialsEnc: 'synthetic' }],
      dnsBindings: [{ id: 'b', name: '解析', accountId: 'a', domain: 'test.example.com', recordType: 'A', updatedAt: 'before' }] };
    let remote = scenario === 'create-empty' ? [] : ['192.0.2.1'], reads = 0, writes = 0;
    const creating = scenario.startsWith('create-');
    const bindingId = creating ? '' : 'b';
    const input = { ...state.dnsBindings[0], backupIps: ['192.0.2.2'], updateMode: 'replace', expectedValues: creating ? [] : ['192.0.2.1'] };
    if (creating) { state.dnsBindings = []; delete input.id; }
    const deps = {
      readState: () => structuredClone(state), updateState(fn) { state = fn(structuredClone(state)); return state; },
      decryptSecret: () => '{}', resolveDnsBinding: async (_state, _account, _credentials, binding) => ({ zone: { name: 'example.com' }, normalizedBinding: binding }),
      readDnsRecord: async () => {
        reads++;
        if (scenario === 'changed-config') state.dnsBindings[0].updatedAt = 'edited';
        return { values: scenario === 'changed-remote' ? ['192.0.2.3'] : [...remote] };
      },
      writeDnsRecord: async (_account, _credentials, _zone, _binding, values) => { writes++; remote = values; return ['record']; }
    };
    const promise = saveDnsBindingConfiguration(input, bindingId, deps, 'test');
    if (scenario === 'match' || scenario === 'create-empty') {
      await promise; assert.equal(reads, 2); assert.equal(writes, 1);
      assert.deepEqual(state.dnsBindings[0].currentValues, ['192.0.2.2']);
    } else {
      await assert.rejects(promise, /已变化/); assert.equal(reads, 1); assert.equal(writes, 0);
      assert.deepEqual(remote, ['192.0.2.1']);
    }
  }
});

test('a copied binding sharing a guard record needs confirmation before the first provider read or write', async () => {
  const state = { ...orchestrationDefaults(), dnsAccounts: [{ id: 'a', enabled: true, provider: 'cloudflare', credentialsEnc: 'synthetic' }],
    dnsGuards: [{ id: 'original', accountId: 'other-credentials', domain: 'test.example.com', recordType: 'A' }] };
  let remote = ['192.0.2.1'], reads = 0, writes = 0;
  const routes = {};
  const app = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, (path, handler) => { routes[`${method} ${path}`] = handler; }]));
  registerOrchestrationRoutes(app, {
    readState: () => structuredClone(state), updateState: fn => fn(state), sanitizeState: value => value,
    decryptSecret: () => '{}',
    resolveDnsBinding: async (_state, _account, _credentials, binding) => ({ zone: { name: 'example.com' }, normalizedBinding: binding }),
    readDnsRecord: async () => { reads++; return { values: remote }; },
    writeDnsRecord: async (_account, _credentials, _zone, _binding, values) => { writes++; remote = values; return ['record']; }
  });
  const call = async body => {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(value) { this.body = value; } };
    await routes['post /api/orchestration/:resource']({ params: { resource: 'dns-bindings' }, body, auth: { username: 'test' } }, response, error => { throw error; });
    return response;
  };
  const body = { copy: true, name: '解析 Copy', domain: 'TEST.example.com.', accountId: 'a', recordType: 'A', updateMode: 'replace', backupIps: ['192.0.2.2'] };
  const review = await call(body);
  assert.equal(review.code, 409);
  assert.equal(review.body.code, 'dns_copy_conflict');
  assert.equal(reads, 0);
  assert.equal(writes, 0);
  assert.equal(state.dnsBindings.length, 0);
  state.dnsGuards = [];
  const remoteReview = await call(body);
  assert.equal(remoteReview.code, 409);
  assert.equal(remoteReview.body.code, 'dns_copy_conflict');
  assert.equal(reads, 1);
  assert.equal(writes, 0);
  assert.equal(state.dnsBindings.length, 0);
  const saved = await call({ ...body, confirmSharedDns: true });
  assert.equal(saved.code, 200);
  assert.equal(writes, 1);
  assert.equal(state.dnsBindings.length, 1);
  assert.equal(state.dnsBindings[0].domain, 'test.example.com');
  assert.deepEqual(remote, ['192.0.2.2']);
});

test('concurrent DNS saves for the same domain and record type cannot start a second provider write', async () => {
  let release;
  const state = { ...orchestrationDefaults(), dnsAccounts: [{ id: 'a', provider: 'cloudflare', credentialsEnc: 'synthetic' }] };
  const deps = {
    readState: () => structuredClone(state), decryptSecret: () => '{}',
    resolveDnsBinding: () => new Promise((_resolve, reject) => { release = reject; })
  };
  const body = { name: '解析', domain: 'test.example.com', accountId: 'a', recordType: 'A' };
  const first = saveDnsBindingConfiguration(body, '', deps);
  await assert.rejects(saveDnsBindingConfiguration(body, '', deps), /正在保存/);
  release(new Error('synthetic provider failure'));
  await assert.rejects(first, /synthetic provider failure/);
  deps.resolveDnsBinding = () => { throw new Error('retry reached provider'); };
  await assert.rejects(saveDnsBindingConfiguration(body, '', deps), /retry reached provider/);
});
