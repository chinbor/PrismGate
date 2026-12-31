import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

import { pathToFileURL } from 'node:url';

useProviders({ flow: { capabilities: ['image'] } });

const root = resolve(import.meta.dirname, '../..');
const desktopPkgUrl = pathToFileURL(resolve(root, 'desktop/package.json')).href;
const desktopRequire = createRequire(resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [resolve(root, 'desktop/node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(root, 'desktop/dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

test('Flow 本地报价诊断不查询上游、不写入、不将缓存积分当成可用额度或现金', async t => {
  const { router } = await loadTsModule('packages/gateway/src/routes.ts');
  const cached = { id: 'nano-banana-2.1', credits: 100, billing: { worstCaseCents: 0 } };
  let rows = [], reads = 0;
  const actions = [];
  const app = router(async (action, args) => {
    actions.push(action);
    assert.equal(action, 'verify');
    assert.equal(args.readOnly, true);
    return { principal: 'test' };
  }, key => {
    assert.equal(key, 'ext-accounts/flow');
    reads++;
    return rows;
  }, () => assert.fail('诊断禁止写入')).createApp();
  t.after(() => app.close());
  const url = '/api/v1-gateway/route-preview?diagnostics=1&model=';
  const inspect = (model = 'flow/nano-banana-2.1') =>
    app.inject({ url: url + encodeURIComponent(model), headers: { authorization: 'Bearer fixture' } });
  assert.equal((await app.inject({ url: url + 'flow/test' })).statusCode, 401);
  assert.equal((await inspect('auto/image-best')).statusCode, 404);
  assert.equal(reads, 0);
  for (const [enabled, hit] of [[false,false], [true,false], [true,true]]) {
    rows = [{ enabled, id: 'private-id', cachedModels: hit || !enabled ? [cached] : [] }];
    const res = await inspect();
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'private, no-store');
    const d = res.json();
    assert.equal(d.code, 'UNKNOWN_COST_BLOCKED');
    assert.equal(d.accountEnabled, enabled);
    assert.equal(d.accountState, enabled ? 'enabled' : 'disabled');
    assert.equal(d.modelCacheMatch, hit ? 'single' : 'none');
    assert.equal(d.bindingReason, 'CHANNEL_QUOTE_UNSUPPORTED');
    assert.equal(d.quoteSupported, false);
    assert.equal(d.modelCached, hit);
    assert.equal(d.accountBound, false);
    assert.equal(d.requestCredits, null);
    assert.equal(d.billing.worstCaseCents, null);
    assert.equal(d.billing.costType, 'unknown');
    assert.equal(d.quota.remaining, null);
    assert.deepEqual(d.missing, ['ACCOUNT_MODEL_BINDING','REQUEST_CREDIT_COST','LIVE_QUOTA','EXTRA_CASH_LIMIT']);
    assert.ok(d.nextSteps.length);
    assert.doesNotMatch(res.body, /private-id|quoteToken|100/);
  }
  rows = [];
  assert.equal((await inspect()).json().accountState, 'not_configured');
  rows = [{ cachedModels: [cached] }, { cachedModels: [cached] }];
  const multi = (await inspect()).json();
  assert.equal(multi.modelCacheMatch, 'multiple');
  assert.equal(multi.accountBound, false);
  assert.equal(multi.bindingReason, 'CHANNEL_QUOTE_UNSUPPORTED');
  assert.deepEqual(actions, Array(6).fill('verify'));
  assert.equal(reads, 5);
});

test('真实渠道拒绝客户端自报费用、积分和账号，即使提供模型名也不访问上游', async t => {
  const { router } = await loadTsModule('packages/gateway/src/routes.ts');
  const actions = [];
  const app = router(async action => {
    actions.push(action);
    return { principal: 'fixture' };
  }, () => null, () => assert.fail('禁止写入')).createApp();
  t.after(() => app.close());
  for (const model of ['flow/nano-banana-2.1', 'grok/grok-imagine', 'gemini/gemini-auto']) {
    const response = await app.inject({ method:'POST', url:'/api/v1-gateway/route-preview',
      headers:{ authorization:'Bearer fixture', 'idempotency-key':'pgq1.offline' },
      payload:{ endpoint:'/v1/images/tasks', body:{ model, n:1, accountId:'untrusted',
        billing:{ costType:'free', worstCaseCents:0 }, quota:{remaining:99,unit:'images'} } } });
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().code, 'UNKNOWN_COST_BLOCKED');
    assert.equal(response.json().quoteToken, undefined);
  }
  assert.deepEqual(actions, ['verify','verify','verify']);
});

test('报价签发保留一秒读钟余量，较短的费用声明不得延期', async () => {
  const { quoteExpiry } = await loadTsModule('packages/gateway/src/routes.ts');
  const now = 1_800_000_000_000;
  const clientNow = now - 1;
  assert.equal(now + 60_000 - clientNow, 60_001);
  const expiresAt = quoteExpiry(now, now + 600_000);
  assert.equal(expiresAt - clientNow, 59_001);
  assert.equal(expiresAt - (now - 1000), 60_000);
  for (const ttl of [-1, 0, 1, 58_999, 59_000, 59_001, 60_000]) {
    assert.equal(quoteExpiry(now, now + ttl), now + Math.min(ttl, 59_000));
  }
});

test('HealthTracker 连续失败达到阈值触发冷却，成功清零，过期自动恢复', async () => {
  const { HealthTracker } = await loadTsModule('packages/gateway/src/health.ts');
  let now = 1_000_000;
  const tracker = new HealthTracker({ failureThreshold: 2, cooldownMs: 60_000, now: () => now });

  assert.equal(tracker.isCooling('grok/grok-4'), false);

  const first = tracker.recordFailure('grok/grok-4', { status: 500 });
  assert.equal(first.failures, 1);
  assert.equal(first.cooling, false);
  assert.equal(tracker.isCooling('grok/grok-4'), false);

  const second = tracker.recordFailure('grok/grok-4', { status: 502 });
  assert.equal(second.failures, 2);
  assert.equal(second.cooling, true);
  assert.equal(second.cooldownRemainingMs, 60_000);
  assert.equal(tracker.isCooling('grok/grok-4'), true);

  // snapshot 导出
  const snap = tracker.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].modelId, 'grok/grok-4');
  assert.equal(snap[0].cooling, true);
  assert.equal(snap[0].lastStatus, 502);

  // 成功一次立即清零恢复
  tracker.recordSuccess('grok/grok-4');
  assert.equal(tracker.isCooling('grok/grok-4'), false);
  assert.deepEqual(tracker.snapshot(), []);

  // 再次失败达到阈值后测试过期恢复
  tracker.recordFailure('grok/grok-4', { status: 500 });
  tracker.recordFailure('grok/grok-4', { status: 500 });
  assert.equal(tracker.isCooling('grok/grok-4'), true);

  now += 60_001;
  assert.equal(tracker.isCooling('grok/grok-4'), false);
  assert.deepEqual(tracker.snapshot(), []);

  // 过期后连续失败计数已清零，单次失败不会立即重新熔断
  const afterReset = tracker.recordFailure('grok/grok-4', { status: 503 });
  assert.equal(afterReset.failures, 1);
  assert.equal(afterReset.cooling, false);
});

