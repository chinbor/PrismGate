import { randomUUID } from 'node:crypto';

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

export function createOpenAIHttpPlugin({ id, baseUrl, capabilities = ['text'], guides = () => [] }) {
  const storeKey = 'ext-accounts/' + id;
  const listAccounts = (ctx) => ctx.store.read(storeKey) || [];
  const saveAccounts = (ctx, list) => ctx.store.save(storeKey, list);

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
    async models(ctx) {
      const active = listAccounts(ctx).find((a) => a.enabled !== false);
      const headers = active?.apiKey ? { Authorization: 'Bearer ' + active.apiKey } : {};
      const r = await fetch(baseUrl + '/models', {
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error('无法拉取插件模型列表 HTTP ' + r.status);
      const body = await r.json();
      const items = Array.isArray(body?.data) ? body.data : [];
      return items
        .filter((m) => typeof m?.id === 'string')
        .map((m) => ({
          id: m.id,
          category: typeof m.category === 'string' ? m.category : capabilities[0] || 'text',
        }));
    },
    async execute(ctx, body) {
      if (!body || typeof body.model !== 'string' || !body.model || body.stream)
        throw Error('仅支持指定模型的非流式请求');
      const active = listAccounts(ctx).find((a) => a.enabled !== false);
      if (!active) throw Error('请先为该插件启用账号');
      const r = await fetch(baseUrl + '/chat/completions', {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + active.apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      return { status: r.status, body: await r.json() };
    },
    async testModel(ctx, { model, prompt }) {
      const t0 = Date.now();
      const { status, body } = await this.execute(ctx, {
        model,
        messages: [{ role: 'user', content: String(prompt || '') }],
      });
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
        return list.map((a) => ({
          id: a.id,
          label: a.label,
          enabled: a.enabled !== false,
          status: a.enabled !== false ? 'ok' : 'disabled',
        }));
      }
      if (op === 'login') {
        const label = String(args.label || '').trim();
        const apiKey = String(args.apiKey || '').trim();
        if (!label || label.length > 48) throw new Error('请输入账号名称，最多 48 个字符');
        if (!apiKey || apiKey.length > 256) throw new Error('请输入有效的 API Key');
        const existing = args.id ? list.find((x) => x.id === args.id) : null;
        if (existing) {
          existing.label = label;
          existing.apiKey = apiKey;
          existing.baseUrl = baseUrl;
          existing.enabled = true;
        } else {
          list.push({ id: randomUUID().slice(0, 8), label, apiKey, baseUrl, enabled: true });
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
