import { resolveWaaSidecarConfig, forwardToWaaSidecar } from './waa-bridge.mjs';
import {
  executeViaChromeCdp,
  executeInteractionViaChromeCdp,
  openChromeLogin,
  checkChromeSession,
  removeChromeProfile,
  resolveChromeProfileDir,
} from './chrome-driver.mjs';

/**
 * Google AI Studio 纯 Node + Electron 真 Chromium 网络栈原生插件。
 *
 * 严格区分双轨计费边界：
 * 1. 订阅通道（默认优先，网页登录 https://aistudio.google.com/）：消耗 Google AI Plus/Pro/Ultra 订阅额度，
 *    支持用户显式配置本机回环 WAA Sidecar（waa-config / AISTUDIO_WAA_URL），绝不静默回退至按量付费 API Key；
 * 2. 官方 API Key 通道（显式按量付费入口）：指向 https://generativelanguage.googleapis.com/v1beta/openai。
 */
const WEB_URL = 'https://aistudio.google.com/';
const DEFAULT_API_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const RPC_BASE = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService';

// 解析 MakerSuite 的模型行，不能把描述、示例中的另一个模型名当作授权记录。
export function studioModels(payload, benefit) {
  if (!Array.isArray(payload?.[0])) return [];
  const models = new Map();
  for (const row of payload[0]) {
    if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^models\/(gemini|gemma|imagen|veo|lyria)-[a-z0-9.-]+$/i.test(row[0])) continue;
    if (!Array.isArray(row[7]) || !row[7].includes('generateContent')) continue;
    const modes = row[82] ?? [];
    if (!Array.isArray(modes) || !modes.every(Number.isInteger)) continue;
    const tier = benefit?.[0];
    if (modes.length && !modes.some(m => (m === 3 && (tier === 1 || tier === 2)) || (m === 4 && tier === 2))) continue;
    if ((row[95] === true || row[95] === 1) && !([1, 2].includes(tier) && [true, 1].includes(benefit?.[2]))) continue;
    const id = row[0].slice(7).toLowerCase();
    const category = /image|imagen|nano-banana/.test(id)
      ? 'image'
      : /veo|video|omni/.test(id)
        ? 'video'
        : /lyria|music/.test(id)
          ? 'music'
          : /tts|speech/.test(id)
            ? 'speech'
            : /transcribe/.test(id)
              ? 'transcribe'
              : 'text';
    models.set(id, { id, category, billingChannel: 'subscription' });
  }
  return [...models.values()];
}

export function extractStudioApiKey(html) {
  const m = String(html || '').match(/"WIu0Nc"\s*:\s*"(AIza[0-9A-Za-z_-]{30,})"/);
  return m ? m[1] : '';
}

export function extractStudioEmail(html) {
  const m = String(html || '').match(/"oPEP7c"\s*:\s*"([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})"/i);
  return m ? m[1].toLowerCase() : '';
}

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

function googleDotCookies(cookies = []) {
  return (cookies || []).filter((c) => {
    if (!c?.name || c.value === undefined) return false;
    if (String(c.name).startsWith('__Host-')) return false;
    const d = String(c.domain || '').toLowerCase();
    return !d || d === '.google.com' || d === 'google.com' || d === 'aistudio.google.com';
  });
}

// JSON+protobuf Part：文本在 field 2（索引 1），内联媒体在 field 3（索引 2）。
// 依据 gateways/AIStudio2API encodePartWithNames 与 docs/protocol.md「Content、Part 与 system」。
function encodeStudioTextPart(text) {
  return [null, String(text ?? '')];
}

function encodeStudioInlinePart(mime, data) {
  return [null, null, [String(mime || 'application/octet-stream'), String(data || '')]];
}

function trimStudioWire(wire) {
  const out = Array.isArray(wire) ? wire.slice() : [];
  while (out.length && out[out.length - 1] == null) out.pop();
  return out;
}

function encodeStudioGenerationConfig(kind, body) {
  const modalities =
    kind === 'generate' || kind === 'image'
      ? [2]
      : kind === 'speech'
        ? [3]
        : kind === 'audio' || kind === 'music'
          ? [1, 3]
          : [1];
  const wire = new Array(kind === 'speech' ? 16 : 15).fill(null);
  if (kind === 'speech') {
    wire[4] = 1;
    wire[5] = 0.95;
    wire[6] = 64;
  }
  wire[14] = modalities;
  if (kind === 'speech') {
    const voice = String(body?.voice || 'Kore').trim() || 'Kore';
    wire[15] = [[[voice]]];
  }
  return trimStudioWire(wire);
}

function encodeStudioSafety(kind) {
  if (['generate', 'image', 'speech', 'audio', 'music', 'transcribe'].includes(kind)) return null;
  return [
    [null, null, 7, 5],
    [null, null, 8, 5],
    [null, null, 9, 5],
    [null, null, 10, 5],
  ];
}

