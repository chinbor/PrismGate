import { randomUUID } from 'node:crypto';

/**
 * Google Vids 纯 Node 原生网页协议插件（对照 TheSmallHanCat/vids2api 1:1 协议还原）。
 *
 * 完整支持 4 种模态：
 * - 文生图 (vids-image, feature 205)：支持 1:1 / 16:9 / 9:16 画幅与风格参数；
 * - 背景音乐 (vids-music, feature 242)；
 * - 英文语音合成 (vids-speech, feature 254)：支持 30 种官方预设音色（默认 Puck）；
 * - 视频生成 (vids-video, feature 374)：支持同步/异步操作编号提交与轮询。
 */
const WEB_URL = 'https://docs.google.com/videos/';
const DOCS_ORIGIN = 'https://docs.google.com';
const GENAI_ORIGIN = 'https://appsgenaiserver-pa.clients6.google.com';
const MIME_TYPE = 'application/vnd.google-apps.flix';
const EDITOR_URL_RE = /^https:\/\/docs\.google\.com\/videos\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)(?:\/|$)/;

const PRESET_VOICES = new Set([
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe',
  'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore',
  'Laomedeia', 'Leda', 'Orus', 'Puck', 'Pulcherrima', 'Rasalgethi', 'Sadachbia', 'Sadaltager',
  'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi',
]);

const IMAGE_STYLES = {
  auto: 0,
  photography: 1,
  sketch: 2,
  background: 3,
  watercolor: 7,
  vector: 8,
  cyberpunk: 10,
};

const IMAGE_ASPECTS = {
  '1:1': 1,
  square: 1,
  '16:9': 2,
  landscape: 2,
  '9:16': 5,
  portrait: 5,
};

const VIDEO_FORMATS = {
  '720p:landscape': 1,
  '720p:portrait': 2,
  '1080p:landscape': 5,
  '1080p:portrait': 6,
};

const VIDEO_SHOTS = { auto: 0, long_take: 1, montage: 2 };

const RELEVANT_FLAGS = [
  'docs-egqe',
  'flix-emgqr',
  'flix-evge',
  'flix-evgvl',
  'flix-eofpsq',
  'flix-eof',
  'flix-evga',
  'flix-evg1p2ui',
];

function extractDocId(url) {
  return EDITOR_URL_RE.exec(String(url || ''))?.[1] || '';
}

function extractJsonObject(text, startIdx) {
  let i = startIdx;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '{') return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let j = i; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(i, j + 1);
    }
  }
  return null;
}

function extractBootstrap(html) {
  const m = html.match(/\b_docs_flag_initialData\s*=\s*/);
  if (!m) throw Error('未能从 Google Vids 页面解析初始化参数，请先在网页中打开一个 Vids 文档编辑页再同步');
  const rawJson = extractJsonObject(html, m.index + m[0].length);
  if (!rawJson) throw Error('未能从 Google Vids 页面解析初始化 JSON 参数');
  const allFlags = JSON.parse(rawJson);
  let apiKey = allFlags?.['docs-api-keys']?.espresso_api_key || allFlags?.espresso_api_key;
  if (!apiKey) {
    const km = html.match(/"espresso_api_key"\s*:\s*("(?:[^"\\]|\\.)*")/);
    if (km) apiKey = JSON.parse(km[1]);
  }
  const serverToken = allFlags?.['docs-est'];
  if (!apiKey || !serverToken) throw Error('Vids 页面缺少 espresso_api_key 或 docs-est 令牌');
  const flags = {};
  for (const name of RELEVANT_FLAGS) {
    if (allFlags[name] !== undefined) flags[name] = allFlags[name];
  }
  return { apiKey, serverToken, flags };
}

function flagEnabled(flags, name) {
  const v = flags?.[name];
  return v === true || v === 1 || v === 'true' || v === '1';
}

function videoFeature(flags) {
  if (!flags || typeof flags !== 'object' || Object.keys(flags).length === 0) return 374;
  for (const [name, feature] of [['flix-evgvl', 257], ['flix-eofpsq', 386], ['flix-eof', 367]]) {
    if (flagEnabled(flags, name)) return feature;
  }
  if (flagEnabled(flags, 'flix-evga')) {
    return flagEnabled(flags, 'flix-evg1p2ui') ? 374 : 342;
  }
  if (flagEnabled(flags, 'flix-evg1p2ui')) return 374;
  return 104;
}

