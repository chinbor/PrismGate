import React from 'react';
import { Button, EmptyState, Panel, StatCard, Toolbar } from '../components.js';

export type StatsPageProps = {
  days: number;
  archive: boolean;
  hasArchive: boolean;
  data: any;
  tr: (value: string) => string;
  onDays: (days: number) => void;
  onToggleArchive: () => void;
};

type DailyCalls = {
  date: string;
  total: number;
  succeeded: number;
  failed: number;
};
type Usage = {
  total?: number;
  success_rate?: number | null;
  avg_duration_sec?: number | null;
  avg_sec?: number | null;
};
type ModelUsage = Usage & { service: string; model: string };
type ErrorCount = { error: string; count: number };

const percent = (value?: number | null) => (value == null ? '—' : `${value}%`);
const seconds = (value?: number | null) => (value == null ? '—' : `${value} 秒`);
const kindFallback: Record<string, string> = {
  chat: '对话',
  text: '对话',
  generate: '生成',
  image: '图像',
  video: '视频',
  speech: '语音',
  audio: '音频',
  music: '音乐',
  transcribe: '转写',
};
const formatKind = (kind: string, tr: (v: string) => string) => {
  const translated = tr(kind);
  if (translated && translated !== kind) return translated;
  return kindFallback[kind.toLowerCase()] ?? kind;
};

function DailyTrend({ series }: { series?: DailyCalls[] }) {
  if (!series?.length) {
    return <EmptyState compact title="暂无每日调用数据" description="在所选时间窗口内还没有记录到网关调用。" />;
  }

  const days = series.toSorted((a, b) => a.date.localeCompare(b.date));
  const max = Math.max(1, ...days.map((day) => day.total));
  const dateLabels = [...new Set([0, Math.floor((days.length - 1) / 2), days.length - 1])];

  return (
    <>
      <div className="mb-2 flex flex-wrap items-center justify-end gap-3 text-xs text-soft">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-positive" />
          成功
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-sm bg-critical" />
          失败
        </span>
      </div>
      <svg
        viewBox={`0 0 ${days.length * 10} 100`}
        preserveAspectRatio="none"
        className="block h-40 xl:h-52 w-full rounded-control bg-base"
        role="img"
        aria-label="每日调用趋势，按成功与失败堆叠"
      >
        <title>每日调用趋势</title>
        {days.map((day, index) => {
          const success = (100 * day.succeeded) / max;
          const failure = (100 * day.failed) / max;
          const x = index * 10;
          return (
            <g key={day.date}>
              <title>{`${day.date} · 总量 ${day.total} · 成功 ${day.succeeded} · 失败 ${day.failed}`}</title>
              <rect x={x} y="0" width="10" height="100" fill="transparent" />
              <rect x={x + 2} y={100 - success} width="6" height={success} className="fill-positive" />
              <rect x={x + 2} y={100 - success - failure} width="6" height={failure} className="fill-critical" />
            </g>
          );
        })}
      </svg>
      <div className="mt-2 flex justify-between gap-2 font-mono text-[11px] text-muted">
        {dateLabels.map((index) => (
          <span key={days[index].date}>{days[index].date}</span>
        ))}
      </div>
    </>
  );
}

