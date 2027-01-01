import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Button, Panel, Select, Spinner, Tag, Textarea } from '../../desktop/src/components.js';
import { MarkdownView } from '../../desktop/src/pages/MarkdownView.js';
import { type FetchMediaPreview, MediaPreview } from '../../desktop/src/pages/MediaPreview.js';

export function usePlaygroundPageState() {
  const [modalityFilter, setModalityFilter] = useState<ModalityKey>('all');
  const [selectedId, setSelectedId] = useState<string>('');
  const [prompt, setPrompt] = useState<string>('');
  const [running, setRunning] = useState<boolean>(false);
  const [history, setHistory] = useState<RunHistoryItem[]>([]);
  const [activeRunId, setActiveRunId] = useState<string>('');
  return { modalityFilter, setModalityFilter, selectedId, setSelectedId, prompt, setPrompt, running, setRunning, history, setHistory, activeRunId, setActiveRunId };
}

export type PlaygroundPageProps = {
  viewState: ReturnType<typeof usePlaygroundPageState>;
  options: Array<{
    id: string;
    label?: string;
    kind?: string;
    category?: string;
    product?: string;
    name?: string;
    offline?: boolean;
  }>;
  products: any[];
  installed: any[];
  online: boolean;
  loading: boolean;
  onRunTest: (args: { product: string; model: string; prompt: string }) => Promise<any>;
  onCopy: (text: string, msg?: string) => void;
  onOpenUrl?: (url: string) => void;
  onBrowsePlugins?: () => void;
  fetchMediaPreview?: FetchMediaPreview;
};

type ModalityKey = 'all' | 'chat' | 'image' | 'video' | 'audio';
type MediaKind = 'image' | 'video' | 'audio';

type NormalizedOption = {
  id: string;
  product: string;
  model: string;
  label: string;
  modality: Exclude<ModalityKey, 'all'>;
  kindLabel: string;
  offline: boolean;
  groupName: string;
};

type MediaItem = {
  url: string;
  kind: MediaKind;
};

type RunHistoryItem = {
  id: string;
  product: string;
  model: string;
  modelLabel: string;
  modality: Exclude<ModalityKey, 'all'>;
  prompt: string;
  elapsedMs: number;
  createdAt: number;
  ok: boolean;
  pending: boolean;
  error: string;
  text: string;
  media: MediaItem[];
  raw: any;
};

const MODALITY_FILTERS: Array<{ key: ModalityKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'chat', label: '对话' },
  { key: 'image', label: '图像' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
];

const MODALITY_LABELS: Record<Exclude<ModalityKey, 'all'>, string> = {
  chat: '对话',
  image: '图像',
  video: '视频',
  audio: '音频',
};

