# -*- coding: utf-8 -*-
"""Google 五合一账号托管 UI 回归单元测试（纯离线 Node.js VM 沙箱）。

覆盖：
1. 从 Muse / Grok 页签打开弹窗且 /api/account-sync 失败时，切回 Google 页签立即重试、不卡死在“正在加载账号列表...”且展示错误与重试按钮；
2. 列表已加载后静默轮询失败时保留既有列表并展示可重试告警条，恢复后自动清除；
3. 登录 / 全部同步 / 添加账号 / 更新选项 / 删除账号 / 局部重试在 HTTP 500 HTML、网络中断、非 JSON 响应、HTTP 500 假 ok=true 下均不抛出未捕获异常、不误报成功且可见脱敏错误；
4. 错误脱敏：绝不回显 HTML、Bearer、Cookie、api_key、token、sk-... 等敏感值；
5. 防重复写与防乱序：同账号/全局操作并发去重、跨重试/全量同步互斥、旧轮询晚到不覆盖新状态；
6. 更新同步选项失败且无权威状态时自动回滚复选框；
7. 后端 HTTP 200 + ok:false + healing:true 时按钮保持批量同步中，并由弹窗 5 秒轮询在 healing 结束后恢复；关窗重开后延迟旧 sync-all 响应不得覆盖新状态或重复提交。
"""
from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"


NODE_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const appCode = fs.readFileSync(process.argv[2], 'utf8');
const accessCode = fs.readFileSync(process.argv[3], 'utf8');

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
  constructor(id = '', tagName = 'div') {
    this.id = id;
    this.tagName = String(tagName || 'div').toUpperCase();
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
    this.innerHTML = s;
  }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList = new FakeClassList(v); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  insertBefore(child, ref) {
    child.parentNode = this;
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  focus() { this.focused = true; }
  querySelector(sel) {
    if (sel === '.host-add-head button' && this._addBtn) return this._addBtn;
    return null;
  }
  querySelectorAll() { return []; }
  contains(other) { return other === this || this.children.some((c) => c === other || (c.contains && c.contains(other))); }
  closest() { return null; }
}

function makeResp(status, body, opts = {}) {
  const isOk = status >= 200 && status < 300;
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: opts.ok !== undefined ? opts.ok : isOk,
    status,
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
  };
}

function makeSampleState(email = 'demo@example.com', overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  return Object.assign({
    chrome_available: true,
    healing: false,
    accounts: [
      {
        email,
        sync_aistudio2api: true,
        sync_gemini2api: true,
        sync_flow2api: true,
        sync_flowmusic2api: true,
        sync_vids2api: true,
        auto_heal: true,
        profile_ready: true,
        browser_open: false,
        cooldown_left_min: 0,
        heal_paused_targets: [],
        failed_targets: ['flow2api'],
        last_sync_at: now - 60,
        last_success_at: now - 120,
        last_status: 'err',
        last_message: 'flow2api failed',
        live_status: 'err',
        gateways: {
          aistudio2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok', last_success_at: now - 60, next_retry_at: 0, retry_left_sec: 0 },
          gemini2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok', last_success_at: now - 60, next_retry_at: 0, retry_left_sec: 0 },
          flow2api: { enabled: true, state: 'err', label: '过期', sync_status: 'err', sync_outcome: 'failed', sync_message: 'mock err', last_success_at: now - 300, next_retry_at: 0, retry_left_sec: 0 },
          flowmusic2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok', last_success_at: now - 60, next_retry_at: 0, retry_left_sec: 0 },
          vids2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok', last_success_at: now - 60, next_retry_at: 0, retry_left_sec: 0 },
        },
      },
    ],
  }, overrides);
}

