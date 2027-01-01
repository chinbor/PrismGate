import { app, BrowserWindow, session } from 'electron';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { AccountScheduler } from '../../packages/gateway/src/account-scheduler.js';

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function derivePluginBridgeToken(masterToken: string, pluginId: string) {
  const mac = createHmac('sha256', masterToken)
    .update('prismgate-bridge-v1:' + pluginId)
    .digest('hex');
  return `pgp1.${pluginId}.${mac}`;
}

export function verifyBridgeToken(
  header: string | undefined,
  masterToken: string,
): { ok: true; pluginId: string | null } | { ok: false } {
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return { ok: false };
  const token = header.slice('Bearer '.length);
  if (safeEqual(token, masterToken)) return { ok: true, pluginId: null };
  const match = /^pgp1\.([a-z][a-z0-9-]{1,62})\.([a-f0-9]{64})$/.exec(token);
  if (!match) return { ok: false };
  const expected = derivePluginBridgeToken(masterToken, match[1]);
  if (!safeEqual(token, expected)) return { ok: false };
  return { ok: true, pluginId: match[1] };
}

function hostMatches(hostname: string, patterns: string[]) {
  const host = hostname.toLowerCase();
  return patterns.some((raw) => {
    const p = raw.trim().toLowerCase();
    if (p.startsWith('*.')) {
      const suffix = p.slice(2);
      return host === suffix || host.endsWith('.' + suffix);
    }
    return host === p;
  });
}

type Profile = {
  id: string;
  product: string;
  label: string;
  lastKeepaliveAt?: number;
  lastKeepaliveStatus?: 'ok' | 'expired' | 'verification' | 'error';
  lastKeepaliveError?: string;
};

