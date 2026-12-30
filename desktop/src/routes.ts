import { createReadStream } from 'node:fs';
import Fastify from 'fastify';
import { randomBytes, createHash } from 'node:crypto';
import { products } from './packages.js';
import { requestDigest, type executor } from './executor.js';
import type { HealthTracker } from './health.js';

// 仅由本机启动者为隔离联测提供，插件清单和 HTTP 客户端不能授予信任。
function localEvidence(plugin: any, account: any, model: any) {
  const raw = process.env.PRISMGATE_LOOPBACK_QUOTE;
  if (!raw || !process.env.PRISMGATE_NEXT_HOME) return;
  let pin;
  try { pin = JSON.parse(raw); } catch { return; }
  if (!pin || pin.pluginId !== plugin.id || pin.modelId !== model.id ||
      pin.baseUrl !== plugin.runtime.baseUrl || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(pin.baseUrl) ||
      pin.apiKeySha256 !== createHash('sha256').update(account.apiKey).digest('hex') ||
      !Number.isSafeInteger(pin.expiresAt) || pin.expiresAt <= Date.now() || pin.expiresAt > Date.now() + 900000 ||
      pin.category !== model.category || !['image','video'].includes(model.category) ||
      !plugin.capabilities.includes(model.category)) return;
  const b = model.billing, q = model.quota;
  if (b?.costType !== 'free' || b.worstCaseCents !== 0 || b.currency !== 'USD' ||
      !Number.isSafeInteger(q?.remaining) || q.remaining < 0 ||
      q.unit !== (model.category === 'image' ? 'images' : 'videos')) return;
  for (const [reported, expected] of [[b, pin.billing], [q, pin.quota]]) {
    if (!expected || typeof reported.source !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(reported.source) ||
        typeof reported.asOf !== 'string' || !Number.isFinite(Date.parse(reported.asOf)) ||
        reported.source !== expected.source || reported.asOf !== expected.asOf) return;
  }
  if (pin.billing.costType !== b.costType || pin.billing.worstCaseCents !== b.worstCaseCents ||
      pin.billing.currency !== b.currency || pin.quota.remaining !== q.remaining || pin.quota.unit !== q.unit) return;
  return {
    expiresAt: Number(pin.expiresAt), baseUrl: String(pin.baseUrl), keyHash: String(pin.apiKeySha256),
    revision: account.revision as string | undefined,
    billing: {costType: b.costType, worstCaseCents: b.worstCaseCents, currency: b.currency, source: b.source, asOf: b.asOf},
    quota: {remaining: q.remaining, unit: q.unit, source: q.source, asOf: q.asOf},
  };
}

export async function fetchHttpModels(plugin: any, accountsList: any[], internal = false) {
  const active = accountsList.filter(
    (x) => x.enabled !== false && x.apiKey && (!x.baseUrl || x.baseUrl === plugin.runtime.baseUrl),
  );
  const lists = await Promise.allSettled(
    active.map(async (account) => {
      const r = await fetch(plugin.runtime.baseUrl + '/models', {
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + account.apiKey },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) {
        await r.body?.cancel();
        throw Error('读取模型失败');
      }
      const body = (await r.json()) as any;
      if (!Array.isArray(body?.data)) throw Error('模型列表无效');
      return body.data;
    }),
  );
  if (active.length && lists.every((l) => l.status === 'rejected')) throw Error('无法拉取插件模型列表');
  const merged = new Map<string, { id: string; category: string; accountId: string; evidence?: ReturnType<typeof localEvidence> }>();
  lists.forEach((list, i) => {
    if (list.status !== 'fulfilled') return;
    for (const m of list.value) {
      if (typeof m?.id !== 'string' || !m.id || merged.has(m.id)) continue;
      merged.set(m.id, {
        id: m.id,
        accountId: active[i].id,
        ...(internal ? { evidence: localEvidence(plugin, active[i], m) } : {}),
        category: typeof m.category === 'string' ? m.category : plugin.capabilities[0] || 'text',
      });
    }
  });
  return [...merged.values()];
}

