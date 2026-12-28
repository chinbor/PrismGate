# -*- coding: utf-8 -*-
"""首页与账号托管状态及操作提示一致性离线回归测试。

覆盖：
1. Google 五合一部分失效 + 健康跳过历史标签不误导
2. 续期警告（Google refresh_failed / Muse expiring & renewal_due）
3. Grok Web/Build 需重登、避免单渠道局部失效被全绿掩盖、不显示 Console
4. Muse 插件需重新导入（首页与托管页一致提示 + 按钮高亮 + 统计一致）
5. 空状态与窄窗口适配 + 账号页顶部「添加账号」按当前标签展开对应折叠区

纯离线合成数据 + Node VM 执行真实 ui/app.js、ui/access.js、ui/nav.js，不读取真实账户、不启动服务、不访问网络。
"""
from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

from core import product_status
from core.grok_accounts import _attach_grouped_product_status, _group_accounts
from core.product_status import whitelist_account_status

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"
NOW = 1_800_000_000.0
SVC = {"running": True}


def _iso(seconds: float) -> str:
    return (datetime.fromtimestamp(NOW, UTC) + timedelta(seconds=seconds)).isoformat()


NODE_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const appJsPath = process.argv[1];
const accessJsPath = process.argv[2];
const navJsPath = process.argv[3];
const fixturePath = process.argv[4];

const appCode = fs.readFileSync(appJsPath, 'utf8');
const accessCode = fs.readFileSync(accessJsPath, 'utf8');
const navCode = fs.readFileSync(navJsPath, 'utf8');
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
  constructor(id = '', tag = 'div') {
    this.id = id;
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.value = '';
    this.checked = false;
    this.innerHTML = '';
    this._textContent = '';
    this.listeners = {};
    this.classList = new FakeClassList();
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
  dispatch(type, ev = {}) { (this.listeners[type] || []).forEach((fn) => fn(ev)); }
  appendChild(c) { this.children.push(c); return c; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  scrollIntoView() {}
  focus() { this.focused = true; }
}

const elements = new Map();
function reg(id, tag = 'div') {
  const el = new FakeElement(id, tag);
  elements.set(id, el);
  return el;
}
[
  'tbody','statPill','btnBatchToggle','btnIssuesPill','btnIssuesPillText','issuesList','issuesDropdown',
  'grokAccountList','museAccountList','accountSyncList','accountSyncModal','swAllAutostart','swMgrAutostart',
  'swWatchdog','btnTrimLogs','kpiMem','onboardingBanner','kpiCredits','kpiColabCu','kpiWatchdog','kpiModels',
  'kpiAliases','lastRefreshTime','connectionBanner','connectionBannerText','logDrawer','embeddedLogContent','toast',
  'museSessionSummary','btnMuseReload','btnMuseKeepaliveAll','museErrorBox','museErrorTitle','museErrorText',
  'museLoadingBox','museKeepaliveSummaryBox','museKeepaliveSummaryTitle','museKeepaliveSummaryText',
  'grokLoadingBox','grokLoginBox','grokLoginHint','grokLoginFail','grokLoginFailText','grokAuthedBox',
  'grokChannelBar','grokChannelLabel','btnGrokEnableBuild','grokWebLoginBox','grokWebLoginStatus',
  'btnGrokWebLogin','grokDeviceBox','grokDeviceCode','grokDeviceLink','grokDeviceStatus','btnSyncAllAccounts',
  'desktopNav','btnAccountAddJump','googleAccountPanel','grokAccountPanel','museAccountPanel',
  'googleAddFold','grokAddFold','museAddFold','asNewEmail','btnMuseGuideAdd','overviewIssueBar','overviewActionList'
].forEach((id) => reg(id));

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
    body: new FakeElement('body', 'body'),
    documentElement: new FakeElement('html', 'html'),
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    createElement(tag) { return new FakeElement('', tag); },
  },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext('window.addEventListener = function(){}; window.removeEventListener = function(){};', sandbox);
vm.runInContext(appCode, sandbox, { filename: 'app.js' });
vm.runInContext(accessCode, sandbox, { filename: 'access.js' });
vm.runInContext(navCode, sandbox, { filename: 'nav.js' });

const passed = [];
function test(name, fn) {
  fn();
  passed.push(name);
}

