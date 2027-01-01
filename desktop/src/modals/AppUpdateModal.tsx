import { Badge, Button, Modal, Notice, Spinner } from '../components.js';
import { MarkdownView } from '../pages/MarkdownView.js';

export type AppUpdateInfo = {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName?: string;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string;
  assetName: string;
  assetSize: number;
  canAutoApply: boolean;
  checksumAvailable?: boolean;
  verified?: boolean;
  status:
    | 'idle'
    | 'checking'
    | 'available'
    | 'up-to-date'
    | 'downloading'
    | 'verifying'
    | 'ready'
    | 'applying'
    | 'error';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  downloadPath: string;
  error: string;
  lastApplyError?: string;
  lastApplyLogPath?: string;
};

export type AppUpdateModalProps = {
  open: boolean;
  update: AppUpdateInfo | null;
  checking?: boolean;
  onClose: () => void;
  onCheck: () => void;
  onDownload: () => void;
  onApply: () => void;
  onOpenUrl: (url: string) => void;
  onCopy?: (text: string, label?: string) => void;
};

export function formatAppVersion(raw?: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^v+(?=\d)/i, '');
  return cleaned ? `v${cleaned}` : '';
}

function formatBytes(value: number): string {
  const n = Number.isFinite(value) && value > 0 ? value : 0;
  if (n === 0) return '未知大小';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let size = n / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size >= 10 ? size.toFixed(1) : size.toFixed(2)} ${units[unit]}`;
}

function formatPublishedAt(raw: string): string {
  if (!raw) return '—';
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusBadge(update: AppUpdateInfo): { tone: 'success' | 'warn' | 'danger' | 'neutral'; label: string } {
  switch (update.status) {
    case 'downloading':
      return { tone: 'warn', label: `下载中 ${update.percent}%` };
    case 'verifying':
      return { tone: 'warn', label: 'SHA-256 校验中' };
    case 'ready':
      return update.verified
        ? { tone: 'success', label: '校验通过 · 就绪' }
        : { tone: 'warn', label: '已下载 · 未校验' };
    case 'applying':
      return { tone: 'warn', label: '正在应用更新' };
    case 'error':
      return { tone: 'danger', label: '更新失败' };
    case 'up-to-date':
      return { tone: 'success', label: '已是最新版本' };
    case 'checking':
      return { tone: 'neutral', label: '检查中' };
    default:
      return update.hasUpdate
        ? { tone: 'warn', label: '发现新版本' }
        : { tone: 'neutral', label: '待检查' };
  }
}

export function AppUpdateModal({
  open,
  update,
  checking,
  onClose,
  onCheck,
  onDownload,
  onApply,
  onOpenUrl,
  onCopy,
}: AppUpdateModalProps) {
  if (!open || !update) return null;

  const badge = statusBadge(update);
  const isBusy =
    update.status === 'downloading' ||
    update.status === 'verifying' ||
    update.status === 'applying' ||
    Boolean(checking);
  const showProgress =
    update.status === 'downloading' ||
    update.status === 'verifying' ||
    update.status === 'ready' ||
    update.status === 'applying';
  const totalBytes = update.totalBytes || update.assetSize || 0;
  const percent = Math.max(0, Math.min(100, Number(update.percent) || 0));
  const currentVersionLabel = formatAppVersion(update.currentVersion) || '—';
  const latestVersionLabel = formatAppVersion(update.latestVersion);
  const canDownload = Boolean(update.hasUpdate && update.assetName && update.checksumAvailable !== false);

  return (
    <Modal
      title={update.hasUpdate && latestVersionLabel ? `发现新版本 ${latestVersionLabel}` : '应用版本与更新'}
      close={() => {
        if (update.status !== 'applying') onClose();
      }}
      size="lg"
    >
      <div className="min-w-0 space-y-3.5">
        <div className="rounded-control border border-edge bg-base/60 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
              <span className="font-mono text-soft">{currentVersionLabel}</span>
              {latestVersionLabel && (
                <>
                  <span className="text-muted">→</span>
                  <span className="font-mono text-accent-bright">{latestVersionLabel}</span>
                </>
              )}
            </div>
            <Badge tone={badge.tone} value={badge.label} />
          </div>
          <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
            <div className="rounded-control border border-edge bg-raised/50 px-2.5 py-1.5">
              <small className="block text-[11px] text-muted">发布时间</small>
              <span className="text-ink">{formatPublishedAt(update.publishedAt)}</span>
            </div>
            <div className="rounded-control border border-edge bg-raised/50 px-2.5 py-1.5">
              <small className="block text-[11px] text-muted">安装包体积</small>
              <span className="font-mono text-ink">{formatBytes(update.assetSize)}</span>
            </div>
            <div className="rounded-control border border-edge bg-raised/50 px-2.5 py-1.5">
              <small className="block text-[11px] text-muted">更新模式</small>
              <span className="text-ink">{update.canAutoApply ? '便携版一键替换' : '源码开发模式'}</span>
            </div>
          </div>
          {update.assetName && (
            <div className="mt-2 text-[11px] text-muted font-mono truncate" title={update.assetName}>
              资产：{update.assetName}
            </div>
          )}
        </div>

        <div>
          <div className="text-xs font-medium text-ink mb-1.5">
            更新说明{update.releaseName ? ` · ${update.releaseName}` : ''}
          </div>
          <div className="max-h-64 overflow-y-auto rounded-control border border-edge bg-base/60 p-3.5">
            <MarkdownView
              content={update.releaseNotes || '本次发布暂无详细更新说明，可前往 GitHub Release 查看完整提交记录。'}
              onOpenUrl={onOpenUrl}
              onCopy={onCopy}
            />
          </div>
        </div>

        {showProgress && (
          <div className="rounded-control border border-edge bg-base/60 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 text-ink font-medium">
                {(update.status === 'downloading' ||
                  update.status === 'verifying' ||
                  update.status === 'applying') && <Spinner size={12} />}
                {update.status === 'downloading'
                  ? '正在从 GitHub Release 下载安装包…'
                  : update.status === 'verifying'
                    ? '正在比对 SHA-256 校验值…'
                    : update.status === 'applying'
                      ? '正在退出当前应用并替换程序文件…'
                      : update.verified
                        ? 'SHA-256 校验通过，安装包已就绪'
                        : '安装包已下载，但尚未通过 SHA-256 校验'}
              </span>
              <span className="font-mono text-soft">
                {percent}%
                {totalBytes > 0 ? ` · ${formatBytes(update.downloadedBytes)} / ${formatBytes(totalBytes)}` : ''}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full border border-edge bg-raised">
              <div
                className={
                  'h-full transition-all duration-200 ' +
                  (update.status === 'ready' ? 'bg-positive' : 'bg-accent')
                }
                style={{ width: `${percent}%` }}
              />
            </div>
          </div>
        )}

        {update.status === 'ready' && (
          <div className="rounded-control border border-edge bg-raised/50 p-3 text-xs text-soft space-y-1.5">
            {update.canAutoApply ? (
              <p className="m-0 leading-relaxed">
                点击「立即重启并更新」后，将自动退出当前进程并原子替换程序目录，随后重新拉起新版 PrismGate。
                你的用户数据目录（<code className="font-mono">userData</code>、<code className="font-mono">web-profiles</code>、
                <code className="font-mono">installed-plugins</code>、<code className="font-mono">gate.sqlite</code>、
                <code className="font-mono">tasks.db</code>）不会被修改。
              </p>
            ) : (
              <>
                <p className="m-0 leading-relaxed text-ink">
                  当前为源码开发模式，安装包已下载并完成 SHA-256 校验。你可以打开下载目录手动查阅，或直接执行{' '}
                  <code className="font-mono">git pull &amp;&amp; npm run build</code> 更新。
                </p>
                {update.downloadPath && (
                  <div className="flex items-center justify-between gap-2 rounded-control border border-edge bg-base/80 px-2.5 py-1.5">
                    <code className="text-[11px] font-mono text-ink truncate" title={update.downloadPath}>
                      {update.downloadPath}
                    </code>
                    {onCopy && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onCopy(update.downloadPath, '更新包路径已复制')}
                      >
                        复制路径
                      </Button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {update.hasUpdate && !update.assetName && update.status !== 'error' && (
          <Notice>
            当前 Release 未附带 Windows 桌面安装包，请点击「在 GitHub 查看」手动下载或等待新版本资产发布。
          </Notice>
        )}

        {update.hasUpdate && update.assetName && update.checksumAvailable === false && update.status !== 'error' && (
          <Notice>
            当前 Release 缺少 SHA256SUMS.txt，已禁止自动下载和应用。请前往 GitHub Release 核对后再手动更新。
          </Notice>
        )}

        {update.error && <Notice>{update.error}</Notice>}

        {update.lastApplyError && (
          <Notice>
            上次更新失败：{update.lastApplyError}
            {update.lastApplyLogPath ? ` 日志：${update.lastApplyLogPath}` : ''}
          </Notice>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-edge">
          <div>
            {update.releaseUrl && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => onOpenUrl(update.releaseUrl)}
              >
                在 GitHub 查看 ↗
              </Button>
            )}
          </div>
          <div className="r flex-wrap justify-end gap-2">
            <Button
              size="sm"
              disabled={update.status === 'applying'}
              onClick={onClose}
            >
              取消
            </Button>
            {update.status === 'ready' && update.verified ? (
              <Button size="sm" variant="primary" onClick={onApply}>
                {update.canAutoApply ? '立即重启并更新' : '打开更新包目录'}
              </Button>
            ) : update.status === 'downloading' || update.status === 'verifying' || update.status === 'applying' ? (
              <Button size="sm" variant="primary" loading disabled>
                {update.status === 'downloading'
                  ? `下载中 ${percent}%`
                  : update.status === 'verifying'
                    ? '校验中…'
                    : '正在重启…'}
              </Button>
            ) : canDownload ? (
              <Button size="sm" variant="primary" disabled={isBusy} onClick={onDownload}>
                {update.status === 'error' ? '重试下载' : '下载并更新'}
              </Button>
            ) : (
              <Button size="sm" variant="primary" loading={Boolean(checking)} disabled={isBusy} onClick={onCheck}>
                重新检查
              </Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  );
}