// 目录没有逐请求报价。不能把积分余额或“已登录”解释为免费。
function publicModel({ id, category, evidence }: { id: string; category?: string; evidence?: ReturnType<typeof localEvidence> }) {
  return {
    id,
    category,
    billing: evidence?.billing ?? { costType: 'unknown', worstCaseCents: null, currency: null, source: null, asOf: null },
    quota: evidence?.quota ?? { remaining: null, unit: null, source: null, asOf: null },
  };
}
const asyncKinds = new Set(['audio', 'video', 'image']);
const taskContract = {
  version: 1,
  quoteDiagnostics: { method: 'GET', path: '/api/v1-gateway/route-preview', query: { diagnostics: '1' } },
  quote: { method: 'POST', path: '/api/v1-gateway/route-preview', header: 'X-Prism-Quote',
    keyPrefix: 'pgq1.', endpoints: ['/v1/images/tasks', '/v1/videos'], maxAgeSeconds: 60 },
  idempotency: {
    header: 'Idempotency-Key',
    maxLength: 256,
    endpoints: ['/v1/images/tasks', '/v1/videos', '/v1/audio/tasks'],
    scope: 'api_key',
    scopeHeader: 'X-Prism-Scope',
    retention: 'job_lifetime',
    claimRetention: 'database_lifetime',
    lookup: { method: 'GET', path: '/v1/idempotency/lookup' },
    cancel: { method: 'POST', path: '/v1/idempotency/cancel' },
    cancelTask: { method: 'POST', path: '/v1/idempotency/tasks/{id}/cancel' },
    ttlSeconds: null,
    replay: 'current_task',
    conflictStatus: 409,
  },
  cancellation: {
    method: 'POST',
    path: '/v1/tasks/{id}/cancel',
    states: ['queued', 'running', 'processing'],
    scopes: ['local', 'plugin'],
    guaranteesRefund: false,
    guaranteesUpstreamStop: false,
  },
};

// 两端读钟可能有毫秒级偏差，签发时在协议上限内留出一秒。
export function quoteExpiry(now: number, evidenceExpiresAt: number) {
  return Math.min(now + taskContract.quote.maxAgeSeconds * 1000 - 1000, evidenceExpiresAt);
}

