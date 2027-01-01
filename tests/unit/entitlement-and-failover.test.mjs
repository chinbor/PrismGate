import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { useProviders } from '../protocol-fixtures.mjs';
import { evaluateEntitlement, formatUnavailableReason } from '../../packages/plugin-sdk/entitlement.mjs';
import { createOpenAIHttpPlugin } from '../../packages/plugin-sdk/index.mjs';
import { provider } from '../../packages/plugin-sdk/provider.mjs';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';

useProviders({ demo: {} });
const desktop = resolve(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const bundle = await require('esbuild').build({
  stdin: { resolveDir: resolve(desktop, '../packages/gateway/src'),
    contents: ['health', 'routes', 'executor', 'entitlements'].map(name => "export * from './" + name + ".ts'").join(';') },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
  nodePaths: [join(desktop, 'node_modules')],
});
const mod = { exports: {} };
new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(require, mod, join(desktop, 'dist'));
const { HealthTracker, router, executor, rankAccounts } = mod.exports;

const baseUrl = 'https://demo.invalid/v1';
const model = { id: 'm', category: 'text' };
const account = { id: 'a', tier: 'Free', enabled: true };
function context(accounts) {
  const map = new Map([['ext-accounts/demo', accounts]]);
  return { manifest: { id: 'demo', accountDriver: 'web+api-key', capabilities: ['text'] },
    store: { read: k => map.get(k), save: (k,v) => map.set(k,v) } };
}

test('四态资格区分免账号、逐账号授权、拒绝和证据不足，额度及档位均为硬限制', () => {
  const check = (extra, evidence = true) => evaluateEntitlement({ model: { ...model, ...extra }, account, evidence });
  assert.equal(evaluateEntitlement({ accountRequired: false, model }).state, 'no_account_required');
  assert.equal(check({}).state, 'authorized');
  assert.equal(check({}, false).state, 'unknown');
  assert.equal(check({ source: 'capability' }).state, 'unknown');
  for (const extra of [{ allowed: false }, { enabled: false }, { offline: true }, { quota: { remaining: 0 } },
    { requiredTier: 'Pro' }, { tier: 'invalid!' }, { unavailableReason: 'busy' }]) {
    assert.equal(check(extra).state, 'denied');
  }
  const health = new HealthTracker();
  assert.equal(rankAccounts('demo', model, [], health.scheduler, health, false).unavailableReason, null);
  assert.equal(rankAccounts('demo', model, [account], health.scheduler, health).unavailableReason, 'unknown');
});

test('账号按模型和模态执行硬配额，展示配额不影响视频，执行前重新检查最新余量', () => {
  const health = new HealthTracker();
  const item = { remaining: 0, total: 10, category: 'image' };
  const row = { ...account, apiKey: 'fixture', accountInfo: { quotas: [item] } };
  const rank = category => rankAccounts('demo', { id: 'm', category, accountId: 'a' }, [row], health.scheduler);
  assert.equal(rank('image').accountId, 'a');
  item.enforcement = 'hard';
  assert.equal(rank('image').unavailableReason, 'exhausted');
  const video = rank('video');
  assert.equal(video.accountId, 'a');
  item.category = 'video';
  assert.equal(mod.exports.executionDenial('demo', 'm', 'a', [row], video.accountOptions), 'exhausted');
});

test('不可用原因提供中文提示，未知协议码不原样显示', () => {
  for (const code of ['tier', 'exhausted', 'offline', 'busy', 'expired', 'verification', 'unknown', 'NO_ACCESS']) {
    const message = formatUnavailableReason(code, { requiredTier: 'Pro' });
    assert.match(message, /[一-龥]/);
    assert.ok(!message.includes(code));
  }
  assert.match(formatUnavailableReason('tier', 'Pro'), /Pro/);
  assert.equal(formatUnavailableReason('需先完成网页绑定'), '需先完成网页绑定');
});

test('SDK 按各自端点发现模型，完整保留权限字段并选中有权的账号', async t => {
  const rows = ['a', 'b'].map(id => ({ ...account, id, apiKey: 'fixture-' + id, baseUrl: baseUrl + '/' + id }));
  const ctx = context(rows);
  const blocked = { ...model, allowed: false, enabled: false, tier: 'Pro', quota: { remaining: 0 }, unavailableReason: 'tier' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const id = init.headers.Authorization.at(-1);
    assert.equal(url, baseUrl + '/' + id + '/models');
    return Response.json({ data: [id === 'a' ? blocked : model] });
  });
  const sdk = createOpenAIHttpPlugin({ id: 'demo', baseUrl: rows[0].baseUrl });
  assert.deepEqual((await sdk.models(ctx))[0], blocked);
  assert.equal((await sdk.execute(ctx, { model: 'm' })).status, 403);
  const [item] = await provider({ id: 'demo' }).models(ctx);
  assert.deepEqual(item.accountIds, ['b']);
  assert.equal(item.requiredTier, null);
  assert.equal(item.unavailableReason, null);
  const hybrid = webProvider({ id: 'demo', webUrl: baseUrl });
  assert.equal((await hybrid.execute(ctx, { accountId: 'a', model: 'm' })).status, 403);
  assert.equal((await hybrid.execute(ctx, { accountId: 'b', model: 'm' })).delegateHttp, true);
});

