/* Muse2API Cookie 导入 —— 读取 muse.ai 的 cookie 并 POST 到 muse2api 服务。
 *
 * 关键点：用 chrome.cookies 而不是 document.cookie。
 * muse.ai 的关键会话 cookie（hatch_sess / hatch_vml）带 httpOnly，
 * 网页 JS 读不到，只有浏览器扩展的 cookies 接口能拿到。
 * hatch_gw 是可重新签发的路由缓存，不应阻止账号导入。
 */

const $ = (id) => document.getElementById(id);
const STORE = 'muse2api_ext_cfg';

const ESSENTIAL = ['hatch_sess'];

/* ================= 界面语言 / UI language =================
 * 中文是源语言；英文通过下面的词典替换。
 * 新增中文文案时，请在 I18N_EN（整句，可含 {name} 占位符）或 I18N_EN_PATTERNS（服务端返回的含变量文案）里补上英文。 */
const LANG_STORE = 'muse2api_lang';
const LANG = (() => {
  try { const v = localStorage.getItem(LANG_STORE); if (v === 'zh' || v === 'en') return v; } catch (e) {}
  return /^zh\b/i.test(navigator.language || '') ? 'zh' : 'en';
})();
function setLang(v) {
  try { localStorage.setItem(LANG_STORE, v); } catch (e) {}
  location.reload();
}