function encodeStudioContents(prompt, kind, body) {
  const parts = [encodeStudioTextPart(prompt)];
  if (kind === 'transcribe' && body?.file) {
    parts.push(encodeStudioInlinePart(body.content_type || 'audio/wav', body.file));
  }
  return [[parts, 'user']];
}

// 根消息：idx 0 模型、1 contents、2 safety、3 generationConfig、4 WAA proof、10 非续写标志 1。
// 语音合成模型（尤其 gemini-3.1-flash-tts-preview）在 MakerSuite 上要求精简 4 槽位（不含 idx 10）。
export function buildStudioGeneratePayload(model, prompt, kind, body) {
  const fullModel = String(model || '').startsWith('models/') ? String(model) : 'models/' + model;
  if (kind === 'speech') {
    return [
      fullModel,
      encodeStudioContents(prompt, kind, body),
      null,
      encodeStudioGenerationConfig(kind, body),
    ];
  }
  const wire = [
    fullModel,
    encodeStudioContents(prompt, kind, body),
    encodeStudioSafety(kind),
    encodeStudioGenerationConfig(kind, body),
    null,
    null,
    null,
    null,
    null,
    null,
    1,
  ];
  return trimStudioWire(wire);
}

function pcmWave(bytes, format) {
  const rate = Number(/rate\s*=\s*(\d+)/i.exec(format)?.[1] || 24000);
  const channels = Number(/channels\s*=\s*(\d+)/i.exec(format)?.[1] || 1);
  if (rate < 8000 || rate > 192000 || ![1, 2].includes(channels) || bytes.length % (channels * 2))
    throw Error('不支持的 PCM 参数');
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(bytes.length + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(bytes.length, 40);
  return Buffer.concat([header, bytes]);
}

function sniffBase64MediaMime(b64) {
  if (typeof b64 !== 'string' || b64.length < 24 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(b64.slice(0, 64))) return '';
  try {
    const head = Buffer.from(b64.slice(0, 48), 'base64');
    if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
    if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return 'video/webm';
    if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return 'image/png';
    if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
    if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    if (head.length >= 12 && head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WAVE') return 'audio/wav';
    if (head.length >= 3 && (head.subarray(0, 3).toString('ascii') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  } catch {}
  return '';
}

export function decodeStudio(raw, kind) {
  const parsed = JSON.parse(raw.replace(/^\)\]\}'\s*/, ''));
  const images = [], audio = [], videos = [];
  let text = '', format = '', seenTextPart = false, streamError = '';
  function accept(part) {
    if (part?.[12] || part?.thought) return;
    const content = part?.text ?? part?.[1];
    if (typeof content === 'string') {
      seenTextPart = true;
      text += content;
    }
    const blob = part?.inlineData || part?.[2];
    const mime = String(blob?.mimeType || blob?.[0] || '').toLowerCase();
    const data = blob?.data || blob?.[1];
    if (typeof data !== 'string' || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) return;
    if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) images.push('data:' + mime + ';base64,' + data);
    if (/^video\/(mp4|webm)$/.test(mime)) videos.push('data:' + mime + ';base64,' + data);
    if (/^audio\/(pcm|l16|wav|mpeg|ogg)(;|$)/.test(mime)) {
      if (format && format !== mime) throw Error('音频格式发生变化');
      format = mime;
      audio.push(Buffer.from(data, 'base64'));
    }
  }
  for (const frame of Array.isArray(parsed?.[0]) ? parsed[0] : []) {
    const parts = frame?.[0]?.[0]?.[0]?.[0];
    if (Array.isArray(parts)) parts.forEach(accept);
  }
  for (const frame of Array.isArray(parsed) ? parsed : [parsed]) {
    const parts = frame?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) parts.forEach(accept);
  }
  // 兼容 Interactions API（CreateInteractionStream）二进制载荷与流尾错误帧
  if (Array.isArray(parsed) && parsed.length >= 2 && Array.isArray(parsed[1]) && typeof parsed[1][1] === 'string') {
    streamError = parsed[1][1];
  }
  if ((kind === 'video' || kind === 'image' || kind === 'generate' || kind === 'audio' || kind === 'music') &&
      !images.length && !videos.length && !audio.length) {
    const walk = (node) => {
      if (!node) return;
      if (typeof node === 'string' && node.length > 512) {
        const mime = sniffBase64MediaMime(node);
        if (mime.startsWith('image/')) images.push('data:' + mime + ';base64,' + node);
        else if (mime.startsWith('video/')) videos.push('data:' + mime + ';base64,' + node);
        else if (mime.startsWith('audio/')) {
          format = format || mime;
          audio.push(Buffer.from(node, 'base64'));
        }
        return;
      }
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
      }
    };
    walk(parsed?.[0]);
  }
  if (kind === 'video') {
    if (!videos.length) throw Error(streamError || '没有返回生成视频');
    return { status: 200, state: 'succeeded', body: { status: 'succeeded', videos, data: videos.map((url) => ({ url })) } };
  }
  if (kind === 'image' || kind === 'generate') {
    if (!images.length) throw Error(streamError || '没有返回生成图片');
    return { status: 200, state: 'succeeded', body: { status: 'succeeded', images, data: images.map((url) => ({ url })) } };
  }
  if (kind === 'audio' || kind === 'music') {
    const bytes = Buffer.concat(audio);
    if (!bytes.length) throw Error(streamError || '没有返回生成音乐');
    const pcm = /^audio\/(pcm|l16)(;|$)/.test(format);
    const mime = pcm ? 'audio/wav' : (format.split(';')[0] || 'audio/mpeg');
    const b64 = (pcm ? pcmWave(bytes, format) : bytes).toString('base64');
    const dataUrl = 'data:' + mime + ';base64,' + b64;
    return {
      status: 200,
      state: 'succeeded',
      audio: b64,
      content_type: mime,
      body: { status: 'succeeded', audios: [dataUrl], ...(text.trim() ? { text: text.trim() } : {}) },
    };
  }
  if (kind === 'speech') {
    const bytes = Buffer.concat(audio);
    if (!bytes.length) throw Error(streamError || '没有返回语音');
    const pcm = /^audio\/(pcm|l16)(;|$)/.test(format);
    return { status: 200, audio: (pcm ? pcmWave(bytes, format) : bytes).toString('base64'),
      content_type: pcm ? 'audio/wav' : format.split(';')[0] };
  }
  if (kind === 'transcribe' && seenTextPart) return { text };
  if (!text.trim()) throw Error(streamError || '没有返回文本');
  return { text };
}

