import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { evaluateEntitlement, quotaState, tierRank, meetsTier } from '../../packages/plugin-sdk/entitlement.mjs';
import { inspect } from '../../packages/plugin-sdk/check.mjs';
import { validateDeclarativeManifestFields } from '../../packages/plugin-sdk/validation.mjs';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';
const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));

const declarative = {
  accountPrompt: {
    title: '添加演示账号',
    identifierLabel: '账号标识',
    identifierPlaceholder: 'name@example.com',
    syncLabel: '已登录，同步到 {name}',
  },
  identityMissingHint: '未识别当前账号，请打开产品网页确认后刷新',
  creditsDisplay: { label: '余额', unit: '点', currency: 'CNY' },
  mediaHosts: ['cdn.example.com'],
  tiers: [
    { id: 'silver', rank: 1, label: '白银', tone: 'muted' },
    { id: 'gold', rank: 2, label: '黄金', tone: 'accent' },
  ],
  panelIcon: 'sparkles',
};

function writeCodePlugin(dir, extraManifest = {}, extras = {}) {
  mkdirSync(dir, { recursive: true });
  const id = extraManifest.id || 'decl-demo';
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'prismgate-plugin-' + id,
    version: '1.0.0',
    type: 'module',
    files,
    prismGate: { manifest: './prism-plugin.json' },
  }));
  writeFileSync(join(dir, 'prism-plugin.json'), JSON.stringify({
    id,
    name: 'Decl Demo',
    adapter: id,
    version: '1.0.0',
    protocolVersion: 1,
    accountDriver: 'web',
    capabilities: ['text'],
    entry: 'index.mjs',
    ...declarative,
    ...extraManifest,
  }));
  writeFileSync(join(dir, 'README.md'), '# Decl Demo\n');
  writeFileSync(join(dir, 'index.mjs'), extras.index || `export default ({ webProvider }) => webProvider({
    id: ${JSON.stringify(id)},
    webUrl: 'https://example.invalid',
    execute: () => ({ status: 200, body: { text: 'ok' } }),
    discoverModels: () => [{
      id: 'm1', category: 'text',
      offlineGuide: { label: '去配置', detail: '打开设置' },
      badge: { label: 'Beta', accent: true },
      canTestWhenOffline: true,
    }],
    readAccountInfo: () => ({
      credits: 0,
      quotaState: 'ok',
      creditsLabel: '余额',
      creditsUnit: '点',
      creditsCurrency: 'CNY',
      identityMissingHint: '未识别当前账号，请打开产品网页确认后刷新',
      metrics: [{ key: 'quota', label: '剩余额度', value: 0, unit: '次' }],
      quotas: [{ label: '次数', remaining: 3, total: 10, unit: '次' }],
    }),
  });`);
}

test('展示余额和分项配额不阻断调用，显式耗尽、模型配额和匹配的硬限制生效', () => {
  const model = { id: 'm', category: 'text' };
  const account = { id: 'a', enabled: true, accountInfo: { credits: 0, quotaState: 'ok' } };
  assert.equal(quotaState(model, account), 'ok');
  assert.equal(evaluateEntitlement({ account, model, evidence: true }).state, 'authorized');
  assert.equal(evaluateEntitlement({
    account: { ...account, accountInfo: { credits: 0, quotaState: 'exhausted' } },
    model, evidence: true,
  }).unavailableReason, 'exhausted');
  const empty = { label: '次数', remaining: 0, total: 10 };
  const check = extra => quotaState(model, { ...account, accountInfo: { quotas: [{ ...empty, ...extra }] } });
  assert.equal(check({}), 'unknown');
  assert.equal(check({ enforcement: 'hard' }), 'unknown');
  assert.equal(check({ enforcement: 'hard', modelId: 'other' }), 'unknown');
  assert.equal(check({ enforcement: 'hard', modelId: 'm' }), 'exhausted');
  assert.equal(check({ enforcement: 'hard', modality: 'image' }), 'unknown');
  assert.equal(check({ enforcement: 'hard', scope: 'text' }), 'exhausted');
  assert.equal(quotaState({ ...model, quota: { remaining: 0 } }, account), 'exhausted');
  assert.equal(quotaState({ ...model, remaining: 0 }, { quota: { remaining: 0 } }), 'unknown');
});

