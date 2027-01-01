import React from 'react';
import { Button, CodeBar, EmptyState, Panel, StatCard } from '../components.js';

export type AccountQuotaItem = {
  accountId?: string;
  label?: string;
  tier?: string | null;
  credits?: number | null;
  computeUnits?: number | null;
  unitsPerHour?: number | null;
  runtimeCount?: number | null;
  eligibleGpus?: string[];
  quotas?: Array<{ label: string; remaining: number; total: number }>;
  note?: string;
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
  accountQuotas?: Array<
    AccountQuotaItem & {
      pluginId: string;
      pluginName: string;
      accounts?: AccountQuotaItem[];
    }
  >;
  quotasLoading?: boolean;
  onOpenPlayground?: () => void;
  onOpenDiagnostics?: () => void;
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
  if (value == null || !Number.isFinite(value)) return null;
  if (Number.isInteger(value)) return value.toLocaleString();
  return Number(value.toFixed(2)).toLocaleString(undefined, { maximumFractionDigits: 2 });
}

function QuotaAccountBlock({
  item,
  showLabel,
}: {
  item: AccountQuotaItem;
  showLabel: boolean;
}) {
  const unitsPerHourText = formatMetricNumber(item.unitsPerHour);
  const metrics = [
    ['订阅档位', item.tier],
    ['余额 / 积分', formatMetricNumber(item.credits)],
    ['计算单元', formatMetricNumber(item.computeUnits)],
    ['每小时消耗', unitsPerHourText == null ? null : `${unitsPerHourText} 单元/小时`],
    ['在线实例', item.runtimeCount],
    ['可用 GPU', item.eligibleGpus?.join('、')],
  ].filter(([, value]) => value != null && value !== '');

  if (!metrics.length && !item.quotas?.length && !item.note) return null;

  return (
    <div className="min-w-0 flex flex-col gap-2">
      {showLabel && item.label && (
        <div className="text-[11.5px] font-mono text-soft truncate" title={item.label}>
          {item.label}
        </div>
      )}
      {metrics.length > 0 && (
        <dl className={`grid gap-2 text-xs ${metrics.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
          {metrics.map(([label, value]) => (
            <div key={label} className="min-w-0 rounded-control bg-base p-2">
              <dt className="text-muted">{label}</dt>
              <dd className="font-medium tabular-nums text-ink wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {item.quotas?.map(({ label, remaining, total }, index) => (
        <div key={`${label}-${index}`} className="mt-1">
          <div className="flex flex-wrap justify-between gap-x-2 text-xs text-soft">
            <span>{label}</span>
            <span className="font-mono tabular-nums">
              {remaining} / {total}
            </span>
          </div>
          {total > 0 && (
            <div
              role="progressbar"
              aria-label={label}
              aria-valuemax={total}
              aria-valuenow={Math.min(total, Math.max(0, remaining))}
              aria-valuetext={`${remaining} / ${total}`}
              className="bar mt-1.5 mb-0"
            >
              <i
                style={{
                  width: `${Math.min(100, Math.max(0, (100 * remaining) / total))}%`,
                }}
              />
            </div>
          )}
        </div>
      ))}
      {item.note && <p className="m-0 text-xs leading-5 text-muted">{item.note}</p>}
    </div>
  );
}

function summarizeMultiAccounts(accounts: AccountQuotaItem[]) {
  const totalCredits = accounts.reduce(
    (sum, item) => (typeof item.credits === 'number' && Number.isFinite(item.credits) ? sum + item.credits : sum),
    0,
  );
  const hasCredits = accounts.some((item) => typeof item.credits === 'number' && Number.isFinite(item.credits));
  const totalUnits = accounts.reduce(
    (sum, item) =>
      typeof item.computeUnits === 'number' && Number.isFinite(item.computeUnits) ? sum + item.computeUnits : sum,
    0,
  );
  const hasUnits = accounts.some(
    (item) => typeof item.computeUnits === 'number' && Number.isFinite(item.computeUnits),
  );
  const totalRuntimes = accounts.reduce(
    (sum, item) =>
      typeof item.runtimeCount === 'number' && Number.isFinite(item.runtimeCount) ? sum + item.runtimeCount : sum,
    0,
  );
  const hasRuntimes = accounts.some(
    (item) => typeof item.runtimeCount === 'number' && Number.isFinite(item.runtimeCount),
  );
  const tierCounts = new Map<string, number>();
  for (const item of accounts) {
    if (item.tier) tierCounts.set(item.tier, (tierCounts.get(item.tier) ?? 0) + 1);
  }
  const tierSummary = [...tierCounts.entries()].map(([tier, count]) => `${tier} ×${count}`).join(' · ');

  const summaryItems: Array<[string, string]> = [];
  if (hasCredits) summaryItems.push(['合计积分', formatMetricNumber(totalCredits) ?? '0']);
  if (hasUnits) summaryItems.push(['合计计算单元', formatMetricNumber(totalUnits) ?? '0']);
  if (hasRuntimes) summaryItems.push(['合计在线实例', String(totalRuntimes)]);
  if (tierSummary) summaryItems.push(['订阅分布', tierSummary]);
  return summaryItems;
}

const MAX_VISIBLE_ACCOUNTS = 2;

function QuotaCard({ entry, expanded, onToggle }: {
  entry: NonNullable<OverviewPageProps['accountQuotas']>[number];
  expanded: boolean;
  onToggle: () => void;
}) {
  const accounts =
    Array.isArray(entry.accounts) && entry.accounts.length > 0 ? entry.accounts : [entry];
  const hasAny = accounts.some(
    (item) =>
      item.tier ||
      item.credits != null ||
      item.computeUnits != null ||
      item.unitsPerHour != null ||
      item.runtimeCount != null ||
      item.eligibleGpus?.length ||
      item.quotas?.length ||
      item.note,
  );
  if (!hasAny) return null;

  const isMulti = accounts.length > 1;
  const overflowCount = Math.max(0, accounts.length - MAX_VISIBLE_ACCOUNTS);
  const visibleAccounts = expanded || overflowCount === 0 ? accounts : accounts.slice(0, MAX_VISIBLE_ACCOUNTS);
  const summaryItems = isMulti ? summarizeMultiAccounts(accounts) : [];

  return (
    <Panel className="mb-0 min-w-0 flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="panel-title mb-0 truncate">{entry.pluginName || entry.pluginId}</h3>
        {isMulti && (
          <span className="inline-flex items-center h-6 px-2.5 rounded-full bg-raised border border-edge text-xs font-mono tabular-nums text-soft shrink-0">
            {accounts.length} 个账号
          </span>
        )}
      </div>
      {summaryItems.length > 0 && (
        <dl
          className={`grid gap-2 text-xs rounded-control border border-edge/80 bg-raised/45 p-2.5 ${
            summaryItems.length === 1 ? 'grid-cols-1' : 'grid-cols-2'
          }`}
        >
          {summaryItems.map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-muted text-[11.5px]">{label}</dt>
              <dd className="font-semibold tabular-nums text-ink wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div
        className={
          'flex flex-col gap-3 divide-y divide-edge/80' +
          (expanded && accounts.length > 3 ? ' max-h-[360px] overflow-y-auto pr-1' : '')
        }
      >
        {visibleAccounts.map((acc, idx) => (
          <div key={acc.accountId || idx} className={idx > 0 ? 'pt-3' : undefined}>
            <QuotaAccountBlock item={acc} showLabel={isMulti} />
          </div>
        ))}
      </div>
      {overflowCount > 0 && (
        <button
          type="button"
          onClick={onToggle}
          className="w-full py-1.5 rounded-control border border-edge bg-raised/60 hover:bg-hover text-xs font-medium text-soft hover:text-ink transition-colors cursor-pointer"
        >
          {expanded ? '收起账号明细 ▴' : `展开其余 ${overflowCount} 个账号（共 ${accounts.length} 个）▾`}
        </button>
      )}
    </Panel>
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
  onOpenPlayground,
  onOpenDiagnostics,
}: OverviewPageProps) {
  const hasNoPlugins = productsCount === 0 && installedCount === 0;
  const quotaEntries = accountQuotas?.filter(
    (entry) =>
      entry.tier ||
      entry.credits != null ||
      entry.computeUnits != null ||
      entry.unitsPerHour != null ||
      entry.runtimeCount != null ||
      entry.eligibleGpus?.length ||
      entry.quotas?.length ||
      entry.note,
  );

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
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <h2 className="panel-title mb-0">实时额度与算力</h2>
            {quotasLoading && quotaEntries && quotaEntries.length > 0 && (
              <span className="text-xs text-muted">刷新中…</span>
            )}
          </div>
          {quotaEntries && quotaEntries.length > 0 ? (
            <div className="grid grid-cols-1 gap-3.5 lg:gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {quotaEntries.map((entry) => (
                <QuotaCard
                  key={entry.pluginId}
                  entry={entry}
                  expanded={Boolean(expandedQuotas[entry.pluginId])}
                  onToggle={() => toggleQuota(entry.pluginId)}
                />
              ))}
            </div>
          ) : quotasLoading ? (
            <EmptyState
              bordered
              compact
              loading
              title="正在查询各插件实时额度与算力…"
              description="正在汇总已登录账号的订阅档位、余额积分与算力配额"
            />
          ) : (
            <EmptyState
              bordered
              compact
              title="暂无可展示的额度与算力数据"
              description={
                hasNoPlugins
                  ? '安装官方或社区插件并登录账号后，支持额度查询的插件将自动在此汇总展示。'
                  : '当前已登录账号尚未上报可核实的余额、积分或计算单元数据，你也可以前往插件详情页刷新账号状态。'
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

      <section className="min-w-0">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2">
            <span className="text-xs font-semibold tracking-wide text-soft">最近任务</span>
            {typeof recentTasksCount === 'number' && (
              <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                {recentTasksCount}
              </span>
            )}
          </span>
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
    </div>
  );
}
