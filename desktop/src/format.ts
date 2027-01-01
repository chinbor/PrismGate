/**
 * 将额度、算力、Tokens 等大数字格式化为简洁的中文紧凑表达，避免界面过长。
 * - < 10,000：千分位常规数字（最多保留 2 位小数）
 * - 10,000 ~ 99,999,999：xx 万
 * - 100,000,000 ~ 999,999,999,999：xx 亿
 * - >= 1,000,000,000,000：xx 万亿
 */
export function formatCompactNumber(value?: number | null): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  const trim = (n: number, digits = 2) =>
    Number(n.toFixed(digits)).toLocaleString('zh-CN', { maximumFractionDigits: digits });

  if (abs >= 1e12) return `${sign}${trim(abs / 1e12)} 万亿`;
  if (abs >= 1e8) return `${sign}${trim(abs / 1e8)} 亿`;
  if (abs >= 1e4) return `${sign}${trim(abs / 1e4)} 万`;
  if (Number.isInteger(abs)) return `${sign}${abs.toLocaleString('zh-CN')}`;
  return `${sign}${trim(abs, 2)}`;
}

export function formatExactNumber(value?: number | null): string | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 6 });
}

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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function creditsDisplayFor(
  info: { creditsLabel?: string; creditsUnit?: string; creditsCurrency?: string },
  defaults?: Partial<CreditsDisplay>,
): CreditsDisplay {
  return {
    label: readString(info?.creditsLabel) ?? readString(defaults?.label) ?? '额度',
    unit: readString(info?.creditsUnit) ?? readString(defaults?.unit),
    currency: readString(info?.creditsCurrency) ?? readString(defaults?.currency),
  };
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
    if (typeof rec.value !== 'string' && (typeof rec.value !== 'number' || !Number.isFinite(rec.value))) continue;
    const metric: DeclarativeMetric = { key, label, value: rec.value };
    const unit = readString(rec.unit);
    if (unit) metric.unit = unit;
    if (typeof rec.pct === 'number' && Number.isFinite(rec.pct)) metric.pct = rec.pct;
    metrics.push(metric);
  }
  return metrics;
}

const tierStyles = {
  info: 'bg-cyan/15 text-cyan border-cyan/30',
  warn: 'bg-warning/15 text-warning border-warning/35',
  success: 'bg-positive/10 text-positive border-positive/25',
  muted: 'bg-hover text-muted border-edge',
  accent: 'bg-accent/10 text-accent-bright border-accent/25',
};

export function tierMeta(raw: unknown, tiers: unknown) {
  const id = readString(raw);
  if (!id) return null;
  const tier = Array.isArray(tiers)
    ? tiers.find((item) => readString(item?.id)?.toLowerCase() === id.toLowerCase())
    : undefined;
  const tone = readString(tier?.tone);
  return {
    label: readString(tier?.label) ?? id,
    className: tone && Object.hasOwn(tierStyles, tone) ? tierStyles[tone as keyof typeof tierStyles] : tierStyles.muted,
  };
}