test('网页账号缺目录、空目录、版本不符、模型缺失或权限撤销都不能生成，轮询可继续', async () => {
  const row = { ...account, mode: 'web', profileId: 'p', sessionRevision: 'v2' };
  const ctx = context([row]);
  let calls = 0;
  const sdk = webProvider({ id: 'demo', webUrl: baseUrl, discoverModels: () => [model],
    execute: () => { calls++; return { status: 200 }; } });
  const invoke = task => sdk.execute(ctx, { accountId: 'a', model: 'm', task });
  for (const [version, cached] of [['v2', undefined], ['v2', []], ['v1', [model]], ['v2', [{ id: 'other' }]],
    ['v2', [{ ...model, allowed: false }]]]) {
    row.discoveryRevision = version;
    row.cachedModels = cached;
    assert.equal((await invoke()).status, 403);
  }
  assert.equal(calls, 0);
  assert.equal((await invoke('task')).status, 200);
  await sdk.models(ctx);
  assert.equal((await invoke()).status, 200);
  assert.equal(calls, 2);
});

test('静态目录无证据禁止回退，A 要求 Pro 不污染 B，路由传递排序后的完整合法候选', async t => {
  const rows = ['a', 'b', 'c'].map(id => ({ ...account, id }));
  const ctx = context(rows);
  let models = [model];
  const calls = [];
  const app = router(async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return [{ id: 'demo2api', running: true }];
    if (action === 'models') return models;
    if (action === 'execute') { calls.push(args); return { status: 200, body: {} }; }
    assert.fail(action);
  }, ctx.store.read, () => assert.fail()).createApp();
  t.after(() => app.close());
  const headers = { authorization: 'Bearer fixture' };
  const post = () => app.inject({ method: 'POST', url: '/v1/chat/completions', headers, payload: { model: 'demo/m' } });
  assert.equal((await post()).statusCode, 403);
  assert.equal(calls.length, 0);
  const directory = await app.inject({ url: '/v1/models', headers });
  assert.match(directory.json().data[0].unavailableReason, /权限/);
  models = [{ ...model, requiredTier: 'Pro', accountOptions: [
    { accountId: 'a', requiredTier: 'Pro' }, { accountId: 'c', requiredTier: null, quotaState: 'low' },
    { accountId: 'b', requiredTier: null }, { accountId: 'deleted' },
  ] }];
  assert.equal((await post()).statusCode, 200);
  assert.equal(calls[0].accountId, 'b');
  assert.deepEqual(calls[0].accountIds, ['b', 'c']);
});

