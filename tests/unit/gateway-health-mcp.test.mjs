import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tools from '../../desktop/mcp-tools.json' with { type: 'json' };
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '../..');
const desktopPkgUrl = pathToFileURL(path.resolve(root, 'desktop/package.json')).href;
const desktopRequire = createRequire(path.resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadRoutesModule() {
  const out = await build({
    entryPoints: [path.resolve(root, 'packages/gateway/src/routes.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [path.resolve(root, 'desktop/node_modules')],
    banner: {
      js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(path.resolve(root, 'packages/gateway/src'))};`,
    },
  });
  const code = out.outputFiles[0].text;
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
}

test('GET /health 与 /healthz 无需子密钥返回 200 最小存活态且拒绝跨站', async () => {
  const { router } = await loadRoutesModule();
  const r = router(
    { read: () => null, save: () => {} },
    async () => [],
    async () => null,
    () => ({}),
    { scheduler: { snapshot: () => ({ state: 'active' }) } },
    () => true,
  );
  const app = r.createApp();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    for (const p of ['/health', '/healthz']) {
      const res = await fetch(base + p);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.status, 'ok');
      assert.equal(body.service, 'prismgate');
      assert.equal(typeof body.uptimeSec, 'number');
      assert.equal(body.models, undefined);
      assert.equal(body.keys, undefined);
    }
    const corsRes = await fetch(base + '/health', { headers: { origin: 'https://evil.example' } });
    assert.equal(corsRes.status, 403);
  } finally {
    await app.close();
  }
});

test('MCP 转写工具默认使用自动路由', () => {
  const tool = tools.find(item => item.name === 'transcribe_audio');
  assert.equal(tool.inputSchema.properties.model.default, 'auto/transcribe-best');
});

test('desktop/mcp.mjs 同时兼容 PRISMGATE_* 与旧 GM_* 环境变量', async () => {
  const stub = http.createServer(async (req, res) => {
    if (req.url === '/v1/audio/transcriptions' && req.headers.authorization === 'Bearer test-sub-key') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: JSON.parse(body).model }));
      return;
    }
    if (req.url === '/v1/models' && req.headers.authorization === 'Bearer test-sub-key') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'demo/m1', category: 'text' }] }));
      return;
    }
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const { port } = stub.address();
  const mcpEntry = path.resolve(root, 'desktop/mcp.mjs');

  async function runMcp(env, params = { name: 'list_models', arguments: { category: 'all', only_recommended: false } }) {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [mcpEntry], {
        env: { PATH: process.env.PATH, ...env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let buf = '';
      const msgs = [];
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('MCP timeout'));
      }, 8000);
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const l of lines) {
          if (!l.trim()) continue;
          msgs.push(JSON.parse(l));
        }
        if (msgs.length >= 2) {
          clearTimeout(timer);
          child.kill();
          resolve(msgs);
        }
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      setTimeout(() => {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params,
          }) + '\n',
        );
      }, 150);
    });
  }

  try {
    for (const env of [
      { PRISMGATE_API_BASE: `http://127.0.0.1:${port}`, PRISMGATE_API_KEY: 'test-sub-key' },
      { GM_BASE_URL: `http://127.0.0.1:${port}`, GM_API_KEY: 'test-sub-key' },
    ]) {
      const msgs = await runMcp(env);
      assert.equal(msgs[0].id, 1);
      assert.equal(msgs[0].result?.serverInfo?.name, 'prismgate');
      assert.equal(msgs[1].id, 2);
      assert.equal(msgs[1].error, undefined);
      const parsed = JSON.parse(msgs[1].result.content[0].text);
      assert.equal(parsed[0].id, 'demo/m1');
      const result = await runMcp(env, { name: 'transcribe_audio', arguments: { audio_base64: 'YQ==' } });
      assert.equal(JSON.parse(result[1].result.content[0].text).model, 'auto/transcribe-best');
    }
  } finally {
    await new Promise((r) => stub.close(r));
  }
});
