import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { EC2Client } from '@aws-sdk/client-ec2';
import { CloudError, cloudRequest, createCloudProvider } from '../server/cloud/providers.js';
import { createProxySocket } from '../server/proxy-socket.js';

const response = (value, status = 200) => new Response(value === undefined ? null : JSON.stringify(value), { status });
const fixtureKey = 'ssh-ed25519 AAAA fixture';

test('cloud transport gives a retry its own deadline and submits a write once', async t => {
  const url = 'https://api.linode.com/v4/linode/instances/10';
  const reset = () => new TypeError('fetch failed', { cause: Object.assign(new Error('fixture'), { code: 'ECONNRESET' }) });
  const deadlines = [];
  const controllers = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  const read = await cloudRequest(url, { fetchImpl: async (_url, options) => {
    if (controllers.length === 1) {
      controllers[0].abort(new DOMException('fixture timeout', 'TimeoutError'));
      options.signal.throwIfAborted();
    }
    assert.equal(options.signal.aborted, false);
    return response({ id: 10 });
  } });
  assert.deepEqual(read, { id: 10 });
  assert.deepEqual(deadlines, [60000, 60000]);
  let writes = 0;
  await assert.rejects(cloudRequest(url, { method: 'DELETE', fetchImpl: async () => {
    writes++;
    throw reset();
  } }), { kind: 'uncertain', transportFailure: true, message: '云 API 连接中断（ECONNRESET）' });
  assert.equal(writes, 1);
  assert.deepEqual(deadlines, [60000, 60000, 60000]);
});

test('cloud transport reports safe DNS and TLS details without retrying permanent failures', async () => {
  for (const [code, message] of [['ENOTFOUND', '云 API 域名解析失败'], ['CERT_HAS_EXPIRED', '云 API TLS 连接失败']]) {
    let calls = 0;
    await assert.rejects(cloudRequest('https://api.linode.com/v4/regions', { fetchImpl: async () => {
      calls++;
      throw new TypeError('fixture', { cause: Object.assign(new Error('private diagnostic'), { code }) });
    } }), { kind: 'uncertain', transportFailure: true, message: message + '（' + code + '）' });
    assert.equal(calls, 1);
  }
});

test('cloud reads retry a temporary 503 but leave server-directed cooldowns to the scheduler', async () => {
  const url = 'https://api.linode.com/v4/regions';
  let calls = 0;
  const result = await cloudRequest(url, { fetchImpl: async () => ++calls === 1 ? response({}, 503) : response({ data: [] }) });
  assert.deepEqual(result, { data: [] });
  assert.equal(calls, 2);
  for (const status of [429, 503]) {
    calls = 0;
    await assert.rejects(cloudRequest(url, { fetchImpl: async () => {
      calls++;
      return new Response('{}', { status, headers: { 'Retry-After': '60' } });
    } }), { status, retryAfterMs: 60000 });
    assert.equal(calls, 1);
  }
});

test('Azure and GCP refresh a rejected cached token for reads and do not replay a cloud deletion', async t => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  for (const [provider, credentials] of [
    ['azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture', subscriptionId: 'subscription', resourceGroup: 'rg' }],
    ['gcp', { serviceAccount: { project_id: 'fixture-project', client_email: 'fixture@example.invalid', private_key: privateKey } }]
  ]) await t.test(provider, async () => {
    let tokenCalls = 0, deleteCalls = 0;
    const source = createCloudProvider(provider, credentials, '', async (url, request) => {
      if (new URL(url).pathname.endsWith('/token')) {
        tokenCalls++;
        if (tokenCalls === 1) return response({}, 503);
        return response({ access_token: 'fixture-' + tokenCalls });
      }
      if (request.method === 'DELETE') { deleteCalls++; return response({}, 401); }
      if (request.headers.Authorization === 'Bearer fixture-2') return response({}, 401);
      return response(provider === 'gcp' ? { items: [] } : { name: 'rg' });
    });
    await source.test();
    assert.equal(tokenCalls, 3);
    await assert.rejects(() => source.action({ region: 'asia-east1-b', remoteId: 'fixture' }, 'delete'), { status: 401 });
    assert.equal(deleteCalls, 1);
    assert.equal(tokenCalls, 3);
    await source.test();
    assert.equal(tokenCalls, 4);
  });
});