function fixture(t, respond, { http = false, mismatch = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'pg-entitlement-'));
  const rows = ['a', 'b', 'c', 'd'].map(id => http
    ? { ...account, id, apiKey: 'fixture-' + id, baseUrl }
    : { ...account, id, mode: 'web', profileId: id, sessionRevision: '1', discoveryRevision: '1', cachedModels: [model] });
  const ctx = context(rows);
  ctx.store.save('plugins', { demo: { enabled: true, current: { runtime: { type: 'openai-http', baseUrl } } } });
  const calls = [];
  const health = new HealthTracker();
  const host = { has: () => !http, async callPlugin(_, action, args) {
    if (action === 'endpoint') return { mode: 'web', accountId: mismatch ? 'd' : args.accountId, baseUrl };
    assert.equal(action, 'execute');
    calls.push(args);
    return respond(args, calls.length);
  } };
  if (http) t.mock.method(globalThis, 'fetch', async (url, init) => {
    const args = { accountId: init.headers.Authorization.at(-1), url, init };
    calls.push(args);
    return respond(args, calls.length);
  });
  const run = executor(home, host, ctx.store.read, health);
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const execute = (extra, chunk) => run('execute', { principal: 'desktop', product: 'demo', external: true, model: 'm',
    accountId: 'a', accountIds: ['a', 'b', 'c', 'd'], kind: 'video', requestId: 'once', body: { model: 'm' },
    port: 0, ...extra }, chunk);
  return { calls, health, rows, execute, run };
}

for (const status of [429, 403]) {
  test('网页明确拒绝 ' + status + ' 后换号，同一幂等任务只建单一次且后续轮询固定账号', async t => {
    const { calls, execute, health } = fixture(t, (args, n) => n === 1
      ? { status, submissionState: 'rejected', body: { code: status === 403 ? 'ACCOUNT_MODEL_UNAUTHORIZED' : 'RATE_LIMITED' }, retryAfterMs: 3000 }
      : args.task ? { status: 200, state: 'succeeded', body: {} }
        : { status: 202, state: 'processing', remote: 'upstream' });
    const result = await execute();
    assert.equal(result.body.status, 'processing');
    assert.equal((await execute()).body.id, result.body.id);
    assert.equal(calls[0].runId, calls[1].runId);
    assert.ok(health.isCooling({ modelId: 'demo/m', accountId: 'a' }));
    assert.equal(health.isCooling({ modelId: 'demo/m', accountId: 'b' }), false);
    assert.equal(health.scheduler.snapshot('demo', 'a').busy, false);
    assert.equal((await execute({ task: result.body.id, requestId: undefined })).body.status, 'succeeded');
    assert.deepEqual(calls.map(c => c.accountId), ['a', 'b', 'b']);
    assert.equal(calls[2].remote, 'upstream');
  });
}

test('租约冲突不提交，HTTP 403 和 429 后切换账号，幂等键保持一致且总次数受限', async t => {
  const { calls, execute, health } = fixture(t, (_, n) => Response.json({ error: { code: 'permission_denied' } },
    { status: n === 1 ? 403 : 429 }), { http: true });
  const lease = health.scheduler.acquireAccountLease('demo', 'a');
  assert.equal((await execute()).status, 429);
  assert.deepEqual(calls.map(c => c.accountId), ['b', 'c']);
  assert.ok(calls.every(c => c.init.headers['Idempotency-Key'] === 'once'));
  assert.equal((await execute()).body.status, 'failed');
  assert.equal(calls.length, 2);
  health.scheduler.releaseAccountLease(lease);
});

test('HTTP 限流后切换成功，已受理的任务不得再次提交', async t => {
  const { calls, execute } = fixture(t, (_, n) => n === 1
    ? Response.json({ error: 'rate limit' }, { status: 429, headers: { 'retry-after': '5' } })
    : Response.json({ id: 'job', status: 'queued' }), { http: true });
  const result = await execute();
  assert.equal(result.body.status, 'processing');
  assert.equal((await execute()).body.id, result.body.id);
  assert.deepEqual(calls.map(c => c.accountId), ['a', 'b']);
});