test('google_partial_failure_consistent_and_no_skipped_healthy_green', () => {
  const ps = fixtures.google_partial_flow;
  const home = sandbox.describeHomeProductStatus({ id: 'flow2api' }, { state: 'ok', summary: '2/2 在线', product_status: ps });
  assert(home.state === 'warn', 'partial failure must be warn, not ok');
  assert(home.text.includes('1/2 可用') && home.text.includes('部分失效'), 'home text must show 1/2 可用 and 部分失效, got: ' + home.text);

  const issues = sandbox.collectHomeIssues({
    services: [{ id: 'flow2api', name: 'Flow2API', running: true, account: { state: 'ok', summary: '2/2 在线', product_status: ps } }],
  }, null);
  assert(issues.length === 1 && issues[0].title.includes('部分账号失效'), 'home issue must identify partial failure');

  const api = sandbox.PrismGateAccess;
  api.renderAccountSync({
    chrome_available: true,
    healing: false,
    accounts: [{
      email: 'partial@example.com',
      tier: 'Pro',
      profile_ready: true,
      live_status: 'ok',
      last_sync_at: 1799999000,
      last_success_at: 1799999000,
      gateways: {
        flow2api: {
          enabled: true,
          state: 'ok',
          label: '正常',
          sync_status: 'ok',
          sync_outcome: 'skipped_healthy',
          product_status: fixtures.google_expired_acc,
        },
      },
    }],
  });
  const accHtml = elements.get('accountSyncList').innerHTML;
  assert(accHtml.includes('data-pg-live-state="err"'), 'expired account row must be err');
  assert(accHtml.includes('pg-badge pg-badge-err'), 'expired account must render red badge');
  assert(accHtml.includes('已过期') || accHtml.includes('凭据失效'), 'expired account badge must not be generic 不可用');
  assert(accHtml.includes('上次动作：健康跳过（历史）'), 'skipped_healthy must be marked historical when expired');
});

test('renewal_warnings_consistent_between_home_and_hosting', () => {
  const flowPs = fixtures.google_renewal_flow;
  const flowHome = sandbox.describeHomeProductStatus({ id: 'flow2api' }, { state: 'ok', summary: '1/1 在线', product_status: flowPs });
  assert(flowHome.state === 'warn', 'renewal warning must be warn');
  assert(flowHome.text.includes('续期告警'), 'flow home must show 续期告警, got: ' + flowHome.text);

  const flowIssues = sandbox.collectHomeIssues({
    services: [{ id: 'flow2api', name: 'Flow2API', running: true, account: { state: 'ok', summary: '1/1 在线', product_status: flowPs } }],
  }, null);
  assert(flowIssues.length === 1 && flowIssues[0].title.includes('续期告警'), 'flow issue must show 续期告警');
  assert(!flowIssues[0].title.includes('部分可用'), 'renewal warning must not be mislabeled as 部分可用');

  const api = sandbox.PrismGateAccess;
  const flowHost = api.classifyGatewayLiveHealth({ state: 'ok', label: '正常', product_status: fixtures.google_renewal_acc }, true);
  assert(flowHost.state === 'warn' && flowHost.badgeText.includes('续期告警'), 'google hosting must show 续期告警');

  const musePs = fixtures.muse_expiring;
  const museHome = sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'ok', summary: '1/1 就绪', product_status: musePs });
  assert(museHome.state === 'warn' && museHome.text.includes('临期需保活'), 'muse home must show 临期需保活, got: ' + museHome.text);

  const museIssues = sandbox.collectHomeIssues({
    services: [{ id: 'muse2api', name: 'Muse2API', running: true, account: { state: 'ok', summary: '1/1 就绪', product_status: musePs } }],
  }, null);
  assert(museIssues.length === 1 && museIssues[0].title.includes('临期需保活'), 'muse issue must show 临期需保活');

  api.applyMuseListPayload({
    accounts: [{ id: 'm-exp', label: 'MuseExp', enabled: true, state: 'ok', usable: true, video_usable: true }],
    product_status: [fixtures.muse_expiring_acc],
  });
  const mAcc = api.getState().museAccounts.find((a) => a.id === 'm-exp');
  const mHealth = api.classifyMuseHealth(mAcc, 1800000000);
  assert(mHealth.state === 'warn' && mHealth.badgeText === '临期告警', 'muse hosting must not label expiring account as 正常, got: ' + mHealth.badgeText);
  assert(mHealth.expiryBadgeHtml.includes('临期'), 'muse hosting must show expiry badge');
  const sumText = elements.get('museSessionSummary').textContent;
  assert(sumText.includes('正常 0') && sumText.includes('异常/告警 1'), 'muse toolbar summary must follow unified health, got: ' + sumText);
});

