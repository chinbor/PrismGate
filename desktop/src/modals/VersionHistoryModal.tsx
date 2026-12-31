import { Badge, Button, Notice, Spinner, Tag } from '../components.js';

export type PluginVersionInfo = {
  id: string;
  name: string;
  isOfficial: boolean;
  current: {
    version: string;
    commit?: string;
    isBuiltin: boolean;
    updated: boolean;
    source?: string;
  };
  localVersions: Array<{
    snapshotId?: string;
    version: string;
    commit?: string;
    savedAt?: number;
    isBuiltin?: boolean;
    label: string; // '随包基线' | '本地快照'
  }>;
  remoteVersions: Array<{
    ref: string;
    version?: string;
    commit: string;
    date?: string;
    message?: string;
    spec: string;
    isTag: boolean;
  }>;
  repoUrl?: string;
};

export type VersionHistoryModalProps = {
  info:
    | PluginVersionInfo
    | { loading: true; id: string; name?: string }
    | { error: string; id: string; name?: string }
    | null;
  loading: boolean;
  close: () => void;
  onRetry: (id: string) => void;
  onRollbackLocal: (args: { id: string; snapshotId?: string; toBuiltin?: boolean }) => void;
  onPreviewRemote: (source: string, spec: string) => void;
  onOpenUrl?: (url: string) => void;
};

function formatVersion(raw?: string): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  return s.startsWith('v') || s.startsWith('V') ? s : `v${s}`;
}

function shortCommit(sha?: string): string {
  if (typeof sha !== 'string') return '';
  const trimmed = sha.trim();
  return trimmed ? trimmed.slice(0, 7) : '';
}

function isSameCommit(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const la = a.trim().toLowerCase();
  const lb = b.trim().toLowerCase();
  if (!la || !lb) return false;
  if (la === lb) return true;
  if (la.length >= 7 && lb.length >= 7) {
    return la.startsWith(lb) || lb.startsWith(la);
  }
  return false;
}

function formatSavedTime(ts?: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return '';
  }
}

function formatDate(raw?: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const trimmed = raw.trim();
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) {
    const d = new Date(parsed);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return trimmed.slice(0, 10);
}