test('端点返回其他账号时禁止派发', async t => {
  const { execute, calls } = fixture(t, () => assert.fail(), { mismatch: true });
  assert.equal((await execute()).body.code, 'ACCOUNT_MISMATCH');
  assert.equal(calls.length, 0);
});

test('执行前复核网页缓存及当前档位，版本不符或者降级必须拒绝', async t => {
  const { execute, rows, calls } = fixture(t, () => assert.fail());
  rows[0].sessionRevision = '2';
  assert.equal((await execute()).status, 403);
  rows[0].discoveryRevision = '2';
  rows[0].cachedModels = [{ ...model, requiredTier: 'Pro' }];
  assert.equal((await execute()).status, 403);
  assert.equal(calls.length, 0);
});

for (const [name, response] of [
  ['结果未知', { status: 429, state: 'unknown' }],
  ['明确不确定的错误消息', { status: 429, body: { error: { code: 'RATE_LIMITED', message: 'submission unknown' } } }],
  ['额度耗尽', { status: 429, body: { error: { code: 'insufficient_quota' } } }],
  ...['accepted', 'submitted', 'remote', 'remoteId', 'task_id', 'taskId', 'chunks', 'streamStarted'].map(key =>
    ['拒绝响应同时包含 ' + key, { status: 429, retryable: true, submissionState: 'rejected',
      [key]: key === 'chunks' ? ['first'] : true }]),
  ['拒绝响应嵌套远端任务号', { status: 403, retryable: true, body: { submissionState: 'rejected', error: { taskId: 'job' } } }],
  ['远端已受理', { status: 429, remote: 'accepted' }],
  ['已有流式内容', { status: 429, chunks: ['data: first'] }],
  ['明确不允许重试', { status: 429, retryable: false }],
  ['验证风控', { status: 403, body: { code: 'VERIFICATION_REQUIRED' } }],
  ['非权限拒绝', { status: 403, body: { code: 'CONTENT_POLICY' } }],
  ['上游错误', { status: 503 }],
]) {
  test(name + '时禁止换号重发', async t => {
    const { execute, calls } = fixture(t, () => response);
    assert.equal((await execute()).status, response.status);
    await execute();
    assert.equal(calls.length, 1);
  });
}

test('SSE 首帧发出后连接断开，禁止重发', async t => {
  const { execute, calls } = fixture(t, () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('data: first\n\n')); },
    pull(controller) { controller.error(Error('stream interrupted')); },
  }), { headers: { 'content-type': 'text/event-stream' } }), { http: true });
  const chunks = [];
  await assert.rejects(execute({ kind: 'chat', body: { model: 'm', stream: true } }, part => chunks.push(part.toString())),
    /stream interrupted/);
  assert.deepEqual(chunks, ['data: first\n\n']);
  assert.equal(calls.length, 1);
});

test('绑定报价即使收到明确限流也只提交给绑定账号', async t => {
  const { execute, calls } = fixture(t, () => new Response(null, { status: 429 }), { http: true });
  const quote = { accountId: 'a', baseUrl, expiresAt: Date.now() + 60000,
    keyHash: createHash('sha256').update('fixture-a').digest('hex') };
  assert.equal((await execute({ quote })).status, 429);
  assert.deepEqual(calls.map(c => c.accountId), ['a']);
});

test('同请求最多尝试三个不同账号，最后一次失败也会释放租约', async t => {
  const { execute, calls, health } = fixture(t, () => ({ status: 429, body: { code: 'RATE_LIMIT' } }));
  assert.equal((await execute({ accountIds: ['a', 'a', 'b', 'c', 'd'] })).status, 429);
  assert.deepEqual(calls.map(c => c.accountId), ['a', 'b', 'c']);
  assert.equal((await execute()).body.status, 'failed');
  for (const { accountId } of calls) assert.equal(health.scheduler.snapshot('demo', accountId).busy, false);
});