test('grok_reauth_no_all_green_misleading_and_no_console', () => {
  // Web has 1 ok + 1 reauth, Build has 1 ok, Console injected -> MUST NOT be all green!
  const grokPartial = fixtures.grok_web_partial_reauth;
  const homePartial = sandbox.describeHomeProductStatus({ id: 'grok2api' }, { state: 'ok', summary: 'Console 可用', product_status: grokPartial });
  assert(homePartial.state === 'warn', 'grok with partial web reauth must NOT be all-green ok, got: ' + homePartial.state);
  assert(homePartial.text.includes('Web 1 可用(含需重登)') && homePartial.text.includes('Build 1 可用'), 'grok home text mismatch: ' + homePartial.text);
  assert(!/console/i.test(homePartial.text), 'console must never appear');

  const partialIssues = sandbox.collectHomeIssues({
    services: [{ id: 'grok2api', name: 'Grok2API', running: true, account: { state: 'ok', summary: 'Console 可用', product_status: grokPartial } }],
  }, null);
  assert(partialIssues.length === 1 && partialIssues[0].title.includes('需重新登录') && partialIssues[0].actionLabel === '去重登', 'grok partial reauth must surface re-login issue');

  // Web ok, Build needs reauth
  const grokBuildReauth = fixtures.grok_build_reauth;
  const homeBuild = sandbox.describeHomeProductStatus({ id: 'grok2api' }, { state: 'ok', summary: 'Web 1/1', product_status: grokBuildReauth });
  assert(homeBuild.state === 'warn' && homeBuild.text.includes('Web 1 可用') && homeBuild.text.includes('Build 需重登'), 'grok build reauth text mismatch: ' + homeBuild.text);

  // Both Web and Build need reauth -> err severity even if legacy acc.state was ok
  const grokAllReauth = fixtures.grok_all_reauth;
  const allIssues = sandbox.collectHomeIssues({
    services: [{ id: 'grok2api', name: 'Grok2API', running: true, account: { state: 'ok', summary: 'ok', product_status: grokAllReauth } }],
  }, null);
  assert(allIssues.length === 1 && allIssues[0].severity === 'err' && allIssues[0].title.includes('需重新登录'), 'grok all reauth must be err severity');

  // Hosting page consistency
  const api = sandbox.PrismGateAccess;
  const buildCh = api.classifyGrokChannelState(fixtures.grok_hosted_build_reauth, 'build');
  assert(buildCh.state === 'err' && buildCh.rowText === '需重登', 'grok hosting build channel must show 需重登, got: ' + buildCh.rowText);
});

test('muse_expired_needs_extension_reimport_consistent', () => {
  const museExp = fixtures.muse_expired;
  const home = sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'ok', summary: '1/1 就绪', product_status: museExp });
  assert(home.state === 'err' && home.text.includes('需插件重导'), 'muse expired home must show 需插件重导, got: ' + home.text);

  const issues = sandbox.collectHomeIssues({
    services: [{ id: 'muse2api', name: 'Muse2API', running: true, account: { state: 'ok', summary: '1/1 就绪', product_status: museExp } }],
  }, null);
  assert(issues.length === 1 && issues[0].severity === 'err' && issues[0].title.includes('需插件重新导入') && issues[0].actionLabel === '去重导', 'muse expired issue must prompt extension re-import');

  const api = sandbox.PrismGateAccess;
  api.applyMuseListPayload({
    accounts: [{ id: 'm-dead', label: 'MuseDead', enabled: true, state: 'ok', usable: true, video_usable: true }],
    product_status: [fixtures.muse_expired_acc],
  });
  const mAcc = api.getState().museAccounts.find((a) => a.id === 'm-dead');
  const health = api.classifyMuseHealth(mAcc, 1800000000);
  assert(health.state === 'err' && (health.badgeText === '已过期' || health.badgeText === '需插件重导') && health.detailText.includes('浏览器扩展重新导入'), 'muse hosting must show extension re-import prompt, got: ' + JSON.stringify(health));
  const html = elements.get('museAccountList').innerHTML;
  assert(html.includes('btn-primary" data-pg-muse-action="guide-update"'), 'muse expired card must highlight 更新登录 as primary action');
});

