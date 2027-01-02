import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { setImmediate as tick } from 'node:timers/promises';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';

const pluginsRoot = useProviders({ slowrpc: {} });

const desktop = resolve(import.meta.dirname, '../../desktop');
const gatewaySrc = resolve(import.meta.dirname, '../../packages/gateway/src');
const require = createRequire(join(desktop, 'package.json'));
const { build } = require('esbuild');
const bundle = await build({
  stdin: { resolveDir: gatewaySrc, contents:
    ['account-scheduler', 'health', 'routes', 'executor', 'plugin-host'].map(name => "export * from './" + name + ".ts'").join(';') },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
  nodePaths: [join(desktop, 'node_modules')],
});
const mod = { exports: {} };
new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(require, mod, join(desktop, 'dist'));
const { AccountScheduler, HealthTracker, router, executor, PluginHost } = mod.exports;

test('单账号刷新合并，验证熔断只允许人工解除，旧租约不能释放新任务', async () => {
  const s = new AccountScheduler();
  const gate = Promise.withResolvers();
  const first = s.singleFlight('p', 'a', () => gate.promise);
  assert.equal(first, s.singleFlight('p', 'a', () => assert.fail()));
  assert.equal(s.snapshot('p', 'a').state, 'refreshing');
  assert.equal(s.acquireAccountLease('p', 'a'), null);
  s.block('p', 'a', 'verification');
  gate.resolve(1);
  assert.equal(await first, 1);
  s.recordSuccess('p', 'a');
  s.block('p', 'a', 'backoff');
  assert.equal(s.snapshot('p', 'a').state, 'verification');
  await assert.rejects(s.runProbe('p', 'a', () => assert.fail()));
  assert.equal(s.acquireAccountLease('p', 'a'), null);
  assert.ok(s.acquireAccountLease('other', 'a'));
  s.recover('p', 'a');
  const old = s.acquireAccountLease('p', 'a');
  assert.ok(old);
  assert.equal(s.acquireAccountLease('p', 'a'), null);
  s.releaseAccountLease(old);
  const current = s.acquireAccountLease('p', 'a');
  s.releaseAccountLease(old);
  assert.equal(s.acquireAccountLease('p', 'a'), null);
  s.releaseAccountLease(current);
  assert.equal(s.snapshot('p', 'a').busy, false);
});

