import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PRISM_SKILL_NAME = 'prismgate';
export const PRISM_SKILL_VERSION = '1.0.0';

export type AgentSkillTargetId = 'claude' | 'codex' | 'cursor' | 'gemini-cli' | 'opencode';

export type AgentSkillTargetDef = {
  id: AgentSkillTargetId;
  label: string;
  description: string;
  relativeRoot: string;
  relativeSkillsDir: string;
};

export const AGENT_SKILL_TARGETS: readonly AgentSkillTargetDef[] = [
  {
    id: 'claude',
    label: 'Claude Code',
    description: '写入 ~/.claude/skills/prismgate，Claude Code 新会话自动发现技能。',
    relativeRoot: '.claude',
    relativeSkillsDir: path.join('.claude', 'skills'),
  },
  {
    id: 'codex',
    label: 'Codex',
    description: '写入 ~/.codex/skills/prismgate，Codex CLI 与桌面端自动加载。',
    relativeRoot: '.codex',
    relativeSkillsDir: path.join('.codex', 'skills'),
  },
  {
    id: 'cursor',
    label: 'Cursor',
    description: '写入 ~/.cursor/skills/prismgate，Cursor Agent 对话按需触发。',
    relativeRoot: '.cursor',
    relativeSkillsDir: path.join('.cursor', 'skills'),
  },
  {
    id: 'gemini-cli',
    label: 'Gemini / Antigravity',
    description: '写入 ~/.gemini/skills/prismgate，支持 Gemini CLI 与 Antigravity。',
    relativeRoot: '.gemini',
    relativeSkillsDir: path.join('.gemini', 'skills'),
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    description: '写入 ~/.config/opencode/skills/prismgate，供 OpenCode Agent 调用。',
    relativeRoot: path.join('.config', 'opencode'),
    relativeSkillsDir: path.join('.config', 'opencode', 'skills'),
  },
];

export type SkillPolicyConfig = {
  exposeImage?: boolean;
  exposeVideo?: boolean;
  exposeAudio?: boolean;
  disabledTools?: string[];
  enabledTools?: string[];
};

export type RenderSkillOptions = {
  baseUrl?: string;
  enabled?: boolean;
  config?: SkillPolicyConfig | null;
};

export type AgentSkillTargetStatus = {
  id: AgentSkillTargetId;
  label: string;
  description: string;
  skillsDir: string;
  installDir: string;
  skillFilePath: string;
  detected: boolean;
  installed: boolean;
  upToDate: boolean;
  installedVersion: string | null;
};

export function normalizeLocalBaseUrl(raw?: string): string {
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : 'http://127.0.0.1:18998';
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('本机网关地址无效');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.username ||
    parsed.password ||
    !parsed.port
  ) {
    throw new Error('Skill 仅允许绑定本机 127.0.0.1 HTTP 网关地址');
  }
  return `http://127.0.0.1:${parsed.port}`;
}

function isCapabilityAllowed(
  kind: 'image' | 'video' | 'audio',
  enabled: boolean,
  config?: SkillPolicyConfig | null,
): boolean {
  if (!enabled) return false;
  if (!config || typeof config !== 'object') return true;
  if (kind === 'image' && config.exposeImage === false) return false;
  if (kind === 'video' && config.exposeVideo === false) return false;
  if (kind === 'audio' && config.exposeAudio === false) return false;
  return true;
}

