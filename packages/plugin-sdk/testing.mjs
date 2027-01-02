/**
 * @prismgate/plugin-sdk 离线单元测试夹具（零外部依赖）。
 *
 * 用于在脱离 Electron 与真实网络的环境下测试 `webProvider` 等代码插件的
 * `models()`、`accounts()`、`benefits`（`readAccountInfo`）与 `execute()`。
 */

import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { evaluateCheckResult, inspect } from './check.mjs';
import { contextCapabilities, submissionEvidence } from './context.mjs';
import { instantiate } from './instantiate.mjs';
import { validatePanelSchema, validatePluginKind } from './validation.mjs';

let sdkHooksRegistered = false;
function ensureVirtualSdkHooks() {
  if (sdkHooksRegistered || typeof registerHooks !== 'function') return;
  sdkHooksRegistered = true;
  const map = new Map([
    ['@prismgate/plugin-sdk', new URL('./index.mjs', import.meta.url).href],
    ['@prismgate/plugin-sdk/instantiate', new URL('./instantiate.mjs', import.meta.url).href],
    ['@prismgate/plugin-sdk/entitlement', new URL('./entitlement.mjs', import.meta.url).href],
    ['@prismgate/plugin-sdk/validation', new URL('./validation.mjs', import.meta.url).href],
    ['@prismgate/plugin-sdk/testing', new URL('./testing.mjs', import.meta.url).href],
  ]);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const mapped = map.get(specifier);
      if (mapped) return { url: mapped, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
}

function cloneValue(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // 忽略不可结构化克隆的对象，退回浅拷贝
    }
  }
  return Array.isArray(value) ? value.slice() : { ...value };
}

/**
 * 创建内存键值存储夹具，模拟 `PluginContext.store`。
 * @param {Record<string, any>} [initial]
 */
export function createMockStore(initial = {}) {
  const data = new Map();
  if (initial && typeof initial === 'object') {
    for (const [k, v] of Object.entries(initial)) {
      data.set(k, cloneValue(v));
    }
  }
  return {
    read(key) {
      return data.has(key) ? cloneValue(data.get(key)) : undefined;
    },
    save(key, value) {
      if (value === undefined) {
        data.delete(key);
        return;
      }
      data.set(key, cloneValue(value));
    },
    snapshot() {
      const out = {};
      for (const [k, v] of data.entries()) {
        out[k] = cloneValue(v);
      }
      return out;
    },
  };
}

function parseRegexKey(pattern) {
  if (typeof pattern !== 'string' || !pattern.startsWith('/')) return null;
  const lastSlash = pattern.lastIndexOf('/');
  if (lastSlash <= 0) return null;
  const body = pattern.slice(1, lastSlash);
  const flags = pattern.slice(lastSlash + 1);
  if (!/^[dgimsuvy]*$/.test(flags)) return null;
  try {
    return new RegExp(body, flags);
  } catch {
    return null;
  }
}