test('每账号独立抖动，探测全局最多 2 个、同产品最多 1 个，失败释放名额', async () => {
  let now = 100, random = 0;
  const s = new AccountScheduler({ now: () => now, random: () => random });
  assert.equal(s.scheduleNext('p', '1', 1000), 900);
  random = 1;
  assert.equal(s.scheduleNext('p', '2', 1000), 1300);
  assert.equal(s.snapshot('p', '1').nextRunAt, 900);
  const live = new Set();
  let peak = 0;
  const work = (product, id) => s.runProbe(product, id, async () => {
    assert.ok(!live.has(product));
    live.add(product);
    peak = Math.max(peak, live.size);
    await tick();
    live.delete(product);
    if (id === '1') throw Error('模拟探测错误');
  });
  const results = await Promise.allSettled([work('p', '1'), work('p', '2'), work('q', '3'), work('r', '4')]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.equal(peak, 2);
  for (let i = 0; i < 9; i++) {
    s.block('p', '1', 'backoff');
    const delay = Math.min(60_000, 1000 * 2 ** i);
    assert.equal(s.snapshot('p', '1').retryAfterMs, delay);
    now += delay;
    assert.equal(s.snapshot('p', '1').state, 'active');
  }
});

test('SDK 身份、权益与模型发现按版本去重，限制并发并保留分账号额度', async () => {
  const rows = ['Pro', 'Free', 'Free', 'Plus', 'Free'].map((tier, i) => ({
    id: 'id' + i, profileId: 'p' + i, mode: 'web', tier, session: { index: i },
    status: i === 4 ? 'verification' : 'ok',
  }));
  let running = 0, peak = 0;
  const calls = { identity: 0, benefits: 0, models: 0 };
  async function count(key) {
    calls[key]++;
    peak = Math.max(peak, ++running);
    await tick();
    running--;
  }
  const sdk = webProvider({
    id: 'example', webUrl: 'https://example.invalid/', pageIdentity: () => null,
    async execute() { assert.fail('禁止派发'); },
    async externalIdentity() { await count('identity'); return null; },
    async readAccountInfo() { await count('benefits'); return { credits: 10 }; },
    async discoverModels(_, acc) {
      await count('models');
      return [{ id: 'basic', tier: 'Free', quota: { remaining: acc.id === 'id1' ? 0 : 9 } },
        { id: 'paid', requiredTier: 'Pro' }, { id: 'empty', quotaState: 'exhausted' }];
    },
  });
  const store = new Map([['ext-accounts/example', rows]]);
  const ctx = { store: { read: k => store.get(k), save: (k,v) => store.set(k,v) } };
  const load = () => sdk.accounts(ctx, 'accounts', { includeIdentity: true, includeBenefits: true, refreshInfo: true });
  const [models] = await Promise.all([sdk.models(ctx), sdk.models(ctx), load(), load()]);
  assert.deepEqual(calls, { identity: 4, benefits: 4, models: 4 });
  assert.equal(peak, 2);
  const updated = await sdk.accounts(ctx, 'accounts', {
    includeBenefits: true, refreshInfo: true, refreshAccountId: 'id2',
  });
  assert.equal(calls.benefits, 5);
  assert.equal(updated[0].accountInfo.credits, 10);
  assert.equal(updated[2].accountInfo.credits, 10);
  assert.equal(models[0].accountId, 'id2');
  assert.equal(models[0].requiredTier, 'Free');
  assert.equal(models[0].eligibleAccountCount, 3);
  assert.equal(models[0].totalAccountCount, 4);
  assert.deepEqual(models[1].accountIds, ['id0']);
  assert.equal(models[2].unavailableReason, 'exhausted');
  assert.equal(models[2].accountId, undefined);
  assert.equal((await sdk.execute(ctx, { accountId: 'id1', model: 'basic' })).status, 429);
  assert.equal((await sdk.execute(ctx, { accountId: 'id2', model: 'paid' })).status, 403);
});

test('网关按额度、订阅等级、空闲与 LRU 选号，拒绝耗尽和验证账号且不公开账号标识', async t => {
  const accounts = ['Pro', 'Free', 'Free'].map((tier, i) => ({ id: 'hidden-' + i, tier, enabled: true, apiKey: 'test-' + i }));
  const store = new Map([
    ['plugins', { demo: { enabled: true, current: { id: 'demo', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://demo.invalid' } } } }],
    ['ext-accounts/demo', accounts],
    ['groups', ['manual', 'session'].map(policy => ({ name: policy, policy, targets: ['demo/m'] }))],
  ]);
  const health = new HealthTracker();
  const selected = [];
  let probes = 0;
  const quotas = [9, 9, 9];
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    probes++;
    const index = Number(init.headers.Authorization.at(-1));
    return Response.json({ data: [{ id: 'm', category: 'text', requiredTier: 'Free', quota: { remaining: quotas[index] } }] });
  });
  const run = async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return [];
    if (action === 'execute') { selected.push(args.accountId); return { status: 200, body: {} }; }
    assert.fail(action);
  };
  const app = router(run, key => store.get(key), () => assert.fail(), health).createApp();
  t.after(() => app.close());
  const headers = { authorization: 'Bearer test' };
  const post = (model = 'demo/m') => app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model } });
  const list = await app.inject({ url: '/v1/models', headers });
  assert.doesNotMatch(list.body, /hidden-|accountOptions|apiKey/);
  assert.equal(list.json().data[0].eligibleAccountCount, 3);
  assert.equal((await post()).statusCode, 200);
  const lease = health.scheduler.acquireAccountLease('demo', 'hidden-1');
  await post();
  health.scheduler.releaseAccountLease(lease);
  await post();
  quotas[1] = quotas[2] = 1;
  await post();
  assert.deepEqual(selected, ['hidden-1', 'hidden-2', 'hidden-2', 'hidden-0']);
  quotas.fill(0);
  for (const model of ['demo/m', 'group/manual', 'group/session', 'auto/text-best']) {
    const res = await post(model);
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().unavailableReason, 'exhausted');
  }
  for (const a of accounts) health.scheduler.block('demo', a.id, 'verification');
  const before = probes;
  assert.equal((await post()).statusCode, 403);
  // 模拟所有账号均在首次加载目录前已熔断。
  for (const a of accounts) a.revision = 'new';
  assert.equal((await post('auto/text-best')).statusCode, 403);
  assert.equal(probes, before);
  assert.equal(selected.length, 4);
});

test('执行器区分模型拒绝与验证，保护在途生成，未知提交同键只回放', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-scheduler-'));
  const health = new HealthTracker();
  let calls = 0;
  const pending = Promise.withResolvers();
  let result = pending.promise;
  const host = { has: () => true, callPlugin: async (_, action) => {
    if (action === 'endpoint') return { mode: 'web', accountId: 'a', baseUrl: 'https://demo.invalid' };
    calls++;
    return result;
  } };
  const run = executor(home, host, () => null, health);
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true }); });
  const execute = (model, requestId) => run('execute', {
    principal: 'desktop', product: 'p', accountId: 'a', external: true, model, requestId,
    kind: 'image', body: { model }, port: 0,
  });
  const first = execute('m', 'first');
  await tick();
  assert.equal((await execute('n', 'busy')).body.code, 'ACCOUNT_BUSY');
  pending.resolve({ status: 403, body: { code: 'ACCOUNT_MODEL_UNAUTHORIZED' } });
  assert.equal((await first).status, 403);
  assert.equal(health.scheduler.snapshot('p', 'a').state, 'active');
  assert.ok(health.isCooling({ modelId: 'p/m', accountId: 'a' }));
  result = { status: 403, body: { code: 'VERIFICATION_REQUIRED' } };
  assert.equal((await execute('n', 'second')).status, 403);
  assert.equal((await execute('n', 'third')).body.unavailableReason, 'verification');
  health.scheduler.recover('p', 'a');
  result = { status: 503 };
  assert.equal((await execute('n', 'third')).status, 503);
  assert.equal((await execute('n', 'third')).body.status, 'unknown');
  assert.equal(calls, 3);
});

