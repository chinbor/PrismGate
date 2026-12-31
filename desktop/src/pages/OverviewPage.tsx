import React from 'react';
import { Button, CodeBar, Empty, Group, Panel, StatCard } from '../components.js';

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
  onCopyEndpoint: () => void;
};

function StatGrid({ stats }: { stats: [string, any, string][] }) {
  return (
    <div className="stats">
      {stats.map(([k, v, sub]) => (
        <StatCard key={k} label={k} value={v ?? '—'} hint={sub} />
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
  onCopyEndpoint,
}: OverviewPageProps) {
  return (
    <div className="min-w-0">
      <div className="pad">
        <StatGrid
          stats={[
            [
              '运行中',
              online ? runningCount : '—',
              online
                ? installedCount
                  ? enabledExtensionsCount > 0
                    ? `共 ${totalActivePlugins} 个活跃插件（${productsCount} 官方 · ${enabledExtensionsCount} 扩展）`
                    : `共 ${totalActivePlugins} 个活跃插件（${installedCount} 个扩展已停用）`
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
        <Panel className="mb-0">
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
      <Group>最近任务</Group>
      <div className="min-w-0 [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
        {jobs.length ? jobs : <Empty>暂无近期任务记录</Empty>}
      </div>
    </div>
  );
}
