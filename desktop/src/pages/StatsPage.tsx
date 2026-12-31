import React from 'react';
import { Button, Empty, Panel, StatCard, Toolbar } from '../components.js';

export type StatsPageProps = {
  days: number;
  archive: boolean;
  hasArchive: boolean;
  data: any;
  tr: (value: string) => string;
  onDays: (days: number) => void;
  onToggleArchive: () => void;
};

export function StatsPage({
  days,
  archive,
  hasArchive,
  data,
  tr,
  onDays,
  onToggleArchive,
}: StatsPageProps) {
  const entries = Object.entries(data?.kinds || {});
  const maxVal = Math.max(1, ...entries.map(([, v]) => Number(v)));
  return (
    <div className="pad min-w-0">
      <Toolbar className="px-0 pb-3.5">
        {[1, 7, 30, 90, 365].map((n) => (
          <Button key={n} size="sm" variant={days === n ? 'primary' : 'default'} onClick={() => onDays(n)}>
            近 {n} 天
          </Button>
        ))}
        <span className="hidden sm:block fill" />
        {hasArchive && (
          <Button size="sm" className="shrink-0" onClick={onToggleArchive}>
            {archive ? '查看当前任务' : '查看旧版统计'}
          </Button>
        )}
      </Toolbar>
      <div className="stats">
        <StatCard
          label={'近 ' + days + ' 天任务'}
          value={data?.summary?.total ?? 0}
          hint={archive ? '旧版作品库 · 只读' : '当前任务库'}
        />
        <StatCard label="成功" value={data?.summary?.succeeded ?? 0} hint="执行完成并落盘" />
        <StatCard label="失败" value={data?.summary?.failed ?? 0} hint="不含取消和结果未知的任务" />
      </div>
      <Panel className={data?.top_models?.length ? '' : 'mb-0'}>
        <div className="panel-title mb-3">按能力类型分布</div>
        {entries.length ? (
          entries.map(([k, v]) => (
            <div key={k} className="mb-3 last:mb-0">
              <div className="r split text-xs">
                <span className="text-ink font-medium">{tr(k)}</span>
                <span className="font-mono tabular-nums text-soft">{String(v)} 次</span>
              </div>
              <div className="bar mt-1.5 mb-0">
                <i style={{ width: (Number(v) > 0 ? Math.max(2, (100 * Number(v)) / maxVal) : 0) + '%' }} />
              </div>
            </div>
          ))
        ) : (
          <Empty>所选时间内暂无任务</Empty>
        )}
      </Panel>
      {!!data?.top_models?.length && (
        <Panel className="mb-0">
          <div className="panel-title mb-3">常用模型</div>
          <div className="rounded-control border border-edge bg-base/50 overflow-hidden mb-3">
            {data.top_models.map((m: any) => (
              <div
                key={JSON.stringify([m.service, m.model])}
                className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_72px_96px_118px] items-center gap-x-3 gap-y-1 px-3 py-2 border-b last:border-b-0 border-edge text-xs"
              >
                <span className="font-mono text-ink truncate" title={m.model.startsWith(m.service + '/') ? m.model : m.service + '/' + m.model}>
                  {m.model.startsWith(m.service + '/') ? m.model : m.service + '/' + m.model}
                </span>
                <span className="font-mono tabular-nums text-soft text-right whitespace-nowrap">
                  {m.total} 次
                </span>
                <span className="font-mono tabular-nums text-soft sm:text-right whitespace-nowrap">
                  成功率 {m.success_rate === null ? '—' : m.success_rate + '%'}
                </span>
                <span className="font-mono tabular-nums text-soft text-right whitespace-nowrap">
                  平均耗时 {m.avg_duration_sec === null ? '—' : m.avg_duration_sec + ' 秒'}
                </span>
              </div>
            ))}
          </div>
          <small className="block text-[11px] text-muted leading-5">
            成功率只统计已成功和已失败的任务。{data.cost_note}
          </small>
        </Panel>
      )}
    </div>
  );
}
