import { createHash, randomUUID } from 'node:crypto';

/**
 * Google Flow 纯 Node + Electron 同源页面上下文原生插件（对照 TheSmallHanCat/flow2api 1:1 协议还原）。
 *
 * 完整支持：
 * - 自动建项目 (jHPbke) 并缓存 projectId；
 * - 实时额度/订阅等级查询 (nzlxg)；
 * - 参考图上传 (maseQ + reCAPTCHA UPLOAD_IMAGE) 用于图生图/图生视频；
 * - 14 种画幅比例映射、Thinking 变体、视频延长 (video_media_id) 与内容安全拒绝分类；
 * - 生图 (ogiZ0b)、生视频 (YhhmEf) 与异步轮询 (jwpduf / as29s)。
 */
const WEB_URL = 'https://flow.google.com/projects';
const RECAPTCHA_SITE_KEY = '6LdsFiUsAAAAAIjVDZcuLhaHiDn5nnHVXVRQGeMV';

// 移植自重构前 gateways/Flow2API/src/services/recaptcha_runtime.py (159e93a5)：
// 在页面主世界文档初始化前捕获原始受信任的 enterprise.execute，并拦截新版 Flow 注入的 extension_hijack_detected 覆盖。
const TRUSTED_RECAPTCHA_HOOK_SOURCE = `(() => {
  if (window.__flow2apiTrustedRecaptchaHookInstalled) return;
  Object.defineProperty(window, '__flow2apiTrustedRecaptchaHookInstalled', { value: true });
  const storageKey = '__flow2apiTrustedRecaptchaExecute';
  const originalBind = Function.prototype.bind;
  Function.prototype.bind = function(thisArg, ...args) {
    const bound = originalBind.call(this, thisArg, ...args);
    try {
      const enterprise = window.grecaptcha && window.grecaptcha.enterprise;
      if (!window[storageKey] && enterprise && this === enterprise.execute && typeof bound === 'function') {
        window[storageKey] = bound;
      }
    } catch {}
    return bound;
  };
  Object.defineProperty(window, '__flow2apiRecaptchaActionGuardInstalled', { value: true });
  const originalAssign = Object.assign;
  Object.assign = function(target, ...sources) {
    let nextSources = sources;
    if (sources.length >= 2) {
      const previous = sources[sources.length - 2];
      const last = sources[sources.length - 1];
      if (previous && typeof previous.action === 'string' && previous.action && last && last.action === 'extension_hijack_detected') {
        nextSources = sources.slice(0, -1);
      }
    }
    return originalAssign.call(this, target, ...nextSources);
  };
})();`;

const MODELS = [
  { id: 'gemini-3.1-flash-image', category: 'image', code: 'BELUGA' },
  { id: 'nano-banana-2.1', category: 'image', code: 'BELUGA' },
  { id: 'gemini-3.0-pro-image', category: 'image', code: 'BELUGA' },
  { id: 'nano-banana-pro', category: 'image', code: 'BELUGA' },
  { id: 'gemini-3.1-flash-lite-image', category: 'image', code: 'HARBOR_SEAL' },
  { id: 'gemini-3.1-flash-image-thinking-medium', category: 'image', code: 'BELUGA_THINKING_MED' },
  { id: 'veo_3_1_t2v_fast', category: 'video', code: 'macaron_cookie_t2v_8s', landscapeCode: 'macaron_cookie_t2v_8s', portraitCode: 'macaron_cookie_t2v_8s' },
  { id: 'veo_3_1_t2v', category: 'video', code: 'macaron_cookie_t2v_8s', landscapeCode: 'macaron_cookie_t2v_8s', portraitCode: 'macaron_cookie_t2v_8s' },
  { id: 'veo_3_1_i2v_s_fast', category: 'video', code: 'macaron_cookie_r2v_8s', landscapeCode: 'macaron_cookie_r2v_8s', portraitCode: 'macaron_cookie_r2v_8s' },
  { id: 'veo_3_1_i2v_s', category: 'video', code: 'macaron_cookie_r2v_8s', landscapeCode: 'macaron_cookie_r2v_8s', portraitCode: 'macaron_cookie_r2v_8s' },
  { id: 'veo_3_1_extend', category: 'video', code: 'macaron_cookie_t2v_8s', landscapeCode: 'macaron_cookie_t2v_8s', portraitCode: 'macaron_cookie_t2v_8s', mode: 'extend' },
];

