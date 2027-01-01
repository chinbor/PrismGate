import React, { useState } from 'react';
import { Button, CodeBar, EmptyState, Panel, StatCard } from '../components.js';
import {
  creditsDisplayFor,
  formatCompactNumber,
  formatCreditsAmount,
  formatExactNumber,
  normalizeMetrics,
  type DeclarativeMetric,
} from '../format.js';

export type AccountQuotaItem = {
  quotaSyncSupported?: boolean;
  accountId?: string;
  label?: string;
  tier?: string | null;
  quotaState?: string;
  credits?: number | null;
  creditsLabel?: string;
  creditsUnit?: string;
  creditsCurrency?: string;
  tokens?: number | null;
  computeUnits?: number | null;
  unitsPerHour?: number | null;
  runtimeCount?: number | null;
  eligibleGpus?: string[];
  quotas?: Array<{ label: string; remaining: number; total: number; unit?: string }>;
  metrics?: DeclarativeMetric[];
  note?: string;
  hasQuotaData?: boolean;
  profileId?: string;
  mode?: string;
};

export type OverviewQuotaEntry = AccountQuotaItem & {
  pluginId: string;
  pluginName: string;
  accountCount?: number;
  hasQuotaData?: boolean;
  accountDriver?: string;
  accounts?: AccountQuotaItem[];
};

export type OverviewPageProps = {
  expandedQuotas: Record<string, boolean>;
  toggleQuota: (id: string) => void;
  online: boolean;
  runningCount: number;
  totalActivePlugins: number;
  productsCount: number;
  installedCount: number;
  enabledExtensionsCount: number;
  totalReadyAccounts: number;
  totalAccounts: number;
  warnProductsCount: number;
  recentTasksCount: number | undefined;
  endpointUrl: string;
  jobs: React.ReactNode[];
  onManageKeys: () => void;
  onManageRoutes: () => void;
  onBrowseOfficial?: () => void;
  onCopyEndpoint: () => void;
  todaySummary?: {
    total?: number;
    succeeded?: number;
    failed?: number;
    success_rate?: number | null;
  };
  dailySeries?: Array<{
    date: string;
    total: number;
    succeeded: number;
    failed: number;
  }>;
  accountQuotas?: OverviewQuotaEntry[];
  quotasLoading?: boolean;
  showRecentTasks?: boolean;
  onOpenPlayground?: () => void;
  onOpenDiagnostics?: () => void;
  onOpenTasks?: () => void;
  onSyncQuotaAccount?: (pluginId: string, account: AccountQuotaItem) => Promise<void> | void;
};

function StatGrid({ stats }: { stats: [string, React.ReactNode, React.ReactNode][] }) {
  return (
    <div className="grid grid-cols-1 gap-3.5 lg:gap-4 sm:grid-cols-2 xl:grid-cols-4">
      {stats.map(([k, v, sub]) => (
        <StatCard key={k} label={k} value={v ?? '—'} hint={sub} className="shadow-sm" />
      ))}
    </div>
  );
}

function RecentCalls({ series }: { series: NonNullable<OverviewPageProps['dailySeries']> }) {
  const days = series.toSorted((a, b) => a.date.localeCompare(b.date)).slice(-7);
  const max = Math.max(1, ...days.map((day) => day.total));

  return (
    <svg width="70" height="22" viewBox="0 0 70 22" role="img" aria-label="最近 7 天调用量" className="shrink-0">
      <title>最近 7 天调用量</title>
      {days.map((day, i) => {
        const height = (20 * day.total) / max;
        return (
          <rect
            key={day.date}
            x={(7 - days.length + i) * 10}
            y={22 - height}
            width="6"
            height={height}
            rx="1"
            className="fill-accent"
          >
            <title>{`${day.date} · ${day.total} 次调用`}</title>
          </rect>
        );
      })}
    </svg>
  );
}

function formatMetricNumber(value?: number | null): string | null {
  return formatCompactNumber(value);
}

export function quotaAccountsOf(entry: OverviewQuotaEntry): AccountQuotaItem[] {
  return Array.isArray(entry.accounts) && entry.accounts.length > 0 ? entry.accounts : [entry];
}

