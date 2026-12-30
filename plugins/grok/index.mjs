/**
 * Grok 纯 Node + Electron 真 Chromium 网络栈原生插件（对照 chenyme/grok2api v3.2.0 Web 订阅通道 1:1 还原）。
 *
 * 完整支持：
 * - Grok Web 订阅全量模型目录 (grok-chat-fast/auto/expert/heavy, grok-imagine-image-lite/standard/quality/2.0/edit, grok-imagine-video)；
 * - 按账号实时拉取 https://grok.com/rest/models 并过滤不支持的 realtime/music 条目；
 * - 经由 ctx.webFetch（真 Chrome TLS/HTTP2 指纹与 cf_clearance）直接调用对话、生图与生视频接口。
 */
import { randomUUID } from 'node:crypto';

const WEB_URL = 'https://grok.com/';
const CHAT_ENDPOINT = 'https://grok.com/rest/app-chat/conversations/new';
const BLOCKED_SUBSTRINGS = ['realtime', 'music', 'imagine-music'];

const MODELS = [
  { id: 'grok-chat-fast', category: 'text', upstream: 'grok-3-mini', mode: 'MODEL_MODE_FAST' },
  { id: 'grok-chat-auto', category: 'text', upstream: 'grok-3', mode: 'MODEL_MODE_AUTO' },
  { id: 'grok-chat-expert', category: 'text', upstream: 'grok-3', mode: 'MODEL_MODE_EXPERT' },
  { id: 'grok-chat-heavy', category: 'text', upstream: 'grok-3', mode: 'MODEL_MODE_HEAVY' },
  { id: 'grok-imagine-image-lite', category: 'image', upstream: 'grok-3', mode: 'MODEL_MODE_FAST' },
  { id: 'grok-imagine-image', category: 'image', upstream: 'grok-3', mode: 'MODEL_MODE_AUTO' },
  { id: 'grok-imagine-image-quality', category: 'image', upstream: 'grok-3', mode: 'MODEL_MODE_EXPERT' },
  { id: 'grok-imagine-image-2.0', category: 'image', upstream: 'grok-3', mode: 'MODEL_MODE_AUTO' },
  { id: 'grok-imagine-image-edit', category: 'image', upstream: 'grok-3', mode: 'MODEL_MODE_AUTO' },
  { id: 'grok-imagine-video', category: 'video', upstream: 'grok-3', mode: 'MODEL_MODE_AUTO' },
];