test('all cloud adapters use the selected HTTP CONNECT proxy and surface a rejected tunnel', async t => {
  const previousEndpoint = process.env.AWS_ENDPOINT_URL_EC2;
  process.env.AWS_ENDPOINT_URL_EC2 = 'https://unexpected.example.invalid';
  t.after(() => {
    if (previousEndpoint === undefined) delete process.env.AWS_ENDPOINT_URL_EC2;
    else process.env.AWS_ENDPOINT_URL_EC2 = previousEndpoint;
  });
  const tunnels = [];
  const proxy = http.createServer();
  proxy.on('connect', (request, socket) => {
    tunnels.push({ target: request.url, headers: request.headers });
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const connect = (host, port) => createProxySocket({
    type: 'http', host: '127.0.0.1', port: proxy.address().port, username: 'fixture', password: 'proxy-secret'
  }, host, port);
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  for (const [provider, credentials, authority] of [
    ['linode', { token: 'fixture' }, 'api.linode.com:443'],
    ['digitalocean', { token: 'fixture' }, 'api.digitalocean.com:443'],
    ['aws', { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, 'ec2.us-east-1.amazonaws.com:443'],
    ['azure', { tenantId: 'fixture', clientId: 'fixture', clientSecret: 'fixture' }, 'login.microsoftonline.com:443'],
    ['gcp', { serviceAccount: { project_id: 'fixture-project', client_email: 'test@example.invalid', private_key: privateKey } }, 'oauth2.googleapis.com:443']
  ]) {
    const source = createCloudProvider(provider, credentials, 'us-east-1', undefined, connect);
    try { await assert.rejects(source.test, { kind: 'proxy_error' }); }
    finally { source.dispose(); }
    const tunnel = tunnels.at(-1);
    assert.equal(tunnel.target, authority);
    assert.equal(tunnel.headers.authorization, undefined);
    assert.equal(tunnel.headers['proxy-authorization'], 'Basic ' + Buffer.from('fixture:proxy-secret').toString('base64'));
  }
  assert.equal(tunnels.length, 5);
});

test('SSH proxy tunnels always have a bounded timeout when callers omit one', async t => {
  const proxy = http.createServer();
  proxy.on('connect', (_request, socket) => socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'));
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const opened = createProxySocket({ type:'http', host:'127.0.0.1', port:proxy.address().port }, '192.0.2.1', 22);
  const socket = await opened;
  assert.equal(socket.destroyed, false);
  socket.destroy();
});

test('incomplete cloud inventory fails closed and HTTP throttling retains its classification', async () => {
  for (const [provider, payload] of [
    ['linode', { data: [{ id: 1, region: 'sg-sin-2' }] }],
    ['digitalocean', { unexpected: [] }]
  ]) {
    const adapter = createCloudProvider(provider, { token: 'fixture' }, '', async () => response(payload));
    await assert.rejects(adapter.list, { kind: 'uncertain' });
  }
  const malformed = createCloudProvider('linode', { token: 'fixture' }, '', async () => new Response('<html>retry</html>'));
  await assert.rejects(malformed.list, { kind: 'uncertain' });
  assert.equal(new CloudError(429, 'Rate limit exceeded').kind, 'limited');
  assert.equal(new CloudError(403, 'userRateLimitExceeded').kind, 'limited');
  assert.equal(new CloudError(400, 'RequestLimitExceeded').kind, 'limited');
  assert.equal(new CloudError(403, 'AuthorizationFailed').kind, 'permission');
  const limited = createCloudProvider('linode', {}, '', async () => new Response('{}', {
    status: 429, headers: { 'Retry-After': '120' }
  }));
  await assert.rejects(limited.test, { kind: 'limited', retryAfterMs: 120000 });
  assert.equal(new CloudError(503, 'InstanceNotFound').kind, 'uncertain');
  assert.equal(new CloudError(400, 'InvalidInstanceID.NotFound').kind, 'missing');
  assert.equal(new CloudError(400, 'Client.InvalidInstanceID.NotFound').kind, 'missing');
  assert.equal(new CloudError(400, 'InvalidInstanceID.Malformed').kind, 'invalid');
  assert.equal(new CloudError(503).message, '云 API 返回 HTTP 503');
  assert.equal(new CloudError(408).kind, 'uncertain');
  assert.equal(new CloudError(400, 'Account limit reached').kind, 'quota');
});

test('Linode reconciles a create by exact label and region with a filtered read', async () => {
  const provider = createCloudProvider('linode', { token: 'fixture' }, '', async (url, request) => {
    assert.equal(new URL(url).pathname, '/v4/linode/instances');
    assert.equal(request.method, 'GET');
    assert.deepEqual(JSON.parse(request.headers['X-Filter']), { label: 'nr-original' });
    return response({ pages: 1, data: [
      { id: 1, label: 'nr-original', region: 'sg-sin-2' },
      { id: 2, label: 'nr-original', region: 'jp-tyo-3', status: 'running' },
      { id: 3, label: 'nr-original-2', region: 'jp-tyo-3' }
    ] });
  });
  assert.equal((await provider.findCreated({ name: 'nr-original', region: 'jp-tyo-3' })).remoteId, '2');
});

test('Linode adapter sends region, image and password, follows instance pages and handles lifecycle actions', async () => {
  const calls = [];
  const provider = createCloudProvider('linode', { token: 'fixture' }, '', async (url, request) => {
    calls.push([new URL(url), request]);
    if (request.method === 'POST' && url.endsWith('/instances')) return response({ id: 10, label: 'nr-a', type: 'g6-nanode-1', region: 'sg-sin-2', status: 'provisioning' });
    if (request.method === 'GET' && url.includes('?')) return response({ data: [{ id: url.endsWith('=1') ? 10 : 11, label: 'nr-a', region: 'sg-sin-2', ipv6: '2001:4860::1/128' }], pages: 2 });
    return response({});
  });
  const item = await provider.create({ region: 'sg-sin-2', size: 'g6-nanode-1', image: 'linode/debian12', sshKey: fixtureKey }, 'nr-a', 'fixture-password');
  assert.equal(item.remoteId, '10');
  const body = JSON.parse(calls[0][1].body);
  assert.equal(body.root_pass, 'fixture-password');
  assert.deepEqual(body.authorized_keys, [fixtureKey]);
  assert.equal(Object.hasOwn(body, 'ipv6'), false);
  assert.equal(calls[0][0].origin, 'https://api.linode.com');
  assert.equal(calls[0][1].redirect, 'error');
  assert.deepEqual((await provider.list()).map(item => [item.remoteId, item.addresses[0]]), [['10', '2001:4860::1'], ['11', '2001:4860::1']]);
  await provider.action(item, 'stop');
  assert.equal(calls.at(-1)[0].pathname, '/v4/linode/instances/10/shutdown');
});

test('DO adapter creates IPv6 droplets and omits private addresses from inventory', async () => {
  const calls = [];
  const droplet = { id: 10, name: 'nr-do', size_slug: 's-1vcpu-1gb', status: 'active', region: { slug: 'sgp1' },
    networks: { v4: [{ type: 'private', ip_address: '10.0.0.1' }, { type: 'public', ip_address: '178.128.12.20' }],
      v6: [{ type: 'public', ip_address: '2001:4860::2' }] } };
  const provider = createCloudProvider('digitalocean', { token: 'fixture' }, '', async (url, request) => {
    calls.push([url, request]);
    return response({ droplet });
  });
  const item = await provider.create({ region: 'sgp1', size: 's-1vcpu-1gb', image: 'debian-12-x64', ipv6: true, sshKey: fixtureKey }, 'nr-do');
  assert.deepEqual(item.addresses, ['178.128.12.20', '2001:4860::2']);
  assert.equal(JSON.parse(calls[0][1].body).ipv6, true);
  await provider.create({ region: 'sgp1', size: 's-1vcpu-1gb', image: 'debian-12-x64' }, 'nr-do-v4');
  assert.equal(JSON.parse(calls.at(-1)[1].body).ipv6, false);
  await provider.action(item, 'reboot');
  assert.equal(JSON.parse(calls.at(-1)[1].body).type, 'reboot');
  await provider.action(item, 'delete');
  assert.equal(calls.at(-1)[1].method, 'DELETE');
});

test('DigitalOcean recovery uses a paginated name filter and confirms the region', async () => {
  const provider = createCloudProvider('digitalocean', { token: 'fixture' }, '', async url => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(pathname, '/v2/droplets');
    assert.equal(searchParams.get('name'), 'nr-recover');
    if (searchParams.get('page') === '1') {
      return response({ droplets: [{ id: 1, name: 'nr-recover', region: { slug: 'nyc1' } }],
        links: { pages: { next: '/v2/droplets?page=2' } } });
    }
    return response({ droplets: [{ id: 2, name: 'nr-recover', region: { slug: 'sgp1' } }] });
  });
  assert.equal((await provider.findCreated({ name: 'nr-recover', region: 'sgp1' })).remoteId, '2');
});

test('Azure adapter creates only named resources and uses managed deletion options', async () => {
  const calls = [];
  const credentials = { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture', subscriptionId: 'subscription', resourceGroup: 'rg' };
  const provider = createCloudProvider('azure', credentials, '', async (url, request) => {
    calls.push([new URL(url), request]);
    if (url.startsWith('https://login.microsoftonline.com/')) return response({ access_token: 'azure-access', expires_in: 3600 });
    return response({ name: 'nr-azure', location: 'southeastasia', properties: { provisioningState: 'Succeeded' } });
  });
  const item = await provider.create({ region: 'southeastasia', size: 'Standard_B1s', image: 'Debian:debian-12:12:latest',
    network: '/subscriptions/subscription/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/subnet',
    username: 'testuser', sshKey: fixtureKey }, 'nr-azure', '');
  assert.equal(item.remoteId, 'nr-azure');
  const [oauth, ip, nic, vm] = calls;
  assert.equal(oauth[0].host, 'login.microsoftonline.com');
  assert.match(ip[0].pathname, /publicIPAddresses\/nr-azure-ip4$/);
  assert.match(nic[0].pathname, /networkInterfaces\/nr-azure$/);
  assert.equal(JSON.parse(nic[1].body).properties.ipConfigurations[0].properties.publicIPAddress.properties.deleteOption, 'Delete');
  const body = JSON.parse(vm[1].body);
  assert.equal(body.properties.osProfile.linuxConfiguration.disablePasswordAuthentication, true);
  assert.equal(body.properties.storageProfile.osDisk.deleteOption, 'Delete');
  await provider.action(item, 'stop');
  assert.match(calls.at(-1)[0].pathname, /virtualMachines\/nr-azure\/deallocate$/);
});

test('Azure validates its dual-stack subnet before creating and attaching Standard public IPs', async () => {
  const subnet = '/subscriptions/subscription/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/subnet';
  const writes = [];
  let dualStack = false;
  const provider = createCloudProvider('azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture', subscriptionId: 'subscription', resourceGroup: 'rg' }, '', async (url, request) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return response({ access_token: 'fixture' });
    if (request.method === 'GET' && new URL(url).pathname === subnet) return response({ properties: {
      addressPrefixes: dualStack ? ['10.0.0.0/24', 'fd00::/64'] : ['10.0.0.0/24']
    } });
    if (request.method === 'PUT') writes.push(JSON.parse(request.body));
    return response({ properties: { provisioningState: 'Succeeded' } });
  });
  const spec = { region: 'southeastasia', size: 'Standard_B1s', image: 'Debian:debian-12:12:latest',
    network: subnet, username: 'fixture', sshKey: fixtureKey, ipv6: true };
  await assert.rejects(() => provider.create(spec, 'nr-azure', ''), { kind: 'ipv6_subnet' });
  assert.deepEqual(writes, []);
  dualStack = true;
  await provider.create(spec, 'nr-azure', '');
  assert.deepEqual(writes.slice(0, 2).map(row => [row.sku.name, row.properties.publicIPAddressVersion]), [
    ['Standard', 'IPv4'], ['Standard', 'IPv6']
  ]);
  assert.deepEqual(writes[2].properties.ipConfigurations.map(row => row.properties.privateIPAddressVersion), ['IPv4', 'IPv6']);
});

test('GCP adapter signs OAuth, creates with the operation request ID and waits for delete', async () => {
  const calls = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const provider = createCloudProvider('gcp', { serviceAccount: { project_id: 'demo-project', client_email: 'test@example.invalid', private_key: privateKey } }, '', async (url, request) => {
    calls.push([new URL(url), request]);
    if (url.endsWith('/token')) return response({ access_token: 'test-access' });
    return response({ status: 'DONE' });
  });
  const id = '9b24587c-a856-46af-9aa3-df9fbc654eb1';
  const item = await provider.create({ region: 'asia-east1-b', size: 'e2-micro', image: 'projects/debian-cloud/global/images/family/debian-12',
    username: 'fixture', sshKey: fixtureKey }, 'nr-gcp', '', id);
  assert.equal(calls[0][0].host, 'oauth2.googleapis.com');
  assert.equal(calls[0][1].body.get('assertion').split('.').length, 3);
  assert.equal(calls[1][0].searchParams.get('requestId'), id);
  assert.equal(JSON.parse(calls[1][1].body).disks[0].autoDelete, true);
  await provider.action(item, 'delete');
  assert.equal(calls[2][1].method, 'DELETE');
});

test('GCP resolves an uncertain create in the original zone and reads both public IP families', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const provider = createCloudProvider('gcp', { serviceAccount: {
    project_id: 'demo-project', client_email: 'test@example.invalid', private_key: privateKey
  } }, '', async url => {
    const { pathname } = new URL(url);
    if (pathname === '/token') return response({ access_token: 'fixture' });
    assert.match(pathname, /\/zones\/asia-east1-b\/instances\/nr-test$/);
    return response({ id: '123', name: 'nr-test', zone: 'zones/asia-east1-b', status: 'RUNNING', labels: { nurossh: 'nr-test' },
      networkInterfaces: [{ accessConfigs: [{ natIP: '192.0.2.1', externalIpv6: '2001:4860::16' }],
        ipv6AccessConfigs: [{ externalIpv6: '2001:4860::16' }] }] });
  });
  const instance = await provider.findCreated({ name: 'nr-test', region: 'asia-east1-b' });
  assert.equal(instance.resourceIdentity, '123');
  assert.deepEqual(instance.addresses, ['192.0.2.1', '2001:4860::16']);
});

test('GCP resumes an interrupted IPv4 rotation by restoring the original access config once', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const requests = [];
  const nic = { name: 'nic0', accessConfigs: [{ name: 'custom NAT', networkTier: 'STANDARD', natIP: '192.0.2.1' }] };
  const instance = { id: '123', status: 'RUNNING', networkInterfaces: [nic] };
  const provider = createCloudProvider('gcp', { serviceAccount: {
    project_id: 'demo-project', client_email: 'test@example.invalid', private_key: privateKey
  } }, '', async (url, request) => {
    const target = new URL(url);
    if (target.pathname.endsWith('/token')) return response({ access_token: 'fixture' });
    if (target.pathname.endsWith('/addresses')) return response({ items: [] });
    if (request.method === 'GET') return response(instance);
    requests.push([target.pathname.split('/').at(-1), target.searchParams.get('requestId'), request.body && JSON.parse(request.body)]);
    if (target.pathname.endsWith('/deleteAccessConfig')) {
      nic.accessConfigs = [];
    } else if (requests.length === 2) {
      return response({}, 503);
    } else {
      nic.accessConfigs = [{ natIP: '192.0.2.2' }];
    }
    return response({ status: 'DONE' });
  });
  const vm = { remoteId: 'nr-gcp', resourceIdentity: '123', region: 'asia-east1-b', addresses: ['192.0.2.1'] };
  const requestId = '9b24587c-a856-46af-9aa3-df9fbc654eb1';
  let saved;
  await assert.rejects(() => provider.rotate(vm, details => { saved = details.accessConfig; }, requestId), { status: 503 });
  await provider.restoreRotationAddress(vm, requestId, saved);
  await provider.restoreRotationAddress(vm, requestId, saved);
  assert.deepEqual(requests.map(([action]) => action), ['deleteAccessConfig', 'addAccessConfig', 'addAccessConfig']);
  assert.deepEqual(requests[1], requests[2]);
  assert.deepEqual(requests[1].slice(1), [requestId, { name: 'custom NAT', networkTier: 'STANDARD', type: 'ONE_TO_ONE_NAT' }]);
  instance.id = '124';
  await assert.rejects(() => provider.restoreRotationAddress(vm, requestId, saved), { kind: 'identity_changed' });
  assert.equal(requests.length, 3);
});

