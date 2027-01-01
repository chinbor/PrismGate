import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(join(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath, extra = {}) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    logOverride: { 'empty-import-meta': 'silent' },
    nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
    ...extra,
  });
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', out.outputFiles[0].text)(
    desktopRequire,
    mod,
    join(desktopDir, 'dist'),
  );
  return mod.exports;
}

const executorMod = await loadTsModule('packages/gateway/src/executor.ts');
const checkpointMod = await loadTsModule('packages/gateway/src/task-checkpoint.ts');
const codeInstallMod = await loadTsModule('packages/gateway/src/code-install.ts');

const { assertFailoverContract } = await import('../../packages/plugin-sdk/testing.mjs');
const { PluginHost, redactLogText } = await loadTsModule('packages/gateway/src/plugin-host.ts');
const { router } = await loadTsModule('packages/gateway/src/routes.ts');
const { bundleDigest } = await import('../../packages/plugin-sdk/validation.mjs');

const sandbox = mkdtempSync(join(tmpdir(), 'prismgate-p1-durable-'));
after(() => rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }));
const localPlugins = join(sandbox, 'plugins');
mkdirSync(localPlugins, { recursive: true });
const packagesBundle = await build({
  entryPoints: [join(root, 'packages/gateway/src/packages.ts')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
  define: { 'process.env.PRISMGATE_PLUGINS_DIR': JSON.stringify(localPlugins) },
});
const packagesEntry = join(sandbox, 'packages.cjs');
writeFileSync(packagesEntry, packagesBundle.outputFiles[0].contents);
const packagesMod = createRequire(import.meta.url)(packagesEntry);

const { executor } = executorMod;
const { listActiveCheckpoints } = checkpointMod;
const { createCodeInstaller } = codeInstallMod;
const { migrateLegacyOfficialPlugins, recordUninstalledPlugin, readUninstalledPlugins } = packagesMod;

function pluginHostFixture(respond) {
  const calls = [];
  return {
    calls,
    has: () => true,
    async callPlugin(_, action, args) {
      if (action === 'endpoint') return { mode: 'web', accountId: args.accountId || 'a', baseUrl: 'plugin:demo' };
      if (action === 'execute') {
        calls.push(args);
        return respond(args, calls.length);
      }
      return {};
    },
  };
}

function openExecutor(home, host) {
  return executor(home, host, () => null);
}

function checkpointRow(home, jobId) {
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    return db.prepare('SELECT * FROM task_checkpoints WHERE job_id=?').get(jobId) ?? null;
  } finally {
    db.close();
  }
}

test('异步任务 202 落盘检查点，进程重启后按检查点恢复纯模型 ID 并在终态清理', async (t) => {
  const home = mkdtempSync(join(sandbox, 'jobs-'));
  const host = pluginHostFixture((args) =>
    args.task
      ? { status: 200, state: 'succeeded', body: { videos: [] } }
      : { status: 202, state: 'processing', remote: 'upstream-202' },
  );
  let run = openExecutor(home, host);
  t.after(() => {
    try { run.close(); } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const submitted = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    model: 'clip-v1',
    accountId: 'a',
    kind: 'video',
    requestId: 'durable-1',
    body: { model: 'clip-v1', prompt: 'checkpoint' },
    port: 0,
  });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.body.status, 'processing');
  const jobId = submitted.body.id;
  const saved = checkpointRow(home, jobId);
  assert.ok(saved, '收到 202/remote 后应写入 task_checkpoints');
  assert.equal(saved.product, 'demo');
  assert.equal(saved.account_id, 'a');
  assert.equal(saved.provider_model, 'clip-v1');
  assert.equal(saved.remote, 'upstream-202');
  assert.equal(saved.origin, 'plugin:demo');
  assert.deepEqual(listActiveCheckpoints('demo', home).map((row) => row.job_id), [jobId]);

  run.close();
  const drifted = new DatabaseSync(join(home, 'tasks.db'));
  drifted.prepare('UPDATE jobs SET model=? WHERE id=?').run('legacy2api/clip-v1', jobId);
  drifted.close();

  run = openExecutor(home, host);
  const polled = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    task: jobId,
    kind: 'video',
    port: 0,
  });
  assert.equal(polled.body.status, 'succeeded');
  const pollCall = host.calls.find((item) => item.task === jobId);
  assert.ok(pollCall, '重启后应继续轮询原任务');
  assert.equal(pollCall.model, 'clip-v1');
  assert.equal(pollCall.remote, 'upstream-202');
  assert.equal(checkpointRow(home, jobId), null);
  assert.deepEqual(listActiveCheckpoints('demo', home), []);
});

test('旧服务前缀任务在缺少检查点时仍能恢复纯模型 ID', async (t) => {
  const home = mkdtempSync(join(sandbox, 'prefix-'));
  const host = pluginHostFixture((args) =>
    args.task
      ? { status: 200, state: 'succeeded', body: { videos: [] } }
      : { status: 202, state: 'processing', remote: 'upstream-prefix' },
  );
  const run = openExecutor(home, host);
  t.after(() => {
    run.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const submitted = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    model: 'clip-v2',
    accountId: 'a',
    kind: 'video',
    requestId: 'prefix-1',
    body: { model: 'clip-v2' },
    port: 0,
  });
  const jobId = submitted.body.id;
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.prepare('DELETE FROM task_checkpoints WHERE job_id=?').run(jobId);
  db.prepare('UPDATE jobs SET model=? WHERE id=?').run('legacy2api/clip-v2', jobId);
  db.close();

  const polled = await run('execute', {
    principal: 'desktop',
    task: jobId,
    kind: 'video',
    port: 0,
  });
  assert.equal(polled.body.status, 'succeeded');
  assert.equal(host.calls.at(-1).model, 'clip-v2');
});