export function VersionHistoryModal({
  info,
  loading,
  close,
  onRetry,
  onRollbackLocal,
  onPreviewRemote,
  onOpenUrl,
}: VersionHistoryModalProps) {
  if (!info || 'loading' in info) {
    return (
      <div className="space-y-3" role="status" aria-live="polite">
        <div className="rounded-panel border border-edge bg-base/70 p-3.5 space-y-2">
          <div className="flex items-center gap-2.5 text-sm font-medium text-ink">
            <Spinner size={16} />
            <span>正在读取本地历史快照与远端版本记录…</span>
          </div>
          {info && 'name' in info && info.name && (
            <div className="text-xs text-muted truncate">插件：{info.name}</div>
          )}
        </div>
        <div className="space-y-2 animate-pulse">
          <div className="h-12 rounded-panel border border-edge bg-base/45" />
          <div className="h-12 rounded-panel border border-edge bg-base/45" />
          <div className="h-12 rounded-panel border border-edge bg-base/45" />
        </div>
        <div className="dialog-footer">
          <Button variant="ghost" onClick={close}>
            关闭
          </Button>
        </div>
      </div>
    );
  }

  if ('error' in info) {
    return (
      <div className="space-y-3">
        <Notice>{info.error || '未能读取版本历史记录，请稍后重试。'}</Notice>
        <div className="dialog-footer">
          <Button variant="ghost" onClick={close}>
            关闭
          </Button>
          {info.id && (
            <Button variant="primary" onClick={() => onRetry(info.id)}>
              重试
            </Button>
          )}
        </div>
      </div>
    );
  }

  const current = info.current;
  const localVersions = Array.isArray(info.localVersions) ? info.localVersions : [];
  const remoteVersions = Array.isArray(info.remoteVersions) ? info.remoteVersions : [];
  const currentSha = shortCommit(current?.commit);
  const statusBadge = current?.updated
    ? { value: '已更新', good: true as const, tone: undefined }
    : current?.isBuiltin
      ? { value: '随包版本', good: undefined, tone: 'neutral' as const }
      : { value: '当前版本', good: true as const, tone: undefined };

  return (
    <div className="space-y-3.5">
      {/* 当前版本头 */}
      <div className="rounded-panel border border-edge bg-base/60 px-3.5 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <b className="text-sm font-semibold text-ink truncate">{info.name}</b>
            {current?.version && (
              <span className="font-mono text-xs font-medium text-accent-bright tabular-nums">
                {formatVersion(current.version)}
              </span>
            )}
            {currentSha && (
              <span
                className="font-mono text-[11px] text-muted tabular-nums"
                title={current.commit}
              >
                {currentSha}
              </span>
            )}
          </div>
          {current?.source && (
            <div className="text-[11px] text-muted mt-0.5 truncate" title={current.source}>
              来源：{current.source}
            </div>
          )}
        </div>
        <Badge
          good={statusBadge.good}
          tone={statusBadge.tone}
          value={statusBadge.value}
          className="h-6 justify-center shrink-0"
        />
      </div>

      {/* 顶部提示条 */}
      <div className="rounded-control border border-edge bg-base/45 px-3 py-2 text-xs text-soft leading-relaxed">
        回滚或切换版本将完整保留当前已登录账号、会话与配置数据。
      </div>

      {/* 分区一：本地可即时回滚版本 */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-0.5">
          <h3 className="text-xs font-semibold text-ink tracking-wide">本地可即时回滚版本</h3>
          <span className="text-[11px] font-mono text-muted tabular-nums">
            {localVersions.length} 个
          </span>
        </div>

        {localVersions.length === 0 ? (
          <div className="rounded-panel border border-edge bg-base/40 px-3.5 py-3 text-xs text-muted leading-relaxed">
            暂无本地历史快照；更新插件后会自动保留最近 5 个版本快照供离线回滚。
          </div>
        ) : (
          <div className="rounded-panel border border-edge bg-base/45 divide-y divide-edge/70 overflow-hidden">
            {localVersions.map((item, idx) => {
              const sha = shortCommit(item.commit);
              const savedText = formatSavedTime(item.savedAt);
              const isBaseline = Boolean(item.isBuiltin) || item.label === '随包基线';
              const key = item.snapshotId || (item.isBuiltin ? 'builtin' : `${item.version}-${idx}`);
              return (
                <div
                  key={key}
                  className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-xs font-semibold text-ink tabular-nums">
                        {formatVersion(item.version)}
                      </span>
                      <Tag
                        accent={isBaseline}
                        className="h-5 px-1.5 text-[10.5px] leading-none"
                      >
                        {item.label || (isBaseline ? '随包基线' : '本地快照')}
                      </Tag>
                      {sha && (
                        <span
                          className="font-mono text-[11px] text-muted tabular-nums"
                          title={item.commit}
                        >
                          {sha}
                        </span>
                      )}
                    </div>
                    {savedText && (
                      <div className="text-[11px] text-muted tabular-nums">
                        保存于 {savedText}
                      </div>
                    )}
                  </div>
                  <Button
                    size="sm"
                    disabled={loading}
                    className="min-w-[100px] shrink-0"
                    onClick={() =>
                      onRollbackLocal({
                        id: info.id,
                        ...(item.snapshotId ? { snapshotId: item.snapshotId } : {}),
                        ...(item.isBuiltin ? { toBuiltin: true } : {}),
                      })
                    }
                  >
                    回滚到此版本
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 分区二：远端历史版本（GitHub） */}
      {(remoteVersions.length > 0 || Boolean(info.repoUrl)) && (
        <section className="space-y-2">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <h3 className="text-xs font-semibold text-ink tracking-wide">
              远端历史版本（GitHub）
            </h3>
            {remoteVersions.length > 0 && (
              <span className="text-[11px] font-mono text-muted tabular-nums">
                {remoteVersions.length} 条
              </span>
            )}
          </div>

          {remoteVersions.length === 0 ? (
            <div className="rounded-panel border border-edge bg-base/40 px-3.5 py-3 text-xs text-muted leading-relaxed">
              暂未获取到远端历史版本（可能处于离线状态或仓库尚未创建记录）。
            </div>
          ) : (
            <div className="rounded-panel border border-edge bg-base/45 divide-y divide-edge/70 max-h-[260px] overflow-y-auto">
              {remoteVersions.map((item) => {
                const sha = shortCommit(item.commit);
                const label = item.version
                  ? formatVersion(item.version)
                  : item.isTag
                    ? item.ref
                    : sha || item.ref;
                const showShaBadge = Boolean(sha && label !== sha);
                const dateText = formatDate(item.date);
                const isCurrent = isSameCommit(current?.commit, item.commit);
                return (
                  <div
                    key={`${item.spec}-${item.commit}`}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-xs font-semibold text-ink shrink-0 tabular-nums">
                          {label}
                        </span>
                        {showShaBadge && (
                          <span
                            className="font-mono text-[11px] text-muted shrink-0 tabular-nums"
                            title={item.commit}
                          >
                            {sha}
                          </span>
                        )}
                        {item.isTag && (
                          <Tag className="h-4 px-1 text-[10px] leading-none">Tag</Tag>
                        )}
                        {dateText && (
                          <span className="text-[11px] text-muted font-mono shrink-0 ml-auto tabular-nums">
                            {dateText}
                          </span>
                        )}
                      </div>
                      {item.message && (
                        <div
                          className="text-xs text-soft truncate"
                          title={item.message}
                        >
                          {item.message}
                        </div>
                      )}
                    </div>
                    <Button
                      size="sm"
                      disabled={loading || isCurrent}
                      variant={isCurrent ? 'ghost' : 'default'}
                      className="min-w-[84px] shrink-0"
                      onClick={() => onPreviewRemote('git', item.spec)}
                    >
                      {isCurrent ? '当前' : '切换此版本'}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 底部操作栏 */}
      <div className="dialog-footer">
        {info.repoUrl && onOpenUrl && (
          <Button variant="ghost" onClick={() => onOpenUrl(info.repoUrl!)}>
            查看仓库 ↗
          </Button>
        )}
        <span className="fill" />
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
      </div>
    </div>
  );
}
