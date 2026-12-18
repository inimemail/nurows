import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { EC2Client } from '@aws-sdk/client-ec2';
import Database from 'better-sqlite3';
import { createCloudService } from '../server/cloud/service.js';
import { CloudError, createCloudProvider } from '../server/cloud/providers.js';
import { retireCloudPoolAddress, retireCloudPoolAddresses, runIncidentWorkflow } from '../server/orchestration.js';
import { cloudInstanceActionReason, cloudProfileWithRegions, cloudRepairAction } from '../shared/cloud-providers.js';

function fixture(t) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  let time = Date.parse('2026-12-02T01:00:00Z');
  const state = {
    ipPools: [{ id: 'pool', name: '备用池', enabled: true, assetIds: [], probeIds: ['p1', 'p2'] }],
    probes: ['p1', 'p2'].map(id => ({ id, status: 'online', agentVersion: '1.4.10', lastSeenAt: new Date(time).toISOString() })),
    ipAssets: [], ipLeases: [], dnsGuards: [], dnsBindings: [], incidents: [], probeTargets: [], telegramBots: [], automationTasks: []
  };
  const instances = new Map(), actions = [], notices = [], outcomes = new Map(), delays = new Map(), initializations = [];
  let serial = 10, assetSerial = 0;
  const deps = {
    db, now: () => time, readState: () => state, readTarget: id => state.probeTargets.find(target => target.id === id),
    encrypt: input => ({ sealed: input.split('').reverse().join('') }),
    decrypt: input => input.sealed.split('').reverse().join(''),
    factory: (_provider, credentials) => ({
      test: async () => {
        if (credentials.token === 'invalid') throw new CloudError(401);
        if (outcomes.get('health:' + credentials.token) === 'limited') throw new CloudError(429, '', '60');
      },
      create: async (spec, name, _password, _requestId, beforeMutation) => {
        const preflight = delays.get('preflight:' + spec.region);
        if (preflight) await preflight;
        beforeMutation?.();
        actions.push(['create', spec.region, name]);
        if (delays.has(spec.region)) await delays.get(spec.region);
        const outcome = outcomes.get(spec.region);
        if (outcome === 'capacity') throw new CloudError(400, 'insufficient-capacity');
        if (outcome === 'limited') throw new CloudError(429, 'rate limit exceeded');
        if (outcome === 'timeout') throw new CloudError(0, 'request_timeout', '', 'ETIMEDOUT');
        const remoteId = 'vm-' + serial;
        const vm = { remoteId, resourceIdentity: remoteId, name, region: spec.region, status: 'running', addresses: ['178.128.12.' + serial++, '2001:4860::8888'] };
        instances.set(remoteId, vm);
        if (outcome === 'lost') throw new CloudError(0);
        return vm;
      },
      list: async region => {
        const pending = delays.get('sync:' + credentials.token);
        if (pending) await pending;
        if (outcomes.get('list:' + region) === 'timeout') throw new CloudError(0, 'request_timeout', '', 'ETIMEDOUT');
        return [...instances.values()].filter(vm => (!region || vm.region === region) && outcomes.get('list:' + vm.remoteId) !== 'omitted');
      },
      get: async vm => {
        if (outcomes.get('get:' + vm.remoteId) === 'timeout') throw new CloudError(0, 'request_timeout');
        if (outcomes.get('get:' + vm.remoteId) === 'reset') throw new CloudError(0, 'connection_failed', '', 'ECONNRESET');
        return instances.get(vm.remoteId);
      },
      rotate: async (vm, beforeMutation) => {
        await delays.get('rotate:' + vm.region);
        beforeMutation?.();
        actions.push(['rotate', vm.remoteId]);
        if (outcomes.get(vm.region) === 'invalid-rotate') throw new CloudError(400);
        if (outcomes.get(vm.region) === 'unsupported-rotate') throw new CloudError(400, 'rotation_unsupported');
        if (outcomes.get(vm.region) !== 'same-ip') {
          instances.get(vm.remoteId).addresses = ['178.128.12.' + serial++, '2001:4860::8888'];
        }
      },
      action: async (vm, kind, beforeMutation) => {
        const delay = delays.get(kind + ':' + vm.region);
        if (delay) await delay;
        beforeMutation?.();
        actions.push([kind, vm.remoteId]);
        if (outcomes.get('operation:' + vm.region) === 'limited') throw new CloudError(429, '', '60');
        if (outcomes.get('operation:' + vm.region) === 'reset') throw new CloudError(0, 'connection_failed');
        if (kind === 'delete') instances.delete(vm.remoteId);
      }
    }),
    publicIp: () => true, currentProtection: () => ({ ids: new Set(), addresses: new Set() }),
    suspendPoolAddresses: (ips, instanceId) => {
      for (const asset of state.ipAssets) if (asset.enabled !== false && ips.includes(asset.address)
        && (!asset.cloudInstanceId || asset.cloudInstanceId === instanceId)) {
        Object.assign(asset, { enabled: false, health: 'unhealthy', cloudSuspendedBy: instanceId });
      }
    },
    retirePoolAddress: vm => retireCloudPoolAddress(state, vm, deps.currentProtection(state), time),
    retirePoolAddresses: (vms, options = { detach: true }) => retireCloudPoolAddresses(state, vms, deps.currentProtection(state), time, options),
    publish: (id, address, vm) => {
      const pool = state.ipPools.find(p => p.id === id);
      let asset = state.ipAssets.find(a => a.address === address);
      if (!asset) { asset = { id: 'asset-' + ++assetSerial, address }; state.ipAssets.push(asset); }
      Object.assign(asset, { health: 'healthy', enabled: true, cloudInstanceId: vm.id });
      if (!pool.assetIds.includes(asset.id)) pool.assetIds.push(asset.id);
      return asset.id;
    },
    initialize: async (taskId, _vm, address) => initializations.push([taskId, address]),
    notify: async event => notices.push(event)
  };
  const cloud = createCloudService(deps);
  const account = cloud.saveAccount({ provider: 'linode', name: 'Linode 测试', credentials: { token: 'fake-token' }, maxInstances: 5 });
  const rule = cloud.saveRule({ name: '测试规则', poolId: 'pool', target: 1, botIds: ['bot'],
    profiles: [{ accountId: account.id, regions: ['sg-sin-2', 'jp-tyo-3'], spec: { size: 'g6-nanode-1', image: 'linode/debian12' } }] });
  function moveClock(ms, activeProbes = true) {
    time += ms;
    if (activeProbes) for (const probe of state.probes) probe.lastSeenAt = new Date(time).toISOString();
  }
  async function advance(ms = 0, activeProbes = true) {
    moveClock(ms, activeProbes);
    await cloud.tick();
  }
  function reports(ok, probeIds = ok ? ['p1'] : ['p1', 'p2']) {
    const targetsByProbe = probeIds.map(id => cloud.targets(id));
    for (const [index, id] of probeIds.entries()) {
      const targets = targetsByProbe[index];
      assert.equal(targets.length, 1);
      const [target] = targets;
      cloud.reports(id, [{
        targetId: target.id, checkMarker: target.checkNowAt, ok, rounds: target.checkRounds, attemptsPerRound: target.attemptsPerRound,
        roundsCompleted: ok ? 1 : target.checkRounds, attempts: ok ? 1 : target.checkRounds * target.attemptsPerRound,
        successfulAddress: ok ? target.address : '', resolvedAddresses: [target.address],
        error: ok ? '' : `${target.checkRounds} rounds x ${target.attemptsPerRound} attempts failed: ${target.checkType === 'ping' ? 'ping failed' : 'timed out'}`
      }]);
    }
  }
  const enable = () => cloud.enable(rule.id, true, cloud.preview(rule.id).revision);
  const vms = () => cloud.list('instances', {}).items;
  async function beginVerification() {
    await advance();
    await advance(6000);
    await advance();
  }
  return { cloud, db, deps, account, rule, state, instances, actions, notices, outcomes, delays, initializations, advance, moveClock, reports, enable, vms, beginVerification };
}

test('copying a cloud rule preserves encrypted profile passwords and creates a fresh paused rule', t => {
  const f = fixture(t);
  const profile = f.rule.profiles[0];
  const original = f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, spec: { ...profile.spec, password: 'test-password-123' } }] }, f.rule.id);
  f.enable();
  const source = f.cloud.rule(original.id);
  assert.equal(source.enabled, true);
  assert.equal(source.profiles[0].spec.passwordEnc, undefined);
  const copy = f.cloud.saveRule({ ...source, id: undefined, copyFrom: source.id, name: source.name + ' Copy' });
  assert.notEqual(copy.id, source.id);
  assert.deepEqual(copy.profiles, source.profiles);
  assert.equal(copy.enabled, false);
  assert.equal(f.cloud.rule(source.id).enabled, true);
  const savedSpec = f.cloud.store.get('rules', copy.id).profiles[0].spec;
  assert.equal(f.deps.decrypt(savedSpec.passwordEnc), 'test-password-123');
});

test('removing the last account pauses its rule and clears local instances and contributed pool addresses', async t => {
  const f = fixture(t);
  f.enable();
  await f.beginVerification();
  f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.state.ipAssets.push({ id: 'manual', address: '178.128.12.250', enabled: false, cloudSuspendedBy: vm.id });
  f.state.ipPools[0].assetIds.push('manual');
  const revision = f.cloud.preview(f.rule.id).revision;
  assert.deepEqual(f.cloud.removeAccount(f.account.id), { removedInstances: 1, updatedRules: 1, pausedRules: 1 });
  assert.deepEqual(f.cloud.choices().accounts, []);
  assert.deepEqual(f.vms(), []);
  assert.deepEqual(f.state.ipAssets.map(item => item.id), ['manual']);
  assert.deepEqual(f.state.ipPools[0].assetIds, ['manual']);
  assert.equal(f.cloud.rule(f.rule.id).enabled, false);
  assert.deepEqual(f.cloud.rule(f.rule.id).profiles, []);
  assert.equal(f.cloud.preview(f.rule.id).reason, '请重新选择云账号');
  assert.throws(() => f.cloud.enable(f.rule.id, true, revision), /重新预演/);
  assert.throws(() => f.cloud.enable(f.rule.id, true, f.cloud.preview(f.rule.id).revision), /先编辑规则并选择云账号/);
  const replacement = f.cloud.saveAccount({ provider: 'linode', name: '新账号', credentials: { token: 'replacement-token' } });
  const updated = f.cloud.saveRule({ ...f.cloud.rule(f.rule.id), profiles: [
    { ...f.rule.profiles[0], accountId: replacement.id }
  ] }, f.rule.id);
  assert.equal(updated.message, '');
  assert.equal(f.cloud.enable(updated.id, true, f.cloud.preview(updated.id).revision).enabled, true);
  assert.ok(f.instances.has(vm.remoteId));
  assert.equal(f.actions.some(([action]) => action === 'delete'), false);
});

test('removing one account keeps the remaining rule active and unlinks protected addresses from its pool', async t => {
  const f = fixture(t);
  const another = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'another-token' } });
  const [profile] = f.rule.profiles;
  const rule = f.cloud.saveRule({ ...f.rule, profiles: [profile, { ...profile, accountId: another.id, regions: ['jp-tyo-3'] }] }, f.rule.id);
  f.cloud.enable(rule.id, true, f.cloud.preview(rule.id).revision);
  await f.beginVerification();
  f.reports(true); await f.advance();
  const [vm] = f.vms();
  const [asset] = f.state.ipAssets;
  f.deps.currentProtection = () => ({ ids: new Set([asset.id]), addresses: new Set() });
  assert.deepEqual(f.cloud.removeAccount(f.account.id), { removedInstances: 1, updatedRules: 1, pausedRules: 0 });
  assert.deepEqual(f.cloud.rule(rule.id).profiles.map(item => item.accountId), [another.id]);
  assert.equal(f.cloud.rule(rule.id).enabled, true);
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.equal(asset.enabled, false);
  assert.equal(asset.cloudInstanceId, undefined);
  assert.ok(f.instances.has(vm.remoteId));
  await f.advance();
  assert.equal(f.vms()[0].accountId, another.id);
  assert.deepEqual(f.actions.map(([action, region]) => [action, region]), [['create', 'sg-sin-2'], ['create', 'jp-tyo-3']]);
});

test('a pool cleanup failure rolls back removal of an account and its rules and instance records', async t => {
  const f = fixture(t);
  f.enable();
  await f.beginVerification();
  f.reports(true); await f.advance();
  const revision = f.cloud.rule(f.rule.id).revision;
  f.deps.retirePoolAddresses = () => { throw new Error('write failed'); };
  assert.throws(() => f.cloud.removeAccount(f.account.id), /write failed/);
  assert.equal(f.cloud.choices().accounts.length, 1);
  assert.equal(f.cloud.rule(f.rule.id).revision, revision);
  assert.equal(f.vms().length, 1);
  assert.equal(f.state.ipPools[0].assetIds.length, 1);
});

test('more than ten primary accounts submit concurrently while backups wait for primary capacity', async t => {
  const f = fixture(t);
  const profile = (index, role) => {
    const account = f.cloud.saveAccount({ provider: 'linode', name: role + index, credentials: { token: role + index }, maxInstances: 1 });
    return { ...f.rule.profiles[0], accountId: account.id, role, regions: [role + '-region-' + index] };
  };
  const primaries = Array.from({ length: 12 }, (_, index) => profile(index, 'primary'));
  const backups = Array.from({ length: 14 }, (_, index) => profile(index, 'backup'));
  f.cloud.saveRule({ ...f.rule, target: 26, parallel: '', profiles: [...backups, ...primaries] }, f.rule.id);
  const plan = f.cloud.preview(f.rule.id);
  assert.equal(plan.primaryCount, 12);
  assert.equal(plan.backupCount, 14);
  assert.equal(plan.starts, 12);
  f.enable();
  const gate = Promise.withResolvers();
  for (const item of primaries) f.delays.set(item.regions[0], gate.promise);
  const tick = f.advance();
  try {
    assert.deepEqual(f.actions.map(([, region]) => region), primaries.map(item => item.regions[0]));
  } finally {
    gate.resolve();
    await tick;
  }
  await f.advance(11000);
  assert.deepEqual(f.actions.slice(12).map(([, region]) => region), backups.slice(0, 2).map(item => item.regions[0]));
  assert.equal(f.vms().length, 14);
});

test('two primary accounts each keep four instances even when one account already holds eight', async t => {
  const f = fixture(t);
  const second = f.cloud.saveAccount({ provider: 'digitalocean', name: '第二个首选', credentials: { token: 'second-primary' } });
  const [profile] = f.rule.profiles;
  f.cloud.saveRule({ ...f.rule, target: 4, parallel: '', profiles: [
    { ...profile, role: 'primary' },
    { ...profile, accountId: second.id, role: 'primary', regions: ['sgp1'], spec: { size: 's-1vcpu-1gb', image: 'debian-12-x64' } }
  ] }, f.rule.id);
  for (let index = 0; index < 8; index++) {
    const address = '178.128.13.' + (index + 1);
    f.cloud.store.save('instances', { id: 'existing-' + index, accountId: f.account.id, ruleId: f.rule.id, managed: true,
      provider: 'linode', status: 'running', phase: 'in_service', observationOnly: true, verifiedAddress: address, addresses: [address],
      due: f.deps.now() + 600000 });
  }
  f.enable();
  const plan = f.cloud.preview(f.rule.id);
  assert.equal(plan.perAccountTarget, 4);
  assert.equal(plan.target, 8);
  assert.equal(plan.available, 4);
  assert.equal(plan.shortage, 4);
  assert.equal(f.cloud.list('rules', { summary: '1' }).items[0].target, 8);
  for (let index = 0; index < 4; index++) {
    await f.advance(11000);
    await f.advance(6000);
    f.reports(true); await f.advance();
  }
  await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), Array(4).fill('sgp1'));
  assert.equal(f.cloud.preview(f.rule.id).available, 8);
  assert.equal(f.cloud.preview(f.rule.id).starts, 0);
  assert.equal(f.vms().filter(vm => vm.accountId === f.account.id).length, 8);
});

test('maintaining four primary accounts promotes two backups in order and keeps each promoted account’s target and pool', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const add = (name, role, region, provider = 'linode') => {
    const account = f.cloud.saveAccount({ provider, name, credentials: { token: name }, maxInstances: 5 });
    return { ...profile, accountId: account.id, role, regions: [region],
      spec: provider === 'digitalocean' ? { size: 's-1vcpu-1gb', image: 'debian-12-x64' } : profile.spec };
  };
  f.state.ipPools.push({ id: 'regional', name: '区域池', assetIds: [], probeIds: ['p1'] });
  const primary = [{ ...profile, role: 'primary' }, add('primary-b', 'primary', 'br-gru'),
    add('primary-c', 'primary', 'us-ord'), add('primary-d', 'primary', 'us-east')];
  const skipped = add('backup-offline', 'backup', 'au-syd');
  const first = add('backup-first', 'backup', 'nl-ams', 'digitalocean');
  first.regionPoolOverrides = { 'nl-ams': 'regional' };
  const second = add('backup-second', 'backup', 'gb-lon');
  const third = add('backup-third', 'backup', 'ca-central');
  f.cloud.saveRule({ ...f.rule, target: 2, primaryAccountTarget: '4', parallel: '', profiles: [...primary, skipped, first, second, third] }, f.rule.id);
  f.enable();
  const setAccount = (item, patch) => {
    const account = f.cloud.store.get('accounts', item.accountId);
    f.cloud.store.save('accounts', { ...account, ...patch, due: f.deps.now() + 600000 });
  };
  await f.advance();
  for (const item of primary.slice(0, 2)) setAccount(item, { phase: 'bad_credentials' });
  setAccount(skipped, { phase: 'api_unavailable' });
  const staleEditor = f.cloud.rule(f.rule.id);
  await f.advance(11000);
  const current = f.cloud.rule(f.rule.id);
  const active = current.profiles.filter(item => item.role === 'primary');
  assert.deepEqual(active.map(item => item.accountId), [...primary.slice(2), first, second].map(item => item.accountId));
  assert.equal(f.cloud.preview(f.rule.id).target, 8);
  assert.equal(f.cloud.list('rules', { summary: '1' }).items[0].primaryAccountShortage, 0);
  assert.equal(f.vms().find(vm => vm.accountId === first.accountId).poolId, 'regional');
  assert.equal(f.vms().find(vm => vm.accountId === second.accountId).region, 'gb-lon');
  assert.ok(f.vms().some(vm => vm.accountId === primary[0].accountId && vm.remoteId));
  assert.ok(!f.actions.some(([kind]) => kind === 'delete'));
  assert.throws(() => f.cloud.saveRule(staleEditor, staleEditor.id), /重新打开编辑/);
  setAccount(primary[0], { phase: 'online' });
  const restarted = createCloudService(f.deps);
  f.moveClock(11000);
  await restarted.tick();
  assert.deepEqual(restarted.rule(f.rule.id).profiles.filter(item => item.role === 'primary'), active);
  assert.equal(f.notices.filter(item => item.message.includes('已晋升首选账号')).length, 1);
});

