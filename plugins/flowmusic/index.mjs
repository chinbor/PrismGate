/**
 * Flow Music (Lyria) 纯 Node 原生插件（对照 genz27/FlowMusic2API 1:1 协议还原）。
 *
 * 完整支持：
 * - Supabase 分片 Cookie (sb-sb-auth-token.0..N) 解码、JWT 自动刷新与 4096B 分片重建；
 * - 刷新后 best-effort 调用 /__api/auth/google/save 同步 Google One 订阅权益；
 * - 按账号实时拉取 /__api/models (public_name / paid_tiers_only) 与 /__api/billing/subscription；
 * - 完整 Lyria 4 / 4-fast / 3.5 / 3-pro 模型映射、SSE 流提取 operation_id / clip_ids、异步轮询与音轨拉取。
 */
const WEB_URL = (process.env.FLOWMUSIC_BASE_URL || 'https://www.flowmusic.app').replace(/\/+$/, '');
const SUPABASE_URL = (process.env.FLOWMUSIC_SUPABASE_BASE_URL || 'https://sb.flowmusic.app').replace(/\/+$/, '');
const SUPABASE_ANON_KEY =
  process.env.FLOWMUSIC_SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImVkbmpjY3FjbWJ4ZWF4YmlkaW5yIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE1NjEwNjQsImV4cCI6MjA4NzEzNzA2NH0.XCXSuL7Th1xHecfRrP0vAOFmKwJxwBqVFLu06SxtVzg';

