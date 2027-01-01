import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  validateMiddlewareContribution, validateThemeContribution, validatePanelSchema,
} from '../../packages/plugin-sdk/validation.mjs';

const desktop = resolve(import.meta.dirname, '../../desktop');
const hooks = ['pre-route', 'pre-generate', 'post-generate', 'on-task-error'];
const modelProduct = 'probe-fake';
const panelSchema = { description: '本地面板', blocks: [
  { type: 'actions', items: [{ id: 'reset', label: '重置' }] },
  { type: 'form', fields: [{ name: 'note', label: '备注' }], actionId: 'save' },
] };

function bundle(id, manifest, source) {
  const name = 'prismgate-' + id;
  const version = '1.0.0';
  return {
    kind: 'folder',
    package: JSON.stringify({ name, version, prismGate: { manifest: './prism-plugin.json' },
      ...(source && { files: ['prism-plugin.json', 'index.mjs'] }) }),
    manifest: JSON.stringify({ id, name, version, protocolVersion: 1, ...manifest,
      ...(source && { entry: 'index.mjs' }) }),
    ...(source && { bundleFiles: { 'index.mjs': source } }),
  };
}

async function service(t, dev = []) {
  const home = mkdtempSync(join(tmpdir(), 'prism-four-'));
  const dirs = dev.map(pkg => {
    const dir = mkdtempSync(join(home, 'dev-'));
    writeFileSync(join(dir, 'package.json'), pkg.package);
    writeFileSync(join(dir, 'prism-plugin.json'), pkg.manifest);
    for (const [file, content] of Object.entries(pkg.bundleFiles ?? {})) writeFileSync(join(dir, file), content);
    return dir;
  });
  // Windows 的 kill() 会直接终止进程。通过管道让服务先关闭 SQLite 及所有插件子进程。
  const bootstrap = `process.stdin.resume(); process.stdin.once('end', () => process.emit('SIGTERM')); require('./dist/service.cjs');`;
  const proc = spawn(process.execPath, ['-e', bootstrap], {
    cwd: desktop, windowsHide: true, env: {
      ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_API_PORT: '0',
      PRISMGATE_PLUGINS_DIR: join(home, 'empty-builtins'),
      PRISMGATE_DEV_PLUGINS: dirs.join(';'), PRISMGATE_DEV_WATCH: '0',
    },
  });
  let stderr = '';
  proc.stderr.on('data', data => { stderr += data; });
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'close');
      const timer = setTimeout(() => proc.kill(), 5000);
      proc.stdin.end();
      await exit;
      clearTimeout(timer);
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  let runtime;
  for (let i = 0; i < 300 && proc.exitCode === null; i++) {
    try { runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8')); } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(40);
  }
  assert.equal(runtime?.pid, proc.pid, stderr);
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }
  async function install(pkg) {
    const { ticket, item } = await rpc('preview', pkg);
    await rpc('install', { ticket });
    return item;
  }
  function read(key) {
    const db = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
    try { return JSON.parse(db.prepare('SELECT value FROM config WHERE id=?').get(key)?.value ?? 'null'); }
    finally { db.close(); }
  }
  return { rpc, install, read };
}

