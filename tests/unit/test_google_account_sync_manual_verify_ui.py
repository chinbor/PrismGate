# -*- coding: utf-8 -*-
"""Google 托管页：人工核实走已有 only_failed 通道，查询原任务仍只读，且不重提。"""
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
  toggle(name, force) {
    if (force === true) this.set.add(name);
    else if (force === false) this.set.delete(name);
    else if (this.set.has(name)) this.set.delete(name);
    else this.set.add(name);
    return this.set.has(name);
  }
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

function gw(overrides) {
  return Object.assign({
    enabled: true, state: 'ok', label: '正常', health_state: 'ok', health_label: '正常',
    sync_status: 'ok', sync_outcome: 'synced', sync_message: 'ok',
    last_success_at: 1, next_retry_at: 0, retry_left_sec: 0, heal_paused: false,
  }, overrides || {});
}

function sampleState(gwPatch) {
  return {
    chrome_available: true,
    healing: false,
    accounts: [{
      email: 'old@example.com',
      profile_ready: true,
      live_status: 'unknown',
      failed_targets: [],
      heal_paused_targets: [],
      gateways: {
        aistudio2api: gw(gwPatch),
        gemini2api: gw({}),
        flow2api: gw({}),
        flowmusic2api: gw({}),
        vids2api: gw({}),
      },
    }],
  };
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
  let fetchImpl = async (url) => { calls.push({ url: String(url), opts: null }); return makeResp(200, { ok: true, state: { accounts: [] } }); };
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

async function run() {
  const passed = [];
  async function test(name, fn) { await fn(); passed.push(name); }

  await test('manual_verify_posts_only_failed_target_and_does_not_full_sync', async () => {
    const h = createHarness();
    const posts = [];
    const pending = sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      sync_message: '导入结果未确认', state: 'unknown', label: '状态未知',
      can_query_original: false, needs_manual_verify: true,
      followup_hint: '缺少原导入任务编号，无法查询原任务。请点「核实状态」读取网关当前账号，系统不会自动重新提交。',
    });
    const resolved = sampleState({
      sync_status: 'ok', sync_outcome: 'verified_health',
      sync_message: '已按网关实时账号核实为可用。未重新提交。',
      state: 'ok', label: '正常',
    });
    h.sandbox.PrismGateAccess.renderAccountSync(pending);
    const html = h.elements.get('accountSyncList').innerHTML;
    const row = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(row.includes('核实状态'), 'must offer verify');
    assert(row.includes('请点「核实状态」'), 'must guide the explicit verify action');
    assert(!row.includes('查询状态'), 'must not keep query button');
    h.setFetch(async (url, opts) => {
      h.calls.push({ url: String(url), opts });
      if (String(url) === '/api/account-sync/sync') {
        posts.push(JSON.parse(opts.body));
        return makeResp(200, { ok: true, message: '已按网关实时账号核实为可用。未重新提交。', state: resolved });
      }
      if (String(url) === '/api/account-sync/sync-all') {
        throw new Error('must not sync-all');
      }
      return makeResp(200, { ok: true, state: resolved });
    });
    await h.sandbox.PrismGateAccess.verifyUnconfirmedAccountStatus('old@example.com', 'aistudio2api');
    assert(posts.length === 1, 'verify must POST once');
    assert(posts[0].email === 'old@example.com', 'verify stays on the clicked account');
    assert(posts[0].only_failed === true, 'verify reuses only_failed channel');
    assert(posts[0].verify_only === true, 'verify must explicitly set verify_only:true');
    assert(posts[0].retry_confirmed === undefined, 'verify must not set retry_confirmed');
    assert(JSON.stringify(posts[0].targets) === JSON.stringify(['aistudio2api']), 'verify must target only the clicked gateway');
    const after = h.elements.get('accountSyncList').innerHTML;
    assert(after.includes('已核实可用'), 'resolved health must not pretend original import succeeded');
    assert(!after.includes('核实状态'), 'resolved row must leave manual verify');
  });

  await test('verify_failure_unlocks_retry_without_auto_resubmit', async () => {
    const h = createHarness();
    const posts = [];
    const pending = sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      can_query_original: false, needs_manual_verify: true,
      followup_hint: '缺少原导入任务编号',
      state: 'missing', label: '未导入',
    });
    const failed = sampleState({
      sync_status: 'err', sync_outcome: 'failed',
      sync_message: '已按网关实时账号核实为不可用。请确认后局部重试',
      state: 'missing', label: '未导入',
    });
    failed.accounts[0].failed_targets = ['aistudio2api'];
    h.sandbox.PrismGateAccess.renderAccountSync(pending);
    h.setFetch(async (url, opts) => {
      h.calls.push({ url: String(url), opts });
      if (String(url) === '/api/account-sync/sync') {
        posts.push(JSON.parse(opts.body));
        return makeResp(200, { ok: false, message: '已按网关实时账号核实为不可用。请确认后局部重试', state: failed });
      }
      return makeResp(200, { ok: true, state: failed });
    });
    await h.sandbox.PrismGateAccess.verifyUnconfirmedAccountStatus('old@example.com', 'aistudio2api');
    assert(posts.length === 1, 'failed verify still only posts the verify request');
    assert(posts[0].only_failed === true && posts[0].verify_only === true && posts[0].retry_confirmed === undefined && posts[0].targets[0] === 'aistudio2api', 'must stay verify_only on clicked target');
    const html = h.elements.get('accountSyncList').innerHTML;
    const row = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(row.includes('retry-one') || html.includes('仅重试失败项'), 'confirmed failure must unlock explicit retry');
    assert(!row.includes('核实状态'), 'failed row is no longer unconfirmed');
  });

  await test('query_status_stays_get_only_while_original_task_can_be_queried', async () => {
    const h = createHarness();
    const posts = [];
    h.setFetch(async (url, opts) => {
      h.calls.push({ url: String(url), opts });
      if (String(url).indexOf('/api/account-sync/sync') === 0) {
        posts.push(opts && opts.body);
        return makeResp(200, { ok: true });
      }
      return makeResp(200, { ok: true, state: { chrome_available: true, healing: false, accounts: [] } });
    });
    h.sandbox.PrismGateAccess.renderAccountSync(sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      can_query_original: true, needs_manual_verify: false,
      sync_message: '导入结果未确认', state: 'unknown', label: '状态未知',
    }));
    const html = h.elements.get('accountSyncList').innerHTML;
    const row = html.slice(html.indexOf('data-pg-gw-row="aistudio2api"'), html.indexOf('data-pg-gw-row="gemini2api"'));
    assert(row.includes('查询状态'), 'queryable unconfirmed keeps query');
    assert(!row.includes('核实状态'), 'queryable unconfirmed must not jump to manual verify');
    await h.sandbox.PrismGateAccess.queryUnconfirmedAccountStatus('old@example.com');
    assert(posts.length === 0, 'query must not POST');
    assert(h.calls.some((c) => c.url === '/api/account-sync'), 'query uses GET list');
  });

  await test('unreachable_verify_keeps_manual_path_and_guidance', async () => {
    const h = createHarness();
    const pending = sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      can_query_original: false, needs_manual_verify: true,
      followup_hint: '核实未完成：网关暂不可达，结果仍未确认。请稍后再次核实，系统不会重新提交。',
      sync_message: '核实未完成：网关暂不可达，结果仍未确认。请稍后再次核实，系统不会重新提交。',
      state: 'unknown', label: '状态未知',
    });
    h.sandbox.PrismGateAccess.renderAccountSync(pending);
    h.setFetch(async (url, opts) => {
      h.calls.push({ url: String(url), opts });
      if (String(url) === '/api/account-sync/sync') {
        return makeResp(200, { ok: false, message: pending.accounts[0].gateways.aistudio2api.sync_message, state: pending });
      }
      return makeResp(200, { ok: true, state: pending });
    });
    await h.sandbox.PrismGateAccess.verifyUnconfirmedAccountStatus('old@example.com', 'aistudio2api');
    const html = h.elements.get('accountSyncList').innerHTML;
    assert(html.includes('核实状态'), 'unreachable verify must keep explicit retry of verify');
    assert(html.includes('请稍后再次核实'), 'must tell user how to continue');
    const syncBtn = html.match(/<button[^>]*data-pg-action="sync-account"[^>]*data-pg-email="old@example.com"[^>]*>/);
    assert(syncBtn && /\bdisabled\b/.test(syncBtn[0]), 'full sync stays blocked while unconfirmed');
  });

  await test('verify_409_state_changed_refreshes_list_without_auto_retry', async () => {
    const h = createHarness();
    const posts = [];
    const pending = sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      can_query_original: false, needs_manual_verify: true,
      followup_hint: '原导入任务无法查询，请核实状态',
      state: 'unknown', label: '状态未知',
    });
    const changedToFailed = sampleState({
      sync_status: 'err', sync_outcome: 'failed',
      sync_message: '后台已确认为失败，请手动点击局部重试',
      state: 'missing', label: '未导入',
    });
    changedToFailed.accounts[0].failed_targets = ['aistudio2api'];
    const retriedOk = sampleState({
      sync_status: 'ok', sync_outcome: 'synced',
      sync_message: '局部重试成功',
      state: 'ok', label: '正常',
    });
    h.sandbox.PrismGateAccess.renderAccountSync(pending);
    let listGets = 0;
    h.setFetch(async (url, opts) => {
      h.calls.push({ url: String(url), opts });
      if (String(url) === '/api/account-sync') {
        listGets += 1;
        return makeResp(200, { ok: true, state: changedToFailed });
      }
      if (String(url) === '/api/account-sync/sync') {
        const body = JSON.parse(opts.body);
        posts.push(body);
        if (body.verify_only === true) {
          return makeResp(409, { ok: false, error: '状态已变为失败，请刷新后手动确认局部重试' });
        }
        return makeResp(200, { ok: true, message: '局部重试完成', state: retriedOk });
      }
      return makeResp(200, { ok: true, state: changedToFailed });
    });
    await h.sandbox.PrismGateAccess.verifyUnconfirmedAccountStatus('old@example.com', 'aistudio2api');
    assert(posts.length === 1, '409 verify must not auto-retry');
    assert(posts[0].only_failed === true && posts[0].verify_only === true && posts[0].retry_confirmed === undefined, '409 verify payload must keep verify_only');
    assert(listGets >= 1, '409 without inline state must reload account list');
    assert(String(h.elements.get('toast').textContent || '').includes('刷新'), '409 must notify user to refresh/retry manually');
    const refreshedHtml = h.elements.get('accountSyncList').innerHTML;
    assert(refreshedHtml.includes('data-pg-action="retry-one"'), '409 reload must surface manual retry button for failed target');
    await h.sandbox.PrismGateAccess.retryFailedAccountSync('old@example.com', ['aistudio2api']);
    assert(posts.length === 2, 'explicit retry sends second POST');
    assert(posts[1].only_failed === true && posts[1].retry_confirmed === true && posts[1].verify_only === undefined, 'explicit retry must use retry_confirmed:true exclusively');
  });

  await test('dual_accounts_verify_and_retry_payloads_stay_isolated', async () => {
    const h = createHarness();
    const posts = [];
    const dual = sampleState({
      sync_status: 'unconfirmed', sync_outcome: 'unconfirmed',
      can_query_original: false, needs_manual_verify: true,
      state: 'unknown', label: '状态未知',
    });
    const accB = JSON.parse(JSON.stringify(dual.accounts[0]));
    accB.email = 'second@example.com';
    accB.failed_targets = ['aistudio2api'];
    accB.gateways.aistudio2api = {
      enabled: true, state: 'err', label: '失效',
      sync_status: 'err', sync_outcome: 'failed', sync_message: '已确认失败',
      last_success_at: 1766500000, next_retry_at: 0, retry_left_sec: 0,
    };
    dual.accounts.push(accB);
    h.sandbox.PrismGateAccess.renderAccountSync(dual);
    h.setFetch(async (url, opts) => {
      if (String(url) === '/api/account-sync/sync') {
        posts.push(JSON.parse(opts.body));
        return makeResp(200, { ok: true, state: dual });
      }
      return makeResp(200, { ok: true, state: dual });
    });
    await h.sandbox.PrismGateAccess.verifyUnconfirmedAccountStatus('old@example.com', 'aistudio2api');
    await h.sandbox.PrismGateAccess.retryFailedAccountSync('second@example.com', ['aistudio2api']);
    assert(posts.length === 2, 'dual account requests recorded');
    assert(posts[0].email === 'old@example.com' && posts[0].verify_only === true && posts[0].retry_confirmed === undefined, 'acc A stays verify_only');
    assert(posts[1].email === 'second@example.com' && posts[1].retry_confirmed === true && posts[1].verify_only === undefined, 'acc B stays retry_confirmed');
  });

  console.log(JSON.stringify({ ok: true, passed }));
}

run().catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
"""


class GoogleAccountSyncManualVerifyUiTests(unittest.TestCase):
    def test_manual_verify_recovery_paths(self) -> None:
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
                "manual_verify_posts_only_failed_target_and_does_not_full_sync",
                "verify_failure_unlocks_retry_without_auto_resubmit",
                "query_status_stays_get_only_while_original_task_can_be_queried",
                "unreachable_verify_keeps_manual_path_and_guidance",
                "verify_409_state_changed_refreshes_list_without_auto_retry",
                "dual_accounts_verify_and_retry_payloads_stay_isolated",
            },
        )


if __name__ == "__main__":
    unittest.main()
