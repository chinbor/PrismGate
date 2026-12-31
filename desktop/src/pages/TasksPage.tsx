import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Button, EmptyState, Icon, SearchBox, Tag, Toolbar } from '../components.js';

export type TasksPageProps = {
  q: string;
  archive: boolean;
  hasArchive: boolean;
  offset: number;
  rowsLength: number;
  loading: boolean;
  jobs: React.ReactNode[];
  onQuery: (value: string) => void;
  onToggleArchive: () => void;
  onAttachArchive: () => void;
  onDetachArchive: () => void;
  onOffset: (next: number) => void;
  rawRows?: any[];
  onSelectTask?: (row: any) => void;
  fetchMediaPreview?: (args: { url: string }) => Promise<any>;
  tr?: (v: string) => string;
};

const modalities = {
  all: '全部',
  chat: '对话',
  image: '图像',
  video: '视频',
  audio: '音频',
} as const;
const statuses = {
  all: '全部',
  active: '进行中',
  done: '已完成',
  failed: '失败',
} as const;
type Modality = Exclude<keyof typeof modalities, 'all'>;
type Status = keyof typeof statuses;
type Media = { url: string; kind?: Exclude<Modality, 'chat'> };

async function taskData(action: string, args: object) {
  const result = await window.gate?.call(action, args);
  if (result?.error) throw Error(result.error);
  return result?.data;
}

function modalityOf(value: unknown): Modality | undefined {
  const kind = String(value ?? '')
    .toLowerCase()
    .split('/')[0];
  if (['chat', 'text', 'completion', 'chat.completion', 'embed', 'embedding'].includes(kind)) return 'chat';
  if (['image', 'images', 'img', 'vision'].includes(kind)) return 'image';
  if (['video', 'videos', 'vid'].includes(kind)) return 'video';
  if (['audio', 'audios', 'speech', 'tts', 'music', 'transcribe', 'transcription', 'lyric'].includes(kind))
    return 'audio';
  return undefined;
}