function buildTextRequest(docId, flags, prompt, options = {}) {
  const {
    seconds = 3,
    resolution = '720p',
    orientation = 'landscape',
    shotMode = 'auto',
    sessionId = `goog_${Math.floor(Math.random() * 2 ** 31)}`,
    requestId = '0',
    conversationId = null,
  } = options;
  const doc = [docId || 'vids', MIME_TYPE, null, null, 1];
  const resource = [doc];
  const reference = [...Array(7).fill(null), [null, null, resource]];
  const resourceContext = [null, null, null, [[reference]]];
  const context = Array(41).fill(null);
  context[0] = 9;
  context[4] = sessionId;
  context[6] = requestId;
  context[8] = resourceContext;
  context[11] = [0, 0];
  context[13] = 'en';
  context[19] = 1;
  context[23] = [[resource]];
  context[31] = randomUUID();
  context[40] = 0;
  if (conversationId) {
    context[28] = conversationId;
    context[29] = [];
    context[30] = 0;
  }
  const formatCode = VIDEO_FORMATS[`${resolution}:${orientation}`] || 1;
  const shotCode = VIDEO_SHOTS[shotMode] ?? 0;
  const videoConfig = [0, 12, null, shotCode, formatCode, null, null, null, seconds];
  const config = [...Array(15).fill(null), videoConfig];
  const metadata = flagEnabled(flags, 'flix-evge') ? [1, null, [[null, '1', 1189]]] : null;
  return [videoFeature(flags), null, context, [null, null, prompt], config, metadata, 1];
}

function originalImageUrl(url, width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) return url;
  try {
    const parsed = new URL(url);
    const eq = parsed.pathname.lastIndexOf('=');
    const base = eq >= 0 ? parsed.pathname.slice(0, eq) : parsed.pathname;
    const opts = eq >= 0 ? parsed.pathname.slice(eq + 1) : '';
    const retained = opts.split('-').filter((x) => x && !/^[whs]\d+$/.test(x));
    const suffix = `w${width}-h${height}` + (retained.length ? '-' + retained.join('-') : '');
    parsed.pathname = `${base}=${suffix}`;
    return parsed.toString();
  } catch {
    return url.replace(/=s\d+.*$/, '') + `=w${width}-h${height}`;
  }
}

function normalizeAudioMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!clean || clean === 'audio/x-wav' || clean === 'audio/wave') return 'audio/wav';
  return clean;
}

function walkUrls(node, found = { images: [], videos: [], audios: [], _seen: new Set() }) {
  if (!node || typeof node !== 'object') return found;
  if (!found._seen) found._seen = new Set();
  const addImage = (url, w, h) => {
    const full = originalImageUrl(url, w, h);
    if (!found._seen.has('img:' + full)) {
      found._seen.add('img:' + full);
      found.images.push(full);
    }
  };
  const addVideo = (url) => {
    if (!found._seen.has('vid:' + url)) {
      found._seen.add('vid:' + url);
      found.videos.push(url);
    }
  };
  const addAudio = (url, mime) => {
    if (!found._seen.has('aud:' + url)) {
      found._seen.add('aud:' + url);
      found.audios.push({ url, mime: normalizeAudioMime(mime) });
    }
  };
  if (Array.isArray(node)) {
    // 对照 vids2api audio_results: node[29][0] -> [..., mime, ..., httpsUrl]
    if (Array.isArray(node[29]) && Array.isArray(node[29][0])) {
      const audio = node[29][0];
      if (typeof audio[3] === 'string' && audio[3].startsWith('https://')) {
        addAudio(audio[3], typeof audio[1] === 'string' ? audio[1] : 'audio/wav');
      }
    }
    // 对照 vids2api image_results: node[11][6] -> [key, httpsUrl, w, h, ...]
    if (Array.isArray(node[11]) && Array.isArray(node[11][6])) {
      const img = node[11][6];
      if (typeof img[1] === 'string' && img[1].startsWith('https://') && typeof img[2] === 'number' && typeof img[3] === 'number') {
        addImage(img[1], img[2], img[3]);
      }
    }
    // 对照 vids2api video_results: node[25][2] -> [..., ..., ..., ..., httpsUrl, w, h, ...]
    if (Array.isArray(node[25]) && Array.isArray(node[25][2])) {
      const clip = node[25][2];
      if (typeof clip[4] === 'string' && clip[4].startsWith('https://') && typeof clip[5] === 'number' && typeof clip[6] === 'number') {
        addVideo(clip[4]);
      }
    }
    // 兼容通用/精简单测响应节点结构
    if (typeof node[1] === 'string' && node[1].startsWith('https://') && typeof node[2] === 'number' && typeof node[3] === 'number') {
      addImage(node[1], node[2], node[3]);
    }
    if (typeof node[1] === 'string' && node[1].startsWith('audio/') && typeof node[3] === 'string' && node[3].startsWith('https://')) {
      addAudio(node[3], node[1]);
    }
    if (typeof node[4] === 'string' && node[4].startsWith('https://') && typeof node[5] === 'number' && typeof node[6] === 'number') {
      addVideo(node[4]);
    }
    for (const child of node) walkUrls(child, found);
  }
  return found;
}