const SAMPLE_PROMPTS: Record<Exclude<ModalityKey, 'all'>, Array<{ title: string; prompt: string }>> = {
  chat: [
    {
      title: '能力速览',
      prompt: '你好，请用三句话简要介绍你的核心能力，并给出一个适合日常提效的使用示例。',
    },
    {
      title: '结构化大纲',
      prompt: '请用 Markdown 表格对比本地 API 网关与直连云端接口在隐私、复用性与成本上的差异。',
    },
    {
      title: '代码片段',
      prompt: '写一个简洁的 TypeScript 函数，实现带超时控制与最多 2 次重试的 fetch 封装。',
    },
  ],
  image: [
    {
      title: '赛博雨夜橘猫',
      prompt: '一只戴着复古护目镜的橘猫坐在雨夜霓虹窗台，窗外城市灯火倒映，超高清写实摄影，电影级浅景深',
    },
    {
      title: '极简静物摄影',
      prompt: '极简北欧风浅色木质书桌，清晨阳光透过百叶窗洒在手冲咖啡与陶瓷杯上，柔和自然光影',
    },
    {
      title: '云海玻璃温室',
      prompt: '云海之上的悬浮玻璃温室，内部绽放微光植物，精致水彩插画风格，细腻层次与高分辨率',
    },
  ],
  video: [
    {
      title: '雪山湖泊航拍',
      prompt: '航拍镜头缓缓掠过晨雾缭绕的雪山湖泊，金色日出洒满水面，电影级画质，稳定流畅运镜',
    },
    {
      title: '雨夜霓虹街景',
      prompt: '雨夜霓虹街道慢动作镜头，积水倒映温暖橙色与青色灯光，行人撑伞缓步走过，写实质感',
    },
    {
      title: '森林晨光穿越',
      prompt: '阳光穿透密林树冠形成丁达尔光束，镜头平稳向前穿越林间苔藓小径，微风拂动树叶',
    },
  ],
  audio: [
    {
      title: '都市流行乐',
      prompt: '[Verse]\n晚风吹过城市天台，霓虹在雨后微微闪烁\n[Chorus]\n跟随节拍点亮这一刻，让旋律穿过整片夜空',
    },
    {
      title: '氛围电子配乐',
      prompt: '温暖的合成器氛围电子配乐，BPM 112，清脆鼓点与柔和低音线条，适合产品发布演示背景音',
    },
    {
      title: '自然语音播报',
      prompt: '欢迎使用 PrismGate 本地多模态演练场，所有模型能力均可在本地统一调度与即时验证。',
    },
  ],
};

function inferModality(kind?: string, textHint?: string): Exclude<ModalityKey, 'all'> {
  const raw = String(kind || '')
    .trim()
    .toLowerCase();
  if (raw === 'image' || raw === 'img' || raw === 'vision') return 'image';
  if (raw === 'video' || raw === 'vid') return 'video';
  if (raw === 'audio' || raw === 'speech' || raw === 'music' || raw === 'tts') return 'audio';
  if (raw === 'text' || raw === 'chat' || raw === 'llm') return 'chat';

  const hint = String(textHint || '').toLowerCase();
  if (/video|视频/.test(hint)) return 'video';
  if (/music|audio|speech|tts|voice|sound|音乐|语音|音频/.test(hint)) return 'audio';
  if (/image|draw|画图|生图|图像/.test(hint)) return 'image';
  return 'chat';
}

