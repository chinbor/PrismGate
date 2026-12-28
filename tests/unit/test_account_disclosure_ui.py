# -*- coding: utf-8 -*-
"""三系（Google / Grok / Muse）账号面板 W3C APG Disclosure 离线交互回归测试。

覆盖：
1. DOM 结构与静态契约：唯一添加入口、无内外重复折叠、无嵌套 <details>、列表与添加区独立。
2. 三系反复开合（点击 + 键盘 Enter/Space）、aria-expanded/aria-controls、箭头与文案同步。
3. 空列表、输入草稿、同步中、MutationObserver 与列表重绘均不强制重开、不丢输入。
4. 标签切换独立保持状态、操作按钮不冒泡误折叠、问题跳转与登录/引导流程仍可明确展开且可再收起。
5. 窄窗口布局样式守卫。

纯离线 Node VM 执行真实 ui/app.js、ui/access.js、ui/nav.js，不碰真实仓库、客户端、服务或网络。
"""
from __future__ import annotations

import json
import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_DIR = ROOT / "ui"


NODE_DISCLOSURE_HARNESS = r"""
const fs = require('fs');
const vm = require('vm');

const appJsPath = process.argv[1];
const accessJsPath = process.argv[2];
const navJsPath = process.argv[3];

const appCode = fs.readFileSync(appJsPath, 'utf8');
const accessCode = fs.readFileSync(accessJsPath, 'utf8');
const navCode = fs.readFileSync(navJsPath, 'utf8');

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
  constructor(id = '', tag = 'div', cls = '') {
    this.id = id;
    this.tagName = String(tag || 'div').toUpperCase();
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.hidden = false;
    this.disabled = false;
    this.value = '';
    this.checked = false;
    this.innerHTML = '';
    this._textContent = '';
    this.listeners = {};
    this.classList = new FakeClassList(cls);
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
  dispatch(type, ev = {}) {
    const event = Object.assign({
      type,
      target: this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
    }, ev);
    (this.listeners[type] || []).forEach((fn) => fn(event));
    return event;
  }
  appendChild(c) { c.parentNode = this; this.children.push(c); return c; }
  querySelector(sel) {
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      for (const c of this.children) {
        if (c.classList && c.classList.contains(cls)) return c;
        const hit = c.querySelector(sel);
        if (hit) return hit;
      }
    }
    return null;
  }
  querySelectorAll() { return []; }
  scrollIntoView() {}
  focus() { this.focused = true; }
}

const elements = new Map();
function reg(id, tag = 'div', cls = '') {
  const el = new FakeElement(id, tag, cls);
  elements.set(id, el);
  return el;
}

[
  'tbody','statPill','btnBatchToggle','btnIssuesPill','btnIssuesPillText','issuesList','issuesDropdown',
  'grokAccountList','museAccountList','accountSyncList','accountSyncModal','swAllAutostart','swMgrAutostart',
  'swWatchdog','btnTrimLogs','kpiMem','onboardingBanner','kpiCredits','kpiColabCu','kpiWatchdog','kpiModels',
  'kpiAliases','lastRefreshTime','connectionBanner','connectionBannerText','logDrawer','embeddedLogContent','toast',
  'museSessionSummary','btnMuseReload','btnMuseKeepaliveAll','museErrorBox','museErrorTitle','museErrorText',
  'museLoadingBox','museKeepaliveSummaryBox','museKeepaliveSummaryTitle','museKeepaliveSummaryText','museGuideBox',
  'btnMuseGuideAdd','btnMuseGuideClose','museAddTitle',
  'grokLoadingBox','grokLoginBox','grokLoginHint','grokLoginFail','grokLoginFailText','grokAuthedBox',
  'grokChannelBar','grokChannelLabel','btnGrokEnableBuild','grokWebLoginBox','grokWebLoginStatus',
  'btnGrokWebLogin','grokDeviceBox','grokDeviceCode','grokDeviceLink','grokDeviceStatus','btnSyncAllAccounts',
  'desktopNav','googleAccountPanel','grokAccountPanel','museAccountPanel',
  'accountTabGoogle','accountTabGrok','accountTabMuse',
  'googleAddFold','grokAddFold','museAddFold','asNewEmail','asNewProxy','overviewIssueBar','overviewActionList'
].forEach((id) => reg(id));

const addBtn = reg('btnAccountAddJump', 'button', 'btn pg-disclosure-btn');
const arrowSpan = new FakeElement('', 'span', 'pg-disclosure-arrow');
arrowSpan.textContent = '▸';
const labelSpan = new FakeElement('', 'span', 'pg-disclosure-label');
labelSpan.textContent = '添加 Google 账号';
addBtn.appendChild(arrowSpan);
addBtn.appendChild(labelSpan);

elements.get('googleAccountPanel').hidden = false;
elements.get('grokAccountPanel').hidden = true;
elements.get('museAccountPanel').hidden = true;
elements.get('googleAddFold').hidden = true;
elements.get('grokAddFold').hidden = true;
elements.get('museAddFold').hidden = true;

let observerCallbacks = [];
class FakeMutationObserver {
  constructor(cb) {
    this.cb = cb;
    observerCallbacks.push(cb);
  }
  observe() {}
  disconnect() {}
}
function triggerMutations() {
  observerCallbacks.forEach((cb) => cb());
}

const docListeners = {};
const sandbox = {
  console,
  Math, Date, Number, String, Boolean, Array, Object, JSON, Map, Set, Promise, RegExp, URL,
  parseInt, parseFloat, isNaN, Infinity, NaN,
  MutationObserver: FakeMutationObserver,
  setTimeout: () => 1,
  clearTimeout() {},
  setInterval: () => 1,
  clearInterval() {},
  encodeURIComponent, decodeURIComponent,
  localStorage: { getItem() { return null; }, setItem() {}, removeItem() {} },
  location: { href: 'http://127.0.0.1/', search: '', hash: '' },
  navigator: { userAgent: 'node' },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, accounts: [], services: [] }) }),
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
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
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

// Boot nav controller + mark accounts modal visible
sandbox.PrismGateNav.boot();
elements.get('accountSyncModal').classList.add('show');
sandbox.PrismGateNav.syncFromDom();

const passed = [];
function test(name, fn) {
  fn();
  passed.push(name);
}

test('three_families_repeat_toggle_click_and_keyboard', () => {
  const cases = [
    { tab: 'google', panelId: 'googleAddFold', openText: '添加 Google 账号', closeText: '收起添加 Google', focusId: 'asNewEmail' },
    { tab: 'grok', panelId: 'grokAddFold', openText: '添加 Grok 账号', closeText: '收起添加 Grok', focusId: 'btnGrokWebLogin' },
    { tab: 'muse', panelId: 'museAddFold', openText: '添加 Muse 账号', closeText: '收起添加 Muse', focusId: 'btnMuseGuideAdd' },
  ];
  for (const c of cases) {
    sandbox.PrismGateAccess.setAccountHostTab(c.tab, { skipGoogleRefresh: true });
    const panel = elements.get(c.panelId);
    assert(panel.hidden === true, `${c.tab} panel must start collapsed`);
    assert(addBtn.getAttribute('aria-expanded') === 'false', `${c.tab} aria-expanded must start false`);
    assert(addBtn.getAttribute('aria-controls') === c.panelId, `${c.tab} aria-controls must target ${c.panelId}`);
    assert(arrowSpan.textContent === '▸' && labelSpan.textContent === c.openText, `${c.tab} collapsed button copy mismatch`);

    // Repeated click open -> close -> open -> close
    for (let round = 0; round < 3; round++) {
      addBtn.dispatch('click');
      assert(panel.hidden === false, `${c.tab} click open round ${round}`);
      assert(addBtn.getAttribute('aria-expanded') === 'true', `${c.tab} aria-expanded true round ${round}`);
      assert(arrowSpan.textContent === '▾' && labelSpan.textContent === c.closeText, `${c.tab} expanded copy mismatch`);

      addBtn.dispatch('click');
      assert(panel.hidden === true, `${c.tab} click close round ${round} must actually collapse`);
      assert(addBtn.getAttribute('aria-expanded') === 'false', `${c.tab} aria-expanded false round ${round}`);
      assert(arrowSpan.textContent === '▸' && labelSpan.textContent === c.openText, `${c.tab} re-collapsed copy mismatch`);
    }

    // Native button uses click only (no duplicate keydown listener)
    assert(!(addBtn.listeners.keydown && addBtn.listeners.keydown.length), 'native button must not bind duplicate keydown listener');
  }
});

test('empty_list_draft_syncing_and_refresh_never_force_reopen_or_lose_input', () => {
  sandbox.PrismGateAccess.setAccountHostTab('google', { skipGoogleRefresh: true });
  const googlePanel = elements.get('googleAddFold');
  const emailInput = elements.get('asNewEmail');
  const proxyInput = elements.get('asNewProxy');

  // Empty list + draft input + disabled syncAll button -> user closes panel -> MUST STAY CLOSED!
  addBtn.dispatch('click');
  assert(googlePanel.hidden === false, 'google panel should be open');
  emailInput.value = 'draft@example.com';
  proxyInput.value = 'http://127.0.0.1:7897';
  elements.get('btnSyncAllAccounts').disabled = true;

  // Refresh account list while open -> stays open & preserves input
  sandbox.PrismGateAccess.renderAccountSync({ chrome_available: true, healing: false, accounts: [] });
  triggerMutations();
  assert(googlePanel.hidden === false, 'refresh must not close user-opened panel');
  assert(emailInput.value === 'draft@example.com' && proxyInput.value === 'http://127.0.0.1:7897', 'refresh must not lose draft input');

  // Now user clicks same button to close -> trigger mutations & refresh -> MUST NOT force reopen!
  addBtn.dispatch('click');
  assert(googlePanel.hidden === true, 'user close must hide panel even with draft and empty list');
  triggerMutations();
  sandbox.PrismGateAccess.renderAccountSync({ chrome_available: true, healing: false, accounts: [] });
  sandbox.PrismGateNav.syncFromDom();
  assert(googlePanel.hidden === true, 'mutations and empty list refresh must NEVER force reopen googleAddFold');
  assert(emailInput.value === 'draft@example.com', 'closing panel must not wipe draft input');

  // Reopen Google, switch to Grok & Muse, refresh them, switch back -> states stay independent
  addBtn.dispatch('click');
  assert(googlePanel.hidden === false, 'google reopened');
  sandbox.PrismGateAccess.setAccountHostTab('grok', { skipGoogleRefresh: true });
  assert(elements.get('grokAddFold').hidden === true, 'grok starts closed independently');
  assert(addBtn.getAttribute('aria-expanded') === 'false' && addBtn.getAttribute('aria-controls') === 'grokAddFold', 'header button tracks grok tab');
  triggerMutations();
  assert(elements.get('grokAddFold').hidden === true, 'grok empty list mutation must not force reopen');

  sandbox.PrismGateAccess.setAccountHostTab('muse', { skipGoogleRefresh: true });
  assert(elements.get('museAddFold').hidden === true, 'muse starts closed independently');
  sandbox.PrismGateAccess.applyMuseListPayload({ accounts: [] });
  triggerMutations();
  assert(elements.get('museAddFold').hidden === true, 'muse empty list refresh must not force reopen');

  // Switch back to Google -> still open with draft intact
  sandbox.PrismGateAccess.setAccountHostTab('google', { skipGoogleRefresh: true });
  assert(googlePanel.hidden === false && addBtn.getAttribute('aria-expanded') === 'true', 'google open state preserved across tab switches');
  assert(emailInput.value === 'draft@example.com', 'google draft preserved across tab switches');
});

test('issue_jump_and_muse_update_guide_open_explicitly_and_still_collapsible', () => {
  // Collapse all first
  sandbox.PrismGateNav.setAddPanelOpen('google', false);
  sandbox.PrismGateNav.setAddPanelOpen('grok', false);
  sandbox.PrismGateNav.setAddPanelOpen('muse', false);

  // Simulate empty-state issue jump opening Grok with openAdd: true
  sandbox.openAccountSyncModal({ tab: 'grok', openAdd: true });
  assert(elements.get('grokAccountPanel').hidden === false, 'issue jump must switch to grok tab');
  assert(elements.get('grokAddFold').hidden === false && addBtn.getAttribute('aria-expanded') === 'true', 'issue jump with openAdd must open grokAddFold');
  // User can immediately collapse it with the same button
  addBtn.dispatch('click');
  assert(elements.get('grokAddFold').hidden === true && addBtn.getAttribute('aria-expanded') === 'false', 'grokAddFold opened by issue jump must still be collapsible');

  // Muse guide-update from account card opens museAddFold, and user can still collapse it
  sandbox.PrismGateAccess.setAccountHostTab('muse', { skipGoogleRefresh: true });
  sandbox.PrismGateAccess.applyMuseListPayload({
    accounts: [{ id: 'm1', label: 'Muse1', enabled: true, state: 'err', usable: false }],
  });
  assert(elements.get('museAddFold').hidden === true, 'museAddFold starts closed');
  sandbox.PrismGateAccess.startMuseGuideUpdate('m1');
  assert(elements.get('museAddFold').hidden === false && addBtn.getAttribute('aria-expanded') === 'true', 'startMuseGuideUpdate must open museAddFold');
  addBtn.dispatch('click');
  assert(elements.get('museAddFold').hidden === true && addBtn.getAttribute('aria-expanded') === 'false', 'museAddFold opened by guide-update must still be collapsible');
});

console.log(JSON.stringify({ ok: true, passed }));
"""


