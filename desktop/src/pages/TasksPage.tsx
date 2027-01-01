import { classify, modalityAliases, statusAliases } from '../../../packages/gateway/src/task-filters.js';
import React, { useEffect, useLayoutEffect, useRef, useMemo, useState } from 'react';
import { Badge, Button, EmptyState, Icon, Pagination, SearchBox, Select, Spinner, Tag, Toolbar } from '../components.js';

export function useTasksPageState() {
  const [view, setView] = useState<'list' | 'gallery'>('list');
  const [modality, setModality] = useState<keyof typeof modalities>('all');
  const [status, setStatus] = useState<Status>('all');
  const [pageSize, setPageSize] = useState(20);
  return { pageSize, setPageSize, view, setView, modality, setModality, status, setStatus };
}

export type TasksPageProps = {
  viewState: ReturnType<typeof useTasksPageState>;
  q: string;
  archive: boolean;
  hasArchive: boolean;
  offset: number;
  total: number;
  loading: boolean;
  jobs: React.ReactNode[];
  onQuery: (value: string) => void;
  onToggleArchive: () => void;
  onAttachArchive: () => void;
  onDetachArchive: () => void;
  onPageChange: (next: number) => void;
  rawRows: any[];
  onSelectTask?: (row: any) => void;
  fetchMediaPreview?: (args: { url: string }) => Promise<any>;
  tr?: (v: string) => string;
};

const modalities = {
  all: '全部模态',
  chat: '对话',
  image: '图像',
  video: '视频',
  audio: '音频',
} as const;
const statuses = {
  all: '全部状态',
  active: '进行中',
  done: '已完成',
  failed: '失败',
} as const;
const modalityOptions = (Object.keys(modalities) as Array<keyof typeof modalities>).map((value) => ({
  value,
  label: modalities[value],
}));
const statusOptions = (Object.keys(statuses) as Array<keyof typeof statuses>).map((value) => ({
  value,
  label: statuses[value],
}));
type Modality = Exclude<keyof typeof modalities, 'all'>;
type Status = keyof typeof statuses;
type Media = { url: string; kind?: Exclude<Modality, 'chat'> };

async function taskData(action: string, args: object) {
  const result = await window.gate?.call(action, args);
  if (result?.error) throw Error(result.error);
  return result?.data;
}

function modalityOf(value: unknown): Modality | undefined {
  return classify(
    modalityAliases,
    String(value ?? '')
      .toLowerCase()
      .split('/')[0],
  );
}
function statusOf(value: unknown) {
  return classify(statusAliases, String(value ?? '').toLowerCase());
}

function mediaKindFromUrl(url: string): Media['kind'] {
  if (url.startsWith('data:')) {
    const kind = modalityOf(url.slice(5, url.indexOf('/')));
    return kind === 'chat' ? undefined : kind;
  }
  const extension = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase() ?? '';
  if (/^(png|jpe?g|gif|webp|avif|bmp)$/.test(extension)) return 'image';
  if (/^(mp4|webm|mov|m4v|mkv)$/.test(extension)) return 'video';
  if (/^(mp3|wav|ogg|opus|aac|m4a|flac)$/.test(extension)) return 'audio';
  return undefined;
}

function firstMedia(row: any): Media | undefined {
  for (const source of [row, row.result, row.output]) {
    if (!source || typeof source !== 'object') continue;
    const fields = [
      [source.images, 'image'],
      [source.imageUrl, 'image'],
      [source.videos, 'video'],
      [source.videoUrl, 'video'],
      [source.audios, 'audio'],
      [source.audioUrl, 'audio'],
      [source.mediaUrl ?? source.media_url],
      [source.result_url ?? source.resultUrl],
      [source.assets],
    ] as const;
    for (const [value, explicitKind] of fields) {
      for (const item of Array.isArray(value) ? value : [value]) {
        const url = typeof item === 'string' ? item : (item?.url ?? item?.mediaUrl ?? item?.src ?? item?.dataUrl);
        if (typeof url !== 'string' || !url.trim()) continue;
        const kind =
          explicitKind ??
          modalityOf(item?.kind ?? item?.mime ?? item?.type ?? source.mediaKind) ??
          mediaKindFromUrl(url) ??
          modalityOf(row.kind ?? row.modality);
        return { url, kind: kind === 'chat' ? undefined : kind };
      }
    }
  }
  return undefined;
}