function statusOf(value: unknown): Exclude<Status, 'all'> | undefined {
  const status = String(value ?? '').toLowerCase();
  if (['queued', 'running', 'processing', 'pending', 'in_progress'].includes(status)) return 'active';
  if (['succeeded', 'completed', 'success', 'done'].includes(status)) return 'done';
  if (['failed', 'error', 'err', 'timeout'].includes(status)) return 'failed';
  return undefined;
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

function FilterChips<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Record<T, string>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-xs text-muted">{label}</span>
      {(Object.keys(options) as T[]).map((key) => (
        <Button
          key={key}
          size="sm"
          variant={value === key ? 'primary' : 'default'}
          className="rounded-full"
          aria-pressed={value === key}
          onClick={() => onChange(key)}
        >
          {options[key]}
        </Button>
      ))}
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
  q,
  archive,
  hasArchive,
  offset,
  rowsLength,
  loading,
  jobs,
  onQuery,
  onToggleArchive,
  onAttachArchive,
  onDetachArchive,
  onOffset,
  rawRows,
  onSelectTask,
  fetchMediaPreview,
  tr,
}: TasksPageProps) {
  const [view, setView] = useState<'list' | 'gallery'>('list');
  const [modality, setModality] = useState<keyof typeof modalities>('all');
  const [status, setStatus] = useState<Status>('all');
  const [fallback, setFallback] = useState<{ key: string; rows: any[] }>();
  const [gallery, setGallery] = useState<{
    key: string;
    details: Map<string, Media>;
    pending: boolean;
  }>();
  const filterActive = modality !== 'all' || status !== 'all';
  const needsRows = rawRows === undefined && (filterActive || view === 'gallery');
  const pageKey = JSON.stringify([archive, offset, q]);

  useEffect(() => {
    if (!needsRows || loading) return;
    let active = true;
    const statusAliases: Record<string, string> = {
      排队中: 'queued',
      进行中: 'running',
      执行中: 'processing',
      失败: 'failed',
      已完成: 'succeeded',
      已取消: 'cancelled',
      未知: 'unknown',
    };
    const query = q.trim();
    void taskData(archive ? 'archiveRows' : 'tasks', {
      offset,
      query: Object.hasOwn(statusAliases, query) ? statusAliases[query] : query,
      paged: true,
    })
      .then((result) => {
        if (active)
          setFallback({
            key: pageKey,
            rows: Array.isArray(result) ? result : [],
          });
      })
      .catch(() => {
        if (active) setFallback({ key: pageKey, rows: [] });
      });
    return () => {
      active = false;
    };
  }, [archive, loading, needsRows, offset, pageKey, q, rowsLength]);

  const rows = rawRows ?? (fallback?.key === pageKey ? fallback.rows : undefined);
  const entries = useMemo(
    () =>
      (rows ?? [])
        .slice(0, 50)
        .filter(Boolean)
        .map((row) => ({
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
  const visible = entries
    .map(({ row, media }) => {
      const output = media ?? details?.get(row.id);
      return {
        row,
        media: output,
        kind: modalityOf(row.kind ?? row.modality) ?? output?.kind,
      };
    })
    .filter(
      ({ row, kind }) =>
        (modality === 'all' || modality === kind) && (status === 'all' || status === statusOf(row.status)),
    );
  const existingJobs = new Map(
    jobs.flatMap((job) =>
      React.isValidElement<{ onClick?: () => void }>(job) && job.key != null ? [[String(job.key), job] as const] : [],
    ),
  );
  const taskStatusLabel = (row: any) => {
    const state = statusOf(row.status);
    return tr?.(row.status) ?? (state ? statuses[state] : row.status || '未知');
  };
  const displayedJobs =
    filterActive || (!jobs.length && rows?.length)
      ? visible.map(
          ({ row }) =>
            existingJobs.get(String(row.id)) ?? (
              <Button
                key={row.id}
                className="w-full justify-between"
                disabled={!onSelectTask}
                onClick={() => onSelectTask?.(row)}
              >
                <span className="min-w-0 truncate">{row.model || row.id}</span>
                <span>{taskStatusLabel(row)}</span>
              </Button>
            ),
        )
      : jobs;
  const works = visible.filter(({ media }) => media != null);
  const waitingForRows = needsRows && !rows;
  const waitingForDetails = detailIds !== '[]' && (!details || gallery?.pending);

  return (
    <div className="min-w-0">
      <Toolbar>
        <SearchBox
          className="w-full sm:w-64 md:w-72 min-w-0 max-w-full"
          value={q}
          placeholder={archive ? '搜索旧版模型、任务 ID 或原始状态' : '搜索模型、状态或任务 ID'}
          onChange={onQuery}
        />
        <span className="hidden sm:block fill" />
        <div className="r flex-wrap gap-2 shrink-0">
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
      <div className="flex flex-wrap gap-x-5 gap-y-2.5 px-gutter pb-3.5">
        <FilterChips label="视图" options={{ list: '列表', gallery: '作品画廊' }} value={view} onChange={setView} />
        <FilterChips label="模态" options={modalities} value={modality} onChange={setModality} />
        <FilterChips label="状态" options={statuses} value={status} onChange={setStatus} />
      </div>
      {view === 'list' ? (
        <div className="pad min-w-0">
          <div className="card-list shadow-sm min-w-0 [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
            {displayedJobs.length ? (
              displayedJobs
            ) : (
              <EmptyState
                compact
                loading={waitingForRows || loading}
                title={waitingForRows || loading ? '正在加载任务…' : '暂无匹配的任务'}
                description={waitingForRows || loading ? undefined : '可以调整上方搜索词或筛选条件，或前往演练场发起新任务。'}
              />
            )}
          </div>
        </div>
      ) : (
        <div className="pad min-w-0">
          {works.length ? (
            <div className="grid grid-cols-1 gap-3.5 lg:gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
              {works.map(({ row, media, kind }) => {
                const state = statusOf(row.status);
                const model = row.model || row.id;
                const open = onSelectTask ? () => onSelectTask(row) : existingJobs.get(String(row.id))?.props.onClick;
                return (
                  <button
                    key={row.id}
                    type="button"
                    disabled={!open}
                    onClick={open}
                    className="min-w-0 overflow-hidden rounded-panel border border-edge bg-surface text-left enabled:hover:border-accent/50"
                  >
                    {media && (
                      <Thumbnail
                        key={media.url}
                        media={media}
                        taskId={row.id}
                        load={fetchMediaPreview ?? loadThumbnail}
                      />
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
              loading={loading || waitingForRows || waitingForDetails}
              title={loading || waitingForRows || waitingForDetails ? '正在加载作品…' : '本页暂无符合筛选条件的媒体作品'}
              description={
                loading || waitingForRows || waitingForDetails
                  ? '正在读取本页任务产出的图片、视频与音频预览'
                  : '切换模态筛选或生成新的图像/视频/音频作品后将在此以画廊卡片展示。'
              }
            />
          )}
        </div>
      )}
      {(archive || offset > 0 || rowsLength > 50) && (
        <div className="flex items-center justify-between gap-3 px-gutter py-2.5 border-t border-edge bg-base/40">
          <span className="text-xs text-muted tabular-nums">
            {archive ? '旧版作品库 · 只读' : '当前任务'} · 第 {Math.floor(offset / 50) + 1} 页
          </span>
          <div className="r shrink-0 gap-2">
            <Button size="sm" disabled={offset <= 0} onClick={() => onOffset(Math.max(0, offset - 50))}>
              上一页
            </Button>
            <Button size="sm" disabled={rowsLength <= 50} onClick={() => onOffset(offset + 50)}>
              下一页
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
