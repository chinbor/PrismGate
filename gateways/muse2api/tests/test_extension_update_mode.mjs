import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const extDir = new URL('../extension/', import.meta.url);
const manifest = JSON.parse(fs.readFileSync(new URL('manifest.json', extDir), 'utf8'));
const popupHtml = fs.readFileSync(new URL('popup.html', extDir), 'utf8');
const popupSource = fs.readFileSync(new URL('popup.js', extDir), 'utf8');

const syntheticCookie = (value, extra = {}) => ({
  name: 'hatch_sess',
  value,
  domain: '.muse.ai',
  path: '/',
  httpOnly: true,
  ...extra,
});

function createElement(tag = 'div', id = '') {
  const listeners = new Map();
  const children = [];
  let _innerHTML = '';
  const el = {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    checked: id === 'modeAdd',
    disabled: false,
    className: '',
    get innerHTML() {
      return _innerHTML;
    },
    set innerHTML(v) {
      _innerHTML = String(v ?? '');
      if (_innerHTML === '') children.length = 0;
    },
    textContent: '',
    style: {},
    dataset: {},
    options: children,
    children,
    appendChild(child) {
      children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    async dispatch(type, event = {}) {
      const list = listeners.get(type) || [];
      for (const fn of list) {
        await fn({ target: el, ...event });
      }
    },
  };
  return el;
}

function createFixture({
  language = 'zh-CN',
  incognito = false,
  cookies = [syntheticCookie('synthetic-cookie-secret-val', { expirationDate: 2000000000 })],
  fetchImpl,
} = {}) {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      const tag = id === 'targetAccount' || id === 'langSel' ? 'select' : 'div';
      elements.set(id, createElement(tag, id));
    }
    return elements.get(id);
  };
  getEl('base').value = 'https://mock.invalid';
  getEl('key').value = 'm2a_synthetic_key_000';
  getEl('label').value = 'muse-main';

  const requests = [];
  const cookieReads = [];
  const storeId = incognito ? 'private-9' : 'regular-2';

  const context = vm.createContext({
    document: {
      getElementById: getEl,
      querySelectorAll: () => [],
      createElement: (tag) => createElement(tag),
      documentElement: {},
      title: 'Muse2API Cookie 导入',
    },
    navigator: { language },
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { reload() {} },
    URL,
    URLSearchParams,
    chrome: {
      storage: { local: { get: async () => ({}), set: async () => {} } },
      tabs: { query: async () => [{ id: 42, incognito }] },
      cookies: {
        getAllCookieStores: async () => [{ id: storeId, tabIds: [42] }],
        getAll: async (query) => {
          cookieReads.push(query);
          return cookies;
        },
      },
    },
    fetch: async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(init.body) : null;
      requests.push({ url, method, headers: init.headers || {}, body });
      if (fetchImpl) return fetchImpl(url, { ...init, method, body }, requests);
      if (method === 'GET' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({
            accounts: [
              {
                id: 'acc_dup_01',
                label: 'muse-main',
                enabled: true,
                cookie_count: 2,
                created_at: 1700000001,
                cookies: { hatch_sess: 'LEAK_GUARD_COOKIE_1' },
                proxy: { password: 'LEAK_GUARD_PROXY_PW' },
              },
              {
                id: 'acc_dup_02',
                label: 'muse-main',
                enabled: false,
                cookie_count: 1,
                created_at: 1700000002,
              },
              {
                id: 'acc_unlabeled_03',
                label: '',
                enabled: true,
                cookie_count: 3,
              },
            ],
          }),
        };
      }
      if (method === 'POST' && /\/admin\/accounts\/[^/]+\/cookies$/.test(url)) {
        const id = decodeURIComponent(url.split('/').slice(-2, -1)[0]);
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ ok: true, id, cookie_count: 1, expires_at: 2000000000 }),
        };
      }
      if (method === 'POST' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ added: [{ id: 'acc_new_99', label: body.label || 'auto', cookie_count: 1 }] }),
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  });

  vm.runInContext(popupSource, context);
  return {
    el: getEl,
    requests,
    cookieReads,
    run: (code) => vm.runInContext(code, context),
  };
}

let checks = 0;