/* 整句：中文 → 英文 */
const I18N_EN = {
  // popup.html 静态文案
  'Muse2API Cookie 导入': 'Muse2API Cookie Import',
  '把当前浏览器里 muse.ai 的登录态，一键同步到你的 muse2api 服务。':
    'Sync the muse.ai login session from this browser to your muse2api service in one click.',
  '服务地址（BASE URL）': 'Service URL (BASE URL)',
  '同步模式': 'Sync mode',
  '新增账号': 'Add new account',
  '更新已有账号': 'Update existing account',
  '账号标签（可留空）': 'Account label (optional)',
  '例如 muse-main': 'e.g. muse-main',
  '目标已有账号（按标签与 ID 区分）': 'Target existing account (distinguished by label & ID)',
  '刷新列表': 'Refresh list',
  '请先刷新并明确选择目标账号…': 'Refresh and explicitly choose a target account…',
  '点击「刷新列表」从服务读取脱敏账号列表，不会自动选中。':
    'Click "Refresh list" to fetch sanitized accounts from the service; nothing is pre-selected.',
  '请务必核对当前浏览器窗口登录的 muse.ai 身份与所选目标一致。本扩展不会按标签猜测身份；更新仅替换 Cookie，保持原 ID、标签与管理配置不变。':
    'Verify that the muse.ai account signed in to this browser window matches the selected target. This extension never guesses identity by label; updating only replaces cookies and keeps the original ID, label, and admin settings.',
  '本次仅核对本机账号 ID、标签与创建时间，不能验证 muse.ai 官网身份。':
    'This only checks the local account ID, label, and created time; it cannot verify the muse.ai website identity.',
  '读取并导入': 'Read and import',
  '读取并更新所选账号': 'Read and update selected account',
  '请再次确认更新目标': 'Confirm target account to update',
  '确认当前窗口登录的 muse.ai 身份与该目标一致。本次操作仅更新该账号的 Cookie，保持原 ID、标签与管理配置不变；取消或失败不会新增账号。':
    'Confirm that the muse.ai session signed in to this window matches this target. This only replaces cookies and preserves the original ID, label, and admin settings; cancelling or failing never adds a new account.',
  '确认更新': 'Confirm update',
  '取消': 'Cancel',
  // popup.js 日志 / 状态
  '请先填服务地址': 'Please enter the service URL first',
  '请先填 API Key': 'Please enter the API Key first',
  '正在读取 muse.ai 的 Cookie…': 'Reading muse.ai cookies…',
  '无法确认当前窗口的 Cookie 存储区。请在已登录 Muse 的窗口中打开扩展，并确认已允许扩展在无痕/InPrivate 模式运行。':
    'Cannot identify the current window\'s cookie store. Open the extension in the window signed in to Muse, and allow it in Incognito/InPrivate mode if needed.',
  '正在读取当前{window}窗口的 muse.ai Cookie…': 'Reading muse.ai cookies from the current {window} window…',
  '无痕/InPrivate': 'Incognito/InPrivate',
  '普通': 'regular',
  '\nCookie 来源：当前{window}窗口。导入仅保存登录态，请到管理页测试账号。':
    '\nCookie source: current {window} window. Import only saves the session; test the account on the admin page.',
  '\nCookie 来源：当前{window}窗口。已保持原 ID、标签与管理配置不变，请到管理页测试账号。':
    '\nCookie source: current {window} window. Original ID, label, and admin settings are preserved; test the account on the admin page.',
  '没读到 muse.ai 的 Cookie。\n请先在这个浏览器里打开并登录 https://muse.ai/ ，再回来点一次。':
    'No muse.ai cookies found.\nOpen and log in to https://muse.ai/ in this browser first, then click again.',
  '读到 {n} 条 Cookie，但缺核心项：{missing}\n未读到登录会话，请检查当前浏览器的登录状态和扩展权限。':
    'Read {n} cookies, but missing core items such as: {missing}\nThe login session could not be read. Check this browser\'s login and extension permissions.',
  '读到 {n} 条 Cookie，正在上传到 {base} …': 'Read {n} cookies, uploading to {base} …',
  '读到 {n} 条 Cookie，正在更新账号 {id} …': 'Read {n} cookies, updating account {id} …',
  'API Key 不对（服务返回 401）。\n请到管理页「账号池」页顶部复制正确的 API Key。':
    'Invalid API Key (the service returned 401).\nCopy the correct API Key from the top of the "Account Pool" tab on the admin page.',
  '导入失败：HTTP {status}\n{body}': 'Import failed: HTTP {status}\n{body}',
  '更新失败：HTTP {status}\n{body}\n未回退新增账号。':
    'Update failed: HTTP {status}\n{body}\nDid not fall back to adding a new account.',
  '目标账号不存在或已失效（HTTP 404），已中止更新，未回退新增账号。\n请刷新列表后重新选择目标账号。':
    'Target account does not exist or is no longer valid (HTTP 404). Update aborted; did not fall back to adding a new account.\nRefresh the list and select a valid account.',
  '(自动)': '(auto)',
  '(无标签)': '(unlabeled)',
  '未知': 'unknown',
  '已启用': 'enabled',
  '已禁用': 'disabled',
  '✓ 导入成功\n账号标签：{label}\n账号 ID：{id}\nCookie 条数：{count}\n有效期到：{expires}\n':
    '✓ Imported successfully\nAccount label: {label}\nAccount ID: {id}\nCookie count: {count}\nValid until: {expires}\n',
  '✓ 更新成功\n账号标签：{label}\n账号 ID：{id}\nCookie 条数：{count}\n有效期到：{expires}\n':
    '✓ Updated successfully\nAccount label: {label}\nAccount ID: {id}\nCookie count: {count}\nValid until: {expires}\n',
  '出错了：{msg}\n\n常见原因：\n· 服务地址填错或服务没启动\n· 这个地址不是 https（或证书不被信任）\n· 浏览器拦截了跨域请求':
    'Something went wrong: {msg}\n\nCommon causes:\n· The service URL is wrong or the service is not running\n· The URL is not https (or the certificate is not trusted)\n· The browser blocked the cross-origin request',
  '更新出错：{msg}\n未回退新增账号。\n\n常见原因：\n· 服务地址填错或服务没启动\n· 这个地址不是 https（或证书不被信任）\n· 浏览器拦截了跨域请求':
    'Update error: {msg}\nDid not fall back to adding a new account.\n\nCommon causes:\n· The service URL is wrong or the service is not running\n· The URL is not https (or the certificate is not trusted)\n· The browser blocked the cross-origin request',
  '\n注意：{warning}': '\nNote: {warning}',
  '正在从服务加载已有账号列表…': 'Loading existing accounts from service…',
  '服务地址或 API Key 已变更，请重新点击「刷新列表」。':
    'Service URL or API Key changed. Click "Refresh list" again.',
  '已加载 {n} 个已有账号，请根据标签和 ID 明确选择目标（未自动选中）。':
    'Loaded {n} existing accounts. Explicitly choose a target by label and ID (none pre-selected).',
  '当前服务中没有可更新的已有账号，请改用「新增账号」模式，不会自动新增。':
    'No existing accounts are available to update. Switch to "Add new account" if needed; nothing will be added automatically.',
  '加载账号列表失败：HTTP {status}\n{body}': 'Failed to load account list: HTTP {status}\n{body}',
  '加载账号列表出错：{msg}': 'Error loading account list: {msg}',
  '加载账号列表失败：服务返回格式无效': 'Failed to load account list: invalid response format',
  '请先刷新并明确选择一个要更新的已有账号（不会按标签猜测，也不会回退新增）。':
    'Refresh and explicitly choose an existing account to update (never guessed by label or fallen back to add).',
  '所选目标账号无效或已失效，请刷新列表后重新选择（未回退新增账号）。':
    'Selected target account is invalid or stale. Refresh the list and select again (did not fall back to add).',
  '已取消更新，未修改任何账号，也未新增账号。':
    'Update cancelled. No account was modified or added.',
  '待确认目标已变化或失效，请重新选择目标账号并确认（未回退新增账号）。':
    'Pending confirmation target changed or expired. Re-select the target account and confirm again (did not fall back to add).',
  '确认目标与提交账号不一致，已拒绝更新且未新增账号。':
    'Confirmed target does not match the submitted account. Update rejected; no account was added.',
  '确认目标已变化或过时，请重新选择并确认（未新增账号）。':
    'The confirmed target changed or is stale. Select and confirm again (no account was added).',
  '更新确认缺少 expected_id，已拒绝更新且未新增账号':
    'Update confirmation is missing expected_id; the update was rejected and no account was added',
  '确认目标与提交账号不一致，已拒绝更新且未新增账号':
    'Confirmed target does not match the submitted account; the update was rejected and no account was added',
  '更新确认字段无效，已拒绝更新且未新增账号':
    'Update confirmation fields are invalid; the update was rejected and no account was added',
  '确认目标已变化或过时，请重新选择并确认（未新增账号）':
    'The confirmed target changed or is stale. Select and confirm again (no account was added)',
  '仅核对本机账号记录的 ID、标签与创建时间，未验证 muse.ai 官网身份':
    'Only the local account ID, label, and created time were checked; muse.ai identity was not verified',
  '标签：{label} | ID：{id}': 'Label: {label} | ID: {id}',
  '正在提交，请勿重复点击…': 'Submission in progress, please do not click repeatedly…',
  // 服务端（/admin/accounts）可能返回的整句
  '未解析到任何 cookie，请检查格式': 'No cookies could be parsed; please check the format',
  '未解析到 cookie': 'No cookies could be parsed',
  '账号不存在': 'Account not found',
  '缺少 Authorization: Bearer <key>': 'Missing Authorization: Bearer <key>',
  'API key 无效': 'Invalid API key',
};