const ASPECT_INT = {
  '1:1': 1,
  square: 1,
  image_aspect_ratio_square: 1,
  '9:16': 2,
  portrait: 2,
  image_aspect_ratio_portrait: 2,
  '16:9': 3,
  landscape: 3,
  image_aspect_ratio_landscape: 3,
  image_aspect_ratio_16_9: 3,
  '3:4': 4,
  'three-four': 4,
  three_four: 4,
  image_aspect_ratio_portrait_three_four: 4,
  '4:3': 5,
  'four-three': 5,
  four_three: 5,
  image_aspect_ratio_landscape_four_three: 5,
  '2:3': 6,
  'two-three': 6,
  two_three: 6,
  image_aspect_ratio_portrait_two_three: 6,
  '3:2': 7,
  'three-two': 7,
  three_two: 7,
  image_aspect_ratio_landscape_three_two: 7,
  '4:5': 8,
  'four-five': 8,
  four_five: 8,
  image_aspect_ratio_portrait_four_five: 8,
  '5:4': 9,
  'five-four': 9,
  five_four: 9,
  image_aspect_ratio_landscape_five_four: 9,
  '21:9': 10,
  ultrawide: 10,
  image_aspect_ratio_ultrawide: 10,
  '1:4': 11,
  'one-four': 11,
  one_four: 11,
  image_aspect_ratio_portrait_one_four: 11,
  '4:1': 12,
  'four-one': 12,
  four_one: 12,
  image_aspect_ratio_landscape_four_one: 12,
  '1:8': 13,
  'one-eight': 13,
  one_eight: 13,
  image_aspect_ratio_portrait_one_eight: 13,
  '8:1': 14,
  'eight-one': 14,
  eight_one: 14,
  image_aspect_ratio_landscape_eight_one: 14,
};

const THINKING_LEVEL_MAP = {
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
};

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const UUID_FIND_RE = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;

const POLICY_MARKERS = [
  'PUBLIC_ERROR_UNSAFE_GENERATION',
  'PUBLIC_ERROR_PROMINENT_PEOPLE_FILTER_FAILED',
  'PUBLIC_ERROR_MINOR_DETECTED',
  'PUBLIC_ERROR_CHILD_SAFETY',
  'PUBLIC_ERROR_SEXUAL_CONTENT',
  'PUBLIC_ERROR_VIOLENCE',
  'PUBLIC_ERROR_HATE_SPEECH',
  'CONTENT_POLICY_VIOLATION',
];

function normalizeMediaId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.includes('/')) {
    const tail = s.replace(/\/+$/, '').split('/').pop() || '';
    if (UUID_RE.test(tail)) return tail;
  }
  return s;
}

function findMediaUrl(value, kind) {
  const marker = `/${kind}/`;
  if (typeof value === 'string') {
    if (value.startsWith('https://') && value.includes(marker)) return value;
    return '';
  }
  if (!value || typeof value !== 'object') return '';
  for (const child of Object.values(value)) {
    const found = findMediaUrl(child, kind);
    if (found) return found;
  }
  return '';
}

function extractRpcErrorCode(value, depth = 0) {
  if (depth > 20 || value == null) return '';
  if (typeof value === 'string') {
    return /^(?:PUBLIC_ERROR_|ERROR_)[A-Z0-9_]+$/.test(value) ? value : '';
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const code = extractRpcErrorCode(item, depth + 1);
      if (code) return code;
    }
  }
  return '';
}

