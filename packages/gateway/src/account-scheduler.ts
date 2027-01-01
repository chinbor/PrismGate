export type AccountState = 'active' | 'refreshing' | 'expired' | 'verification' | 'cooldown' | 'backoff';
export type QuotaState = 'ok' | 'low' | 'exhausted' | 'unknown';
export type AccountLease = { readonly product: string; readonly accountId: string };
type Entry = {
  state: AccountState;
  until: number;
  failures: number;
  lastUsed: number;
  nextRunAt: number;
  lease?: AccountLease;
  flight?: Promise<unknown>;
};

function declaredTiers(tiers: unknown) {
  if (!Array.isArray(tiers)) return [] as Array<{ id: string; rank: number }>;
  return tiers.flatMap((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const id = tierName((item as any).id);
    const rank = Number((item as any).rank);
    if (!id || !Number.isFinite(rank)) return [];
    return [{ id, rank }];
  });
}

function resolveTierRules(...sources: unknown[]) {
  for (const source of sources) {
    const tiers = declaredTiers(Array.isArray(source) ? source : (source as any)?.tiers ?? (source as any)?.accountInfo?.tiers);
    if (tiers.length) return tiers;
  }
  return null;
}

function quotasExhausted(model: any, account?: any) {
  return [model?.quotas, account?.quotas, account?.accountInfo?.quotas].some(
    (list) => Array.isArray(list) && list.some((item) => Number.isFinite(item?.remaining) && item.remaining <= 0),
  );
}

export function quotaState(model: any, account?: any): QuotaState {
  const remaining = model?.quota?.remaining ?? model?.remaining ?? account?.quota?.remaining;
  const state = model?.quotaState ?? account?.quotaState ?? account?.accountInfo?.quotaState;
  // credits 只用于展示，耗尽只看显式 quotaState、quotas[] 或模型/账号配额余量。
  if ([state, account?.quotaState, account?.accountInfo?.quotaState].includes('exhausted') ||
      quotasExhausted(model, account) ||
      [remaining, account?.quota?.remaining].some(n => Number.isFinite(n) && n <= 0))
    return 'exhausted';
  if (state === 'low' || state === 'ok') return state;
  if (!Number.isFinite(remaining)) return 'unknown';
  return remaining <= 1 || remaining <= model?.quota?.total * 0.1 ? 'low' : 'ok';
}

export function tierName(value: unknown): string | null {
  if (value && typeof value === 'object') return tierName((value as any).id ?? (value as any).tier);
  return typeof value === 'string' && /^[\p{L}\d +_-]{1,40}$/u.test(value.trim()) ? value.trim() : null;
}

export function tierRank(tier: unknown, tiers?: unknown) {
  if (tier && typeof tier === 'object' && Number.isFinite((tier as any).tierRank)) return (tier as any).tierRank;
  const name = tierName(tier);
  if (!name) return -1;
  const rules = declaredTiers(tiers);
  const declared = rules.find((item) => item.id.toLowerCase() === name.toLowerCase());
  if (declared) return declared.rank;
  const key = name.toLowerCase().split(/[ _-]+/).at(-1);
  return ['free', 'basic', 'plus', 'pro', 'max', 'ultra', 'enterprise'].indexOf(key || '');
}

export function meetsTier(actual: unknown, required: unknown, tiers?: unknown) {
  if (required == null || required === '') return true;
  const rules = declaredTiers(tiers ?? resolveTierRules(actual, required));
  const requiredRank = tierRank(required, rules);
  if (requiredRank === 0) return true;
  if (!tierName(required) && !(required && typeof required === 'object' && Number.isFinite((required as any).tierRank)))
    return false;
  if (tierName(actual)?.toLowerCase() === tierName(required)?.toLowerCase() && tierName(actual)) return true;
  return requiredRank > 0 && tierRank(actual, rules) >= requiredRank;
}

export function verificationRequired(value: any) {
  if (value?.markSessionFailure === 'verification' || value?.verification === true) return true;
  if (value?.retryable === true || value?.body?.retryable === true) return false;
  return /verif(?:y|ication)|captcha|challenge|checkpoint|2fa|risk[_ -]?control|人机验证|身份验证|安全验证|风控/i.test(
    [value?.code, value?.error?.code, value?.error?.message, value?.error, value?.message].join(' '));
}

export class AccountScheduler {
  private entries = new Map<string, Entry>();
  private probes = 0;
  private perProduct = new Map<string, number>();
  private queue: { product: string; start: () => void }[] = [];
  private now: () => number;
  private random: () => number;
  private globalLimit: number;
  private productLimit: number;