/* 含富文本的块：data-i18n="key" → 英文 innerHTML */
const I18N_EN_HTML = {
  steps: '<b>Before you start, check two things:</b><br>\n'
    + '    1. You are logged in to <a href="https://muse.ai/" target="_blank"\n'
    + '       style="color:#4f8cff">muse.ai</a> in <b>this browser</b> (you can see the chat interface).<br>\n'
    + '    2. The service URL and API Key above are filled in (you can copy them from the top of the "Account Pool" tab on the muse2api admin page).',
  foot: 'This extension does only one thing: it uses the browser\'s <code>chrome.cookies</code> API to read muse.ai\n'
    + '    cookies (including the httpOnly ones) and sends them to the service URL you entered (either adding a new account or updating an existing account you explicitly selected).\n'
    + '    Nothing is collected or uploaded to any third-party server.',
};

/* 服务端返回的含变量文案：[正则, 替换串] */
const I18N_EN_PATTERNS = [
  [/^缺少核心 cookie：(.*)，该账号可能无法生成$/s, 'Missing core cookies: $1; this account may not be able to generate'],
];

function t(s, vars) {
  let out = s;
  if (LANG === 'en' && typeof s === 'string') {
    if (Object.prototype.hasOwnProperty.call(I18N_EN, s)) out = I18N_EN[s];
    else for (const [re, rep] of I18N_EN_PATTERNS) if (re.test(s)) { out = s.replace(re, rep); break; }
  }
  if (vars) out = out.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
  return out;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function setVisible(el, visible) {
  if (!el) return;
  if (el.style) el.style.display = visible ? '' : 'none';
}

function setClassName(el, cls) {
  if (el) el.className = cls;
}

function setText(el, text) {
  if (el) el.textContent = text;
}

function setDisabled(el, disabled) {
  if (el) el.disabled = Boolean(disabled);
}

function addListener(el, eventName, handler) {
  if (el && typeof el.addEventListener === 'function') {
    el.addEventListener(eventName, handler);
  }
}

function applyLang() {
  const langSel = $('langSel');
  if (langSel) langSel.value = LANG;
  if (LANG !== 'en') return;
  if (document.documentElement) document.documentElement.lang = 'en';
  document.title = t(document.title);
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const html = I18N_EN_HTML[el.dataset.i18n];
    if (html) el.innerHTML = html;
  });
  document.querySelectorAll('[data-i18n-text]').forEach((el) => {
    el.textContent = t(el.textContent.trim());
  });
  document.querySelectorAll('[placeholder]').forEach((el) => {
    el.placeholder = t(el.placeholder);
  });
}