const MODEL_MAP = {
  'lyria-4': { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 4', ghostwriter_version: 'standard' },
  'lyria-4-fast': { model_name: 'producer:fast', mode: 'standard', selected_model: 'Lyria 4', ghostwriter_version: 'standard' },
  'lyria-3.5': { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 3.5', ghostwriter_version: 'standard' },
  lyria: { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 3.5', ghostwriter_version: 'standard' },
  'lyria-fast': { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 3.5', ghostwriter_version: 'standard' },
  'lyria-pro': { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 3 Pro', ghostwriter_version: 'pro' },
  'lyria-3-pro': { model_name: 'producer:standard', mode: 'standard', selected_model: 'Lyria 3 Pro', ghostwriter_version: 'pro' },
};

function decodeSupabaseSession(cookies) {
  const chunks = cookies
    .filter((c) => /^sb-.*auth-token(?:\.\d+)?$/.test(c.name))
    .sort((a, b) => {
      const na = Number(a.name.split('.').pop());
      const nb = Number(b.name.split('.').pop());
      return (Number.isNaN(na) ? -1 : na) - (Number.isNaN(nb) ? -1 : nb);
    });
  if (!chunks.length) return null;
  let joined = chunks.map((c) => c.value).join('');
  try {
    joined = decodeURIComponent(joined);
  } catch {}
  if (joined.startsWith('base64-')) {
    joined = Buffer.from(joined.slice(7), 'base64').toString('utf8');
  }
  const parsed = JSON.parse(joined);
  if (!parsed?.access_token) return null;
  return parsed;
}

function buildSupabaseCookies(payload, prevSession) {
  const accessToken = payload?.access_token;
  const refreshToken = payload?.refresh_token || prevSession?.refresh_token;
  if (!accessToken || !refreshToken) return prevSession?.cookies || [];
  const doc = {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: payload.expires_in,
    expires_at: payload.expires_at,
    refresh_token: refreshToken,
    user: payload.user || {},
    provider_token: payload.provider_token || prevSession?.provider_token || '',
    provider_refresh_token: payload.provider_refresh_token || prevSession?.provider_refresh_token || '',
  };
  const encoded = 'base64-' + Buffer.from(JSON.stringify(doc)).toString('base64');
  const out = [];
  for (let i = 0, idx = 0; i < encoded.length; i += 4096, idx++) {
    out.push({ name: `sb-sb-auth-token.${idx}`, value: encoded.slice(i, i + 4096) });
  }
  return out;
}

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome Safari';

async function httpFetch(ctx, profileId, url, init = {}) {
  if (typeof ctx?.webFetch === 'function' && profileId) {
    return ctx.webFetch(profileId, url, init);
  }
  return fetch(url, init);
}

function normalizeFieldName(key) {
  return String(key || '').trim().toLowerCase().replace(/[_-]/g, '');
}

function isOpIdKey(normKey) {
  return ['operationid', 'operationids', 'operationida', 'operationidb', 'opid', 'opids'].includes(normKey);
}

function isClipIdKey(normKey) {
  return ['clipid', 'clipids', 'clipida', 'clipidb'].includes(normKey);
}

function hasAncestor(ancestors, set) {
  return ancestors.some((a) => set.has(a));
}

const OP_ANCESTORS = new Set(['operation', 'operations', 'audiooperation', 'songoperation', 'generationoperation']);
const CLIP_ANCESTORS = new Set(['clip', 'clips', 'cliplist', 'clipdata', 'generatedclips']);

function pushIdValues(target, value, idFieldHints) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) target.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) pushIdValues(target, item, idFieldHints);
    return;
  }
  if (value && typeof value === 'object') {
    for (const hint of idFieldHints) {
      if (typeof value[hint] === 'string' && value[hint].trim()) {
        target.add(value[hint].trim());
        return;
      }
    }
  }
}

function collectIds(obj, out = { opIds: new Set(), clipIds: new Set() }, key = '', ancestors = []) {
  if (obj == null) return out;
  if (typeof obj === 'string') {
    const trimmed = obj.trim();
    if (trimmed) {
      if (isOpIdKey(key)) out.opIds.add(trimmed);
      if (isClipIdKey(key)) out.clipIds.add(trimmed);
    }
    return out;
  }
  if (typeof obj !== 'object') return out;
  if (Array.isArray(obj)) {
    for (const x of obj) collectIds(x, out, key, ancestors);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    const norm = normalizeFieldName(k);
    if (isOpIdKey(norm)) {
      pushIdValues(out.opIds, v, ['operation_id', 'operationId', 'id']);
      continue;
    }
    if (norm === 'id' && hasAncestor(ancestors, OP_ANCESTORS) && typeof v === 'string' && v.trim()) {
      out.opIds.add(v.trim());
      continue;
    }
    if (isClipIdKey(norm)) {
      pushIdValues(out.clipIds, v, ['id', 'clip_id', 'clipId']);
      continue;
    }
    if (norm === 'id' && hasAncestor(ancestors, CLIP_ANCESTORS) && typeof v === 'string' && v.trim()) {
      out.clipIds.add(v.trim());
      continue;
    }
    if (v && typeof v === 'object') collectIds(v, out, norm, [...ancestors, norm]);
  }
  return out;
}

function findJobId(payload) {
  if (!payload || typeof payload !== 'object') return '';
  const direct = payload.job_id || payload.jobId || payload.conversation_id || payload.id || payload.data?.id;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const findKey = (obj, targetNorm, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 8) return '';
    if (Array.isArray(obj)) {
      for (const item of obj) {
        const hit = findKey(item, targetNorm, depth + 1);
        if (hit) return hit;
      }
      return '';
    }
    for (const [k, v] of Object.entries(obj)) {
      if (normalizeFieldName(k) === targetNorm && typeof v === 'string' && v.trim()) return v.trim();
    }
    for (const v of Object.values(obj)) {
      const hit = findKey(v, targetNorm, depth + 1);
      if (hit) return hit;
    }
    return '';
  };
  return findKey(payload, 'jobid') || findKey(payload, 'conversationid') || '';
}

function findMediaUrl(item, objectKey, aliases) {
  if (!item || typeof item !== 'object') return '';
  for (const key of aliases) {
    if (typeof item[key] === 'string' && item[key].trim()) return item[key].trim();
  }
  const raw = item[objectKey];
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (raw && typeof raw === 'object') {
    for (const key of ['url', 'src', 'href', 'download_url', 'downloadUrl', ...aliases]) {
      if (typeof raw[key] === 'string' && raw[key].trim()) return raw[key].trim();
    }
  }
  return '';
}

function extractClips(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  const raw = data.clips ?? data.data;
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([, v]) => v && typeof v === 'object')
      .map(([id, v]) => ({ id: v.id || id, ...v }));
  }
  return [];
}