function communityPayload(id, version) {
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  return {
    id,
    version,
    codePlugin: true,
    entry: 'index.mjs',
    fileList: files,
    bundleSha256: 'unused',
    packageName: id,
    service: 'extension-' + id,
    bundleFiles: {
      'README.md': `# ${id} ${version}`,
      'prism-plugin.json': JSON.stringify({ id, version }),
      'index.mjs': `export default () => ({ version: ${JSON.stringify(version)} });`,
    },
  };
}

test('用户卸载插件后，历史网页会话迁移不得自动装回', async (t) => {
  const home = mkdtempSync(join(sandbox, 'migrate-'));
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  db.exec('CREATE TABLE config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const put = (key, data) => db.prepare('INSERT INTO config VALUES(?,?)').run(key, JSON.stringify(data));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const commit = 'a'.repeat(40);
  const version = '1.0.0';
  const registry = JSON.stringify({
    community: [],
    official: ['flow'].map((id) => ({
      id, version, kind: 'git', commit, spec: 'https://github.com/prismgate-dev/prismgate-plugin-' + id,
    })),
  });
  const files = (id) => ({
    'package.json': JSON.stringify({
      name: '@prismgate/plugin-' + id, version, prismGate: { manifest: './prism-plugin.json' },
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
    }),
    'prism-plugin.json': JSON.stringify({
      id, version, name: id, adapter: id, protocolVersion: 1, accountDriver: 'web',
      capabilities: ['text'], entry: 'index.mjs',
    }),
    'README.md': '# ' + id,
    'index.mjs': 'export default () => ({});',
  });
  const env = {
    PRISMGATE_REGISTRY_DISABLED: '0',
    PRISMGATE_REGISTRY_URL: 'https://example.invalid/registry.json',
    PRISMGATE_REGISTRY_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    if (String(url).endsWith('/registry.json')) return new Response(registry);
    if (String(url).endsWith('/registry.sig')) {
      return Response.json({
        signature: sign(null, Buffer.from(registry), privateKey).toString('base64'),
      });
    }
    const id = String(url).match(/prismgate-plugin-([a-z]+)/)?.[1];
    if (String(url).includes('/commits/')) return Response.json({ sha: commit });
    if (String(url).startsWith('https://api.github.com/')) return Response.json({ default_branch: 'main' });
    const file = id ? files(id)[String(url).split('/').at(-1)] : null;
    return file ? new Response(file) : new Response(null, { status: 404 });
  });

  writeFileSync(join(home, 'web-profiles.json'), JSON.stringify([{ product: 'flow', partition: 'persist: leftover' }]));
  recordUninstalledPlugin(db, 'flow');
  assert.deepEqual(readUninstalledPlugins(db), ['flow']);
  const mounted = new Set();
  await migrateLegacyOfficialPlugins({
    home,
    db,
    pluginHost: {
      has: (id) => mounted.has(id),
      unregisterExternal: async (id) => mounted.delete(id),
      registerExternal: (item) => mounted.add(item.id),
    },
  });
  assert.equal(requests.length, 0);
  assert.deepEqual([...mounted], []);
  assert.equal(db.prepare("SELECT value FROM config WHERE id='plugins'").get(), undefined);
  assert.equal(readFileSync(join(home, 'web-profiles.json'), 'utf8').includes('flow'), true);
});

const submit = {
  principal: 'desktop', product: 'demo', external: true, model: 'org/clip', accountId: 'a',
  kind: 'video', requestId: 'once', body: { model: 'org/clip' }, port: 0,
};
function jobsFixture(t, respond) {
  const home = mkdtempSync(join(sandbox, 'state-'));
  const host = pluginHostFixture(respond);
  const run = openExecutor(home, host);
  const db = new DatabaseSync(join(home, 'tasks.db'));
  t.after(() => { db.close(); run.close(); });
  return { host, db, run, home };
}
const refused = body => ({ status: 429, retryable: true, submissionState: 'rejected', body });
for (const body of [
  { data: { task_id: 'job' } }, { result: { accepted: true } }, { data: [{ url: 'media' }] },
  { data: ['out'] }, { result: { text: 'output' } }, { videos: ['out'] }, { outputs: [{ b64_json: 'data' }] }, { result: { jobId: 'job' } },
  { data: { state: 'success' } }, { result: { status: 'in_progress' } },
  { error: { result: { state: 'processing' } } }, { choices: [{ message: { content: 'text' } }] },
  { data: Array(600).fill({}) }, { details: { retryable: false } },
]) {
  test('嵌套受理、输出、遍历超限或禁止重试时不换号 ' + JSON.stringify(body).slice(0, 50), async t => {
    const { host, run } = jobsFixture(t, () => refused(body));
    const request = { ...submit, accountIds: ['a', 'b'] };
    await run('execute', request);
    assert.deepEqual(host.calls.map(call => call.accountId), ['a']);
    if (!body.details) assert.equal((await run('execute', request)).body.status, 'unknown');
    assert.throws(() => assertFailoverContract(refused(body)));
  });
}
test('SDK 单独拒绝嵌套受理证据，普通请求和跟踪 ID 仍可换号', async t => {
  const rejection = refused({ request_id: 'request', traceId: 'trace', request: { id: 'request' }, trace: { id: 'trace' } });
  assertFailoverContract(rejection);
  const { host, run } = jobsFixture(t, (_, n) => n === 1 ? rejection : { status: 200, body: {} });
  await run('execute', { ...submit, accountIds: ['a', 'b'] });
  assert.deepEqual(host.calls.map(call => call.accountId), ['a', 'b']);
  assert.throws(() => assertFailoverContract(refused({ data: { taskId: 'job' } })));
});

