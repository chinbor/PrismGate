import { randomUUID } from 'node:crypto';
import { evaluateEntitlement, formatUnavailableReason } from './entitlement.mjs';
import { mergeAccountMeta, publicAccountMeta } from './validation.mjs';
export { evaluateEntitlement, formatUnavailableReason } from './entitlement.mjs';
export { webProvider, buildCookieHeader, normalizeBaseUrl } from './web-provider.mjs';
export { buildSapisidAuth } from './google-web.mjs';
export { provider } from './provider.mjs';
export { SYSTEM_EVENTS, validateContributions } from './validation.mjs';
export { createMockStore, createMockWebFetch, createMockPluginContext, assertFailoverContract } from './testing.mjs';

export function cookieMap(cookies = []) {
  const map = new Map();
  for (const c of cookies) {
    if (c?.name && c.value !== undefined) map.set(c.name, String(c.value));
  }
  return map;
}

export function summarizeAccounts(items = []) {
  const total = items.length;
  if (total === 0) {
    return { total: 0, ready: 0, warn: 0, disabled: 0, state: 'missing', summary: '未登录' };
  }
  let ready = 0;
  let warn = 0;
  let disabled = 0;
  for (const x of items) {
    if (x.enabled === false) {
      disabled += 1;
      continue;
    }
    const st = String(x.status || '').toLowerCase();
    if (['ok', 'active', 'ready', 'valid', 'healthy', 'success', ''].includes(st)) {
      ready += 1;
    } else {
      warn += 1;
    }
  }
  if (warn > 0) {
    return {
      total,
      ready,
      warn,
      disabled,
      state: 'warn',
      summary: `${ready}/${total} 可用 · ${warn} 需处理`,
    };
  }
  if (ready > 0) {
    return { total, ready, warn, disabled, state: 'ok', summary: `${ready}/${total} 可用` };
  }
  return { total, ready, warn, disabled, state: 'warn', summary: `0/${total} 可用` };
}

export function definePlugin(plugin) {
  if (!plugin || typeof plugin !== 'object' || !plugin.id) {
    throw new Error('插件定义必须包含 id');
  }
  return plugin;
}

/**
 * 构造 PrismGate 标准多账号池故障转移响应。
 * 宿主收到后会在同一次请求内安全释放当前账号租约并切换下一个可用账号，
 * 同时按 scope（'model' | 'account'）执行隔离冷却。
 */
export function failoverError({
  status = 429,
  scope,
  cooldownScope,
  retryAfterMs = 300_000,
  code,
  error = '当前账号触发频率或配额限制，将自动切换其他可用账号',
} = {}) {
  if (scope !== undefined && cooldownScope !== undefined && scope !== cooldownScope) {
    throw new Error(`failoverError 参数冲突：scope(${scope}) 与 cooldownScope(${cooldownScope}) 不一致`);
  }
  const httpStatus = status === 403 ? 403 : 429;
  const resolvedScope = (cooldownScope ?? scope) === 'account' ? 'account' : 'model';
  const delay = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.round(retryAfterMs) : 60_000;
  const errCode =
    typeof code === 'string' && code.trim()
      ? code.trim()
      : httpStatus === 403
        ? 'ACCOUNT_MODEL_UNAUTHORIZED'
        : 'RATE_LIMITED';
  return {
    status: httpStatus,
    retryable: true,
    cooldownScope: resolvedScope,
    retryAfterMs: delay,
    body: {
      code: errCode,
      retryable: true,
      error: String(error || '当前账号暂不可用，将自动切换其他可用账号'),
    },
  };
}

