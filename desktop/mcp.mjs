import { createInterface } from 'node:readline';
import { readFile, writeFile, stat, mkdtemp } from 'node:fs/promises';
import { extname, join, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import tools from './mcp-tools.json' with { type: 'json' };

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
const routes = { image: '/v1/images/tasks', video: '/v1/videos', audio: '/v1/audio/tasks' };
async function call(name, args) {
  const tool = tools.find((x) => x.name === name);
  if (!tool || tool.inputSchema.required?.some((k) => !args[k])) throw Error('参数错误');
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
    return request('/v1/audio/transcriptions', {
      model: args.model || tool.inputSchema.properties.model.default,
      file,
      content_type: type,
      prompt: args.prompt,
    });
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
    if (method === 'tools/list') return send({ result: { tools } });
    if (method !== 'tools/call') return send({ error: { code: -32601, message: '未知方法' } });
    const data = await call(params.name, params.arguments || {});
    send({ result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
  } catch (e) {
    send({
      error: {
        code: -32603,
        message: /^HTTP \d+$/.test(e.message) ? e.message : '调用失败，请检查本机服务、授权与参数',
      },
    });
  }
}
createInterface({ input: process.stdin }).on('line', (line) => void handle(line));
