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
    <div className="pad">
      <Toolbar>
        {[1, 7, 30, 90, 365].map((n) => (
          <Button key={n} size="sm" variant={days === n ? 'primary' : 'default'} onClick={() => onDays(n)}>
            近 {n} 天
          </Button>
        ))}
        <span className="fill" />
        {hasArchive && (
          <Button size="sm" onClick={onToggleArchive}>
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
      <Panel>
        <div className="panel-title mb-3">按能力类型分布</div>
        {entries.length ? (
          entries.map(([k, v]) => (
            <div key={k}>
              <div className="r split text-xs">
                <span className="text-ink font-medium">{tr(k)}</span>
                <span className="font-mono text-soft">{String(v)} 次</span>
              </div>
              <div className="bar">
                <i style={{ width: (100 * Number(v)) / maxVal + '%' }} />
              </div>
            </div>
          ))
        ) : (
          <Empty>所选时间内暂无任务</Empty>
        )}
      </Panel>
      {!!data?.top_models?.length && (
        <Panel>
          <div className="panel-title mb-3">常用模型</div>
          {data.top_models.map((m: any) => (
            <div key={JSON.stringify([m.service, m.model])} className="r split wrap mb-2 text-xs">
              <span className="fill text-ink break-all">
                {m.model.startsWith(m.service + '/') ? m.model : m.service + '/' + m.model}
              </span>
              <span className="font-mono text-soft">{m.total} 次</span>
              <span>成功率 {m.success_rate === null ? '—' : m.success_rate + '%'}</span>
              <span>平均耗时 {m.avg_duration_sec === null ? '—' : m.avg_duration_sec + ' 秒'}</span>
            </div>
          ))}
          <small>成功率只统计已成功和已失败的任务。{data.cost_note}</small>
        </Panel>
      )}
    </div>
  );
}
