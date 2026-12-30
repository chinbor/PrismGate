import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { copyFileSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const desktopDir = resolve(import.meta.dirname, '../../desktop');
process.chdir(desktopDir);
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

test('生产模式下的内置插件、幂等提交、账号隔离、重启恢复和撤销', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'Gate 原生 '));
  let proc,
    runtime,
    base,
    submitted = 0;
  const stamp = { source: 'offline-fixture', asOf: new Date().toISOString() };
  const declared = { billing: { ...stamp, costType:'free', worstCaseCents:0, currency:'USD' },
    quota: { ...stamp, unit:'images', remaining:10 } };
  let remaining = 10, guardedPosts = 0;
  let collectOnly = false;
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const upstream = createServer(async (req, res) => {
    if (collectOnly && req.method === 'POST') {
      guardedPosts++;
      return res.end(JSON.stringify({id:'offline-receipt',status:'queued'}));
    }
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer offline-fixture') {
      return res.end(JSON.stringify({ data: ['picture','untrusted'].map(id => ({
        id, category:'image', billing: declared.billing, quota: {...declared.quota,remaining}
      })) }));
    }
    if (req.url.startsWith('/second/')) {
      if (req.headers.authorization !== 'Bearer second-key') return res.writeHead(401).end();
      if (req.url === '/second/models')
        return res.end(JSON.stringify({ data: [{ id: 'unique', category: 'text' }] }));
      if (req.url === '/second/chat/completions')
        return res.end(JSON.stringify({ choices: [{ message: { content: 'second' } }] }));
      return res.writeHead(404).end();
    }
    if (req.headers.authorization !== 'Bearer sample-key') return res.writeHead(401).end();
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const json = (x) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    if (req.url === '/v1/models') return json({ data: [{ id: 'test/m', category: 'video' }] });
    if (req.url === '/v1/videos') {
      if (JSON.parse(Buffer.concat(chunks)).model !== 'test/m') return res.writeHead(400).end();
      submitted++;
      if (JSON.parse(Buffer.concat(chunks)).prompt === 'hold') {
        entered.resolve();
        await release.promise;
      }
      return json({ id: 'remote-' + submitted, status: 'queued' });
    }
    if (req.url === '/v1/videos/remote-1')
      return json({ status: 'completed', videos: ['https://example.invalid/test.mp4'] });
    if (req.url === '/v1/chat/completions')
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n');
    if (req.url === '/v1/audio/speech')
      return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end('test-audio');
    if (req.url === '/v1/images/tasks') {
      const data = 'data:image/png;base64,' + Buffer.from('fixture-image').toString('base64');
      return json({ id: 'remote-image', status: 'succeeded', images: [data], data: [{ url: data }] });
    }
    if (req.url === '/v1/images/generations')
      return json({ data: [{ b64_json: Buffer.from('image-test').toString('base64') }] });
    res.writeHead(404).end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  async function stop() {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
  }
  t.after(async () => {
    await stop();
    upstream.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await response.json();
    assert.ok(!result.error, action + ' ' + result.error);
    return result.data;
  }
  async function start(pin = '', dir = home, port = '0', reset = false) {
    proc = spawn(process.execPath, ['dist/service.cjs'], {
      windowsHide: true,
      env: {
        ...process.env,
        PATH: '',
        PRISMGATE_LOOPBACK_QUOTE: pin,
        PRISMGATE_RESET_SCOPE: reset ? '1' : '',
        NODE_ENV: 'production',
        PRISMGATE_API_PORT: port,
        PRISMGATE_NEXT_HOME: dir,
      },
    });
    for (let i = 0; i < 500; i++) {
      try {
        runtime = JSON.parse(readFileSync(join(dir, 'runtime.json')));
      } catch {}
      if (runtime?.pid === proc.pid) break;
      await wait(60);
    }
    assert.equal(runtime?.pid, proc.pid);
    base = 'http://127.0.0.1:' + (await rpc('catalog')).apiPort + '/v1/';
  }
  await start();
  const product = 'aistudio',
    model = 'aistudio/test/m',
    baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  await rpc('login', { product, label: 'demo', apiKey: 'sample-key', baseUrl });
  const accounts = await rpc('accounts', { product });
  assert.equal(accounts[0].apiKey, undefined);
  assert.deepEqual(await rpc('accounts', { product: 'grok' }), []);
  const key = await rpc('issueKey', { name: 'first' }),
    other = await rpc('issueKey', { name: 'second' });
  function request(path, body, token = key, requestId = '', scope = '') {
    return fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'idempotency-key': requestId,
        ...(scope ? { 'x-prism-scope': scope } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
  const mcp = spawn(process.execPath, ['mcp.mjs'], {
    windowsHide: true,
    env: { ...process.env, GM_BASE_URL: base, GM_API_KEY: key },
  });
  let messages = '';
  mcp.stdout.on('data', (data) => (messages += data));
  const exited = once(mcp, 'close');
  mcp.stdin.end(
    [
      ['tools/list', {}],
      ['tools/call', { name: 'list_models' }],
    ]
      .map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', method, params, id }))
      .join('\n') + '\n',
  );
  await exited;
  const results = messages
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(results[0].result.tools.length, 11);
  assert.ok(JSON.parse(results[1].result.content[0].text).some((item) => item.id === model));
  const create = async () => (await request('videos', { model, prompt: 'demo' }, key, 'once')).json();
  const capabilities = await (await request('../api/v1-gateway/capabilities')).json();
  assert.equal(capabilities.taskContract.idempotency.scope, 'api_key');
  const directory = await (await request('models')).json();
  const publicModel = directory.data.find((m) => m.id === model);
  assert.equal(publicModel.billing.costType, 'unknown');
  assert.equal(publicModel.billing.worstCaseCents, null);
  assert.equal(publicModel.quota.remaining, null);
  assert.equal(capabilities.taskContract.cancellation.guaranteesUpstreamStop, false);
  const [first, concurrent] = await Promise.all([create(), create()]);
  assert.equal(concurrent.id, first.id);
  await rpc('toggleAccount', { product, id: accounts[0].id, enabled: false });
  const replay = await (await request('videos', { prompt: 'demo', model }, key, 'once')).json();
  assert.equal(replay.id, first.id);
  assert.equal((await request('images/tasks', { model, prompt: 'demo' }, key, 'once')).status, 409);
  await rpc('toggleAccount', { product, id: accounts[0].id, enabled: true });
  assert.equal(replay.status, 'processing');
  assert.equal((await create()).id, first.id);
  assert.equal((await request('videos', { model, prompt: 'different' }, key, 'once')).status, 409);
  assert.equal((await request('videos/' + first.id, null, other)).status, 404);
  await stop();
  await start();
  assert.equal((await create()).id, first.id);
  assert.equal(submitted, 1);
  const done = await (await request('videos/' + first.id)).json();
  assert.equal(done.status, 'succeeded');
  assert.deepEqual((await rpc('taskDetail', { id: first.id })).videos, done.videos);
  const second = await (await request('videos', { model })).json();
  assert.equal((await request('tasks/' + second.id + '/cancel', {}, other)).status, 404);
  assert.equal((await (await request('tasks/' + second.id + '/cancel', {})).json()).cancel_scope, 'local');
  assert.equal((await request('tasks/' + second.id + '/cancel', {})).status, 409);
  assert.equal((await request('videos', { model }, key, 'a'.repeat(257))).status, 400);
  assert.equal((await (await request('videos/' + second.id)).json()).status, 'cancelled');
  assert.match(await (await request('chat/completions', { model, stream: true })).text(), /DONE/);
  assert.equal(await (await request('audio/speech', { model })).text(), 'test-audio');
  const image = await (await request('images/generations', { model })).json();
  const url = new URL(image.data[0].url);
  assert.equal(url.origin, new URL(base).origin);
  assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + other } })).status, 404);
  assert.equal(
    await (await fetch(url, { headers: { Authorization: 'Bearer ' + key } })).text(),
    'image-test',
  );
  assert.equal((await rpc('usage')).summary.total, 5);
  const stats = await (await request('../api/v1-gateway/analytics?days=7')).json();
  assert.equal(stats.window_days, 7);
  assert.equal(stats.summary.window.total, 5);
  assert.equal(stats.summary.last_7d.cancelled, 1);
  assert.equal(stats.summary.window.success_rate, 100);
  assert.equal(stats.by_gateway.aistudio.total, 5);
  assert.equal(stats.by_kind.video, 2);
  assert.equal(stats.top_models[0].total, 5);
  const empty = await (await request('../api/v1-gateway/analytics', null, other)).json();
  assert.equal(empty.summary.window.total, 0);
  assert.equal(empty.summary.window.success_rate, null);
  const taskImage = await (await request('images/tasks', { model }, key, 'image-once')).json();
  assert.equal(taskImage.images[0], taskImage.data[0].url);
  await stop();
  await start();
  const latest = await (await request('images/tasks/' + taskImage.id)).json();
  assert.equal(new URL(latest.images[0]).origin, new URL(base).origin);
  const oldPath = latest.images[0].replace('/v1/assets/', '/api/v1-gateway/assets/');
  assert.equal((await fetch(oldPath, { headers: { Authorization: 'Bearer ' + other } })).status, 404);
  assert.equal(
    await (await fetch(oldPath, { headers: { Authorization: 'Bearer ' + key } })).text(),
    'fixture-image',
  );
  assert.equal((await rpc('tasks', { query: taskImage.id, paged: true })).length, 1);
  const idem = capabilities.taskContract.idempotency;
  const scopeId = idem.scopeId;
  const readScope = async token =>
    (await (await request('../api/v1-gateway/capabilities', null, token)).json()).taskContract.idempotency.scopeId;
  const otherScope = await readScope(other);
  assert.equal(idem.scopeHeader, 'X-Prism-Scope');
  assert.match(scopeId, /^pgs1\.[a-f0-9]{64}$/);
  assert.equal(await readScope(key), scopeId);
  assert.notEqual(scopeId, otherScope);
  assert.deepEqual(idem.lookup, { method: 'GET', path: '/v1/idempotency/lookup' });
  assert.deepEqual(idem.cancel, { method: 'POST', path: '/v1/idempotency/cancel' });
  assert.deepEqual(idem.cancelTask, { method: 'POST', path: '/v1/idempotency/tasks/{id}/cancel' });
  const videoPath = '/v1/videos';
  const byKey = (id, cancel = false, token = key, path = videoPath, scope = token === key ? scopeId : otherScope) =>
    request('idempotency/' + (cancel ? 'cancel' : 'lookup') + '?endpoint=' + encodeURIComponent(path),
      cancel ? {} : null, token, id, scope);
  const sealed = (id, scope = scopeId) => ({ scopeId: scope, idempotencyKey: id, endpoint: videoPath, status: 'rejected', sealed: true });
  const sendVideo = id => request('videos', { model, prompt: 'race' }, key, id, scopeId);
  for (const cancel of [false, true]) {
    assert.equal((await byKey('never', cancel, key, videoPath, '')).status, 428);
    assert.equal((await byKey('never', cancel, key, videoPath, otherScope)).status, 409);
  }
  assert.equal((await request('videos', { model }, key, 'never', otherScope)).status, 409);
  assert.equal((await byKey('')).status, 400);
  assert.equal((await byKey('bad', true, key, '/v1/models')).status, 400);
  assert.equal((await byKey('once', true, key, '/v1/audio/tasks')).status, 409);
  assert.deepEqual(await (await byKey('once', true)).json(),
    { scopeId, idempotencyKey: 'once', endpoint: videoPath, status: 'accepted', sealed: false, taskId: first.id });
  assert.deepEqual(await (await byKey('once', true, other)).json(), sealed('once', otherScope));
  assert.equal((await (await byKey('once')).json()).taskId, first.id);
  const probe = new DatabaseSync(join(home, 'tasks.db'));
  try {
    const version = () => probe.prepare('PRAGMA data_version').get().data_version;
    const before = version();
    const response = await byKey('never');
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await response.json(), { scopeId, idempotencyKey: 'never', endpoint: videoPath, status: 'unknown', sealed: false });
    assert.equal(version(), before);
  } finally { probe.close(); }
  const baseline = submitted;
  assert.deepEqual(await (await byKey('never', true)).json(), sealed('never'));
  assert.equal((await byKey('never', false, key, '/v1/images/tasks')).status, 409);
  assert.equal((await sendVideo('never')).status, 409);
  let wins = 0;
  for (let i = 0; i < 12; i++) {
    const id = 'race-' + i;
    const [post, cancel] = await Promise.all([sendVideo(id), byKey(id, true)]);
    const decision = await cancel.json();
    if (post.status === 200) {
      wins++;
      assert.deepEqual(decision, { scopeId, idempotencyKey: id, endpoint: videoPath, status: 'accepted',
        sealed: false, taskId: (await post.json()).id });
    } else {
      assert.equal(post.status, 409);
      assert.deepEqual(decision, sealed(id));
    }
    assert.deepEqual(await (await byKey(id, true)).json(), decision);
    assert.deepEqual(await (await byKey(id)).json(), decision);
  }
  assert.equal(submitted, baseline + wins);
  const inflight = request('videos', { model, prompt: 'hold' }, key, 'inflight');
  try {
    await Promise.race([entered.promise, inflight.then(() => assert.fail('未到达假上游'))]);
    const accepted = await (await byKey('inflight', true)).json();
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.sealed, false);
    assert.deepEqual(await (await byKey('inflight')).json(), accepted);
    release.resolve();
    assert.equal((await (await inflight).json()).id, accepted.taskId);
  } finally { release.resolve(); }
  await stop();
  const cleanup = new DatabaseSync(join(home, 'tasks.db'));
  try {
    assert.equal(cleanup.prepare('DELETE FROM jobs WHERE id=?').run(first.id).changes, 1);
  } finally { cleanup.close(); }
  await start();
  assert.deepEqual(await (await byKey('never')).json(), sealed('never'));
  assert.deepEqual(await (await byKey('never', true)).json(), sealed('never'));
  assert.equal((await (await sendVideo('never')).json()).code, 'CANCELLED_BEFORE_DISPATCH');
  assert.equal((await (await byKey('once', true)).json()).taskId, first.id);
  assert.equal((await (await sendVideo('once')).json()).code, 'TASK_ARCHIVED');
  assert.equal(submitted, baseline + wins + 1);
  const cancelBound = (id, k, path = videoPath, scope = scopeId, token = key) =>
    request('idempotency/tasks/' + id + '/cancel?endpoint=' + encodeURIComponent(path), {}, token, k, scope);
  const a = (await (await sendVideo('bound-a')).json()).id;
  const b = (await (await sendVideo('bound-b')).json()).id;
  assert.ok(a && b && a !== b);
  assert.equal((await cancelBound(b, 'bound-a', videoPath, '')).status, 428);
  assert.equal((await cancelBound(b, 'bound-b', videoPath, otherScope)).status, 409);
  assert.equal((await cancelBound(b, 'bound-b', videoPath, otherScope, other)).status, 409);
  assert.equal((await cancelBound(a, 'bound-a', '/v1/images/tasks')).status, 409);
  assert.equal((await (await cancelBound(b, 'bound-a')).json()).code, 'TASK_BINDING_MISMATCH');
  for (const [taskId, idempotencyKey] of [[a, 'bound-a'], [b, 'bound-b']]) {
    assert.deepEqual(await (await cancelBound(taskId, idempotencyKey)).json(),
      { scopeId, taskId, idempotencyKey, endpoint: videoPath, ok: true, cancel_scope: 'local' });
    assert.equal((await (await cancelBound(taskId, idempotencyKey)).json()).code, 'TASK_NOT_CANCELLABLE');
  }
  await rpc('createBackup');
  assert.equal((await rpc('backups')).backups.length, 1);
  await rpc('revoke', { id: (await rpc('keys')).find((k) => k.name === 'first').id });
  assert.equal((await request('models')).status, 401);
  assert.equal((await byKey('never')).status, 401);

  // 验证全部 8 个内置插件支持网页登录态同步（不泄露明文 Cookie），且未连上游时不回退写死默认模型清单
  const sbToken =
    'base64-' +
    Buffer.from(JSON.stringify({ access_token: 'jwt-demo', user: { email: 'm@example.invalid' } })).toString(
      'base64',
    );
  const webCases = [
    ['flowmusic', [{ name: 'sb-sb-auth-token.0', value: sbToken }], null],
    ['vids', [{ name: 'SAPISID', value: 'sapi-demo' }], null],
    ['grok', [{ name: 'sso', value: 'sso-demo' }], null],
    ['muse', [{ name: 'hatch_sess', value: 'hatch-demo' }], null],
    ['gemini', [{ name: '__Secure-1PSID', value: 'psid-demo' }], null],
    ['flow', [{ name: '__Secure-1PSID', value: 'psid-demo' }], null],
    ['aistudio', [{ name: 'SAPISID', value: 'sapi-demo' }], null],
  ];
  for (const [product, cookies, expectedOfflineModel] of webCases) {
    const cfg = await rpc('webAuthConfig', { product });
    assert.ok(cfg.webUrl.startsWith('https://'), product + ' 缺少网页入口');
    await rpc('syncWebAccount', {
      product,
      profileId: '00000000-0000-4000-8000-000000000001',
      label: product + '-web',
      cookies,
    });
    const accs = await rpc('accounts', { product });
    const webAcc = accs.find((a) => a.mode === 'web');
    assert.ok(webAcc, product + ' 未生成网页账号');
    assert.equal(webAcc.session, undefined, product + ' 泄露了 session 凭据');
    const models = await rpc('models', { product, accountId: webAcc.id });
    if (expectedOfflineModel) {
      assert.ok(
        models.some((m) => m.id === expectedOfflineModel && m.offline),
        `${product} 离线算力声明缺少 ${expectedOfflineModel}`,
      );
    } else {
      assert.equal(models.length, 0, `${product} 未通过上游验证不应回退写死模型清单`);
    }
  }
  const operation = '11111111-1111-4111-a111-111111111111';
  const media = '22222222-2222-4222-a222-222222222222';
  const project = '33333333-3333-4333-a333-333333333333';
  const video = 'https://flow-content.google/video/demo';
  const calls = [];
  const bridge = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (req.url === '/web-fetch') return res.writeHead(404).end();
    const payload = JSON.parse(Buffer.concat(parts));
    if (String(payload.script || '').includes('nzlxg')) {
      return res.end(JSON.stringify({ value: { status: 200, text: ")]}'\n" + JSON.stringify([['wrb.fr', 'nzlxg', '[100]']]) } }));
    }
    if (String(payload.script || '').includes('jHPbke')) {
      return res.end(JSON.stringify({ value: { status: 200, text: ")]}'\n" + JSON.stringify([['wrb.fr', 'jHPbke', JSON.stringify([project])]]) } }));
    }
    calls.push(payload);
    const poll = String(payload.script || '').includes('jwpduf');
    const record = [operation, project, media, poll ? video : 'https://flow-content.google/image/poster'];
    const text =
      ")]}'\n123\n" + JSON.stringify([['wrb.fr', poll ? 'jwpduf' : 'YhhmEf', JSON.stringify([record])]]);
    res.end(JSON.stringify({ value: { status: 200, text } }));
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => bridge.close());
  writeFileSync(
    join(home, 'web-bridge.json'),
    JSON.stringify({ port: bridge.address().port, token: 'fixture' }),
  );
  const old = new DatabaseSync(join(home, 'v1-tasks.db'));
  old.exec(
    "CREATE TABLE v1_tasks(id TEXT PRIMARY KEY, kind TEXT, status TEXT, model TEXT, created_at REAL, prompt TEXT, error TEXT, media_json TEXT); INSERT INTO v1_tasks VALUES('old-task','image','succeeded','old',123,'prompt','','{}')",
  );
  old.close();
  assert.equal(await rpc('attachArchive', { folder: home }), true);
  const flowJob = await (
    await request('videos', { model: 'flow/veo_3_1_t2v', prompt: 'demo' }, other)
  ).json();
  assert.equal(flowJob.status, 'processing');
  assert.notEqual(flowJob.id, operation);
  assert.equal(calls[0].product, 'flow');
  await stop();
  await start();
  assert.equal((await rpc('catalog')).hasArchive, true);
  assert.equal((await rpc('archiveRows'))[0].id, 'old-task');
  assert.equal((await rpc('archiveUsage')).summary.window.total, 0);
  assert.equal((await rpc('archiveDetail', { id: 'old-task' })).prompt, 'prompt');
  await rpc('detachArchive');
  await rpc('refreshTask', { id: flowJob.id });
  assert.ok(calls[1].script.includes(operation));
  assert.equal(calls[1].profileId, calls[0].profileId);
  const completed = await (await request('videos/' + flowJob.id, null, other)).json();
  assert.equal(completed.status, 'succeeded');
  assert.deepEqual(completed.videos, [video]);
  assert.equal(calls.length, 2);
  const trial = await rpc('testModel', { product: 'flow', model: 'veo_3_1_t2v', prompt: 'test' });
  assert.equal(trial.pending, true);
  assert.equal(trial.ok, true);
  assert.equal(calls.length, 3);
  const options = await rpc('options');
  assert.equal(
    options.some((m) => m.id.startsWith('colab/')),
    false,
  );
  await rpc('login', {
    product,
    label: 'second',
    apiKey: 'second-key',
    baseUrl: baseUrl.replace('/v1', '/second'),
  });
  const mixed = await rpc('accounts', { product });
  const web = mixed.find((a) => a.mode === 'web');
  const secondApi = mixed.find((a) => a.label === 'second');
  const publicModels = await (await request('models', null, other)).json();
  assert.ok(publicModels.data.some((m) => m.id === 'aistudio/unique'));
  assert.ok(publicModels.data.every((m) => !('accountId' in m)));
  const chat = () => request('chat/completions', { model: 'aistudio/unique', messages: [] }, other);
  assert.equal((await (await chat()).json()).choices[0].message.content, 'second');
  assert.equal((await rpc('testModel', { product, model: 'unique', prompt: 'test' })).text, 'second');
  await rpc('toggleAccount', { product, id: secondApi.id, enabled: false });
  assert.equal((await chat()).status, 503);
  await rpc('toggleAccount', { product, id: secondApi.id, enabled: true });
  await rpc('removeAccount', { product, id: accounts[0].id });
  assert.deepEqual(
    (await rpc('accounts', { product })).map((a) => a.id),
    [web.id, secondApi.id],
  );
  await rpc('removeAccount', { product, profileId: web.profileId });
  assert.deepEqual(
    (await rpc('accounts', { product })).map((a) => a.id),
    [secondApi.id],
  );
  assert.equal((await chat()).status, 200);
  const pluginId = 'local-photo';
  const {ticket} = await rpc('preview', { kind:'folder',
    package:JSON.stringify({name:'prismgate-plugin-local-photo',version:'1.0.0',type:'module',
      files:['prism-plugin.json'],prismGate:{manifest:'./prism-plugin.json'}}),
    manifest:JSON.stringify({id:pluginId,name:'Local Photo',family:'Local',version:'1.0.0',
      protocolVersion:1,adapter:'openai-http',capabilities:['image'],runtime:{type:'openai-http',baseUrl}}) });
  await rpc('install',{ticket});
  await rpc('login',{product:pluginId,label:'local',apiKey:'offline-fixture'});
  const catalog = async () => {
    const list = await (await request('models', null, other)).json();
    const caps = await (await request('../api/v1-gateway/capabilities', null, other)).json();
    const row = list.data.find(m=>m.id==='local-photo/picture');
    const cap = caps.models.find(m=>m.id===row.id);
    assert.deepEqual(row.billing, cap.billing);
    assert.deepEqual(row.quota, cap.quota);
    assert.equal(list.data.find(m=>m.id==='local-photo/untrusted').billing.costType,'unknown');
    return row;
  };
  assert.equal((await catalog()).billing.costType,'unknown');
  // 保留同一个入口和子密钥。克隆两个文件，随后在克隆目录原位回滚任务库。
  const port = new URL(base).port;
  await stop();
  const clone = mkdtempSync(join(home, 'clone-'));
  function checkpoint(dir, name) {
    const db = new DatabaseSync(join(dir, name));
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } finally { db.close(); }
  }
  for (const file of ['tasks.db', 'tasks-continuity.db']) {
    checkpoint(home, file);
    copyFileSync(join(home, file), join(clone, file));
  }
  await start('', clone, port);
  const clonedScope = await readScope(other);
  assert.notEqual(clonedScope, otherScope);
  const checkMismatch = async oldScope => {
    for (const cancel of [false, true]) {
      const r = await byKey('restore', cancel, other, videoPath, oldScope);
      assert.equal(r.status, 409);
      assert.equal((await r.json()).code, 'SCOPE_MISMATCH');
    }
    const current = await readScope(other);
    assert.equal((await (await byKey('restore', false, other, videoPath, current)).json()).status, 'unknown');
  };
  await checkMismatch(otherScope);
  await stop();
  checkpoint(clone, 'tasks.db');
  const rollback = readFileSync(join(clone, 'tasks.db'));
  await start('', clone, port);
  assert.equal(await readScope(other), clonedScope);
  assert.deepEqual(await (await byKey('restore', true, other, videoPath, clonedScope)).json(), sealed('restore', clonedScope));
  await stop();
  checkpoint(clone, 'tasks.db');
  writeFileSync(join(clone, 'tasks.db'), rollback);
  await start('', clone, port);
  assert.notEqual(await readScope(other), clonedScope);
  await checkMismatch(clonedScope);
  const restored = await readScope(other);
  await stop();
  await start('', clone, port, true);
  assert.notEqual(await readScope(other), restored);
  await checkMismatch(restored);
  const pin = {pluginId, modelId:'picture', category:'image', baseUrl, ...declared,
    expiresAt:Date.now()+600000,apiKeySha256:createHash('sha256').update('offline-fixture').digest('hex')};
  await stop();
  await start(JSON.stringify(pin));
  const approved = await catalog();
  assert.deepEqual(approved.billing,declared.billing);
  assert.deepEqual(approved.quota,declared.quota);
  assert.ok(!JSON.stringify(approved).includes(pin.apiKeySha256));
  collectOnly = true;
  const picture = {model:'local-photo/picture', prompt:'fixture', n:1};
  const endpoint = 'images/tasks';
  const requestKey = 'pgq1.test-local';
  const guarded = (path, body, token, auth = other, id = requestKey) => fetch(base + path, {
    method:'POST', headers: { Authorization: 'Bearer ' + auth, 'content-type':'application/json',
      'idempotency-key':id, ...(token ? {'x-prism-quote':token} : {}) },
    body:JSON.stringify(body),
  });
  const previewQuote = (body = picture, id = requestKey) => guarded('../api/v1-gateway/route-preview',
    {endpoint:'/v1/images/tasks',body}, undefined, other,id);
  assert.equal(capabilities.taskContract.quote.maxAgeSeconds, 60);
  const beforeIssue = Date.now();
  const firstQuote = await (await previewQuote()).json();
  assert.ok(firstQuote.expiresAt >= beforeIssue + 59_000);
  assert.ok(firstQuote.expiresAt <= Date.now() + 59_000);
  const lateKey = 'pgq1.late';
  const late = await (await previewQuote(picture, lateKey)).json();
  assert.ok(late.quoteToken);
  assert.equal((await (await byKey(lateKey, true, other, '/v1/images/tasks')).json()).sealed, true);
  assert.equal((await guarded(endpoint, picture, late.quoteToken, other, lateKey)).status, 409);
  assert.equal(guardedPosts, 0);
  assert.ok(firstQuote.quoteToken);
  assert.equal(firstQuote.billing.worstCaseCents,0);
  assert.ok(!JSON.stringify(firstQuote).includes(pin.apiKeySha256));
  assert.ok(!JSON.stringify(await rpc('models',{product:pluginId})).includes(pin.apiKeySha256));
  const stranger = await rpc('issueKey',{name:'other-quote'});
  const token = firstQuote.quoteToken;
  assert.equal((await guarded(endpoint,picture,token,stranger)).status,403);
  assert.equal((await guarded(endpoint,picture,undefined)).status,403);
  assert.equal((await guarded(endpoint,picture,token,other,'pgq1.other')).status,403);
  assert.equal((await guarded(endpoint,{...picture,n:2},token)).status,409);
  assert.equal((await guarded('videos',picture,token)).status,409);
  assert.equal((await previewQuote({...picture,model:'local-photo/untrusted'})).status,403);
  assert.equal((await previewQuote({...picture,n:11})).status,403);
  const [acc] = await rpc('accounts',{product:pluginId});
  await rpc('login',{product:pluginId,label:'second-local',apiKey:'offline-fixture'});
  await rpc('toggleAccount',{product:pluginId,id:acc.id,enabled:false});
  assert.equal((await guarded(endpoint,picture,token)).status,409);
  await rpc('toggleAccount',{product:pluginId,id:acc.id,enabled:true});
  assert.equal((await guarded(endpoint,picture,token)).status,409);
  const fresh = await (await previewQuote()).json();
  remaining = 999;
  assert.equal((await guarded(endpoint,picture,fresh.quoteToken)).status,409);
  assert.equal((await previewQuote()).status,403);
  assert.equal(guardedPosts,0);
  remaining = 10;
  const send = () => guarded(endpoint,{prompt:'fixture',n:1,model:picture.model},fresh.quoteToken).then(r=>r.json());
  const [left,right] = await Promise.all([send(),send()]);
  assert.ok(left.id);
  assert.equal(left.id,right.id);
  assert.equal(guardedPosts,1);
  assert.equal((await guarded(endpoint,{...picture,prompt:'changed'},fresh.quoteToken)).status,409);
  const unused = await (await previewQuote(picture,'pgq1.unused')).json();
  await stop();
  await start(JSON.stringify(pin));
  assert.equal((await send()).id,left.id);
  assert.equal((await guarded(endpoint,picture,unused.quoteToken,other,'pgq1.unused')).status,403);
  assert.equal(guardedPosts,1);
  remaining = 999;
  assert.equal((await catalog()).quota.remaining,null);
  remaining = 10;
  await stop();
  const deadline = Date.now() + 5000;
  await start(JSON.stringify({...pin, expiresAt:deadline}));
  const expiring = await (await previewQuote(picture,'pgq1.expires')).json();
  assert.equal(expiring.expiresAt,deadline);
  await wait(Math.max(0,deadline-Date.now()+10));
  const expired = await guarded(endpoint,picture,expiring.quoteToken,other,'pgq1.expires');
  assert.equal(expired.status,409);
  assert.equal((await expired.json()).code,'QUOTE_STALE');
  assert.equal(guardedPosts,1);
  assert.equal((await catalog()).billing.costType,'unknown');
});