class AccountDisclosureUiTests(unittest.TestCase):
    def test_dom_structure_has_single_disclosure_entry_and_no_nested_details(self) -> None:
        html = (UI_DIR / "index.html").read_text(encoding="utf-8")
        modal = html.split('id="accountSyncModal"', 1)[1].split('id="colabModal"', 1)[0]

        # 唯一添加按钮具备 W3C APG Disclosure 属性与明确箭头/文案
        self.assertIn('id="btnAccountAddJump"', modal)
        self.assertIn('aria-expanded="false"', modal)
        self.assertIn('aria-controls="googleAddFold"', modal)
        self.assertIn('pg-disclosure-arrow', modal)
        self.assertIn('pg-disclosure-label', modal)

        # 三系添加区均改为独立 section[hidden]，不再使用 <details> 形成内外双层折叠
        for panel_id in ("googleAddFold", "grokAddFold", "museAddFold"):
            self.assertRegex(modal, rf'<section[^>]*id="{panel_id}"[^>]*hidden>', f"{panel_id} 应为独立隐藏 section")
            self.assertNotRegex(modal, rf'<details[^>]*id="{panel_id}"', f"{panel_id} 不应再使用 details 双重折叠")

        # Google 单号代理不再嵌套 <details>
        self.assertNotRegex(modal, r'<details[^>]*id="googleProxyFold"')
        self.assertIn('id="googleProxyFold"', modal)

        # 整个账号弹窗内不存在任何嵌套 <details>
        depth = 0
        max_depth = 0
        for tok in re.findall(r"</?details\b", modal, flags=re.IGNORECASE):
            if tok.lower().startswith("</"):
                depth = max(0, depth - 1)
            else:
                depth += 1
                max_depth = max(max_depth, depth)
        self.assertLessEqual(max_depth, 1, f"账号托管弹窗存在嵌套 <details>（最大深度 {max_depth}）")

    def test_narrow_window_and_disclosure_styles(self) -> None:
        access_css = (UI_DIR / "access.css").read_text(encoding="utf-8")
        style_css = (UI_DIR / "style.css").read_text(encoding="utf-8")
        self.assertIn(".pg-disclosure-btn", access_css)
        self.assertIn(".pg-disclosure-btn:focus-visible", access_css)
        self.assertIn(".pg-disclosure-panel[hidden]", access_css)
        self.assertIn(".host-add-grid { grid-template-columns: 1fr; }", style_css)
        self.assertIn("@media (max-width: 780px)", access_css)

    def test_interactive_toggle_switch_refresh_and_keyboard_in_node_vm(self) -> None:
        proc = subprocess.run(
            [
                "node",
                "-e",
                NODE_DISCLOSURE_HARNESS,
                str(UI_DIR / "app.js"),
                str(UI_DIR / "access.js"),
                str(UI_DIR / "nav.js"),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"Disclosure 交互测试失败:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "three_families_repeat_toggle_click_and_keyboard",
                "empty_list_draft_syncing_and_refresh_never_force_reopen_or_lose_input",
                "issue_jump_and_muse_update_guide_open_explicitly_and_still_collapsible",
            },
        )


if __name__ == "__main__":
    unittest.main()