export function renderSkillMarkdown(options: RenderSkillOptions = {}): string {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const enabled = options.enabled !== false;
  const allowImage = isCapabilityAllowed('image', enabled, options.config);
  const allowVideo = isCapabilityAllowed('video', enabled, options.config);
  const allowAudio = isCapabilityAllowed('audio', enabled, options.config);

  const capabilityLines = [
    '- **模型与路由查询**：`models`、`capabilities`、`route`、`analytics`、`task`、`cancel`',
    `- **图片生成（文生图 / 图生图）**：${allowImage ? '已启用（默认 `auto/image-best`）' : '当前已被本机策略禁用'}`,
    `- **视频生成（文生 / 图生 / 延长）**：${allowVideo ? '已启用（默认 `auto/video-best`）' : '当前已被本机策略禁用'}`,
    `- **音乐 / 配音 TTS / 语音转写 ASR**：${allowAudio ? '已启用（默认 `auto/music-best`、`auto/tts-best`、`auto/transcribe-best`）' : '当前已被本机策略禁用'}`,
  ].join('\n');

  const examples: string[] = [
    '```bash',
    '# 1. 查看当前可用模型与推荐别名',
    'node scripts/prismgate.mjs models',
    'node scripts/prismgate.mjs route --model auto/image-best --strategy balanced',
  ];

  if (allowImage) {
    examples.push(
      '',
      '# 2. 文生图 / 图生图（自动轮询并将结果落盘，返回 local_files）',
      'node scripts/prismgate.mjs image --prompt "赛博朋克雨夜霓虹街景" --aspect-ratio 16:9 --save ./output/scene.png',
    );
  }
  if (allowVideo) {
    examples.push(
      '',
      '# 3. 文生视频 / 图生视频',
      'node scripts/prismgate.mjs video --prompt "镜头缓慢推进，雨滴落在霓虹积水上" --aspect-ratio 16:9 --save ./output/clip.mp4',
    );
  }
  if (allowAudio) {
    examples.push(
      '',
      '# 4. 配音合成（TTS）、音乐生成与本地音频转写（ASR）',
      'node scripts/prismgate.mjs tts --prompt "欢迎使用本机多模态聚合网关" --save ./output/voice.mp3',
      'node scripts/prismgate.mjs music --prompt "轻快温暖的电子 Lo-Fi 背景音乐" --save ./output/bgm.mp3',
      'node scripts/prismgate.mjs transcribe --file ./input/audio.mp3',
    );
  }
  examples.push(
    '',
    '# 5. 查询或取消异步任务',
    'node scripts/prismgate.mjs task --id <task_id> --kind image',
    'node scripts/prismgate.mjs cancel --id <task_id>',
    '```',
  );

  return `---
name: ${PRISM_SKILL_NAME}
description: 调用本机 PrismGate 多模态聚合网关执行图片生成、视频生成、音乐生成、语音合成（TTS）、音频转写（ASR）及模型/路由查询。当用户需要通过本机 PrismGate 生成多媒体素材或查询可用模型时使用。
metadata:
  version: "${PRISM_SKILL_VERSION}"
  gateway: "${baseUrl}"
---

# PrismGate 本机多模态技能

通过随技能附带的零依赖脚本 \`scripts/prismgate.mjs\` 直接调用本机 PrismGate HTTP 网关（默认 \`${baseUrl}\`），无需常驻 MCP 子进程，也不占用长驻上下文。

## 当前可用能力

${capabilityLines}

## 前置鉴权（必填，禁止明文写入技能文件）

调用前请确保已通过以下任一环境变量提供从 PrismGate「API 接入」页面签发的本机子密钥：

- **推荐**：\`PRISMGATE_API_KEY_FILE\` 指向仅当前用户可读的本地密钥文件路径
- **备选**：\`PRISMGATE_API_KEY\` 直接传入子密钥（仅限当前进程环境变量，不要写入仓库或日志）
- **可选**：\`PRISMGATE_API_BASE\` 覆盖本机网关地址（仅允许 \`http://127.0.0.1:<port>\`，默认 \`${baseUrl}\`）

## 常用命令

请在本技能目录下运行（或使用本技能 \`scripts/prismgate.mjs\` 的绝对路径）：

${examples.join('\n')}

## 执行规范

1. **优先使用 \`auto/*\` 路由别名**：先用 \`models\` 或 \`route\` 检查当前可用模型，除非用户指定具体模型，否则保持默认 \`auto/*\`。
2. **明确保存路径**：生成图片、视频或音频时，尽量传入 \`--save <目标路径>\`；未指定时脚本会自动落盘到系统临时目录并在 JSON 的 \`local_files\` 字段返回绝对路径。
3. **仅限本机回环**：脚本强制只连接 \`127.0.0.1\`，并受 PrismGate 本机权限策略实时约束。
4. **故障排查**：若返回 \`未配置本机子密钥\` 或 \`HTTP 401\`，提示用户前往 PrismGate「API 接入」签发子密钥并配置环境变量；若返回连接失败，确认 PrismGate 客户端正在运行。
`;
}

