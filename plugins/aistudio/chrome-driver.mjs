import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

/**
 * AI Studio 插件私有正版浏览器 CDP 执行器（纯 Node 24 原生 WebSocket，宿主零耦合、零硬编码）。
 *
 * 设计要点（均经真机 PoC 实测验证）：
 * 1. Google BotGuard 会拦截 Electron 无头 Chromium 与 Chrome --headless=new；
 *    使用本机正版 Chrome/Edge 的离屏非 headless 模式（--window-position=-32000,-32000）即可稳定返回 HTTP 200；
 * 2. 退出浏览器时必须通过 CDP Browser.close 优雅刷盘，确保 Google Cookie 与 DBSC 会话凭据持久复用；
 * 3. 支持完整的「首次登录 / 过期续登 / 离屏保活 / 账号清理」生命周期，全部收口在插件内；
 * 4. 所有浏览器路径与 Profile 目录均支持用户配置/环境变量覆写，不写死固定路径。
 */
const STUDIO_NEW_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
const STUDIO_ORIGIN = 'https://aistudio.google.com';
const IDLE_CLOSE_MS = 5 * 60_000;

export function resolveRealBrowser(ctx) {
  const cfg = ctx?.store?.read?.('chrome-config') || {};
  const candidates = [
    cfg.browserPath,
    process.env.AISTUDIO_BROWSER_PATH,
    process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    process.platform === 'win32' ? path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    process.platform === 'win32' ? path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
    process.platform === 'win32' ? path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
    process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '',
    process.platform === 'linux' ? '/usr/bin/google-chrome' : '',
    process.platform === 'linux' ? '/usr/bin/chromium' : '',
  ].filter((p) => typeof p === 'string' && p.trim());

  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return path.resolve(p);
    } catch {}
  }
  return '';
}

function getManagedProfilesRoot(ctx) {
  const cfg = ctx?.store?.read?.('chrome-config') || {};
  const configured = process.env.AISTUDIO_PROFILES_DIR || cfg.profilesDir;
  if (typeof configured === 'string' && configured.trim()) return path.resolve(configured.trim());
  if (typeof ctx?.home === 'string' && ctx.home.trim()) {
    return path.resolve(path.join(ctx.home.trim(), 'aistudio-profiles'));
  }
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || os.tmpdir();
  return path.resolve(path.join(base, 'prismgate-aistudio-profiles'));
}

export function resolveChromeProfileDir(ctx, accountId, profileId) {
  const cfg = ctx?.store?.read?.('chrome-config') || {};
  const bindings = cfg.profiles || {};
  for (const key of [profileId, accountId].filter(Boolean)) {
    const bound = bindings[key];
    if (typeof bound === 'string' && bound.trim() && fs.existsSync(bound)) {
      return path.resolve(bound);
    }
  }
  const envSingle = process.env.AISTUDIO_CHROME_PROFILE || cfg.defaultProfileDir || '';
  if (typeof envSingle === 'string' && envSingle.trim() && fs.existsSync(envSingle)) {
    return path.resolve(envSingle);
  }
  const root = getManagedProfilesRoot(ctx);
  for (const key of [profileId, accountId].filter(Boolean)) {
    const safeId = String(key).replace(/[^a-zA-Z0-9._-]+/g, '_');
    const dir = path.join(root, safeId);
    if (fs.existsSync(dir)) return path.resolve(dir);
  }
  return '';
}

