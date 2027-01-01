import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { SYSTEM_EVENTS, validateContributions } from '../../packages/plugin-sdk/index.mjs';
import {
  resolvePluginConfig, validateDeclarativeManifestFields, validateCommandTargets,
} from '../../packages/plugin-sdk/validation.mjs';
import { PluginEventBus } from '../../packages/gateway/src/event-bus.ts';
import {
  contributionSummary, resolveContributions, resolveDependencies,
} from '../../packages/gateway/src/plugin-registry.ts';

const setting = { key: 'limit', type: 'number', label: '数量', default: 3 };
const contributes = {
  views: [{ id: 'tools', title: '工具', placement: 'workspace', icon: 'star', order: 2 }],
  commands: [{
    id: 'tools.open', title: '打开', category: '工具', shortcut: 'Ctrl+O', description: '打开工具',
    keywords: ['工具', '打开'], pageKey: 'plugins',
  }],
  settings: [setting], events: [...SYSTEM_EVENTS], mediaResolvers: ['cdn.example.org'],
};

test('贡献点与能力声明通过 SDK 校验，拒绝错误类型、重复标识和未知事件', () => {
  const fields = { contributes, provides: ['tools.open'], requires: ['catalog'], optionalDependencies: ['sync'] };
  assert.deepEqual(validateDeclarativeManifestFields(fields), fields);
  assert.deepEqual(validateDeclarativeManifestFields({}), {});
  assert.equal(SYSTEM_EVENTS.length, 7);
  for (const invalid of [null, [], { unknown: [] }, { views: [{}] }, { views: [{ ...contributes.views[0], order: '1' }] },
    { commands: [...contributes.commands, ...contributes.commands] }, { commands: [{ id: 'bad', title: ' ' }] },
    { settings: [{ ...setting, default: '3' }] }, { events: ['*'] }, { events: 'account.changed' },
    { mediaResolvers: [false] },
    { commands: [{ id: 'tools.open', title: '打开', keywords: Array.from({ length: 11 }, (_, i) => 'k' + i) }] },
    { commands: [{ id: 'tools.open', title: '打开', keywords: ['x'.repeat(33)] }] },
  ]) assert.throws(() => validateContributions(invalid));
  assert.deepEqual(validateContributions({
    commands: [{ id: 'panel.refresh', title: '刷新', actionId: 'refresh', panelId: 'tools', keywords: ['刷新'] }],
  }).commands[0].actionId, 'refresh');
  validateCommandTargets({
    id: 'tools', pluginKind: 'panel', entry: 'index.mjs', panel: { label: '工具' },
    contributes: { commands: [{ id: 'panel.refresh', title: '刷新', actionId: 'refresh', panelId: 'tools' }] },
  });
  assert.throws(() => validateCommandTargets({
    id: 'tools', pluginKind: 'provider',
    contributes: { commands: [{ id: 'go', title: '前往', pageKey: 'plugins', actionId: 'refresh' }] },
  }), /不能同时声明 pageKey 与 actionId/);
  assert.throws(() => validateCommandTargets({
    id: 'tools', pluginKind: 'provider',
    contributes: { commands: [{ id: 'go', title: '执行', actionId: 'refresh' }] },
  }), /不是动态面板/);
  assert.throws(() => validateCommandTargets({
    id: 'tools', pluginKind: 'panel', entry: 'index.mjs', panel: { label: '工具' },
    contributes: { commands: [{ id: 'go', title: '打开', panelId: 'other-panel' }] },
  }), /只能指向本插件面板/);
  for (const key of ['provides', 'requires', 'optionalDependencies']) {
    for (const value of [null, 'abc', [4], [' '], ['a', 'a']])
      assert.throws(() => validateDeclarativeManifestFields({ [key]: value }), new RegExp(key));
  }
});