test('empty_states_and_nav_add_jump_per_tab', () => {
  const emptyGoogle = sandbox.describeHomeProductStatus({ id: 'flow2api' }, { state: 'err', summary: '', product_status: fixtures.google_empty });
  assert(emptyGoogle.kind === 'empty' && emptyGoogle.text === '未添加账号', 'empty google home must say 未添加账号');
  const emptyMuse = sandbox.describeHomeProductStatus({ id: 'muse2api' }, { state: 'err', summary: '', product_status: fixtures.muse_empty });
  assert(emptyMuse.kind === 'empty' && emptyMuse.text.includes('未添加账号'), 'empty muse home must say 未添加账号');
  const emptyGrok = sandbox.describeHomeProductStatus({ id: 'grok2api' }, { state: 'err', summary: '', product_status: fixtures.grok_empty });
  assert(emptyGrok.kind === 'empty' && emptyGrok.text === '未添加账号', 'empty grok home must say 未添加账号');

  const emptyIssues = sandbox.collectHomeIssues({
    services: [
      { id: 'flow2api', name: 'Flow2API', running: true, account: { state: 'err', summary: '', product_status: fixtures.google_empty } },
      { id: 'grok2api', name: 'Grok2API', running: true, account: { state: 'err', summary: '', product_status: fixtures.grok_empty } },
      { id: 'muse2api', name: 'Muse2API', running: true, account: { state: 'err', summary: '', product_status: fixtures.muse_empty } },
    ],
  }, null);
  assert(emptyIssues.length === 3 && emptyIssues.every((it) => it.type === 'account_empty' && it.actionLabel === '添加账号'), 'empty gateways must emit account_empty issues, not credential errors');

  // Test nav.js btnAccountAddJump opens active tab's disclosure panel
  const nav = sandbox.createPrismGateNavController({ window: sandbox, document: sandbox.document, MutationObserver: null, setTimeout: (fn) => fn() });
  nav.boot();
  elements.get('googleAccountPanel').hidden = true;
  elements.get('grokAccountPanel').hidden = false;
  elements.get('museAccountPanel').hidden = true;
  elements.get('grokAddFold').hidden = true;
  elements.get('btnAccountAddJump').dispatch('click');
  assert(elements.get('grokAddFold').hidden === false, 'btnAccountAddJump on Grok tab must open grokAddFold');

  elements.get('grokAccountPanel').hidden = true;
  elements.get('museAccountPanel').hidden = false;
  elements.get('museAddFold').hidden = true;
  elements.get('btnAccountAddJump').dispatch('click');
  assert(elements.get('museAddFold').hidden === false, 'btnAccountAddJump on Muse tab must open museAddFold');
});

