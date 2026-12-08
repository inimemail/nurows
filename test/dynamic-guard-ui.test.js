import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { transformSync } from 'esbuild';
import * as listOrder from '../shared/orchestration-order.js';
import * as workspaceSearch from '../shared/workspace-search.js';

// Exercise the actual component handlers with deterministic hooks and deferred
// HTTP responses. No server, production data, DOM, or user command is started.
const compiled = transformSync(fs.readFileSync(new URL('../src/DynamicGuardWorkspace.jsx', import.meta.url), 'utf8'), {
  loader: 'jsx', format: 'cjs', jsx: 'automatic'
}).code;
const fixture = () => ({ guards: [{ id: 'one', name: '测试 VPS', domain: 'test.example.com', recordType: 'A', currentIp: '192.0.2.1', enabled: true,
  commandConfigured: true, probeIds: ['p1'], botIds: [], status: 'waiting_ip', message: '等待新 IP', flow: { id: 'run', deadlineAt: Date.now() + 60000 },
  todayCount: 1, maxDaily: 5, checkType: 'ping', port: 443, interval: 30, checkRounds: 3, attemptsPerRound: 3, timeout: 5,
  waitTimeout: 120, queryInterval: 5, commandTimeout: 90, cooldown: 0 }],
  probes: [{ id: 'p1', name: '测试探针', enabled: true, status: 'online', lastSeenAt: new Date().toISOString() }], bots: [] });
function harness(api, data = fixture(), initialSearch = '', initialState = undefined, cache = undefined) {
  const slots = [], effects = [];
  let cursor = 0, tree, poll, search = initialSearch;
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = index === 0 ? (initialState ? null : data) : typeof initial === 'function' ? initial() : initial;
      return [slots[index], (next) => { slots[index] = typeof next === 'function' ? next(slots[index]) : next; }];
    },
    useRef(initial) { const index = cursor++; slots[index] ||= { current: initial }; return slots[index]; },
    useMemo(fn) { return fn(); },
    useEffect(callback) { effects.push(callback); }
  };
  const jsx = (type, props) => ({ type, props });
  const module = { exports: {} };
  vm.runInNewContext(compiled, { module, exports: module.exports, Date, AbortSignal, structuredClone, setInterval, clearInterval,
    require(name) {
      if (name.endsWith('orchestration-order.js')) return listOrder;
      if (name === 'react') return hooks;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
      if (name.endsWith('polling.js')) return { startPolling(callback) { poll = callback; return () => {}; } };
      if (name.endsWith('workspace-search.js')) return workspaceSearch;
      if (name.endsWith('GuardSortableList.jsx')) return { default: 'guard-sort', __esModule: true };
      if (name.endsWith('.css')) return {};
      if (name.endsWith('HistoryRecords.jsx')) return () => null;
      throw Error(`Unexpected import ${name}`);
    } });
  const render = () => { cursor = 0; effects.length = 0; tree = module.exports.default({ api, toast() {}, Dialog: 'dialog', onOpenHistory() {}, search, initialState, cache }); return tree; };
  render();
  function nodes(value = tree) {
    if (Array.isArray(value)) return value.flatMap((item) => nodes(item));
    if (!value || typeof value !== 'object') return [];
    const children = value.type === 'guard-sort' ? value.props.items.map(value.props.children) : value.props?.children;
    return [value, ...nodes(children ?? null), ...nodes(value.props?.footer ?? null)];
  }
  const text = (value) => Array.isArray(value) ? value.map(text).join('') : value && typeof value === 'object' ? text(value.props?.children) : String(value ?? '');
  const button = (label) => nodes().find((node) => node.type === 'button' && text(node) === label);
  return { render, nodes, button, data: () => slots[0], setSearch(value) { search = value; render(); }, startPoll: () => { effects[1](); }, poll: () => poll(new AbortController().signal) };
}

test('dynamic guard menu renders the authenticated state before its refresh request returns', () => {
  const data = fixture();
  const view = harness(() => new Promise(() => {}), fixture(), '', {
    dynamicGuards: data.guards, probes: data.probes, telegramBots: data.bots
  });
  assert.equal(view.nodes().filter((node) => node.props?.className === 'dynamic-card').length, 1);
  assert.equal(view.nodes().some((node) => node.props?.children === '正在加载动态 IP 守护任务…'), false);
});

