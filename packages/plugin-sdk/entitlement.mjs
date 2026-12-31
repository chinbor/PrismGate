// 只有宿主声明的免账号插件、逐账号发现结果或同一会话的目录缓存可以作为资格依据。
export const unavailableReasons = Object.freeze({
  tier: '账号订阅档位不足',
  exhausted: '账号额度已用尽',
  offline: '模型当前离线',
  busy: '账号正在执行其他任务，请稍后重试',
  expired: '登录已过期，请重新登录',
  verification: '账号需要人工验证，请在产品页面完成验证',
  unknown: '尚未确认该账号的模型权限，请刷新模型目录',
  unauthorized: '当前账号无权访问该模型',
  disabled: '账号或模型已停用',
  error: '账号状态异常，请检查登录状态',
  refreshing: '正在刷新账号，请稍后重试',
  cooldown: '账号正在冷却，请稍后重试',
  backoff: '上游暂时不可用，请稍后重试',
  unavailable: '模型当前不可用',
});

export function formatUnavailableReason(code, detail) {
  if (!code) return null;
  if (code === 'tier') {
    const tier = tierName(detail?.requiredTier ?? detail);
    if (tier && tierRank(tier) >= 0) return '账号订阅档位不足，需要 ' + tier + ' 或更高档位';
  }
  if (Object.hasOwn(unavailableReasons, code)) return unavailableReasons[code];
  // 保留插件已有的中文操作提示，不回显未知的英文协议码。
  return typeof code === 'string' && /\p{Script=Han}/u.test(code) ? code : unavailableReasons.unavailable;
}

export function tierName(value) {
  return typeof value === 'string' && /^[\p{L}\d +_-]{1,40}$/u.test(value.trim()) ? value.trim() : null;
}

const tiers = ['free', 'basic', 'plus', 'pro', 'max', 'ultra', 'enterprise'];
export function tierRank(value) {
  return tiers.indexOf(tierName(value)?.toLowerCase().split(/[ _-]+/).at(-1));
}

export function meetsTier(actual, required) {
  if (required == null || required === '' || tierRank(required) === 0) return true;
  if (!tierName(required)) return false;
  return tierName(actual)?.toLowerCase() === tierName(required).toLowerCase() ||
    (tierRank(required) > 0 && tierRank(actual) >= tierRank(required));
}

export function quotaState(model, account) {
  const info = account?.accountInfo;
  const states = [model?.quotaState, account?.quotaState, info?.quotaState];
  const values = [model?.quota?.remaining, model?.remaining, account?.quota?.remaining, info?.credits];
  if (states.includes('exhausted') || values.some(n => Number.isFinite(n) && n <= 0)) return 'exhausted';
  if (states.includes('low')) return 'low';
  const remaining = values.find(Number.isFinite);
  if (remaining == null) return states.includes('ok') ? 'ok' : 'unknown';
  return remaining <= 1 || remaining <= model?.quota?.total * 0.1 ? 'low' : 'ok';
}

// model 是该账号独立的模型声明。静态能力列表不能证明任一账号有权限。
export function evaluateEntitlement({ accountRequired = true, account, model, evidence = false }) {
  const tier = tierName(account?.tier ?? account?.accountInfo?.tier);
  const required = model?.requiredTier ?? model?.tier;
  const requiredTier = tierName(required);
  const quota = quotaState(model, account);
  const reason = account?.enabled === false || model?.enabled === false ? 'disabled'
    : ['verification', 'expired', 'disabled', 'error'].includes(account?.status) ? account.status
    : model?.allowed === false ? 'unauthorized'
    : model?.unavailableReasonCode || model?.unavailableReason || (model?.offline ? 'offline'
      : quota === 'exhausted' ? 'exhausted'
      : accountRequired && (!account?.id || !evidence || !model || ['static', 'capability'].includes(model.source)) ? 'unknown'
      : !meetsTier(tier, required) ? 'tier' : null);
  const state = reason === 'unknown' ? 'unknown' : reason ? 'denied'
    : accountRequired ? 'authorized' : 'no_account_required';
  return { state, accountId: account?.id, tier, requiredTier, quotaState: quota, unavailableReason: reason };
}

const quotaOrder = ['ok', 'unknown', 'low', 'exhausted'];
const cost = tier => tierRank(tier) < 0 ? Number.MAX_SAFE_INTEGER : tierRank(tier);
export function compareCandidates(a, b) {
  return quotaOrder.indexOf(a.quotaState) - quotaOrder.indexOf(b.quotaState) ||
    cost(a.tier) - cost(b.tier) || (a.lastUsed ?? 0) - (b.lastUsed ?? 0);
}

// 合并时从最终选中的账号取展示字段，不能把首个账号的档位、额度或拒绝原因套到其他账号。
export function mergeAccountModels(lists, accounts, { pausedAccountIds = [], localized = true } = {}) {
  const merged = new Map();
  const totalAccountCount = accounts.filter(Boolean).length;
  lists.forEach((list, i) => {
    const account = accounts[i];
    if (!account) return;
    for (const model of list) {
      if (!model?.id) continue;
      const rows = merged.get(model.id) ?? [];
      if (rows.some(row => row.option.accountId === account.id)) continue;
      const option = evaluateEntitlement({ model, account, evidence: true });
      if (pausedAccountIds.includes(account.id)) {
        option.state = 'denied';
        option.unavailableReason = 'busy';
      }
      rows.push({ model, option });
      merged.set(model.id, rows);
    }
  });
  return [...merged.values()].map(rows => {
    const accountOptions = rows.map(row => row.option);
    const eligible = accountOptions.filter(o => o.state === 'authorized').sort(compareCandidates);
    const best = eligible[0];
    const { model, option } = rows.find(row => row.option === best) ?? rows.find(row => !row.model.offline) ?? rows[0];
    const code = option.unavailableReason;
    const message = formatUnavailableReason(code, option);
    return { ...model, requiredTier: option.requiredTier, accountOptions, accountId: best?.accountId,
      accountIds: eligible.map(o => o.accountId), quotaState: option.quotaState,
      eligibleAccountCount: eligible.length, totalAccountCount,
      unavailableReasonCode: code, unavailableReason: localized ? message : code, unavailableMessage: message };
  });
}