export function renderSkillScript(options: { baseUrl?: string } = {}): string {
  const defaultBaseUrl = normalizeLocalBaseUrl(options.baseUrl);
  return `#!/usr/bin/env node
// PrismGate Agent Skill CLI v${PRISM_SKILL_VERSION}
// 零外部依赖，仅支持连接本机 127.0.0.1 PrismGate 网关。
import { readFile, writeFile, stat, mkdtemp, mkdir } from 'node:fs/promises';
import { dirname, extname, join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

const DEFAULT_BASE = ${JSON.stringify(defaultBaseUrl)};
const ROUTES = {
  image: '/v1/images/tasks',
  video: '/v1/videos',
  audio: '/v1/audio/tasks',
  transcribe: '/v1/audio/transcriptions',
};
const LEGACY_READONLY_TOOLS = new Set([
  'list_models',
  'get_capabilities',
  'route_preview',
  'get_analytics',
  'get_task',
]);
const SUBCOMMAND_TO_TOOL = {
  models: 'list_models',
  capabilities: 'get_capabilities',
  route: 'route_preview',
  analytics: 'get_analytics',
  image: 'generate_image',
  video: 'generate_video',
  music: 'generate_music',
  tts: 'text_to_speech',
  transcribe: 'transcribe_audio',
  task: 'get_task',
  cancel: 'cancel_task',
};

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).trim();
    if (!key) continue;
    let value = true;
    if (eq >= 0) {
      value = token.slice(eq + 1);
    } else if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) {
      value = rest[++i];
    }
    if (key === 'image') {
      (opts.images ??= []).push(String(value));
    } else {
      opts[key] = value;
    }
  }
  return { command, opts };
}

function resolveRoot() {
  const raw =
    process.env.PRISMGATE_API_BASE ||
    process.env.PRISMGATE_BASE_URL ||
    process.env.GM_BASE_URL ||
    DEFAULT_BASE;
  const root = new URL(raw);
  if (root.protocol !== 'http:' || root.hostname !== '127.0.0.1' || root.username || root.password) {
    throw new Error('仅支持本机 127.0.0.1 PrismGate 网关');
  }
  return root;
}

async function resolveKey() {
  const keyFile = process.env.PRISMGATE_API_KEY_FILE || process.env.GM_API_KEY_FILE;
  const direct = process.env.PRISMGATE_API_KEY || process.env.GM_API_KEY;
  if (direct && direct.trim()) return direct.trim();
  if (keyFile && keyFile.trim()) {
    return (await readFile(keyFile.trim(), 'utf8')).trim();
  }
  throw new Error('未配置本机子密钥，请设置 PRISMGATE_API_KEY_FILE 或 PRISMGATE_API_KEY');
}

async function request(root, key, pathname, data, raw = false) {
  const url = new URL(pathname, root);
  if (url.origin !== root.origin) throw new Error('禁止跨站请求');
  const res = await fetch(url, {
    method: data !== undefined ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    body: data !== undefined ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
}

async function assertPolicy(root, key, toolName) {
  const url = new URL('/api/v1-gateway/mcp-policy', root);
  if (url.origin !== root.origin) throw new Error('禁止跨站请求');
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404 || res.status === 405) {
    if (!LEGACY_READONLY_TOOLS.has(toolName)) {
      throw new Error('旧版网关未提供策略接口，已按只读安全模式禁止该操作');
    }
    return;
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const policy = await res.json();
  if (!policy || typeof policy !== 'object' || typeof policy.enabled !== 'boolean') {
    throw new Error('本机策略响应无效');
  }
  if (!policy.enabled) throw new Error('本机 MCP & Skills 服务已停用');
  if (Array.isArray(policy.disabledTools) && policy.disabledTools.includes(toolName)) {
    throw new Error('该工具已被本机策略禁用');
  }
  if (toolName === 'generate_image' && policy.exposeImage === false) {
    throw new Error('生图工具已被本机策略禁用');
  }
  if (toolName === 'generate_video' && policy.exposeVideo === false) {
    throw new Error('生视频工具已被本机策略禁用');
  }
  if (['generate_music', 'text_to_speech', 'transcribe_audio'].includes(toolName) && policy.exposeAudio === false) {
    throw new Error('语音与音乐工具已被本机策略禁用');
  }
}

async function saveMedia(root, key, result, outputPath) {
  let index = 0;
  for (const field of ['images', 'audios', 'videos', 'data']) {
    if (!Array.isArray(result[field])) continue;
    for (const item of result[field]) {
      const value = typeof item === 'string' ? item : item?.url;
      if (!value) continue;
      let parsedUrl;
      try {
        parsedUrl = new URL(value);
      } catch {
        continue;
      }
      if (parsedUrl.origin !== root.origin || !/^\\/v1\\/assets\\/[a-z0-9-]+$/.test(parsedUrl.pathname)) {
        continue;
      }
      let target = outputPath ? resolve(String(outputPath)) : '';
      if (!target) {
        target = join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'asset.bin');
      } else {
        await mkdir(dirname(target), { recursive: true });
      }
      const { dir, name, ext } = parse(target);
      const file = join(dir, index ? name + '-' + index + ext : name + ext);
      const buf = await request(root, key, parsedUrl.pathname, undefined, true);
      await writeFile(file, buf, { flag: 'wx', mode: 0o600 });
      (result.local_files ??= []).push(file);
      index++;
    }
  }
  return result;
}

async function pollTask(root, key, kind, initial, timeoutMs) {
  let result = initial;
  const until = Date.now() + timeoutMs;
  while (
    result?.id &&
    ['queued', 'running', 'processing', 'submitting'].includes(result.status) &&
    Date.now() < until
  ) {
    await wait(1500);
    result = await request(root, key, ROUTES[kind] + '/' + encodeURIComponent(result.id));
  }
  return result;
}

function printHelp() {
  console.log(\`PrismGate Agent Skill CLI v${PRISM_SKILL_VERSION}

用法: node scripts/prismgate.mjs <command> [options]

命令:
  models       [--category all|text|image|video|music|audio|transcribe] [--all]
  capabilities
  route        --model <alias> [--strategy balanced|free|fast|quality|stable|cost]
  analytics    [--days 30]
  image        --prompt <text> [--model auto/image-best] [--aspect-ratio 16:9] [--n 1] [--negative-prompt <text>] [--image <url>] [--save <path>]
  video        --prompt <text> [--model auto/video-best] [--aspect-ratio 16:9] [--duration <sec>] [--image <url>] [--video-media-id <id>] [--save <path>]
  music        --prompt <text> [--model auto/music-best] [--save <path>]
  tts          --prompt <text> [--model auto/tts-best] [--voice <voice>] [--save <path>]
  transcribe   (--file <path> | --audio-base64 <b64>) [--model auto/transcribe-best] [--prompt <text>]
  task         --id <task_id> [--kind image|video|audio|transcribe]
  cancel       --id <task_id>
\`);
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  const toolName = SUBCOMMAND_TO_TOOL[command];
  if (!toolName) {
    throw new Error('未知命令: ' + command + '（运行 help 查看用法）');
  }
  const root = resolveRoot();
  const key = await resolveKey();
  await assertPolicy(root, key, toolName);

  let data;
  if (command === 'models') {
    const res = await request(root, key, '/v1/models');
    const list = Array.isArray(res?.data) ? res.data : [];
    const category = typeof opts.category === 'string' ? opts.category : 'all';
    const includeAll = Boolean(opts.all);
    data = list.filter(
      (m) =>
        (category === 'all' || m.category === category) &&
        (includeAll || m.recommended !== false),
    );
  } else if (command === 'capabilities') {
    data = await request(root, key, '/api/v1-gateway/capabilities');
  } else if (command === 'route') {
    if (!opts.model) throw new Error('缺少 --model 参数');
    const qs = new URLSearchParams({ model: String(opts.model) });
    if (opts.strategy) qs.set('strategy', String(opts.strategy));
    data = await request(root, key, '/api/v1-gateway/route-preview?' + qs.toString());
  } else if (command === 'analytics') {
    const days = Number(opts.days ?? 30);
    data = await request(root, key, '/api/v1-gateway/analytics?days=' + (Number.isFinite(days) ? days : 30));
  } else if (command === 'task') {
    const id = String(opts.id || '');
    const kind = String(opts.kind || 'image');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('无效任务编号');
    if (!Object.hasOwn(ROUTES, kind)) throw new Error('未知任务类型');
    data = await request(root, key, ROUTES[kind] + '/' + id);
  } else if (command === 'cancel') {
    const id = String(opts.id || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('无效任务编号');
    data = await request(root, key, '/v1/tasks/' + id + '/cancel', {});
  } else if (command === 'transcribe') {
    let file = typeof opts['audio-base64'] === 'string' ? opts['audio-base64'].replace(/^data:[^,]+,/, '') : '';
    const types = {
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.webm': 'audio/webm',
    };
    const filePath = typeof opts.file === 'string' ? opts.file : '';
    const type = types[extname(filePath).toLowerCase()];
    if (filePath) {
      const info = await stat(filePath);
      if (!type || !info.isFile() || info.size > 23000000) throw new Error('音频文件无效或超过 23MB');
      file = (await readFile(filePath)).toString('base64');
    }
    if (!file) throw new Error('缺少 --file 或 --audio-base64');
    const initial = await request(root, key, ROUTES.transcribe, {
      model: String(opts.model || 'auto/transcribe-best'),
      file,
      content_type: type,
      ...(opts.prompt ? { prompt: String(opts.prompt) } : {}),
    });
    data = await pollTask(root, key, 'transcribe', initial, 240000);
  } else if (command === 'tts') {
    if (!opts.prompt) throw new Error('缺少 --prompt 参数');
    const payload = {
      model: String(opts.model || 'auto/tts-best'),
      input: String(opts.prompt),
      prompt: String(opts.prompt),
      ...(opts.voice ? { voice: String(opts.voice) } : {}),
    };
    const audio = await request(root, key, '/v1/audio/speech', payload, true);
    const ext = audio.subarray(0, 4).toString('ascii') === 'RIFF' ? '.wav' : '.mp3';
    const target = opts.save
      ? resolve(String(opts.save))
      : join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'speech' + ext);
    if (opts.save) await mkdir(dirname(target), { recursive: true });
    await writeFile(target, audio, { flag: 'wx', mode: 0o600 });
    data = { status: 'succeeded', local_files: [target], bytes: audio.length };
  } else {
    if (!opts.prompt) throw new Error('缺少 --prompt 参数');
    const kind = command === 'image' ? 'image' : command === 'video' ? 'video' : 'audio';
    const defaultModel =
      command === 'image' ? 'auto/image-best' : command === 'video' ? 'auto/video-best' : 'auto/music-best';
    const payload = {
      model: String(opts.model || defaultModel),
      prompt: String(opts.prompt),
      ...(opts['aspect-ratio'] ? { aspect_ratio: String(opts['aspect-ratio']) } : {}),
      ...(opts['negative-prompt'] ? { negative_prompt: String(opts['negative-prompt']) } : {}),
      ...(opts.duration ? { duration: String(opts.duration) } : {}),
      ...(opts['video-media-id'] ? { video_media_id: String(opts['video-media-id']) } : {}),
      ...(opts.n ? { n: Number(opts.n) } : {}),
      ...(Array.isArray(opts.images) && opts.images.length ? { images: opts.images } : {}),
    };
    const initial = await request(root, key, ROUTES[kind], payload);
    const polled = await pollTask(root, key, kind, initial, kind === 'video' ? 480000 : 240000);
    data = await saveMedia(root, key, polled, opts.save);
  }

  process.stdout.write(JSON.stringify(data, null, 2) + '\\n');
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({ error: err?.message || String(err) }) + '\\n');
  process.exit(1);
});
`;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractInstalledVersion(markdown: string): string | null {
  const match = markdown.match(/^\s*version:\s*"?([0-9A-Za-z._-]+)"?\s*$/m);
  return match ? match[1] : null;
}

function resolveSafeCustomSkillsDir(customDir: string): { skillsDir: string; installDir: string } {
  const raw = typeof customDir === 'string' ? customDir.trim() : '';
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error('自定义安装目录必须是绝对路径');
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new Error('自定义安装目录不允许包含路径穿越段');
  }
  const normalized = path.resolve(raw);
  const parsed = path.parse(normalized);
  if (normalized === parsed.root) {
    throw new Error('不能直接将磁盘根目录作为 Skill 安装目录');
  }
  const baseName = path.basename(normalized).toLowerCase();
  if (baseName === PRISM_SKILL_NAME) {
    return { skillsDir: path.dirname(normalized), installDir: normalized };
  }
  return { skillsDir: normalized, installDir: path.join(normalized, PRISM_SKILL_NAME) };
}