// 只处理对应 RPC 的返回帧。项目编号和媒体编号不能用于轮询。
export function parseFlowReply(text, rpcId, projectId, expected = '') {
  const images = new Set();
  const videos = new Set();
  const operations = new Set();
  const uuids = new Set();
  const imageEntries = [];
  const imageEntryIndex = new Map();
  let failed = false;
  let policyError = '';
  let errorCode = '';
  let credits = null;
  let refreshAt;

  function recordError(code) {
    if (!code) return;
    failed = true;
    if (POLICY_MARKERS.some((m) => code.toUpperCase().includes(m))) {
      policyError = code;
    }
    if (!errorCode) errorCode = code;
  }

  function visit(value, depth = 0) {
    if (depth > 50) return;
    if (typeof value === 'string') {
      if (POLICY_MARKERS.some((m) => value.toUpperCase().includes(m))) {
        recordError(value);
      } else if (/^PUBLIC_ERROR_[A-Z_]+$/.test(value)) {
        recordError(value);
      }
      if (/^https:\/\/flow-content\.google\/video\//.test(value)) videos.add(value);
      if (/^https:\/\/flow-content\.google\/image\//.test(value)) images.add(value);
      if (UUID_RE.test(value)) uuids.add(value);
      else {
        const embedded = value.match(UUID_FIND_RE);
        if (embedded) uuids.add(embedded[0]);
      }
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value) && UUID_RE.test(value[0]) && UUID_RE.test(value[2])) {
      if ((expected && value[0] !== expected) || (projectId && value[1] !== projectId)) return;
      operations.add(value[0]);
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  }

  function extractImageEntries(payload) {
    const items = Array.isArray(payload) && Array.isArray(payload[0]) ? payload[0] : [];
    for (const item of items) {
      if (!Array.isArray(item) || !item.length) continue;
      const mediaId = normalizeMediaId(item[0]);
      if (!mediaId) continue;
      const url = findMediaUrl(item, 'image');
      if (url && /^https:\/\/flow-content\.google\/image\//.test(url)) images.add(url);
      const key = UUID_RE.test(mediaId) ? mediaId.toLowerCase() : mediaId;
      if (imageEntryIndex.has(key)) {
        const existing = imageEntries[imageEntryIndex.get(key)];
        if (!existing.url && url) existing.url = url;
        continue;
      }
      imageEntryIndex.set(key, imageEntries.length);
      imageEntries.push({ mediaId, url });
    }
  }

  for (const line of String(text || '').split('\n')) {
    if (!line.trimStart().startsWith('[')) continue;
    let frames;
    try {
      frames = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      if (!Array.isArray(frame)) continue;
      if (frame[0] === 'er' && frame[1] === rpcId) {
        const detail = frame[5] ?? frame[2];
        const code = extractRpcErrorCode(detail);
        recordError(code || (detail != null ? `RPC_ERROR_${JSON.stringify(detail)}` : `RPC_ERROR_${rpcId}`));
        continue;
      }
      if (frame[0] !== 'wrb.fr' || frame[1] !== rpcId) continue;
      const errDetail = frame.length > 5 ? frame[5] : null;
      const frameErrCode = extractRpcErrorCode(errDetail);
      if (frameErrCode) {
        recordError(frameErrCode);
      } else if (frame[2] == null && errDetail != null) {
        recordError(`RPC_ERROR_${JSON.stringify(errDetail)}`);
      }
      if (frame[2] == null) continue;
      try {
        const payload = typeof frame[2] === 'string' ? JSON.parse(frame[2]) : frame[2];
        if (rpcId !== 'nzlxg') {
          visit(payload);
          if (rpcId === 'ogiZ0b') extractImageEntries(payload);
          if (rpcId === 'as29s') {
            const imgUrl = findMediaUrl(payload, 'image');
            const vidUrl = findMediaUrl(payload, 'video');
            if (imgUrl) images.add(imgUrl);
            if (vidUrl) videos.add(vidUrl);
          }
        } else if (Array.isArray(payload)) {
          // Flow 当前协议：[余额, paygate 档位, …, 刷新时间]，不从余额反推档位。
          const code = ['number', 'string'].includes(typeof payload[1]) ? String(payload[1]).toUpperCase() : '';
          // 数字为产品内部计费档位，无法证明 Google 订阅名称。
          const recognized = /^(1|2|3|8|PAYGATE_TIER_(ONE|TWO|NOT_PAID|TIER1P5|ONE_POINT_FIVE))$/.test(code);
          // 新档位可能早于枚举更新上线。完整七字段版本仍可独立验证余额和刷新时间。
          if (payload.length > 1 && !recognized && !(payload.length === 7 && Number.isInteger(payload[1]))) continue;
          const integer = (value) => (typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value);
          const balance = integer(payload[0]);
          if (Number.isSafeInteger(balance) && balance >= 0) credits = balance;
          const seconds = integer(Array.isArray(payload[6]) ? payload[6][0] : payload[6]);
          if (Number.isSafeInteger(seconds) && seconds > 1e9 && seconds < 1e10) refreshAt = seconds * 1000;
        }
      } catch {}
    }
  }
  return {
    images: [...images],
    videos: [...videos],
    remote: [...operations][0],
    firstUuid: [...uuids][0] || '',
    imageEntries,
    credits,
    ...(refreshAt && { refreshAt }),
    failed,
    policyError,
    errorCode,
  };
}

function buildFlowPageScript({ rpcId, argument, recaptchaAction, sourcePath }) {
  return `(async () => {
    const html = document.documentElement.innerHTML;
    const bl = (html.match(/boq_labs-ai-sandbox-frontend_[A-Za-z0-9_.-]+/) || [])[0] || '';
    const fsid = (html.match(/"FdrFJe":"(-?[0-9]+)"/) || [])[1] || '';
    const atMatch = html.match(/"SNlM0e"\\s*:\\s*"((?:\\\\.|[^"\\\\])+)"/) || html.match(/SNlM0e['"]?\\s*[:=]\\s*['"]([A-Za-z0-9_:\\-.]+)['"]/);
    let at = '';
    if (atMatch) {
      try { at = JSON.parse('"' + atMatch[1] + '"'); } catch { at = atMatch[1]; }
    }
    if (!at) throw new Error('Flow 登录态已失效，请重新登录');
    const action = ${JSON.stringify(recaptchaAction || '')};
    let token = '';
    if (action) {
      const pickExec = () =>
        typeof window.__flow2apiTrustedRecaptchaExecute === 'function'
          ? window.__flow2apiTrustedRecaptchaExecute
          : typeof window.grecaptcha?.enterprise?.execute === 'function'
            ? window.grecaptcha.enterprise.execute.bind(window.grecaptcha.enterprise)
            : null;
      const ready = () => Boolean(pickExec());
      if (!ready() && !location.pathname.startsWith('/project/')) {
        return { status: 0, text: '', needProjectNav: true };
      }
      if (!ready()) {
        const deadline = Date.now() + 12000;
        while (!ready() && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
      const execFn = pickExec();
      if (!execFn) {
        return { status: 0, text: '', recaptchaMissing: true };
      }
      token = await execFn(${JSON.stringify(RECAPTCHA_SITE_KEY)}, { action });
      if (!token) throw new Error('Flow reCAPTCHA token 为空');
    }
    const arg = ${JSON.stringify(argument)};
    const fillToken = (node) => {
      if (Array.isArray(node)) return node.map(fillToken);
      if (node === '__RECAPTCHA_TOKEN__') return token;
      return node;
    };
    const finalArg = fillToken(arg);
    const reqid = Math.floor(10000 + Math.random() * 89999);
    const srcPath = ${JSON.stringify(sourcePath || '')} || location.pathname || '/projects';
    const rpcUrl = '/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=' + encodeURIComponent(${JSON.stringify(rpcId)}) +
      '&source-path=' + encodeURIComponent(srcPath) +
      '&bl=' + encodeURIComponent(bl) + '&f.sid=' + encodeURIComponent(fsid) + '&hl=en&_reqid=' + reqid + '&rt=c';
    const fReq = [[[${JSON.stringify(rpcId)}, JSON.stringify(finalArg), null, 'generic']]];
    const post = async (xsrf) => {
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(fReq)) + (xsrf ? '&at=' + encodeURIComponent(xsrf) : '');
      const r = await fetch(rpcUrl, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'x-same-domain': '1' },
        body,
      });
      return { status: r.status, text: await r.text() };
    };
    let res = await post(at);
    const xsrfMatch = res.text && res.text.match(/\\["xsrf"\\s*,\\s*"((?:\\\\.|[^"\\\\])*)"/);
    if (xsrfMatch) {
      let nextAt = xsrfMatch[1];
      try { nextAt = JSON.parse('"' + xsrfMatch[1] + '"'); } catch {}
      if (nextAt) res = await post(nextAt);
    }
    return res;
  })()`;
}

async function evalFlowRpc(ctx, pid, pageUrl, opts, evalOpts = {}) {
  const script = buildFlowPageScript(opts);
  const initScript = opts.recaptchaAction ? TRUSTED_RECAPTCHA_HOOK_SOURCE : undefined;
  let res = await ctx.webEval(pid, pageUrl, script, {
    ...(initScript ? { initScript } : {}),
    ...(evalOpts.reload ? { reload: true } : {}),
  });
  if (res?.needProjectNav && pageUrl.includes('/project/')) {
    res = await ctx.webEval(pid, pageUrl, script, {
      ...(initScript ? { initScript } : {}),
      reload: true,
    });
  }
  return res;
}

async function resolveImageData(ref) {
  const s = String(ref || '').trim();
  const dataMatch = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(s);
  if (dataMatch) return { mime: dataMatch[1], b64: dataMatch[2] };
  if (/^https?:\/\//i.test(s)) {
    const r = await fetch(s, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw Error('下载参考图失败 HTTP ' + r.status);
    const mime = (r.headers.get('content-type') || 'image/png').split(';')[0];
    const b64 = Buffer.from(await r.arrayBuffer()).toString('base64');
    return { mime, b64 };
  }
  return null;
}

export default ({ webProvider }) => {
  const MAX_MEDIA_CACHE = 64;
  // 按 account.id + projectId + sha256(imageBytes) 严格隔离的 L1 参考图缓存（FIFO 上限 64 条）
  const mediaCache = new Map();

  function setMediaCache(key, mediaId) {
    if (!key || !mediaId) return;
    if (!mediaCache.has(key) && mediaCache.size >= MAX_MEDIA_CACHE) {
      const oldestKey = mediaCache.keys().next().value;
      if (oldestKey !== undefined) mediaCache.delete(oldestKey);
    }
    mediaCache.set(key, mediaId);
  }

  return webProvider({
    id: 'flow',
    webUrl: WEB_URL,
    googleIdentity: true,
    accountInfoNote: '积分为同步时的余额，不代表本次生成费用。订阅期限请在产品内核对。',
    async readAccountInfo(ctx, account) {
      const res = await ctx.webEval(account.profileId, WEB_URL,
        buildFlowPageScript({ rpcId: 'nzlxg', argument: [], recaptchaAction: '' }), { passive: true });
      if (res?.status !== 200) return null;
      return parseFlowReply(res.text, 'nzlxg', '');
    },
    cookieDomains: ['.google.com', 'flow.google.com'],
    requiredCookies: [['__Secure-1PSID'], ['SAPISID']],
    async extractSession(_ctx, { cookies, currentUrl, label }) {
      const m = String(currentUrl || '').match(/\/project\/([a-f0-9-]{36})/i);
      return {
        label: label || 'Google Flow 账号',
        session: { cookies, projectId: m ? m[1] : '' },
      };
    },
    async discoverModels(ctx, account) {
      if (!account?.profileId) return [];
      const res = await ctx.webEval(
        account.profileId,
        WEB_URL,
        buildFlowPageScript({ rpcId: 'nzlxg', argument: [], recaptchaAction: '' }),
      );
      if ((res?.status || 500) >= 400) return [];
      const parsed = parseFlowReply(res.text, 'nzlxg', '');
      if (parsed.credits === null || parsed.credits <= 0) return [];
      return MODELS.map(({ id, category }) => ({ id, category, source: 'capability' }));
    },
    async execute(ctx, { kind, model, body, account, profileId, saveSession, task, remote }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 Flow 网页会话，请先点击「网页登录」');
      let projectId = account.session?.projectId || '';
      const pageUrl = projectId ? `https://flow.google.com/project/${projectId}` : WEB_URL;
      const sourcePath = projectId ? `/project/${projectId}` : '/projects';

      if (task && remote) {
        const res = await evalFlowRpc(ctx, pid, pageUrl, {
          rpcId: 'jwpduf',
          argument: [null, null, [[remote]]],
          recaptchaAction: '',
          sourcePath,
        });
        if (res.status >= 400) return { status: res.status, body: { error: 'Flow 查询失败' } };
        const reply = parseFlowReply(res.text, 'jwpduf', projectId, remote);
        if (reply.policyError)
          return { status: 400, state: 'failed', body: { error: 'Flow 安全策略拒绝: ' + reply.policyError } };
        if (reply.failed) return { status: 200, state: 'failed', body: { error: 'Flow 生成失败' + (reply.errorCode ? ': ' + reply.errorCode : '') } };
        let videos = reply.videos;
        if (!videos.length) {
          const mediaRes = await evalFlowRpc(ctx, pid, pageUrl, {
            rpcId: 'as29s',
            argument: [remote],
            recaptchaAction: '',
            sourcePath: projectId ? `/project/${projectId}/edit/${remote}` : '/projects',
          }).catch(() => null);
          if (mediaRes && mediaRes.status < 400) {
            const mediaReply = parseFlowReply(mediaRes.text, 'as29s', projectId, remote);
            if (mediaReply.videos.length) videos = mediaReply.videos;
          }
        }
        const done = videos.length > 0;
        return {
          status: res.status || 200,
          state: done ? 'succeeded' : 'processing',
          remote,
          body: { status: done ? 'succeeded' : 'processing', images: reply.images, videos },
        };
      }

      const prompt = String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供生成提示词' } };
      const spec = MODELS.find((m) => m.id === model);
      if (!spec) throw Error('Flow 暂不支持该模型');
      const isVideo = kind === 'video' || spec.category === 'video';
      const aspectRaw = String(body?.aspect_ratio || '').trim().toLowerCase();
      const aspectInt = ASPECT_INT[aspectRaw] || 3;

      // Flow 当前 batchexecute 生图/生视频/上传均要求 projectId；若未绑定先按 flow2api jHPbke 自动创建项目
      const rawRefs = Array.isArray(body?.images) ? body.images.slice(0, 4) : [];
      if (!projectId) {
        const created = await evalFlowRpc(ctx, pid, WEB_URL, {
          rpcId: 'jHPbke',
          argument: ['projects/*', [null, ['PrismGate']], [null, 22]],
          recaptchaAction: '',
          sourcePath: '/projects',
        });
        if ((created?.status || 200) >= 400) {
          return { status: created.status, body: { error: 'Flow 创建项目失败 HTTP ' + created.status } };
        }
        const createdReply = parseFlowReply(created?.text, 'jHPbke', '');
        if (createdReply.firstUuid) {
          projectId = createdReply.firstUuid;
          saveSession?.({ projectId });
        } else {
          return {
            status: 502,
            body: {
              error: 'Flow 创建项目未返回 projectId' + (createdReply.errorCode ? ': ' + createdReply.errorCode : ''),
            },
          };
        }
      }
      const projectPageUrl = `https://flow.google.com/project/${projectId}`;
      const projectSourcePath = `/project/${projectId}`;

      // 参考图上传 (maseQ + UPLOAD_IMAGE reCAPTCHA)，按账号+项目+SHA-256 缓存并并行上传
      let uploadedMediaIds = [];
      if (rawRefs.length && projectId) {
        const accountKey = String(account?.id || account?.profileId || pid || '');
        const results = await Promise.all(
          rawRefs.map(async (ref) => {
            const decoded = await resolveImageData(ref);
            if (!decoded) return null;
            const digest = createHash('sha256').update(Buffer.from(decoded.b64, 'base64')).digest('hex');
            const cacheKey = `${accountKey}\0${projectId}\0${digest}`;
            const cached = mediaCache.get(cacheKey);
            if (cached) return cached;
            const ext = decoded.mime.includes('png') ? 'png' : 'jpg';
            const upCtx = [null, 22, null, null, null, projectId, null, null, null, null, ['__RECAPTCHA_TOKEN__', 1]];
            const upRes = await evalFlowRpc(ctx, pid, projectPageUrl, {
              rpcId: 'maseQ',
              argument: [
                upCtx,
                decoded.b64,
                decoded.mime,
                1,
                null,
                null,
                null,
                null,
                `prismgate_${randomUUID().replace(/-/g, '').slice(0, 12)}.${ext}`,
                null,
                randomUUID().toUpperCase(),
                randomUUID().toUpperCase(),
              ],
              recaptchaAction: 'UPLOAD_IMAGE',
              sourcePath: projectSourcePath,
            });
            const upReply = parseFlowReply(upRes?.text, 'maseQ', projectId);
            if (upReply.firstUuid) {
              setMediaCache(cacheKey, upReply.firstUuid);
              return upReply.firstUuid;
            }
            return null;
          }),
        );
        uploadedMediaIds = results.filter(Boolean);
      }

      const clientCtx = [null, 22, null, null, null, projectId, null, null, null, null, ['__RECAPTCHA_TOKEN__', 1]];
      const sessionId = randomUUID().toUpperCase();
      const extendId = typeof body?.video_media_id === 'string' ? body.video_media_id.trim() : '';

      let rpcId;
      let argument;
      if (isVideo) {
        const isPortrait = /portrait|9:16/.test(aspectRaw);
        const videoAspect = isPortrait ? 1 : /square|1:1/.test(aspectRaw) ? 0 : 2;
        const videoCode = (isPortrait ? spec.portraitCode : spec.landscapeCode) || spec.code;
        const promptMsg = [null, null, [[[prompt]]]];
        const meta = [null, null, null, null, sessionId, randomUUID().toUpperCase()];
        let request;
        if (extendId) {
          rpcId = 'fZytfe';
          request = [[null, extendId], promptMsg, videoCode, videoAspect, null, meta, null, null];
        } else if (uploadedMediaIds.length === 1 && spec.code.includes('i2v')) {
          rpcId = 'eb1hJf';
          request = [promptMsg, videoCode, videoAspect, null, [null, uploadedMediaIds[0]], meta, null, null, null, null];
        } else if (uploadedMediaIds.length > 0) {
          rpcId = 'MZZa6b';
          request = [
            promptMsg,
            uploadedMediaIds.map((id) => [null, id]),
            videoCode,
            videoAspect,
            null,
            meta,
            null,
            null,
            null,
            null,
            null,
            null,
          ];
        } else {
          rpcId = 'YhhmEf';
          request = [promptMsg, videoCode, videoAspect, null, meta, null, null, null];
        }
        argument = [[request], clientCtx, [randomUUID().toUpperCase(), 2]];
      } else {
        rpcId = 'ogiZ0b';
        const formattedRefs = uploadedMediaIds.length ? uploadedMediaIds.map((id) => [id, null, null, null, 1]) : null;
        const count = Math.max(1, Math.min(4, Number.parseInt(body?.n, 10) || 1));
        const rawThinking = String(body?.thinking_level || '').trim().toLowerCase();
        const thinkingEnum = THINKING_LEVEL_MAP[rawThinking] ?? (formattedRefs ? 4 : null);
        const rawRes = String(body?.resolution || body?.image_resolution || '').trim().toLowerCase();
        const resEnum = rawRes.includes('2k') ? 2 : rawRes.includes('1k') ? 1 : null;
        const requests = [];
        for (let i = 0; i < count; i++) {
          const seed = Math.floor(1 + Math.random() * 2147483646);
          const reqItem = [
            null,
            null,
            formattedRefs,
            seed,
            aspectInt,
            spec.code,
            null,
            clientCtx,
            [[[prompt]]],
            null,
            null,
            null,
            sessionId,
            randomUUID().toUpperCase(),
          ];
          if (resEnum !== null) reqItem.push(thinkingEnum, null, null, resEnum);
          else if (thinkingEnum !== null) reqItem.push(thinkingEnum);
          requests.push(reqItem);
        }
        argument = [null, requests, count, clientCtx, [sessionId]];
      }

      const rpcOpts = {
        rpcId,
        argument,
        recaptchaAction: isVideo ? 'VIDEO_GENERATION' : 'IMAGE_GENERATION',
        sourcePath: projectSourcePath,
      };
      let res = await evalFlowRpc(ctx, pid, projectPageUrl, rpcOpts);
      if (res?.recaptchaMissing) {
        return { status: 502, body: { error: 'Flow reCAPTCHA 未就绪，请打开网页确认登录态后重试' } };
      }
      if ((res?.status || 200) >= 400) {
        return { status: res.status, body: { error: 'Flow 上游返回 HTTP ' + res.status } };
      }
      let reply = parseFlowReply(res.text, rpcId, projectId);
      // 对齐重构前 UNUSUAL_ACTIVITY_SAME_TOKEN_RETRIES=1：首次风控拒绝时刷新项目页并换新 reCAPTCHA token 重试一次。
      if (reply.failed && /UNUSUAL_ACTIVITY/i.test(reply.errorCode || '')) {
        const retryRes = await evalFlowRpc(ctx, pid, projectPageUrl, rpcOpts, { reload: true }).catch(() => null);
        if (retryRes && !retryRes.recaptchaMissing && (retryRes.status || 200) < 400) {
          res = retryRes;
          reply = parseFlowReply(res.text, rpcId, projectId);
        }
      }
      if (reply.policyError) return { status: 400, body: { error: 'Flow 内容安全策略拒绝: ' + reply.policyError } };
      if (reply.failed) {
        const isThrottle = /TOO_MUCH_TRAFFIC|UNUSUAL_ACTIVITY|QUOTA_EXCEEDED|RATE_LIMIT/i.test(reply.errorCode || '');
        return {
          status: isThrottle ? 429 : 422,
          body: {
            error:
              (isThrottle ? 'Flow 触发风控或限流，请稍后重试' : 'Flow 未接受本次生成请求') +
              (reply.errorCode ? ': ' + reply.errorCode : ''),
          },
        };
      }

      let images = reply.images;
      if (!isVideo && !images.length && reply.imageEntries.length) {
        const resolvedUrls = [];
        for (const entry of reply.imageEntries) {
          if (entry.url) {
            resolvedUrls.push(entry.url);
            continue;
          }
          if (!UUID_RE.test(entry.mediaId)) continue;
          for (let attempt = 0; attempt < 6; attempt++) {
            const mediaRes = await evalFlowRpc(ctx, pid, projectPageUrl, {
              rpcId: 'as29s',
              argument: [entry.mediaId],
              recaptchaAction: '',
              sourcePath: `/project/${projectId}/edit/${entry.mediaId}`,
            }).catch(() => null);
            if (mediaRes && mediaRes.status < 400) {
              const mediaReply = parseFlowReply(mediaRes.text, 'as29s', projectId);
              if (mediaReply.images.length) {
                resolvedUrls.push(...mediaReply.images);
                break;
              }
            }
            if (attempt < 5) await new Promise((r) => setTimeout(r, 2000));
          }
        }
        images = [...new Set(resolvedUrls)];
      }

      const done = isVideo ? reply.videos.length > 0 : images.length > 0;
      if (!done && (!isVideo || !reply.remote))
        return {
          status: 502,
          body: {
            error:
              'Flow 未返回作品或操作编号，请先到网页确认结果' +
              (reply.errorCode ? ` (${reply.errorCode})` : ''),
          },
        };
      const state = done ? 'succeeded' : 'processing';
      return {
        status: 200,
        state,
        remote: reply.remote,
        body: {
          status: state,
          images,
          videos: reply.videos,
          data: images.map((url) => ({ url })),
        },
      };
    },
  });
};
