import { lstat, open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import Fastify, { type FastifyRequest, type FastifyReply } from 'fastify';
import { randomBytes, createHash } from 'node:crypto';
import { redactDiagnostics, redactText } from './redaction.js';
import { products } from './packages.js';
import { requestDigest, type executor } from './executor.js';
import { type HealthTracker, parseRetryAfterMs } from './health.js';
import { AccountScheduler, verificationRequired } from './account-scheduler.js';
import { evaluateEntitlement, formatUnavailableReason, rankAccounts, tierName, type AccountOption, type CatalogModel } from './entitlements.js';
import { resolveMcpPolicy } from './core-plugins.js';

// 网关子密钥与桌面短时预览分别鉴权，仅共享已授权文件的响应实现。
export async function sendAsset(req: FastifyRequest, reply: FastifyReply, file: string, mime: string) {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile()) return reply.code(404).send({ error: '找不到资产' });
  const size = stat.size;
  reply.header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .header('Cache-Control', 'private, no-store')
    .header('Accept-Ranges', 'bytes');
  let start = 0, end = size - 1;
  const range = req.headers.range;
  if (range !== undefined) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
    if (match?.[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(end, Number(match[2]));
    } else if (match?.[2]) {
      start = Math.max(0, size - Number(match[2]));
    } else start = size;
    if (start >= size || start > end) return reply.code(416).header('Content-Range', 'bytes */' + size).send();
    reply.code(206).header('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
  }
  const handle = await open(file, 'r').catch(() => null);
  const actual = await handle?.stat().catch(() => null);
  if (!handle || !actual || actual.dev !== stat.dev || actual.ino !== stat.ino || actual.size !== size) {
    await handle?.close();
    return reply.removeHeader('Content-Range').code(404).send({ error: '找不到资产' });
  }
  reply.type(mime).header('Content-Length', end - start + 1);
  if (req.method === 'HEAD' || !size) {
    await handle.close();
    // Fastify 的自动 HEAD 处理会把空 payload 的长度改为 0，实际文件流则会被读完。
    return reply.send(Readable.from([]));
  }
  return reply.send(handle.createReadStream({ start, end }));
}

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

type Evidence = ReturnType<typeof localEvidence>;
type Model = CatalogModel<Evidence> & { inferredCategory?: boolean };
function summary(m: Model) {
  return {
    requiredTier: tierName(m.requiredTier ?? m.tier),
    eligibleAccountCount: m.eligibleAccountCount ?? 0,
    totalAccountCount: m.totalAccountCount ?? 0,
    quotaState: m.quotaState ?? 'unknown',
    unavailableReason: formatUnavailableReason(m.unavailableReason, m),
  };
}

// 只保留可公开的目录字段。冷却期间展示上一次目录，不向已熔断账号重新请求 /models。
const catalogs = new WeakMap<AccountScheduler, Map<string, Model[]>>();
export async function fetchHttpModels(plugin: any, accountsList: any[], internal = false,
  scheduler = new AccountScheduler(), health?: HealthTracker) {
  const active = accountsList.filter(
    (x) => x.enabled !== false && x.apiKey && (!x.baseUrl || x.baseUrl === plugin.runtime.baseUrl),
  );
  const cache = catalogs.get(scheduler) ?? new Map<string, Model[]>();
  catalogs.set(scheduler, cache);
  const discover = async (account: any) => {
    const key = JSON.stringify([plugin.id, account.id, plugin.runtime.baseUrl, account.revision]);
    const state = scheduler.snapshot(plugin.id, account.id);
    if (state.state !== 'active' || ['verification', 'expired'].includes(account.status)) return cache.get(key) ?? [];
    const r = await fetch(plugin.runtime.baseUrl + '/models', {
      redirect: 'error', headers: { Authorization: 'Bearer ' + account.apiKey }, signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      if (r.status === 429) scheduler.block(plugin.id, account.id, 'cooldown', parseRetryAfterMs(r.headers.get('retry-after')));
      else if (r.status === 401) scheduler.block(plugin.id, account.id, 'expired');
      else if (r.status === 403 && verificationRequired(await r.json().catch(() => null)))
        scheduler.block(plugin.id, account.id, 'verification');
      else if (r.status >= 500) scheduler.block(plugin.id, account.id, 'backoff');
      if (!r.bodyUsed) await r.body?.cancel();
      if (scheduler.snapshot(plugin.id, account.id).state !== 'active') return cache.get(key) ?? [];
      throw Error('读取模型失败');
    }
    const body = (await r.json()) as any;
    if (!Array.isArray(body?.data)) throw Error('模型列表无效');
    const rows: Model[] = [];
    for (const m of body.data) {
      if (typeof m?.id !== 'string' || !m.id) continue;
      const { requiredTier, quotaState, unavailableReason } = evaluateEntitlement({
        account, model: m, evidence: true, tiers: plugin.tiers ?? m.tiers,
      });
      rows.push({
        id: m.id, requiredTier, quotaState, unavailableReason,
        category: typeof m.category === 'string' ? m.category : plugin.capabilities?.[0] || 'text',
        ...Object.fromEntries(['offlineGuide', 'guideUrl', 'badge', 'canTestWhenOffline']
          .filter(key => Object.hasOwn(m, key)).map(key => [key, m[key]])),
        ...(internal && !m.category && { inferredCategory: true }),
        ...(internal ? { evidence: localEvidence(plugin, account, m) } : {}),
      });
    }
    cache.set(key, rows.map(({evidence, ...row}) => row));
    return rows;
  };
  const lists: PromiseSettledResult<Model[]>[] = [];
  let cursor = 0;
  // 保持账号顺序，限制每轮目录请求的扇出。
  await Promise.all(Array.from({ length: Math.min(2, active.length) }, async () => {
    while (cursor < active.length) {
      const i = cursor++;
      try { lists[i] = { status: 'fulfilled', value: await discover(active[i]) }; }
      catch (reason) { lists[i] = { status: 'rejected', reason }; }
    }
  }));
  if (active.length && lists.every(l => l.status === 'rejected')) throw Error('无法拉取插件模型列表');
  const merged = new Map<string, Model>();
  lists.forEach((list, i) => {
    if (list.status !== 'fulfilled') return;
    for (const m of list.value) {
      const model = merged.get(m.id) ?? { ...m, accountOptions: [] };
      const accountId = active[i].id;
      if (!model.accountOptions!.some(o => o.accountId === accountId))
        model.accountOptions!.push({ accountId, requiredTier: m.requiredTier, quotaState: m.quotaState, unavailableReason: m.unavailableReason, evidence: m.evidence });
      merged.set(m.id, model);
    }
  });
  return [...merged.values()].map(m => {
    const result = rankAccounts(plugin.id, { ...m, tiers: m.tiers ?? plugin.tiers }, active, scheduler, health);
    // 桌面试运行只识别 offline，不能让未选中账号的模型落入默认端点。
    if (internal) return result;
    return { ...result, accountOptions: result.accountOptions.map(({ revision, ...option }) => option),
      ...(result.unavailableReason && { offline: true, unavailableReason: formatUnavailableReason(result.unavailableReason, result) }) };
  });
}

// 目录没有逐请求报价。不能把积分余额或“已登录”解释为免费。
function publicModel(model: Partial<Model> & { id: string }) {
  const { id, category, evidence } = model;
  return {
    ...(model.totalAccountCount !== undefined ? summary(model as Model) : {}),
    id,
    category,
    billing: evidence?.billing ?? { costType: 'unknown', worstCaseCents: null, currency: null, source: null, asOf: null },
    quota: evidence?.quota ?? { remaining: null, unit: null, source: null, asOf: null },
  };
}
// 显式分类优先。兼容旧目录缺失分类或将转写标为 audio 的情况，只匹配模型名。
function categoryCandidates<T extends Model>(list: T[], kind: string) {
  const exact = list.filter(m => m.category === kind && !m.inferredCategory);
  const pattern = kind === 'speech' ? /tts|speech/i : kind === 'transcribe' ? /transcribe|whisper|asr|stt/i : null;
  return [...exact, ...list.filter(m => {
    const legacy = !m.category || m.inferredCategory || (kind === 'transcribe' && m.category === 'audio');
    return legacy && (m.category === kind || pattern?.test(m.id.slice(m.id.indexOf('/') + 1)));
  })];
}

const taskEndpoints = new Map([
  ['/v1/images/tasks', 'image'], ['/v1/videos', 'video'],
  ['/v1/audio/tasks', 'audio'], ['/v1/audio/transcriptions', 'transcribe'],
]);
const asyncKinds = new Set(taskEndpoints.values());
const taskContract = {
  version: 1,
  quoteDiagnostics: { method: 'GET', path: '/api/v1-gateway/route-preview', query: { diagnostics: '1' } },
  quote: { method: 'POST', path: '/api/v1-gateway/route-preview', header: 'X-Prism-Quote',
    keyPrefix: 'pgq1.', endpoints: ['/v1/images/tasks', '/v1/videos'], maxAgeSeconds: 60 },
  idempotency: {
    header: 'Idempotency-Key',
    maxLength: 256,
    endpoints: [...taskEndpoints.keys()],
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
const UNAVAILABLE_TARGET_REASON = '插件已卸载或未启用，重装后自动恢复';
type Run = ReturnType<typeof executor>;
export function router(run: Run, read: (id: string) => any, save: (id: string, v: any) => void, health?: HealthTracker, hosted?: (id: string) => boolean,
  isRoutesPluginEnabled: () => boolean = () => true) {
  const routesDisabled = (model: unknown) =>
    typeof model === 'string' && model.startsWith('group/') && !isRoutesPluginEnabled();
  const disabledError = '路由策略内置插件已停用，请改用直连模型或重新开启路由策略';
  const storedGroups = (): Group[] => read('groups') || [];
  function providers() {
    const removed = new Set(Array.isArray(read('removed-builtins')) ? read('removed-builtins') : []);
    const activeBuiltins = products.filter((p) => !removed.has(p.id) && (!hosted || hosted(p.id)));
    const installed: any[] = Object.values(read('plugins') || {});
    const extras = installed
      .filter((x) => x.enabled && x.current?.codePlugin && !activeBuiltins.some((p) => p.id === x.current.id))
      .map((x) => x.current);
    return [...activeBuiltins, ...extras];
  }
  function httpPlugins() {
    const installed = read('plugins') || {};
    return Object.values(installed).filter(
      (x: any) => x?.enabled && x?.current?.runtime?.type === 'openai-http',
    ) as any[];
  }
  function pluginAvailable(id: string) {
    return providers().some((p) => p.id === id) || httpPlugins().some((x) => x.current.id === id);
  }
  function targetUnavailable(target: string) {
    const pluginId = String(target || '').split('/')[0];
    return !pluginId || !pluginAvailable(pluginId);
  }
  function decorateGroup(group: Group) {
    const targets = Array.isArray(group?.targets) ? group.targets : [];
    const targetStates = targets.map((id) => targetUnavailable(id)
      ? { id, unavailable: true as const, reason: UNAVAILABLE_TARGET_REASON }
      : { id });
    return {
      ...group,
      targets,
      targetStates,
      ...(targetStates.some((item) => item.unavailable) ? { unavailable: true, unavailableReason: UNAVAILABLE_TARGET_REASON } : {}),
    };
  }
  const groups = () => storedGroups().map(decorateGroup);
  const scheduler = health?.scheduler ?? run.scheduler ?? new AccountScheduler();
  async function models(targets?: string[]) {
    const status = await run('status');
    const requested = (id: string) => !targets || targets.some(t => t.startsWith(id + '/'));
    const lists = await Promise.all(providers().filter(p => requested(p.id)).map(async p => {
      const running = status.some((x: any) => x.id === p.service && x.running);
      const list: Model[] = running ? await run('models', { product: p.id }).catch(() => []) : [];
      // 模型发现可能更新会话和目录，按 RPC 完成后的账号状态筛选。
      const accounts: any[] = read('ext-accounts/' + p.id) || [];
      return list.filter((m: any) => !m.offline).map(m => ({
        ...rankAccounts(p.id, { ...m, tiers: m.tiers ?? p.tiers }, accounts, scheduler, health, p.accountDriver !== 'none' && p.adapter !== 'node-stdio'),
        id: p.id + '/' + m.id, model: p.service + '/' + m.id, runtime: false,
      }));
    }));
    const httpLists = await Promise.all(httpPlugins().filter(x => requested(x.current.id)).map(async x => {
      const accs: any[] = read('ext-accounts/' + x.current.id) || [];
      const items = await fetchHttpModels(x.current, accs, true, scheduler, health).catch(() => []);
      return items.map(m => ({ ...m, id: x.current.id + '/' + m.id, model: m.id, runtime: true }));
    }));
    return [...lists.flat(), ...httpLists.flat()];
  }
  function unavailable(reason: string, retryAfterMs?: number) {
    const status = ['verification', 'expired', 'tier', 'disabled', 'unauthorized', 'unknown', 'error'].includes(reason) ? 403 : 429;
    const error = '没有可用账号，' + formatUnavailableReason(reason);
    return Object.assign(Error(error), { status, statusCode: status, code: 'NO_ELIGIBLE_ACCOUNT',
      unavailableReason: reason, retryAfterMs });
  }
  function selectError(error: any) {
    if (error?.code === 'NO_ELIGIBLE_ACCOUNT' || error?.code === 'MANUAL_TARGET_UNAVAILABLE') throw error;
    return null;
  }
  function choose(available: Awaited<ReturnType<typeof models>>, session?: string) {
    const eligible = available.filter(m => !m.unavailableReason);
    if (!eligible.length) {
      const blocked = available.filter(m => m.retryAfterMs).sort((a,b) => a.retryAfterMs! - b.retryAfterMs!)[0] ?? available[0];
      if (!blocked) throw Error('没有在线的候选模型');
      throw unavailable(blocked.unavailableReason || 'unknown', blocked.retryAfterMs);
    }
    const index = session === undefined ? 0 : createHash('sha256').update(session).digest().readUInt32BE() % eligible.length;
    return eligible[index];
  }
  // 所有账号已被熔断时，插件可能不再返回目录。仍要区分账号受限和没有在线模型。
  function rejectBlockedProducts(ids: string[]) {
    for (const product of new Set(ids)) {
      const accounts: any[] = (read('ext-accounts/' + product) || []).filter((a: any) => a.enabled !== false);
      if (!accounts.length) continue;
      const states = accounts.map(a => {
        const state = scheduler.snapshot(product, a.id);
        const reason = ['verification', 'expired'].includes(a.status) ? a.status : state.state;
        return { reason, retry: state.retryAfterMs };
      });
      if (states.some(s => s.reason === 'active')) continue;
      const blocked = states.filter(s => s.retry).sort((a, b) => a.retry - b.retry)[0] ?? states[0];
      throw unavailable(blocked.reason, blocked.retry || undefined);
    }
  }
  async function select(ref: string, session: string, requestKind?: string) {
    if (typeof ref !== 'string' || ref.length > 512) throw Error('模型名称无效');
    const aliases: Record<string, string> = {
      'auto/image-best': 'image',
      'auto/video-best': 'video',
      'auto/music-best': 'music',
      'auto/tts-best': 'speech',
      'auto/transcribe-best': 'transcribe',
      'auto/text-best': 'text',
    };
    if (Object.hasOwn(aliases, ref)) {
      const kind = aliases[ref];
      const candidates = categoryCandidates(await models(), kind);
      if (!candidates.length) {
        const plugins = [...providers(), ...httpPlugins().map(x => x.current)];
        rejectBlockedProducts(plugins.filter(p => p.capabilities?.includes(kind)).map(p => p.id));
      }
      return choose(candidates);
    }
    if (requestKind === 'transcribe' && !ref.includes('/')) {
      const matches = (await models()).filter(m => m.id.slice(m.id.indexOf('/') + 1) === ref);
      return choose(categoryCandidates(matches, requestKind));
    }
    const group = storedGroups().find((g) => 'group/' + g.name === ref);
    const manual = group?.policy === 'manual';
    const targets = manual ? group.targets.slice(0, 1)
      : group ? group.targets.filter(id => !targetUnavailable(id)) : [ref];
    const list = await models(targets);
    const available = targets.flatMap(id => list.filter(m => m.id === id));
    if (!available.length) {
      rejectBlockedProducts(targets.map(target => target.split('/')[0]));
      if (manual) throw Object.assign(Error('手动固定的首个模型已停用或不可用，请检查路由策略'), {
        statusCode: 503, code: 'MANUAL_TARGET_UNAVAILABLE',
      });
    }
    return choose(available, group?.policy === 'session' ? session : undefined);
  }
  async function edit(action: string, a: any) {
    if (action === 'route' && routesDisabled(a.model)) throw Error(disabledError);
    if (action === 'route') return (await select(a.model, String(a.session || 'default'))).id;
    if (action === 'options')
      return (await models()).map(m => ({ id: m.id, model: m.model, category: m.category, ...summary(m) }));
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
    const next = storedGroups().filter((g) => g.name !== a.name);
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
    app.setErrorHandler((err: any, _req, reply) => {
      if (err.code === 'MANUAL_TARGET_UNAVAILABLE')
        return reply.code(err.statusCode).send({ code: err.code, error: redactText(err.message) });
      if (err.code !== 'NO_ELIGIBLE_ACCOUNT') {
        const status = err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
        return reply.code(status).send({ error: status >= 500 ? '网关处理失败' : redactText(err.message) });
      }
      if (err.retryAfterMs) reply.header('Retry-After', Math.ceil(err.retryAfterMs / 1000));
      return reply.code(err.status).send(redactDiagnostics({ code: err.code, error: err.message,
        unavailableReason: err.unavailableReason, retryAfterMs: err.retryAfterMs }));
    });
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'GET' && (req.routeOptions.url === '/health' || req.routeOptions.url === '/healthz')) {
        if (req.headers.origin) return reply.code(403).send({ error: '禁止跨站访问' });
        return;
      }
      const auth = req.headers.authorization;
      if (req.headers.origin || !auth?.startsWith('Bearer ') || auth.length > 300)
        return reply.code(401).send({ error: '需要本机子密钥' });
      const byKey = req.routeOptions.url?.startsWith('/v1/idempotency/');
      const expected = req.headers['x-prism-scope'];
      const readOnly =
        byKey ||
        (req.method === 'GET' &&
          (req.routeOptions.url === taskContract.quoteDiagnostics.path ||
            req.routeOptions.url === '/api/v1-gateway/mcp-policy'));
      const identity = await run('verify', { token: auth.slice(7), readOnly });
      if (!identity) return reply.code(401).send({ error: '授权无效' });
      if (byKey && !expected) return reject(reply, 428, 'SCOPE_REQUIRED');
      if (expected !== undefined && expected !== identity.scopeId)
        return reject(reply, 409, 'SCOPE_MISMATCH');
      Object.assign(req, identity);
    });
    for (const healthPath of ['/health', '/healthz'])
      app.get(healthPath, async (_req, reply) => {
        reply.header('Cache-Control', 'no-store');
        return { ok: true, status: 'ok', service: 'prismgate', uptimeSec: Math.floor(process.uptime()) };
      });
    for (const route of ['/v1/assets/:id', '/api/v1-gateway/assets/:id'])
      app.get(route, async (req: any, reply) => {
        const found = await run('asset', { id: req.params.id, principal: req.principal });
        if (!found) return reply.code(404).send({ error: '找不到资产' });
        return sendAsset(req, reply, found[0], found[1]);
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
          const kind = endpoint && taskEndpoints.get(endpoint);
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
    app.get('/api/v1-gateway/mcp-policy', async (_req: any, reply) => {
      reply.header('Cache-Control', 'private, no-store');
      const coreMap = typeof read === 'function' ? read('core-plugins') : null;
      const mcpConfig = typeof read === 'function' ? read('core-plugin-config/core.mcp') : null;
      return resolveMcpPolicy(
        coreMap && typeof coreMap === 'object' && !Array.isArray(coreMap) ? coreMap : null,
        mcpConfig,
      );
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
      if (routesDisabled(body?.model)) return reply.code(403).send({ error: disabledError });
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
      if (routesDisabled(model)) return reply.code(403).send({ error: disabledError });
      if (req.query.diagnostics !== undefined) {
        if (req.query.diagnostics !== '1' || typeof model !== 'string')
          return reject(reply, 400, 'INVALID_DIAGNOSTIC_REQUEST');
        return quoteDiagnostics(model) ?? reject(reply, 404, 'DIAGNOSTICS_UNAVAILABLE');
      }
      const choice = await select(model, req.headers['x-session-id'] || 'default').catch(selectError);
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
          ...(isRoutesPluginEnabled() ? groups() : []).map((g) => ({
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
          (run as any).hold?.();
          try {
            const result = await run('execute', {
              port: req.raw.socket.localPort,
              kind,
              task: req.params.task,
              principal: req.principal,
            }).catch(() => ({ status: 502, body: { error: '暂未获取到上游状态，请稍后重试' } }));
            return reply.code(result.status).send(result.status >= 400 ? redactDiagnostics(result.body) : result.body);
          } finally {
            (run as any).release?.();
          }
        });
      app.post(endpoint, async (req: any, reply) => {
        const body = req.body;
        (run as any).hold?.();
        try {
        if ((run as any).closing?.()) return reply.code(503).send({ error: '网关正在停止，请稍后重试' });
        if (routesDisabled(body?.model)) return reply.code(403).send({ error: disabledError });
        if (typeof body?.model !== 'string') return reply.code(400).send({ error: '请指定模型' });
        const requestId = req.headers['idempotency-key'] || '';
        const token = req.headers['x-prism-quote'];
        const guarded = token !== undefined || String(requestId).startsWith('pgq1.');
        if (guarded && (!validKey(requestId) || !['image','video'].includes(kind)))
          return reject(reply, 400, 'INVALID_QUOTE_REQUEST');
        const replayRequest = () => requestId && asyncKinds.has(kind)
          ? run('replay', { principal: req.principal, kind, requestId, body, port: req.raw.socket.localPort })
          : null;
        const replay = await replayRequest();
        if (replay) return reply.code(replay.status).send(replay.body);
        // 已入库的同调用方同请求可只读重放，重启或报价过期后也不会二次派发。
        const quote = guarded ? quotes.get(token) : undefined;
        if (guarded) {
          if (!quote || quote.owner !== req.principal || quote.key !== requestId)
            return reject(reply, 403, 'QUOTE_INVALID');
          if (quote.expiresAt <= Date.now() || !pinnedTarget(body.model)) return reject(reply, 409, 'QUOTE_STALE');
          if (quote.digest !== requestDigest(kind, body)) return reject(reply, 409, 'QUOTE_MISMATCH');
        }
        let selectionError: unknown;
        const choice = await select(body.model, req.headers['x-session-id'] || 'default', kind).catch(error => {
          selectionError = error;
          return null;
        });
        // 发现模型需要等待上游。同键请求可能已在这期间建单并持有租约。
        const concurrent = await replayRequest();
        if (concurrent) return reply.code(concurrent.status).send(concurrent.body);
        if (selectionError) selectError(selectionError);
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
              accountIds: choice.accountIds,
              accountOptions: choice.accountOptions.map(({ accountId, modelId, category, revision, requiredTier, quotaState }: AccountOption) =>
                ({ accountId, modelId, category, revision, requiredTier, quotaState })),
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
          if (result.status === 429 && result.body?.retryAfterMs > 0)
            reply.header('Retry-After', Math.ceil(result.body.retryAfterMs / 1000));
          if (result.audio) return reply.type(result.content_type).send(Buffer.from(result.audio, 'base64'));
          return reply.code(result.status || 200).send(result.status >= 400 ? redactDiagnostics(result.body) : result.body);
        } catch {
          if (reply.sent) {
            reply.raw.destroy();
            return;
          }
          return reply.code(502).send({ error: '执行失败，请先确认任务状态' });
        }
        } finally {
          (run as any).release?.();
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
