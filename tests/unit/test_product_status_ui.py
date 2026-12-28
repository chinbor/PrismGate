# -*- coding: utf-8 -*-
"""首页与托管 UI 读取 product_status 的独立契约测试。

用 Node VM 执行真实 ui/app.js 与 ui/access.js，配对模拟新老响应，
并用同一份合成原始记录核对首页、托管与路由结论。
不访问在线实例、不改配置账号。
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from core import product_status
from core.grok_accounts import _attach_grouped_product_status, _group_accounts
from core.product_status import whitelist_account_status

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"
NOW = 1_800_000_000.0
SVC = {"running": True}

NODE_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const accessJsPath = process.argv[1];
const appJsPath = process.argv[2];
const fixturePath = process.argv[3];
const accessCode = fs.readFileSync(accessJsPath, 'utf8');
const appCode = fs.readFileSync(appJsPath, 'utf8');
const fixtures = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERTION FAILED: ' + msg);
}

class FakeClassList {
  constructor(initial = '') {
    this.set = new Set(String(initial || '').split(/\s+/).filter(Boolean));
  }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  toggle() { return false; }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(id) {
    this.id = id || '';
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this.innerHTML = '';
    this._textContent = '';
    this.classList = new FakeClassList();
  }
  get textContent() { return this._textContent; }
  set textContent(v) {
    const s = String(v == null ? '' : v);
    this._textContent = s;
    this.innerHTML = s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  addEventListener() {}
  appendChild(c) { this.children.push(c); return c; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  focus() {}
}

const elements = new Map();
function reg(id) {
  const el = new FakeElement(id);
  elements.set(id, el);
  return el;
}
[
  'tbody','statPill','btnBatchToggle','btnIssuesPill','btnIssuesPillText','issuesList','issuesDropdown',
  'grokAccountList','museAccountList','accountSyncList','accountSyncModal','swAllAutostart','swMgrAutostart',
  'swWatchdog','btnTrimLogs','kpiMem','onboardingBanner','kpiCredits','kpiColabCu','kpiWatchdog','kpiModels',
  'kpiAliases','lastRefreshTime','connectionBanner','connectionBannerText','logDrawer','embeddedLogContent','toast'
].forEach(reg);

const sandbox = {
  console,
  Math, Date, Number, String, Boolean, Array, Object, JSON, Map, Set, Promise, RegExp, URL,
  parseInt, parseFloat, isNaN, Infinity, NaN,
  setTimeout: () => 1,
  clearTimeout() {},
  setInterval: () => 1,
  clearInterval() {},
  encodeURIComponent, decodeURIComponent,
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  location: { href: 'http://127.0.0.1/', search: '', hash: '' },
  navigator: { userAgent: 'node' },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, services: [] }) }),
  addEventListener() {},
  confirm() { return true; },
  document: {
    readyState: 'complete',
    visibilityState: 'visible',
    activeElement: null,
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) { return new FakeElement(tag); },
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext('window.addEventListener = function(){}; window.removeEventListener = function(){};', sandbox);
vm.runInContext(appCode, sandbox);
vm.runInContext(accessCode, sandbox);

const passed = [];
function test(name, fn) {
  fn();
  passed.push(name);
}

test('legacy_home_response_still_renders_summary', () => {
  sandbox.applyState({
    seq: 1, running_count: 1, total_count: 1,
    services: [{ id: 'vids2api', name: 'Vids2API', port: 8687, running: true, account: { state: 'ok', summary: '1/1 在线' } }],
  }, true);
  const html = elements.get('tbody').innerHTML;
  assert(html.includes('1/1 在线'), 'legacy summary must remain when product_status is absent');
});

test('unified_false_zero_null_are_not_overwritten_by_legacy_ok', () => {
  const view = sandbox.describeHomeProductStatus(
    { id: 'flow2api' },
    {
      state: 'ok',
      summary: '1/1 在线',
      product_status: {
        state: 'disabled',
        callable: false,
        callable_count: 0,
        account_count: 1,
        manually_disabled: true,
        pending_confirmation: false,
        alerts: [],
        capabilities: {},
      },
    }
  );
  assert(view.callable === false, 'unified callable false must win over legacy ok');
  assert(view.text.includes('0/1 可用'), 'callable_count 0 must be shown');
  assert(view.text.includes('已停用'), 'manual disable must remain visible');
  const unknownView = sandbox.describeHomeProductStatus(
    { id: 'flow2api' },
    {
      state: 'ok',
      summary: '1/1 在线',
      product_status: {
        state: 'unknown', callable: null, callable_count: 0, account_count: 1,
        authorized: null, alerts: [], capabilities: {},
      },
    }
  );
  assert(unknownView.callable === null, 'unified callable null must be preserved');
  assert(unknownView.text.includes('状态未知') || unknownView.text.includes('未知'), 'unified null/unknown must not fall back to legacy ok summary');
  assert(!unknownView.text.includes('1/1 在线'), 'legacy ok summary must not override unified unknown');
});

test('grok_home_splits_web_build_and_hides_console', () => {
  const view = sandbox.describeHomeProductStatus(
    { id: 'grok2api' },
    {
      state: 'ok',
      summary: 'Console 可用',
      product_status: {
        products: {
          grok_web: { callable: true, callable_count: 1, state: 'ok', alerts: [] },
          grok_build: { callable: false, callable_count: 0, state: 'warn', alerts: ['cooldown'] },
        },
      },
    }
  );
  assert(view.text.includes('Web 1 可用'), 'web channel must stay available');
  assert(view.text.includes('Build 冷却'), 'build cooldown must be visible');
  assert(!/console/i.test(view.text), 'console must not appear');
  assert(view.state === 'warn', 'partial channel availability is warn, not full ok');
});

test('google_hosting_keeps_pending_disable_quota_and_cooldown', () => {
  const api = sandbox.PrismGateAccess;
  const pending = api.classifyGatewayLiveHealth({
    state: 'ok', label: '正常',
    product_status: { state: 'pending', pending_confirmation: true, callable: false, alerts: [] },
  }, true);
  assert(pending.badgeText.includes('待确认'), 'pending confirmation must not be lost');

  const disabled = api.classifyGatewayLiveHealth({
    state: 'ok', label: '正常', reason: 'ok',
    product_status: { state: 'disabled', manually_disabled: true, callable: false, alerts: [] },
  }, true);
  assert(disabled.state === 'disabled', 'manual disable veto must win over legacy ok');

  const quota = api.classifyGatewayLiveHealth({
    state: 'ok',
    product_status: {
      state: 'warn', callable: true, alerts: ['video_quota_exhausted'],
      capabilities: { image: { callable: true, quota: 'ok' }, video: { callable: false, quota: 'exhausted' }, speech: { callable: true, quota: 'ok' } },
    },
  }, true);
  assert(quota.state === 'warn' && /额度/.test(quota.badgeText), 'partial quota must stay a warning');

  const cool = api.classifyGatewayLiveHealth({
    state: 'ok',
    product_status: {
      state: 'warn', callable: true, alerts: ['video_cooldown'],
      capabilities: { image: { callable: true }, video: { callable: false, cooldown: true } },
    },
  }, true);
  assert(cool.state === 'warn' && /冷却/.test(cool.badgeText), 'cooldown alert must stay visible');

  const blocked = api.classifyGatewayLiveHealth({
    state: 'ok', label: '正常', reason: 'ok',
    product_status: { state: 'err', callable: false, authorized: false, alerts: ['expired'] },
  }, true);
  assert(blocked.state === 'err', 'unified callable false must not fall back to legacy ok');
});

test('grok_hosting_uses_channel_product_status', () => {
  const api = sandbox.PrismGateAccess;
  const acc = {
    id: '10', web_id: '10', build_id: '11', enabled: true, provider: 'web',
    web_ready: true, build_ready: true, web_status: 'ok', build_status: 'ok',
    product_status: {
      web: { callable: true, state: 'ok', alerts: [] },
      build: { callable: false, state: 'warn', alerts: ['cooldown'] },
    },
  };
  const web = api.classifyGrokChannelState(acc, 'web');
  const build = api.classifyGrokChannelState(acc, 'build');
  assert(web.ready === true && web.state === 'ok', 'web unified callable must stay ready');
  assert(build.ready === false && /冷却/.test(build.rowText), 'build unified cooldown must override legacy ready');

  const unknownBuild = api.classifyGrokChannelState({
    id: '10', web_id: '10', build_id: '11', enabled: true, provider: 'web',
    web_ready: true, build_ready: true, web_status: 'ok', build_status: 'ok',
    product_status: {
      web: { callable: true, state: 'ok', alerts: [] },
      build: { callable: null, state: 'unknown', authorized: null, alerts: [] },
    },
  }, 'build');
  assert(unknownBuild.ready === false && /未知/.test(unknownBuild.rowText), 'unified null must not fall back to legacy ready');
});

test('muse_matches_top_level_status_by_stable_key_not_index', () => {
  const api = sandbox.PrismGateAccess;
  api.applyMuseListPayload({
    accounts: [
      { id: 'acc_b', label: 'B', enabled: true, state: 'ok', usable: true, video_usable: true },
      { id: 'acc_a', label: 'A', enabled: true, state: 'ok', usable: true, video_usable: true },
    ],
    product_status: [
      { account_key: 'acc_a', callable: true, state: 'warn', alerts: ['video_cooldown'], capabilities: { chat: { callable: true }, image: { callable: true }, video: { callable: false, cooldown: true } } },
      { account_key: 'acc_b', callable: true, state: 'ok', alerts: [], capabilities: { chat: { callable: true }, image: { callable: true }, video: { callable: true, cooldown: false } } },
    ],
  });
  const st = api.getState();
  const accA = st.museAccounts.find((a) => a.id === 'acc_a');
  const accB = st.museAccounts.find((a) => a.id === 'acc_b');
  const healthA = api.classifyMuseHealth(accA, 1800000000);
  const videoA = api.classifyMuseVideo(accA, 1800000000);
  const videoB = api.classifyMuseVideo(accB, 1800000000);
  assert(healthA.usableSub.includes('对话/生图可用'), 'reordered list must still match acc_a by key');
  assert(videoA.state === 'cooldown', 'acc_a video cooldown must follow account_key, not array index');
  assert(videoB.state === 'ok', 'acc_b must not inherit acc_a cooldown after reorder');

  api.applyMuseListPayload({
    accounts: [
      { id: 'acc_a', label: 'A', enabled: true, state: 'ok', usable: true, video_usable: true },
      { id: 'acc_c', label: 'C', enabled: true, state: 'ok', usable: true, video_usable: true },
    ],
    product_status: [
      { account_key: 'acc_a', callable: true, state: 'ok', alerts: [], capabilities: { video: { callable: true } } },
    ],
  });
  const missing = api.museProductStatusFor({ id: 'acc_c' });
  assert(missing == null, 'missing product_status item must not be guessed by index');
  const healthC = api.classifyMuseHealth(api.getState().museAccounts.find((a) => a.id === 'acc_c'), 1800000000);
  assert(healthC.badgeText === '正常', 'missing unified item may use legacy fields of the same account');
});

test('legacy_hosting_response_without_product_status_still_works', () => {
  const api = sandbox.PrismGateAccess;
  const live = api.classifyGatewayLiveHealth({ state: 'ok', health_state: 'ok', label: '正常', reason: 'ok' }, true);
  assert(live.state === 'ok', 'legacy hosting payload must still classify as ok');
});

test('real_payloads_keep_home_hosting_routing_consistent', () => {
  const api = sandbox.PrismGateAccess;
  const home = fixtures.home;
  const vidsHome = sandbox.describeHomeProductStatus({ id: 'vids2api' }, { state: 'ok', summary: '1/1 在线', product_status: home.vids });
  assert(vidsHome.callable === true, 'vids homepage callable must follow unified product');
  assert(/额度/.test(vidsHome.text), 'vids partial quota must stay visible on homepage');
  assert(home.vids.routing.available_accounts === 1, 'vids routing still has one callable account');
  assert(home.vids.routing.capability_accounts.video === 0, 'vids video capability remains independently exhausted');

  const pendingHome = sandbox.describeHomeProductStatus({ id: 'flow2api' }, { state: 'ok', summary: '1/1 在线', product_status: home.pending });
  assert(pendingHome.callable === false, 'pending product is not callable');
  assert(/待确认/.test(pendingHome.text), 'pending confirmation must remain on homepage');
  assert(home.pending.routing.available_accounts === 0, 'pending routing available_accounts is 0');

  const disabledHome = sandbox.describeHomeProductStatus({ id: 'flow2api' }, { state: 'ok', summary: '1/1 在线', product_status: home.disabled });
  assert(disabledHome.callable === false && /已停用/.test(disabledHome.text), 'manual disable must veto homepage');
  assert(home.disabled.routing.available_accounts === 0, 'disabled routing available_accounts is 0');

  const grokHome = sandbox.describeHomeProductStatus({ id: 'grok2api' }, { state: 'ok', summary: 'Console 可用', product_status: home.grok });
  assert(/Web/.test(grokHome.text) && /Build/.test(grokHome.text), 'grok homepage must split channels');
  assert(!/console/i.test(grokHome.text), 'console must stay hidden');
  assert(grokHome.state === 'warn', 'partial grok channel availability is warn');
  assert(home.grok.routing.channels.web.available_accounts === 1, 'web routing remains available');
  assert(home.grok.routing.channels.build.available_accounts === 0, 'build routing remains unavailable');

  const museHome = sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'ok', summary: 'Muse 已就绪', product_status: home.muse });
  assert(museHome.callable === true, 'muse chat/image remain callable during video cooldown');
  assert(/仅视频冷却/.test(museHome.text), 'muse homepage must keep video cooldown');
  sandbox.applyState({
    seq: 2, running_count: 3, total_count: 3,
    services: [
      { id: 'flow2api', name: 'Flow2API', port: 8009, running: true, account: { state: 'ok', summary: '1/1 在线', product_status: home.disabled } },
      { id: 'vids2api', name: 'Vids2API', port: 8687, running: true, account: { state: 'ok', summary: '1/1 在线', product_status: home.vids } },
      { id: 'grok2api', name: 'Grok2API', port: 8010, running: true, account: { state: 'ok', summary: 'Console 可用', product_status: home.grok } },
    ],
  }, true);
  if (typeof sandbox.renderIssuesUi === 'function') sandbox.renderIssuesUi();
  const issueHtml = (elements.get('issuesList').innerHTML || '') + (elements.get('tbody').innerHTML || '');
  assert(issueHtml.includes('已停用'), 'homepage issues must keep unified disable text');
  assert(/额度/.test(issueHtml), 'homepage issues must keep unified quota text');
  assert(issueHtml.includes('Web 1 可用') && issueHtml.includes('Build 冷却'), 'grok issue/home text must stay split by channel');
  assert(!/需要后端字段/.test(issueHtml), 'unified pending/partial issues must not fall back to missing-field copy');
  assert(!/console/i.test(issueHtml), 'console must stay hidden in homepage issue rendering');
  assert(home.muse.routing.available_accounts === 1, 'muse routing account stays available');
  assert(home.muse.routing.capability_accounts.video === 0, 'muse video routing stays 0');

  const googlePending = api.classifyGatewayLiveHealth({ state: 'ok', label: '正常', product_status: fixtures.hosting.google_pending }, true);
  assert(/待确认/.test(googlePending.badgeText), 'google hosting pending must follow account product_status');
  const googleDisabled = api.classifyGatewayLiveHealth({ state: 'ok', label: '正常', reason: 'ok', product_status: fixtures.hosting.google_disabled }, true);
  assert(googleDisabled.state === 'disabled', 'google hosting disable veto must follow account product_status');
  const googleQuota = api.classifyGatewayLiveHealth({ state: 'ok', label: '正常', product_status: fixtures.hosting.google_quota }, true);
  assert(googleQuota.state === 'warn' && /额度/.test(googleQuota.badgeText), 'google hosting partial quota must stay visible');

  const grokAcc = fixtures.hosting.grok_account;
  const grokWeb = api.classifyGrokChannelState(grokAcc, 'web');
  const grokBuild = api.classifyGrokChannelState(grokAcc, 'build');
  assert(grokWeb.ready === true, 'real grok web hosting status stays ready');
  assert(grokBuild.ready === false, 'real grok build hosting status stays unavailable');

  api.applyMuseListPayload(fixtures.hosting.muse_list);
  const museA = api.getState().museAccounts.find((a) => a.id === 'acc_a');
  const museB = api.getState().museAccounts.find((a) => a.id === 'acc_b');
  assert(api.classifyMuseVideo(museA, NOW_SEC()).state === 'ok', 'muse acc_a video follows account_key');
  assert(api.classifyMuseVideo(museB, NOW_SEC()).state === 'cooldown', 'muse acc_b cooldown follows account_key after reorder');
  const dumped = JSON.stringify({ home: vidsHome, grokHome, museHome, grokAcc, muse: fixtures.hosting.muse_list });
  assert(!/cookie|sso|password|token|secret/i.test(dumped), 'ui fixtures must not carry credentials');
});

function NOW_SEC() { return 1800000000; }

console.log(JSON.stringify({ ok: true, passed }));
"""