test('transient primary errors retain the slot, while removal exposes a fixed target when backups run out', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用', credentials: { token: 'backup-target' } });
  const saved = f.cloud.saveRule({ ...f.rule, primaryAccountTarget: 2, target: 3, parallel: '',
    profiles: [{ ...profile, role: 'primary' }, { ...profile, accountId: backup.id, role: 'backup' }] }, f.rule.id);
  assert.equal(f.cloud.preview(saved.id).target, 6);
  assert.throws(() => f.cloud.saveRule({ ...saved, primaryAccountTarget: true }, saved.id), /整数/);
  f.enable(); await f.advance();
  const account = f.cloud.store.get('accounts', f.account.id);
  f.cloud.store.save('accounts', { ...account, phase: 'limited', due: f.deps.now() + 600000 });
  await f.advance(11000);
  assert.equal(f.cloud.rule(saved.id).profiles.find(item => item.accountId === f.account.id).role, 'primary');
  f.cloud.removeAccount(f.account.id);
  await f.advance();
  const plan = f.cloud.preview(saved.id);
  assert.equal(plan.primaryCount, 1);
  assert.equal(plan.primaryAccountShortage, 1);
  assert.equal(plan.target, 6);
  const current = f.cloud.rule(saved.id);
  assert.equal(f.cloud.saveRule({ ...current, primaryAccountTarget: '' }, saved.id).primaryAccountTarget, null);
});

test('backup orders fill only the unavailable primary share while another primary can still create', async t => {
  const f = fixture(t);
  const ready = f.cloud.saveAccount({ provider: 'linode', name: '可用首选', credentials: { token: 'ready-primary' } });
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用', credentials: { token: 'backup' } });
  const [profile] = f.rule.profiles;
  f.cloud.saveAccount({ ...f.account, enabled: false }, f.account.id);
  f.cloud.saveRule({ ...f.rule, target: 1, parallel: 3, profiles: [
    { ...profile, role: 'primary' },
    { ...profile, accountId: ready.id, role: 'primary', regions: ['br-gru'] },
    { ...profile, accountId: backup.id, role: 'backup', regions: ['us-ord'] }
  ] }, f.rule.id);
  f.enable();
  assert.equal(f.cloud.preview(f.rule.id).target, 2);
  await f.advance();
  assert.deepEqual(f.actions.map(([, region]) => region), ['br-gru', 'us-ord']);
  await f.advance(11000);
  assert.equal(f.cloud.preview(f.rule.id).pending, 2);
  assert.equal(f.cloud.preview(f.rule.id).starts, 0);
});

test('grouped primary accounts exhaust their own regions before switching to the backup group', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  const [profile] = f.rule.profiles;
  f.outcomes.set('sg-sin-2', 'capacity');
  f.outcomes.set('jp-tyo-3', 'capacity');
  f.cloud.saveRule({ ...f.rule, parallel: '', profiles: [
    { ...profile, role: 'primary' }, { ...profile, accountId: backup.id, role: 'backup', regions: ['us-ord'] }
  ] }, f.rule.id);
  f.enable();
  await f.advance();
  await f.advance(11000);
  await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'jp-tyo-3', 'us-ord']);
  assert.equal(f.vms()[0].accountId, backup.id);
});

test('same-provider defaults update inherited orders while preserving the destination account environment', async t => {
  const f = fixture(t);
  const child = f.cloud.saveAccount({ provider: 'linode', name: '沿用账号', credentials: { token: 'separate-token' } });
  const [original] = f.rule.profiles;
  const source = { ...original, role: 'primary', monthlyPrice: 5,
    spec: { ...original.spec, password: 'Source-password-A9!', network: 'source-network', firewall: 'source-firewall', username: 'source-user' },
    regionOverrides: { 'jp-tyo-3': { size: 'g6-standard-1', network: 'source-vpc' } } };
  const inherited = { accountId: child.id, role: 'backup', inheritFrom: f.account.id,
    spec: { password: 'Separate-password-B8!', network: 'child-network', firewall: 'child-firewall' },
    regionOverrides: { 'jp-tyo-3': { network: 'child-vpc' } } };
  const saved = f.cloud.saveRule({ ...f.rule, profiles: [source, inherited] }, f.rule.id);
  const [_, childProfile] = saved.profiles;
  assert.equal(childProfile.inheritFrom, f.account.id);
  assert.deepEqual(childProfile.regions, source.regions);
  assert.equal(childProfile.spec.size, source.spec.size);
  assert.equal(childProfile.spec.username, 'root');
  assert.equal(childProfile.spec.network, 'child-network');
  assert.equal(childProfile.spec.firewall, 'child-firewall');
  assert.equal(childProfile.monthlyPrice, 5);
  assert.deepEqual(childProfile.regionOverrides['jp-tyo-3'], { size: 'g6-standard-1', network: 'child-vpc' });
  const stored = f.cloud.store.get('rules', f.rule.id).profiles[1];
  assert.equal(f.deps.decrypt(stored.spec.passwordEnc), 'Separate-password-B8!');
  assert.equal(childProfile.spec.passwordEnc, undefined);
  const update = f.cloud.saveRule({ ...saved, profiles: [
    { ...saved.profiles[0], spec: { ...saved.profiles[0].spec, image: 'linode/ubuntu24.04' } }, childProfile
  ] }, saved.id);
  assert.equal(update.profiles[1].spec.image, 'linode/ubuntu24.04');
  assert.equal(update.profiles[1].spec.network, 'child-network');
  f.cloud.removeAccount(f.account.id);
  const detached = f.cloud.rule(f.rule.id).profiles[0];
  assert.equal(detached.inheritFrom, undefined);
  assert.equal(detached.spec.image, 'linode/ubuntu24.04');
  assert.equal(detached.spec.network, 'child-network');
});

test('new inherited accounts use the default login password and follow later default password changes', t => {
  const f = fixture(t);
  const child = f.cloud.saveAccount({ provider: 'linode', name: '沿用密码账号', credentials: { token: 'separate-token' } });
  const [original] = f.rule.profiles;
  const saved = f.cloud.saveRule({ ...f.rule, profiles: [
    { ...original, role: 'primary', spec: { ...original.spec, password: 'Source-password-A9!', autoPassword: false } },
    { accountId: child.id, role: 'backup', inheritFrom: f.account.id, regions: original.regions, spec: {} }
  ] }, f.rule.id);
  const childProfile = saved.profiles.find(profile => profile.accountId === child.id);
  const sourceProfile = saved.profiles.find(profile => profile.accountId === f.account.id);
  const stored = f.cloud.store.get('rules', f.rule.id).profiles;
  const storedChild = stored.find(profile => profile.accountId === child.id);
  const storedSource = stored.find(profile => profile.accountId === f.account.id);
  assert.equal(childProfile.spec.autoPassword, false);
  assert.equal(f.deps.decrypt(storedChild.spec.passwordEnc), 'Source-password-A9!');
  assert.deepEqual(storedChild.spec.passwordEnc, storedSource.spec.passwordEnc);

  f.cloud.saveRule({ ...saved, profiles: saved.profiles.map(profile => profile.accountId === f.account.id
    ? { ...profile, spec: { ...profile.spec, password: 'Updated-password-B8!' } } : profile) }, saved.id);
  const updated = f.cloud.store.get('rules', f.rule.id).profiles.find(profile => profile.accountId === child.id);
  assert.equal(f.deps.decrypt(updated.spec.passwordEnc), 'Updated-password-B8!');
  assert.equal(sourceProfile.spec.passwordConfigured, true);
});

test('service startup repairs inherited login settings already stored by older rules', t => {
  const f = fixture(t);
  const child = f.cloud.saveAccount({ provider: 'linode', name: '旧规则账号', credentials: { token: 'legacy-child-token' } });
  const [original] = f.rule.profiles;
  const saved = f.cloud.saveRule({ ...f.rule, profiles: [
    { ...original, role: 'primary', spec: { ...original.spec, password: 'Source-password-A9!', autoPassword: false } },
    { accountId: child.id, role: 'backup', inheritFrom: f.account.id, regions: original.regions, spec: {} }
  ] }, f.rule.id);
  const storedRule = f.cloud.store.get('rules', saved.id);
  const storedChild = storedRule.profiles.find(profile => profile.accountId === child.id);
  delete storedChild.spec.passwordEnc;
  storedChild.spec.autoPassword = true;
  f.cloud.store.save('rules', storedRule);

  createCloudService(f.deps);

  const migratedChild = f.cloud.store.get('rules', saved.id).profiles.find(profile => profile.accountId === child.id);
  const source = f.cloud.store.get('rules', saved.id).profiles.find(profile => profile.accountId === f.account.id);
  assert.deepEqual(migratedChild.spec.passwordEnc, source.spec.passwordEnc);
  assert.equal(migratedChild.spec.autoPassword, false);
});

test('rule defaults reject cross-provider inheritance and circular account references', t => {
  const f = fixture(t);
  const foreign = f.cloud.saveAccount({ provider: 'digitalocean', name: 'DO', credentials: { token: 'another-provider-token' } });
  const extra = f.cloud.saveAccount({ provider: 'linode', name: '备用', credentials: { token: 'another-linode-token' } });
  const [profile] = f.rule.profiles;
  assert.throws(() => f.cloud.saveRule({ ...f.rule, profiles: [
    profile, { accountId: foreign.id, inheritFrom: f.account.id }
  ] }, f.rule.id), /同平台、独立配置/);
  assert.throws(() => f.cloud.saveRule({ ...f.rule, profiles: [
    { ...profile, inheritFrom: extra.id }, { accountId: extra.id, inheritFrom: f.account.id }
  ] }, f.rule.id), /同平台、独立配置/);
});

test('an inherited AWS image uses its operating-system login default and preserves an explicit account username', t => {
  const f = fixture(t);
  const accounts = ['source', 'inherited', 'custom'].map(name => f.cloud.saveAccount({ provider: 'aws', name,
    credentials: { accessKeyId: name + '-id', secretAccessKey: name + '-secret' } }));
  const [source, inherited, custom] = accounts;
  const updated = f.cloud.saveRule({ ...f.rule, profiles: [
    { accountId: source.id, regions: ['us-east-1'], spec: { size: 't3.nano', image: 'ami-0123456', imageSource: 'ubuntu', username: 'custom-source' } },
    { accountId: inherited.id, inheritFrom: source.id },
    { accountId: custom.id, inheritFrom: source.id, spec: { username: 'custom-user' } }
  ] }, f.rule.id);
  assert.deepEqual(updated.profiles.map(profile => profile.spec.username), ['custom-source', 'ubuntu', 'custom-user']);
});

test('Azure defaults share the launch settings and require each account to supply its own regional subnets', t => {
  const f = fixture(t);
  const first = '11111111-1111-1111-1111-111111111111';
  const second = '22222222-2222-2222-2222-222222222222';
  const azure = subscriptionId => f.cloud.saveAccount({ provider: 'azure', name: subscriptionId, credentials: {
    subscriptionId, tenantId: first, clientId: second, clientSecret: 'mock-client-secret', resourceGroup: 'group'
  } });
  const a = azure(first), b = azure(second);
  const subnet = (id, region) => '/subscriptions/' + id + '/resourceGroups/group/providers/Microsoft.Network/virtualNetworks/' + region + '/subnets/primary';
  const [preferred, backup] = ['eastasia', 'southeastasia'];
  const source = { accountId: a.id, regions: [preferred, backup], spec: {
    size: 'Standard_B1s', image: 'Canonical:ubuntu-24_04-lts:server:latest', network: subnet(first, preferred)
  }, regionOverrides: { [backup]: { network: subnet(first, backup) } } };
  const inherited = { accountId: b.id, inheritFrom: a.id, spec: { network: subnet(second, preferred) } };
  assert.throws(() => f.cloud.saveRule({ ...f.rule, profiles: [source, inherited] }, f.rule.id), /Azure 备用区域/);
  const result = f.cloud.saveRule({ ...f.rule, profiles: [source, {
    ...inherited, regionOverrides: { [backup]: { network: subnet(second, backup) } }
  }] }, f.rule.id);
  assert.equal(result.profiles[1].spec.image, source.spec.image);
  assert.equal(result.profiles[1].spec.network, subnet(second, preferred));
  assert.equal(result.profiles[1].regionOverrides[backup].network, subnet(second, backup));
  const switched = f.cloud.saveRule({ ...result, profiles: [{
    ...result.profiles[0], regions: [backup, preferred], spec: { ...result.profiles[0].spec, network: subnet(first, backup) },
    regionOverrides: { [preferred]: { network: subnet(first, preferred) } }
  }, result.profiles[1]] }, result.id);
  assert.equal(switched.profiles[1].spec.network, subnet(second, backup));
  assert.equal(switched.profiles[1].regionOverrides[preferred].network, subnet(second, preferred));
});

test('grouped replenishment reserves shared budget and daily limit before submitting multiple orders', async t => {
  const f = fixture(t);
  const accounts = [f.account, ...[1, 2, 3].map(index => f.cloud.saveAccount({
    provider: 'linode', name: '账号 ' + index, credentials: { token: 'test-' + index }
  }))];
  f.cloud.saveRule({ ...f.rule, target: 120, parallel: 16, monthlyBudget: 10, dailyLimit: 3,
    profiles: accounts.map(account => ({ ...f.rule.profiles[0], accountId: account.id, role: 'primary', monthlyPrice: 5 }))
  }, f.rule.id);
  f.enable();
  await f.advance();
  assert.equal(f.actions.length, 2);
  assert.equal(f.cloud.preview(f.rule.id).reservedMonthly, 10);
  assert.equal(f.cloud.preview(f.rule.id).starts, 0);
});

test('an unsent rate-limited primary order releases its slot for the backup group', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  const [profile] = f.rule.profiles;
  const block = { then(_resolve, reject) { reject(new CloudError(429, '', '60')); } };
  f.delays.set('preflight:sg-sin-2', block);
  f.cloud.saveRule({ ...f.rule, parallel: '', profiles: [
    { ...profile, role: 'primary' }, { ...profile, accountId: backup.id, role: 'backup', regions: ['us-ord'] }
  ] }, f.rule.id);
  f.enable();
  await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).pending, 0);
  await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['us-ord']);
});

test('a grouped rule moves on when a primary account is disabled with a queued order', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  const [profile] = f.rule.profiles;
  f.cloud.saveRule({ ...f.rule, parallel: '', profiles: [
    { ...profile, role: 'primary' }, { ...profile, accountId: backup.id, role: 'backup', regions: ['us-ord'] }
  ] }, f.rule.id);
  const gate = Promise.withResolvers();
  f.delays.set('preflight:sg-sin-2', gate.promise);
  f.enable();
  const pending = f.advance();
  f.cloud.enable(f.rule.id, false);
  gate.resolve();
  await pending;
  assert.equal(f.vms()[0].canCancel, true);
  f.cloud.saveAccount({ ...f.account, enabled: false }, f.account.id);
  f.enable();
  await f.advance();
  assert.deepEqual(f.actions.map(([, region]) => region), ['us-ord']);
});

test('queued instances share scheduling slots across accounts even while a cloud request is pending', async t => {
  const f = fixture(t);
  const another = name => f.cloud.saveAccount({ provider: 'linode', name, credentials: { token: 'token-' + name } });
  const queue = (accountId, region, quantity) => f.cloud.queueManual({ accountId, region, quantity,
    spec: { size: 'g6-nanode-1', image: 'linode/debian12' } });
  const { promise, resolve } = Promise.withResolvers();
  f.delays.set('sg-sin-2', promise);
  queue(f.account.id, 'sg-sin-2', 5);
  queue(another('B').id, 'jp-tyo-3', 1);
  const firstTick = f.advance();
  let secondTick;
  try {
    assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'jp-tyo-3']);
    queue(another('C').id, 'us-east', 1);
    secondTick = f.advance(1000);
    assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'jp-tyo-3', 'us-east']);
  } finally {
    resolve();
    await Promise.all([firstTick, secondTick]);
  }
});

test('rules need confirmation and a single fresh Ping success publishes immediately', async t => {
  const f = fixture(t);
  assert.equal(f.cloud.preview(f.rule.id).starts, 1);
  await f.advance();
  assert.equal(f.actions.length, 0);
  assert.throws(() => f.cloud.enable(f.rule.id, true, 'stale'), /重新预演/);
  f.enable();
  await f.beginVerification();
  assert.equal(f.actions.length, 1);
  assert.equal(f.cloud.targets('unassigned').length, 0);
  const [target] = f.cloud.targets('p1');
  assert.equal(target.checkRounds, 3);
  assert.equal(f.rule.interval, 60);
  f.cloud.reports('p1', [{ targetId: target.id, checkMarker: 'old', ok: true, attempts: 1, successfulAddress: target.address }]);
  assert.equal(f.cloud.targets('p1').length, 1);
  const started = f.cloud.store.get('instances', f.vms()[0].id).check.startedAt;
  f.moveClock(3000);
  f.reports(true, ['p1']);
  assert.deepEqual(f.cloud.targets('p2'), []);
  await f.advance();
  assert.equal(f.state.ipAssets.length, 1);
  assert.equal(f.vms()[0].phase, 'ready');
  assert.equal(f.vms()[0].due, started + 60000);
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.ok(f.notices.some(event => event.message.includes('加入备用池')));
  assert.ok(!JSON.stringify(f.cloud.choices()).includes('fake-token'));
  assert.ok(!JSON.stringify(f.vms()).includes('passwordEnc'));
});