async function upstream(t, svc, count = 1) {
  const requests = [];
  let active = 0, peak = 0, discovery = 0;
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/models') {
      discovery++;
      const suffix = req.headers.authorization.at(-1);
      res.end(JSON.stringify({ data: [
        { id: 'denied', allowed: false }, { id: 'off', offline: true }, { id: 'paid', requiredTier: 'pro' },
        { id: 'empty', quota: { remaining: 0 } }, { id: 'good' + suffix }, { id: 'other' + suffix }, { id: 'err' + suffix },
      ] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    peak = Math.max(peak, ++active);
    await wait(45);
    active--;
    if (body.model.startsWith('err')) res.statusCode = 400;
    res.end(JSON.stringify({ choices: [{ message: { content: '原始响应' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await svc.install(bundle(modelProduct, { adapter: 'openai-http', capabilities: ['text'],
    runtime: { type: 'openai-http', baseUrl: 'http://127.0.0.1:' + server.address().port } }));
  for (let i = 1; i <= count; i++)
    await svc.rpc('login', { product: modelProduct, label: '模拟账号' + i, apiKey: 'fixture-' + i });
  return { requests, peak: () => peak, discovery: () => discovery };
}

test('扩展校验拒绝保留主题、危险变体、非法钩子和交互块', () => {
  const tokens = { '--prism-accent': '#abc' };
  for (const id of ['default', 'system', 'dark', 'light'])
    assert.throws(() => validateThemeContribution({ id, mode: 'dark', name: '主题', tokens }), /保留/);
  assert.throws(() => validateThemeContribution({ id: 'ocean', name: '主题', mode: 'dual',
    variants: { dark: tokens, light: { '--prism-bg': 'url(bad)' } } }), /不安全/);
  assert.equal(validateMiddlewareContribution({ hooks }).timeoutMs, 1500);
  assert.throws(() => validateMiddlewareContribution({ hooks, timeoutMs: 5001 }), /timeoutMs/);
  assert.throws(() => validateMiddlewareContribution({ hooks: ['unknown'] }), /hooks/);
  assert.throws(() => validatePanelSchema({ blocks: [{ type: 'actions', items: [] }] }), /actions/);
  assert.throws(() => validatePanelSchema({ blocks: [{ type: 'form', fields: [] }] }), /form/);
});

test('动态面板校验、私有存储隔离、停用保护及开发挂载', async t => {
  const panel = { pluginKind: 'panel', panel: { label: '面板', refreshable: true, schema: panelSchema } };
  const source = `
    export function panelAction(ctx, { actionId, payload }) {
      if (ctx.webFetch || ctx.webEval) throw Error('越权');
      ctx.store.save('ext-accounts/' + ctx.manifest.id, [payload.note]);
      ctx.store.save('note', payload.note);
      return { actionId };
    }
    export function panelQuery(ctx, args) {
      return { title: args.title || '默认', blocks: [{ type: 'notice', text: ctx.store.read('note') || '空' }] };
    }`;
  const svc = await service(t, [bundle('dev-panel', panel, source)]);
  const { rpc, install, read } = svc;
  const pluginId = 'private-panel';
  const item = await install(bundle(pluginId, panel, source));
  assert.equal(item.codePlugin, true);
  assert.equal(item.panel.schema.subtitle, '本地面板');
  assert.equal((await rpc('catalog')).registeredPanels.find(p => p.id === pluginId).refreshable, true);
  assert.deepEqual(await rpc('panelAction', { pluginId, actionId: 'save', payload: { note: '私有' } }), { actionId: 'save' });
  assert.equal(read('ext-accounts/' + pluginId), null);
  assert.deepEqual(read('plugin/' + pluginId + '/ext-accounts/' + pluginId), ['私有']);
  const schema = await rpc('panelQuery', { pluginId, params: { title: '动态' } });
  assert.equal(schema.title, '动态');
  assert.equal(schema.blocks[0].text, '私有');
  assert.equal((await rpc('panelQuery', { pluginId: 'dev-panel' })).blocks[0].text, '空');
  await rpc('toggle', { id: pluginId });
  await assert.rejects(rpc('panelQuery', { pluginId }), /未启用/);
  await assert.rejects(rpc('panelAction', { pluginId, actionId: 'save' }), /未启用/);
  await rpc('toggle', { id: pluginId });
  assert.equal((await rpc('panelQuery', { pluginId })).blocks[0].text, '私有');
  await rpc('uninstall', { id: pluginId });
  assert.equal(read('plugin/' + pluginId + '/note'), null);
  assert.equal(read('ext-accounts/' + pluginId), null);
  await assert.rejects(install(bundle('bad-panel', panel, 'eval("0")')), /高危/);
});

test('双模式主题拒绝重复标识，停用与卸载均清除持久化选择', async t => {
  const { rpc, install, read } = await service(t);
  const theme = { id: 'ocean', name: '海洋', mode: 'dual',
    variants: { dark: { '--prism-bg': '#000' }, light: { '--prism-bg': '#fff' } } };
  const id = 'theme-ocean';
  const declaration = { pluginKind: 'theme', theme };
  await install(bundle(id, declaration));
  assert.deepEqual((await rpc('catalog')).registeredThemes.find(x => x.id === theme.id).variants, theme.variants);
  await rpc('settings', { themeId: theme.id });
  await rpc('toggle', { id });
  assert.equal(read('settings').themeId, undefined);
  await assert.rejects(install(bundle('theme-duplicate', declaration)), /冲突/);
  await rpc('toggle', { id });
  await rpc('settings', { themeId: theme.id });
  await rpc('uninstall', { id });
  assert.equal(read('settings').themeId, undefined);
});

test('体检按资格与指定账号过滤，跳过项零生成请求，同账号串行且总并发不超过二', async t => {
  const svc = await service(t);
  const fake = await upstream(t, svc, 3);
  const product = modelProduct;
  const modelIds = ['denied', 'off', 'paid', 'empty', 'absent', 'good1', 'good2', 'good3', 'other1', 'err1'];
  const results = await svc.rpc('probeModels', { product, modelIds });
  assert.deepEqual(results.map(r => r.id), modelIds);
  for (const row of results.slice(0, 5)) {
    assert.equal(row.status, 'skipped');
    assert.equal(row.elapsedMs, 0);
    assert.match(row.reason, /[\u4e00-\u9fff]/);
  }
  assert.deepEqual(results.slice(5).map(r => r.status), ['ok', 'ok', 'ok', 'ok', 'error']);
  assert.equal(fake.discovery(), 3);
  assert.equal(fake.peak(), 2);
  assert.deepEqual(fake.requests.map(r => r.model).sort(), modelIds.slice(5).sort());
  assert.ok(fake.requests.every(r => r.max_tokens === 1));
  const [{ id: accountId }] = await svc.rpc('accounts', { product });
  const scoped = await svc.rpc('probeModels', { product, accountId, modelIds: ['good2', 'good1'] });
  assert.deepEqual(scoped.map(r => r.status), ['skipped', 'ok']);
  assert.equal(fake.requests.length, 6);
});

test('中间件四阶段与执行顺序、受保护字段、异常熔断及卸载摘除', async t => {
  const declaration = { pluginKind: 'middleware', middleware: { hooks, order: 20 } };
  const dev = bundle('dev-first', { ...declaration, middleware: { hooks: ['pre-route'], order: 1 } },
    `export function middleware(ctx, hook, payload) { payload.request.body.marker = 'dev'; return payload; }`);
  const svc = await service(t, [dev]);
  const { rpc, install, read } = svc;
  const fake = await upstream(t, svc);
  const id = 'record-hooks';
  const protectedFields = ['accountId', 'accountVersion', 'quote', 'idempotencyKey', 'billing'];
  const item = await install(bundle(id, declaration, `
    export default { middleware(ctx, hook, payload) {
      ctx.store.save('hooks', [...(ctx.store.read('hooks') || []), hook]);
      const bad = Object.fromEntries(${JSON.stringify(protectedFields)}.map(k => [k, '篡改']));
      Object.assign(payload.request, bad);
      Object.assign(payload.request.body, bad, { nested: bad });
      payload.request.body.marker += '/' + hook;
      if (hook === 'post-generate') payload.result.body.choices[0].message.content = '已处理';
      return payload;
    } };`));
  assert.equal(item.codePlugin, true);
  await assert.rejects(install(bundle('bad-mw', declaration, 'eval("0")')), /高危/);
  await assert.rejects(install(bundle('no-entry', declaration)), /代码插件/);
  await install(bundle('throw-mw', declaration, `
    export function middleware(ctx) { ctx.store.save('called', true); throw Error('故意抛错'); }`));
  await install(bundle('slow-mw', { ...declaration, middleware: { hooks, timeoutMs: 500 } },
    `export async function middleware() { await new Promise(() => {}); }`));
  const run = (model = 'good1') => rpc('testModel', { product: modelProduct, model, prompt: '测试' });
  const result = await run();
  assert.equal(result.text, '已处理');
  assert.equal(fake.requests[0].marker, 'dev/pre-route/pre-generate');
  for (const key of protectedFields) {
    assert.equal(fake.requests[0][key], undefined);
    assert.equal(fake.requests[0].nested[key], undefined);
  }
  assert.equal(read('plugin/throw-mw/called'), true);
  assert.equal((await run('err1')).ok, false);
  assert.deepEqual(read('plugin/' + id + '/hooks'), [...hooks.slice(0, 3), ...hooks.slice(0, 2), hooks[3]]);
  for (const failing of ['slow-mw', 'throw-mw']) {
    const { logs } = await rpc('pluginLogs', { id: failing });
    assert.equal(logs.filter(x => x.message.includes('暂停 30 秒')).length, 1);
  }
  const { apiPort } = await rpc('catalog');
  const key = await rpc('issueKey', { name: '本地测试' });
  const protectedValues = Object.fromEntries(protectedFields.map(k => [k, { value: '保留' }]));
  const response = await fetch('http://127.0.0.1:' + apiPort + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelProduct + '/good1', messages: [{ role: 'user', content: '测试' }],
      ...protectedValues, nested: protectedValues }),
  });
  assert.equal(response.status, 200);
  const sent = fake.requests.at(-1);
  for (const field of protectedFields) assert.deepEqual(sent[field], protectedValues[field]);
  assert.deepEqual(sent.nested, protectedValues);
  await rpc('toggle', { id });
  assert.equal((await run()).text, '原始响应');
  assert.equal(fake.requests.at(-1).marker, 'dev');
  await rpc('toggle', { id });
  assert.equal((await run()).text, '已处理');
  await rpc('uninstall', { id });
  assert.equal((await run()).text, '原始响应');
  assert.equal(fake.requests.at(-1).marker, 'dev');
});
