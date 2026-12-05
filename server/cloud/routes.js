import { fail, listIds } from './config.js';

export function registerCloudRoutes(app, cloud, { verifyPassword, sessionValid }) {
  const prefix = '/api/cloud';
  function route(method, path, handler) {
    app[method](prefix + path, (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      Promise.resolve().then(() => handler(req)).then(value => res.json(value ?? { ok: true })).catch(next);
    });
  }
  route('get', '/choices', () => cloud.choices());
  route('get', '/list/:section', req => cloud.list(req.params.section, req.query));
  route('post', '/events/clear', req => {
    if (req.body?.confirm !== true) fail('请确认清理运行记录');
    return cloud.clearEvents(req.body);
  });
  route('post', '/accounts', req => cloud.saveAccount(req.body));
  route('post', '/accounts/discover', req => cloud.discoverAccount(req.body));
  route('post', '/accounts/import', req => {
    const rows = req.body.accounts;
    if (!Array.isArray(rows) || !rows.length || rows.length > 50) fail('每次导入 1–50 个账号');
    return { results: rows.map((row, index) => {
      try { return { line: index + 1, ok: true, account: cloud.saveAccount(row) }; }
      catch (error) { return { line: index + 1, ok: false, message: error.statusCode ? error.message : '保存失败' }; }
    }) };
  });
  route('put', '/accounts/:id', req => cloud.saveAccount(req.body, req.params.id));
  route('delete', '/accounts/:id', req => {
    if (req.body?.confirm !== true) fail('请确认移除账号');
    return cloud.removeAccount(req.params.id);
  });
  route('post', '/accounts/:id/test', req => cloud.testAccount(req.params.id));
  route('post', '/accounts/:id/token', async req => {
    await verifyPassword(req);
    if (!sessionValid(req)) fail('登录已失效，请重新登录', 401);
    return { token: cloud.accountToken(req.params.id) };
  });
  route('post', '/accounts/:id/sync', req => cloud.syncAccount(req.params.id, req.body.region));
  route('get', '/accounts/:id/catalog', req => cloud.catalog(req.params.id, req.query));
  route('post', '/accounts/test', async req => {
    const ids = listIds(req.body.ids);
    if (!ids.length || ids.length > 20) fail('请选择 1–20 个账号');
    const results = [];
    for (let offset = 0; offset < ids.length; offset += 4) {
      results.push(...await Promise.all(ids.slice(offset, offset + 4).map(async id => {
        try { return { id, result: await cloud.testAccount(id) }; }
        catch (error) { return { id, message: error.statusCode ? error.message : '测活未完成' }; }
      })));
    }
    return { results };
  });
  route('post', '/accounts/sync', async req => {
    const ids = listIds(req.body.ids);
    if (!ids.length || ids.length > 20) fail('请选择 1–20 个账号');
    const results = [];
    for (let offset = 0; offset < ids.length; offset += 3) {
      results.push(...await Promise.all(ids.slice(offset, offset + 3).map(async id => {
        try { return { id, ...(await cloud.syncAccount(id)) }; }
        catch (error) { return { id, message: error.statusCode ? error.message : '同步未完成' }; }
      })));
    }
    return { results };
  });
  route('post', '/rules', req => cloud.saveRule(req.body));
  route('get', '/rules/:id', req => cloud.rule(req.params.id));
  route('put', '/rules/:id', req => cloud.saveRule(req.body, req.params.id));
  route('get', '/rules/:id/preview', req => cloud.preview(req.params.id));
  route('post', '/rules/:id/enable', req => {
    if (typeof req.body.enabled !== 'boolean' || req.body.enabled && req.body.confirm !== true) fail('请在预演后确认启用规则');
    return cloud.enable(req.params.id, req.body.enabled, req.body.revision);
  });
  route('post', '/rules/:id/check', req => cloud.wake(req.params.id));
  route('delete', '/rules/:id', req => {
    if (req.body?.confirm !== true) fail('请确认删除规则');
    cloud.deleteRule(req.params.id);
  });
  route('post', '/instances', req => ({ items: cloud.queueManual(req.body) }));
  route('post', '/instances/action', req => {
    const ids = listIds(req.body.ids);
    if (!ids.length || ids.length > 40) fail('请选择 1–40 台实例');
    if (['delete', 'rotate'].includes(req.body.action) && req.body.confirm !== true) fail('请确认操作范围');
    return { results: cloud.act(ids, req.body.action) };
  });
  route('get', '/instances/:id', req => cloud.inspect(req.params.id));
  route('get', '/instances/:id/traffic', req => cloud.traffic(req.params.id));
  route('post', '/instances/:id/ssh', req => {
    if (req.body?.confirm !== true) fail('请确认将云实例加入服务器列表');
    return cloud.ssh(req.params.id, req.body.address);
  });
  route('post', '/instances/:id/password', async req => {
    await verifyPassword(req);
    if (!sessionValid(req)) fail('登录已失效，请重新登录', 401);
    return { password: cloud.password(req.params.id) };
  });
  route('post', '/instances/:id/private-key', async req => {
    await verifyPassword(req);
    if (!sessionValid(req)) fail('登录已失效，请重新登录', 401);
    return { privateKey: cloud.privateKey(req.params.id) };
  });
  route('post', '/instances/:id/manage', req => {
    if (req.body?.confirm !== true) fail('请确认托管范围');
    return cloud.manage(req.params.id, req.body.action, req.body.ruleId);
  });
}