test('region destination pools follow the selected account and persist through IP acceptance', async t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'pool-jp', name: '日本备用池', enabled: true, assetIds: [], probeIds: ['p1', 'p2'] });
  const profile = f.rule.profiles[0];
  const rule = f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, regionPoolMode: 'custom',
    regionPoolOverrides: { 'sg-sin-2': 'pool-jp' } }] }, f.rule.id);
  const plan = f.cloud.preview(rule.id);
  assert.equal(plan.routes.find(route => route.region === 'sg-sin-2').targetPoolId, 'pool-jp');
  assert.equal(plan.routes.find(route => route.region === 'jp-tyo-3').targetPoolId, 'pool');
  f.enable();
  await f.beginVerification();
  const [vm] = f.vms();
  assert.equal(vm.region, 'sg-sin-2');
  assert.equal(vm.poolId, 'pool-jp');
  const editedRule = f.cloud.rule(rule.id);
  f.cloud.saveRule({ ...editedRule, profiles: editedRule.profiles.map(item => ({ ...item, regionPoolOverrides: {} })) }, rule.id);
  await f.advance();
  f.reports(true);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).poolId, 'pool-jp');
  assert.equal(f.state.ipPools.find(pool => pool.id === 'pool-jp').assetIds.length, 1);
  assert.equal(f.state.ipPools.find(pool => pool.id === 'pool').assetIds.length, 0);
});

test('region destination pool mappings follow inherited profiles unless independently configured', t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'pool-jp', name: '日本备用池', enabled: true, assetIds: [], probeIds: ['p1', 'p2'] });
  const source = f.rule.profiles[0];
  const configuredSource = { ...source, regionPoolMode: 'custom', regionPoolOverrides: { 'sg-sin-2': 'pool-jp' } };
  const child = f.cloud.saveAccount({ provider: 'linode', name: '继承账号', credentials: { token: 'inherited' } });
  const saved = f.cloud.saveRule({ ...f.rule, profiles: [configuredSource,
    { accountId: child.id, role: 'backup', inheritFrom: source.accountId, regions: source.regions, spec: {} }] }, f.rule.id);
  const inherited = saved.profiles.find(profile => profile.accountId === child.id);
  assert.equal(inherited.regionPoolMode, 'inherit');
  assert.equal(inherited.regionPoolOverrides['sg-sin-2'], 'pool-jp');
  const changedSource = { ...saved.profiles.find(profile => profile.accountId === source.accountId), regions: ['jp-tyo-3'],
    primaryRegionCount: 1, regionPoolOverrides: { 'sg-sin-2': 'pool-jp', 'jp-tyo-3': 'pool-jp' } };
  const afterRegionEdit = f.cloud.saveRule({ ...saved, profiles: saved.profiles.map(profile =>
    profile.accountId === source.accountId ? changedSource : profile) }, saved.id);
  assert.deepEqual(afterRegionEdit.profiles.find(profile => profile.accountId === child.id).regionPoolOverrides, { 'jp-tyo-3': 'pool-jp' });
  const independent = f.cloud.saveRule({ ...saved, profiles: saved.profiles.map(profile => profile.accountId === child.id
    ? { ...profile, regionPoolMode: 'custom', regionPoolOverrides: {} } : profile) }, saved.id);
  assert.deepEqual(independent.profiles.find(profile => profile.accountId === child.id).regionPoolOverrides, {});
});

test('a disabled regional destination pool neither counts inventory nor falls back to the default pool', t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'pool-disabled', name: '停用池', enabled: false, assetIds: ['disabled-asset'], probeIds: ['p1'] });
  f.state.ipAssets.push({ id: 'disabled-asset', address: '178.128.12.250', health: 'healthy' });
  const profile = { ...f.rule.profiles[0], regions: ['sg-sin-2'], regionPoolMode: 'custom',
    regionPoolOverrides: { 'sg-sin-2': 'pool-disabled' } };
  const rule = f.cloud.saveRule({ ...f.rule, targetMode: 'inventory', profiles: [profile] }, f.rule.id);
  const plan = f.cloud.preview(rule.id);
  assert.equal(plan.available, 0);
  assert.equal(plan.routes[0].targetPoolId, 'pool-disabled');
  assert.equal(plan.routes[0].targetPoolReady, false);
  assert.deepEqual(plan.selectedRoutes, []);
});

test('inventory previews count only pools assigned to that replenishment rule', t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'other-pool', name: '其他规则池', enabled: true, assetIds: ['other-asset'], probeIds: ['p1', 'p2'] });
  f.state.ipAssets.push({ id: 'other-asset', address: '178.128.12.251', health: 'healthy' });
  const first = f.cloud.saveRule({ ...f.rule, targetMode: 'inventory' }, f.rule.id);
  const second = f.cloud.saveRule({ ...first, id: undefined, copyFrom: undefined, name: '另一条库存规则', poolId: 'other-pool' });
  const plans = f.cloud.list('rules', { summary: '1' }).items;
  assert.equal(plans.find(rule => rule.id === first.id).plan.available, 0);
  assert.equal(plans.find(rule => rule.id === second.id).plan.available, 1);
});

test('an offline Ping probe allows a healthy result but its missing report cannot authorize repair', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const vm = f.vms()[0];
  f.state.probes[1].status = 'offline';
  f.reports(true, ['p1']); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  await f.advance(60000);
  f.reports(false, ['p1']);
  await f.advance(90000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.match(f.cloud.inspect(vm.id).message, /缺报/);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a ping rule starts replenishment when one selected probe is offline and verifies on a fresh success', async t => {
  const f = fixture(t);
  f.state.probes[1].status = 'offline';
  assert.equal(f.cloud.preview(f.rule.id).starts, 1);
  f.enable();
  await f.beginVerification();
  const vm = f.vms()[0];
  f.reports(true, ['p1']);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a persisted verification without a public address returns to cloud state lookup', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const vm = f.cloud.store.get('instances', f.vms()[0].id);
  f.cloud.store.save('instances', { ...vm, addresses: [], check: null, due: f.deps.now() });
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'provisioning');
  await f.advance(15000);
  f.reports(true);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
});

test('repeated no-probe notifications are deduplicated even when newer events fill the recent list', async t => {
  const f = fixture(t);
  f.enable();
  for (const probe of f.state.probes) probe.status = 'offline';
  await f.advance();
  const message = '没有符合条件的在线探针';
  assert.equal(f.notices.filter(event => event.message === message).length, 1);
  for (let index = 1; index <= 20; index++) {
    f.cloud.store.save('events', { id: 'later-' + index, ruleId: f.rule.id, phase: 'held', created: f.deps.now() + index });
  }
  await f.advance(30000);
  assert.equal(f.notices.filter(event => event.message === message).length, 1);
  assert.equal(f.cloud.list('events', { search: message }).total, 1);
});

test('a public IP is first probed in the same tick that the instance becomes running', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  const remote = f.instances.get(vm.remoteId);
  remote.status = 'provisioning';
  await f.advance(6000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'provisioning');
  assert.deepEqual(f.cloud.targets('p1'), []);
  remote.status = 'running';
  await f.advance(12000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.equal(f.cloud.targets('p1')[0].address, vm.addresses[0]);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  assert.deepEqual(f.state.ipAssets, []);
});

test('a transient Linode state lookup stays pending and alerts only after repeated failures', async t => {
  const f = fixture(t);
  f.enable();
  await f.advance();
  const vm = f.vms()[0];
  f.outcomes.set('get:' + vm.remoteId, 'reset');
  await f.advance(6000);
  assert.match(f.cloud.inspect(vm.id).message, /查询实例状态时云 API 连接中断（ECONNRESET）/);
  assert.equal(f.notices.filter(event => event.phase === 'error').length, 0);
  assert.deepEqual(f.cloud.targets('p1'), []);
  assert.deepEqual(f.state.ipAssets, []);
  await f.advance(20000);
  assert.equal(f.notices.filter(event => event.phase === 'error').length, 0);
  await f.advance(40000);
  assert.equal(f.notices.filter(event => event.phase === 'error').length, 1);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.advance(60000);
  f.reports(true);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a running instance from a paused rule can be deleted manually with address protection', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  const saved = f.cloud.store.get('instances', vm.id);
  f.cloud.store.save('instances', { ...saved, status: 'running', message: '云端实例已就绪，规则暂停中', due: f.deps.now() + 30000 });
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'awaiting_verification');
  assert.equal(f.cloud.inspect(vm.id).status, 'running');
  assert.deepEqual(f.cloud.targets('p1'), []);
  const binding = { id: 'dns', currentValues: [...vm.addresses] };
  f.state.dnsBindings.push(binding);
  assert.match(f.cloud.act([vm.id], 'delete')[0].message, /公网地址仍在使用/);
  f.state.dnsBindings.pop();
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  await f.advance(8000);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
});

test('manual deletion removes the previously pooled IP after confirmation, even after detaching the instance', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  f.cloud.manage(vm.id, 'detach');
  delete f.state.ipAssets[0].cloudInstanceId;
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  await f.advance(8000);
  assert.deepEqual(f.state.ipPools[0].assetIds, [vm.assetId]);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.deepEqual(f.state.ipAssets, []);
});

test('account sync retires the IP only after confirming an instance missing from the cloud list', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  f.outcomes.set('list:' + vm.remoteId, 'omitted');
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.state.ipPools[0].assetIds, [vm.assetId]);
  f.instances.delete(vm.remoteId);
  f.outcomes.set('get:' + vm.remoteId, 'timeout');
  await assert.rejects(f.cloud.syncAccount(f.account.id), { statusCode: 502 });
  assert.deepEqual(f.state.ipPools[0].assetIds, [vm.assetId]);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'missing');
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a synced instance omitted from the account list remains available when its direct lookup succeeds', async t => {
  const f = fixture(t);
  const remoteId = 'sync-visible-by-id';
  f.instances.set(remoteId, { remoteId, name: remoteId, region: 'sg-sin-2', status: 'running', addresses: ['178.128.12.70'] });
  await f.cloud.syncAccount(f.account.id);
  const [vm] = f.vms();
  f.outcomes.set('list:' + remoteId, 'omitted');
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'running');
  f.instances.delete(remoteId);
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'missing');
});

test('sync verifies ownership before attaching an Azure listing to a pending create', async t => {
  const f = fixture(t);
  const factory = f.deps.factory;
  const tenant = '9b24587c-a856-46af-9aa3-df9fbc654eb1';
  const cloud = createCloudService({ ...f.deps, factory: (provider, ...args) => ({
    ...factory(provider, ...args),
    findCreated: async () => { throw new CloudError(400, 'instance_identity_changed'); }
  }) });
  const account = cloud.saveAccount({ provider: 'azure', name: 'Azure', credentials: {
    tenantId: tenant, clientId: tenant, subscriptionId: tenant, clientSecret: 'fixture', resourceGroup: 'rg'
  } });
  cloud.store.save('instances', { id: 'pending', accountId: account.id, provider: 'azure', phase: 'creating', status: 'unknown',
    region: 'southeastasia', addresses: [], name: 'nr-original', submitted: true, managed: true, created: f.deps.now() });
  f.instances.set('nr-original', { remoteId: 'nr-original', name: 'nr-original', region: 'southeastasia', status: 'running',
    addresses: ['178.128.12.70'] });
  await assert.rejects(cloud.syncAccount(account.id), /同名实例/);
  assert.equal(cloud.inspect('pending').remoteId, undefined);
  assert.equal(cloud.list('instances', { accountId: account.id }).total, 1);
});

test('account sync clears legacy suspended assets from confirmed deletions with matching ownership', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.cloud.store.get('instances', f.vms()[0].id);
  f.cloud.enable(f.rule.id, false);
  f.instances.delete(vm.remoteId);
  f.cloud.store.save('instances', { ...vm, phase: 'deleted' });
  Object.assign(f.state.ipAssets[0], { enabled: false, cloudSuspendedBy: vm.id });
  delete f.state.ipAssets[0].cloudInstanceId;
  const unrelated = { id: 'manual-asset', address: '192.0.2.20', enabled: false, cloudSuspendedBy: vm.id };
  f.state.ipAssets.push(unrelated);
  f.state.ipPools[0].assetIds.push(unrelated.id);
  await f.cloud.syncAccount(f.account.id);
  assert.deepEqual(f.state.ipPools[0].assetIds, [unrelated.id]);
  assert.deepEqual(f.state.ipAssets, [unrelated]);
});

test('sync retires a confirmed changed address and only publishes its replacement after probing', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  const remote = f.instances.get(vm.remoteId);
  remote.addresses = ['2001:4860::8888'];
  await f.cloud.syncAccount(f.account.id);
  assert.deepEqual(f.state.ipPools[0].assetIds, [vm.assetId]);
  remote.addresses = ['178.128.12.99', ...remote.addresses];
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'provisioning');
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  await f.advance();
  assert.equal(f.cloud.targets('p1')[0].address, remote.addresses[0]);
  f.reports(true); await f.advance();
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), [remote.addresses[0]]);
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('sync rechecks the new address when a stopped instance gets a different IP on restart', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  const remote = f.instances.get(vm.remoteId);
  Object.assign(remote, { status: 'stopped', addresses: [] });
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.cloud.inspect(vm.id).phase, 'stopped');
  assert.deepEqual(f.state.ipAssets, []);
  Object.assign(remote, { status: 'running', addresses: ['178.128.12.88'] });
  await f.cloud.syncAccount(f.account.id);
  await f.advance();
  assert.equal(f.cloud.targets('p1')[0].address, remote.addresses[0]);
  f.reports(true); await f.advance();
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), remote.addresses);
});

test('resuming a paused rule checks its running instance immediately without creating a replacement', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  await f.advance(6000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'awaiting_verification');
  f.enable(); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  f.reports(true); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('an unfinished cloud creation stays unverified even when the provider reports a running VM', async t => {
  const f = fixture(t);
  const factory = f.deps.factory;
  let done = false;
  f.deps.factory = (...args) => {
    const api = factory(...args);
    return { ...api, create: async (...spec) => ({ ...await api.create(...spec), cloudOperation: 'create-op' }),
      creationStatus: async () => done };
  };
  const cloud = createCloudService(f.deps);
  f.enable(); await cloud.tick();
  const vm = f.vms()[0];
  f.moveClock(6000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).phase, 'provisioning');
  assert.equal(cloud.act([vm.id], 'delete')[0].ok, false);
  assert.deepEqual(cloud.targets('p1'), []);
  f.moveClock(720000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).phase, 'uncertain');
  assert.deepEqual(cloud.targets('p1'), []);
  done = true;
  f.moveClock(300000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).phase, 'verifying');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a consumed IP remains protected and its pool receives a replacement', async t => {
  const f = fixture(t);
  f.cloud.saveRule({ ...f.rule, targetMode: 'inventory' }, f.rule.id);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  const [address] = vm.addresses;
  f.state.dnsGuards.push({ id: 'guard', name: '守护', currentValues: [address] });
  f.state.ipPools[0].assetIds = [];
  f.state.ipAssets = [];
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, false);
  await f.advance(350000);
  await f.advance();
  assert.equal(f.actions.filter(([kind]) => kind === 'create').length, 2);
  assert.equal(f.actions.some(([kind]) => kind === 'delete'), false);
  assert.equal(f.cloud.inspect(vm.id).phase, 'allocated');
});

test('sync adopts a matching running instance while preserving DNS references and manual opt-outs', async t => {
  const f = fixture(t);
  f.cloud.saveRule({ ...f.rule, targetMode: 'inventory' }, f.rule.id);
  for (const [id, address, region] of [['idle', '178.128.12.11', 'sg-sin-2'], ['live', '178.128.12.12', 'sg-sin-2']]) {
    f.instances.set(id, { remoteId: id, resourceIdentity: id, name: id, region, status: 'running', addresses: [address] });
  }
  f.state.dnsBindings.push({ id: 'dns', currentValues: ['178.128.12.12'] });
  assert.deepEqual(await f.cloud.syncAccount(f.account.id, ''), { synced: 2, adopted: 0 });
  assert.equal(f.cloud.preview(f.rule.id).existingToVerify, 1);
  f.enable();
  assert.deepEqual(await f.cloud.syncAccount(f.account.id, ''), { synced: 2, adopted: 0 });
  const idle = f.vms().find(vm => vm.remoteId === 'idle');
  const live = f.vms().find(vm => vm.remoteId === 'live');
  assert.equal(idle.ruleId, f.rule.id);
  assert.equal(live.managed, false);
  assert.equal(f.cloud.inspect(live.id).usage.used, true);
  assert.deepEqual(f.cloud.inspect(live.id).adoptRules, []);
  assert.deepEqual(f.state.ipAssets, []);
  await f.advance();
  assert.equal(f.cloud.targets('p1')[0].address, idle.addresses[0]);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.actions, []);
  f.cloud.manage(idle.id, 'detach');
  assert.deepEqual(await f.cloud.syncAccount(f.account.id, ''), { synced: 2, adopted: 0 });
  assert.equal(f.cloud.inspect(idle.id).held, true);
});

test('enabling after syncing four existing instances verifies them before creating for the remaining shortage', async t => {
  const f = fixture(t);
  f.cloud.saveAccount({ ...f.account, maxInstances: 4 }, f.account.id);
  const profiles = f.rule.profiles.map(profile => ({ ...profile, monthlyPrice: 5 }));
  f.cloud.saveRule({ ...f.rule, target: 4, profiles, monthlyBudget: 20 }, f.rule.id);
  for (let n = 1; n <= 4; n++) {
    const id = 'synced-' + n;
    const region = ['sg-sin-2', 'jp-tyo-3', 'br-gru', 'us-ord'][n - 1];
    f.instances.set(id, { remoteId: id, name: id, region, status: 'running', addresses: ['178.128.12.' + n] });
  }
  assert.deepEqual(await f.cloud.syncAccount(f.account.id), { synced: 4, adopted: 0 });
  f.cloud.store.save('instances', { id: 'queued-before-sync', provider: 'linode', accountId: f.account.id, ruleId: f.rule.id,
    phase: 'creating', status: 'unknown', managed: true, due: f.deps.now() - 1, created: f.deps.now() - 1, addresses: [],
    region: 'sg-sin-2', name: 'queued-before-sync', spec: f.rule.profiles[0].spec });
  const plan = f.cloud.preview(f.rule.id);
  assert.equal(plan.existingToVerify, 4);
  assert.equal(plan.starts, 0);
  f.enable();
  await f.advance();
  for (let n = 1; n < 4; n++) await f.advance(1000);
  const targets = f.cloud.targets('p1');
  assert.equal(targets.length, 4);
  f.cloud.reports('p1', targets.map(target => ({ targetId: target.id, checkMarker: target.checkNowAt,
    ok: true, attempts: 1, successfulAddress: target.address, resolvedAddresses: [target.address] })));
  for (let n = 0; n < 4; n++) await f.advance(1000);
  await f.advance(20000);
  assert.equal(f.cloud.preview(f.rule.id).available, 4);
  assert.equal(f.cloud.inspect('queued-before-sync').phase, 'failed');
  assert.deepEqual(f.actions, []);
});

