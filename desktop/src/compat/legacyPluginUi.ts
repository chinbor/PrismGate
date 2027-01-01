/**
 * 旧版插件 UI 过渡层。
 *
 * 宿主主干只消费插件声明字段；本文件集中收口尚未升级插件所需的临时适配。
 * 外部插件全量升级并声明对应字段后，可直接删除本文件及其引用。
 *
 * @deprecated 仅用于兼容未升级的旧插件，禁止在此新增业务能力。
 */

export type CreditsDisplay = {
  label: string;
  unit?: string;
  currency?: string;
};

export type DeclarativeMetric = {
  key: string;
  label: string;
  value: string | number;
  unit?: string;
  pct?: number;
};

export type AccountPrompt = {
  title: string;
  identifierLabel: string;
  identifierPlaceholder: string;
  syncLabel: string;
};

export type QuotaLike = {
  label?: string;
  remaining?: number;
  total?: number;
  unit?: string;
};

export type OfflineGuide = {
  label: string;
  detail: string;
};

export type ModelBadge = {
  label: string;
  accent?: boolean;
  title?: string;
};

export type ModelGuideAction = {
  offlineLabel: string;
  onlineLabel: string;
  title: string;
};

const DEFAULT_CREDITS_LABEL = '积分';
const DEFAULT_IDENTITY_MISSING_HINT = '未识别当前账号，请打开产品网页确认账号后刷新';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function pluginIdOf(source: unknown): string {
  const rec = asRecord(source);
  return readString(rec?.pluginId) || readString(rec?.id) || '';
}

/**
 * @deprecated 旧 AutoDL 插件把 credits 当作人民币余额展示。
 */
function legacyCreditsDisplay(pluginId: string): CreditsDisplay | null {
  if (pluginId === 'autodl') {
    return { label: '余额', currency: 'CNY', unit: '¥' };
  }
  return null;
}

export function resolveCreditsDisplay(source: unknown): CreditsDisplay {
  const rec = asRecord(source) || {};
  const declaredLabel = readString(rec.creditsLabel);
  const declaredUnit = readString(rec.creditsUnit);
  const declaredCurrency = readString(rec.creditsCurrency);
  if (declaredLabel || declaredUnit || declaredCurrency) {
    return {
      label: declaredLabel || DEFAULT_CREDITS_LABEL,
      ...(declaredUnit ? { unit: declaredUnit } : {}),
      ...(declaredCurrency ? { currency: declaredCurrency } : {}),
    };
  }
  return legacyCreditsDisplay(pluginIdOf(source)) || { label: DEFAULT_CREDITS_LABEL };
}

export function formatCreditsAmount(
  amount: number | null | undefined,
  display: CreditsDisplay,
  formatNumber: (value?: number | null) => string | null,
): string {
  const formatted = formatNumber(amount) ?? (amount == null ? '0' : String(amount));
  const currency = (display.currency || '').toUpperCase();
  if (currency === 'CNY' || currency === 'RMB' || display.currency === '¥' || display.unit === '¥') {
    return `¥${formatted}`;
  }
  if (currency === 'USD' || display.currency === '$') {
    return `$${formatted}`;
  }
  if (display.unit && display.unit !== display.label) {
    return `${formatted} ${display.unit}`;
  }
  return formatted;
}

export function normalizeMetrics(raw: unknown): DeclarativeMetric[] {
  if (!Array.isArray(raw)) return [];
  const metrics: DeclarativeMetric[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec) continue;
    const key = readString(rec.key);
    const label = readString(rec.label);
    if (!key || !label) continue;
    if (typeof rec.value !== 'string' && typeof rec.value !== 'number') continue;
    const metric: DeclarativeMetric = { key, label, value: rec.value };
    const unit = readString(rec.unit);
    if (unit) metric.unit = unit;
    if (typeof rec.pct === 'number' && Number.isFinite(rec.pct)) metric.pct = rec.pct;
    metrics.push(metric);
  }
  return metrics;
}

/**
 * @deprecated 旧配额用中文标签「百分比」表示百分数。
 */
function legacyPercentQuota(quota: QuotaLike): boolean {
  return typeof quota.label === 'string' && quota.label.includes('百分比');
}

export function isPercentQuota(quota: QuotaLike | null | undefined): boolean {
  if (!quota) return false;
  if (quota.unit === '%') return true;
  return legacyPercentQuota(quota);
}

/**
 * @deprecated 旧 Google 系插件依赖 family === 'Google' 打开邮箱登录框。
 */
function legacyGoogleAccountPrompt(source: unknown): AccountPrompt | null {
  const rec = asRecord(source);
  if (rec?.family === 'Google') {
    return {
      title: '添加 Google 账号',
      identifierLabel: 'Google 邮箱',
      identifierPlaceholder: 'example@gmail.com',
      syncLabel: '已登录，同步到 {name}',
    };
  }
  return null;
}

export function resolveAccountPrompt(source: unknown): AccountPrompt | null {
  const rec = asRecord(source);
  const declared = asRecord(rec?.accountPrompt);
  if (declared) {
    const title = readString(declared.title);
    const identifierLabel = readString(declared.identifierLabel);
    const identifierPlaceholder = readString(declared.identifierPlaceholder) || '';
    const syncLabel = readString(declared.syncLabel);
    if (title && identifierLabel && syncLabel) {
      return { title, identifierLabel, identifierPlaceholder, syncLabel };
    }
  }
  return legacyGoogleAccountPrompt(source);
}

export function formatAccountPromptText(template: string, name: string): string {
  return template.replaceAll('{name}', name);
}

/**
 * @deprecated 旧网页登录插件把身份标识固定写成邮箱。
 */
