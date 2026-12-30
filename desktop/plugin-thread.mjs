// 仅加载宿主核验过的内置入口。Worker 不是第三方代码沙箱。
import { parentPort as port, workerData, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const { entryPath, manifest, dir, home } = workerData;
import { instantiate } from '../packages/plugin-sdk/instantiate.mjs';

const entry = (await import(pathToFileURL(entryPath).href)).default;
const plugin = instantiate(entry);
if (plugin?.id !== manifest.id || typeof plugin.status !== 'function') throw Error('插件入口无效');

function store(op, key, value) {
  const { port1, port2 } = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(4));
  try {
    port.postMessage({ type: 'store', op, key, value, signal, reply: port2 }, [port2]);
    if (Atomics.wait(signal, 0, 0, 5000) === 'timed-out') throw Error('插件存储超时');
    const result = receiveMessageOnPort(port1)?.message;
    if (!result?.ok) throw Error('插件存储不可用');
    return result.value;
  } finally {
    port1.close();
  }
}

async function callWebBridge(endpoint, payload) {
  const bridgePath = home ? path.join(home, 'web-bridge.json') : '';
  if (!bridgePath || !fs.existsSync(bridgePath)) {
    throw Error('需要保持 PrismGate 桌面端运行以使用网页会话网络栈');
  }
  const { port: bPort, token } = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
  const r = await fetch(`http://127.0.0.1:${bPort}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product: manifest.id, ...payload }),
    signal: AbortSignal.timeout(170000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data?.error || '网页会话桥请求失败 HTTP ' + r.status);
  return data;
}

const ctx = {
  pluginDir: dir,
  manifest,
  store: { read: (key) => store('read', key), save: (key, value) => store('save', key, value) },
  async webFetch(profileId, url, init = {}) {
    const bodyBase64 =
      init.body instanceof Uint8Array || Buffer.isBuffer(init.body)
        ? Buffer.from(init.body).toString('base64')
        : undefined;
    const body = typeof init.body === 'string' ? init.body : undefined;
    const res = await callWebBridge('/web-fetch', {
      profileId,
      url,
      method: init.method || 'GET',
      headers: init.headers || {},
      redirect: init.redirect || 'follow',
      body,
      bodyBase64,
    });
    const raw = Buffer.from(res.bodyBase64 || '', 'base64');
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      url: res.url,
      headers: res.headers || {},
      buffer: () => raw,
      text: () => raw.toString('utf8'),
      json: () => JSON.parse(raw.toString('utf8')),
    };
  },
  async webEval(profileId, url, script, opts = {}) {
    const res = await callWebBridge('/web-eval', {
      profileId,
      url,
      script,
      passive: opts.passive === true,
      reload: Boolean(opts.reload),
      ...(typeof opts.initScript === 'string' && opts.initScript ? { initScript: opts.initScript } : {}),
    });
    return res.value;
  },
};

const fixture =
  process.env.NODE_ENV === 'test' && typeof entry === 'function' ? await import('./fixture.mjs') : null;

async function invoke(action, args) {
  if (fixture && !['syncWebAccount', 'webAuthConfig', 'execute'].includes(action) &&
      !(action === 'accounts' && ctx.store.read('ext-accounts/' + manifest.id)?.length)) {
    const result = fixture.respond(manifest, action, plugin);
    if (result !== undefined) return result;
  }
  switch (action) {
    case 'endpoint':
      return plugin.endpoint(ctx, args);
    case 'status':
      return plugin.status(ctx);
    case 'isRunning':
      return plugin.isRunning?.(ctx) ?? false;
    case 'models':
      return plugin.models(ctx, args);
    case 'refreshModels':
      return plugin.refreshModels ? plugin.refreshModels(ctx, args) : plugin.models(ctx, args);
    case 'power':
      return plugin.power(ctx, args.op);
    case 'testModel':
      return plugin.testModel(ctx, args);
    case 'webAuthConfig':
      return plugin.webAuthConfig ? plugin.webAuthConfig(ctx) : { cookieDomains: [], requiredCookies: [] };
    case 'syncWebAccount':
      if (!plugin.syncWebAccount) throw Error('该插件不支持网页登录同步');
      return plugin.syncWebAccount(ctx, args);
    case 'execute':
      if (!plugin.execute) return { delegateHttp: true };
      return plugin.execute(ctx, args);
    default:
      return plugin.accounts(ctx, action, args);
  }
}

port.on('message', async (msg) => {
  try {
    const value = await invoke(msg.action, msg.args);
    port.postMessage({ type: 'result', id: msg.id, value });
  } catch (error) {
    port.postMessage({ type: 'result', id: msg.id, error: error?.message || '插件执行失败' });
  }
});
port.postMessage({ type: 'ready', power: Boolean(typeof plugin.power === 'function') });