type Group = { name: string; policy: 'priority' | 'manual' | 'session'; targets: string[] };
type Run = ReturnType<typeof executor>;
export function router(run: Run, read: (id: string) => any, save: (id: string, v: any) => void, health?: HealthTracker, hosted?: (id: string) => boolean) {
  const groups = (): Group[] => read('groups') || [];
  function providers() {
    const installed: any[] = Object.values(read('plugins') || {});
    return [...products, ...installed.filter(x => x.enabled && x.current?.codePlugin).map(x => x.current)];
  }
  function httpPlugins() {
    const installed = read('plugins') || {};
    return Object.values(installed).filter(
      (x: any) => x?.enabled && x?.current?.runtime?.type === 'openai-http',
    ) as any[];
  }
  async function models(targets?: string[]) {
    const status = await run('status');
    const lists = await Promise.all(
      providers()
        .filter((p) => !targets || targets.some((id) => id.startsWith(p.id + '/')))
        .filter((p) => status.some((x: any) => x.id === p.service && x.running))
        .map(async (p) => {
          const list = await run('models', { product: p.id }).catch(() => []);
          return list
            .filter((m: any) => !m.offline)
            .map((m: any) => ({
              id: p.id + '/' + m.id,
              model: p.service + '/' + m.id,
              accountId: m.accountId,
              accountIds:
                Array.isArray(m.accountIds) && m.accountIds.length
                  ? m.accountIds.filter((x: unknown) => typeof x === 'string' && x)
                  : m.accountId
                    ? [m.accountId]
                    : [],
              category: m.category,
            }));
        }),
    );
    const httpLists = await Promise.all(
      httpPlugins()
        .filter((x) => !targets || targets.some((id) => id.startsWith(x.current.id + '/')))
        .map(async (x) => {
          const accs: any[] = read('ext-accounts/' + x.current.id) || [];
          const items = await fetchHttpModels(x.current, accs, true).catch(() => []);
          return items.map((m) => ({
            id: x.current.id + '/' + m.id,
            model: m.id,
            category: m.category,
            accountId: m.accountId,
            accountIds: m.accountId ? [m.accountId] : [],
            runtime: true,
            evidence: m.evidence,
          }));
        }),
    );
    return [...lists.flat(), ...httpLists.flat()] as {
      id: string;
      model: string;
      category: string;
      evidence?: ReturnType<typeof localEvidence>;
      runtime?: boolean;
      accountId?: string;
      accountIds?: string[];
    }[];
  }
  function bindHealthyAccount<T extends { id: string; accountId?: string; accountIds?: string[] }>(item: T): T {
    const ids = item.accountIds?.length ? item.accountIds : item.accountId ? [item.accountId] : [];
    if (ids.length <= 1) return item;
    const healthyId = ids.find((aid) => !health?.isCooling({ modelId: item.id, accountId: aid }));
    return { ...item, accountId: healthyId ?? ids[0] };
  }
  function hasHealthyAccount(item: { id: string; accountId?: string; accountIds?: string[] }) {
    const ids = item.accountIds?.length ? item.accountIds : item.accountId ? [item.accountId] : [];
    if (!ids.length) return !health?.isCooling({ modelId: item.id });
    return ids.some((aid) => !health?.isCooling({ modelId: item.id, accountId: aid }));
  }
  async function select(ref: string, session: string) {
    if (typeof ref !== 'string' || ref.length > 512) throw Error('模型名称无效');
    const aliases: Record<string, string> = {
      'auto/image-best': 'image',
      'auto/video-best': 'video',
      'auto/music-best': 'music',
      'auto/tts-best': 'speech',
      'auto/text-best': 'text',
    };
    if (Object.hasOwn(aliases, ref)) {
      const kind = aliases[ref];
      const candidates = (await models()).filter(
        (m) =>
          m.category === kind || (kind === 'speech' && m.category === 'audio' && /tts|speech/i.test(m.id)),
      );
      if (!candidates.length) throw Error('没有在线的候选模型');
      const healthy = candidates.find(hasHealthyAccount);
      return bindHealthyAccount(healthy ?? candidates[0]);
    }
    const group = groups().find((g) => 'group/' + g.name === ref);
    const targets = group?.targets || [ref];
    const list = await models(targets);
    const ordered = group?.policy === 'manual' ? targets.slice(0, 1) : targets;
    const available = ordered.flatMap((id) => list.filter((m) => m.id === id));
    if (!available.length) throw Error('没有在线的候选模型');
    if (group?.policy === 'manual') return bindHealthyAccount(available[0]);
    if (group?.policy === 'session') {
      const index = createHash('sha256').update(session).digest().readUInt32BE() % available.length;
      return bindHealthyAccount(available[index]);
    }
    const healthy = available.find(hasHealthyAccount);
    return bindHealthyAccount(healthy ?? available[0]);
  }
  async function edit(action: string, a: any) {
    if (action === 'route') return (await select(a.model, String(a.session || 'default'))).id;
    if (action === 'options')
      return (await models()).map(({ id, model, category }) => ({ id, model, category }));
    if (typeof a.name !== 'string' || !/^[-a-z0-9_]{1,40}$/.test(a.name))
      throw Error('组名可用小写字母、数字、短横线和下划线');
    if (action === 'saveGroup') {
      if (
        !['manual', 'priority', 'session'].includes(a.policy) ||
        !Array.isArray(a.targets) ||
        !a.targets.length ||
        a.targets.length > 32 ||
        new Set(a.targets).size !== a.targets.length
      )
        throw Error('请选择不重复的候选模型');
      const list = await models();
      const kinds = new Set(a.targets.map((id: string) => list.find((m) => m.id === id)?.category));
      if (kinds.size !== 1 || kinds.has(undefined)) throw Error('请选择相同类型的在线模型');
    }
    const next = groups().filter((g) => g.name !== a.name);
    if (action === 'saveGroup') next.push({ name: a.name, policy: a.policy, targets: a.targets });
    save('groups', next);
    return true;
  }
  type Quote = { owner: string; key: string; digest: string; accountId: string; expiresAt: number;
    evidence: NonNullable<ReturnType<typeof localEvidence>> };
  const quotes = new Map<string, Quote>();
  const validKey = (key: unknown) => typeof key === 'string' && /^pgq1[.][A-Za-z0-9_-]{1,251}$/.test(key);
  // 未取得可验证报价的内置产品不能进入预检，也不应触发远端模型探测。
  function pinnedTarget(ref: string) {
    try {
      const pin = JSON.parse(process.env.PRISMGATE_LOOPBACK_QUOTE || 'null');
      return !!pin && !!process.env.PRISMGATE_NEXT_HOME && pin.expiresAt > Date.now() &&
        ref === pin.pluginId + '/' + pin.modelId && httpPlugins().some((x) =>
          x.current.id === pin.pluginId && x.current.runtime.baseUrl === pin.baseUrl &&
          /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(pin.baseUrl));
    } catch { return false; }
  }
  const reject = (reply: any, status: number, code: string) => reply.code(status).send({ code, error: code });
  function eligible(choice: Awaited<ReturnType<typeof select>> | null, kind: string, body: any) {
    return choice?.runtime && choice.id === body.model && choice.accountId && choice.category === kind &&
      choice.evidence && choice.evidence.expiresAt > Date.now() && choice.evidence.quota.remaining >= 1 &&
      (body.n === undefined || body.n === 1) &&
      !health?.isCooling({ modelId: choice.id, accountId: choice.accountId });
  }
  // 只查已托管插件的本地登记和目录缓存。缓存不能证明该会话当前有效或本次有额度。
  function quoteDiagnostics(model: string) {
    const slash = model.indexOf('/');
    const product = model.slice(0, slash);
    if (slash < 1 || slash === model.length - 1 || model.length > 512 ||
        !(hosted?.(product) ?? products.some(p => p.id === product)) ||
        products.some(p => p.id === product && p.adapter === 'node-stdio')) return null;
    const items = read('ext-accounts/' + product);
    const accounts = Array.isArray(items) ? items.filter(Boolean) : [];
    const enabled = accounts.filter(a => a.enabled !== false);
    const matches = enabled.filter(a => Array.isArray(a.cachedModels) &&
      a.cachedModels.some((m: any) => m?.id === model.slice(slash + 1) && !m.offline));
    // 目录按模型名合并，缓存命中一个账号也不证明路由唯一或已签发报价。
    const accountState = !accounts.length ? 'not_configured' : !enabled.length ? 'disabled' : 'enabled';
    const modelCacheMatch = !matches.length ? 'none' : matches.length === 1 ? 'single' : 'multiple';
    const missing = ['ACCOUNT_MODEL_BINDING', 'REQUEST_CREDIT_COST', 'LIVE_QUOTA', 'EXTRA_CASH_LIMIT'];
    const nextSteps = ['该渠道暂不支持绑定报价，无法核实同一账号本次积分成本、余额和额外现金上限。重新登录无法补齐报价。'];
    if (accountState === 'not_configured') nextSteps.unshift('尚未添加账号。可在插件内添加账号查看模型。');
    if (accountState === 'disabled') nextSteps.unshift('账号已停用。可在插件内启用已有账号查看模型。');
    return {
      code: 'UNKNOWN_COST_BLOCKED', localOnly: true, accountEnabled: enabled.length > 0,
      accountState, modelCacheMatch, modelCached: matches.length > 0,
      quoteSupported: false, bindingReason: 'CHANNEL_QUOTE_UNSUPPORTED',
      accountBound: false, requestCredits: null,
      ...publicModel({ id: model }), missing, nextSteps,
    };
  }
  function createApp() {
    const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
    app.addHook('onRequest', async (req, reply) => {
      const auth = req.headers.authorization;
      if (req.headers.origin || !auth?.startsWith('Bearer ') || auth.length > 300)
        return reply.code(401).send({ error: '需要本机子密钥' });
      const byKey = req.routeOptions.url?.startsWith('/v1/idempotency/');
      const expected = req.headers['x-prism-scope'];
      const readOnly = byKey || (req.method === 'GET' && req.routeOptions.url === taskContract.quoteDiagnostics.path);
      const identity = await run('verify', { token: auth.slice(7), readOnly });
      if (!identity) return reply.code(401).send({ error: '授权无效' });
      if (byKey && !expected) return reject(reply, 428, 'SCOPE_REQUIRED');
      if (expected !== undefined && expected !== identity.scopeId)
        return reject(reply, 409, 'SCOPE_MISMATCH');
      Object.assign(req, identity);
    });
    for (const route of ['/v1/assets/:id', '/api/v1-gateway/assets/:id'])
      app.get(route, async (req: any, reply) => {
        const found = await run('asset', { id: req.params.id, principal: req.principal });
        if (!found) return reply.code(404).send({ error: '找不到资产' });
        return reply
          .header('X-Content-Type-Options', 'nosniff')
          .header('Cache-Control', 'private, no-store')
          .type(found[1])
          .send(createReadStream(found[0]));
      });
    for (const [action, contract] of [
      ['lookupRequest', taskContract.idempotency.lookup],
      ['sealRequest', taskContract.idempotency.cancel],
      ['cancelBoundTask', taskContract.idempotency.cancelTask],
    ] as const) {
      app.route({
        method: contract.method as 'GET' | 'POST',
        url: contract.path.replace('{id}', ':task'),
        async handler(req, reply) {
          reply.header('Cache-Control', 'private, no-store');
          const requestId = req.headers['idempotency-key'];
          const { endpoint } = req.query as { endpoint?: string };
          const kind = endpoint === '/v1/images/tasks' ? 'image' : endpoint === '/v1/videos' ? 'video'
            : endpoint === '/v1/audio/tasks' ? 'audio' : null;
          if (!kind || typeof requestId !== 'string' || !requestId || requestId.length > 256 ||
            req.raw.headersDistinct['idempotency-key']?.length !== 1)
            return reject(reply, 400, 'INVALID_IDEMPOTENCY_REQUEST');
          const result = await run(action, { principal: (req as any).principal, requestId, kind,
            task: (req.params as { task?: string }).task,
            scopeId: req.headers['x-prism-scope'] });
          return reply.code(result.status).send(result.body);
        },
      });
    }
    app.post('/v1/tasks/:task/cancel', async (req: any, reply) => {
      const result = await run('clientCancel', { principal: req.principal, task: req.params.task });
      return reply.code(result.status).send(result.body);
    });
    app.get('/api/v1-gateway/capabilities', async (req: any, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      return {
        taskContract: { ...taskContract, idempotency: { ...taskContract.idempotency, scopeId: req.scopeId } },
        models: (await models()).map(publicModel),
        policies: ['manual', 'priority', 'session'],
      };
    });
    app.get('/api/v1-gateway/analytics', async (req: any, reply) => {
      const days = Number(req.query.days ?? 30);
      if (!Number.isInteger(days) || days < 1 || days > 365)
        return reply.code(400).send({ error: '统计窗口无效' });
      return run('clientUsage', { principal: req.principal, days });
    });
    // 只签发指定模型、单张或单段、上限已经核实为零的报价。GET 仍只做路由展示。
    app.post('/api/v1-gateway/route-preview', async (req: any, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { endpoint, body } = req.body || {};
      const key = req.headers['idempotency-key'];
      const kind = endpoint === '/v1/images/tasks' ? 'image' : endpoint === '/v1/videos' ? 'video' : null;
      if (!validKey(key) || !kind || typeof body?.model !== 'string' || /^(auto|group)\//.test(body.model))
        return reject(reply, 400, 'INVALID_QUOTE_REQUEST');
      if (!pinnedTarget(body.model)) return reject(reply, 403, 'UNKNOWN_COST_BLOCKED');
      const choice = await select(body.model, 'default').catch(() => null);
      if (!choice?.evidence || !choice.accountId || !eligible(choice, kind, body))
        return reject(reply, 403, 'UNKNOWN_COST_BLOCKED');
      const now = Date.now();
      const expiresAt = quoteExpiry(now, choice.evidence.expiresAt);
      if (expiresAt <= now) return reject(reply, 409, 'QUOTE_STALE');
      for (const [id, q] of quotes) if (q.expiresAt <= now) quotes.delete(id);
      if (quotes.size >= 1024) return reject(reply, 429, 'QUOTE_LIMIT');
      const quoteToken = randomBytes(32).toString('base64url');
      quotes.set(quoteToken, {owner: req.principal, key, digest: requestDigest(kind,body),
        accountId: choice.accountId, evidence: choice.evidence, expiresAt});
      return { quoteToken, expiresAt, ...publicModel(choice) };
    });
    app.get('/api/v1-gateway/route-preview', async (req: any, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const model = req.query.model;
      if (req.query.diagnostics !== undefined) {
        if (req.query.diagnostics !== '1' || typeof model !== 'string')
          return reject(reply, 400, 'INVALID_DIAGNOSTIC_REQUEST');
        return quoteDiagnostics(model) ?? reject(reply, 404, 'DIAGNOSTICS_UNAVAILABLE');
      }
      const choice = await select(model, req.headers['x-session-id'] || 'default').catch(() => null);
      if (!choice) return reply.code(404).send({ error: '没有在线的候选模型' });
      return { model, selected: choice.id, category: choice.category };
    });
    app.get('/v1/models', async (_, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const online = await models();
      return {
        object: 'list',
        data: [
          ...online.map((item) => ({ object: 'model', ...publicModel(item) })),
          ...groups().map((g) => ({
            object: 'model',
            ...publicModel({
              id: 'group/' + g.name,
              category: online.find((m) => g.targets.includes(m.id))?.category,
            }),
          })),
        ],
      };
    });
    for (const [url, kind] of Object.entries({
      'chat/completions': 'chat',
      'images/generations': 'generate',
      'images/tasks': 'image',
      videos: 'video',
      'audio/tasks': 'audio',
      'audio/speech': 'speech',
      'audio/transcriptions': 'transcribe',
    })) {
      const endpoint = '/v1/' + url;
      if (asyncKinds.has(kind))
        app.get(endpoint + '/:task', async (req: any, reply) => {
          const result = await run('execute', {
            port: req.raw.socket.localPort,
            kind,
            task: req.params.task,
            principal: req.principal,
          });
          return reply.code(result.status).send(result.body);
        });
      app.post(endpoint, async (req: any, reply) => {
        const body = req.body;
        if (typeof body?.model !== 'string') return reply.code(400).send({ error: '请指定模型' });
        const requestId = req.headers['idempotency-key'] || '';
        const token = req.headers['x-prism-quote'];
        const guarded = token !== undefined || String(requestId).startsWith('pgq1.');
        if (guarded && (!validKey(requestId) || !['image','video'].includes(kind)))
          return reject(reply, 400, 'INVALID_QUOTE_REQUEST');
        if (requestId && asyncKinds.has(kind)) {
          const replay = await run('replay', {
            principal: req.principal,
            kind,
            requestId,
            body,
            port: req.raw.socket.localPort,
          });
          if (replay) return reply.code(replay.status).send(replay.body);
        }
        // 已入库的同调用方同请求可只读重放，重启或报价过期后也不会二次派发。
        const quote = guarded ? quotes.get(token) : undefined;
        if (guarded) {
          if (!quote || quote.owner !== req.principal || quote.key !== requestId)
            return reject(reply, 403, 'QUOTE_INVALID');
          if (quote.expiresAt <= Date.now() || !pinnedTarget(body.model)) return reject(reply, 409, 'QUOTE_STALE');
          if (quote.digest !== requestDigest(kind, body)) return reject(reply, 409, 'QUOTE_MISMATCH');
        }
        let ref = body.model;
        if (kind === 'transcribe' && ref === 'gemini-transcribe-1') {
          const available = await models();
          ref = available.find((m) => m.id.endsWith('/' + ref))?.id ?? ref;
        }
        const choice = await select(ref, req.headers['x-session-id'] || 'default').catch(() => null);
        if (quote && (!choice || !eligible(choice, kind, body) || choice.accountId !== quote.accountId ||
          JSON.stringify(choice.evidence) !== JSON.stringify(quote.evidence)))
          return reject(reply, 409, 'QUOTE_STALE');
        if (!choice) return reply.code(503).send({ error: '没有在线的候选模型' });
        try {
          const result = await run(
            'execute',
            {
              port: req.raw.socket.localPort,
              kind,
              principal: req.principal,
              requestId,
              originalBody: body,
              quote: quote && { ...quote.evidence, accountId: quote.accountId, expiresAt: quote.expiresAt },
              product: choice.id.split('/')[0],
              external: !!choice.runtime,
              accountId: choice.accountId,
              model: choice.id.slice(choice.id.indexOf('/') + 1),
              body: { ...body, model: choice.model },
            },
            (data) => {
              if (!reply.sent) {
                reply.hijack();
                reply.raw.writeHead(200, {
                  'content-type': 'text/event-stream',
                  'cache-control': 'no-store',
                });
              }
              reply.raw.write(data);
            },
          );
          if (reply.sent) {
            reply.raw.end();
            return;
          }
          if (result.audio) return reply.type(result.content_type).send(Buffer.from(result.audio, 'base64'));
          return reply.code(result.status || 200).send(result.body);
        } catch {
          if (reply.sent) {
            reply.raw.destroy();
            return;
          }
          return reply.code(502).send({ error: '执行失败，请先确认任务状态' });
        }
      });
    }
    return app;
  }
  async function listen() {
    const app = createApp();
    return Number(
      new URL(
        await app.listen({
          host: '127.0.0.1',
          port: process.env.NODE_ENV === 'test' ? 0 : Number(process.env.PRISMGATE_API_PORT ?? 18998),
        }),
      ).port,
    );
  }
  return { groups, edit, listen, createApp };
}
