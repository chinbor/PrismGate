import { createHash } from 'node:crypto';
import type { AccountScheduler, QuotaState } from './account-scheduler.js';
import type { HealthTracker } from './health.js';
// @ts-expect-error SDK 与宿主共用的 ESM 纯函数没有独立的 .d.mts 声明
import * as sdk from '../../plugin-sdk/entitlement.mjs';

type State = 'no_account_required' | 'authorized' | 'denied' | 'unknown';
export type AccountOption<T = unknown> = {
  accountId: string;
  state?: State;
  modelId?: string;
  category?: string;
  revision?: string;
  tier?: string | null;
  requiredTier?: string | null;
  quotaState?: QuotaState;
  unavailableReason?: string | null;
  evidence?: T;
};
export type CatalogModel<T> = {
  id: string;
  category: string;
  accountId?: string;
  accountIds?: string[];
  accountOptions?: AccountOption<T>[];
  requiredTier?: string | null;
  tier?: string | null;
  quotaState?: QuotaState;
  eligibleAccountCount?: number;
  totalAccountCount?: number;
  unavailableReason?: string | null;
  unavailableReasonCode?: string | null;
  retryAfterMs?: number;
  evidence?: T;
  enabled?: boolean;
  allowed?: boolean;
  offline?: boolean;
  source?: string;
  tiers?: Array<{ id: string; rank: number; label?: string; tone?: string }>;
};
export const formatUnavailableReason: (code?: string | null, detail?: unknown) => string | null = sdk.formatUnavailableReason;
export const tierName: (tier: unknown) => string | null = sdk.tierName;
export const quotaState: (model: unknown, account?: unknown) => QuotaState = sdk.quotaState;
export const evaluateEntitlement: (input: {
  model?: unknown; account?: any; evidence?: boolean; accountRequired?: boolean; tiers?: unknown;
}) => AccountOption & { state: State; quotaState: QuotaState } = sdk.evaluateEntitlement;

// option.tier 是账号档位。只有 requiredTier 是该账号看到的模型要求，显式空值不能继承其他账号的要求。
function optionModel(option: AccountOption) {
  return { ...option, id: option.modelId, tier: undefined, unavailableReason: option.unavailableReason ||
    (option.state === 'unknown' ? 'unknown' : option.state === 'denied' ? 'unauthorized' : null) };
}

function cachedModel(product: string, account: any, modelId: string) {
  if (!Array.isArray(account?.cachedModels)) return;
  const revision = account.sessionRevision || account.revision || createHash('sha256')
    .update(JSON.stringify([product, account.id, account.profileId, account.updatedAt, account.session])).digest('hex');
  if (account.discoveryRevision !== revision) return;
  return account.cachedModels.find((m: any) => m?.id === modelId);
}

export function rankAccounts<T>(product: string, model: CatalogModel<T>, accounts: any[], scheduler: AccountScheduler,
  health?: HealthTracker, accountRequired = true) {
  const modelId = product + '/' + model.id;
  const modelWait = health?.remainingMs(modelId) ?? 0;
  const ids = model.accountIds ?? (model.accountId ? [model.accountId] : []);
  const options: AccountOption<T>[] = model.accountOptions ?? ids.map(accountId => ({
    accountId, requiredTier: model.requiredTier ?? model.tier, quotaState: quotaState(model),
    unavailableReason: model.unavailableReasonCode || model.unavailableReason,
  }));
  const candidates = options.flatMap(option => {
    const { accountId } = option;
    const account = accounts.find(a => a.id === accountId);
    if (!accountId || !account) return [];
    const state = scheduler.snapshot(product, accountId);
    const retry = Math.max(modelWait, health?.remainingMs({ modelId, accountId }) ?? 0, state.retryAfterMs);
    const check = evaluateEntitlement({
      account: { ...account, tier: account.tier ?? account.accountInfo?.tier ?? option.tier },
      model: optionModel({ ...option, modelId: model.id, category: model.category }), evidence: !['static', 'capability'].includes(model.source ?? ''),
      tiers: (model as any).tiers ?? (account as any).tiers ?? account.accountInfo?.tiers,
    });
    const reason = state.state !== 'active' ? state.state : retry ? 'cooldown'
      : model.enabled === false || model.allowed === false || model.offline ? 'unauthorized'
      : model.eligibleAccountCount === 0 ? model.unavailableReasonCode || model.unavailableReason || 'unavailable'
      : check.unavailableReason || (model.accountIds && !model.accountIds.includes(accountId) ? 'unknown'
        : state.busy ? 'busy' : null);
    return [{ ...check, modelId: model.id, category: model.category, revision: account.sessionRevision ?? account.revision,
      evidence: option.evidence, reason, retry, lastUsed: state.lastUsed }];
  });
  const eligible = candidates.filter(x => !x.reason && x.state === 'authorized').sort(sdk.compareCandidates);
  const best = eligible[0];
  const wait = candidates.filter(x => x.retry > 0).sort((a,b) => a.retry - b.retry)[0];
  const retryAfterMs = wait?.retry || modelWait || undefined;
  const fallback = evaluateEntitlement({ accountRequired, model });
  const unavailableReason = best ? null : wait?.reason || candidates[0]?.reason ||
    (retryAfterMs ? 'cooldown' : fallback.unavailableReason);
  return {
    ...model, tier: best ? best.requiredTier : model.tier,
    requiredTier: best ? best.requiredTier : tierName(model.requiredTier ?? model.tier),
    accountId: best?.accountId, evidence: best?.evidence,
    accountIds: eligible.map(x => x.accountId), accountOptions: eligible,
    totalAccountCount: model.totalAccountCount ?? (accounts.length || options.length),
    eligibleAccountCount: eligible.length, quotaState: best?.quotaState ?? candidates[0]?.quotaState ?? quotaState(model),
    unavailableReason, retryAfterMs: best ? undefined : retryAfterMs,
  };
}

// endpoint RPC 等待期间账号可能被删除、降级或重新登录。网页生成必须再读当前版本的逐账号缓存。
export function executionDenial(product: string, modelId: string, accountId: string, accounts: any[] | undefined,
  options?: AccountOption[], tiers?: unknown) {
  const account = accounts?.find(a => a.id === accountId);
  const option = options?.find(o => o.accountId === accountId);
  if (!accountId || (accounts && !account) || (options && (!account || !option))) return 'unknown';
  if (option && (option.modelId !== modelId || option.revision !== (account.sessionRevision ?? account.revision)))
    return 'unknown';
  const cached = cachedModel(product, account, modelId);
  const needsCache = account?.mode === 'web' || account?.profileId || account?.cachedModels !== undefined;
  if (account && !needsCache && !account.apiKey && !option) return 'unknown';
  const current = account ?? { id: accountId };
  const rules = tiers ?? (current as any).tiers ?? current.accountInfo?.tiers ?? (cached as any)?.tiers;
  if (needsCache) {
    const check = evaluateEntitlement({ account: current, model: cached, evidence: !!cached, tiers: rules });
    if (check.unavailableReason) return check.unavailableReason;
  }
  // 旧的单账号 API 调用由调用方指定已发现的账号，没有网页会话缓存。
  return evaluateEntitlement({ account: current, model: option ? optionModel(option) : cached ?? { id: modelId },
    evidence: true, tiers: rules }).unavailableReason;
}