test('an already enabled machine rule counts four synced DNS-bound instances before sending a queued creation', async t => {
  const f = fixture(t);
  f.cloud.saveAccount({ ...f.account, maxInstances: 1 }, f.account.id);
  f.cloud.saveRule({ ...f.rule, target: 4 }, f.rule.id);
  for (const [index, region] of ['jp-tyo-3', 'ap-south', 'br-gru', 'us-ord'].entries()) {
    const id = 'live-' + index, address = '178.128.12.' + (index + 1);
    f.instances.set(id, { remoteId: id, name: id, region, status: 'running', addresses: [address] });
    f.state.dnsBindings.push({ id, currentValues: [address] });
  }
  await f.cloud.syncAccount(f.account.id);
  const rule = f.cloud.store.get('rules', f.rule.id);
  f.cloud.store.save('rules', { ...rule, enabled: true, phase: 'online', due: f.deps.now() + 30000 });
  f.cloud.store.save('instances', { id: 'queued-before-upgrade', provider: 'linode', accountId: f.account.id, ruleId: f.rule.id,
    phase: 'creating', status: 'unknown', managed: true, due: f.deps.now() - 1, created: f.deps.now(), addresses: [],
    region: 'jp-tyo-3', name: 'queued-before-upgrade', spec: f.rule.profiles[0].spec });
  await f.advance();
  for (let n = 0; n < 4; n++) await f.advance(1000);
  assert.equal(f.cloud.preview(f.rule.id).waitingForSynced, 4);
  const targets = f.cloud.targets('p1');
  assert.equal(targets.length, 4);
  f.cloud.reports('p1', targets.map(target => ({ targetId: target.id, checkMarker: target.checkNowAt, ok: true,
    attempts: 1, successfulAddress: target.address, resolvedAddresses: [target.address] })));
  for (let n = 0; n < 4; n++) await f.advance(1000);
  await f.advance(30000);
  assert.equal(f.cloud.preview(f.rule.id).available, 4);
  assert.equal(f.vms().filter(vm => vm.ruleId === f.rule.id && vm.phase === 'in_service').length, 4);
  assert.equal(f.cloud.inspect('queued-before-upgrade').phase, 'failed');
  assert.deepEqual(f.state.ipAssets, []);
  assert.equal(f.cloud.act([f.vms()[0].id], 'delete')[0].ok, false);
  assert.deepEqual(f.actions, []);
});

test('a DNS-bound instance that fails rechecking is replaced through the rule', async t => {
  const f = fixture(t);
  const remoteId = 'dns-live', address = '178.128.12.70';
  f.instances.set(remoteId, { remoteId, name: remoteId, region: 'br-gru', status: 'running', addresses: [address] });
  f.state.dnsBindings.push({ id: remoteId, currentValues: [address] });
  f.enable();
  assert.deepEqual(await f.cloud.syncAccount(f.account.id), { synced: 1, adopted: 1 });
  await f.advance();
  f.reports(true); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  await f.advance(61000);
  f.reports(false); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  await f.advance(5000);
  assert.deepEqual(f.actions, [['delete', remoteId]]);
  await f.advance(8000);
  await f.advance(15000);
  await f.advance(11000);
  assert.deepEqual(f.actions, [['delete', remoteId], ['create', 'sg-sin-2', f.vms()[0].name]]);
  assert.equal(f.instances.has(remoteId), false);
  assert.deepEqual(f.state.dnsBindings[0].currentValues, [address]);
  assert.deepEqual(f.state.ipAssets, []);
});

test('a synced instance outside the creation regions is replaced in a configured region', async t => {
  const f = fixture(t);
  f.instances.set('outside', { remoteId: 'outside', name: 'outside', region: 'br-gru', status: 'running', addresses: ['178.128.12.74'] });
  await f.cloud.syncAccount(f.account.id);
  f.enable(); await f.advance();
  f.reports(false); await f.advance();
  const vm = f.vms()[0];
  assert.equal(vm.phase, 'deleting');
  await f.advance(5000);
  await f.advance(8000);
  await f.advance(15000);
  await f.advance(11000);
  assert.equal(f.instances.has('outside'), false);
  assert.deepEqual(f.actions.map(([kind, resource]) => [kind, resource]), [['delete', 'outside'], ['create', 'sg-sin-2']]);
});

test('a rule waits for a syncing account before creating through a different account', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  const [profile] = f.rule.profiles;
  f.cloud.saveRule({ ...f.rule, profiles: [profile, { ...profile, accountId: backup.id }] }, f.rule.id);
  f.instances.set('existing', { remoteId: 'existing', name: 'existing', region: 'us-ord', status: 'running', addresses: ['178.128.12.75'] });
  const pending = Promise.withResolvers();
  f.delays.set('sync:fake-token', pending.promise);
  const sync = f.cloud.syncAccount(f.account.id);
  f.enable(); await f.advance();
  assert.deepEqual(f.actions, []);
  pending.resolve();
  assert.deepEqual(await sync, { synced: 1, adopted: 1 });
  await f.advance(11000);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.actions, []);
});

test('pausing a rule while a creation waits to reach the provider keeps it unsubmitted', async t => {
  const f = fixture(t);
  const preflight = Promise.withResolvers();
  f.delays.set('preflight:sg-sin-2', preflight.promise);
  f.enable();
  const tick = f.advance();
  const vm = f.vms()[0];
  assert.equal(f.cloud.store.get('instances', vm.id).submitted, false);
  f.cloud.enable(f.rule.id, false);
  preflight.resolve();
  await tick;
  assert.equal(f.cloud.store.get('instances', vm.id).submitted, false);
  assert.deepEqual(f.actions, []);
  f.enable();
  await f.advance(31000);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('pausing a rule discards probe reports from its previous run', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const [old] = f.cloud.targets('p1');
  f.cloud.enable(f.rule.id, false);
  assert.deepEqual(f.cloud.targets('p1'), []);
  f.cloud.reports('p1', [{ targetId: old.id, checkMarker: old.checkNowAt, ok: true, attempts: 1, successfulAddress: old.address }]);
  f.enable(); await f.advance();
  const [next] = f.cloud.targets('p1');
  assert.notEqual(next.id, old.id);
  assert.equal(f.state.ipAssets.length, 0);
});

test('saving a running rule cancels in-flight preflight and applies the inherited primary region', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  const primary = { ...f.rule.profiles[0], role: 'primary' };
  const secondary = { ...primary, accountId: backup.id, role: 'backup', regions: ['us-ord'] };
  f.cloud.saveRule({ ...f.rule, profiles: [primary, secondary], parallel: '' }, f.rule.id);
  const preflight = Promise.withResolvers();
  f.delays.set('preflight:sg-sin-2', preflight.promise);
  f.enable();
  const tick = f.advance();
  const [old] = f.vms();
  const saved = f.cloud.saveRule({ ...f.rule, enabled: false, parallel: '', profiles: [
    { ...primary, regions: ['jp-tyo-3'] }, { ...secondary, role: 'primary', inheritFrom: primary.accountId }
  ] }, f.rule.id);
  preflight.resolve();
  await tick;
  assert.equal(saved.enabled, true);
  assert.deepEqual(saved.profiles.map(profile => profile.regions), [['jp-tyo-3'], ['jp-tyo-3']]);
  assert.equal(f.cloud.inspect(old.id).phase, 'failed');
  await f.advance();
  assert.deepEqual(f.actions.map(([kind, region]) => [kind, region]), [['create', 'jp-tyo-3'], ['create', 'jp-tyo-3']]);
  assert.equal(f.cloud.preview(f.rule.id).target, 2);
});

test('the outcome of a submitted order cannot cool routes in the newly saved rule', async t => {
  const f = fixture(t);
  const profile = { ...f.rule.profiles[0], role: 'primary' };
  f.cloud.saveRule({ ...f.rule, profiles: [profile] }, f.rule.id);
  const pending = Promise.withResolvers();
  f.delays.set('sg-sin-2', pending.promise);
  f.outcomes.set('sg-sin-2', 'capacity');
  f.enable();
  const tick = f.advance();
  const [old] = f.vms();
  assert.equal(old.creationUnconfirmed, true);
  f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, regions: ['jp-tyo-3', 'sg-sin-2'] }] }, f.rule.id);
  pending.resolve();
  await tick;
  assert.equal(f.cloud.inspect(old.id).phase, 'failed');
  assert.ok(f.cloud.preview(f.rule.id).routes.every(route => !route.blocked));
  await f.advance();
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'jp-tyo-3']);
});

test('sync leaves the rule choice open when more than one pool matches an instance', async t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'pool6', name: 'IPv6', enabled: true, assetIds: [], probeIds: ['p1', 'p2'] });
  const ipv6 = f.cloud.saveRule({ ...f.rule, family: 6, poolId: 'pool6' });
  f.enable();
  f.cloud.enable(ipv6.id, true, f.cloud.preview(ipv6.id).revision);
  f.instances.set('dual', { remoteId: 'dual', name: 'dual', region: 'sg-sin-2', status: 'running', addresses: ['178.128.12.20', '2001:4860::8888'] });
  assert.deepEqual(await f.cloud.syncAccount(f.account.id, ''), { synced: 1, adopted: 0 });
  assert.deepEqual(f.cloud.inspect(f.vms()[0].id).adoptRules.map(rule => rule.family).sort(), [4, 6]);
});

test('recovery finds a submitted creation after restart and does not create a second VM', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  assert.equal(f.instances.size, 1);
  const restarted = createCloudService(f.deps);
  f.moveClock(25000);
  await restarted.tick();
  assert.equal(f.actions.filter(([kind]) => kind === 'create').length, 1);
  assert.equal(restarted.list('instances', {}).items[0].remoteId, 'vm-10');
});

test('a preflight timeout retries a queued creation without starting a cloud result lookup', async t => {
  const f = fixture(t);
  const factory = f.deps.factory;
  let preflights = 0, lookups = 0;
  const cloud = createCloudService({ ...f.deps, factory: (...args) => {
    const api = factory(...args);
    return { ...api,
      create: async (...input) => {
        if (++preflights === 1) throw new CloudError(0, 'request_timeout');
        return api.create(...input);
      },
      findCreated: async () => { lookups++; return null; }
    };
  } });
  f.enable(); await cloud.tick();
  const [vm] = f.vms();
  assert.equal(vm.canCancel, true);
  assert.equal(vm.creationUnconfirmed, false);
  assert.match(vm.message, /创建准备失败.*请求超时/);
  assert.deepEqual(f.actions, []);
  f.moveClock(20000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).remoteId, 'vm-10');
  assert.equal(lookups, 0);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a timed-out creation keeps checking after restart and while the rule is paused', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  const [vm] = f.vms();
  const late = f.instances.get('vm-10');
  f.instances.clear();
  f.cloud.enable(f.rule.id, false);
  await f.advance(600000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  f.instances.set(late.remoteId, late);
  const restarted = createCloudService(f.deps);
  f.moveClock(29000); await restarted.tick();
  assert.equal(restarted.inspect(vm.id).phase, 'uncertain');
  f.moveClock(1000); await restarted.tick(); await restarted.tick();
  assert.equal(restarted.inspect(vm.id).phase, 'awaiting_verification');
  assert.equal(restarted.inspect(vm.id).remoteId, late.remoteId);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a timed-out submission releases its slot after two negative lookups without marking the region unavailable', async t => {
  const f = fixture(t);
  f.cloud.store.save('rules', { ...f.rule, cursor: 1, routeCooldowns: {
    [f.account.id + ':sg-sin-2']: { message: '两次复核均未找到原创建请求的实例', until: f.deps.now() + 600000 }
  } });
  f.outcomes.set('sg-sin-2', 'timeout');
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  assert.match(vm.message, /超时.*ETIMEDOUT/);
  await f.advance(300000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  assert.equal(f.cloud.preview(f.rule.id).pending, 1);
  await f.advance(30000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'failed');
  assert.equal(f.cloud.preview(f.rule.id).pending, 0);
  assert.equal(f.cloud.preview(f.rule.id).routes.some(route => route.blocked), false);
  f.outcomes.delete('sg-sin-2');
  await f.advance(10000);
  assert.deepEqual(f.actions.map(([kind, region]) => [kind, region]), [['create', 'sg-sin-2'], ['create', 'sg-sin-2']]);
});

test('a cloud lookup failure cannot count as confirmation of a missing new instance', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.delete(vm.remoteId);
  await f.advance(720000);
  f.outcomes.set('get:' + vm.remoteId, 'reset');
  await f.advance(300000);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.advance(300000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  await f.advance(300000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'failed');
});

test('account sync reconciles a submitted creation while its rule is paused', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  assert.equal(vm.creationUnconfirmed, true);
  f.cloud.enable(f.rule.id, false);
  await f.cloud.syncAccount(f.account.id);
  const synced = f.cloud.inspect(vm.id);
  assert.ok(synced.remoteId);
  assert.equal(synced.creationUnconfirmed, false);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'awaiting_verification');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('an old detached creation can be deleted by resolving its cloud ID after sync', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  assert.throws(() => f.cloud.manage(vm.id, 'detach'), /先核对云端创建结果/);
  const saved = f.cloud.store.get('instances', vm.id);
  f.cloud.store.save('instances', { ...saved, phase: 'unknown', managed: false, ruleId: '', held: true, due: 0 });
  const detached = f.cloud.inspect(vm.id);
  assert.equal(detached.creationUnconfirmed, true);
  assert.equal(cloudInstanceActionReason(detached, 'delete'), '');
  assert.notEqual(cloudInstanceActionReason(detached, 'start'), '');
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.cloud.syncAccount(f.account.id);
  assert.equal(f.vms().length, 1);
  assert.equal(f.cloud.inspect(vm.id).remoteId, 'vm-10');
  await f.advance();
  await f.advance(8000);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
});

test('deleting an unconfirmed creation checks DNS usage on the recovered cloud address', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  f.state.dnsBindings.push({ id: 'dns', currentValues: f.instances.get('vm-10').addresses });
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'allocated');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a confirmed deletion clears an absent creation after the grace period and a second lookup', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'lost');
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.clear();
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  assert.equal(f.cloud.preview(f.rule.id).pending, 1);
  await f.advance();
  await f.advance(300000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  f.outcomes.set('list:sg-sin-2', 'timeout');
  await f.advance(30000);
  assert.match(f.cloud.inspect(vm.id).message, /ETIMEDOUT/);
  f.outcomes.delete('list:sg-sin-2');
  await f.advance(20000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  await f.advance(30000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.equal(f.vms().length, 0);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  await f.advance();
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'create']);
});

test('a paused rule allows deletion of an identified VM still in provisioning', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.cloud.enable(f.rule.id, false);
  f.instances.get(vm.remoteId).status = 'provisioning';
  await f.advance(6000);
  const pending = f.cloud.inspect(vm.id);
  assert.equal(pending.phase, 'provisioning');
  assert.equal(pending.status, 'provisioning');
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  await f.advance(8000);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
});

test('a definite region capacity error advances to the configured fallback region', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'capacity');
  f.enable(); await f.advance();
  await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'jp-tyo-3']);
  const fallback = f.cloud.list('events', {}).items.find(event => event.message.includes('使用备用区域'));
  assert.equal(fallback.region, 'jp-tyo-3');
  assert.match(fallback.message, /sg-sin-2.*容量不足/);
});

test('an older instance verification cooldown keeps the backup regions idle', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const rule = f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, regions: ['jp-tyo-3', 'sg-sin-2', 'gb-lon'] }] }, f.rule.id);
  const key = f.account.id + ':jp-tyo-3';
  f.cloud.store.save('rules', { ...f.cloud.store.get('rules', rule.id), routeCooldowns: {
    [key]: { kind: 'verification', message: '该地区的新实例未通过首次验收', until: f.deps.now() + 300000 }
  } });
  f.enable(); await f.advance();
  const plan = f.cloud.preview(rule.id);
  assert.match(plan.reason, /稍后重试该区域/);
  assert.ok(plan.routes.slice(1).every(route => route.waitingForPrimary && !route.usable));
  assert.deepEqual(f.actions, []);
  await f.advance(60000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['jp-tyo-3']);
});

test('one available primary region takes precedence over empty backup regions', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const rule = f.cloud.saveRule({ ...f.rule, target: 2,
    profiles: [{ ...profile, primaryRegionCount: 1 }] }, f.rule.id);
  f.enable();
  await f.beginVerification();
  f.reports(true); await f.advance(11000);
  await f.advance(11000);
  assert.equal(f.cloud.rule(rule.id).profiles[0].primaryRegionCount, 1);
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'sg-sin-2']);
});

test('multiple primary regions balance against the account inventory and all-primary mode has no backup routes', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const regions = ['sg-sin-2', 'jp-tyo-3', 'us-east'];
  const rule = f.cloud.saveRule({ ...f.rule,
    profiles: [{ ...profile, regions, primaryRegionCount: 2 }] }, f.rule.id);
  const now = f.deps.now();
  f.cloud.store.save('instances', { id: 'account-existing', accountId: f.account.id, provider: 'linode',
    region: 'sg-sin-2', phase: 'running', status: 'running', addresses: [], created: now });
  let plan = f.cloud.preview(rule.id);
  assert.equal(plan.routes[plan.selectedRoutes[0]].region, 'jp-tyo-3');
  assert.deepEqual(plan.routes.map(route => route.primaryRegion), [true, true, false]);
  f.cloud.store.save('instances', { id: 'account-queued', accountId: f.account.id, provider: 'linode',
    region: 'jp-tyo-3', phase: 'creating', status: 'unknown', addresses: [], created: now, due: now + 600000 });
  f.cloud.saveRule({ ...rule, profiles: [{ ...rule.profiles[0], allPrimaryRegions: true }] }, rule.id);
  plan = f.cloud.preview(rule.id);
  assert.equal(plan.routes[plan.selectedRoutes[0]].region, 'us-east');
  assert.ok(plan.routes.every(route => route.primaryRegion));
  f.enable(); await f.advance();
  assert.deepEqual(f.actions.map(([, region]) => region), ['us-east']);
});

test('fallback waits for every primary region to fail and distributes across the fallback regions', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const regions = ['sg-sin-2', 'jp-tyo-3', 'us-east', 'us-west'];
  f.cloud.saveRule({ ...f.rule, target: 2,
    profiles: [{ ...profile, primaryRegionCount: 2, regions }] }, f.rule.id);
  f.outcomes.set('sg-sin-2', 'capacity');
  f.outcomes.set('jp-tyo-3', 'capacity');
  f.enable();
  await f.advance(); await f.advance(11000); await f.advance(11000);
  await f.advance(6000); f.reports(true); await f.advance(11000);
  await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), regions);
});

