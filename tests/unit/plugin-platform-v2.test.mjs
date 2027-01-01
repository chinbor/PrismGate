import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setImmediate as tick } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadProfilesModule() {
  const entry = await build({
    entryPoints: [join(desktopDir, 'src/profiles.ts')],
    write: false,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    packages: 'external',
    nodePaths: [join(desktopDir, 'node_modules')],
  });
  const app = new EventEmitter();
  const isolated = {
    getUserAgent: () => '',
    setUserAgent: () => {},
    fetch: async (url) =>
      new Response(JSON.stringify({ fetched: url }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  };
  class Window extends EventEmitter {
    constructor() {
      super();
      this.webContents = {
        getURL: () => this.url || '',
        setUserAgent: () => {},
        executeJavaScript: async () => 'eval-ok',
      };
    }
    async loadURL(url) {
      this.url = url;
    }
    isDestroyed() {
      return false;
    }
    destroy() {
      this.emit('closed');
    }
  }
  const electron = { app, BrowserWindow: Window, session: { fromPartition: () => isolated } };
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', entry.outputFiles[0].text)(
    (name) => (name === 'electron' ? electron : desktopRequire(name)),
    mod,
    join(desktopDir, 'dist'),
  );
  return { ...mod.exports, app };
}

async function loadPluginHost() {
  const output = join(desktopDir, 'dist', 'host-v2-test.cjs');
  await build({
    entryPoints: [resolve(root, 'packages/gateway/src/plugin-host.ts')],
    platform: 'node',
    bundle: true,
    packages: 'external',
    nodePaths: [join(desktopDir, 'node_modules')],
    outfile: output,
  });
  return { PluginHost: desktopRequire(output).PluginHost, cleanup: () => rmSync(output, { force: true }) };
}

function makeCodeManifest(overrides) {
  const id = overrides.id;
  return {
    id,
    name: id,
    adapter: id,
    version: '1.0.0',
    protocolVersion: overrides.protocolVersion ?? 1,
    accountDriver: 'web',
    capabilities: ['text'],
    entry: 'index.mjs',
    codePlugin: true,
    service: id,
    ...overrides,
  };
}

test('web-bridge 派生令牌绑定 product、阻止跨产品伪造与非法签名并兼容 masterToken', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pg-v2-bridge-'));
  const { webProfiles, derivePluginBridgeToken, app } = await loadProfilesModule();
  webProfiles(home, async () => ({ data: {} }), () => {});
  t.after(() => {
    app.emit('will-quit');
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await tick();

  let bridge;
  for (let i = 0; i < 40; i++) {
    try {
      bridge = JSON.parse(readFileSync(join(home, 'web-bridge.json'), 'utf8'));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  assert.ok(bridge?.port && bridge?.token);

  const tokenA = derivePluginBridgeToken(bridge.token, 'alpha-plugin');
  assert.match(tokenA, /^pgp1\.alpha-plugin\.[a-f0-9]{64}$/);
  const profileId = randomUUID();

  const post = (url, authToken, body) =>
    fetch(`http://127.0.0.1:${bridge.port}${url}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + authToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  // 合法访问自身 product 成功
  const okOwn = await post('/web-fetch', tokenA, {
    product: 'alpha-plugin',
    profileId,
    url: 'https://example.com/api',
  });
  assert.equal(okOwn.status, 200);

  // 伪造其他 product 被 403 拒绝
  const forgedProduct = await post('/web-fetch', tokenA, {
    product: 'beta-plugin',
    profileId,
    url: 'https://example.com/api',
  });
  assert.equal(forgedProduct.status, 403);

  // 非法签名被 403 拒绝
  const badSig = await post('/web-fetch', `pgp1.alpha-plugin.${'0'.repeat(64)}`, {
    product: 'alpha-plugin',
    profileId,
    url: 'https://example.com/api',
  });
  assert.equal(badSig.status, 403);

  // masterToken 保持向后兼容
  const okMaster = await post('/web-fetch', bridge.token, {
    product: 'beta-plugin',
    profileId,
    url: 'https://example.com/api',
  });
  assert.equal(okMaster.status, 200);
});

test('web-bridge 强制校验 permissions.network 域名白名单与 permissions.browser', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pg-v2-perms-'));
  const pluginDir = join(home, 'installed-plugins', 'net-limited');
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'prism-plugin.json'),
    JSON.stringify({
      id: 'net-limited',
      permissions: { network: ['allowed.example', '*.sub.example'], browser: false },
    }),
  );

  const { webProfiles, derivePluginBridgeToken, app } = await loadProfilesModule();
  let policy = { ...JSON.parse(readFileSync(join(pluginDir, 'prism-plugin.json'), 'utf8')), mediaHosts: ['cdn.example'] };
  webProfiles(home, async (action, args) => {
    assert.equal(action, 'pluginBridgePolicy');
    assert.equal(args.product, 'net-limited');
    return { data: policy };
  }, () => {});
  t.after(() => {
    app.emit('will-quit');
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  await tick();

  let bridge;
  for (let i = 0; i < 40; i++) {
    try {
      bridge = JSON.parse(readFileSync(join(home, 'web-bridge.json'), 'utf8'));
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  const token = derivePluginBridgeToken(bridge.token, 'net-limited');
  const profileId = randomUUID();
  const post = (url, body, bearer = token) =>
    fetch(`http://127.0.0.1:${bridge.port}${url}`, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ product: 'net-limited', profileId, ...body }),
    });

  // 白名单精确域名与通配符域名放行
  assert.equal((await post('/web-fetch', { url: 'https://allowed.example/data' })).status, 200);
  assert.equal((await post('/web-fetch', { url: 'https://api.sub.example/data' })).status, 200);

  // 白名单外域名被 403 拦截
  const blocked = await post('/web-fetch', { url: 'https://evil.example/steal' });
  assert.equal(blocked.status, 403);
  const blockedJson = await blocked.json();
  assert.match(blockedJson.error, /无权访问该域名/);

  // browser: false 拒绝 /web-eval
  const blockedEval = await post('/web-eval', { url: 'https://allowed.example/', script: '1+1' });
  assert.equal(blockedEval.status, 403);
  const evalJson = await blockedEval.json();
  assert.match(evalJson.error, /未声明浏览器控制权限/);
  const media = { url: 'https://cdn.example/file', mediaPreview: true, method: 'GET', redirect: 'error' };
  assert.equal((await post('/web-fetch', media, bridge.token)).status, 200);
  assert.equal((await post('/web-fetch', media)).status, 403);
  assert.equal((await post('/web-fetch', { ...media, redirect: 'follow' }, bridge.token)).status, 403);
  assert.equal((await post('/web-fetch', { ...media, mediaPreview: false }, bridge.token)).status, 403);
  policy.permissions.browser = true;
  assert.equal((await post('/web-eval', { url: 'https://cdn.example/', script: '1' })).status, 403);
  policy.mediaHosts = [];
  assert.equal((await post('/web-fetch', media, bridge.token)).status, 403);
  policy = null;
  assert.equal((await post('/web-fetch', { url: 'https://allowed.example/' })).status, 403);
});

test('启用 Node --permission 沙箱的社区代码插件受限于自身目录与专属 plugin-data', async (t) => {
  const { PluginHost, cleanup } = await loadPluginHost();
  const home = mkdtempSync(join(tmpdir(), 'pg-v2-sandbox-'));
  const outsideSecret = join(home, 'secret.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET_VALUE');
  writeFileSync(join(home, 'web-bridge.json'), JSON.stringify({ port: 12345, token: 'master-secret-token' }));

  const id = 'sandboxed-demo';
  const dir = join(home, 'installed-plugins', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'local.txt'), 'local-ok');
  const manifest = makeCodeManifest({
    id,
    permissions: { filesystem: 'plugin-data', network: ['allowed.example'] },
  });
  writeFileSync(join(dir, 'prism-plugin.json'), JSON.stringify(manifest));
  writeFileSync(
    join(dir, 'index.mjs'),
    `
    import fs from 'node:fs';
    import path from 'node:path';
    export default {
      id: '${id}',
      status: () => ({ id: '${id}', running: true }),
      async testModel(ctx, args) {
        const local = fs.readFileSync(path.join(ctx.pluginDir, 'local.txt'), 'utf8');
        const dataFile = path.join(ctx.dataDir, 'note.txt');
        fs.writeFileSync(dataFile, 'persisted-ok');
        const roundtrip = fs.readFileSync(dataFile, 'utf8');
        let secretError = null;
        try {
          fs.readFileSync(args.secretPath, 'utf8');
        } catch (err) {
          secretError = err.code || err.message;
        }
        return {
          local,
          roundtrip,
          secretError,
          bridgeTokenPrefix: (process.env.PRISMGATE_BRIDGE_TOKEN || '').slice(0, 20),
          hasMasterToken: process.env.PRISMGATE_BRIDGE_TOKEN === 'master-secret-token',
          hasBridgeUrl: process.env.PRISMGATE_BRIDGE_URL === 'http://127.0.0.1:12345',
        };
      },
    };
    `,
  );

  const data = new Map();
  const host = new PluginHost({
    pluginsRoot: join(home, 'plugins'),
    home,
    read: (k) => data.get(k),
    save: (k, v) => data.set(k, v),
  });
  t.after(async () => {
    await host.close();
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  host.registerExternal(manifest, dir);
  const res = await host.callPlugin(id, 'testModel', { secretPath: outsideSecret });
  assert.equal(res.local, 'local-ok');
  assert.equal(res.roundtrip, 'persisted-ok');
  assert.equal(res.secretError, 'ERR_ACCESS_DENIED');
  assert.equal(res.bridgeTokenPrefix, `pgp1.${id}.`.slice(0, 20));
  assert.equal(res.hasMasterToken, false);
  assert.equal(res.hasBridgeUrl, true);
  assert.equal(existsSync(join(home, 'plugin-data', id, 'note.txt')), true);
});

test('JSON-RPC v2 插件实时推送 stream/chunk、支持 cancel 通知帧并兼容 v1 回退与 registerOverride', async (t) => {
  const { PluginHost, cleanup } = await loadPluginHost();
  const home = mkdtempSync(join(tmpdir(), 'pg-v2-rpc-'));
  const pluginsRoot = join(home, 'plugins');
  mkdirSync(pluginsRoot, { recursive: true });

  const v2Id = 'stream-v2';
  const v2Dir = join(home, 'installed-plugins', v2Id);
  mkdirSync(v2Dir, { recursive: true });
  const v2Manifest = makeCodeManifest({ id: v2Id, protocolVersion: 2 });
  writeFileSync(join(v2Dir, 'prism-plugin.json'), JSON.stringify(v2Manifest));
  writeFileSync(
    join(v2Dir, 'index.mjs'),
    `
    export default {
      id: '${v2Id}',
      status: () => ({ id: '${v2Id}', running: true }),
      async executeStream(ctx, args) {
        if (args.mode === 'cancel') {
          ctx.emit({ delta: 'start' });
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => resolve('not-cancelled'), 5000);
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(t);
              reject(Error('cancelled-by-host'));
            }, { once: true });
          });
          return { ok: true };
        }
        for (const piece of ['a', 'b', 'c']) {
          ctx.emit({ delta: piece });
          await new Promise((r) => setTimeout(r, 10));
        }
        return { ok: true, text: 'abc' };
      },
      async execute() {
        return { ok: true, text: 'fallback' };
      },
    };
    `,
  );

  const v1Id = 'legacy-v1';
  const v1Dir = join(home, 'installed-plugins', v1Id);
  mkdirSync(v1Dir, { recursive: true });
  const v1Manifest = makeCodeManifest({ id: v1Id, protocolVersion: 1 });
  writeFileSync(join(v1Dir, 'prism-plugin.json'), JSON.stringify(v1Manifest));
  writeFileSync(
    join(v1Dir, 'index.mjs'),
    `
    export default {
      id: '${v1Id}',
      status: () => ({ id: '${v1Id}', running: true, ver: 1 }),
      async execute() {
        return { ok: true, text: 'single-shot' };
      },
    };
    `,
  );

  const overrideDir = join(home, 'overrides', v1Id);
  mkdirSync(overrideDir, { recursive: true });
  const overrideManifest = makeCodeManifest({ id: v1Id, protocolVersion: 2 });
  writeFileSync(join(overrideDir, 'prism-plugin.json'), JSON.stringify(overrideManifest));
  writeFileSync(
    join(overrideDir, 'index.mjs'),
    `
    export default {
      id: '${v1Id}',
      status: () => ({ id: '${v1Id}', running: true, ver: 2 }),
    };
    `,
  );

  const data = new Map();
  const host = new PluginHost({
    pluginsRoot,
    home,
    read: (k) => data.get(k),
    save: (k, v) => data.set(k, v),
  });
  t.after(async () => {
    await host.close();
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  host.registerExternal(v2Manifest, v2Dir);
  host.registerExternal(v1Manifest, v1Dir);

  // 1. 流式推送多个分片并收到 stream/end
  const chunks = [];
  let endStatus = null;
  const streamRes = await host.callPluginStream(
    v2Id,
    'execute',
    { prompt: 'hi' },
    (chunk) => chunks.push(chunk),
    (status) => {
      endStatus = status;
    },
  );
  assert.deepEqual(chunks, [{ delta: 'a' }, { delta: 'b' }, { delta: 'c' }]);
  assert.equal(endStatus, 'ok');
  assert.equal(streamRes.text, 'abc');

  // 2. cancel 通知帧中断执行中的流式任务
  const cancelChunks = [];
  let cancelEndStatus = null;
  const runId = 'cancel-run-1';
  const inflight = host.callPluginStream(
    v2Id,
    'execute',
    { runId, mode: 'cancel' },
    (chunk) => {
      cancelChunks.push(chunk);
      host.cancelRun(v2Id, runId);
    },
    (status) => {
      cancelEndStatus = status;
    },
  );
  await assert.rejects(inflight, /cancelled-by-host/);
  assert.deepEqual(cancelChunks, [{ delta: 'start' }]);
  assert.equal(cancelEndStatus, 'cancelled');

  // 3. v1 插件平滑回退单次 callPlugin
  const fallbackChunks = [];
  const fallbackRes = await host.callPluginStream(v1Id, 'execute', {}, (c) => fallbackChunks.push(c));
  assert.equal(fallbackRes.text, 'single-shot');
  assert.deepEqual(fallbackChunks, [{ ok: true, text: 'single-shot' }]);

  // 4. registerOverride 热覆盖并无缝卸载旧进程
  assert.equal((await host.callPlugin(v1Id, 'status')).ver, 1);
  await host.registerOverride(overrideManifest, overrideDir);
  assert.equal((await host.callPlugin(v1Id, 'status')).ver, 2);
});