test('插件自定义 tiers 与对象 tierRank 优先于通用默认档位', () => {
  const tiers = declarative.tiers;
  assert.equal(tierRank('gold', tiers), 2);
  assert.equal(tierRank('silver', tiers), 1);
  assert.equal(tierRank({ id: 'silver', tierRank: 9 }, tiers), 9);
  assert.equal(meetsTier('gold', 'silver', tiers), true);
  assert.equal(meetsTier('silver', 'gold', tiers), false);
  const denied = evaluateEntitlement({
    account: { id: 'a', enabled: true, tier: 'silver' },
    model: { id: 'm', requiredTier: 'gold' },
    evidence: true,
    tiers,
  });
  assert.equal(denied.unavailableReason, 'tier');
  const allowed = evaluateEntitlement({
    account: { id: 'a', enabled: true, tier: 'gold' },
    model: { id: 'm', requiredTier: 'silver' },
    evidence: true,
    tiers,
  });
  assert.equal(allowed.state, 'authorized');
  assert.equal(evaluateEntitlement({
    account: { id: 'a', enabled: true, tier: 'Pro' },
    model: { id: 'm', requiredTier: 'Plus' },
    evidence: true,
  }).state, 'authorized');
});

test('声明式清单字段经 validation 与 check.mjs 校验后完整保留', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-pr3-decl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeCodePlugin(dir);
  const checked = validateDeclarativeManifestFields({ ...declarative });
  assert.deepEqual(checked.accountPrompt, declarative.accountPrompt);
  assert.equal(checked.identityMissingHint, declarative.identityMissingHint);
  assert.deepEqual(checked.creditsDisplay, declarative.creditsDisplay);
  assert.deepEqual(checked.tiers, declarative.tiers);
  assert.equal(checked.panelIcon, declarative.panelIcon);
  const inspected = inspect(dir);
  assert.equal(inspected.codePlugin, true);
  assert.deepEqual(inspected.accountPrompt, declarative.accountPrompt);
  assert.equal(inspected.identityMissingHint, declarative.identityMissingHint);
  assert.deepEqual(inspected.creditsDisplay, declarative.creditsDisplay);
  assert.deepEqual(inspected.mediaHosts, declarative.mediaHosts);
  assert.deepEqual(inspected.tiers, declarative.tiers);
  assert.equal(inspected.panelIcon, declarative.panelIcon);
});

test('accountInfo 与 models 声明字段经 web-provider 透传且 credits 为 0 不阻断', async () => {
  const store = new Map([['ext-accounts/decl-demo', [{
    id: 'a', label: 'demo', mode: 'web', profileId: 'p1', enabled: true, status: 'ok',
    session: { token: 'x' }, sessionRevision: 'v1',
  }]]]);
  const ctx = {
    manifest: { id: 'decl-demo', name: 'Decl Demo', accountDriver: 'web', capabilities: ['text'], tiers: declarative.tiers },
    store: { read: (k) => store.get(k), save: (k, v) => store.set(k, v) },
  };
  const sdk = webProvider({
    id: 'decl-demo',
    webUrl: 'https://example.invalid',
    execute: () => ({ status: 200, body: { text: 'ok' } }),
    discoverModels: () => [{
      id: 'm1', category: 'text',
      offlineGuide: { label: '去配置', detail: '打开设置' },
      badge: { label: 'Beta', accent: true },
      canTestWhenOffline: true,
    }],
    readAccountInfo: async () => ({
      credits: 0,
      quotaState: 'ok',
      creditsLabel: '余额',
      creditsUnit: '点',
      creditsCurrency: 'CNY',
      identityMissingHint: declarative.identityMissingHint,
      metrics: [{ key: 'quota', label: '剩余额度', value: 0, unit: '次' }],
      quotas: [{ label: '次数', remaining: 3, total: 10, unit: '次' }],
      tier: 'gold',
    }),
  });
  const [account] = await sdk.accounts(ctx, 'accounts', { includeBenefits: true, refreshInfo: true });
  assert.equal(account.accountInfo.credits, 0);
  assert.equal(account.accountInfo.quotaState, 'ok');
  assert.equal(account.accountInfo.creditsLabel, '余额');
  assert.equal(account.accountInfo.creditsUnit, '点');
  assert.equal(account.accountInfo.creditsCurrency, 'CNY');
  assert.equal(account.accountInfo.identityMissingHint, declarative.identityMissingHint);
  assert.deepEqual(account.accountInfo.metrics, [{ key: 'quota', label: '剩余额度', value: 0, unit: '次' }]);
  assert.equal(account.accountInfo.quotas[0].unit, '次');
  const [model] = await sdk.models(ctx);
  assert.deepEqual(model.offlineGuide, { label: '去配置', detail: '打开设置' });
  assert.deepEqual(model.badge, { label: 'Beta', accent: true });
  assert.equal(model.canTestWhenOffline, true);
  store.get('ext-accounts/decl-demo')[0].accountInfo = account.accountInfo;
  store.get('ext-accounts/decl-demo')[0].cachedModels = [{ id: 'm1', category: 'text' }];
  store.get('ext-accounts/decl-demo')[0].discoveryRevision = store.get('ext-accounts/decl-demo')[0].sessionRevision;
  assert.equal((await sdk.execute(ctx, { accountId: 'a', model: 'm1' })).status, 200);
});