function createHarness() {
  const elements = new Map();
  function reg(id, tag = 'div') {
    const el = new FakeElement(id, tag);
    elements.set(id, el);
    return el;
  }

  [
    'statPill', 'btnIssuesPill', 'btnIssuesPillText', 'issuesDropdown', 'issuesList',
    'tbody', 'toast', 'onboardingBanner', 'connectionBanner', 'connectionBannerText',
    'accountSyncModal', 'accountSyncTitle', 'btnSyncAllAccounts', 'accountHostTabs',
    'accountTabGoogle', 'accountTabGrok', 'accountTabMuse', 'googleAccountPanel',
    'grokAccountPanel', 'museAccountPanel', 'accountSyncList', 'asNewEmail', 'asNewProxy',
    'asNewAIStudio', 'asNewGemini', 'asNewFlow2', 'asNewFlowMusic', 'asNewVids', 'asNewAutoHeal',
    'grokLoadingBox', 'grokLoginBox', 'grokLoginHint', 'grokLoginFail', 'grokLoginFailText',
    'grokAuthedBox', 'grokAdminPassword', 'grokChannelBar', 'grokChannelLabel',
    'btnGrokEnableBuild', 'grokWebLoginBox', 'grokWebLoginStatus', 'btnGrokWebLogin',
    'grokDeviceBox', 'grokDeviceCode', 'grokDeviceLink', 'grokDeviceStatus', 'grokAccountList',
    'museToolbar', 'museSessionSummary', 'btnMuseReload', 'btnMuseKeepaliveAll',
    'museErrorBox', 'museErrorTitle', 'museErrorText', 'museKeepaliveSummaryBox',
    'museKeepaliveSummaryTitle', 'museKeepaliveSummaryText', 'museAddBox', 'museAddTitle',
    'btnMuseGuideAdd', 'btnMuseGuideClose', 'museGuideBox', 'museLoadingBox', 'museAccountList',
  ].forEach((id) => reg(id));

  const googlePanel = elements.get('googleAccountPanel');
  const addBtn = new FakeElement('', 'button');
  addBtn.textContent = '添加账号';
  googlePanel._addBtn = addBtn;
  googlePanel.appendChild(elements.get('accountSyncList'));
  ['asNewAIStudio', 'asNewGemini', 'asNewFlow2', 'asNewFlowMusic', 'asNewVids', 'asNewAutoHeal']
    .forEach((id) => { elements.get(id).checked = true; });

  const document = {
    readyState: 'complete',
    documentElement: new FakeElement('html', 'html'),
    body: new FakeElement('body', 'body'),
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) {
      const el = new FakeElement('', tag);
      const origSet = el.id;
      return new Proxy(el, {
        set(target, prop, value) {
          target[prop] = value;
          if (prop === 'id' && value) elements.set(String(value), target);
          return true;
        },
      });
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  let fetchImpl = async (url) => {
    if (url === '/api/status') return makeResp(200, { ok: true, seq: 1, running_count: 0, total_count: 0, services: [], colab: { installed: false, accounts: [] } });
    if (url === '/api/preflight') return makeResp(200, { ok: true, checks: [], summary: { pass: 0, warn: 0, error: 0 } });
    if (url === '/api/account-sync') return makeResp(200, { ok: true, state: makeSampleState() });
    if (url === '/api/muse-accounts/list') return makeResp(200, { ok: true, accounts: [], checked_at: 1 });
    if (url === '/api/grok-accounts/list') return makeResp(200, { ok: true, accounts: [], channels: ['Web'], build_enabled: false });
    return makeResp(200, { ok: true });
  };

  let nextTimerId = 1;
  const intervals = new Map();
  const toasts = [];
  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    URL,
    encodeURIComponent,
    setTimeout: () => nextTimerId++,
    clearTimeout: () => {},
    setInterval: (fn, ms) => { const id = nextTimerId++; intervals.set(id, { fn, ms }); return id; },
    clearInterval: (id) => { intervals.delete(id); },
    document,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: (url, opts) => fetchImpl(url, opts),
    confirm: () => true,
    alert: () => {},
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'ui/app.js' });
  const origToast = sandbox.toast;
  sandbox.toast = (msg, ok) => {
    toasts.push({ msg: String(msg || ''), ok: !!ok });
    return origToast(msg, ok);
  };
  vm.runInContext(accessCode, sandbox, { filename: 'ui/access.js' });

  return {
    sandbox,
    elements,
    toasts,
    intervals,
    addBtn,
    setFetch(fn) { fetchImpl = fn; },
    clearToasts() { toasts.length = 0; },
  };
}

