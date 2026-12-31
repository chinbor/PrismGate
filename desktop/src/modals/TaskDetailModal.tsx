import type { ReactNode } from 'react';
import { Badge, Button, Notice, type BadgeTone } from '../components.js';
import type { FetchMediaPreview } from '../pages/MediaPreview.js';
import { MediaResultList } from './ModelTestModal.js';

export type TaskDetailModalProps = {
  info: any;
  tr: (value: string) => string;
  fetchMediaPreview?: FetchMediaPreview;
  onOpenUrl?: (url: string) => void;
  mediaPreview?: (url: string, kind: 'image' | 'video' | 'audio', alt?: string) => ReactNode;
  copyText: (text: string, msg: string) => void;
  close: () => void;
};

function resolveStatusTone(status?: string): BadgeTone {
  const s = String(status || '').toLowerCase();
  if (s === 'succeeded' || s === 'completed' || s === 'ok') return 'success';
  if (s === 'failed' || s === 'error' || s === 'err' || s === 'timeout') return 'danger';
  if (s === 'cancelled' || s === 'canceled') return 'neutral';
  return 'warn';
}

function formatErrorValue(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const code = typeof obj.code === 'string' && obj.code.trim() ? `[${obj.code.trim()}] ` : '';
    const msg =
      (typeof obj.message === 'string' && obj.message.trim()) ||
      (typeof obj.error === 'string' && obj.error.trim()) ||
      (typeof obj.reason === 'string' && obj.reason.trim()) ||
      (typeof obj.detail === 'string' && obj.detail.trim()) ||
      '';
    if (msg) return `${code}${msg}`;
    try {
      const serialized = JSON.stringify(value);
      return serialized === '{}' ? '' : serialized.slice(0, 600);
    } catch {
      return '';
    }
  }
  return String(value).trim();
}

function resolveTaskDiagnostic(info: any): { kind: 'error' | 'cancelled' | 'unknown' | null; text: string } {
  const status = String(info?.status || '').toLowerCase();
  const rawError =
    formatErrorValue(info?.error) ||
    formatErrorValue(info?.failure) ||
    formatErrorValue(info?.errorMessage) ||
    formatErrorValue(info?.error_message) ||
    formatErrorValue(info?.failureReason);

  if (status === 'failed' || status === 'error' || status === 'err' || status === 'timeout') {
    return {
      kind: 'error',
      text: rawError || '任务执行失败，未记录具体错误原因。可结合任务 ID 前往设置页「诊断与日志」排查。',
    };
  }
  if (status === 'unknown' || info?.uncertain) {
    return {
      kind: 'unknown',
      text: rawError || '任务结果待确认，请勿重复提交；可稍后查询进度或查看服务日志核实。',
    };
  }
  if (status === 'cancelled' || status === 'canceled') {
    return {
      kind: 'cancelled',
      text: rawError || '任务已取消，上游服务可能仍在执行或已中断。',
    };
  }
  if (rawError) {
    return { kind: 'error', text: rawError };
  }
  return { kind: null, text: '' };
}

export function TaskDetailModal({
  info,
  tr,
  fetchMediaPreview,
  onOpenUrl,
  mediaPreview,
  copyText,
  close,
}: TaskDetailModalProps) {
  const statusTone = resolveStatusTone(info?.status);
  const diagnostic = resolveTaskDiagnostic(info);
  const hasMedia = Boolean(info?.text || info?.images?.length || info?.videos?.length || info?.audios?.length);

  return (
    <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
      <div className="kv-grid">
        <div className="kv-item min-w-0">
          <small>模型</small>
          <span className="block text-xs font-mono text-ink break-all">{info.model || tr(info.kind)}</span>
        </div>
        <div className="kv-item min-w-0">
          <small>状态</small>
          <div className="mt-0.5">
            <Badge tone={statusTone} value={tr(info.status)} />
          </div>
        </div>
      </div>
      <small>任务 ID</small>
      <div className="code-bar min-w-0">
        <code className="fill">{info.id}</code>
        <Button size="sm" variant="ghost" className="shrink-0" onClick={() => copyText(info.id, '任务 ID 已复制')}>
          复制
        </Button>
      </div>
      {info.prompt && (
        <>
          <small>提示词</small>
          <pre className="log-box my-2">{info.prompt}</pre>
        </>
      )}
      {diagnostic.kind === 'error' && (
        <Notice>
          <span className="font-medium">失败原因：</span>
          {diagnostic.text}
        </Notice>
      )}
      {diagnostic.kind === 'unknown' && (
        <Notice>
          <span className="font-medium">状态说明：</span>
          {diagnostic.text}
        </Notice>
      )}
      {diagnostic.kind === 'cancelled' && (
        <div className="my-3 rounded-control border border-edge bg-base/60 px-3.5 py-2.5 text-xs leading-6 text-soft wrap-anywhere">
          <span className="font-medium text-ink">状态说明：</span>
          {diagnostic.text}
        </div>
      )}
      <MediaResultList
        data={info}
        alt="任务图片"
        fetchMediaPreview={fetchMediaPreview}
        onOpenUrl={onOpenUrl}
        mediaPreview={mediaPreview}
        copyText={copyText}
      />
      {info.missing > 0 && (
        <Notice>有 {info.missing} 项媒体未预览，可能为外部链接、文件缺失或超过本地预览限制。</Notice>
      )}
      {!hasMedia && !diagnostic.kind && !(info.missing > 0) && (
        <p className="muted text-xs mt-2">暂无可预览的媒体作品。</p>
      )}
      <div className="dialog-footer">
        <Button variant="primary" onClick={close}>
          完成
        </Button>
      </div>
    </div>
  );
}
