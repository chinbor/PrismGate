# -*- coding: utf-8 -*-
"""Google 托管页：无法查询时的核实路径，以及 reason/usable/额度 0 与 null 展示。"""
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
  constructor(initial = '') { this.set = new Set(String(initial || '').split(/\s+/).filter(Boolean)); }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  contains(name) { return this.set.has(name); }
  toString() { return Array.from(this.set).join(' '); }
}

class FakeElement {
  constructor(id = '', tagName = 'div') {
    this.id = id;
    this.tagName = String(tagName || 'div').toUpperCase();
    this.children = [];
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
    this.options = [];
  }
  get textContent() { return this._textContent; }
  set textContent(v) { this._textContent = String(v == null ? '' : v); this.innerHTML = this._textContent; }
  get className() { return this.classList.toString(); }
  set className(v) { this.classList = new FakeClassList(v); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  appendChild(child) { this.children.push(child); return child; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

function makeResp(status, body) {
  const textBody = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => textBody, json: async () => JSON.parse(textBody) };
}

function createHarness() {
  const elements = new Map();
  function reg(id) { const el = new FakeElement(id); elements.set(id, el); return el; }
  ['accountSyncModal', 'accountSyncList', 'googleAccountPanel', 'toast', 'tbody', 'issuesList'].forEach(reg);
  elements.get('accountSyncModal').classList.add('show');
  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    documentElement: new FakeElement('html', 'html'),
    body: new FakeElement('body', 'body'),
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new FakeElement('', tag); },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const calls = [];
  let fetchImpl = async (url) => { calls.push(String(url)); return makeResp(200, { ok: true, state: { accounts: [] } }); };
  const sandbox = {
    console, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise, URL,
    encodeURIComponent, setTimeout: () => 1, clearTimeout() {}, setInterval: () => 1, clearInterval() {},
    document, localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: (url, opts) => fetchImpl(url, opts), confirm: () => true,
    navigator: { clipboard: { writeText: async () => {} } }, addEventListener() {}, removeEventListener() {},
    Option: function Option(text, value) { this.text = text; this.value = value; },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox, { filename: 'ui/app.js' });
  vm.runInContext(accessCode, sandbox, { filename: 'ui/access.js' });
  return { sandbox, elements, calls, setFetch(fn) { fetchImpl = fn; } };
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
  async function test(name, fn) { await fn(); passed.push(name); }

  await test('missing_task_shows_verify_not_query_and_does_not_resubmit', async () => {
    const h = createHarness();
    const syncPosts = [];
    h.setFetch(async (url, opts) => {
      h.calls.push(String(url));
      if (String(url).indexOf('/api/account-sync/sync') === 0) {
        syncPosts.push(opts && opts.body);
        return makeResp(200, { ok: true });
      }
      return makeResp(200, { ok: true, state: { chrome_available: true, healing: false, accounts: [] } });
    });
    h.sandbox.PrismGateAccess.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [{
        email: 'old@example.com',
        profile_ready: true,
        live_status: 'unknown',
        failed_targets: [],
        heal_paused_targets: [],
        gateways: {
          aistudio2api: gw({
            sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
            sync_message: '导入结果未确认', state: 'unknown', label: '状态未知',
            can_query_original: false, needs_manual_verify: true,
            followup_hint: '缺少原导入任务编号，无法查询原任务。请核实当前健康状态，系统不会自动重新提交。',
          }),
          gemini2api: gw({}),
          flow2api: gw({}),
          flowmusic2api: gw({}),
          vids2api: gw({}),
        },
      }],
    });
    const html = h.elements.get('accountSyncList').innerHTML;
    const row = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(row.includes('核实状态'), 'missing task must offer manual verify');
    assert(!row.includes('查询状态'), 'missing task must not keep meaningless query button');
    assert(row.includes('缺少原导入任务编号'), 'must show desensitized hint');
    assert(!row.includes('retry-one'), 'must not offer retry');
    assert(!html.includes('task_id'), 'must not leak task id');
    const syncBtn = html.match(/<button[^>]*data-pg-action="sync-account"[^>]*data-pg-email="old@example.com"[^>]*>/);
    assert(syncBtn && /\bdisabled\b/.test(syncBtn[0]), 'sync stays blocked to avoid blind resubmit');
    await h.sandbox.PrismGateAccess.queryUnconfirmedAccountStatus('old@example.com');
    assert(syncPosts.length === 0, 'plain refresh must not POST sync');
    assert(h.calls.some((u) => u === '/api/account-sync'), 'plain refresh uses GET /api/account-sync');
  });

  await test('quota_zero_and_null_and_usable_reason_render_distinctly', async () => {
    const h = createHarness();
    h.sandbox.PrismGateAccess.renderAccountSync({
      chrome_available: true,
      healing: false,
      accounts: [{
        email: 'quota@example.com',
        profile_ready: true,
        live_status: 'warn',
        failed_targets: [],
        heal_paused_targets: [],
        gateways: {
          aistudio2api: gw({ reason: null, usable: null }),
          gemini2api: gw({ reason: 'ok', usable: true }),
          flow2api: gw({}),
          flowmusic2api: gw({}),
          vids2api: gw({
            state: 'warn', label: '配额耗尽', health_state: 'warn', health_label: '配额耗尽',
            reason: 'quota_exhausted', usable: true,
            quota_image: 0, quota_video: null, quota_speech: 3,
          }),
        },
      }],
    });
    const html = h.elements.get('accountSyncList').innerHTML;
    const ai = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    const vids = html.slice(html.indexOf('data-pg-gw-row="vids2api"'));
    assert(ai.includes('原因 未知'), 'null reason must show 未知');
    assert(ai.includes('可用 未知'), 'null usable must show 未知');
    assert(!ai.includes('额度 图 0'), 'null quota must not be shown as zero');
    assert(vids.includes('原因 quota_exhausted'), 'reason must show');
    assert(vids.includes('可用 可用'), 'usable true must show');
    assert(vids.includes('图 0'), 'quota 0 must show as 0');
    assert(vids.includes('视 未知'), 'quota null must show 未知');
    assert(vids.includes('语 3'), 'quota number must show');
    assert(!vids.includes('图 未知'), 'quota 0 must not be rewritten as unknown');
  });

  console.log(JSON.stringify({ ok: true, passed }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class GoogleAccountSyncFollowupUiTests(unittest.TestCase):
    def test_manual_verify_and_quota_display(self) -> None:
        proc = subprocess.run(
            ["node", "-e", NODE_HARNESS, str(UI_DIR / "app.js"), str(UI_DIR / "access.js")],
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertTrue(payload.get("ok"))
        self.assertEqual(
            set(payload.get("passed", [])),
            {
                "missing_task_shows_verify_not_query_and_does_not_resubmit",
                "quota_zero_and_null_and_usable_reason_render_distinctly",
            },
        )


if __name__ == "__main__":
    unittest.main()