test('HTTP 拒绝体同时给出远端任务号时保持未知，不得二次派发', async t => {
  const { execute, calls } = fixture(t, () => Response.json({ submissionState: 'rejected', task_id: 'remote', error: 'rate limited' },
    { status: 429 }), { http: true });
  assert.equal((await execute()).status, 429);
  assert.equal((await execute()).body.status, 'unknown');
  assert.equal(calls.length, 1);
});

test('HTTP 429 错误消息或响应头带任务号时不得换号重发', async t => {
  for (const respond of [
    () => Response.json({ error: { message: 'Too many requests. task_id=task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID: task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'failed {"task_id":"task-A"}' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. ' + JSON.stringify({ body: JSON.stringify({ task_id: 'task-A' }) }) } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID：task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'failed {"task":{"id":"task-A"}}' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. task_id=_task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID: -task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID: #123' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. Task ID: /tasks/task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. upstreamTaskId: task-A' } }, { status: 429 }),
    () => Response.json({ error: { message: 'Too many requests. [upstream {"task":{"id":"task-A"}}]' } }, { status: 429 }),
    () => Response.json({ error: { upstreamTaskId: 'task-A', message: 'Too many requests.' } }, { status: 429 }),
    () => new Response('Too many requests', { status: 429, headers: { 'X-Task-Id': 'task-A' } }),
    () => new Response('Too many requests', { status: 429, headers: { Location: 'https://demo.invalid/tasks/task-A' } }),
  ]) {
    const { execute, calls } = fixture(t, respond, { http: true });
    assert.equal((await execute()).status, 429);
    assert.equal((await execute()).body.status, 'unknown');
    assert.equal(calls.length, 1);
  }
});

test('代码插件 429 响应头或错误消息带任务号时不得换号重发', async t => {
  for (const response of [
    { status: 429, headers: { 'X-Task-Id': 'task-A' }, body: { error: 'rate limited' } },
    { status: 429, headers: { Location: '/tasks/task-A' }, body: { error: 'rate limited' } },
    { status: 429, body: { error: { message: 'Task ID: task-A' } } },
    { status: 429, body: { error: { message: 'failed {"task_id":"task-A"}' } } },
    { status: 429, body: { error: { message: 'Too many requests. ' + JSON.stringify({ body: JSON.stringify({ task_id: 'task-A' }) }) } } },
    { status: 429, body: { error: { message: 'Too many requests. Task ID task-A' } } },
    { status: 429, body: { error: { message: 'Too many requests. Task ID：task-A' } } },
    { status: 429, body: { error: { message: 'failed {"task":{"id":"task-A"}}' } } },
    { status: 429, body: { error: { message: 'Too many requests. task_id=_task-A' } } },
    { status: 429, body: { error: { message: 'Too many requests. Task ID: -task-A' } } },
    { status: 429, body: { error: { message: 'Too many requests. Task ID: #123' } } },
    { status: 429, body: { error: { message: 'Too many requests. Task ID: /tasks/task-A' } } },
    { status: 429, body: { error: { message: 'Too many requests. upstreamTaskId: task-A' } } },
    { status: 429, body: { error: { message: 'Too many requests. [upstream {"task":{"id":"task-A"}}]' } } },
    { status: 429, body: { error: { upstreamTaskId: 'task-A', message: 'Too many requests.' } } },
  ]) {
    const { execute, calls } = fixture(t, () => response);
    assert.equal((await execute()).status, 429);
    assert.equal((await execute()).body.status, 'unknown');
    assert.equal(calls.length, 1);
  }
});

test('路由证据仅适用于同一模型和账号版本，密钥更新后不向上游提交', async t => {
  const { execute, rows, calls, health } = fixture(t, () => assert.fail(), { http: true });
  const { accountOptions } = rankAccounts('demo', { ...model, accountId: 'a' }, rows, health.scheduler, health);
  assert.equal((await execute({ accountOptions, model: 'other' })).status, 403);
  rows[0].revision = 'new';
  assert.equal((await execute({ accountOptions })).status, 403);
  assert.equal(calls.length, 0);
});

test('换号后的请求进行中，相同幂等键只回放同一任务', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { execute, calls } = fixture(t, async (args, n) => {
    if (n === 1) return { status: 403, body: { code: 'ACCOUNT_MODEL_UNAUTHORIZED' } };
    entered.resolve(args.runId);
    await release.promise;
    return { status: 202, remote: 'accepted', state: 'processing' };
  });
  const first = execute();
  const id = await entered.promise;
  try {
    assert.equal((await execute()).body.id, id);
    assert.equal(calls.length, 2);
  } finally { release.resolve(); }
  assert.equal((await first).body.id, id);
});

test('429 usage_pool_exhausted 自动切换至下一个账号，且仅冷却该模型不误伤同账号其他模型', async t => {
  const { execute, calls, health } = fixture(t, (args, n) =>
    n === 1
      ? {
          status: 429,
          retryable: true,
          cooldownScope: 'model',
          retryAfterMs: 300_000,
          body: { code: 'RATE_LIMITED', error: 'Grok Imagine 触发限流（usage_pool_exhausted）' },
        }
      : { status: 200, state: 'succeeded', body: { images: ['https://example.com/ok.png'] } },
  );
  const res = await execute({ accountId: 'a', accountIds: ['a', 'b'] });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.accountId), ['a', 'b']);
  assert.ok(health.remainingMs({ modelId: 'demo/m', accountId: 'a' }) > 0, '账号 a 在模型 m 上应进入模型级冷却');
  assert.equal(health.remainingMs({ modelId: 'demo/chat-1', accountId: 'a' }), 0, '账号 a 在其他模型 chat-1 上不应被冷却');
  assert.equal(health.scheduler.snapshot('demo', 'a').state, 'active', '账号 a 全局状态仍为 active');
});