function resolveTargetPaths(
  targetId: string,
  customDir?: string,
  homeDir = os.homedir(),
): { skillsDir: string; installDir: string; label: string } {
  if (targetId === 'custom') {
    const resolved = resolveSafeCustomSkillsDir(customDir || '');
    return { ...resolved, label: '自定义目录' };
  }
  const def = AGENT_SKILL_TARGETS.find((item) => item.id === targetId);
  if (!def) {
    throw new Error(`不支持的 Agent Skill 目标: ${targetId}`);
  }
  const resolvedHome = path.resolve(homeDir);
  const skillsDir = path.resolve(resolvedHome, def.relativeSkillsDir);
  const installDir = path.join(skillsDir, PRISM_SKILL_NAME);
  return { skillsDir, installDir, label: def.label };
}

export function inspectAgentSkillTargets(
  options: RenderSkillOptions & { homeDir?: string } = {},
): AgentSkillTargetStatus[] {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const expectedMdHash = sha256(renderSkillMarkdown(options));
  const expectedScriptHash = sha256(renderSkillScript(options));

  return AGENT_SKILL_TARGETS.map((def) => {
    const rootDir = path.resolve(homeDir, def.relativeRoot);
    const skillsDir = path.resolve(homeDir, def.relativeSkillsDir);
    const installDir = path.join(skillsDir, PRISM_SKILL_NAME);
    const skillFilePath = path.join(installDir, 'SKILL.md');
    const scriptFilePath = path.join(installDir, 'scripts', 'prismgate.mjs');

    const detected = fs.existsSync(rootDir);
    let installed = false;
    let upToDate = false;
    let installedVersion: string | null = null;

    if (fs.existsSync(skillFilePath)) {
      try {
        const md = fs.readFileSync(skillFilePath, 'utf8');
        installed = true;
        installedVersion = extractInstalledVersion(md);
        const scriptOk =
          fs.existsSync(scriptFilePath) && sha256(fs.readFileSync(scriptFilePath, 'utf8')) === expectedScriptHash;
        upToDate = sha256(md) === expectedMdHash && scriptOk;
      } catch {
        installed = false;
      }
    }

    return {
      id: def.id,
      label: def.label,
      description: def.description,
      skillsDir,
      installDir,
      skillFilePath,
      detected,
      installed,
      upToDate,
      installedVersion,
    };
  });
}

