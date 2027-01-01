import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    logOverride: { 'empty-import-meta': 'silent' },
    nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
  });
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', out.outputFiles[0].text)(
    desktopRequire,
    mod,
    join(desktopDir, 'dist'),
  );
  return mod.exports;
}

const hostMod = await loadTsModule('packages/gateway/src/plugin-host.ts');
const {
  PLUGIN_IDLE_MS,
  PLUGIN_KEEP_ALIVE_BUSY,
  PLUGIN_KEEP_ALIVE_MAX_MS,
  PluginHost,
  PluginKeepAliveLeases,
  isExecuteKeepAlivePoll,
  pluginIdleCloseDelayMs,
  readExecuteKeepAlive,
} = hostMod;

const processing = (remote, keepAliveMs, extra = {}) => ({
  status: 202,
  state: 'processing',
  remote,
  keepAliveMs,
  ...extra,
});
const submitArgs = { kind: 'audio', runId: 'local-1' };
const pollArgs = { task: 'local-1', remote: 'job-1' };

test('keepAliveMs 只在 execute 的 202/processing/非空 remote 顶层数字字段生效', () => {
  assert.equal(PLUGIN_IDLE_MS, 120_000);
  assert.equal(PLUGIN_KEEP_ALIVE_MAX_MS, 15 * 60_000);
  assert.equal(readExecuteKeepAlive(processing('job-1', 180_000)), 180_000);
  assert.equal(readExecuteKeepAlive(processing('job-1', 20 * 60_000)), PLUGIN_KEEP_ALIVE_MAX_MS);
  assert.equal(isExecuteKeepAlivePoll(submitArgs), false);
  assert.equal(isExecuteKeepAlivePoll(pollArgs), true);
  assert.equal(isExecuteKeepAlivePoll({ remote: 'job-1' }), true);
  assert.equal(isExecuteKeepAlivePoll({ task: 'local-1' }), true);

  const rejected = [
    null,
    'processing',
    { status: 200, state: 'processing', remote: 'job-1', keepAliveMs: 180_000 },
    { status: 202, state: 'queued', remote: 'job-1', keepAliveMs: 180_000 },
    { status: 202, state: 'processing', remote: '', keepAliveMs: 180_000 },
    { status: 202, state: 'processing', remote: '   ', keepAliveMs: 180_000 },
    { status: 202, state: 'processing', remote: 12, keepAliveMs: 180_000 },
    { status: 202, state: 'processing', remote: 'job-1' },
    { status: 202, state: 'processing', remote: 'job-1', keepAliveMs: '180000' },
    { status: 202, state: 'processing', remote: 'job-1', keepAliveMs: 0 },
    { status: 202, state: 'processing', remote: 'job-1', keepAliveMs: -1 },
    { status: 202, state: 'processing', remote: 'job-1', keepAliveMs: Number.NaN },
    { status: 202, state: 'processing', remote: 'job-1', body: { keepAliveMs: 180_000 } },
  ];
  for (const value of rejected) assert.equal(readExecuteKeepAlive(value), null);
});

test('空闲延迟取绝对截止与原 120 秒的较大剩余值，且不超过申请上界', () => {
  const now = 1_000_000;
  assert.equal(pluginIdleCloseDelayMs(now), PLUGIN_IDLE_MS);
  assert.equal(pluginIdleCloseDelayMs(now, now + 30_000), PLUGIN_IDLE_MS);
  assert.equal(pluginIdleCloseDelayMs(now, now + 180_000), 180_000);
  assert.equal(pluginIdleCloseDelayMs(now + 50_000, now + 180_000), 130_000);
  assert.equal(pluginIdleCloseDelayMs(now, now + 240_000), 240_000);
});