function durationOf(row: any) {
  const milliseconds = row.duration_ms ?? row.elapsed_ms ?? row.durationMs;
  const completed = statusOf(row.status);
  const updated = row.updated ?? row.updated_at;
  const created = row.created ?? row.created_at;
  const hasDuration =
    (completed === 'done' || completed === 'failed') && typeof updated === 'number' && typeof created === 'number';
  const seconds =
    row.duration_sec ??
    row.elapsed_sec ??
    row.durationSec ??
    (typeof milliseconds === 'number' ? milliseconds / 1000 : hasDuration ? updated - created : undefined);
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? `${seconds.toLocaleString('zh-CN', { maximumFractionDigits: 2 })} 秒`
    : '—';
}

function ViewSwitch({ value, onChange }: { value: 'list' | 'gallery'; onChange: (next: 'list' | 'gallery') => void }) {
  return (
    <div className="theme-switch h-9 shrink-0" role="group" aria-label="视图切换">
      <button
        type="button"
        aria-pressed={value === 'list'}
        title="列表视图"
        onClick={() => onChange('list')}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>列表</span>
      </button>
      <button
        type="button"
        aria-pressed={value === 'gallery'}
        title="作品画廊"
        onClick={() => onChange('gallery')}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
          <rect x="3" y="3" width="7" height="7" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="14" y="3" width="7" height="7" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="3" y="14" width="7" height="7" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <rect x="14" y="14" width="7" height="7" rx="1.2" fill="none" stroke="currentColor" strokeWidth="1.8" />
        </svg>
        <span>画廊</span>
      </button>
    </div>
  );
}

function CardPlaceholder({
  state,
  kind,
  error,
}: {
  state?: ReturnType<typeof statusOf>;
  kind?: Modality;
  error?: string;
}) {
  if (state === 'active') {
    return (
      <div className="relative flex aspect-video w-full flex-col items-center justify-center gap-2 bg-base px-4 text-center text-soft">
        <Spinner size={20} className="text-accent-bright" />
        <span className="text-xs font-medium">正在生成…</span>
      </div>
    );
  }
  if (state === 'failed') {
    return (
      <div className="relative flex aspect-video w-full flex-col items-center justify-center gap-1.5 bg-critical/[0.06] px-4 text-center text-critical">
        <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
          <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
          <path d="M12 8v5M12 16.5h.01" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
        <span className="text-xs font-medium">生成失败</span>
        {error && (
          <span className="line-clamp-2 max-w-full text-[11px] leading-4 text-soft" title={error}>
            {error}
          </span>
        )}
      </div>
    );
  }
  return (
    <div className="relative flex aspect-video w-full flex-col items-center justify-center gap-1.5 bg-base px-4 text-center text-muted">
      <span className="inline-flex items-center gap-2 text-xs">
        <Icon i={2} size={20} />
        {kind === 'chat' ? '对话文本' : kind ? modalities[kind] : '任务结果'}
      </span>
    </div>
  );
}

type PreviewLoader = NonNullable<TasksPageProps['fetchMediaPreview']>;
const inlineImage = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,/i;
const localStream = /^http:\/\/127\.0\.0\.1:\d+\/media\/[a-f0-9]{64}$/;

