import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

// 只复制已构建的服务，隔离仓库的开发挂载、SDK、产品插件和本机数据。
async function startService(t) {
  const root = mkdtempSync(join(tmpdir(), 'pg-unknown-'));
  const home = join(root, 'home');
  const dist = join(root, 'desktop', 'dist');
  mkdirSync(dist, { recursive: true });
  copyFileSync(join(import.meta.dirname, '../../desktop/dist/service.cjs'), join(dist, 'service.cjs'));
  const proc = spawn(process.execPath, ['service.cjs'], {
    cwd: dist, windowsHide: true,
    env: {
      NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_API_PORT: '0',
      PRISMGATE_PLUGINS_DIR: join(root, 'empty'), PRISMGATE_DEV_WATCH: '0',
    },
  });
  const exited = once(proc, 'close');
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += chunk; });
  const file = join(home, 'runtime.json');
  let runtime;
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await response.json();
    assert.ok(!result.error, action + ' ' + result.error);
    return result.data;
  }
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) {
      const fallback = setTimeout(() => proc.kill(), 5000);
      if (runtime) await rpc('shutdown').catch(() => proc.kill());
      else proc.kill();
      await exited;
      clearTimeout(fallback);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (let i = 0; i < 300 && !existsSync(file) && proc.exitCode === null; i++) await wait(40);
  assert.ok(existsSync(file), '隔离宿主启动失败 ' + stderr);
  runtime = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(runtime.pid, proc.pid);
  return rpc;
}

test('陌生 HTTP 插件提供同名模型，停用或卸载后直连不改投，其他插件仍可调用', { timeout: 45000 }, async t => {
  const rpc = await startService(t);
  const { apiPort, products } = await rpc('catalog');
  assert.deepEqual(products, []);
  const key = await rpc('issueKey', { name: '隔离验收' });
  const model = randomUUID();
  const a = 'a-' + randomUUID().slice(0, 8);
  const b = 'b-' + randomUUID().slice(0, 8);
  const calls = [];
  const server = createServer(async (req, res) => {
    const [, id, endpoint] = req.url.split('/');
    if (![a, b].includes(id) || req.headers.authorization !== 'Bearer fixture-' + id) {
      return res.writeHead(401).end();
    }
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && endpoint === 'models')
      return res.end(JSON.stringify({ data: [{ id: model, category: 'text' }] }));
    if (req.method !== 'POST' || req.url !== '/' + id + '/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    calls.push(id);
    if (body.model !== model) return res.writeHead(400).end();
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: id + ':' + body.messages[0].content } }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  function request(path, body) {
    return fetch('http://127.0.0.1:' + apiPort + '/v1/' + path, {
      method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async function checkCatalog(...ids) {
    const response = await request('models');
    assert.equal(response.status, 200);
    const models = (await response.json()).data.map(row => row.id);
    assert.deepEqual(models.sort(), ids.map(id => id + '/' + model).sort());
  }
  async function checkRoute(id, available = true) {
    const content = randomUUID();
    const response = await request('chat/completions', { model: id + '/' + model, messages: [{ role: 'user', content }] });
    assert.equal(response.status, available ? 200 : 503);
    const result = await response.json();
    if (available) assert.equal(result.choices[0].message.content, id + ':' + content);
    else assert.ok(result.error);
  }

  await checkCatalog();
  for (const id of [a, b]) {
    const name = 'prismgate-plugin-' + id;
    const version = '1.0.0';
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/' + id;
    const { ticket } = await rpc('preview', {
      kind: 'folder',
      package: JSON.stringify({ name, version, prismGate: { manifest: './prism-plugin.json' } }),
      manifest: JSON.stringify({ id, name, version, protocolVersion: 1, adapter: 'openai-http',
        capabilities: ['text'], runtime: { type: 'openai-http', baseUrl } }),
    });
    await rpc('install', { ticket });
    await rpc('login', { product: id, label: id, apiKey: 'fixture-' + id });
  }
  await checkCatalog(a, b);
  await checkRoute(a);
  await checkRoute(b);
  await rpc('toggle', { id: a });
  await checkCatalog(b);
  await checkRoute(a, false);
  await checkRoute(b);
  await rpc('toggle', { id: a });
  await checkCatalog(a, b);
  await checkRoute(a);
  await rpc('uninstall', { id: a });
  await checkCatalog(b);
  await checkRoute(a, false);
  await checkRoute(b);
  await rpc('uninstall', { id: b });
  await checkCatalog();
  assert.deepEqual(calls, [a, b, b, a, b]);
});