test('旧面板、主题、中间件、设置及媒体域名统一投影，显式声明优先且不改原清单', () => {
  const legacy = {
    id: 'tools', panel: { label: '旧工具', group: 'manage', order: 5, icon: 'menu' },
    configSchema: [{ ...setting, default: 1 }, { key: 'auto', label: '自动', type: 'boolean' }],
    theme: { id: 'azure', mode: 'light' }, middleware: { hooks: ['pre-route'] },
    mediaHosts: ['static.example.org', 'cdn.example.org'],
  };
  const original = structuredClone(legacy);
  assert.deepEqual(resolveContributions(legacy), {
    views: [{ id: 'tools', title: '旧工具', placement: 'manage', order: 5, icon: 'menu' }],
    settings: legacy.configSchema, mediaResolvers: legacy.mediaHosts, themes: [legacy.theme],
    middleware: [legacy.middleware], events: [], commands: [],
  });
  const manifest = { ...legacy, contributes };
  const result = resolveContributions(manifest);
  assert.deepEqual(result.views, contributes.views);
  assert.deepEqual(result.commands, contributes.commands);
  assert.deepEqual(result.settings, [setting, legacy.configSchema[1]]);
  assert.deepEqual(result.mediaResolvers, legacy.mediaHosts);
  assert.deepEqual(resolvePluginConfig(manifest, { auto: false }).config, { limit: 3, auto: false });
  assert.deepEqual(legacy, original);
});

test('依赖按启用状态、插件 ID 和能力匹配，忽略可选项与停用的消费者', () => {
  const entries = [
    { id: 'tools', enabled: true, manifest: { requires: ['store', 'data.read'], optionalDependencies: ['other'] } },
    { id: 'store', enabled: true, manifest: { provides: ['data.read'] } },
    { id: 'paused', enabled: false, manifest: { requires: ['not-found'] } },
  ];
  assert.deepEqual(resolveDependencies(entries).missingDependencies, []);
  entries[1].enabled = false;
  const result = contributionSummary(entries);
  assert.deepEqual(result.contributions.map(item => item.pluginId), ['tools']);
  assert.equal(result.missingDependencies.length, 2);
  assert.match(result.missingDependencies[0], /tools.*缺少依赖.*store/);
  assert.match(result.missingDependencies[1], /tools.*data\.read/);
});

test('仅向显式订阅的启用代码插件异步派发独立的递归脱敏快照', async () => {
  const subscriber = { layer: 'installed', enabled: true, manifest: { codePlugin: true, contributes } };
  const entries = [
    { ...subscriber, id: 'first' }, { ...subscriber, id: 'second' },
    { ...subscriber, id: 'paused', enabled: false },
    { ...subscriber, id: 'static', manifest: { contributes } },
    { ...subscriber, id: 'other', manifest: { codePlugin: true, contributes: { events: ['theme.changed'] } } },
    { ...subscriber, id: 'none', manifest: { codePlugin: true } },
  ];
  const received = [];
  const bus = new PluginEventBus({ entries: () => entries, invoke(id, event) {
    received.push([id, event.type, structuredClone(event.payload)]);
    event.payload.rows[0].id = 'changed';
  } });
  const payload = { apiKey: 'fake', token: 'fake', rows: [{ id: 'sample', Cookie: 'fake', password: 'fake',
    headers: { AUTHORIZATION: 'fake', 'set-cookie': 'fake', 'X-API-KEY': 'fake', refresh_token: 'fake' } }] };
  bus.publish('unknown', payload);
  bus.publish('account.changed', payload);
  assert.equal(received.length, 0);
  payload.rows[0].id = 'later';
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(received, ['first', 'second'].map(id => [id, 'account.changed', { rows: [{ id: 'sample', headers: {} }] }]));
  assert.equal(payload.token, 'fake');
});

