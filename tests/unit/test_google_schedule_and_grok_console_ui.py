# -*- coding: utf-8 -*-
"""离线 UI 回归：Google 调度状态接入，以及 Grok Console 在控制台各表面隐藏。

纯 Node.js VM 执行真实 ui/app.js 与 ui/access.js，不改后端、不碰真实账号、不发付费请求。
"""
from __future__ import annotations

import json
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"


NODE_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const appCode = fs.readFileSync(process.argv[1], 'utf8');
const accessCode = fs.readFileSync(process.argv[2], 'utf8');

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
    this.options = [];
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
  focus() { this.focused = true; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(other) { return other === this || this.children.some((c) => c === other); }
  replaceChildren(...nodes) { this.options = nodes; this.children = nodes; }
}

function makeResp(status, body) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => textBody,
    json: async () => JSON.parse(textBody),
  };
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
    'grokAccountPanel', 'museAccountPanel', 'accountSyncList',
    'grokLoadingBox', 'grokLoginBox', 'grokLoginHint', 'grokLoginFail', 'grokLoginFailText',
    'grokAuthedBox', 'grokAdminPassword', 'grokChannelBar', 'grokChannelLabel',
    'btnGrokEnableBuild', 'grokWebLoginBox', 'grokWebLoginStatus', 'btnGrokWebLogin',
    'grokDeviceBox', 'grokDeviceCode', 'grokDeviceLink', 'grokDeviceStatus', 'grokAccountList',
    'v1ModelSearch', 'v1OnlyRecommended', 'v1CatFilter', 'v1TierFilter', 'v1ModelList',
    'testModelSelect', 'testTitle', 'testResult', 'testModal', 'imgThumbs', 'btnClearImgs',
    'catTabs', 'testProtocolSelect', 'modelHintText', 'paramBoxTitle', 'dynamicParamsGrid',
    'refImagesSection', 'refImagesLabel', 'testPrompt',
  ].forEach((id) => reg(id, (id === 'testModelSelect' || id === 'testProtocolSelect') ? 'select' : 'div'));
  elements.get('btnIssuesPill').hidden = true;
  elements.get('issuesDropdown').hidden = true;
  elements.get('v1OnlyRecommended').checked = false;
  elements.get('accountSyncModal').classList.add('show');

  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: new FakeElement('html', 'html'),
    body: new FakeElement('body', 'body'),
    activeElement: null,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };

  const calls = [];
  let fetchImpl = async (url) => {
    calls.push(String(url));
    return makeResp(200, { ok: true, state: { chrome_available: true, accounts: [] }, data: [] });
  };
  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL,
    encodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    document,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: (url, opts) => fetchImpl(url, opts),
    confirm: () => true,
    navigator: { clipboard: { writeText: async () => {} } },
    addEventListener() {},
    removeEventListener() {},
    Option: function Option(text, value) { this.text = text; this.value = value; this.label = text; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'ui/app.js' });
  vm.runInContext(accessCode, sandbox, { filename: 'ui/access.js' });
  return {
    sandbox,
    elements,
    calls,
    setFetch(fn) { fetchImpl = fn; },
  };
}

function gw(overrides) {
  return Object.assign({
    enabled: true, state: 'ok', label: '正常', health_state: 'ok', health_label: '正常',
    sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok',
    last_success_at: 1, next_retry_at: 0, retry_left_sec: 0, heal_paused: false,
  }, overrides || {});
}