  constructor(options: { now?: () => number; random?: () => number; globalLimit?: number; productLimit?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.globalLimit = Number.isSafeInteger(options.globalLimit) && options.globalLimit! > 0 ? options.globalLimit! : 2;
    this.productLimit = Number.isSafeInteger(options.productLimit) && options.productLimit! > 0 ? options.productLimit! : 1;
  }

  private entry(product: string, accountId: string) {
    const key = JSON.stringify([product, accountId]);
    let item = this.entries.get(key);
    if (!item) {
      item = { state: 'active', until: 0, failures: 0, lastUsed: 0, nextRunAt: 0 };
      this.entries.set(key, item);
    }
    if ((item.state === 'cooldown' || item.state === 'backoff') && this.now() >= item.until) {
      item.state = 'active';
      item.until = 0;
    }
    return item;
  }

  snapshot(product: string, accountId: string) {
    const item = this.entry(product, accountId);
    return { state: item.state, busy: !!item.lease || !!item.flight, lastUsed: item.lastUsed,
      nextRunAt: item.nextRunAt, retryAfterMs: Math.max(0, item.until - this.now()) };
  }

  block(product: string, accountId: string, state: 'expired' | 'verification' | 'cooldown' | 'backoff', delay?: number) {
    const item = this.entry(product, accountId);
    if (item.state === 'verification' || (item.state === 'expired' && state !== 'verification')) return;
    item.state = state;
    if (state === 'verification' || state === 'expired') item.until = 0;
    else {
      const ms = state === 'backoff' ? Math.min(60_000, 1000 * 2 ** Math.min(item.failures++, 6))
        : Number.isFinite(delay) && delay! > 0 ? delay! : 60_000;
      item.until = Math.max(item.until, this.now() + ms);
    }
  }

  // 仅由人工登录或显式同步成功的路径调用。迟到的普通成功响应不能解除验证。
  recover(product: string, accountId: string) {
    const item = this.entry(product, accountId);
    item.state = 'active';
    item.until = item.failures = 0;
  }

  recordSuccess(product: string, accountId: string) {
    this.entry(product, accountId).failures = 0;
  }

  acquireAccountLease(product: string, accountId: string): AccountLease | null {
    const item = this.entry(product, accountId);
    if (item.state !== 'active' || item.lease || item.flight) return null;
    item.lastUsed = this.now();
    return item.lease = { product, accountId };
  }

  releaseAccountLease(lease: AccountLease) {
    const item = this.entry(lease.product, lease.accountId);
    if (item.lease === lease) delete item.lease;
  }

  scheduleNext(product: string, accountId: string, interval = 20 * 60_000) {
    return this.entry(product, accountId).nextRunAt =
      this.now() + Math.round(interval * (0.8 + this.random() * 0.4));
  }

  // 同一账号的登录、同步、保活共享一份结果。排队时不占用其他产品的配额。
  singleFlight<T>(product: string, accountId: string, work: () => Promise<T>, manual = false): Promise<T> {
    const item = this.entry(product, accountId);
    if (item.flight) return item.flight as Promise<T>;
    if (item.lease || (!manual && item.state !== 'active')) return Promise.reject(Error('账号暂不可刷新'));
    const previous = item.state;
    item.state = 'refreshing';
    const result = Promise.resolve().then(work).finally(() => {
      if (item.state === 'refreshing') item.state = previous;
      delete item.flight;
    });
    item.flight = result;
    return result;
  }

  private pump() {
    while (this.probes < this.globalLimit) {
      const i = this.queue.findIndex(job => (this.perProduct.get(job.product) ?? 0) < this.productLimit);
      if (i < 0) break;
      const [job] = this.queue.splice(i, 1);
      this.probes++;
      this.perProduct.set(job.product, (this.perProduct.get(job.product) ?? 0) + 1);
      job.start();
    }
  }

  runProbe<T>(product: string, accountId: string, work: () => Promise<T>) {
    return this.singleFlight(product, accountId, async () => {
      await new Promise<void>(start => {
        this.queue.push({ product, start });
        this.pump();
      });
      try {
        if (this.entry(product, accountId).state !== 'refreshing') throw Error('账号已暂停探测');
        return await work();
      } finally {
        this.probes--;
        this.perProduct.set(product, this.perProduct.get(product)! - 1);
        this.pump();
      }
    });
  }
}