test('dynamic guard search filters displayed tasks and leaves editor and polling data complete', () => {
  const data = fixture();
  data.guards.push({ ...data.guards[0], id: 'two', name: '另一台', domain: 'other.example.com', currentIp: '192.0.2.2' });
  const view = harness(() => assert.fail('search must not request the server'), data, ' 192.0.2.2 ');
  assert.equal(view.nodes().filter((node) => node.props?.className === 'dynamic-card').length, 1);
  view.button('编辑').props.onClick(); view.render();
  assert.ok(view.nodes().some((node) => node.type === 'input' && node.props.value === 'other.example.com'));
  assert.equal(view.data().guards.length, 2);
  view.setSearch('absent');
  assert.equal(view.nodes().filter((node) => node.props?.className === 'dynamic-card').length, 0);
  assert.ok(view.nodes().some((node) => node.type === 'strong' && node.props.children === '没有匹配的动态 IP 守护任务'));
  view.setSearch('');
  assert.equal(view.nodes().filter((node) => node.props?.className === 'dynamic-card').length, 2);
});

test('dynamic guard sorting updates the cached order while discarding an older poll', async () => {
  const data = fixture();
  data.guards.push({ ...data.guards[0], id: 'two' });
  const cache = { current: { data, offset: 0 } };
  let finishPoll;
  const view = harness(async (url, options) => {
    if (url === '/api/dynamic-guards') return new Promise(resolve => { finishPoll = resolve; });
    assert.equal(url, '/api/dynamic-guards/order');
    assert.equal(options.method, 'PUT');
    assert.deepEqual(JSON.parse(options.body), { id: 'two', targetId: 'one', placement: 'before' });
    return { dynamicGuardOrder: ['two', 'one'] };
  }, data, '', undefined, cache);
  view.startPoll();
  const stalePoll = view.poll();
  const list = view.nodes().find(node => node.type === 'guard-sort');
  await list.props.onReorder({ id: 'two', targetId: 'one', placement: 'before' });
  finishPoll({ ...data, dynamicGuardOrder: ['one', 'two'] });
  await stalePoll;
  view.render();
  assert.deepEqual(cache.current.data.dynamicGuardOrder, ['two', 'one']);
  assert.deepEqual(view.nodes().find(node => node.type === 'guard-sort').props.order, ['two', 'one']);
});

test('waiting task remains editable and manually retryable, and saving keeps the encrypted command', async () => {
  const calls = [];
  const view = harness(async (url, options) => { calls.push({ url, options }); return { ok: true }; });
  assert.equal(view.button('手动换 IP').props.disabled, false);
  assert.equal(view.button('编辑').props.disabled, false);
  view.button('编辑').props.onClick(); view.render();
  const command = view.nodes().find((node) => node.type === 'textarea');
  assert.equal(command.props.required, false);
  assert.equal(command.props.value, '');
  const form = view.nodes().find((node) => node.type === 'form');
  await form.props.onSubmit({ preventDefault() {} }); view.render();
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.command, '');
  assert.equal(body.domain, 'test.example.com');
  assert.equal(Object.hasOwn(body, 'flow'), false);
  assert.equal(Object.hasOwn(body, 'commandEnc'), false);
  assert.equal(calls[0].options.method, 'PUT');
});

test('a late polling response cannot restore stale data after a task mutation', async () => {
  let respond;
  const view = harness((url, options) => !options.method
    ? new Promise((resolve) => { respond = resolve; }) : Promise.resolve({ ok: true }));
  view.startPoll();
  const pending = view.poll();
  view.button('停用').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  respond({ ...fixture(), guards: [], serverTime: Date.now() }); await pending;
  assert.equal(view.data().guards.length, 1);
});

test('manual IP change requires confirmation before sending a background request', async () => {
  const data = fixture(); data.guards[0].flow = null; data.guards[0].status = 'healthy';
  const calls = [];
  const view = harness(async (url, options) => { calls.push({ url, options }); return { ok: true }; }, data);
  view.button('手动换 IP').props.onClick(); view.render();
  assert.equal(calls.length, 0);
  view.button('确认').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/dynamic-guards/one/change');
  assert.equal(JSON.parse(calls[0].options.body).confirm, 'change-ip');
});

test('manual retry during an unfinished flow clearly warns before making one request', async () => {
  const calls = [];
  const view = harness(async (url, options) => { calls.push({ url, options }); return { ok: true }; });
  view.button('手动换 IP').props.onClick(); view.render();
  assert.ok(view.nodes().some((node) => node.props?.className === 'confirm-copy' && node.props.children.includes('原流程中再次提交')));
  assert.equal(calls.length, 0);
  view.button('取消').props.onClick(); view.render();
  assert.equal(calls.length, 0);
  view.button('手动换 IP').props.onClick(); view.render();
  view.button('确认').props.onClick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/dynamic-guards/one/change');
});