const processing = { status: 202, state: 'processing', remote: 'remote' };
test('202 缺省 processing，明确终态优先，保留带斜线的模型', async t => {
  const { run, home } = jobsFixture(t, a => a.task ? { status: 202, state: 'completed' } : { status: 202, remote: 'r' });
  const { body } = await run('execute', submit);
  assert.equal(body.status, 'processing');
  assert.equal(checkpointRow(home, body.id).provider_model, 'org/clip');
  assert.equal((await run('execute', { ...submit, requestId: '', task: body.id })).body.status, 'succeeded');
  assert.equal(checkpointRow(home, body.id), null);
});
test('取消与迟到轮询竞争，检查点不能复活', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { run, home } = jobsFixture(t, a => {
    if (!a.task) return processing;
    entered.resolve();
    return release.promise;
  });
  const { body: { id } } = await run('execute', submit);
  const late = run('execute', { principal: 'desktop', kind: 'video', task: id });
  await entered.promise;
  await run('cancel', { id });
  release.resolve(processing);
  assert.equal((await late).body.status, 'cancelled');
  assert.equal(checkpointRow(home, id), null);
});
test('检查点写入或删除失败时回滚任务和远端号', async t => {
  const { db, run } = jobsFixture(t, () => processing);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON task_checkpoints BEGIN SELECT RAISE(ABORT,'inject'); END");
  await assert.rejects(run('execute', submit), /inject/);
  assert.equal(db.prepare('SELECT remote FROM jobs').get().remote, null);
  db.exec('DROP TRIGGER fail');
  const { body: { id } } = await run('execute', { ...submit, requestId: 'next', accountId: 'b' });
  db.exec("CREATE TRIGGER fail BEFORE DELETE ON task_checkpoints BEGIN SELECT RAISE(ABORT,'inject'); END");
  await assert.rejects(run('cancel', { id }), /inject/);
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(id).status, 'processing');
});
test('启动清理终态与孤儿检查点，恢复已受理任务，缺检查点保留组织名', async t => {
  const home = mkdtempSync(join(sandbox, 'crash-'));
  const host = pluginHostFixture(() => processing);
  let run = openExecutor(home, host);
  const { body: { id } } = await run('execute', submit);
  run.close();
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.exec("UPDATE jobs SET status='submitting'; INSERT INTO jobs(id,status) VALUES('done','cancelled')");
  for (const jobId of ['done', 'orphan']) checkpointMod.saveTaskCheckpoint(db, { jobId, product: 'demo' });
  db.prepare('DELETE FROM task_checkpoints WHERE job_id=?').run(id);
  run = openExecutor(home, host);
  t.after(() => { run.close(); db.close(); });
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(id).status, 'processing');
  assert.equal(db.prepare("SELECT count(*) n FROM task_checkpoints WHERE job_id IN ('done','orphan')").get().n, 0);
  await run('execute', { task: id, principal: 'desktop', kind: 'video' });
  assert.equal(host.calls.at(-1).model, 'org/clip');
  assert.equal(host.calls.at(-1).remote, 'remote');
  assert.equal(checkpointMod.recoverProviderModel('demo', 'org/clip'), 'org/clip');
});

const leak = 'apiKey=FAKE1 {"access_token":"FAKE2","refresh_token":"FAKE3","cookie":"FAKE4","authorization":"FAKE5","oauth_token":"FAKE13","access_key":"FAKE14"} ' +
  'https://example.invalid/?api_key=FAKE6&token=FAKE7 pgk-FAKE8 pgp1.demo.FAKE9 Bearer FAKE10\nCookie: sid=FAKE11; b=FAKE12 Cookie=sid=FAKE15; session=FAKE16';
test('日志和插件错误体递归脱敏，保留模型和 token 用量', async t => {
  const { run } = jobsFixture(t, () => refused({ error: { message: leak, nested: [{ apiKey: 'FAKE', 'X-Api-Key': 'FAKE' }] },
    model: 'org/token-model', usage: { total_tokens: 123, tokens: 456 } }));
  const { body } = await run('execute', submit);
  assert.doesNotMatch(JSON.stringify(body), /FAKE/);
  assert.doesNotMatch(redactLogText(leak), /FAKE/);
  assert.doesNotMatch(redactLogText(JSON.stringify({ nested: [{ cookie: [{ name: 'sid', value: 'FAKE' }] }] })), /FAKE/);
  assert.equal(body.model, 'org/token-model');
  assert.deepEqual(body.usage, { total_tokens: 123, tokens: 456 });
});

