import React from 'react';
import { Button, Empty, Group, Panel } from '../components.js';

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
        <div className="stat-card" key={k}>
          <small>{k}</small>
          <b>{v ?? '—'}</b>
          <span className="text-[11px] text-muted">{sub}</span>
        </div>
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
    <>
      <div className="pad">
        <StatGrid
          stats={[
            [
              '运行中',
              online ? runningCount : '—',
              online
                ? installedCount
                  ? `共 ${totalActivePlugins} 个活跃插件（${productsCount} 官方 · ${enabledExtensionsCount} 扩展）`
                  : `共 ${productsCount} 个官方插件`
                : '等待后台连接',
            ],
            [
              '可用账号',
              online ? `${totalReadyAccounts}/${totalAccounts}` : '—',
              warnProductsCount ? `${warnProductsCount} 个插件待处理` : '全部插件状态正常',
            ],
            ['最近任务', recentTasksCount ?? '—', '点击任意任务可查看作品与详情'],
          ]}
        />
        <Panel>
          <div className="r split wrap">
            <div>
              <div className="panel-title">本机统一网关</div>
              <small>OpenAI 兼容接口 · 仅监听 127.0.0.1 · 子密钥鉴权</small>
            </div>
            <div className="r">
              <Button size="sm" onClick={onManageKeys}>
                管理子密钥
              </Button>
              <Button size="sm" onClick={onManageRoutes}>
                路由策略
              </Button>
            </div>
          </div>
          <div className="code-bar">
            <code className="fill">{endpointUrl || '接口未启动，请检查端口占用'}</code>
            {endpointUrl && (
              <Button size="sm" variant="ghost" onClick={onCopyEndpoint}>
                复制
              </Button>
            )}
          </div>
        </Panel>
      </div>
      <Group>最近任务</Group>
      {jobs.length ? jobs : <Empty>暂无近期任务记录</Empty>}
    </>
  );
}