async function run() {
  const results = [];
  async function test(name, fn) {
    await fn();
    results.push(name);
  }

  // 1. 从 Muse 页签打开时 /api/account-sync 失败，切回 Google 立即刷新并显示错误与重试按钮，不卡在“正在加载...”
  await test('muse_to_google_recovers_from_initial_load_error', async () => {
    const h = createHarness();
    let listCalls = 0;
    let shouldFail = true;
    h.setFetch(async (url) => {
      if (url === '/api/account-sync') {
        listCalls += 1;
        if (shouldFail) return makeResp(200, { ok: false, message: '上游暂不可用' });
        return makeResp(200, { ok: true, state: makeSampleState('recovered@example.com') });
      }
      if (url === '/api/muse-accounts/list') return makeResp(200, { ok: true, accounts: [], checked_at: 1 });
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'muse' });
    assert(h.toasts.length === 0, 'opening muse tab should not pop unsolicited google error toast');
    assert(!h.elements.get('accountSyncList').innerHTML.includes('正在加载账号列表...'), 'list must not stay stuck loading on error');
    assert(h.elements.get('accountSyncList').innerHTML.includes('重试加载'), 'error box must include retry button');

    // 切回 Google 页签（仍失败 -> 应立即重试并弹出错误 toast）
    const beforeCalls = listCalls;
    h.sandbox.PrismGateAccess.setAccountHostTab('google');
    await new Promise((r) => setTimeout(r, 10));
    assert(listCalls === beforeCalls + 1, 'switching back to google must trigger immediate refresh');
    assert(h.toasts.some((t) => !t.ok && t.msg.includes('上游暂不可用')), 'tab switch failure must surface error toast');

    // 恢复后点击重试加载应渲染账号卡片并清错
    shouldFail = false;
    await h.sandbox.refreshAccountSyncState({ manual: true });
    assert(h.elements.get('accountSyncList').innerHTML.includes('recovered@example.com'), 'manual retry must render recovered account');
    assert(!h.sandbox.hasAccountSyncLoadError(), 'load error flag must clear on recovery');
  });

  // 2. 已加载后静默轮询失败保留既有列表并显示告警条，不覆盖有效列表
  await test('quiet_poll_failure_preserves_list_and_shows_banner', async () => {
    const h = createHarness();
    let fail = false;
    h.setFetch(async (url) => {
      if (url === '/api/account-sync') {
        if (fail) return makeResp(500, '<html>500 Internal Error</html>');
        return makeResp(200, { ok: true, state: makeSampleState('keepme@example.com') });
      }
      return makeResp(200, { ok: true });
    });
    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    assert(h.elements.get('accountSyncList').innerHTML.includes('keepme@example.com'), 'initial list rendered');

    fail = true;
    await h.sandbox.refreshAccountSyncStateQuiet();
    assert(h.elements.get('accountSyncList').innerHTML.includes('keepme@example.com'), 'quiet poll failure must preserve cached list');
    const banner = h.elements.get('accountSyncErrorBanner');
    assert(banner && banner.hidden === false, 'error banner must be shown when quiet poll fails');
    assert(!banner.innerHTML.includes('<html>'), 'HTML error must be sanitized');
    assert(banner.innerHTML.includes('HTTP 500'), 'HTTP status should be surfaced');

    fail = false;
    await h.sandbox.refreshAccountSyncStateQuiet();
    assert(banner.hidden === true, 'error banner must clear after recovery');
  });

  // 3. 登录/全部同步/添加/更新选项/删除/局部重试：HTTP 500 HTML、网络异常、HTTP 500 假 ok=true 均可见脱敏错误且不误报成功
  await test('all_google_actions_surface_sanitized_errors_and_never_false_success', async () => {
    const h = createHarness();
    const secret = 'sk-proj-SECRETVALUE1234567890';
    let mode = 'html500';
    h.setFetch(async (url) => {
      if (url === '/api/account-sync') return makeResp(200, { ok: true, state: makeSampleState() });
      if (mode === 'html500') return makeResp(500, '<html>500 boom</html>');
      if (mode === 'network') throw new Error('Failed to fetch');
      if (mode === 'fakeok500') return makeResp(500, { ok: true, message: 'Bearer ' + secret + ' token=' + secret });
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });

    for (const m of ['html500', 'network', 'fakeok500']) {
      mode = m;
      h.clearToasts();
      const loginBtn = new FakeElement('', 'button');
      loginBtn.textContent = '登录';
      await h.sandbox.openSyncLogin('demo@example.com', loginBtn);
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `login must show error toast for ${m}`);
      assert(!h.toasts[0].msg.includes(secret) && !h.toasts[0].msg.includes('<html>'), `login error must be sanitized for ${m}`);
      assert(!loginBtn.disabled, `login button restored for ${m}`);

      h.clearToasts();
      await h.sandbox.runSyncAllAccounts();
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `sync-all must show error toast for ${m}`);
      assert(!h.toasts[0].msg.includes(secret) && !h.toasts[0].msg.includes('<html>'), `sync-all error must be sanitized for ${m}`);
      assert(!h.elements.get('btnSyncAllAccounts').disabled, `sync-all button restored for ${m}`);

      h.clearToasts();
      h.elements.get('asNewEmail').value = 'new@example.com';
      await h.sandbox.addSyncAccount();
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `add must show error toast for ${m}`);
      assert(h.elements.get('asNewEmail').value === 'new@example.com', `add failure must keep input for ${m}`);
      assert(!h.addBtn.disabled, `add button restored for ${m}`);

      h.clearToasts();
      const chk = new FakeElement('', 'input');
      chk.checked = false;
      await h.sandbox.updateSyncFlag('demo@example.com', 'sync_flow2api', false, chk);
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `flag update must show error toast for ${m}`);
      assert(chk.checked === true, `flag checkbox must rollback on failure for ${m}`);

      h.clearToasts();
      const delBtn = new FakeElement('', 'button');
      await h.sandbox.deleteSyncAccount('demo@example.com', delBtn);
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `delete must show error toast for ${m}`);
      assert(!h.toasts[0].msg.includes('已移除'), `delete failure must never say 已移除 for ${m}`);

      h.clearToasts();
      await h.sandbox.PrismGateAccess.retryFailedAccountSync('demo@example.com', ['flow2api']);
      assert(h.toasts.length === 1 && !h.toasts[0].ok, `retry must show error toast for ${m}`);
      if (m === 'html500') assert(h.toasts[0].msg.includes('HTTP 500'), 'retry html500 must include HTTP status');
      assert(!h.toasts[0].msg.includes(secret) && !h.toasts[0].msg.includes('<html>'), `retry error must be sanitized for ${m}`);
    }
  });

  // 4. 防重复写与跨操作互斥（login/sync/sync-all/retry-failed）
  await test('duplicate_write_guards_and_cross_mutex', async () => {
    const h = createHarness();
    const calls = [];
    const resolvers = [];
    h.setFetch(async (url) => {
      if (url === '/api/account-sync') return makeResp(200, { ok: true, state: makeSampleState() });
      calls.push(url);
      return await new Promise((resolve) => resolvers.push(() => resolve(makeResp(200, { ok: true, message: 'ok', state: makeSampleState() }))));
    });
    await h.sandbox.openAccountSyncModal({ tab: 'google' });

    const l1 = h.sandbox.openSyncLogin('demo@example.com');
    const l2 = h.sandbox.openSyncLogin('DEMO@example.com');
    assert(calls.filter((u) => u === '/api/account-sync/login').length === 1, 'duplicate login must send only 1 request');
    resolvers.shift()();
    await Promise.all([l1, l2]);

    const s1 = h.sandbox.runSyncAccount('demo@example.com');
    const r1 = h.sandbox.PrismGateAccess.retryFailedAccountSync('demo@example.com', ['flow2api']);
    const s2 = h.sandbox.runSyncAccount('demo@example.com');
    assert(calls.filter((u) => u === '/api/account-sync/sync').length === 1, 'full sync must block concurrent retry/sync on same account');
    resolvers.shift()();
    await Promise.all([s1, r1, s2]);

    const a1 = h.sandbox.runSyncAllAccounts();
    const a2 = h.sandbox.runSyncAllAccounts();
    assert(calls.filter((u) => u === '/api/account-sync/sync-all').length === 1, 'duplicate sync-all must send only 1 request');
    resolvers.shift()();
    await Promise.all([a1, a2]);
  });

  // 5. 防乱序：早发的 /api/account-sync 晚到时不得覆盖更新的写操作结果
  await test('stale_list_response_cannot_overwrite_newer_state', async () => {
    const h = createHarness();
    let resolveStale = null;
    let firstList = true;
    h.setFetch(async (url) => {
      if (url === '/api/account-sync') {
        if (firstList) {
          firstList = false;
          return makeResp(200, { ok: true, state: makeSampleState('initial@example.com') });
        }
        return await new Promise((resolve) => {
          resolveStale = () => resolve(makeResp(200, { ok: true, state: makeSampleState('stale@example.com') }));
        });
      }
      if (url === '/api/account-sync/login') {
        return makeResp(200, { ok: true, message: 'opened', state: makeSampleState('fresh@example.com') });
      }
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const stalePoll = h.sandbox.refreshAccountSyncStateQuiet();
    await h.sandbox.openSyncLogin('fresh@example.com');
    assert(h.elements.get('accountSyncList').innerHTML.includes('fresh@example.com'), 'login response must render fresh state');
    resolveStale();
    await stalePoll;
    assert(h.elements.get('accountSyncList').innerHTML.includes('fresh@example.com'), 'stale response must not overwrite fresh state');
    assert(!h.elements.get('accountSyncList').innerHTML.includes('stale@example.com'), 'stale email must not appear');
  });

  // 6. 关闭弹窗时清理定时器（保留全局状态轮询定时器，精准校验 Google 轮询定时器已清除）
  await test('close_modal_clears_google_timers', async () => {
    const h = createHarness();
    const baseline = h.intervals.size;
    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const liveTimerId = h.sandbox._accountSyncLiveTimer;
    assert(liveTimerId && h.intervals.has(liveTimerId), 'live poll interval registered on open');
    assert(h.intervals.size === baseline + 1, 'exactly one google live poll timer added');
    h.sandbox.closeModal('accountSyncModal');
    assert(!h.intervals.has(liveTimerId), 'google live poll interval must be cleared on closeModal');
    assert(h.intervals.size === baseline, 'all google modal intervals must be cleared on closeModal');
  });

  // 7. 关键回归：applyAccountSyncSnapshot 重绘后，同步/登录/删除/更新选项/局部重试的新 DOM 按钮与复选框必须立即可恢复（不能被旧节点 finally 掩盖导致持续禁用）
  await test('buttons_and_checkboxes_recover_after_snapshot_rerender', async () => {
    const h = createHarness();
    const calls = [];
    const resolvers = [];
    const sampleFailState = (msg = 'mock err') => makeSampleState('demo@example.com', {
      accounts: [Object.assign({}, makeSampleState('demo@example.com').accounts[0], { last_message: msg })],
    });
    const getActionTag = (html, action) => {
      const m = html.match(new RegExp(`<button[^>]*data-pg-action="${action}"[^>]*>[\\s\\S]*?<\\/button>`));
      return m ? m[0] : '';
    };
    const getFlagInputTag = (html, flag) => {
      const m = html.match(new RegExp(`<input[^>]*data-pg-flag="${flag}"[^>]*>`));
      return m ? m[0] : '';
    };

    h.setFetch(async (url, opts) => {
      if (url === '/api/account-sync') return makeResp(200, { ok: true, state: sampleFailState() });
      calls.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : {} });
      return await new Promise((resolve) => {
        resolvers.push((resp) => resolve(resp));
      });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });

    // (a) runSyncAccount：请求中卡片内同步/重试/删除禁用；返回 state 重绘后新 DOM 立即全部恢复可点击，且可再次同步
    const s1 = h.sandbox.runSyncAccount('demo@example.com', new FakeElement('', 'button'));
    let html = h.elements.get('accountSyncList').innerHTML;
    assert(/\bdisabled\b/.test(getActionTag(html, 'sync-account')), 'sync button must be disabled in flight');
    assert(getActionTag(html, 'sync-account').includes('⏳ 同步中...'), 'sync button must show in-flight label');
    assert(/\bdisabled\b/.test(getActionTag(html, 'retry-failed')), 'retry-failed must be disabled while syncing');
    assert(/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'delete must be disabled while syncing');
    resolvers.shift()(makeResp(500, { ok: false, message: 'Bearer secret-abc-123456', state: sampleFailState('after sync fail') }));
    await s1;
    html = h.elements.get('accountSyncList').innerHTML;
    assert(!/\bdisabled\b/.test(getActionTag(html, 'sync-account')), 'new sync button must be enabled immediately after snapshot rerender');
    assert(getActionTag(html, 'sync-account').includes('>同步<'), 'new sync button must restore label 同步');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'retry-failed')), 'new retry-failed button must be enabled after sync ends');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'new delete button must be enabled after sync ends');
    assert(h.toasts.some((t) => !t.ok && !t.msg.includes('secret-abc-123456')), 'sync error toast must be sanitized');

    // (b) openSyncLogin：返回 state 重绘后新登录与删除按钮立即恢复
    h.clearToasts();
    const l1 = h.sandbox.openSyncLogin('demo@example.com', new FakeElement('', 'button'));
    html = h.elements.get('accountSyncList').innerHTML;
    assert(/\bdisabled\b/.test(getActionTag(html, 'login')), 'login button must be disabled in flight');
    assert(getActionTag(html, 'login').includes('打开中...'), 'login button must show 打开中...');
    assert(/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'delete button must be disabled during login');
    resolvers.shift()(makeResp(200, { ok: true, message: '已打开登录窗口', state: sampleFailState('after login') }));
    await l1;
    html = h.elements.get('accountSyncList').innerHTML;
    assert(!/\bdisabled\b/.test(getActionTag(html, 'login')), 'new login button must be enabled after snapshot rerender');
    assert(getActionTag(html, 'login').includes('>登录<'), 'new login button must restore label 登录');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'new delete button must be enabled after login ends');

    // (c) deleteSyncAccount：失败返回 state 时新卡片所有按钮立即恢复，且不误报已移除
    h.clearToasts();
    const d1 = h.sandbox.deleteSyncAccount('demo@example.com', new FakeElement('', 'button'));
    html = h.elements.get('accountSyncList').innerHTML;
    assert(/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'delete button must be disabled in flight');
    assert(getActionTag(html, 'delete-account').includes('删除中...'), 'delete button must show 删除中...');
    assert(/\bdisabled\b/.test(getActionTag(html, 'login')), 'login must be disabled during delete');
    assert(/\bdisabled\b/.test(getActionTag(html, 'sync-account')), 'sync must be disabled during delete');
    resolvers.shift()(makeResp(500, { ok: false, message: 'Cookie: SID=sec; HSID=sec2', state: sampleFailState('after del fail') }));
    await d1;
    html = h.elements.get('accountSyncList').innerHTML;
    assert(!/\bdisabled\b/.test(getActionTag(html, 'delete-account')), 'new delete button must be enabled after failed delete rerender');
    assert(getActionTag(html, 'delete-account').includes('>删除<'), 'new delete button must restore label 删除');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'login')), 'new login button must be enabled after failed delete rerender');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'sync-account')), 'new sync button must be enabled after failed delete rerender');
    assert(h.toasts.some((t) => !t.ok && !t.msg.includes('sec2') && !t.msg.includes('已移除')), 'delete error must sanitize multi-cookie header and not claim removed');

    // (d) updateSyncFlag：返回权威 state 时新复选框立即恢复可勾选，且回滚到权威值
    h.clearToasts();
    const chk = new FakeElement('', 'input');
    chk.checked = false;
    const f1 = h.sandbox.updateSyncFlag('demo@example.com', 'sync_flow2api', false, chk);
    html = h.elements.get('accountSyncList').innerHTML;
    assert(/\bdisabled\b/.test(getFlagInputTag(html, 'sync_flow2api')), 'flag checkbox must be disabled in flight');
    resolvers.shift()(makeResp(500, { ok: false, message: '{"token": "topsecret123"}', state: sampleFailState('after flag fail') }));
    await f1;
    html = h.elements.get('accountSyncList').innerHTML;
    const newChkTag = getFlagInputTag(html, 'sync_flow2api');
    assert(!/\bdisabled\b/.test(newChkTag), 'new flag checkbox must be enabled after snapshot rerender');
    assert(/\bchecked\b/.test(newChkTag), 'new flag checkbox must reflect authoritative server checked=true');
    assert(h.toasts.some((t) => !t.ok && !t.msg.includes('topsecret123')), 'flag error must sanitize quoted JSON token');

    // (e) retryFailedAccountSync：反向互斥阻塞 runSyncAccount 和 deleteSyncAccount；返回 state 后新按钮立即恢复
    h.clearToasts();
    const beforeCalls = calls.length;
    const r1 = h.sandbox.PrismGateAccess.retryFailedAccountSync('demo@example.com', ['flow2api'], new FakeElement('', 'button'));
    const blockedSync = await h.sandbox.runSyncAccount('demo@example.com');
    const blockedDel = await h.sandbox.deleteSyncAccount('demo@example.com');
    assert(blockedSync === null && blockedDel === null, 'in-flight retry must block programmatic sync and delete');
    assert(calls.length === beforeCalls + 1, 'blocked sync/delete must not send extra requests');
    html = h.elements.get('accountSyncList').innerHTML;
    assert(/\bdisabled\b/.test(getActionTag(html, 'retry-failed')), 'retry-failed must be disabled in flight');
    resolvers.shift()(makeResp(200, { ok: true, message: 'ok', state: sampleFailState('after retry') }));
    await r1;
    html = h.elements.get('accountSyncList').innerHTML;
    assert(!/\bdisabled\b/.test(getActionTag(html, 'retry-failed')), 'new retry-failed button must be enabled after retry ends');
    assert(!/\bdisabled\b/.test(getActionTag(html, 'sync-account')), 'new sync button must be enabled after retry ends');
  });

  // 8. 核对全部同步（sync-all）healing 文案与时序：启动同步中... -> 批量同步中... -> 全部同步；3 次轮询失败自动解锁可重试
  await test('sync_all_healing_disable_and_recover', async () => {
    const h = createHarness();
    let syncAllCalls = 0;
    let resolveSyncAll = null;
    let pollMode = 'done';
    let statusPolls = 0;
    h.setFetch(async (url) => {
      if (url === '/api/status') {
        statusPolls += 1;
        return makeResp(200, { ok: true, seq: statusPolls, running_count: 0, total_count: 0, services: [], colab: { installed: false, accounts: [] } });
      }
      if (url === '/api/account-sync/sync-all') {
        syncAllCalls += 1;
        return await new Promise((resolve) => {
          resolveSyncAll = () => resolve(makeResp(200, {
            ok: true,
            message: '已启动批量同步',
            state: makeSampleState('demo@example.com', { healing: true }),
          }));
        });
      }
      if (url === '/api/account-sync') {
        if (pollMode === 'healing') return makeResp(200, { ok: true, state: makeSampleState('demo@example.com', { healing: true }) });
        if (pollMode === 'done') return makeResp(200, { ok: true, state: makeSampleState('demo@example.com', { healing: false }) });
        if (pollMode === 'err500') return makeResp(500, '<html>500 Bad Gateway</html>');
        return makeResp(200, { ok: true, state: makeSampleState('demo@example.com', { healing: false }) });
      }
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const allBtn = h.elements.get('btnSyncAllAccounts');
    assert(!allBtn.disabled && allBtn.textContent === '全部同步', 'initial sync-all button must be enabled with label 全部同步');

    // 第 1 轮：正常 healing -> 完成恢复
    pollMode = 'healing';
    const p1 = h.sandbox.runSyncAllAccounts();
    assert(allBtn.disabled && allBtn.textContent === '启动同步中...', 'in-flight sync-all POST must disable button with 启动同步中...');
    const dup1 = await h.sandbox.runSyncAllAccounts();
    assert(dup1 === null && syncAllCalls === 1, 'duplicate sync-all during POST must be ignored');

    resolveSyncAll();
    await p1;
    assert(allBtn.disabled && allBtn.textContent === '批量同步中...', 'after healing=true response button must immediately show 批量同步中... and stay disabled');
    const dup2 = await h.sandbox.runSyncAllAccounts();
    assert(dup2 === null && syncAllCalls === 1, 'duplicate sync-all during healing must be ignored');

    const syncAllTimer = Array.from(h.intervals.values()).find((it) => it.ms === 2500);
    assert(!!syncAllTimer, 'sync-all 2500ms polling timer must be registered');

    // 轮询仍为 healing=true -> 保持禁用与文案
    await syncAllTimer.fn();
    assert(allBtn.disabled && allBtn.textContent === '批量同步中...', 'button must stay disabled while polling healing=true');

    // 轮询变为 healing=false -> 清定时器、恢复文案与可点击、触发完成 toast 与 pollStatus
    h.clearToasts();
    pollMode = 'done';
    await syncAllTimer.fn();
    assert(!allBtn.disabled && allBtn.textContent === '全部同步', 'button must recover to enabled 全部同步 when healing=false');
    assert(!Array.from(h.intervals.values()).some((it) => it.ms === 2500), 'sync-all timer must be cleared after completion');
    assert(h.toasts.some((t) => t.ok && t.msg.includes('全部账号串行同步已完成')), 'completion toast must be shown');
    assert(statusPolls >= 1, 'pollStatus must be called on sync-all completion');

    // 第 2 轮：连续 3 次 500 轮询失败 -> 显示告警条保留缓存列表、清定时器、解锁可重试
    h.clearToasts();
    const p2 = h.sandbox.runSyncAllAccounts();
    assert(allBtn.disabled && allBtn.textContent === '启动同步中...', 'second sync-all POST must show 启动同步中...');
    resolveSyncAll();
    await p2;
    assert(allBtn.disabled && allBtn.textContent === '批量同步中...', 'second sync-all must enter 批量同步中...');
    const syncAllTimer2 = Array.from(h.intervals.values()).find((it) => it.ms === 2500);
    assert(!!syncAllTimer2, 'second sync-all timer must be registered');

    pollMode = 'err500';
    await syncAllTimer2.fn();
    assert(allBtn.disabled, '1st poll failure should not prematurely unlock button');
    await syncAllTimer2.fn();
    assert(allBtn.disabled, '2nd poll failure should not prematurely unlock button');
    await syncAllTimer2.fn();
    assert(!allBtn.disabled && allBtn.textContent === '全部同步', '3rd poll failure must unlock button and restore 全部同步');
    assert(!Array.from(h.intervals.values()).some((it) => it.ms === 2500), 'sync-all timer must stop after 3 failures');
    assert(h.elements.get('accountSyncList').innerHTML.includes('demo@example.com'), 'cached account list must be preserved on poll failures');
    const banner = h.elements.get('accountSyncErrorBanner');
    assert(banner && !banner.hidden && banner.innerHTML.includes('HTTP 500') && !banner.innerHTML.includes('<html>'), 'sanitized HTTP 500 banner must be visible');
    assert(h.toasts.some((t) => !t.ok && t.msg.includes('HTTP 500')), '3rd poll failure must emit sanitized error toast');
  });

  // 9. 后端真实分支：HTTP 200 + ok:false + state.healing=true（已有批量/自动续登）依赖弹窗 5 秒轮询恢复
  await test('sync_all_ok_false_healing_recovers_via_modal_poll', async () => {
    const h = createHarness();
    let syncAllCalls = 0;
    let listHealing = false;
    h.setFetch(async (url) => {
      if (url === '/api/account-sync/sync-all') {
        syncAllCalls += 1;
        return makeResp(200, {
          ok: false,
          message: '已有批量同步或自动续登任务正在进行中，请稍候',
          state: makeSampleState('demo@example.com', { healing: true }),
        });
      }
      if (url === '/api/account-sync') {
        return makeResp(200, { ok: true, state: makeSampleState('demo@example.com', { healing: listHealing }) });
      }
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const allBtn = h.elements.get('btnSyncAllAccounts');
    h.clearToasts();
    const res = await h.sandbox.runSyncAllAccounts();
    assert(res && res.ok === false, 'backend busy branch must return ok:false');
    assert(h.toasts.some((t) => !t.ok && t.msg.includes('已有批量同步')), 'busy error toast must be shown');
    assert(allBtn.disabled && allBtn.textContent === '批量同步中...', 'ok:false + healing:true must keep 批量同步中...');
    assert(!Array.from(h.intervals.values()).some((it) => it.ms === 2500), 'ok:false path must not start 2500ms sync-all poll');
    const liveTimer = Array.from(h.intervals.values()).find((it) => it.ms === 5000);
    assert(!!liveTimer, 'modal 5s poll must remain available for recovery');
    const dup = await h.sandbox.runSyncAllAccounts();
    assert(dup === null && syncAllCalls === 1, 'duplicate sync-all during healing must be ignored');

    listHealing = true;
    await liveTimer.fn();
    assert(allBtn.disabled && allBtn.textContent === '批量同步中...', '5s poll must keep disabled while healing:true');
    listHealing = false;
    await liveTimer.fn();
    assert(!allBtn.disabled && allBtn.textContent === '全部同步', '5s poll must restore 全部同步 after healing:false');
  });

  // 10. 关窗重开后，延迟旧 sync-all 响应不得覆盖新状态；在途请求期间不得重复提交
  await test('stale_sync_all_response_cannot_overwrite_reopen_state', async () => {
    const h = createHarness();
    let resolvePost = null;
    let syncAllCalls = 0;
    h.setFetch(async (url) => {
      if (url === '/api/account-sync/sync-all') {
        syncAllCalls += 1;
        return await new Promise((resolve) => {
          resolvePost = () => resolve(makeResp(200, {
            ok: false,
            message: '已有批量同步或自动续登任务正在进行中，请稍候',
            state: makeSampleState('stale-post@example.com', { healing: true }),
          }));
        });
      }
      if (url === '/api/account-sync') {
        return makeResp(200, { ok: true, state: makeSampleState('fresh-reopen@example.com', { healing: false }) });
      }
      return makeResp(200, { ok: true });
    });

    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const pending = h.sandbox.runSyncAllAccounts();
    await new Promise((r) => setTimeout(r, 20));
    assert(syncAllCalls === 1, 'sync-all must be in flight');
    h.sandbox.closeModal('accountSyncModal');
    await h.sandbox.openAccountSyncModal({ tab: 'google' });
    const allBtn = h.elements.get('btnSyncAllAccounts');
    assert(h.elements.get('accountSyncList').innerHTML.includes('fresh-reopen@example.com'), 'reopen must render fresh list');
    const dup = await h.sandbox.runSyncAllAccounts();
    assert(dup === null && syncAllCalls === 1, 'in-flight sync-all after reopen must not submit again');

    resolvePost();
    await pending;
    assert(h.elements.get('accountSyncList').innerHTML.includes('fresh-reopen@example.com'), 'stale sync-all response must not overwrite reopen list');
    assert(!h.elements.get('accountSyncList').innerHTML.includes('stale-post@example.com'), 'stale email must not appear after reopen');
    assert(!allBtn.disabled && allBtn.textContent === '全部同步', 'stale healing:true response must not re-disable button after reopen healing:false');
    assert(syncAllCalls === 1, 'late stale response must not create a second submit');
  });

  console.log(JSON.stringify({ ok: true, passed: results.length, tests: results }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class GoogleAccountSyncUiTests(unittest.TestCase):
    def test_google_account_sync_error_handling_and_guards(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            harness_path = Path(tmp) / "google_account_sync_ui_harness.js"
            harness_path.write_text(NODE_HARNESS, encoding="utf-8")
            proc = subprocess.run(
                ["node", str(harness_path), str(UI_DIR / "app.js"), str(UI_DIR / "access.js")],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=False,
            )
        self.assertEqual(
            proc.returncode,
            0,
            f"Node 回归测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )


if __name__ == "__main__":
    unittest.main()