test('嵌套序列化错误中的凭据不得进入响应、任务库或幂等回放', async t => {
  const nested = JSON.stringify({
    body: JSON.stringify({
      oauth_token: 'FAKE_OAUTH',
      access_key: 'FAKE_ACCESS',
      Cookie: 'sid=FAKE_FIRST; second=FAKE_SECOND',
    }),
  });
  const { db, run } = jobsFixture(t, () => ({
    status: 200, state: 'failed', body: { error: { message: nested } },
  }));
  const first = await run('execute', submit);
  assert.doesNotMatch(JSON.stringify(first.body), /FAKE_/);
  const stored = db.prepare('SELECT result FROM jobs WHERE request=?').get('once');
  assert.doesNotMatch(String(stored?.result || ''), /FAKE_/);
  const replay = await run('execute', submit);
  assert.doesNotMatch(JSON.stringify(replay.body), /FAKE_/);
});

test('混合引号和带前缀的嵌套错误不得泄漏凭据', async t => {
  const nested = JSON.stringify({
    body: JSON.stringify({
      oauth_token: 'FAKE_OAUTH',
      access_key: 'FAKE_ACCESS',
      Cookie: 'sid=FAKE_FIRST; second=FAKE_SECOND',
    }),
  });
  for (const message of [
    'password="demo\' FAKE_PASSWORD"',
    'password="demo\\" FAKE_PASSWORD"',
    'Upstream: {"Cookie":"sid=a\'b; second=FAKE_SECOND"}',
    'Upstream: ' + JSON.stringify({ body: nested }),
    '[429] Upstream: ' + JSON.stringify(JSON.stringify(JSON.stringify({
      oauth_token: 'FAKE_OAUTH', access_key: 'FAKE_ACCESS', Cookie: 'sid=FAKE_FIRST; second=FAKE_SECOND',
    }))),
    'meta={} Upstream: ' + JSON.stringify(JSON.stringify(JSON.stringify({
      oauth_token: 'FAKE_OAUTH', access_key: 'FAKE_ACCESS', Cookie: 'sid=FAKE_FIRST; second=FAKE_SECOND',
    }))),
    'Upstream: ' + JSON.stringify(JSON.stringify('password="demo\\" FAKE_PASSWORD"')),
  ]) {
    const { db, run } = jobsFixture(t, () => ({
      status: 200, state: 'failed', body: { error: { message } },
    }));
    const request = { ...submit, requestId: message.slice(0, 24) };
    const first = await run('execute', request);
    assert.doesNotMatch(JSON.stringify(first.body), /FAKE_/);
    const stored = db.prepare('SELECT result FROM jobs WHERE request=?').get(request.requestId);
    assert.doesNotMatch(String(stored?.result || ''), /FAKE_/);
    const replay = await run('execute', request);
    assert.doesNotMatch(JSON.stringify(replay.body), /FAKE_/);
  }
});

test('结果未知且保留远端编号的任务可以继续查询', async t => {
  let polls = 0;
  const { db, run } = jobsFixture(t, (args) => {
    if (!args.task) return { status: 202, state: 'processing', remote: 'task-A' };
    polls++;
    return polls === 1
      ? { status: 200, state: 'unknown', remote: 'task-A', body: { error: 'upstream uncertain' } }
      : { status: 200, state: 'succeeded', remote: 'task-A', body: { videos: [] } };
  });
  const submitted = await run('execute', submit);
  assert.equal(submitted.body.status, 'processing');
  const unknown = await run('execute', { ...submit, task: submitted.body.id, requestId: undefined });
  assert.equal(unknown.body.status, 'unknown');
  assert.equal(db.prepare('SELECT status, remote FROM jobs WHERE id=?').get(submitted.body.id).remote, 'task-A');
  const recovered = await run('execute', { ...submit, task: submitted.body.id, requestId: undefined });
  assert.equal(recovered.body.status, 'succeeded');
  assert.equal(polls, 2);
});

test('结果未知且保留远端编号的任务可以取消', async t => {
  const { db, run } = jobsFixture(t, (args) => args.task
    ? { status: 200, state: 'unknown', remote: 'task-A', body: { error: 'upstream uncertain' } }
    : { status: 202, state: 'processing', remote: 'task-A' });
  const submitted = await run('execute', { ...submit, requestId: 'unknown-cancel' });
  await run('execute', { ...submit, task: submitted.body.id, requestId: undefined });
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(submitted.body.id).status, 'unknown');
  assert.equal(await run('cancel', { id: submitted.body.id }), true);
  assert.equal(db.prepare('SELECT status FROM jobs WHERE id=?').get(submitted.body.id).status, 'cancelled');
});

function httpFixture(t, respond) {
  const home = mkdtempSync(join(sandbox, 'http-'));
  const baseUrl = 'http://127.0.0.1:1/v1';
  const config = {
    plugins: { demo: { enabled: true, current: { id: 'demo', runtime: { type: 'openai-http', baseUrl } } } },
    'ext-accounts/demo': [{ id: 'a', enabled: true, apiKey: 'fixture', baseUrl }],
  };
  const read = key => config[key];
  const run = executor(home, { has: () => false, statusAll: () => [] }, read);
  const app = router(run, read, () => {}, undefined, () => false).createApp();
  t.after(async () => { await app.close(); run.close(); });
  t.mock.method(globalThis, 'fetch', async (url, options) => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: 'whisper', category: 'transcribe' }] }) : respond(url, options));
  return { run, app };
}