// 只接受同一分区默认账号“当前方案”紧邻的明确名称，忽略升级广告和推荐套餐。
async function currentPlan(ctx, profileId, account, buildCookieHeader) {
  let res = null;
  if (account?.session?.cookies?.length && resolveChromeProfileDir(ctx, account?.id, profileId) && buildCookieHeader) {
    const cookieHdr = buildCookieHeader(googleDotCookies(account.session.cookies));
    if (cookieHdr) {
      const r = await fetch('https://one.google.com/u/0/home', {
        headers: { Accept: 'text/html', Cookie: cookieHdr, 'User-Agent': CHROME_UA },
        redirect: 'manual',
        signal: AbortSignal.timeout(4500),
      }).catch(() => null);
      if (r?.ok) {
        const html = await r.text();
        res = { ok: true, url: r.url, text: () => html };
      }
    }
  }
  if (!res && ctx?.webFetch) {
    res = await ctx.webFetch(profileId, 'https://one.google.com/u/0/home', {
      headers: { Accept: 'text/html' }, redirect: 'error',
    });
  }
  if (!res?.ok || (res.url && new URL(res.url).origin !== 'https://one.google.com')) return;
  const text = res.text().replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .split(/<[^>]*>/).map(t => t.replace(/&nbsp;|\s+/g, ' ').trim()).filter(Boolean);
  const markers = text.flatMap((t, i) => /^(当前方案|目前的方案|目前方案|当前套餐|Current plan|Your current plan)$/i.test(t) ? [i] : []);
  if (markers.length !== 1) return;
  const i = markers[0] + 1;
  const plan = text[i] === 'Google AI' ? 'Google AI ' + text[i + 1] : text[i];
  if (/^Google AI (Plus|Pro|Ultra)$/.test(plan)) return plan;
}

function newVisitId() {
  return 'v1_' + Buffer.from(globalThis.crypto.randomUUID()).toString('base64');
}

function appendVarint(out, n) {
  let v = BigInt.asUintN(64, BigInt(n));
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
}

function encodeJspbFieldsBase64(fields) {
  if (!Array.isArray(fields)) return '';
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field == null) continue;
    const num = BigInt(i + 1);
    if (typeof field === 'string') {
      const bytes = Buffer.from(field, 'utf8');
      appendVarint(out, (num << 3n) | 2n);
      appendVarint(out, bytes.length);
      for (const b of bytes) out.push(b);
    } else if (typeof field === 'boolean') {
      appendVarint(out, num << 3n);
      appendVarint(out, field ? 1 : 0);
    } else if (typeof field === 'number' && Number.isInteger(field)) {
      appendVarint(out, num << 3n);
      appendVarint(out, field);
    }
  }
  return out.length ? Buffer.from(out).toString('base64') : '';
}

const WAA_CREATE_URL = 'https://waa-pa.clients6.google.com/$rpc/google.internal.waa.v1.Waa/Create';
const WAA_REQUEST_KEY = 'lmnUSbltwc5ULv48iKLX';