test('GCP requires an external dual-stack subnet on the selected VPC before submitting a dual-stack VM', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const writes = [];
  const subnet = { name: 'dual', stackType: 'IPV4_IPV6', ipv6AccessType: 'INTERNAL',
    network: 'https://www.googleapis.com/compute/v1/projects/demo-project/global/networks/default' };
  const provider = createCloudProvider('gcp', { serviceAccount: { project_id: 'demo-project', client_email: 'test@example.invalid', private_key: privateKey } }, '', async (url, request) => {
    if (url.endsWith('/token')) return response({ access_token: 'fixture' });
    if (url.endsWith('/subnetworks')) return response({ items: [subnet] });
    if (request.method === 'POST') writes.push(JSON.parse(request.body));
    return response({ status: 'DONE' });
  });
  const spec = { region: 'asia-east1-b', size: 'e2-micro', image: 'projects/debian-cloud/global/images/family/debian-12',
    username: 'fixture', sshKey: fixtureKey, ipv6: true };
  await assert.rejects(() => provider.create(spec, 'nr-gcp', '', 'request-id'), { kind: 'ipv6_subnet' });
  assert.deepEqual(writes, []);
  subnet.ipv6AccessType = 'EXTERNAL';
  await provider.create(spec, 'nr-gcp', '', 'request-id');
  const [nic] = writes[0].networkInterfaces;
  assert.equal(nic.stackType, 'IPV4_IPV6');
  assert.match(nic.subnetwork, /regions\/asia-east1\/subnetworks\/dual$/);
  assert.deepEqual(nic.ipv6AccessConfigs, [{ name: 'External IPv6', type: 'DIRECT_IPV6', networkTier: 'PREMIUM' }]);
});

