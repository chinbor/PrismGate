import type { ReactNode } from 'react';
import { Badge, Button, Field, Notice, Tag } from '../components.js';
import { MediaPreview, type FetchMediaPreview } from '../pages/MediaPreview.js';

export type ModelTestInfo = {
  model: string;
  title?: string;
  category?: string;
  input?: string;
  computeTier?: string;
  samplePrompt?: string;
  testMediaHint?: string;
};

const CATEGORY_FALLBACK_LABELS: Record<string, string> = {
  text: '对话',
  video: '视频',
  image: '图像',
  speech: '语音',
  audio: '音频',
  music: '音乐',
};

const MEDIA_INPUT_RE =
  /音频|语音|声音|视频|图片|图像|人像|首帧|尾帧|参考图|底图|素材|抠图|口播|audio|video|image|portrait|frame/i;

function dedupePrompts(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const trimmed = String(item || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function getModelSamplePrompts(model?: Partial<ModelTestInfo> | null): string[] {
  const category = String(model?.category || '')
    .trim()
    .toLowerCase();
  const input = String(model?.input || '').trim();
  const title = String(model?.title || '').trim();
  const descriptor = `${input} ${title}`.toLowerCase();

  let candidates: string[];
  if (category === 'music' || /歌词|旋律|曲风|music|lyric/i.test(descriptor)) {
    candidates = [
      '[Verse]\n霓虹雨夜穿过城市街角，晚风轻拂玻璃窗\n[Chorus]\n在星光坠落前一起歌唱，让旋律照亮整片夜空',
      '轻快温暖的都市流行曲，原声吉他与柔和合成器铺底，副歌情绪明亮上扬',
      '赛博朋克氛围电子配乐，BPM 118，深沉贝斯线条搭配清脆鼓点',
    ];
  } else if (category === 'audio' || (/音频|降噪|分离|变声|audio/i.test(descriptor) && category !== 'video')) {
    candidates = [
      '对输入音频执行人声清晰度增强与背景噪声抑制，保持自然音色',
      '分离人声与伴奏音轨，保留完整动态范围与高保真细节',
      '将输入音频处理为播客级清晰人声，平稳音量并减少齿音',
    ];
  } else if (category === 'speech') {
    if (/人像|图片|视频|口播|portrait|video|image/i.test(descriptor)) {
      candidates = [
        '大家好，欢迎体验在线模型试运行。这段口播用于验证唇形同步、表情自然度与音频清晰度。',
        '今天我们一起来看看如何快速搭建高效的本地多模态工作流，让创作更加顺畅。',
        '这是一段测试播报：画面稳定、吐字清晰、节奏自然，适合短视频与知识讲解场景。',
      ];
    } else {
      candidates = [
        '你好，这是一段用于测试语音合成自然度、停顿节奏与音质清晰度的示例文本。',
        '欢迎使用棱镜网关，所有模型能力均可在本地统一调度与快速验证。',
        '清晨的微风拂过湖面，远处的山峦在柔和的阳光下渐渐清晰起来。',
      ];
    }
  } else if (category === 'video') {
    if (/人像|口播|数字人|portrait/i.test(descriptor)) {
      candidates = [
        '人物面向镜头微笑致意，自然眨眼并轻轻点头，室内柔和自然光，电影级浅景深',
        '镜头缓慢推进，人物从容讲述，光影细腻真实，画面稳定流畅',
        '温暖窗边侧逆光，人物轻微转身望向镜头，微风吹动发丝，写实质感',
      ];
    } else if (/图片|图像|首帧|尾帧|参考图|图生|image|frame/i.test(descriptor)) {
      candidates = [
        '镜头缓慢向前推近，主体保持稳定，背景光影流动，微风拂过产生细腻动态',
        '柔和的电影级运镜缓慢右移，水面泛起细微波纹，云层缓缓飘动',
        '保持画面构图与主体一致，增加自然呼吸感微动效与柔和光线变化',
      ];
    } else {
      candidates = [
        '航拍镜头缓缓掠过晨雾缭绕的雪山湖泊，金色日出洒满水面，电影级画质，流畅运镜',
        '雨夜霓虹街道慢动作镜头，水洼倒映璀璨灯光，一只橘猫轻步走过，写实质感',
        '阳光穿透森林树冠形成丁达尔光束，镜头平稳向前穿越林间小径，细腻光影',
      ];
    }
  } else if (category === 'image') {
    if (/抠图|去背景|透明|matting|remove\s*bg/i.test(descriptor)) {
      candidates = [
        '精准提取画面主体并去除复杂背景，保留发丝与边缘半透明细节，输出透明通道',
        '保留前景主体清晰轮廓，移除杂乱背景并输出干净的透明底图',
        '自动识别人像或商品主体，精细抠图并平滑边缘过渡',
      ];
    } else if (/图片|图像|改图|编辑|人像|参考图|image|edit|portrait/i.test(descriptor)) {
      candidates = [
        '保持主体特征与构图不变，将整体光线调整为温暖日落金色氛围，增强质感与细节',
        '将背景替换为极简柔和影棚光影，提升画面清晰度与色彩层次',
        '把画面风格转换为精致胶片电影质感，柔和颗粒与自然色调',
      ];
    } else {
      candidates = [
        '一只戴着复古护目镜的橘猫坐在赛博朋克雨夜窗台，窗外霓虹倒映，超高清写实摄影，电影级布光',
        '极简北欧风木质书桌，晨光透过百叶窗洒在手冲咖啡与笔记本上，浅景深静物摄影',
        '云海之上的悬浮玻璃温室，内部开满发光植物，细腻水彩插画风格，高分辨率',
      ];
    }
  } else {
    candidates = [
      '你好，请用三句话简要介绍一下你的核心能力与擅长场景。',
      '请用通俗易懂的语言解释什么是本地 API 网关，并列出 3 个常见用途。',
      '帮我写一段 60 字以内的产品发布欢迎语，风格简洁专业。',
    ];
  }

  const customSample = typeof model?.samplePrompt === 'string' ? model.samplePrompt.trim() : '';
  return dedupePrompts(customSample ? [customSample, ...candidates] : candidates);
}

export function defaultPromptForModel(model?: Partial<ModelTestInfo> | null): string {
  return getModelSamplePrompts(model)[0] || '你好，请简要介绍一下自己';
}

export function modelNeedsMediaInput(model?: Partial<ModelTestInfo> | null): boolean {
  if (typeof model?.testMediaHint === 'string' && model.testMediaHint.trim()) return true;
  if (typeof model?.input === 'string' && MEDIA_INPUT_RE.test(model.input)) return true;
  return false;
}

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
  info: ModelTestInfo & Record<string, any>;
  testPrompt: string;
  setTestPrompt: (v: string) => void;
  testResult: any;
  loading: boolean;
  tr?: (value: string) => string;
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
  tr,
  fetchMediaPreview,
  onOpenUrl,
  mediaPreview,
  copyText,
  runTestModel,
  close,
}: ModelTestModalProps) {
  const samples = getModelSamplePrompts(info);
  const categoryLabel = info?.category
    ? tr
      ? tr(info.category)
      : CATEGORY_FALLBACK_LABELS[info.category] || info.category
    : '';
  const needsMedia = modelNeedsMediaInput(info);

  const cycleSamplePrompt = () => {
    if (!samples.length) return;
    const current = testPrompt.trim();
    const idx = samples.findIndex((item) => item === current);
    const next = idx >= 0 ? samples[(idx + 1) % samples.length] : samples[0];
    setTestPrompt(next);
  };

  return (
    <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
      <div className="code-bar">
        <code className="fill">
          {target.id}/{info.model}
        </code>
      </div>
      {(categoryLabel || info?.input || info?.computeTier) && (
        <div className="flex flex-wrap items-center gap-1.5 mt-2 mb-2.5">
          {categoryLabel && <Tag accent>{categoryLabel}</Tag>}
          {info?.input && <Tag>输入：{info.input}</Tag>}
          {info?.computeTier && <Tag>算力：{info.computeTier}</Tag>}
        </div>
      )}
      <div className="flex items-center justify-between gap-2 mt-2 mb-1">
        <span className="text-xs font-medium text-soft">测试提示词</span>
        <Button size="sm" variant="ghost" disabled={loading} onClick={cycleSamplePrompt}>
          按类型填充示例
        </Button>
      </div>
      <Field
        value={testPrompt}
        disabled={loading}
        onChange={(e) => setTestPrompt(e.target.value)}
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && testPrompt.trim() && !loading) {
            e.preventDefault();
            runTestModel();
          }
        }}
        placeholder="输入提示词进行一次在线测试（Ctrl+Enter 试运行）"
      />
      {needsMedia && (
        <p className="mt-1.5 mb-0 text-xs leading-relaxed text-muted">
          该模型需要媒体素材输入，试运行时将由插件按类型自动构造测试样本或返回准备指引
          {info?.testMediaHint ? `（${info.testMediaHint}）` : ''}。
        </p>
      )}
      {testResult && (
        <div className="mt-2">
          <div className="r split mb-2">
            <Badge
              tone={testResult.pending ? 'warn' : testResult.ok ? 'success' : 'danger'}
              value={testResult.pending ? '已提交' : testResult.ok ? '测试成功' : '测试失败'}
            />
            {typeof testResult.elapsed_ms === 'number' && <small>{testResult.elapsed_ms} ms</small>}
          </div>
          {testResult.error ? (
            <Notice>{testResult.error}</Notice>
          ) : (
            !testResult.ok &&
            !testResult.pending && (
              <Notice>试运行未通过，插件未返回详细错误说明，请查看服务日志排查。</Notice>
            )
          )}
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
      <div className="dialog-footer flex-wrap">
        <span className="mr-auto hidden sm:inline-flex items-center gap-1 text-[11px] text-muted">
          <kbd className="kbd">Ctrl</kbd>+<kbd className="kbd">Enter</kbd> 快速试运行
        </span>
        <Button variant="ghost" onClick={close}>
          关闭
        </Button>
        <Button
          variant="primary"
          loading={loading}
          disabled={!testPrompt.trim() || loading}
          onClick={runTestModel}
        >
          {loading ? '运行中…' : '开始试运行'}
        </Button>
      </div>
    </div>
  );
}