// 在 Electron 真 Chromium aistudio.google.com 页面上下文内执行 WAA/Create -> BotGuard VM -> snapshot proof -> GenerateContent。
// 依据重构前 gateways/AIStudio2API/docs/protocol.md 第 3 节与 internal/waa/challenge.go + runtime.go (159e93a5)。
function buildStudioWaaGenerateScript({ rpcUrl, headers, payload, prompt, apiKey, auth, forceFreshVm = false }) {
  return `(async () => {
    const WAA_URL = ${JSON.stringify(WAA_CREATE_URL)};
    const WAA_KEY = ${JSON.stringify(WAA_REQUEST_KEY)};
    const RPC_URL = ${JSON.stringify(rpcUrl)};
    const BASE_HEADERS = ${JSON.stringify(headers)};
    const PAYLOAD = ${JSON.stringify(payload)};
    const PROMPT = ${JSON.stringify(String(prompt || ''))};
    const API_KEY = ${JSON.stringify(String(apiKey || ''))};
    const AUTH = ${JSON.stringify(String(auth || ''))};
    const FORCE_FRESH = ${JSON.stringify(Boolean(forceFreshVm))};

    const sha256Hex = async (text) => {
      const buf = new TextEncoder().encode(text);
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
      return [...hash].map((b) => b.toString(16).padStart(2, '0')).join('');
    };

    const resolveWaaKey = async () => {
      if (window.__pgWaaApiKey) return window.__pgWaaApiKey;
      const html = document.documentElement?.innerHTML || '';
      const fromHtml = html.match(/waa-pa\.clients6\.google\.com[\s\S]{0,600}?(AIza[0-9A-Za-z_-]{30,})/)?.[1];
      if (fromHtml) {
        window.__pgWaaApiKey = fromHtml;
        return fromHtml;
      }
      const scriptUrls = [
        ...new Set([
          ...[...document.querySelectorAll('script[src]')].map((s) => s.src),
          ...performance.getEntriesByType('resource').map((e) => e.name),
        ]),
      ].filter((u) => /\\.js(\\?|$)|gstatic\\.com|aistudio\\.google\\.com|\\/m=/.test(u));
      for (const u of scriptUrls.slice(0, 50)) {
        try {
          const txt = await (await fetch(u)).text();
          const idx = txt.indexOf(WAA_KEY);
          if (idx >= 0) {
            const slice = txt.slice(Math.max(0, idx - 600), idx + 600);
            const km = slice.match(/AIza[0-9A-Za-z_-]{30,}/);
            if (km) {
              window.__pgWaaApiKey = km[0];
              return km[0];
            }
            const anyKey = txt.match(/AIza[0-9A-Za-z_-]{30,}/);
            if (anyKey) {
              window.__pgWaaApiKey = anyKey[0];
              return anyKey[0];
            }
          }
          const m2 = txt.match(/waa-pa\\.clients6\\.google\\.com[\\s\\S]{0,400}?(AIza[0-9A-Za-z_-]{30,})/);
          if (m2) {
            window.__pgWaaApiKey = m2[1];
            return m2[1];
          }
        } catch {}
      }
      return API_KEY;
    };

    const loadScriptUrl = (url) => new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = url;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('加载 WAA 解释器脚本失败'));
      (document.head || document.documentElement).appendChild(s);
    });

    const initWaaVm = async () => {
      const waaKey = await resolveWaaKey();
      const waaHeaders = {
        Accept: '*/*',
        'Content-Type': 'application/json+protobuf',
        Authorization: AUTH,
        'x-goog-authuser': '0',
        'x-user-agent': 'grpc-web-javascript/0.1',
        ...(waaKey ? { 'x-goog-api-key': waaKey } : {}),
      };
      const wr = await fetch(WAA_URL, {
        method: 'POST',
        credentials: 'include',
        headers: waaHeaders,
        body: JSON.stringify([WAA_KEY]),
      });
      const wText = await wr.text();
      if (!wr.ok) throw new Error('Waa/Create 返回 HTTP ' + wr.status);
      const outer = JSON.parse(wText.replace(/^\\)\\]\\}'\\s*/, ''));
      let fields = null;
      if (typeof outer?.[1] === 'string' && outer[1]) {
        const raw = atob(outer[1]);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = (raw.charCodeAt(i) + 97) & 0xff;
        fields = JSON.parse(new TextDecoder('utf-8').decode(bytes));
      } else if (Array.isArray(outer?.[0])) {
        fields = outer[0];
      }
      if (!Array.isArray(fields) || fields.length < 6) throw new Error('Waa/Create challenge 字段不足');
      const pickStr = (v) => (typeof v === 'string' ? v : Array.isArray(v) ? v.find((x) => typeof x === 'string' && x) || '' : '');
      const interpJs = pickStr(fields[1]);
      const interpPath = pickStr(fields[2]);
      const interpHash = pickStr(fields[3]);
      const program = pickStr(fields[4]);
      const globalName = pickStr(fields[5]);
      if (!program || !globalName) throw new Error('Waa/Create challenge 缺少 program 或 globalName');

      if (!window[globalName] || typeof window[globalName]?.a !== 'function') {
        if (interpJs) {
          (0, eval)(interpJs);
        } else {
          const url = interpPath
            ? (interpPath.startsWith('http') ? interpPath : 'https:' + interpPath.replace(/^https?:/, ''))
            : ('https://www.google.com/js/bg/' + interpHash + '.js');
          await loadScriptUrl(url);
        }
      }
      const bgObj = window[globalName];
      if (!bgObj || typeof bgObj.a !== 'function') throw new Error('WAA 解释器未暴露全局入口 ' + globalName);

      const snapshotFn = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WAA VM 初始化超时')), 15000);
        try {
          bgObj.a(
            program,
            (snap) => {
              clearTimeout(timer);
              if (typeof snap !== 'function') reject(new Error('WAA 解释器未返回 snapshot 函数'));
              else resolve(snap);
            },
            true,
            undefined,
            () => {},
            [],
            undefined,
            false,
            undefined,
          );
        } catch (err) {
          clearTimeout(timer);
          reject(err);
        }
      });
      window.__pgWaaVm = { snapshot: snapshotFn, createdAt: Date.now() };
      return snapshotFn;
    };

    const takeProof = async (snap, digest) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WAA snapshot 超时')), 12000);
      try {
        snap(
          (val) => {
            clearTimeout(timer);
            const proof = typeof val === 'string' ? val : String(val || '');
            if (!proof) reject(new Error('WAA proof 为空'));
            else resolve(proof);
          },
          [{ content: digest }, undefined, undefined, undefined],
        );
      } catch (err) {
        clearTimeout(timer);
        reject(err);
      }
    });

    let proofError = '';
    try {
      if (FORCE_FRESH || !window.__pgWaaVm || Date.now() - (window.__pgWaaVm.createdAt || 0) > 20 * 60_000) {
        window.__pgWaaVm = null;
      }
      const snap = window.__pgWaaVm?.snapshot || (await initWaaVm());
      const digest = await sha256Hex(PROMPT);
      const proof = await takeProof(snap, digest);
      while (PAYLOAD.length < 5) PAYLOAD.push(null);
      PAYLOAD[4] = proof;
    } catch (e) {
      window.__pgWaaVm = null;
      proofError = e?.message || String(e);
    }

    const r = await fetch(RPC_URL, {
      method: 'POST',
      credentials: 'include',
      headers: BASE_HEADERS,
      body: JSON.stringify(PAYLOAD),
    });
    return { status: r.status, text: await r.text(), proofAttached: Boolean(PAYLOAD[4]), proofError };
  })()`;
}