// 1. 静态检查：版本、权限不扩权、无后台脚本、UI 关键元素
assert.equal(manifest.version, '1.0.5');
assert.deepEqual(manifest.permissions, ['cookies', 'storage', 'activeTab']);
assert.equal(manifest.background, undefined);
assert.equal(manifest.content_scripts, undefined);
assert.match(popupHtml, /id="extensionVersion"[^>]*>v1\.0\.5</);
assert.match(popupHtml, /id="modeAdd"/);
assert.match(popupHtml, /id="modeUpdate"/);
assert.match(popupHtml, /id="targetAccount"/);
assert.match(popupHtml, /id="confirmBox"/);
assert.match(popupHtml, /不会按标签猜测身份/);
assert.match(popupHtml, /不能验证 muse.ai 官网身份/);
checks++;

// 2. 默认新增模式保持原有导入流程
{
  const f = createFixture();
  assert.equal(f.run('getMode()'), 'add');
  await f.run('run()');
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'POST');
  assert.equal(f.requests[0].url, 'https://mock.invalid/admin/accounts');
  assert.equal(f.requests[0].body.label, 'muse-main');
  assert.equal(f.requests[0].body.cookies.hatch_sess, 'synthetic-cookie-secret-val');
  assert.doesNotMatch(f.el('log').innerHTML, /synthetic-cookie-secret-val/);
  checks++;
}

// 3. 切换到更新模式：展示脱敏目标列表、标签+ID区分同名、绝不自动选中、不暴露敏感字段
{
  const f = createFixture();
  await f.run('setMode("update")');
  const opts = f.el('targetAccount').children;
  assert.equal(opts.length, 4, '1 placeholder + 3 accounts');
  assert.equal(opts[0].value, '');
  assert.equal(f.el('targetAccount').value, '', 'must never pre-select any account');
  assert.match(opts[1].textContent, /muse-main/);
  assert.match(opts[1].textContent, /acc_dup_01/);
  assert.match(opts[2].textContent, /muse-main/);
  assert.match(opts[2].textContent, /acc_dup_02/);
  assert.match(opts[3].textContent, /\(无标签\)/);
  assert.match(opts[3].textContent, /acc_unlabeled_03/);
  const serializedState = JSON.stringify(f.run('state.accounts'));
  assert.doesNotMatch(serializedState, /LEAK_GUARD_COOKIE_1/);
  assert.doesNotMatch(serializedState, /LEAK_GUARD_PROXY_PW/);
  assert.doesNotMatch(opts.map((o) => o.textContent).join('\n'), /LEAK_GUARD_/);
  checks++;
}

// 4. 更新模式未选中目标直接点击：阻止且绝不回退新增
{
  const f = createFixture();
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  await f.run('run()');
  assert.equal(f.cookieReads.length, 0);
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);
  assert.equal(f.el('confirmBox').className, 'confirm-box');
  assert.match(f.el('log').innerHTML, /不会按标签猜测/);
  checks++;
}

// 5. 选中目标 -> 二次确认 -> 取消：零读取、零提交、绝不回退新增
{
  const f = createFixture();
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_dup_02';
  await f.run('run()');
  assert.equal(f.el('confirmBox').className, 'confirm-box show');
  assert.match(f.el('confirmTarget').textContent, /muse-main/);
  assert.match(f.el('confirmTarget').textContent, /acc_dup_02/);
  assert.equal(f.cookieReads.length, 0, 'must wait for explicit second confirmation before reading cookies');
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);

  await f.el('cancelUpdate').dispatch('click');
  assert.equal(f.el('confirmBox').className, 'confirm-box');
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);
  assert.match(f.el('log').innerHTML, /已取消更新/);
  checks++;
}

// 6. 二次确认后切换目标或修改服务地址：自动失效，禁止误更新
{
  const f = createFixture();
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_dup_01';
  await f.run('run()');
  assert.equal(f.el('confirmBox').className, 'confirm-box show');

  // 更换目标后确认态立即清空
  f.el('targetAccount').value = 'acc_dup_02';
  await f.el('targetAccount').dispatch('change');
  assert.equal(f.el('confirmBox').className, 'confirm-box');
  await f.run('executeConfirmedUpdate()');
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);

  // 修改服务地址后列表与确认态均清空
  f.el('targetAccount').value = 'acc_dup_02';
  await f.run('run()');
  f.el('base').value = 'https://other.invalid';
  await f.el('base').dispatch('input');
  assert.equal(f.el('confirmBox').className, 'confirm-box');
  assert.equal(f.el('targetAccount').value, '');
  await f.run('executeConfirmedUpdate()');
  assert.equal(f.requests.filter((r) => r.method === 'POST').length, 0);
  checks++;
}

