import React, { useEffect, useMemo, useState } from 'react';
import { Button, Panel } from '../components.js';

const formatLogTime = (ts?: number) => {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const logSourceLabel = (source?: string) => {
  switch (source) {
    case 'rpc':
      return 'RPC';
    case 'dev-watch':
      return '热重载';
    case 'lifecycle':
      return '生命周期';
    case 'stderr':
      return 'stderr';
    default:
      return source || '日志';
  }
};

const logLevelDotClass = (level?: string) => {
  switch (level) {
    case 'error':
      return 'bg-critical';
    case 'warn':
      return 'bg-warning';
    default:
      return 'bg-soft/80';
  }
};

export function PluginLogsPanel({
  pluginId,
  isDevMount = false,
  onLoadLogs,
  onClearLogs,
}: {
  pluginId: string;
  isDevMount?: boolean;
  onLoadLogs: () => Promise<{ watching?: boolean; logs: any[] } | null>;
  onClearLogs?: () => Promise<void>;
}) {
  const [logs, setLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [levelFilter, setLevelFilter] = useState<'all' | 'error' | 'warn' | 'info'>('all');

  const fetchLogs = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await onLoadLogs();
      setLogs(Array.isArray(res?.logs) ? res.logs : []);
    } catch (err: any) {
      setError(err?.message || '读取插件运行日志失败');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    setLevelFilter('all');
    void fetchLogs();
  }, [pluginId]);

  const counts = useMemo(() => {
    let errCount = 0;
    let warnCount = 0;
    let infoCount = 0;
    for (const item of logs) {
      if (item.level === 'error') errCount += 1;
      else if (item.level === 'warn') warnCount += 1;
      else infoCount += 1;
    }
    return { all: logs.length, error: errCount, warn: warnCount, info: infoCount };
  }, [logs]);

  const filtered = useMemo(() => {
    if (levelFilter === 'all') return logs;
    return logs.filter((item) => {
      if (levelFilter === 'error') return item.level === 'error';
      if (levelFilter === 'warn') return item.level === 'warn';
      return item.level !== 'error' && item.level !== 'warn';
    });
  }, [logs, levelFilter]);

  return (
    <Panel className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-edge">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <b className="text-[13.5px] font-semibold text-ink">运行与开发日志</b>
          <span className="text-[11px] font-mono text-muted tabular-nums">{logs.length} 条</span>
          {isDevMount && (
            <span className="inline-flex items-center gap-1 rounded-full border border-positive/35 bg-positive/10 px-2 py-0.5 text-[10.5px] font-medium text-positive">
              自动热重载已开启
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" disabled={loading} onClick={() => void fetchLogs()}>
            {loading ? '刷新中…' : '刷新日志'}
          </Button>
          {onClearLogs && (
            <Button
              size="sm"
              variant="ghost"
              disabled={loading || logs.length === 0}
              onClick={async () => {
                setLoading(true);
                setError('');
                try {
                  await onClearLogs();
                  setLogs([]);
                } catch (err: any) {
                  setError(err?.message || '清空日志失败');
                } finally {
                  setLoading(false);
                }
              }}
            >
              清空
            </Button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              ['all', '全部', counts.all],
              ['error', '错误', counts.error],
              ['warn', '警告', counts.warn],
              ['info', '信息', counts.info],
            ] as const
          ).map(([key, label, count]) => (
            <button
              key={key}
              type="button"
              onClick={() => setLevelFilter(key)}
              className={`h-7 px-2.5 rounded-control text-[11.5px] border transition-colors cursor-pointer tabular-nums ${
                levelFilter === key
                  ? 'border-accent/45 bg-accent/12 text-accent-bright font-medium'
                  : 'border-edge bg-base/40 text-soft hover:text-ink hover:bg-hover/60'
              }`}
            >
              {label} · {count}
            </button>
          ))}
        </div>
        <span className="text-[11px] text-muted">凭据、Cookie 与 Token 已自动脱敏</span>
      </div>

      {error && <div className="mt-2.5 text-[11.5px] text-critical">{error}</div>}

      <div className="mt-3">
        {filtered.length === 0 ? (
          <div className="rounded-control border border-edge bg-base/45 px-3.5 py-6 text-center text-[12px] text-muted">
            {logs.length === 0
              ? '暂无运行日志，触发模型调用、权限自检、钩子执行或热重载后会在此实时记录。'
              : '当前级别筛选下没有匹配的日志条目。'}
          </div>
        ) : (
          <div className="max-h-[440px] overflow-y-auto tabular-nums rounded-control border border-edge bg-base/70 p-2.5 font-mono text-[11px] leading-relaxed space-y-1">
            {filtered.map((entry: any, idx: number) => (
              <div
                key={`${entry.ts ?? 0}-${entry.source ?? 'log'}-${idx}`}
                className="flex items-start gap-2 rounded px-1.5 py-1 hover:bg-hover/60"
              >
                <span
                  className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${logLevelDotClass(entry.level)}`}
                  aria-hidden="true"
                />
                <span className="text-muted shrink-0">{formatLogTime(entry.ts)}</span>
                <span className="text-soft shrink-0 min-w-[52px]">[{logSourceLabel(entry.source)}]</span>
                {entry.method && <span className="text-accent-bright shrink-0">{entry.method}</span>}
                {typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && (
                  <span className="text-muted shrink-0">{Math.round(entry.durationMs)}ms</span>
                )}
                <span
                  className={`min-w-0 flex-1 break-all whitespace-pre-wrap ${
                    entry.level === 'error'
                      ? 'text-critical'
                      : entry.level === 'warn'
                        ? 'text-warning'
                        : 'text-ink/90'
                  }`}
                >
                  {String(entry.message ?? '')}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}