def _home_account(product: dict) -> dict:
    return {
        "state": "ok",
        "summary": "1/1 在线",
        "product_status": product,
    }


def _build_fixtures() -> dict:
    vids = product_status.judge_from_raw_records(
        "vids2api",
        [{
            "id": "g-vd",
            "is_active": 1,
            "status": "ready",
            "quota_image_available": 4,
            "quota_video_available": 0,
            "quota_speech_available": 2,
        }],
        service=SVC,
        now=NOW,
    )
    pending = product_status.judge_from_raw_records(
        "flow2api",
        [{
            "id": "g-fl",
            "is_active": 1,
            "at": "present",
            "at_expires": "2027-01-01T00:00:00+00:00",
            "last_st_refresh_result": "success",
            "pending_confirmation": True,
            "credits": 12,
        }],
        service=SVC,
        now=NOW,
    )
    disabled = product_status.judge_from_raw_records(
        "flow2api",
        [{
            "id": "g-fl",
            "is_active": 0,
            "at": "present",
            "at_expires": "2027-01-01T00:00:00+00:00",
            "last_st_refresh_result": "success",
            "credits": 12,
        }],
        service=SVC,
        now=NOW,
    )
    grok = product_status.judge_grok_channels_from_raw(
        [
            {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
            {
                "id": "11",
                "provider": "grok_build",
                "enabled": True,
                "authStatus": "active",
                "status": "cooling",
                "cooldownUntil": NOW + 600,
            },
        ],
        service=SVC,
        now=NOW,
    )
    muse = product_status.judge_from_raw_records(
        "muse2api",
        [{
            "id": "acc_b",
            "enabled": True,
            "ok": True,
            "essential_ok": True,
            "cookie_count": 4,
            "expires_at": int(NOW + 10 * 86400),
            "video_cooldown_until": int(NOW + 600),
        }],
        service=SVC,
        now=NOW,
    )
    google_pending = whitelist_account_status(
        product_status.judge_account(
            "flow2api",
            {
                "id": "g-fl",
                "is_active": 1,
                "at": "present",
                "at_expires": "2027-01-01T00:00:00+00:00",
                "last_st_refresh_result": "success",
                "pending_confirmation": True,
                "credits": 12,
            },
            service=SVC,
            now=NOW,
        )
    )
    google_disabled = whitelist_account_status(
        product_status.judge_account(
            "flow2api",
            {
                "id": "g-fl",
                "is_active": 0,
                "at": "present",
                "at_expires": "2027-01-01T00:00:00+00:00",
                "last_st_refresh_result": "success",
                "credits": 12,
            },
            service=SVC,
            now=NOW,
        )
    )
    google_quota = whitelist_account_status((vids.get("accounts") or [None])[0])
    grok_raw = [
        {
            "id": "10",
            "provider": "web",
            "enabled": True,
            "status": "ok",
            "authStatus": "active",
            "linked_ids": ["11"],
        },
        {
            "id": "11",
            "provider": "build",
            "enabled": True,
            "status": "cooling",
            "authStatus": "active",
            "cooldownUntil": NOW + 600,
            "linked_ids": ["10"],
        },
    ]
    grok_hosted = _attach_grouped_product_status(_group_accounts(grok_raw), grok_raw)[0]
    muse_ok = whitelist_account_status(
        product_status.judge_account(
            "muse2api",
            {
                "id": "acc_a",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
            },
            service=SVC,
            now=NOW,
        )
    )
    muse_cool = whitelist_account_status(
        product_status.judge_account(
            "muse2api",
            {
                "id": "acc_b",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 10 * 86400),
                "video_cooldown_until": int(NOW + 600),
            },
            service=SVC,
            now=NOW,
        )
    )
    return {
        "home": {
            "vids": vids,
            "pending": pending,
            "disabled": disabled,
            "grok": grok,
            "muse": muse,
        },
        "hosting": {
            "google_pending": google_pending,
            "google_disabled": google_disabled,
            "google_quota": google_quota,
            "grok_account": {
                "id": grok_hosted.get("id"),
                "web_id": grok_hosted.get("web_id"),
                "build_id": grok_hosted.get("build_id"),
                "enabled": True,
                "provider": grok_hosted.get("provider"),
                "web_ready": True,
                "build_ready": True,
                "web_status": "ok",
                "build_status": "ok",
                "product_status": grok_hosted.get("product_status"),
            },
            "muse_list": {
                "accounts": [
                    {"id": "acc_b", "label": "B", "enabled": True, "state": "ok", "usable": True, "video_usable": True},
                    {"id": "acc_a", "label": "A", "enabled": True, "state": "ok", "usable": True, "video_usable": True},
                ],
                "product_status": [muse_ok, muse_cool],
            },
        },
        "legacy_home": _home_account(None),
    }