test('AWS adapter uses EC2 idempotency tokens and keeps region tied to each instance', async t => {
  const sent = [];
  let ipv6AddressAttribute = 'public';
  let matchedToken = 'request-id';
  t.mock.method(EC2Client.prototype, 'send', async function (command) {
    sent.push([command.constructor.name, await this.config.region(), command.input]);
    if (command.constructor.name === 'DescribeSubnetsCommand') return { Subnets: [{
      CidrBlock: '10.0.0.0/24', Ipv6CidrBlockAssociationSet: [{ Ipv6AddressAttribute: ipv6AddressAttribute, Ipv6CidrBlockState: { State: 'associated' } }]
    }] };
    if (command.constructor.name === 'RunInstancesCommand') return { Instances: [{ InstanceId: 'i-test', State: { Name: 'pending' } }] };
    if (command.constructor.name === 'DescribeInstancesCommand') return { Reservations: [{ Instances: [{
      InstanceId: 'i-test', ClientToken: matchedToken, State: { Name: 'running' }, RootDeviceType: 'ebs', PublicIpAddress: '192.0.2.1',
      NetworkInterfaces: [{ Association: { PublicIp: '192.0.2.1' }, PrivateIpAddresses: [{ Association: { PublicIp: '192.0.2.2' } }],
        Ipv6Addresses: [{ Ipv6Address: '2001:db8::2' }] }]
    }] }] };
    return {};
  });
  const provider = createCloudProvider('aws', { accessKeyId: 'test', secretAccessKey: 'fixture' }, 'us-east-1');
  t.after(() => provider.dispose());
  const instance = await provider.create({ region: 'ap-southeast-1', image: 'ami-1234', size: 't3.micro', keyName: 'fixture',
    network: 'subnet-1', firewall: 'sg-1', ipv6: true }, 'nr-ec2', '', 'request-id');
  assert.equal(instance.remoteId, 'i-test');
  assert.deepEqual(sent[0], ['DescribeSubnetsCommand', 'ap-southeast-1', { SubnetIds: ['subnet-1'] }]);
  assert.equal(sent[1][2].ClientToken, 'request-id');
  assert.equal(sent[1][2].NetworkInterfaces[0].Ipv6AddressCount, 1);
  await provider.action(instance, 'delete');
  assert.deepEqual(sent[2], ['TerminateInstancesCommand', 'ap-southeast-1', { InstanceIds: ['i-test'] }]);
  assert.deepEqual((await provider.get(instance)).addresses, ['192.0.2.1', '192.0.2.2', '2001:db8::2']);
  assert.equal((await provider.findCreated({ id: 'request-id', region: instance.region })).remoteId, 'i-test');
  assert.deepEqual(sent.at(-1)[2].Filters, [{ Name: 'client-token', Values: ['request-id'] }]);
  matchedToken = 'unrelated-id';
  await assert.rejects(provider.findCreated({ id: 'request-id', region: instance.region }), /响应格式异常/);
  await assert.rejects(() => provider.rotate({ ...instance, addresses: ['192.0.2.1'] }, () => {
    throw new CloudError(400, 'operation_address_busy');
  }), { kind: 'address_busy' });
  assert.equal(sent.at(-1)[0], 'DescribeAddressesCommand');
  assert.ok(!sent.some(([command]) => command === 'StopInstancesCommand'));
  const spec = { region: 'ap-southeast-1', image: 'ami-1234', size: 't3.micro', network: 'subnet-1' };
  await provider.create(spec, 'nr-ec2-default', '', 'default-id');
  assert.equal(Object.hasOwn(sent.at(-1)[2].NetworkInterfaces[0], 'Ipv6AddressCount'), false);
  ipv6AddressAttribute = 'private';
  await assert.rejects(() => provider.create({ ...spec, ipv6: true }, 'nr-ec2-private', '', 'private-id'), { kind: 'ipv6_subnet' });
  assert.equal(sent.at(-1)[0], 'DescribeSubnetsCommand');
});

