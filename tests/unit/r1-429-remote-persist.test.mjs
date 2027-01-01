import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const desktop = resolve(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: resolve(desktop, '../packages/gateway/src'),
    contents: "export * from './executor.ts'; export * from './task-checkpoint.ts'; export { HealthTracker } from './health.ts';",
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
  nodePaths: [join(desktop, 'node_modules')],
});
const mod = { exports: {} };
new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(require, mod, join(desktop, 'dist'));
const { executor, trustedRemoteFromRejection, persistableRemoteId, HealthTracker } = mod.exports;

const baseUrl = 'https://demo.invalid/v1';
const model = { id: 'm', category: 'video' };
const account = { id: 'a', tier: 'Free', enabled: true };

function context() {
  const rows = ['a', 'b'].map(id => ({
    ...account, id, apiKey: 'fixture-' + id, baseUrl, mode: 'web', profileId: id,
    sessionRevision: '1', discoveryRevision: '1', cachedModels: [model],
  }));
  const map = new Map([
    ['ext-accounts/demo', rows],
    ['plugins', { demo: { enabled: true, current: { runtime: { type: 'openai-http', baseUrl } } } }],
  ]);
  return { store: { read: k => map.get(k), save: (k, v) => map.set(k, v) } };
}

function jobRow(home, id) {
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    return db.prepare('SELECT id,account,model,remote,status FROM jobs WHERE id=?').get(id);
  } finally {
    db.close();
  }
}

function checkpointRow(home, id) {
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    return db.prepare('SELECT * FROM task_checkpoints WHERE job_id=?').get(id) ?? null;
  } finally {
    db.close();
  }
}

function openRun(home, host, health) {
  return executor(home, host, context().store.read, health);
}

function pluginHost(respond) {
  const calls = [];
  return {
    calls,
    has: () => true,
    async callPlugin(_, action, args) {
      if (action === 'endpoint') return { mode: 'web', accountId: args.accountId, baseUrl: 'plugin:demo' };
      calls.push(args);
      return respond(args, calls.length);
    },
  };
}

function submit(extra = {}) {
  return {
    principal: 'desktop', product: 'demo', external: true, model: 'm',
    accountId: 'a', accountIds: ['a', 'b'], kind: 'video', requestId: 'once',
    body: { model: 'demo/m', prompt: 'r1' }, port: 0, ...extra,
  };
}