class ProductStatusUiTests(unittest.TestCase):
    def test_six_asset_versions_are_unified(self) -> None:
        html = (UI_DIR / "index.html").read_text(encoding="utf-8")
        versions = {
            name: re.search(rf"/{re.escape(name)}\?v=([^\"']+)", html)
            for name in ("style.css", "history.css", "access.css", "app.js", "history.js", "access.js", "nav.js")
        }
        for name, match in versions.items():
            self.assertIsNotNone(match, f"缺少 {name} 版本号")
        unique = {match.group(1) for match in versions.values()}
        self.assertEqual(unique, {"20261228muse1"})

    def test_home_and_hosting_read_product_status_without_legacy_override(self) -> None:
        fixtures = _build_fixtures()
        self.assertTrue(product_status.surfaces_consistent(fixtures["home"]["vids"]))
        self.assertEqual(fixtures["home"]["pending"]["routing"]["available_accounts"], 0)
        self.assertEqual(fixtures["home"]["disabled"]["routing"]["available_accounts"], 0)
        self.assertTrue(fixtures["hosting"]["grok_account"]["product_status"]["web"]["callable"])
        self.assertFalse(fixtures["hosting"]["grok_account"]["product_status"]["build"]["callable"])
        dumped = json.dumps(fixtures, ensure_ascii=False)
        self.assertNotRegex(dumped, r"(?i)(cookie|password|sso|access_token|refresh_token)")

        with tempfile.TemporaryDirectory() as tmp:
            fixture_path = Path(tmp) / "product_status_ui.json"
            fixture_path.write_text(json.dumps(fixtures, ensure_ascii=False), encoding="utf-8")
            proc = subprocess.run(
                [
                    "node",
                    "-e",
                    NODE_HARNESS,
                    str(UI_DIR / "access.js"),
                    str(UI_DIR / "app.js"),
                    str(fixture_path),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, msg=f"UI 契约测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "legacy_home_response_still_renders_summary",
                "unified_false_zero_null_are_not_overwritten_by_legacy_ok",
                "grok_home_splits_web_build_and_hides_console",
                "google_hosting_keeps_pending_disable_quota_and_cooldown",
                "grok_hosting_uses_channel_product_status",
                "muse_matches_top_level_status_by_stable_key_not_index",
                "legacy_hosting_response_without_product_status_still_works",
                "real_payloads_keep_home_hosting_routing_consistent",
            },
        )


if __name__ == "__main__":
    unittest.main()