function log(text, cls) {
  const el = $('log');
  if (!el) return;
  el.className = 'show';
  const safe = escapeHtml(text);
  el.innerHTML = cls ? `<span class="${cls}">${safe}</span>` : safe;
}

/* 规范化服务地址：去掉结尾斜杠和 /v1 后缀 */
function normBase(v) {
  let s = (v || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  s = s.replace(/\/+$/, '');
  s = s.replace(/\/v1$/i, '');
  return s;
}

/* ================= 模式与已有账号脱敏状态 ================= */
const state = {
  accounts: [],
  loadedBase: '',
  loadedKey: '',
  loadingAccounts: false,
  submitting: false,
  pendingConfirm: null,
};

function getMode() {
  const modeUpdate = $('modeUpdate');
  return modeUpdate && modeUpdate.checked ? 'update' : 'add';
}

function sanitizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const label = typeof raw.label === 'string' ? raw.label.trim() : '';
  const enabled = raw.enabled !== false;
  const expiresAt = typeof raw.expires_at === 'number' && Number.isFinite(raw.expires_at) && raw.expires_at > 0
    ? raw.expires_at
    : null;
  const cookieCount = typeof raw.cookie_count === 'number' && Number.isFinite(raw.cookie_count)
    ? raw.cookie_count
    : null;
  const createdAt = typeof raw.created_at === 'number' && Number.isFinite(raw.created_at) && raw.created_at > 0
    ? raw.created_at
    : null;
  // 仅保留脱敏展示所需元数据，明确丢弃 cookies、proxy、token 等任何敏感字段
  return { id, label, enabled, expires_at: expiresAt, cookie_count: cookieCount, created_at: createdAt };
}

function formatAccountOption(acc) {
  const labelText = acc.label || t('(无标签)');
  const statusText = acc.enabled ? t('已启用') : t('已禁用');
  return `${labelText} [ID: ${acc.id}] (${statusText})`;
}

function setAccountsStatus(text) {
  setText($('accountsStatus'), text);
}

function clearPendingConfirm() {
  state.pendingConfirm = null;
  setClassName($('confirmBox'), 'confirm-box');
  setText($('confirmTarget'), '');
}

function renderAccountOptions(accounts) {
  const sel = $('targetAccount');
  if (!sel) return;
  const placeholder = t('请先刷新并明确选择目标账号…');
  if (typeof document.createElement === 'function' && typeof sel.appendChild === 'function') {
    sel.innerHTML = '';
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = placeholder;
    sel.appendChild(emptyOpt);
    for (const acc of accounts) {
      const opt = document.createElement('option');
      opt.value = acc.id;
      opt.textContent = formatAccountOption(acc);
      sel.appendChild(opt);
    }
  } else {
    sel.options = [{ value: '', textContent: placeholder }].concat(
      accounts.map((acc) => ({ value: acc.id, textContent: formatAccountOption(acc) })),
    );
  }
  sel.value = '';
}