for (const mode of ['sync', 'async', 'failed']) {
  test('转写 HTTP 端点、幂等、查询和取消 ' + mode, async t => {
    let calls = 0;
    const request = globalThis.fetch;
    const { app, run } = httpFixture(t, (url, options) => {
      calls++;
      if (options.method === 'GET') {
        assert.match(url, /transcriptions\/remote$/);
        return Response.json({ text: 'done' });
      }
      if (mode === 'sync') return Response.json({ text: 'hello' });
      if (mode === 'failed') return Response.json({ error: 'FAKE' }, { status: 400 });
      return Response.json({ id: 'remote' }, { status: 202 });
    });
    const headers = { authorization: 'Bearer ' + await run('issueKey', { name: 'fixture' }), 'idempotency-key': 'demo' };
    const url = '/v1/audio/transcriptions';
    const post = () => app.inject({ url, method: 'POST', headers, payload: { model: 'demo/whisper' } });
    const first = await post();
    assert.equal(first.statusCode, { sync: 200, async: 202, failed: 400 }[mode], first.body);
    const replay = (await post()).json();
    assert.equal(calls, 1);
    assert.equal(replay.status, { sync: 'succeeded', async: 'processing', failed: 'failed' }[mode]);
    if (mode === 'failed') return;
    if (mode === 'sync') return assert.equal(replay.text, 'hello');
    const { taskContract: { idempotency } } = (await app.inject({ url: '/api/v1-gateway/capabilities', headers })).json();
    assert.ok(idempotency.endpoints.includes(url));
    headers['x-prism-scope'] = idempotency.scopeId;
    // 按键端点检查原始重复头，使用真实回环连接。
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    const lookup = await (await request(base + '/v1/idempotency/lookup?endpoint=' + encodeURIComponent(url), { headers })).json();
    assert.equal(lookup.taskId, replay.id);
    const polled = (await app.inject({ url: url + '/' + replay.id, headers })).json();
    assert.equal(polled.status, 'succeeded');
    assert.equal(polled.text, 'done');
    headers['idempotency-key'] = 'cancel';
    const next = (await post()).json();
    const cancel = await request(base + '/v1/idempotency/tasks/' + next.id + '/cancel?endpoint=' + encodeURIComponent(url),
      { method: 'POST', headers });
    assert.equal(cancel.status, 200, await cancel.text());
    assert.equal((await post()).json().status, 'cancelled');
  });
}

function livePayload(version = '1.0.0') {
  const id = 'drain-demo';
  const { bundleFiles, ...item } = communityPayload(id, version);
  Object.assign(item, { adapter: id, protocolVersion: 1, accountDriver: 'web' });
  bundleFiles['prism-plugin.json'] = JSON.stringify(item);
  bundleFiles['index.mjs'] = `
    import { spawn } from 'node:child_process';
    export default {
      id: 'drain-demo', status() { return { running: true }; },
      accounts() { return 'unexpected accounts'; },
      async execute(ctx, args) {
        if (args.fail) {
          console.error('apiKey=FAKE');
          throw Error('插件错误 refresh_token=FAKE');
        }
        if (args.spawn) {
          const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5500)'], {
            stdio: ['ignore', 1, 2], windowsHide: true,
          });
          return child.pid;
        }
        ctx.store.save('entered', true);
        if (args.hang) await new Promise(() => {});
        await new Promise(resolve => setTimeout(resolve, args.delay ?? 300));
        return { status: 202, remote: 'remote' };
      }
    };`;
  item.bundleSha256 = bundleDigest(item.fileList, bundleFiles);
  return { item, bundleFiles };
}
async function liveFixture(t, options = {}) {
  const home = mkdtempSync(join(sandbox, 'live-'));
  const installed = {};
  const entered = Promise.withResolvers();
  const host = new PluginHost({ ...options, home, pluginsRoot: home, read: key => key === 'plugins' ? installed : null,
    save: key => { if (key.endsWith('/entered')) entered.resolve(); } });
  t.after(() => host.close());
  const installer = createCodeInstaller({ home, pluginHost: host, products: [], saveCodeVersion() {} });
  const install = version => {
    const { item, bundleFiles } = livePayload(version);
    return installer.installCode(item, bundleFiles, installed);
  };
  await install('1.0.0');
  return { home, installed, install, host, entered: entered.promise, installer, id: 'drain-demo' };
}