function toMockResponse(url, raw) {
  if (raw === undefined || raw === null) {
    const empty = Buffer.from('');
    return {
      ok: false,
      status: 404,
      url,
      headers: {},
      buffer: () => empty,
      text: () => '',
      json: () => {
        throw new SyntaxError('Empty mock response body');
      },
    };
  }
  if (typeof raw === 'string') {
    const buf = Buffer.from(raw, 'utf8');
    return {
      ok: true,
      status: 200,
      url,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      buffer: () => buf,
      text: () => raw,
      json: () => JSON.parse(raw),
    };
  }
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    const buf = Buffer.from(raw);
    const str = buf.toString('utf8');
    return {
      ok: true,
      status: 200,
      url,
      headers: {},
      buffer: () => buf,
      text: () => str,
      json: () => JSON.parse(str),
    };
  }

  const isResponseDescriptor =
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    ('status' in raw || 'ok' in raw || 'headers' in raw || 'body' in raw || 'text' in raw || 'json' in raw);

  if (!isResponseDescriptor) {
    const serialized = JSON.stringify(raw);
    const buf = Buffer.from(serialized, 'utf8');
    return {
      ok: true,
      status: 200,
      url,
      headers: { 'content-type': 'application/json' },
      buffer: () => buf,
      text: () => serialized,
      json: () => JSON.parse(serialized),
    };
  }

  const status = typeof raw.status === 'number' ? raw.status : 200;
  const ok = typeof raw.ok === 'boolean' ? raw.ok : status >= 200 && status < 300;
  const headers =
    raw.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers)
      ? { ...raw.headers }
      : {};

  let rawText = '';
  let rawBuf = Buffer.from('');
  let hasExplicitJson = false;
  let explicitJsonValue;

  if (typeof raw.text === 'function' || typeof raw.json === 'function') {
    const textFn =
      typeof raw.text === 'function'
        ? () => String(raw.text())
        : () => JSON.stringify(raw.json());
    const jsonFn =
      typeof raw.json === 'function' ? () => raw.json() : () => JSON.parse(textFn());
    const bufferFn =
      typeof raw.buffer === 'function'
        ? () => Buffer.from(raw.buffer())
        : () => Buffer.from(textFn(), 'utf8');
    return {
      ok,
      status,
      url: typeof raw.url === 'string' ? raw.url : url,
      headers,
      buffer: bufferFn,
      text: textFn,
      json: jsonFn,
    };
  }

  if (raw.json !== undefined) {
    hasExplicitJson = true;
    explicitJsonValue = raw.json;
    rawText = JSON.stringify(raw.json);
    rawBuf = Buffer.from(rawText, 'utf8');
  } else if (raw.text !== undefined) {
    rawText = String(raw.text);
    rawBuf = Buffer.from(rawText, 'utf8');
  } else if (raw.body !== undefined) {
    if (Buffer.isBuffer(raw.body) || raw.body instanceof Uint8Array) {
      rawBuf = Buffer.from(raw.body);
      rawText = rawBuf.toString('utf8');
    } else if (typeof raw.body === 'string') {
      rawText = raw.body;
      rawBuf = Buffer.from(rawText, 'utf8');
    } else {
      hasExplicitJson = true;
      explicitJsonValue = raw.body;
      rawText = JSON.stringify(raw.body);
      rawBuf = Buffer.from(rawText, 'utf8');
    }
  }

  return {
    ok,
    status,
    url: typeof raw.url === 'string' ? raw.url : url,
    headers,
    buffer: () => rawBuf,
    text: () => rawText,
    json: () => (hasExplicitJson ? cloneValue(explicitJsonValue) : JSON.parse(rawText)),
  };
}

function resolveRouteHandler(routes, url) {
  if (Object.hasOwn(routes, url)) {
    return routes[url];
  }

  let bestPrefixKey = '';
  let regexMatch;
  for (const [pattern, target] of Object.entries(routes)) {
    if (pattern === '*' || pattern === 'default') continue;
    const regex = parseRegexKey(pattern);
    if (regex) {
      if (regex.test(url) && regexMatch === undefined) {
        regexMatch = target;
      }
      continue;
    }
    if (url.startsWith(pattern) && pattern.length > bestPrefixKey.length) {
      bestPrefixKey = pattern;
    }
  }

  if (bestPrefixKey) return routes[bestPrefixKey];
  if (regexMatch !== undefined) return regexMatch;
  if (Object.hasOwn(routes, '*')) return routes['*'];
  if (Object.hasOwn(routes, 'default')) return routes.default;
  return undefined;
}

/**
 * 创建离线 `webFetch` 模拟函数，支持路由表（精确/前缀/正则）或自定义处理函数，
 * 并通过 `.calls` 记录全部调用轨迹供断言。
 *
 * @param {Record<string, any> | ((url: string, init?: any, profileId?: string) => any)} [routes]
 */
export function createMockWebFetch(routes = {}) {
  const calls = [];

  const mockFetch = async (profileIdOrUrl, maybeUrl, maybeInit) => {
    let profileId;
    let url;
    let init;
    if (typeof maybeUrl === 'string') {
      profileId = String(profileIdOrUrl ?? 'default');
      url = maybeUrl;
      init = maybeInit || {};
    } else {
      profileId = 'default';
      url = String(profileIdOrUrl ?? '');
      init = maybeUrl && typeof maybeUrl === 'object' ? maybeUrl : {};
    }

    calls.push({ profileId, url, init: cloneValue(init) });

    let rawResult;
    if (typeof routes === 'function') {
      rawResult = await routes(url, init, profileId);
    } else if (routes && typeof routes === 'object') {
      const matched = resolveRouteHandler(routes, url);
      rawResult =
        typeof matched === 'function' ? await matched(url, init, profileId) : matched;
    }

    return toMockResponse(url, rawResult);
  };

  mockFetch.calls = calls;
  return mockFetch;
}