// 7. 确认更新成功：调用 POST /admin/accounts/{id}/cookies，不传 label，不调用新增接口
{
  const f = createFixture({ incognito: true });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_dup_02';
  await f.run('run()');
  await f.run('executeConfirmedUpdate()');

  const posts = f.requests.filter((r) => r.method === 'POST');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, 'https://mock.invalid/admin/accounts/acc_dup_02/cookies');
  assert.deepEqual(Object.keys(posts[0].body).sort(), ['cookies', 'expected_created_at', 'expected_id', 'expected_label', 'expires']);
  assert.equal(posts[0].body.label, undefined, 'must preserve original label/config');
  assert.equal(posts[0].body.expected_id, 'acc_dup_02');
  assert.equal(posts[0].body.expected_label, 'muse-main');
  assert.equal(posts[0].body.expected_created_at, 1700000002);
  assert.equal(posts[0].body.cookies.hatch_sess, 'synthetic-cookie-secret-val');
  assert.match(f.el('log').innerHTML, /✓ 更新成功/);
  assert.match(f.el('log').innerHTML, /acc_dup_02/);
  assert.match(f.el('log').innerHTML, /保持原 ID、标签与管理配置不变/);
  assert.match(f.el('log').innerHTML, /不能验证 muse.ai 官网身份/);
  assert.doesNotMatch(f.el('log').innerHTML, /synthetic-cookie-secret-val/);
  checks++;
}

// 8. 失效目标（HTTP 404）：中止更新、移除失效项、绝不回退新增
{
  const f = createFixture({
    fetchImpl: async (url, { method }) => {
      if (method === 'GET' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ accounts: [{ id: 'acc_stale_01', label: 'muse-main', enabled: true }] }),
        };
      }
      if (method === 'POST' && url.endsWith('/admin/accounts/acc_stale_01/cookies')) {
        return { status: 404, ok: false, text: async () => JSON.stringify({ detail: '账号不存在' }) };
      }
      throw new Error(`Forbidden fallback request: ${method} ${url}`);
    },
  });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_stale_01';
  await f.run('run()');
  await f.run('executeConfirmedUpdate()');

  const addCalls = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/admin/accounts'));
  assert.equal(addCalls.length, 0, '404 stale target must NEVER fall back to add');
  assert.equal(f.el('targetAccount').value, '');
  assert.equal(f.el('targetAccount').children.length, 1, 'stale target removed from select');
  assert.match(f.el('log').innerHTML, /HTTP 404/);
  assert.match(f.el('log').innerHTML, /未回退新增账号/);
  checks++;
}

// 8b. 确认目标不一致或过时（HTTP 409）：中止更新、绝不回退新增
{
  const f = createFixture({
    fetchImpl: async (url, { method }) => {
      if (method === 'GET' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({
            accounts: [{ id: 'acc_mismatch_01', label: 'muse-main', enabled: true, created_at: 1700000003 }],
          }),
        };
      }
      if (method === 'POST' && url.endsWith('/admin/accounts/acc_mismatch_01/cookies')) {
        return {
          status: 409,
          ok: false,
          text: async () => JSON.stringify({ detail: '确认目标与提交账号不一致，已拒绝更新且未新增账号' }),
        };
      }
      throw new Error(`Forbidden fallback request: ${method} ${url}`);
    },
  });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_mismatch_01';
  await f.run('run()');
  await f.run('executeConfirmedUpdate()');
  const addCalls = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/admin/accounts'));
  assert.equal(addCalls.length, 0, '409 mismatch must NEVER fall back to add');
  assert.match(f.el('log').innerHTML, /HTTP 409/);
  assert.match(f.el('log').innerHTML, /未回退新增账号/);
  checks++;
}