test('EC2 retries transport failures for Describe but sends a mutation only once', async t => {
  const sent = [];
  t.mock.method(EC2Client.prototype, 'send', async function (command) {
    const name = command.constructor.name;
    sent.push(name);
    if (name === 'DescribeRegionsCommand' && sent.length === 2) return { Regions: [] };
    throw Object.assign(new Error('fixture'), { code: 'ECONNRESET' });
  });
  const provider = createCloudProvider('aws', { accessKeyId: 'fixture', secretAccessKey: 'fixture' }, 'us-east-1');
  t.after(() => provider.dispose());
  await provider.test();
  await assert.rejects(() => provider.action({ remoteId: 'i-test' }, 'delete'), { kind: 'uncertain', transportFailure: true });
  assert.deepEqual(sent, ['DescribeRegionsCommand', 'DescribeRegionsCommand', 'TerminateInstancesCommand']);
});

test('Azure resource group VM sync uses instanceView and treats attached-resource misses as uncertain', async () => {
  const base = '/subscriptions/subscription/resourceGroups/rg/providers/';
  const nicId = base + 'Microsoft.Network/networkInterfaces/nr-test';
  const ipId = base + 'Microsoft.Network/publicIPAddresses/nr-test-ip4';
  const vm = { name: 'nr-test', location: 'southeastasia', properties: {
    provisioningState: 'Succeeded', networkProfile: { networkInterfaces: [{ id: nicId }] }
  } };
  const nic = { id: nicId, properties: { ipConfigurations: [{ properties: { publicIPAddress: { id: ipId } } }] } };
  let attachedReadable = true;
  let power = 'deallocated';
  const provider = createCloudProvider('azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture',
    subscriptionId: 'subscription', resourceGroup: 'rg' }, '', async url => {
    const { host, pathname, searchParams } = new URL(url);
    if (host === 'login.microsoftonline.com') return response({ access_token: 'fixture' });
    if (pathname.endsWith('/virtualMachines')) {
      assert.equal(searchParams.has('statusOnly'), false);
      return response({ value: [vm] });
    }
    if (pathname.endsWith('/networkInterfaces')) return response({ value: [nic] });
    const ip = { id: ipId, properties: { ipAddress: '178.128.12.20' } };
    if (pathname.endsWith('/publicIPAddresses')) return response({ value: [ip] });
    if (pathname.endsWith('/instanceView')) return response({ statuses: [{ code: 'PowerState/' + power }] });
    if (pathname.endsWith('/virtualMachines/nr-test')) return response(vm);
    if (pathname === nicId) return attachedReadable ? response(nic) : response({ error: { code: 'ResourceNotFound' } }, 404);
    if (pathname === ipId) return response(ip);
    assert.fail('Unhandled Azure path ' + pathname);
  });
  const [instance] = await provider.list();
  assert.equal(instance.status, 'stopped');
  assert.deepEqual(instance.addresses, ['178.128.12.20']);
  assert.equal((await provider.get(instance)).status, 'stopped');
  power = 'running';
  vm.properties.provisioningState = 'Creating';
  assert.equal((await provider.get(instance)).status, 'provisioning');
  vm.properties.provisioningState = 'Succeeded';
  assert.equal((await provider.get(instance)).status, 'running');
  attachedReadable = false;
  await assert.rejects(() => provider.get(instance), { kind: 'uncertain' });
});