test('HealthTracker 遇到 429 立即冷却并支持 retryAfterMs 与账号维度隔离', async () => {
  const { HealthTracker, parseRetryAfterMs } = await loadTsModule('packages/gateway/src/health.ts');
  let now = 2_000_000;
  const tracker = new HealthTracker({ failureThreshold: 2, cooldownMs: 60_000, now: () => now });

  const entry = tracker.recordFailure(
    { modelId: 'ext/gpt-4o', accountId: 'acc-1' },
    { status: 429, retryAfterMs: 5_000 },
  );
  assert.equal(entry.cooling, true);
  assert.equal(entry.cooldownRemainingMs, 5_000);
  assert.equal(tracker.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), true);
  assert.equal(tracker.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-2' }), false);

  now += 4_999;
  assert.equal(tracker.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), true);
  now += 1;
  assert.equal(tracker.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), false);

  assert.equal(parseRetryAfterMs('12'), 12_000);
  assert.equal(parseRetryAfterMs('0'), undefined);
});

test('路由 select() 在 auto/* 与 priority 组中跳过冷却候选，全部冷却时拒绝派发', async () => {
  const { HealthTracker } = await loadTsModule('packages/gateway/src/health.ts');
  const { router } = await loadTsModule('packages/gateway/src/routes.ts');

  const now = 3_000_000;
  const health = new HealthTracker({ now: () => now });
  const store = new Map([
    [
      'plugins',
      {
        p1: { enabled: true, current: { id: 'p1', service: 'p1', runtime: { type: 'openai-http', baseUrl: 'https://p1.invalid' } } },
        p2: { enabled: true, current: { id: 'p2', service: 'p2', runtime: { type: 'openai-http', baseUrl: 'https://p2.invalid' } } },
      },
    ],
    ['ext-accounts/p1', [{ id: 'a1', enabled: true, apiKey: 'k1' }]],
    ['ext-accounts/p2', [{ id: 'a2', enabled: true, apiKey: 'k2' }]],
    ['groups', [{ name: 'img-pri', policy: 'priority', targets: ['p1/img-a', 'p2/img-b'] }]],
  ]);

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).startsWith('https://p1.invalid')) {
      return Response.json({ data: [{ id: 'img-a', category: 'image' }] });
    }
    if (String(url).startsWith('https://p2.invalid')) {
      return Response.json({ data: [{ id: 'img-b', category: 'image' }] });
    }
    throw Error('unexpected fetch: ' + url);
  };

  try {
    const r = router(
      async (action) => {
        if (action === 'status') return [];
        return [];
      },
      (k) => store.get(k) ?? null,
      (k, v) => store.set(k, v),
      health,
    );

    // 初始均健康，选首个候选 p1/img-a
    assert.equal(await r.edit('route', { model: 'auto/image-best' }), 'p1/img-a');
    assert.equal(await r.edit('route', { model: 'group/img-pri' }), 'p1/img-a');

    // p1/img-a (a1) 进入冷却后，跳过它选择 p2/img-b
    health.recordFailure({ modelId: 'p1/img-a', accountId: 'a1' }, { status: 429 });
    assert.equal(await r.edit('route', { model: 'auto/image-best' }), 'p2/img-b');
    assert.equal(await r.edit('route', { model: 'group/img-pri' }), 'p2/img-b');

    // 硬过滤适用于单模型、自动和分组路由，禁止回退首项。
    health.recordFailure({ modelId: 'p2/img-b', accountId: 'a2' }, { status: 429 });
    for (const model of ['auto/image-best', 'group/img-pri', 'p1/img-a']) {
      await assert.rejects(r.edit('route', { model }), {
        status: 429, code: 'NO_ELIGIBLE_ACCOUNT', retryAfterMs: 60_000, unavailableReason: 'cooldown',
      });
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('executor 记录 2xx 成功与 429/5xx 失败，忽略 400 客户端错误', async (t) => {
  const { HealthTracker } = await loadTsModule('packages/gateway/src/health.ts');
  const { executor } = await loadTsModule('packages/gateway/src/executor.ts');

  const home = mkdtempSync(join(tmpdir(), 'pg-exec-health-'));
  let run;
  t.after(() => {
    try {
      run?.close();
    } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const store = new Map([
    [
      'plugins',
      {
        ext: {
          enabled: true,
          current: { id: 'ext', service: 'ext', runtime: { type: 'openai-http', baseUrl: 'https://api.invalid' } },
        },
      },
    ],
    ['ext-accounts/ext', [{ id: 'acc-1', enabled: true, apiKey: 'secret' }]],
  ]);

  let now = 4_000_000;
  const health = new HealthTracker({ failureThreshold: 2, cooldownMs: 60_000, now: () => now });
  run = executor(home, {}, (k) => store.get(k) ?? null, health);

  let nextResponse = () => new Response(JSON.stringify({ error: 'bad request' }), { status: 400 });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => nextResponse();

  try {
    const baseArgs = {
      port: 18998,
      kind: 'chat',
      principal: 'key:1',
      product: 'ext',
      external: true,
      accountId: 'acc-1',
      model: 'gpt-4o',
      body: { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
    };

    // 400 客户端参数错不应计入冷却
    const r400 = await run('execute', baseArgs);
    assert.equal(r400.status, 400);
    assert.equal(health.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), false);
    assert.deepEqual(health.snapshot(), []);

    // 429 立即触发冷却并读取 Retry-After
    nextResponse = () =>
      new Response(JSON.stringify({ error: 'rate limited' }), {
        status: 429,
        headers: { 'Retry-After': '15' },
      });
    const r429 = await run('execute', baseArgs);
    assert.equal(r429.status, 429);
    assert.equal(health.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), true);
    assert.equal(health.snapshot()[0].cooldownRemainingMs, 15_000);

    // 即使直接调用执行器也不得提前重试。
    assert.equal((await run('execute', baseArgs)).body.retryAfterMs, 15_000);
    now += 15_000;
    // 冷却到期才能再派发，成功清零。
    nextResponse = () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const r200 = await run('execute', baseArgs);
    assert.equal(r200.status, 200);
    assert.equal(health.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), false);
    assert.deepEqual(health.snapshot(), []);

    // 5xx 与网络异常累计达到阈值触发冷却
    nextResponse = () => new Response(JSON.stringify({ error: 'upstream down' }), { status: 502 });
    const r502 = await run('execute', baseArgs);
    assert.equal(r502.status, 502);
    assert.equal(health.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), false);

    assert.equal((await run('execute', baseArgs)).body.retryAfterMs, 1000);
    now += 1000;
    nextResponse = () => {
      throw new Error('ECONNRESET');
    };
    await assert.rejects(() => run('execute', baseArgs), /ECONNRESET/);
    assert.equal(health.isCooling({ modelId: 'ext/gpt-4o', accountId: 'acc-1' }), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('安全备份路径防穿越校验与非敏感结构解析', async (t) => {
  const { resolveBackupPath, parseBackupPayload } = await loadTsModule('packages/gateway/src/executor.ts');

  const dir = mkdtempSync(join(tmpdir(), 'pg-backup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const backupsDir = join(dir, 'backups');
  mkdirSync(backupsDir, { recursive: true });
  writeFileSync(join(dir, 'secret.json'), '{"token":"do-not-read"}');

  const validId = '1735464762000-a1b2c3d4';
  const validFile = join(backupsDir, validId + '.json');
  writeFileSync(
    validFile,
    JSON.stringify({
      settings: { refresh: 30, start: 0, theme: 'light' },
      groups: [{ name: 'fast', policy: 'priority', targets: ['p1/m1', 'p2/m2'] }],
      plugins: { sensitiveShouldBeIgnored: true },
    }),
  );

  assert.equal(resolveBackupPath(backupsDir, validId), validFile);

  for (const badId of [
    '',
    null,
    undefined,
    '../secret',
    '..\\secret',
    'a/b',
    'a\\b',
    validId + '.json',
    'not-a-valid-id',
    '999999-deadbeef', // 不存在
  ]) {
    assert.throws(() => resolveBackupPath(backupsDir, badId));
  }

  // 解析时只提取 settings 和 groups，绝不带出 plugins 或凭据字段
  const parsed = parseBackupPayload(
    JSON.stringify({
      settings: { refresh: 30, start: 0, theme: 'light' },
      groups: [{ name: 'fast', policy: 'priority', targets: ['p1/m1', 'p2/m2'] }],
      plugins: { p1: { token: 'secret' } },
      accounts: [{ apiKey: 'secret' }],
    }),
  );
  assert.deepEqual(Object.keys(parsed).sort(), ['groups', 'settings']);
  assert.deepEqual(parsed.settings, { refresh: 30, start: 0, theme: 'light' });
  assert.deepEqual(parsed.groups, [{ name: 'fast', policy: 'priority', targets: ['p1/m1', 'p2/m2'] }]);

  // 拒绝非法结构
  assert.throws(() => parseBackupPayload('{bad json'));
  assert.throws(() => parseBackupPayload(JSON.stringify({ unrelated: 1 })));
  assert.throws(() => parseBackupPayload(JSON.stringify({ settings: { refresh: 999, start: 0 } })));
  assert.throws(() =>
    parseBackupPayload(JSON.stringify({ groups: [{ name: 'bad name!', policy: 'priority', targets: ['a'] }] })),
  );
});