function resetAccountsList(statusText) {
  state.accounts = [];
  state.loadedBase = '';
  state.loadedKey = '';
  clearPendingConfirm();
  renderAccountOptions([]);
  if (statusText) setAccountsStatus(statusText);
}

function syncBusyUI() {
  const busy = state.submitting;
  setDisabled($('go'), busy);
  setDisabled($('confirmUpdate'), busy);
  setDisabled($('cancelUpdate'), busy);
  setDisabled($('refreshAccounts'), busy || state.loadingAccounts);
  setDisabled($('targetAccount'), busy || state.loadingAccounts);
  setDisabled($('modeAdd'), busy);
  setDisabled($('modeUpdate'), busy);
}

function updateModeUI() {
  const mode = getMode();
  const isUpdate = mode === 'update';
  setVisible($('addSection'), !isUpdate);
  setVisible($('updateSection'), isUpdate);
  setClassName($('modeAddWrap'), isUpdate ? 'mode-option' : 'mode-option active');
  setClassName($('modeUpdateWrap'), isUpdate ? 'mode-option active' : 'mode-option');
  setText($('go'), t(isUpdate ? '读取并更新所选账号' : '读取并导入'));
  clearPendingConfirm();
}

function setMode(mode) {
  if (state.submitting) return;
  const isUpdate = mode === 'update';
  const modeAdd = $('modeAdd');
  const modeUpdate = $('modeUpdate');
  if (modeAdd) modeAdd.checked = !isUpdate;
  if (modeUpdate) modeUpdate.checked = isUpdate;
  updateModeUI();
  if (isUpdate) {
    const base = normBase($('base') && $('base').value);
    const key = ($('key') && $('key').value ? $('key').value.trim() : '');
    if (base && key && (state.loadedBase !== base || state.loadedKey !== key || !state.accounts.length)) {
      return loadAccounts();
    }
  }
  return Promise.resolve(false);
}

async function loadAccounts() {
  if (state.submitting || state.loadingAccounts) return false;
  const base = normBase($('base').value);
  const key = $('key').value.trim();

  if (!base) {
    resetAccountsList(t('请先填服务地址'));
    log(t('请先填服务地址'), 'bad');
    return false;
  }
  if (!key) {
    resetAccountsList(t('请先填 API Key'));
    log(t('请先填 API Key'), 'bad');
    return false;
  }

  clearPendingConfirm();
  state.loadingAccounts = true;
  syncBusyUI();
  setAccountsStatus(t('正在从服务加载已有账号列表…'));

  try {
    const r = await fetch(base + '/admin/accounts', {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer ' + key,
      },
    });

    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = null; }

    if (r.status === 401) {
      resetAccountsList(t('API Key 不对（服务返回 401）。\n请到管理页「账号池」页顶部复制正确的 API Key。'));
      log(t('API Key 不对（服务返回 401）。\n请到管理页「账号池」页顶部复制正确的 API Key。'), 'bad');
      return false;
    }
    if (!r.ok) {
      const body = data && typeof data.detail === 'string' ? t(data.detail) : text.slice(0, 300);
      const msg = t('加载账号列表失败：HTTP {status}\n{body}', { status: r.status, body });
      resetAccountsList(msg);
      log(msg, 'bad');
      return false;
    }
    if (!data || !Array.isArray(data.accounts)) {
      const msg = t('加载账号列表失败：服务返回格式无效');
      resetAccountsList(msg);
      log(msg, 'bad');
      return false;
    }

    const sanitized = [];
    const seenIds = new Set();
    for (const raw of data.accounts) {
      const item = sanitizeAccount(raw);
      if (!item || seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      sanitized.push(item);
    }

    state.accounts = sanitized;
    state.loadedBase = base;
    state.loadedKey = key;
    renderAccountOptions(sanitized);

    if (!sanitized.length) {
      setAccountsStatus(t('当前服务中没有可更新的已有账号，请改用「新增账号」模式，不会自动新增。'));
    } else {
      setAccountsStatus(t('已加载 {n} 个已有账号，请根据标签和 ID 明确选择目标（未自动选中）。', { n: sanitized.length }));
    }
    return true;
  } catch (e) {
    const msg = t('加载账号列表出错：{msg}', { msg: e && e.message ? e.message : String(e) });
    resetAccountsList(msg);
    log(msg, 'bad');
    return false;
  } finally {
    state.loadingAccounts = false;
    syncBusyUI();
  }
}

