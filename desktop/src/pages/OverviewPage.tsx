import React from 'react';
import { Button, CodeBar, Empty, Panel, StatCard } from '../components.js';

export type OverviewPageProps = {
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
  accountQuotas?: Array<{
    pluginId: string;
    pluginName: string;
    tier?: string | null;
    credits?: number | null;
    computeUnits?: number | null;
    unitsPerHour?: number | null;
    runtimeCount?: number | null;
    eligibleGpus?: string[];
    quotas?: Array<{ label: string; remaining: number; total: number }>;
    note?: string;
  }>;
  onOpenPlayground?: () => void;
  onOpenDiagnostics?: () => void;
};

function StatGrid({ stats }: { stats: [string, React.ReactNode, React.ReactNode][] }) {
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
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

function QuotaCard({ entry }: { entry: NonNullable<OverviewPageProps['accountQuotas']>[number] }) {
  const metrics = [
    ['订阅档位', entry.tier],
    ['余额 / 积分', entry.credits],
    ['计算单元', entry.computeUnits],
    ['每小时消耗', entry.unitsPerHour == null ? null : `${entry.unitsPerHour} 单元/小时`],
    ['在线实例', entry.runtimeCount],
    ['可用 GPU', entry.eligibleGpus?.join('、')],
  ].filter(([, value]) => value != null && value !== '');

  if (!metrics.length && !entry.quotas?.length && !entry.note) return null;

  return (
    <Panel className="mb-0 min-w-0">
      <h3 className="panel-title mb-2">{entry.pluginName || entry.pluginId}</h3>
      {metrics.length > 0 && (
        <dl className="grid grid-cols-2 gap-2 text-xs">
          {metrics.map(([label, value]) => (
            <div key={label} className="min-w-0 rounded-control bg-base p-2">
              <dt className="text-muted">{label}</dt>
              <dd className="font-medium tabular-nums text-ink wrap-anywhere">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {entry.quotas?.map(({ label, remaining, total }, index) => (
        <div key={`${label}-${index}`} className="mt-3">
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
      {entry.note && <p className="mt-2 mb-0 text-xs leading-5 text-muted">{entry.note}</p>}
    </Panel>
  );
}

export function OverviewPage({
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
    <div className="min-w-0">
      <div className="pad space-y-4">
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
        {!!quotaEntries?.length && (
          <section className="min-w-0">
            <h2 className="panel-title mb-2">实时额度与算力</h2>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {quotaEntries.map((entry) => (
                <QuotaCard key={entry.pluginId} entry={entry} />
              ))}
            </div>
          </section>
        )}
      </div>

      <section className="mt-1">
        <div className="px-[var(--spacing-gutter)] mb-2 flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2">
            <span className="text-xs font-semibold tracking-wide text-soft">最近任务</span>
            {typeof recentTasksCount === 'number' && (
              <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                {recentTasksCount}
              </span>
            )}
          </span>
        </div>
        <div className="mx-[var(--spacing-gutter)] mb-6 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm min-w-0 [&_.line]:px-4 [&_.line:last-child]:border-b-0 [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
          {jobs.length ? jobs : <Empty className="py-10">暂无近期任务记录</Empty>}
        </div>
      </section>
    </div>
  );
}