test('Azure recovery reads the named VM and uses its expanded power state', async () => {
  let owner = 'nr-test';
  const provider = createCloudProvider('azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture',
    subscriptionId: 'subscription', resourceGroup: 'rg' }, '', async url => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === 'login.microsoftonline.com') return response({ access_token: 'fixture' });
    assert.match(pathname, /\/virtualMachines\/nr-test$/);
    assert.equal(searchParams.get('$expand'), 'instanceView');
    return response({ name: 'nr-test', location: 'southeastasia', tags: { nurossh: owner },
      properties: { provisioningState: 'Succeeded', instanceView: { statuses: [{ code: 'PowerState/running' }] } } });
  });
  assert.equal((await provider.findCreated({ name: 'nr-test' })).status, 'running');
  owner = 'unrelated';
  await assert.rejects(() => provider.findCreated({ name: 'nr-test' }), { kind: 'identity_changed' });
});

test('Azure records its long-running create URL on the management origin', async () => {
  const provider = createCloudProvider('azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture',
    subscriptionId: 'subscription', resourceGroup: 'rg' }, '', async (url, request) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return response({ access_token: 'fixture' });
    if (request.method === 'PUT' && new URL(url).pathname.includes('/virtualMachines/')) {
      return new Response(null, { status: 202, headers: { 'Azure-AsyncOperation': 'https://management.azure.com/operation/fixture?api-version=2024-07-01' } });
    }
    if (url.includes('/operation/fixture')) return response({ status: 'Failed', error: { code: 'SkuNotAvailable' } });
    return response({ properties: { provisioningState: 'Succeeded' } });
  });
  const vm = await provider.create({ region: 'southeastasia', size: 'Standard_B1s', image: 'Debian:debian-12:12:latest',
    network: '/subscriptions/subscription/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/subnet',
    username: 'fixture', sshKey: fixtureKey }, 'nr-azure', '');
  assert.equal(vm.cloudOperation, '/operation/fixture?api-version=2024-07-01');
  await assert.rejects(() => provider.creationStatus(vm), { kind: 'capacity' });
  await assert.rejects(() => provider.creationStatus({ cloudOperation: 'https://untrusted.example/' }), { kind: 'uncertain' });
});

