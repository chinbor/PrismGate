import type { ReactNode } from 'react';
import { Badge, Button, Field, Notice } from '../components.js';
import { MediaPreview, type FetchMediaPreview } from '../pages/MediaPreview.js';

export type MediaResultListProps = {
  data: any;
  alt: string;
  fetchMediaPreview?: FetchMediaPreview;
  onOpenUrl?: (url: string) => void;
  mediaPreview?: (url: string, kind: 'image' | 'video' | 'audio', alt?: string) => ReactNode;
  copyText: (text: string, msg: string) => void;
};

export function MediaResultList({
  data,
  alt,
  fetchMediaPreview,
  onOpenUrl,
  mediaPreview,
  copyText,
}: MediaResultListProps) {
  return (
    <>
      {data.text && (
        <section className="my-2">
          <div className="flex items-center justify-between gap-2">
            <strong className="text-sm">生成内容</strong>
            <Button size="sm" variant="ghost" onClick={() => copyText(data.text, '文本已复制')}>
              复制文本
            </Button>
          </div>
          <pre className="log-box my-2">{data.text}</pre>
        </section>
      )}
      {(['image', 'video', 'audio'] as const).map((kind) =>
        data[kind + 's']?.map((url: string, i: number) => (
          <div key={kind + i} className="min-w-0">
            {!fetchMediaPreview && mediaPreview && !url.startsWith('data:') ? (
              <div className="flex flex-wrap gap-1 [&>button]:max-w-full [&>button]:truncate">
                {mediaPreview(url, kind, '生成结果')}
                <Button size="sm" variant="ghost" onClick={() => copyText(url, '链接已复制')}>
                  复制链接
                </Button>
              </div>
            ) : (
              <MediaPreview
                url={url}
                kind={kind}
                alt={alt}
                taskId={data.id}
                onOpenUrl={onOpenUrl}
                onCopy={copyText}
                fetchMediaPreview={fetchMediaPreview}
              />
            )}
          </div>
        )),
      )}
    </>
  );
}

export type ModelTestModalProps = {
  target: any;
  info: any;
  testPrompt: string;
  setTestPrompt: (v: string) => void;
  testResult: any;
  loading: boolean;
  fetchMediaPreview?: FetchMediaPreview;
  onOpenUrl?: (url: string) => void;
  mediaPreview?: (url: string, kind: 'image' | 'video' | 'audio', alt?: string) => ReactNode;
  copyText: (text: string, msg: string) => void;
  runTestModel: () => void;
  close: () => void;
};

export function ModelTestModal({
  target,
  info,
  testPrompt,
  setTestPrompt,
  testResult,
  loading,
  fetchMediaPreview,
  onOpenUrl,
  mediaPreview,
  copyText,
  runTestModel,
  close,
}: ModelTestModalProps) {
  return (
    <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
      <div className="code-bar">
        <code className="fill">
          {target.id}/{info.model}
        </code>
      </div>
      <Field
        label="测试提示词"
        value={testPrompt}
        onChange={(e) => setTestPrompt(e.target.value)}
        placeholder="输入提示词进行一次在线测试"
      />
      {testResult && (
        <div className="mt-2">
          <div className="r split mb-2">
            <Badge
              good={Boolean(testResult.ok)}
              value={testResult.pending ? '已提交' : testResult.ok ? '测试成功' : '测试失败'}
            />
            {typeof testResult.elapsed_ms === 'number' && <small>{testResult.elapsed_ms} ms</small>}
          </div>
          {testResult.error && <Notice>{testResult.error}</Notice>}
          <MediaResultList
            data={testResult}
            alt="生成结果"
            fetchMediaPreview={fetchMediaPreview}
            onOpenUrl={onOpenUrl}
            mediaPreview={mediaPreview}
            copyText={copyText}
          />
        </div>
      )}
      <div className="dialog-footer">
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
        <Button variant="primary" disabled={!testPrompt.trim() || loading} onClick={runTestModel}>
          {loading ? '运行中…' : '开始试运行'}
        </Button>
      </div>
    </div>
  );
}
