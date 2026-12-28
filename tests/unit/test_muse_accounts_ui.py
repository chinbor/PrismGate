# -*- coding: utf-8 -*-
"""独立隔离单元测试：覆盖 PrismGate 原生 Muse 多账号托管 UI 全部交互与契约。

纯 Node.js VM 沙箱执行真实 ui/access.js 与 ui/app.js 源码，并核对 ui/index.html 静态契约，
全程使用模拟数据，不修改后端、插件，不触碰真实账号、配置或运行中服务。
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"


NODE_MUSE_UI_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const accessJsPath = process.argv[2];
const appJsPath = process.argv[3];
const accessCode = fs.readFileSync(accessJsPath, 'utf8');
const appCode = fs.readFileSync(appJsPath, 'utf8');

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

class FakeClassList {
  constructor(initial = '') {
    this.set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) { this.set.add(name); return true; }
    this.set.delete(name); return false;
  }
  contains(name) { return this.set.has(name); }
  toString() { return Array.from(this.set).join(' '); }
}

class FakeElement {
  constructor(id = '', tagName = 'div', doc = null) {
    this.id = id;
    this.tagName = String(tagName || 'div').toUpperCase();
    this._doc = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this._textContent = '';
    this.innerHTML = '';
    this.listeners = {};
    this.classList = new FakeClassList('');
    this.focused = false;
  }
  get textContent() { return this._textContent; }
  set textContent(v) {
    const s = String(v == null ? '' : v);
    this._textContent = s;
    this.innerHTML = s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList = new FakeClassList(v); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  appendChild(child) {
    child.parentNode = this;
    this.children.push(child);
    if (this._doc && child.id) this._doc._register(child);
    return child;
  }
  insertBefore(child, ref) {
    child.parentNode = this;
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    if (this._doc && child.id) this._doc._register(child);
    return child;
  }
  focus() {
    this.focused = true;
    if (this._doc) this._doc.activeElement = this;
  }
  select() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(other) { return other === this || this.children.some((c) => c === other || (c.contains && c.contains(other))); }
}

function createMuseAccessHarness() {
  const elements = new Map();
  const docListeners = {};
  const doc = {
    readyState: 'complete',
    activeElement: null,
    _register(el) { if (el.id) elements.set(el.id, el); },
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag, doc); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener(type, fn) {
      docListeners[type] = docListeners[type] || [];
      docListeners[type].push(fn);
    },
  };
  function reg(id, tag = 'div') {
    const el = new FakeElement(id, tag, doc);
    elements.set(id, el);
    return el;
  }
  doc.body = reg('body', 'body');
  const origAppend = doc.body.appendChild.bind(doc.body);
  doc.body.appendChild = (child) => {
    origAppend(child);
    if (child.id === 'pgMuseDeleteOverlay') {
      reg('pgMuseDeleteSummary');
      reg('pgBtnCancelMuseDelete', 'button');
      reg('pgBtnConfirmMuseDelete', 'button');
    }
    return child;
  };

  [
    'onboardingBanner', 'accountSyncModal', 'accountSyncList', 'btnSyncAllAccounts',
    'accountHostTabs', 'accountTabGoogle', 'accountTabGrok', 'accountTabMuse',
    'googleAccountPanel', 'grokAccountPanel', 'museAccountPanel',
    'grokLoadingBox', 'grokLoginBox', 'grokLoginHint', 'grokLoginFail', 'grokLoginFailText',
    'grokAuthedBox', 'grokAdminPassword', 'grokChannelBar', 'grokChannelLabel',
    'btnGrokEnableBuild', 'grokWebLoginBox', 'grokWebLoginStatus', 'btnGrokWebLogin',
    'grokDeviceBox', 'grokDeviceCode', 'grokDeviceLink', 'grokDeviceStatus', 'grokAccountList',
    'museToolbar', 'museSessionSummary', 'btnMuseReload', 'btnMuseKeepaliveAll',
    'btnMuseDownloadExt', 'btnMuseOpenAdmin', 'museErrorBox', 'museErrorTitle', 'museErrorText',
    'museKeepaliveSummaryBox', 'museKeepaliveSummaryTitle', 'museKeepaliveSummaryText', 'btnMuseDismissSummary',
    'museAddBox', 'museAddTitle', 'museAddSub', 'btnMuseGuideAdd', 'btnMuseGuideClose',
    'museGuideBox', 'museLoadingBox', 'museAccountList',
    'tbody', 'toast',
  ].forEach((id) => reg(id));
  elements.get('grokAccountPanel').hidden = true;
  elements.get('museAccountPanel').hidden = true;
  elements.get('museErrorBox').hidden = true;
  elements.get('museKeepaliveSummaryBox').hidden = true;
  elements.get('museGuideBox').hidden = true;
  elements.get('museLoadingBox').hidden = true;
  elements.get('btnMuseGuideClose').hidden = true;

  let nextTimerId = 1;
  const timers = new Map();
  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, accounts: [] }) });
  const toasts = [];
  const pollCalls = [];
  const openedUrls = [];
  const openModalCalls = [];
  const fetchCalls = [];

  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL,
    encodeURIComponent,
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    setInterval: () => 1,
    clearInterval: () => {},
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch(url, opts) {
      fetchCalls.push({ url, opts });
      return fetchImpl(url, opts);
    },
    confirm: () => { throw new Error('Muse delete must use custom secondary confirm dialog, not window.confirm'); },
    toast(msg, ok) { toasts.push({ msg, ok }); },
    openUrl(url) { openedUrls.push(url); return Promise.resolve({ ok: true }); },
    applyState() {},
    renderAccountSyncState() {},
    renderColabModal() {},
    stopAllColabSessions() {},
    openAccountSyncModal(opts) {
      openModalCalls.push(opts || {});
      elements.get('accountSyncModal').classList.add('show');
    },
    closeModal(id) {
      const el = elements.get(id);
      if (el) el.classList.remove('show');
    },
    pollStatus(opts) { pollCalls.push(opts || {}); },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(accessCode, sandbox, { filename: 'access.js' });

  return {
    sandbox,
    api: sandbox.PrismGateAccess,
    elements,
    doc,
    docListeners,
    timers,
    toasts,
    pollCalls,
    openedUrls,
    openModalCalls,
    fetchCalls,
    setFetch(fn) { fetchImpl = fn; },
    async fireNextTimer() {
      const first = timers.entries().next();
      if (first.done) return false;
      const [id, entry] = first.value;
      timers.delete(id);
      await entry.fn();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      return true;
    },
  };
}

function createHomeHarness() {
  const elements = new Map();
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag, doc); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  function reg(id, tag = 'div') {
    const el = new FakeElement(id, tag, doc);
    elements.set(id, el);
    return el;
  }
  doc.body = reg('body', 'body');
  doc.documentElement = reg('html', 'html');
  [
    'statPill', 'btnBatchToggle', 'swAllAutostart', 'swMgrAutostart', 'swWatchdog',
    'btnTrimLogs', 'kpiMem', 'onboardingBanner', 'kpiCredits', 'kpiColabCu',
    'kpiWatchdog', 'kpiModels', 'kpiAliases', 'lastRefreshTime', 'tbody',
    'btnIssuesPill', 'btnIssuesPillText', 'issuesDropdown', 'issuesList',
    'connectionBanner', 'connectionBannerText', 'logDrawer', 'embeddedLogContent',
    'accountSyncModal', 'accountSyncList', 'btnSyncAllAccounts',
    'accountHostTabs', 'accountTabGoogle', 'accountTabGrok', 'accountTabMuse',
    'googleAccountPanel', 'grokAccountPanel', 'museAccountPanel',
    'museToolbar', 'museSessionSummary', 'btnMuseReload', 'btnMuseKeepaliveAll',
    'btnMuseDownloadExt', 'btnMuseOpenAdmin', 'museErrorBox', 'museErrorTitle', 'museErrorText',
    'museKeepaliveSummaryBox', 'museKeepaliveSummaryTitle', 'museKeepaliveSummaryText', 'btnMuseDismissSummary',
    'museAddBox', 'museAddTitle', 'museAddSub', 'btnMuseGuideAdd', 'btnMuseGuideClose',
    'museGuideBox', 'museLoadingBox', 'museAccountList', 'toast',
  ].forEach((id) => reg(id));
  elements.get('btnIssuesPill').hidden = true;
  elements.get('issuesDropdown').hidden = true;
  elements.get('museAccountPanel').hidden = true;
  elements.get('museKeepaliveSummaryBox').hidden = true;

  const fetchCalls = [];
  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL,
    encodeURIComponent,
    queueMicrotask: (fn) => fn(),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    document: doc,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      if (url === '/api/muse-accounts/list') {
        return { ok: true, status: 200, json: async () => ({ ok: true, accounts: [], extension_url: '/admin/extension', admin_url: 'http://127.0.0.1:18610/', checked_at: 1766000000 }) };
      }
      if (url === '/api/account-sync') {
        return { ok: true, status: 200, json: async () => ({ ok: true, state: { chrome_available: true, accounts: [] } }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, services: [] }) };
    },
    confirm: () => true,
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'app.js' });
  vm.runInContext(accessCode, sandbox, { filename: 'access.js' });
  return { sandbox, elements, fetchCalls };
}

function flushMicrotasks() {
  return (async () => {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  })();
}

function extractMuseCard(html, accId) {
  const marker = `data-muse-account-id="${accId}"`;
  const idx = html.indexOf(marker);
  assert(idx >= 0, `muse card ${accId} not found`);
  const start = html.lastIndexOf('<div', idx);
  const nextIdx = html.indexOf('data-muse-account-id="', idx + marker.length);
  const end = nextIdx >= 0 ? html.lastIndexOf('<div', nextIdx) : html.length;
  return html.slice(start, end);
}

async function run() {
  const passed = [];
  async function test(name, fn) {
    await fn();
    passed.push(name);
  }

  // 1. 每号展示（标签+短ID、当前健康与保活历史分离、临期、视频可用/冷却单独展示、缺失不臆造、停用不亮绿）
  await test('muse_per_account_rendering_and_no_fabrication', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');
    h.setFetch(async (url) => {
      assert(url === '/api/muse-accounts/list', 'opening Muse tab must ONLY call list, got ' + url);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          extension_url: '/admin/extension',
          admin_url: 'http://127.0.0.1:18610/',
          checked_at: now,
          accounts: [
            {
              id: 'acc_alpha_12345678',
              label: '主力账号A',
              enabled: true,
              state: 'ok',
              usable: true,
              video_usable: true,
              expires_at: now + 15 * 86400,
              video_cooldown_until: null,
              one_tap_due: false,
              last_keepalive_at: now - 300,
              last_keepalive_status: 'ok',
              reason: '',
            },
            {
              id: 'acc_warn_87654321',
              label: '临期视频冷却B',
              enabled: true,
              state: 'warn',
              usable: true,
              video_usable: false,
              expires_at: now + 7200,
              video_cooldown_until: now + 1800,
              one_tap_due: true,
              last_keepalive_at: now - 3600,
              last_keepalive_status: 'ok',
              reason: '即将到期需续签',
            },
            {
              id: 'acc_missing_9999',
              label: '字段缺失C',
              enabled: true,
              state: 'unknown',
              usable: null,
              video_usable: null,
              expires_at: null,
              video_cooldown_until: null,
              one_tap_due: null,
              last_keepalive_at: null,
              last_keepalive_status: null,
              reason: null,
            },
            {
              id: 'acc_disabled_0001',
              label: '已停用D',
              enabled: false,
              state: 'disabled',
              usable: false,
              video_usable: false,
              expires_at: null,
              video_cooldown_until: null,
              one_tap_due: false,
              last_keepalive_at: null,
              last_keepalive_status: null,
              reason: '',
            },
          ],
        }),
      };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();

    // 验证初始加载只调用 list，绝不触发 test / keepalive / keepalive-all
    const urls = h.fetchCalls.map((c) => c.url);
    assert(urls.length === 1 && urls[0] === '/api/muse-accounts/list', 'only list should be fetched on open');

    const html = h.elements.get('museAccountList').innerHTML;

    // A: 正常
    const cardA = extractMuseCard(html, 'acc_alpha_12345678');
    assert(cardA.includes('主力账号A') && cardA.includes('#acc_alph'), 'card A shows label and short ID');
    assert(cardA.includes('data-pg-live-badge="ok"') && cardA.includes('pg-badge-ok'), 'card A health ok');
    assert(cardA.includes('data-muse-video-badge="ok"') && cardA.includes('视频可用'), 'card A video usable');
    assert(cardA.includes('上次成功保活') && cardA.includes('最近状态：成功'), 'card A keepalive history uses exact wording');
    assert(!cardA.includes('data-muse-expiry-badge='), 'card A not expiring soon');

    // B: 临期 + 视频冷却 + 历史成功绝不掩盖当前 warn
    const cardB = extractMuseCard(html, 'acc_warn_87654321');
    assert(cardB.includes('data-muse-expiry-badge="soon"') && cardB.includes('临期 · 待续签'), 'card B shows near-expiry badge');
    assert(cardB.includes('data-pg-live-badge="warn"') && cardB.includes('pg-badge-warn'), 'card B health badge is warn');
    assert(!cardB.includes('pg-badge-ok'), 'card B warn+cooldown must NEVER render green badge');
    assert(cardB.includes('data-muse-video-badge="cooldown"') && cardB.includes('冷却中'), 'card B video cooldown shown separately');
    assert(cardB.includes('上次成功保活') && cardB.includes('成功（历史）'), 'card B marks historical keepalive ok clearly');

    // C: 缺失字段绝不臆造
    const cardC = extractMuseCard(html, 'acc_missing_9999');
    assert(!cardC.includes('pg-badge-ok'), 'card C unknown must NEVER render green');
    assert(cardC.includes('可用性未上报'), 'card C does not fabricate usable');
    assert(cardC.includes('有效期：未上报'), 'card C does not fabricate expires_at');
    assert(cardC.includes('未上报视频可用与冷却状态'), 'card C does not fabricate video status');
    assert(cardC.includes('上次成功保活 未记录 · 最近状态：未记录'), 'card C does not fabricate keepalive history');

    // D: 已停用
    const cardD = extractMuseCard(html, 'acc_disabled_0001');
    assert(!cardD.includes('pg-badge-ok'), 'card D disabled must NEVER render green');
    assert(cardD.includes('data-muse-video-badge="disabled"') && cardD.includes('已停用'), 'card D video disabled');
  });

  // 2. 防乱序 + 轮询检测新增联动首页 + 关闭/切页签停止轮询
  await test('muse_polling_out_of_order_stop_and_home_sync', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    const resolvers = [];
    h.setFetch((url) => new Promise((resolve) => {
      resolvers.push({ url, resolve });
    }));

    // 发起慢请求 #1
    const p1 = h.api.refreshMusePanel({ source: 'manual', quiet: false });
    // 发起快请求 #2
    const p2 = h.api.refreshMusePanel({ source: 'manual', quiet: false });
    assert(resolvers.length === 2, 'two concurrent list requests created');

    // 请求 #2 先返回
    resolvers[1].resolve({
      ok: true, status: 200,
      json: async () => ({
        ok: true, checked_at: now,
        accounts: [{ id: 'acc-new', label: '最新状态', enabled: true, state: 'ok', usable: true, video_usable: true }],
      }),
    });
    await p2;
    assert(h.elements.get('museAccountList').innerHTML.includes('最新状态'), 'fast req #2 rendered');

    // 慢请求 #1 晚到 -> 必须被丢弃，不能覆盖 #2！
    resolvers[0].resolve({
      ok: true, status: 200,
      json: async () => ({
        ok: true, checked_at: now - 100,
        accounts: [{ id: 'acc-stale', label: '过期旧数据', enabled: true, state: 'err', usable: false }],
      }),
    });
    await p1;
    const htmlAfterStale = h.elements.get('museAccountList').innerHTML;
    assert(htmlAfterStale.includes('最新状态') && !htmlAfterStale.includes('过期旧数据'), 'stale out-of-order response must be discarded');

    // 打开 Muse 页签启动轮询，随后轮询检测到新增账号 -> 联动首页 pollStatus({ manual: true })
    let pollRound = 0;
    h.setFetch(async () => {
      pollRound += 1;
      if (pollRound === 1) {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true, checked_at: now,
            accounts: [{ id: 'acc-1', label: '初始号', enabled: true, state: 'ok', usable: true }],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true, checked_at: now + 5,
          accounts: [
            { id: 'acc-1', label: '初始号', enabled: true, state: 'ok', usable: true },
            { id: 'acc-2', label: '新同步号', enabled: true, state: 'ok', usable: true },
          ],
        }),
      };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();
    assert(h.api.getState().musePollingActive === true, 'polling must be scheduled while Muse panel is open');
    const beforeHomeCalls = h.pollCalls.length;
    await h.fireNextTimer();
    assert(h.elements.get('museAccountList').innerHTML.includes('新同步号'), 'poll detected newly added account');
    assert(h.pollCalls.length === beforeHomeCalls + 1 && h.pollCalls[h.pollCalls.length - 1].manual === true, 'poll change must trigger home pollStatus sync');

    // 关闭弹窗 -> 立即停止轮询
    h.sandbox.closeModal('accountSyncModal');
    assert(h.api.getState().musePollingActive === false, 'closing modal must stop Muse polling');
    assert(h.timers.size === 0, 'no active timers remain after modal close');

    // 重新打开后切回 Google 页签 -> 同样停止 Muse 轮询
    h.elements.get('accountSyncModal').classList.add('show');
    h.api.setAccountHostTab('muse');
    await flushMicrotasks();
    assert(h.api.getState().musePollingActive === true, 'polling active again on Muse tab');
    h.api.setAccountHostTab('google');
    assert(h.api.getState().musePollingActive === false, 'switching away from Muse tab must stop polling');
  });

  // 3. 添加/更新引导：明确提示 1.0.4 起支持指定更新、旧版仅新增、勿误判成功
  await test('muse_add_and_update_guidance_and_old_extension_warning', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    let phase = 0;
    h.setFetch(async () => {
      phase += 1;
      if (phase === 1) {
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true, checked_at: now,
            accounts: [{ id: 'muse-target-9988', label: '主账号', enabled: true, state: 'warn', usable: false, expires_at: now + 600 }],
          }),
        };
      }
      if (phase === 2) {
        // 模拟旧版扩展误新增了一个账号，但目标账号未变化
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true, checked_at: now + 10,
            accounts: [
              { id: 'muse-target-9988', label: '主账号', enabled: true, state: 'warn', usable: false, expires_at: now + 600 },
              { id: 'muse-dup-1122', label: '重复新增号', enabled: true, state: 'ok', usable: true, expires_at: now + 864000 },
            ],
          }),
        };
      }
      // 第 3 轮：目标账号本身实际更新了有效期和健康态
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true, checked_at: now + 20,
          accounts: [
            { id: 'muse-target-9988', label: '主账号', enabled: true, state: 'ok', usable: true, expires_at: now + 864000 },
            { id: 'muse-dup-1122', label: '重复新增号', enabled: true, state: 'ok', usable: true, expires_at: now + 864000 },
          ],
        }),
      };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();

    // 添加引导
    h.api.startMuseGuideAdd();
    const addHtml = h.elements.get('museGuideBox').innerHTML;
    assert(addHtml.includes('1.0.4 起') && addHtml.includes('旧版扩展') && addHtml.includes('勿误判成功'), 'add guide mentions 1.0.4+, old extension, and anti-misjudgment');

    // 更新指定账号引导
    h.api.startMuseGuideUpdate('muse-target-9988');
    const updHtml = h.elements.get('museGuideBox').innerHTML;
    assert(updHtml.includes('主账号') && updHtml.includes('muse-tar') && updHtml.includes('muse-target-9988'), 'update guide displays target label + short ID + full ID');
    assert(updHtml.includes('1.0.4 起') && updHtml.includes('仅支持「新增账号」'), 'update guide clearly warns old extension only adds');
    assert(updHtml.includes('data-muse-guide-notice="waiting"'), 'opening guide does not prematurely claim success');

    // 轮询第 2 轮：旧版扩展新增了别的号，目标号未变 -> 必须给出 warn 提示而不是成功！
    await h.fireNextTimer();
    const warnHtml = h.elements.get('museGuideBox').innerHTML;
    assert(warnHtml.includes('data-muse-guide-notice="warn"'), 'new account added without updating target must warn, not claim success');
    assert(warnHtml.includes('尚未更新') && warnHtml.includes('1.0.4'), 'warn explains old extension limitation');

    // 轮询第 3 轮：目标号自身状态和有效期更新 -> 显示 ok 核对提示
    await h.fireNextTimer();
    const okHtml = h.elements.get('museGuideBox').innerHTML;
    assert(okHtml.includes('data-muse-guide-notice="ok"') && okHtml.includes('已更新'), 'actual target update reflects ok notice');
  });

  // 4. 主动操作（单号检测、立即保活、全部保活、重命名、启停、二次确认删除）与桌面系统浏览器打开扩展/高级后台
  await test('muse_active_actions_confirm_delete_and_desktop_open', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    const sent = [];
    let accs = [{ id: 'acc-act-001', label: '初始标签', enabled: true, state: 'ok', usable: true, video_usable: true, expires_at: now + 864000 }];
    h.setFetch(async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : {};
      sent.push({ url, body });
      if (url === '/api/muse-accounts/rename') {
        accs[0] = Object.assign({}, accs[0], { label: body.label });
      } else if (url === '/api/muse-accounts/enable') {
        accs[0] = Object.assign({}, accs[0], { enabled: !!body.enabled, state: body.enabled ? 'ok' : 'disabled' });
      } else if (url === '/api/muse-accounts/delete') {
        accs = accs.filter((a) => a.id !== body.id);
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true,
          accounts: accs.slice(),
          extension_url: '/admin/extension',
          admin_url: 'http://127.0.0.1:18610/',
          checked_at: now,
        }),
      };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();

    // 下载扩展与高级后台均走 openUrl（系统浏览器打开），且相对路径正确解析为完整 http URL
    await h.api.openMuseExtensionDownload();
    await h.api.openMuseAdminPage();
    assert(h.openedUrls[0] === 'http://127.0.0.1:18610/admin/extension', 'extension download opens resolved absolute URL via system browser');
    assert(h.openedUrls[1] === 'http://127.0.0.1:18610/', 'advanced admin opens via system browser');

    // 单号检测、立即保活、全部保活
    await h.api.testMuseAccount('acc-act-001');
    await h.api.keepaliveMuseAccount('acc-act-001');
    await h.api.keepaliveAllMuseAccounts();
    assert(sent.some((s) => s.url === '/api/muse-accounts/test' && s.body.id === 'acc-act-001'), 'test action sends id');
    assert(sent.some((s) => s.url === '/api/muse-accounts/keepalive' && s.body.id === 'acc-act-001'), 'keepalive action sends id');
    assert(sent.some((s) => s.url === '/api/muse-accounts/keepalive-all'), 'keepalive-all called on explicit click');

    // 重命名
    h.api.startMuseRename('acc-act-001');
    await h.api.saveMuseRename('acc-act-001', '改名后标签');
    assert(sent.some((s) => s.url === '/api/muse-accounts/rename' && s.body.id === 'acc-act-001' && s.body.label === '改名后标签'), 'rename sends id + label');
    assert(h.elements.get('museAccountList').innerHTML.includes('改名后标签'), 'renamed label rendered');

    // 启停
    await h.api.toggleMuseAccount('acc-act-001', false);
    assert(sent.some((s) => s.url === '/api/muse-accounts/enable' && s.body.id === 'acc-act-001' && s.body.enabled === false), 'enable sends id + enabled=false');

    // 二次确认删除：打开确认框不发请求，焦点默认在取消；取消不删；确认才删
    h.api.requestDeleteMuseAccount('acc-act-001', '改名后标签');
    assert(h.api.getState().museDeleteConfirmOpen === true, 'delete confirm dialog opens');
    assert(h.doc.activeElement && h.doc.activeElement.id === 'pgBtnCancelMuseDelete', 'default focus is on cancel button');
    assert(!sent.some((s) => s.url === '/api/muse-accounts/delete'), 'opening confirm must NOT call delete');
    h.api.closeMuseDeleteConfirm();
    assert(!sent.some((s) => s.url === '/api/muse-accounts/delete'), 'canceling confirm must NOT call delete');

    h.api.requestDeleteMuseAccount('acc-act-001', '改名后标签');
    await h.api.confirmMuseDelete();
    assert(sent.some((s) => s.url === '/api/muse-accounts/delete' && s.body.id === 'acc-act-001'), 'confirming delete calls delete API');
    assert(h.api.getState().museDeleteConfirmOpen === false, 'confirm dialog closes after delete');
    assert(h.api.getState().museAccounts.length === 0, 'account removed after delete');
  });

  // 5. 离线与鉴权错误态处理及轮询恢复联动首页
  await test('muse_offline_and_auth_error_recovery', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    let step = 0;
    h.setFetch(async () => {
      step += 1;
      if (step === 1) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: 'Muse2API 服务未运行（离线）' }) };
      }
      if (step === 2) {
        return { ok: false, status: 401, json: async () => ({ ok: false, error: '管理保护校验失败' }) };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          ok: true, checked_at: now,
          accounts: [{ id: 'acc-recovered', label: '恢复号', enabled: true, state: 'ok', usable: true, video_usable: true }],
        }),
      };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();
    assert(h.elements.get('museErrorBox').hidden === false, 'offline error box visible');
    assert(h.api.getState().museErrorKind === 'offline', 'error kind classified as offline');
    assert(h.elements.get('museErrorText').textContent.includes('离线'), 'desensitized offline text shown');

    // 401 管理保护错误
    await h.fireNextTimer();
    assert(h.api.getState().museErrorKind === 'auth', '401 classified as auth protection error');
    assert(h.elements.get('museErrorBox').hidden === false, 'auth error box visible');

    // 轮询恢复在线 -> 清空错误条并联动刷新首页
    const beforeSync = h.pollCalls.length;
    await h.fireNextTimer();
    assert(h.elements.get('museErrorBox').hidden === true, 'error box hides after recovery');
    assert(h.elements.get('museAccountList').innerHTML.includes('恢复号'), 'recovered account rendered');
    assert(h.pollCalls.length === beforeSync + 1, 'recovery from offline error triggers home pollStatus sync');
  });

  // 6. 首页异常直达与新手引导直达指定 Muse 页签
  await test('home_issue_and_onboarding_open_muse_tab_directly', async () => {
    const h = createHomeHarness();
    h.sandbox.applyState({
      seq: 1,
      running_count: 1,
      total_count: 1,
      timestamp: '10:40:00',
      services: [
        { id: 'muse2api', name: 'Muse2API', port: 18610, running: true, autostart: true, admin_url: 'http://127.0.0.1:18610/', account: { state: 'err', summary: '0/1 就绪 · 登录已过期' } },
      ],
      colab: { installed: false, authenticated: false, summary: '未安装' },
    }, true);

    assert(h.elements.get('issuesList').innerHTML.includes('处理账号'), 'muse credential issue uses 处理账号 action');
    h.sandbox.handleHomeIssueAction('cred:muse2api');
    await flushMicrotasks();
    assert(h.elements.get('accountSyncModal').classList.contains('show'), 'modal opened from home muse issue');
    assert(h.sandbox.PrismGateAccess.getState().accountHostTab === 'muse', 'home muse issue switches directly to muse tab');
    assert(h.elements.get('museAccountPanel').hidden === false, 'muse panel visible');
    assert(h.elements.get('googleAccountPanel').hidden === true, 'google panel hidden');
    assert(h.fetchCalls.some((c) => c.url === '/api/muse-accounts/list'), 'muse list fetched on direct open');

    h.sandbox.closeModal('accountSyncModal', { force: true });
    assert(h.sandbox.PrismGateAccess.getState().musePollingActive === false, 'polling stopped after closing modal');

    // 新手引导「管理 Muse」打开指定 muse 页签
    h.sandbox.openAccountSyncModal({ tab: 'muse' });
    await flushMicrotasks();
    assert(h.sandbox.PrismGateAccess.getState().accountHostTab === 'muse', 'onboarding openAccountSyncModal({tab:muse}) opens muse tab');
    assert(h.elements.get('museAccountPanel').hidden === false, 'muse panel shown from onboarding entry');
  });

  // 7. keepalive-all 五计数汇总 + partial + 缺汇总绝不声称全成功
  await test('muse_keepalive_all_summary_and_partial_presentation', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    const scenarios = [
      {
        name: 'partial_mixed',
        payload: { ok: true, partial: true, summary: { succeeded: 2, failed: 1, busy: 1, skipped: 1, unknown: 1 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'ok', usable: true }] },
        expectTone: 'warn',
        expectToastOk: false,
        mustInclude: ['部分失败', '成功 2', '失败 1', '未确认 1', '忙碌 1', '跳过 1'],
      },
      {
        name: 'all_failed',
        payload: { ok: true, partial: true, summary: { succeeded: 0, failed: 2, busy: 0, skipped: 0, unknown: 0 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'err', usable: false }] },
        expectTone: 'err',
        expectToastOk: false,
        mustInclude: ['全部保活失败', '失败 2'],
      },
      {
        name: 'all_unknown',
        payload: { ok: true, partial: true, summary: { succeeded: 0, failed: 0, busy: 0, skipped: 0, unknown: 2 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'unknown' }] },
        expectTone: 'err',
        expectToastOk: false,
        mustInclude: ['全部保活未确认', '未确认 2'],
      },
      {
        name: 'busy_only',
        payload: { ok: true, partial: false, summary: { succeeded: 0, failed: 0, busy: 2, skipped: 0, unknown: 0 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'ok', usable: true }] },
        expectTone: 'warn',
        expectToastOk: false,
        mustInclude: ['忙碌', '忙碌 2'],
      },
      {
        name: 'skipped_only',
        payload: { ok: true, partial: false, summary: { succeeded: 0, failed: 0, busy: 0, skipped: 3, unknown: 0 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'ok', usable: true }] },
        expectTone: 'muted',
        expectToastOk: true,
        mustInclude: ['跳过', '跳过 3'],
        mustNotInclude: ['全部保活成功'],
      },
      {
        name: 'missing_summary',
        payload: { ok: true, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'ok', usable: true }] },
        expectTone: 'muted',
        expectToastOk: true,
        mustInclude: ['未提供汇总计数'],
        mustNotInclude: ['全部保活成功', '全部成功'],
      },
      {
        name: 'missing_summary_partial',
        payload: { ok: true, partial: true, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'warn', usable: true }] },
        expectTone: 'warn',
        expectToastOk: false,
        mustInclude: ['部分失败或未确认'],
        mustNotInclude: ['全部保活成功'],
      },
      {
        name: 'all_succeeded',
        payload: { ok: true, partial: false, summary: { succeeded: 3, failed: 0, busy: 0, skipped: 0, unknown: 0 }, accounts: [{ id: 'a1', label: 'A1', enabled: true, state: 'ok', usable: true }] },
        expectTone: 'ok',
        expectToastOk: true,
        mustInclude: ['全部保活成功', '3'],
      },
    ];

    for (const sc of scenarios) {
      h.toasts.length = 0;
      h.setFetch(async () => ({
        ok: true, status: 200,
        json: async () => Object.assign({ checked_at: now }, sc.payload),
      }));
      await h.api.keepaliveAllMuseAccounts();
      const lastToast = h.toasts[h.toasts.length - 1];
      assert(lastToast && lastToast.ok === sc.expectToastOk, `${sc.name}: toastOk mismatch`);
      const sumBox = h.elements.get('museKeepaliveSummaryBox');
      assert(sumBox.hidden === false, `${sc.name}: summary box should be visible`);
      assert(sumBox.getAttribute('data-muse-keepalive-summary-tone') === sc.expectTone, `${sc.name}: summary tone mismatch`);
      const text = h.elements.get('museKeepaliveSummaryText').textContent;
      sc.mustInclude.forEach((kw) => assert(text.includes(kw), `${sc.name}: expected "${kw}" in "${text}"`));
      (sc.mustNotInclude || []).forEach((kw) => assert(!text.includes(kw), `${sc.name}: must NOT include "${kw}" in "${text}"`));
    }
  });

  // 8. busy 中文化 + 严格本机回环与路径校验（拒绝外链/错端口/错路径/查询串/凭据）
  await test('muse_busy_chinese_and_trusted_loopback_urls', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    // 直接校验 sanitizeMuseTrustedUrl
    assert(h.api.sanitizeMuseTrustedUrl('http://127.0.0.1:18610/admin/extension', 'extension') === 'http://127.0.0.1:18610/admin/extension', 'valid extension URL');
    assert(h.api.sanitizeMuseTrustedUrl('/admin/extension', 'extension') === 'http://127.0.0.1:18610/admin/extension', 'valid relative extension URL');
    assert(h.api.sanitizeMuseTrustedUrl('http://127.0.0.1:18610/', 'admin') === 'http://127.0.0.1:18610/', 'valid admin URL');
    assert(h.api.sanitizeMuseTrustedUrl('/', 'admin') === 'http://127.0.0.1:18610/', 'valid relative admin URL');

    const badExtUrls = [
      'https://evil.example/admin/extension',
      'http://192.168.1.5:18610/admin/extension',
      '//evil.example/admin/extension',
      'http://127.0.0.1:9999/admin/extension',
      'http://127.0.0.1:18610/evil',
      'http://127.0.0.1:18610/admin/extension/extra',
      'http://127.0.0.1:18610/admin/extension?next=evil',
      'http://user:pass@127.0.0.1:18610/admin/extension',
      'https://127.0.0.1:18610/admin/extension',
      'javascript:alert(1)',
    ];
    badExtUrls.forEach((u) => {
      assert(h.api.sanitizeMuseTrustedUrl(u, 'extension') === '', `must reject untrusted extension URL: ${u}`);
    });
    const badAdminUrls = [
      'https://evil.example/',
      'http://localhost:18610/',
      'http://127.0.0.1:19999/',
      'http://127.0.0.1:18610/admin/extension',
      'http://127.0.0.1:18610/?redirect=evil',
      'file:///C:/Windows/win.ini',
    ];
    badAdminUrls.forEach((u) => {
      assert(h.api.sanitizeMuseTrustedUrl(u, 'admin') === '', `must reject untrusted admin URL: ${u}`);
    });

    // 后端返回非法外链 + busy 状态 -> 必须拦截打开且中文渲染忙碌
    h.setFetch(async () => ({
      ok: true, status: 200,
      json: async () => ({
        ok: true, checked_at: now,
        extension_url: 'https://evil.example/ext.zip',
        admin_url: 'http://127.0.0.1:9999/',
        accounts: [
          { id: 'acc-busy', label: '忙碌号', enabled: true, state: 'ok', usable: true, video_usable: true, last_keepalive_at: now - 60, last_keepalive_status: 'busy' },
        ],
      }),
    }));
    await h.api.refreshMusePanel({ source: 'manual' });
    const html = h.elements.get('museAccountList').innerHTML;
    assert(html.includes('最近状态：忙碌中'), 'busy status must be rendered in Chinese');
    assert(!html.includes('最近状态：busy'), 'raw English busy must not render');

    const extOk = await h.api.openMuseExtensionDownload();
    const admOk = await h.api.openMuseAdminPage();
    assert(extOk === false && admOk === false, 'untrusted URLs must be blocked');
    assert(h.openedUrls.length === 0, 'openUrl must NOT be called for untrusted URLs');
  });

  // 9. 失败操作立即只读刷新 list 和首页、保留原错误、勿重试写入或无限循环，且单号 502 不报服务离线
  await test('muse_failed_action_readonly_refresh_preserves_error_and_no_502_offline', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    const calls = [];
    let listShouldFail = false;
    h.setFetch(async (url) => {
      calls.push(url);
      if (url === '/api/muse-accounts/test') {
        return { ok: false, status: 502, json: async () => ({ ok: false, error: '账号会话测试未确认，请稍后重试' }) };
      }
      if (url === '/api/muse-accounts/rename') {
        return { ok: false, status: 400, json: async () => ({ ok: false, error: '标签非法（模拟）' }) };
      }
      if (url === '/api/muse-accounts/delete') {
        return { ok: false, status: 404, json: async () => ({ ok: false, error: '账号已不存在（模拟）' }) };
      }
      if (url === '/api/muse-accounts/list') {
        if (listShouldFail) {
          return { ok: false, status: 503, json: async () => ({ ok: false, error: '列表刷新失败' }) };
        }
        return {
          ok: true, status: 200,
          json: async () => ({
            ok: true, checked_at: now,
            accounts: [{ id: 'acc-502', label: '真实最新态', enabled: true, state: 'err', usable: false, reason: '会话失效' }],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    // 1) 单号 test 返回 502 暂未确认 -> 立即只读 list + 首页 pollStatus，不重试 test，不报服务离线，保留原错且更新卡片
    const beforeHome = h.pollCalls.length;
    await h.api.testMuseAccount('acc-502');
    assert(calls.filter((u) => u === '/api/muse-accounts/test').length === 1, 'must NOT retry failed write test');
    assert(calls.filter((u) => u === '/api/muse-accounts/list').length === 1, 'must run single read-only list refresh after failure');
    assert(h.pollCalls.length === beforeHome + 1, 'must sync home after failed action');
    assert(h.elements.get('museErrorBox').hidden === false, 'error box must remain visible');
    assert(h.elements.get('museErrorText').textContent.includes('账号会话测试未确认'), 'original error must be preserved after list refresh');
    assert(!h.elements.get('museErrorTitle').textContent.includes('离线'), 'single-account 502 must NOT claim service offline');
    assert(h.api.getState().museErrorKind === 'error', 'single-account 502 errorKind must be error, not offline');
    assert(h.elements.get('museAccountList').innerHTML.includes('真实最新态'), 'list refresh updated card state');

    // 2) rename 失败且随后的只读 list 也 503 -> 仍保留原 rename 错误，绝不无限循环
    calls.length = 0;
    listShouldFail = true;
    await h.api.saveMuseRename('acc-502', '坏名');
    assert(calls.length === 2 && calls[0] === '/api/muse-accounts/rename' && calls[1] === '/api/muse-accounts/list', 'exactly 1 rename + 1 readonly list, no loop');
    assert(h.elements.get('museErrorText').textContent.includes('标签非法（模拟）'), 'original rename error preserved even when list fails');

    // 3) delete 失败 -> 关闭确认框，保留原错误，立即单次只读刷新 list 与首页
    calls.length = 0;
    listShouldFail = false;
    h.api.requestDeleteMuseAccount('acc-502', '真实最新态');
    await h.api.confirmMuseDelete();
    assert(calls.length === 2 && calls[0] === '/api/muse-accounts/delete' && calls[1] === '/api/muse-accounts/list', 'exactly 1 delete + 1 readonly list');
    assert(h.api.getState().museDeleteConfirmOpen === false, 'delete overlay closed on failure so preserved error is visible');
    assert(h.elements.get('museErrorText').textContent.includes('账号已不存在（模拟）'), 'original delete error preserved');
  });

  // 10. 仅视频冷却首页不标凭据异常 + 新手引导认可可用账号 + 混合真实失效仍保留凭据告警
  await test('muse_home_video_cooldown_only_vs_mixed_and_onboarding', async () => {
    const h = createHomeHarness();

    // 仅视频冷却（对话/生图可用）
    h.sandbox.applyState({
      seq: 2,
      running_count: 1,
      total_count: 1,
      timestamp: '11:05:00',
      services: [
        {
          id: 'muse2api',
          name: 'Muse2API',
          port: 18610,
          running: true,
          autostart: true,
          admin_url: 'http://127.0.0.1:18610/',
          account: {
            state: 'warn',
            summary: '1/1 就绪 · 含临期/冷却告警',
            detail: '冷却号 | 告警: 冷却号',
            total: 1,
            active: 1,
            video_active: 0,
            bad_accounts: [],
            per_account: {
              cool1: { id: 'cool1', label: '冷却号', state: 'warn', healthy: true, usable: true, video_usable: false, reason: 'video_cooldown' },
            },
          },
        },
      ],
      colab: { installed: false, authenticated: false, summary: '未安装' },
    }, true);

    const issuesCoolHtml = h.elements.get('issuesList').innerHTML;
    assert(!issuesCoolHtml.includes('凭据异常'), 'video-cooldown-only must NOT show 凭据异常 on home');
    assert(issuesCoolHtml.includes('Muse2API 视频通道冷却中'), 'video-cooldown-only must show accurate video cooldown prompt');
    assert(h.elements.get('tbody').innerHTML.includes('仅视频冷却'), 'home table cell clarifies video cooldown only');

    // 新手引导认可 Muse 可用账号为已完成
    const obSteps = h.sandbox.PrismGateAccess.computeOnboardingSteps({
      services: [
        {
          id: 'muse2api',
          account: {
            state: 'warn',
            total: 1,
            active: 1,
            video_active: 0,
            bad_accounts: [],
            per_account: {
              cool1: { id: 'cool1', label: '冷却号', state: 'warn', healthy: true, usable: true, video_usable: false, reason: 'video_cooldown' },
            },
          },
        },
      ],
    }, null, { proxy: false, muse: false }, null);
    const museStep = obSteps.steps.find((s) => s.key === 'muse');
    assert(museStep && museStep.status === 'done', 'onboarding must mark Muse step done when usable account is only video cooling');

    // 混合：1 号仅视频冷却 + 1 号真实过期失效 -> 必须保留「凭据异常」告警！
    h.sandbox.applyState({
      seq: 3,
      running_count: 1,
      total_count: 1,
      timestamp: '11:06:00',
      services: [
        {
          id: 'muse2api',
          name: 'Muse2API',
          port: 18610,
          running: true,
          autostart: true,
          admin_url: 'http://127.0.0.1:18610/',
          account: {
            state: 'warn',
            summary: '1/2 就绪 · 含过期/失效账号',
            detail: '冷却号 | 异常/过期: 过期号',
            total: 2,
            active: 1,
            video_active: 0,
            bad_accounts: ['过期号'],
            per_account: {
              cool1: { id: 'cool1', label: '冷却号', state: 'warn', healthy: true, usable: true, video_usable: false, reason: 'video_cooldown' },
              bad2: { id: 'bad2', label: '过期号', state: 'err', healthy: false, usable: false, video_usable: false, reason: 'expired' },
            },
          },
        },
      ],
      colab: { installed: false, authenticated: false, summary: '未安装' },
    }, true);

    const issuesMixedHtml = h.elements.get('issuesList').innerHTML;
    assert(issuesMixedHtml.includes('Muse2API 凭据异常'), 'mixed video cooldown + real expiry MUST retain 凭据异常 alert');
  });

  // 11. 首帧状态交接四时序 + 端口更新 + 恶意地址拒绝 + 防重复订阅
  await test('muse_initial_status_handoff_port_updates_and_no_dup_subscribe', async () => {
    const now = Math.floor(Date.now() / 1000);
    const makeStatus = (port, seq = 1) => ({
      seq,
      running_count: 1,
      total_count: 1,
      services: [
        {
          id: 'muse2api',
          name: 'Muse2API',
          running: true,
          port,
          admin_url: `http://127.0.0.1:${port}/`,
          account: { state: 'ok', summary: '1/1 就绪', total: 1, active: 1, video_active: 1 },
        },
      ],
      colab: { installed: false, authenticated: false, summary: '未安装' },
    });

    function createTimingHarness({ readyState = 'loading', autoLoadAccess = true } = {}) {
      const elements = new Map();
      const docListeners = {};
      const doc = {
        readyState,
        visibilityState: 'visible',
        activeElement: null,
        getElementById(id) { return elements.get(id) || null; },
        createElement(tag) { return new FakeElement('', tag, doc); },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        addEventListener(type, fn) {
          docListeners[type] = docListeners[type] || [];
          docListeners[type].push(fn);
        },
      };
      function reg(id, tag = 'div') {
        const el = new FakeElement(id, tag, doc);
        elements.set(id, el);
        return el;
      }
      doc.body = reg('body', 'body');
      doc.documentElement = reg('html', 'html');
      [
        'statPill', 'btnBatchToggle', 'swAllAutostart', 'swMgrAutostart', 'swWatchdog',
        'btnTrimLogs', 'kpiMem', 'onboardingBanner', 'kpiCredits', 'kpiColabCu',
        'kpiWatchdog', 'kpiModels', 'kpiAliases', 'lastRefreshTime', 'tbody',
        'btnIssuesPill', 'btnIssuesPillText', 'issuesDropdown', 'issuesList',
        'connectionBanner', 'connectionBannerText', 'logDrawer', 'embeddedLogContent',
        'accountSyncModal', 'accountSyncList', 'btnSyncAllAccounts',
        'accountHostTabs', 'accountTabGoogle', 'accountTabGrok', 'accountTabMuse',
        'googleAccountPanel', 'grokAccountPanel', 'museAccountPanel',
        'museToolbar', 'museSessionSummary', 'btnMuseReload', 'btnMuseKeepaliveAll',
        'btnMuseDownloadExt', 'btnMuseOpenAdmin', 'museErrorBox', 'museErrorTitle', 'museErrorText',
        'museKeepaliveSummaryBox', 'museKeepaliveSummaryTitle', 'museKeepaliveSummaryText', 'btnMuseDismissSummary',
        'museAddBox', 'museAddTitle', 'museAddSub', 'btnMuseGuideAdd', 'btnMuseGuideClose',
        'museGuideBox', 'museLoadingBox', 'museAccountList', 'toast',
      ].forEach((id) => reg(id));
      elements.get('btnIssuesPill').hidden = true;
      elements.get('issuesDropdown').hidden = true;
      elements.get('museAccountPanel').hidden = true;
      elements.get('museKeepaliveSummaryBox').hidden = true;

      const openedUrls = [];
      let fetchImpl = (url) => {
        if (url === '/api/status' || url === '/api/preflight') {
          return new Promise(() => {});
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => (url === '/api/muse-accounts/list'
            ? { ok: true, accounts: [], checked_at: now }
            : { ok: true, services: [] }),
        });
      };

      const sandbox = {
        console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL,
        encodeURIComponent,
        queueMicrotask: (fn) => fn(),
        setTimeout: () => 1,
        clearTimeout: () => {},
        setInterval: () => 1,
        clearInterval: () => {},
        document: doc,
        localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
        fetch: (url, opts) => {
          if (url === '/api/open') {
            try {
              const payload = JSON.parse((opts && opts.body) || '{}');
              if (payload.target) openedUrls.push(payload.target);
            } catch (_) {}
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
          }
          return fetchImpl(url, opts);
        },
        confirm: () => true,
        addEventListener() {},
      };
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      vm.runInContext(appCode, sandbox, { filename: 'app.js' });
      const loadAccess = () => vm.runInContext(accessCode, sandbox, { filename: 'access.js' });
      const fireDomContentLoaded = () => {
        doc.readyState = 'complete';
        const fns = docListeners.DOMContentLoaded || [];
        fns.splice(0).forEach((fn) => fn());
      };
      if (autoLoadAccess) loadAccess();
      return {
        sandbox,
        doc,
        openedUrls,
        setFetch(fn) { fetchImpl = fn; },
        loadAccess,
        fireDomContentLoaded,
      };
    }

    // 场景 A：脚本加载前状态已到（app.js 先完成非默认端口 applyState，后加载 access.js，且尚未触发 DOMContentLoaded）
    {
      const th = createTimingHarness({ readyState: 'loading', autoLoadAccess: false });
      const port = 52341;
      th.sandbox.applyState(makeStatus(port, 1), true);
      th.loadAccess();
      // 即使尚未触发 DOMContentLoaded，也必须已接住状态
      assert(
        th.sandbox.PrismGateAccess.sanitizeMuseTrustedUrl(`http://127.0.0.1:${port}/admin/extension`, 'extension')
          === `http://127.0.0.1:${port}/admin/extension`,
        'status arrived before access.js load must be handed off before DOMContentLoaded',
      );
      assert(
        th.sandbox.PrismGateAccess.sanitizeMuseTrustedUrl('http://127.0.0.1:18610/admin/extension', 'extension') === '',
        'default 18610 must be rejected when trusted port is 52341',
      );
      th.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: `http://127.0.0.1:${port}/admin/extension`,
          admin_url: `http://127.0.0.1:${port}/`,
          accounts: [],
        }),
      }));
      th.fireDomContentLoaded();
      await th.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === true, 'valid non-default extension URL must open');
      assert(await th.sandbox.PrismGateAccess.openMuseAdminPage() === true, 'valid non-default admin URL must open');
      assert(th.openedUrls[0] === `http://127.0.0.1:${port}/admin/extension`, 'must open trusted non-default extension URL');
      assert(th.openedUrls[1] === `http://127.0.0.1:${port}/`, 'must open trusted non-default admin URL');
    }

    // 场景 B：脚本加载后、DOMContentLoaded 前状态到达，且不发生重复订阅/重复调用
    {
      const th = createTimingHarness({ readyState: 'loading', autoLoadAccess: true });
      const origNotify = th.sandbox.PrismGateAccess.onStatusUpdate;
      let notifyCount = 0;
      th.sandbox.PrismGateAccess.onStatusUpdate = (d) => {
        notifyCount += 1;
        return origNotify(d);
      };
      const port = 52442;
      th.sandbox.applyState(makeStatus(port, 1), true);
      assert(notifyCount === 1, `onStatusUpdate before DOMContentLoaded must fire once, got ${notifyCount}`);
      assert(th.sandbox.applyState.__pgWrapped !== true, 'applyState must NOT be double-wrapped when __pgNotifiesAccess is set');
      th.fireDomContentLoaded();
      th.sandbox.applyState(makeStatus(port, 2), true);
      assert(notifyCount === 2, `onStatusUpdate after DOMContentLoaded must fire once per applyState, got ${notifyCount}`);
      assert(
        th.sandbox.PrismGateAccess.sanitizeMuseTrustedUrl(`http://127.0.0.1:${port}/admin/extension`, 'extension')
          === `http://127.0.0.1:${port}/admin/extension`,
        'status arrived between script load and DOMContentLoaded must be kept',
      );
    }

    // 场景 C：无状态 -> 列表先返回非默认端口 URL 时必须拦截（绝不信任列表端口）；可信状态后到时按可信端口复核
    {
      const th = createTimingHarness({ readyState: 'complete', autoLoadAccess: true });
      const listPort = 52553;
      th.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: `http://127.0.0.1:${listPort}/admin/extension`,
          admin_url: `http://127.0.0.1:${listPort}/`,
          accounts: [],
        }),
      }));
      await th.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      // 无状态阶段必须拒绝列表返回的非默认端口
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === false, 'must NOT trust list extension port without trusted status');
      assert(await th.sandbox.PrismGateAccess.openMuseAdminPage() === false, 'must NOT trust list admin port without trusted status');
      assert(th.openedUrls.length === 0, 'no URL may open before trusted status confirms port');

      // 可信状态后到且端口匹配 -> 复核通过
      th.sandbox.applyState(makeStatus(listPort, 1), true);
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === true, 'after matching trusted status arrives, extension URL must open');
      assert(await th.sandbox.PrismGateAccess.openMuseAdminPage() === true, 'after matching trusted status arrives, admin URL must open');
      assert(th.openedUrls.length === 2, 'matching trusted URLs should open once each');

      // 另一组：无状态时列表返回 52554，可信状态后到却是 52555 -> 必须继续拦截
      const thMismatch = createTimingHarness({ readyState: 'complete', autoLoadAccess: true });
      thMismatch.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: 'http://127.0.0.1:52554/admin/extension',
          admin_url: 'http://127.0.0.1:52554/',
          accounts: [],
        }),
      }));
      await thMismatch.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      thMismatch.sandbox.applyState(makeStatus(52555, 1), true);
      assert(await thMismatch.sandbox.PrismGateAccess.openMuseExtensionDownload() === false, 'mismatched list port must remain blocked after trusted status');
      assert(await thMismatch.sandbox.PrismGateAccess.openMuseAdminPage() === false, 'mismatched list admin port must remain blocked after trusted status');
      assert(thMismatch.openedUrls.length === 0, 'no URL may open on port mismatch');

      // 无状态时列表返回恰好是默认 18610，但可信状态后到却是非默认 52556 -> 必须立即拦截
      const thDefaultStale = createTimingHarness({ readyState: 'complete', autoLoadAccess: true });
      thDefaultStale.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: 'http://127.0.0.1:18610/admin/extension',
          admin_url: 'http://127.0.0.1:18610/',
          accounts: [],
        }),
      }));
      await thDefaultStale.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      thDefaultStale.sandbox.applyState(makeStatus(52556, 1), true);
      assert(await thDefaultStale.sandbox.PrismGateAccess.openMuseExtensionDownload() === false, 'default 18610 from list must be blocked once trusted status says 52556');
      assert(await thDefaultStale.sandbox.PrismGateAccess.openMuseAdminPage() === false, 'default 18610 admin from list must be blocked once trusted status says 52556');
      assert(thDefaultStale.openedUrls.length === 0, 'no stale default port may open');
    }

    // 场景 D：后续端口更新（P1 -> P2）跟随新可信端口，恶意地址绝不因端口更新而放行
    {
      const th = createTimingHarness({ readyState: 'complete', autoLoadAccess: true });
      th.sandbox.applyState(makeStatus(52601, 1), true);
      th.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: 'http://127.0.0.1:52601/admin/extension',
          admin_url: 'http://127.0.0.1:52601/',
          accounts: [],
        }),
      }));
      await th.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === true, 'P1 valid extension URL must open');
      // 端口更新至 P2
      th.sandbox.applyState(makeStatus(52602, 2), true);
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === true, 'after port update P1->P2, extension URL must follow P2');
      assert(await th.sandbox.PrismGateAccess.openMuseAdminPage() === true, 'after port update P1->P2, admin URL must follow P2');
      assert(th.openedUrls[1] === 'http://127.0.0.1:52602/admin/extension', `expected P2 extension URL, got ${th.openedUrls[1]}`);
      assert(th.openedUrls[2] === 'http://127.0.0.1:52602/', `expected P2 admin URL, got ${th.openedUrls[2]}`);

      // 若 list 返回恶意地址，即便端口后续再次更新，仍必须拒绝
      th.setFetch(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          checked_at: now,
          extension_url: 'https://evil.example/admin/extension',
          admin_url: '//evil.example/',
          accounts: [],
        }),
      }));
      await th.sandbox.PrismGateAccess.refreshMusePanel({ source: 'manual' });
      th.sandbox.applyState(makeStatus(52603, 3), true);
      assert(await th.sandbox.PrismGateAccess.openMuseExtensionDownload() === false, 'malicious extension URL must stay blocked after port update');
      assert(await th.sandbox.PrismGateAccess.openMuseAdminPage() === false, 'malicious admin URL must stay blocked after port update');
      assert(th.openedUrls.length === 3, 'malicious URLs must never trigger openUrl');
    }
  });

  // 12. 防误判（点击/刷新/仅时间变化不视为授权成功）、动作区分（不承诺检测不续期/不暗示自动重登）、上次动作与当前状态分离、网络错误区分
  await test('muse_anti_false_success_action_distinction_and_network_error', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    let listAccounts = [
      {
        id: 'acc_keep_11223344',
        label: '已失效主号',
        enabled: true,
        state: 'err',
        usable: false,
        video_usable: false,
        expires_at: now - 3600,
        last_keepalive_at: now - 7200,
        last_keepalive_action_at: now - 120,
        last_keepalive_status: 'err',
        keepalive_kind: 'reauth',
        needs_reauth: true,
        transient_failure: false,
        reason: 'cookie_expired',
      },
      {
        id: 'acc_ok_55667788',
        label: '已正常备号',
        enabled: true,
        state: 'ok',
        usable: true,
        video_usable: true,
        expires_at: now + 864000,
        last_keepalive_at: now - 600,
        last_keepalive_action_at: now - 600,
        last_keepalive_status: 'ok',
        keepalive_kind: 'success',
        needs_reauth: false,
        transient_failure: false,
        reason: '',
      },
    ];
    let checkedAt = now;
    let nextListMode = 'ok';

    h.setFetch(async (url) => {
      if (url === '/api/muse-accounts/list') {
        if (nextListMode === '504') {
          nextListMode = 'ok';
          return { ok: false, status: 504, json: async () => ({ ok: false, error: '请求 Muse2API 超时，请稍后重试' }) };
        }
        if (nextListMode === 'throw') {
          nextListMode = 'ok';
          throw new Error('Failed to fetch');
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            checked_at: checkedAt,
            accounts: listAccounts.map((a) => Object.assign({}, a)),
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, checked_at: checkedAt, accounts: listAccounts }) };
    });

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();

    // 卡片动作与状态分层核验：不承诺检测不续期、区分上次动作与当前状态、不暗示自动重登
    const listHtml = h.elements.get('museAccountList').innerHTML;
    const errCard = extractMuseCard(listHtml, 'acc_keep_11223344');
    assert(errCard.includes('检测可用性') && errCard.includes('不承诺不续期') && !errCard.includes('不会续期'), 'test button must not promise no renewal');
    assert(errCard.includes('尝试续期') && errCard.includes('不会自动重登'), 'keepalive button must clarify no auto re-login');
    assert(errCard.includes('当前状态') && errCard.includes('上次动作（保活）'), 'card must distinguish current state and last action');
    assert(errCard.includes('最近动作') && errCard.includes('明确失效（需重新授权）'), 'reauth card must distinguish last action time and reauth kind');

    // 工具栏按钮区分刷新列表与全部尝试续期
    assert(h.elements.get('btnMuseReload').textContent === '刷新列表', 'reload button text should be 刷新列表');
    assert(h.elements.get('btnMuseKeepaliveAll').textContent === '全部尝试续期', 'keepalive-all button text should be 全部尝试续期');

    // 更新引导：点击刷新列表且仅 checked_at 推进 -> 仍为 waiting，绝不误判为 ok，且包含 1.0.5 与 1.0.4 说明
    h.api.startMuseGuideUpdate('acc_keep_11223344');
    checkedAt += 30;
    await h.api.refreshMusePanel({ source: 'manual' });
    let guideHtml = h.elements.get('museGuideBox').innerHTML;
    assert(guideHtml.includes('data-muse-guide-notice="waiting"'), 'refreshing list alone must stay waiting');
    assert(guideHtml.includes('data-pg-muse-action="test"') && guideHtml.includes('检测目标可用性'), 'update guide must offer direct target verify button');
    assert(guideHtml.includes('1.0.5') && guideHtml.includes('1.0.4 起') && guideHtml.includes('重新加载'), 'update guide must mention 1.0.5 protection, 1.0.4 compatibility, and reload');

    // 仅 expires_at / last_keepalive_at 变化，但 state 仍为 err -> 必须 warn，禁止视为授权成功
    listAccounts[0].expires_at = now + 86400 * 10;
    listAccounts[0].last_keepalive_at = now + 60;
    await h.api.refreshMusePanel({ source: 'poll', quiet: true });
    guideHtml = h.elements.get('museGuideBox').innerHTML;
    assert(guideHtml.includes('data-muse-guide-notice="warn"'), 'time-only change on unverified account must warn, not ok');
    assert(guideHtml.includes('不能仅凭时间变化视为授权成功'), 'must explicitly warn against time-only false success');

    // 原先已是 ok 的账号，仅 expires_at 变化 -> 同样 warn，引导检测核验
    h.api.startMuseGuideUpdate('acc_ok_55667788');
    listAccounts[1].expires_at = now + 86400 * 30;
    await h.api.refreshMusePanel({ source: 'poll', quiet: true });
    guideHtml = h.elements.get('museGuideBox').innerHTML;
    assert(guideHtml.includes('data-muse-guide-notice="warn"'), 'time-only change on already-ok account must warn and guide verification');

    // 新增引导：新账号出现但 state=unknown -> 必须 warn 引导检测可用性
    h.api.startMuseGuideAdd();
    listAccounts.push({
      id: 'acc_new_unverified',
      label: '未核验新号',
      enabled: true,
      state: 'unknown',
      usable: null,
      video_usable: null,
      expires_at: now + 86400 * 15,
      last_keepalive_at: null,
      last_keepalive_status: null,
      reason: '',
    });
    await h.api.refreshMusePanel({ source: 'poll', quiet: true });
    guideHtml = h.elements.get('museGuideBox').innerHTML;
    assert(guideHtml.includes('data-muse-guide-notice="warn"') && guideHtml.includes('尚未核验可用'), 'unverified newly added account must warn and guide verification');

    // 网络错误区分：504 超时与 fetch 异常 -> network（非账号失效），区别于 503 offline
    nextListMode = '504';
    await h.api.refreshMusePanel({ source: 'manual' });
    assert(h.api.getState().museErrorKind === 'network', '504 must classify as network error');
    assert(h.elements.get('museErrorTitle').textContent.includes('网络或连接错误（非账号失效）'), '504 title must clarify network error, not account failure');
    assert(h.elements.get('museErrorBox').className.includes('is-network'), 'network error box must have is-network class');

    nextListMode = 'throw';
    await h.api.refreshMusePanel({ source: 'manual' });
    assert(h.api.getState().museErrorKind === 'network', 'fetch throw must classify as network error');
    assert(h.elements.get('museErrorTitle').textContent.includes('网络或连接错误（非账号失效）'), 'fetch throw title must clarify network error');
  });

  // 13. 联调新字段：last_keepalive_action_at / keepalive_kind / needs_reauth / transient_failure / keepalive_unconfirmed，不覆盖已有异常
  await test('muse_p0_keepalive_fields_transient_vs_reauth_and_home', async () => {
    const h = createMuseAccessHarness();
    const now = Math.floor(Date.now() / 1000);
    h.elements.get('accountSyncModal').classList.add('show');

    h.setFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        checked_at: now,
        accounts: [
          {
            id: 'acc_trans_01',
            label: '临时未确认号',
            enabled: true,
            state: 'ok',
            usable: true,
            video_usable: true,
            expires_at: now + 10 * 86400,
            last_keepalive_at: now - 3600,
            last_keepalive_action_at: now - 30,
            last_keepalive_status: 'warn',
            keepalive_kind: 'transient',
            needs_reauth: false,
            transient_failure: true,
            reason: 'keepalive_unconfirmed',
          },
          {
            id: 'acc_reauth_02',
            label: '明确需重授号',
            enabled: true,
            state: 'err',
            usable: false,
            video_usable: false,
            expires_at: now + 5 * 86400,
            last_keepalive_at: now - 7200,
            last_keepalive_action_at: now - 60,
            last_keepalive_status: 'err',
            keepalive_kind: 'reauth',
            needs_reauth: true,
            transient_failure: true,
            reason: 'auth_failed',
          },
          {
            id: 'acc_disabled_03',
            label: '已停用含旧标',
            enabled: false,
            state: 'disabled',
            usable: false,
            video_usable: false,
            last_keepalive_at: now - 9000,
            last_keepalive_action_at: now - 100,
            last_keepalive_status: 'err',
            keepalive_kind: 'reauth',
            needs_reauth: true,
            transient_failure: true,
            reason: 'disabled',
          },
        ],
        product_status: [
          {
            account_key: 'acc_trans_01',
            state: 'warn',
            callable: true,
            authorized: true,
            reason: 'keepalive_unconfirmed',
            alerts: ['keepalive_unconfirmed'],
            capabilities: { image: { callable: true }, video: { callable: true, cooldown: false } },
          },
          {
            account_key: 'acc_reauth_02',
            state: 'err',
            callable: false,
            authorized: false,
            reason: 'needs_reauth',
            alerts: ['needs_reauth', 'keepalive_unconfirmed'],
            capabilities: { image: { callable: false }, video: { callable: false, cooldown: false } },
          },
          {
            account_key: 'acc_disabled_03',
            state: 'disabled',
            manually_disabled: true,
            callable: false,
            authorized: false,
            alerts: ['needs_reauth'],
          },
        ],
      }),
    }));

    h.api.setAccountHostTab('muse');
    await flushMicrotasks();

    const html = h.elements.get('museAccountList').innerHTML;

    // 1) 临时失败：显示「保活未确认」「可稍后重试」，不标为登录过期，区分上次成功保活与最近动作时间
    const transCard = extractMuseCard(html, 'acc_trans_01');
    assert(transCard.includes('data-pg-live-badge="warn"') && transCard.includes('保活未确认'), 'transient failure must show 保活未确认 warn badge');
    assert(transCard.includes('非登录过期') && transCard.includes('可稍后重试'), 'transient failure must clarify not login expired and retryable');
    assert(!transCard.includes('已过期') && !transCard.includes('需插件重导'), 'transient failure must not claim expired or re-import');
    assert(transCard.includes('上次成功保活') && transCard.includes('最近动作'), 'must show both last success and last action time');

    // 2) 明确失效 + 同时带 transient_failure/keepalive_unconfirmed：绝不覆盖已有异常，仍标 err + 需插件重导/重新授权
    const reauthCard = extractMuseCard(html, 'acc_reauth_02');
    assert(reauthCard.includes('data-pg-live-badge="err"'), 'needs_reauth must stay err and never be overwritten by transient_failure');
    assert(reauthCard.includes('需重新授权') && reauthCard.includes('btn-primary" data-pg-muse-action="guide-update"'), 'needs_reauth must highlight 更新登录');

    // 3) 停用账号：保持已停用，不提示重新授权，不期待自动保活
    const disCard = extractMuseCard(html, 'acc_disabled_03');
    assert(disCard.includes('data-pg-live-badge="disabled"') && disCard.includes('已停用'), 'disabled account stays disabled');
    assert(disCard.includes('已停用，不自动保活') && !disCard.includes('明确失效（需重新授权）'), 'disabled account must not prompt reauth');

    // 4) 首页一致性：仅 keepalive_unconfirmed -> warn「保活未确认」，不标登录过期；若含 needs_reauth -> 仍标需插件重导
    const homeH = createHomeHarness();
    const psTransientOnly = {
      state: 'warn',
      callable: true,
      authorized: true,
      callable_count: 1,
      account_count: 1,
      reason: 'keepalive_unconfirmed',
      alerts: ['keepalive_unconfirmed'],
    };
    const homeDesc = homeH.sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'warn', product_status: psTransientOnly });
    assert(homeDesc.state === 'warn' && homeDesc.text.includes('保活未确认') && !homeDesc.text.includes('需插件重导'), 'home transient only must show 保活未确认, got: ' + homeDesc.text);

    const homeIssues = homeH.sandbox.collectHomeIssues({
      services: [{ id: 'muse2api', name: 'Muse2API', running: true, account: { state: 'warn', product_status: psTransientOnly } }],
    }, null);
    assert(homeIssues.length === 1 && homeIssues[0].type === 'keepalive_unconfirmed' && homeIssues[0].title.includes('保活未确认'), 'home issue must be keepalive_unconfirmed, not credential');

    const psNeedsReauth = {
      state: 'err',
      callable: false,
      authorized: false,
      callable_count: 0,
      account_count: 1,
      reason: 'needs_reauth',
      alerts: ['needs_reauth', 'keepalive_unconfirmed'],
    };
    const homeReauthDesc = homeH.sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'err', product_status: psNeedsReauth });
    assert(homeReauthDesc.state === 'err' && homeReauthDesc.text.includes('需插件重导') && !homeReauthDesc.text.includes('保活未确认'), 'home needs_reauth must not be masked by keepalive_unconfirmed, got: ' + homeReauthDesc.text);
  });

  console.log(JSON.stringify({ ok: true, passed }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class MuseAccountsUiUnitTests(unittest.TestCase):
    def test_index_html_muse_static_contract_and_no_credential_inputs(self) -> None:
        html = (UI_DIR / "index.html").read_text(encoding="utf-8")
        for marker in (
            'id="accountTabMuse"',
            'id="museAccountPanel"',
            'id="btnMuseReload"',
            'id="btnMuseKeepaliveAll"',
            'id="btnMuseDownloadExt"',
            'id="btnMuseOpenAdmin"',
            'id="museErrorBox"',
            'id="museGuideBox"',
            'id="museAccountList"',
            '1.0.4 起',
        ):
            self.assertIn(marker, html)

        # 核验静态资源版本参数契约
        for asset in ("/style.css", "/access.css", "/app.js", "/access.js"):
            self.assertRegex(html, re.escape(asset) + r"\?v=[A-Za-z0-9_.-]+")

        # 禁止 Muse 面板包含任何凭证/密码/Cookie 输入框
        m = re.search(r'<div id="museAccountPanel"[\s\S]*?(?=<!-- 弹窗：Google Colab)', html)
        self.assertIsNotNone(m)
        muse_section = m.group(0)
        # 核验顶部帮助默认收起（无 open 属性）且不承诺检测不续期、不暗示自动重登，说明 1.0.5 与 1.0.4 差异
        self.assertRegex(muse_section, r'<details\s+class="ui-collapse">\s*<summary>Muse 多账号怎么用</summary>')
        self.assertNotIn('不会续期', muse_section)
        self.assertIn('不承诺不续期', muse_section)
        self.assertIn('不会在失效后自动重登', muse_section)
        self.assertIn('1.0.5', muse_section)
        self.assertIn('刷新列表', muse_section)
        self.assertIn('全部尝试续期', muse_section)
        self.assertNotIn('type="password"', muse_section)
        self.assertNotIn("<textarea", muse_section)
        self.assertNotIn("<input", muse_section)

    def test_muse_ui_behaviors_in_node_sandbox(self) -> None:
        with tempfile.TemporaryDirectory(prefix="pg_muse_ui_unit_") as tmp_dir:
            harness_path = Path(tmp_dir) / "muse_ui_harness.js"
            harness_path.write_text(NODE_MUSE_UI_HARNESS, encoding="utf-8")
            proc = subprocess.run(
                ["node", str(harness_path), str(UI_DIR / "access.js"), str(UI_DIR / "app.js")],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"Muse UI 单元测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "muse_per_account_rendering_and_no_fabrication",
                "muse_polling_out_of_order_stop_and_home_sync",
                "muse_add_and_update_guidance_and_old_extension_warning",
                "muse_active_actions_confirm_delete_and_desktop_open",
                "muse_offline_and_auth_error_recovery",
                "home_issue_and_onboarding_open_muse_tab_directly",
                "muse_keepalive_all_summary_and_partial_presentation",
                "muse_busy_chinese_and_trusted_loopback_urls",
                "muse_failed_action_readonly_refresh_preserves_error_and_no_502_offline",
                "muse_home_video_cooldown_only_vs_mixed_and_onboarding",
                "muse_initial_status_handoff_port_updates_and_no_dup_subscribe",
                "muse_anti_false_success_action_distinction_and_network_error",
                "muse_p0_keepalive_fields_transient_vs_reauth_and_home",
            },
        )


if __name__ == "__main__":
    unittest.main()
