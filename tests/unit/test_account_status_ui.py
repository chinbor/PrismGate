# -*- coding: utf-8 -*-
"""独立离线单元测试：覆盖 Google / Grok Web & Build / Muse 四系账号状态显示（异常、恢复、正常）。

纯 Node.js VM 沙箱执行真实 ui/app.js 与 ui/access.js 源码，不触碰真实上游、登录态、配置文件或运行中服务。
"""
from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"


NODE_ACCOUNT_STATUS_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const accessJsPath = process.argv[1];
const appJsPath = process.argv[2];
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
    this.innerHTML = s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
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
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(other) { return other === this || this.children.some((c) => c === other || (c.contains && c.contains(other))); }
}

function createAccessHarness() {
  const elements = new Map();
  function reg(id, tag = 'div') {
    const el = new FakeElement(id, tag);
    elements.set(id, el);
    return el;
  }
  [
    'onboardingBanner', 'accountSyncModal', 'accountSyncList', 'btnSyncAllAccounts',
    'accountHostTabs', 'accountTabGoogle', 'accountTabGrok', 'googleAccountPanel',
    'grokAccountPanel', 'grokLoadingBox', 'grokLoginBox', 'grokLoginHint',
    'grokLoginFail', 'grokLoginFailText', 'grokAuthedBox', 'grokAdminPassword',
    'grokChannelBar', 'grokChannelLabel', 'btnGrokEnableBuild', 'grokWebLoginBox',
    'grokWebLoginStatus', 'btnGrokWebLogin', 'grokDeviceBox', 'grokDeviceCode',
    'grokDeviceLink', 'grokDeviceStatus', 'grokAccountList', 'tbody', 'toast',
  ].forEach((id) => reg(id));

  const document = {
    readyState: 'complete',
    body: new FakeElement('body', 'body'),
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const toasts = [];
  const pollCalls = [];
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
    setTimeout: (fn) => { return 1; },
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    document,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: (url, opts) => fetchImpl(url, opts),
    confirm: () => true,
    toast(msg, ok) { toasts.push({ msg, ok }); },
    applyState() {},
    renderAccountSyncState() {},
    renderColabModal() {},
    stopAllColabSessions() {},
    openAccountSyncModal() {},
    closeModal() {},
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
    toasts,
    pollCalls,
    setFetch(fn) { fetchImpl = fn; },
  };
}

function createAppHomeHarness() {
  const elements = new Map();
  function reg(id, tag = 'div') {
    const el = new FakeElement(id, tag);
    elements.set(id, el);
    return el;
  }
  [
    'statPill', 'btnBatchToggle', 'swAllAutostart', 'swMgrAutostart', 'swWatchdog',
    'btnTrimLogs', 'kpiMem', 'onboardingBanner', 'kpiCredits', 'kpiColabCu',
    'kpiWatchdog', 'kpiModels', 'kpiAliases', 'lastRefreshTime', 'tbody',
    'btnIssuesPill', 'btnIssuesPillText', 'issuesDropdown', 'issuesList',
    'connectionBanner', 'connectionBannerText', 'logDrawer', 'embeddedLogContent',
    'accountSyncModal', 'accountSyncList', 'btnSyncAllAccounts', 'toast',
  ].forEach((id) => reg(id));

  elements.get('btnIssuesPill').hidden = true;
  elements.get('issuesDropdown').hidden = true;
  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    body: new FakeElement('body', 'body'),
    documentElement: new FakeElement('html', 'html'),
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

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
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    document,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, services: [] }) }),
    confirm: () => true,
    addEventListener() {},
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'app.js' });
  return { sandbox, elements };
}

function extractGatewayRow(html, gwId) {
  const marker = `data-pg-gw-row="${gwId}"`;
  const idx = html.indexOf(marker);
  assert(idx >= 0, `gateway row ${gwId} not found`);
  const start = html.lastIndexOf('<div', idx);
  const nextIdx = html.indexOf('data-pg-gw-row="', idx + marker.length);
  const end = nextIdx >= 0 ? html.lastIndexOf('<div', nextIdx) : html.indexOf('class="pg-acc-flags"', idx);
  return html.slice(start, end);
}