function legacyIdentityMissingHint(source: unknown): string | null {
  const rec = asRecord(source);
  if (rec?.family === 'Google') {
    return '未识别当前邮箱，请打开产品网页确认账号后刷新';
  }
  return null;
}

export function resolveIdentityMissingHint(source: unknown): string {
  const rec = asRecord(source);
  return readString(rec?.identityMissingHint) || legacyIdentityMissingHint(source) || DEFAULT_IDENTITY_MISSING_HINT;
}

/**
 * @deprecated 旧插件用 capabilities 含 web 时按模型 id 前缀过滤。
 */
export function legacyWebPrefixedModelAllowed(model: unknown, pack: unknown): boolean | null {
  const packRec = asRecord(pack);
  const caps = Array.isArray(packRec?.capabilities) ? packRec.capabilities : [];
  if (!caps.includes('web')) return null;
  const modelRec = asRecord(model);
  const prefix = String(modelRec?.id || '')
    .split('/')[0]
    .toLowerCase();
  return caps.includes(prefix);
}

export function modelAllowedByCategory(model: unknown, pack: unknown): boolean {
  const packRec = asRecord(pack);
  const caps = Array.isArray(packRec?.capabilities) ? packRec.capabilities : [];
  const modelRec = asRecord(model);
  const category = typeof modelRec?.category === 'string' ? modelRec.category : '';
  const key = category === 'audio' ? 'speech' : category;
  return Boolean(key && (caps.includes(key) || caps.includes(category)));
}

export function isModelVisibleForPack(
  model: unknown,
  pack: unknown,
  opts: { ext?: unknown; codeEnabled?: boolean; isHttpExt?: boolean },
): boolean {
  if (!opts.ext || opts.codeEnabled || opts.isHttpExt) return true;
  const legacy = legacyWebPrefixedModelAllowed(model, pack);
  if (legacy != null) return legacy;
  return modelAllowedByCategory(model, pack);
}

/**
 * @deprecated 旧 Colab 插件用 notebookUrl / computePlan.action / t4 引导离线模型。
 */
export function legacyNotebookGuidedModel(model: unknown): boolean {
  const rec = asRecord(model);
  const plan = asRecord(rec?.computePlan);
  return Boolean(rec?.notebookUrl || plan?.action === 'open_notebook');
}

export function resolveOfflineGuide(model: unknown): OfflineGuide | null {
  const rec = asRecord(model);
  if (!rec) return null;
  const declared = rec.offlineGuide;
  if (typeof declared === 'string' && declared.trim()) {
    return { label: '未连接', detail: declared.trim() };
  }
  const declaredRec = asRecord(declared);
  if (declaredRec) {
    const detail = readString(declaredRec.detail) || readString(declaredRec.label);
    const label = readString(declaredRec.label) || '未连接';
    if (detail) return { label, detail };
  }
  if (legacyNotebookGuidedModel(model)) {
    return {
      label: 'Notebook 引导',
      detail: '该算力规格暂不支持 CLI 自动申请，请查看部署说明并在网页端打开 Notebook 手动执行',
    };
  }
  return null;
}

export function resolveModelBadge(model: unknown): ModelBadge | null {
  const rec = asRecord(model);
  if (!rec) return null;
  const declared = rec.badge;
  if (typeof declared === 'string' && declared.trim()) {
    return { label: declared.trim() };
  }
  const declaredRec = asRecord(declared);
  if (declaredRec) {
    const label = readString(declaredRec.label);
    if (label) {
      return {
        label,
        accent: declaredRec.accent === true,
        title: readString(declaredRec.title),
      };
    }
  }
  if (legacyNotebookGuidedModel(model) && rec.offline !== true) {
    return {
      label: '支持 Notebook',
      accent: true,
      title: '支持通过 CLI 复用或申请算力；若暂无法自动申请，可点击「Notebook」在网页端打开内置 Notebook 手动运行',
    };
  }
  return null;
}

export function resolveModelGuideAction(model: unknown): ModelGuideAction | null {
  const rec = asRecord(model);
  if (!rec) return null;
  if (readString(rec.guideUrl) || rec.notebookUrl) {
    return {
      offlineLabel: '查看部署说明',
      onlineLabel: rec.notebookUrl ? 'Notebook ↗' : '打开说明 ↗',
      title: '在网页端打开或定位内置 Notebook 手动部署运行',
    };
  }
  return null;
}

/**
 * @deprecated 旧 Colab 模型用 t4 作为算力档位徽章。
 */
export function legacyComputeTierMeta(raw?: unknown): { label: string; className: string } | null {
  if (typeof raw !== 'string') return null;
  if (raw.trim().toLowerCase() === 't4') {
    return { label: 'T4', className: 'bg-cyan/15 text-cyan border-cyan/30' };
  }
  return null;
}

export function isAuthGuide(guide: unknown): boolean {
  const rec = asRecord(guide);
  if (!rec) return false;
  if (rec.kind === 'auth') return true;
  if (typeof rec.kind === 'string' && rec.kind.trim()) return false;
  return legacyAuthGuide(guide);
}

/**
 * @deprecated 旧指引未声明 kind，只能按标题/id 猜测登录授权类条目。
 */
function legacyAuthGuide(guide: unknown): boolean {
  const rec = asRecord(guide);
  if (!rec) return false;
  return /登录|授权|oauth|login|auth/i.test(`${rec.id || ''} ${rec.title || ''}`);
}

export function shouldShowUsageGuide(guide: unknown): boolean {
  const rec = asRecord(guide);
  if (!rec) return false;
  return Boolean(rec.localFile) || !isAuthGuide(guide);
}
