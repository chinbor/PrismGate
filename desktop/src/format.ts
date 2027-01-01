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
