import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const servicePath = path.resolve(root, 'desktop/dist/service.cjs');
const desktopRequire = createRequire(path.resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadUpdater() {
  const out = await build({
    entryPoints: [path.resolve(root, 'packages/gateway/src/app-updater.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [path.resolve(root, 'desktop/node_modules')],
  });
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
}

function startService(home, extraEnv = {}) {
  return spawn(process.execPath, [servicePath], {
    cwd: path.resolve(root, 'desktop'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_APP_VERSION: '3.0.0-beta.1',
      PRISMGATE_LOCK_WAIT_MS: '2500',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

async function waitForRuntime(home, timeoutMs = 15000) {
  const file = path.join(home, 'runtime.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      await wait(50);
    }
  }
  throw new Error('等待 runtime.json 超时');
}

async function rpc(runtime, action, args = {}) {
  const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + runtime.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args }),
  });
  return response.json();
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'exit');
  child.kill();
  await Promise.race([exited, wait(5000)]);
}

test('后台 ping 返回应用版本，shutdown 需鉴权并能退出进程', { timeout: 30000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-life-'));
  const child = startService(home);
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const runtime = await waitForRuntime(home);
    const denied = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'shutdown', args: {} }),
    });
    assert.equal(denied.status, 403);

    const ping = await rpc(runtime, 'ping');
    assert.equal(ping.data.protocol, 'prismgate-service-ipc-v4');
    assert.equal(ping.data.version, '3.0.0-beta.1');
    assert.equal(ping.data.pid, runtime.pid);

    const catalog = await rpc(runtime, 'catalog');
    assert.equal(catalog.data.hostVersion, '3.0.0-beta.1');
    assert.equal(catalog.data.apiAvailable, true);
    assert.equal(catalog.data.apiListenError, '');

    const idle = await rpc(runtime, 'shutdown', { ifIdle: true });
    assert.equal(idle.data.ok, true);
    const [code] = await Promise.race([once(child, 'exit'), wait(10000).then(() => ['timeout'])]);
    assert.notEqual(code, 'timeout', stderr);
  } finally {
    await stopChild(child);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('SQLite 单例锁：强杀后可立即重启，残留锁文件不阻止启动，第二实例被拒', { timeout: 40000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-lock-'));
  const first = startService(home);
  try {
    await waitForRuntime(home);
    const second = startService(home);
    let stderr = '';
    second.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const [code] = await Promise.race([once(second, 'exit'), wait(8000).then(() => ['timeout'])]);
    assert.notEqual(code, 'timeout');
    assert.notEqual(code, 0);
    assert.match(stderr, /已在运行|单例锁/);

    first.kill();
    await once(first, 'exit');
    try {
      fs.unlinkSync(path.join(home, 'runtime.json'));
    } catch {}
    assert.equal(fs.existsSync(path.join(home, 'service.lock.sqlite')), true);
    const third = startService(home);
    try {
      const runtime = await waitForRuntime(home);
      const ping = await rpc(runtime, 'ping');
      assert.equal(ping.data.version, '3.0.0-beta.1');
    } finally {
      await stopChild(third);
    }
  } finally {
    await stopChild(first);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('API 端口被占用时后台仍启动，catalog 暴露 apiAvailable 与 apiListenError', { timeout: 20000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-'));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  const child = startService(home, { PRISMGATE_API_PORT: String(port) });
  try {
    const runtime = await waitForRuntime(home);
    const ping = await rpc(runtime, 'ping');
    assert.equal(ping.data.protocol, 'prismgate-service-ipc-v4');
    const catalog = await rpc(runtime, 'catalog');
    assert.equal(catalog.data.apiAvailable, false);
    assert.equal(catalog.data.apiPort, 0);
    assert.match(catalog.data.apiListenError, new RegExp(`API 端口 ${port} 监听失败`));
  } finally {
    await stopChild(child);
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shutdown ifIdle 在有执行中请求时返回忙碌数量且不退出', { timeout: 40000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-busy-'));
  const pluginDir = path.join(home, 'plugin-src');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({
      name: 'prism-busy-test',
      version: '1.0.0',
      type: 'module',
      main: './index.js',
      prism: { protocolVersion: 1, runtime: 'node-stdio', manifest: './prism-plugin.json' },
    }),
  );
  fs.writeFileSync(
    path.join(pluginDir, 'prism-plugin.json'),
    JSON.stringify({
      id: 'busy-text',
      name: '忙碌测试',
      version: '1.0.0',
      adapter: 'node-stdio',
      protocolVersion: 1,
      permissions: [],
      models: [{ id: 'busy-1', capabilities: ['text.generate'] }],
    }),
  );
  fs.writeFileSync(
    path.join(pluginDir, 'index.js'),
    `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line', line => {
  const {method,id,params} = JSON.parse(line);
  const reply = (result) => console.log(JSON.stringify({id, jsonrpc:'2.0', result}));
  if (method === 'discoverModels') return reply({models:[{id:'busy-1', capabilities:['text.generate']}]});
  if (method === 'quote') return reply({costType:'free', worstCaseCents:0});
  if (method === 'execute') {
    setTimeout(() => reply({text:'done'}), 4000);
    return;
  }
  reply({});
});`,
  );
  const archive = path.join(home, 'busy.tgz');
  const packed = path.join(home, 'package');
  fs.cpSync(pluginDir, packed, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('tar', ['-czf', 'busy.tgz', 'package/package.json', 'package/prism-plugin.json', 'package/index.js'], {
    cwd: home,
  });

  const child = startService(home);
  try {
    const runtime = await waitForRuntime(home);
    const imported = await rpc(runtime, 'importProvider', { path: archive });
    assert.equal(imported.error, undefined, imported.error);
    assert.equal(imported.data?.id, 'busy-text');
    const digest = await rpc(runtime, 'providerDigest', { id: 'busy-text' });
    assert.equal((await rpc(runtime, 'trustProvider', { id: 'busy-text', digest: digest.data })).data, true);
    const catalog = await rpc(runtime, 'catalog');
    const key = (await rpc(runtime, 'issueKey', { name: 'busy' })).data;
    const pending = fetch('http://127.0.0.1:' + catalog.data.apiPort + '/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'busy-text/busy-1', messages: [{ role: 'user', content: 'hold' }] }),
    });
    await wait(400);
    const busy = await rpc(runtime, 'shutdown', { ifIdle: true });
    assert.equal(busy.data.ok, false);
    assert.ok(busy.data.busy >= 1);
    assert.equal((await rpc(runtime, 'ping')).data.protocol, 'prismgate-service-ipc-v4');
    await pending;
    const idle = await rpc(runtime, 'shutdown', { ifIdle: true });
    assert.equal(idle.data.ok, true);
    await Promise.race([once(child, 'exit'), wait(10000)]);
  } finally {
    await stopChild(child);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

async function installWebPlugin(runtime, id) {
  const files = {
    'README.md': '# Discover Busy\n',
    'index.mjs': `export default ({ webProvider }) => webProvider({
      id: ${JSON.stringify(id)},
      webUrl: 'https://example.invalid',
      discoverModels: async () => {
        await new Promise((resolve) => setTimeout(resolve, 2500));
        return [{ id: 'busy-1', category: 'text' }];
      },
      execute: () => ({ status: 200, body: { text: 'done' } }),
    });`,
  };
  const preview = await rpc(runtime, 'preview', {
    kind: 'folder',
    package: JSON.stringify({
      name: 'prismgate-plugin-' + id,
      version: '1.0.0',
      type: 'module',
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
      prismGate: { manifest: './prism-plugin.json' },
    }),
    manifest: JSON.stringify({
      id,
      name: 'Discover Busy',
      adapter: id,
      version: '1.0.0',
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
    }),
    bundleFiles: { ...files, 'prism-plugin.json': JSON.stringify({
      id,
      name: 'Discover Busy',
      adapter: id,
      version: '1.0.0',
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
    }) },
  });
  assert.equal(preview.error, undefined, preview.error);
  assert.equal((await rpc(runtime, 'install', { ticket: preview.data.ticket })).error, undefined);
  assert.equal((await rpc(runtime, 'syncWebAccount', { product: id, profileId: id + '-profile', label: 'Busy' })).error, undefined);
}

test('桌面试运行和模型体检在发现模型期间视为忙碌', { timeout: 40000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-discover-busy-'));
  const child = startService(home);
  try {
    const runtime = await waitForRuntime(home);
    for (const [id, action, args] of [
      ['discover-test', 'testModel', { product: 'discover-test', model: 'busy-1', prompt: 'hold' }],
      ['discover-probe', 'probeModels', { product: 'discover-probe', modelIds: ['busy-1'] }],
    ]) {
      await installWebPlugin(runtime, id);
      const pending = rpc(runtime, action, args);
      await wait(400);
      const busy = await rpc(runtime, 'shutdown', { ifIdle: true });
      assert.equal(busy.data.ok, false, action + ' 发现阶段应阻止空闲关停');
      assert.ok(busy.data.busy >= 1);
      const result = await pending;
      assert.equal(result.error, undefined, result.error);
      if (action === 'testModel') assert.equal(result.data?.ok, true);
      if (action === 'probeModels') {
        assert.ok(Array.isArray(result.data));
        assert.equal(result.data[0]?.status, 'ok');
      }
    }
    const idle = await rpc(runtime, 'shutdown', { ifIdle: true });
    assert.equal(idle.data.ok, true);
    await Promise.race([once(child, 'exit'), wait(10000)]);
  } finally {
    await stopChild(child);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('ping 不通时不结束 runtime.json 里被复用的 PID', { timeout: 20000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-stale-pid-'));
  const dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    fs.writeFileSync(
      path.join(home, 'runtime.json'),
      JSON.stringify({ port: 1, token: 'stale-token', pid: dummy.pid }),
    );
    const controlBuild = await build({
      entryPoints: [path.resolve(root, 'desktop/src/backend-control.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
    });
    const control = await import(
      'data:text/javascript;base64,' + Buffer.from(controlBuild.outputFiles[0].text).toString('base64')
    );
    const stopped = await control.stopVerifiedBackend(home);
    assert.equal(stopped.pid, 0);
    assert.equal(dummy.exitCode, null);
    process.kill(dummy.pid, 0);
  } finally {
    await stopChild(dummy);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('空闲才停止的请求没有得到明确答复时，不强制结束后台', { timeout: 30000 }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-unknown-stop-'));
  // 模拟后台能响应 ping，但停止请求报错：此时无法判断是否有生成任务在执行。
  const backend = spawn(process.execPath, ['-e', `
    const server = require('node:http').createServer((req, res) => {
      let text = '';
      req.on('data', chunk => { text += chunk; });
      req.on('end', () => {
        const ping = JSON.parse(text).action === 'ping';
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(ping
          ? { data: { protocol: 'prismgate-service-ipc-v4', version: '3.0.0-beta.1', pid: process.pid } }
          : { error: '服务尚未就绪' }));
      });
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));
  `], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  try {
    const [line] = await once(backend.stdout, 'data');
    fs.writeFileSync(
      path.join(home, 'runtime.json'),
      JSON.stringify({ port: Number(String(line).trim()), token: 'test-token', pid: backend.pid }),
    );
    const controlBuild = await build({
      entryPoints: [path.resolve(root, 'desktop/src/backend-control.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
    });
    const control = await import(
      'data:text/javascript;base64,' + Buffer.from(controlBuild.outputFiles[0].text).toString('base64')
    );
    const stopped = await control.stopVerifiedBackend(home, { ifIdle: true });
    assert.equal(stopped.pid, backend.pid, '必须返回仍存活的 PID，更新入口据此中止');
    assert.equal(control.isPidAlive(backend.pid), true);
    // 不要求空闲的停止（例如启动时替换旧版后台）仍可强制结束已验证的进程。
    await control.stopVerifiedBackend(home);
    assert.equal(control.isPidAlive(backend.pid), false);
  } finally {
    await stopChild(backend);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('listMcpClientsUsingRuntimeNode 能发现占用安装目录 node.exe 的 mcp.mjs 进程', { timeout: 20000 }, async () => {
  if (process.platform !== 'win32') return;
  const updater = await loadUpdater();
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-mcp-'));
  fs.mkdirSync(path.join(installDir, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'desktop'), { recursive: true });
  const nodePath = path.join(installDir, 'runtime', 'node.exe');
  fs.copyFileSync(process.execPath, nodePath);
  const mcpPath = path.join(installDir, 'desktop', 'mcp.mjs');
  fs.writeFileSync(mcpPath, 'setInterval(()=>{}, 1000);\n');
  const child = spawn(nodePath, [mcpPath], { stdio: 'ignore', windowsHide: true });
  try {
    await wait(500);
    const found = updater.listMcpClientsUsingRuntimeNode(installDir);
    assert.ok(found.some((item) => item.pid === child.pid));
    assert.equal(updater.listMcpClientsUsingRuntimeNode(path.join(installDir, 'missing')).length, 0);
  } finally {
    await stopChild(child);
    fs.rmSync(installDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});
