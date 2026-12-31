/**
 * @prismgate/plugin-sdk 网页会话插件通用底座。
 *
 * 统一封装：
 * 1. 网页登录态（mode: 'web'）与可选 API Key（mode: 'api-key'）双轨多账号存储；
 * 2. 脱离明文凭据外泄的账号列表与健康状态汇总；
 * 3. Google SAPISIDHASH 签名、Cookie 序列化、本机代理与 Electron 真浏览器栈桥接调用。
 */
import { createHash, randomUUID } from 'node:crypto';
import { createOpenAIHttpPlugin, summarizeAccounts } from './index.mjs';

export function buildCookieHeader(cookies = []) {
  const seen = new Map();
  for (const c of cookies) {
    if (!c?.name || c.value === undefined) continue;
    seen.set(c.name, String(c.value));
  }
  return [...seen.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

export function cookieMap(cookies = []) {
  const map = new Map();
  for (const c of cookies) {
    if (c?.name && c.value !== undefined) map.set(c.name, String(c.value));
  }
  return map;
}

export function buildSapisidAuth(cookies, origin) {
  const map = cookieMap(cookies);
  const ts = Math.floor(Date.now() / 1000);
  const parts = [];
  const sign = (label, val) => {
    if (!val) return;
    const digest = createHash('sha1').update(`${ts} ${val} ${origin}`).digest('hex');
    parts.push(`${label} ${ts}_${digest}`);
  };
  const sapisid = map.get('SAPISID') || map.get('__Secure-3PAPISID');
  sign('SAPISIDHASH', sapisid);
  sign('SAPISID1PHASH', map.get('__Secure-1PAPISID'));
  sign('SAPISID3PHASH', map.get('__Secure-3PAPISID'));
  return parts.join(' ');
}

export function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('请填写服务地址');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  ) {
    throw Error('只支持 HTTPS 或本机 HTTP 地址，不允许包含凭据和参数');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

/**
 * 创建原生网页协议插件（同时兼容可选的 API Key 账号）。
 */
// 仅从当前产品页面的账号控件取身份。禁止扫描对话、文档、账号切换列表。
function currentGoogleIdentity(origin, reveal) {
  if (location.origin !== origin) return null;
  const values = new Set();
  const add = value => {
    if (typeof value !== 'string') return;
    for (const match of value.matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi))
      values.add(match[0].toLowerCase());
  };
  add(window.WIZ_global_data?.oPEP7c);
  for (const el of document.querySelectorAll(
    'a[href^="https://accounts.google.com/SignOutOptions"], [aria-label^="Google Account:"], [aria-label^="Google 账号"], [aria-label^="Google 帐号"], ms-account-menu button, ms-user-menu button, [data-test-id="account-menu-button"]'
  )) {
    if (!el.getClientRects().length || el.closest('[role="menu"],[role="listbox"],[contenteditable="true"]')) continue;
    for (const attr of ['aria-label', 'title', 'data-email']) add(el.getAttribute(attr));
  }
  if (values.size !== 1) return null;
  if (reveal) return [...values][0];
  const [user, domain] = [...values][0].split('@');
  return user.slice(0, user.length > 4 ? 2 : 1) + '•••' + (user.length > 3 ? user.slice(-2) : '') + '@' + domain;
}

function maskedEmail(value) {
  if (typeof value !== 'string' || value.length > 254 ||
      !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value)) return null;
  const [user, domain] = value.toLowerCase().split('@');
  return user.slice(0, user.length > 4 ? 2 : 1) + '•••' + (user.length > 3 ? user.slice(-2) : '') + '@' + domain;
}