function normalizeClip(c) {
  const audio_url = findMediaUrl(c, 'audio', ['audio_url', 'audioUrl', 'mp3_url', 'mp3Url', 'm4a_url', 'm4aUrl']);
  const wav_url = findMediaUrl(c, 'wav', ['wav_url', 'wavUrl', 'wave_url', 'waveUrl']);
  const image_url = findMediaUrl(c, 'image', ['image_url', 'imageUrl', 'cover_url', 'coverUrl']);
  const video_url = findMediaUrl(c, 'video', ['video_url', 'videoUrl', 'avi_url', 'aviUrl', 'mp4_url', 'mp4Url']);
  const rawDur = c.duration_seconds ?? (c.duration && typeof c.duration === 'object' ? c.duration.value : c.duration);
  const duration = Number.isFinite(Number(rawDur)) ? Number(rawDur) : 0;
  return {
    id: c.id || c.clip_id || c.clipId || '',
    title: c.title || '',
    audio_url: audio_url || wav_url || '',
    wav_url,
    image_url,
    video_url,
    lyrics: typeof c.lyrics === 'string' ? c.lyrics : c.lyrics?.text || c.lyrics?.value?.text || c.lyrics_text || '',
    duration,
    status: c.status || '',
  };
}

function hasMusicIntent(text) {
  const lower = text.toLowerCase();
  return [
    '音乐', '歌曲', '歌', '曲', '旋律', '副歌', '歌词', '人声', '纯音乐', '器乐', '节拍', '电音', '流行', '摇滚', '爵士', '民谣', '说唱', '嘻哈', 'lo-fi', 'lofi', 'bpm',
    'music', 'song', 'track', 'melody', 'chorus', 'lyrics', 'vocal', 'instrumental', 'beat', 'pop', 'rock', 'jazz', 'hip hop', 'electro', 'electropop', 'loop', 'piano',
  ].some((m) => lower.includes(m));
}

function buildMusicPrompt(body) {
  const parts = [];
  const raw = String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
  if (raw) parts.push(raw);
  if (typeof body?.style === 'string' && body.style.trim()) parts.push(`Style: ${body.style.trim()}`);
  if (typeof body?.lyrics === 'string' && body.lyrics.trim()) parts.push(`Lyrics:\n${body.lyrics.trim()}`);
  let text = parts.join('\n\n').trim();
  if (!text) return '';
  const hasLyrics = /\[(?:verse|chorus|bridge|intro|outro|pre-chorus|主歌|副歌|导歌|桥段|前奏|尾奏)\]|lyrics?:|歌词/i.test(text);
  const limit = hasLyrics ? 3000 : 600;
  if (text.length > limit) text = text.slice(0, limit);
  if (!hasLyrics && !/^(?:直接生成|generate\b|create\b|make\b)/i.test(text)) {
    const hasCjk = /[\u4e00-\u9fff]/.test(text);
    if (hasCjk) {
      text = hasMusicIntent(text) ? `直接生成${text}` : `直接生成${text}音乐`;
    } else {
      text = hasMusicIntent(text) ? `Generate music directly: ${text}` : `Generate a music track directly: ${text}`;
    }
  }
  return text;
}