test('插件显式声明 429 retryable:true 时，即使文案含「余额不足/风控」宿主也必须按协议切号', async t => {
  const { execute, calls, health } = fixture(t, (args, n) =>
    n === 1
      ? {
          status: 429,
          retryable: true,
          cooldownScope: 'account',
          retryAfterMs: 300_000,
          body: { code: 'AUTODL_LOW_BALANCE', retryable: true, error: 'AutoDL 余额不足且触发风控，请充值后重试。' },
        }
      : { status: 200, state: 'succeeded', body: { images: ['https://example.com/ok.png'] } },
  );
  const res = await execute({ accountId: 'a', accountIds: ['a', 'b'] });
  assert.equal(res.status, 200);
  assert.deepEqual(calls.map((c) => c.accountId), ['a', 'b']);
  assert.equal(health.scheduler.snapshot('demo', 'a').state, 'cooldown');
});

test('异步轮询未传 model 时自动从历史任务恢复纯模型 ID 传给插件', async t => {
  const { execute, calls } = fixture(t, (args, n) =>
    n === 1
      ? { status: 202, remote: 'remote-job-1', state: 'processing' }
      : { status: 200, state: 'succeeded', body: { videos: ['https://example.com/v.mp4'] } },
  );
  const submitted = await execute({ kind: 'video', model: 'm', body: { model: 'demo/m', prompt: 'hi' } });
  assert.equal(submitted.status, 202);
  const polled = await execute({ kind: 'video', task: submitted.body.id, requestId: undefined, model: undefined, body: {} });
  assert.equal(polled.status, 200);
  assert.equal(calls[1].model, 'm');
});