function parseUpstreamError(text) {
  try {
    const body = JSON.parse(text);
    const rpcStatuses = {
      3: 'INVALID_ARGUMENT', 4: 'DEADLINE_EXCEEDED', 5: 'NOT_FOUND', 7: 'PERMISSION_DENIED',
      8: 'RESOURCE_EXHAUSTED', 9: 'FAILED_PRECONDITION', 13: 'INTERNAL', 14: 'UNAVAILABLE', 16: 'UNAUTHENTICATED',
    };
    if (Array.isArray(body) && typeof body[0] === 'number') {
      const st = rpcStatuses[body[0]] || `CODE_${body[0]}`;
      const detail = Array.isArray(body[2])
        ? body[2].find((d) => Array.isArray(d) && d[0] === 'type.googleapis.com/google.rpc.ErrorInfo')
        : null;
      const reason = Array.isArray(detail?.[1]) && typeof detail[1][0] === 'string' ? detail[1][0] : '';
      return reason ? `${st}/${reason}` : st;
    }
    if (body?.error?.status) return String(body.error.status);
  } catch {}
  return '';
}

const DETECT_EDITOR_URL_SCRIPT = `(() => {
  const cur = location.origin + location.pathname;
  if (/^https:\\/\\/docs\\.google\\.com\\/videos\\/(?:u\\/\\d+\\/)?d\\/[a-zA-Z0-9_-]+/.test(cur)) return cur;
  for (const a of document.querySelectorAll('a[href*="/videos/"]')) {
    const m = (a.href || '').match(/^https:\\/\\/docs\\.google\\.com\\/videos\\/(?:u\\/\\d+\\/)?d\\/[a-zA-Z0-9_-]+/);
    if (m) return m[0] + '/edit';
  }
  for (const el of document.querySelectorAll('.docs-homescreen-grid-item-thumbnail, .docs-homescreen-grid-item, .docs-homescreen-list-item')) {
    const raw = (el.getAttribute('style') || '') + ' ' + (el.outerHTML || '');
    const m = raw.match(/https:\\/\\/lh3\\.google\\.com\\/(?:u\\/\\d+\\/)?d\\/([a-zA-Z0-9_-]{20,})/);
    if (m) return 'https://docs.google.com/videos/d/' + m[1] + '/edit';
  }
  return '';
})()`;

