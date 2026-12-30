/**
 * Muse 纯 Node + Electron 内置 Chromium 隔离页面原生插件（对照 czg86389-hub/muse2api 1:1 协议还原）。
 *
 * 完整支持：
 * - 通过 Electron 隔离窗口登录 https://muse.ai/（hatch_sess Cookie）；
 * - 页面内参考图附件注入 (DataTransfer -> input[type="file"])；
 * - 精准监控 [data-testid^="hatch-chat-attachment-presentation-"] 新生成的图/视频附件；
 * - 识别模型文本拒绝 (MuseModelRefusal)，避免把拒绝说明误判为媒体成功。
 */
const WEB_URL = 'https://muse.ai/';
const NEW_THREAD_URL = 'https://muse.ai/thread/new';

const MODELS = [
  { id: 'muse-spark', category: 'text' },
  { id: 'muse-image', category: 'image' },
  { id: 'muse-image-2.0', category: 'image' },
  { id: 'muse-video', category: 'video' },
  { id: 'muse-video-2.0', category: 'video' },
];

function buildMusePollVideoScript() {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const isGenerating = () => Boolean(
      document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="停止"]')
    );
    const collectVideos = () => {
      const vids = [];
      const seen = new Set();
      for (const el of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"] video, div[class*="hatch-agent-bubble-bg"] video')) {
        if (el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]')) continue;
        const s = el.currentSrc || el.src || el.querySelector('source')?.src || '';
        if (s && !seen.has(s)) { seen.add(s); vids.push(s); }
      }
      return vids;
    };
    const tryOpenVideoViewer = async () => {
      const stale = new Set(
        [...document.querySelectorAll('[role="dialog"] video, [aria-modal="true"] video')]
          .map((v) => v.currentSrc || v.src || '')
          .filter(Boolean),
      );
      const candidates = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')]
        .filter((el) => !el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]'));
      const target = candidates[candidates.length - 1];
      if (!target) return '';
      (target.querySelector('button,[role="button"],img,video') || target).click();
      const viewDeadline = Date.now() + 12000;
      let foundSrc = '';
      while (Date.now() < viewDeadline) {
        await sleep(350);
        for (const v of document.querySelectorAll('video')) {
          const s = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (!s || stale.has(s) || !v.closest('[role="dialog"],[aria-modal="true"]')) continue;
          if (v.videoWidth > 0 && v.videoHeight > 0) { foundSrc = s; break; }
        }
        if (foundSrc) break;
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      return foundSrc;
    };
    const toDataUrlIfBlob = async (src) => {
      if (!src || !src.startsWith('blob:')) return src;
      try {
        const blob = await (await fetch(src)).blob();
        return await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : src);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
      } catch { return src; }
    };
    await sleep(600);
    let videos = collectVideos();
    const generating = isGenerating();
    if (!videos.length && !generating) {
      const v = await tryOpenVideoViewer();
      if (v) videos.push(v);
    }
    const outVideos = [];
    for (const src of videos) outVideos.push(await toDataUrlIfBlob(src));
    const bubbles = [...document.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')].filter((b) => /hatch-agent-bubble-bg/.test(b.className || ''));
    const lastText = bubbles.length ? (bubbles[bubbles.length - 1].innerText || '').trim() : '';
    return { videos: outVideos, generating, lastText, url: location.href };
  })()`;
}

function buildMuseEvalScript(prompt, expectMedia, expectVideo = false, refDataUrls = []) {
  return `(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const visible = (el) => Boolean(el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden');
    const scrollBottom = () => {
      const els = [...document.querySelectorAll('*')].filter((e) => {
        const s = getComputedStyle(e);
        return (s.overflowY === 'auto' || s.overflowY === 'scroll') && e.scrollHeight > e.clientHeight + 100;
      });
      els.sort((a, b) => b.scrollHeight - a.scrollHeight);
      if (els[0]) els[0].scrollTop = els[0].scrollHeight;
      const se = document.scrollingElement || document.body;
      if (se) se.scrollTop = se.scrollHeight;
    };
    const getChatScope = () =>
      document.querySelector('main,[class*="chat-scroll"],[class*="hatch-chat-scroll"]') || document.body;
    const getAgentBubbles = () => {
      const scope = getChatScope();
      return [...scope.querySelectorAll('div[class*="hatch-chat-groupable-bubble"]')]
        .filter((b) => /hatch-agent-bubble-bg/.test(b.className || ''));
    };
    const isGenerating = () => Boolean(
      document.querySelector('[data-testid="hatch-composer-stop-button"]') ||
      document.querySelector('button[aria-label*="Stop" i]') ||
      document.querySelector('button[aria-label*="停止"]')
    );
    const collectMedia = () => {
      const imgs = [];
      const vids = [];
      const seen = new Set();
      const addEl = (el, tid) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        if (el.closest('form, [class*="chat-user-bubble"], [class*="group/msg"], [data-testid*="presentation-file"]')) return;
        const v = el.querySelector('video') || (el.tagName === 'VIDEO' ? el : null);
        const img = el.querySelector('img') || (el.tagName === 'IMG' ? el : null);
        const isVid = (tid || '').includes('video') || Boolean(v);
        if (v) {
          const vSrc = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (vSrc && !seen.has('v:' + vSrc)) {
            seen.add('v:' + vSrc);
            vids.push(vSrc);
          }
        }
        if (img && !isVid) {
          const iSrc = img.currentSrc || img.src || '';
          if (iSrc && !iSrc.includes('avatar') && !iSrc.includes('emoji') && !seen.has('i:' + iSrc)) {
            seen.add('i:' + iSrc);
            imgs.push(iSrc);
          }
        }
      };
      for (const a of document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')) {
        addEl(a, a.getAttribute('data-testid') || '');
      }
      for (const m of document.querySelectorAll('div[class*="hatch-agent-bubble-bg"] img, div[class*="hatch-agent-bubble-bg"] video')) {
        const s = m.currentSrc || m.src || '';
        if (s && !s.includes('avatar') && !s.includes('emoji')) addEl(m.parentElement || m, 'agent-media');
      }
      return { images: imgs, videos: vids };
    };
    const toDataUrlIfBlob = async (src) => {
      if (!src || !src.startsWith('blob:')) return src;
      try {
        const resp = await fetch(src);
        const blob = await resp.blob();
        return await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : src);
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(blob);
        });
      } catch {
        return src;
      }
    };
    const findInput = () => {
      const h = document.querySelector('[data-hatch-shell-hydration-state]');
      if (h && h.getAttribute('data-hatch-shell-hydration-state') !== 'hydrated') return null;
      const tas = [...document.querySelectorAll('textarea')].filter((t) => visible(t) && !t.disabled);
      const preferred = tas.find((t) => !t.closest('[role="dialog"]')) || tas[0];
      if (preferred) return preferred;
      return [...document.querySelectorAll('[contenteditable="true"], [role="textbox"]')].find(visible) || null;
    };
    const findSendButton = (ta) => {
      if (!ta) return null;
      const labelRe = /^(?:send(?:\s+message)?|发送(?:消息)?|發送(?:訊息)?|傳送(?:訊息)?|送出)$/i;
      const testIdRe = /^(?:hatch-composer-send-button|composer-send-button|send-button)$/i;
      const isSend = (b) => {
        if (!visible(b) || b.closest(
          'aside,nav,[role="navigation"],div[class*="chat-user-bubble"],div[class*="group/msg"],div[class*="hatch-chat-groupable-bubble"]'
        )) return false;
        return (
          labelRe.test((b.getAttribute('aria-label') || '').trim()) ||
          testIdRe.test((b.getAttribute('data-testid') || '').trim()) ||
          labelRe.test((b.innerText || '').trim())
        );
      };
      for (let r = ta.parentElement; r && r !== document.body; r = r.parentElement) {
        const b = [...r.querySelectorAll('button,[role="button"]')].find(isSend);
        if (b) return b;
        if (r.matches('form,main,[role="main"]')) break;
      }
      const form = ta.closest('form');
      if (form) {
        const sub = form.querySelector('button[type="submit"]');
        if (sub && visible(sub)) return sub;
      }
      return null;
    };
    const isBtnDisabled = (b) =>
      Boolean(b.disabled || b.matches(':disabled') || b.getAttribute('aria-disabled') === 'true' || b.closest('[inert]'));

    let input = null;
    for (let i = 0; i < 30; i++) {
      input = findInput();
      if (input) break;
      await sleep(500);
    }
    if (!input) throw new Error('Muse 页面未就绪或未登录，请重新打开网页确认登录状态');

    const refs = ${JSON.stringify(refDataUrls)};
    if (refs.length) {
      const fileInput = document.querySelector('input[type="file"]');
      if (fileInput) {
        const dt = new DataTransfer();
        for (let idx = 0; idx < refs.length; idx++) {
          const resp = await fetch(refs[idx]);
          const blob = await resp.blob();
          dt.items.add(new File([blob], 'ref-' + idx + '.png', { type: blob.type || 'image/png' }));
        }
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        await sleep(800);
      }
    }

    scrollBottom();
    const baseMedia = collectMedia();
    const beforeImages = new Set(baseMedia.images);
    const beforeVideos = new Set(baseMedia.videos);
    const baseBubbles = getAgentBubbles();
    const baseCount = baseBubbles.length;
    const baseLastEl = baseBubbles[baseBubbles.length - 1] || null;
    const baseLastText = baseLastEl ? (baseLastEl.innerText || '').trim() : '';

    input.scrollIntoView({ block: 'center', inline: 'nearest' });
    input.focus();
    if (input.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(input, ${JSON.stringify(prompt)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      input.textContent = ${JSON.stringify(prompt)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }

    let clicked = false;
    const sendDeadline = Date.now() + 3500;
    while (Date.now() < sendDeadline) {
      const btn = findSendButton(input);
      if (btn && !isBtnDisabled(btn)) {
        btn.click();
        clicked = true;
        break;
      }
      await sleep(100);
    }
    if (!clicked) {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    }

    const readNewTurnText = () => {
      const bs = getAgentBubbles();
      let turn = [];
      if (baseLastEl) {
        const idx = bs.indexOf(baseLastEl);
        if (idx >= 0) {
          turn = bs.slice(idx + 1);
        } else if (bs.length > baseCount) {
          turn = bs.slice(baseCount);
        } else if (bs.length > 0 && !document.contains(baseLastEl)) {
          const last = bs[bs.length - 1];
          const t = (last.innerText || '').trim();
          if (t && t !== baseLastText) turn = [last];
        }
      } else {
        turn = bs;
      }
      return turn.map((b) => (b.innerText || '').trim()).filter(Boolean).join('\\n');
    };

    const expectMediaFlag = ${JSON.stringify(expectMedia)};
    const expectVideoFlag = ${JSON.stringify(expectVideo)};
    const startedAt = Date.now();
    // 视频任务在提交并确认送达后（最多等待 25s 拿线程 URL）即转为异步 processing，交由 GET /v1/videos/:id 轮询，彻底避免单次 RPC 超时。
    const deadline = startedAt + (expectVideoFlag ? 25000 : expectMediaFlag ? 110000 : 90000);
    const images = [];
    const videos = [];
    let text = '';
    let stableTicks = 0;
    const interval = expectMediaFlag ? 600 : 300;

    // 移植自重构前 gateways/muse2api/engine.py (_open_video_viewer)：
    // 聊天区视频附件有时仅渲染封面图，需点击打开 [role=dialog]/[aria-modal=true] 查看器提取真正的 <video> src。
    const tryOpenVideoViewer = async () => {
      const stale = new Set(
        [...document.querySelectorAll('[role="dialog"] video, [aria-modal="true"] video')]
          .map((v) => v.currentSrc || v.src || '')
          .filter(Boolean),
      );
      const candidates = [...document.querySelectorAll('[data-testid^="hatch-chat-attachment-presentation-"]')]
        .filter((el) => !el.closest('form, [class*="chat-user-bubble"], [data-testid*="presentation-file"]'));
      const target = candidates[candidates.length - 1];
      if (!target) return '';
      const clickable = target.querySelector('button,[role="button"],img,video') || target;
      clickable.click();
      const viewDeadline = Date.now() + 18000;
      let foundSrc = '';
      while (Date.now() < viewDeadline) {
        await sleep(400);
        let best = null;
        for (const v of document.querySelectorAll('video')) {
          const s = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          if (!s || stale.has(s)) continue;
          if (!v.closest('[role="dialog"],[aria-modal="true"]')) continue;
          if (!(v.videoWidth > 0) || !(v.videoHeight > 0)) continue;
          const area = v.videoWidth * v.videoHeight;
          if (!best || area > best.area) best = { src: s, area };
        }
        if (best?.src) {
          foundSrc = best.src;
          break;
        }
      }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true }));
      return foundSrc;
    };

    while (Date.now() < deadline) {
      await sleep(interval);
      scrollBottom();
      if (expectMediaFlag) {
        const curMedia = collectMedia();
        for (const src of curMedia.images) {
          if (!beforeImages.has(src) && !images.includes(src)) images.push(src);
        }
        for (const src of curMedia.videos) {
          if (!beforeVideos.has(src) && !videos.includes(src)) videos.push(src);
        }
        if (expectVideoFlag ? videos.length > 0 : (images.length > 0 || videos.length > 0)) break;
      }
      const curText = readNewTurnText();
      const hasStop = isGenerating();
      if (curText) {
        if (curText === text) {
          stableTicks++;
          if (!expectMediaFlag) {
            if (!hasStop && stableTicks >= 4) break;
            if (hasStop && stableTicks >= 150) break;
          } else if (!hasStop && stableTicks >= 15 && Date.now() - startedAt > 8000) {
            if (expectVideoFlag && !videos.length) {
              const viewerSrc = await tryOpenVideoViewer();
              if (viewerSrc && !videos.includes(viewerSrc)) videos.push(viewerSrc);
            }
            break;
          }
        } else {
          text = curText;
          stableTicks = 0;
        }
      } else if (Date.now() - startedAt > 25000) {
        const tail = (document.body?.innerText || '').slice(-400);
        if (/Still sending|Delivery not confirmed|仍在发送中|正在发送|未确认送达/i.test(tail)) {
          return { deliveryFailed: true, text: '', images: [], videos: [] };
        }
      }
    }

    if (expectVideoFlag && !videos.length) {
      const viewerSrc = await tryOpenVideoViewer();
      if (viewerSrc && !videos.includes(viewerSrc)) videos.push(viewerSrc);
    }

    const outImages = [];
    for (const src of images) outImages.push(await toDataUrlIfBlob(src));
    const outVideos = [];
    for (const src of videos) outVideos.push(await toDataUrlIfBlob(src));
    const currentUrl = location.href;
    const isThreadUrl = new RegExp('^https://muse\\\\.ai/thread/(?!new(?:$|[/?#]))[^/?#]+', 'i').test(currentUrl);
    return {
      text,
      images: outImages,
      videos: outVideos,
      pending: expectVideoFlag && !outVideos.length && (isGenerating() || isThreadUrl),
      threadUrl: isThreadUrl ? currentUrl : '',
    };
  })()`;
}

export default ({ webProvider }) =>
  webProvider({
    id: 'muse',
    webUrl: WEB_URL,
    pageIdentity: function pageIdentity(origin, mask, reveal) {
      if (location.origin !== origin) return null;
      // 仅接受个人资料或设置中的当前账号，忽略聊天对象及助手的 identity。
      const fields = [...document.querySelectorAll(
        '[role="dialog"] input[autocomplete="email"], [role="dialog"] input[type="email"][readonly], [data-testid="account-email"]'
      )].filter(e => e.getClientRects().length);
      const emails = [...new Set(fields.map(e => (e.value || e.innerText || '').trim()).filter(mask))];
      if (emails.length === 1) return reveal ? emails[0] : mask(emails[0]);
      const names = [...document.querySelectorAll('[data-testid="account-name"], [role="dialog"] input[autocomplete="nickname"]')]
        .filter(e => e.getClientRects().length);
      if (names.length === 1 && !reveal) {
        const name = (names[0].value || names[0].innerText || '').trim();
        if (name.length >= 2) return name.slice(0, 1) + '•••' + (name.length > 3 ? name.slice(-1) : '');
      }
      if (reveal) return null;
      // 未打开设置弹窗时读取 Muse 当前 AI 助手昵称，明确标注“助手 · ”避免与用户邮箱混淆。
      const panel = document.querySelector('[data-testid="hatch-status-panel-sliding-surface"]');
      if (panel && panel.getClientRects().length) {
        const firstLine = (panel.innerText || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        if (firstLine && firstLine.length <= 24) return '助手 · ' + firstLine;
      }
      return null;
    },
    async readAccountInfo(ctx, { profileId }) {
      // 仅读取用户已打开的用量面板，不点击设置或切换页面。
      function visibleUsage() {
        const dialog = document.querySelector('[role="dialog"], dialog[open]');
        const lines = dialog?.innerText?.normalize('NFKC').split(/\n/).map(line => line.trim()) || [];
        const start = lines.findIndex(line => /^(Usage|用量|使用量)$/i.test(line));
        if (start < 0) return;
        const section = lines.slice(start + 1);
        const end = section.findIndex(line => /^(Language|语言|語言|Additional tokens|Extra tokens|额外|額外)/i.test(line));
        const usage = end < 0 ? section : section.slice(0, end);
        const tier = usage.find(line => /^[a-zA-Z0-9 +_-]{1,24}(?: plan|方案|计划|計劃)$/i.test(line));
        const percent = usage.join(' ').match(/(?<![\d.])(\d{1,3})\s*%\s*(?:used\b|已使用|已用)|已(?:使)?用\s*(\d{1,3})\s*%/i);
        const used = Number(percent?.[1] ?? percent?.[2]);
        return { tier, quotas: Number.isInteger(used) ? [{ label: '周额度百分比', total: 100, remaining: 100 - used }] : [] };
      }
      return ctx.webEval(profileId, WEB_URL, '(' + visibleUsage.toString() + ')()', { passive: true });
    },
    cookieDomains: ['muse.ai', '.muse.ai'],
    requiredCookies: ['hatch_sess'],
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Muse 网页账号',
        session: { cookies },
      };
    },
    async discoverModels(ctx, account) {
      if (!account?.profileId || !ctx.webFetch) return [];
      const resp = await ctx.webFetch(account.profileId, WEB_URL, { redirect: 'error' }).catch(() => null);
      if (!resp?.ok) return [];
      return MODELS.map((m) => ({ ...m, source: 'capability' }));
    },
    async execute(ctx, { kind, model, body, account, profileId, task, remote }) {
      const pid = profileId || account.profileId;
      if (!pid) throw Error('缺少 Muse 网页会话，请先点击「网页登录」');
      if (task && remote && /^https:\/\/muse\.ai\/thread\/[^/?#]+/i.test(String(remote))) {
        const pollRes = await ctx.webEval(pid, String(remote), buildMusePollVideoScript());
        const videos = Array.isArray(pollRes?.videos) ? pollRes.videos : [];
        if (videos.length) {
          return {
            status: 200,
            state: 'succeeded',
            remote: String(remote),
            body: { status: 'succeeded', images: [], videos },
          };
        }
        if (pollRes?.generating) {
          return {
            status: 200,
            state: 'processing',
            remote: String(remote),
            body: { status: 'processing', images: [], videos: [] },
          };
        }
        const detail = pollRes?.lastText ? `（Muse 回复：${String(pollRes.lastText).slice(0, 120)}）` : '';
        return {
          status: 200,
          state: 'failed',
          remote: String(remote),
          body: { status: 'failed', error: 'Muse 视频生成未返回媒体' + detail },
        };
      }
      const prompt = String(body?.prompt || body?.messages?.at?.(-1)?.content || '').trim();
      if (!prompt) return { status: 400, body: { error: '请提供提示词' } };
      const expectVideo = kind === 'video' || model.includes('video');
      const expectMedia = ['generate', 'image', 'video'].includes(kind) || model.includes('image') || expectVideo;
      const refs = Array.isArray(body?.images)
        ? body.images.filter((u) => typeof u === 'string' && /^data:image\//i.test(u)).slice(0, 10)
        : [];
      const evalScript = buildMuseEvalScript(prompt, expectMedia, expectVideo, refs);
      let res = await ctx.webEval(pid, NEW_THREAD_URL, evalScript, { reload: true });
      if (res?.deliveryFailed) {
        res = await ctx.webEval(pid, NEW_THREAD_URL, evalScript, { reload: true });
      }
      if (res?.deliveryFailed) {
        return { status: 502, body: { error: 'Muse 消息未成功送达后端（仍在发送中），请检查网络或代理后重试' } };
      }
      if (expectMedia) {
        const mediaList = expectVideo ? res.videos : res.images;
        if (expectVideo && !mediaList?.length && res?.pending && res?.threadUrl) {
          return {
            status: 200,
            state: 'processing',
            remote: res.threadUrl,
            body: { status: 'processing', images: [], videos: [] },
          };
        }
        if (!mediaList?.length) {
          const detail = res.text ? `（Muse 回复：${String(res.text).slice(0, 120)}）` : '';
          return { status: 502, body: { error: 'Muse 未返回所请求的媒体' + detail } };
        }
        return {
          status: 200,
          state: 'succeeded',
          body: {
            status: 'succeeded',
            images: res.images || [],
            videos: res.videos || [],
            data: (res.images || []).map((url) => ({ url })),
          },
        };
      }
      if (!res.text?.trim()) return { status: 502, body: { error: 'Muse 未返回文本' } };
      if (body?.stream) {
        const chunkPayload = JSON.stringify({
          id: 'chatcmpl-muse-' + Date.now(),
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: res.text || '' }, finish_reason: 'stop' }],
        });
        return { status: 200, chunks: [`data: ${chunkPayload}\n\n`, 'data: [DONE]\n\n'] };
      }
      return {
        status: 200,
        body: {
          id: 'chatcmpl-muse-' + Date.now(),
          object: 'chat.completion',
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: res.text || '' }, finish_reason: 'stop' }],
        },
      };
    },
  });