test('Azure follows Location-only create operations until HTTP 202 changes to completion', async () => {
  let pending = true;
  const provider = createCloudProvider('azure', { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture', subscriptionId: 'subscription', resourceGroup: 'rg' }, '', async (url, request) => {
    if (url.startsWith('https://login.microsoftonline.com/')) return response({ access_token: 'fixture' });
    if (url.includes('/operation/fixture')) return pending ? response(undefined, 202) : response(undefined, 204);
    if (request.method === 'PUT' && url.includes('/virtualMachines/')) return new Response(null, {
      status: 202, headers: { Location: 'https://management.azure.com/operation/fixture' }
    });
    return response({ properties: { provisioningState: 'Succeeded' } });
  });
  const vm = await provider.create({ region: 'southeastasia', size: 'Standard_B1s', image: 'Debian:debian-12:12:latest',
    network: '/subscriptions/subscription/resourceGroups/rg/providers/Microsoft.Network/virtualNetworks/vnet/subnets/subnet',
    username: 'fixture', sshKey: fixtureKey }, 'nr-azure', '');
  assert.equal(vm.cloudOperation, '/operation/fixture');
  assert.equal(await provider.creationStatus(vm), false);
  pending = false;
  assert.equal(await provider.creationStatus(vm), true);
});

