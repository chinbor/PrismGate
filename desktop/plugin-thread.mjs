// 仅加载宿主核验过的入口。Worker 不是第三方代码沙箱。
import { parentPort as port, workerData, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const { entryPath, manifest, dir, home } = workerData;
import { contextCapabilities, instantiate } from '../packages/plugin-sdk/instantiate.mjs';

// 为无 node_modules 的运行态插件提供宿主内置 @prismgate/plugin-sdk 虚拟模块解析（类似 import 'vscode'）。
const SDK_VIRTUAL_MAP = new Map([
  ['@prismgate/plugin-sdk', new URL('../packages/plugin-sdk/index.mjs', import.meta.url).href],
  ['@prismgate/plugin-sdk/instantiate', new URL('../packages/plugin-sdk/instantiate.mjs', import.meta.url).href],
  ['@prismgate/plugin-sdk/entitlement', new URL('../packages/plugin-sdk/entitlement.mjs', import.meta.url).href],
  ['@prismgate/plugin-sdk/validation', new URL('../packages/plugin-sdk/validation.mjs', import.meta.url).href],
  ['@prismgate/plugin-sdk/testing', new URL('../packages/plugin-sdk/testing.mjs', import.meta.url).href],
]);
if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = SDK_VIRTUAL_MAP.get(specifier);
      if (mapped) return { url: mapped, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

const nativeFetch = globalThis.fetch;

function hostMatches(hostname, patterns) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || !Array.isArray(patterns)) return false;
  return patterns.some((raw) => {
    const p = String(raw || '').trim().toLowerCase();
    if (!p) return false;
    if (p.startsWith('*.')) {
      const suffix = p.slice(1);
      return host.endsWith(suffix) && host.length > suffix.length;
    }
    return host === p.replace(/^\[|\]$/g, '');
  });
}

// 受限代码插件进程启用 globalThis.fetch 域名白名单守卫（宿主桥内部仍使用 nativeFetch）。
const perms = manifest?.permissions;
if (
  perms &&
  typeof perms === 'object' &&
  perms.filesystem !== 'host' &&
  !perms.cli?.length &&
  Array.isArray(perms.network)
) {
  const allowedHosts = [...perms.network];
  const guardedFetch = (input, init) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    let target;
    try {
      target = new URL(String(rawUrl || ''));
    } catch {
      throw Error('插件网络请求地址无效');
    }
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(target.hostname.toLowerCase());
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && isLoopback)) {
      throw Error('插件仅允许发起 HTTPS 或白名单内的本机 HTTP 请求');
    }
    if (!hostMatches(target.hostname, allowedHosts)) {
      throw Error('插件网络权限拒绝访问: ' + target.hostname);
    }
    return nativeFetch(input, init);
  };
  Object.defineProperty(globalThis, 'fetch', {
    value: guardedFetch,
    writable: false,
    configurable: false,
  });
}