async function loadRouter() {
  const { build } = desktopRequire('esbuild');
  const bundle = await build({
    stdin: {
      resolveDir: resolve(desktopDir, '../packages/gateway/src'),
      contents: ['health', 'routes', 'entitlements'].map((name) => "export * from './" + name + ".ts'").join(';'),
    },
    write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
    nodePaths: [join(desktopDir, 'node_modules')],
  });
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(desktopRequire, mod, join(desktopDir, 'dist'));
  return mod.exports;
}

test('credits 为 0 不阻断路由，自定义档位参与执行前复查', async (t) => {
  const { router, HealthTracker } = await loadRouter();
  const accounts = [{
    id: 'a', tier: 'gold', enabled: true, apiKey: 'k',
    accountInfo: { credits: 0, quotaState: 'ok', tiers: declarative.tiers },
  }];
  const store = new Map([
    ['plugins', { demo: { enabled: true, current: { id: 'demo', capabilities: ['text'], tiers: declarative.tiers, runtime: { type: 'openai-http', baseUrl: 'https://demo.invalid' } } } }],
    ['ext-accounts/demo', accounts],
  ]);
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: [{ id: 'm', category: 'text', requiredTier: 'silver' }],
  }));
  const selected = [];
  const app = router(async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return [];
    if (action === 'execute') { selected.push(args.accountId); return { status: 200, body: {} }; }
    assert.fail(action);
  }, (key) => store.get(key), () => assert.fail(), new HealthTracker()).createApp();
  t.after(() => app.close());
  const headers = { authorization: 'Bearer test' };
  const post = () => app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'demo/m' } });
  assert.equal((await post()).statusCode, 200);
  assert.deepEqual(selected, ['a']);
  accounts[0].accountInfo = { credits: 0, quotaState: 'exhausted' };
  accounts[0].revision = 'n2';
  assert.equal((await post()).statusCode, 429);
});