export function webProvider(spec) {
  const {
    id,
    webUrl,
    defaultUrl = '',
    cookieDomains = [],
    requiredCookies = [],
    extractSession,
    readAccountInfo,
    models: resolveModels,
    discoverModels,
    execute: executeNative,
    testModel: testNative,
    guides = () => [],
  } = spec;

  const storeKey = 'ext-accounts/' + id;
  // 每个 provider 共享两条查询通道。会话版本和明文展示权限均参与去重键。
  const flights = new Map();
  const queue = [];
  let running = 0;
  function query(key, fn) {
    if (flights.has(key)) return flights.get(key);
    const result = new Promise(resolve => {
      if (running < 2) { running++; resolve(); }
      else queue.push(resolve);
    }).then(fn).finally(() => {
      flights.delete(key);
      if (queue.length) queue.shift()();
      else running--;
    });
    flights.set(key, result);
    return result;
  }
  function readBenefits(ctx, profileId, session) {
    const version = createHash('sha256').update(JSON.stringify(session ?? null)).digest('hex');
    return query('benefits:' + profileId + ':' + version, () => fetchBenefits(ctx, profileId, session));
  }
  const benefits = new Map();
  async function fetchBenefits(ctx, profileId, session) {
    let timer;
    let info;
    try {
      info = await Promise.race([
        readAccountInfo?.call(spec, ctx, { profileId, session }),
        new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
      ]);
    } catch {
      // 权益查询失败不应破坏已完成的登录，也不能沿用旧账号的额度。
    } finally { clearTimeout(timer); }
    const source = info?.source || ctx.manifest?.name;
    return {
      ...(typeof source === 'string' && /^[\p{L}\d +_-]{1,48}$/u.test(source) ? { source } : {}),
      checkedAt: Date.now(),
      ...(['ok','low','exhausted','unknown'].includes(info?.quotaState) ? { quotaState: info.quotaState } : {}),
      tier: typeof info?.tier === 'string' && /^[\p{L}\d +_-]{1,40}$/u.test(info.tier) ? info.tier : null,
      ...(Number.isSafeInteger(info?.refreshAt) && info.refreshAt >= 1e12 && info.refreshAt < 1e13
        ? { refreshAt: info.refreshAt } : {}),
      expiresAt: Number.isSafeInteger(info?.expiresAt) && info.expiresAt >= 1e12 && info.expiresAt < 1e13 ? info.expiresAt : null,
      credits: Number.isFinite(info?.credits) && info.credits >= 0 ? info.credits : null,
      ...Object.fromEntries(['computeUnits', 'unitsPerHour', 'tokens'].flatMap(key =>
        Number.isFinite(info?.[key]) && info[key] >= 0 ? [[key, info[key]]] : [])),
      ...(Array.isArray(info?.quotas) ? { quotas: info.quotas.slice(0, 6).flatMap(q =>
        typeof q?.label === 'string' && /^[\p{L}\d _-]{1,16}$/u.test(q.label) &&
          Number.isSafeInteger(q.total) && q.total > 0 && Number.isSafeInteger(q.remaining) &&
          q.remaining >= 0 && q.remaining <= q.total
          ? [{ label: q.label, remaining: q.remaining, total: q.total }] : []) } : {}),
      ...(Number.isSafeInteger(info?.runtimeCount) && info.runtimeCount >= 0 ? { runtimeCount: info.runtimeCount } : {}),
      ...(Array.isArray(info?.eligibleGpus) ? { eligibleGpus: [...new Set(info.eligibleGpus.filter(
        gpu => typeof gpu === 'string' && /^[A-Z]\d{1,3}[A-Z]?$/.test(gpu)))].slice(0, 10) } : {}),
      modelCount: Number.isSafeInteger(info?.modelCount) && info.modelCount > 0 ? info.modelCount : null,
      note: spec.accountInfoNote || '产品未提供可核实的订阅与额度信息',
    };
  }
  const CACHE_TTL_MS = 10 * 60_000;
  const identities = new Map();
  const pageIdentity = spec.pageIdentity || (spec.googleIdentity && currentGoogleIdentity);
  function identity(ctx, profileId, refresh = false, reveal = false) {
    const account = listRaw(ctx).find(a => a.profileId === profileId);
    const version = account ? revision(account) : '';
    return query(JSON.stringify(['identity', profileId, version, reveal]), () =>
      fetchIdentity(ctx, profileId, refresh, reveal));
  }
  async function fetchIdentity(ctx, profileId, refresh, reveal) {
    if (!profileId) return null;
    const previous = identities.get(profileId);
    if (!reveal && !refresh && previous?.until > Date.now()) return previous.value;

    if (typeof spec.externalIdentity === 'function') {
      const account = listRaw(ctx).find((a) => a.profileId === profileId && a.mode === 'web' && a.enabled !== false);
      const extResult = await Promise.resolve()
        .then(() => spec.externalIdentity.call(spec, ctx, { profileId, account, refresh, reveal }))
        .catch(() => undefined);
      if (extResult !== undefined) {
        const formatted = reveal ? (maskedEmail(extResult) ? extResult : null) : maskedEmail(extResult);
        if (!reveal && formatted) {
          identities.set(profileId, { value: Promise.resolve(formatted), until: Date.now() + CACHE_TTL_MS });
        }
        return formatted;
      }
    }

    if (!pageIdentity || !ctx.webEval) return null;
    const script = '(' + pageIdentity.toString() + ')(' + JSON.stringify(new URL(webUrl).origin) +
      (spec.pageIdentity ? ',' + maskedEmail.toString() : '') + ',' + reveal + ')';
    let timer;
    const value = Promise.race([
      Promise.resolve().then(() => ctx.webEval(profileId, webUrl, script, { passive: true })),
      new Promise(resolve => { timer = setTimeout(resolve, 10000); }),
    ]).then(result => {
      if (spec.pageIdentity && typeof result === 'string' && !reveal &&
          (/^[\p{L}\p{N} ._-]{1,2}•••[\p{L}\p{N} ._-]{0,2}$/u.test(result) ||
           /^助手 · [\p{L}\p{N} ._-]{1,24}$/u.test(result))) return result;
      return reveal ? (maskedEmail(result) ? result : null) : typeof result === 'string' && /^[a-z0-9._%+-]{1,2}•••[a-z0-9._%+-]{0,2}@[a-z0-9.-]+\.[a-z]{2,}$/i.test(result)
      ? result : null;
    }).catch(() => null).finally(() => clearTimeout(timer));
    if (!reveal) {
      const entry = { value, until: Date.now() + CACHE_TTL_MS };
      identities.set(profileId, entry);
      value.then((resolved) => {
        if (!resolved && identities.get(profileId) === entry) identities.delete(profileId);
      });
    }
    return value;
  }
  // 只接受网页登录的插件不再选择历史密钥。正常同步、移除网页账号时保留原记录。
  const retired = (ctx, a) => ctx.manifest?.accountDriver === 'web' && (a.apiKey || a.mode === 'api-key');
  const listRaw = ctx => (ctx.store.read(storeKey) || []).filter(a => !retired(ctx, a));
  const saveRaw = (ctx, items) => {
    const preserved = (ctx.store.read(storeKey) || []).filter(a => retired(ctx, a));
    ctx.store.save(storeKey, [...items, ...preserved]);
  };
  // 仅在插件与执行器之间传递版本，旧账号在首次同步前也要能检测会话变更。
  const revision = a => a.sessionRevision || createHash('sha256')
    .update(JSON.stringify([id, a.id, a.profileId, a.updatedAt, a.session])).digest('hex');

  const usable = a => a.enabled !== false && !['expired', 'verification', 'error'].includes(a.status);
  function pickAccount(ctx, accountId) {
    const items = listRaw(ctx);
    const acc = items.find((a) => usable(a) && (!accountId || a.id === accountId));
    if (!acc || ctx.store.read('stopped')) throw Error('该插件尚未登录可用账号，请先点击「网页登录」');
    return acc;
  }

  function sanitizeAccount(a) {
    const resolvedIdentity =
      a.mode === 'web' && a.enabled !== false ? maskedEmail(a.label) || a.cachedIdentity || undefined : undefined;
    return {
      id: a.id,
      label: maskedEmail(a.label) || a.label,
      ...(resolvedIdentity ? { identity: resolvedIdentity } : {}),
      mode: a.mode || (a.apiKey ? 'api-key' : 'web'),
      profileId: a.profileId || undefined,
      baseUrl: a.baseUrl || undefined,
      enabled: a.enabled !== false,
      status: a.enabled === false ? 'disabled' : a.status || 'ok',
      ...(a.statusReason && { statusReason: a.statusReason }),
      ...(a.modelsUpdatedAt && a.discoveryRevision === revision(a) && {
        modelCount: a.cachedModels?.filter(m => !m.offline).length || 0, modelsUpdatedAt: a.modelsUpdatedAt,
      }),
      ...(a.mode === 'web' && a.accountInfo ? { accountInfo: a.accountInfo } : {}),
    };
  }

  const sdkFor = (ctx, baseUrl) =>
    createOpenAIHttpPlugin({ id, baseUrl, capabilities: ctx.manifest.capabilities, guides });

  // 限定 HTTP SDK 只能读取当前账号，避免混用其他服务的凭据。
  function accountContext(ctx, account) {
    return {
      ...ctx,
      store: { ...ctx.store, read: (key) => (key === storeKey ? [account] : ctx.store.read(key)) },
    };
  }

  const tiers = ['free', 'basic', 'plus', 'pro', 'max', 'ultra', 'enterprise'];
  const cleanTier = value => typeof value === 'string' && /^[\p{L}\d +_-]{1,40}$/u.test(value.trim()) ? value.trim() : null;
  const rank = value => tiers.indexOf(value?.toLowerCase().split(/[ _-]+/).at(-1));
  function eligibility(model, account) {
    const info = account.accountInfo;
    const tier = cleanTier(account.tier ?? info?.tier);
    const requiredTier = cleanTier(model.requiredTier ?? model.tier);
    const quota = model.quotaState ?? account.quotaState ?? info?.quotaState;
    const remaining = model.quota?.remaining ?? model.remaining ?? account.quota?.remaining ?? info?.credits;
    const exhausted = [quota, account.quotaState, info?.quotaState].includes('exhausted') ||
      [remaining, account.quota?.remaining, info?.credits].some(n => Number.isFinite(n) && n <= 0);
    const quotaState = exhausted ? 'exhausted'
      : quota === 'ok' || quota === 'low' ? quota : !Number.isFinite(remaining) ? 'unknown'
      : remaining <= 1 || remaining <= model.quota?.total * 0.1 ? 'low' : 'ok';
    const allowed = !requiredTier || rank(requiredTier) === 0 || tier?.toLowerCase() === requiredTier.toLowerCase() ||
      (rank(requiredTier) > 0 && rank(tier) >= rank(requiredTier));
    const unavailableReason = model.offline ? 'offline' : !allowed ? 'tier'
      : quotaState === 'exhausted' ? 'exhausted' : null;
    return { accountId: account.id, tier, requiredTier, quotaState, unavailableReason };
  }

  return {
    id,
    guides,
    webAuthConfig() {
      return {
        webUrl,
        cookieDomains,
        requiredCookies,
        externalBrowserAuth: Boolean(spec.externalBrowserAuth),
      };
    },
    async isRunning(ctx) {
      return !ctx.store.read('stopped') && listRaw(ctx).some(usable);
    },
    async status(ctx) {
      const items = listRaw(ctx).map(sanitizeAccount);
      const running = await this.isRunning(ctx);
      const g = typeof guides === 'function' ? guides(ctx) : [];
      return {
        id: ctx.manifest.service,
        webUrl,
        accountDriver: ctx.manifest.accountDriver,
        usage: ctx.manifest.usage,
        defaultUrl,
        supportsWebAuth: ctx.manifest.accountDriver !== 'api-key',
        running,
        account: summarizeAccounts(items),
        ...(g.length ? { guides: g } : {}),
      };
    },
    async power(ctx, op) {
      if (!['start', 'stop'].includes(op)) throw Error('无效操作');
      ctx.store.save('stopped', op === 'stop');
      return true;
    },
    endpoint(ctx, { accountId } = {}) {
      const acc = pickAccount(ctx, accountId);
      if ((acc.mode || (acc.apiKey ? 'api-key' : 'web')) === 'web') {
        return { mode: 'web', accountId: acc.id, profileId: acc.profileId || '', baseUrl: webUrl,
          revision: revision(acc) };
      }
      return {
        mode: 'api-key',
        apiKey: acc.apiKey,
        accountId: acc.id,
        baseUrl: normalizeBaseUrl(acc.baseUrl),
      };
    },
    async syncWebAccount(ctx, args = {}) {
      const { profileId, label, cookies = [], currentUrl = '' } = args;
      if (!profileId || !Array.isArray(cookies)) throw Error('缺少网页会话信息');
      const previous = listRaw(ctx).find(a => a.profileId === profileId);
      if (!args.interactive && !args.manual && ['verification', 'expired'].includes(previous?.status))
        throw Error(previous.statusReason || '账号需要人工验证或重新登录');
      if (args.interactive) {
        const page = currentUrl && new URL(currentUrl);
        if (!page || page.origin !== new URL(webUrl).origin ||
            (spec.loginReady && !spec.loginReady(page))) throw Error('请完成登录并返回产品页面');
      }
      const map = cookieMap(cookies);
      if (requiredCookies.length) {
        const hasRequired = Array.isArray(requiredCookies[0])
          ? requiredCookies.some((group) => group.every((name) => map.has(name)))
          : requiredCookies.every((name) => map.has(name));
        if (!hasRequired) {
          throw Error('尚未检测到有效登录态，请先在打开的网页中完成登录');
        }
      }
      const extracted = extractSession
        ? await extractSession(ctx, { cookies, currentUrl, profileId, label })
        : { session: { cookies, currentUrl } };
      let accountInfo;
      let resolvedIdentity = null;
      if (args.interactive || args.refreshInfo) {
        const labelReady = identity(ctx, profileId, true);
        benefits.delete(profileId);
        accountInfo = await readBenefits(ctx, profileId, extracted.session);
        resolvedIdentity = (await labelReady) || null;
      }
      const items = listRaw(ctx);
      const existing = items.find((x) => x.profileId === profileId);
      if (!args.interactive && !args.manual && ['verification', 'expired'].includes(existing?.status))
        throw Error(existing.statusReason || '账号需要人工验证或重新登录');
      const accountLabel =
        extracted?.label ||
        String(label || '网页账号')
          .trim()
          .slice(0, 48);
      if (existing) {
        existing.label = accountLabel;
        existing.mode = 'web';
        if (resolvedIdentity) existing.cachedIdentity = resolvedIdentity;
        if (accountInfo) existing.accountInfo = accountInfo;
        {
          delete existing.cachedModels;
          delete existing.modelsUpdatedAt;
        }
        existing.status = 'ok';
        delete existing.statusReason;
        existing.session = extracted.session;
        existing.sessionRevision = randomUUID();
        existing.updatedAt = Date.now();
      } else {
        items.push({
          id: 'web-' + randomUUID().slice(0, 8),
          profileId,
          label: accountLabel,
          ...(resolvedIdentity ? { cachedIdentity: resolvedIdentity } : {}),
          mode: 'web',
          enabled: true,
          status: 'ok',
          session: extracted.session,
          sessionRevision: randomUUID(),
          accountInfo,
          updatedAt: Date.now(),
        });
      }
      saveRaw(ctx, items);
      const saved = existing || items.at(-1);
      if (accountInfo) benefits.set(profileId, {
        version: revision(saved), until: Date.now() + CACHE_TTL_MS, value: Promise.resolve(accountInfo),
      });
      if (!existing || args.interactive) ctx.store.save('stopped', false);
      return { ok: true, label: maskedEmail(accountLabel) || accountLabel, closeLogin: Boolean(args.interactive) };
    },
    async accounts(ctx, op, args = {}) {
      const items = listRaw(ctx);
      if (op === 'revealIdentity') {
        const matches = a => a.id === args.id && a.profileId && a.profileId === args.profileId &&
          a.mode === 'web' && a.enabled !== false;
        const account = items.find(matches);
        if (!account || !args.masked) throw Error('请刷新账号后再试');
        const email = pageIdentity || spec.externalIdentity ? await identity(ctx, account.profileId, true, true) : account.label;
        if (maskedEmail(email) !== args.masked || !listRaw(ctx).some(matches))
          throw Error('无法确认当前邮箱，请刷新账号后再试');
        return email;
      }
      if (op === 'accounts') {
        const rows = items.map(sanitizeAccount);
        // 列表首屏不展示上次持久化的快照，等待本会话的查询结果。
        if (args.includeIdentity || args.includeBenefits) {
          for (const row of rows) delete row.accountInfo;
        }
        if (args.includeIdentity && (pageIdentity || spec.externalIdentity)) {
          let identityChanged = false;
          await Promise.all(rows.map(async (row, idx) => {
            if (row.mode === 'web' && usable(row) && !args.pausedAccountIds?.includes(row.id)) {
              const current = await identity(ctx, row.profileId);
              if (current) {
                row.identity = current;
                if (items[idx] && items[idx].cachedIdentity !== current) {
                  items[idx].cachedIdentity = current;
                  identityChanged = true;
                }
              } else if (!row.identity && spec.googleIdentity) {
                row.identity = null;
              }
            }
          }));
          if (identityChanged) saveRaw(ctx, items);
        }
        if (args.includeBenefits && readAccountInfo) {
          await Promise.all(rows.map(async (row, i) => {
            if (row.mode !== 'web' || !usable(row) || !row.profileId || args.pausedAccountIds?.includes(row.id)) return;
            const account = items[i];
            const version = revision(account);
            let cached = benefits.get(row.profileId);
            if (args.refreshInfo || !cached || cached.version !== version || cached.until < Date.now()) {
              cached = { version, until: Date.now() + CACHE_TTL_MS, value: readBenefits(ctx, row.profileId, account.session) };
              benefits.set(row.profileId, cached);
            }
            const result = await cached.value;
            const current = listRaw(ctx).find(a => a.id === row.id && a.profileId === row.profileId);
            if (current && usable(current) && revision(current) === version && benefits.get(row.profileId) === cached) {
              row.accountInfo = result;
              if (ctx.store.save && current.accountInfo?.checkedAt !== result.checkedAt) {
                const latest = listRaw(ctx);
                const saved = latest.find(a => a.id === current.id && usable(a) && revision(a) === version);
                if (saved) {
                  saved.accountInfo = result;
                  saveRaw(ctx, latest);
                }
              }
            }
          }));
        }
        return rows;
      }
      if (op === 'login') {
        if (!['api-key', 'web+api-key'].includes(ctx.manifest.accountDriver))
          throw Error('此插件仅支持网页登录');
        if (args.id && !items.some((item) => item.id === args.id && item.apiKey))
          throw Error('找不到可编辑的 API 账号');
        const baseUrl = normalizeBaseUrl(args.baseUrl || defaultUrl);
        return sdkFor(ctx, baseUrl).accounts(ctx, op, { ...args, baseUrl });
      }
      if (op === 'toggleAccount') {
        const target = items.find((x) => x.id === args.id);
        if (!target) throw Error('找不到该账号');
        target.enabled = Boolean(args.enabled);
        saveRaw(ctx, items);
        return true;
      }
      if (op === 'externalLogin') {
        if (typeof spec.externalLogin !== 'function') throw Error('该插件不支持外部浏览器登录');
        const res = await spec.externalLogin.call(spec, ctx, args);
        if (!res?.ok) return res || { ok: false, error: '未完成登录' };
        const synced = await this.syncWebAccount(ctx, {
          interactive: true,
          refreshInfo: true,
          profileId: args.profileId,
          label: res.label || args.label,
          cookies: res.cookies || [],
          currentUrl: res.currentUrl || webUrl,
        });
        return { ...synced, profileDir: res.profileDir };
      }
      if (op === 'externalKeepalive') {
        if (typeof spec.externalKeepalive !== 'function') throw Error('该插件不支持外部浏览器保活');
        const acc = items.find((a) => (args.profileId && a.profileId === args.profileId) || (args.accountId && a.id === args.accountId));
        if (!args.manual && ['verification', 'expired'].includes(acc?.status))
          return { ok: false, failure: acc.status, error: acc.statusReason };
        const res = await spec.externalKeepalive.call(spec, ctx, {
          profileId: args.profileId || acc?.profileId,
          accountId: args.accountId || acc?.id,
        });
        if (res?.ok) {
          return this.syncWebAccount(ctx, {
            interactive: false, manual: args.manual,
            refreshInfo: Boolean(args.refreshInfo),
            profileId: args.profileId || acc?.profileId,
            label: res.label || acc?.label || args.label,
            cookies: res.cookies || [],
            currentUrl: res.currentUrl || webUrl,
          });
        }
        if (res?.failure) {
          await this.accounts(ctx, 'sync', { profileId: args.profileId || acc?.profileId, failure: res.failure });
        }
        return res || { ok: false, failure: 'error', error: '会话检查失败' };
      }
      if (op === 'removeAccount') {
        const target = items.find(
          (item) => (args.id && item.id === args.id) || (args.profileId && item.profileId === args.profileId),
        );
        benefits.delete(args.profileId || target?.profileId);
        identities.delete(args.profileId || target?.profileId);
        if (!args.id && !args.profileId) throw Error('缺少账号或会话标识');
        const remaining = items.filter(
          (item) => (args.id && item.id !== args.id) || (args.profileId && item.profileId !== args.profileId),
        );
        if (remaining.length !== items.length) saveRaw(ctx, remaining);
        if (typeof spec.onRemoveAccount === 'function') {
          await spec.onRemoveAccount.call(spec, ctx, {
            accountId: args.id || target?.id,
            profileId: args.profileId || target?.profileId,
          }).catch(() => {});
        }
        return true;
      }
      if (op === 'sync') {
        const reasons = {
          expired: '登录已过期，请打开网页重新登录',
          verification: '产品要求身份验证，请打开网页完成验证',
          network: '连接产品失败，稍后会自动重试',
          error: '会话检查失败，请重试或打开网页核对',
        };
        const acc = items.find(a => a.profileId && a.profileId === args.profileId);
        if (acc && acc.enabled !== false && Object.hasOwn(reasons, args.failure)) {
          if (acc.status === 'verification' && args.failure !== 'verification') return true;
          acc.status = args.failure === 'network' ? 'error' : args.failure;
          acc.statusReason = reasons[args.failure];
          delete acc.cachedModels;
          delete acc.modelsUpdatedAt;
          benefits.delete(acc.profileId);
          saveRaw(ctx, items);
        }
        return true;
      }
      throw Error('不支持的账号操作');
    },
    async models(ctx, args = {}) {
      if (!(await this.isRunning(ctx))) return [];
      const active = listRaw(ctx).filter(a => usable(a) && (!args.accountId || a.id === args.accountId));
      active.sort((a, b) => Number(!!a.apiKey) - Number(!!b.apiKey));
      const now = Date.now();
      const lists = await Promise.all(active.map(acc => query(JSON.stringify(['models', acc.id, revision(acc)]), async () => {
        if (!listRaw(ctx).some(a => a.id === acc.id && usable(a) && revision(a) === revision(acc))) return [];
        if (args.pausedAccountIds?.includes(acc.id)) {
          return acc.discoveryRevision === revision(acc) && Array.isArray(acc.cachedModels)
            ? acc.cachedModels.map(m => ({ ...m, source: 'cached' })) : [];
        }
        if (acc.apiKey) {
          const items = await sdkFor(ctx, normalizeBaseUrl(acc.baseUrl)).models(accountContext(ctx, acc)).catch(() => []);
          return items.map(m => ({ ...m, source: 'live' }));
        }
        if (!discoverModels) {
          const capabilities = await resolveModels?.call(spec, ctx, acc) || [];
          return capabilities.map(m => ({ ...m, source: 'capability', offline: true }));
        }
        if (!args.force && acc.discoveryRevision === revision(acc) && Array.isArray(acc.cachedModels) &&
            now >= acc.modelsUpdatedAt && now - acc.modelsUpdatedAt < 300000)
          return acc.cachedModels.map(m => ({ ...m, source: m.source || 'cached' }));
        const version = revision(acc);
        let rows = [];
        let discoveredOk = false;
        try {
          const live = await discoverModels.call(spec, ctx, acc);
          if (Array.isArray(live)) {
            rows = live.filter(m => m?.id && m.allowed !== false && m.enabled !== false);
            discoveredOk = true;
          }
        } catch {}
        // 探测期间可能发生重新登录、删除、停用，不能把旧快照覆盖回账号池；探测异常也不缓存失败结果。
        if (!discoveredOk) return [];
        const latest = listRaw(ctx);
        const current = latest.find(a => a.id === acc.id);
        if (!current || !usable(current) || revision(current) !== version) return [];
        current.cachedModels = rows;
        current.modelsUpdatedAt = now;
        current.discoveryRevision = version;
        saveRaw(ctx, latest);
        return rows.map(m => ({ ...m, source: m.source || 'live' }));
      })));
      const merged = new Map();
      const latest = listRaw(ctx);
      lists.forEach((list, i) => {
        const acc = latest.find(a => a.id === active[i].id && usable(a) && revision(a) === revision(active[i]));
        if (!acc) return;
        for (const model of list) {
          const option = eligibility(model, acc);
          if (args.pausedAccountIds?.includes(acc.id)) option.unavailableReason = 'busy';
          const previous = merged.get(model.id);
          if (!previous || (previous.offline && !model.offline)) {
            merged.set(model.id, { ...model, requiredTier: option.requiredTier, tier: option.requiredTier,
              accountOptions: [option] });
          } else if (!model.offline && !previous.accountOptions.some(o => o.accountId === acc.id)) {
            previous.accountOptions.push(option);
          }
        }
      });
      const order = ['ok', 'unknown', 'low', 'exhausted'];
      return [...merged.values()].map(model => {
        const eligible = model.accountOptions.filter(o => !o.unavailableReason);
        eligible.sort((a, b) => order.indexOf(a.quotaState) - order.indexOf(b.quotaState) ||
          (rank(a.tier) < 0 ? Infinity : rank(a.tier)) - (rank(b.tier) < 0 ? Infinity : rank(b.tier)));
        const best = eligible[0];
        return { ...model, accountId: best?.accountId, accountIds: eligible.map(o => o.accountId),
          quotaState: (best ?? model.accountOptions[0]).quotaState,
          eligibleAccountCount: eligible.length, totalAccountCount: active.length,
          unavailableReason: best ? null : model.accountOptions[0].unavailableReason };
      });
    },
    async refreshModels(ctx, args = {}) {
      return this.models(ctx, { ...args, force: true });
    },
    async execute(ctx, req) {
      const acc = pickAccount(ctx, req.accountId);
      if (req.webRevision !== undefined && (!req.accountId || req.accountId !== acc.id ||
          !req.profileId || req.profileId !== acc.profileId || (acc.mode && acc.mode !== 'web') || acc.apiKey ||
          req.webRevision !== revision(acc))) {
        return { status: 409, body: { code: 'WEB_SESSION_CHANGED', error: '网页账号或会话已变化，请重新核对' } };
      }
      if ((acc.mode || (acc.apiKey ? 'api-key' : 'web')) === 'api-key') {
        return { delegateHttp: true };
      }
      if (typeof executeNative !== 'function') {
        throw Error('该插件暂未实现网页协议原生执行');
      }
      // 账号-模型资格二次校验：仅当该账号已发现并缓存了模型目录时拦截越权调用，防止无权限订阅继续发请求。
      if (
        discoverModels &&
        !req.task &&
        typeof req.model === 'string' &&
        req.model &&
        acc.discoveryRevision === revision(acc) &&
        Array.isArray(acc.cachedModels) &&
        acc.cachedModels.length > 0 &&
        !acc.cachedModels.some((m) => m?.id === req.model && !m.offline)
      ) {
        return {
          status: 403,
          body: {
            code: 'ACCOUNT_MODEL_UNAUTHORIZED',
            error: '当前账号无权访问该模型，请刷新模型目录或切换具备权限的订阅账号',
          },
        };
      }
      if (!req.task) {
        const cached = acc.discoveryRevision === revision(acc) && acc.cachedModels?.find(m => m.id === req.model);
        const option = eligibility(cached || {}, acc);
        if (option.unavailableReason) return option.quotaState === 'exhausted'
          ? { status: 429, body: { code: 'QUOTA_EXHAUSTED', error: '账号额度已用尽' } }
          : { status: 403, body: { code: 'ACCOUNT_MODEL_UNAUTHORIZED', error: '当前账号无权访问该模型' } };
      }
      const saveSession = (nextSession) => {
        const all = listRaw(ctx);
        const found = all.find((x) => x.id === acc.id);
        if (found && found.profileId === acc.profileId && revision(found) === revision(acc)) {
          found.session = { ...(found.session || {}), ...nextSession };
          found.sessionRevision = randomUUID();
          found.updatedAt = Date.now();
          saveRaw(ctx, all);
        }
      };
      const result = await executeNative(ctx, { ...req, account: acc, saveSession });
      const failure = result?.markSessionFailure || (result?.status === 401 ? 'expired'
        : result?.status === 403 && /verif(?:y|ication)|captcha|challenge|checkpoint|2fa|risk[_ -]?control|验证|风控/i.test(
          [result.body?.code, result.body?.error?.code, result.body?.error?.message, result.body?.error].join(' '))
          ? 'verification' : undefined);
      if (failure && acc.profileId) {
        await this.accounts(ctx, 'sync', { profileId: acc.profileId, failure }).catch(() => {});
      }
      if (result?.invalidateModels || (result?.status === 403 && result?.body?.code === 'ACCOUNT_MODEL_UNAUTHORIZED')) {
        const all = listRaw(ctx);
        const found = all.find((x) => x.id === acc.id);
        if (found) {
          delete found.cachedModels;
          delete found.modelsUpdatedAt;
          saveRaw(ctx, all);
        }
      }
      return result;
    },
    async testModel(ctx, args) {
      const candidate = (await this.models(ctx)).find((m) => m.id === args.model && !m.offline);
      if (!candidate?.accountId) throw Error('模型当前不可用');
      const acc = pickAccount(ctx, candidate.accountId);
      if ((acc.mode || (acc.apiKey ? 'api-key' : 'web')) === 'api-key') {
        return sdkFor(ctx, normalizeBaseUrl(acc.baseUrl)).testModel(accountContext(ctx, acc), args);
      }
      if (typeof testNative === 'function') {
        return testNative(ctx, { ...args, account: acc });
      }
      const t0 = Date.now();
      const res = await this.execute(ctx, {
        accountId: acc.id,
        kind: args.kind || 'chat',
        model: args.model,
        body: {
          model: args.model,
          prompt: args.prompt,
          messages: [{ role: 'user', content: String(args.prompt || '') }],
        },
      });
      const body = res?.body || {};
      const text =
        body?.choices?.[0]?.message?.content ||
        (res?.audio ? '[已生成音频]' : '') ||
        (body?.images?.length ? `[已生成 ${body.images.length} 张图片]` : '') ||
        (body?.videos?.length ? `[已生成 ${body.videos.length} 段视频]` : '') ||
        JSON.stringify(body).slice(0, 400);
      return {
        ok: (res?.status || 200) < 400,
        text,
        images: body?.images || body?.data?.map?.((x) => x.url).filter(Boolean) || [],
        videos: body?.videos || [],
        audios: body?.audios || [],
        error: (res?.status || 200) >= 400 ? body?.error || 'HTTP ' + res?.status : '',
        elapsed_ms: Date.now() - t0,
      };
    },
  };
}
