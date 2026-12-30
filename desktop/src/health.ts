import { AccountScheduler } from './account-scheduler.js';

export type HealthKeyTarget = string | { modelId: string; accountId?: string };

export type HealthTrackerOptions = {
  failureThreshold?: number;
  cooldownMs?: number;
  now?: () => number;
};

export type FailureDetails = {
  status?: number;
  retryAfterMs?: number;
  reason?: string;
};

export type HealthSnapshotEntry = {
  key: string;
  modelId: string;
  accountId?: string;
  failures: number;
  cooling: boolean;
  cooldownUntil: number;
  cooldownRemainingMs: number;
  lastFailureAt?: number;
  lastStatus?: number;
  lastReason?: string;
};

type InternalHealthRecord = {
  key: string;
  modelId: string;
  accountId?: string;
  failures: number;
  cooldownUntil: number;
  lastFailureAt?: number;
  lastStatus?: number;
  lastReason?: string;
};

const KEY_SEP = '::';

/**
 * 组合模型与可选账号的唯一健康键。
 */
export function formatHealthKey(modelId: string, accountId?: string): string {
  return accountId ? `${modelId}${KEY_SEP}${accountId}` : modelId;
}

function resolveTarget(target: HealthKeyTarget): { key: string; modelId: string; accountId?: string } {
  if (typeof target === 'string') {
    const idx = target.indexOf(KEY_SEP);
    if (idx > 0) {
      const modelId = target.slice(0, idx);
      const accountId = target.slice(idx + KEY_SEP.length) || undefined;
      return { key: formatHealthKey(modelId, accountId), modelId, accountId };
    }
    return { key: target, modelId: target };
  }
  const accountId = target.accountId || undefined;
  return {
    key: formatHealthKey(target.modelId, accountId),
    modelId: target.modelId,
    accountId,
  };
}

/**
 * 解析 HTTP Retry-After 响应头为毫秒数。
 */
export function parseRetryAfterMs(headerValue?: string | null, nowMs = Date.now()): number | undefined {
  if (typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.ceil(seconds * 1000);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - nowMs;
    if (delta > 0) return delta;
  }
  return undefined;
}

/**
 * 轻量级模型/账号健康冷却追踪器。
 */
export class HealthTracker {
  readonly scheduler: AccountScheduler;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly records = new Map<string, InternalHealthRecord>();

  constructor(options: HealthTrackerOptions = {}) {
    this.failureThreshold =
      Number.isInteger(options.failureThreshold) && options.failureThreshold! > 0
        ? options.failureThreshold!
        : 2;
    this.cooldownMs =
      Number.isFinite(options.cooldownMs) && options.cooldownMs! > 0 ? options.cooldownMs! : 60_000;
    this.now = options.now ?? (() => Date.now());
    this.scheduler = new AccountScheduler({ now: this.now });
  }

  private expireIfNeeded(record: InternalHealthRecord, currentMs: number): boolean {
    if (record.cooldownUntil <= 0) return false;
    if (currentMs < record.cooldownUntil) return true;
    record.cooldownUntil = 0;
    record.failures = 0;
    return false;
  }

  remainingMs(target: HealthKeyTarget) {
    const record = this.records.get(resolveTarget(target).key);
    const now = this.now();
    return record && this.expireIfNeeded(record, now) ? record.cooldownUntil - now : 0;
  }

  isCooling(target: HealthKeyTarget): boolean {
    const { key } = resolveTarget(target);
    const record = this.records.get(key);
    if (!record) return false;
    return this.expireIfNeeded(record, this.now());
  }

  recordSuccess(target: HealthKeyTarget): void {
    const { key } = resolveTarget(target);
    this.records.delete(key);
  }

  recordFailure(target: HealthKeyTarget, details: FailureDetails = {}): HealthSnapshotEntry {
    const { key, modelId, accountId } = resolveTarget(target);
    const currentMs = this.now();
    let record = this.records.get(key);
    if (!record) {
      record = { key, modelId, accountId, failures: 0, cooldownUntil: 0 };
      this.records.set(key, record);
    } else {
      this.expireIfNeeded(record, currentMs);
    }

    record.failures += 1;
    record.lastFailureAt = currentMs;
    if (typeof details.status === 'number') record.lastStatus = details.status;
    if (details.reason) record.lastReason = details.reason;

    const isRateLimit = details.status === 429;
    if (isRateLimit || details.reason === 'ACCOUNT_MODEL_UNAUTHORIZED' || record.failures >= this.failureThreshold) {
      const duration =
        typeof details.retryAfterMs === 'number' &&
        Number.isFinite(details.retryAfterMs) &&
        details.retryAfterMs > 0
          ? details.retryAfterMs
          : this.cooldownMs;
      record.cooldownUntil = Math.max(record.cooldownUntil, currentMs + duration);
    }

    const cooling = this.expireIfNeeded(record, currentMs);
    return {
      key: record.key,
      modelId: record.modelId,
      ...(record.accountId ? { accountId: record.accountId } : {}),
      failures: record.failures,
      cooling,
      cooldownUntil: record.cooldownUntil,
      cooldownRemainingMs: cooling ? Math.max(0, record.cooldownUntil - currentMs) : 0,
      lastFailureAt: record.lastFailureAt,
      lastStatus: record.lastStatus,
      lastReason: record.lastReason,
    };
  }

  snapshot(): HealthSnapshotEntry[] {
    const currentMs = this.now();
    const list: HealthSnapshotEntry[] = [];
    for (const [key, record] of this.records.entries()) {
      const cooling = this.expireIfNeeded(record, currentMs);
      if (record.failures === 0 && !cooling) {
        this.records.delete(key);
        continue;
      }
      list.push({
        key: record.key,
        modelId: record.modelId,
        ...(record.accountId ? { accountId: record.accountId } : {}),
        failures: record.failures,
        cooling,
        cooldownUntil: record.cooldownUntil,
        cooldownRemainingMs: cooling ? Math.max(0, record.cooldownUntil - currentMs) : 0,
        lastFailureAt: record.lastFailureAt,
        lastStatus: record.lastStatus,
        lastReason: record.lastReason,
      });
    }
    return list;
  }
}