async function catalog(buildSapisidAuth, buildCookieHeader, ctx, account, method, params, apiKey, extraHeaders = {}) {
  const auth = buildSapisidAuth(account.session?.cookies || [], 'https://aistudio.google.com');
  const url = `${RPC_BASE}/${method}`;
  const headers = {
    Accept: '*/*',
    'Content-Type': 'application/json+protobuf',
    Authorization: auth,
    'x-goog-authuser': '0',
    'x-user-agent': 'grpc-web-javascript/0.1',
    ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
    ...extraHeaders,
  };
  const body = JSON.stringify(params);
  // 隔离正版 Chrome 登录的账号：Cookie 存储在 account.session.cookies 中，不走空 Electron 分区，直接携带 Cookie 调目录 RPC。
  if (account?.session?.cookies?.length && resolveChromeProfileDir(ctx, account?.id, account?.profileId) && buildCookieHeader) {
    const cookieHdr = buildCookieHeader(googleDotCookies(account.session.cookies));
    if (cookieHdr) {
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          Cookie: cookieHdr,
          'User-Agent': CHROME_UA,
          Origin: 'https://aistudio.google.com',
          Referer: 'https://aistudio.google.com/',
        },
        body,
        signal: AbortSignal.timeout(8000),
      }).catch(() => null);
      if (r) {
        const text = await r.text();
        return { ok: r.ok, status: r.status, text: () => text };
      }
    }
  }
  try {
    const res = await ctx.webFetch(account.profileId, url, {
      method: 'POST',
      headers: {
        ...headers,
        Origin: 'https://aistudio.google.com',
        Referer: 'https://aistudio.google.com/',
      },
      body,
    });
    if (res?.status && ((res.status !== 401 && res.status !== 502) || !ctx.webEval)) return res;
  } catch {
    // Electron session.fetch 不允许手动覆盖跨域 Origin 头，回退到同源页面上下文发起 fetch。
  }
  if (!ctx.webEval) throw Error('AI Studio 网页请求失败');
  const evalScript = `(async () => {
    const r = await fetch(${JSON.stringify(url)}, {
      method: 'POST',
      credentials: 'include',
      headers: ${JSON.stringify(headers)},
      body: ${JSON.stringify(body)},
    });
    return { status: r.status, text: await r.text() };
  })()`;
  const r = await ctx.webEval(account.profileId, WEB_URL, evalScript);
  return { ok: r?.status >= 200 && r?.status < 300, status: r?.status || 502, text: () => String(r?.text || '') };
}