async function loadCfg() {
  const o = await chrome.storage.local.get(STORE);
  const c = o[STORE] || {};
  if (c.base) $('base').value = c.base;
  if (c.key) $('key').value = c.key;
  if (c.label) $('label').value = c.label;
  // 没有配置过就尝试从当前标签页猜一个（用户在管理页上时）
  if (!c.base) {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const u = tab && tab.url ? new URL(tab.url) : null;
      if (u && /\/admin/.test(u.pathname)) {
        $('base').value = u.origin;
        const k = new URLSearchParams(u.search).get('key');
        if (k) $('key').value = k;
      }
    } catch (e) { /* 忽略 */ }
  }
}

async function saveCfg() {
  await chrome.storage.local.set({
    [STORE]: {
      base: normBase($('base').value),
      key: $('key').value.trim(),
      label: $('label').value.trim(),
    },
  });
}

async function grabCookies() {
  // A spanning extension shares its regular context with incognito windows.
  // Select the active tab's store explicitly; never guess or fall back.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const stores = await chrome.cookies.getAllCookieStores();
  const store = tab && stores.find((s) => s.tabIds.includes(tab.id));
  if (!store) {
    throw new Error(t('无法确认当前窗口的 Cookie 存储区。请在已登录 Muse 的窗口中打开扩展，并确认已允许扩展在无痕/InPrivate 模式运行。'));
  }
  const windowKind = t(tab.incognito ? '无痕/InPrivate' : '普通');
  log(t('正在读取当前{window}窗口的 muse.ai Cookie…', { window: windowKind }));
  // URL filtering excludes unrelated subdomains and paths. Chrome orders
  // matches by longest path, then earliest creation time (as cookies.get does).
  const all = await chrome.cookies.getAll({ url: 'https://muse.ai/api/session', storeId: store.id });
  const out = Object.create(null), exp = Object.create(null);
  for (const c of all) {
    if (Object.prototype.hasOwnProperty.call(out, c.name)) continue;
    out[c.name] = c.value;
    if (c.expirationDate) exp[c.name] = Math.floor(c.expirationDate);
  }
  return { cookies: out, expires: exp, windowKind };
}

function findSelectedAccount(base, key) {
  const sel = $('targetAccount');
  const selectedId = sel && typeof sel.value === 'string' ? sel.value.trim() : '';
  if (!selectedId) return null;
  if (state.loadedBase !== base || state.loadedKey !== key) return null;
  return state.accounts.find((acc) => acc.id === selectedId) || null;
}

function requestUpdateConfirm() {
  const base = normBase($('base').value);
  const key = $('key').value.trim();

  if (!base) return log(t('请先填服务地址'), 'bad');
  if (!key) return log(t('请先填 API Key'), 'bad');

  const sel = $('targetAccount');
  const selectedId = sel && typeof sel.value === 'string' ? sel.value.trim() : '';
  if (!selectedId) {
    clearPendingConfirm();
    return log(t('请先刷新并明确选择一个要更新的已有账号（不会按标签猜测，也不会回退新增）。'), 'warn');
  }

  const target = findSelectedAccount(base, key);
  if (!target) {
    clearPendingConfirm();
    return log(t('所选目标账号无效或已失效，请刷新列表后重新选择（未回退新增账号）。'), 'bad');
  }

  state.pendingConfirm = { base, key, account: target };
  setText($('confirmTarget'), t('标签：{label} | ID：{id}', {
    label: target.label || t('(无标签)'),
    id: target.id,
  }));
  setClassName($('confirmBox'), 'confirm-box show');
}

function cancelPendingUpdate() {
  if (state.submitting) return;
  clearPendingConfirm();
  log(t('已取消更新，未修改任何账号，也未新增账号。'), 'warn');
}