/**
 * 构造完整的离线 `PluginContext`，用于直接单元测试 `webProvider` 插件。
 * @param {object} [options]
 */
export function createMockPluginContext(options = {}) {
  const id = options.id?.trim() || options.manifest?.id || 'mock-plugin';
  const store = options.store || createMockStore();

  if (Array.isArray(options.accounts)) {
    const normalized = options.accounts.map((acc, index) => {
      const accountId = acc?.id || `mock-acc-${index + 1}`;
      return {
        id: accountId,
        profileId: acc?.profileId || accountId,
        label: acc?.label || `Mock Account ${index + 1}`,
        mode: acc?.mode || (acc?.apiKey ? 'api-key' : 'web'),
        enabled: acc?.enabled !== false,
        status: acc?.status || 'ok',
        session: acc?.session || { cookies: [] },
        sessionRevision: acc?.sessionRevision || `rev-${index + 1}`,
        ...acc,
      };
    });
    store.save('ext-accounts/' + id, normalized);
  }

  const webFetch =
    typeof options.webFetch === 'function'
      ? options.webFetch
      : createMockWebFetch(options.webFetch || {});

  const webEval =
    typeof options.webEval === 'function' ? options.webEval : async () => null;

  const dataDir =
    typeof options.dataDir === 'string' && options.dataDir.trim()
      ? options.dataDir.trim()
      : '/mock-plugin-data/' + id;

  const manifest = {
    id,
    name: options.name || options.manifest?.name || id,
    version: '1.0.0',
    protocolVersion: 1,
    adapter: id,
    accountDriver: 'web',
    capabilities: ['text'],
    ...(options.manifest || {}),
  };

  return {
    pluginDir: dataDir,
    dataDir,
    manifest,
    store,
    ...contextCapabilities(manifest, store),
    webFetch,
    webEval,
  };
}

/**
 * 校验插件返回的错误对象是否符合 PrismGate 多账号池故障转移标准契约。
 * @param {any} response 插件 execute() 返回对象
 * @param {{ status?: 429 | 403, scope?: 'model' | 'account' }} [expected]
 */
export function assertFailoverContract(response, expected = {}) {
  if (!response || typeof response !== 'object') {
    throw new Error('故障转移响应必须为对象');
  }
  const wantStatus = expected.status ?? 429;
  if (response.status !== wantStatus) {
    throw new Error(`期望状态码 ${wantStatus}，实际为 ${response.status}`);
  }
  if (response.retryable !== true && response.body?.retryable !== true) {
    throw new Error('故障转移响应必须显式声明 retryable: true');
  }
  const { uncertain, blocked } = submissionEvidence(response);
  if (uncertain || blocked) throw new Error('响应包含受理证据、结果不确定或明确禁止重试，不能切换账号');
  const expectedScope = expected.cooldownScope ?? expected.scope;
  if (expectedScope && response.cooldownScope !== expectedScope) {
    throw new Error(`期望 cooldownScope 为 ${expectedScope}，实际为 ${response.cooldownScope}`);
  }
  if (
    response.cooldownScope !== undefined &&
    response.cooldownScope !== 'model' &&
    response.cooldownScope !== 'account'
  ) {
    throw new Error(`无效的 cooldownScope: ${response.cooldownScope}`);
  }
  if (
    response.retryAfterMs !== undefined &&
    (!Number.isFinite(response.retryAfterMs) || response.retryAfterMs <= 0)
  ) {
    throw new Error(`retryAfterMs 必须为正数，实际为 ${response.retryAfterMs}`);
  }
  return response;
}

/**
 * 官方黑盒 Mock Host 契约测试（脱离 Electron 与 PrismGate 宿主源码运行）。
 * 覆盖清单与安全校验、真实 instantiate 加载、完整 Mock ctx 注入与生命周期冒烟。
 * @param {string} dir 插件目录
 * @param {{ strict?: boolean, security?: boolean }} [options]
 */