console.log(JSON.stringify({ ok: true, passed }));
"""


def _build_fixtures() -> dict:
    google_partial_flow = product_status.judge_from_raw_records(
        "flow2api",
        [
            {
                "id": "g-ok",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "success",
                "credits": 10,
            },
            {
                "id": "g-exp",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(-300),
                "last_st_refresh_result": "failed",
                "credits": 10,
            },
        ],
        service=SVC,
        now=NOW,
    )
    google_expired_acc = whitelist_account_status(google_partial_flow["accounts"][1])

    google_renewal_flow = product_status.judge_from_raw_records(
        "flow2api",
        [
            {
                "id": "g-warn",
                "is_active": 1,
                "at": "present",
                "at_expires": _iso(3600),
                "last_st_refresh_result": "failed",
                "credits": 10,
            },
        ],
        service=SVC,
        now=NOW,
    )
    google_renewal_acc = whitelist_account_status(google_renewal_flow["accounts"][0])

    muse_expiring = product_status.judge_from_raw_records(
        "muse2api",
        [
            {
                "id": "m-exp",
                "enabled": True,
                "ok": True,
                "essential_ok": True,
                "cookie_count": 4,
                "expires_at": int(NOW + 12 * 3600),
            },
        ],
        service=SVC,
        now=NOW,
        cookie_warn_days=2.0,
    )
    muse_expiring_acc = whitelist_account_status(muse_expiring["accounts"][0])

    muse_expired = product_status.judge_from_raw_records(
        "muse2api",
        [
            {
                "id": "m-dead",
                "enabled": True,
                "ok": False,
                "essential_ok": False,
                "cookie_count": 0,
                "expires_at": int(NOW - 3600),
            },
        ],
        service=SVC,
        now=NOW,
    )
    muse_expired_acc = whitelist_account_status(muse_expired["accounts"][0])

    grok_web_partial_reauth = product_status.judge_grok_channels_from_raw(
        [
            {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
            {"id": "11", "provider": "grok_web", "enabled": True, "authStatus": "reauthRequired", "needs_reauth": True},
            {"id": "12", "provider": "grok_build", "enabled": True, "authStatus": "active"},
            {"id": "99", "provider": "grok_console", "enabled": True, "authStatus": "active"},
        ],
        service=SVC,
        now=NOW,
    )
    grok_build_reauth = product_status.judge_grok_channels_from_raw(
        [
            {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "active"},
            {"id": "12", "provider": "grok_build", "enabled": True, "authStatus": "reauthRequired", "needs_reauth": True},
        ],
        service=SVC,
        now=NOW,
    )
    grok_all_reauth = product_status.judge_grok_channels_from_raw(
        [
            {"id": "10", "provider": "grok_web", "enabled": True, "authStatus": "reauthRequired", "needs_reauth": True},
            {"id": "12", "provider": "grok_build", "enabled": True, "authStatus": "reauthRequired", "needs_reauth": True},
        ],
        service=SVC,
        now=NOW,
    )
    grok_raw_hosted = [
        {"id": "10", "provider": "web", "enabled": True, "status": "ok", "authStatus": "active", "linked_ids": ["12"]},
        {"id": "12", "provider": "build", "enabled": True, "status": "expired", "authStatus": "reauthRequired", "needs_reauth": True, "linked_ids": ["10"]},
    ]
    grok_hosted = _attach_grouped_product_status(_group_accounts(grok_raw_hosted), grok_raw_hosted)[0]

    google_empty = product_status.judge_from_raw_records("flow2api", [], service=SVC, now=NOW)
    muse_empty = product_status.judge_from_raw_records("muse2api", [], service=SVC, now=NOW)
    grok_empty = product_status.judge_grok_channels_from_raw([], service=SVC, now=NOW)

    return {
        "google_partial_flow": google_partial_flow,
        "google_expired_acc": google_expired_acc,
        "google_renewal_flow": google_renewal_flow,
        "google_renewal_acc": google_renewal_acc,
        "muse_expiring": muse_expiring,
        "muse_expiring_acc": muse_expiring_acc,
        "muse_expired": muse_expired,
        "muse_expired_acc": muse_expired_acc,
        "grok_web_partial_reauth": grok_web_partial_reauth,
        "grok_build_reauth": grok_build_reauth,
        "grok_all_reauth": grok_all_reauth,
        "grok_hosted_build_reauth": {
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
        "google_empty": google_empty,
        "muse_empty": muse_empty,
        "grok_empty": grok_empty,
    }


class HomeHostingStatusConsistencyTests(unittest.TestCase):
    def test_home_and_hosting_consistency_across_priority_scenarios(self) -> None:
        fixtures = _build_fixtures()
        self.assertIn("expired", fixtures["google_partial_flow"]["alerts"])
        self.assertIn("refresh_failed", fixtures["google_renewal_flow"]["alerts"])
        self.assertIn("expiring", fixtures["muse_expiring"]["alerts"])
        self.assertIn("reauth_required", fixtures["grok_web_partial_reauth"]["products"]["grok_web"]["alerts"])
        self.assertNotIn("grok_console", fixtures["grok_web_partial_reauth"]["products"])

        with tempfile.TemporaryDirectory() as tmp:
            fixture_path = Path(tmp) / "consistency.json"
            fixture_path.write_text(json.dumps(fixtures, ensure_ascii=False), encoding="utf-8")
            proc = subprocess.run(
                [
                    "node",
                    "-e",
                    NODE_HARNESS,
                    str(UI_DIR / "app.js"),
                    str(UI_DIR / "access.js"),
                    str(UI_DIR / "nav.js"),
                    str(fixture_path),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                timeout=30,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, msg=f"回归测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "google_partial_failure_consistent_and_no_skipped_healthy_green",
                "renewal_warnings_consistent_between_home_and_hosting",
                "grok_reauth_no_all_green_misleading_and_no_console",
                "muse_expired_needs_extension_reimport_consistent",
                "empty_states_and_nav_add_jump_per_tab",
            },
        )

    def test_narrow_window_layout_guards(self) -> None:
        style_css = (UI_DIR / "style.css").read_text(encoding="utf-8")
        access_css = (UI_DIR / "access.css").read_text(encoding="utf-8")
        self.assertIn("@media (max-width: 760px)", style_css)
        self.assertIn(".overview-action-item .btn", style_css)
        self.assertIn(".pg-gw-live,\n  .pg-gw-time,\n  .pg-gw-retry-cell", access_css)


if __name__ == "__main__":
    unittest.main()
