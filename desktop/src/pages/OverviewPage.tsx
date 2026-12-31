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
};

function StatGrid({ stats }: { stats: [string, any, string][] }) {
  return (
    <div className="stats mb-4">
      {stats.map(([k, v, sub]) => (
        <StatCard key={k} label={k} value={v ?? '—'} hint={sub} className="shadow-sm" />
      ))}
    </div>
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
}: OverviewPageProps) {
  const hasNoPlugins = productsCount === 0 && installedCount === 0;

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
              '运行中',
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
            <div className="r wrap shrink-0 gap-2">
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