test('路由组在插件卸载后保留并标记 unavailable，重装后自动恢复', async (t) => {
  const { router, HealthTracker } = await loadRouter();
  const store = new Map([
    ['plugins', {
      demo: { enabled: true, current: { id: 'demo', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://demo.invalid' } } },
      other: { enabled: true, current: { id: 'other', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://other.invalid' } } },
    }],
    ['ext-accounts/demo', [{ id: 'a', enabled: true, apiKey: 'k', tier: 'Free' }]],
    ['ext-accounts/other', [{ id: 'b', enabled: true, apiKey: 'k', tier: 'Free' }]],
    ['groups', [{ name: 'mix', policy: 'priority', targets: ['demo/m', 'other/m'] }]],
  ]);
  t.mock.method(globalThis, 'fetch', async (url) => Response.json({
    data: [{ id: 'm', category: 'text' }],
  }));
  const routed = [];
  const routes = router(async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return [];
    if (action === 'execute') { routed.push(args.product || args.model); return { status: 200, body: {} }; }
    assert.fail(action);
  }, (key) => store.get(key), (key, value) => store.set(key, value), new HealthTracker());
  const listed = routes.groups();
  assert.equal(listed[0].targets.join(','), 'demo/m,other/m');
  assert.equal(listed[0].targetStates.every((item) => !item.unavailable), true);

  store.set('plugins', {
    other: { enabled: true, current: { id: 'other', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://other.invalid' } } },
  });
  const afterUninstall = routes.groups();
  assert.deepEqual(afterUninstall[0].targets, ['demo/m', 'other/m']);
  assert.equal(afterUninstall[0].targetStates[0].unavailable, true);
  assert.equal(afterUninstall[0].targetStates[0].reason, '插件已卸载或未启用，重装后自动恢复');
  assert.equal(afterUninstall[0].unavailable, true);
  assert.equal(store.get('groups')[0].targets.length, 2);

  const app = routes.createApp();
  t.after(() => app.close());
  const headers = { authorization: 'Bearer test' };
  const preview = await app.inject({ url: '/api/v1-gateway/route-preview?model=group/mix', headers });
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().selected, 'other/m');

  store.set('plugins', {
    demo: { enabled: false, current: { id: 'demo', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://demo.invalid' } } },
    other: { enabled: true, current: { id: 'other', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://other.invalid' } } },
  });
  assert.equal(routes.groups()[0].targetStates[0].unavailable, true);
  store.get('groups')[0].policy = 'manual';
  const fixed = await app.inject({ url: '/api/v1-gateway/route-preview?model=group/mix', headers });
  assert.equal(fixed.statusCode, 503);
  assert.match(fixed.json().error, /手动固定/);
  const post = () => app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'group/mix' } });
  assert.equal((await post()).statusCode, 503);
  assert.deepEqual(routed, []);

  store.set('plugins', {
    demo: { enabled: true, current: { id: 'demo', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://demo.invalid' } } },
    other: { enabled: true, current: { id: 'other', capabilities: ['text'], runtime: { type: 'openai-http', baseUrl: 'https://other.invalid' } } },
  });
  const restored = routes.groups();
  assert.equal(restored[0].targetStates.some((item) => item.unavailable), false);
  assert.equal(restored[0].unavailable, undefined);
  store.get('ext-accounts/demo')[0].enabled = false;
  assert.equal((await post()).statusCode, 503);
  assert.deepEqual(routed, []);
  store.get('ext-accounts/demo')[0].enabled = true;
  assert.equal((await post()).statusCode, 200);
  assert.deepEqual(routed, ['demo']);
});

async function startService(t) {
  const home = mkdtempSync(join(tmpdir(), 'prism-pr3-svc-'));
  const proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: { ...process.env, NODE_ENV: 'production', PRISMGATE_API_PORT: '0', PRISMGATE_NEXT_HOME: home },
  });
  const closed = once(proc, 'close');
  let runtime;
  t.after(async () => {
    // 先让服务停止子进程并关闭 SQLite，再清理目录。Windows 强杀父进程会留下占用中的文件。
    if (proc.exitCode === null && !proc.signalCode) {
      const fallback = setTimeout(() => proc.kill(), 5000);
      try {
        if (runtime?.pid === proc.pid) await rpc('shutdown').catch(() => proc.kill());
        else proc.kill();
        await closed;
      } finally {
        clearTimeout(fallback);
      }
    } else {
      await closed;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 40, retryDelay: 150 });
  });
  for (let i = 0; i < 200; i++) {
    try { runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8')); } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(25);
  }
  assert.equal(runtime?.pid, proc.pid);
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }
  return { home, rpc };
}

test('安装预览、catalog、卸载与重装完整透传声明字段并保留路由组', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-pr3-pkg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeCodePlugin(dir, { id: 'decl-demo' });
  const { rpc } = await startService(t);
  const input = {
    kind: 'folder',
    package: readFileSync(join(dir, 'package.json'), 'utf8'),
    manifest: readFileSync(join(dir, 'prism-plugin.json'), 'utf8'),
    bundleFiles: {
      'README.md': readFileSync(join(dir, 'README.md'), 'utf8'),
      'index.mjs': readFileSync(join(dir, 'index.mjs'), 'utf8'),
    },
  };
  const preview = await rpc('preview', input);
  assert.equal(preview.item.accountPrompt.title, declarative.accountPrompt.title);
  assert.equal(preview.item.identityMissingHint, declarative.identityMissingHint);
  assert.deepEqual(preview.item.creditsDisplay, declarative.creditsDisplay);
  assert.deepEqual(preview.item.mediaHosts, declarative.mediaHosts);
  assert.deepEqual(preview.item.tiers, declarative.tiers);
  assert.equal(preview.item.panelIcon, declarative.panelIcon);
  await rpc('install', { ticket: preview.ticket });
  await rpc('syncWebAccount', { product: 'decl-demo', profileId: 'p1', label: 'Demo' });
  const catalog = await rpc('catalog');
  const installed = catalog.installed.find((item) => item.current.id === 'decl-demo');
  assert.deepEqual(installed.current.accountPrompt, declarative.accountPrompt);
  assert.equal(installed.current.panelIcon, 'sparkles');
  const [account] = await rpc('accounts', { product: 'decl-demo', includeBenefits: true, refreshInfo: true });
  assert.equal(account.accountInfo.credits, 0);
  assert.equal(account.accountInfo.creditsLabel, '余额');
  assert.equal(account.accountInfo.quotas[0].unit, '次');
  assert.equal(account.accountInfo.metrics[0].key, 'quota');
  const [model] = await rpc('models', { product: 'decl-demo' });
  assert.equal(model.canTestWhenOffline, true);
  assert.equal(model.badge.label, 'Beta');
  assert.equal(model.offlineGuide.label, '去配置');

  const otherDir = mkdtempSync(join(tmpdir(), 'prism-pr3-other-'));
  t.after(() => rmSync(otherDir, { recursive: true, force: true, maxRetries: 4 }));
  writeCodePlugin(otherDir, { id: 'decl-other' }, { index: `export default ({ webProvider }) => webProvider({
    id: 'decl-other', webUrl: 'https://example.invalid',
    execute: () => ({ status: 200, body: { text: 'ok' } }),
    discoverModels: () => [{ id: 'm1', category: 'text' }],
  });` });
  const otherPreview = await rpc('preview', {
    kind: 'folder',
    package: readFileSync(join(otherDir, 'package.json'), 'utf8'),
    manifest: readFileSync(join(otherDir, 'prism-plugin.json'), 'utf8'),
    bundleFiles: {
      'README.md': readFileSync(join(otherDir, 'README.md'), 'utf8'),
      'index.mjs': readFileSync(join(otherDir, 'index.mjs'), 'utf8'),
    },
  });
  await rpc('install', { ticket: otherPreview.ticket });
  await rpc('syncWebAccount', { product: 'decl-other', profileId: 'p2', label: 'Other' });
  await rpc('saveGroup', { name: 'mix', policy: 'priority', targets: ['decl-demo/m1', 'decl-other/m1'] });
  await rpc('uninstall', { id: 'decl-demo' });
  const after = await rpc('catalog');
  const group = after.groups.find((item) => item.name === 'mix');
  assert.deepEqual(group.targets, ['decl-demo/m1', 'decl-other/m1']);
  assert.equal(group.targetStates[0].unavailable, true);
  assert.equal(group.targetStates[0].reason, '插件已卸载或未启用，重装后自动恢复');
  await rpc('install', { ticket: (await rpc('preview', input)).ticket });
  const restored = (await rpc('catalog')).groups.find((item) => item.name === 'mix');
  assert.equal(restored.targetStates.some((item) => item.unavailable), false);
  assert.equal(existsSync(join(dir, 'prism-plugin.json')), true);
});

test('存在未完成远端任务时拒绝卸载并保留查询能力', { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-open-job-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeCodePlugin(dir, { id: 'open-job', capabilities: ['video'] }, { index: `export default ({ webProvider }) => webProvider({
    id: 'open-job', webUrl: 'https://example.invalid',
    discoverModels: () => [{ id: 'clip', category: 'video' }],
    execute: (_ctx, req) => req.task
      ? { status: 200, state: 'succeeded', body: { videos: [] } }
      : { status: 202, state: 'processing', remote: 'remote-open' },
  });` });
  const { rpc } = await startService(t);
  const preview = await rpc('preview', {
    kind: 'folder',
    package: readFileSync(join(dir, 'package.json'), 'utf8'),
    manifest: readFileSync(join(dir, 'prism-plugin.json'), 'utf8'),
    bundleFiles: {
      'README.md': readFileSync(join(dir, 'README.md'), 'utf8'),
      'index.mjs': readFileSync(join(dir, 'index.mjs'), 'utf8'),
    },
  });
  await rpc('install', { ticket: preview.ticket });
  await rpc('syncWebAccount', { product: 'open-job', profileId: 'p-open', label: 'Open' });
  const catalog = await rpc('catalog');
  const key = await rpc('issueKey', { name: 'open-job' });
  const submitted = await fetch('http://127.0.0.1:' + catalog.apiPort + '/v1/videos', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'open-job/clip', prompt: 'keep' }),
  });
  const body = await submitted.json();
  assert.equal(submitted.status, 202, JSON.stringify(body));
  await assert.rejects(() => rpc('uninstall', { id: 'open-job' }), /未完成的任务/);
  const accounts = await rpc('accounts', { product: 'open-job' });
  assert.equal(accounts.length, 1);
  const polled = await fetch('http://127.0.0.1:' + catalog.apiPort + '/v1/videos/' + body.id, {
    headers: { Authorization: 'Bearer ' + key },
  });
  assert.equal(polled.status, 200);
  assert.equal((await polled.json()).status, 'succeeded');
});
