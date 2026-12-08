import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { copyName } from '../src/copy-name.js';

const source = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
const start = source.indexOf('const copyPasswordMissing =');
const passwordCheck = source.slice(start, source.indexOf('\n', start));
const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));

for (const [kind, resource, duplicate, save] of [
  ['server', 'servers', 'duplicateServer', 'saveServer'],
  ['automation', 'automation-tasks', 'duplicateAutomationTask', 'saveAutomationTask']
]) {
  test(`${kind} copy preserves its draft through a password failure and submits only once after correction`, async () => {
    const item = { id: 'original', name: '原配置', host: '192.0.2.1', steps: [{ id: 'step', type: 'command', value: 'test' }] };
    const draftKey = kind === 'server' ? 'serverDraft' : 'automationDraft';
    const mutations = [];
    let rejectRead, finishSave;
    const context = vm.createContext({
      EMPTY_SERVER: {}, EMPTY_AUTOMATION_TASK: {},
      crypto: { randomUUID: () => 'next-step' }, copyName,
      editorSaves: { current: { server: false, automation: false } },
      setSelectedServerId() {}, setShowServerPassword() {}, setEditorDialog() {},
      setAutomationTaskId() {}, setAutomationEditorOpen() {}, setActionBusy() {}, setState() {}, toast() {},
      api(url, options) {
        if (url.endsWith('/password')) return new Promise((_resolve, reject) => { rejectRead = reject; });
        mutations.push([url, options]);
        return new Promise(resolve => { finishSave = resolve; });
      }
    });
    const updateDraft = value => {
      context[draftKey] = typeof value === 'function' ? value(context[draftKey]) : value;
    };
    context.setServerDraft = context.setAutomationDraft = updateDraft;
    vm.runInContext([
      passwordCheck,
      between('  async function duplicateAutomationTask(', '  function editAutomationTask('),
      between('  async function saveAutomationTask(', '  function requestConfigDeleteAll('),
      between('  async function duplicateServer(', '  function requireSelectedItem('),
      between('  async function saveServer(', '  async function removeServer(')
    ].join('\n'), context);

    const copying = context[duplicate](item);
    assert.equal(context[draftKey].name, '原配置 Copy');
    assert.equal(context[draftKey].id, '');
    await context[save]();
    assert.equal(mutations.length, 0);

    rejectRead(Error('synthetic password read failure'));
    await copying;
    await context[save]();
    assert.equal(mutations.length, 0);
    assert.ok(context[draftKey].passwordCopyError);

    updateDraft(value => ({ ...value, password: 'synthetic replacement' }));
    const pending = context[save]();
    await context[save]();
    assert.equal(mutations.length, 1);
    assert.equal(mutations[0][0], `/api/${resource}`);
    assert.equal(mutations[0][1].method, 'POST');
    const body = JSON.parse(mutations[0][1].body);
    assert.equal(body.password, 'synthetic replacement');
    assert.equal(body.passwordCopyError, undefined);
    assert.equal(body.host, item.host);
    if (kind === 'automation') assert.equal(body.steps[0].id, 'next-step');
    finishSave({ state: {}, item: { id: 'new' } });
    await pending;
  });
}