test('多任务只保留最长截止，轮询与无关 RPC 不续租也不清掉绝对截止时间', () => {
  const leases = new PluginKeepAliveLeases();
  const t0 = 5_000_000;

  leases.noteRpc('execute', submitArgs, processing('task-a', 180_000), t0);
  assert.equal(leases.idleDelayMs(t0), 180_000);

  leases.noteRpc('execute', { kind: 'audio', runId: 'local-2' }, processing('task-b', 90_000), t0 + 1_000);
  assert.equal(leases.idleDelayMs(t0 + 1_000), 179_000);

  leases.noteRpc('status', {}, { running: true }, t0 + 10_000);
  leases.noteRpc('models', {}, [], t0 + 10_000);
  leases.noteRpc('poll', pollArgs, processing('task-a', 15 * 60_000), t0 + 10_000);
  assert.equal(leases.idleDelayMs(t0 + 10_000), 170_000);

  leases.noteRpc('execute', pollArgs, processing('task-a', 15 * 60_000), t0 + 20_000);
  leases.noteRpc('execute', { remote: 'task-a' }, processing('task-a', 15 * 60_000), t0 + 20_000);
  leases.noteRpc('execute', { task: 'local-1' }, processing('task-a', 15 * 60_000), t0 + 20_000);
  assert.equal(leases.idleDelayMs(t0 + 20_000), 160_000);

  leases.noteRpc('execute', { kind: 'audio', runId: 'local-3' }, processing('task-c', 30_000), t0 + 30_000);
  assert.equal(leases.idleDelayMs(t0 + 30_000), 150_000);

  leases.noteRpc('execute', { kind: 'audio', runId: 'local-4' }, processing('task-d', 200_000), t0 + 40_000);
  assert.equal(leases.idleDelayMs(t0 + 40_000), 200_000);
  assert.equal(leases.remainingMs(t0 + 40_000), 200_000);

  assert.equal(leases.idleDelayMs(t0 + 240_000), PLUGIN_IDLE_MS);
  assert.equal(leases.idleDelayMs(t0 + 240_000 + PLUGIN_IDLE_MS), PLUGIN_IDLE_MS);
  assert.equal(leases.remainingMs(t0 + 240_000), 0);
});

test('轮询即使返回更长 keepAliveMs 也不续租', () => {
  const leases = new PluginKeepAliveLeases();
  const t0 = 8_000_000;
  leases.noteRpc('execute', submitArgs, processing('job-1', 180_000), t0);
  leases.noteRpc('execute', pollArgs, processing('job-1', 15 * 60_000), t0 + 30_000);
  assert.equal(leases.idleDelayMs(t0 + 30_000), 150_000);
  assert.equal(leases.idleDelayMs(t0 + 180_000), PLUGIN_IDLE_MS);
});