test('a queued fallback yields to the preferred region if its cooldown expired before submission', async t => {
  const f = fixture(t);
  const preflight = Promise.withResolvers();
  f.delays.set('preflight:jp-tyo-3', preflight.promise);
  f.outcomes.set('sg-sin-2', 'capacity');
  f.enable(); await f.advance();
  const plan = f.cloud.preview(f.rule.id);
  assert.equal(plan.routes[plan.selectedRoutes[0]].region, 'jp-tyo-3');
  const queued = f.advance(11000);
  f.outcomes.delete('sg-sin-2');
  f.moveClock(300000);
  preflight.resolve();
  await queued;
  await f.advance();
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'sg-sin-2']);
});

test('promoting a backup region preserves both regional configurations when the rule is saved', t => {
  const f = fixture(t);
  const [previous] = f.rule.profiles;
  const profile = { ...previous, regionOverrides: { 'jp-tyo-3': { size: 'g6-standard-1', image: 'linode/ubuntu24.04' } } };
  const change = cloudProfileWithRegions(profile, ['jp-tyo-3'], 'linode');
  const saved = f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, ...change }] }, f.rule.id).profiles[0];
  assert.deepEqual(saved.regions, ['jp-tyo-3', 'sg-sin-2']);
  assert.equal(saved.spec.size, 'g6-standard-1');
  assert.equal(saved.spec.image, 'linode/ubuntu24.04');
  assert.deepEqual(saved.regionOverrides['sg-sin-2'], { size: previous.spec.size, image: previous.spec.image });
});

test('a rate-limited account skips its other regions and leaves another account available', async t => {
  const f = fixture(t);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: 'Linode 备用', credentials: { token: 'rate-limit-fixture' } });
  const profile = f.rule.profiles[0];
  f.cloud.saveRule({ ...f.rule, profiles: [profile, { ...profile, accountId: backup.id, regions: ['us-east'] }] }, f.rule.id);
  f.outcomes.set('sg-sin-2', 'limited');
  f.enable();
  await f.advance(); await f.advance(11000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'us-east']);
  assert.equal(f.cloud.list('accounts', {}).items.find(item => item.id === f.account.id).phase, 'limited');
});

test('a rate-limited account is retested after the provider delay even without an enabled rule', async t => {
  const f = fixture(t);
  const current = () => f.cloud.list('accounts', {}).items[0];
  f.outcomes.set('health:fake-token', 'limited');
  await f.cloud.testAccount(f.account.id);
  assert.equal(current().phase, 'limited');
  const firstRetry = f.deps.now() + 60000;
  assert.equal(current().due, firstRetry);
  await assert.rejects(() => f.cloud.testAccount(f.account.id), { statusCode: 429 });
  await f.advance(59000);
  assert.equal(current().due, firstRetry);
  await f.advance(1000);
  assert.equal(current().due, firstRetry + 60000);
  f.outcomes.delete('health:fake-token');
  await f.advance(60000);
  assert.equal(current().phase, 'online');
});

test('repeated temporary API failures pause only the affected account and survive a restart', async t => {
  const f = fixture(t);
  const calls = [];
  let outage = true;
  const factory = f.deps.factory;
  f.deps.factory = (provider, credentials, region, fetchImpl, connect, dispatch) => ({
    ...factory(provider, credentials, region, fetchImpl, connect, dispatch),
    test: () => dispatch(() => {
      calls.push(credentials.token);
      if (credentials.token === 'fake-token' && outage) throw new CloudError(503);
    })
  });
  let cloud = createCloudService(f.deps);
  const backup = cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup' } });
  for (let attempt = 0; attempt < 3; attempt++) await cloud.testAccount(f.account.id);
  const account = () => cloud.store.get('accounts', f.account.id);
  const firstDue = f.deps.now() + 60000;
  assert.equal(account().phase, 'api_unavailable');
  assert.equal(account().due, firstDue);
  await assert.rejects(cloud.testAccount(f.account.id), { statusCode: 503 });
  assert.equal((await cloud.testAccount(backup.id)).phase, 'online');

  cloud = createCloudService(f.deps);
  f.moveClock(59000); await cloud.tick();
  assert.deepEqual(calls, ['fake-token', 'fake-token', 'fake-token', 'backup']);
  f.moveClock(1000); await cloud.tick();
  assert.equal(account().phase, 'api_unavailable');
  assert.equal(account().due, firstDue + 120000);
  outage = false;
  f.moveClock(120000); await cloud.tick();
  assert.equal(account().phase, 'online');
  assert.equal(account().networkBackoff, undefined);
  assert.deepEqual(calls.slice(4), ['fake-token', 'fake-token']);
});

test('an account cooldown stops pending catalog calls and survives a proxy edit', async t => {
  const f = fixture(t);
  const calls = [];
  const proxy = { id: 'local-proxy', updatedAt: 'v1' };
  const cloud = createCloudService({ ...f.deps, getProxy: id => id === proxy.id ? proxy : undefined, connectProxy: async () => {},
    factory: (provider, credentials, region, _fetch, _connect, dispatch) => createCloudProvider(provider, credentials, region, async url => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/regions')) return Response.json({ data: [], pages: 1 });
      if (path.endsWith('/types')) return Response.json({}, { status: 429, headers: { 'Retry-After': '180' } });
      if (path.endsWith('/instances')) return Response.json({ data: [] });
      return Response.json({});
    }, undefined, dispatch)
  });
  const catalog = cloud.catalog(f.account.id, { region: 'sg-sin-2' });
  await assert.rejects(catalog, /限流/);
  assert.deepEqual(calls, ['/v4/linode/types']);
  const changed = cloud.saveAccount({ ...f.account, proxyId: proxy.id }, f.account.id);
  assert.equal(changed.phase, 'limited');
  assert.equal(changed.due, f.deps.now() + 180000);
  await assert.rejects(cloud.discoverAccount({ id: f.account.id, proxyId: '' }), { statusCode: 429 });
  await assert.rejects(cloud.syncAccount(f.account.id, ''), { statusCode: 429 });
  assert.equal(calls.length, 1);
  f.moveClock(180000);
  await cloud.tick();
  assert.equal(cloud.list('accounts', {}).items[0].phase, 'online');
  assert.equal(calls.at(-1), '/v4/linode/instances');
});

test('a creation limit pauses the account for five minutes, then the enabled rule tries again', async t => {
  const f = fixture(t);
  f.outcomes.set('sg-sin-2', 'limited');
  f.enable();
  await f.advance();
  assert.equal(f.cloud.list('accounts', {}).items[0].phase, 'limited');
  assert.match(f.cloud.preview(f.rule.id).reason, /限流/);
  await f.advance(299000);
  assert.equal(f.actions.length, 1);
  await f.advance(1000);
  assert.equal(f.cloud.list('accounts', {}).items[0].phase, 'online');
  await f.advance(31000);
  assert.deepEqual(f.actions.map(([, region]) => region), ['sg-sin-2', 'sg-sin-2']);
});

test('an explicitly rate-limited delete waits for account recovery before retrying', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const vm = f.vms()[0];
  f.outcomes.set('operation:' + vm.region, 'limited');
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  assert.equal(f.cloud.list('accounts', {}).items[0].phase, 'limited');
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  await f.advance(59000);
  assert.equal(f.actions.filter(([kind]) => kind === 'delete').length, 1);
  f.outcomes.delete('operation:' + vm.region);
  await f.advance(1000);
  assert.equal(f.cloud.list('accounts', {}).items[0].phase, 'online');
  await f.advance();
  assert.equal(f.actions.filter(([kind]) => kind === 'delete').length, 2);
});

test('manual power actions respect the saved and live state as well as DNS protection', async t => {
  const f = fixture(t);
  const remote = { remoteId: 'power-test', name: 'power-test', region: 'sg-sin-2', status: 'running', addresses: ['178.128.12.71'] };
  f.instances.set(remote.remoteId, remote);
  await f.cloud.syncAccount(f.account.id);
  const { id } = f.vms()[0];
  const action = kind => f.cloud.act([id], kind)[0];
  assert.match(action('start').message, /已开机/);
  const reference = { id: 'dns-power', currentValues: [...remote.addresses] };
  f.state.dnsBindings.push(reference);
  assert.equal(f.vms()[0].addressInUse, true);
  for (const kind of ['stop', 'reboot', 'delete']) assert.match(action(kind).message, /公网地址仍在使用/);
  f.state.dnsBindings.pop();
  assert.equal(f.vms()[0].addressInUse, false);
  assert.equal(action('stop').ok, true);
  assert.equal(f.cloud.inspect(id).operationPending, true);
  assert.match(action('reboot').message, /正在处理/);
  remote.status = 'stopped';
  await f.advance();
  assert.equal(f.cloud.inspect(id).status, 'stopped');
  assert.deepEqual(f.actions, []);
  assert.match(action('stop').message, /已关机/);
  assert.match(action('reboot').message, /运行中才可重启/);
  f.state.dnsBindings.push(reference);
  assert.equal(action('start').ok, true);
  await f.advance();
  assert.deepEqual(f.actions, [['start', 'power-test']]);
});

test('all assigned probes must fail every round before automatic repair', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  f.reports(false, ['p1']); await f.advance();
  assert.equal(f.actions.length, 1);
  assert.equal(f.vms()[0].phase, 'verifying');
  const [target] = f.cloud.targets('p2');
  f.cloud.reports('p2', [{ targetId: target.id, checkMarker: target.checkNowAt, ok: false,
    rounds: 3, attemptsPerRound: 3, roundsCompleted: 2, attempts: 6,
    resolvedAddresses: [target.address], error: 'ping failed' }]);
  assert.equal(f.cloud.targets('p2').length, 1);
  f.reports(false, ['p2']);
  f.state.dnsBindings.push({ id: 'pv6', currentValues: ['2001:4860:0:0:0:0:0:8888'] });
  await f.advance();
  assert.equal(f.vms()[0].phase, 'deleting');
  await f.advance(135000);
  assert.equal(f.actions.some(([kind]) => kind === 'delete'), true);
  assert.equal(f.state.dnsBindings.length, 1);
});

test('a DNS reference added while a delete is waiting prevents the request', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const vm = f.vms()[0];
  const { promise, resolve } = Promise.withResolvers();
  f.delays.set('delete:' + vm.region, promise);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  const inFlight = f.advance();
  try {
    for (let attempt = 0; attempt < 5; attempt++) await Promise.resolve();
    assert.equal(f.cloud.store.get('instances', vm.id).operation?.sent, false);
    f.state.dnsBindings.push({ id: 'binding', currentValues: [vm.addresses[0]] });
  } finally {
    resolve();
    await inFlight;
  }
  assert.equal(f.cloud.inspect(vm.id).phase, 'allocated');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('repair depends on the provider, the rule address family and the rotation limit', () => {
  for (const provider of ['linode', 'digitalocean', 'azure', 'aws', 'gcp']) {
    assert.equal(cloudRepairAction(provider, 4, 'rotate'), ['aws', 'gcp'].includes(provider) ? 'rotate' : 'delete');
    assert.equal(cloudRepairAction(provider, 6, 'rotate'), 'delete');
    assert.equal(cloudRepairAction(provider, 4, 'rotate', 1, 1), 'delete');
    assert.equal(cloudRepairAction(provider, 4, 'notify'), '');
  }
});

test('an incomplete new instance is reclaimed and replenished in the same primary region', async t => {
  const f = fixture(t);
  f.cloud.saveRule({ ...f.rule, family: 6 }, f.rule.id);
  assert.equal(f.cloud.rule(f.rule.id).profiles[0].spec.ipv6, true);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.get(vm.remoteId).addresses = [vm.addresses[0]];
  await f.advance(6000);
  assert.match(f.cloud.inspect(vm.id).message, /等待云商分配公网 IPv6/);
  assert.deepEqual(f.cloud.targets('p1'), []);
  await f.advance(721000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  assert.match(f.cloud.inspect(vm.id).message, /未分配所需公网 IPv6/);
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  await f.advance();
  await f.advance(8000);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  await f.advance();
  assert.match(f.cloud.preview(f.rule.id).reason, /未获所需公网地址/);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
  await f.advance(60000);
  assert.deepEqual(f.actions.map(([kind, target]) => [kind, target]), [
    ['create', 'sg-sin-2'], ['delete', vm.remoteId], ['create', 'sg-sin-2']
  ]);
  assert.deepEqual(f.state.ipAssets, []);
});

test('all five providers use the same no-address recovery without mistaking pending cloud operations for failure', async t => {
  const azureId = '9b24587c-a856-46af-9aa3-df9fbc654eb1';
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const configs = [
    ['linode', { token: 'matrix' }, 'sg-sin-2', { size: 'g6-nanode-1', image: 'linode/debian12' }],
    ['digitalocean', { token: 'matrix-do' }, 'sgp1', { size: 's-1vcpu-1gb', image: 'debian-12-x64', keyName: 'fixture' }],
    ['aws', { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, 'ap-southeast-1', { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' }],
    ['azure', { tenantId: azureId, clientId: azureId, subscriptionId: azureId, clientSecret: 'fixture', resourceGroup: 'rg' }, 'southeastasia',
      { size: 'Standard_B1s', image: 'Debian:debian-12:12:latest', network: '/subscriptions/' + azureId + '/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/net/subnets/sub' }],
    ['gcp', { serviceAccount: { project_id: 'fixture-project', client_email: 'fixture@example.invalid', private_key: privateKey } }, 'asia-east1-b',
      { size: 'e2-small', image: 'projects/debian-cloud/global/images/family/debian-12', sshKey: 'ssh-ed25519 AAAA fixture' }]
  ];
  for (const [provider, credentials, region, spec] of configs) {
    await t.test(provider, async t => {
      const f = fixture(t);
      const asyncCreation = provider === 'azure' || provider === 'gcp';
      let expired = false;
      const cloud = createCloudService({ ...f.deps, factory: (...args) => {
        const api = f.deps.factory(...args);
        return {
          ...api,
          create: async (...input) => ({ ...await api.create(...input), ...(asyncCreation ? { cloudOperation: 'fixture-operation' } : {}) }),
          creationStatus: async () => {
            if (expired) throw new CloudError(404);
            return false;
          }
        };
      } });
      const account = cloud.saveAccount({ provider, name: provider, credentials });
      cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: [region], spec }] }, f.rule.id);
      cloud.enable(f.rule.id, true, cloud.preview(f.rule.id).revision);
      await cloud.tick();
      const [vm] = cloud.list('instances', {}).items;
      f.instances.get(vm.remoteId).addresses = [];
      f.moveClock(720000); await cloud.tick();
      if (asyncCreation) {
        assert.equal(cloud.inspect(vm.id).phase, 'uncertain');
        assert.equal(cloud.inspect(vm.id).cloudCreatePending, true);
        assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
        expired = true;
        f.moveClock(300000); await cloud.tick();
      }
      assert.equal(cloud.inspect(vm.id).phase, 'deleting');
      assert.deepEqual(f.state.ipAssets, []);
      await cloud.tick();
      f.moveClock(8000); await cloud.tick();
      f.moveClock(15000); await cloud.tick();
      assert.equal(cloud.inspect(vm.id).phase, 'deleted');
      assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
    });
  }
});

test('an address assigned during automatic reclaim preflight returns the new instance to verification', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  const remote = f.instances.get(vm.remoteId);
  remote.addresses = [];
  await f.advance(720000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  remote.addresses = vm.addresses;
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'provisioning');
  await f.advance();
  assert.equal(f.cloud.targets('p1')[0].address, vm.addresses[0]);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a notify-only rule preserves a running new instance that lacks a public IP', async t => {
  const f = fixture(t);
  f.cloud.saveRule({ ...f.rule, repair: 'notify' }, f.rule.id);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.get(vm.remoteId).addresses = [];
  await f.advance(720000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('automatic reclaim preserves an incomplete instance when its other address is in use', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  const otherAddress = vm.addresses[1];
  f.instances.get(vm.remoteId).addresses = [otherAddress];
  await f.advance(720000);
  f.state.dnsBindings.push({ id: 'binding', currentValues: [otherAddress] });
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'allocated');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('manual deletion resumes confirmation automatically after a long cloud API outage', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.get(vm.remoteId).addresses = [];
  f.cloud.enable(f.rule.id, false);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  f.outcomes.set('get:' + vm.remoteId, 'reset');
  await f.advance(601000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  assert.equal(f.cloud.preview(f.rule.id).pending, 0);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.advance(300000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
});

test('an interrupted absence check requires two successful deletion lookups again', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  await f.advance(8000);
  assert.match(f.cloud.inspect(vm.id).message, /正在复核/);
  f.outcomes.set('get:' + vm.remoteId, 'reset');
  await f.advance(15000);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.advance(21000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  assert.match(f.cloud.inspect(vm.id).message, /正在复核/);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
});

test('a lost ordinary deletion can be retried once after confirming the original VM still exists', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  f.outcomes.set('operation:' + vm.region, 'reset');
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  await f.advance(120000);
  assert.equal(f.actions.filter(([kind]) => kind === 'delete').length, 1);
  assert.match(f.cloud.inspect(vm.id).message, /复核后重试一次删除/);
  await f.advance();
  await f.advance(601000);
  assert.equal(f.actions.filter(([kind]) => kind === 'delete').length, 2);
  assert.equal(f.cloud.inspect(vm.id).phase, 'uncertain');
});

test('automatic reclaim retries a lost delete only after checking that the incomplete VM still exists', async t => {
  const f = fixture(t);
  f.enable(); await f.advance();
  const vm = f.vms()[0];
  f.instances.get(vm.remoteId).addresses = [];
  await f.advance(720000);
  f.outcomes.set('operation:' + vm.region, 'reset');
  await f.advance();
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
  await f.advance(601000);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
  f.outcomes.delete('operation:' + vm.region);
  await f.advance();
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete', 'delete']);
  await f.advance(8000);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
});

test('offline probes cannot produce destructive results and queued work is held', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  f.reports(false); await f.advance();
  assert.equal(f.vms()[0].phase, 'deleting');
  f.state.probes[0].status = 'offline';
  await f.advance(125000);
  assert.equal(f.actions.some(([kind]) => kind === 'delete'), false);
  f.state.probes[0].status = 'online';
  await f.advance(31000);
  await f.advance(10000);
  await f.advance(10000);
  assert.equal(f.actions.some(([kind]) => kind === 'delete'), true);
  assert.ok(!f.cloud.list('events', {}).items.some(event => event.phase === 'deleted'), 'a single missing observation is inconclusive');
  await f.advance(16000);
  await f.advance(6000);
  assert.ok(f.cloud.list('events', {}).items.some(event => event.phase === 'deleted'));
});

test('automatic deletion is blocked when the same cloud resource name points to a different VM', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const { id, remoteId } = f.vms()[0];
  f.reports(false); await f.advance();
  f.instances.get(remoteId).resourceIdentity = 'replacement-id';
  await f.advance(5000);
  assert.equal(f.cloud.inspect(id).phase, 'held');
  assert.ok(!f.actions.some(([kind]) => kind === 'delete'));
});

test('a Linode with an unreachable IP is rebuilt before SSH initialization and a replacement requires fresh acceptance', async t => {
  const f = fixture(t);
  f.state.automationTasks.push({ id: 'init' });
  f.cloud.saveRule({ ...f.rule, taskId: 'init' }, f.rule.id);
  f.enable(); await f.beginVerification();
  const original = f.vms()[0];
  assert.equal(f.initializations.length, 0);
  f.reports(false); await f.advance();
  assert.equal(f.cloud.inspect(original.id).phase, 'deleting');
  assert.equal(f.initializations.length, 0);
  assert.equal(f.state.ipAssets.length, 0);
  await f.advance(5000);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'delete']);
  await f.advance(9000);
  await f.advance(16000);
  await f.advance(10000);
  assert.equal(f.vms().length, 0);
  await f.advance(60000);
  const replacement = f.vms().find(vm => vm.id !== original.id);
  assert.ok(f.actions.some(([kind, id]) => kind === 'delete' && id === original.remoteId));
  assert.equal(replacement.region, original.region);
  await f.advance(6000); await f.advance();
  assert.equal(f.initializations.length, 0);
  f.reports(true); await f.advance();
  assert.deepEqual(f.initializations, [['init', replacement.addresses[0]]]);
  assert.equal(f.state.ipAssets.length, 0);
  await f.advance();
  f.reports(true); await f.advance();
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), [replacement.addresses[0]]);
});