test('显式转写仅匹配同名模型，自动路由优先明确分类并兼容旧 audio 目录', async t => {
  const ctx = context([account]);
  const list = [{ id: 'whisper-large-v3-turbo', category: 'audio' }, { id: 'legacy-tts' }, { id: 'legacy-asr' },
    { id: 'voice', category: 'speech' }, { id: 'listen', category: 'transcribe' }];
  const app = router(async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return [{ id: 'demo2api', running: true }];
    if (action === 'models') return list.map(m => ({ ...m, accountId: 'a' }));
    if (action === 'execute') return { status: 200, body: { selected: args.model } };
    assert.fail(action);
  }, ctx.store.read, () => assert.fail()).createApp();
  t.after(() => app.close());
  const post = async (url, model) => (await app.inject({ method: 'POST', url: '/v1/audio/' + url,
    headers: { authorization: 'Bearer fixture' }, payload: { model } })).json().selected;
  assert.equal(await post('speech', 'auto/tts-best'), 'voice');
  assert.equal(await post('transcriptions', 'auto/transcribe-best'), 'listen');
  assert.equal(await post('transcriptions', 'whisper-large-v3-turbo'), 'whisper-large-v3-turbo');
  assert.equal(await post('transcriptions', 'unknown'), undefined);
  list.splice(3);
  assert.equal(await post('speech', 'auto/tts-best'), 'legacy-tts');
  assert.equal(await post('transcriptions', 'auto/transcribe-best'), 'whisper-large-v3-turbo');
  assert.equal(await post('transcriptions', 'legacy-asr'), 'legacy-asr');
});

test('指定转写模型停用或缺失时不改投其他服务，自动路由仍能选可用服务', async t => {
  const ctx = context([account]);
  ctx.store.save('plugins', { other: { enabled: true, current: { codePlugin: true, id: 'other', service: 'other' } } });
  ctx.store.save('ext-accounts/other', [account]);
  const calls = [];
  const models = [{ id: 'whisper-large-v3-turbo', category: 'audio', accountId: 'a', enabled: false }];
  const app = router(async (action, args) => {
    if (action === 'verify') return { principal: 'test' };
    if (action === 'status') return ['demo2api', 'other'].map(id => ({ id, running: true }));
    if (action === 'models') return args.product === 'demo' ? models
      : [{ id: 'different', category: 'transcribe', accountId: 'a' }];
    if (action === 'execute') { calls.push(args.product); return { status: 200, body: {} }; }
    assert.fail(action);
  }, ctx.store.read, () => assert.fail()).createApp();
  t.after(() => app.close());
  const post = model => app.inject({ method: 'POST', url: '/v1/audio/transcriptions',
    headers: { authorization: 'Bearer fixture' }, payload: { model } });
  assert.equal((await post('whisper-large-v3-turbo')).statusCode, 403);
  models.length = 0;
  assert.equal((await post('whisper-large-v3-turbo')).statusCode, 503);
  assert.deepEqual(calls, []);
  assert.equal((await post('auto/transcribe-best')).statusCode, 200);
  assert.deepEqual(calls, ['other']);
});

test('execution 独立于认证方式，无地址原生任务可轮询，显式 HTTP 优先于旧 mode', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-execution-'));
  const ctx = context([{ ...account, mode: 'api-key', apiKey: 'fixture' }]);
  let endpoint = { execution: 'plugin', accountId: 'a' };
  const native = [];
  const run = executor(home, {
    has: () => true,
    callPlugin(_, action, args) {
      if (action === 'endpoint') return endpoint;
      assert.equal(action, 'execute');
      native.push(args);
      return args.task ? { state: 'succeeded', body: { text: 'finished' } }
        : { state: 'processing', remote: 'job-1' };
    },
  }, ctx.store.read);
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const request = { principal: 'desktop', external: true, product: 'demo', accountId: 'a',
    model: 'm', kind: 'video', body: { model: 'demo/m' } };
  const pending = await run('execute', request);
  assert.equal(pending.body.status, 'processing');
  const done = await run('execute', { principal: 'desktop', task: pending.body.id, kind: 'video' });
  assert.equal(done.body.status, 'succeeded');
  assert.equal(native[1].remote, 'job-1');
  assert.equal(native[1].webRevision, undefined);
  endpoint = { execution: 'openai-http', mode: 'web', accountId: 'a', baseUrl, apiKey: 'fixture' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, baseUrl + '/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer fixture');
    return Response.json({ text: 'http' });
  });
  assert.equal((await run('execute', { ...request, kind: 'chat' })).body.text, 'http');
  assert.equal(native.length, 2);
});