export function installAgentSkill(
  params: RenderSkillOptions & {
    targetId: AgentSkillTargetId | 'custom';
    customDir?: string;
    homeDir?: string;
  },
): {
  targetId: AgentSkillTargetId | 'custom';
  label: string;
  installDir: string;
  skillFilePath: string;
  scriptFilePath: string;
  version: string;
} {
  const { installDir, label } = resolveTargetPaths(params.targetId, params.customDir, params.homeDir);
  const skillMarkdown = renderSkillMarkdown(params);
  const scriptSource = renderSkillScript(params);

  const scriptsDir = path.join(installDir, 'scripts');
  const skillFilePath = path.join(installDir, 'SKILL.md');
  const scriptFilePath = path.join(scriptsDir, 'prismgate.mjs');

  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(skillFilePath, skillMarkdown, 'utf8');
  fs.writeFileSync(scriptFilePath, scriptSource, 'utf8');
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(scriptFilePath, 0o755);
    } catch {}
  }

  return {
    targetId: params.targetId,
    label,
    installDir,
    skillFilePath,
    scriptFilePath,
    version: PRISM_SKILL_VERSION,
  };
}

function removeDirIfEmpty(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

export function uninstallAgentSkill(params: {
  targetId: AgentSkillTargetId | 'custom';
  customDir?: string;
  homeDir?: string;
}): {
  targetId: AgentSkillTargetId | 'custom';
  label: string;
  installDir: string;
  removed: boolean;
} {
  const { installDir, label } = resolveTargetPaths(params.targetId, params.customDir, params.homeDir);
  const skillFilePath = path.join(installDir, 'SKILL.md');
  const scriptsDir = path.join(installDir, 'scripts');
  const scriptFilePath = path.join(scriptsDir, 'prismgate.mjs');

  let removed = false;
  for (const file of [skillFilePath, scriptFilePath]) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed = true;
    }
  }
  removeDirIfEmpty(scriptsDir);
  removeDirIfEmpty(installDir);

  return {
    targetId: params.targetId,
    label,
    installDir,
    removed,
  };
}

export function buildSkillBundleInfo(
  options: RenderSkillOptions & { homeDir?: string } = {},
): {
  skillName: string;
  version: string;
  baseUrl: string;
  skillMarkdown: string;
  scriptSource: string;
  targets: AgentSkillTargetStatus[];
  quickCommands: {
    checkModels: string;
    generateImage: string;
    routePreview: string;
  };
} {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  return {
    skillName: PRISM_SKILL_NAME,
    version: PRISM_SKILL_VERSION,
    baseUrl,
    skillMarkdown: renderSkillMarkdown({ ...options, baseUrl }),
    scriptSource: renderSkillScript({ baseUrl }),
    targets: inspectAgentSkillTargets({ ...options, baseUrl }),
    quickCommands: {
      checkModels: 'node scripts/prismgate.mjs models',
      generateImage: 'node scripts/prismgate.mjs image --prompt "极简玻璃棱镜折射彩虹光束" --aspect-ratio 16:9 --save ./prism.png',
      routePreview: 'node scripts/prismgate.mjs route --model auto/image-best --strategy balanced',
    },
  };
}