async function ensureFreshToken(ctx, profileId, session, saveSession, force = false) {
  const nowSec = Math.floor(Date.now() / 1000);
  const cookieToken = Array.isArray(session.cookies) ? decodeSupabaseSession(session.cookies)?.access_token || '' : '';
  const currentToken = session.access_token || cookieToken;
  if (!force && currentToken && (!session.expires_at || session.expires_at - nowSec > 90)) {
    return currentToken;
  }
  const refreshToken = session.refresh_token || (Array.isArray(session.cookies) ? decodeSupabaseSession(session.cookies)?.refresh_token || '' : '');
  if (!refreshToken) return currentToken;
  const r = await httpFetch(ctx, profileId, `${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      apikey: SUPABASE_ANON_KEY,
      Authorization: 'Bearer ' + SUPABASE_ANON_KEY,
      'X-Client-Info': 'supabase-ssr/0.5.2',
      'X-Supabase-Api-Version': '2024-01-01',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) return currentToken;
  const refreshed = await Promise.resolve(r.json()).catch(() => null);
  if (!refreshed?.access_token) return currentToken;

  const nextCookies = buildSupabaseCookies(refreshed, session);
  const providerToken = refreshed.provider_token || session.provider_token || '';
  const providerRefreshToken = refreshed.provider_refresh_token || session.provider_refresh_token || '';
  saveSession({
    access_token: refreshed.access_token,
    refresh_token: refreshed.refresh_token || refreshToken,
    expires_at: refreshed.expires_at || nowSec + 3500,
    provider_token: providerToken,
    provider_refresh_token: providerRefreshToken,
    cookies: nextCookies,
  });

  // Best-effort Google One 订阅权益同步（与 FlowMusic2API saveAndResolveFlowBearer 一致）
  if (providerToken) {
    void Promise.resolve(
      httpFetch(ctx, profileId, `${WEB_URL}/__api/auth/google/save`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: WEB_URL,
          Referer: WEB_URL + '/',
          'User-Agent': USER_AGENT,
        },
        body: JSON.stringify({
          access_token: providerToken,
          platform: 'web',
          refresh_token: providerRefreshToken,
        }),
        signal: AbortSignal.timeout(8000),
      }),
    ).catch(() => {});
  }
  return refreshed.access_token;
}

function mapPublicNameToIds(publicName) {
  const s = String(publicName || '').trim().toLowerCase();
  if (s === 'lyria 4') return ['lyria-4', 'lyria-4-fast'];
  if (s === 'lyria 3.5') return ['lyria', 'lyria-3.5'];
  if (s === 'lyria 3 pro') return ['lyria-pro', 'lyria-3-pro'];
  const slug = s.replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '');
  return slug ? [slug] : [];
}

export default ({ webProvider, buildCookieHeader }) =>
  webProvider({
    id: 'flowmusic',
    webUrl: WEB_URL,
    accountInfoNote: '订阅信息来自 Flow Music。未返回套餐到期日时请在产品内核对。',
    async readAccountInfo(ctx, { profileId, session }) {
      const token = await ensureFreshToken(ctx, profileId, session, () => {});
      const read = (path) =>
        httpFetch(ctx, profileId, `${WEB_URL}/__api/billing/${path}`, {
          headers: {
            Authorization: 'Bearer ' + token,
            Cookie: buildCookieHeader(session.cookies || []),
            'User-Agent': USER_AGENT,
          },
          redirect: 'error',
          signal: AbortSignal.timeout(4500),
        })
          .then((res) => (res.ok ? res.json() : null))
          .then((body) => body?.data)
          .catch(() => null);
      const [data, balance] = await Promise.all([read('subscription'), read('credits')]);
      const expiry = data?.subscription_expires_at;
      return {
        tier: data?.subscription_tier,
        credits: balance?.credits_remaining,
        tokens: balance?.tokens_remaining,
        expiresAt:
          typeof expiry === 'string' && /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/.test(expiry)
            ? Date.parse(expiry)
            : null,
      };
    },
    cookieDomains: ['flowmusic.app', 'www.flowmusic.app'],
    requiredCookies: [],
    async extractSession(_ctx, { cookies, label }) {
      const parsed = decodeSupabaseSession(cookies);
      if (!parsed) throw Error('尚未检测到 Flow Music 登录 Cookie，请先在网页完成登录');
      return {
        label: parsed.user?.email || parsed.user?.user_metadata?.name || label || 'Flow Music 账号',
        session: {
          access_token: parsed.access_token,
          refresh_token: parsed.refresh_token || '',
          expires_at: parsed.expires_at || 0,
          provider_token: parsed.provider_token || '',
          provider_refresh_token: parsed.provider_refresh_token || '',
          cookies,
        },
      };
    },
    async discoverModels(ctx, account) {
      const session = account?.session || {};
      const profileId = account?.profileId || '';
      const token = await ensureFreshToken(ctx, profileId, session, () => {});
      if (!token) return [];
      const headers = {
        Authorization: 'Bearer ' + token,
        Cookie: buildCookieHeader(session.cookies || []),
        Origin: WEB_URL,
        Referer: WEB_URL + '/',
        'User-Agent': USER_AGENT,
      };
      const [modelsRes, subRes] = await Promise.all([
        httpFetch(ctx, profileId, `${WEB_URL}/__api/models`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
        httpFetch(ctx, profileId, `${WEB_URL}/__api/billing/subscription`, { headers, signal: AbortSignal.timeout(8000) }).catch(() => null),
      ]);
      if (!modelsRes?.ok) return [];
      const data = await Promise.resolve(modelsRes.json()).catch(() => null);
      const list = Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
      if (!list.length) return [];
      let isPaid = false;
      if (subRes?.ok) {
        const subData = await Promise.resolve(subRes.json()).catch(() => null);
        const tier = String(subData?.data?.subscription_tier || '').toLowerCase();
        isPaid = ['pro', 'premium', 'plus', 'ultra', 'paid', 'starter', 'member'].includes(tier);
      }
      const seen = new Set();
      const out = [];
      for (const item of list) {
        if (item?.paid_tiers_only && !isPaid) continue;
        const ids = item?.public_name
          ? mapPublicNameToIds(item.public_name)
          : typeof item === 'string'
            ? [item]
            : item?.id
              ? [item.id]
              : [];
        for (const id of ids) {
          if (!seen.has(id)) {
            seen.add(id);
            out.push({ id, category: 'music' });
          }
        }
      }
      return out;
    },
    async execute(ctx, { kind, model, body, account, profileId, saveSession, task, remote }) {
      const session = account.session || {};
      const pid = profileId || account.profileId || '';
      let token = await ensureFreshToken(ctx, pid, session, saveSession);
      const makeHeaders = (bearer) => ({
        Authorization: 'Bearer ' + bearer,
        Cookie: buildCookieHeader(session.cookies || []),
        Origin: WEB_URL,
        Referer: WEB_URL + '/',
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/json',
        Accept: '*/*',
      });
      let headers = makeHeaders(token);

      const fetchClips = async (clipIds) => {
        const cr = await httpFetch(ctx, pid, `${WEB_URL}/__api/clips`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ clip_ids: clipIds }),
          signal: AbortSignal.timeout(20000),
        });
        if (!cr.ok) throw Error('获取音乐成品失败 HTTP ' + cr.status);
        const data = await Promise.resolve(cr.json());
        const clips = extractClips(data).map(normalizeClip);
        const audios = clips.map((c) => c.audio_url || c.wav_url).filter(Boolean);
        if (!audios.length) {
          if (clips.some((c) => ['failed', 'error', 'canceled', 'cancelled'].includes(String(c.status).toLowerCase())))
            return { status: 200, state: 'failed', body: { error: '音乐生成失败' } };
          return {
            status: 200,
            state: 'processing',
            remote: 'clips:' + JSON.stringify(clipIds),
            body: { status: 'processing' },
          };
        }
        return {
          status: 200,
          state: 'succeeded',
          body: {
            status: 'succeeded',
            audios,
            clips: clips.map(({ status: _st, ...rest }) => rest),
          },
        };
      };

      if (task && remote) {
        if (remote.startsWith('clips:')) return fetchClips(JSON.parse(remote.slice(6)));
        const sr = await httpFetch(ctx, pid, `${WEB_URL}/__api/audio-create-song-status/${encodeURIComponent(remote)}`, {
          headers,
          signal: AbortSignal.timeout(15000),
        });
        if (!sr.ok) return { status: sr.status, body: { error: '查询音乐任务失败 HTTP ' + sr.status } };
        const stData = await Promise.resolve(sr.json()).catch(() => ({}));
        const ids = collectIds(stData);
        if (ids.clipIds.size > 0) return fetchClips([...ids.clipIds]);
        const stateText = String(stData?.status || stData?.state || '').toLowerCase();
        if (['failed', 'error', 'canceled', 'cancelled'].includes(stateText))
          return { status: 200, state: 'failed', body: { error: '音乐生成失败' } };
        return { status: 200, state: 'processing', remote, body: { status: 'processing' } };
      }

      const prompt = buildMusicPrompt(body);
      if (!prompt) return { status: 400, body: { error: '请提供音乐提示词' } };
      const spec = MODEL_MAP[String(model || '').toLowerCase()] || MODEL_MAP.lyria;
      const convPayload = JSON.stringify({
        parts: [{ content: prompt, part_kind: 'user-prompt' }],
        client_context: {
          song_queue: [],
          selected_model: spec.selected_model,
          lyrics_id_map: {},
          ghostwriter_version: spec.ghostwriter_version,
        },
        model_name: spec.model_name,
        mode: spec.mode,
      });

      let convResp = await httpFetch(ctx, pid, `${WEB_URL}/__api/conversation`, {
        method: 'POST',
        headers,
        body: convPayload,
        signal: AbortSignal.timeout(30000),
      });
      if ((convResp.status === 401 || convResp.status === 403) && session.refresh_token) {
        const refreshed = await ensureFreshToken(ctx, pid, session, saveSession, true);
        if (refreshed && refreshed !== token) {
          token = refreshed;
          headers = makeHeaders(token);
          convResp = await httpFetch(ctx, pid, `${WEB_URL}/__api/conversation`, {
            method: 'POST',
            headers,
            body: convPayload,
            signal: AbortSignal.timeout(30000),
          });
        }
      }
      if (!convResp.ok) {
        const errText = await Promise.resolve(convResp.text()).catch(() => '');
        const snippet = String(errText || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        return {
          status: convResp.status,
          body: { error: `提交 Flow Music 失败 HTTP ${convResp.status}${snippet ? ': ' + snippet : ''}` },
        };
      }
      const convData = await Promise.resolve(convResp.json()).catch(() => ({}));
      const ids = collectIds(convData);
      const jobId = findJobId(convData);

      let sseError = '';
      if (jobId && ids.opIds.size === 0 && ids.clipIds.size === 0) {
        const sseUrl = `${WEB_URL}/__api/messages/${encodeURIComponent(jobId)}/stream?last_id=0&tool_progress=true`;
        const sseHeaders = { ...headers, Accept: 'text/event-stream' };
        const parseSseLine = (line, state) => {
          const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
          if (clean.startsWith('event:')) {
            state.event = clean.slice(6).trim();
            return false;
          }
          if (!clean.startsWith('data:')) return false;
          const raw = clean.slice(5).trim();
          if (raw === '[DONE]') return true;
          if (!raw) return false;
          try {
            collectIds(JSON.parse(raw), ids);
          } catch {}
          if (state.event === 'final') return true;
          return false;
        };
        try {
          // 优先使用可流式读取并能在 event: final 立即断开的 fetch；若直连失败则回退 ctx.webFetch。
          let sseResp = null;
          let streamHandled = false;
          try {
            sseResp = await fetch(sseUrl, { headers: sseHeaders, signal: AbortSignal.timeout(60000) });
            if (sseResp.ok && sseResp.body?.getReader) {
              streamHandled = true;
              const reader = sseResp.body.getReader();
              const decoder = new TextDecoder();
              let buf = '';
              const sseState = { event: '' };
              let doneReading = false;
              while (!doneReading) {
                const { value, done } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                const lines = buf.split('\n');
                buf = lines.pop() || '';
                for (const line of lines) {
                  if (parseSseLine(line, sseState)) {
                    doneReading = true;
                    break;
                  }
                }
              }
              if (!doneReading && buf) parseSseLine(buf, sseState);
              await reader.cancel().catch(() => {});
            }
          } catch (directErr) {
            if (ctx?.webFetch && pid) {
              sseResp = await httpFetch(ctx, pid, sseUrl, { headers: sseHeaders, signal: AbortSignal.timeout(60000) });
            } else {
              throw directErr;
            }
          }
          if (sseResp && !streamHandled) {
            if (sseResp.ok) {
              const text = await Promise.resolve(sseResp.text());
              const sseState = { event: '' };
              for (const line of String(text || '').split('\n')) {
                if (parseSseLine(line, sseState)) break;
              }
            } else {
              sseError = `SSE HTTP ${sseResp.status}`;
            }
          }
        } catch (err) {
          sseError = err?.name === 'TimeoutError' ? 'SSE 超时' : String(err?.message || err).slice(0, 120);
        }
      }

      if (ids.clipIds.size > 0) return fetchClips([...ids.clipIds]);
      const opId = [...ids.opIds][0] || jobId;
      if (!opId) {
        return {
          status: 502,
          body: { error: 'Flow Music 未返回任务编号' + (sseError ? ` (${sseError})` : '') },
        };
      }
      if (ids.opIds.size === 0 && sseError) {
        return {
          status: 502,
          body: { error: `Flow Music 未返回生成操作编号 (${sseError})` },
        };
      }
      if (kind === 'audio') {
        return { status: 200, state: 'processing', remote: opId, body: { status: 'processing', id: opId } };
      }
      return {
        status: 200,
        body: { choices: [{ message: { role: 'assistant', content: `已提交音乐生成任务: ${opId}` } }] },
      };
    },
  });