test('结构化任务号校验拒绝 URL、路径、空白、转义和普通文本', () => {
  assert.equal(persistableRemoteId('task-A'), 'task-A');
  for (const value of ['', '.', '..', '  task-A  ', 'https://demo.invalid/tasks/task-A', '/tasks/task-A',
    'task A', 'task/A', 'task%2dA', 'task\\u002dA', 'task:A', 12, null, { id: 'task-A' }]) {
    assert.equal(persistableRemoteId(value), undefined);
  }
  assert.equal(trustedRemoteFromRejection({ headers: { 'X-Task-Id': 'task-A' } }), 'task-A');
  assert.equal(trustedRemoteFromRejection({ error: { upstreamTaskId: 'task-A' } }), 'task-A');
  assert.equal(trustedRemoteFromRejection({ remote: 'task-A' }), 'task-A');
  assert.equal(trustedRemoteFromRejection({ body: { remote: 'task-A' } }), 'task-A');
  assert.equal(trustedRemoteFromRejection({ body: { error: { upstreamTaskId: 'task-A' } } }), 'task-A');
  assert.equal(trustedRemoteFromRejection({ id: 'task-A' }), undefined);
  assert.equal(trustedRemoteFromRejection({ remote: ['task-A'] }), undefined);
  assert.equal(trustedRemoteFromRejection({ headers: { 'X-Task-Id': 'task-A', 'x-task-id': 'task-B' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ error: { taskId: 'task-A' }, body: { error: { taskId: 'task-B' } } }), undefined);
  assert.equal(trustedRemoteFromRejection({ error: { message: 'Task ID: task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ headers: { Location: 'https://demo.invalid/tasks/task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ headers: { Location: 'task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ headers: { Location: '/tasks/task-A' }, remote: '/tasks/task-A' }), undefined);
  assert.equal(trustedRemoteFromRejection({ metadata: { upstreamTaskId: 'task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ request: { remote: 'task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({ body: { metadata: { task_id: 'task-A' }, echo: { remote: 'task-A' } } }), undefined);
  assert.equal(trustedRemoteFromRejection({ damaged: true, headers: { 'X-Task-Id': 'task-A' } }), undefined);
  assert.equal(trustedRemoteFromRejection({
    headers: { 'X-Task-Id': 'task-A' }, remote: 'task-B',
  }), undefined);
});

for (const http of [false, true]) {
  const path = http ? 'HTTP' : '代码插件';

  test(path + ' 429 保存唯一可信任务号，重开后按原账号查询且只提交一次', async t => {
    const home = mkdtempSync(join(tmpdir(), 'pg-r1-'));
    const cases = http
      ? [
          ['X-Task-Id', () => new Response('Too many requests', { status: 429, headers: { 'X-Task-Id': 'task-A' } })],
          ['upstreamTaskId', () => Response.json({ error: { upstreamTaskId: 'task-A', message: 'Too many requests.' } }, { status: 429 })],
          ['remote', () => Response.json({ remote: 'task-A', error: 'rate limited' }, { status: 429 })],
        ]
      : [
          ['X-Task-Id', () => ({ status: 429, headers: { 'X-Task-Id': 'task-A' }, body: { error: 'rate limited' } })],
          ['upstreamTaskId', () => ({ status: 429, body: { error: { upstreamTaskId: 'task-A', message: 'Too many requests.' } } })],
          ['remote', () => ({ status: 429, remote: 'task-A', body: { error: 'rate limited' } })],
        ];
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

    for (const [name, reject] of cases) {
      const dir = join(home, name);
      mkdirSync(dir, { recursive: true });
      const calls = [];
      const host = pluginHost((args) => {
        calls.push(args);
        if (args.task) return { status: 200, state: 'succeeded', remote: args.remote, body: { videos: [] } };
        return reject();
      });
      if (http) {
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          const args = { accountId: init.headers.Authorization.at(-1), url: String(url), method: init.method };
          calls.push(args);
          if (init.method === 'GET') return Response.json({ status: 'succeeded', videos: [] });
          return reject();
        });
      }
      const health = new HealthTracker();
      let run = openRun(dir, http ? { has: () => false } : host, health);
      const first = await run('execute', submit({ requestId: name }));
      assert.equal(first.status, 429, name);
      assert.equal(typeof first.body.id, 'string', name + ' 首次异步响应应带本地任务号');
      assert.equal(first.localId, first.body.id);
      const saved = jobRow(dir, first.body.id);
      assert.equal(saved.status, 'unknown');
      assert.equal(saved.remote, 'task-A');
      assert.equal(saved.account, 'a');
      const ckpt = checkpointRow(dir, first.body.id);
      assert.equal(ckpt.remote, 'task-A');
      assert.equal(ckpt.account_id, 'a');
      assert.equal(ckpt.provider_model, 'm');
      const submits = () => calls.filter(item => http ? item.method === 'POST' : !item.task);
      assert.equal(submits().length, 1);
      assert.deepEqual(submits().map(item => item.accountId), ['a']);

      run.close();
      run = openRun(dir, http ? { has: () => false } : host, health);
      const polled = await run('execute', submit({ task: first.body.id, requestId: undefined, model: undefined, body: {} }));
      assert.equal(polled.body.status, 'succeeded', name);
      const queries = calls.filter(item => http ? item.method === 'GET' : item.task);
      assert.equal(queries.length, 1, name);
      assert.equal(queries[0].accountId, 'a');
      if (http) assert.match(queries[0].url, /\/task-A$/);
      else {
        assert.equal(queries[0].remote, 'task-A');
        assert.equal(queries[0].model, 'm');
      }
      assert.equal(submits().length, 1);
      run.close();
    }
  });

  test(path + ' 429 的文案、URL、路径、冲突编号和普通 id 不得猜测持久化', async t => {
    const home = mkdtempSync(join(tmpdir(), 'pg-r1-neg-'));
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
    const negatives = http
      ? [
          ['文案', () => Response.json({ error: { message: 'Too many requests. task_id=task-A' } }, { status: 429 })],
          ['URL', () => new Response('Too many requests', { status: 429, headers: { Location: 'https://demo.invalid/tasks/task-A' } })],
          ['路径', () => Response.json({ remote: '/tasks/task-A', error: 'rate limited' }, { status: 429 })],
          ['冲突', () => Response.json({ remote: 'task-B', error: 'rate limited' }, { status: 429, headers: { 'X-Task-Id': 'task-A' } })],
          ['普通id', () => Response.json({ id: 'task-A', error: 'rate limited' }, { status: 429 })],
          ['裸Location', () => new Response('Too many requests', { status: 429, headers: { Location: 'task-A' } })],
          ['metadata', () => Response.json({ metadata: { upstreamTaskId: 'task-A' }, error: 'rate limited' }, { status: 429 })],
          ['请求回显', () => Response.json({ request: { remote: 'task-A' }, error: 'rate limited' }, { status: 429 })],
          ['损坏JSON', () => new Response('{', { status: 429, headers: { 'content-type': 'application/json', 'X-Task-Id': 'task-A' } })],
          ['超长响应', () => new Response('x'.repeat(16_385), { status: 429, headers: { 'X-Task-Id': 'task-A' } })],
          ['非法转义', () => Response.json({ remote: 'task\\u002dA', error: 'rate limited' }, { status: 429 })],
        ]
      : [
          ['文案', () => ({ status: 429, body: { error: { message: 'Task ID: task-A' } } })],
          ['URL', () => ({ status: 429, headers: { Location: 'https://demo.invalid/tasks/task-A' }, body: { error: 'rate limited' } })],
          ['路径', () => ({ status: 429, headers: { Location: '/tasks/task-A' }, body: { error: 'rate limited' } })],
          ['冲突', () => ({ status: 429, remote: 'task-B', headers: { 'X-Task-Id': 'task-A' }, body: { error: 'rate limited' } })],
          ['普通id', () => ({ status: 429, body: { id: 'task-A', error: 'rate limited' } })],
          ['裸Location', () => ({ status: 429, headers: { Location: 'task-A' }, body: { error: 'rate limited' } })],
          ['metadata', () => ({ status: 429, metadata: { upstreamTaskId: 'task-A' }, body: { error: 'rate limited' } })],
          ['请求回显', () => ({ status: 429, body: { request: { remote: 'task-A' }, error: 'rate limited' } })],
          ['非法转义', () => ({ status: 429, remote: 'task%2dA', body: { error: 'rate limited' } })],
        ];

    for (const [name, reject] of negatives) {
      const calls = [];
      const host = pluginHost((args) => {
        calls.push(args);
        if (args.task) return { status: 200, state: 'succeeded', body: {} };
        return reject();
      });
      if (http) {
        t.mock.method(globalThis, 'fetch', async (url, init) => {
          calls.push({ accountId: init.headers.Authorization.at(-1), url: String(url), method: init.method });
          if (init.method === 'GET') return Response.json({ status: 'succeeded' });
          return reject();
        });
      }
      const dir = join(home, name);
      mkdirSync(dir, { recursive: true });
      let run = openRun(dir, http ? { has: () => false } : host, new HealthTracker());
      const first = await run('execute', submit({ requestId: name }));
      assert.equal(first.status, 429, name);
      assert.equal(typeof first.body.id, 'string', name);
      const saved = jobRow(dir, first.body.id);
      assert.equal(saved.status, 'unknown', name);
      assert.equal(saved.remote, null, name);
      assert.equal(checkpointRow(dir, first.body.id), null, name);
      const submits = () => calls.filter(item => http ? item.method === 'POST' : !item.task);
      assert.equal(submits().length, 1, name);
      assert.deepEqual(submits().map(item => item.accountId), ['a']);
      run.close();
      run = openRun(dir, http ? { has: () => false } : host, new HealthTracker());
      const replay = await run('execute', submit({ task: first.body.id, requestId: undefined, body: {} }));
      assert.equal(replay.body.status, 'unknown', name);
      assert.equal(calls.filter(item => http ? item.method === 'GET' : item.task).length, 0, name);
      assert.equal(submits().length, 1, name);
      run.close();
    }
  });
}

test('403 和 500 不写入远端号，也不改写原错误响应', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-r1-compat-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const pluginDir = join(home, 'plugin');
  mkdirSync(pluginDir, { recursive: true });
  const plugin = pluginHost(() => ({
    status: 403, headers: { 'X-Task-Id': 'task-A' }, body: { error: 'forbidden', id: 'upstream' },
  }));
  let run = openRun(pluginDir, plugin, new HealthTracker());
  const denied = await run('execute', submit({ requestId: 'deny' }));
  assert.equal(denied.status, 403);
  assert.equal(denied.body.id, 'upstream');
  assert.equal(denied.localId, undefined);
  const deniedDb = new DatabaseSync(join(pluginDir, 'tasks.db'));
  assert.equal(deniedDb.prepare('SELECT remote FROM jobs').get().remote, null);
  deniedDb.close();
  run.close();

  const httpDir = join(home, 'http');
  mkdirSync(httpDir, { recursive: true });
  t.mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 500, headers: { 'X-Task-Id': 'task-A' } }));
  run = openRun(httpDir, { has: () => false }, new HealthTracker());
  const failed = await run('execute', submit({ requestId: 'boom' }));
  assert.equal(failed.status, 500);
  assert.equal(failed.body.id, undefined);
  assert.equal(failed.localId, undefined);
  const failedDb = new DatabaseSync(join(httpDir, 'tasks.db'));
  assert.equal(failedDb.prepare('SELECT remote FROM jobs').get().remote, null);
  failedDb.close();
  run.close();
});

test('同步 429 不附加本地任务号', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-r1-sync-'));
  t.mock.method(globalThis, 'fetch', async () => new Response('Too many requests', {
    status: 429, headers: { 'X-Task-Id': 'task-A' },
  }));
  const run = openRun(home, { has: () => false }, new HealthTracker());
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const result = await run('execute', submit({ kind: 'chat', requestId: undefined, body: { model: 'm' } }));
  assert.equal(result.status, 429);
  assert.equal(result.body.id, undefined);
  assert.equal(result.localId, undefined);
});

test('提交中已有远端号时 429 不得覆盖', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-r1-keep-'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const host = pluginHost(async (args) => {
    if (args.task) return { status: 200, state: 'succeeded', remote: args.remote, body: {} };
    entered.resolve(args.runId);
    await release.promise;
    return { status: 429, remote: 'task-B', headers: { 'X-Task-Id': 'task-B' }, body: { error: 'rate limited' } };
  });
  const run = openRun(home, host, new HealthTracker());
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const pending = run('execute', submit({ requestId: 'keep' }));
  const jobId = await entered.promise;
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.prepare("UPDATE jobs SET remote=? WHERE id=? AND status='submitting'").run('kept-remote', jobId);
  db.close();
  release.resolve();
  const first = await pending;
  assert.equal(first.status, 429);
  assert.equal(jobRow(home, jobId).remote, 'kept-remote');
});