test('GCP exposes asynchronous insert errors and rejects a partial inventory', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const provider = createCloudProvider('gcp', { serviceAccount: { project_id: 'demo-project', client_email: 'test@example.invalid', private_key: privateKey } }, '', async (url, request) => {
    if (url.endsWith('/token')) return response({ access_token: 'test-access' });
    if (request.method === 'POST') return response({ name: 'op-create-id', status: 'RUNNING' });
    if (url.includes('/operations/')) return response({ status: 'DONE', error: { errors: [{ code: 'ZONE_RESOURCE_POOL_EXHAUSTED' }] } });
    if (url.includes('/aggregated/instances')) return response({ items: { 'zones/asia-east1-b': { warning: { code: 'ZONE_RESOURCE_POOL_EXHAUSTED' } } } });
    assert.fail('Unexpected GCP endpoint');
  });
  const vm = await provider.create({ region: 'asia-east1-b', size: 'e2-micro', image: 'projects/debian-cloud/global/images/family/debian-12',
    username: 'fixture', sshKey: fixtureKey }, 'nr-gcp', '', 'request-id');
  assert.equal(vm.cloudOperation, 'op-create-id');
  await assert.rejects(() => provider.creationStatus(vm), { kind: 'capacity' });
  await assert.rejects(() => provider.list(), { kind: 'uncertain' });
});

test('Linode selector respects region capacity, regional pricing and image availability', async () => {
  const provider = createCloudProvider('linode', { token: 'fixture' }, '', async (url, request) => {
    const path = new URL(url).pathname;
    if (path === '/v4/regions/availability') {
      assert.deepEqual(JSON.parse(request.headers['X-Filter']), { plan: 'g6-nanode-1' });
      return response({ data: [{ region: 'sg-sin-2', plan: 'g6-nanode-1', available: true }, { region: 'jp-tyo-3', plan: 'g6-nanode-1', available: false }], pages: 1 });
    }
    if (path.endsWith('/availability')) return response([{ plan: 'g6-nanode-1', available: true }, { plan: 'g6-standard-1', available: false }]);
    if (path.endsWith('/images')) assert.deepEqual(JSON.parse(request.headers['X-Filter']), { is_public: true });
    const data = path.endsWith('/regions') ? [{ id: 'sg-sin-2', label: 'Singapore 2' }, { id: 'jp-tyo-3', label: 'Tokyo' }, { id: 'us-east', label: 'Newark' }]
      : path.endsWith('/types') ? [{ id: 'g6-nanode-1', label: 'Nanode', price: { monthly: 5 }, region_prices: [{ id: 'sg-sin-2', monthly: 6, hourly: 0.009 }] }, { id: 'g6-standard-1', label: 'Standard' }]
      : [{ id: 'linode/debian12', label: 'Debian 12', is_public: true, status: 'available' },
        { id: 'linode/old', is_public: true, deprecated: true },
        { id: 'linode/regional', is_public: true, regions: [{ region: 'us-east', status: 'available' }] },
        { id: 'private/22', label: 'nr-fixture – Debian 12 Disk', is_public: false, type: 'automatic', status: 'available',
          regions: [{ region: 'sg-sin-2', status: 'available' }] },
        { id: 'private/23', label: 'Custom image', is_public: false, type: 'manual', status: 'available' }];
    return response({ data, pages: 1 });
  });
  const catalog = await provider.catalogs('sg-sin-2');
  assert.deepEqual(catalog.sizes.map(item => item.id), ['g6-nanode-1']);
  assert.deepEqual(catalog.sizes[0].price, { monthly: 6, hourly: 0.009 });
  assert.deepEqual(catalog.images.map(item => item.id), ['linode/debian12']);
  const { regions } = await provider.catalogs('', { instanceType: 'g6-nanode-1' });
  assert.deepEqual(regions.map(item => [item.id, item.disabled === true]), [['sg-sin-2', false], ['jp-tyo-3', true], ['us-east', false]]);
  assert.equal(regions[2].detail, '当前机型库存待核实');
});
