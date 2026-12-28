# -*- coding: utf-8 -*-
"""桌面导航、概览压缩与账号页布局的静态契约测试。"""
import json
import re
import subprocess
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parents[2]
UI_DIR = BASE_DIR / "ui"


class NavUiStaticContractTests(unittest.TestCase):
    def setUp(self):
        self.html = (UI_DIR / "index.html").read_text(encoding="utf-8")
        self.css = (UI_DIR / "style.css").read_text(encoding="utf-8")
        self.access_css = (UI_DIR / "access.css").read_text(encoding="utf-8")

    def test_five_desktop_entries_are_the_visible_account_and_settings_entry(self):
        self.assertIn('id="desktopNav"', self.html)
        self.assertIn('aria-label="主导航"', self.html)
        for label, view in (
            ("概览", "overview"),
            ("账号", "accounts"),
            ("任务与作品", "tasks"),
            ("模型", "models"),
            ("设置", "settings"),
        ):
            self.assertIn(f'data-view="{view}"', self.html)
            self.assertIn(f">{label}</button>", self.html)
        self.assertIn('id="btnAccountSyncTop"', self.html)
        self.assertIn('id="btnAlertSettings"', self.html)
        self.assertIn('data-view="accounts"', self.html)
        self.assertIn('data-view="settings"', self.html)
        self.assertNotIn("账号托管</span>", self.html)
        self.assertNotIn("当前位置", self.html)
        self.assertNotIn("Grok 仅开放 Web / Build", self.html)

    def test_overview_keeps_one_summary_and_issue_bar(self):
        for token in (
            'id="overviewIssueBar"',
            'id="overviewActionList"',
            'id="summaryStrip"',
            'id="tbody"',
            'id="btnOpsMenu"',
            ">更多</span>",
        ):
            self.assertIn(token, self.html)
        self.assertNotIn("Grok Console", self.html)
        self.assertIn('id="v1ApiKey"', self.html)
        self.assertIn('data-masked="true"', self.html)

    def test_account_page_list_first_and_add_form_folded(self):
        google = self.html.split('id="googleAccountPanel"', 1)[1].split('id="grokAccountPanel"', 1)[0]
        self.assertLess(google.index('id="accountSyncList"'), google.index('id="googleAddFold"'))
        self.assertIn('id="googleProxyFold"', google)
        self.assertIn('id="googleHelpFold"', google)
        self.assertIn(".host-add-fold", self.access_css)
        self.assertIn("#accountSyncModal .host-acc-list", self.access_css)
        self.assertIn('id="btnAccountAddJump"', self.html)
        self.assertIn(".pg-acc-compact", self.access_css)
        self.assertIn(".pg-acc-detail", self.access_css)

    def test_account_help_entries_are_first_and_collapsed_by_default(self):
        google = self.html.split('id="googleAccountPanel"', 1)[1].split('id="grokAccountPanel"', 1)[0]
        grok = self.html.split('id="grokAccountPanel"', 1)[1].split('id="museAccountPanel"', 1)[0]
        muse = self.html.split('id="museAccountPanel"', 1)[1].split('id="v1Overlay"', 1)[0]
        self.assertLess(google.index('id="googleHelpFold"'), google.index('id="accountSyncList"'))
        self.assertLess(google.index('id="accountSyncList"'), google.index('id="googleAddFold"'))
        self.assertLess(grok.index("Grok 多账号怎么用"), grok.index('id="grokAccountList"'))
        self.assertLess(muse.index("Muse 多账号怎么用"), muse.index('id="museAccountList"'))
        for panel, marker in (
            (google, 'id="googleHelpFold"'),
            (grok, "Grok 多账号怎么用"),
            (muse, "Muse 多账号怎么用"),
        ):
            details_at = panel.rfind("<details", 0, panel.index(marker))
            self.assertGreaterEqual(details_at, 0)
            tag = panel[details_at:panel.index(">", details_at) + 1]
            self.assertNotRegex(tag, r"\bopen\b")
            self.assertIn("ui-collapse", tag)

    def test_original_entry_ids_and_four_asset_versions_stay_in_sync(self):
        for dom_id in (
            "btnAccountSyncTop",
            "btnV1Gateway",
            "btnAlertSettings",
            "btnPreflight",
            "btnOpsMenu",
            "accountSyncModal",
            "v1Overlay",
            "alertSettingsModal",
        ):
            self.assertIn(f'id="{dom_id}"', self.html)
        versions = {
            "style.css": re.search(r'/style\.css\?v=([^"\']+)', self.html),
            "history.css": re.search(r'/history\.css\?v=([^"\']+)', self.html),
            "access.css": re.search(r'/access\.css\?v=([^"\']+)', self.html),
            "app.js": re.search(r'/app\.js\?v=([^"\']+)', self.html),
            "history.js": re.search(r'/history\.js\?v=([^"\']+)', self.html),
            "access.js": re.search(r'/access\.js\?v=([^"\']+)', self.html),
            "nav.js": re.search(r'/nav\.js\?v=([^"\']+)', self.html),
        }
        for name, match in versions.items():
            self.assertIsNotNone(match, f"缺少 {name} 版本号")
        unique = {match.group(1) for match in versions.values()}
        self.assertEqual(len(unique), 1, f"七资源版本应同步，实际为 {unique}")
        self.assertNotIn("20261225nav7", unique, "迁移导航控制器后版本应高于旧 nav7 缓存")
        self.assertNotIn("20261225ps3", unique, "拆分 nav.js 后版本应高于旧 ps3 缓存")
        self.assertNotIn("20261225ps4", unique, "设置备份文案与字段对齐后版本应高于旧 ps4 缓存")
        self.assertNotIn("20261225ps5", unique, "账号托管动作消歧后版本应高于旧 ps5 缓存")
        self.assertNotIn("20261225ps6", unique, "Grok Build 刷新状态展示后版本应高于旧 ps6 缓存")
        self.assertNotIn("20261225ps7", unique, "Google 核实与局部重试标志互斥修复后版本应高于旧 ps7 缓存")

    def test_nav_css_focus_theme_and_compact_desktop(self):
        for token in (
            ".desktop-nav-item:focus-visible",
            ".desktop-nav-item.is-active",
            "body.pg-nav-page #accountSyncModal.show",
            "--pg-chrome-top",
            ".main-stage",
            "@media (max-height: 720px)",
            "--focus-ring:",
        ):
            self.assertIn(token, self.css)
        hist_css = (UI_DIR / "history.css").read_text(encoding="utf-8")
        hist_js = (UI_DIR / "history.js").read_text(encoding="utf-8")
        self.assertIn("pgHistStatusChips", hist_js)
        self.assertIn("pgHistMoreFilters", hist_js)
        self.assertIn(".pg-hist-status-chips", hist_css)
        self.assertIn('body[data-pg-entry="tasks"] .v1-ops-drawer', hist_css)
        self.assertIn('id="v1ServiceFilter"', self.html)
        self.assertIn('body[data-pg-entry="models"] .v1-tabs', hist_css)
        self.assertNotIn("<strong>添加 Google 账号</strong>", self.html)
        self.assertIn('id="settingsGroupCommon"', self.html)
        self.assertIn('id="settingsGroupBoot"', self.html)
        self.assertIn('id="settingsGroupNotify"', self.html)
        self.assertIn('id="settingsGroupAdvanced"', self.html)
        self.assertIn('class="ui-check pg-model-rec"', self.html)
        self.assertIn(".settings-page-body", self.css)
        self.assertIn(".pg-model-rec", self.css)
        self.assertIn(".settings-actions-bar", self.css)
        self.assertIn(".switch-input", self.css)
        self.assertIn(".v1-cat-btn", self.css)
        self.assertNotRegex(self.css, r"\.v1-cat-btn\s*\{[^}]*background:\s*#fff")

    def test_account_hosting_action_wording_disambiguates_probe_vs_renewal(self):
        access_js = (UI_DIR / "access.js").read_text(encoding="utf-8")
        # 禁止展示 Console
        self.assertNotIn("Grok Console", self.html)
        grok_panel = self.html.split('id="grokAccountPanel"', 1)[1].split('id="museAccountPanel"', 1)[0]
        self.assertNotIn("Console", grok_panel)
        # Google：只更新所选且需更新的目标，已健康跳过
        self.assertIn("更新已勾选且需更新的目标，已健康的目标会自动跳过", self.html)
        self.assertIn("仅同步已勾选且需更新的目标，已健康的目标会自动跳过", access_js)
        # Grok：Web 仅刷新额度（不续期），Build 刷新令牌，需设备授权时明确提示
        self.assertIn("对 Web 仅刷新额度（不续期），对 Build 仅刷新令牌", grok_panel)
        self.assertIn("需设备授权", grok_panel)
        self.assertIn("仅刷新 Build 令牌；如令牌失效需重新设备授权", access_js)
        self.assertIn("仅刷新 Web 额度，不续期；会话失效请点「重新登录」", access_js)
        # Muse：检测可用性（探活，不承诺不续期）、尝试续期（延长有效会话）、插件重导（失效重导）区分清楚
        muse_panel = self.html.split('id="museAccountPanel"', 1)[1].split('id="v1Overlay"', 1)[0]
        self.assertIn("「检测可用性」会真实探活（可能附带保活/刷新会话，不承诺不续期）", muse_panel)
        self.assertIn("「尝试续期 / 全部尝试续期」用于延长仍有效会话", muse_panel)
        self.assertIn("通过扩展重新导入", muse_panel)
        self.assertIn("不承诺不续期", access_js)
        self.assertIn("对当前仍有效会话尝试续期保活；不会自动重登，已失效需通过扩展重新授权", access_js)
        self.assertIn("打开扩展重新授权引导（不会自动重登）", access_js)

    def test_nav_controller_extracted_out_of_index_html_with_minimal_init(self):
        nav_js_path = UI_DIR / "nav.js"
        self.assertTrue(nav_js_path.is_file(), "应存在独立脚本 ui/nav.js")
        nav_js = nav_js_path.read_text(encoding="utf-8")
        app_js = (UI_DIR / "app.js").read_text(encoding="utf-8")
        self.assertIn("function createPrismGateNavController(", nav_js)
        self.assertIn("root.PrismGateNav = defaultController;", nav_js)
        self.assertNotIn("function createPrismGateNavController(", app_js)
        self.assertNotIn("root.PrismGateNav = defaultController;", app_js)
        self.assertIn('<script src="/nav.js?v=', self.html)
        self.assertLess(self.html.index('/ops.js?v='), self.html.index('/nav.js?v='))
        self.assertIn("window.PrismGateNav.init()", self.html)
        self.assertIn("请重启 PrismGate 管家后刷新页面", self.html)
        for moved_symbol in (
            "function compactAccountCards()",
            "function polishModelsPage()",
            "new MutationObserver(",
        ):
            self.assertNotIn(moved_symbol, self.html)
            self.assertIn(moved_symbol if moved_symbol != "new MutationObserver(" else "new ObserverCtor(", nav_js)
        tail = self.html.rsplit('<script src="/nav.js', 1)[1]
        inline_match = re.search(r"<script>([\s\S]*?)</script>", tail)
        self.assertIsNotNone(inline_match, "index.html 末尾应保留最小初始化与失败提示入口")
        non_empty_lines = [ln for ln in inline_match.group(1).splitlines() if ln.strip()]
        self.assertLessEqual(len(non_empty_lines), 16, f"末尾内联脚本应保持精简，实际 {len(non_empty_lines)} 行")
        # 打包覆盖验证：PyInstaller 以 --add-data "ui;ui" 整目录打入 ui/，包含 ui/nav.js
        release_wf = (BASE_DIR / ".github" / "workflows" / "release-windows.yml").read_text(encoding="utf-8")
        self.assertIn('--add-data "ui;ui"', release_wf)
        self.assertEqual(nav_js_path.parent.resolve(), UI_DIR.resolve())

    def test_nav_controller_node_sandbox_behavior_and_zero_auto_boot(self):
        script = r"""
const fs = require('fs');
const vm = require('vm');
const navSource = fs.readFileSync(process.argv[1], 'utf8');

const ctx = {
  window: {},
  Promise,
  Array,
  Object,
  String,
  RegExp,
  setTimeout: (fn) => fn(),
};
ctx.window = ctx;
ctx.globalThis = ctx;
vm.runInNewContext(navSource, ctx);

if (!ctx.PrismGateNav || typeof ctx.createPrismGateNavController !== 'function') {
  throw new Error('nav controller not exported');
}
if (ctx.PrismGateNav.getState().booted !== false) {
  throw new Error('default controller must not auto-boot on script load');
}

class FakeClassList {
  constructor(list = []) { this._s = new Set(list); }
  add(c) { this._s.add(c); }
  remove(c) { this._s.delete(c); }
  contains(c) { return this._s.has(c); }
  toggle(c, force) {
    if (force === undefined) {
      if (this._s.has(c)) { this._s.delete(c); return false; }
      this._s.add(c); return true;
    }
    if (force) this._s.add(c); else this._s.delete(c);
    return !!force;
  }
}
class FakeEl {
  constructor(id = '', attrs = {}) {
    this.id = id;
    this.classList = new FakeClassList();
    this.dataset = {};
    this.attributes = Object.assign({}, attrs);
    this.listeners = {};
    this.textContent = '';
    this.innerHTML = '';
    this.hidden = false;
    this.checked = true;
    this.open = false;
    this.children = [];
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
  dispatch(ev, payload = {}) {
    (this.listeners[ev] || []).forEach((fn) => fn(payload));
  }
  querySelectorAll(sel) {
    if (sel === '.desktop-nav-item') return this.children;
    return [];
  }
  querySelector() { return null; }
  focus() { doc.activeElement = this; }
}

const byId = new Map();
const reg = (id, attrs) => { const e = new FakeEl(id, attrs); byId.set(id, e); return e; };
const body = reg('body');
const nav = reg('desktopNav');
const views = ['overview', 'accounts', 'tasks', 'models', 'settings'];
const navBtns = views.map((v) => {
  const b = new FakeEl('nav-' + v, { 'data-view': v });
  b.closest = (sel) => (sel === '.desktop-nav-item' ? b : null);
  return b;
});
nav.children = navBtns;
const btnGateway = reg('btnV1Gateway');
const v1Title = reg('v1ModalTitle');
const v1Close = reg('btnV1PageClose');
const rec = reg('v1OnlyRecommended');
const modals = {
  accountSyncModal: reg('accountSyncModal'),
  v1Overlay: reg('v1Overlay'),
  alertSettingsModal: reg('alertSettingsModal'),
  adminAuthModal: reg('adminAuthModal'),
};

const doc = {
  readyState: 'complete',
  body,
  activeElement: null,
  getElementById: (id) => byId.get(id) || null,
  querySelector: (sel) => (sel === '.desktop-nav-item[data-view="overview"]' ? navBtns[0] : null),
  querySelectorAll: () => [],
  addEventListener: () => {},
};

const calls = [];
let blockSettingsClose = false;
const win = {
  document: doc,
  openAccountSyncModal: () => { calls.push('openAccountSyncModal'); modals.accountSyncModal.classList.add('show'); },
  openAlertSettingsModal: () => { calls.push('openAlertSettingsModal'); modals.alertSettingsModal.classList.add('show'); },
  openV1Gateway: () => { calls.push('openV1Gateway'); modals.v1Overlay.classList.add('show'); },
  switchV1Tab: (t) => calls.push('switchV1Tab:' + t),
  renderV1Models: () => calls.push('renderV1Models'),
  PrismGateHistory: { open: () => calls.push('history.open') },
  closeModal: (id) => {
    calls.push('closeModal:' + id);
    if (id === 'alertSettingsModal' && blockSettingsClose) return false;
    if (modals[id]) modals[id].classList.remove('show');
    return true;
  },
};

const ctrl = ctx.createPrismGateNavController({ window: win, document: doc, MutationObserver: null, setTimeout: (fn) => fn() });
ctrl.init();
ctrl.init(); // idempotent

(async () => {
  const results = {};
  results.initial = { state: ctrl.getState(), view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry') };

  // 键盘导航焦点
  navBtns[0].focus();
  nav.dispatch('keydown', { key: 'ArrowRight', preventDefault() {} });
  results.focusAfterRight = doc.activeElement.getAttribute('data-view');
  nav.dispatch('keydown', { key: 'End', preventDefault() {} });
  results.focusAfterEnd = doc.activeElement.getAttribute('data-view');
  nav.dispatch('keydown', { key: 'Home', preventDefault() {} });
  results.focusAfterHome = doc.activeElement.getAttribute('data-view');

  // 五页切换
  ctrl.openView('accounts');
  await Promise.resolve();
  results.accounts = { view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry'), navPage: body.classList.contains('pg-nav-page') };

  ctrl.openView('tasks');
  await Promise.resolve();
  results.tasks = { view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry'), title: v1Title.textContent, close: v1Close.textContent };

  ctrl.openView('models');
  await Promise.resolve();
  results.models = { view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry'), title: v1Title.textContent, recChecked: rec.checked };

  // 聚合网关独立入口
  btnGateway.dispatch('click', {});
  results.gateway = { view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry'), title: v1Title.textContent, close: v1Close.textContent };

  // 设置页未保存阻断时 syncFromDom 保持 settings
  ctrl.openView('settings');
  await Promise.resolve();
  blockSettingsClose = true;
  ctrl.goOverview();
  ctrl.syncFromDom();
  results.settingsBlocked = { view: body.getAttribute('data-pg-view'), settingsShown: modals.alertSettingsModal.classList.contains('show') };

  // 放行后回到概览并聚焦概览项
  blockSettingsClose = false;
  ctrl.goOverview();
  results.backOverview = { view: body.getAttribute('data-pg-view'), entry: body.getAttribute('data-pg-entry'), focused: doc.activeElement.getAttribute('data-view') };
  results.calls = calls;
  console.log(JSON.stringify(results));
})().catch((err) => { console.error(err); process.exit(1); });
"""
        proc = subprocess.run(
            ["node", "-e", script, str(UI_DIR / "nav.js")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr or proc.stdout)
        data = json.loads(proc.stdout)
        self.assertTrue(data["initial"]["state"]["booted"])
        self.assertEqual(data["initial"]["view"], "overview")
        self.assertEqual(data["focusAfterRight"], "accounts")
        self.assertEqual(data["focusAfterEnd"], "settings")
        self.assertEqual(data["focusAfterHome"], "overview")
        self.assertEqual(data["accounts"], {"view": "accounts", "entry": "accounts", "navPage": True})
        self.assertEqual(data["tasks"], {"view": "tasks", "entry": "tasks", "title": "任务与作品", "close": "返回概览"})
        self.assertEqual(data["models"], {"view": "models", "entry": "models", "title": "模型", "recChecked": False})
        self.assertEqual(data["gateway"], {"view": "gateway", "entry": "gateway", "title": "聚合网关", "close": "关闭"})
        self.assertEqual(data["settingsBlocked"], {"view": "settings", "settingsShown": True})
        self.assertEqual(data["backOverview"], {"view": "overview", "entry": "overview", "focused": "overview"})
        self.assertIn("history.open", data["calls"])
        self.assertIn("switchV1Tab:models", data["calls"])
        self.assertIn("switchV1Tab:connect", data["calls"])


if __name__ == "__main__":
    unittest.main()