test('同步异常、异步拒绝及挂起的订阅者均不影响其他插件，超时触发取消', async () => {
  const entries = ['throw', 'reject', 'hang', 'healthy'].map(id =>
    ({ id, enabled: true, manifest: { codePlugin: true, contributes } }));
  const failures = [];
  let healthy = false;
  let signal;
  const done = Promise.withResolvers();
  const bus = new PluginEventBus({ entries: () => entries, timeoutMs: 45,
    invoke(id, event, cancellation) {
      if (id === 'throw') throw Error('模拟错误');
      if (id === 'reject') return Promise.reject(Error('模拟错误'));
      if (id === 'hang') { signal = cancellation; return new Promise(() => {}); }
      healthy = !signal.aborted;
    },
    onError(id, type, timedOut) {
      failures.push([id, timedOut]);
      if (failures.length === 3) done.resolve();
    },
  });
  bus.publish('task.failed', {});
  await done.promise;
  assert.ok(healthy && signal.aborted);
  assert.deepEqual(failures.sort(), [['hang', true], ['reject', false], ['throw', false]]);
});

test('真实网关安装订阅者，通过独立进程执行 onEvent，支持贡献查询和启停', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-events-'));
  const proc = spawn(process.execPath, ['-e',
    "process.stdin.resume(); process.stdin.once('end', () => process.emit('SIGTERM')); require('./dist/service.cjs')"], {
    cwd: resolve(import.meta.dirname, '../../desktop'), windowsHide: true,
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home,
      PRISMGATE_PLUGINS_DIR: join(home, 'empty'), PRISMGATE_DEV_PLUGINS: '', PRISMGATE_DEV_WATCH: '0' },
  });
  let errors = '';
  proc.stderr.on('data', data => { errors += data; });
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
  for (let i = 0; i < 240 && proc.exitCode === null; i++) {
    try { runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8')); } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid, errors);
  async function rpc(action, args = {}) {
    const res = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await res.json();
    if (result.error) throw Error(result.error);
    return result.data;
  }
  const id = 'event-probe', version = '1.0.0';
  const { ticket } = await rpc('preview', {
    kind: 'folder', package: JSON.stringify({ name: id, version, prismGate: { manifest: './prism-plugin.json' },
      files: ['README.md', 'prism-plugin.json', 'index.mjs'] }),
    manifest: JSON.stringify({ id, name: id, version, adapter: id, protocolVersion: 1, entry: 'index.mjs',
      capabilities: ['text'], contributes, requires: ['missing'], permissions: { filesystem: 'none' } }),
    bundleFiles: { 'README.md': '# Probe', 'index.mjs': `
      export default {
        id: 'event-probe', status() { return { running: true }; },
        onEvent(ctx, event) {
          ctx.store.save(event.type, { payload: event.payload, count: ctx.contributions.list().contributions.length });
        },
        models(ctx) { return ['plugin.lifecycle', 'theme.changed', 'account.changed'].map(k => ctx.store.read(k)); },
        accounts(ctx) { ctx.store.save('ext-accounts/event-probe', [{ id: 'local', apiKey: 'fake' }]); return true; }
      };` },
  });
  await rpc('install', { ticket });
  const summary = await rpc('contributions');
  assert.deepEqual((await rpc('catalog')).contributions, summary.contributions);
  assert.match(summary.missingDependencies[0], /event-probe.*missing/);
  assert.deepEqual((await rpc('pluginConfig', { id })).config, { limit: 3 });
  await rpc('settings', { theme: 'light' });
  await rpc('login', { product: id });
  let events;
  for (let i = 0; i < 120; i++) {
    events = await rpc('models', { product: id });
    if (events.every(Boolean)) break;
    await wait(50);
  }
  assert.deepEqual(events, [
    { count: 1, payload: { pluginId: id, action: 'installed' } },
    { count: 1, payload: { theme: 'light', themeId: null } },
    { count: 1, payload: { pluginId: id } },
  ], JSON.stringify(await rpc('pluginLogs', { id })));
  await rpc('toggle', { id });
  assert.deepEqual(await rpc('contributions'), { contributions: [], missingDependencies: [] });
  await rpc('toggle', { id });
  await rpc('uninstall', { id });
  assert.deepEqual((await rpc('catalog')).contributions, []);
});