export function accountHasQuotaData(item: AccountQuotaItem): boolean {
  if (typeof item.hasQuotaData === 'boolean') return item.hasQuotaData;
  return Boolean(
    item.tier ||
      item.credits != null ||
      item.tokens != null ||
      item.computeUnits != null ||
      item.unitsPerHour != null ||
      item.runtimeCount != null ||
      item.eligibleGpus?.length ||
      item.quotas?.length ||
      item.metrics?.length,
  );
}

export function entryHasQuotaData(entry: OverviewQuotaEntry): boolean {
  if (typeof entry.hasQuotaData === 'boolean') return entry.hasQuotaData;
  return quotaAccountsOf(entry).some(accountHasQuotaData);
}

export function entryHasPendingQuota(entry: OverviewQuotaEntry): boolean {
  return quotaAccountsOf(entry).some((item) => item.quotaSyncSupported !== false && !accountHasQuotaData(item));
}

export function quotaSyncKey(pluginId: string, account: AccountQuotaItem): string {
  return `${pluginId}:${account.accountId || account.profileId || account.label || ''}`;
}

function rowTone(entry: OverviewQuotaEntry): 'ok' | 'warn' | 'danger' | 'muted' {
  const accounts = quotaAccountsOf(entry);
  if (!entryHasQuotaData(entry)) return 'muted';
  const allExhausted = accounts.every(
    (a) =>
      a.quotaState === 'exhausted' ||
      (Array.isArray(a.quotas) && a.quotas.length > 0 && a.quotas.every((q) => q.total > 0 && q.remaining <= 0)),
  );
  if (allExhausted) return 'danger';
  const anyLow = accounts.some(
    (a) =>
      a.quotaState === 'low' ||
      a.quotaState === 'exhausted' ||
      (Array.isArray(a.quotas) && a.quotas.some((q) => q.total > 0 && q.remaining / q.total <= 0.15)),
  );
  return anyLow ? 'warn' : 'ok';
}

function isPercentageQuota(q: { label: string; total: number; unit?: string }) {
  return q.unit === '%' || (q.total === 100 && (q.unit === '％' || (!q.unit && /[%％]|百分比/.test(q.label))));
}