// 9. 更新失败（HTTP 500、HTTP 401、网络异常）：均绝不回退新增
for (const scenario of ['500', '401', 'network']) {
  const f = createFixture({
    fetchImpl: async (url, { method }) => {
      if (method === 'GET' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ accounts: [{ id: 'acc_err_01', label: 'muse-err', enabled: true }] }),
        };
      }
      if (method === 'POST' && url.endsWith('/admin/accounts/acc_err_01/cookies')) {
        if (scenario === '500') return { status: 500, ok: false, text: async () => JSON.stringify({ detail: 'internal error' }) };
        if (scenario === '401') return { status: 401, ok: false, text: async () => JSON.stringify({ detail: 'API key 无效' }) };
        throw new Error('simulated network failure');
      }
      throw new Error(`Forbidden fallback request: ${method} ${url}`);
    },
  });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_err_01';
  await f.run('run()');
  await f.run('executeConfirmedUpdate()');

  const addCalls = f.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/admin/accounts'));
  assert.equal(addCalls.length, 0, `${scenario} failure must NEVER fall back to add`);
  assert.equal(f.el('go').disabled, false);
  checks++;
}

// 10. 防重复提交：更新与新增模式中连续点击只发出 1 次 POST
{
  let releaseUpdate;
  let markUpdateStarted;
  const updateStarted = new Promise((resolve) => { markUpdateStarted = resolve; });
  const f = createFixture({
    fetchImpl: async (url, { method }) => {
      if (method === 'GET' && url.endsWith('/admin/accounts')) {
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ accounts: [{ id: 'acc_lock_01', label: 'muse-lock', enabled: true }] }),
        };
      }
      if (method === 'POST' && url.endsWith('/admin/accounts/acc_lock_01/cookies')) {
        markUpdateStarted();
        await new Promise((resolve) => { releaseUpdate = resolve; });
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ ok: true, id: 'acc_lock_01', cookie_count: 1, expires_at: 2000000000 }),
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_lock_01';
  await f.run('run()');

  const first = f.run('executeConfirmedUpdate()');
  await updateStarted;
  assert.equal(f.el('confirmUpdate').disabled, true);
  assert.equal(f.el('go').disabled, true);
  const second = f.run('executeConfirmedUpdate()');
  const third = f.run('executeConfirmedUpdate()');
  releaseUpdate();
  await Promise.all([first, second, third]);

  const updatePosts = f.requests.filter(
    (r) => r.method === 'POST' && r.url === 'https://mock.invalid/admin/accounts/acc_lock_01/cookies',
  );
  const addPosts = f.requests.filter(
    (r) => r.method === 'POST' && r.url === 'https://mock.invalid/admin/accounts',
  );
  assert.equal(updatePosts.length, 1, 'rapid repeated clicks must submit only one update');
  assert.equal(addPosts.length, 0, 'rapid repeated clicks in update mode must never add an account');
  assert.equal(f.el('go').disabled, false);
  checks++;
}

{
  let releaseAdd;
  let markAddStarted;
  const addStarted = new Promise((resolve) => { markAddStarted = resolve; });
  const f = createFixture({
    fetchImpl: async (url, { method, body }) => {
      if (method === 'POST' && url.endsWith('/admin/accounts')) {
        markAddStarted();
        await new Promise((resolve) => { releaseAdd = resolve; });
        return {
          status: 200,
          ok: true,
          text: async () => JSON.stringify({ added: [{ id: 'acc_add_lock', label: body.label, cookie_count: 1 }] }),
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    },
  });
  const first = f.run('run()');
  await addStarted;
  assert.equal(f.el('go').disabled, true);
  const second = f.run('run()');
  releaseAdd();
  await Promise.all([first, second]);
  assert.equal(f.requests.length, 1, 'rapid repeated clicks in add mode must submit only once');
  assert.equal(f.el('go').disabled, false);
  checks++;
}

// 11. 英文文案检查
{
  const f = createFixture({ language: 'en-US' });
  f.el('modeUpdate').checked = true;
  f.el('modeAdd').checked = false;
  await f.run('loadAccounts()');
  f.el('targetAccount').value = 'acc_dup_01';
  await f.run('run()');
  assert.match(f.el('confirmTarget').textContent, /Label: muse-main \| ID: acc_dup_01/);
  await f.el('cancelUpdate').dispatch('click');
  assert.match(f.el('log').innerHTML, /Update cancelled/);
  checks++;
}

console.log(`PASS: ${checks} extension update-mode, confirmation, non-fallback, dedupe and sanitization checks; synthetic data only`);
