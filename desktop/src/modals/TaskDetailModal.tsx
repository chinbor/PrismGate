import type { ReactNode } from 'react';
import { Badge, Button, Notice } from '../components.js';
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

export function TaskDetailModal({
  info,
  tr,
  fetchMediaPreview,
  onOpenUrl,
  mediaPreview,
  copyText,
  close,
}: TaskDetailModalProps) {
  return (
    <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
      <div className="kv-grid">
        <div className="kv-item">
          <small>模型</small>
          <span className="text-xs font-mono text-ink">{info.model || tr(info.kind)}</span>
        </div>
        <div className="kv-item">
          <small>状态</small>
          <div className="mt-0.5">
            <Badge good={info.status === 'succeeded'} value={tr(info.status)} />
          </div>
        </div>
      </div>
      <small>任务 ID</small>
      <div className="code-bar">
        <code className="fill">{info.id}</code>
        <Button size="sm" variant="ghost" onClick={() => copyText(info.id, '任务 ID 已复制')}>
          复制
        </Button>
      </div>
      {info.prompt && (
        <>
          <small>提示词</small>
          <pre className="log-box my-2">{info.prompt}</pre>
        </>
      )}
      {info.error && <Notice>{info.error}</Notice>}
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
      {!info.text && !info.images?.length && !info.videos?.length && !info.audios?.length && !info.error && (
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