function QuotaAccountDetail({
  item,
  showLabel,
  creditsSource,
}: {
  item: AccountQuotaItem;
  showLabel: boolean;
  creditsSource: AccountQuotaItem;
}) {
  const unitsPerHourText = formatMetricNumber(item.unitsPerHour);
  const creditsDisplay = creditsDisplayFor(item, creditsDisplayFor(creditsSource));
  const declaredMetrics = normalizeMetrics(item.metrics);
  const metrics = (
    declaredMetrics.length > 0
      ? declaredMetrics.map((metric) => [
          metric.label,
          `${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`,
        ])
      : [
          ['订阅档位', item.tier],
          [
            creditsDisplay.label,
            item.credits == null ? null : formatCreditsAmount(item.credits, creditsDisplay, formatMetricNumber),
          ],
          ['可用 Tokens', formatMetricNumber(item.tokens)],
          ['计算单元', formatMetricNumber(item.computeUnits)],
          ['每小时消耗', unitsPerHourText == null ? null : `${unitsPerHourText} 单元/小时`],
          ['在线实例', item.runtimeCount],
          ['可用 GPU', item.eligibleGpus?.join('、')],
        ]
  ).filter(([, value]) => value != null && value !== '');

  return (
    <div className="min-w-0 flex flex-col gap-1.5 rounded-control border border-edge/70 bg-base/55 p-2.5">
      {showLabel && item.label && (
        <div className="text-[11.5px] font-mono font-medium text-ink truncate" title={item.label}>
          {item.label}
        </div>
      )}
      {metrics.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11.5px]">
          {metrics.map(([label, value]) => (
            <span key={label} className="inline-flex items-baseline gap-1.5">
              <span className="text-muted">{label}</span>
              <span className="font-medium font-mono tabular-nums text-ink">{value}</span>
            </span>
          ))}
        </div>
      )}
      {item.quotas && item.quotas.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-0.5">
          {item.quotas.map((quota, index) => {
            const { label, remaining, total } = quota;
            const pct = total > 0 ? Math.min(100, Math.max(0, (100 * remaining) / total)) : 0;
            const percent = isPercentageQuota(quota);
            return (
              <div key={`${label}-${index}`} className="min-w-0">
                <div className="flex items-center justify-between gap-2 text-[11px] text-soft">
                  <span className="truncate">{label}</span>
                  <span className="font-mono tabular-nums shrink-0">
                    {percent
                      ? `${formatMetricNumber(pct) ?? pct}%`
                      : `${formatMetricNumber(remaining) ?? remaining} / ${formatMetricNumber(total) ?? total}`}
                  </span>
                </div>
                {total > 0 && (
                  <div
                    role="progressbar"
                    aria-label={label}
                    aria-valuemax={total}
                    aria-valuenow={Math.min(total, Math.max(0, remaining))}
                    aria-valuetext={`${remaining} / ${total}`}
                    className="bar mt-1 mb-0"
                  >
                    <i style={{ width: `${pct}%` }} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {item.note && <p className="m-0 text-[11px] leading-4 text-muted">{item.note}</p>}
    </div>
  );
}

function buildCompactPills(entry: OverviewQuotaEntry): Array<{
  key: string;
  label: string;
  value: string;
  title?: string;
  pct?: number;
}> {
  const accounts = quotaAccountsOf(entry);
  const pills: Array<{ key: string; label: string; value: string; title?: string; pct?: number }> = [];
  const creditsDisplay = creditsDisplayFor(entry);
  const metrics = new Map<string, DeclarativeMetric>();
  for (const account of accounts) {
    const seen = new Set<string>();
    for (const metric of normalizeMetrics(account.metrics)) {
      if (seen.has(metric.key)) continue;
      seen.add(metric.key);
      const prev = metrics.get(metric.key);
      if (!prev) metrics.set(metric.key, metric);
      else if (prev.unit === metric.unit && typeof prev.value === 'number' && typeof metric.value === 'number') {
        prev.value += metric.value;
        // 合计数没有可推导的分母，不沿用首号的进度。
        delete prev.pct;
      }
    }
  }
  for (const metric of normalizeMetrics(entry.metrics)) {
    if (!metrics.has(metric.key)) metrics.set(metric.key, metric);
  }
  for (const metric of [...metrics.values()].slice(0, 3)) {
    pills.push({
      key: `m-${metric.key}`,
      label: metric.label,
      value: `${typeof metric.value === 'number' ? formatMetricNumber(metric.value) : metric.value}${metric.unit ? ` ${metric.unit}` : ''}`,
      pct: metric.pct,
    });
  }

  const totalCredits = accounts.reduce(
    (sum, item) => (typeof item.credits === 'number' && Number.isFinite(item.credits) ? sum + item.credits : sum),
    0,
  );
  if (
    pills.length < 3 &&
    accounts.some((item) => typeof item.credits === 'number' && Number.isFinite(item.credits))
  ) {
    const exact = formatExactNumber(totalCredits);
    pills.push({
      key: 'credits',
      label: creditsDisplay.label,
      value: formatCreditsAmount(totalCredits, creditsDisplay, formatMetricNumber),
      title: exact ? formatCreditsAmount(totalCredits, creditsDisplay, (n) => (n == null ? null : String(n))) : undefined,
    });
  }

  const totalTokens = accounts.reduce(
    (sum, item) => (typeof item.tokens === 'number' && Number.isFinite(item.tokens) ? sum + item.tokens : sum),
    0,
  );
  if (accounts.some((item) => typeof item.tokens === 'number' && Number.isFinite(item.tokens))) {
    pills.push({
      key: 'tokens',
      label: 'Tokens',
      value: formatMetricNumber(totalTokens) ?? '0',
      title: formatExactNumber(totalTokens),
    });
  }

  const totalUnits = accounts.reduce(
    (sum, item) =>
      typeof item.computeUnits === 'number' && Number.isFinite(item.computeUnits) ? sum + item.computeUnits : sum,
    0,
  );
  if (!metrics.has('computeUnits') && accounts.some((item) => typeof item.computeUnits === 'number' && Number.isFinite(item.computeUnits))) {
    const exact = formatExactNumber(totalUnits);
    pills.push({
      key: 'units',
      label: '算力',
      value: `${formatMetricNumber(totalUnits) ?? '0'} CU`,
      title: exact ? `${exact} CU` : undefined,
    });
  }

  // 同名同单位配额先合计分子、分母，百分比仅在展示时计算。
  const mergedQuotas = new Map<string, { remaining: number; total: number; unit?: string; label: string }>();
  for (const acc of accounts) {
    for (const q of acc.quotas || []) {
      const unit = isPercentageQuota(q) ? '%' : q.unit;
      const key = JSON.stringify([q.label, unit]);
      const prev = mergedQuotas.get(key) || { remaining: 0, total: 0, unit, label: q.label };
      prev.remaining += Number(q.remaining) || 0;
      prev.total += Number(q.total) || 0;
      mergedQuotas.set(key, prev);
    }
  }
  for (const [key, q] of [...mergedQuotas.entries()].slice(0, 2)) {
    const pct = q.total > 0 ? Math.min(100, Math.max(0, (100 * q.remaining) / q.total)) : undefined;
    pills.push({
      key: `q-${key}`,
      label: q.label,
      value: q.unit === '%'
        ? pct === undefined ? '—' : `${formatMetricNumber(pct)}%`
        : `${formatMetricNumber(q.remaining) ?? q.remaining}/${formatMetricNumber(q.total) ?? q.total}`,
      pct,
    });
  }

  if (pills.length < 2) {
    const tiers = new Map<string, number>();
    for (const acc of accounts) {
      if (acc.tier) tiers.set(acc.tier, (tiers.get(acc.tier) ?? 0) + 1);
    }
    if (tiers.size > 0) {
      const text = [...tiers.entries()]
        .map(([tier, n]) => (n > 1 ? `${tier} ×${n}` : tier))
        .join(' · ');
      pills.push({ key: 'tier', label: '档位', value: text });
    }
  }

  const totalRuntimes = accounts.reduce(
    (sum, item) =>
      typeof item.runtimeCount === 'number' && Number.isFinite(item.runtimeCount) ? sum + item.runtimeCount : sum,
    0,
  );
  if (totalRuntimes > 0 && pills.length < 3) {
    pills.push({ key: 'runtimes', label: '在线实例', value: `${totalRuntimes} 台` });
  }

  return pills.slice(0, 3);
}

const MAX_COLLAPSED_PLUGINS = 6;

function QuotaRow({
  entry,
  expanded,
  onToggle,
  syncingKeys,
  onSyncAccount,
}: {
  entry: OverviewQuotaEntry;
  expanded: boolean;
  onToggle: () => void;
  syncingKeys: Record<string, boolean>;
  onSyncAccount?: (pluginId: string, account: AccountQuotaItem) => void;
}) {
  const accounts = quotaAccountsOf(entry);
  const pendingAccounts = accounts.filter((item) => !accountHasQuotaData(item));
  const count = entry.accountCount ?? accounts.length;
  const hasData = entryHasQuotaData(entry);
  const tone = rowTone(entry);
  const pills = hasData ? buildCompactPills(entry) : [];
  const dotClass =
    tone === 'ok'
      ? 'bg-positive'
      : tone === 'warn'
        ? 'bg-warning'
        : tone === 'danger'
          ? 'bg-critical'
          : 'bg-muted/60';

  return (
    <div className="border-b border-edge/80 last:border-b-0">
      <div
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onToggle();
          }
        }}
        className="flex items-center flex-wrap sm:flex-nowrap gap-x-3 gap-y-2 px-4 py-2.5 hover:bg-hover/35 transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2 min-w-[140px] sm:w-[175px] shrink-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass}`} aria-hidden="true" />
          <span className="text-[13px] font-medium text-ink truncate" title={entry.pluginName || entry.pluginId}>
            {entry.pluginName || entry.pluginId}
          </span>
          <span className="inline-flex items-center justify-center h-[18px] px-1.5 rounded-full bg-raised border border-edge text-[10.5px] font-mono tabular-nums text-soft shrink-0">
            {count}
          </span>
        </div>

        <div className="flex items-center flex-wrap gap-1.5 flex-1 min-w-0">
          {pills.length > 0 ? (
            pills.map((pill) => (
              <span
                key={pill.key}
                title={pill.title}
                className="inline-flex items-center gap-1.5 h-6 px-2 rounded-control border border-edge/80 bg-base/65 text-[11.5px] text-soft max-w-full"
              >
                <span className="text-muted shrink-0">{pill.label}</span>
                <span className="font-mono font-medium tabular-nums text-ink truncate">{pill.value}</span>
                {typeof pill.pct === 'number' && (
                  <span className="hidden md:inline-block w-9 h-1.5 rounded-full bg-raised overflow-hidden shrink-0">
                    <span
                      className={`block h-full rounded-full ${pill.pct <= 15 ? 'bg-warning' : 'bg-accent'}`}
                      style={{ width: `${pill.pct}%` }}
                    />
                  </span>
                )}
              </span>
            ))
          ) : (
            <span className="text-[11.5px] text-muted truncate">
              {entry.note || (entryHasPendingQuota(entry) ? '已登录 · 暂未同步到可核实额度，点击对应账号旁的同步可刷新' : '当前渠道不提供额度查询')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          <span className="text-[11px] text-muted select-none px-1">
            {expanded ? '收起 ▴' : '明细 ▾'}
          </span>
        </div>
      </div>

      {pendingAccounts.length > 0 && (
        <div className="px-4 pb-2.5 pt-0 bg-raised/15">
          {pendingAccounts.map((acc, idx) => {
            const key = quotaSyncKey(entry.pluginId, acc);
            const syncing = Boolean(syncingKeys[key]);
            return (
              <div
                key={acc.accountId || acc.profileId || idx}
                className="flex items-center flex-wrap gap-x-3 gap-y-1.5 py-1.5"
              >
                <span className="min-w-0 flex-1 text-[12px] font-mono text-ink truncate" title={acc.label}>
                  {acc.label || `账号 ${idx + 1}`}
                </span>
                <span className="text-[11px] text-muted shrink-0">{acc.quotaSyncSupported === false ? '不支持额度查询' : '待同步'}</span>
                {acc.quotaSyncSupported !== false && <Button
                  size="sm"
                  loading={syncing}
                  disabled={syncing || !onSyncAccount}
                  aria-label={`同步 ${acc.label || entry.pluginName || entry.pluginId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSyncAccount?.(entry.pluginId, acc);
                  }}
                >
                  同步
                </Button>}
              </div>
            );
          })}
        </div>
      )}

      {expanded && (
        <div className="px-4 pb-3 pt-1 bg-raised/25 border-t border-edge/50">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {accounts.map((acc, idx) => (
              <QuotaAccountDetail
                key={acc.accountId || idx}
                item={acc}
                creditsSource={entry}
                showLabel={accounts.length > 1 || Boolean(acc.label)}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function OverviewPage({
  expandedQuotas,
  toggleQuota,
  online,
  runningCount,
  totalActivePlugins,
  productsCount,
  installedCount,
  enabledExtensionsCount,
  totalReadyAccounts,
  totalAccounts,
  warnProductsCount,
  recentTasksCount,
  endpointUrl,
  jobs,
  onManageKeys,
  onManageRoutes,
  onBrowseOfficial,
  onCopyEndpoint,
  todaySummary,
  dailySeries,
  accountQuotas,
  quotasLoading = false,
  showRecentTasks = true,
  onOpenPlayground,
  onOpenDiagnostics,
  onOpenTasks,
  onSyncQuotaAccount,
}: OverviewPageProps) {
  const [quotaFilter, setQuotaFilter] = useState<'all' | 'ready' | 'pending'>('all');
  const [showAllQuotas, setShowAllQuotas] = useState(false);
  const [syncingKeys, setSyncingKeys] = useState<Record<string, boolean>>({});

  const hasNoPlugins = productsCount === 0 && installedCount === 0;
  const allEntries = (accountQuotas || []).slice().sort((a, b) => {
    const aPending = entryHasPendingQuota(a) ? 1 : 0;
    const bPending = entryHasPendingQuota(b) ? 1 : 0;
    if (aPending !== bPending) return aPending - bPending;
    return (a.pluginName || a.pluginId).localeCompare(b.pluginName || b.pluginId);
  });
  const allAccounts = allEntries.flatMap(quotaAccountsOf);
  const withQuotaCount = allAccounts.filter(accountHasQuotaData).length;
  const pendingQuotaCount = allAccounts.filter(item => item.quotaSyncSupported !== false && !accountHasQuotaData(item)).length;
  const filteredEntries = allEntries.filter((entry) => {
    if (quotaFilter === 'ready') return entryHasQuotaData(entry);
    if (quotaFilter === 'pending') return entryHasPendingQuota(entry);
    return true;
  });

  const syncAccount = async (pluginId: string, account: AccountQuotaItem) => {
    if (!onSyncQuotaAccount) return;
    const key = quotaSyncKey(pluginId, account);
    if (syncingKeys[key]) return;
    setSyncingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      await onSyncQuotaAccount(pluginId, account);
    } finally {
      setSyncingKeys((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  };
  const hasOverflow = filteredEntries.length > MAX_COLLAPSED_PLUGINS;
  const visibleEntries =
    showAllQuotas || !hasOverflow ? filteredEntries : filteredEntries.slice(0, MAX_COLLAPSED_PLUGINS);

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      {hasNoPlugins && onBrowseOfficial && (
        <div className="rounded-[var(--prism-radius-panel)] border border-accent/30 bg-accent/[0.07] px-4 py-3.5 shadow-sm flex items-center justify-between flex-wrap gap-3">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-ink tracking-tight">开始使用 PrismGate</div>
            <small className="block mt-0.5 leading-5 text-soft">
              尚未安装外部模型插件。前往官方插件目录挑选安装，即可快速接入本机统一网关。
            </small>
          </div>
          <Button size="sm" variant="primary" className="shrink-0" onClick={onBrowseOfficial}>
            浏览官方插件 →
          </Button>
        </div>
      )}

      <StatGrid
        stats={[
          [
            '运行中服务',
            online ? runningCount : '—',
            online
              ? installedCount
                ? enabledExtensionsCount > 0
                  ? `共 ${totalActivePlugins} 个活跃插件（${productsCount} 官方 · ${enabledExtensionsCount} 社区）`
                  : `共 ${totalActivePlugins} 个活跃插件（${installedCount} 个社区插件已停用）`
                : `共 ${productsCount} 个官方插件`
              : '等待后台连接',
          ],
          [
            '可用账号',
            online ? `${totalReadyAccounts}/${totalAccounts}` : '—',
            !online
              ? '等待后台连接'
              : warnProductsCount
                ? `${warnProductsCount} 个插件待处理`
                : totalAccounts === 0
                  ? '暂无已配置账号'
                  : '全部插件状态正常',
          ],
          [
            '今日调用',
            todaySummary?.total,
            <span className="flex flex-wrap items-end justify-between gap-2">
              <span>成功率 {todaySummary?.success_rate == null ? '—' : `${todaySummary.success_rate}%`}</span>
              {dailySeries && dailySeries.length > 0 && <RecentCalls series={dailySeries} />}
            </span>,
          ],
          [
            '最近任务',
            recentTasksCount ?? '—',
            recentTasksCount === undefined
              ? '等待数据加载'
              : recentTasksCount === 0
                ? '暂无近期任务记录'
                : '点击任意任务可查看作品与详情',
          ],
        ]}
      />

      <Panel className="mb-0 shadow-sm">
        <div className="r split wrap items-start sm:items-center gap-3 mb-3">
          <div className="min-w-0">
            <div className="panel-title mb-0.5">本机统一网关</div>
            <small className="block leading-4 text-muted">OpenAI 兼容接口 · 仅监听 127.0.0.1 · 子密钥鉴权</small>
          </div>
          <div className="r wrap max-w-full gap-2">
            {onOpenPlayground && (
              <Button size="sm" onClick={onOpenPlayground}>
                演练场
              </Button>
            )}
            {onOpenDiagnostics && (
              <Button size="sm" onClick={onOpenDiagnostics}>
                诊断
              </Button>
            )}
            <Button size="sm" onClick={onManageKeys}>
              管理子密钥
            </Button>
            <Button size="sm" onClick={onManageRoutes}>
              路由策略
            </Button>
          </div>
        </div>
        <CodeBar
          className="my-0 min-w-0"
          action={
            endpointUrl ? (
              <Button size="sm" variant="ghost" onClick={onCopyEndpoint}>
                复制
              </Button>
            ) : null
          }
        >
          {endpointUrl || '接口未启动，请检查端口占用'}
        </CodeBar>
      </Panel>

      <section className="min-w-0">
        <div className="mb-2 flex items-center justify-between flex-wrap gap-2">
          <span className="inline-flex items-center gap-2">
            <h2 className="panel-title mb-0">实时额度与算力</h2>
            {allEntries.length > 0 && (
              <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                {allEntries.length}
              </span>
            )}
            {quotasLoading && allEntries.length > 0 && (
              <span className="text-[11px] text-muted">刷新中…</span>
            )}
          </span>
          {allEntries.length > 0 && (
            <div className="inline-flex items-center gap-1 text-[11.5px]">
              {(
                [
                  ['all', `全部 ${allAccounts.length}`],
                  ['ready', `已同步 ${withQuotaCount}`],
                  ...(pendingQuotaCount > 0 ? [['pending', `待同步 ${pendingQuotaCount}`] as const] : []),
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setQuotaFilter(key)}
                  className={
                    'h-6 px-2 rounded-full border text-[11px] transition-colors cursor-pointer ' +
                    (quotaFilter === key
                      ? 'border-accent/50 bg-accent/10 text-accent font-medium'
                      : 'border-edge bg-surface text-soft hover:text-ink hover:bg-hover/50')
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        {visibleEntries.length > 0 ? (
          <div className="rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm">
            {visibleEntries.map((entry) => (
              <QuotaRow
                key={entry.pluginId}
                entry={entry}
                expanded={Boolean(expandedQuotas[entry.pluginId])}
                onToggle={() => toggleQuota(entry.pluginId)}
                syncingKeys={syncingKeys}
                onSyncAccount={syncAccount}
              />
            ))}
            {hasOverflow && (
              <button
                type="button"
                onClick={() => setShowAllQuotas((v) => !v)}
                className="w-full py-2 border-t border-edge/80 bg-raised/35 hover:bg-hover/55 text-xs font-medium text-soft hover:text-ink transition-colors cursor-pointer"
              >
                {showAllQuotas
                  ? '收起部分插件 ▴'
                  : `展开其余 ${filteredEntries.length - MAX_COLLAPSED_PLUGINS} 个插件（共 ${filteredEntries.length} 个）▾`}
              </button>
            )}
          </div>
        ) : quotasLoading ? (
          <EmptyState
            bordered
            compact
            loading
            title="正在查询各插件实时额度与算力…"
            description="正在汇总已登录账号的订阅档位、额度与算力配额"
          />
        ) : (
          <EmptyState
            bordered
            compact
            title="暂无可展示的额度与算力数据"
            description={
              hasNoPlugins
                ? '安装官方或社区插件并登录账号后，支持额度查询的插件将自动在此汇总展示。'
                : '当前筛选下暂无插件记录，或已登录账号尚未上报可核实的余额与配额。'
            }
            action={
              hasNoPlugins && onBrowseOfficial ? (
                <Button size="sm" variant="primary" onClick={onBrowseOfficial}>
                  浏览官方插件 →
                </Button>
              ) : undefined
            }
          />
        )}
      </section>

      {showRecentTasks && (
        <section className="min-w-0">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2">
              <span className="text-xs font-semibold tracking-wide text-soft">最近任务</span>
              {typeof recentTasksCount === 'number' && (
                <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                  {recentTasksCount}
                </span>
              )}
            </span>
            {onOpenTasks && (
              <Button size="sm" variant="ghost" className="!h-6 !min-h-6 !px-2 text-[11px]" onClick={onOpenTasks}>
                查看全部 →
              </Button>
            )}
          </div>
          <div className="card-list shadow-sm min-w-0 [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
            {jobs.length ? (
              jobs
            ) : recentTasksCount === undefined ? (
              <EmptyState compact loading title="正在加载最近任务…" />
            ) : (
              <EmptyState
                compact
                title="暂无近期任务记录"
                description="在演练场运行模型或通过本机统一网关发起调用后，任务与生成作品会自动记录在此。"
              />
            )}
          </div>
        </section>
      )}
    </div>
  );
}