export default ({ webProvider }) =>
  webProvider({
    id: 'grok',
    webUrl: WEB_URL,
    pageIdentity: function pageIdentity(origin, mask, reveal) {
      if (location.origin !== origin) return null;
      const buttons = [...document.querySelectorAll('button[aria-label]')].filter(el =>
        el.getClientRects().length && /(?:账户菜单|帐号菜单|账号菜单|帳戶選單|account menu)$/i.test(el.ariaLabel));
      if (buttons.length !== 1) return null;
      const emails = buttons[0].ariaLabel.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi);
      if (emails?.length === 1) return reveal ? emails[0] : mask(emails[0]);
      const name = buttons[0].innerText.trim();
      return !reveal && name.length >= 2 && buttons[0].ariaLabel.startsWith(name)
        ? name.slice(0, 1) + '•••' + (name.length > 3 ? name.slice(-1) : '') : null;
    },
    accountInfoNote: 'Grok 网页模型目录未提供可核实的订阅期限或剩余次数。',
    async readAccountInfo(ctx, account) {
      const quota = async (modelName) => {
        const res = await ctx.webFetch(account.profileId, WEB_URL + 'rest/rate-limits', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelName }), redirect: 'error',
        });
        if (!res.ok) return;
        const data = res.json();
        return { label: '对话 ' + modelName, remaining: data.remainingQueries, total: data.totalQueries };
      };
      const [models, auto, fast] = await Promise.all([
        this.discoverModels(ctx, account).catch(() => []), quota('auto').catch(() => null), quota('fast').catch(() => null),
      ]);
      return { modelCount: models.length, quotas: [auto, fast] };
    },
    cookieDomains: ['grok.com', '.grok.com', 'x.ai', '.x.ai'],
    requiredCookies: [['sso'], ['sso-rw']],
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Grok 网页账号',
        session: { cookies },
      };
    },
    async discoverModels(ctx, account) {
      if (!account?.profileId) return [];
      const resp = await ctx.webFetch(account.profileId, 'https://grok.com/rest/models', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://grok.com',
          Referer: 'https://grok.com/',
        },
        body: '{}',
      });
      if (!resp.ok) return [];
      let body;
      try {
        body = JSON.parse(resp.text());
      } catch {
        return [];
      }
      const list = Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : [];
      const availableRaw = new Set();
      for (const item of list) {
        const id = typeof item === 'string' ? item : item?.modelId || item?.id || item?.name;
        if (typeof id === 'string' && id.trim()) availableRaw.add(id.trim().toLowerCase());
      }
      // 仅按当前账号 /rest/models 实际返回的模型与订阅能力发现，绝不把账号无权的模型（如 Heavy 专属）硬塞进目录。
      const hasHeavy = [...availableRaw].some((id) => id.includes('heavy'));
      const hasImagine = [...availableRaw].some((id) => id.includes('imagine'));
      const merged = new Map();
      for (const m of MODELS) {
        if (m.id === 'grok-chat-heavy' && !hasHeavy) continue;
        if (m.category === 'image' && !hasImagine) continue;
        if (m.category === 'video') continue; // 当前 Web 对话端点不支持直接返回视频，避免暴露不可达模型
        merged.set(m.id, { id: m.id, category: m.category });
      }
      for (const item of list) {
        const id = typeof item === 'string' ? item : item?.modelId || item?.id || item?.name;
        if (typeof id !== 'string' || !id.trim()) continue;
        const clean = id.trim();
        const lower = clean.toLowerCase();
        if (
          BLOCKED_SUBSTRINGS.some((bad) => lower.includes(bad)) ||
          lower.startsWith('grok-plugins-') ||
          lower.startsWith('imagine-agent-') ||
          lower.includes('prompt-enhance') ||
          lower.includes('companion')
        ) {
          continue;
        }
        if (!merged.has(clean)) {
          merged.set(clean, {
            id: clean,
            category: /video/i.test(clean) ? 'video' : /image|imagine/i.test(clean) ? 'image' : 'text',
          });
        }
      }
      return [...merged.values()];
    },
    async execute(ctx, { kind, model, body, account, profileId }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 Grok 网页会话，请先点击「网页登录」');
      const prompt = String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供提示词' } };
      const spec = MODELS.find((m) => m.id === model) || { upstream: model, mode: 'MODEL_MODE_AUTO' };
      const isImage = kind === 'generate' || kind === 'image' || spec.category === 'image';
      const isVideo = kind === 'video' || spec.category === 'video';

      // Grok Web 生图走独立 Imagine WebSocket 协议 (wss://grok.com/ws/imagine/listen)
      if (isImage && typeof ctx.webEval === 'function') {
        const want = Math.max(1, Math.min(4, Number(body?.n || 1)));
        const wsRes = await ctx
          .webEval(
            pid,
            'https://grok.com/imagine',
            `(async () => {
              const prompt = ${JSON.stringify(prompt)};
              const want = ${want};
              return await new Promise((resolve) => {
                const ws = new WebSocket('wss://grok.com/ws/imagine/listen');
                const imgs = [];
                let errCode = '';
                let errMsg = '';
                const finish = (out) => {
                  clearTimeout(timer);
                  try { ws.close(); } catch {}
                  resolve(out);
                };
                const timer = setTimeout(() => finish({ images: imgs, errCode, errMsg, timeout: true }), 45000);
                ws.onopen = () => {
                  ws.send(JSON.stringify({
                    type: 'conversation.item.create',
                    timestamp: Date.now(),
                    item: { type: 'message', content: [{ type: 'input_text', text: prompt }] },
                  }));
                };
                ws.onmessage = (ev) => {
                  try {
                    const msg = JSON.parse(String(ev.data || ''));
                    if (msg?.type === 'error') {
                      errCode = String(msg.err_code || '');
                      errMsg = String(msg.err_msg || '');
                      if (/usage_pool_exhausted|rate_limit|limit/i.test(errCode + ' ' + errMsg)) {
                        return finish({ images: imgs, errCode, errMsg, rateLimited: true });
                      }
                      return;
                    }
                    const candUrl = msg?.url || msg?.image_url || msg?.imageUrl || msg?.data?.url;
                    if (typeof candUrl === 'string' && candUrl) {
                      const abs = candUrl.startsWith('http') ? candUrl : 'https://assets.grok.com/' + candUrl.replace(/^\\/+/, '');
                      if (!imgs.includes(abs)) imgs.push(abs);
                    }
                    const b64 = msg?.blob || msg?.image || msg?.b64_json;
                    if (typeof b64 === 'string' && b64.length > 200) {
                      const dataUrl = b64.startsWith('data:') ? b64 : 'data:image/jpeg;base64,' + b64;
                      if (!imgs.includes(dataUrl)) imgs.push(dataUrl);
                    }
                    if (imgs.length >= want && (msg?.is_final || msg?.type === 'image' || msg?.status === 'completed')) {
                      return finish({ images: imgs, errCode, errMsg });
                    }
                  } catch {}
                };
                ws.onerror = () => finish({ images: imgs, errCode: 'ws_error', errMsg: 'WebSocket 连接失败' });
                ws.onclose = () => finish({ images: imgs, errCode, errMsg });
              });
            })()`,
          )
          .catch(() => null);
        if (wsRes?.rateLimited) {
          return {
            status: 429,
            body: { error: `Grok Imagine 触发额度/频率限制（${wsRes.errCode || wsRes.errMsg}），请稍后重试` },
          };
        }
        if (Array.isArray(wsRes?.images) && wsRes.images.length) {
          return {
            status: 200,
            state: 'succeeded',
            body: {
              status: 'succeeded',
              images: wsRes.images,
              videos: [],
              data: wsRes.images.map((url) => ({ url })),
            },
          };
        }
      }
      const payload = {
        temporary: true,
        modelName: spec.upstream,
        modelMode: spec.mode,
        message: prompt,
        fileAttachments: [],
        imageAttachments: Array.isArray(body?.images) ? body.images.slice(0, 4) : [],
        disableSearch: false,
        enableImageGeneration: isImage,
        returnImageBytes: false,
        returnRawGrokInXaiRequest: false,
        enableImageStreaming: false,
        imageGenerationCount: Number(body?.n || 2),
        forceConcise: false,
        toolOverrides: isVideo ? { videoGen: true } : {},
        enableSideBySide: false,
        sendFinalMetadata: true,
        isReasoning: model.includes('expert') || model.includes('heavy'),
      };

      const resp = await ctx.webFetch(pid, CHAT_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://grok.com',
          Referer: 'https://grok.com/',
          'x-xai-request-id': randomUUID(),
        },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) {
        if (resp.status === 403) {
          return {
            status: 403,
            invalidateModels: true,
            body: { code: 'ACCOUNT_MODEL_UNAUTHORIZED', error: '当前 Grok 订阅账号无权使用该模型，已触发目录刷新' },
          };
        }
        return { status: resp.status, body: { error: 'Grok 网页接口返回 HTTP ' + resp.status } };
      }

      let fullText = '';
      const images = [];
      const videos = [];
      let rateLimited = false;
      let streamError = '';
      const rawText = resp.text();
      for (const line of rawText.split('\n')) {
        const s = line.trim();
        if (!s.startsWith('{')) continue;
        try {
          const item = JSON.parse(s);
          if (item?.error) {
            const msg = typeof item.error === 'string' ? item.error : item.error.message || JSON.stringify(item.error);
            if (/rate.?limit|too many|quota|limit.?exceeded/i.test(msg)) rateLimited = true;
            if (!streamError) streamError = msg;
          }
          const r = item?.result?.response || item?.result || item;
          if (r?.isRateLimited || r?.rateLimitStatus?.isRateLimited || /rate.?limit|limit.?reached/i.test(String(r?.error || ''))) {
            rateLimited = true;
          }
          if (typeof r?.token === 'string') fullText += r.token;
          if (typeof r?.modelResponse?.message === 'string' && r.modelResponse.message) {
            fullText = r.modelResponse.message;
          }
          for (const u of r?.modelResponse?.generatedImageUrls || []) {
            const abs = u.startsWith('http') ? u : 'https://assets.grok.com/' + u.replace(/^\/+/, '');
            if (!images.includes(abs)) images.push(abs);
          }
          for (const att of r?.modelResponse?.fileAttachmentsMetadataFinal || []) {
            const u = att?.fileUri || att?.url || '';
            if (typeof u === 'string' && u) {
              const abs = u.startsWith('http') ? u : 'https://assets.grok.com/' + u.replace(/^\/+/, '');
              if (/\.(mp4|webm)(\?|$)/i.test(abs)) {
                if (!videos.includes(abs)) videos.push(abs);
              } else if (!images.includes(abs)) {
                images.push(abs);
              }
            }
          }
          const vUrl = r?.streamingVideoGenerationResponse?.videoUrl;
          if (typeof vUrl === 'string' && vUrl) {
            const abs = vUrl.startsWith('http') ? vUrl : 'https://assets.grok.com/' + vUrl.replace(/^\/+/, '');
            if (!videos.includes(abs)) videos.push(abs);
          }
        } catch {}
      }

      if (rateLimited && !fullText.trim() && !images.length && !videos.length) {
        return { status: 429, body: { error: 'Grok 触发频率限制，请稍后重试' } };
      }
      if (isImage || isVideo) {
        if (!(isVideo ? videos : images).length) {
          const hint = streamError ? `（${streamError.slice(0, 120)}）` : fullText ? `（Grok 回复：${fullText.slice(0, 120)}）` : '';
          return { status: rateLimited ? 429 : 502, body: { error: 'Grok 未返回所请求的媒体' + hint } };
        }
        return {
          status: 200,
          state: 'succeeded',
          body: {
            status: 'succeeded',
            images,
            videos,
            data: images.map((url) => ({ url })),
          },
        };
      }
      if (!fullText.trim()) {
        if (rateLimited || /rate.?limit|limit|quota/i.test(rawText)) {
          return { status: 429, body: { error: 'Grok 触发频率限制，请稍后重试' } };
        }
        return { status: 502, body: { error: 'Grok 未返回文本' + (streamError ? `（${streamError.slice(0, 120)}）` : '') } };
      }
      if (body?.stream) {
        const chunkPayload = JSON.stringify({
          id: 'chatcmpl-grok-' + Date.now(),
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: fullText }, finish_reason: 'stop' }],
        });
        return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
      }
      return {
        status: 200,
        body: {
          id: 'chatcmpl-grok-' + Date.now(),
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: fullText }, finish_reason: 'stop' }],
        },
      };
    },
  });