async function confirmedTargetFailure(f) {
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  const [address] = vm.addresses;
  f.moveClock(20000);
  const time = f.deps.now();
  const observation = { ok: false, networkFailure: true, error: '3 rounds x 3 attempts failed: ping failed',
    rounds: 3, attemptsPerRound: 3, roundsCompleted: 3, attempts: 9, resolvedAddresses: [address],
    checkedAt: new Date(time).toISOString(), sampleStartedAt: time - 15000, sampleFinishedAt: time, checkMarker: '' };
  const target = { id: 'monitor', address: 'service.example.com', health: 'down', checkType: 'ping',
    timeout: 5, checkRounds: 3, attemptsPerRound: 3, probeIds: ['p1', 'p2'],
    observations: { p1: { ...observation }, p2: { ...observation } } };
  f.state.probeTargets.push(target);
  const observe = () => f.cloud.observeTargetFailures([target], f.state.probes);
  return { vm, address, target, observe };
}

for (const targetMode of ['instances', 'inventory']) {
  test('automation timeout before DNS leaves the candidate intact while the old IP is down (' + targetMode + ')', async t => {
    const f = fixture(t);
    f.cloud.saveRule({ ...f.rule, targetMode }, f.rule.id);
    const { vm, target, address, observe } = await confirmedTargetFailure(f);
    const old = '192.0.2.11';
    for (const sample of Object.values(target.observations)) {
      sample.resolvedAddresses = [old];
      sample.checkedAt = new Date().toISOString();
    }
    const { state } = f;
    state.incidents.push({ id: 'incident', targetId: target.id, policyId: 'policy', status: 'queued', dnsChangeIds: [] });
    state.dnsBindings.push({ id: 'binding', currentValues: [old], domain: target.address, recordType: 'A' });
    state.failoverPolicies = [{ id: 'policy', poolIds: ['pool'], automationTaskId: 'task', dnsBindingIds: ['binding'] }];
    state.dnsChanges = [];
    state.auditLogs = [];
    const automation = Promise.withResolvers();
    const workflow = runIncidentWorkflow('incident', {
      readState: () => state, updateState: fn => fn(state), checkIp: async () => ({ ok: true }),
      executeAutomation: async () => ({ jobId: 'job' }), waitAutomation: () => automation.promise
    });
    await new Promise(resolve => setImmediate(resolve));
    try {
      assert.equal(state.incidents[0].status, 'automating');
      assert.deepEqual(state.incidents[0].allocatedIps, [address]);
      observe();
      const plan = f.cloud.preview(f.rule.id);
      assert.equal(plan.shortage, 0);
      assert.equal(plan.starts, 0);
      if (targetMode === 'inventory') assert.equal(plan.available, 0);
      await f.advance(61000);
      assert.deepEqual(f.cloud.targets('p1'), []);
      assert.match(f.cloud.inspect(vm.id).message, /故障切换/);
    } finally {
      automation.reject(Error('自动化任务等待超时（1800 秒）'));
      await workflow;
    }
    assert.equal(state.incidents[0].status, 'failed');
    assert.deepEqual(state.ipLeases, []);
    assert.deepEqual(state.dnsBindings[0].currentValues, [old]);
    assert.deepEqual(state.dnsChanges, []);
    observe();
    await f.advance(10000);
    assert.equal(f.cloud.targets('p1')[0].address, address);
    f.reports(true); await f.advance();
    assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
    assert.equal(f.cloud.inspect(vm.id).usage.used, false);
    assert.equal(f.cloud.preview(f.rule.id).available, 1);
    assert.deepEqual(state.ipPools[0].assetIds, [vm.assetId]);
    assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  });
}

test('an old failure cannot authorize deletion once the domain resolves to another address', async t => {
  const f = fixture(t);
  const { vm, target, observe } = await confirmedTargetFailure(f);
  observe(); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  for (const sample of Object.values(target.observations)) sample.resolvedAddresses = ['192.0.2.90'];
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('an active failover invalidates earlier repair evidence and requires fresh checks after release', async t => {
  const f = fixture(t);
  const { vm, address, observe } = await confirmedTargetFailure(f);
  observe();
  f.state.incidents.push({ id: 'active', status: 'automating', allocatedIps: [address] });
  await f.advance(1000);
  assert.deepEqual(f.state.ipPools[0].assetIds, [vm.assetId]);
  f.state.incidents[0].status = 'failed';
  observe();
  await f.advance(10000);
  assert.equal(f.cloud.targets('p1')[0].address, address);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a failed failover between ticks invalidates an overlapping local probe and a delayed target failure', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  const address = vm.lastPooledAddress;
  await f.advance(61000);
  const [check] = f.cloud.targets('p1');
  f.moveClock(15000);
  const finished = f.deps.now();
  f.state.incidents.push({ id: 'short', status: 'failed', allocatedIps: [address], finishedAt: new Date(finished).toISOString() });
  f.reports(false);
  await f.advance(1000);
  const [next] = f.cloud.targets('p1');
  assert.equal(next?.address, address);
  assert.notEqual(next.id, check.id);
  const sample = { ok: false, networkFailure: true, error: 'ping failed', rounds: 3, attemptsPerRound: 3,
    roundsCompleted: 3, attempts: 9, resolvedAddresses: [address], sampleStartedAt: finished - 14000,
    sampleFinishedAt: finished, checkMarker: '' };
  const target = { id: 'delayed', address, health: 'down', checkType: 'ping', timeout: 5,
    checkRounds: 3, attemptsPerRound: 3, probeIds: ['p1', 'p2'], observations: { p1: sample, p2: sample } };
  f.state.probeTargets.push(target);
  f.cloud.observeTargetFailures([target], f.state.probes);
  assert.equal(f.cloud.targets('p1')[0]?.id, next.id);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a synced instance uses fresh check target success and returns to its own probes when it expires', async t => {
  const f = fixture(t);
  const address = '178.128.12.70';
  f.instances.set('synced', { remoteId: 'synced', name: 'synced', region: 'br-gru', status: 'running', addresses: [address] });
  const time = f.deps.now();
  f.state.probeTargets.push({
    id: 'monitor', address: 'service.example.com', health: 'healthy', checkType: 'ping',
    timeout: 5, checkRounds: 3, attemptsPerRound: 3, interval: 30, probeIds: ['p1', 'p2'],
    observations: { p1: { ok: true, attempts: 1, resolvedAddresses: [address], successfulAddress: address,
      sampleStartedAt: time - 1000, sampleFinishedAt: time, checkMarker: '' } }
  });
  await f.cloud.syncAccount(f.account.id);
  f.enable(); await f.advance();
  assert.match(f.cloud.inspect(f.vms()[0].id).message, /复用检查目标/);
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.cloud.targets('p1'), []);
  assert.deepEqual(f.cloud.targets('p2'), []);
  await f.advance(57001);
  assert.equal(f.cloud.targets('p1')[0].address, address);
  assert.deepEqual(f.actions, []);
});

test('an active check target gets a bounded wait before local probes resume', async t => {
  const f = fixture(t);
  const address = '178.128.12.71';
  f.instances.set('synced', { remoteId: 'synced', name: 'synced', region: 'br-gru', status: 'running', addresses: [address] });
  const target = { id: 'monitor', address, checkType: 'ping', timeout: 5, checkRounds: 3, attemptsPerRound: 3,
    interval: 90, probeIds: ['p1', 'p2'], checkNowAt: new Date(f.deps.now()).toISOString(), observations: {} };
  f.state.probeTargets.push(target);
  await f.cloud.syncAccount(f.account.id);
  f.enable(); await f.advance();
  assert.match(f.cloud.inspect(f.vms()[0].id).message, /等待检查目标报告/);
  assert.deepEqual(f.cloud.targets('p1'), []);
  f.moveClock(55000);
  target.checkNowAt = new Date(f.deps.now()).toISOString();
  await f.advance();
  assert.deepEqual(f.cloud.targets('p1'), []);
  await f.advance(5000);
  assert.equal(f.cloud.targets('p1')[0].address, address);
  assert.deepEqual(f.actions, []);
});

test('an in-use synced instance consumes a check target failure without launching a duplicate probe', async t => {
  const f = fixture(t);
  const address = '178.128.12.72';
  f.instances.set('synced', { remoteId: 'synced', name: 'synced', region: 'br-gru', status: 'running', addresses: [address] });
  f.state.dnsBindings.push({ id: 'binding', currentValues: [address] });
  await f.cloud.syncAccount(f.account.id);
  f.enable(); await f.advance(); f.reports(true); await f.advance();
  assert.equal(f.vms()[0].phase, 'in_service');
  f.moveClock(20000);
  const time = f.deps.now();
  const observation = { ok: false, networkFailure: true, error: 'ping failed', rounds: 3, attemptsPerRound: 3,
    roundsCompleted: 3, attempts: 9, resolvedAddresses: [address], sampleStartedAt: time - 15000,
    sampleFinishedAt: time, checkMarker: '' };
  const target = { id: 'monitor', address, health: 'down', checkType: 'ping', timeout: 5,
    checkRounds: 3, attemptsPerRound: 3, probeIds: ['p1', 'p2'], observations: { p1: observation, p2: observation } };
  f.state.probeTargets.push(target);
  f.cloud.observeTargetFailures([target], f.state.probes);
  await f.advance(); await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  assert.deepEqual(f.cloud.targets('p1'), []);
  assert.deepEqual(f.actions, [['delete', 'synced']]);
  assert.deepEqual(f.state.dnsBindings[0].currentValues, [address]);
});

test('a matching check target failure triggers repair without extra probes or waiting for DNS', async t => {
  const f = fixture(t);
  const { vm, address, target, observe } = await confirmedTargetFailure(f);
  f.state.ipPools[0].assetIds = [];
  f.state.dnsBindings.push({ id: 'binding', currentValues: [address] });
  f.state.incidents.push({ id: 'incident', targetId: target.id, status: 'stabilizing' });
  observe(); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  assert.equal(f.state.ipAssets.find(asset => asset.id === vm.assetId)?.enabled, false);
  assert.equal(f.cloud.targets('p1').length, 0);
  await f.advance();
  assert.ok(f.actions.some(([kind, id]) => kind === 'delete' && id === vm.remoteId));
  assert.deepEqual(f.state.dnsBindings[0].currentValues, [address]);
  assert.equal(f.state.incidents[0].status, 'stabilizing');
  target.observations.p1 = { ok: true, successfulAddress: '198.51.100.20', checkedAt: new Date(f.deps.now()).toISOString() };
  assert.ok(!f.cloud.targets('p1').some(check => check.address === address));
  assert.ok(f.cloud.list('events', {}).items.some(event => event.message.includes('复用检查目标')));
});

test('ambiguous, partial, stale or recovered check target evidence cannot authorize repair', async t => {
  const f = fixture(t);
  const { vm, address, target, observe } = await confirmedTargetFailure(f);
  const [first, second] = [target.observations.p1, target.observations.p2];
  target.observations.p2 = { ...second, resolvedAddresses: [address, '198.51.100.30'] };
  observe();
  target.observations.p2 = { ...second, networkFailure: false };
  observe();
  target.observations.p2 = { ...second, checkMarker: 'old' };
  observe();
  target.observations.p2 = { ...second, sampleFinishedAt: second.sampleFinishedAt - 130000,
    sampleStartedAt: second.sampleStartedAt - 130000 };
  observe();
  target.observations.p2 = { ...second, attempts: 8 };
  observe();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  target.observations = { p1: first, p2: second };
  observe(); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  target.observations.p1 = { ok: true, successfulAddress: address, checkedAt: new Date(f.deps.now()).toISOString(), checkMarker: '' };
  await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.ok(!f.actions.some(([kind]) => kind === 'delete'));
});

test('expired check target evidence requires a fresh probe before repair', async t => {
  const f = fixture(t);
  const { vm, address, observe } = await confirmedTargetFailure(f);
  f.state.ipPools[0].assetIds = [];
  f.state.dnsBindings.push({ id: 'binding', currentValues: [address] });
  observe(); await f.advance();
  await f.advance(310000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  await f.advance();
  assert.ok(!f.actions.some(([kind]) => kind === 'delete'));
  assert.ok(f.cloud.targets('p1').some(check => check.address === address));
});

test('newer success from another check target cancels a queued deletion during preflight', async t => {
  const f = fixture(t);
  const { vm, address, target, observe } = await confirmedTargetFailure(f);
  observe(); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleting');
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.deepEqual(f.state.ipAssets, []);

  const preflight = Promise.withResolvers();
  f.delays.set('delete:' + vm.region, preflight.promise);
  const tick = f.advance(1000);
  try {
    for (let attempt = 0; attempt < 5; attempt++) await Promise.resolve();
    const time = f.deps.now();
    f.state.probeTargets.push({
      ...target, id: 'recovery-monitor', health: 'healthy',
      observations: { p1: { ok: true, attempts: 1, resolvedAddresses: [address], successfulAddress: address,
        sampleStartedAt: time - 500, sampleFinishedAt: time, checkMarker: '' } }
    });
  } finally {
    preflight.resolve();
    await tick;
  }
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  await f.advance();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), [address]);
  assert.equal(f.state.ipPools[0].assetIds.length, 1);
});

test('a successful IPv4 rotation still requires the new address to pass before returning to the pool', async t => {
  const f = fixture(t);
  const account = f.cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
  f.cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['ap-southeast-1'],
    spec: { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' } }] }, f.rule.id);
  f.enable(); await f.beginVerification();
  const original = f.vms()[0];
  f.reports(false); await f.advance();
  assert.equal(f.cloud.inspect(original.id).phase, 'rotating');
  await f.advance(121000); await f.advance(9000); await f.advance(); await f.advance();
  const [target] = f.cloud.targets('p1');
  assert.ok(target);
  assert.notEqual(target.address, original.addresses[0]);
  assert.equal(f.state.ipAssets.length, 0);
  f.reports(true); await f.advance();
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), [target.address]);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'rotate']);
});

test('a submitted GCP rotation resumes after restart and rule pause with the original request ID', async t => {
  const f = fixture(t);
  const makeProvider = f.deps.factory;
  const attempts = [];
  const accessConfig = { name: 'custom NAT', networkTier: 'STANDARD' };
  const deps = { ...f.deps, factory: (...args) => ({
    ...makeProvider(...args),
    rotate: async (vm, beforeMutation, requestId) => {
      beforeMutation({ accessConfig });
      attempts.push(['rotate', requestId, accessConfig]);
      f.instances.get(vm.remoteId).addresses = ['2001:4860::8888'];
      throw new CloudError(503);
    },
    restoreRotationAddress: async (vm, requestId, savedConfig) => {
      attempts.push(['restore', requestId, savedConfig]);
      f.instances.get(vm.remoteId).addresses.push('178.128.12.94');
    }
  }) };
  let cloud = createCloudService(deps);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const account = cloud.saveAccount({ provider: 'gcp', name: 'GCP', credentials: {
    serviceAccount: { project_id: 'test-project', client_email: 'fixture@test-project.iam.gserviceaccount.com', private_key: privateKey }
  } });
  cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['asia-east1-b'],
    spec: { size: 'e2-micro', image: 'projects/debian-cloud/global/images/family/debian-12', sshKey: 'ssh-ed25519 AAAA fixture' } }] }, f.rule.id);
  const time = f.deps.now();
  const vm = { id: 'rotation-resume', remoteId: 'vm-gcp', name: 'vm-gcp', provider: 'gcp', accountId: account.id, ruleId: f.rule.id,
    phase: 'unhealthy', region: 'asia-east1-b', status: 'running', managed: true, created: time, addresses: ['178.128.12.93', '2001:4860::8888'] };
  f.instances.set(vm.remoteId, { remoteId: vm.remoteId, name: vm.name, region: vm.region, status: vm.status, addresses: [...vm.addresses] });
  cloud.store.save('instances', vm);
  f.enable();
  assert.equal(cloud.act([vm.id], 'rotate')[0].ok, true);
  await cloud.tick();
  assert.equal(attempts.length, 1);
  f.cloud.enable(f.rule.id, false);
  cloud = createCloudService(deps);
  f.moveClock(21000); await cloud.tick();
  f.moveClock(16000); await cloud.tick(); await cloud.tick();
  assert.deepEqual(attempts.map(([kind]) => kind), ['rotate', 'restore']);
  assert.deepEqual(attempts[0].slice(1), attempts[1].slice(1));
  assert.equal(cloud.inspect(vm.id).phase, 'awaiting_verification');
  assert.deepEqual(f.actions, []);
});