function Thumbnail({ media, taskId, load }: { media: Media; taskId?: string; load?: PreviewLoader }) {
  const { url, kind } = media;
  const inline = kind === 'image' && inlineImage.test(url);
  const [src, setSrc] = useState(inline ? url : '');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (inline || kind !== 'image' || !load) return;
    let active = true;
    const args = { url, kind, taskId };
    void load(args)
      .then((result) => {
        if (!active || !result) return;
        if (inlineImage.test(result.dataUrl)) setSrc(result.dataUrl);
        else if (result.local && localStream.test(result.streamUrl)) setSrc(result.streamUrl);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [inline, kind, load, taskId, url]);

  return (
    <div className="relative grid aspect-video w-full place-items-center overflow-hidden bg-base text-muted">
      {src && !failed ? (
        <img
          src={src}
          loading="lazy"
          alt=""
          onError={() => setFailed(true)}
          className="absolute size-full object-cover"
        />
      ) : (
        <span className="inline-flex items-center gap-2 text-xs">
          <Icon i={2} size={22} />
          {kind ? modalities[kind] : '媒体作品'}
        </span>
      )}
    </div>
  );
}

const loadThumbnail: PreviewLoader = (args) => taskData('fetchMediaPreview', args);

export function TasksPage({
  viewState,
  q,
  archive,
  hasArchive,
  offset,
  total,
  loading,
  jobs,
  onQuery,
  onToggleArchive,
  onAttachArchive,
  onDetachArchive,
  onPageChange,
  rawRows,
  onSelectTask,
  fetchMediaPreview,
  tr,
}: TasksPageProps) {
  const { view, setView, modality, setModality, status, setStatus } = viewState;
  const { pageSize, setPageSize } = viewState;
  const viewport = useRef<HTMLDivElement>(null);
  const [gallery, setGallery] = useState<{
    key: string;
    details: Map<string, Media>;
    pending: boolean;
  }>();
  const pageKey = JSON.stringify([archive, offset, q, modality, status, pageSize]);
  const rows = rawRows;
  const entries = useMemo(
    () =>
      (rows ?? []).filter(Boolean).map((row) => ({
        row,
        media: firstMedia(row),
      })),
    [rows],
  );
  const detailIds = JSON.stringify(
    entries.filter(({ row, media }) => !media && row.id && statusOf(row.status) === 'done').map(({ row }) => row.id),
  );
  const detailKey = JSON.stringify([pageKey, detailIds]);

  useEffect(() => {
    if (view !== 'gallery' || detailIds === '[]') return;
    let active = true;
    const ids: string[] = JSON.parse(detailIds);
    void (async () => {
      const details = new Map<string, Media>();
      // Limit concurrent reads of persisted media to keep the workbench responsive.
      for (let offset = 0; active && offset < ids.length; offset += 4) {
        const batch = await Promise.allSettled(
          ids.slice(offset, offset + 4).map(
            async (id) =>
              [
                id,
                await taskData(archive ? 'archiveDetail' : 'taskDetail', {
                  id,
                }),
              ] as const,
          ),
        );
        for (const result of batch) {
          if (result.status === 'fulfilled' && result.value[1]) {
            const [id, detail] = result.value;
            const media = firstMedia(detail);
            if (media) details.set(id, media);
          }
        }
        if (active)
          setGallery({
            key: detailKey,
            details: new Map(details),
            pending: offset + 4 < ids.length,
          });
      }
    })();
    return () => {
      active = false;
    };
  }, [archive, detailIds, detailKey, view]);

  const details = gallery?.key === detailKey ? gallery.details : undefined;
  const visible = entries.map(({ row, media }) => {
    const output = media ?? details?.get(row.id);
    return {
      row,
      media: output,
      kind: modalityOf(row.kind ?? row.modality) ?? output?.kind,
    };
  });
  const taskStatusLabel = (row: any) => {
    const state = statusOf(row.status);
    return tr?.(row.status) ?? (state ? statuses[state] : row.status || '未知');
  };

  const waitingForDetails = detailIds !== '[]' && (!details || gallery?.pending);

  const scrollKey = pageKey + view;
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = 0;
  }, [scrollKey]);
  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div className="shrink-0 border-b border-edge">
        <Toolbar className="pt-3.5 pb-3">
          <SearchBox
            className="w-full sm:w-64 md:w-72 min-w-0 max-w-full"
            value={q}
            placeholder={archive ? '搜索旧版模型、任务 ID 或原始状态' : '搜索模型、状态或任务 ID'}
            onChange={onQuery}
          />
          <Select
            compact
            aria-label="按模态筛选"
            value={modality}
            options={modalityOptions}
            className="min-w-[112px]"
            onChange={(e) => {
              setModality(e.target.value as keyof typeof modalities);
              onPageChange(1);
            }}
          />
          <Select
            compact
            aria-label="按状态筛选"
            value={status}
            options={statusOptions}
            className="min-w-[112px]"
            onChange={(e) => {
              setStatus(e.target.value as Status);
              onPageChange(1);
            }}
          />
          <span className="hidden sm:block fill" />
          <div className="r flex-wrap gap-2 shrink-0">
            <ViewSwitch value={view} onChange={setView} />
            {hasArchive && (
              <Button size="sm" onClick={onToggleArchive}>
                {archive ? '返回当前任务' : '旧版作品库'}
              </Button>
            )}
            {archive ? (
              <Button size="sm" variant="ghost" onClick={onDetachArchive}>
                断开旧库
              </Button>
            ) : (
              <Button size="sm" disabled={loading} onClick={onAttachArchive}>
                {hasArchive ? '更换旧库' : '只读打开旧库'}
              </Button>
            )}
          </div>
        </Toolbar>
      </div>
      <div
        ref={viewport}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain pt-3"
      >
        {view === 'list' ? (
          <div className="pad min-w-0">
            <div className="card-list shadow-sm min-w-0 [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
              {jobs.length ? (
                jobs
              ) : (
                <EmptyState
                  compact
                  loading={loading}
                  title={loading ? '正在加载任务…' : '暂无匹配的任务'}
                  description={loading ? undefined : '可以调整上方搜索词或筛选条件，或前往演练场发起新任务。'}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="pad min-w-0">
            {visible.length ? (
              <div className="grid grid-cols-1 gap-3.5 lg:gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                {visible.map(({ row, media, kind }) => {
                  const state = statusOf(row.status);
                  const model = row.model || row.id;
                  const open = onSelectTask && (() => onSelectTask(row));
                  const errorText = typeof row.error === 'string' ? row.error.trim() : '';
                  return (
                    <button
                      key={row.id}
                      type="button"
                      disabled={!open}
                      onClick={open}
                      className="min-w-0 overflow-hidden rounded-panel border border-edge bg-surface text-left transition-colors duration-150 enabled:hover:border-accent/50"
                    >
                      {media ? (
                        <Thumbnail
                          key={media.url}
                          media={media}
                          taskId={row.id}
                          load={fetchMediaPreview ?? loadThumbnail}
                        />
                      ) : (
                        <CardPlaceholder state={state} kind={kind} error={errorText} />
                      )}
                      <div className="space-y-2 p-3">
                        <div className="truncate text-sm font-medium text-ink" title={model}>
                          {model}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {kind && <Tag>{modalities[kind]}</Tag>}
                          <Badge
                            value={taskStatusLabel(row)}
                            tone={
                              state === 'done'
                                ? 'success'
                                : state === 'failed'
                                  ? 'danger'
                                  : state === 'active'
                                    ? 'warn'
                                    : 'neutral'
                            }
                          />
                          <span className="text-xs text-muted tabular-nums">耗时 {durationOf(row)}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <EmptyState
                bordered
                loading={loading || waitingForDetails}
                title={loading || waitingForDetails ? '正在加载作品…' : '暂无匹配的任务与作品'}
                description={
                  loading || waitingForDetails
                    ? '正在读取本页任务产出的图片、视频与音频预览'
                    : '调整上方搜索词或筛选条件，或前往演练场发起新任务。'
                }
              />
            )}
          </div>
        )}
      </div>
      <div className="shrink-0 border-t border-edge px-gutter py-2 bg-base/40">
        <Pagination
          page={Math.floor(offset / pageSize) + 1}
          pageSize={pageSize}
          total={total}
          loading={loading}
          contextLabel={archive ? '旧版作品库 · 只读' : '当前任务'}
          onPageChange={onPageChange}
          onPageSizeChange={setPageSize}
        />
      </div>
    </div>
  );
}