export async function runBlackboxContractTest(dir, { strict = false, security = false } = {}) {
  const absDir = resolve(dir);
  const checks = [];
  const record = (name, clause, ok, detail) => {
    checks.push({ name, clause, ok: Boolean(ok), detail });
  };

  const manifest = inspect(absDir, { marketStrict: strict });
  const securityReport = evaluateCheckResult(manifest, { strict, security });
  record('manifest-and-security', 'CONTRACT.md#1', true, `${manifest.id}@${manifest.version} (${securityReport.level})`);

  const pluginKind = validatePluginKind(manifest.pluginKind);
  const isCode = Boolean(manifest.codePlugin);
  if (!isCode) {
    record('declarative-contract', 'CONTRACT.md#1', true, `声明式 ${pluginKind} 清单校验通过`);
    return { ok: true, id: manifest.id, version: manifest.version, pluginKind, codePlugin: false, checks };
  }

  ensureVirtualSdkHooks();
  const entryPath = resolve(absDir, manifest.entry || 'index.mjs');
  const mod = await import(`${pathToFileURL(entryPath).href}?t=${Date.now()}`);
  const plugin = instantiate(mod.default ?? mod);
  const ctx = createMockPluginContext({
    id: manifest.id,
    name: manifest.name,
    manifest,
    accounts: [{ id: 'mock-acc-1', profileId: 'mock-prof-1', label: 'Mock Account', enabled: true, status: 'ok' }],
    webFetch: async () => ({ ok: true, status: 200, json: () => ({ models: [], choices: [{ message: { role: 'assistant', content: 'ok' } }] }) }),
  });

  if (pluginKind === 'panel') {
    const queryFn = plugin?.panelQuery ?? mod.panelQuery;
    if (typeof queryFn !== 'function') {
      throw new Error('动态面板插件必须导出 panelQuery(ctx, args)');
    }
    const schema = await queryFn(ctx, {});
    validatePanelSchema(schema);
    record('panel-query-schema', 'CONTRACT.md#3.2', true, `blocks=${schema.blocks.length}`);
  } else if (pluginKind === 'middleware') {
    const mwFn = plugin?.middleware ?? mod.middleware;
    if (typeof mwFn !== 'function') {
      throw new Error('中间件插件必须导出 middleware(ctx, hook, payload)');
    }
    const firstHook = manifest.middleware?.hooks?.[0] || 'pre-route';
    await mwFn(ctx, firstHook, { action: 'execute', request: { body: {} } });
    record('middleware-dry-run', 'CONTRACT.md#3.3', true, `hook=${firstHook}`);
  } else {
    if (!plugin || typeof plugin.status !== 'function' || typeof plugin.accounts !== 'function' || typeof plugin.models !== 'function') {
      throw new Error('代码提供方必须导出标准 PrismGatePlugin（包含 status / accounts / models）');
    }
    const st = await plugin.status(ctx);
    if (!st || typeof st !== 'object' || typeof st.running !== 'boolean' || !st.account || typeof st.account.state !== 'string') {
      throw new Error('status(ctx) 必须返回包含 running(boolean) 与 account.state 的状态对象');
    }
    record('provider-status', 'CONTRACT.md#3.1', true, `running=${st.running}, state=${st.account.state}`);

    const accList = await plugin.accounts(ctx, 'accounts', {});
    if (!Array.isArray(accList)) {
      throw new Error('accounts(ctx, "accounts", {}) 必须返回数组');
    }
    record('provider-accounts', 'CONTRACT.md#3.1', true, `count=${accList.length}`);

    const modelList = await plugin.models(ctx);
    if (!Array.isArray(modelList)) {
      throw new Error('models(ctx) 必须返回数组');
    }
    record('provider-models', 'CONTRACT.md#3.1', true, `count=${modelList.length}`);

    if (typeof plugin.execute === 'function' && modelList.length > 0) {
      const sampleModel = modelList[0]?.id || 'mock-model';
      const execRes = await plugin.execute(ctx, {
        model: sampleModel,
        kind: modelList[0]?.category || 'text',
        accountId: 'mock-acc-1',
        profileId: 'mock-prof-1',
        body: { messages: [{ role: 'user', content: 'ping' }] },
      });
      if (!execRes || typeof execRes !== 'object') {
        throw new Error('execute(ctx, req) 必须返回结果对象');
      }
      record('provider-execute-smoke', 'CONTRACT.md#4', true, `status=${execRes.status ?? 'n/a'}`);
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    id: manifest.id,
    version: manifest.version,
    pluginKind,
    codePlugin: true,
    checks,
  };
}