test('an interrupted EC2 start is retried only after confirming the instance is still stopped', async t => {
  const f = fixture(t);
  const makeProvider = f.deps.factory;
  let starts = 0;
  const cloud = createCloudService({ ...f.deps, factory: (...args) => ({
    ...makeProvider(...args),
    rotate: async (vm, beforeMutation) => {
      beforeMutation();
      f.instances.get(vm.remoteId).status = 'stopped';
    },
    resumeRotation: async vm => {
      const remote = f.instances.get(vm.remoteId);
      assert.equal(remote.status, 'stopped');
      if (++starts === 1) throw new CloudError(0, 'request_timeout');
      remote.status = 'running';
      remote.addresses = ['178.128.12.96'];
    }
  }) });
  const account = cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
  const vm = { id: 'ec2-rotation-resume', remoteId: 'i-test', name: 'vm-aws', provider: 'aws', accountId: account.id, ruleId: '',
    phase: 'running', region: 'ap-southeast-1', status: 'running', managed: true, created: f.deps.now(), addresses: ['178.128.12.95'] };
  f.instances.set(vm.remoteId, { remoteId: vm.remoteId, name: vm.name, region: vm.region, status: vm.status, addresses: vm.addresses });
  cloud.store.save('instances', vm);
  assert.equal(cloud.act([vm.id], 'rotate')[0].ok, true);
  await cloud.tick();
  f.moveClock(8000); await cloud.tick();
  assert.equal(starts, 1);
  f.moveClock(30000); await cloud.tick();
  assert.equal(starts, 1);
  f.moveClock(30000); await cloud.tick();
  assert.equal(starts, 2);
  f.moveClock(10000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).phase, 'running');
  assert.deepEqual(cloud.inspect(vm.id).addresses, ['178.128.12.96']);
});

test('an IPv4 rotation retries preflight without suspending a healthy IPv6 asset', async t => {
  const f = fixture(t);
  const account = f.cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
  f.cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['ap-southeast-1'],
    spec: { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' } }] }, f.rule.id);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const vm = f.vms()[0];
  const ipv6 = { id: 'healthy-ipv6', address: vm.addresses.find(ip => ip.includes(':')), enabled: true, health: 'healthy' };
  f.state.ipAssets.push(ipv6);
  f.state.ipPools.push({ id: 'pool6', assetIds: [ipv6.id] });
  await f.advance(61000);
  f.reports(false); await f.advance();
  assert.equal(ipv6.enabled, true);
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.deepEqual(f.state.ipAssets, [ipv6]);

  const preflight = Promise.withResolvers();
  f.delays.set('rotate:' + vm.region, preflight.promise);
  const tick = f.advance(121000);
  preflight.reject(new CloudError(0, 'request_timeout'));
  await tick;
  assert.equal(f.cloud.store.get('instances', vm.id).operation.sent, false);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);

  f.delays.delete('rotate:' + vm.region);
  await f.advance(21000);
  assert.equal(ipv6.enabled, true);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'rotate']);
});

test('an automatic cloud rotation proceeds if a DNS reference appears during preflight', async t => {
  const f = fixture(t);
  const account = f.cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
  f.cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['ap-southeast-1'],
    spec: { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' } }] }, f.rule.id);
  f.enable(); await f.beginVerification();
  const vm = f.vms()[0];
  f.reports(false); await f.advance();
  const { promise, resolve } = Promise.withResolvers();
  f.delays.set('rotate:' + vm.region, promise);
  const inFlight = f.advance(121000);
  try {
    for (let attempt = 0; attempt < 5; attempt++) await Promise.resolve();
    assert.equal(f.cloud.store.get('instances', vm.id).operation?.sent, false);
    f.state.dnsBindings.push({ id: 'binding', currentValues: [vm.addresses[0]] });
  } finally {
    resolve();
    await inFlight;
  }
  assert.equal(f.cloud.inspect(vm.id).phase, 'rotating');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'rotate']);
  assert.deepEqual(f.state.dnsBindings[0].currentValues, [vm.addresses[0]]);
});

test('partial Azure creation is cleaned after cooldown even when the panel restarts', async t => {
  const f = fixture(t);
  const factory = f.deps.factory;
  let cleanupAttempts = 0;
  let createAttempts = 0;
  f.deps.factory = (provider, ...args) => ({
    ...factory(provider, ...args),
    create: async (_spec, _name, _password, _id, beforeMutation) => {
      beforeMutation();
      createAttempts++;
      throw new CloudError(429, '', '60');
    },
    cleanupCreate: async () => ++cleanupAttempts > 1
  });
  let cloud = createCloudService(f.deps);
  const id = '9b24587c-a856-46af-9aa3-df9fbc654eb1';
  const account = cloud.saveAccount({ provider: 'azure', name: 'Azure', credentials: {
    tenantId: id, clientId: id, subscriptionId: id, clientSecret: 'fixture', resourceGroup: 'rg'
  } });
  const [vm] = cloud.queueManual({ accountId: account.id, region: 'southeastasia', spec: {
    size: 'Standard_B1s', image: 'Debian:debian-12:12:latest',
    network: '/subscriptions/' + id + '/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/net/subnets/sub'
  } });
  await cloud.tick();
  assert.equal(cloud.store.get('instances', vm.id).createCleanup.kind, 'limited');
  cloud = createCloudService(f.deps);
  f.moveClock(59000); await cloud.tick();
  assert.equal(cleanupAttempts, 0);
  f.moveClock(1000); await cloud.tick(); await cloud.tick();
  assert.equal(cleanupAttempts, 1);
  f.moveClock(21000); await cloud.tick();
  assert.equal(cloud.inspect(vm.id).phase, 'failed');
  assert.equal(cleanupAttempts, 2);
  assert.equal(createAttempts, 1);
});

test('only a definite unsupported preflight allows a refused rotation to fall back to deletion', async t => {
  for (const [refusal, expected] of [['invalid-rotate', 'rotating'], ['unsupported-rotate', 'deleting']]) {
    const f = fixture(t);
    const account = f.cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
    f.cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['ap-southeast-1'],
      spec: { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' } }] }, f.rule.id);
    f.outcomes.set('ap-southeast-1', refusal);
    f.enable(); await f.beginVerification();
    const original = f.vms()[0];
    f.reports(false); await f.advance();
    await f.advance(121000);
    assert.equal(f.cloud.inspect(original.id).phase, expected);
    assert.ok(!f.actions.some(([kind]) => kind === 'delete'));
  }
});

test('a cloud rotation that returns the same IP falls back to rebuilding after renewed failures', async t => {
  const f = fixture(t);
  const account = f.cloud.saveAccount({ provider: 'aws', name: 'AWS', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } });
  f.cloud.saveRule({ ...f.rule, profiles: [{ accountId: account.id, regions: ['ap-southeast-1'],
    spec: { size: 't3.small', image: 'ami-0123456789abcdef0', keyName: 'fixture' } }] }, f.rule.id);
  f.outcomes.set('ap-southeast-1', 'same-ip');
  f.enable(); await f.beginVerification();
  const original = f.vms()[0];
  f.reports(false); await f.advance();
  await f.advance(121000); await f.advance(61000); await f.advance();
  assert.equal(f.cloud.targets('p1')[0]?.address, original.addresses[0]);
  f.reports(false); await f.advance();
  assert.equal(f.cloud.inspect(original.id).phase, 'deleting');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create', 'rotate']);
});

test('an expired cloud account triggers a notice and the next configured account can take over', async t => {
  const f = fixture(t);
  const primary = f.cloud.saveAccount({ ...f.account, credentials: { token: 'invalid' } }, f.account.id);
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup-fixture' } });
  const profile = { regions: ['sg-sin-2'], spec: { size: 'g6-nanode-1', image: 'linode/debian12' } };
  const rule = f.cloud.saveRule({ ...f.rule,
    profiles: [{ ...profile, accountId: primary.id }, { ...profile, accountId: backup.id }] }, f.rule.id);
  const status = await f.cloud.testAccount(primary.id);
  assert.equal(status.phase, 'bad_credentials');
  f.cloud.enable(rule.id, true, f.cloud.preview(rule.id).revision);
  await f.advance();
  assert.equal(f.vms()[0].accountId, backup.id);
  assert.ok(f.notices.some(event => event.phase === 'bad_credentials' && event.accountId === primary.id));
});

test('four accounts fill a shared four-instance target', async t => {
  const f = fixture(t);
  const first = f.cloud.saveAccount({ ...f.account, maxInstances: 1 }, f.account.id);
  const second = f.cloud.saveAccount({ provider: 'linode', name: 'Linode 二', credentials: { token: 'second-fixture' }, maxInstances: 1 });
  const third = f.cloud.saveAccount({ provider: 'digitalocean', name: 'DigitalOcean', credentials: { token: 'third-fixture' }, maxInstances: 1 });
  const fourth = f.cloud.saveAccount({ provider: 'linode', name: 'Linode 三', credentials: { token: 'fourth-fixture' } });
  const profile = f.rule.profiles[0];
  f.cloud.saveRule({ ...f.rule, target: 4, profiles: [
    { ...profile, accountId: first.id },
    { ...profile, accountId: second.id },
    { accountId: third.id, regions: ['sgp1'], spec: { size: 's-1vcpu-1gb', image: 'debian-12-x64', keyName: 'fixture' } },
    { ...profile, accountId: fourth.id }
  ] }, f.rule.id);
  f.enable();
  for (const account of [first, second, third, fourth]) {
    await f.advance(11000); await f.advance(6000); await f.advance();
    const pending = f.vms().find(vm => vm.accountId === account.id);
    assert.equal(pending?.phase, 'verifying');
    f.reports(true); await f.advance();
  }
  await f.advance(11000);
  const [summary] = f.cloud.list('rules', { summary: '1' }).items;
  assert.equal(summary.plan.available, 4);
  assert.equal(summary.target, 4);
  assert.equal(summary.accountCount, 4);
  assert.equal(f.actions.filter(([kind]) => kind === 'create').length, 4);
});

test('the machine-count list reads pool membership and assets without DNS reads until needed', t => {
  const f = fixture(t);
  f.state.ipAssets.push({ id: 'stock', address: '178.128.12.100', health: 'healthy' });
  f.state.ipPools[0].assetIds.push('stock');
  assert.equal(f.cloud.list('rules', { summary: '1' }).items[0].plan.available, 0);
  const reads = [];
  f.deps.readState = keys => {
    reads.push(keys);
    return Object.fromEntries(keys.map(key => [key, f.state[key]]));
  };
  const summary = () => f.cloud.list('rules', { summary: '1' }).items[0].plan;
  assert.equal(summary().available, 0);
  assert.deepEqual(reads, [['ipPools', 'probes', 'ipAssets']]);
  f.cloud.saveRule({ ...f.rule, targetMode: 'inventory' }, f.rule.id);
  reads.length = 0;
  assert.equal(summary().available, 1);
  assert.ok(reads[0].includes('ipAssets') && reads[0].includes('dnsBindings'));
});

test('manually deleted pool assets immediately stop counting in the machine preview and stay removed', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  f.state.ipPools[0].assetIds = [];
  f.state.ipAssets = [];
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  assert.equal(f.cloud.list('rules', { summary: '1' }).items[0].plan.available, 0);
  await f.advance(61000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'held');
  assert.deepEqual(f.state.ipAssets, []);
});

function restoreManualAsset(f, vm, patch = {}) {
  const asset = { id: 'manual', address: vm.lastPooledAddress, enabled: true, health: 'unknown', ...patch };
  f.state.ipAssets = [asset];
  f.state.ipPools[0].assetIds = [asset.id];
  return asset;
}

test('manual re-import of a verified address with a new asset ID does not create a duplicate machine', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  const asset = restoreManualAsset(f, vm);
  f.state.ipPools.push({ id: 'shared', assetIds: [asset.id] });
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
  await f.advance(61000);
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.equal(f.cloud.inspect(vm.id).assetId, asset.id);
  assert.equal(asset.cloudInstanceId, vm.id);
  assert.equal(asset.health, 'healthy');
  assert.deepEqual(f.state.ipPools.map(pool => pool.assetIds), [['manual'], ['manual']]);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
});

test('a held machine resumes checks after manual re-import, respecting explicit holds and repeated removal', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.state.ipAssets = []; f.state.ipPools[0].assetIds = [];
  f.cloud.store.save('rules', { ...f.cloud.store.get('rules', f.rule.id), due: f.deps.now() + 62000 });
  await f.advance(61000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'held');
  const held = f.cloud.store.get('instances', vm.id);
  restoreManualAsset(f, vm);
  await f.advance(11000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  f.reports(true);
  f.state.ipPools[0].assetIds = [];
  await f.advance();
  assert.deepEqual(f.state.ipPools[0].assetIds, []);
  assert.equal(f.cloud.inspect(vm.id).phase, 'held');
  f.cloud.store.save('instances', { ...held, poolRemoved: undefined, message: '地址已从池移除，待人工核对' });
  restoreManualAsset(f, vm);
  await f.advance(31000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.equal(f.cloud.inspect(vm.id).assetId, 'manual');
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  f.cloud.store.save('instances', { ...held, held: true });
  await f.advance(31000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'held');
});

test('confirmed deletion retires manually restored pool assets, including the secondary address', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  const asset = restoreManualAsset(f, vm);
  f.state.ipAssets.push({ id: 'v6', address: vm.addresses[1] });
  f.state.ipPools.push({ id: 'second', assetIds: [asset.id, 'v6'] });
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance(); await f.advance(8000);
  assert.equal(asset.health, 'unhealthy');
  assert.deepEqual(f.state.ipPools[0].assetIds, ['manual']);
  await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.state.ipPools.map(pool => pool.assetIds), [[], []]);
});

test('startup sweeps previously suspended re-imports only for confirmed gone instances and matching addresses', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  f.cloud.store.save('instances', { ...f.cloud.store.get('instances', vm.id), phase: 'deleted' });
  const asset = restoreManualAsset(f, vm, { enabled: false, health: 'unhealthy', cloudSuspendedBy: vm.id });
  f.state.ipAssets.push({ ...asset, id: 'unrelated', address: '192.0.2.88' },
    { ...asset, id: 'other', address: vm.addresses[1], cloudInstanceId: 'other-vm' });
  f.state.ipPools[0].assetIds.push('unrelated', 'other');
  const cloud = createCloudService(f.deps);
  await cloud.tick();
  assert.deepEqual(f.state.ipPools[0].assetIds, ['unrelated', 'other']);
  assert.deepEqual(f.state.ipAssets.map(item => item.id), ['unrelated', 'other']);
});

test('pool re-import checks destination, ownership, disabled state and cloud confirmation before cleanup', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  const asset = restoreManualAsset(f, vm);
  f.state.ipPools.push({ id: 'other', assetIds: [asset.id] });
  f.state.ipPools[0].assetIds = [];
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  f.state.ipPools[0].assetIds = [asset.id];
  asset.cloudInstanceId = 'new-owner';
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  delete asset.cloudInstanceId;
  asset.enabled = false;
  assert.equal(f.cloud.preview(f.rule.id).available, 0);
  asset.enabled = true;
  f.instances.delete(vm.remoteId);
  f.outcomes.set('get:' + vm.remoteId, 'timeout');
  await assert.rejects(f.cloud.syncAccount(f.account.id), { statusCode: 502 });
  assert.deepEqual(f.state.ipAssets, [asset]);
  f.outcomes.delete('get:' + vm.remoteId);
  await f.cloud.syncAccount(f.account.id);
  assert.deepEqual(f.state.ipAssets, []);
  assert.deepEqual(f.state.ipPools.map(pool => pool.assetIds), [[], []]);
});

test('deletion keeps a live reservation until released and does not touch a late re-import', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  f.cloud.enable(f.rule.id, false);
  const asset = restoreManualAsset(f, vm);
  assert.equal(f.cloud.act([vm.id], 'delete')[0].ok, true);
  await f.advance();
  f.state.dnsBindings.push({ id: 'binding', currentValues: [asset.address] });
  f.state.ipAssets.push({ id: 'late', address: vm.addresses[1], enabled: true });
  f.state.ipPools[0].assetIds.push('late');
  await f.advance(8000); await f.advance(15000);
  assert.equal(f.cloud.inspect(vm.id).phase, 'deleted');
  assert.equal(asset.enabled, false);
  assert.deepEqual(f.state.ipPools[0].assetIds, ['manual', 'late']);
  f.state.dnsBindings = [];
  await f.cloud.syncAccount(f.account.id);
  assert.deepEqual(f.state.ipPools[0].assetIds, ['late']);
  assert.deepEqual(f.state.ipAssets.map(item => item.id), ['late']);
});

test('an IPv6 DNS reference does not prevent publication of the verified IPv4', async t => {
  const f = fixture(t);
  f.enable(); await f.beginVerification();
  const [vm] = f.vms();
  f.state.dnsBindings.push({ id: 'v6', currentValues: [vm.addresses.find(address => address.includes(':'))] });
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.deepEqual(f.state.ipAssets.map(asset => asset.address), [vm.addresses[0]]);
});

test('a removed destination pool cannot borrow the default pool probes or publish an IP', async t => {
  const f = fixture(t);
  f.state.ipPools.push({ id: 'regional', name: '区域池', assetIds: [], probeIds: ['p1'] });
  const [profile] = f.rule.profiles;
  f.cloud.saveRule({ ...f.rule, profiles: [{ ...profile, regionPoolOverrides: { [profile.regions[0]]: 'regional' } }] }, f.rule.id);
  f.enable(); await f.beginVerification();
  const [vm] = f.vms();
  f.state.ipPools.pop();
  f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'verifying');
  assert.match(f.cloud.inspect(vm.id).message, /目标备用池已删除/);
  assert.deepEqual(f.cloud.targets('p1'), []);
  assert.deepEqual(f.state.ipAssets, []);
});

test('initialization timeouts keep the VM out of inventory until an explicit retry passes', async t => {
  const f = fixture(t);
  const initialize = f.deps.initialize;
  f.deps.initialize = async () => { throw new Error('自动化任务等待超时（1800 秒）'); };
  f.state.automationTasks.push({ id: 'init' });
  f.cloud.saveRule({ ...f.rule, taskId: 'init' }, f.rule.id);
  f.enable(); await f.beginVerification(); f.reports(true); await f.advance();
  const [vm] = f.vms();
  const held = f.cloud.inspect(vm.id);
  assert.equal(held.phase, 'held');
  assert.match(held.message, /未入池.*等待超时/);
  assert.equal(held.canRetryInitialization, true);
  assert.equal(f.cloud.preview(f.rule.id).pending, 0);
  assert.match(f.cloud.preview(f.rule.id).reason, /初始化待处理/);
  assert.throws(() => f.cloud.manage(vm.id, 'release'), /重试初始化/);
  await f.advance(30000);
  assert.deepEqual(f.actions.map(([kind]) => kind), ['create']);
  f.deps.initialize = initialize;
  f.cloud.manage(vm.id, 'retry-initialization');
  await f.advance(); f.reports(true); await f.advance();
  assert.deepEqual(f.state.ipAssets, []);
  await f.advance(); f.reports(true); await f.advance();
  assert.equal(f.cloud.inspect(vm.id).phase, 'ready');
  assert.equal(f.cloud.preview(f.rule.id).available, 1);
});

