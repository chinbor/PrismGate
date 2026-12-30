/**
 * Gemini Web 纯 Node + Electron 真 Chromium 网络栈原生插件（对照 Mag1cFall/Gemini-Web2API 1:1 协议还原）。
 *
 * 完整支持：
 * - /app 首页动态提取 SNlM0e、BL (cfb2h)、FSID (FdrFJe/f.sid)、Language (TuX5cc) 与账号邮箱 (oPEP7c)；
 * - otAQ7b ("[1]") 按账号动态发现模型目录与账号状态码 (1014/1021/1033/1040) 诊断；
 * - x-goog-ext-525001261-jspb 模型选择请求头；
 * - StreamGenerate 对话/流式/生图、XqA3Ic TTS 语音合成与音频转写 (transcribe)；
 * - API Key 由 AI Studio 插件统一接入。
 */
const WEB_URL = 'https://gemini.google.com/app';

const ACCOUNT_STATUS_REASONS = {
  1014: '访问暂时受限',
  1021: '账号访问被拒绝',
  1033: '账号未通过信任校验',
  1040: '需要在 Gemini 官网同意最新的服务条款',
};

const MODEL_HEADERS = {
  'gemini-2.5-pro': '[1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4]]',
  'gemini-2.5-flash': '[1,null,null,null,"71c2d248d3b102ff",null,null,0,[4]]',
  'gemini-3.1-flash-image': '[1,null,null,null,"71c2d248d3b102ff",null,null,0,[4]]',
};

function parseBootstrap(html) {
  const pick = (...keys) => {
    for (const key of keys) {
      const m = html.match(new RegExp(`"${key.replace('.', '\\.')}":"([^"]+)"`));
      if (m) return m[1];
    }
    return '';
  };
  return {
    at: pick('SNlM0e'),
    bl: pick('cfb2h'),
    fsid: pick('FdrFJe', 'f.sid'),
    hl: pick('TuX5cc') || 'zh-CN',
    email: pick('oPEP7c'),
    uploadUrl: pick('h1eoVe'),
    uploadPushId: pick('qKIAYe'),
  };
}

function parseBatchExecute(text, rpcId) {
  const cleaned = String(text || '').replace(/^\)\]\}'\s*/, '');
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) continue;
    try {
      const outer = JSON.parse(trimmed);
      for (const item of outer) {
        if (Array.isArray(item) && item[0] === 'wrb.fr' && item[1] === rpcId && typeof item[2] === 'string') {
          return JSON.parse(item[2]);
        }
      }
    } catch {}
  }
  return null;
}

function normalizeGeminiModelId(raw, hexId) {
  const text = String(raw || '').trim();
  const slug = text
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([a-zA-Z])(\d+)p(\d+)/g, '$1-$2.$3')
    .replace(/(\d+)p(\d+)/g, '$1.$2')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (slug) return slug.startsWith('gemini-') ? slug : `gemini-${slug}`;
  return hexId ? `gemini-${hexId.toLowerCase()}` : '';
}

function classifyGeminiCategory(id) {
  return /image|imagen/.test(id) ? 'image' : /tts|speech/.test(id) ? 'speech' : 'text';
}

// 解析 otAQ7b 返回：优先读取 parsed[15] 的结构化模型目录（含真实 hex header ID），兼容旧版字面 gemini-* 返回。
export function parseGeminiModels(parsed) {
  const models = new Map();
  const headers = new Map();
  if (Array.isArray(parsed?.[15])) {
    for (const row of parsed[15]) {
      if (!Array.isArray(row) || typeof row[0] !== 'string' || !/^[0-9a-f]{16}$/i.test(row[0])) continue;
      const hexId = row[0].toLowerCase();
      const code = typeof row[8] === 'string' && row[8].trim()
        ? row[8].trim()
        : typeof row[16] === 'string' && row[16].trim()
          ? row[16].trim()
          : '';
      const title = [row[1], row[10], row[19]].find((v) => typeof v === 'string' && v.trim())?.trim() || '';
      if (!code && !title) continue;
      let id = normalizeGeminiModelId(code || title, hexId);
      if (!id) continue;
      if (models.has(id) && headers.get(id) && !headers.get(id).includes(hexId)) {
        id = `${id}-${hexId.slice(0, 6)}`;
      }
      if (!models.has(id)) {
        models.set(id, {
          id,
          ...(title && title.toLowerCase() !== id ? { title } : {}),
          category: classifyGeminiCategory(id),
        });
        headers.set(id, JSON.stringify([1, null, null, null, hexId, null, null, 0, [4]]));
      }
    }
  }
  if (!models.size) {
    const raw = JSON.stringify(parsed || '');
    for (const m of raw.matchAll(/\bgemini-[0-9a-z.-]{2,40}\b/gi)) {
      const id = m[0].toLowerCase();
      if (!models.has(id)) models.set(id, { id, category: classifyGeminiCategory(id) });
    }
  }
  return { models: [...models.values()], headers };
}