export function StatsPage({ days, archive, hasArchive, data, tr, onDays, onToggleArchive }: StatsPageProps) {
  const summary = data?.summary;
  const gateways = Object.entries<Usage>(data?.by_gateway ?? {});
  const kinds = Object.entries<number>(data?.kinds ?? {});
  const maxKind = Math.max(1, ...kinds.map(([, count]) => count));
  const models: ModelUsage[] = data?.top_models ?? [];
  const errors: ErrorCount[] = data?.top_errors ?? [];
  const rowClasses = 'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 py-2 text-xs';

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <Toolbar className="px-0 pb-0">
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
      <div className="grid grid-cols-1 gap-3.5 lg:gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label={`近 ${days} 天任务`}
          value={summary?.total ?? '—'}
          hint={archive ? '旧版作品库 · 只读' : '当前任务库'}
        />
        <StatCard label="整体成功率" value={percent(summary?.success_rate)} hint="按已成功和已失败的任务计算" />
        <StatCard
          label="平均耗时"
          value={seconds(data?.latency?.avg_sec)}
          hint={`P95 耗时 ${seconds(data?.latency?.p95_sec)}`}
        />
        <StatCard label="容灾切换成功" value={data?.failover_succeeded ?? '—'} />
      </div>
      <Panel className="mb-0 min-w-0">
        <h2 className="panel-title mb-2">每日调用趋势</h2>
        <DailyTrend series={data?.daily_series} />
      </Panel>
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel className="mb-0 min-w-0">
          <h2 className="panel-title mb-3">按插件平台分布</h2>
          {gateways.length ? (
            <div className="divide-y divide-edge rounded-control border border-edge bg-base/50">
              {gateways
                .toSorted(([, a], [, b]) => (b.total ?? 0) - (a.total ?? 0))
                .map(([name, usage]) => (
                  <div key={name} className={rowClasses}>
                    <span className="font-medium text-ink wrap-anywhere">{name}</span>
                    <span className="text-right font-mono tabular-nums text-soft">
                      {usage.total == null ? '—' : `${usage.total} 次`}
                    </span>
                    <span className="col-span-2 flex flex-wrap gap-x-3 text-muted">
                      <span>成功率 {percent(usage.success_rate)}</span>
                      <span>平均耗时 {seconds(usage.avg_duration_sec ?? usage.avg_sec)}</span>
                    </span>
                  </div>
                ))}
            </div>
          ) : (
            <EmptyState compact title="暂无插件调用数据" description="所选时间范围内尚未产生平台调用记录。" />
          )}
        </Panel>
        <Panel className="mb-0 min-w-0">
          <h2 className="panel-title mb-3">按模态能力分布</h2>
          {kinds.length ? (
            kinds.map(([kind, count]) => (
              <div key={kind} className="mb-3 last:mb-0">
                <div className="flex flex-wrap justify-between gap-x-2 text-xs">
                  <span className="font-medium text-ink">{formatKind(kind, tr)}</span>
                  <span className="font-mono tabular-nums text-soft">{count} 次</span>
                </div>
                <div className="bar mt-1.5 mb-0">
                  <i style={{ width: `${(100 * count) / maxKind}%` }} />
                </div>
              </div>
            ))
          ) : (
            <EmptyState compact title="暂无模态调用数据" description="发起对话、生图、生视频或语音任务后将自动汇总分布。" />
          )}
        </Panel>
      </div>
      {models.length > 0 && (
        <Panel className="mb-0 min-w-0">
          <h2 className="panel-title mb-3">常用模型</h2>
          <div className="divide-y divide-edge rounded-control border border-edge bg-base/50">
            {models.map((item) => {
              const name = item.model.startsWith(item.service + '/') ? item.model : item.service + '/' + item.model;
              return (
                <div
                  key={JSON.stringify([item.service, item.model])}
                  className={rowClasses + ' sm:grid-cols-[minmax(0,1fr)_auto_auto_auto] sm:gap-x-4'}
                >
                  <span className="truncate font-mono text-ink" title={name}>
                    {name}
                  </span>
                  <span className="text-right font-mono tabular-nums text-soft">
                    {item.total == null ? '—' : `${item.total} 次`}
                  </span>
                  <span className="text-soft">成功率 {percent(item.success_rate)}</span>
                  <span className="text-right text-soft">平均耗时 {seconds(item.avg_duration_sec)}</span>
                </div>
              );
            })}
          </div>
          {data.cost_note && <p className="mb-0 mt-2 text-xs text-muted">{data.cost_note}</p>}
        </Panel>
      )}
      {errors.length > 0 && (
        <Panel className="mb-0 min-w-0">
          <h2 className="panel-title mb-3">错误诊断 Top 榜</h2>
          <div className="divide-y divide-edge rounded-control border border-edge bg-base/50">
            {errors.map(({ error, count }) => (
              <div key={error} className={rowClasses}>
                <span className="wrap-anywhere text-ink">{error}</span>
                <span className="font-mono tabular-nums text-critical">{count} 次</span>
              </div>
            ))}
          </div>
        </Panel>
      )}
    </div>
  );
}
