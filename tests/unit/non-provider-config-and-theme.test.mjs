import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import {
  validateConfigSchema, validateThemeContribution, validatePanelContribution,
} from '../../packages/plugin-sdk/validation.mjs';

const desktop = resolve(import.meta.dirname, '../../desktop');
const hooks = ['pre-route', 'pre-generate', 'post-generate', 'on-task-error'];
const modelProduct = 'probe-fake';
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

async function service(t) {
  const home = mkdtempSync(join(tmpdir(), 'prism-four-'));
  // Windows 的 kill() 会直接终止进程。通过管道让服务先关闭 SQLite 及所有插件子进程。
  const bootstrap = `
    const original = global.fetch;
    global.fetch = (url, ...args) => {
      if (!String(url).startsWith('http://127.0.0.1:')) {
        require('node:fs').appendFileSync(require('node:path').join(process.env.PRISMGATE_NEXT_HOME, 'network'), String(url));
        throw Error('禁止公网请求');
      }
      return original(url, ...args);
    };
    process.stdin.resume(); process.stdin.once('end', () => process.emit('SIGTERM')); require('./dist/service.cjs');`;
  const proc = spawn(process.execPath, ['-e', bootstrap], {
    cwd: desktop, windowsHide: true, env: {
      ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_API_PORT: '0',
      PRISMGATE_PLUGINS_DIR: join(home, 'empty-builtins'),
      PRISMGATE_DEV_PLUGINS: '', PRISMGATE_DEV_WATCH: '0',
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
  return { rpc, install, read, home };
}

async function upstream(t, svc) {
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/models') {
      res.end(JSON.stringify({ data: [{ id: 'good1' }, { id: 'err1' }] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (JSON.parse(raw).model === 'err1') res.statusCode = 400;
    res.end(JSON.stringify({ choices: [{ message: { content: '原始响应' } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await svc.install(bundle(modelProduct, { adapter: 'openai-http', capabilities: ['text'],
    runtime: { type: 'openai-http', baseUrl: 'http://127.0.0.1:' + server.address().port } }));
  await svc.rpc('login', { product: modelProduct, label: '模拟账号', apiKey: 'fixture-1' });
}

const theme = { id: 'ocean', name: '海洋', mode: 'dark', tokens: { '--prism-bg': '#123' },
  css: '@keyframes glow { to { opacity: .5 } } .card:hover { animation: glow 1s; backdrop-filter: blur(3px) }',
  effects: { preset: 'aurora', speed: 3, opacity: 0, density: 0.2, interactive: true,
    colors: ['#abc', 'rgba(0, 0, 0, .5)', 'hsl(120, 50%, 30%)'] } };
const field = { key: 'amount', label: '数量', type: 'number', default: 2, min: 1, max: 5, step: 1 };

test('主题动画与特效安全边界', () => {
  assert.deepEqual(validateThemeContribution(theme), theme);
  for (const css of ['@import "x"', 'url(http://bad)', 'javascript:', '</style>', 'EXPRESSION (', 'behavior :',
    '-moz-binding', 'u/**/rl(x)', 'x'.repeat(32769)])
    assert.throws(() => validateThemeContribution({ ...theme, css }), /CSS/);
  for (const patch of [{ preset: 'bad' }, { opacity: -1 }, { speed: 3.1 }, { density: 0.1 }, { interactive: 1 },
    { colors: ['rgb(256,0,0)'] }, { colors: Array(7).fill('#fff') }, { colors: ['url(x)'] }])
    assert.throws(() => validateThemeContribution({ ...theme, effects: { ...theme.effects, ...patch } }));
});

test('配置声明拒绝重复、越界和错误类型', () => {
  for (const schema of [null, {}, [field, field], Array.from({ length: 31 }, (_, i) => ({ ...field, key: 'a' + i })),
    ...[{ min: 6 }, { step: 0 }, { default: 7 }, { default: '1' }, { key: '__proto__' }, { type: 'other' },
      { options: [] }].map(patch => [{ ...field, ...patch }]),
    [{ key: 's', label: '选择', type: 'select', options: Array(2).fill({ value: 'x', label: 'x' }) }]])
    assert.throws(() => validateConfigSchema(schema), /configSchema/);
  assert.throws(() => validatePanelContribution({ label: '面板', icon: 'bad icon' }, true), /icon/);
});

test('官方 npm 前缀在任何公网请求前拦截', async t => {
  const { rpc, home } = await service(t);
  await assert.rejects(rpc('preview', { kind: 'npm', spec: '@prismgate/plugin-fake@1.0.0' }), /官方包名/);
  assert.equal(existsSync(join(home, 'network')), false);
});

test('主题偏好、默认值、重置与卸载', async t => {
  const { rpc, install, read } = await service(t);
  const id = 'ocean-theme';
  await install(bundle(id, { pluginKind: 'theme', theme, configSchema: [field] }));
  const defaults = { amount: 2 };
  assert.deepEqual(await rpc('pluginConfig', { id }), { id, configSchema: [field], defaults, config: defaults });
  const save = config => rpc('savePluginConfig', { id, config });
  const config = { amount: 3, effectPreset: 'inherit', effectsEnabled: false, effectSpeed: 2, customCssEnabled: true };
  assert.deepEqual(await save(config), { id, config });
  for (const bad of [{ amount: '2' }, { amount: 7 }, { effectDensity: 3 }, { effectPreset: 'invalid' }, { extra: true }])
    await assert.rejects(save(bad));
  assert.deepEqual((await rpc('pluginConfig', { id })).config, config);
  const entry = (await rpc('catalog')).registeredThemes.find(x => x.pluginId === id);
  assert.deepEqual(entry.config, config);
  assert.deepEqual(entry.configSchema, [field]);
  assert.deepEqual(entry.effects, theme.effects);
  assert.equal(entry.css, theme.css);
  assert.deepEqual(await rpc('savePluginConfig', { id, reset: true }), { id, config: defaults });
  assert.equal(read('ext-config/' + id), null);
  await save({ amount: 4 });
  assert.deepEqual(read('ext-config/' + id), { amount: 4 });
  await rpc('uninstall', { id });
  assert.equal(read('ext-config/' + id), null);
});

test('面板图标和已启动扩展的实时配置', async t => {
  const svc = await service(t);
  const { rpc, install, read } = svc;
  const pluginId = 'live-panel';
  const icon = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
  const item = await install({ ...bundle(pluginId, { pluginKind: 'panel', panel: { label: '测试', icon: 'grid' },
    configSchema: [field] }, 'export function panelQuery(ctx) { return ctx.config } export const panelAction = panelQuery;'), icon });
  const panel = (await rpc('catalog')).registeredPanels.find(x => x.pluginId === pluginId);
  assert.equal(panel.icon, item.icon);
  assert.equal(Buffer.from(panel.icon.split(',')[1], 'base64').toString(), icon);
  assert.equal(panel.panelIcon, 'grid');
  assert.deepEqual(await rpc('panelQuery', { pluginId }), { amount: 2 });
  await rpc('savePluginConfig', { id: pluginId, config: { amount: 4 } });
  assert.deepEqual(await rpc('panelQuery', { pluginId }), { amount: 4 });
  assert.deepEqual(await rpc('panelAction', { pluginId, actionId: 'go' }), { amount: 4 });
  await upstream(t, svc);
  const id = 'live-hooks';
  await install(bundle(id, { pluginKind: 'middleware', middleware: { hooks, timeoutMs: 5000 }, configSchema: [field] },
    "export function middleware(ctx, hook, payload) { ctx.store.save(hook, ctx.config.amount); return payload; }"));
  for (const amount of [2, 5]) {
    if (amount === 5) await rpc('savePluginConfig', { id, config: { amount } });
    for (const model of ['good1', 'err1']) await rpc('testModel', { product: modelProduct, model, prompt: '测试' });
    for (const hook of hooks) assert.equal(read('plugin/' + id + '/' + hook), amount, hook);
  }
});