function writeKeepAlivePlugin(home, id) {
  const dir = join(home, 'installed-plugins', id);
  mkdirSync(dir, { recursive: true });
  const manifest = {
    id,
    name: id,
    adapter: id,
    version: '1.0.0',
    protocolVersion: 1,
    accountDriver: 'web',
    capabilities: ['text'],
    entry: 'index.mjs',
    codePlugin: true,
    service: id,
  };
  writeFileSync(join(dir, 'prism-plugin.json'), JSON.stringify(manifest));
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default {
      id: ${JSON.stringify(id)},
      status: () => ({ id: ${JSON.stringify(id)}, running: true, pid: process.pid }),
      execute: async (_ctx, args) => {
        if (args.delay) await new Promise(resolve => setTimeout(resolve, args.delay));
        if (args?.task || args?.remote) {
          return { status: 202, state: 'processing', remote: args.remote || 'remote-a', keepAliveMs: 15 * 60_000 };
        }
        return {
          status: 202,
          state: 'processing',
          remote: 'remote-a',
          keepAliveMs: args?.keepAliveMs ?? 180000,
        };
      },
    };`,
  );
  return { manifest, dir };
}

async function withHost(t, run) {
  const home = mkdtempSync(join(tmpdir(), 'pg-idle-keepalive-'));
  const id = 'keepalive-fixture';
  const { manifest, dir } = writeKeepAlivePlugin(home, id);
  const data = new Map();
  const host = new PluginHost({
    pluginsRoot: join(home, 'plugins'),
    home,
    read: (key) => data.get(key),
    save: (key, value) => data.set(key, value),
  });
  t.after(async () => {
    t.mock.timers.reset();
    await host.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  host.registerExternal(manifest, dir);
  await run({ host, id });
}

test('假时钟下 keepAlive 跨过 120 秒仍存活，无关 RPC 不缩短绝对截止，关闭与排空立即生效', { timeout: 20_000 }, async (t) => {
  await withHost(t, async ({ host, id }) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const first = await host.callPlugin(id, 'status');

    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 180_000 });
    t.mock.timers.tick(PLUGIN_IDLE_MS);
    const afterIdle = await host.callPlugin(id, 'status');
    assert.equal(afterIdle.pid, first.pid);

    await host.callPlugin(id, 'execute', { task: 'local-1', remote: 'remote-a' });
    t.mock.timers.tick(60_000);
    const afterPoll = await host.callPlugin(id, 'status');
    assert.equal(afterPoll.pid, first.pid);

    t.mock.timers.tick(PLUGIN_IDLE_MS);
    assert.equal(host.list().some((item) => item.id === id && item.alive), false);

    t.mock.timers.reset();
    const restarted = await host.callPlugin(id, 'status');
    assert.notEqual(restarted.pid, first.pid);
    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 15 * 60_000 });
    await host.unregisterExternal(id, { drain: true, force: true });
    await assert.rejects(host.callPlugin(id, 'status'));
  });
});

test('显式 close 不等待 keepAlive 截止', { timeout: 20_000 }, async (t) => {
  await withHost(t, async ({ host, id }) => {
    const started = await host.callPlugin(id, 'status');
    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 15 * 60_000 });
    const proc = host.list().find((item) => item.id === id);
    assert.equal(proc?.alive, true);
    proc.close();
    await proc.exited;
    assert.equal(proc.alive, false);
    const recovered = await host.callPlugin(id, 'status');
    assert.notEqual(recovered.pid, started.pid);
  });
});

test('保活期内热重载和切换覆盖会在改注册前拒绝，原进程继续存活', { timeout: 20_000 }, async (t) => {
  await withHost(t, async ({ host, id }) => {
    const first = await host.callPlugin(id, 'status');
    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 180_000 });
    assert.ok(host.keepAliveRemainingMs(id) > 0);
    assert.throws(() => host.assertCanReplace(id), { message: PLUGIN_KEEP_ALIVE_BUSY });

    await assert.rejects(host.loadOne(id, true), { message: PLUGIN_KEEP_ALIVE_BUSY });
    await assert.rejects(
      host.registerOverride({ id, entry: 'index.mjs', version: '2.0.0' }, resolve(tmpdir(), id)),
      { message: PLUGIN_KEEP_ALIVE_BUSY },
    );
    await assert.rejects(host.unregisterExternal(id, { drain: true }), { message: PLUGIN_KEEP_ALIVE_BUSY });

    const still = await host.callPlugin(id, 'status');
    assert.equal(still.pid, first.pid);
    assert.equal(host.has(id), true);
    assert.equal(host.list().some((item) => item.id === id && item.alive), true);
  });
});

for (const reload of [true, false]) test('提交返回 202 前开始' + (reload ? '热重载' : '升级') + '也不得中断原进程', async t => {
  await withHost(t, async ({ host, id }) => {
    const proc = await host.loadOne(id);
    const first = await proc.invoke('status');
    const result = proc.invoke('execute', { delay: 250, keepAliveMs: 180_000 });
    assert.equal(host.hasProtectedWork(), true);
    const replacement = reload ? host.loadOne(id, true) : host.unregisterExternal(id, { drain: true });
    await assert.rejects(replacement, { message: PLUGIN_KEEP_ALIVE_BUSY });
    assert.equal((await result).status, 202);
    assert.equal(host.hasProtectedWork(), true);
    assert.equal((await host.callPlugin(id, 'status')).pid, first.pid);
  });
});

test('保活到期后允许热重载，轮询不会延长替换保护', { timeout: 20_000 }, async (t) => {
  await withHost(t, async ({ host, id }) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const first = await host.callPlugin(id, 'status');
    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 30_000 });
    await host.callPlugin(id, 'execute', { task: 'local-1', remote: 'remote-a' });
    assert.ok(host.keepAliveRemainingMs(id) > 0);
    await assert.rejects(host.loadOne(id, true), { message: PLUGIN_KEEP_ALIVE_BUSY });

    t.mock.timers.tick(30_000);
    assert.equal(host.keepAliveRemainingMs(id), 0);
    assert.equal(host.hasProtectedWork(), false);
    const reloaded = await host.loadOne(id, true);
    const after = await reloaded.invoke('status');
    assert.notEqual(after.pid, first.pid);
  });
});

test('显式 force 注销与宿主关闭在保活期内立即停止且不留进程', { timeout: 20_000 }, async (t) => {
  await withHost(t, async ({ host, id }) => {
    await host.callPlugin(id, 'status');
    await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 15 * 60_000 });
    await host.unregisterExternal(id, { drain: true, force: true });
    assert.equal(host.list().some((item) => item.id === id && item.alive), false);
    await assert.rejects(host.callPlugin(id, 'status'));
  });

  const home = mkdtempSync(join(tmpdir(), 'pg-idle-close-'));
  const id = 'keepalive-fixture';
  const { manifest, dir } = writeKeepAlivePlugin(home, id);
  const data = new Map();
  const host = new PluginHost({
    pluginsRoot: join(home, 'plugins'),
    home,
    read: (key) => data.get(key),
    save: (key, value) => data.set(key, value),
  });
  t.after(async () => {
    await host.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  host.registerExternal(manifest, dir);
  await host.callPlugin(id, 'execute', { kind: 'audio', keepAliveMs: 15 * 60_000 });
  const proc = host.list().find((item) => item.id === id);
  assert.equal(proc?.alive, true);
  await host.close();
  assert.equal(proc.alive, false);
});