function extractGrokCard(html, accId) {
  const marker = `data-grok-account-id="${accId}"`;
  const idx = html.indexOf(marker);
  assert(idx >= 0, `grok card ${accId} not found`);
  const start = html.lastIndexOf('<div', idx);
  const nextIdx = html.indexOf('data-grok-account-id="', idx + marker.length);
  const end = nextIdx >= 0 ? html.lastIndexOf('<div', nextIdx) : html.length;
  return html.slice(start, end);
}

function extractGrokChannelRow(cardHtml, channel) {
  const marker = `data-grok-channel="${channel}"`;
  const idx = cardHtml.indexOf(marker);
  assert(idx >= 0, `grok channel row ${channel} not found`);
  const start = cardHtml.lastIndexOf('<div', idx);
  const nextIdx = cardHtml.indexOf('data-grok-channel="', idx + marker.length);
  const end = nextIdx >= 0 ? cardHtml.lastIndexOf('<div', nextIdx) : cardHtml.indexOf('class="pg-acc-foot"', idx);
  return cardHtml.slice(start, end);
}

async function run() {
  const passed = [];
  async function test(name, fn) {
    await fn();
    passed.push(name);
  }

  // 1. Google 系：上次“健康跳过”绝不能用绿标掩盖当前警告/过期/未知，且不混淆当前健康与上次动作
  await test('google_skipped_healthy_never_masks_warn_err_or_unknown', async () => {
    const h = createAccessHarness();
    const nowSec = Math.floor(Date.now() / 1000);
    // 首页全局状态显示 flow2api warn，验证单账号各自独立不被全局覆盖
    h.api.onStatusUpdate({
      services: [
        { id: 'flow2api', running: true, account: { state: 'warn', summary: '1/2 在线 · 续期告警' } },
      ],
    });
    h.api.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [
        {
          email: 'warn@example.com',
          tier: 'Pro',
          profile_ready: true,
          live_status: 'ok', // 即使后端误报 ok，前端也要按单账号启用网关的真实状态降级
          last_sync_at: nowSec - 3600,
          last_success_at: nowSec - 3600,
          last_message: 'Flow2API: 后台协议保活正常（跳过浏览器覆盖防冲突）',
          failed_targets: [],
          heal_paused_targets: [],
          gateways: {
            aistudio2api: { enabled: true, state: 'ok', label: '剩30天', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台长期凭证正常', last_success_at: nowSec - 3600 },
            gemini2api: { enabled: true, state: 'unknown', label: '状态未知', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台长期凭证正常', last_success_at: nowSec - 3600 },
            flow2api: { enabled: true, state: 'warn', label: '续期异常', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台协议保活正常（跳过浏览器覆盖防冲突）', last_success_at: nowSec - 3600 },
            flowmusic2api: { enabled: true, state: 'err', label: 'AT已过期', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台协议保活正常（跳过浏览器覆盖防冲突）', last_success_at: nowSec - 3600 },
            vids2api: { enabled: true, state: 'missing', label: '未导入', sync_status: 'idle', sync_outcome: 'idle', sync_message: '', last_success_at: 0 },
          },
        },
        {
          email: 'healthy@example.com',
          tier: 'Ultra',
          profile_ready: true,
          live_status: 'ok',
          last_sync_at: nowSec - 600,
          last_success_at: nowSec - 600,
          last_message: '全部正常',
          failed_targets: [],
          heal_paused_targets: [],
          gateways: {
            aistudio2api: { enabled: true, state: 'ok', label: '剩60天', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台长期凭证正常', last_success_at: nowSec - 600 },
            gemini2api: { enabled: true, state: 'ok', label: '剩60天', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec - 600 },
            flow2api: { enabled: true, state: 'ok', label: 'AT剩55m', sync_status: 'ok', sync_outcome: 'skipped_healthy', sync_message: '后台协议保活正常', last_success_at: nowSec - 600 },
            flowmusic2api: { enabled: true, state: 'ok', label: 'AT剩55m', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec - 600 },
            vids2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec - 600 },
          },
        },
      ],
    });

    const html = h.elements.get('accountSyncList').innerHTML;
    const warnCardEnd = html.indexOf('data-account-email="healthy@example.com"');
    const warnCard = html.slice(0, warnCardEnd);
    const healthyCard = html.slice(warnCardEnd);

    // warn@example.com 卡片头部必须降级为 err（因为 flowmusic2api 是 err），绝不能显示实时正常
    assert(warnCard.includes('data-pg-live-status="err"'), 'warn card must degrade to err');
    assert(!warnCard.includes('● 实时正常'), 'warn card must not claim live ok');

    // flow2api 告警行：主徽章必须是 warn，绝不能是 pg-badge-ok，且明确标注历史动作 + 提供同步恢复入口
    const f2Row = extractGatewayRow(warnCard, 'flow2api');
    assert(f2Row.includes('data-pg-live-state="warn"'), 'flow2api row live state must be warn');
    assert(f2Row.includes('pg-badge pg-badge-warn'), 'flow2api row must render warn badge');
    assert(!f2Row.includes('pg-badge-ok'), 'flow2api warn row must NEVER render green badge');
    assert(f2Row.includes('上次动作：健康跳过（历史）'), 'flow2api row must mark skipped_healthy as historical action');
    assert(f2Row.includes('data-pg-action="sync-account"'), 'flow2api warn row must expose sync recovery action');

    // flowmusic2api 过期行：主徽章必须是 err，绝不能是 pg-badge-ok
    const fmRow = extractGatewayRow(warnCard, 'flowmusic2api');
    assert(fmRow.includes('data-pg-live-state="err"'), 'flowmusic2api row live state must be err');
    assert(fmRow.includes('pg-badge pg-badge-err'), 'flowmusic2api row must render err badge');
    assert(!fmRow.includes('pg-badge-ok'), 'flowmusic2api err row must NEVER render green badge');

    // gemini2api 未知行：主徽章必须是 muted，绝不能是 pg-badge-ok
    const gmRow = extractGatewayRow(warnCard, 'gemini2api');
    assert(gmRow.includes('data-pg-live-state="unknown"'), 'gemini2api row live state must be unknown');
    assert(gmRow.includes('pg-badge pg-badge-muted'), 'gemini2api row must render muted badge for unknown');
    assert(!gmRow.includes('pg-badge-ok'), 'gemini2api unknown row must NEVER render green badge');

    // healthy@example.com 账号不受首页 flow2api 整体 warn 覆盖，自身仍保持全正常
    assert(healthyCard.includes('data-pg-live-status="ok"'), 'healthy account must stay ok regardless of gateway aggregate warn');
    const healthyF2Row = extractGatewayRow(healthyCard, 'flow2api');
    assert(healthyF2Row.includes('pg-badge pg-badge-ok'), 'healthy account flow2api row must render green ok badge');
    assert(healthyF2Row.includes('上次动作：健康跳过'), 'healthy account shows non-historical skipped_healthy action');
  });

  // 2. Google 系恢复：异常同步恢复后，清除告警/错误并恢复正常
  await test('google_account_recovery_to_normal', async () => {
    const h = createAccessHarness();
    const nowSec = Math.floor(Date.now() / 1000);
    h.api.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [
        {
          email: 'recover@example.com',
          tier: 'Pro',
          profile_ready: true,
          live_status: 'ok',
          last_sync_at: nowSec,
          last_success_at: nowSec,
          last_message: '同步成功',
          failed_targets: [],
          heal_paused_targets: [],
          gateways: {
            aistudio2api: { enabled: true, state: 'ok', label: '剩30天', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec },
            gemini2api: { enabled: true, state: 'ok', label: '剩30天', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec },
            flow2api: { enabled: true, state: 'ok', label: 'AT剩58m', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec },
            flowmusic2api: { enabled: true, state: 'ok', label: 'AT剩58m', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec },
            vids2api: { enabled: true, state: 'ok', label: '正常', sync_status: 'ok', sync_outcome: 'synced', sync_message: '已同步', last_success_at: nowSec },
          },
        },
      ],
    });
    const html = h.elements.get('accountSyncList').innerHTML;
    assert(html.includes('data-pg-live-status="ok"'), 'recovered account card must be ok');
    assert(html.includes('● 实时正常'), 'recovered account badge must show live ok');
    assert(!html.includes('is-warn') && !html.includes('is-err'), 'recovered rows must have no warn/err border');
    assert(!html.includes('（历史）'), 'recovered rows must not show stale historical tag');
  });

  // 3. Grok Web/Build 系：异常、渠道差异、停用、未知状态绝不绿标掩盖，且恢复后正常并同步刷新首页
  await test('grok_web_build_channel_states_and_recovery', async () => {
    const h = createAccessHarness();
    let currentAccounts = [
      // A: Web 正常，Build 已绑定但过期（测试渠道独立状态，绝不绿标掩盖 Build 异常）
      {
        id: 'g-pair-1',
        label: 'pair@example.com',
        provider: 'web',
        web_id: 'g-web-1',
        build_id: 'g-build-1',
        status: 'ok',
        enabled: true,
        web_ready: true,
        build_ready: false,
        build_status: 'expired',
        build_needs_reauth: true,
        build_error: 'Build token 已过期',
        web_quota: 'Auto 10/20',
        build_quota: '周额度 已用 10%',
        needs_reauth: false,
        last_heal_message: '2小时前自动续登成功',
      },
      // B: 纯 Build 账号过期（此前会被 || provider === 'build' 误判为绿标可用！）
      {
        id: 'g-build-only',
        label: 'buildonly@example.com',
        provider: 'build',
        build_id: 'g-build-only',
        status: 'expired',
        enabled: true,
        build_ready: false,
        needs_reauth: true,
        build_quota: '—',
      },
      // C: 账号已停用（绝不能在 Web/Build 行亮绿标「可用」）
      {
        id: 'g-disabled',
        label: 'disabled@example.com',
        provider: 'web',
        web_id: 'g-disabled',
        build_id: 'g-disabled-b',
        status: 'ok',
        enabled: false,
        web_ready: true,
        build_ready: true,
        needs_reauth: false,
      },
      // D: 账号未知/告警但 needs_reauth=false（头部不能隐藏状态徽章，且不能亮绿标）
      {
        id: 'g-unknown',
        label: 'unknown@example.com',
        provider: 'web',
        web_id: 'g-unknown',
        status: 'unknown',
        enabled: true,
        needs_reauth: false,
      },
    ];

    h.setFetch(async (url, opts) => {
      if (url === '/api/grok-accounts/list') {
        return { ok: true, status: 200, json: async () => ({ ok: true, accounts: currentAccounts, channels: ['Web', 'Build'], build_enabled: true }) };
      }
      if (url === '/api/grok-accounts/refresh') {
        // 模拟刷新后 pair@example.com 的 Build 恢复正常
        currentAccounts[0] = Object.assign({}, currentAccounts[0], {
          build_ready: true,
          build_status: 'ok',
          build_needs_reauth: false,
          build_error: '',
        });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });

    await h.api.refreshGrokPanel(true);
    const listHtml = h.elements.get('grokAccountList').innerHTML;

    // 检查 A: Web 绿标正常，Build 红标过期，且保留「重新同步 Build」和上次托管说明
    const cardA = extractGrokCard(listHtml, 'g-pair-1');
    const rowAWeb = extractGrokChannelRow(cardA, 'web');
    const rowABuild = extractGrokChannelRow(cardA, 'build');
    assert(rowAWeb.includes('data-pg-live-state="ok"') && rowAWeb.includes('pg-badge-ok'), 'pair Web must be ok');
    assert(rowABuild.includes('data-pg-live-state="err"') && rowABuild.includes('pg-badge-err'), 'pair Build must be err');
    assert(!rowABuild.includes('pg-badge-ok'), 'pair expired Build must NEVER render green');
    assert(cardA.includes('重新同步 Build'), 'bound expired Build must expose resync recovery button');
    assert(cardA.includes('上次托管：2小时前自动续登成功'), 'last heal note should be shown separately');

    // 检查 B: 纯 Build 过期绝不能亮绿标
    const cardB = extractGrokCard(listHtml, 'g-build-only');
    const rowBBuild = extractGrokChannelRow(cardB, 'build');
    assert(rowBBuild.includes('data-pg-live-state="err"'), 'build-only expired must be err');
    assert(!rowBBuild.includes('pg-badge-ok'), 'build-only expired must NEVER be forced green by provider===build');

    // 检查 C: 已停用账号，Web 和 Build 行均不能亮绿标
    const cardC = extractGrokCard(listHtml, 'g-disabled');
    assert(!cardC.includes('pg-badge-ok'), 'disabled grok account must NEVER render any green badge');
    assert(extractGrokChannelRow(cardC, 'web').includes('已停用'), 'disabled Web row must show 已停用');
    assert(extractGrokChannelRow(cardC, 'build').includes('已停用'), 'disabled Build row must show 已停用');

    // 检查 D: unknown 状态头部必须展示状态徽章，且 Web 行不能亮绿标
    const cardD = extractGrokCard(listHtml, 'g-unknown');
    assert(cardD.includes('data-grok-status-badge="unknown"'), 'unknown status must render head status badge even when needs_reauth is false');
    assert(!extractGrokChannelRow(cardD, 'web').includes('pg-badge-ok'), 'unknown Web row must NEVER render green');

    // 刷新恢复：A 账号 Build 恢复正常，且联动调用 pollStatus 刷新首页
    await h.api.refreshGrokAccount('g-pair-1');
    const afterHtml = h.elements.get('grokAccountList').innerHTML;
    const cardAAfter = extractGrokCard(afterHtml, 'g-pair-1');
    const rowABuildAfter = extractGrokChannelRow(cardAAfter, 'build');
    assert(rowABuildAfter.includes('data-pg-live-state="ok"') && rowABuildAfter.includes('pg-badge-ok'), 'recovered Build must turn green ok');
    assert(h.pollCalls.length >= 1 && h.pollCalls[0].manual === true, 'refreshGrokAccount must trigger home pollStatus sync');
  });

  // 4. Muse 系（首页状态栏 + 顶栏异常清单）：异常 -> 告警 -> 未知 -> 恢复正常
  await test('muse_home_states_err_warn_unknown_and_recovery', async () => {
    const h = createAppHomeHarness();
    const mkStatus = (acc) => ({
      seq: 1,
      running_count: 1,
      total_count: 1,
      timestamp: '10:30:00',
      services: [
        { id: 'muse2api', name: 'Muse2API', port: 18610, running: true, autostart: true, admin_url: 'http://127.0.0.1:18610/', account: acc },
      ],
      colab: { installed: false, authenticated: false, summary: '未安装' },
    });

    // 过期异常
    h.sandbox.applyState(mkStatus({ state: 'err', summary: '0/1 就绪 · 登录已过期', detail: '' }), true);
    let tbodyHtml = h.elements.get('tbody').innerHTML;
    assert(tbodyHtml.includes('dot-err') && tbodyHtml.includes('acc-text err'), 'muse err must render red err indicator');
    assert(h.elements.get('btnIssuesPill').hidden === false, 'muse err must surface in home issues pill');
    assert(h.elements.get('issuesList').innerHTML.includes('Muse2API 凭据异常'), 'muse err must appear in issues list');

    // 部分过期告警
    h.sandbox.applyState(mkStatus({ state: 'warn', summary: '1/2 就绪 · 含过期账号', detail: 'acc1' }), true);
    tbodyHtml = h.elements.get('tbody').innerHTML;
    assert(tbodyHtml.includes('dot-warn') && tbodyHtml.includes('acc-text warn'), 'muse warn must render amber warn indicator');
    assert(h.elements.get('btnIssuesPill').hidden === false, 'muse warn must surface in home issues pill');

    // 状态未知（不亮绿标）
    h.sandbox.applyState(mkStatus({ state: 'unknown', summary: '检测中...', detail: '' }), true);
    tbodyHtml = h.elements.get('tbody').innerHTML;
    assert(tbodyHtml.includes('dot-off') && tbodyHtml.includes('acc-text unknown'), 'muse unknown must render muted unknown indicator');
    assert(!tbodyHtml.includes('dot-on"></span>检测中'), 'muse unknown must not render green dot');

    // 恢复正常
    h.sandbox.applyState(mkStatus({ state: 'ok', summary: '2/2 就绪 (acc1, acc2) · 剩15天', detail: 'acc1, acc2' }), true);
    tbodyHtml = h.elements.get('tbody').innerHTML;
    assert(tbodyHtml.includes('dot-on') && tbodyHtml.includes('2/2 就绪'), 'muse ok must render green indicator');
    assert(h.elements.get('btnIssuesPill').hidden === true, 'recovered muse must clear home issues pill');
  });

  console.log(JSON.stringify({ ok: true, passed }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class AccountStatusUiTests(unittest.TestCase):
    def test_account_status_display_across_google_grok_muse(self) -> None:
        proc = subprocess.run(
            ["node", "-e", NODE_ACCOUNT_STATUS_HARNESS, str(UI_DIR / "access.js"), str(UI_DIR / "app.js")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"离线账号状态 UI 测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "google_skipped_healthy_never_masks_warn_err_or_unknown",
                "google_account_recovery_to_normal",
                "grok_web_build_channel_states_and_recovery",
                "muse_home_states_err_warn_unknown_and_recovery",
            },
        )


if __name__ == "__main__":
    unittest.main()