export function ensureChromeProfileDir(ctx, accountId, profileId) {
  const existing = resolveChromeProfileDir(ctx, accountId, profileId);
  if (existing) return existing;
  const root = getManagedProfilesRoot(ctx);
  const safeId = String(profileId || accountId || 'default').replace(/[^a-zA-Z0-9._-]+/g, '_');
  const dir = path.join(root, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return path.resolve(dir);
}

function saveChromeProfileBinding(ctx, keys, profileDir) {
  if (!ctx?.store?.save || !profileDir) return;
  const cfg = { ...(ctx.store.read?.('chrome-config') || {}) };
  const profiles = { ...(cfg.profiles || {}) };
  for (const k of keys.filter(Boolean)) profiles[String(k)] = path.resolve(profileDir);
  cfg.profiles = profiles;
  ctx.store.save('chrome-config', cfg);
}

async function waitForWsUrl(userDataDir, timeoutMs = 20000, proc = null) {
  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc && proc.exitCode !== null) throw Error('浏览器窗口已关闭');
    if (fs.existsSync(portFile)) {
      const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
      const port = Number(lines[0]);
      if (port > 0) {
        try {
          const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json();
          const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
          if (page) return page.webSocketDebuggerUrl;
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw Error('隔离 Chrome CDP 端口就绪超时');
}

function connectCdp(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => {
      const send = (method, params = {}, timeoutMs = 45000) =>
        new Promise((res, rej) => {
          const reqId = ++id;
          const timer = setTimeout(() => {
            pending.delete(reqId);
            rej(Error('CDP 调用超时: ' + method));
          }, timeoutMs);
          pending.set(reqId, { res, rej, timer });
          ws.send(JSON.stringify({ id: reqId, method, params }));
        });
      resolve({ ws, send });
    });
    ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error) p.rej(Error(msg.error.message || JSON.stringify(msg.error)));
          else p.res(msg.result);
        }
      } catch {}
    });
    ws.addEventListener('error', (err) => reject(err));
  });
}

async function gracefulCloseSession(session) {
  if (!session || session.closed) return;
  session.closed = true;
  clearTimeout(session.idleTimer);
  const exited = new Promise((res) => {
    if (session.proc.exitCode !== null) return res(true);
    session.proc.once('exit', () => res(true));
  });
  await session.send('Browser.close', {}, 5000).catch(() => {});
  try {
    session.ws.close();
  } catch {}
  await Promise.race([exited, new Promise((r) => setTimeout(r, 6000))]);
  if (session.proc.exitCode === null) {
    try {
      session.proc.kill();
    } catch {}
  }
}

const sessions = new Map();
const locks = new Map();
const activeLogins = new Map();

async function withProfileLock(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((r) => {
    release = r;
  });
  locks.set(key, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

async function closeSessionForProfile(profileDir) {
  const existing = sessions.get(profileDir);
  if (existing) {
    sessions.delete(profileDir);
    await gracefulCloseSession(existing);
  }
}

async function ensureSession(browserBin, profileDir) {
  const existing = sessions.get(profileDir);
  if (existing && !existing.closed && existing.proc.exitCode === null && existing.ws.readyState === 1) {
    clearTimeout(existing.idleTimer);
    existing.idleTimer = setTimeout(() => {
      sessions.delete(profileDir);
      void gracefulCloseSession(existing);
    }, IDLE_CLOSE_MS).unref();
    return existing;
  }
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  try {
    fs.unlinkSync(portFile);
  } catch {}

  const proc = spawn(
    browserBin,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,800',
      '--window-position=-32000,-32000',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  try {
    const wsUrl = await waitForWsUrl(profileDir, 20000, proc);
    const { ws, send } = await connectCdp(wsUrl);
    await send('Page.enable');
    await send('Runtime.enable');
    const session = { proc, ws, send, closed: false, idleTimer: null };
    session.idleTimer = setTimeout(() => {
      sessions.delete(profileDir);
      void gracefulCloseSession(session);
    }, IDLE_CLOSE_MS).unref();
    proc.once('exit', () => {
      session.closed = true;
      clearTimeout(session.idleTimer);
      if (sessions.get(profileDir) === session) sessions.delete(profileDir);
    });
    sessions.set(profileDir, session);
    return session;
  } catch (err) {
    try {
      proc.kill();
    } catch {}
    throw err;
  }
}

async function extractGoogleCookies(send) {
  const res = await send('Network.getAllCookies', {}, 10000).catch(() => ({ cookies: [] }));
  const all = Array.isArray(res?.cookies) ? res.cookies : [];
  return all
    .filter((c) => {
      const d = String(c?.domain || '').replace(/^\./, '').toLowerCase();
      return d === 'google.com' || d.endsWith('.google.com') || d === 'aistudio.google.com';
    })
    .map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain || '',
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      expirationDate: c.expires,
    }));
}

