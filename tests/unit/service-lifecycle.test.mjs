import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '../..');
const servicePath = path.resolve(root, 'desktop/dist/service.cjs');

function startService(home, extraEnv = {}) {
  return spawn(process.execPath, [servicePath], {
    cwd: path.resolve(root, 'desktop'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_APP_VERSION: '3.0.0-beta.1',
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

    const shutdown = await rpc(runtime, 'shutdown');
    assert.equal(shutdown.data.ok, true);
    const [code] = await Promise.race([once(child, 'exit'), wait(10000).then(() => ['timeout'])]);
    assert.notEqual(code, 'timeout', stderr);
    assert.equal(fs.existsSync(path.join(home, 'service.lock')), false);
  } finally {
    await stopChild(child);
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('后台单例锁拒绝第二实例，并能清理失效锁', { timeout: 30000 }, async () => {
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
    fs.writeFileSync(path.join(home, 'service.lock'), JSON.stringify({ pid: 999999, startedAt: Date.now() }));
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

test('API 端口监听失败时明确退出，不会静默变成 0', { timeout: 20000 }, async () => {
  if (!fs.existsSync(servicePath)) throw new Error('请先构建 desktop/dist/service.cjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-port-'));
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = blocker.address().port;
  const child = startService(home, { PRISMGATE_API_PORT: String(port) });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  try {
    const [code] = await Promise.race([once(child, 'exit'), wait(10000).then(() => ['timeout'])]);
    assert.notEqual(code, 'timeout');
    assert.notEqual(code, 0);
    assert.match(stderr, /API 端口监听失败/);
    assert.equal(fs.existsSync(path.join(home, 'runtime.json')), false);
  } finally {
    await stopChild(child);
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