export default ({ webProvider, buildCookieHeader, buildSapisidAuth }) =>
  webProvider({
    id: 'vids',
    webUrl: WEB_URL,
    googleIdentity: true,
    async readAccountInfo(ctx, { profileId, session }) {
      let { apiKey, serverToken, editorUrl } = session;
      if (!apiKey || !serverToken) {
        if (!editorUrl && ctx.webEval) {
          editorUrl = await ctx.webEval(profileId, WEB_URL, DETECT_EDITOR_URL_SCRIPT, { passive: true });
        }
        if (!editorUrl || !EDITOR_URL_RE.test(editorUrl)) return;
        const page = await ctx.webFetch(profileId, editorUrl, { redirect: 'follow' });
        if (!page.ok) return;
        ({ apiKey, serverToken } = extractBootstrap(page.text()));
      }
      const toInt = v => (typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v);
      const auth = buildSapisidAuth(session.cookies || [], DOCS_ORIGIN);
      const quota = async ([label, feature]) => {
        const url = GENAI_ORIGIN + '/v1/genai/quotaSummary?key=' + encodeURIComponent(apiKey);
        const body = JSON.stringify([null, 1, [9], feature]);
        let data = null;
        try {
          const res = await ctx.webFetch(profileId, url, {
            method: 'POST', redirect: 'error',
            headers: {
              Authorization: auth,
              Origin: GENAI_ORIGIN, 'X-Origin': DOCS_ORIGIN, 'X-Goog-AuthUser': String(session.authUser || '0'),
              'X-Server-Token': serverToken, 'Content-Type': 'application/json+protobuf',
            },
            body,
          });
          if (res.ok) data = res.json();
          else if ((res.status === 401 || res.status === 502) && ctx.webEval) throw Error('bridge fallback');
        } catch {
          if (!ctx.webEval) return;
          const r = await ctx.webEval(
            profileId,
            editorUrl || WEB_URL,
            `(async () => {
              const r = await fetch(${JSON.stringify(url)}, {
                method: 'POST',
                credentials: 'include',
                headers: {
                  Authorization: ${JSON.stringify(auth)},
                  'X-Goog-AuthUser': ${JSON.stringify(String(session.authUser || '0'))},
                  'X-Server-Token': ${JSON.stringify(serverToken)},
                  'Content-Type': 'application/json+protobuf',
                },
                body: ${JSON.stringify(body)},
              });
              return { status: r.status, text: await r.text() };
            })()`,
            { passive: true },
          );
          if (r?.status >= 200 && r?.status < 300) data = JSON.parse(r.text);
        }
        const window = data?.[0]?.[1];
        if (Array.isArray(window)) {
          return { label, total: toInt(window[0]), remaining: toInt(window[2]) };
        }
      };
      const features = Object.entries({ 图片: 205, 视频: 374, 语音: 254, 音乐: 242 });
      const quotas = [];
      for (const pair of features) {
        quotas.push(await quota(pair).catch(() => null));
      }
      return { quotas };
    },
    cookieDomains: ['.google.com', 'docs.google.com'],
    requiredCookies: [['SAPISID'], ['__Secure-3PAPISID']],
    async extractSession(ctx, { cookies, currentUrl, profileId, label }) {
      let editorUrl = EDITOR_URL_RE.test(String(currentUrl || '')) ? currentUrl : '';
      if (!editorUrl && profileId && ctx?.store?.read) {
        const prev = (ctx.store.read('ext-accounts/vids') || []).find((a) => a.profileId === profileId);
        if (EDITOR_URL_RE.test(String(prev?.session?.editorUrl || ''))) {
          editorUrl = prev.session.editorUrl;
        }
      }
      return {
        label: label || 'Google Vids 账号',
        session: { cookies, editorUrl, docId: extractDocId(editorUrl), authUser: '0' },
      };
    },
    async discoverModels(ctx, account) {
      const info = await this.readAccountInfo(ctx, account);
      const quotas = new Map((info?.quotas || []).filter(q => Number.isSafeInteger(q?.remaining) &&
        Number.isSafeInteger(q.total) && q.total >= q.remaining && q.remaining > 0).map(q => [q.label, q.remaining]));
      return [
        { id: 'vids-image', category: 'image' },
        { id: 'vids-video', category: 'video' },
        { id: 'vids-speech', category: 'speech' },
        { id: 'vids-music', category: 'music' },
      ].filter((_, i) => quotas.has(['图片', '视频', '语音', '音乐'][i])).map(m => ({ ...m, source: 'capability' }));
    },
    async execute(ctx, { kind, model, body, account, profileId, saveSession, task, remote }) {
      const pid = profileId || account?.profileId || '';
      const session = account?.session || {};
      const cookieHeader = buildCookieHeader(session.cookies || []);
      const authUser = String(session.authUser || '0');
      const hasWebFetch = Boolean(pid && typeof ctx?.webFetch === 'function');
      const hasWebEval = Boolean(pid && typeof ctx?.webEval === 'function');
      const hasWebTransport = hasWebFetch || hasWebEval;

      let { apiKey, serverToken, editorUrl, docId, flags } = session;
      docId = docId || extractDocId(editorUrl);

      const fetchEditorHtml = async (targetUrl) => {
        if (hasWebFetch) {
          try {
            const res = await ctx.webFetch(pid, targetUrl, { redirect: 'follow' });
            if (res.ok) return res.text();
            if ((res.status === 401 || res.status === 502) && hasWebEval) {
              throw Error('bridge fallback');
            }
            throw Error('无法访问 Google Vids 编辑页 HTTP ' + res.status);
          } catch (err) {
            if (!hasWebEval) throw err;
          }
        }
        if (hasWebEval) {
          const r = await ctx.webEval(
            pid,
            targetUrl,
            `(async () => {
              const r = await fetch(${JSON.stringify(targetUrl)}, { credentials: 'include' });
              return { status: r.status, text: await r.text() };
            })()`,
          );
          if (r?.status >= 200 && r?.status < 300 && r.text) return r.text;
          throw Error('无法访问 Google Vids 编辑页 HTTP ' + (r?.status || 502));
        }
        const page = await fetch(targetUrl, {
          headers: { Cookie: cookieHeader, 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(20000),
        });
        if (!page.ok) throw Error('无法访问 Google Vids 编辑页 HTTP ' + page.status);
        return page.text();
      };

      const ensureEditorUrl = async () => {
        if (EDITOR_URL_RE.test(String(editorUrl || ''))) return editorUrl;
        if (hasWebEval) {
          const detected = await ctx.webEval(pid, WEB_URL, DETECT_EDITOR_URL_SCRIPT).catch(() => '');
          if (EDITOR_URL_RE.test(String(detected || ''))) {
            editorUrl = detected;
            docId = extractDocId(editorUrl);
            return editorUrl;
          }
        }
        throw Error('请先在 Vids 网页窗口打开或新建一个 Vids 文档编辑页，再点击「同步登录态」');
      };

      const bootstrap = async () => {
        const target = await ensureEditorUrl();
        const html = await fetchEditorHtml(target);
        const boot = extractBootstrap(html);
        apiKey = boot.apiKey;
        serverToken = boot.serverToken;
        flags = boot.flags;
        docId = extractDocId(target) || docId;
        saveSession?.({ apiKey, serverToken, editorUrl: target, docId, flags });
      };

      if (!apiKey || !serverToken || (hasWebTransport && (!docId || !flags))) {
        await bootstrap();
      }

      const genaiRequest = async (method, path, payload, timeoutMs = 60000) => {
        const url = `${GENAI_ORIGIN}${path}?key=${encodeURIComponent(apiKey)}`;
        const auth = buildSapisidAuth(session.cookies || [], DOCS_ORIGIN);
        const bodyStr = payload !== undefined && payload !== null ? JSON.stringify(payload) : undefined;
        const reqHeaders = {
          Authorization: auth,
          Origin: GENAI_ORIGIN,
          Referer: GENAI_ORIGIN + '/',
          'X-Origin': DOCS_ORIGIN,
          'X-Goog-AuthUser': authUser,
          'X-Server-Token': serverToken,
          'Content-Type': 'application/json+protobuf',
          Accept: '*/*',
        };
        if (hasWebFetch) {
          try {
            const res = await ctx.webFetch(pid, url, {
              method,
              redirect: 'error',
              headers: reqHeaders,
              ...(bodyStr !== undefined ? { body: bodyStr } : {}),
            });
            if (res.ok) return { ok: true, status: res.status, text: res.text(), json: () => res.json() };
            if ((res.status === 401 || res.status === 502) && hasWebEval) {
              throw Error('bridge fallback');
            }
            return { ok: false, status: res.status, text: res.text() };
          } catch (err) {
            if (!hasWebEval) throw err;
          }
        }
        if (hasWebEval) {
          const r = await ctx.webEval(
            pid,
            editorUrl || WEB_URL,
            `(async () => {
              const init = {
                method: ${JSON.stringify(method)},
                credentials: 'include',
                headers: {
                  Authorization: ${JSON.stringify(auth)},
                  'X-Goog-AuthUser': ${JSON.stringify(authUser)},
                  'X-Server-Token': ${JSON.stringify(serverToken)},
                  'Content-Type': 'application/json+protobuf',
                },
              };
              const bodyStr = ${JSON.stringify(bodyStr ?? null)};
              if (bodyStr !== null) init.body = bodyStr;
              const resp = await fetch(${JSON.stringify(url)}, init);
              return { status: resp.status, text: await resp.text() };
            })()`,
          );
          const status = Number(r?.status || 502);
          const text = String(r?.text || '');
          return { ok: status >= 200 && status < 300, status, text, json: () => JSON.parse(text) };
        }
        const r = await fetch(url, {
          method,
          headers: { ...reqHeaders, Cookie: cookieHeader },
          ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await r.text();
        return { ok: r.ok, status: r.status, text, json: () => JSON.parse(text) };
      };

      const downloadMedia = async (url, fallbackMime = 'audio/wav') => {
        if (hasWebFetch) {
          try {
            const res = await ctx.webFetch(pid, url, {
              method: 'GET',
              redirect: 'follow',
              headers: { Referer: DOCS_ORIGIN + '/' },
            });
            if (res.ok) {
              return {
                ok: true,
                buffer: res.buffer(),
                contentType: normalizeAudioMime(res.headers?.['content-type'] || fallbackMime),
              };
            }
            if ((res.status === 401 || res.status === 502) && hasWebEval) {
              throw Error('bridge fallback');
            }
          } catch (err) {
            if (!hasWebEval) return { ok: false };
          }
        }
        if (hasWebEval) {
          const r = await ctx.webEval(
            pid,
            editorUrl || WEB_URL,
            `(async () => {
              const resp = await fetch(${JSON.stringify(url)}, { credentials: 'include' });
              if (!resp.ok) return { status: resp.status, b64: '' };
              const buf = new Uint8Array(await resp.arrayBuffer());
              let bin = '';
              const chunk = 0x8000;
              for (let i = 0; i < buf.length; i += chunk) {
                bin += String.fromCharCode(...buf.subarray(i, i + chunk));
              }
              return { status: resp.status, contentType: resp.headers.get('content-type') || '', b64: btoa(bin) };
            })()`,
          );
          if (r?.status >= 200 && r?.status < 300 && r.b64) {
            return {
              ok: true,
              buffer: Buffer.from(r.b64, 'base64'),
              contentType: normalizeAudioMime(r.contentType || fallbackMime),
            };
          }
          return { ok: false };
        }
        const dl = await fetch(url, {
          headers: { Cookie: cookieHeader, Referer: DOCS_ORIGIN + '/' },
          signal: AbortSignal.timeout(30000),
        });
        if (!dl.ok) return { ok: false };
        return {
          ok: true,
          buffer: Buffer.from(await dl.arrayBuffer()),
          contentType: normalizeAudioMime(dl.headers.get('content-type') || fallbackMime),
        };
      };

      const isMusic = model === 'vids-music' || kind === 'audio';
      const isSpeech = model === 'vids-speech' || kind === 'speech';
      const isVideo = model === 'vids-video' || kind === 'video';

      const parseMedia = async (rawJson) => {
        const media = walkUrls(rawJson);
        const expected = isVideo ? media.videos : isSpeech || isMusic ? media.audios : media.images;
        if (!expected.length) {
          return { status: 200, state: 'failed', body: { status: 'failed', error: 'Vids 未返回可用媒体' } };
        }
        if (isSpeech && media.audios.length) {
          const dl = await downloadMedia(media.audios[0].url, media.audios[0].mime);
          if (dl.ok) {
            return { status: 200, audio: dl.buffer.toString('base64'), content_type: dl.contentType };
          }
          return { status: 502, body: { error: 'Google Vids 语音音频下载失败' } };
        }
        let audios = media.audios.map((a) => a.url);
        if (isMusic && hasWebTransport && media.audios.length) {
          audios = await Promise.all(
            media.audios.map(async (a) => {
              const dl = await downloadMedia(a.url, a.mime);
              return dl.ok ? `data:${dl.contentType};base64,${dl.buffer.toString('base64')}` : a.url;
            }),
          );
        }
        return {
          status: 200,
          state: 'succeeded',
          body: {
            status: 'succeeded',
            images: media.images,
            videos: media.videos,
            audios,
          },
        };
      };

      if (task && remote) {
        let pr = await genaiRequest('GET', `/v1/operations/${encodeURIComponent(remote)}`, null, 20000);
        if (pr.status === 401 && editorUrl) {
          await bootstrap();
          pr = await genaiRequest('GET', `/v1/operations/${encodeURIComponent(remote)}`, null, 20000);
        }
        if (!pr.ok) return { status: pr.status, body: { error: '查询 Vids 任务失败 HTTP ' + pr.status } };
        const data = pr.json();
        const done = Boolean(data?.[2]);
        if (!done) return { status: 200, state: 'processing', remote, body: { status: 'processing' } };
        return parseMedia(data);
      }

      const prompt = String(body?.prompt || body?.input || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供提示词' } };

      let conversationId = null;
      if (hasWebTransport) {
        try {
          let sr = await genaiRequest('POST', '/v1/genai/getSettings', [[9, 9], 9], 20000);
          if (sr.status === 401 && editorUrl) {
            await bootstrap();
            sr = await genaiRequest('POST', '/v1/genai/getSettings', [[9, 9], 9], 20000);
          }
          if (sr.ok) {
            const settings = sr.json();
            if (settings?.[1]?.[0] === true || settings?.[1]?.[0] === 1) {
              conversationId = randomUUID().replace(/-/g, '');
            }
          }
        } catch {}
      }

      let payload;
      if (isSpeech) {
        const voice = typeof body?.voice === 'string' && PRESET_VOICES.has(body.voice) ? body.voice : 'Puck';
        payload = buildTextRequest(docId, flags, prompt, { conversationId });
        payload[0] = 254;
        payload[2][11] = [16, 0];
        payload[4] = [...Array(25).fill(null), [voice]];
        payload[5] = flagEnabled(flags, 'docs-egqe') ? [1] : null;
      } else if (isMusic) {
        const musicPrompt = body?.instrumental === false ? prompt : 'Instrumental, no lyrics or vocals. ' + prompt;
        payload = buildTextRequest(docId, flags, musicPrompt, { conversationId });
        payload[0] = 242;
        payload[2][11] = [77, 0];
        payload[4] = null;
        payload[5] = flagEnabled(flags, 'flix-emgqr') ? [1, null, [[null, '1', 1251]]] : null;
      } else if (isVideo) {
        const rawSec = Number(body?.seconds ?? body?.duration ?? 3);
        const seconds = Number.isInteger(rawSec) && rawSec >= 3 && rawSec <= 15 ? rawSec : 3;
        const sizeStr = String(body?.size || '');
        const resolution = sizeStr.includes('1080') ? '1080p' : '720p';
        const orientation =
          sizeStr === '720x1280' || sizeStr === '1080x1920' || body?.aspect_ratio === '9:16'
            ? 'portrait'
            : 'landscape';
        const shotMode = VIDEO_SHOTS[body?.shot_mode] !== undefined ? body.shot_mode : 'auto';
        payload = buildTextRequest(docId, flags, prompt, {
          seconds,
          resolution,
          orientation,
          shotMode,
          conversationId,
        });
      } else {
        const aspect = IMAGE_ASPECTS[String(body?.aspect_ratio || '1:1').toLowerCase()] ?? 1;
        const style = IMAGE_STYLES[String(body?.style || 'auto').toLowerCase()] ?? 0;
        const rawCount = Number(body?.n || 1);
        const count = Number.isInteger(rawCount) && rawCount >= 1 && rawCount <= 4 ? rawCount : 1;
        payload = buildTextRequest(docId, flags, prompt, { conversationId });
        payload[0] = 205;
        payload[2][11] = [4, 0];
        payload[4] = [[style, count, null, aspect]];
        payload[5] = [1];
      }

      const gr = await genaiRequest('POST', '/v1/genai/generate', payload, 120000);
      if (!gr.ok) {
        const detail = parseUpstreamError(gr.text);
        return {
          status: gr.status,
          body: { error: `Google Vids 生成失败 HTTP ${gr.status}${detail ? ` (${detail})` : ''}` },
        };
      }
      const data = gr.json();
      const opName =
        typeof data?.[0] === 'string' && data[0].includes('operations/')
          ? data[0].split('operations/').pop()
          : null;
      if (opName && ['image', 'video', 'audio'].includes(kind)) {
        return { status: 200, state: 'processing', remote: opName, body: { status: 'processing', id: opName } };
      }
      if (opName && isSpeech) {
        const deadline = Date.now() + 90000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1500));
          const pr = await genaiRequest('GET', `/v1/operations/${encodeURIComponent(opName)}`, null, 20000);
          if (!pr.ok) return { status: pr.status, body: { error: '查询 Vids 语音任务失败 HTTP ' + pr.status } };
          const opData = pr.json();
          if (opData?.[2]) return parseMedia(opData);
        }
        return { status: 504, body: { error: 'Google Vids 语音生成超时' } };
      }
      return parseMedia(data);
    },
  });