test('the monthly estimate blocks creation until the running rule budget is updated', async t => {
  const f = fixture(t);
  const [profile] = f.rule.profiles;
  const before = f.cloud.saveRule({ ...f.rule, monthlyBudget: 4, profiles: [{ ...profile, monthlyPrice: 5 }] }, f.rule.id);
  f.cloud.enable(before.id, true, f.cloud.preview(before.id).revision);
  await f.advance();
  assert.equal(f.actions.length, 0);
  const prior = f.cloud.preview(before.id);
  assert.match(prior.reason, /预算/);
  const updated = f.cloud.saveRule({ ...before, monthlyBudget: 10 }, before.id);
  assert.equal(updated.enabled, true);
  assert.throws(() => f.cloud.enable(updated.id, true, prior.revision), /重新预演/);
  await f.advance();
  assert.equal(f.actions.length, 1);
});

test('Ping settings reach the probe and manual pool IPs do not count as rule machines', async t => {
  const f = fixture(t);
  const rule = f.cloud.saveRule({ ...f.rule, checkType: 'ping', timeout: 4, checkRounds: 2, attemptsPerRound: 5 }, f.rule.id);
  f.state.ipAssets.push({ id: 'manual', address: '192.0.2.123', health: 'healthy', enabled: true });
  f.state.ipPools[0].assetIds.push('manual');
  const plan = f.cloud.preview(rule.id);
  assert.equal(plan.available, 0);
  assert.equal(plan.starts, 1);
  f.cloud.enable(rule.id, true, plan.revision);
  await f.beginVerification();
  const [target] = f.cloud.targets('p1');
  assert.equal(target.checkType, 'ping');
  assert.equal(target.timeout, 4);
  assert.equal(target.checkRounds, 2);
  assert.equal(target.attemptsPerRound, 5);
  assert.ok(target.poolCheckId);
  assert.equal(Object.hasOwn(target, 'port'), false);
  f.cloud.reports('p1', [{
    targetId: target.id, checkMarker: target.checkNowAt, ok: false, attempts: 10, rounds: 2,
    attemptsPerRound: 5, roundsCompleted: 2, resolvedAddresses: [target.address],
    error: 'ping command error (exit 2)'
  }]);
  assert.equal(f.cloud.targets('p1').length, 1);
  f.reports(true);
  await f.advance();
  assert.equal(f.cloud.preview(rule.id).available, 1);
});

test('cloud account validation rejects bundled credentials and duplicate tokens', async t => {
  const f = fixture(t);
  assert.throws(() => f.cloud.saveAccount({ provider: 'linode', name: '重复', credentials: { token: 'fake-token' } }), /已绑定/);
  assert.throws(() => f.cloud.saveAccount({ provider: 'linode', name: '错误', credentials: { token: 'account---password---token' } }), /只填 Token/);
  const count = f.cloud.choices().accounts.length;
  await f.cloud.discoverAccount({ provider: 'linode', credentials: { token: 'only-test' } });
  assert.equal(f.cloud.choices().accounts.length, count);
  assert.equal(f.cloud.accountToken(f.account.id), 'fake-token');
  assert.equal(Object.hasOwn(f.cloud.list('accounts', {}).items[0], 'token'), false);
});

test('Linode verification distinguishes rejected tokens, permissions and connectivity without opening an instance', async t => {
  const f = fixture(t);
  let upstream = 200;
  const cloud = createCloudService({ ...f.deps,
    factory: (provider, credentials, region, _fetch, connect, dispatch) => createCloudProvider(provider, credentials, region, async (url, request) => {
      assert.equal(new URL(url).pathname, '/v4/linode/instances');
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.Authorization, 'Bearer fixture-verification');
      if (upstream === 0) throw new Error('test network failure');
      return Response.json(upstream === 200 ? { data: [] } : { errors: [{ reason: 'fixture-upstream-error' }] }, { status: upstream });
    }, connect, dispatch)
  });
  const input = { provider: 'linode', credentials: { token: 'fixture-verification' } };
  assert.deepEqual(await cloud.discoverAccount(input), { ok: true });
  for (const [status, message] of [[401, /凭证无效或已过期/], [403, /检查 Token 的 Linodes 权限和账号角色/], [0, /检查服务器网络/]]) {
    upstream = status;
    await assert.rejects(() => cloud.discoverAccount(input), { statusCode: 424, message });
  }
});

test('unsaved DigitalOcean, AWS, Azure and GCP accounts verify against their read-only endpoints', async t => {
  const f = fixture(t);
  const subscriptionId = '00000000-0000-4000-8000-000000000001';
  const tenantId = '00000000-0000-4000-8000-000000000002';
  const clientId = '00000000-0000-4000-8000-000000000003';
  const calls = [];
  let restrictedAzure = false;
  const cloud = createCloudService({ ...f.deps,
    factory: (provider, credentials, region, _fetch, connect, dispatch) => createCloudProvider(provider, credentials, region, async (url, request) => {
      const { hostname, pathname, searchParams } = new URL(url);
      calls.push([hostname, pathname, request.method]);
      if (['login.microsoftonline.com', 'oauth2.googleapis.com'].includes(hostname)) {
        assert.equal(request.method, 'POST');
        return Response.json({ access_token: 'fixture-oauth' });
      }
      assert.equal(request.method, 'GET');
      if (hostname === 'api.digitalocean.com') {
        assert.equal(pathname, '/v2/droplets');
        assert.equal(searchParams.get('per_page'), '1');
        assert.equal(request.headers.Authorization, 'Bearer do-fixture');
        return Response.json({ droplets: [] });
      }
      assert.equal(request.headers.Authorization, 'Bearer fixture-oauth');
      if (hostname === 'compute.googleapis.com') {
        assert.equal(pathname, '/compute/v1/projects/fixture-project/zones');
        return Response.json({ kind: 'compute#zoneList' });
      }
      assert.equal(hostname, 'management.azure.com');
      if (pathname === '/subscriptions') return restrictedAzure ? Response.json({}, { status: 403 }) : Response.json({ value: [{ subscriptionId, state: 'Enabled', displayName: 'Fixture' }] });
      if (pathname === `/subscriptions/${subscriptionId}/resourcegroups`) return restrictedAzure ? Response.json({}, { status: 403 }) : Response.json({ value: [{ name: 'fixture-rg' }] });
      assert.equal(pathname, `/subscriptions/${subscriptionId}/resourceGroups/fixture-rg`);
      return Response.json({ name: 'fixture-rg' });
    }, connect, dispatch)
  });
  const ec2 = t.mock.method(EC2Client.prototype, 'send', async function (command) {
    assert.equal(command.constructor.name, 'DescribeRegionsCommand');
    assert.equal(await this.config.region(), 'us-east-1');
    return { Regions: [{ RegionName: 'us-east-1' }] };
  });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const azure = { provider: 'azure', credentials: { tenantId, clientId, clientSecret: 'azure-fixture' } };
  assert.deepEqual(await cloud.discoverAccount({ provider: 'digitalocean', credentials: { token: 'do-fixture' } }), { ok: true });
  assert.deepEqual(await cloud.discoverAccount({ provider: 'aws', credentials: { accessKeyId: 'AKIAFIXTURE', secretAccessKey: 'fixture' } }), { regions: [{ id: 'us-east-1', label: 'us-east-1' }] });
  assert.equal(ec2.mock.callCount(), 1);
  const directory = await cloud.discoverAccount(azure);
  assert.equal(directory.selectedSubscription, subscriptionId);
  assert.deepEqual(directory.resourceGroups, [{ id: 'fixture-rg', label: 'fixture-rg' }]);
  restrictedAzure = true;
  const scoped = { ...azure, credentials: { ...azure.credentials, subscriptionId, resourceGroup: 'fixture-rg' } };
  const restricted = await cloud.discoverAccount(scoped);
  assert.deepEqual(restricted.resourceGroups, directory.resourceGroups);
  assert.equal(restricted.selectedResourceGroup, 'fixture-rg');
  const saved = cloud.saveAccount({ ...scoped, name: 'Azure' });
  assert.throws(() => cloud.saveAccount({ ...saved, credentials: { subscriptionId: clientId, resourceGroup: '' } }, saved.id), /资源组/);
  assert.deepEqual(await cloud.discoverAccount({ provider: 'gcp', credentials: { serviceAccount: { project_id: 'fixture-project', client_email: 'user@example.invalid', private_key: privateKey } } }), { ok: true });
  assert.equal(calls.filter(([, path]) => path.endsWith('/resourceGroups/fixture-rg')).length, 1);
});

test('rule defaults depend on the primary provider and an empty daily cap allows more creations', t => {
  const f = fixture(t);
  const config = { ...f.rule, target: undefined, dailyLimit: undefined };
  const linode = f.cloud.saveRule(config);
  assert.equal(linode.target, 4);
  assert.equal(linode.dailyLimit, null);
  const digitalOcean = f.cloud.saveAccount({ provider: 'digitalocean', name: 'DO', credentials: { token: 'fixture-do' } });
  const other = { ...config, profiles: [{ ...config.profiles[0], accountId: digitalOcean.id }] };
  assert.throws(() => f.cloud.saveRule(other), /请填写要保持的备用机台数/);
  assert.equal(f.cloud.saveRule({ ...other, target: '3' }).target, 3);
  const limited = f.cloud.saveRule({ ...linode, dailyLimit: '2' }, linode.id);
  for (let n = 0; n < 7; n++) f.cloud.store.save('events', { id: 'creation-' + n, ruleId: linode.id, phase: 'creating', created: f.deps.now() });
  assert.equal(f.cloud.preview(linode.id).starts, 0);
  assert.match(f.cloud.preview(linode.id).reason, /每日创建上限/);
  assert.equal(f.cloud.saveRule({ ...limited, dailyLimit: '' }, limited.id).dailyLimit, null);
  assert.equal(f.cloud.preview(linode.id).attempts, 7);
  assert.equal(f.cloud.preview(linode.id).starts, 1);
});

test('cloud history expires after seven days and keeps notifications awaiting delivery', async t => {
  const f = fixture(t);
  const day = 24 * 60 * 60 * 1000;
  const now = f.deps.now();
  f.cloud.store.save('events', { id: 'expired', phase: 'success', created: now - 7 * day - 1 });
  f.cloud.store.save('events', { id: 'recent', phase: 'success', created: now - 7 * day + 1 });
  f.cloud.store.save('events', { id: 'pending', phase: 'error', created: now - 8 * day, due: now + day, notification: 'pending', botIds: ['bot'] });

  await f.advance();
  assert.equal(f.cloud.store.get('events', 'expired'), undefined);
  assert.ok(f.cloud.store.get('events', 'recent'));
  assert.equal(f.cloud.store.get('events', 'pending').notification, 'pending');
  await f.advance(60 * 60 * 1000);
  assert.equal(f.cloud.store.get('events', 'recent'), undefined);
});

test('clearing matching cloud history spans all pages and preserves the daily creation limit', t => {
  const f = fixture(t);
  const rule = f.cloud.saveRule({ ...f.rule, dailyLimit: 1 }, f.rule.id);
  const created = f.deps.now();
  const originalIds = f.cloud.list('events', {}).items.map(item => item.id);
  for (let index = 0; index < 41; index++) {
    f.cloud.store.save('events', { id: 'matching-' + index, provider: 'linode', phase: 'success', created, message: 'sync Linode' });
  }
  f.cloud.store.save('events', { id: 'creation-today', ruleId: rule.id, provider: 'linode', phase: 'creating', created, message: 'sync creation' });
  f.cloud.store.save('events', { id: 'other-provider', provider: 'aws', phase: 'success', created, message: 'sync AWS' });
  f.cloud.store.save('events', { id: 'other-message', provider: 'linode', phase: 'success', created, message: 'probe passed' });
  assert.equal(f.cloud.list('events', { provider: 'linode', search: 'sync' }).pages, 2);
  assert.deepEqual(f.cloud.clearEvents({ provider: 'linode', search: '  SYNC ' }), { removed: 42 });
  assert.deepEqual(f.cloud.list('events', {}).items.map(item => item.id).sort(), [...originalIds, 'other-message', 'other-provider'].sort());
  assert.match(f.cloud.preview(rule.id).reason, /每日创建上限/);
  assert.deepEqual(f.cloud.clearEvents({ provider: 'linode', search: 'sync' }), { removed: 0 });
  assert.throws(() => f.cloud.clearEvents({ provider: 123 }), /筛选条件/);
  assert.deepEqual(f.cloud.clearEvents({}), { removed: originalIds.length + 2 });
  assert.equal(f.cloud.list('events', {}).total, 0);
});

test('clearing history during delivery keeps Telegram notification and its cleared state', async t => {
  const f = fixture(t);
  const sending = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const cloud = createCloudService({ ...f.deps, notify: () => { sending.resolve(); return sent.promise; } });
  const time = f.deps.now();
  const originalTotal = cloud.list('events', {}).total;
  cloud.store.save('events', { id: 'sending', phase: 'error', created: time, due: time, notification: 'pending', botIds: ['bot'] });
  const tick = cloud.tick();
  try {
    await sending.promise;
    assert.deepEqual(cloud.clearEvents({}), { removed: originalTotal + 1 });
    assert.equal(cloud.list('events', {}).total, 0);
    assert.equal(cloud.store.get('events', 'sending').notification, 'pending');
  } finally {
    sent.resolve();
    await tick;
  }
  assert.equal(cloud.store.get('events', 'sending').notification, 'success');
  assert.equal(cloud.list('events', {}).total, 0);
  f.moveClock(86400001);
  await cloud.tick();
  assert.equal(cloud.store.get('events', 'sending'), undefined);
});

test('a rule preserves the preferred region and all selected backup regions beyond the former limit', t => {
  const f = fixture(t);
  const regions = ['sg-sin-2', ...Array.from({ length: 20 }, (_, index) => 'fixture-region-' + index)];
  const backup = f.cloud.saveAccount({ provider: 'linode', name: '备用账号', credentials: { token: 'backup-token' } });
  const rule = f.cloud.saveRule({ ...f.rule, profiles: [
    { ...f.rule.profiles[0], regions, allPrimaryRegions: true },
    { ...f.rule.profiles[0], accountId: backup.id, role: 'backup', regions: ['jp-tyo-3', 'us-ord'], primaryRegionCount: 1 }
  ] }, f.rule.id);
  assert.deepEqual(rule.profiles[0].regions, regions);
  assert.deepEqual(f.cloud.preview(rule.id).routes.map(route => route.region), [...regions, 'jp-tyo-3', 'us-ord']);
  const summary = f.cloud.list('rules', { summary: '1' }).items[0];
  assert.equal(summary.regions, '全部首选 · 21 个 / jp-tyo-3 +1');
  assert.deepEqual(summary.regionSummary, [
    { accountName: 'Linode 测试', primary: '全部首选 21', backup: '备用 0 个' },
    { accountName: '备用账号', primary: '首选 1 个', backup: '备用 1 个' }
  ]);
});

test('cloud account proxies are isolated, follow proxy edits, and never fall back to a direct connection', async t => {
  const f = fixture(t);
  const connections = [];
  const proxies = new Map([
    ['proxy-a', { id: 'proxy-a', name: 'A', type: 'http', updatedAt: 'a1', passwordEnc: 'fixture-secret' }],
    ['proxy-b', { id: 'proxy-b', name: 'B', type: 'socks5', updatedAt: 'b1' }]
  ]);
  f.state.proxies = [...proxies.values()];
  const cloud = createCloudService({ ...f.deps, getProxy: id => proxies.get(id),
    connectProxy: async proxy => connections.push(proxy.updatedAt),
    factory: (_provider, _credentials, _region, _fetch, connect) => ({
      test: async () => { if (connect) await connect('api.linode.com', 443); else connections.push('direct'); },
      catalogs: async () => {
        if (connect) await connect('api.linode.com', 443);
        return { regions: [] };
      }
    })
  });
  assert.throws(() => cloud.saveAccount({ ...f.account, proxyId: 'unknown' }, f.account.id), /代理不存在/);
  const a = cloud.saveAccount({ ...f.account, proxyId: 'proxy-a' }, f.account.id);
  const b = cloud.saveAccount({ provider: 'linode', name: 'B', credentials: { token: 'fixture-b' }, proxyId: 'proxy-b' });
  const direct = cloud.saveAccount({ provider: 'linode', name: '直连', credentials: { token: 'fixture-direct' } });
  assert.equal(direct.proxyId, '');
  await cloud.testAccount(a.id);
  await cloud.testAccount(b.id);
  await cloud.testAccount(direct.id);
  await cloud.discoverAccount({ id: a.id, proxyId: 'proxy-b' });
  await cloud.catalog(a.id, {});
  proxies.set('proxy-a', { ...proxies.get('proxy-a'), updatedAt: 'a2' });
  await cloud.catalog(a.id, {});
  assert.deepEqual(connections, ['a1', 'b1', 'direct', 'b1', 'a1', 'a2']);
  assert.ok(!JSON.stringify(cloud.choices()).includes('fixture-secret'));
  proxies.delete('proxy-a');
  assert.equal((await cloud.testAccount(a.id)).phase, 'proxy_error');
  await assert.rejects(() => cloud.catalog(a.id, {}), /代理已删除/);
  assert.equal(connections.length, 6);
  cloud.saveAccount({ ...a, proxyId: '' }, a.id);
  assert.equal((await cloud.testAccount(a.id)).phase, 'online');
  assert.equal(connections.at(-1), 'direct');
});

test('key-only providers can create without a user-supplied SSH key', async t => {
  const f = fixture(t);
  const account = f.cloud.saveAccount({ provider: 'digitalocean', name: 'DO 自动凭证', credentials: { token: 'fixture-do' } });
  const [queued] = f.cloud.queueManual({ accountId: account.id, region: 'sgp1', spec: { size: 's-1vcpu-1gb', image: 'debian-12-x64' } });
  assert.equal(queued.privateKeyAvailable, false);
  await f.advance();
  const item = f.cloud.inspect(queued.id);
  assert.equal(item.privateKeyAvailable, true);
  assert.ok(!JSON.stringify(item).includes('privateKeyEnc'));
  assert.match(f.cloud.privateKey(queued.id), /BEGIN RSA PRIVATE KEY/);
});