async function executeConfirmedUpdate() {
  if (state.submitting) {
    return log(t('正在提交，请勿重复点击…'), 'warn');
  }
  const pending = state.pendingConfirm;
  const base = normBase($('base').value);
  const key = $('key').value.trim();
  const currentTarget = findSelectedAccount(base, key);

  if (!pending || getMode() !== 'update'
      || pending.base !== base || pending.key !== key
      || !currentTarget || currentTarget.id !== pending.account.id
      || String(currentTarget.label || '') !== String(pending.account.label || '')
      || Number(currentTarget.created_at || 0) !== Number(pending.account.created_at || 0)) {
    clearPendingConfirm();
    return log(t('待确认目标已变化或失效，请重新选择目标账号并确认（未回退新增账号）。'), 'bad');
  }

  const target = pending.account;
  state.submitting = true;
  syncBusyUI();
  log(t('正在读取 muse.ai 的 Cookie…'));

  try {
    const { cookies, expires, windowKind } = await grabCookies();
    const names = Object.keys(cookies);
    if (!names.length) {
      return log(t('没读到 muse.ai 的 Cookie。\n请先在这个浏览器里打开并登录 '
                 + 'https://muse.ai/ ，再回来点一次。'), 'bad');
    }
    const missing = ESSENTIAL.filter((n) => !cookies[n]);
    if (missing.length) {
      log(t('读到 {n} 条 Cookie，但缺核心项：{missing}\n'
          + '未读到登录会话，请检查当前浏览器的登录状态和扩展权限。',
          { n: names.length, missing: missing.join(LANG === 'en' ? ', ' : '、') }), 'warn');
      return;
    }

    log(t('读到 {n} 条 Cookie，正在更新账号 {id} …', { n: names.length, id: target.id }));

    const updateBody = {
      cookies,
      expires,
      expected_id: target.id,
      expected_label: target.label || '',
    };
    if (target.created_at) updateBody.expected_created_at = target.created_at;
    const r = await fetch(base + '/admin/accounts/' + encodeURIComponent(target.id) + '/cookies', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify(updateBody),
    });

    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }

    if (r.status === 401) {
      clearPendingConfirm();
      return log(t('API Key 不对（服务返回 401）。\n'
                 + '请到管理页「账号池」页顶部复制正确的 API Key。'), 'bad');
    }
    if (r.status === 404) {
      state.accounts = state.accounts.filter((acc) => acc.id !== target.id);
      renderAccountOptions(state.accounts);
      clearPendingConfirm();
      return log(t('目标账号不存在或已失效（HTTP 404），已中止更新，未回退新增账号。\n请刷新列表后重新选择目标账号。'), 'bad');
    }
    if (r.status === 409) {
      clearPendingConfirm();
      const body = typeof data.detail === 'string' ? t(data.detail) : text.slice(0, 300);
      return log(t('更新失败：HTTP {status}\n{body}\n未回退新增账号。', { status: r.status, body }), 'bad');
    }
    if (!r.ok) {
      clearPendingConfirm();
      const body = typeof data.detail === 'string' ? t(data.detail) : text.slice(0, 300);
      return log(t('更新失败：HTTP {status}\n{body}\n未回退新增账号。', { status: r.status, body }), 'bad');
    }

    await saveCfg();
    clearPendingConfirm();
    log(t('✓ 更新成功\n账号标签：{label}\n账号 ID：{id}\nCookie 条数：{count}\n有效期到：{expires}\n', {
          label: target.label || t('(无标签)'),
          id: data.id || target.id,
          count: data.cookie_count || names.length,
          expires: data.expires_at ? new Date(data.expires_at * 1000).toLocaleString() : t('未知'),
        })
        + t('\nCookie 来源：当前{window}窗口。已保持原 ID、标签与管理配置不变，请到管理页测试账号。', { window: windowKind })
        + '\n' + t('本次仅核对本机账号 ID、标签与创建时间，不能验证 muse.ai 官网身份。'), 'ok');
  } catch (e) {
    clearPendingConfirm();
    log(t('更新出错：{msg}\n未回退新增账号。\n\n常见原因：\n'
        + '· 服务地址填错或服务没启动\n'
        + '· 这个地址不是 https（或证书不被信任）\n'
        + '· 浏览器拦截了跨域请求', { msg: e && e.message ? e.message : String(e) }), 'bad');
  } finally {
    state.submitting = false;
    syncBusyUI();
  }
}