function hasRequiredGoogleCookies(cookies) {
  const names = new Set((cookies || []).map((c) => c.name));
  return names.has('SAPISID') || names.has('__Secure-1PAPISID');
}

export async function closeAllChromeSessions() {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all(all.map((s) => gracefulCloseSession(s)));
}

/**
 * 弹出可见的正版 Chrome 隔离窗口完成首次登录或过期续登。
 * 检测到进入 AI Studio 主页面并拿到有效 Google Cookie 后，自动通过 CDP Browser.close 优雅刷盘持久化。
 */
export async function openChromeLogin(ctx, { profileId, accountId, label, timeoutMs = 5 * 60_000 } = {}) {
  const browserBin = resolveRealBrowser(ctx);
  if (!browserBin) {
    throw Error('未在本机检测到正版 Google Chrome 或 Microsoft Edge，请在插件 chrome-config 中配置 browserPath');
  }
  const profileDir = ensureChromeProfileDir(ctx, accountId, profileId);
  if (activeLogins.has(profileDir)) {
    return activeLogins.get(profileDir);
  }

  const task = withProfileLock(profileDir, async () => {
    await closeSessionForProfile(profileDir);
    const portFile = path.join(profileDir, 'DevToolsActivePort');
    try {
      fs.unlinkSync(portFile);
    } catch {}

    const proc = spawn(
      browserBin,
      [
        '--remote-debugging-port=0',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        '--window-size=1120,780',
        STUDIO_NEW_CHAT_URL,
      ],
      { stdio: 'ignore' },
    );

    let session = null;
    try {
      const wsUrl = await waitForWsUrl(profileDir, 25000, proc);
      const { ws, send } = await connectCdp(wsUrl);
      session = { proc, ws, send, closed: false, idleTimer: null };
      await send('Page.enable');
      await send('Runtime.enable');

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null || ws.readyState !== 1) {
          return { ok: false, cancelled: true, error: '已关闭登录窗口，未完成登录' };
        }
        const probe = await send(
          'Runtime.evaluate',
          {
            returnByValue: true,
            expression: `(() => {
              const href = location.href;
              const origin = location.origin;
              const pathname = location.pathname;
              const hasUi = Boolean(
                document.querySelector('textarea, [contenteditable="true"][role="textbox"], ms-autosize-textarea textarea, ms-account-menu, [aria-label*="Google Account"], [aria-label*="Google 账号"], [aria-label*="Google 帐号"]')
              );
              const pickEmail = () => {
                const found = new Set();
                const add = (v) => {
                  if (typeof v !== 'string') return;
                  for (const m of v.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/gi)) found.add(m[0].toLowerCase());
                };
                add(window.WIZ_global_data?.oPEP7c);
                for (const el of document.querySelectorAll('a[href^="https://accounts.google.com/SignOutOptions"], [aria-label^="Google Account:"], [aria-label^="Google 账号"], [aria-label^="Google 帐号"], ms-account-menu button, ms-user-menu button')) {
                  if (!el.getClientRects().length) continue;
                  for (const attr of ['aria-label', 'title', 'data-email']) add(el.getAttribute(attr));
                  add(el.innerText);
                }
                return found.size === 1 ? [...found][0] : '';
              };
              const email = pickEmail();
              return { href, origin, pathname, hasUi, email };
            })()`,
          },
          8000,
        ).catch(() => null);

        const state = probe?.result?.value;
        const onStudio =
          state?.origin === STUDIO_ORIGIN &&
          !/\/(?:signin|login|auth|oauth|onboarding)(?:\/|$)/i.test(String(state?.pathname || ''));

        if (onStudio && state?.hasUi) {
          const cookies = await extractGoogleCookies(send);
          if (hasRequiredGoogleCookies(cookies)) {
            await gracefulCloseSession(session);
            session = null;
            saveChromeProfileBinding(ctx, [profileId, accountId], profileDir);
            return {
              ok: true,
              profileDir,
              cookies,
              currentUrl: state.href || STUDIO_NEW_CHAT_URL,
              label: (typeof state.email === 'string' && state.email.trim()) || label || 'AI Studio 网页账号',
            };
          }
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      return { ok: false, timeout: true, error: '等待 AI Studio 登录超时，请重试' };
    } finally {
      if (session) await gracefulCloseSession(session);
      else if (proc.exitCode === null) {
        try {
          proc.kill();
        } catch {}
      }
    }
  }).finally(() => {
    activeLogins.delete(profileDir);
  });

  activeLogins.set(profileDir, task);
  return task;
}