function cleanChromeUserAgent(raw: string) {
  return String(raw || '')
    .replace(/\s+prismgate-desktop\/[^\s]+/gi, '')
    .replace(/\s+Electron\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function domainMatches(cookieDomain: string, allowedDomains: string[]) {
  if (!allowedDomains.length) return true;
  const cd = cookieDomain.replace(/^\./, '').toLowerCase();
  return allowedDomains.some((d) => {
    const ad = d.replace(/^\./, '').toLowerCase();
    return cd === ad || cd.endsWith('.' + ad) || ad.endsWith('.' + cd);
  });
}

export function webProfiles(home: string, call: (action: string, args?: any) => Promise<any>,
  notify: (product: string, state: string) => void) {
  const file = join(home, 'web-profiles.json');
  const bridgeFile = join(home, 'web-bridge.json');
  const windows = new Map<string, BrowserWindow>();
  const scheduler = new AccountScheduler();
  const syncing = new Map<string, Promise<any>>();
  const completed = new WeakSet<BrowserWindow>();
  const hiddenWorkers = new Map<string, BrowserWindow>();
  const usage = new Map<BrowserWindow, { leases: number; idleSince: number }>();
  function trimIdle() {
    const idle = [...usage].filter(([, entry]) => !entry.leases)
      .sort((a, b) => b[1].idleSince - a[1].idleSince);
    idle.forEach(([w, entry], i) => {
      if (i >= 3 || Date.now() - entry.idleSince >= 300_000) {
        usage.delete(w);
        if (!w.isDestroyed()) w.destroy();
      }
    });
  }
  const idleTimer = setInterval(trimIdle, 15_000).unref();
  const injectedInitScripts = new Map<string, Set<string>>();
  const removing = new Set<string>();
  const bridgeToken = randomBytes(32).toString('hex');

  function read(): Profile[] {
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
  }
  function save(profiles: Profile[]) {
    writeFileSync(file + '.tmp', JSON.stringify(profiles), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }

  async function extractAndSync(product: string, profile: Profile, currentUrl = '', interactive = false, refreshInfo = false, manual = false) {
    const partition = 'persist:pg-' + product + '-' + profile.id;
    const isolated = session.fromPartition(partition);
    const cfgRes = await call('webAuthConfig', { product }).catch(() => null);
    const domains: string[] = Array.isArray(cfgRes?.data?.cookieDomains) ? cfgRes.data.cookieDomains : [];
    const allCookies = await isolated.cookies.get({});
    const filtered = allCookies
      .filter((c) => domainMatches(c.domain || '', domains))
      // 过滤无效的非安全 SameSite=None Cookie（对齐 Flow2API PR #233）
      .filter((c) => !(String(c.sameSite || '').toLowerCase() === 'no_restriction' && !c.secure))
      .map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain || '',
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        expirationDate: c.expirationDate,
      }));
    const syncRes = await call('syncWebAccount', {
      interactive, refreshInfo, manual,
      product,
      profileId: profile.id,
      label: profile.label,
      cookies: filtered,
      currentUrl,
    });
    if (syncRes?.data?.ok && !removing.has(profile.id)) {
      const nextLabel = typeof syncRes?.data?.label === 'string' && syncRes.data.label.trim() ? syncRes.data.label.trim() : profile.label;
      const updated = read().map((p) =>
        p.id === profile.id
          ? { ...p, label: nextLabel, lastKeepaliveAt: Date.now(), lastKeepaliveStatus: 'ok' as const, lastKeepaliveError: undefined }
          : p,
      );
      save(updated);
    }
    return syncRes;
  }

  function classifyKeepaliveError(message: string) {
    if (/验证|校验|captcha|challenge|verification|2fa|checkpoint/i.test(message)) return 'verification';
    if (/登录|cookie|过期|会话|失效|未检测到/i.test(message)) return 'expired';
    return 'error';
  }

  function synchronize(profile: Profile, work: () => Promise<any>, background = false) {
    const { id, product } = profile;
    const pending = syncing.get(id);
    if (pending) return pending;
    const refresh = async () => {
      if (removing.has(id)) return { error: '会话正在移除' };
      const res = await work();
      if (res?.data?.ok) {
        if (!background) scheduler.recover(product, id);
        scheduler.scheduleNext(product, id);
      }
      return res;
    };
    const task = (background ? scheduler.runProbe(product, id, refresh)
      : scheduler.singleFlight(product, id, refresh, true)).finally(() => syncing.delete(id));
    syncing.set(id, task);
    return task;
  }

  async function probe(profile: Profile, refreshInfo: boolean) {
    const { product, id: profileId, label } = profile;
    const fail = async (failure: 'verification' | 'expired' | 'network' | 'error', message?: string) => {
      const error = message || (failure === 'verification' ? '产品要求身份验证，请打开网页完成验证'
        : failure === 'expired' ? '登录已过期，请打开网页重新登录' : '连接产品失败，稍后会自动重试');
      if (failure === 'verification' || failure === 'expired') scheduler.block(product, profileId, failure);
      else scheduler.scheduleNext(product, profileId, failure === 'network' ? 120_000 : 20 * 60_000);
      if (!removing.has(profileId)) {
        save(read().map(p => p.id !== profileId ? p : { ...p, lastKeepaliveAt: Date.now(),
          lastKeepaliveStatus: failure === 'network' ? 'error' : failure, lastKeepaliveError: error }));
        await call('sync', { product, profileId, failure }).catch(() => {});
      }
      return { error, failure };
    };
    try {
      // 网关与 Electron 分属不同进程。先查本地账号状态，避免继续访问已熔断的网页。
      const rows = (await call('accounts', { product })).data;
      const account = rows?.find((a: any) => a.profileId === profileId);
      if (!account || account.enabled === false || windows.has(profileId) || removing.has(profileId)) {
        scheduler.scheduleNext(product, profileId);
        return { error: '账号不可用或已打开' };
      }
      if (account.status === 'expired' || account.status === 'verification') return fail(account.status);
      if (account.runtimeState === 'expired' || account.runtimeState === 'verification') return fail(account.runtimeState);
      if (account.busy || account.retryAfterMs) {
        scheduler.scheduleNext(product, profileId, Math.max(120_000, account.retryAfterMs || 0));
        return { error: '账号正在执行任务或冷却，稍后重试' };
      }
      const cfg = (await call('webAuthConfig', { product })).data;
      if (cfg?.externalBrowserAuth) {
        if (process.env.NODE_ENV === 'test') return { data: { ok: true } };
        const res = await call('externalKeepalive', { product, profileId, label, refreshInfo });
        if (!res?.data?.ok) {
          const message = res?.error || res?.data?.error;
          return fail(res?.data?.failure || classifyKeepaliveError(String(message || '')), message);
        }
        if (!removing.has(profileId)) save(read().map(p => p.id !== profileId ? p : {
          ...p, label: res.data.label?.trim() || label, lastKeepaliveAt: Date.now(),
          lastKeepaliveStatus: 'ok' as const, lastKeepaliveError: undefined,
        }));
        return res;
      }
      const webUrl = cfg?.webUrl;
      if (webUrl?.startsWith('https://') && process.env.NODE_ENV !== 'test') {
        const isolated = session.fromPartition('persist:pg-' + product + '-' + profileId);
        const resp = await isolated.fetch(webUrl, { method: 'GET', redirect: 'follow',
          signal: AbortSignal.timeout(30_000) }).catch(() => null);
        if (!resp) return fail('network');
        await resp.body?.cancel().catch(() => {});
        if (/challenge|captcha|verify|2fa|checkpoint/i.test(resp.url) || resp.status === 403) return fail('verification');
        if (resp.status === 401 || (resp.url && new URL(resp.url).origin !== new URL(webUrl).origin &&
            /\/(?:signin|login|auth|oauth|servicelogin)(?:\/|\?|$)/i.test(new URL(resp.url).pathname))) return fail('expired');
        if (resp.status === 429 || resp.status >= 500) return fail('network');
      }
      const result = await extractAndSync(product, profile, '', false, refreshInfo);
      if (!result?.data?.ok) return fail(classifyKeepaliveError(String(result?.error || '')), result?.error);
      return result;
    } catch (e: any) {
      return fail(classifyKeepaliveError(e?.message || ''), e?.message);
    }
  }

  async function keepaliveAll(targetProduct?: string, targetProfileId?: string, automatic = false) {
    const due = read().filter(p => {
      if ((targetProduct && p.product !== targetProduct) || (targetProfileId && p.id !== targetProfileId) ||
          !p.lastKeepaliveAt || removing.has(p.id) || windows.has(p.id) ||
          ['expired', 'verification'].includes(p.lastKeepaliveStatus || '')) return false;
      const state = scheduler.snapshot(p.product, p.id);
      if (!automatic) return true;
      if (!state.nextRunAt) scheduler.scheduleNext(p.product, p.id);
      return state.state === 'active' && !!state.nextRunAt && state.nextRunAt <= Date.now();
    });
    return Promise.all(due.map(async p => {
      const res = await synchronize(p, () => probe(p, !!targetProfileId), true);
      return { id: p.id, product: p.product, ok: !!res?.data?.ok, failure: res?.failure, error: res?.error };
    }));
  }

  let keepaliveTimer: NodeJS.Timeout | undefined;
  if (app.isPackaged || process.env.NODE_ENV !== 'test') {
    keepaliveTimer = setInterval(() => {
      void keepaliveAll(undefined, undefined, true).catch(() => {});
    }, 30_000).unref();
  }

  // 本机内部 Web Session Bridge：供插件 Worker 线程复用 Electron 真 Chromium 网络栈与同源页面上下文
  const bridgeServer = createServer(async (req, res) => {
    const send = (code: number, payload: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.method !== 'POST') return send(403, { error: '无权限' });
    const auth = verifyBridgeToken(req.headers.authorization, bridgeToken);
    if (!auth.ok) return send(403, { error: '无权限' });
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    let body: any;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(400, { error: '无效请求体' });
    }
    const { product, profileId } = body || {};
    if (
      typeof product !== 'string' ||
      !/^[a-z0-9-]+$/.test(product) ||
      typeof profileId !== 'string' ||
      !/^[a-f0-9-]{36}$/.test(profileId)
    ) {
      return send(400, { error: '无效网页会话参数' });
    }
    if (auth.pluginId !== null && product !== auth.pluginId) {
      return send(403, { error: '插件令牌无权访问其他产品会话' });
    }
    const policy = (await call('pluginBridgePolicy', { product }).catch(() => null))?.data;
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return send(403, { error: '无法确认插件权限' });
    const permissions = policy.permissions;
    const networkAllowed = (hostname: string) => !permissions?.network?.length || hostMatches(hostname, permissions.network);
    const partition = 'persist:pg-' + product + '-' + profileId;
    const isolated = session.fromPartition(partition);
    const cleanUa = cleanChromeUserAgent(isolated.getUserAgent());
    if (cleanUa && cleanUa !== isolated.getUserAgent()) isolated.setUserAgent(cleanUa);

    if (req.url === '/web-fetch') {
      try {
        const target = new URL(String(body.url || ''));
        if (target.protocol !== 'https:') return send(400, { error: '仅允许 HTTPS 请求' });
        if (body.mediaPreview === true) {
          const hosts = policy.mediaHosts ?? permissions?.network;
          if (auth.pluginId !== null || body.method !== 'GET' || body.redirect !== 'error' ||
            !Array.isArray(hosts) || !hostMatches(target.hostname, hosts)) {
            return send(403, { error: '该媒体请求未获授权' });
          }
        } else if (!networkAllowed(target.hostname)) {
          return send(403, { error: '插件无权访问该域名: ' + target.hostname });
        }
        const init: RequestInit = {
          method: body.method || 'GET',
          headers: body.headers || {},
          redirect: body.redirect || 'follow',
        };
        if (body.bodyBase64) {
          init.body = Buffer.from(body.bodyBase64, 'base64');
        } else if (typeof body.body === 'string') {
          init.body = body.body;
        }
        const resp = await isolated.fetch(target.toString(), init);
        const buf = Buffer.from(await resp.arrayBuffer());
        const headers: Record<string, string> = {};
        resp.headers.forEach((v, k) => {
          headers[k] = v;
        });
        return send(200, {
          status: resp.status,
          url: resp.url,
          headers,
          bodyBase64: buf.toString('base64'),
        });
      } catch (e: any) {
        return send(502, { error: e?.message || '网页会话请求失败' });
      }
    }

    if (req.url === '/web-eval') {
      if (permissions?.browser === false) {
        return send(403, { error: '插件未声明浏览器控制权限' });
      }
      let lease: { leases: number; idleSince: number } | undefined;
      try {
        const target = new URL(String(body.url || ''));
        if (target.protocol !== 'https:') return send(400, { error: '仅允许 HTTPS 页面' });
        if (!networkAllowed(target.hostname)) return send(403, { error: '插件无权访问该域名: ' + target.hostname });
        const key = product + ':' + profileId;
        let w = windows.get(profileId) || hiddenWorkers.get(key);
        if (!w || w.isDestroyed()) {
          w = new BrowserWindow({
            show: false,
            width: 1280,
            height: 800,
            webPreferences: {
              partition,
              contextIsolation: true,
              sandbox: true,
              nodeIntegration: false,
              webviewTag: false,
            },
          });
          hiddenWorkers.set(key, w);
          usage.set(w, { leases: 0, idleSince: Date.now() });
          if (cleanUa) w.webContents.setUserAgent(cleanUa);
          w.once('closed', () => {
            usage.delete(w!);
            if (hiddenWorkers.get(key) !== w) return;
            hiddenWorkers.delete(key);
            injectedInitScripts.delete(key);
          });
        }
        lease = usage.get(w);
        if (lease) lease.leases++;
        let initInjectedNow = false;
        if (typeof body.initScript === 'string' && body.initScript.trim() && w === hiddenWorkers.get(key)) {
          const scriptText = body.initScript;
          let seen = injectedInitScripts.get(key);
          if (!seen) {
            seen = new Set();
            injectedInitScripts.set(key, seen);
          }
          if (!seen.has(scriptText)) {
            try {
              if (!w.webContents.debugger.isAttached()) w.webContents.debugger.attach('1.3');
              await w.webContents.debugger.sendCommand('Page.enable');
              await w.webContents.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
                source: scriptText,
              });
              seen.add(scriptText);
              initInjectedNow = true;
            } catch {}
          }
        }
        const current = w.webContents.getURL();
        let loadedNow = false;
        if (!current || new URL(current).origin !== target.origin || body.reload || initInjectedNow) {
          if (body.passive && w === windows.get(profileId)) return send(200, { value: null });
          await w.loadURL(target.toString());
          loadedNow = true;
        }
        if (new URL(w.webContents.getURL()).origin !== target.origin)
          return body.passive ? send(200, { value: null }) : send(403, { error: '跳转后页面来源与请求不符' });
        let value = await w.webContents.executeJavaScript(String(body.script || 'null'), true);
        if (loadedNow && body.passive && value == null && process.env.NODE_ENV !== 'test') {
          await new Promise((r) => setTimeout(r, 900));
          if (!w.isDestroyed() && new URL(w.webContents.getURL()).origin === target.origin) {
            value = await w.webContents.executeJavaScript(String(body.script || 'null'), true);
          }
        }
        return send(200, { value });
      } catch (e: any) {
        return send(502, { error: e?.message || '网页上下文执行失败' });
      } finally {
        if (lease && --lease.leases === 0) {
          lease.idleSince = Date.now();
          trimIdle();
        }
      }
    }

    return send(404, { error: '未知操作' });
  });

  bridgeServer.listen(0, '127.0.0.1', () => {
    const addr = bridgeServer.address();
    if (addr && typeof addr === 'object') {
      writeFileSync(
        bridgeFile + '.tmp',
        JSON.stringify({ port: addr.port, token: bridgeToken, pid: process.pid }),
        { mode: 0o600 },
      );
      renameSync(bridgeFile + '.tmp', bridgeFile);
    }
  });

  app.once('will-quit', () => {
    if (keepaliveTimer) clearInterval(keepaliveTimer);
    clearInterval(idleTimer);
    for (const w of hiddenWorkers.values()) {
      if (!w.isDestroyed()) w.destroy();
    }
    hiddenWorkers.clear();
    bridgeServer.close();
    try {
      unlinkSync(bridgeFile);
    } catch {}
  });

  return async (action: string, args: any) => {
    if (action === 'keepaliveNow') {
      const results = await keepaliveAll(args?.product, args?.profileId || args?.id);
      return { data: { total: results.length, ok: results.filter((r) => r.ok).length, results } };
    }
    const { product } = args;
    const result = await call('status');
    const catalog = await call('catalog');
    const provider = catalog.data.products.find((item: any) => item.id === product) ??
      catalog.data.installed?.find((x: any) => x.enabled && x.current?.codePlugin && x.current.id === product)?.current;
    const service = result.data.find((x: any) => x.id === provider?.service);
    let url = service?.webUrl;
    if (!provider || !url || new URL(url).protocol !== 'https:') return { error: '该插件没有网页入口' };
    const items = read();
    const scoped = items.filter((p) => p.product === product);
    if (action === 'profiles') return { data: scoped.map(p => ({ ...p, windowOpen: windows.has(p.id) })) };
    if (action === 'addProfile') {
      const label = String(args.label || '').trim();
      if (!label || label.length > 48 || scoped.some((x) => x.label === label))
        return { error: '请填写不重复的会话名称，最多 48 个字符' };
      const p = { id: randomUUID(), product, label };
      save([...items, p]);
      return { data: p };
    }
    let profile: Profile | undefined;
    if (action === 'quickAddProfile') {
      let idx = scoped.length + 1;
      let label = String(args?.label || '').trim();
      while (!label || scoped.some((x) => x.label === label)) {
        label = `网页账号 ${idx++}`;
      }
      profile = { id: randomUUID(), product, label };
      save([...items, profile]);
    } else {
      profile = scoped.find((p) => p.id === args.id);
    }
    if (!profile || removing.has(profile.id) || !/^[a-f0-9-]{36}$/.test(profile.id))
      return { error: '会话不可用' };
    const { id } = profile;
    const partition = 'persist:pg-' + product + '-' + id;
    const isolated = session.fromPartition(partition);
    const existing = windows.get(id);
    let login = !profile.lastKeepaliveAt || profile.lastKeepaliveStatus !== 'ok';
    if (!login && action === 'openProfile') {
      const rows = (await call('accounts', { product })).data;
      const account = rows?.find((a: any) => a.profileId === id);
      login = [account?.status, account?.runtimeState].some(state => state === 'verification' || state === 'expired');
    }
    function syncWindow(w: BrowserWindow) {
      const pending = syncing.get(id);
      if (pending) return pending;
      const current = w.webContents.getURL();
      return synchronize(profile!, () => extractAndSync(product, profile!, current, login, true, true).then(res => {
        if (!removing.has(id) && res?.data?.ok && !w.isDestroyed() &&
            windows.get(id) === w && w.webContents.getURL() === current) {
          if (login && res.data.closeLogin) {
            completed.add(w);
            w.destroy();
            notify(product, 'success');
          }
        }
        return res;
      }));
    }

    if (action === 'syncProfile') {
      const cfgRes = await call('webAuthConfig', { product }).catch(() => null);
      if (cfgRes?.data?.externalBrowserAuth) {
        return synchronize(profile, async () => {
          const extRes = await call('externalKeepalive', {
            manual: true,
            product,
            profileId: profile.id,
            label: profile.label,
            refreshInfo: true,
          });
          if (extRes?.data?.ok) {
            const nextLabel =
              typeof extRes.data.label === 'string' && extRes.data.label.trim()
                ? extRes.data.label.trim()
                : profile.label;
            save(
              read().map((p) =>
                p.id === profile.id
                  ? { ...p, label: nextLabel, lastKeepaliveAt: Date.now(), lastKeepaliveStatus: 'ok' as const, lastKeepaliveError: undefined }
                  : p,
              ),
            );
            return extRes;
          }
          return { error: String(extRes?.error || extRes?.data?.error || '会话已过期，请点击重新登录完成续登') };
        });
      }
      if (existing && !existing.isDestroyed()) return syncWindow(existing);
      if (login) return { error: '请打开网页登录窗口并完成登录' };
      return synchronize(profile, () => extractAndSync(product, profile, '', false, true, true));
    }

    if (action === 'removeProfile') {
      removing.add(id);
      try {
        existing?.destroy();
        await syncing.get(id)?.catch(() => {});
        const hw = hiddenWorkers.get(product + ':' + id);
        if (hw && !hw.isDestroyed()) hw.destroy();
        hiddenWorkers.delete(product + ':' + id);
        const result = await call('removeAccount', { product, profileId: id });
        if (result.error) return { error: '无法解除插件账号关联，请重试' };
        await isolated.clearData();
        await isolated.clearCache();
        save(read().filter((p) => p.id !== id));
        return { data: true };
      } finally {
        removing.delete(id);
      }
    }

    if (action === 'openProfileGuide') {
      const guide = service.guides?.find((g: any) => g.profileScoped && g.id === args.guideId);
      if (!guide?.url || new URL(guide.url).origin !== new URL(url).origin)
        return { error: '无效的插件指南' };
      const accounts = (await call('accounts', { product })).data;
      if (login || removing.has(id) || !accounts?.some((a: any) => a.enabled && a.mode === 'web' && a.profileId === id))
        return { error: '请选择已登录且启用的账号' };
      if (windows.has(id)) {
        windows.get(id)?.focus();
        return { error: '该账号已有网页打开，请先保存工作并关闭窗口' };
      }
      url = guide.url;
    }
    if (action !== 'openProfileGuide' && action !== 'openProfile' && action !== 'quickAddProfile') return { error: '未知操作' };
    if (action === 'openProfile' || action === 'quickAddProfile') {
      const cfgRes = await call('webAuthConfig', { product }).catch(() => null);
      if (cfgRes?.data?.externalBrowserAuth && process.env.NODE_ENV !== 'test') {
        if (!syncing.has(id)) {
          void synchronize(profile, () => call('externalLogin', { product, profileId: profile.id, label: profile.label })
            .then((res) => {
              if (res?.data?.ok && !removing.has(id)) {
                const nextLabel =
                  typeof res.data.label === 'string' && res.data.label.trim()
                    ? res.data.label.trim()
                    : profile.label;
                save(
                  read().map((p) =>
                    p.id === id
                      ? { ...p, label: nextLabel, lastKeepaliveAt: Date.now(), lastKeepaliveStatus: 'ok' as const, lastKeepaliveError: undefined }
                      : p,
                  ),
                );
                notify(product, 'success');
              } else if (res?.data?.cancelled) {
                notify(product, 'closed');
              } else {
                notify(product, 'error');
              }
              return res;
            })
            .catch(() => {
              notify(product, 'error');
              return null;
            }));
        }
        return { data: profile };
      }
    }
    const opened = windows.get(id);
    if (opened) {
      opened.show();
      opened.focus();
      return { data: profile };
    }
    isolated.setPermissionRequestHandler((_c, _p, cb) => cb(false));
    isolated.setPermissionCheckHandler(() => false);
    const w = new BrowserWindow({
      icon: join(__dirname, '../../assets/logo.png'),
      width: 1060,
      height: 760,
      autoHideMenuBar: true,
      title: `${provider.name} · ${profile.label}`,
      webPreferences: {
        partition,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
      },
    });
    windows.set(id, w);
    const tryAutoSync = () => {
      if (!login || completed.has(w) || w.isDestroyed() || w.webContents.isLoadingMainFrame() ||
          syncing.has(id) || !w.webContents.getURL().startsWith('https://')) return;
      void syncWindow(w).catch(() => notify(product, 'error'));
    };
    const watchTimer =
      login && (app.isPackaged || process.env.NODE_ENV !== 'test')
        ? setInterval(() => {
            if (w.isDestroyed() || completed.has(w)) {
              clearInterval(watchTimer);
              return;
            }
            tryAutoSync();
          }, 4000)
        : undefined;
    w.webContents.on('did-finish-load', tryAutoSync);
    w.webContents.on('did-navigate-in-page', tryAutoSync);
    w.once('closed', () => {
      if (watchTimer) clearInterval(watchTimer);
      windows.delete(id);
      if (login && !completed.has(w) && !removing.has(id)) notify(product, 'closed');
    });
    w.webContents.setWindowOpenHandler(({ url: nextUrl }) => {
      if (nextUrl.startsWith('https://')) {
        void w.loadURL(nextUrl);
      }
      return { action: 'deny' };
    });
    w.webContents.on('will-navigate', (e, to) => {
      if (!to.startsWith('https://')) e.preventDefault();
    });
    w.webContents.on('will-redirect', (e, to) => {
      if (!to.startsWith('https://')) e.preventDefault();
    });
    try {
      await w.loadURL(!app.isPackaged && process.env.NODE_ENV === 'test' ? 'about:blank' : url);
      return { data: true };
    } catch (e: any) {
      // Electron 在页面触发重定向、Cloudflare 挑战或客户端跳转时会抛出 ERR_ABORTED (-3)，
      // 此时窗口正在正常加载后续页面，绝不应销毁登录窗口。
      if (
        e?.code === 'ERR_ABORTED' ||
        e?.errno === -3 ||
        (!w.isDestroyed() && (w.webContents.isLoadingMainFrame() || w.webContents.getURL().startsWith('https://')))
      ) {
        return { data: true };
      }
      if (!w.isDestroyed()) w.destroy();
      return { error: '网页未能加载，请检查网络或代理设置' };
    }
  };
}