test('manual change is only blocked for executing, queued manual requests, disabled tasks or pending UI actions', async () => {
  for (const status of ['waiting_ip', 'verifying', 'query_error', 'command_error', 'waiting_probe', 'cooldown', 'checking']) {
    const data = fixture(); data.guards[0].status = status;
    const view = harness(() => assert.fail('render must not issue a request'), data);
    assert.equal(view.button('手动换 IP').props.disabled, false, status);
  }
  for (const patch of [{ status: 'executing' }, { flow: { commandState: 'executing' } }, { manualRequested: true }, { enabled: false }]) {
    const data = fixture(); Object.assign(data.guards[0], patch);
    const view = harness(() => assert.fail('render must not issue a request'), data);
    assert.equal(view.button('手动换 IP').props.disabled, true, JSON.stringify(patch));
    assert.ok(view.button('手动换 IP').props.title);
  }
  let release;
  const view = harness(() => new Promise((resolve) => { release = resolve; }));
  view.button('立即检查').props.onClick(); view.render();
  assert.equal(view.button('手动换 IP').props.disabled, true);
  release({ ok: true }); await new Promise((resolve) => setImmediate(resolve)); view.render();
  assert.equal(view.button('手动换 IP').props.disabled, false);
});

test('an action on one task does not disable manual change on other tasks', () => {
  let release;
  const data = fixture();
  data.guards.push({ ...data.guards[0], id: 'two', name: '第二台', flow: null, status: 'healthy' });
  const view = harness(() => new Promise((resolve) => { release = resolve; }), data);
  const buttons = view.nodes().filter((node) => node.type === 'button' && node.props.children === '手动换 IP');
  assert.equal(buttons.length, 2);
  view.nodes().find((node) => node.type === 'button' && node.props.children === '立即检查').props.onClick();
  view.render();
  const after = view.nodes().filter((node) => node.type === 'button' && node.props.children === '手动换 IP');
  assert.equal(after[0].props.disabled, true);
  assert.equal(after[1].props.disabled, false);
  release({ ok: true });
});

test('dynamic cards keep compact facts and a dedicated wrapping footer', () => {
  const view = harness(() => assert.fail('render must not issue a request'));
  const facts = view.nodes().find((node) => node.props?.className === 'dynamic-facts');
  assert.equal(facts.props.children.length, 4);
  const footer = view.nodes().find((node) => node.props?.className === 'dynamic-card-footer');
  assert.equal(footer.props.children[0].props.className, 'dynamic-message');
  assert.equal(footer.props.children[1].props.className, 'dynamic-actions');
  const css = fs.readFileSync(new URL('../src/dynamic-guard.css', import.meta.url), 'utf8');
  const mobile = css.slice(css.indexOf('@media (max-width: 760px)'));
  assert.match(mobile, /\.dynamic-actions\s*\{[^}]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(mobile, /\.dynamic-actions button\s*\{[^}]*min-height:\s*44px[^}]*white-space:\s*normal/);
  assert.match(css, /\.dynamic-message\s*\{[^}]*margin:\s*0/);
});

test('rapid repeated actions send one request and toggle only the enabled flag', async () => {
  let release;
  const calls = [];
  const view = harness((url, options) => { calls.push({ url, options }); return new Promise((resolve) => { release = resolve; }); });
  const click = view.button('停用').props.onClick;
  click(); click(); click();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/dynamic-guards/one/enabled');
  assert.deepEqual(JSON.parse(calls[0].options.body), { enabled: false });
  release({ ok: true });
  await new Promise((resolve) => setImmediate(resolve));
});

test('rapid repeated form submissions save once', async () => {
  let release;
  const calls = [];
  const view = harness((url, options) => { calls.push({ url, options }); return new Promise((resolve) => { release = resolve; }); });
  view.button('编辑').props.onClick(); view.render();
  const submit = view.nodes().find((node) => node.type === 'form').props.onSubmit;
  const first = submit({ preventDefault() {} });
  await submit({ preventDefault() {} });
  assert.equal(calls.length, 1);
  release({ ok: true }); await first;
});

test('new editor starts compact, preserves advanced values and expands settings for invalid fields', () => {
  const view = harness(async () => ({}));
  view.button('新增任务').props.onClick(); view.render();
  let details = view.nodes().find((node) => node.type === 'details');
  assert.equal(details.props.open, false);
  assert.equal(view.nodes().filter((node) => node.type === 'input' && node.props.type === 'number').length, 9);
  details.props.onToggle({ currentTarget: { open: true } }); view.render();
  assert.equal(view.nodes().find((node) => node.type === 'details').props.open, true);
  details.props.onToggle({ currentTarget: { open: false } }); view.render();
  view.nodes().find((node) => node.type === 'form').props.onInvalid(); view.render();
  assert.equal(view.nodes().find((node) => node.type === 'details').props.open, true);
});