/**
 * 离屏保活 / 会话有效性检测：检查隔离 Chrome Profile 是否仍处于已登录状态，
 * 若未过期则返回最新 Cookie；若已被重定向到登录/验证页则返回具体失效原因。
 */
export async function checkChromeSession(ctx, { profileId, accountId } = {}) {
  const browserBin = resolveRealBrowser(ctx);
  if (!browserBin) return { ok: false, failure: 'error', error: '未检测到正版 Chrome/Edge' };
  const profileDir = resolveChromeProfileDir(ctx, accountId, profileId);
  if (!profileDir) return { ok: false, failure: 'expired', error: '尚未建立隔离 Chrome 会话，请点击重新登录' };

  return withProfileLock(profileDir, async () => {
    const session = await ensureSession(browserBin, profileDir);
    await session.send('Page.navigate', { url: STUDIO_NEW_CHAT_URL });
    await new Promise((r) => setTimeout(r, 2200));

    const evalRes = await session.send(
      'Runtime.evaluate',
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          for (let i = 0; i < 20; i++) {
            const href = location.href;
            const lower = href.toLowerCase();
            if (/challenge|captcha|verify|2fa|checkpoint|accounts\\.google\\.com\\/v3\\/signin\\/challenge/.test(lower)) {
              return { status: 'verification', href };
            }
            if (location.hostname === 'accounts.google.com') {
              return { status: 'expired', href };
            }
            if (location.origin === '${STUDIO_ORIGIN}') {
              const ready = Boolean(document.querySelector('textarea, [contenteditable="true"][role="textbox"], ms-autosize-textarea textarea'));
              if (ready) {
                const found = new Set();
                const add = (v) => {
                  if (typeof v !== 'string') return;
                  for (const m of v.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\\.[a-z]{2,}/gi)) found.add(m[0].toLowerCase());
                };
                add(window.WIZ_global_data?.oPEP7c);
                for (const el of document.querySelectorAll('a[href^="https://accounts.google.com/SignOutOptions"], [aria-label^="Google Account:"], [aria-label^="Google 账号"], [aria-label^="Google 帐号"], ms-account-menu button, ms-user-menu button')) {
                  if (!el.getClientRects().length) continue;
                  for (const attr of ['aria-label', 'title', 'data-email']) add(el.getAttribute(attr));
                  add(el.innerText);
                }
                return { status: 'ok', href, email: found.size === 1 ? [...found][0] : '' };
              }
            }
            await sleep(400);
          }
          return { status: location.origin === '${STUDIO_ORIGIN}' ? 'ok' : 'expired', href: location.href, email: window.WIZ_global_data?.oPEP7c || '' };
        })()`,
      },
      25000,
    );
    const v = evalRes?.result?.value || {};
    if (v.status === 'verification') {
      return { ok: false, failure: 'verification', error: 'Google 要求身份验证，请点击重新登录完成验证' };
    }
    if (v.status !== 'ok') {
      return { ok: false, failure: 'expired', error: 'AI Studio 登录已过期，请点击重新登录完成续登' };
    }
    const cookies = await extractGoogleCookies(session.send);
    if (!hasRequiredGoogleCookies(cookies)) {
      return { ok: false, failure: 'expired', error: '未检测到有效 Google 登录 Cookie，请重新登录' };
    }
    return {
      ok: true,
      cookies,
      currentUrl: v.href || STUDIO_NEW_CHAT_URL,
      label: typeof v.email === 'string' && v.email.trim() ? v.email.trim() : undefined,
    };
  });
}

/**
 * 账号删除时清理对应的离屏 Chrome 会话、映射和插件管理的隔离 Profile 目录。
 */
export async function removeChromeProfile(ctx, { profileId, accountId } = {}) {
  const profileDir = resolveChromeProfileDir(ctx, accountId, profileId);
  if (profileDir) {
    await closeSessionForProfile(profileDir);
    const managedRoot = getManagedProfilesRoot(ctx);
    const rel = path.relative(managedRoot, profileDir);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch {}
    }
  }
  if (ctx?.store?.save) {
    const cfg = { ...(ctx.store.read?.('chrome-config') || {}) };
    if (cfg.profiles && typeof cfg.profiles === 'object') {
      const next = { ...cfg.profiles };
      for (const k of [profileId, accountId].filter(Boolean)) delete next[String(k)];
      cfg.profiles = next;
      ctx.store.save('chrome-config', cfg);
    }
  }
  return true;
}

export async function executeViaChromeCdp(ctx, { account, payload, prompt, attachment = null }) {
  const browserBin = resolveRealBrowser(ctx);
  if (!browserBin) return null;
  const profileDir = resolveChromeProfileDir(ctx, account?.id, account?.profileId);
  if (!profileDir) return null;

  return withProfileLock(profileDir, async () => {
    const session = await ensureSession(browserBin, profileDir);
    await session.send('Page.navigate', { url: STUDIO_NEW_CHAT_URL });
    await new Promise((r) => setTimeout(r, 2000));

    const evalRes = await session.send(
      'Runtime.evaluate',
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          let input = null;
          for (let i = 0; i < 40; i++) {
            const lower = location.href.toLowerCase();
            if (/challenge|captcha|verify|2fa|checkpoint|accounts\\.google\\.com\\/v3\\/signin\\/challenge/.test(lower)) {
              return { loginRequired: true, verification: true, url: location.href };
            }
            if (location.hostname === 'accounts.google.com') {
              return { loginRequired: true, url: location.href };
            }
            input = document.querySelector('textarea, [contenteditable="true"][role="textbox"], ms-autosize-textarea textarea');
            if (input && input.getClientRects().length) break;
            await sleep(400);
          }
          if (!input) return { loginRequired: true, url: location.href };

          const TARGET_PAYLOAD = ${JSON.stringify(payload)};
          const PROMPT_TEXT = ${JSON.stringify(String(prompt || ''))};
          const ATTACHMENT = ${JSON.stringify(attachment && attachment.data ? attachment : null)};

          if (ATTACHMENT?.data) {
            const raw = atob(ATTACHMENT.data);
            const bytes = new Uint8Array(raw.length);
            for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
            const file = new File([bytes], ATTACHMENT.filename || 'audio.wav', {
              type: ATTACHMENT.mimeType || 'audio/wav',
            });
            const dt = new DataTransfer();
            dt.items.add(file);
            input.focus();
            input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
            await sleep(2500);
          }

          let doneResolve;
          const donePromise = new Promise((res) => { doneResolve = res; });
          const origOpen = XMLHttpRequest.prototype.open;
          const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
          const origSend = XMLHttpRequest.prototype.send;

          XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this.__pgUrl = String(url || '');
            this.__pgHeaders = {};
            return origOpen.call(this, method, url, ...rest);
          };
          XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
            if (this.__pgHeaders) this.__pgHeaders[String(k)] = String(v);
            return origSetHeader.call(this, k, v);
          };
          XMLHttpRequest.prototype.send = function(body) {
            if (this.__pgUrl && this.__pgUrl.includes('MakerSuiteService/GenerateContent') && typeof body === 'string') {
              const url = this.__pgUrl;
              const hdrs = { ...(this.__pgHeaders || {}) };
              try {
                const origArr = JSON.parse(body);
                const proof = origArr[4];
                const finalPayload = TARGET_PAYLOAD.slice();
                if (ATTACHMENT?.data && origArr[1]) {
                  finalPayload[1] = origArr[1];
                }
                while (finalPayload.length < 5) finalPayload.push(null);
                finalPayload[4] = proof;
                fetch(url, {
                  method: 'POST',
                  credentials: 'include',
                  headers: hdrs,
                  body: JSON.stringify(finalPayload),
                })
                  .then(async (resp) => doneResolve({
                    status: resp.status,
                    text: await resp.text(),
                    proofAttached: typeof proof === 'string' && proof.startsWith('!'),
                  }))
                  .catch((e) => doneResolve({ status: 502, text: '', proofError: e?.message || String(e) }));
                try { this.abort(); } catch {}
                return;
              } catch (e) {
                doneResolve({ status: 502, text: '', proofError: e?.message || String(e) });
                return;
              }
            }
            return origSend.call(this, body);
          };

          try {
            if (PROMPT_TEXT || !ATTACHMENT?.data) {
              input.focus();
              if (input.tagName === 'TEXTAREA') {
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                setter?.call(input, PROMPT_TEXT || 'Hello');
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
              } else {
                input.textContent = PROMPT_TEXT || 'Hello';
                input.dispatchEvent(new Event('input', { bubbles: true }));
              }
              await sleep(400);
            }
            const runBtn = [...document.querySelectorAll('button')].find(
              (b) => b.getClientRects().length && /\\bRun\\b|运行/i.test(b.innerText || b.getAttribute('aria-label') || ''),
            );
            if (runBtn && !runBtn.disabled) {
              runBtn.click();
            } else {
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
            }
            return await Promise.race([
              donePromise,
              sleep(60000).then(() => ({ status: 504, text: '', proofError: 'AI Studio 页面生成超时' })),
            ]);
          } finally {
            XMLHttpRequest.prototype.open = origOpen;
            XMLHttpRequest.prototype.setRequestHeader = origSetHeader;
            XMLHttpRequest.prototype.send = origSend;
          }
        })()`,
      },
      75000,
    );

    const v = evalRes?.result?.value;
    if (v?.loginRequired) {
      return {
        ok: false,
        status: 401,
        loginRequired: true,
        verification: Boolean(v.verification),
        text: () => '',
        proofError: v.verification
          ? 'Google 要求身份验证，请点击「重新登录」在隔离浏览器中完成验证'
          : '隔离 Chrome 登录态已过期，请点击「重新登录」完成续登',
      };
    }
    return {
      ok: v?.status >= 200 && v?.status < 300,
      status: Number(v?.status || 502),
      text: () => String(v?.text || ''),
      proofAttached: Boolean(v?.proofAttached),
      proofError: String(v?.proofError || ''),
    };
  });
}

