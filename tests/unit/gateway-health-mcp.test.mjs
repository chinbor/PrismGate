import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import tools from '../../desktop/mcp-tools.json' with { type: 'json' };
import { isAllowedSourcePath, listStageableFiles } from '../../scripts/stage-source.mjs';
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

async function runMcpSession(env, requests) {
  const mcpEntry = path.resolve(root, 'desktop/mcp.mjs');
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
      if (msgs.length >= requests.length) {
        clearTimeout(timer);
        child.kill();
        msgs.sort((a, b) => Number(a.id) - Number(b.id));
        resolve(msgs);
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    requests.forEach((req, idx) => {
      setTimeout(() => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: idx + 1, ...req }) + '\n');
      }, idx * 80);
    });
  });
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

test('GET /api/v1-gateway/mcp-policy 需子密钥鉴权、以只读方式校验并实时反映 core.mcp 策略', async () => {
  const { router } = await loadRoutesModule();
  const store = new Map([
    ['core-plugins', { 'core.mcp': true }],
    ['core-plugin-config/core.mcp', { exposeImage: true, exposeVideo: false, exposeAudio: true }],
  ]);
  const verifyCalls = [];
  const run = async (action, args) => {
    if (action === 'verify') {
      verifyCalls.push(args);
      if (args.token === 'valid-sub-key') return { principal: 'key:1', scopeId: 'scope-1' };
      return null;
    }
    return [];
  };
  const r = router(run, (k) => store.get(k) ?? null, (k, v) => store.set(k, v));
  const app = r.createApp();
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    // 未鉴权拒绝
    const unauth = await fetch(base + '/api/v1-gateway/mcp-policy');
    assert.equal(unauth.status, 401);

    // 跨站拒绝
    const cors = await fetch(base + '/api/v1-gateway/mcp-policy', {
      headers: { authorization: 'Bearer valid-sub-key', origin: 'https://evil.example' },
    });
    assert.equal(cors.status, 401);

    // 鉴权后只读返回当前策略
    const res1 = await fetch(base + '/api/v1-gateway/mcp-policy', {
      headers: { authorization: 'Bearer valid-sub-key' },
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.headers.get('cache-control'), 'private, no-store');
    assert.equal(verifyCalls.at(-1)?.readOnly, true);
    const body1 = await res1.json();
    assert.equal(body1.enabled, true);
    assert.equal(body1.exposeImage, true);
    assert.equal(body1.exposeVideo, false);
    assert.equal(body1.exposeAudio, true);
    assert.deepEqual(body1.disabledTools, ['generate_video']);

    // 停用 core.mcp 后策略实时更新
    store.set('core-plugins', { 'core.mcp': false });
    const res2 = await fetch(base + '/api/v1-gateway/mcp-policy', {
      headers: { authorization: 'Bearer valid-sub-key' },
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.enabled, false);
  } finally {
    await app.close();
  }
});

test('MCP 工具声明包含 transcribe 类别与转写任务查询，且默认使用自动路由', () => {
  const transcribeTool = tools.find((item) => item.name === 'transcribe_audio');
  assert.equal(transcribeTool.inputSchema.properties.model.default, 'auto/transcribe-best');
  const listModels = tools.find((item) => item.name === 'list_models');
  assert.ok(listModels.inputSchema.properties.category.enum.includes('transcribe'));
  const getTask = tools.find((item) => item.name === 'get_task');
  assert.ok(getTask.inputSchema.properties.kind.enum.includes('transcribe'));
});

test('desktop/mcp.mjs 兼容 PRISMGATE_* 与 GM_* 变量，支持转写任务查询，并在 tools/list 与 tools/call 执行策略', async () => {
  let policyMode = 'all';
  const stub = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer test-sub-key') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url === '/api/v1-gateway/mcp-policy') {
      if (policyMode === 'legacy-404') {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
        return;
      }
      if (policyMode === 'error-500') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'internal' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      if (policyMode === 'disabled') {
        res.end(JSON.stringify({ enabled: false, exposeImage: false, exposeVideo: false, exposeAudio: false, disabledTools: [] }));
        return;
      }
      if (policyMode === 'no-video-audio') {
        res.end(JSON.stringify({ enabled: true, exposeImage: true, exposeVideo: false, exposeAudio: false, disabledTools: ['generate_video', 'generate_music', 'text_to_speech', 'transcribe_audio'] }));
        return;
      }
      res.end(JSON.stringify({ enabled: true, exposeImage: true, exposeVideo: true, exposeAudio: true, disabledTools: [] }));
      return;
    }
    if (req.url === '/v1/audio/transcriptions' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: JSON.parse(body).model }));
      return;
    }
    if (req.url === '/v1/audio/transcriptions/task-asr-1' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'task-asr-1', status: 'succeeded', text: 'hello' }));
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'demo/m1', category: 'text' }] }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const { port } = stub.address();

  try {
    // 1. PRISMGATE_* 与旧 GM_* 环境变量均兼容，且可查询 transcribe 任务
    for (const env of [
      { PRISMGATE_API_BASE: `http://127.0.0.1:${port}`, PRISMGATE_API_KEY: 'test-sub-key' },
      { GM_BASE_URL: `http://127.0.0.1:${port}`, GM_API_KEY: 'test-sub-key' },
    ]) {
      const msgs = await runMcpSession(env, [
        { method: 'initialize', params: {} },
        { method: 'tools/call', params: { name: 'list_models', arguments: { category: 'all', only_recommended: false } } },
        { method: 'tools/call', params: { name: 'transcribe_audio', arguments: { audio_base64: 'YQ==' } } },
        { method: 'tools/call', params: { name: 'get_task', arguments: { task_id: 'task-asr-1', kind: 'transcribe' } } },
      ]);
      assert.equal(msgs[0].result?.serverInfo?.name, 'prismgate');
      assert.equal(JSON.parse(msgs[1].result.content[0].text)[0].id, 'demo/m1');
      assert.equal(JSON.parse(msgs[2].result.content[0].text).model, 'auto/transcribe-best');
      assert.equal(JSON.parse(msgs[3].result.content[0].text).text, 'hello');
    }

    const env = { PRISMGATE_API_BASE: `http://127.0.0.1:${port}`, PRISMGATE_API_KEY: 'test-sub-key' };

    // 2. 分类策略：关闭 video 与 audio 后 tools/list 过滤且 tools/call 拒绝
    policyMode = 'no-video-audio';
    const filtered = await runMcpSession(env, [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'transcribe_audio', arguments: { audio_base64: 'YQ==' } } },
      { method: 'tools/call', params: { name: 'list_models', arguments: { category: 'all', only_recommended: false } } },
    ]);
    const listedNames = filtered[0].result.tools.map((t) => t.name);
    assert.ok(listedNames.includes('generate_image'));
    assert.equal(listedNames.includes('generate_video'), false);
    assert.equal(listedNames.includes('transcribe_audio'), false);
    assert.match(filtered[1].error.message, /已被本机策略禁用/);
    assert.equal(filtered[2].error, undefined);

    // 3. core.mcp 总开关关闭：tools/list 返回空数组，tools/call 拒绝
    policyMode = 'disabled';
    const disabled = await runMcpSession(env, [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'list_models', arguments: {} } },
    ]);
    assert.deepEqual(disabled[0].result.tools, []);
    assert.match(disabled[1].error.message, /已停用/);

    // 4. 旧版网关（策略接口 404）：安全降级为只读安全集合，查询工具可用，生成/变更类工具拒绝
    policyMode = 'legacy-404';
    const legacy = await runMcpSession(env, [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'list_models', arguments: { category: 'all', only_recommended: false } } },
      { method: 'tools/call', params: { name: 'transcribe_audio', arguments: { audio_base64: 'YQ==' } } },
    ]);
    const legacyNames = legacy[0].result.tools.map((t) => t.name);
    assert.deepEqual(
      legacyNames.sort(),
      ['get_analytics', 'get_capabilities', 'get_task', 'list_models', 'route_preview'],
    );
    assert.equal(legacy[1].error, undefined);
    assert.match(legacy[2].error.message, /只读安全模式/);

    // 5. 策略接口 500 或网关未启动：工具照常列出，调用一律拒绝
    policyMode = 'error-500';
    const failed = await runMcpSession(env, [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'list_models', arguments: {} } },
    ]);
    assert.equal(failed[0].result.tools.length, tools.length);
    assert.equal(failed[1].error.message, 'HTTP 500');
  } finally {
    await new Promise((r) => stub.close(r));
  }
  const offline = await runMcpSession(
    { PRISMGATE_API_BASE: `http://127.0.0.1:${port}`, PRISMGATE_API_KEY: 'test-sub-key' },
    [
      { method: 'tools/list', params: {} },
      { method: 'tools/call', params: { name: 'generate_image', arguments: { prompt: 'x' } } },
    ],
  );
  assert.equal(offline[0].result.tools.length, tools.length);
  assert.match(offline[1].error.message, /调用失败/);
});

