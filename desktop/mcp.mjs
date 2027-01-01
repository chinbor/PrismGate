import { createInterface } from 'node:readline';
import { readFile, writeFile, stat, mkdtemp } from 'node:fs/promises';
import { extname, join, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import tools from './mcp-tools.json' with { type: 'json' };

class PolicyError extends Error {}

const root = new URL(
  process.env.PRISMGATE_API_BASE || process.env.PRISMGATE_BASE_URL || process.env.GM_BASE_URL || 'http://127.0.0.1:18998',
);
if (root.protocol !== 'http:' || root.hostname !== '127.0.0.1' || root.username || root.password)
  throw Error('仅支持本机 PrismGate');
const keyFile = process.env.PRISMGATE_API_KEY_FILE || process.env.GM_API_KEY_FILE;
const key =
  process.env.PRISMGATE_API_KEY ||
  process.env.GM_API_KEY ||
  (keyFile ? (await readFile(keyFile, 'utf8')).trim() : '');

// 旧版网关尚未实现 /api/v1-gateway/mcp-policy（鉴权通过后返回 404/405）时的安全降级集合：
// 仅保留无副作用、无计费风险的只读发现/查询工具，阻断生成与取消类工具。
const LEGACY_READONLY_TOOLS = new Set([
  'list_models',
  'get_capabilities',
  'route_preview',
  'get_analytics',
  'get_task',
]);

async function request(path, data, raw = false) {
  if (!key) throw Error('未配置本机子密钥');
  const url = new URL(path, root);
  if (url.origin !== root.origin) throw Error('禁止跨站');
  const r = await fetch(url, {
    method: data ? 'POST' : 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw Error('HTTP ' + r.status);
  return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
}

async function fetchPolicyState() {
  if (!key) throw Error('未配置本机子密钥');
  const url = new URL('/api/v1-gateway/mcp-policy', root);
  if (url.origin !== root.origin) throw Error('禁止跨站');
  const r = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(15000),
  });
  if (r.status === 404 || r.status === 405) {
    return { mode: 'legacy-readonly', policy: null };
  }
  if (!r.ok) throw Error('HTTP ' + r.status);
  let policy;
  try {
    policy = await r.json();
  } catch {
    throw new PolicyError('本机 MCP 策略响应无效');
  }
  if (!policy || typeof policy !== 'object' || typeof policy.enabled !== 'boolean') {
    throw new PolicyError('本机 MCP 策略响应无效');
  }
  return { mode: 'enforced', policy };
}

function isToolAllowedByPolicy(name, state) {
  if (state.mode === 'legacy-readonly') {
    return LEGACY_READONLY_TOOLS.has(name);
  }
  const { policy } = state;
  if (!policy.enabled) return false;
  if (Array.isArray(policy.disabledTools) && policy.disabledTools.includes(name)) return false;
  if (name === 'generate_image' && policy.exposeImage === false) return false;
  if (name === 'generate_video' && policy.exposeVideo === false) return false;
  if (['generate_music', 'text_to_speech', 'transcribe_audio'].includes(name) && policy.exposeAudio === false) {
    return false;
  }
  return true;
}

function assertToolAllowedByPolicy(name, state) {
  if (isToolAllowedByPolicy(name, state)) return;
  if (state.mode === 'legacy-readonly') {
    throw new PolicyError('旧版网关未提供 MCP 策略接口，已按只读安全模式禁止该工具，请升级网关');
  }
  if (!state.policy?.enabled) {
    throw new PolicyError('本机 MCP 工具服务已停用');
  }
  throw new PolicyError('该 MCP 工具已被本机策略禁用');
}

async function saveMedia(result, output) {
  let index = 0;
  for (const field of ['images', 'audios', 'videos', 'data']) {
    if (!Array.isArray(result[field])) continue;
    for (const item of result[field]) {
      const value = typeof item === 'string' ? item : item?.url;
      if (!value) continue;
      const url = URL.parse(value);
      if (!url || url.origin !== root.origin || !/^\/v1\/assets\/[a-z0-9-]+$/.test(url.pathname)) continue;
      if (!output) output = join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'asset.bin');
      const { dir, name, ext } = parse(output);
      const file = join(dir, index ? name + '-' + index + ext : name + ext);
      await writeFile(file, await request(url.pathname, undefined, true), { flag: 'wx', mode: 0o600 });
      (result.local_files ??= []).push(file);
      index++;
    }
  }
  return result;
}
const routes = {
  image: '/v1/images/tasks',
  video: '/v1/videos',
  audio: '/v1/audio/tasks',
  transcribe: '/v1/audio/transcriptions',
};
async function call(name, args) {
  const tool = tools.find((x) => x.name === name);
  if (!tool || tool.inputSchema.required?.some((k) => !args[k])) throw Error('参数错误');
  const policyState = await fetchPolicyState();
  assertToolAllowedByPolicy(name, policyState);
  if (name === 'list_models') {
    const { data } = await request('/v1/models');
    return data.filter(
      (m) =>
        (!args.category || args.category === 'all' || m.category === args.category) &&
        (args.only_recommended === false || m.recommended !== false),
    );
  }
  if (name === 'get_capabilities') return request('/api/v1-gateway/capabilities');
  if (name === 'route_preview')
    return request('/api/v1-gateway/route-preview?model=' + encodeURIComponent(args.model));
  if (name === 'get_analytics') return request('/api/v1-gateway/analytics?days=' + Number(args.days ?? 30));
  if (['get_task', 'cancel_task'].includes(name)) {
    if (!/^[a-zA-Z0-9_-]+$/.test(args.task_id)) throw Error('无效任务编号');
    if (name === 'cancel_task') return request('/v1/tasks/' + args.task_id + '/cancel', {});
    if (!Object.hasOwn(routes, args.kind || 'image')) throw Error('未知任务类型');
    return request(routes[args.kind || 'image'] + '/' + args.task_id);
  }
  if (name === 'transcribe_audio') {
    let file = args.audio_base64?.replace(/^data:[^,]+,/, '');
    const types = {
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.webm': 'audio/webm',
    };
    const type = types[extname(args.file_path || '').toLowerCase()];
    if (args.file_path) {
      const info = await stat(args.file_path);
      if (!type || !info.isFile() || info.size > 23000000) throw Error('音频文件无效');
      file = (await readFile(args.file_path)).toString('base64');
    }
    if (!file) throw Error('缺少音频');
    let result = await request('/v1/audio/transcriptions', {
      model: args.model || tool.inputSchema.properties.model.default,
      file,
      content_type: type,
      prompt: args.prompt,
    });
    const until = Date.now() + 240000;
    while (
      result?.id &&
      ['queued', 'running', 'processing', 'submitting'].includes(result.status) &&
      Date.now() < until
    ) {
      await wait(1500);
      result = await request(routes.transcribe + '/' + encodeURIComponent(result.id));
    }
    return result;
  }
  if (name === 'text_to_speech') {
    const payload = {
      model: args.model || tool.inputSchema.properties.model.default,
      input: args.prompt,
      prompt: args.prompt,
      ...(args.voice ? { voice: args.voice } : {}),
    };
    const audio = await request('/v1/audio/speech', payload, true);
    const ext = audio.subarray(0, 4).toString('ascii') === 'RIFF' ? '.wav' : '.mp3';
    const file = args.save_path || join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'speech' + ext);
    await writeFile(file, audio, { flag: 'wx', mode: 0o600 });
    return { status: 'succeeded', local_files: [file], bytes: audio.length };
  }
  const kind = name === 'generate_image' ? 'image' : name === 'generate_video' ? 'video' : 'audio';
  const payload = { model: args.model || tool.inputSchema.properties.model.default };
  for (const k of Object.keys(tool.inputSchema.properties))
    if (k !== 'save_path' && args[k] != null) payload[k] = args[k];
  let result = await request(routes[kind], payload);
  const until = Date.now() + (kind === 'video' ? 480000 : 240000);
  while (['queued', 'running', 'processing', 'submitting'].includes(result.status) && Date.now() < until) {
    await wait(1500);
    result = await request(routes[kind] + '/' + encodeURIComponent(result.id));
  }
  return saveMedia(result, args.save_path);
}
async function handle(line) {
  let id = null;
  const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...data }) + '\n');
  try {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    id = message.id;
    const { method, params } = message;
    if (method === 'initialize')
      return send({
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'prismgate', version: '1.0.0' },
        },
      });
    if (method === 'ping') return send({ result: {} });
    if (method === 'tools/list') {
      // 客户端常先于网关启动，且通常只列一次工具。查不到策略时照常列出，真正的拦截在 tools/call。
      const policyState = await fetchPolicyState().catch(() => null);
      const allowed = policyState ? tools.filter((t) => isToolAllowedByPolicy(t.name, policyState)) : tools;
      return send({ result: { tools: allowed } });
    }
    if (method !== 'tools/call') return send({ error: { code: -32601, message: '未知方法' } });
    const data = await call(params.name, params.arguments || {});
    send({ result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  } catch (e) {
    if (e instanceof PolicyError) {
      send({ error: { code: -32001, message: e.message } });
      return;
    }
    send({
      error: {
        code: -32603,
        message: /^HTTP \d+$/.test(e.message) ? e.message : '调用失败，请检查本机服务、授权与参数',
      },
    });
  }
}
createInterface({ input: process.stdin }).on('line', (line) => void handle(line));