/**
 * 通过 AI Studio Interactions API（MakerSuiteService/CreateInteractionStream）执行视频（gemini-omni-1.2-flash）
 * 与新一代生图（gemini-nano-banana-3）等仅支持 Interactions 协议的模型。
 * 复用 /prompts/new_chat?model=gemini-nano-banana-3 的原生 WAA proof 与请求头，绕过视频模型在网页端强制启用 Google Drive 的限制。
 */
export async function executeInteractionViaChromeCdp(
  ctx,
  { account, model, prompt, modalities = null, timeoutMs = 150000 } = {},
) {
  const browserBin = resolveRealBrowser(ctx);
  if (!browserBin) return null;
  const profileDir = resolveChromeProfileDir(ctx, account?.id, account?.profileId);
  if (!profileDir) return null;

  const fullModel = String(model || '').startsWith('models/') ? String(model) : 'models/' + model;
  const isNativeNb3 = fullModel === 'models/gemini-nano-banana-3';

  return withProfileLock(profileDir, async () => {
    const session = await ensureSession(browserBin, profileDir);
    await session.send('Page.navigate', {
      url: 'https://aistudio.google.com/prompts/new_chat?model=gemini-nano-banana-3',
    });
    await new Promise((r) => setTimeout(r, 3200));

    const evalRes = await session.send(
      'Runtime.evaluate',
      {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          let input = null;
          for (let i = 0; i < 40; i++) {
            const lower = location.href.toLowerCase();
            if (/challenge|captcha|verify|2fa|checkpoint|accounts\\.google\\.com\\/v3\\/signin\\/challenge/.test(lower)) {
              return { loginRequired: true, verification: true, url: location.href };
            }
            if (location.hostname === 'accounts.google.com') {
              return { loginRequired: true, url: location.href };
            }
            input = document.querySelector('textarea, [contenteditable="true"][role="textbox"], ms-autosize-textarea textarea');
            if (input && input.getClientRects().length) break;
            await sleep(400);
          }
          if (!input) return { loginRequired: true, url: location.href };

          const TARGET_MODEL = ${JSON.stringify(fullModel)};
          const TARGET_MODALITIES = ${JSON.stringify(modalities)};
          const KEEP_NATIVE = ${JSON.stringify(isNativeNb3)};
          const PROMPT_TEXT = ${JSON.stringify(String(prompt || 'Hello'))};
          const WAIT_MS = ${JSON.stringify(Math.max(30000, Number(timeoutMs) || 150000))};

          let doneResolve;
          const donePromise = new Promise((res) => { doneResolve = res; });
          const origOpen = XMLHttpRequest.prototype.open;
          const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
          const origSend = XMLHttpRequest.prototype.send;

          XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this.__pgUrl = String(url || '');
            this.__pgHeaders = {};
            return origOpen.call(this, method, url, ...rest);
          };
          XMLHttpRequest.prototype.setRequestHeader = function(k, v) {
            if (this.__pgHeaders) this.__pgHeaders[String(k)] = String(v);
            return origSetHeader.call(this, k, v);
          };
          XMLHttpRequest.prototype.send = function(body) {
            if (this.__pgUrl && this.__pgUrl.includes('CreateInteractionStream') && typeof body === 'string') {
              const url = this.__pgUrl;
              const hdrs = { ...(this.__pgHeaders || {}) };
              try {
                let nextBody = body;
                const arr = JSON.parse(body);
                const proof = arr?.[4];
                if (!KEEP_NATIVE && Array.isArray(arr?.[3])) {
                  arr[3][7] = null;
                  if (Array.isArray(TARGET_MODALITIES)) arr[3][13] = TARGET_MODALITIES;
                  arr[3][17] = [TARGET_MODEL];
                  nextBody = JSON.stringify(arr);
                }
                fetch(url, {
                  method: 'POST',
                  credentials: 'include',
                  headers: hdrs,
                  body: nextBody,
                })
                  .then(async (resp) => doneResolve({
                    status: resp.status,
                    text: await resp.text(),
                    proofAttached: typeof proof === 'string' && proof.startsWith('!'),
                  }))
                  .catch((e) => doneResolve({ status: 502, text: '', proofError: e?.message || String(e) }));
                try { this.abort(); } catch {}
                return;
              } catch (e) {
                doneResolve({ status: 502, text: '', proofError: e?.message || String(e) });
                return;
              }
            }
            return origSend.call(this, body);
          };

          try {
            input.focus();
            if (input.tagName === 'TEXTAREA') {
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
              setter?.call(input, PROMPT_TEXT);
              input.dispatchEvent(new Event('input', { bubbles: true }));
              input.dispatchEvent(new Event('change', { bubbles: true }));
            } else {
              input.textContent = PROMPT_TEXT;
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
            await sleep(500);
            const runBtn = [...document.querySelectorAll('button')].find(
              (b) => b.getClientRects().length && !b.disabled && /^Run\\b|运行/i.test((b.innerText || '').trim()),
            );
            if (runBtn) {
              runBtn.click();
            } else {
              input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
            }
            return await Promise.race([
              donePromise,
              sleep(WAIT_MS).then(() => ({ status: 504, text: '', proofError: 'AI Studio Interactions 生成超时' })),
            ]);
          } finally {
            XMLHttpRequest.prototype.open = origOpen;
            XMLHttpRequest.prototype.setRequestHeader = origSetHeader;
            XMLHttpRequest.prototype.send = origSend;
          }
        })()`,
      },
      Math.max(45000, Number(timeoutMs) + 20000),
    );

    const v = evalRes?.result?.value;
    if (v?.loginRequired) {
      return {
        ok: false,
        status: 401,
        loginRequired: true,
        verification: Boolean(v.verification),
        text: () => '',
        proofError: v.verification
          ? 'Google 要求身份验证，请点击「重新登录」在隔离浏览器中完成验证'
          : '隔离 Chrome 登录态已过期，请点击「重新登录」完成续登',
      };
    }
    return {
      ok: v?.status >= 200 && v?.status < 300,
      status: Number(v?.status || 502),
      text: () => String(v?.text || ''),
      proofAttached: Boolean(v?.proofAttached),
      proofError: String(v?.proofError || ''),
    };
  });
}