test('单个 RPC 超时及迟到响应不连带终止其他任务，连续三次超时才关闭', async t => {
  const dir = join(pluginsRoot, 'slowrpc');
  writeFileSync(join(dir, 'index.mjs'), `
    export default { id: 'slowrpc', status: () => ({}), async testModel(_, args) {
      await new Promise(resolve => setTimeout(resolve, args.ms));
      return process.pid;
    }};
  `);
  const host = new PluginHost({ pluginsRoot, read: () => null, save: () => {} });
  t.after(() => host.close());
  const process = await host.loadOne('slowrpc');
  const original = globalThis.setTimeout;
  const deadlines = [];
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 175000) { deadlines.push(fn); return original(() => {}, ms).unref(); }
    return original(fn, ms, ...args);
  });
  const slow = process.invoke('testModel', { ms: 10 });
  const other = process.invoke('testModel', { ms: 50 });
  deadlines[0]();
  await assert.rejects(slow, /超时/);
  assert.equal(typeof await other, 'number');
  assert.equal(process.alive, true);
  for (let i = 1; i <= 3; i++) {
    const job = process.invoke('testModel', { ms: 500 });
    deadlines.at(-1)();
    await assert.rejects(job, /超时/);
    assert.equal(process.alive, i < 3);
  }
});

test('Electron 保活跳过已失效会话，隐藏窗口只回收空闲项并保护进行中的请求', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-profiles-'));
  const app = new EventEmitter();
  const windows = new Set();
  const entered = Promise.withResolvers(), finish = Promise.withResolvers();
  class Window extends EventEmitter {
    constructor() {
      super();
      windows.add(this);
      this.webContents = {
        getURL: () => this.url,
        executeJavaScript: async script => {
          if (script === 'hold') { entered.resolve(this); await finish.promise; }
          return true;
        },
      };
    }
    async loadURL(url) { this.url = url; }
    isDestroyed() { return !windows.has(this); }
    destroy() { windows.delete(this); this.emit('closed'); }
  }
  const isolated = { getUserAgent: () => '' };
  const electron = { app, BrowserWindow: Window, session: { fromPartition: () => isolated } };
  const entry = await build({ entryPoints: [join(desktop, 'src/profiles.ts')], write: false,
    platform: 'node', format: 'cjs', bundle: true, packages: 'external',
    nodePaths: [join(desktop, 'node_modules')] });
  const profilesModule = { exports: {} };
  new Function('require', 'module', '__dirname', entry.outputFiles[0].text)(
    name => name === 'electron' ? electron : require(name), profilesModule, join(desktop, 'dist'));
  const profiles = ['expired', 'verification'].map(lastKeepaliveStatus =>
    ({ product: 'demo', id: randomUUID(), lastKeepaliveAt: 1, lastKeepaliveStatus }));
  writeFileSync(join(home, 'web-profiles.json'), JSON.stringify(profiles));
  let trim;
  const timer = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms) => {
    if (ms === 15000) trim = fn;
    return timer(fn, ms);
  });
  const rpc = profilesModule.exports.webProfiles(home, async action => {
    assert.equal(action, 'pluginBridgePolicy');
    return { data: {} };
  }, () => {});
  t.after(() => {
    finish.resolve();
    app.emit('will-quit');
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal((await rpc('keepaliveNow', {})).data.total, 0);
  await tick();
  const { port, token } = JSON.parse(readFileSync(join(home, 'web-bridge.json'), 'utf8'));
  async function evaluate(script) {
    const response = await fetch('http://127.0.0.1:' + port + '/web-eval', {
      method: 'POST', headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ product: 'demo', profileId: randomUUID(), url: 'https://demo.invalid/', script }),
    });
    assert.equal((await response.json()).value, true);
  }
  const active = evaluate('hold');
  const leased = await entered.promise;
  for (let i = 0; i < 5; i++) await evaluate('idle');
  assert.equal(windows.size, 4);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 300001);
  trim();
  assert.deepEqual([...windows], [leased]);
  finish.resolve();
  await active;
  assert.equal(leased.isDestroyed(), false);
});
