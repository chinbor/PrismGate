/**
 * AI Studio 插件私有 WAA 订阅通道桥接器（宿主零耦合、零硬编码）。
 *
 * 设计原则：
 * - 严格区分「订阅通道」与「按量付费 API Key」：本模块仅转发至用户显式配置的本机回环订阅 WAA Sidecar，
 *   绝不静默回退到按量付费官方 API Key，避免误扣费。
 * - 配置优先级：
 *   1. 插件隔离存储 waa-config（{ endpoint, token }，仅允许 127.0.0.1 / localhost 回环地址）
 *   2. 环境变量 AISTUDIO_WAA_URL / AISTUDIO_WAA_TOKEN
 */
function normalizeLoopbackUrl(raw) {
  const s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol)) return '';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return '';
    return u.origin + u.pathname.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function resolveWaaSidecarConfig(ctx) {
  const saved = ctx?.store?.read?.('waa-config') || {};
  const endpoint = normalizeLoopbackUrl(saved.endpoint || process.env.AISTUDIO_WAA_URL || '');
  const token = String(saved.token || process.env.AISTUDIO_WAA_TOKEN || '').trim();
  if (!endpoint) return null;
  return { endpoint, token };
}

export async function forwardToWaaSidecar(ctx, { kind, model, body }) {
  const cfg = resolveWaaSidecarConfig(ctx);
  if (!cfg) return null;

  const base = cfg.endpoint.endsWith('/v1') ? cfg.endpoint : cfg.endpoint + '/v1';
  const headers = {
    'Content-Type': 'application/json',
    ...(cfg.token ? { Authorization: 'Bearer ' + cfg.token } : {}),
  };

  let url = base + '/chat/completions';
  let payload = { ...body, model };
  if (kind === 'generate' || kind === 'image') {
    url = base + '/images/generations';
    payload = { model, prompt: String(body?.prompt || ''), n: Number(body?.n || 1) };
  } else if (kind === 'speech') {
    url = base + '/audio/speech';
    payload = { model, input: String(body?.input || body?.prompt || ''), ...(body?.voice ? { voice: body.voice } : {}) };
  } else if (kind === 'transcribe') {
    url = base + '/audio/transcriptions';
  }

  const r = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(120000),
  });
  const ct = r.headers.get('content-type') || '';
  if (r.ok && ct.startsWith('audio/')) {
    const buf = Buffer.from(await r.arrayBuffer());
    return { status: 200, audio: buf.toString('base64'), content_type: ct.split(';')[0] };
  }
  const text = await r.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { error: text.slice(0, 400) };
  }
  return { status: r.status, body: parsed };
}