export default ({ webProvider, buildSapisidAuth, buildCookieHeader }) => {
  const homeMetaCache = new Map();

  async function resolveHomeMeta(ctx, profileId, account, force = false) {
    const cacheKey = String(profileId || account?.id || 'default');
    const cached = homeMetaCache.get(cacheKey);
    if (!force && cached && cached.until > Date.now()) return cached;

    let html = '';
    if (account?.session?.cookies?.length && resolveChromeProfileDir(ctx, account?.id, profileId) && buildCookieHeader) {
      const cookieHdr = buildCookieHeader(googleDotCookies(account.session.cookies));
      if (cookieHdr) {
        const r = await fetch(WEB_URL, {
          headers: { Cookie: cookieHdr, 'User-Agent': CHROME_UA, Accept: 'text/html' },
          signal: AbortSignal.timeout(6000),
        }).catch(() => null);
        if (r?.ok) html = await r.text();
      }
    } else if (profileId && ctx?.webFetch) {
      const page = await ctx.webFetch(profileId, WEB_URL).catch(() => null);
      if (page?.ok) html = page.text();
    }
    const apiKey = extractStudioApiKey(html);
    const email = extractStudioEmail(html);
    if (apiKey || email) {
      const entry = { apiKey, email, until: Date.now() + 20 * 60_000 };
      homeMetaCache.set(cacheKey, entry);
      return entry;
    }
    return { apiKey: '', email: '' };
  }

  async function resolveApiKey(ctx, profileId, force = false, account = null) {
    return (await resolveHomeMeta(ctx, profileId, account, force)).apiKey;
  }

  return webProvider({
    id: 'aistudio',
    googleIdentity: true,
    externalBrowserAuth: true,
    webUrl: WEB_URL,
    loginReady: page => !/\/(?:signin|login|auth|oauth|onboarding)(?:\/|$)/i.test(page.pathname),
    accountInfoNote: '模型目录不代表订阅权益。请在 AI Studio 的用量与计费页面核对项目配额。',
    async externalLogin(ctx, args) {
      homeMetaCache.delete(String(args?.profileId || ''));
      return openChromeLogin(ctx, args);
    },
    async externalKeepalive(ctx, args) {
      homeMetaCache.delete(String(args?.profileId || ''));
      return checkChromeSession(ctx, args);
    },
    async externalIdentity(ctx, { profileId, account, refresh } = {}) {
      if (!account?.session?.cookies?.length || !resolveChromeProfileDir(ctx, account?.id, profileId)) {
        return undefined;
      }
      const meta = await resolveHomeMeta(ctx, profileId, account, Boolean(refresh));
      return meta.email || null;
    },
    async onRemoveAccount(ctx, args) {
      homeMetaCache.delete(String(args?.profileId || ''));
      return removeChromeProfile(ctx, args);
    },
    async readAccountInfo(ctx, account) {
      const data = await this.readCatalog(ctx, account);
      const tier = ['Free', 'Google AI Pro', 'Google AI Ultra', 'Google AI Plus'][data.benefit?.[0]];
      const plan = tier || await currentPlan(ctx, account.profileId, account, buildCookieHeader).catch(() => null);
      return { tier: plan, source: !tier && plan ? 'Google One' : 'AI Studio', modelCount: data.models.length };
    },
    defaultUrl: DEFAULT_API_URL,
    cookieDomains: ['.google.com', 'aistudio.google.com'],
    requiredCookies: [['SAPISID'], ['__Secure-1PAPISID']],
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'AI Studio 网页账号',
        session: { cookies },
      };
    },
    async readCatalog(ctx, account) {
      const apiKey = await resolveApiKey(ctx, account.profileId, false, account);
      const query = async (name, params) => {
        let res = await catalog(buildSapisidAuth, buildCookieHeader, ctx, account, name, params, apiKey);
        if (res.status === 403 && apiKey) {
          const freshKey = await resolveApiKey(ctx, account.profileId, true, account);
          if (freshKey && freshKey !== apiKey) {
            res = await catalog(buildSapisidAuth, buildCookieHeader, ctx, account, name, params, freshKey);
          }
        }
        if (res.ok) return JSON.parse(res.text().replace(/^\)\]\}'\s*/, ''));
      };
      const raw = await query('GetAiStudioBenefitTier', []).catch(() => null);
      const payload = await query('ListModels', [null, 200]).catch(() => null);
      const benefit = Array.isArray(raw) && Number.isInteger(raw[0]) ? raw : null;
      return { benefit, models: studioModels(payload, benefit) };
    },
    async discoverModels(ctx, account) {
      return (await this.readCatalog(ctx, account)).models;
    },
    async execute(ctx, { kind, model, body, account, profileId }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 AI Studio 网页会话，请先点击「网页登录」');
      const apiKey = await resolveApiKey(ctx, pid);
      const prompt =
        kind === 'transcribe'
          ? String(body?.prompt || '请将这段音频准确转写为文字，仅输出转写结果。').trim()
          : String(body?.prompt || body?.input || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt && kind !== 'transcribe') return { status: 400, body: { error: '请提供输入内容' } };

      // 订阅通道优先：
      // 1) 若用户显式配置了本机回环 WAA Sidecar（waa-config / AISTUDIO_WAA_URL），优先经由 Sidecar 消耗订阅额度；
      if (resolveWaaSidecarConfig(ctx)) {
        const sidecarRes = await forwardToWaaSidecar(ctx, { kind, model, body }).catch((err) => ({
          status: 502,
          body: { error: 'AI Studio 本地 WAA Sidecar 调用失败: ' + (err?.message || String(err)) },
        }));
        if (sidecarRes) return sidecarRes;
      }

      const normalizedModel = String(model || '').replace(/^models\//, '').toLowerCase();
      const effectiveKind =
        kind === 'chat' && /^lyria-/i.test(normalizedModel)
          ? 'music'
          : kind === 'chat' && /omni|veo|video/i.test(normalizedModel)
            ? 'video'
            : kind === 'chat' && /image|imagen|nano-banana/i.test(normalizedModel)
              ? 'image'
              : kind;
      const usesInteractionsApi =
        normalizedModel === 'gemini-nano-banana-3' ||
        /^gemini-omni-/i.test(normalizedModel) ||
        effectiveKind === 'video';
      const effectivePrompt =
        effectiveKind === 'speech' && prompt
          ? /3\.1-flash-tts/i.test(normalizedModel)
            ? /^##\s*Transcript:/i.test(prompt)
              ? prompt
              : `## Transcript:\n${prompt}`
            : /^(say|read|speak|朗读|请朗读|##\s*Transcript:)/i.test(prompt)
              ? prompt
              : `Read the following text aloud verbatim: ${prompt}`
          : prompt;
      const payload = buildStudioGeneratePayload(model, effectivePrompt, effectiveKind, body);
      const attachment =
        effectiveKind === 'transcribe' && body?.file
          ? {
              data: String(body.file),
              mimeType: String(body.content_type || 'audio/wav'),
              filename: String(body.filename || 'audio.wav'),
            }
          : null;
      const browserPrompt = effectiveKind === 'transcribe' ? String(body?.prompt || '').trim() : effectivePrompt;
      // 2) 若该账号已绑定持久化隔离正版 Chrome Profile（无需 aistudio2api.exe），优先走离屏非 headless CDP 执行器；
      const chromeResp = usesInteractionsApi
        ? await executeInteractionViaChromeCdp(ctx, {
            account,
            model,
            prompt: browserPrompt,
            modalities: effectiveKind === 'video' ? [4, 1] : [2, 1],
          }).catch((err) => ({
            ok: false,
            status: 502,
            text: () => '',
            proofError: err?.message || String(err),
          }))
        : await executeViaChromeCdp(ctx, {
            account,
            payload,
            prompt: browserPrompt,
            attachment,
          }).catch((err) => ({
            ok: false,
            status: 502,
            text: () => '',
            proofError: err?.message || String(err),
          }));
      if (chromeResp) {
        if (!chromeResp.ok) {
          const detail = String(chromeResp.text?.() || '').replace(/\s+/g, ' ').slice(0, 400);
          const proofNote = chromeResp.proofError ? ` [${chromeResp.proofError}]` : '';
          return {
            status: chromeResp.status,
            ...(chromeResp.loginRequired
              ? { markSessionFailure: chromeResp.verification ? 'verification' : 'expired' }
              : {}),
            body: {
              error: `AI Studio 订阅通道（内置 Chrome CDP）返回 HTTP ${chromeResp.status}${proofNote}${detail ? ' ' + detail : ''}`,
            },
          };
        }
        let replyText;
        try {
          const decoded = decodeStudio(chromeResp.text(), effectiveKind);
          if (decoded.status) return decoded;
          replyText = decoded.text;
        } catch (err) {
          return { status: 502, body: { error: err?.message || 'AI Studio 未返回可识别的结果，请在网页确认任务状态' } };
        }
        if (effectiveKind === 'transcribe') return { status: 200, body: { text: replyText.trim() } };
        if (body?.stream) {
          const chunkPayload = JSON.stringify({
            id: 'chatcmpl-aistudio-' + Date.now(),
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          });
          return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
        }
        return {
          status: 200,
          body: {
            id: 'chatcmpl-aistudio-' + Date.now(),
            object: 'chat.completion',
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          },
        };
      }

      const rpcAccount = { ...account, profileId: pid };
      const extraHeaders = { 'x-aistudio-visit-id': newVisitId() };
      const logRes = await catalog(buildSapisidAuth, buildCookieHeader, ctx, rpcAccount, 'GetLoggingContext', [], apiKey, extraHeaders).catch(() => null);
      if (logRes?.ok) {
        try {
          const parsedLog = JSON.parse(String(logRes.text?.() || '').replace(/^\)\]\}'\s*/, ''));
          const ext = encodeJspbFieldsBase64(parsedLog);
          if (ext) extraHeaders['x-goog-ext-519733851-bin'] = ext;
        } catch {}
      }
      const tierRes = await catalog(buildSapisidAuth, buildCookieHeader, ctx, rpcAccount, 'GetAiStudioBenefitTier', [], apiKey, extraHeaders).catch(() => null);
      if (tierRes?.ok) {
        try {
          const t = JSON.parse(String(tierRes.text?.() || '').replace(/^\)\]\}'\s*/, ''));
          if (t?.[0] === 1) extraHeaders['x-aistudio-g1-tier'] = 'TIER1';
          else if (t?.[0] === 2) extraHeaders['x-aistudio-g1-tier'] = 'TIER2';
        } catch {}
      }

      let resp;
      if (typeof ctx.webEval === 'function') {
        const sendWithWaa = async (activeKey, forceFreshVm = false) => {
          const auth = buildSapisidAuth(account.session?.cookies || [], 'https://aistudio.google.com');
          const rpcHeaders = {
            Accept: '*/*',
            'Content-Type': 'application/json+protobuf',
            Authorization: auth,
            'x-goog-authuser': '0',
            'x-user-agent': 'grpc-web-javascript/0.1',
            ...(activeKey ? { 'x-goog-api-key': activeKey } : {}),
            ...extraHeaders,
          };
          const script = buildStudioWaaGenerateScript({
            rpcUrl: `${RPC_BASE}/GenerateContent`,
            headers: rpcHeaders,
            payload,
            prompt,
            apiKey: activeKey,
            auth,
            forceFreshVm,
          });
          const r = await ctx.webEval(pid, WEB_URL, script);
          return {
            ok: r?.status >= 200 && r?.status < 300,
            status: r?.status || 502,
            text: () => String(r?.text || ''),
            proofAttached: Boolean(r?.proofAttached),
            proofError: String(r?.proofError || ''),
          };
        };
        resp = await sendWithWaa(apiKey, false);
        if (resp.status === 403) {
          const freshKey = (await resolveApiKey(ctx, pid, true, account)) || apiKey;
          resp = await sendWithWaa(freshKey, true);
        }
      } else {
        resp = await catalog(buildSapisidAuth, buildCookieHeader, ctx, rpcAccount, 'GenerateContent', payload, apiKey, extraHeaders);
        if (resp.status === 403 && apiKey) {
          const freshKey = await resolveApiKey(ctx, pid, true, account);
          if (freshKey && freshKey !== apiKey) {
            resp = await catalog(buildSapisidAuth, buildCookieHeader, ctx, rpcAccount, 'GenerateContent', payload, freshKey, extraHeaders);
          }
        }
      }
      if (!resp.ok) {
        const detail = String(resp.text?.() || '').replace(/\s+/g, ' ').slice(0, 400);
        const proofNote = resp.proofError ? ` [WAA: ${resp.proofError}]` : resp.proofAttached ? ' [已附带 WAA proof]' : '';
        const hint = resp.status === 403
          ? '上游 MakerSuite BotGuard 拦截了当前无头环境；如需继续消耗订阅额度，请在插件内配置本机 WAA Sidecar（AISTUDIO_WAA_URL），未自动切到按量付费 API Key'
          : '请检查订阅账号登录状态';
        return {
          status: resp.status,
          body: {
            error: `AI Studio 订阅通道返回 HTTP ${resp.status}（${hint}）${proofNote}${detail ? ' ' + detail : ''}`,
          },
        };
      }
      let replyText;
      try {
        const decoded = decodeStudio(resp.text(), kind);
        if (decoded.status) return decoded;
        replyText = decoded.text;
      } catch {
        return { status: 502, body: { error: 'AI Studio 未返回可识别的结果，请在网页确认任务状态' } };
      }
      if (kind === 'transcribe') {
        return { status: 200, body: { text: replyText.trim() } };
      }
      if (body?.stream) {
        const chunkPayload = JSON.stringify({
          id: 'chatcmpl-aistudio-' + Date.now(),
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        });
        return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
      }
      return {
        status: 200,
        body: {
          id: 'chatcmpl-aistudio-' + Date.now(),
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        },
      };
    },
  });
};