test('真实宿主升级等待已接收 RPC，排空期间拒绝新请求，冷插件不启动', { timeout: 15000 }, async t => {
  const { home, install, host, entered, id } = await liveFixture(t);
  await install('1.1.0');
  assert.equal(host.getLogs(id).length, 0);
  const db = new DatabaseSync(join(home, 'tasks.db'));
  checkpointMod.saveTaskCheckpoint(db, { jobId: 'job', product: id, remote: 'r' });
  db.close();
  const request = host.callPlugin(id, 'execute').catch(e => e.message);
  await entered;
  const upgrading = install('1.2.0');
  const during = host.callPlugin(id, 'status').then(() => true, () => false);
  await upgrading;
  assert.deepEqual(await request, { status: 202, remote: 'remote' });
  assert.equal(await during, false);
  assert.equal(listActiveCheckpoints(id, home).length, 1);
  assert.ok((await host.callPlugin(id, 'status')).running);
});
for (const mode of ['升级', '热重载']) test(`真实宿主${mode}不会中断超过 2 秒的在途生成`, { timeout: 15000 }, async t => {
  const { install, host, entered, id } = await liveFixture(t);
  const request = host.callPlugin(id, 'execute', { delay: 2600 }).catch(e => e.message);
  await entered;
  if (mode === '升级') await install('1.1.0');
  else {
    await host.loadOne(id, true);
    assert.ok((await host.callPlugin(id, 'status')).running);
  }
  assert.deepEqual(await request, { status: 202, remote: 'remote' });
});
test('真实宿主排空超时才结束挂起的子进程', { timeout: 15000 }, async t => {
  const { install, host, entered, id } = await liveFixture(t, { drainTimeoutMs: 2000 });
  const request = host.callPlugin(id, 'execute', { hang: true }).catch(e => e.message);
  await entered;
  const start = Date.now();
  await install('1.1.0');
  const elapsed = Date.now() - start;
  assert.ok(elapsed >= 1900 && elapsed < 5000, '排空耗时 ' + elapsed);
  assert.match(await request, /退出/);
  assert.ok(host.getLogs(id).some(e => e.message.includes('排空超时')));
});
test('未知 RPC 不会执行 accounts，插件 stderr 和 RPC 错误均脱敏', async t => {
  const { host, id } = await liveFixture(t);
  const proc = await host.loadOne(id);
  await assert.rejects(proc.invoke('invalid-method'), /不支持|未知/);
  await assert.rejects(host.callPlugin(id, 'execute', { fail: true }), e => !e.message.includes('FAKE'));
  await delay(50);
  assert.ok(host.getLogs(id).some(e => e.source === 'stderr'));
  assert.doesNotMatch(JSON.stringify(host.getLogs(id)), /FAKE/);
});
test('后代继承 stdio 不阻塞注销，Windows 一并终止后代', { timeout: 12000 }, async t => {
  const { host, id } = await liveFixture(t);
  const pid = await host.callPlugin(id, 'execute', { spawn: true });
  assert.ok(pid > 0);
  process.kill(pid, 0);
  const start = Date.now();
  await host.unregisterExternal(id);
  assert.ok(Date.now() - start < 3500, '不应等待子进程继承的管道关闭');
  if (process.platform === 'win32') assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
test('exit 已触发而 close 未到达时仍能完成宿主注销', async t => {
  const { host, id } = await liveFixture(t);
  const proc = await host.loadOne(id);
  // 确定性模拟后代长期占用管道，进程本身仍由真实宿主启动和终止。
  const listeners = proc.child.rawListeners('close');
  proc.child.removeAllListeners('close');
  const finished = host.unregisterExternal(id).then(() => true);
  const controller = new AbortController();
  const deadline = delay(3500, false, { signal: controller.signal });
  const ok = await Promise.race([finished, deadline]);
  controller.abort();
  if (!ok) for (const notify of listeners) notify.call(proc.child, 0, null);
  assert.ok(ok);
});
test('升级、上一版本和历史快照回滚均在卸载前复检宿主版本', async t => {
  const { host, id, installed, installer, install } = await liveFixture(t);
  await install('1.1.0');
  const { item, bundleFiles } = livePayload('2.0.0');
  item.minHostVersion = '999.0.0';
  await assert.rejects(installer.installCode(item, bundleFiles, installed), /版本/);
  installed[id].previous.minHostVersion = '999.0.0';
  await assert.rejects(installer.rollbackCode(id, installed), /版本/);
  const snap = installed[id].history[0];
  snap.item.minHostVersion = '999.0.0';
  await assert.rejects(installer.rollbackToVersion(id, { snapshotId: snap.snapshotId }, installed), /版本/);
  assert.equal(installed[id].current.version, '1.1.0');
  assert.ok(host.has(id));
});

test('事件进程畸形 JSON 返回错误帧并继续接收请求', { timeout: 5000 }, async t => {
  const proc = spawn(process.execPath, [join(root, 'packages/plugin-sdk/context.mjs')], { windowsHide: true });
  const exited = once(proc, 'exit');
  t.after(async () => { proc.stdin.end(); await exited; });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  proc.stdin.write('{\n{"jsonrpc":"2.0","id":42,"method":"invalid"}\n');
  const next = async () => JSON.parse((await lines.next()).value);
  assert.equal((await next()).error.code, -32700);
  assert.equal((await next()).error.code, -32601);
});

test('HTTP 首包后按数据重置空闲时限，超过总时长仍可持续输出，停滞才取消', async t => {
  let upstream, signal;
  const { run } = httpFixture(t, (_, options) => {
    signal = options.signal;
    return new Response(new ReadableStream({
      start(controller) {
        upstream = controller;
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const parts = [];
  const result = run('execute', { ...submit, kind: 'chat', body: { model: 'org/clip', stream: true } },
    data => parts.push(data.toString()));
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(65000);
    assert.ok(!signal.aborted);
    upstream.enqueue(Buffer.from('data: message\n\n'));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(parts.length, 3);
  t.mock.timers.tick(120001);
  if (!signal.aborted) upstream.close();
  await assert.rejects(result, /超时|timeout/i);
});

// 测试服务装配和实际 SQLite 状态，移除启动入口以免监听任何端口。
async function isolatedService(t, records = {}) {
  const home = mkdtempSync(join(sandbox, 'service-'));
  for (const record of Object.values(records)) {
    if (!record.current?.codePlugin) continue;
    const folder = join(home, 'installed-plugins', record.current.id);
    mkdirSync(folder, { recursive: true });
    for (const [name, text] of Object.entries(record.files)) writeFileSync(join(folder, name), text);
    delete record.files;
  }
  const seed = new DatabaseSync(join(home, 'gate.sqlite'));
  seed.exec('CREATE TABLE config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
  seed.prepare("INSERT INTO config VALUES ('plugins',?)").run(JSON.stringify(records));
  seed.close();
  const dir = join(root, 'packages/gateway/src');
  const [source, entry] = readFileSync(join(dir, 'service.ts'), 'utf8').split('async function start(');
  assert.ok(entry, '必须在网关监听端口之前截断测试入口');
  const service = await loadTsModule('', {
    entryPoints: [],
    stdin: { contents: source + '\nexport { gateway, db, pluginHost, kernel, eventBus, savePluginState, scanActiveJobs, read, run, releaseServiceLock };',
      loader: 'ts', resolveDir: dir },
    define: { 'process.env.PRISMGATE_NEXT_HOME': JSON.stringify(home),
      'process.env.PRISMGATE_PLUGINS_DIR': JSON.stringify(localPlugins), 'process.env.PRISMGATE_APP_VERSION': '"1.0.0"' },
    logLevel: 'error',
  });
  const tasks = new DatabaseSync(join(home, 'tasks.db'));
  t.after(async () => {
    await service.pluginHost.close(); tasks.close(); service.gateway.close(); service.db.close();
    // 单例锁在服务存活期间一直占用文件，Windows 上不释放就无法删除临时目录。
    service.releaseServiceLock();
  });
  return { ...service, tasks };
}
test('恢复时单独停用不兼容插件，保留原因且不影响其他插件', async t => {
  const record = (id, minHostVersion) => ({ enabled: true, current: { id, minHostVersion, runtime: { type: 'openai-http' } } });
  const { item, bundleFiles } = livePayload();
  bundleFiles['prism-plugin.json'] = JSON.stringify({ ...item, minHostVersion: '999.0.0' });
  item.bundleSha256 = bundleDigest(item.fileList, bundleFiles);
  const { read, pluginHost, run } = await isolatedService(t, {
    demo: record('demo', '999.0.0'), second: record('second', '1.0.0'),
    [item.id]: { enabled: true, current: item, files: bundleFiles },
  });
  assert.equal(pluginHost.has(item.id), false);
  await assert.rejects(run('toggle', { id: item.id }), /999/);
  const installed = read('plugins');
  assert.equal(installed.demo.enabled, false);
  assert.match(installed.demo.current.hostCompatReason, /999/);
  assert.equal(installed.second.enabled, true);
});
test('长期未查询的 processing 不永久阻断自动维护，仍保护资产且可继续查询', async t => {
  const { tasks, scanActiveJobs } = await isolatedService(t);
  tasks.prepare("INSERT INTO jobs(id,status,remote,created,updated,prompt) VALUES('stale','processing','r',1,1,'input')").run();
  tasks.prepare("INSERT INTO jobs(id,status,created) VALUES('legacy','processing',1)").run();
  assert.equal(scanActiveJobs(undefined, true), false);
  const protectedItems = [];
  assert.ok(scanActiveJobs(value => protectedItems.push(value)));
  assert.ok(protectedItems.includes('input'));
  assert.equal(tasks.prepare('SELECT status FROM jobs').get().status, 'processing');
  tasks.prepare('UPDATE jobs SET updated=?').run(Date.now() / 1000);
  assert.ok(scanActiveJobs(undefined, true));
});
test('事件对应落库任务，轮询异常可恢复，桌面刷新及并发查询只发布一次终态', async t => {
  const { pluginHost, eventBus, kernel, gateway } = await isolatedService(t);
  const events = [], hooks = [];
  t.mock.method(eventBus, 'publish', (type, payload) => events.push([type, payload.requestId]));
  t.mock.method(kernel, 'runHook', async (name, payload) => { hooks.push(name); return payload; });
  const fixture = pluginHostFixture((args, n) => {
    if (!args.task) return processing;
    if (n === 2) return { status: 503 };
    return { status: 200, state: 'succeeded' };
  });
  t.mock.method(pluginHost, 'has', fixture.has);
  t.mock.method(pluginHost, 'callPlugin', fixture.callPlugin);
  const { body: { id } } = await gateway('execute', submit);
  const query = () => gateway('execute', { principal: 'desktop', kind: 'video', task: id });
  assert.equal((await query()).status, 503);
  await Promise.all([gateway('refreshTask', { id }), query()]);
  const prior = hooks.slice();
  await query();
  assert.deepEqual(events, [['task.started', id], ['task.finished', id]]);
  assert.deepEqual(hooks, prior);
  assert.equal(hooks.filter(name => name === 'post-generate').length, 1);
  assert.ok(!hooks.includes('on-task-error'));
});
test('账号重复保存不派发，事件进程写回不回送自身，诊断导出不含凭据', async t => {
  const { savePluginState, pluginHost, run } = await isolatedService(t);
  const calls = [];
  const entries = ['demo', 'watcher'].map(id => ({ id, enabled: true, manifest: {
    codePlugin: true, contributes: { events: ['account.changed'] },
  } }));
  t.mock.method(pluginHost, 'eventSubscribers', () => entries);
  t.mock.method(pluginHost, 'invokeEvent', async id => { calls.push(id); });
  const key = 'ext-accounts/demo';
  savePluginState(key, [{ id: 'a', enabled: true }]);
  savePluginState(key, [{ enabled: true, id: 'a' }]);
  savePluginState(key, [{ id: 'a', enabled: false }], 'demo');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['demo', 'watcher', 'watcher']);
  t.mock.method(pluginHost, 'statusAll', async () => [{ id: 'demo', account: { summary: leak } }]);
  assert.doesNotMatch(JSON.stringify(await run('diagnostics', {})), /FAKE/);
});

test('任务查询错误和已持久化的终态错误均不得暴露凭据', async t => {
  const run = async (action, args) => {
    if (action === 'verify') return { principal: 'desktop' };
    if (args.task === 'error') throw Error('插件异常 ' + leak);
    return { status: 503, body: { message: leak, details: [{ access_token: 'FAKE' }] } };
  };
  const app = router(run, () => null, () => {}).createApp();
  t.after(() => app.close());
  for (const id of ['error', 'upstream']) {
    const res = await app.inject({ url: '/v1/videos/' + id, headers: { authorization: 'Bearer fixture' } });
    assert.equal(res.statusCode, id === 'error' ? 502 : 503);
    assert.doesNotMatch(res.body, /FAKE/);
  }
  const fixture = jobsFixture(t, () => ({ status: 200, state: 'failed', body: { error: { message: leak } } }));
  const response = await fixture.run('execute', submit);
  assert.equal(response.body.status, 'failed');
  assert.doesNotMatch(JSON.stringify(response.body), /FAKE/);
  assert.doesNotMatch(fixture.db.prepare('SELECT result FROM jobs').get().result, /FAKE/);
  fixture.db.prepare('UPDATE jobs SET result=?').run(JSON.stringify({ error: { cookie: 'FAKE' } }));
  assert.doesNotMatch(JSON.stringify(await fixture.run('execute', submit)), /FAKE/);
});

test('真实事件进程修改自身账号不会回送给自己，其他订阅者仍能获知', { timeout: 10000 }, async t => {
  const { db, savePluginState, pluginHost, read } = await isolatedService(t);
  const home = resolve(db.location(), '..');
  const { item, bundleFiles } = livePayload();
  item.contributes = { events: ['account.changed'] };
  bundleFiles['prism-plugin.json'] = JSON.stringify(item);
  bundleFiles['index.mjs'] = `
    export default {
      id: 'drain-demo',
      onEvent(ctx) {
        const count = (ctx.store.read('count') || 0) + 1;
        ctx.store.save('count', count);
        const row = ctx.accounts.list()[0];
        if (count < 3) ctx.accounts.update(row.id, row.revision, { count });
      },
    };`;
  item.bundleSha256 = bundleDigest(item.fileList, bundleFiles);
  const dir = join(home, 'installed-plugins', item.id);
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(bundleFiles)) writeFileSync(join(dir, name), content);
  pluginHost.registerExternal(item, dir);
  const subscribers = pluginHost.eventSubscribers.bind(pluginHost);
  const invoke = pluginHost.invokeEvent.bind(pluginHost);
  const received = [];
  t.mock.method(pluginHost, 'eventSubscribers', () => [...subscribers(), { id: 'watcher', enabled: true, manifest: item }]);
  t.mock.method(pluginHost, 'invokeEvent', (id, event, signal) => {
    received.push(id);
    if (id === item.id) return invoke(id, event, signal);
  });
  const key = 'ext-accounts/' + item.id;
  savePluginState(key, [{ id: 'a' }]);
  for (let i = 0; i < 200 && received.length < 3; i++) await delay(20);
  assert.equal(read(key)[0].count, 1);
  assert.deepEqual(received, [item.id, 'watcher', 'watcher']);
  await pluginHost.unregisterExternal(item.id);
});

test('失败和取消各产生一次终态事件，重复查询只读', async t => {
  const { pluginHost, eventBus, gateway } = await isolatedService(t);
  const events = [];
  t.mock.method(eventBus, 'publish', (type, payload) => events.push([type, payload.taskId]));
  const fixture = pluginHostFixture(args => args.task ? { status: 200, state: 'failed' } : processing);
  t.mock.method(pluginHost, 'has', fixture.has);
  t.mock.method(pluginHost, 'callPlugin', fixture.callPlugin);
  for (const action of ['cancel', 'fail']) {
    const { body: { id } } = await gateway('execute', { ...submit, requestId: action });
    if (action === 'cancel') await gateway('cancel', { id });
    const poll = () => gateway('execute', { principal: 'desktop', kind: 'video', task: id });
    await poll();
    await poll();
    assert.deepEqual(events.splice(0), [['task.started', id], ['task.failed', id]]);
  }
});

test('可恢复的未知任务只发布一次失败事件，成功后发布完成事件', async t => {
  const { pluginHost, eventBus, gateway } = await isolatedService(t);
  const events = [];
  t.mock.method(eventBus, 'publish', (type, payload) => events.push([type, payload.taskId]));
  let polls = 0;
  const fixture = pluginHostFixture(args => {
    if (!args.task) return processing;
    polls++;
    return polls < 3
      ? { status: 200, state: 'unknown', remote: 'remote', body: { error: 'uncertain' } }
      : { status: 200, state: 'succeeded', remote: 'remote', body: { videos: [] } };
  });
  t.mock.method(pluginHost, 'has', fixture.has);
  t.mock.method(pluginHost, 'callPlugin', fixture.callPlugin);
  const { body: { id } } = await gateway('execute', { ...submit, requestId: 'unknown-events' });
  const poll = () => gateway('execute', { principal: 'desktop', kind: 'video', task: id });
  await poll();
  await poll();
  await poll();
  assert.deepEqual(events, [['task.started', id], ['task.failed', id], ['task.finished', id]]);
});