function inferMediaKindFromUrl(url: string, fallback?: string): MediaKind {
  const hint = String(fallback || '').toLowerCase();
  if (hint.startsWith('image') || hint === 'img') return 'image';
  if (hint.startsWith('video') || hint === 'vid') return 'video';
  if (hint.startsWith('audio') || hint === 'music' || hint === 'speech') return 'audio';

  const lower = url.toLowerCase();
  if (lower.startsWith('data:image/') || /\.(png|jpe?g|webp|gif|bmp|avif)(\?|#|$)/.test(lower)) return 'image';
  if (lower.startsWith('data:video/') || /\.(mp4|webm|mov|m4v|mkv)(\?|#|$)/.test(lower)) return 'video';
  if (lower.startsWith('data:audio/') || /\.(mp3|wav|ogg|m4a|flac|aac|opus)(\?|#|$)/.test(lower)) return 'audio';
  return 'image';
}

function extractMediaItems(result: any, defaultModality: Exclude<ModalityKey, 'all'>): MediaItem[] {
  if (!result || typeof result !== 'object') return [];
  const items: MediaItem[] = [];
  const seen = new Set<string>();

  const pushUrl = (rawUrl: unknown, kind?: MediaKind, hint?: string) => {
    const url = typeof rawUrl === 'string' ? rawUrl.trim() : '';
    if (!url || seen.has(url)) return;
    seen.add(url);
    const resolvedKind =
      kind ??
      inferMediaKindFromUrl(
        url,
        hint || (defaultModality !== 'chat' ? defaultModality : undefined),
      );
    items.push({ url, kind: resolvedKind });
  };

  const addList = (list: unknown, kind: MediaKind) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (typeof entry === 'string') {
        pushUrl(entry, kind);
      } else if (entry && typeof entry === 'object') {
        const obj = entry as Record<string, unknown>;
        pushUrl(obj.url || obj.dataUrl || obj.src, kind, String(obj.mime || obj.kind || ''));
      }
    }
  };

  addList(result.images, 'image');
  addList(result.videos, 'video');
  addList(result.audios, 'audio');

  pushUrl(result.imageUrl, 'image');
  pushUrl(result.videoUrl, 'video');
  pushUrl(result.audioUrl, 'audio');
  if (typeof result.mediaUrl === 'string') {
    pushUrl(result.mediaUrl, undefined, String(result.mediaKind || result.mime || defaultModality));
  }

  if (Array.isArray(result.assets)) {
    for (const asset of result.assets) {
      if (typeof asset === 'string') {
        pushUrl(asset);
      } else if (asset && typeof asset === 'object') {
        const obj = asset as Record<string, unknown>;
        pushUrl(
          obj.url || obj.mediaUrl || obj.dataUrl || obj.src,
          undefined,
          String(obj.kind || obj.type || obj.mime || ''),
        );
      }
    }
  }

  return items;
}

function extractTextContent(result: any): string {
  if (!result) return '';
  if (typeof result === 'string') return result;
  const candidates = [result.text, result.summary, result.content, result.output, result.message];
  for (const item of candidates) {
    if (typeof item === 'string' && item.trim()) return item;
  }
  return '';
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 ms';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms >= 10000 ? 1 : 2)} s`;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

export function PlaygroundPage({
  viewState,
  options,
  products,
  installed,
  online,
  loading,
  onRunTest,
  onCopy,
  onOpenUrl,
  onBrowsePlugins,
  fetchMediaPreview,
}: PlaygroundPageProps) {
  const { modalityFilter, setModalityFilter, selectedId, setSelectedId, prompt, setPrompt, running, setRunning, history, setHistory, activeRunId, setActiveRunId } = viewState;

  const productNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of [...(Array.isArray(products) ? products : []), ...(Array.isArray(installed) ? installed : [])]) {
      if (item && typeof item.id === 'string' && item.id) {
        const displayName = item.name || item.title || item.id;
        if (!map.has(item.id)) map.set(item.id, String(displayName));
      }
    }
    return map;
  }, [products, installed]);

  const normalizedOptions = useMemo<NormalizedOption[]>(() => {
    const list = Array.isArray(options) ? options : [];
    return list.map((opt) => {
      const id = String(opt.id || '');
      const slashIdx = id.indexOf('/');
      const product = opt.product || (slashIdx > 0 ? id.slice(0, slashIdx) : 'default');
      const model =
        opt.name ||
        (opt.product && id.startsWith(`${opt.product}/`)
          ? id.slice(opt.product.length + 1)
          : slashIdx > 0
            ? id.slice(slashIdx + 1)
            : id);
      const label = opt.label || model || id;
      const modality = inferModality(opt.kind ?? opt.category, `${label} ${model}`);
      const groupName = productNameMap.get(product) || product;
      return {
        id,
        product,
        model,
        label,
        modality,
        kindLabel: MODALITY_LABELS[modality],
        offline: Boolean(opt.offline),
        groupName,
      };
    });
  }, [options, productNameMap]);

  const modalityCounts = useMemo(() => {
    const counts: Record<ModalityKey, number> = {
      all: normalizedOptions.length,
      chat: 0,
      image: 0,
      video: 0,
      audio: 0,
    };
    for (const opt of normalizedOptions) {
      counts[opt.modality] += 1;
    }
    return counts;
  }, [normalizedOptions]);

  const filteredOptions = useMemo(() => {
    if (modalityFilter === 'all') return normalizedOptions;
    return normalizedOptions.filter((opt) => opt.modality === modalityFilter);
  }, [normalizedOptions, modalityFilter]);

  const groupedOptions = useMemo(() => {
    const map = new Map<string, NormalizedOption[]>();
    for (const opt of filteredOptions) {
      const existing = map.get(opt.groupName);
      if (existing) existing.push(opt);
      else map.set(opt.groupName, [opt]);
    }
    return Array.from(map.entries());
  }, [filteredOptions]);

  useEffect(() => {
    if (!filteredOptions.length) {
      setSelectedId('');
      return;
    }
    if (!filteredOptions.some((opt) => opt.id === selectedId)) {
      const preferred = filteredOptions.find((opt) => !opt.offline) || filteredOptions[0];
      setSelectedId(preferred.id);
    }
  }, [filteredOptions, selectedId]);

  const selectedOption = useMemo(
    () => filteredOptions.find((opt) => opt.id === selectedId) || null,
    [filteredOptions, selectedId],
  );

  const activeModality: Exclude<ModalityKey, 'all'> =
    selectedOption?.modality || (modalityFilter === 'all' ? 'chat' : modalityFilter);
  const sampleChips = SAMPLE_PROMPTS[activeModality];

  const activeRun = useMemo(
    () => history.find((item) => item.id === activeRunId) || history[0] || null,
    [history, activeRunId],
  );

  const isBusy = running || loading;
  const canRun = Boolean(online && selectedOption && !selectedOption.offline && prompt.trim() && !isBusy);

  const handleRun = async () => {
    if (!selectedOption || !prompt.trim() || isBusy) return;
    const trimmedPrompt = prompt.trim();
    const startedAt = performance.now();
    setRunning(true);
    try {
      const res = await onRunTest({
        product: selectedOption.product,
        model: selectedOption.model,
        prompt: trimmedPrompt,
      });
      const elapsedMs =
        typeof res?.elapsed_ms === 'number' && Number.isFinite(res.elapsed_ms)
          ? res.elapsed_ms
          : Math.max(1, Math.round(performance.now() - startedAt));
      const media = extractMediaItems(res, selectedOption.modality);
      const text = extractTextContent(res);
      const pending = Boolean(res?.pending);
      const ok = res?.ok !== undefined ? Boolean(res.ok) : !res?.error && (Boolean(text) || media.length > 0 || pending);
      const error = typeof res?.error === 'string' ? res.error : !ok && !pending ? '模型调用未返回成功结果，请检查账号状态或网关日志。' : '';

      const record: RunHistoryItem = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        product: selectedOption.product,
        model: selectedOption.model,
        modelLabel: selectedOption.label,
        modality: selectedOption.modality,
        prompt: trimmedPrompt,
        elapsedMs,
        createdAt: Date.now(),
        ok,
        pending,
        error,
        text,
        media,
        raw: res,
      };
      setHistory((prev) => [record, ...prev].slice(0, 8));
      setActiveRunId(record.id);
    } catch (err: any) {
      const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));
      const message = err instanceof Error ? err.message : String(err || '模型调用发生未知异常');
      const record: RunHistoryItem = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        product: selectedOption.product,
        model: selectedOption.model,
        modelLabel: selectedOption.label,
        modality: selectedOption.modality,
        prompt: trimmedPrompt,
        elapsedMs,
        createdAt: Date.now(),
        ok: false,
        pending: false,
        error: message,
        text: '',
        media: [],
        raw: null,
      };
      setHistory((prev) => [record, ...prev].slice(0, 8));
      setActiveRunId(record.id);
    } finally {
      setRunning(false);
    }
  };

  const handleCopyResult = () => {
    if (!activeRun) return;
    if (activeRun.text) {
      onCopy(activeRun.text, '生成文本已复制');
      return;
    }
    if (activeRun.media.length > 0) {
      onCopy(activeRun.media.map((m) => m.url).join('\n'), '媒体链接已复制');
      return;
    }
    if (activeRun.error) {
      onCopy(activeRun.error, '错误信息已复制');
      return;
    }
    if (activeRun.raw) {
      onCopy(JSON.stringify(activeRun.raw, null, 2), '原始响应已复制');
    }
  };

  const handleClear = () => {
    setPrompt('');
  };

  const stageModelTitle = running
    ? selectedOption?.label || '未选择模型'
    : activeRun?.modelLabel || selectedOption?.label || '尚未选择模型';
  const stageModelSub = running
    ? selectedOption
      ? `${selectedOption.product}/${selectedOption.model}`
      : ''
    : activeRun
      ? `${activeRun.product}/${activeRun.model}`
      : selectedOption
        ? `${selectedOption.product}/${selectedOption.model}`
        : '';

  return (
    <div className="pad min-w-0">
      <div className="flex flex-col min-[960px]:flex-row gap-4 lg:gap-5 items-stretch min-w-0 min-h-[max(540px,calc(100dvh-176px))]">
        {/* 左侧控制栏 */}
        <Panel className="w-full min-[960px]:w-[320px] xl:w-[368px] 2xl:w-[400px] shrink-0 mb-0 flex flex-col gap-4 min-w-0">
          {/* 模态筛选微胶囊 */}
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-xs font-medium text-soft">模态筛选</span>
              <span className="text-[11px] font-mono tabular-nums text-muted">
                {filteredOptions.length} 个模型
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5" role="group" aria-label="模态筛选">
              {MODALITY_FILTERS.map((item) => {
                const active = modalityFilter === item.key;
                const count = modalityCounts[item.key];
                return (
                  <button
                    key={item.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setModalityFilter(item.key)}
                    className={
                      'inline-flex items-center gap-1 h-6 px-2.5 rounded-full text-[11px] font-medium border transition-colors duration-150 ' +
                      (active
                        ? 'bg-accent/15 border-accent/40 text-accent-bright'
                        : 'bg-raised border-edge text-soft hover:text-ink hover:border-edge-strong')
                    }
                  >
                    <span>{item.label}</span>
                    {count > 0 && (
                      <span className="font-mono text-[10px] opacity-75 tabular-nums">{count}</span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 模型下拉选择器 */}
          <div className="min-w-0">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label htmlFor="playground-model-select" className="text-xs font-medium text-soft">
                选择模型
              </label>
              {selectedOption && <Tag accent>{selectedOption.kindLabel}</Tag>}
            </div>

            {normalizedOptions.length === 0 ? (
              <div className="rounded-control border border-edge bg-raised/70 p-3 space-y-2.5">
                <p className="m-0 text-xs text-soft leading-relaxed">
                  尚未有可用模型，去插件中心安装并登录账号即可在此即时体验。
                </p>
                {onBrowsePlugins && (
                  <Button size="sm" variant="primary" onClick={onBrowsePlugins}>
                    前往插件中心
                  </Button>
                )}
              </div>
            ) : filteredOptions.length === 0 ? (
              <div className="rounded-control border border-edge bg-raised/70 p-3 flex items-center justify-between gap-2">
                <span className="text-xs text-soft">该模态下暂无可用模型</span>
                <Button size="sm" variant="ghost" onClick={() => setModalityFilter('all')}>
                  查看全部
                </Button>
              </div>
            ) : (
              <div className="space-y-1.5">
                <Select
                  aria-label="目标模型"
                  value={selectedId}
                  disabled={isBusy}
                  placeholder="请选择模型"
                  onChange={(e) => setSelectedId(e.target.value)}
                  options={groupedOptions.flatMap(([groupName, groupItems]) =>
                    groupItems.map((opt) => ({
                      value: opt.id,
                      disabled: opt.offline,
                      label: `${groupName} · [${opt.kindLabel}] ${opt.label}${opt.offline ? '（未就绪）' : ''}`,
                    })),
                  )}
                />
                {selectedOption && (
                  <div className="flex items-center justify-between gap-2 text-[11px] text-muted min-w-0">
                    <span className="truncate font-mono" title={`${selectedOption.product}/${selectedOption.model}`}>
                      {selectedOption.product}/{selectedOption.model}
                    </span>
                    {selectedOption.offline && <Badge value="未就绪" tone="warn" />}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Prompt 输入与智能示例胶囊 */}
          <div className="flex-1 flex flex-col min-w-0">
            <div className="flex items-center justify-between gap-2 mb-1.5">
              <label htmlFor="playground-prompt-input" className="text-xs font-medium text-soft">
                提示词
              </label>
              <span className="text-[11px] text-muted inline-flex items-center gap-1">
                <kbd className="kbd">Ctrl</kbd>+<kbd className="kbd">Enter</kbd>
              </span>
            </div>
            <Textarea
              compact
              id="playground-prompt-input"
              value={prompt}
              disabled={isBusy}
              rows={5}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && canRun) {
                  e.preventDefault();
                  void handleRun();
                }
              }}
              placeholder={`输入${MODALITY_LABELS[activeModality]}提示词，按 Ctrl+Enter 快速运行…`}
              className="min-h-[128px] resize-y leading-relaxed"
            />

            {/* 按模态智能切换的示例提示词胶囊 */}
            <div className="mt-2.5">
              <div className="text-[11px] text-muted mb-1.5">快捷示例（{MODALITY_LABELS[activeModality]}）</div>
              <div className="flex flex-wrap gap-1.5">
                {sampleChips.map((sample) => (
                  <button
                    key={sample.title}
                    type="button"
                    disabled={isBusy}
                    onClick={() => setPrompt(sample.prompt)}
                    className="inline-flex items-center h-6 px-2 rounded-md border border-edge bg-raised text-[11px] text-soft hover:text-ink hover:border-edge-strong transition-colors duration-150"
                    title={sample.prompt}
                  >
                    {sample.title}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {!online && (
            <div className="rounded-control border border-warning/30 bg-warning/[0.08] px-2.5 py-2 text-[11px] text-warning leading-relaxed">
              网关当前离线，请等待服务恢复后再运行生成。
            </div>
          )}

          {/* 主操作按钮区 */}
          <div className="flex items-center gap-2 pt-2 border-t border-edge">
            <Button
              variant="primary"
              className="flex-1"
              loading={running}
              disabled={!canRun}
              onClick={() => void handleRun()}
            >
              {running ? '生成中…' : '运行生成'}
            </Button>
            <Button variant="ghost" disabled={isBusy || !prompt} onClick={handleClear}>
              清空
            </Button>
          </div>
        </Panel>

        {/* 右侧输出舞台 */}
        <Panel className="flex-1 min-w-0 mb-0 flex flex-col gap-3">
          {/* 顶部状态与元信息栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-edge min-w-0">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[14px] font-semibold text-ink truncate" title={stageModelTitle}>
                  {stageModelTitle}
                </span>
                {running ? (
                  <Badge value="运行中" tone="warn" />
                ) : activeRun ? (
                  <Badge
                    value={activeRun.pending ? '已提交' : activeRun.ok ? '生成完成' : '执行失败'}
                    tone={activeRun.pending ? 'warn' : activeRun.ok ? 'success' : 'danger'}
                  />
                ) : (
                  <Badge value={online ? '就绪' : '离线'} tone={online ? 'neutral' : 'danger'} />
                )}
              </div>
              {stageModelSub && (
                <div className="text-[11px] font-mono text-muted truncate mt-0.5" title={stageModelSub}>
                  {stageModelSub}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {activeRun && !running && (
                <span className="inline-flex items-center h-6 px-2 rounded-md border border-edge bg-raised font-mono text-[11px] text-soft tabular-nums">
                  {formatDuration(activeRun.elapsedMs)}
                </span>
              )}
              {activeRun && !running && (
                <Button size="sm" variant="ghost" onClick={handleCopyResult}>
                  复制结果
                </Button>
              )}
            </div>
          </div>

          {/* 主展示区 */}
          <div className="flex-1 min-h-[280px] flex flex-col min-w-0">
            {running ? (
              <div
                role="status"
                aria-live="polite"
                className="flex-1 rounded-panel border border-edge bg-raised/50 p-6 flex flex-col items-center justify-center gap-3 text-center"
              >
                <div className="inline-flex items-center justify-center size-11 rounded-full bg-accent/15 border border-accent/30 text-accent-bright animate-pulse">
                  <Spinner size={20} />
                </div>
                <div className="space-y-1">
                  <div className="text-sm font-medium text-ink">正在调用模型生成…</div>
                  <div className="text-xs text-muted">
                    {selectedOption ? `${selectedOption.groupName} · ${selectedOption.label}` : '正在等待上游响应'}
                  </div>
                </div>
                <div className="w-full max-w-xs space-y-2 mt-2 animate-pulse">
                  <div className="h-2 rounded-full bg-hover/90 w-4/5 mx-auto" />
                  <div className="h-2 rounded-full bg-hover/70 w-3/5 mx-auto" />
                </div>
              </div>
            ) : !activeRun ? (
              <div className="flex-1 rounded-panel border border-dashed border-edge-strong/70 bg-raised/35 p-6 flex flex-col items-center justify-center text-center gap-2.5">
                <div className="inline-flex items-center justify-center size-10 rounded-xl border border-accent/25 bg-accent/10 text-accent-bright font-mono text-sm font-semibold">
                  PG
                </div>
                <div className="text-sm font-medium text-ink">多模态模型即时演练舞台</div>
                <p className="m-0 max-w-md text-xs text-soft leading-relaxed">
                  选择模型、输入提示词并按{' '}
                  <kbd className="kbd">Ctrl</kbd>+<kbd className="kbd">Enter</kbd>{' '}
                  即可快速验证任意对话、图像、视频或音频模型，结果将在此实时呈现。
                </p>
              </div>
            ) : !activeRun.ok && !activeRun.pending ? (
              <div className="space-y-3 min-w-0">
                <div className="rounded-panel border border-critical/35 bg-critical/[0.08] p-4 space-y-2 min-w-0">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs font-semibold text-critical">模型调用诊断 · 执行失败</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => onCopy(activeRun.error || '未知错误', '错误信息已复制')}
                    >
                      复制错误
                    </Button>
                  </div>
                  <pre className="m-0 p-2.5 rounded-control border border-critical/20 bg-base/80 font-mono text-[11.5px] leading-relaxed text-critical whitespace-pre-wrap break-words overflow-x-auto">
                    {activeRun.error || '插件未返回具体错误信息，请查看服务日志排查。'}
                  </pre>
                </div>
                <div className="rounded-control border border-edge bg-raised/50 px-3 py-2 text-xs text-soft">
                  <span className="text-muted mr-1.5">本次提示词：</span>
                  <span className="text-ink break-words">{activeRun.prompt}</span>
                </div>
              </div>
            ) : (
              <div className="space-y-3 min-w-0">
                {activeRun.pending && (
                  <div className="rounded-control border border-warning/30 bg-warning/[0.08] px-3 py-2 text-xs text-warning leading-relaxed">
                    任务已提交至上游异步队列，部分长耗时多模态结果可在「任务中心」查看最终成品。
                  </div>
                )}

                {activeRun.media.length > 0 && (
                  <div className="space-y-2 min-w-0">
                    {activeRun.media.map((item, idx) => (
                      <MediaPreview
                        key={`${item.kind}-${idx}-${item.url.slice(0, 32)}`}
                        url={item.url}
                        kind={item.kind}
                        alt={activeRun.prompt.slice(0, 60) || '生成成品'}
                        taskId={activeRun.raw?.id}
                        onOpenUrl={onOpenUrl}
                        onCopy={(url, msg) => onCopy(url, msg || '链接已复制')}
                        fetchMediaPreview={fetchMediaPreview}
                      />
                    ))}
                  </div>
                )}

                {activeRun.text && (
                  <div className="rounded-panel border border-edge bg-raised/45 p-4 min-w-0">
                    <MarkdownView
                      content={activeRun.text}
                      onOpenUrl={onOpenUrl}
                      onCopy={(text, label) => onCopy(text, label || '内容已复制')}
                    />
                  </div>
                )}

                {!activeRun.text && activeRun.media.length === 0 && (
                  <div className="rounded-panel border border-edge bg-raised/45 p-4 space-y-2">
                    <div className="text-xs font-medium text-ink">调用成功（无文本或媒体预览字段）</div>
                    {activeRun.raw && (
                      <pre className="log-box m-0">{JSON.stringify(activeRun.raw, null, 2)}</pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 底部紧凑的本次会话历史条（最多 8 条） */}
          <div className="pt-3 border-t border-edge min-w-0">
            <div className="flex items-center justify-between gap-2 mb-2">
              <span className="text-[11px] font-medium text-soft">
                本次会话记录
                <span className="ml-1.5 font-mono text-muted tabular-nums">({history.length}/8)</span>
              </span>
              {history.length > 0 && (
                <button
                  type="button"
                  className="text-[11px] text-muted hover:text-ink transition-colors"
                  onClick={() => {
                    setHistory([]);
                    setActiveRunId('');
                  }}
                >
                  清空记录
                </button>
              )}
            </div>

            {history.length === 0 ? (
              <div className="text-[11px] text-muted">暂无运行记录，运行后将自动保留最近 8 次结果便于回看对比。</div>
            ) : (
              <div className="flex gap-1.5 overflow-x-auto pb-1 min-w-0">
                {history.map((item) => {
                  const isActive = activeRun?.id === item.id;
                  const replayModel = normalizedOptions.find((option) =>
                    option.product === item.product && option.model === item.model);
                  const dotCls = item.pending
                    ? 'bg-warning'
                    : item.ok
                      ? 'bg-positive'
                      : 'bg-critical';
                  return (
                    <div
                      key={item.id}
                      className={
                        'shrink-0 w-[196px] max-w-full rounded-control border ' +
                        (isActive
                          ? 'border-accent/45 bg-picked text-ink'
                          : 'border-edge bg-raised/70 text-soft')
                      }
                    >
                      <button
                        type="button"
                        aria-pressed={isActive}
                        className="block w-full min-w-0 px-2.5 py-1.5 text-left hover:text-ink"
                        onClick={() => {
                          setActiveRunId(item.id);
                          setPrompt(item.prompt);
                        }}
                        title={`${item.modelLabel} · ${formatClock(item.createdAt)}\n${item.prompt}`}
                      >
                        <span className="flex items-center gap-1.5 text-[11px] min-w-0">
                          <span className={`size-1.5 rounded-full shrink-0 ${dotCls}`} aria-hidden="true" />
                          <span className="font-medium text-ink truncate flex-1">{item.modelLabel}</span>
                          <span className="font-mono text-[10px] text-muted tabular-nums shrink-0">
                            {formatDuration(item.elapsedMs)}
                          </span>
                        </span>
                        <span className="block text-[10.5px] text-muted truncate mt-0.5">{item.prompt}</span>
                      </button>
                      <div className="flex justify-end border-t border-edge px-2 py-1">
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!replayModel}
                          title={replayModel ? undefined : '历史模型已不在当前模型列表中'}
                          onClick={() => {
                            if (!replayModel) return;
                            setActiveRunId(item.id);
                            setPrompt(item.prompt);
                            setModalityFilter(replayModel.modality);
                            setSelectedId(replayModel.id);
                          }}
                        >
                          填入复跑
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