const extension = manifest.pluginKind === 'middleware' || manifest.pluginKind === 'panel';
const mod = await import(pathToFileURL(entryPath).href);
const entry = mod.default ?? mod;
const plugin = instantiate(entry);
if (extension) {
  if (plugin?.id !== undefined && plugin.id !== manifest.id) throw Error('扩展标识不匹配');
  if (manifest.pluginKind === 'middleware' ? typeof plugin?.middleware !== 'function'
    : typeof plugin?.panelQuery !== 'function' && typeof plugin?.panelAction !== 'function')
    throw Error('扩展入口无效');
} else if (plugin?.id !== manifest.id || typeof plugin.status !== 'function') throw Error('插件入口无效');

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
  let bridgeUrl = process.env.PRISMGATE_BRIDGE_URL || '';
  let bridgeToken = process.env.PRISMGATE_BRIDGE_TOKEN || '';
  if (!bridgeUrl || !bridgeToken) {
    const bridgePath = home ? path.join(home, 'web-bridge.json') : '';
    if (!bridgePath || !fs.existsSync(bridgePath)) {
      throw Error('需要保持 PrismGate 桌面端运行以使用网页会话网络栈');
    }
    const info = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
    bridgeUrl = bridgeUrl || `http://127.0.0.1:${info.port}`;
    bridgeToken = bridgeToken || info.token;
  }
  const r = await nativeFetch(`${bridgeUrl}${endpoint}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bridgeToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product: manifest.id, ...payload }),
    signal: AbortSignal.timeout(170000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data?.error || '网页会话桥请求失败 HTTP ' + r.status);
  return data;
}

const dataDir = process.env.PRISMGATE_PLUGIN_DATA_DIR || undefined;
const scopedStore = { read: key => store('read', key), save: (key, value) => store('save', key, value) };
const capabilitiesForPlugin = contextCapabilities(manifest, scopedStore, (key, value) => store('account-update', key, value));
const ctx = {
  pluginDir: dir,
  ...(dataDir ? { dataDir } : {}),
  manifest,
  store: scopedStore,
  ...capabilitiesForPlugin,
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
  !extension && process.env.NODE_ENV === 'test' && process.env.PRISMGATE_TEST_PROVIDERS && typeof entry === 'function'
    ? await import('./fixture.mjs') : null;

const activeRuns = new Map();
const capabilities = {
  streaming: typeof plugin.executeStream === 'function' || manifest.protocolVersion === 2,
  cancel:
    typeof plugin.cancel === 'function' ||
    typeof plugin.executeStream === 'function' ||
    manifest.protocolVersion === 2,
};

async function invoke(action, args = {}) {
  if (extension) {
    const privateCtx = { manifest, store: ctx.store, ...capabilitiesForPlugin };
    if (action === 'status') return { id: manifest.id, running: true };
    if (action === 'middleware/invoke' && manifest.middleware?.hooks.includes(args.hook))
      return plugin.middleware(privateCtx, args.hook, args.payload);
    if (action === 'panel/query') {
      if (!plugin.panelQuery && manifest.panel?.schema) return manifest.panel.schema;
      return plugin.panelQuery(privateCtx, args);
    }
    if (action === 'panel/action' && plugin.panelAction) return plugin.panelAction(privateCtx, args);
    throw Error('扩展不支持该操作');
  }
  if (
    fixture &&
    !['syncWebAccount', 'webAuthConfig', 'execute'].includes(action) &&
    !(action === 'accounts' && ctx.store.read('ext-accounts/' + manifest.id)?.some((a) => a?.id !== 'fixture'))
  ) {
    const result = fixture.respond(manifest, action, plugin, ctx);
    if (result !== undefined) return result;
  }
  if (action === 'cancel') {
    const runId = args?.runId;
    let cancelled = false;
    if (typeof runId === 'string' && activeRuns.has(runId)) {
      activeRuns.get(runId).abort(Error('任务已取消'));
      cancelled = true;
    }
    if (typeof plugin.cancel === 'function') {
      const res = await plugin.cancel(ctx, args);
      return res ?? { ok: true, cancelled };
    }
    return { ok: true, cancelled };
  }
  const runId = typeof args?.runId === 'string' && args.runId ? args.runId : '';
  const controller = runId ? new AbortController() : null;
  if (controller) activeRuns.set(runId, controller);
  let ended = false;
  const runCtx = controller
    ? {
        ...ctx,
        signal: controller.signal,
        emit(data) {
          if (!ended) port.postMessage({ type: 'stream/chunk', runId, data });
        },
        end(status = 'ok', error) {
          if (ended) return;
          ended = true;
          port.postMessage({ type: 'stream/end', runId, status, error });
        },
      }
    : ctx;
  try {
    switch (action) {
      case 'endpoint':
        return plugin.endpoint(ctx, args);
      case 'status':
        return plugin.status(ctx);
      case 'deviceAuthStart':
        if (typeof plugin.deviceAuthStart !== 'function') throw Error('当前插件不支持设备 OAuth 授权');
        return plugin.deviceAuthStart(ctx, args);
      case 'deviceAuthPoll':
        if (typeof plugin.deviceAuthPoll !== 'function') throw Error('当前插件不支持设备 OAuth 授权');
        return plugin.deviceAuthPoll(ctx, args);
      case 'isRunning':
        return plugin.isRunning?.(ctx) ?? false;
      case 'models':
        return plugin.models(ctx, args);
      case 'refreshModels':
        return plugin.refreshModels ? plugin.refreshModels(ctx, args) : plugin.models(ctx, args);
      case 'power':
        return plugin.power(ctx, args.op);
      case 'testModel': {
        const res = await plugin.testModel(runCtx, args);
        if (controller && args.stream && !ended) {
          runCtx.end(controller.signal.aborted ? 'cancelled' : 'ok');
        }
        return res;
      }
      case 'webAuthConfig':
        return plugin.webAuthConfig ? plugin.webAuthConfig(ctx) : { cookieDomains: [], requiredCookies: [] };
      case 'syncWebAccount':
        if (!plugin.syncWebAccount) throw Error('该插件不支持网页登录同步');
        return plugin.syncWebAccount(ctx, args);
      case 'execute': {
        if (args.stream && typeof plugin.executeStream === 'function') {
          const res = await plugin.executeStream(runCtx, args);
          if (controller && !ended) {
            runCtx.end(controller.signal.aborted ? 'cancelled' : 'ok');
          }
          return res;
        }
        if (!plugin.execute) return { delegateHttp: true };
        const res = await plugin.execute(runCtx, args);
        if (controller && args.stream && !ended) {
          runCtx.end(controller.signal.aborted ? 'cancelled' : 'ok');
        }
        return res;
      }
      case 'accounts':
      case 'revealIdentity':
      case 'login':
      case 'sync':
      case 'poll':
      case 'submitCode':
      case 'toggleAccount':
      case 'removeAccount':
      case 'externalLogin':
      case 'externalKeepalive':
        return plugin.accounts(ctx, action, args);
      default:
        throw Error('插件不支持该操作');
    }
  } catch (error) {
    if (controller && args.stream && !ended) {
      runCtx.end(controller.signal.aborted ? 'cancelled' : 'error', error?.message || '插件执行失败');
    }
    throw error;
  } finally {
    if (controller && activeRuns.get(runId) === controller) activeRuns.delete(runId);
  }
}

port.on('message', async (msg) => {
  try {
    const value = await invoke(msg.action, msg.args);
    if (!msg.notification) port.postMessage({ type: 'result', id: msg.id, value });
  } catch (error) {
    if (!msg.notification) {
      port.postMessage({ type: 'result', id: msg.id, error: error?.message || '插件执行失败' });
    }
  }
});
port.postMessage({
  type: 'ready',
  protocolVersion: manifest.protocolVersion === 2 ? 2 : 1,
  power: Boolean(typeof plugin.power === 'function'),
  capabilities,
});