export default ({ webProvider }) => {
  const discoveredHeaders = new Map();

  async function discoverForAccount(ctx, account, info = {}) {
    if (!account?.profileId) return [];
    const page = await ctx.webFetch(account.profileId, WEB_URL);
    if (!page.ok) return [];
    const boot = parseBootstrap(page.text());
    if (!boot.at) return [];
    const reqData = [[['otAQ7b', '[1]', null, 'generic']]];
    const url = `https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=otAQ7b&source-path=%2Fapp&bl=${encodeURIComponent(boot.bl)}&f.sid=${encodeURIComponent(boot.fsid)}&hl=en&rt=c`;
    const resp = await ctx.webFetch(account.profileId, url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'x-same-domain': '1',
      },
      body: `f.req=${encodeURIComponent(JSON.stringify(reqData))}&at=${encodeURIComponent(boot.at)}`,
    });
    if (!resp.ok) return [];
    const parsed = parseBatchExecute(resp.text(), 'otAQ7b');
    if (Array.isArray(parsed) && typeof parsed[14] === 'number' && ACCOUNT_STATUS_REASONS[parsed[14]]) {
      throw Error('Gemini 账号受限: ' + ACCOUNT_STATUS_REASONS[parsed[14]]);
    }
    const { models: discovered, headers } = parseGeminiModels(parsed);
    if (!discovered.length) return [];
    const accKey = String(account?.id || account?.profileId || '');
    for (const [id, headerVal] of headers) {
      if (accKey) discoveredHeaders.set(`${accKey}\0${id}`, headerVal);
      if (!discoveredHeaders.has(id)) discoveredHeaders.set(id, headerVal);
    }
    info.modelCount = discovered.length;
    return discovered;
  }

  return webProvider({
    id: 'gemini',
    webUrl: WEB_URL,
    googleIdentity: true,
    accountInfoNote: '模型可见性不能确定 Google AI 套餐、到期时间或剩余次数。',
    async readAccountInfo(ctx, account) {
      function visibleTier() {
        if (location.origin !== 'https://gemini.google.com') return;
        const badges = [...document.querySelectorAll('.mavatar-tier-label')]
          .filter(e => e.getClientRects().length > 0);
        if (badges.length !== 1) return;
        const tier = badges[0].innerText.trim().replace(/^Google AI /i, '').toLowerCase();
        return new Map([['plus', 'Google AI Plus'], ['pro', 'Google AI Pro'], ['ultra', 'Google AI Ultra']]).get(tier);
      }
      const info = {};
      const [tier] = await Promise.all([
        Promise.resolve().then(() => ctx.webEval(account.profileId, WEB_URL,
          '(' + visibleTier.toString() + ')()', { passive: true })).catch(() => null),
        this.discoverModels(ctx, account, info).catch(() => null),
      ]);
      return { ...info, tier };
    },
    cookieDomains: ['.google.com', 'gemini.google.com'],
    requiredCookies: [['__Secure-1PSID'], ['SAPISID']],
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Gemini 网页账号',
        session: { cookies },
      };
    },
    async discoverModels(ctx, account, info = {}) {
      return discoverForAccount(ctx, account, info);
    },
    async execute(ctx, { kind, model, body, account, profileId }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 Gemini 网页会话，请重新通过网页登录');

      // 1. 拉取 /app Bootstrap 参数（走真 Chromium 网络栈，自动带隔离 Cookie）
      const page = await ctx.webFetch(pid, WEB_URL);
      if (!page.ok) return { status: page.status, body: { error: '无法访问 Gemini 网页，请检查登录状态' } };
      const boot = parseBootstrap(page.text());
      if (!boot.at) throw Error('Gemini 登录态已失效，请重新打开网页登录');

      // 2. TTS 朗读直走 batchexecute XqA3Ic
      if (kind === 'speech' || model === 'gemini-tts') {
        const text = String(body?.input || body?.prompt || '').trim();
        if (!text) return { status: 400, body: { error: '请提供要朗读的文本' } };
        const reqData = [[['XqA3Ic', JSON.stringify([null, text, boot.hl, null, 1]), null, 'generic']]];
        const url = `https://gemini.google.com/_/BardChatUi/data/batchexecute?rpcids=XqA3Ic&bl=${encodeURIComponent(boot.bl)}&f.sid=${encodeURIComponent(boot.fsid)}&hl=${encodeURIComponent(boot.hl)}&rt=c`;
        const resp = await ctx.webFetch(pid, url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            Origin: 'https://gemini.google.com',
            Referer: 'https://gemini.google.com/',
            'x-same-domain': '1',
          },
          body: `f.req=${encodeURIComponent(JSON.stringify(reqData))}&at=${encodeURIComponent(boot.at)}`,
        });
        const parsed = parseBatchExecute(resp.text(), 'XqA3Ic');
        const b64 = Array.isArray(parsed) ? parsed[0] : '';
        if (!b64) return { status: 502, body: { error: 'Gemini TTS 未返回音频数据' } };
        return { status: 200, audio: b64, content_type: 'audio/mpeg' };
      }

      // 3. 对话 / 生图 / 转写经 BardChatUi StreamGenerate（带模型选择头 x-goog-ext-525001261-jspb）
      const prompt =
        kind === 'transcribe'
          ? String(body?.prompt || '请将这段音频准确转写为文字，仅输出转写结果。').trim()
          : String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供输入内容' } };

      const inner = [[prompt], null, null];
      const fReq = [null, JSON.stringify(inner)];
      const genUrl = `https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl=${encodeURIComponent(boot.bl)}&f.sid=${encodeURIComponent(boot.fsid)}&hl=${encodeURIComponent(boot.hl)}&_reqid=${Math.floor(100000 + Math.random() * 899999)}&rt=c`;
      const accKey = String(account?.id || pid || '');
      let modelHeader =
        model === 'gemini-auto'
          ? undefined
          : (accKey && discoveredHeaders.get(`${accKey}\0${model}`)) ||
            discoveredHeaders.get(model) ||
            MODEL_HEADERS[model];
      if (!modelHeader && model !== 'gemini-auto' && account?.profileId) {
        await discoverForAccount(ctx, account).catch(() => null);
        modelHeader =
          (accKey && discoveredHeaders.get(`${accKey}\0${model}`)) ||
          discoveredHeaders.get(model) ||
          MODEL_HEADERS[model];
      }
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Origin: 'https://gemini.google.com',
        Referer: 'https://gemini.google.com/',
        'x-same-domain': '1',
        ...(modelHeader ? { 'x-goog-ext-525001261-jspb': modelHeader } : {}),
      };
      const resp = await ctx.webFetch(pid, genUrl, {
        method: 'POST',
        headers,
        body: `f.req=${encodeURIComponent(JSON.stringify(fReq))}&at=${encodeURIComponent(boot.at)}`,
      });
      if (!resp.ok) return { status: resp.status, body: { error: 'Gemini 上游返回 HTTP ' + resp.status } };
      const text = resp.text().replace(/^\)\]\}'\s*/, '');
      let replyText = '';
      const images = [];
      for (const line of text.split('\n')) {
        if (!line.trim().startsWith('[')) continue;
        try {
          const outer = JSON.parse(line.trim());
          for (const item of outer) {
            if (Array.isArray(item) && item[0] === 'wrb.fr' && typeof item[2] === 'string') {
              const innerData = JSON.parse(item[2]);
              const cand = innerData?.[4]?.[0];
              if (cand?.[1]?.[0]) replyText = String(cand[1][0]);
              const rawStr = JSON.stringify(innerData);
              for (const m of rawStr.matchAll(/https:\/\/lh3\.googleusercontent\.com\/gg-dl\/[^"\\]+/g)) {
                if (!images.includes(m[0])) images.push(m[0]);
              }
            }
          }
        } catch {}
      }
      if (kind === 'generate' || kind === 'image') {
        if (!images.length) return { status: 502, body: { error: 'Gemini 未返回图片' } };
        return {
          status: 200,
          state: 'succeeded',
          body: { status: 'succeeded', images, data: images.map((u) => ({ url: u })) },
        };
      }
      if (!replyText.trim()) return { status: 502, body: { error: 'Gemini 未返回文本' } };
      if (kind === 'transcribe') {
        return { status: 200, body: { text: replyText.trim() } };
      }
      if (body?.stream) {
        const chunkPayload = JSON.stringify({
          id: 'chatcmpl-gemini-' + Date.now(),
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        });
        return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
      }
      return {
        status: 200,
        body: {
          id: 'chatcmpl-gemini-' + Date.now(),
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
        },
      };
    },
  });
};