test('stage-source.mjs 按 git ls-files 受控目录筛选，不漏近期源码并排除运行数据、账号与产物', () => {
  const files = listStageableFiles(root);
  for (const required of [
    'SECURITY.md',
    'packages/gateway/src/event-bus.ts',
    'packages/gateway/src/task-checkpoint.ts',
    'desktop/src/format.ts',
    'desktop/src/workbench/commandRegistry.ts',
    'desktop/src/workbench/panelState.ts',
    'desktop/src/modals/CommandPaletteModal.tsx',
    'desktop/src/pages/PermissionTags.tsx',
    'tests/unit/declarative-ui.test.mjs',
    'tests/unit/p1-command-palette.test.mjs',
    'tests/unit/p1-contributes-and-event-bus.test.mjs',
    'tests/unit/p1-durable-lifecycle.test.mjs',
    'tests/unit/pr3-entitlement-and-route-lifecycle.test.mjs',
    'tests/unit/zero-coupling-guard.test.mjs',
  ]) {
    assert.ok(files.includes(required), `源码导出清单缺少 ${required}`);
  }

  for (const forbidden of [
    '.env',
    '.runtime/gate.sqlite',
    'desktop/.runtime/runtime.json',
    'desktop/dist/service.cjs',
    'desktop/node_modules/esbuild/index.js',
    'release/PrismGate/PrismGate.exe',
    'data/accounts.json',
    'desktop/data/tasks.db',
    'desktop/src/runtime.json',
    'packages/gateway/src/secret.pem',
    '.github/workflows/ci.yml',
    '../outside.txt',
  ]) {
    assert.equal(isAllowedSourcePath(forbidden), false, `不应允许导出 ${forbidden}`);
  }
});