export function createOpenAIHttpPlugin({ id, baseUrl, capabilities = ['text'], guides = () => [] }) {
  const storeKey = 'ext-accounts/' + id;
  const listAccounts = (ctx) => ctx.store.read(storeKey) || [];
  const saveAccounts = (ctx, list) => ctx.store.save(storeKey, list);

  let catalog;
  return definePlugin({
    id,
    service: id,
    guides,
    async isRunning(ctx) {
      return listAccounts(ctx).some((a) => a.enabled !== false);
    },
    async status(ctx) {
      const list = listAccounts(ctx);
      const running = list.some((a) => a.enabled !== false);
      const g = typeof guides === 'function' ? guides(ctx) : [];
      return {
        id,
        running,
        account: summarizeAccounts(
          list.map((a) => ({ ...a, status: a.enabled !== false ? 'ok' : 'disabled' })),
        ),
        ...(g.length ? { guides: g } : {}),
      };
    },
    async models(ctx, { accountId } = {}) {
      const active = listAccounts(ctx).find((a) => a.enabled !== false && (!accountId || a.id === accountId));
      catalog = undefined;
      if (!active) return [];
      const headers = active?.apiKey ? { Authorization: 'Bearer ' + active.apiKey } : {};
      const r = await fetch(baseUrl + '/models', {
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error('无法拉取插件模型列表 HTTP ' + r.status);
      const body = await r.json();
      const items = Array.isArray(body?.data) ? body.data : [];
      const models = items
        .filter((m) => typeof m?.id === 'string')
        .map((m) => ({
          id: m.id,
          ...Object.fromEntries(['allowed', 'enabled', 'tier', 'requiredTier', 'quota', 'quotas', 'remaining',
            'quotaState', 'offline', 'unavailableReason', 'offlineGuide', 'guideUrl', 'badge', 'canTestWhenOffline']
            .filter(key => Object.hasOwn(m, key)).map(key => [key, m[key]])),
          category: typeof m.category === 'string' ? m.category : capabilities[0] || 'text',
        }));
      catalog = { id: active.id, apiKey: active.apiKey, models: structuredClone(models), expiresAt: Date.now() + 300000 };
      return models;
    },
    async execute(ctx, body, { accountId } = {}) {
      if (!body || typeof body.model !== 'string' || !body.model || body.stream)
        throw Error('仅支持指定模型的非流式请求');
      const active = listAccounts(ctx).find((a) => a.enabled !== false && (!accountId || a.id === accountId));
      if (!active) throw Error('请先为该插件启用账号');
      const models = catalog && catalog.expiresAt > Date.now() && catalog.id === active.id && catalog.apiKey === active.apiKey
        ? catalog.models : await this.models(ctx, { accountId });
      const current = listAccounts(ctx).find(a => a.enabled !== false && a.id === active.id && a.apiKey === active.apiKey);
      if (!current) return { status: 403, body: { error: '账号已变化，请重新选择' } };
      const model = models.find(m => m.id === body.model);
      // 独立 SDK 宿主的旧账号可能只有密钥，没有持久化 ID。
      const option = evaluateEntitlement({ account: { ...current, id: current.id || 'local' }, model, evidence: !!model,
        tiers: ctx.manifest?.tiers });
      if (option.state !== 'authorized') return { status: option.unavailableReason === 'exhausted' ? 429 : 403,
        body: { error: formatUnavailableReason(option.unavailableReason, option) } };
      const r = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + active.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      return { status: r.status, body: await r.json() };
    },
    async testModel(ctx, { model, prompt, accountId }) {
      const t0 = Date.now();
      const { status, body } = await this.execute(ctx, {
        model,
        messages: [{ role: 'user', content: String(prompt || '') }],
      }, { accountId });
      const r = { status, ok: status >= 200 && status < 300 };
      const text = body?.choices?.[0]?.message?.content || '';
      return {
        ok: r.ok,
        text: typeof text === 'string' ? text : JSON.stringify(text),
        images: [],
        videos: [],
        audios: [],
        error: r.ok ? '' : body?.error?.message || body?.error || 'HTTP ' + r.status,
        elapsed_ms: Date.now() - t0,
      };
    },
    async accounts(ctx, op, args = {}) {
      const list = listAccounts(ctx);
      if (op === 'accounts') {
        return list.map((a) => {
          const meta = publicAccountMeta(a.meta);
          return {
            id: a.id,
            label: a.label,
            enabled: a.enabled !== false,
            status: a.enabled !== false ? 'ok' : 'disabled',
            ...(meta ? { meta } : {}),
            ...(args.includeBenefits ? { quotaSyncSupported: false } : {}),
          };
        });
      }
      if (op === 'login') {
        const label = String(args.label || '').trim();
        const apiKey = String(args.apiKey || '').trim();
        if (!label || label.length > 48) throw new Error('请输入账号名称，最多 48 个字符');
        if (!apiKey || apiKey.length > 4096 || /[\r\n\0]/.test(apiKey)) throw new Error('请输入有效的 API Key');
        const existing = args.id ? list.find((x) => x.id === args.id) : null;
        if (existing) {
          existing.label = label;
          existing.apiKey = apiKey;
          existing.baseUrl = baseUrl;
          existing.enabled = true;
          existing.revision = randomUUID();
          const meta = mergeAccountMeta(existing.meta, args.meta);
          if (meta) existing.meta = meta;
          else delete existing.meta;
        } else {
          const created = { id: randomUUID().slice(0, 8), label, apiKey, baseUrl, enabled: true };
          const meta = mergeAccountMeta(undefined, args.meta);
          if (meta) created.meta = meta;
          list.push(created);
        }
        saveAccounts(ctx, list);
        return { status: 'success' };
      }
      if (op === 'toggleAccount') {
        const item = list.find((x) => x.id === args.id);
        if (!item) throw new Error('找不到该账号');
        item.enabled = Boolean(args.enabled);
        saveAccounts(ctx, list);
        return true;
      }
      if (op === 'removeAccount') {
        saveAccounts(
          ctx,
          list.filter((x) => x.id !== args.id),
        );
        return true;
      }
      throw new Error('不支持的账号操作');
    },
  });
}