async function run() {
  const passed = [];
  async function test(name, fn) {
    await fn();
    passed.push(name);
  }

  await test('unconfirmed_is_pending_not_failure_and_query_only', async () => {
    const h = createHarness();
    const syncPosts = [];
    h.setFetch(async (url, opts) => {
      h.calls.push(String(url));
      if (url === '/api/account-sync/sync') {
        syncPosts.push(JSON.parse(opts.body));
        return makeResp(200, { ok: true, message: 'should not happen' });
      }
      if (url === '/api/account-sync') {
        return makeResp(200, { ok: true, state: { chrome_available: true, healing: false, accounts: [] } });
      }
      return makeResp(200, { ok: true });
    });

    h.sandbox.PrismGateAccess.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [{
        email: 'mix@example.com',
        profile_ready: true,
        live_status: 'err',
        failed_targets: ['flow2api', 'aistudio2api'],
        heal_paused_targets: [],
        gateways: {
          aistudio2api: gw({ sync_status: 'unconfirmed', sync_outcome: 'unconfirmed', sync_message: '导入结果未确认', state: 'unknown', label: '状态未知' }),
          gemini2api: gw({}),
          flow2api: gw({ state: 'err', label: 'AT已过期', sync_status: 'err', sync_outcome: 'failed', sync_message: '确认失败' }),
          flowmusic2api: gw({}),
          vids2api: gw({}),
        },
      }],
    });
    const html = h.elements.get('accountSyncList').innerHTML;
    assert(html.includes('结果待确认'), 'unconfirmed must render 结果待确认');
    assert(html.includes('查询状态'), 'unconfirmed must offer query');
    assert(html.includes('待查询确认'), 'unconfirmed must not say 可立即重试');
    const unconfirmedRow = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(!unconfirmedRow.includes('retry-one') && !unconfirmedRow.includes('可立即重试'), 'unconfirmed row must not offer retry-one');
    assert(unconfirmedRow.includes('query-status'), 'unconfirmed row must offer query-status');
    assert(html.includes('仅重试失败项 (1)'), 'mixed failures must retry only confirmed failed product');
    assert(html.includes('data-pg-targets="flow2api"'), 'retry targets must exclude unconfirmed aistudio');
    const syncBtn = html.match(/<button[^>]*data-pg-action="sync-account"[^>]*data-pg-email="mix@example.com"[^>]*>/);
    assert(syncBtn && /\bdisabled\b/.test(syncBtn[0]), 'card sync must stay blocked while unconfirmed to avoid duplicate submit');

    const blocked = await h.sandbox.PrismGateAccess.retryFailedAccountSync('mix@example.com', ['aistudio2api']);
    assert(blocked === null && syncPosts.length === 0, 'retrying unconfirmed target must not submit');
    await h.sandbox.PrismGateAccess.queryUnconfirmedAccountStatus('mix@example.com');
    assert(syncPosts.length === 0, 'query must not POST sync');
    assert(h.calls.some((u) => u === '/api/account-sync'), 'query must use existing GET /api/account-sync');
  });

  await test('hosted_page_distinguishes_disabled_unknown_quota_and_credential', async () => {
    const h = createHarness();
    h.sandbox.PrismGateAccess.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [{
        email: 'kinds@example.com',
        profile_ready: true,
        live_status: 'err',
        failed_targets: [],
        heal_paused_targets: [],
        gateways: {
          aistudio2api: gw({ state: 'err', label: '已停用', health_state: 'err', health_label: '已停用' }),
          gemini2api: gw({ state: 'unknown', label: '实时接口不可达', health_state: 'unknown' }),
          flow2api: gw({ state: 'warn', label: '过期时间未知', health_state: 'warn' }),
          flowmusic2api: gw({ state: 'err', label: 'AT已过期', health_state: 'err' }),
          vids2api: gw({ state: 'warn', label: '配额耗尽', health_state: 'warn' }),
        },
      }],
    });
    const html = h.elements.get('accountSyncList').innerHTML;
    assert(html.includes('已停用'), 'disabled label must show');
    assert(html.includes('实时接口不可达') || html.includes('状态未知'), 'unknown must show');
    assert(html.includes('配额耗尽') || html.includes('配额不足'), 'quota must show');
    assert(html.includes('AT已过期') || html.includes('凭据失效'), 'credential failure must show');
    const disabledRow = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(!disabledRow.includes('retry-one') && !disabledRow.includes('>同步<'), 'disabled row must not offer retry/sync recover');
    assert(disabledRow.includes('已停用'), 'disabled row next retry text');
    const quotaRow = html.slice(html.indexOf('data-pg-gw-row="vids2api"'));
    assert(!quotaRow.includes('可立即重试'), 'quota must not show immediate retry');
  });

  await test('home_all_disabled_is_not_credential_and_missing_fields_stay_neutral', async () => {
    const h = createHarness();
    h.sandbox.applyState({
      seq: 1, running_count: 3, total_count: 3, timestamp: '10:00:00',
      services: [
        {
          id: 'vids2api', name: 'Vids2API', port: 8687, running: true, user_stopped: false,
          account: {
            state: 'warn', summary: '0/1 可用 · 账号已停用',
            per_account: { 'off@example.test': { state: 'err', label: '已停用', reason: 'disabled' } },
          },
        },
        {
          id: 'flow2api', name: 'Flow2API', port: 8009, running: true, user_stopped: false,
          account: {
            state: 'warn', summary: '1/1 在线 · 含配额告警',
            per_account: { 'q@example.test': { state: 'warn', label: '配额耗尽', reason: 'quota_exhausted' } },
          },
        },
        {
          id: 'gemini2api', name: 'Gemini2API', port: 8007, running: true, user_stopped: false,
          account: { state: 'err', summary: '账号池异常' },
        },
      ],
      colab: { installed: false, accounts: [] },
    }, true);
    const issuesHtml = h.elements.get('issuesList').innerHTML;
    assert(!issuesHtml.includes('凭据异常'), 'all-disabled / quota / missing fields must not say 凭据异常');
    assert(issuesHtml.includes('账号已停用'), 'all disabled must show 账号已停用');
    assert(issuesHtml.includes('配额不足'), 'quota must show 配额不足');
    assert(issuesHtml.includes('账号状态待确认'), 'missing structured fields must stay neutral');
    assert(issuesHtml.includes('account.per_account'), 'missing fields must mention backend fields');
  });

  await test('grok_console_hidden_on_home_hosting_models_and_channels', async () => {
    const h = createHarness();
    h.sandbox.applyState({
      seq: 2, running_count: 1, total_count: 1, timestamp: '10:00:00',
      services: [{
        id: 'grok2api', name: 'Grok2API', port: 8010, running: true, user_stopped: false,
        desc: 'Grok Web/Build/Console 独立账号网关',
        account: { state: 'ok', summary: '2/2 个账号就绪 · Web 1/1 · Build 1/1 · Console 1/1', detail: 'Console 渠道' },
      }],
      colab: { installed: false, accounts: [] },
    }, true);
    const tbody = h.elements.get('tbody').innerHTML;
    assert(!tbody.includes('Console'), 'homepage grok summary must hide Console');
    assert(tbody.includes('Web') || tbody.includes('就绪'), 'homepage still shows grok web/build summary');

    h.setFetch(async (url) => {
      if (url === '/api/grok-accounts/list') {
        return makeResp(200, {
          ok: true,
          channels: ['Web', 'Build', 'Console'],
          build_enabled: true,
          accounts: [
            { id: 'web-1', label: 'web-user', provider: 'web', status: 'ok', enabled: true, web_id: 'web-1', build_id: 'build-1', web_ready: true, build_ready: true },
            { id: 'console-1', label: 'console-user', provider: 'console', status: 'ok', enabled: true },
            { id: 'mixed-1', label: 'mixed-user', provider: 'console', status: 'ok', enabled: true, web_id: 'web-mixed', providers: ['console', 'web'] },
          ],
        });
      }
      return makeResp(200, { ok: true });
    });
    await h.sandbox.PrismGateAccess.refreshGrokPanel(true);
    const grokHtml = h.elements.get('grokAccountList').innerHTML;
    const channelText = String(h.elements.get('grokChannelLabel').textContent || '');
    assert(!grokHtml.includes('console-user'), 'console-only account hidden');
    assert(grokHtml.includes('web-user'), 'web account remains');
    assert(grokHtml.includes('mixed-user'), 'mixed old data with web id still shows web/build');
    assert(!grokHtml.includes('Console'), 'hosting cards must not show Console');
    assert(!channelText.includes('Console'), 'channel options must hide Console');
    assert(channelText.includes('Web') && channelText.includes('Build'), 'channel bar keeps Web/Build');

    h.setFetch(async (url) => {
      if (String(url).indexOf('/v1/models') === 0) {
        return makeResp(200, { data: [
          { id: 'Web/grok-chat-fast', category: 'text' },
          { id: 'Build/grok-4', category: 'text' },
          { id: 'Console/grok-4.7', category: 'text' },
          { id: 'auto/chat', is_alias: true, targets: ['Web/grok-chat-fast', 'Console/grok-4.7'] },
        ] });
      }
      if (String(url).indexOf('/api/models') === 0) {
        return makeResp(200, { models: [
          { id: 'Web/grok-chat-fast', category: 'text', health: { status: 'untested', label: '未测试' } },
          { id: 'Console/grok-stt', category: 'audio', health: { status: 'untested', label: '未测试' } },
        ], counts: { all: 2, text: 1, image: 0, video: 0, music: 0, audio: 1 } });
      }
      return makeResp(200, { ok: true });
    });
    await h.sandbox.loadV1Models('pgk-test');
    const modelHtml = h.elements.get('v1ModelList').innerHTML;
    assert(modelHtml.includes('Web/grok-chat-fast'), 'web model remains');
    assert(!modelHtml.includes('Console/'), 'v1 model list must hide Console models');
    await h.sandbox.openTestModal('grok2api', 'Grok2API');
    const optionText = (h.elements.get('testModelSelect').options || []).map((o) => o.value || o.text).join(' ');
    assert(!optionText.includes('Console/'), 'test modal must hide Console models');
  });

  console.log(JSON.stringify({ ok: true, passed }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class GoogleScheduleAndGrokConsoleUiTests(unittest.TestCase):
    def test_google_schedule_status_and_grok_console_hidden(self) -> None:
        proc = subprocess.run(
            ["node", "-e", NODE_HARNESS, str(UI_DIR / "app.js"), str(UI_DIR / "access.js")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"离线调度/Console UI 测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "unconfirmed_is_pending_not_failure_and_query_only",
                "hosted_page_distinguishes_disabled_unknown_quota_and_credential",
                "home_all_disabled_is_not_credential_and_missing_fields_stay_neutral",
                "grok_console_hidden_on_home_hosting_models_and_channels",
            },
        )


if __name__ == "__main__":
    unittest.main()