async function runAdd() {
  if (state.submitting) {
    return log(t('正在提交，请勿重复点击…'), 'warn');
  }
  const base = normBase($('base').value);
  const key = $('key').value.trim();
  const label = $('label').value.trim();

  if (!base) return log(t('请先填服务地址'), 'bad');
  if (!key) return log(t('请先填 API Key'), 'bad');

  state.submitting = true;
  syncBusyUI();
  log(t('正在读取 muse.ai 的 Cookie…'));

  try {
    const { cookies, expires, windowKind } = await grabCookies();
    const names = Object.keys(cookies);
    if (!names.length) {
      return log(t('没读到 muse.ai 的 Cookie。\n请先在这个浏览器里打开并登录 '
                 + 'https://muse.ai/ ，再回来点一次。'), 'bad');
    }
    const missing = ESSENTIAL.filter((n) => !cookies[n]);
    if (missing.length) {
      log(t('读到 {n} 条 Cookie，但缺核心项：{missing}\n'
          + '未读到登录会话，请检查当前浏览器的登录状态和扩展权限。',
          { n: names.length, missing: missing.join(LANG === 'en' ? ', ' : '、') }), 'warn');
      return;
    }

    log(t('读到 {n} 条 Cookie，正在上传到 {base} …', { n: names.length, base }));

    const r = await fetch(base + '/admin/accounts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + key,
      },
      body: JSON.stringify({ label, cookies, expires }),
    });

    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }

    if (r.status === 401) {
      return log(t('API Key 不对（服务返回 401）。\n'
                 + '请到管理页「账号池」页顶部复制正确的 API Key。'), 'bad');
    }
    if (!r.ok) {
      const body = typeof data.detail === 'string' ? t(data.detail) : text.slice(0, 300);
      return log(t('导入失败：HTTP {status}\n{body}', { status: r.status, body }), 'bad');
    }

    const a = (data.added && data.added[0]) || {};
    await saveCfg();
    log(t('✓ 导入成功\n账号标签：{label}\n账号 ID：{id}\nCookie 条数：{count}\n有效期到：{expires}\n', {
          label: a.label || label || t('(自动)'),
          id: a.id || '?',
          count: a.cookie_count || names.length,
          expires: a.expires_at ? new Date(a.expires_at * 1000).toLocaleString() : t('未知'),
        })
        + t('\nCookie 来源：当前{window}窗口。导入仅保存登录态，请到管理页测试账号。', { window: windowKind })
        + (data.warning ? t('\n注意：{warning}', { warning: t(data.warning) }) : ''), 'ok');
  } catch (e) {
    log(t('出错了：{msg}\n\n常见原因：\n'
        + '· 服务地址填错或服务没启动\n'
        + '· 这个地址不是 https（或证书不被信任）\n'
        + '· 浏览器拦截了跨域请求', { msg: e && e.message ? e.message : String(e) }), 'bad');
  } finally {
    state.submitting = false;
    syncBusyUI();
  }
}

async function run() {
  if (getMode() === 'update') {
    return requestUpdateConfirm();
  }
  return runAdd();
}

function handleConnectionChange() {
  if (state.accounts.length || state.pendingConfirm) {
    resetAccountsList(t('服务地址或 API Key 已变更，请重新点击「刷新列表」。'));
  }
}

applyLang();
updateModeUI();
addListener($('langSel'), 'change', (e) => setLang(e.target.value));
addListener($('modeAdd'), 'change', () => setMode('add'));
addListener($('modeUpdate'), 'change', () => setMode('update'));
addListener($('refreshAccounts'), 'click', () => loadAccounts());
addListener($('targetAccount'), 'change', () => clearPendingConfirm());
addListener($('base'), 'input', handleConnectionChange);
addListener($('key'), 'input', handleConnectionChange);
addListener($('go'), 'click', run);
addListener($('confirmUpdate'), 'click', executeConfirmedUpdate);
addListener($('cancelUpdate'), 'click', cancelPendingUpdate);
loadCfg();
