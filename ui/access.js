/* PrismGate 第三批前端模块：新手接入（状态/跳过/只读验证）与账号/算力（按网关同步/局部重试/Colab三态与释放前确认）
 * 设计约束：
 * 1. 独立 IIFE 作用域，仅暴露 window.PrismGateAccess，不污染全局命名空间；
 * 2. 不做全域 MutationObserver，不劫持 window.fetch；
 * 3. 提供显式函数接入点供 app.js 直接调用，并附带轻量幂等兼容桥接，作为普通 <script> 放于 app.js 之后即可生效；
 * 4. 只读验证严禁发起任何生成请求，严禁将真实 API Key 写入 DOM / dataset / console。
 */
(function (global) {
  'use strict';

  const SKIP_STORAGE_KEY = 'prismgate_onboarding_skips_v1';
  const GOOGLE_GW_IDS = ['aistudio2api', 'gemini2api', 'flow2api', 'flowmusic2api', 'vids2api'];
  const GW_META = [
    { id: 'aistudio2api', label: 'AIStudio2API', short: 'AIStudio', flag: 'sync_aistudio2api' },
    { id: 'gemini2api', label: 'Gemini2API', short: 'Gemini', flag: 'sync_gemini2api' },
    { id: 'flow2api', label: 'Flow2API', short: 'Flow2API', flag: 'sync_flow2api' },
    { id: 'flowmusic2api', label: 'FlowMusic2API', short: 'FlowMusic', flag: 'sync_flowmusic2api' },
    { id: 'vids2api', label: 'Vids2API', short: 'Vids2API', flag: 'sync_vids2api' },
  ];

  const state = {
    initialized: false,
    statusSnapshot: null,
    preflightSnapshot: null,
    accountSyncSnapshot: null,
    colabSnapshot: null,
    skips: { proxy: false, muse: false },
    verifySeq: 0,
    verifyInFlight: false,
    verifyResult: null,
    verifyExpandedInBanner: false,
    retryInFlightKeys: new Set(),
    queryStatusInFlight: false,
    releaseConfirmOpen: false,
    releaseInFlight: false,
    releaseContext: null,
    releaseReturnFocusEl: null,
    origStopAllColab: null,
    accountHostTab: 'google',
    grokLoggedIn: false,
    grokAccounts: [],
    grokBusy: false,
    grokDevice: null,
    grokPollTimer: null,
    grokPollSeq: 0,
    grokAuthPending: false,
    grokLoading: false,
    grokAuthError: '',
    grokChannels: ['Web'],
    grokBuildEnabled: false,
    grokWebLogin: null,
    grokWebPollTimer: null,
    grokWebPollSeq: 0,
    museAccounts: [],
    museProductStatusByKey: {},
    museLoaded: false,
    museLoading: false,
    museError: '',
    museErrorKind: '',
    museErrorFromAction: false,
    museExtensionUrl: '',
    museExtensionUrlInvalid: false,
    museExtensionUrlPending: '',
    museExtensionUrlFromRelative: false,
    museAdminUrl: '',
    museAdminUrlInvalid: false,
    museAdminUrlPending: '',
    museAdminUrlFromRelative: false,
    museTrustedPort: null,
    museCheckedAt: null,
    museKeepaliveSummary: null,
    musePollTimer: null,
    musePollEpoch: 0,
    museListSeq: 0,
    museKeepaliveAllBusy: false,
    museActionBusy: {},
    museRenamingId: '',
    museRenameDraft: '',
    museRenameSaving: false,
    museGuideMode: 'idle',
    museGuideTarget: null,
    museGuideBaselineIds: [],
    museGuideNotice: null,
    museWebLogin: null,
    museWebPollTimer: null,
    museWebPollSeq: 0,
    museDeleteConfirmOpen: false,
    museDeleteInFlight: false,
    museDeleteTarget: null,
    museDeleteReturnFocusEl: null,
  };

  // ==================== 工具函数 ====================

  function esc(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function showToast(msg, ok) {
    if (typeof global.toast === 'function') {
      global.toast(msg, ok);
      return;
    }
    const el = global.document && global.document.getElementById('toast');
    if (el) {
      el.textContent = String(msg || '');
    }
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatTs(tsSec) {
    const num = Number(tsSec || 0);
    if (!Number.isFinite(num) || num <= 0) return '';
    const d = new Date(num * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatIsoLocal(isoVal) {
    if (typeof isoVal !== 'string') return '';
    const raw = isoVal.trim();
    if (!raw || !/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(raw)) {
      return '';
    }
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return '';
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function formatClock(tsSec) {
    const num = Number(tsSec || 0);
    if (!Number.isFinite(num) || num <= 0) return '';
    const d = new Date(num * 1000);
    if (Number.isNaN(d.getTime())) return '';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function loadSkips() {
    try {
      const raw = global.localStorage && global.localStorage.getItem(SKIP_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          state.skips.proxy = !!parsed.proxy;
          state.skips.muse = !!parsed.muse;
        }
      }
    } catch (_) {
      // ignore storage errors
    }
  }

  function saveSkips() {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(SKIP_STORAGE_KEY, JSON.stringify(state.skips));
      }
    } catch (_) {
      // ignore storage errors
    }
  }

  function getDoc() {
    return global.document || null;
  }

  function fetchJson(url, opts) {
    const reqOpts = Object.assign({ cache: 'no-store' }, opts || {});
    return global.fetch(url, reqOpts).then(async (resp) => {
      let data = null;
      try {
        data = await resp.json();
      } catch (_) {
        data = null;
      }
      return { ok: resp.ok, status: resp.status, data };
    });
  }

  // ==================== 一、新手接入：状态计算与渲染 ====================

  function computeOnboardingSteps(statusData, preflightData, skips, verifyResult) {
    const d = statusData || {};
    const svcs = Array.isArray(d.services) ? d.services : [];
    const svcMap = {};
    svcs.forEach((s) => {
      if (s && s.id) svcMap[s.id] = s;
    });

    const checks = (preflightData && Array.isArray(preflightData.checks)) ? preflightData.checks : [];
    const proxyCheck = checks.find((c) => c && c.id === 'proxy') || null;
    const proxyUrl = String(d.proxy_url || '').trim();

    // 步骤 1：配代理（可选，支持跳过）
    let proxyStatus = 'optional';
    let proxyStatusLabel = '可选';
    let proxyDesc = 'Google 系、Muse 与 Colab 需要科学上网；海外或 TUN 模式可跳过直连';
    if (skips && skips.proxy) {
      proxyStatus = 'skipped';
      proxyStatusLabel = '已跳过';
      proxyDesc = '已选择跳过代理配置（直连模式），随时可恢复设置';
    } else if (proxyUrl) {
      if (proxyCheck && (proxyCheck.status === 'warn' || proxyCheck.status === 'error')) {
        proxyStatus = 'optional';
        proxyStatusLabel = '待检查 · 可选';
        proxyDesc = `当前 ${proxyUrl} 未连通，可点击探测或跳过直连`;
      } else {
        proxyStatus = 'done';
        proxyStatusLabel = '已完成';
        proxyDesc = `已配置代理 ${proxyUrl}`;
      }
    }

    // 步骤 2：登 Google（必选）
    const googleOk = GOOGLE_GW_IDS.filter((id) => ((svcMap[id] && svcMap[id].account) || {}).state === 'ok').length;
    const googleStatus = googleOk > 0 ? 'done' : 'todo';
    const googleStatusLabel = googleOk > 0 ? '已完成' : '待完成';
    const googleDesc = googleOk > 0
      ? `已有 ${googleOk}/${GOOGLE_GW_IDS.length} 个 Google 网关凭证就绪`
      : '一处登录 Google，统一同步 AIStudio / Gemini / Flow / Music / Vids';

    // 步骤 3：登 Muse（可选，支持跳过；存在可用账号或仅视频冷却均认可已就绪）
    const museAcc = (svcMap.muse2api && svcMap.muse2api.account) || {};
    const musePerAcc = museAcc.per_account && typeof museAcc.per_account === 'object'
      ? Object.values(museAcc.per_account).filter((x) => x && typeof x === 'object')
      : [];
    const museOk = museAcc.state === 'ok'
      || (typeof museAcc.active === 'number' && museAcc.active > 0)
      || musePerAcc.some((item) => item.usable === true);
    const museVideoCooldownOnly = museAcc.state === 'warn'
      && !(Array.isArray(museAcc.bad_accounts) && museAcc.bad_accounts.length > 0)
      && musePerAcc.length > 0
      && musePerAcc.some((e) => e.usable === true)
      && musePerAcc.some((e) => e.reason === 'video_cooldown' || (e.usable === true && e.video_usable === false && e.state === 'warn'))
      && !musePerAcc.some((e) => e.state !== 'ok' && e.reason !== 'video_cooldown');
    let museStatus = 'optional';
    let museStatusLabel = '可选';
    let museDesc = '独立账号免积分主力，不打算用 Muse 时可直接跳过';
    if (museOk) {
      museStatus = 'done';
      museStatusLabel = '已完成';
      museDesc = museVideoCooldownOnly
        ? 'Muse2API 对话/生图账号已就绪（仅视频通道冷却中）'
        : 'Muse2API 账号已就绪';
    } else if (skips && skips.muse) {
      museStatus = 'skipped';
      museStatusLabel = '已跳过';
      museDesc = '已跳过 Muse（可选），后续可随时恢复登录';
    }

    // 步骤 4：拿接入地址与只读验证
    const verifyAllPass = !!(
      verifyResult &&
      verifyResult.manager_online && verifyResult.manager_online.status === 'pass' &&
      verifyResult.auth_ok && verifyResult.auth_ok.status === 'pass' &&
      verifyResult.catalog_readable && verifyResult.catalog_readable.status === 'pass'
    );
    const verifyStatus = verifyAllPass ? 'done' : 'todo';
    const verifyStatusLabel = verifyAllPass ? '已验证' : '待验证';
    const verifyDesc = verifyAllPass
      ? '管理端在线、鉴权成功、目录可读均已通过只读验证'
      : '复制 Base URL / API Key，并运行只读验证确认鉴权与目录';

    const steps = [
      {
        key: 'proxy',
        order: '①',
        title: '配代理',
        optional: true,
        skippable: true,
        skipped: !!(skips && skips.proxy),
        status: proxyStatus,
        statusLabel: proxyStatusLabel,
        desc: proxyDesc,
      },
      {
        key: 'google',
        order: '②',
        title: '登 Google',
        optional: false,
        skippable: false,
        skipped: false,
        status: googleStatus,
        statusLabel: googleStatusLabel,
        desc: googleDesc,
      },
      {
        key: 'muse',
        order: '③',
        title: '登 Muse',
        optional: true,
        skippable: true,
        skipped: !!(skips && skips.muse) && !museOk,
        status: museStatus,
        statusLabel: museStatusLabel,
        desc: museDesc,
      },
      {
        key: 'verify',
        order: '④',
        title: '接入与只读验证',
        optional: false,
        skippable: false,
        skipped: false,
        status: verifyStatus,
        statusLabel: verifyStatusLabel,
        desc: verifyDesc,
      },
    ];

    const doneCount = steps.filter((s) => s.status === 'done').length;
    const skippedCount = steps.filter((s) => s.status === 'skipped').length;
    const requiredPending = steps.filter((s) => !s.optional && s.status !== 'done').length;

    return { steps, doneCount, skippedCount, requiredPending };
  }

  function stepBadgeClass(status) {
    if (status === 'done') return 'pg-badge-ok';
    if (status === 'skipped') return 'pg-badge-muted';
    if (status === 'optional') return 'pg-badge-run';
    return 'pg-badge-warn';
  }

  function renderVerifyItemsHtml(res, inFlight) {
    const items = [
      {
        key: 'manager_online',
        name: '1. 管理端在线',
        data: res ? res.manager_online : null,
        idleText: '检查 GET /api/status 管理接口是否可达',
      },
      {
        key: 'auth_ok',
        name: '2. 鉴权成功',
        data: res ? res.auth_ok : null,
        idleText: '读取网关配置并校验 /v1 Bearer 鉴权（不展示密钥）',
      },
      {
        key: 'catalog_readable',
        name: '3. 目录可读',
        data: res ? res.catalog_readable : null,
        idleText: '读取 GET /v1/models 校验模型与路由目录结构',
      },
    ];

    return items.map((it) => {
      let badgeCls = 'pg-badge-muted';
      let badgeText = inFlight ? '检测中…' : '未检测';
      let itemCls = '';
      let detail = it.idleText;
      if (it.data) {
        detail = it.data.detail || it.idleText;
        badgeText = it.data.label || it.data.status;
        if (it.data.status === 'pass') {
          badgeCls = 'pg-badge-ok';
          itemCls = 'is-pass';
        } else if (it.data.status === 'warn') {
          badgeCls = 'pg-badge-warn';
          itemCls = 'is-warn';
        } else {
          badgeCls = 'pg-badge-err';
          itemCls = 'is-fail';
        }
      }
      return `
        <div class="pg-verify-item ${itemCls}" data-verify-item="${it.key}" data-verify-status="${it.data ? esc(it.data.status) : 'idle'}">
          <div class="pg-verify-item-top">
            <span class="pg-verify-item-name">${esc(it.name)}</span>
            <span class="pg-badge ${badgeCls}">${esc(badgeText)}</span>
          </div>
          <div class="pg-verify-item-detail">${esc(detail)}</div>
        </div>
      `;
    }).join('');
  }

  function renderVerifyCardHtml(scope) {
    const res = state.verifyResult;
    const inFlight = state.verifyInFlight;
    const tsHint = res && res.checked_at ? `最近检测：${esc(res.checked_at)}` : '仅执行只读 GET 检查，不发生成请求、不耗额度';
    return `
      <div class="pg-verify-card" data-pg-verify-scope="${esc(scope)}">
        <div class="pg-verify-head">
          <div class="pg-verify-title">
            <span>接入只读验证</span>
            <span class="pg-badge pg-badge-muted">只读 · 0 额度消耗</span>
          </div>
          <div class="pg-verify-actions">
            <button type="button" class="btn btn-sm btn-primary pg-btn" data-pg-action="run-verify" ${inFlight ? 'disabled' : ''}>
              ${inFlight ? '验证中…' : '运行只读验证'}
            </button>
          </div>
        </div>
        <div class="pg-verify-grid">
          ${renderVerifyItemsHtml(res, inFlight)}
        </div>
        <div class="pg-verify-foot">
          <span>${tsHint} · 如需验证真实生成，请由你主动发起。</span>
          <button type="button" class="pg-step-mini" data-pg-action="open-manual-test">打开测试台手动生成</button>
        </div>
      </div>
    `;
  }

  function renderOnboardingBanner() {
    const doc = getDoc();
    if (!doc) return;
    const banner = doc.getElementById('onboardingBanner');
    if (!banner) return;

    const computed = computeOnboardingSteps(
      state.statusSnapshot,
      state.preflightSnapshot,
      state.skips,
      state.verifyResult
    );

    const stepCardsHtml = computed.steps.map((st) => {
      let actionsHtml = '';
      if (st.key === 'proxy') {
        actionsHtml = `
          <button type="button" class="pg-step-mini is-primary" data-pg-action="open-settings">⚙ 设置代理</button>
          <button type="button" class="pg-step-mini" data-pg-action="quick-detect-proxy">探测</button>
          <button type="button" class="pg-step-mini" data-pg-action="toggle-skip" data-pg-step="proxy">${st.skipped ? '恢复' : '跳过'}</button>
        `;
      } else if (st.key === 'google') {
        actionsHtml = `
          <button type="button" class="pg-step-mini is-primary" data-pg-action="open-account-sync">账号托管</button>
        `;
      } else if (st.key === 'muse') {
        actionsHtml = `
          <button type="button" class="pg-step-mini is-primary" data-pg-action="open-muse">管理 Muse</button>
          ${st.status === 'done' ? '' : `<button type="button" class="pg-step-mini" data-pg-action="toggle-skip" data-pg-step="muse">${st.skipped ? '恢复' : '跳过'}</button>`}
        `;
      } else if (st.key === 'verify') {
        actionsHtml = `
          <button type="button" class="pg-step-mini is-primary" data-pg-action="run-verify" ${state.verifyInFlight ? 'disabled' : ''}>${state.verifyInFlight ? '验证中…' : '只读验证'}</button>
          <button type="button" class="pg-step-mini" data-pg-action="open-v1">🔌 聚合网关</button>
        `;
      }

      return `
        <div class="pg-step-card is-${st.status}" data-pg-step="${st.key}" data-pg-step-card="${st.key}" data-pg-step-status="${st.status}">
          <div class="pg-step-top">
            <span class="pg-step-name">${st.order} ${esc(st.title)}</span>
            <span class="pg-badge ${stepBadgeClass(st.status)}">${esc(st.statusLabel)}</span>
          </div>
          <div class="pg-step-desc">${esc(st.desc)}</div>
          <div class="pg-step-actions">${actionsHtml}</div>
        </div>
      `;
    }).join('');

    let wrap = banner.querySelector('[data-pg-onboarding-root="1"]');
    if (!wrap) {
      banner.innerHTML = '';
      wrap = doc.createElement('div');
      wrap.className = 'pg-onboard-wrap';
      wrap.setAttribute('data-pg-onboarding-root', '1');
      banner.appendChild(wrap);
    }

    const showVerifyInBanner = state.verifyExpandedInBanner || !!state.verifyResult || state.verifyInFlight;
    wrap.innerHTML = `
      <div class="pg-onboard-head">
        <div class="pg-onboard-title">
          <strong>👋 新手接入引导：</strong>把 Google 系与可选 Muse / Colab 聚合成统一本机 <code>/v1</code> 接口（代理与 Muse 可按需跳过）。
        </div>
        <div class="pg-onboard-progress">
          <span class="pg-badge pg-badge-ok">已完成 ${computed.doneCount}/4</span>
          ${computed.skippedCount > 0 ? `<span class="pg-badge pg-badge-muted">已跳过 ${computed.skippedCount} 项</span>` : ''}
          ${computed.requiredPending > 0 ? `<span class="pg-badge pg-badge-warn">待完成必选 ${computed.requiredPending} 项</span>` : '<span class="pg-badge pg-badge-ok">核心接入已就绪</span>'}
          <button type="button" class="btn btn-sm pg-btn" data-pg-action="open-preflight">环境自检</button>
          <button type="button" class="btn btn-sm pg-btn" data-pg-action="dismiss-onboarding" title="暂时隐藏此引导条">✕ 隐藏</button>
        </div>
      </div>
      <div class="pg-onboard-steps">${stepCardsHtml}</div>
      ${showVerifyInBanner ? renderVerifyCardHtml('banner') : ''}
    `;
  }

  function renderV1ConnectVerifyBox() {
    const doc = getDoc();
    if (!doc) return;
    const panel = doc.getElementById('v1PanelConnect');
    if (!panel) return;
    let host = doc.getElementById('pgV1ReadonlyVerifyHost');
    if (!host) {
      host = doc.createElement('div');
      host.id = 'pgV1ReadonlyVerifyHost';
      const examples = doc.getElementById('v1Examples');
      if (examples && examples.parentNode === panel) {
        panel.insertBefore(host, examples);
      } else {
        panel.appendChild(host);
      }
    }
    host.innerHTML = renderVerifyCardHtml('v1-connect');
  }

  async function runReadonlyVerify(source) {
    if (state.verifyInFlight) return state.verifyResult;
    const seq = ++state.verifySeq;
    state.verifyInFlight = true;
    if (source === 'banner') {
      state.verifyExpandedInBanner = true;
    }
    renderOnboardingBanner();
    renderV1ConnectVerifyBox();

    const result = {
      checked_at: formatClock(Math.floor(Date.now() / 1000)),
      manager_online: { status: 'fail', label: '离线', detail: '未检测' },
      auth_ok: { status: 'fail', label: '未检测', detail: '等待检查' },
      catalog_readable: { status: 'fail', label: '未检测', detail: '等待检查' },
    };

    // 1) 管理端在线：只读 GET /api/status
    try {
      const stResp = await fetchJson('/api/status', { method: 'GET' });
      if (seq !== state.verifySeq) return null;
      if (stResp.ok && stResp.data && typeof stResp.data === 'object') {
        const runCnt = Number(stResp.data.running_count || 0);
        const totCnt = Number(stResp.data.total_count || 0);
        result.manager_online = {
          status: 'pass',
          label: '在线',
          detail: `管理端在线 · 当前运行 ${runCnt}/${totCnt} 个底层网关`,
        };
        state.statusSnapshot = stResp.data;
      } else {
        result.manager_online = {
          status: 'fail',
          label: '异常',
          detail: `GET /api/status 返回 HTTP ${stResp.status}`,
        };
      }
    } catch (err) {
      if (seq !== state.verifySeq) return null;
      result.manager_online = {
        status: 'fail',
        label: '离线',
        detail: `无法连接管理端：${err && err.message ? err.message : '网络错误'}`,
      };
    }

    // 2) 鉴权成功 + 3) 目录可读：只读 GET /api/v1-gateway -> GET /v1/models（绝不发生成请求、绝不外泄 Key）
    let gwCfg = null;
    try {
      const gwResp = await fetchJson('/api/v1-gateway', { method: 'GET' });
      if (seq !== state.verifySeq) return null;
      if (gwResp.ok && gwResp.data && gwResp.data.gateway) {
        gwCfg = gwResp.data.gateway;
      } else {
        result.auth_ok = {
          status: 'fail',
          label: '配置失败',
          detail: `读取聚合网关配置失败 (HTTP ${gwResp.status})`,
        };
        result.catalog_readable = {
          status: 'fail',
          label: '未就绪',
          detail: '未获取到聚合网关配置，无法验证模型目录',
        };
      }
    } catch (err) {
      if (seq !== state.verifySeq) return null;
      result.auth_ok = {
        status: 'fail',
        label: '配置失败',
        detail: `读取聚合网关配置异常：${err && err.message ? err.message : '网络错误'}`,
      };
      result.catalog_readable = {
        status: 'fail',
        label: '未就绪',
        detail: '无法连接聚合网关配置接口',
      };
    }

    if (gwCfg) {
      const authRequired = gwCfg.auth_required !== false;
      const localApiKey = String(gwCfg.api_key || '').trim();
      if (authRequired && !localApiKey) {
        result.auth_ok = {
          status: 'fail',
          label: '缺少密钥',
          detail: '聚合网关已开启鉴权，但当前未生成有效 API Key',
        };
        result.catalog_readable = {
          status: 'fail',
          label: '受阻',
          detail: '缺少有效鉴权凭据，无法读取 /v1/models',
        };
      } else {
        const headers = {};
        if (localApiKey) {
          headers.Authorization = `Bearer ${localApiKey}`;
        }
        try {
          const modResp = await fetchJson('/v1/models', { method: 'GET', headers });
          if (seq !== state.verifySeq) return null;
          if (modResp.status === 401 || modResp.status === 403) {
            result.auth_ok = {
              status: 'fail',
              label: '鉴权失败',
              detail: `GET /v1/models 返回 HTTP ${modResp.status}，请检查或重新生成 API Key`,
            };
            result.catalog_readable = {
              status: 'fail',
              label: '受阻',
              detail: '鉴权未通过，模型目录不可读',
            };
          } else if (!modResp.ok) {
            result.auth_ok = {
              status: 'fail',
              label: '请求失败',
              detail: `GET /v1/models 返回 HTTP ${modResp.status}`,
            };
            result.catalog_readable = {
              status: 'fail',
              label: '不可读',
              detail: `目录接口返回异常状态 (HTTP ${modResp.status})`,
            };
          } else {
            result.auth_ok = {
              status: 'pass',
              label: '鉴权成功',
              detail: authRequired ? 'Bearer Key 鉴权校验通过' : '本机免鉴权模式校验通过',
            };
            const list = modResp.data && Array.isArray(modResp.data.data) ? modResp.data.data : null;
            if (!list) {
              result.catalog_readable = {
                status: 'fail',
                label: '格式异常',
                detail: '/v1/models 返回结果缺少 data 数组',
              };
            } else if (list.length === 0) {
              result.catalog_readable = {
                status: 'warn',
                label: '目录为空',
                detail: '接口可读，但当前暂无可用模型（请先启动至少一个已登录网关）',
              };
            } else {
              let routeCount = 0;
              let modelCount = 0;
              list.forEach((m) => {
                const id = String((m && m.id) || '');
                if (id.startsWith('auto/')) routeCount += 1;
                else modelCount += 1;
              });
              result.catalog_readable = {
                status: 'pass',
                label: '目录可读',
                detail: `共 ${list.length} 条（${modelCount} 个模型 + ${routeCount} 个自动路由）`,
              };
            }
          }
        } catch (err) {
          if (seq !== state.verifySeq) return null;
          result.auth_ok = {
            status: 'fail',
            label: '校验异常',
            detail: `请求 /v1/models 失败：${err && err.message ? err.message : '网络错误'}`,
          };
          result.catalog_readable = {
            status: 'fail',
            label: '不可读',
            detail: '目录接口请求异常',
          };
        }
      }
    }

    if (seq !== state.verifySeq) return null;
    state.verifyInFlight = false;
    state.verifyResult = result;
    renderOnboardingBanner();
    renderV1ConnectVerifyBox();

    const allPass =
      result.manager_online.status === 'pass' &&
      result.auth_ok.status === 'pass' &&
      result.catalog_readable.status === 'pass';
    showToast(
      allPass ? '只读验证全部通过：管理端在线、鉴权成功、目录可读' : '只读验证已完成，请查看分项结果',
      allPass
    );
    return result;
  }

  function toggleOnboardingSkip(stepKey) {
    if (stepKey !== 'proxy' && stepKey !== 'muse') return;
    state.skips[stepKey] = !state.skips[stepKey];
    saveSkips();
    renderOnboardingBanner();
    const label = stepKey === 'proxy' ? '代理配置' : 'Muse 登录';
    showToast(state.skips[stepKey] ? `已跳过「${label}」（可选步骤）` : `已恢复「${label}」步骤`, true);
  }

  function openManualTestTrigger() {
    const svcs = (state.statusSnapshot && Array.isArray(state.statusSnapshot.services))
      ? state.statusSnapshot.services
      : [];
    const running = svcs.find((s) => s && s.running);
    if (!running) {
      showToast('当前暂无运行中的底层网关，请先启动至少一个网关后再手动点击「测试」', false);
      return;
    }
    if (typeof global.closeV1Gateway === 'function') {
      try { global.closeV1Gateway(); } catch (_) {}
    }
    if (typeof global.openTestModal === 'function') {
      global.openTestModal(running.id, running.name || running.id);
    } else {
      showToast(`请点击主表「${running.name || running.id}」行的「测试」按钮手动发起生成测试`, true);
    }
  }

  async function quickDetectProxyFromBanner() {
    try {
      const resp = await fetchJson('/api/proxy/detect', { method: 'GET' });
      const list = (resp.data && Array.isArray(resp.data.detected)) ? resp.data.detected : [];
      if (list.length > 0) {
        showToast(`探测到本机代理 ${list[0].url}（${list[0].label || '本地代理'}），请在「⚙ 设置」中确认保存`, true);
      } else {
        showToast('未探测到常见本机代理端口，如直连或 TUN 模式可直接点「跳过」', true);
      }
    } catch (err) {
      showToast('代理探测失败：' + (err && err.message ? err.message : String(err)), false);
    }
  }

  // ==================== 二、账号托管：按网关同步结果、上次成功、下次可重试与局部重试 ====================

  const GW_DISABLED_REASONS = { disabled: 1, inactive: 1 };
  const GW_QUOTA_REASONS = { quota: 1, quota_exhausted: 1, low_quota: 1 };
  const GW_UNKNOWN_REASONS = { unknown: 1, unknown_expiry: 1, unreachable: 1, starting: 1 };
  const GW_CREDENTIAL_REASONS = {
    expired: 1, missing_at: 1, refresh_failed: 1, consecutive_errors: 1, session_error: 1,
    cookie_expired: 1, not_ready: 1, relogin: 1, credential_error: 1,
  };

  function classifyGatewayHealthKind(g) {
    const reason = String((g && g.reason) || '').trim().toLowerCase();
    const label = String((g && (g.label || g.health_label)) || '').trim();
    const rawState = String((g && (g.health_state || g.state)) || '').trim().toLowerCase();
    if (reason) {
      if (GW_DISABLED_REASONS[reason]) return 'disabled';
      if (GW_QUOTA_REASONS[reason]) return 'quota';
      if (GW_UNKNOWN_REASONS[reason]) return 'unknown';
      if (GW_CREDENTIAL_REASONS[reason]) return 'credential';
    }
    if (/已停用|离线\/停用|全部停用/.test(label)) return 'disabled';
    if (/配额/.test(label)) return 'quota';
    if (rawState === 'unknown' || /未知|不可达|检测中/.test(label)) return 'unknown';
    if (rawState === 'err' || rawState === 'error' || rawState === 'expired') {
      if (/过期|失效|重新登录|凭据|Cookie/.test(label)) return 'credential';
      if (!reason) return 'unspecified';
      return 'credential';
    }
    return '';
  }

  function isUnconfirmedSync(g) {
    const st = String((g && (g.sync_status || g.last_action_status)) || '').trim().toLowerCase();
    const outcome = String((g && (g.sync_outcome || g.last_action_outcome)) || '').trim().toLowerCase();
    return st === 'unconfirmed' || outcome === 'unconfirmed';
  }

  function formatGatewayReason(g) {
    const reason = String((g && g.reason) || '').trim();
    return reason || '未知';
  }

  function formatGatewayUsable(g) {
    if (g && g.usable === true) return '可用';
    if (g && g.usable === false) return '不可用';
    return '未知';
  }

  function formatGatewayQuotaValue(raw) {
    return (typeof raw === 'number' && Number.isFinite(raw)) ? String(raw) : '未知';
  }

  function formatGatewayQuotaText(g) {
    if (!g) return '';
    const hasQuota = ['quota_image', 'quota_video', 'quota_speech'].some((k) => typeof g[k] === 'number' && Number.isFinite(g[k]));
    if (!hasQuota && g.quota_image == null && g.quota_video == null && g.quota_speech == null) {
      return '';
    }
    return `图 ${formatGatewayQuotaValue(g.quota_image)} · 视 ${formatGatewayQuotaValue(g.quota_video)} · 语 ${formatGatewayQuotaValue(g.quota_speech)}`;
  }

  function unconfirmedNeedsManualVerify(g) {
    return !!(g && (g.needs_manual_verify === true || g.can_query_original === false));
  }

  function isConfirmedSyncFailure(g) {
    if (!g || g.enabled === false) return false;
    if (isUnconfirmedSync(g)) return false;
    if (classifyGatewayHealthKind(g) === 'disabled') return false;
    return String(g.sync_status || '') === 'err';
  }

  function readGatewayProductStatus(g) {
    const ps = g && g.product_status;
    return (ps && typeof ps === 'object') ? ps : null;
  }

  function classifyGatewayLiveHealth(g, enabled) {
    if (!enabled) {
      return { state: 'disabled', badgeCls: 'pg-badge-muted', badgeText: '未启用', detailText: '' };
    }
    const unified = readGatewayProductStatus(g);
    if (unified) {
      if (unified.manually_disabled === true || unified.state === 'disabled') {
        return { state: 'disabled', badgeCls: 'pg-badge-muted', badgeText: '已停用', detailText: '当前账号已停用，同步不会重新启用' };
      }
      if (unified.pending_confirmation === true || unified.state === 'pending') {
        return { state: 'unspecified', badgeCls: 'pg-badge-muted', badgeText: '待确认', detailText: '当前状态待确认，暂不判定为凭据失效' };
      }
      if (unified.state === 'offline') {
        return { state: 'offline', badgeCls: 'pg-badge-muted', badgeText: '网关未运行', detailText: '当前网关未运行' };
      }
      if (unified.callable === true) {
        const alerts = Array.isArray(unified.alerts) ? unified.alerts.map((a) => String(a || '').toLowerCase()) : [];
        const reason = String(unified.reason || '').trim().toLowerCase();
        const caps = unified.capabilities && typeof unified.capabilities === 'object' ? unified.capabilities : {};
        const videoCooling = alerts.some((a) => /video_cooldown|cooldown/.test(a)) || (caps.video && caps.video.cooldown === true);
        const quotaHit = alerts.some((a) => /quota/.test(a)) || Object.keys(caps).some((k) => caps[k] && caps[k].quota === 'exhausted');
        const refreshWarn = alerts.some((a) => a === 'refresh_failed' || a === 'consecutive_errors') || reason === 'refresh_failed' || reason === 'consecutive_errors';
        const expiringWarn = alerts.some((a) => a === 'expiring' || a === 'renewal_due') || reason === 'expiring' || reason === 'renewal_due';
        if (videoCooling || quotaHit || refreshWarn || expiringWarn || unified.state === 'warn') {
          const bits = [];
          if (refreshWarn) bits.push('续期告警');
          else if (expiringWarn) bits.push('临期告警');
          if (quotaHit) bits.push('部分额度不足');
          if (videoCooling) bits.push('冷却告警');
          const detailText = (refreshWarn || expiringWarn)
            ? `${bits.join(' · ')}，当前可用但建议同步或核查续期`
            : (bits.join(' · ') || '当前可用，但有告警');
          return { state: 'warn', badgeCls: 'pg-badge-warn', badgeText: bits.join(' · ') || '告警', detailText };
        }
        return { state: 'ok', badgeCls: 'pg-badge-ok', badgeText: '正常', detailText: '' };
      }
      if (unified.callable === false || unified.callable === null || unified.state === 'unknown') {
        if (unified.state === 'unknown' || unified.authorized === null || unified.callable === null) {
          return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: '状态未知', detailText: '当前健康状态未知' };
        }
        const alerts = Array.isArray(unified.alerts) ? unified.alerts.map((a) => String(a || '').toLowerCase()) : [];
        const reason = String(unified.reason || '').trim().toLowerCase();
        if (alerts.some((a) => /quota/.test(a)) || /quota/.test(reason)) {
          return { state: 'quota', badgeCls: 'pg-badge-warn', badgeText: '配额不足', detailText: '当前配额不足，不是凭据失效' };
        }
        if (alerts.some((a) => /cooldown/.test(a)) || /cooldown/.test(reason)) {
          return { state: 'warn', badgeCls: 'pg-badge-warn', badgeText: '冷却中', detailText: '当前处于限流冷却，暂不可调用' };
        }
        const isExpired = alerts.some((a) => a === 'expired' || a === 'cookie_expired') || reason === 'expired' || reason === 'cookie_expired';
        if (unified.authorized === false || isExpired || alerts.some((a) => a === 'missing_at' || a === 'session_error' || a === 'not_ready' || a === 'banned')) {
          return {
            state: 'err',
            badgeCls: 'pg-badge-err',
            badgeText: isExpired ? '已过期' : '凭据失效',
            detailText: '凭据已失效，请重新登录或同步恢复',
          };
        }
        return { state: 'err', badgeCls: 'pg-badge-err', badgeText: '不可用', detailText: '当前账号不可调用' };
      }
      return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: '状态未知', detailText: '当前健康状态未知' };
    }
    const rawState = String((g && (g.health_state || g.state)) || '').trim().toLowerCase();
    const rawLabel = String((g && (g.label || g.health_label)) || '').trim();
    const kind = classifyGatewayHealthKind(g);
    if (kind === 'disabled') {
      return { state: 'disabled', badgeCls: 'pg-badge-muted', badgeText: rawLabel || '已停用', detailText: '当前账号已停用，同步不会重新启用' };
    }
    if (kind === 'quota') {
      return { state: 'quota', badgeCls: 'pg-badge-warn', badgeText: rawLabel || '配额不足', detailText: `当前配额不足：${rawLabel || '配额不足'}` };
    }
    if (rawState === 'ok' && kind !== 'unknown') {
      return { state: 'ok', badgeCls: 'pg-badge-ok', badgeText: rawLabel || '正常', detailText: '' };
    }
    if (kind === 'unknown' || rawState === 'unknown') {
      return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: rawLabel || '状态未知', detailText: '当前健康状态未知' };
    }
    if (rawState === 'warn') {
      return { state: 'warn', badgeCls: 'pg-badge-warn', badgeText: rawLabel || '续期告警', detailText: `当前告警：${rawLabel || '续期告警'}` };
    }
    if (rawState === 'missing') {
      return { state: 'missing', badgeCls: 'pg-badge-warn', badgeText: rawLabel || '未导入', detailText: `当前状态：${rawLabel || '未导入'}` };
    }
    if (kind === 'unspecified') {
      return { state: 'unspecified', badgeCls: 'pg-badge-muted', badgeText: rawLabel || '状态待确认', detailText: '当前缺少 reason 字段，暂不判定为凭据失效' };
    }
    if (rawState === 'err' || rawState === 'error' || rawState === 'expired' || kind === 'credential') {
      return { state: 'err', badgeCls: 'pg-badge-err', badgeText: rawLabel || '凭据失效', detailText: `当前异常：${rawLabel || '凭据失效'}` };
    }
    if (rawState === 'offline') {
      return { state: 'offline', badgeCls: 'pg-badge-muted', badgeText: rawLabel || '网关未运行', detailText: '当前网关未运行' };
    }
    return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: rawLabel || '状态未知', detailText: '当前健康状态未知' };
  }

  function resolveAccountLiveStatus(acc, rowMetas) {
    const enabledStates = rowMetas.filter((m) => m.enabled).map((m) => m.liveState);
    if (enabledStates.length > 0) {
      if (enabledStates.every((s) => s === 'offline')) return 'offline';
      if (enabledStates.some((s) => s === 'err')) return 'err';
      if (enabledStates.some((s) => s === 'warn' || s === 'missing' || s === 'quota')) return 'warn';
      if (enabledStates.some((s) => s === 'unknown' || s === 'unspecified')) return 'unknown';
      if (enabledStates.every((s) => s === 'disabled')) return 'disabled';
      if (enabledStates.every((s) => s === 'ok' || s === 'offline' || s === 'disabled')) {
        const raw = String((acc && acc.live_status) || '').trim().toLowerCase();
        if (raw === 'err' || raw === 'warn' || raw === 'unknown' || raw === 'offline') return raw;
        return 'ok';
      }
    }
    const raw = String((acc && acc.live_status) || '').trim().toLowerCase();
    if (raw === 'ok' || raw === 'warn' || raw === 'err' || raw === 'offline' || raw === 'unknown' || raw === 'disabled') {
      return raw;
    }
    return 'unknown';
  }

  function getGatewaySyncMeta(g, nowSec) {
    const enabled = g.enabled !== false;
    const syncStatus = String(g.sync_status || 'idle');
    const syncOutcome = String(g.sync_outcome || 'idle');
    const healPaused = !!g.heal_paused;
    const nextRetryAt = Number(g.next_retry_at || 0);
    const retryLeftSec = g.retry_left_sec != null
      ? Math.max(0, Number(g.retry_left_sec))
      : (nextRetryAt > nowSec ? Math.max(0, nextRetryAt - nowSec) : 0);

    const live = classifyGatewayLiveHealth(g, enabled);
    const liveIsOk = live.state === 'ok';
    const unconfirmed = isUnconfirmedSync(g);
    const needsManualVerify = unconfirmed && unconfirmedNeedsManualVerify(g);
    const canQueryOriginal = unconfirmed && !needsManualVerify && g.can_query_original !== false;
    const healthKind = classifyGatewayHealthKind(g);

    // 区分“当前实时健康”与“上次托管动作”：当前非正常时，历史健康跳过/成功绝不用绿标展示
    let actionBadgeCls = 'pg-badge-muted';
    let actionShortText = '未同步';
    if (!enabled) {
      actionBadgeCls = 'pg-badge-muted';
      actionShortText = '未启用';
    } else if (unconfirmed) {
      actionBadgeCls = 'pg-badge-warn';
      actionShortText = '结果待确认';
    } else if (syncStatus === 'ok') {
      actionBadgeCls = 'pg-badge-muted';
      const baseAction = syncOutcome === 'skipped_healthy'
        ? '健康跳过'
        : (syncOutcome === 'verified_health' ? '已核实可用' : '同步成功');
      actionShortText = liveIsOk ? baseAction : `${baseAction}（历史）`;
    } else if (syncStatus === 'err') {
      actionBadgeCls = 'pg-badge-err';
      actionShortText = '同步失败';
    }

    const lastSuccessText = g.last_success_at ? formatTs(g.last_success_at) : '从未成功';

    let nextRetryText = '—';
    if (!enabled) {
      nextRetryText = '未启用';
    } else if (healthKind === 'disabled' || live.state === 'disabled') {
      nextRetryText = '已停用';
    } else if (needsManualVerify) {
      nextRetryText = '待人工核实';
    } else if (unconfirmed) {
      nextRetryText = '待查询确认';
    } else if (healPaused) {
      nextRetryText = '已熔断 · 需重登';
    } else if (healthKind === 'quota' || live.state === 'quota') {
      nextRetryText = '配额不足';
    } else if (syncStatus === 'err') {
      nextRetryText = (nextRetryAt > nowSec && retryLeftSec > 0)
        ? `${formatClock(nextRetryAt)}（剩 ${Math.max(1, Math.ceil(retryLeftSec / 60))}m）`
        : '可立即重试';
    } else if (live.state === 'unknown' || live.state === 'unspecified') {
      nextRetryText = '状态待确认';
    } else if (nextRetryAt > nowSec && retryLeftSec > 0) {
      const mins = Math.max(1, Math.ceil(retryLeftSec / 60));
      nextRetryText = `${formatClock(nextRetryAt)}（剩 ${mins}m）`;
    } else if (live.state === 'err' || live.state === 'warn' || live.state === 'missing') {
      nextRetryText = '可立即重试';
    }

    const rawSyncMsg = String(g.sync_message || '').trim();
    const defaultMsg = !enabled
      ? '已关闭该网关同步'
      : (needsManualVerify
        ? (String(g.followup_hint || '').trim() || '原导入任务无法继续查询。请点「核实状态」读取网关当前账号；确认失败后可局部重试，系统不会自动重新提交')
        : (unconfirmed
          ? '导入结果待确认，请查询最新状态'
          : (syncStatus === 'idle' ? '尚无同步记录' : (syncStatus === 'ok' ? '上次同步已完成' : '同步失败，可局部重试'))));
    const verifyHint = needsManualVerify ? String(g.followup_hint || defaultMsg).trim() : '';
    const actionMsg = verifyHint || rawSyncMsg || defaultMsg;
    let message = actionMsg;
    if (enabled && !liveIsOk && live.detailText) {
      message = (syncStatus === 'ok' || unconfirmed)
        ? `${live.detailText}；上次动作：${actionMsg}`
        : `${live.detailText} · ${actionMsg}`;
    }

    const blockedRecover = healthKind === 'disabled' || live.state === 'disabled' || healthKind === 'quota' || live.state === 'quota' || live.state === 'unknown' || live.state === 'unspecified' || unconfirmed;
    return {
      enabled,
      liveState: live.state,
      liveBadgeCls: live.badgeCls,
      liveBadgeText: live.badgeText,
      syncStatus: unconfirmed ? 'unconfirmed' : syncStatus,
      syncOutcome,
      healPaused,
      unconfirmed,
      needsManualVerify,
      healthKind,
      reasonText: formatGatewayReason(g),
      usableText: formatGatewayUsable(g),
      quotaText: formatGatewayQuotaText(g),
      actionBadgeCls,
      actionBadgeText: enabled ? `上次动作：${actionShortText}` : '未启用',
      resultBadgeCls: live.badgeCls,
      resultBadgeText: live.badgeText,
      message,
      lastSuccessText,
      nextRetryText,
      canRetrySingle: enabled && !unconfirmed && healthKind !== 'disabled' && live.state !== 'disabled' && (syncStatus === 'err' || healPaused),
      canSyncRecover: enabled && !blockedRecover && !(syncStatus === 'err' || healPaused) && (live.state === 'warn' || live.state === 'err' || live.state === 'missing'),
      canQueryStatus: enabled && canQueryOriginal,
      canManualVerify: enabled && needsManualVerify,
    };
  }

  function getAccountFailedTargets(acc) {
    const gws = (acc && acc.gateways) || {};
    return GW_META
      .filter((m) => {
        if (!acc || acc[m.flag] === false) return false;
        const g = Object.assign({ enabled: true }, gws[m.id] || {});
        if (isUnconfirmedSync(g) || classifyGatewayHealthKind(g) === 'disabled') return false;
        if (Array.isArray(acc.failed_targets) && acc.failed_targets.indexOf(m.id) !== -1) {
          return String(g.sync_status || 'err') === 'err' || !gws[m.id];
        }
        return isConfirmedSyncFailure(g);
      })
      .map((m) => m.id);
  }

  function sanitizeGoogleSyncError(raw, fallback) {
    if (typeof global.sanitizeAccountSyncError === 'function') {
      return global.sanitizeAccountSyncError(raw, fallback);
    }
    const fb = String(fallback || '操作失败，请稍后重试');
    let text = String(raw == null ? '' : raw).trim();
    if (!text) return fb;
    if (/^\s*<!doctype|^\s*<html|<\/[a-z][^>]*>/i.test(text)) return fb;
    if (/unexpected token|not valid json|json\.parse|syntaxerror/i.test(text)) return fb;
    if (/failed to fetch|networkerror|load failed/i.test(text)) {
      return `${fb}（无法连接本机管理服务，请确认服务运行后重试）`;
    }
    text = text
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***')
      .replace(/\b(Set-Cookie|Cookie|Authorization)["']?\s*:\s*[^,\r\n]+/gi, '$1: ***')
      .replace(/\b(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|password|passwd|secret|token|cookie|sid|psid|hsid|ssid|apisid|sapisid|lsid|sidcc|__secure-[a-z0-9_-]+|__host-[a-z0-9_-]+)["']?\s*[:=]\s*["']?[^\s&;,"']+/gi, '$1=***')
      .replace(/\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{16,}|ya29\.[0-9A-Za-z._-]{16,})/g, '***')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!text) return fb;
    return text.length > 160 ? `${text.slice(0, 157)}...` : text;
  }

  function isAccountSyncRetryBusy(email) {
    const emailLower = String(email || '').trim().toLowerCase();
    if (!emailLower) return state.retryInFlightKeys.size > 0;
    for (const k of state.retryInFlightKeys) {
      const idx = k.indexOf('|');
      if (idx <= 0) continue;
      if (k.slice(0, idx).trim().toLowerCase() === emailLower) return true;
    }
    return false;
  }

  function hasOverlappingRetryInFlight(cleanEmail, targets) {
    const emailLower = cleanEmail.toLowerCase();
    for (const k of state.retryInFlightKeys) {
      const idx = k.indexOf('|');
      if (idx <= 0) continue;
      const kEmail = k.slice(0, idx).toLowerCase();
      if (kEmail !== emailLower) continue;
      const kTargets = k.slice(idx + 1).split(',').filter(Boolean);
      if (targets.some((t) => kTargets.includes(t))) return true;
    }
    return false;
  }

  function renderAccountSync(st) {
    state.accountSyncSnapshot = st || null;
    const doc = getDoc();
    if (!doc || !st) return;
    const box = doc.getElementById('accountSyncList');
    if (!box) return;

    const busy = typeof global.getAccountSyncBusyState === 'function' ? global.getAccountSyncBusyState() : null;
    const loginBusySet = new Set(busy && Array.isArray(busy.login) ? busy.login : []);
    const syncBusySet = new Set(busy && Array.isArray(busy.sync) ? busy.sync : []);
    const delBusySet = new Set(busy && Array.isArray(busy.del) ? busy.del : []);
    const flagBusySet = new Set(busy && Array.isArray(busy.flag) ? busy.flag : []);
    const syncAllBusy = !!(busy && busy.syncAll);

    const allBtn = doc.getElementById('btnSyncAllAccounts');
    if (allBtn) {
      if (syncAllBusy) {
        allBtn.disabled = true;
        allBtn.textContent = '启动同步中...';
      } else {
        allBtn.disabled = !!st.healing;
        allBtn.textContent = st.healing ? '批量同步中...' : '全部同步';
      }
    }
    if (!st.chrome_available) {
      box.innerHTML = '<div class="pg-acc-foot" style="color:var(--pg-err-text);">未检测到本机 Chrome 或 Edge 浏览器，无法启动独立登录窗口。</div>';
      return;
    }

    const list = Array.isArray(st.accounts) ? st.accounts : [];
    if (!list.length) {
      box.innerHTML = '<div class="pg-acc-foot" style="padding:12px;text-align:center;">暂无已纳管账号，请在上方输入 Google 邮箱添加。</div>';
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    box.innerHTML = list.map((a) => {
      const em = esc(a.email);
      const emailKey = String(a.email || '').trim().toLowerCase();
      const loginBusy = loginBusySet.has(emailKey);
      const syncBusy = syncBusySet.has(emailKey);
      const delBusy = delBusySet.has(emailKey);
      const failedTargets = getAccountFailedTargets(a);
      const failedCount = failedTargets.length;
      const failedCsv = failedTargets.join(',');
      const retryAllKey = `${a.email}|${failedCsv}`;
      const isRetryingFailed = state.retryInFlightKeys.has(retryAllKey) || hasOverlappingRetryInFlight(a.email, failedTargets);
      const cardWriteBusy = syncBusy || delBusy || isRetryingFailed;

      const gws = a.gateways || {};
      const rowEntries = GW_META.map((m) => {
        const g = Object.assign({ enabled: a[m.flag] !== false, state: 'unknown', label: '状态未知' }, gws[m.id] || {});
        const meta = getGatewaySyncMeta(g, nowSec);
        return { m, g, meta };
      });
      const hasManualVerify = rowEntries.some((r) => r.meta.needsManualVerify);
      const resolvedLiveStatus = resolveAccountLiveStatus(a, rowEntries.map((r) => r.meta));
      const hasUnconfirmed = rowEntries.some((r) => r.meta.unconfirmed);
      const enabledRows = rowEntries.filter((r) => r.meta.enabled);
      const allEnabledDisabled = enabledRows.length > 0 && enabledRows.every((r) => r.meta.healthKind === 'disabled' || r.meta.liveState === 'disabled');
      const syncBlocked = cardWriteBusy || hasUnconfirmed || allEnabledDisabled;

      const liveMeta = {
        ok: { text: '● 实时正常', cls: 'pg-badge-ok' },
        warn: { text: '● 含续期告警', cls: 'pg-badge-warn' },
        err: { text: '● 含离线/过期', cls: 'pg-badge-err' },
        offline: { text: '● 网关未运行', cls: 'pg-badge-muted' },
        unknown: { text: '● 状态未知', cls: 'pg-badge-muted' },
        disabled: { text: '● 已停用', cls: 'pg-badge-muted' },
      };
      const lm = liveMeta[resolvedLiveStatus] || liveMeta.unknown;
      const tierTag = a.tier
        ? `<span class="pg-badge pg-badge-run">${esc(a.tier)}</span>`
        : '<span class="pg-badge pg-badge-muted">未知订阅</span>';
      const profTag = a.profile_ready
        ? '<span class="pg-badge pg-badge-muted">独立环境就绪</span>'
        : '<span class="pg-badge pg-badge-warn">需先登录一次</span>';
      const openTag = a.browser_open ? '<span class="pg-badge pg-badge-run">登录窗口已开</span>' : '';
      const cdTag = a.cooldown_left_min > 0
        ? `<span class="pg-badge pg-badge-muted">冷却 ${esc(a.cooldown_left_min)}m</span>`
        : '';
      const pausedList = Array.isArray(a.heal_paused_targets) ? a.heal_paused_targets : [];
      const pausedTag = pausedList.length > 0
        ? `<span class="pg-badge pg-badge-err" title="连续自动续登失败已熔断暂停，请人工重登">熔断: ${esc(pausedList.join(', '))}</span>`
        : '';

      const rowsHtml = rowEntries.map(({ m, g, meta }) => {
        const singleKey = `${a.email}|${m.id}`;
        const singleBusy = state.retryInFlightKeys.has(singleKey) || isRetryingFailed || syncBusy || delBusy;
        const isErrRow = meta.enabled && (meta.liveState === 'err' || (meta.syncStatus === 'err' && !meta.unconfirmed));
        const isWarnRow = meta.enabled && !isErrRow && (meta.liveState === 'warn' || meta.liveState === 'missing' || meta.liveState === 'quota' || meta.unconfirmed);
        const rowCls = [
          'pg-gw-row',
          meta.enabled ? '' : 'is-disabled',
          isErrRow ? 'is-err' : (isWarnRow ? 'is-warn' : ''),
        ].filter(Boolean).join(' ');

        return `
          <div class="${rowCls}" data-pg-gw-row="${m.id}" data-pg-live-state="${esc(meta.liveState)}" data-pg-sync-status="${esc(meta.syncStatus)}">
            <div class="pg-gw-name">
              <span>${esc(m.label)}</span>
              <span class="pg-gw-live pg-gw-action-tag">${esc(meta.actionBadgeText)}</span>
            </div>
            <div><span class="pg-badge ${meta.liveBadgeCls}" data-pg-live-badge="${esc(meta.liveState)}">${esc(meta.liveBadgeText)}</span></div>
            <div class="pg-gw-msg" title="${esc(meta.message)}">${esc(meta.message)}</div>
            <div class="pg-gw-live" data-pg-reason="${esc(meta.reasonText)}" data-pg-usable="${esc(meta.usableText)}" data-pg-quota="${esc(meta.quotaText || '')}">原因 ${esc(meta.reasonText)} · 可用 ${esc(meta.usableText)}${meta.quotaText ? ` · 额度 ${esc(meta.quotaText)}` : ''}</div>
            <div class="pg-gw-time">
              <span>上次成功</span>
              <b>${esc(meta.lastSuccessText)}</b>
            </div>
            <div class="pg-gw-time">
              <span>下次可重试</span>
              <b>${esc(meta.nextRetryText)}</b>
            </div>
            <div class="pg-gw-retry-cell">
              ${meta.canQueryStatus
                ? `<button type="button" class="pg-step-mini pg-gw-query-btn" data-pg-action="query-status" data-pg-email="${em}" data-pg-target="${m.id}" title="结果待确认，仅查询最新状态，不会重新提交同步" ${state.queryStatusInFlight ? 'disabled' : ''}>${state.queryStatusInFlight ? '查询中…' : '查询状态'}</button>`
                : (meta.canManualVerify
                ? `<button type="button" class="pg-step-mini pg-gw-query-btn" data-pg-action="verify-status" data-pg-email="${em}" data-pg-target="${m.id}" title="原任务无法继续查询。点此复查原任务并读取网关当前账号；不会重新提交。确认失败后可局部重试" ${state.queryStatusInFlight ? 'disabled' : ''}>${state.queryStatusInFlight ? '核实中…' : '核实状态'}</button>`
                : (meta.canRetrySingle
                ? `<button type="button" class="pg-step-mini is-primary pg-gw-retry-btn" data-pg-action="retry-one" data-pg-email="${em}" data-pg-target="${m.id}" ${singleBusy ? 'disabled' : ''}>${singleBusy && !delBusy ? '重试中…' : '重试'}</button>`
                : (meta.canSyncRecover
                  ? `<button type="button" class="pg-step-mini pg-gw-sync-btn" data-pg-action="sync-account" data-pg-email="${em}" title="当前状态需处理，点击立即同步恢复" ${cardWriteBusy ? 'disabled' : ''}>${syncBusy ? '同步中…' : '同步'}</button>`
                  : '')))
              }
            </div>
          </div>
        `;
      }).join('');

      const syncTime = a.last_sync_at ? formatTs(a.last_sync_at) : '从未同步';
      const lastSuccessSummary = a.last_success_at ? formatTs(a.last_success_at) : '从未成功';

      return `
        <div class="pg-acc-card account-sync-card" data-pg-account-card="${em}" data-account-email="${em}" data-pg-live-status="${esc(resolvedLiveStatus)}">
          <div class="pg-acc-head">
            <div class="pg-acc-meta">
              <strong class="pg-acc-email">${em}</strong>
              ${tierTag}
              <span class="pg-badge ${lm.cls}">${lm.text}</span>
              ${profTag}${openTag}${cdTag}${pausedTag}
            </div>
            <div class="pg-acc-actions">
              <button type="button" class="btn btn-sm pg-btn btn-account-login" data-pg-action="login" data-pg-email="${em}" ${loginBusy || delBusy ? 'disabled' : ''}>${loginBusy ? '打开中...' : '登录'}</button>
              ${failedCount > 0
                ? `<button type="button" class="btn btn-sm btn-primary pg-btn" data-pg-action="retry-failed" data-pg-email="${em}" data-pg-targets="${esc(failedCsv)}" title="仅重试失败网关：${esc(failedTargets.join(', '))}" ${cardWriteBusy ? 'disabled' : ''}>${isRetryingFailed ? '重试失败项…' : `仅重试失败项 (${failedCount})`}</button>`
                : ''
              }
              <button type="button" class="btn btn-sm ${failedCount > 0 ? '' : 'btn-primary'} pg-btn" data-pg-action="sync-account" data-pg-email="${em}" title="${hasManualVerify ? '原导入任务无法继续查询，请先点「核实状态」读取网关当前账号，不会重新提交' : (hasUnconfirmed ? '存在结果待确认项，请先查询状态' : (allEnabledDisabled ? '账号已停用，同步不会重新启用' : '仅同步已勾选且需更新的目标，已健康的目标会自动跳过'))}" ${syncBlocked ? 'disabled' : ''}>${syncBusy ? '⏳ 同步中...' : '同步'}</button>
              <button type="button" class="btn btn-sm btn-danger pg-btn" data-pg-action="delete-account" data-pg-email="${em}" ${cardWriteBusy || loginBusy ? 'disabled' : ''}>${delBusy ? '删除中...' : '删除'}</button>
            </div>
          </div>

          <div class="pg-gw-matrix">${rowsHtml}</div>

          <div class="pg-acc-flags">
            ${GW_META.map((m) => `
              <label>
                <input type="checkbox" data-pg-flag="${m.flag}" data-pg-email="${em}" ${a[m.flag] !== false ? 'checked' : ''} ${flagBusySet.has(`${emailKey}|${m.flag}`) ? 'disabled' : ''}>
                ${esc(m.label)}
              </label>
            `).join('')}
            <label>
              <input type="checkbox" data-pg-flag="auto_heal" data-pg-email="${em}" ${a.auto_heal ? 'checked' : ''} ${flagBusySet.has(`${emailKey}|auto_heal`) ? 'disabled' : ''}>
              失效后台自动续登
            </label>
            ${a.proxy_url ? `<span style="color:var(--pg-muted);">代理: ${esc(a.proxy_url)}</span>` : ''}
          </div>

          <div class="pg-acc-foot">
            最近同步 [${esc(syncTime)}] · 最近成功 [${esc(lastSuccessSummary)}] · ${esc(a.last_message || '就绪')}
          </div>
        </div>
      `;
    }).join('');
    global.focusPendingAccount?.(box, list);
  }

  async function retryFailedAccountSync(email, targets, btnEl) {
    const cleanEmail = String(email || '').trim();
    const list = Array.isArray(targets)
      ? targets.map((t) => String(t || '').trim()).filter(Boolean)
      : String(targets || '').split(',').map((t) => t.trim()).filter(Boolean);
    if (!cleanEmail) return null;
    if (!list.length) {
      showToast('当前账号没有待重试的失败网关', true);
      return null;
    }

    const snapshotAcc = ((state.accountSyncSnapshot && state.accountSyncSnapshot.accounts) || [])
      .find((item) => String(item && item.email || '').trim().toLowerCase() === cleanEmail.toLowerCase());
    const confirmed = snapshotAcc
      ? getAccountFailedTargets(snapshotAcc)
      : (state.accountSyncSnapshot ? [] : list);
    const retryTargets = list.filter((sid) => confirmed.indexOf(sid) !== -1);
    if (!retryTargets.length) {
      showToast('当前没有已确认失败的网关可重试；待确认结果请先查询状态', true);
      return null;
    }
    const key = `${cleanEmail}|${retryTargets.join(',')}`;
    if (state.retryInFlightKeys.has(key) || hasOverlappingRetryInFlight(cleanEmail, retryTargets)) return null;
    if (typeof global.isAccountSyncWriteBusy === 'function' && global.isAccountSyncWriteBusy(cleanEmail)) {
      showToast('该账号有其他操作正在执行，请完成后再试', false);
      return null;
    }
    state.retryInFlightKeys.add(key);
    if (btnEl) btnEl.disabled = true;
    if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
    if (state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);
    if (retryTargets.indexOf('flowmusic2api') !== -1) {
      showToast('如果页面显示「登录」，请点击一次，PrismGate 会自动检查同步结果。', true);
    }

    let appliedNewState = false;
    try {
      const resp = await fetchJson('/api/account-sync/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: cleanEmail,
          only_failed: true,
          retry_confirmed: true,
          targets: retryTargets,
        }),
      });
      if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
      const hasValidObj = !!(resp && resp.data && typeof resp.data === 'object' && !Array.isArray(resp.data));
      const d = hasValidObj ? resp.data : {};
      const isOk = !!(resp && resp.ok && hasValidObj && d.ok === true);
      if (isOk) {
        showToast(sanitizeGoogleSyncError(d.message, '局部重试完成'), true);
      } else {
        const fb = resp && !resp.ok
          ? `局部重试失败（HTTP ${resp.status}）`
          : (!hasValidObj ? '局部重试失败（响应格式异常，请稍后重试）' : '局部重试失败');
        showToast(sanitizeGoogleSyncError(d.message || d.error, fb), false);
      }
      state.retryInFlightKeys.delete(key);
      if (d.state) {
        appliedNewState = true;
        if (typeof global.applyAccountSyncSnapshot === 'function') global.applyAccountSyncSnapshot(d.state);
        else renderAccountSync(d.state);
      }
      if (d.status && typeof global.applyState === 'function') {
        global.applyState(d.status);
      }
      return d;
    } catch (err) {
      if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
      showToast(sanitizeGoogleSyncError(err && err.message ? err.message : String(err), '局部重试请求异常'), false);
      return null;
    } finally {
      state.retryInFlightKeys.delete(key);
      if (btnEl) btnEl.disabled = false;
      if (!appliedNewState && state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);
    }
  }

  async function queryUnconfirmedAccountStatus(email, btnEl) {
    if (state.queryStatusInFlight) return null;
    if (typeof global.hasAnyAccountSyncWriteInFlight === 'function' && global.hasAnyAccountSyncWriteInFlight()) {
      showToast('当前有同步操作进行中，请完成后再查询状态', false);
      return null;
    }
    state.queryStatusInFlight = true;
    if (btnEl) btnEl.disabled = true;
    if (state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);
    try {
      if (typeof global.refreshAccountSyncState === 'function') {
        return await global.refreshAccountSyncState({ manual: true, reason: 'unconfirmed-query' });
      }
      return null;
    } finally {
      state.queryStatusInFlight = false;
      if (btnEl) btnEl.disabled = false;
      if (state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);
    }
  }

  function findSnapshotGateway(email, serviceId) {
    const emailLower = String(email || '').trim().toLowerCase();
    const sid = String(serviceId || '').trim();
    const acc = ((state.accountSyncSnapshot && state.accountSyncSnapshot.accounts) || [])
      .find((item) => String(item && item.email || '').trim().toLowerCase() === emailLower);
    if (!acc || !sid) return null;
    return ((acc.gateways || {})[sid]) || null;
  }

  async function verifyUnconfirmedAccountStatus(email, serviceId, btnEl) {
    const cleanEmail = String(email || '').trim();
    const sid = String(serviceId || '').trim();
    if (!cleanEmail || !sid) {
      showToast('缺少账号或网关，无法核实', false);
      return null;
    }
    if (state.queryStatusInFlight) return null;
    if (typeof global.hasAnyAccountSyncWriteInFlight === 'function' && global.hasAnyAccountSyncWriteInFlight()) {
      showToast('当前有同步操作进行中，请完成后再核实', false);
      return null;
    }
    const current = findSnapshotGateway(cleanEmail, sid);
    if (current && isUnconfirmedSync(current) && !unconfirmedNeedsManualVerify(current) && current.can_query_original !== false) {
      showToast('原导入任务仍可查询，请先点「查询状态」，不会重新提交', false);
      return null;
    }
    state.queryStatusInFlight = true;
    if (btnEl) btnEl.disabled = true;
    if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
    if (state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);

    let appliedNewState = false;
    try {
      const resp = await fetchJson('/api/account-sync/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: cleanEmail,
          only_failed: true,
          verify_only: true,
          targets: [sid],
        }),
      });
      if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
      const hasValidObj = !!(resp && resp.data && typeof resp.data === 'object' && !Array.isArray(resp.data));
      const d = hasValidObj ? resp.data : {};
      const isConflict409 = !!(resp && resp.status === 409);
      if (d.state) {
        appliedNewState = true;
        if (typeof global.applyAccountSyncSnapshot === 'function') global.applyAccountSyncSnapshot(d.state);
        else renderAccountSync(d.state);
      } else if (typeof global.refreshAccountSyncState === 'function') {
        await global.refreshAccountSyncState({
          manual: true,
          reason: isConflict409 ? 'unconfirmed-verify-409' : 'unconfirmed-verify',
        });
      }
      const nextGw = (((d.state && d.state.accounts) || []).find((item) => String(item && item.email || '').trim().toLowerCase() === cleanEmail.toLowerCase()) || {}).gateways;
      const gw = nextGw && nextGw[sid] ? nextGw[sid] : findSnapshotGateway(cleanEmail, sid);
      const stillUnconfirmed = isUnconfirmedSync(gw);
      const confirmedFail = gw && String(gw.sync_status || '') === 'err';
      const resolvedOk = gw && String(gw.sync_status || '') === 'ok';
      if (isConflict409) {
        showToast(
          sanitizeGoogleSyncError(
            d.message || d.error,
            '状态已变化，已刷新列表；如需重试请明确点击局部重试，不会自动重新提交'
          ),
          false
        );
      } else if (resolvedOk) {
        showToast(sanitizeGoogleSyncError(d.message, '已按可信证据解除待确认，未重新提交'), true);
      } else if (confirmedFail) {
        showToast(sanitizeGoogleSyncError(d.message, '已核实为失败，可局部重试；系统不会自动重新提交'), false);
      } else if (stillUnconfirmed) {
        showToast(sanitizeGoogleSyncError(d.message || (gw && (gw.sync_message || gw.followup_hint)), '核实后仍未确认。请稍后再次核实，或在确认失败后局部重试；不会自动重新提交'), false);
      } else if (resp && resp.ok && hasValidObj && d.ok === true) {
        showToast(sanitizeGoogleSyncError(d.message, '核实完成，未重新提交'), true);
      } else {
        const fb = resp && !resp.ok
          ? `核实失败（HTTP ${resp.status}）`
          : (!hasValidObj ? '核实失败（响应格式异常，请稍后重试）' : '核实未完成，结果仍待确认');
        showToast(sanitizeGoogleSyncError(d.message || d.error, fb), false);
      }
      if (d.status && typeof global.applyState === 'function') {
        global.applyState(d.status);
      }
      return d;
    } catch (err) {
      if (typeof global.bumpAccountSyncSeq === 'function') global.bumpAccountSyncSeq();
      showToast(sanitizeGoogleSyncError(err && err.message ? err.message : String(err), '核实请求异常，结果仍待确认'), false);
      return null;
    } finally {
      state.queryStatusInFlight = false;
      if (btnEl) btnEl.disabled = false;
      if (!appliedNewState && state.accountSyncSnapshot) renderAccountSync(state.accountSyncSnapshot);
    }
  }

  // ==================== 三、Colab 算力：三态区分（授权正常 / 空闲 / 运行中）与释放前确认 ====================

  function parseUsageRate(usageText) {
    const m = String(usageText || '').match(/Usage rate:\s*([^\r\n]+)/i);
    return m ? m[1].trim() : '0.00/hr';
  }

  function classifyColabState(colab, emailOverride, opts) {
    const c = colab || {};
    const aggregate = !!(opts && opts.aggregate);
    if (!c.installed) {
      return {
        email: String(emailOverride || c.active_email || ''),
        authCode: 'uninstalled',
        authLabel: '未安装 CLI',
        authTone: 'muted',
        runCode: 'unready',
        runLabel: '未就绪',
        runTone: 'muted',
        activeSessions: 0,
        computeUnits: '--',
        usageRate: '0.00/hr',
        summaryText: '未安装 google-colab-cli',
      };
    }

    const accs = Array.isArray(c.accounts) ? c.accounts : [];
    const targetEmail = String(emailOverride || c.active_email || (accs[0] && accs[0].email) || '');
    const curAcc = (!aggregate && accs.length)
      ? (accs.find((a) => a && a.email === targetEmail) || null)
      : null;
    const isLoggingIn = !!c.logging_in && (aggregate || !targetEmail || !c.login_email || c.login_email === targetEmail);
    const authenticated = curAcc ? !!curAcc.authenticated : !!c.authenticated;
    const activeSessions = curAcc
      ? Number(curAcc.active_sessions || 0)
      : Number(c.active_sessions || 0);
    const computeUnits = (curAcc && curAcc.compute_units) || c.total_cu_text || (authenticated ? '0.00 CU' : '未授权');
    const usageRate = parseUsageRate((curAcc && curAcc.usage_text) || c.usage_text || '');

    if (isLoggingIn) {
      return {
        email: targetEmail,
        authCode: 'authorizing',
        authLabel: '等待授权码',
        authTone: 'warn',
        runCode: 'unready',
        runLabel: '未就绪',
        runTone: 'muted',
        activeSessions: 0,
        computeUnits,
        usageRate,
        summaryText: '等待完成 Google OAuth 授权',
      };
    }

    if (!authenticated) {
      return {
        email: targetEmail,
        authCode: 'unauthenticated',
        authLabel: '未授权',
        authTone: 'warn',
        runCode: 'unready',
        runLabel: '未就绪',
        runTone: 'muted',
        activeSessions: 0,
        computeUnits: '未授权',
        usageRate: '0.00/hr',
        summaryText: '未授权 · 请先授权账号',
      };
    }

    if (activeSessions > 0) {
      return {
        email: targetEmail,
        authCode: 'authorized',
        authLabel: '授权正常',
        authTone: 'ok',
        runCode: 'running',
        runLabel: `运行中（${activeSessions} 个会话）`,
        runTone: 'run',
        activeSessions,
        computeUnits,
        usageRate,
        summaryText: `授权正常 · 运行中（${activeSessions} 个会话，计费中）`,
      };
    }

    return {
      email: targetEmail,
      authCode: 'authorized',
      authLabel: '授权正常',
      authTone: 'ok',
      runCode: 'idle',
      runLabel: '空闲（0 会话）',
      runTone: 'muted',
      activeSessions: 0,
      computeUnits,
      usageRate,
      summaryText: '授权正常 · 空闲（0 消耗）',
    };
  }

  function renderColabTriState(colab, emailOverride) {
    if (colab) state.colabSnapshot = colab;
    const doc = getDoc();
    if (!doc) return;
    const modal = doc.getElementById('colabModal');
    const metrics = doc.getElementById('colabCompactMetrics');
    if (!modal || !metrics) return;

    const sel = doc.getElementById('colabAccountSelect');
    const selectedEmail = emailOverride || (sel && sel.value) || (state.colabSnapshot && state.colabSnapshot.active_email) || '';
    const tri = classifyColabState(state.colabSnapshot, selectedEmail);

    let bar = doc.getElementById('pgColabTriBar');
    if (!bar) {
      bar = doc.createElement('div');
      bar.id = 'pgColabTriBar';
      bar.className = 'pg-colab-tri-bar';
      metrics.parentNode.insertBefore(bar, metrics);
    }

    bar.setAttribute('data-auth-state', tri.authCode);
    bar.setAttribute('data-run-state', tri.runCode);
    bar.innerHTML = `
      <div class="pg-colab-tri-badges">
        <span class="pg-badge pg-badge-${tri.authTone}" data-pg-colab-auth="${esc(tri.authCode)}">${esc(tri.authLabel)}</span>
        <span class="pg-badge pg-badge-${tri.runTone}" data-pg-colab-run="${esc(tri.runCode)}">${esc(tri.runLabel)}</span>
      </div>
      <span class="pg-colab-tri-hint">${esc(tri.summaryText)}</span>
    `;
  }

  function updateMainTableColabTriBadge(statusData) {
    const doc = getDoc();
    if (!doc || !statusData || !statusData.colab) return;
    const tbody = doc.getElementById('tbody');
    if (!tbody || typeof tbody.querySelectorAll !== 'function') return;

    const rows = tbody.querySelectorAll('tr');
    let colabRow = null;
    for (let i = 0; i < rows.length; i += 1) {
      const html = rows[i].innerHTML || '';
      if (html.indexOf('openColabModal') !== -1) {
        colabRow = rows[i];
        break;
      }
    }
    if (!colabRow) return;

    const cells = colabRow.querySelectorAll ? colabRow.querySelectorAll('td') : [];
    if (!cells || cells.length < 3) return;
    const tri = classifyColabState(statusData.colab, '', { aggregate: true });
    const sig = `${tri.authCode}|${tri.runCode}|${tri.activeSessions}`;
    if (cells[1].getAttribute && cells[1].getAttribute('data-pg-tri-sig') === sig) {
      return;
    }
    if (cells[1].setAttribute) cells[1].setAttribute('data-pg-tri-sig', sig);
    cells[1].innerHTML = `
      <span class="pg-colab-inline-tri" data-pg-colab-auth="${esc(tri.authCode)}" data-pg-colab-run="${esc(tri.runCode)}">
        <span class="pg-badge pg-badge-${tri.authTone}">${esc(tri.authLabel)}</span>
        <span class="pg-badge pg-badge-${tri.runTone}">${esc(tri.runLabel)}</span>
      </span>
    `;
  }

  function ensureReleaseConfirmOverlay() {
    const doc = getDoc();
    if (!doc || !doc.body) return null;
    let overlay = doc.getElementById('pgColabReleaseOverlay');
    if (overlay) return overlay;

    overlay = doc.createElement('div');
    overlay.id = 'pgColabReleaseOverlay';
    overlay.className = 'pg-confirm-overlay';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'pgColabReleaseTitle');
    overlay.innerHTML = `
      <div class="pg-confirm-dialog">
        <div class="pg-confirm-head">
          <span id="pgColabReleaseTitle">确认释放 Colab 会话</span>
          <button type="button" class="btn btn-sm pg-btn" id="pgBtnCloseColabRelease" data-pg-action="cancel-colab-release" aria-label="关闭确认框">✕</button>
        </div>
        <div class="pg-confirm-body">
          <div class="pg-confirm-summary" id="pgColabReleaseSummary"></div>
          <ul class="pg-confirm-impact" id="pgColabReleaseImpact">
            <li>立即终止该账号下全部活跃 Colab GPU/TPU/CPU 会话（<code>colab stop --all</code>）。</li>
            <li>正在运行中的脚本、推理或音视频任务将被强制中断。</li>
            <li>未保存到 Google Drive 的临时文件和显存状态将会丢失。</li>
            <li>释放后立即停止计算单元（CU）持续消耗。</li>
          </ul>
        </div>
        <div class="pg-confirm-foot">
          <button type="button" class="btn pg-btn" id="pgBtnCancelColabRelease" data-pg-action="cancel-colab-release">取消</button>
          <button type="button" class="btn btn-danger pg-btn" id="pgBtnConfirmColabRelease" data-pg-action="confirm-colab-release">确认释放</button>
        </div>
      </div>
    `;
    doc.body.appendChild(overlay);

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay && !state.releaseInFlight) {
        closeColabReleaseConfirm();
        return;
      }
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-pg-action]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-pg-action');
      if (act === 'cancel-colab-release' && !state.releaseInFlight) {
        closeColabReleaseConfirm();
      } else if (act === 'confirm-colab-release') {
        confirmColabRelease();
      }
    });

    overlay.addEventListener('keydown', (ev) => {
      if (!state.releaseConfirmOpen) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        if (!state.releaseInFlight) closeColabReleaseConfirm();
        return;
      }
      if (ev.key === 'Tab') {
        const focusables = overlay.querySelectorAll('button:not([disabled])');
        if (focusables.length >= 2) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (ev.shiftKey && doc.activeElement === first) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && doc.activeElement === last) {
            ev.preventDefault();
            first.focus();
          }
        }
      }
    });

    return overlay;
  }

  function requestStopAllColabSessions(emailOverride, triggerEl) {
    const doc = getDoc();
    if (!doc) return;
    if (state.releaseConfirmOpen) return;

    const sel = doc.getElementById('colabAccountSelect');
    const colabData = state.colabSnapshot || (state.statusSnapshot && state.statusSnapshot.colab) || null;
    const email = String(
      emailOverride ||
      (sel && sel.value) ||
      (colabData && colabData.active_email) ||
      ''
    );

    const tri = classifyColabState(colabData, email);
    const knownSessions = colabData !== null && colabData !== undefined;
    const sessionCount = tri.activeSessions;

    state.releaseContext = {
      email,
      knownSessions,
      sessionCount,
      tri,
    };
    state.releaseReturnFocusEl = triggerEl || doc.activeElement || null;

    const overlay = ensureReleaseConfirmOverlay();
    if (!overlay) return;

    const summaryEl = doc.getElementById('pgColabReleaseSummary');
    if (summaryEl) {
      const sessText = knownSessions
        ? (sessionCount > 0 ? `${sessionCount} 个活跃会话` : '0 个活跃会话（空闲）')
        : '未知（建议先刷新额度）';
      summaryEl.innerHTML = `
        <div class="pg-confirm-kv">
          <span>目标账号</span>
          <strong>${esc(email || '当前默认账号')}</strong>
        </div>
        <div class="pg-confirm-kv">
          <span>当前状态</span>
          <strong>${esc(tri.authLabel)} · ${esc(tri.runLabel)}</strong>
        </div>
        <div class="pg-confirm-kv">
          <span>活跃会话数</span>
          <strong data-pg-release-sessions="${knownSessions ? sessionCount : 'unknown'}">${esc(sessText)}</strong>
        </div>
        <div class="pg-confirm-kv">
          <span>余额 / 消耗速率</span>
          <strong>${esc(tri.computeUnits)} · ${esc(tri.usageRate)}</strong>
        </div>
      `;
    }

    const confirmBtn = doc.getElementById('pgBtnConfirmColabRelease');
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = sessionCount > 0
        ? `确认释放 ${sessionCount} 个会话`
        : '确认执行释放';
    }

    state.releaseConfirmOpen = true;
    overlay.classList.add('show');

    const cancelBtn = doc.getElementById('pgBtnCancelColabRelease');
    if (cancelBtn && typeof cancelBtn.focus === 'function') {
      cancelBtn.focus();
    }
  }

  function closeColabReleaseConfirm() {
    const doc = getDoc();
    const overlay = doc && doc.getElementById('pgColabReleaseOverlay');
    if (overlay) overlay.classList.remove('show');
    state.releaseConfirmOpen = false;
    state.releaseContext = null;
    const ret = state.releaseReturnFocusEl;
    state.releaseReturnFocusEl = null;
    if (ret && typeof ret.focus === 'function') {
      try { ret.focus(); } catch (_) {}
    }
  }

  async function confirmColabRelease() {
    if (state.releaseInFlight || !state.releaseContext) return;
    const doc = getDoc();
    const confirmBtn = doc && doc.getElementById('pgBtnConfirmColabRelease');
    const cancelBtn = doc && doc.getElementById('pgBtnCancelColabRelease');
    const email = state.releaseContext.email || '';

    state.releaseInFlight = true;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = '⏳ 释放中…';
    }
    if (cancelBtn) cancelBtn.disabled = true;

    try {
      const resp = await fetchJson('/api/colab/stop-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const d = resp.data || {};
      showToast(d.message || (d.ok ? '已发送释放指令' : '释放失败'), !!d.ok);
      if (d.colab) {
        state.colabSnapshot = d.colab;
        if (typeof global.renderColabModal === 'function') {
          global.renderColabModal(d.colab);
        } else {
          renderColabTriState(d.colab, email);
        }
      }
      if (typeof global.pollStatus === 'function') {
        global.pollStatus();
      }
      closeColabReleaseConfirm();
      return d;
    } catch (err) {
      showToast('释放会话异常：' + (err && err.message ? err.message : String(err)), false);
      return null;
    } finally {
      state.releaseInFlight = false;
      if (confirmBtn) confirmBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
    }
  }

  // ==================== 四、Grok 多账号托管（与 Google 并列，默认 Web，不回显敏感值） ====================

  const GROK_PROVIDERS = { web: 'Web', build: 'Build' };
  const GROK_VISIBLE_CHANNELS = ['Web', 'Build'];
  const GROK_ALLOWED_HOSTS = ['x.ai', 'grok.com'];

  function grokApi(action, payload) {
    return fetchJson('/api/grok-accounts/' + encodeURIComponent(action), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }

  function redactSecretText(text, secrets) {
    let out = String(text == null ? '' : text);
    (secrets || []).forEach((secret) => {
      const raw = String(secret || '');
      if (raw && out.indexOf(raw) !== -1) {
        out = out.split(raw).join('***');
      }
    });
    return out;
  }

  function grokErrorMessage(data, fallback, secrets) {
    const raw = (data && (data.error || data.message)) || fallback || '请求失败';
    return redactSecretText(raw, secrets);
  }

  function isAllowedGrokHost(hostname) {
    const host = String(hostname || '').toLowerCase();
    return GROK_ALLOWED_HOSTS.some((base) => host === base || host.endsWith('.' + base));
  }

  function sanitizeGrokVerificationUrl(raw) {
    try {
      const parsed = new URL(String(raw || '').trim());
      if (parsed.protocol !== 'https:') return '';
      if (parsed.username || parsed.password) return '';
      if (!isAllowedGrokHost(parsed.hostname)) return '';
      return parsed.toString();
    } catch (_) {
      return '';
    }
  }

  function sanitizeGrokUserCode(raw) {
    const code = String(raw || '').trim();
    if (!/^[A-Za-z0-9-]{4,32}$/.test(code)) return '';
    return code;
  }

  function normalizeGrokProvider(raw) {
    const key = String(raw || '').trim().toLowerCase().replace(/^grok_/, '');
    if (key === 'console') return 'console';
    return GROK_PROVIDERS[key] ? key : '';
  }

  function grokProviderLabel(provider) {
    return GROK_PROVIDERS[provider] || '未知渠道';
  }

  function isHiddenGrokConsoleChannel(raw) {
    const key = String(raw || '').trim().toLowerCase().replace(/^grok_/, '');
    return key === 'console';
  }

  function visibleGrokChannels(channels) {
    const list = Array.isArray(channels) ? channels.map(String) : [];
    const visible = list.filter((ch) => !isHiddenGrokConsoleChannel(ch) && (String(ch).toLowerCase() === 'web' || String(ch).toLowerCase() === 'build' || ch === 'Web' || ch === 'Build'));
    return visible.length ? visible : ['Web'];
  }

  function isConsoleOnlyGrokAccount(acc) {
    const provider = normalizeGrokProvider(acc && acc.provider);
    const providers = Array.isArray(acc && acc.providers) ? acc.providers.map((p) => normalizeGrokProvider(p) || String(p || '').toLowerCase()) : [];
    const hasWeb = !!(acc && (acc.web_id || provider === 'web' || providers.indexOf('web') !== -1));
    const hasBuild = !!(acc && (acc.build_id || provider === 'build' || providers.indexOf('build') !== -1));
    if (hasWeb || hasBuild) return false;
    return provider === 'console' || providers.indexOf('console') !== -1;
  }

  function isHealthyGrokStatus(raw) {
    const status = String(raw || '').trim().toLowerCase();
    return status === 'ok' || status === 'active' || status === 'ready';
  }

  function isGrokCooldownActive(rawUntil) {
    if (!rawUntil) return false;
    if (typeof rawUntil === 'number') {
      const ms = rawUntil > 1e12 ? rawUntil : rawUntil * 1000;
      return ms > Date.now();
    }
    const ts = Date.parse(String(rawUntil));
    return Number.isFinite(ts) && ts > Date.now();
  }

  function grokStatusMeta(acc) {
    if (acc && acc.enabled === false) {
      return { state: 'disabled', cls: 'pg-badge-muted', text: '已停用' };
    }
    if (acc && acc.needs_reauth) {
      return { state: 'err', cls: 'pg-badge-err', text: '需重新授权' };
    }
    const status = String((acc && acc.status) || '').trim().toLowerCase();
    if (isHealthyGrokStatus(status)) {
      return { state: 'ok', cls: 'pg-badge-ok', text: '正常' };
    }
    if (status === 'expired' || status === 'reauthrequired') {
      return { state: 'err', cls: 'pg-badge-err', text: '已过期' };
    }
    if (status === 'cooldown' || status === 'rate_limited') {
      return { state: 'warn', cls: 'pg-badge-warn', text: '冷却中' };
    }
    if (status === 'recovering' || status === 'recovery') {
      return { state: 'warn', cls: 'pg-badge-warn', text: '恢复中' };
    }
    if (status === 'warn') {
      return { state: 'warn', cls: 'pg-badge-warn', text: '告警' };
    }
    if (status === 'err' || status === 'error' || status === 'invalid' || status === 'failed') {
      return { state: 'err', cls: 'pg-badge-err', text: '异常' };
    }
    if (status === 'disabled') {
      return { state: 'disabled', cls: 'pg-badge-muted', text: '已停用' };
    }
    return { state: 'unknown', cls: 'pg-badge-muted', text: status && status !== 'unknown' ? String(acc.status) : '状态未知' };
  }

  function classifyGrokChannelState(acc, channel) {
    const isWeb = channel === 'web';
    const label = isWeb ? 'Web' : 'Build';
    const unified = acc && acc.product_status && typeof acc.product_status === 'object'
      ? acc.product_status[isWeb ? 'web' : 'build']
      : null;
    if (unified && typeof unified === 'object') {
      if (unified.manually_disabled === true || unified.state === 'disabled') {
        return { state: 'disabled', badgeCls: 'pg-badge-muted', headText: `${label} 已停用`, rowText: '已停用', subText: '已停用', ready: false };
      }
      if (unified.pending_confirmation === true || unified.state === 'pending') {
        return { state: 'warn', badgeCls: 'pg-badge-warn', headText: `${label} 待确认`, rowText: '待确认', subText: '待确认', ready: false };
      }
      if (unified.callable === true) {
        const alerts = Array.isArray(unified.alerts) ? unified.alerts : [];
        if (alerts.length || unified.state === 'warn') {
          return { state: 'warn', badgeCls: 'pg-badge-warn', headText: `${label} 告警`, rowText: '可用', subText: '可用但有告警', ready: true };
        }
        return { state: 'ok', badgeCls: 'pg-badge-ok', headText: label, rowText: '可用', subText: isWeb ? '已接入' : '已同步', ready: true };
      }
      if (unified.callable === false) {
        const alerts = Array.isArray(unified.alerts) ? unified.alerts.map((a) => String(a || '').toLowerCase()) : [];
        const reason = String(unified.reason || '').trim().toLowerCase();
        if (alerts.some((a) => /cooldown/.test(a)) || /cooldown/.test(reason)) {
          return { state: 'warn', badgeCls: 'pg-badge-warn', headText: `${label} 冷却中`, rowText: '冷却中', subText: '限流冷却', ready: false };
        }
        if (alerts.some((a) => /quota/.test(a)) || /quota/.test(reason)) {
          return { state: 'warn', badgeCls: 'pg-badge-warn', headText: `${label} 额度耗尽`, rowText: '额度耗尽', subText: '等待重置', ready: false };
        }
        if (unified.state === 'unknown' || unified.authorized === null) {
          return { state: 'unknown', badgeCls: 'pg-badge-muted', headText: `${label} 未知`, rowText: '状态未知', subText: '状态未知', ready: false };
        }
        if (unified.authorized === false || alerts.some((a) => a === 'reauth_required' || a === 'expired' || a === 'invalid' || a === 'unauth') || reason === 'expired' || reason === 'reauth_required') {
          return { state: 'err', badgeCls: 'pg-badge-err', headText: `${label} 需重登`, rowText: '需重登', subText: '凭据已过期', ready: false };
        }
        return { state: 'err', badgeCls: 'pg-badge-err', headText: `${label} 异常`, rowText: '不可用', subText: '不可用', ready: false };
      }
      return { state: 'unknown', badgeCls: 'pg-badge-muted', headText: `${label} 未知`, rowText: '状态未知', subText: '状态未知', ready: false };
    }
    const hasChannel = isWeb
      ? !!(acc.web_id || acc.provider === 'web')
      : !!(acc.build_id || acc.provider === 'build');
    if (!hasChannel) {
      return {
        state: 'missing',
        badgeCls: 'pg-badge-warn',
        headText: isWeb ? 'Web 待登录' : 'Build 待同步',
        rowText: isWeb ? '待登录' : '待同步',
        subText: isWeb ? '未接入' : '未同步',
        ready: false,
      };
    }

    const chEnabled = isWeb ? acc.web_enabled : acc.build_enabled;
    if (acc.enabled === false || chEnabled === false) {
      return {
        state: 'disabled',
        badgeCls: 'pg-badge-muted',
        headText: `${label} 已停用`,
        rowText: '已停用',
        subText: '已停用',
        ready: false,
      };
    }

    const chNeedsReauth = isWeb
      ? (acc.web_needs_reauth === true || (acc.web_needs_reauth == null && !!acc.needs_reauth))
      : (acc.build_needs_reauth === true || (acc.build_needs_reauth == null && acc.provider === 'build' && !!acc.needs_reauth));
    const rawChStatus = String((isWeb ? acc.web_status : acc.build_status) || '').trim().toLowerCase();
    const fallbackStatus = String(acc.status || '').trim().toLowerCase();
    const effectiveStatus = rawChStatus || ((isWeb || acc.provider === 'build') ? fallbackStatus : '');
    const chCooldown = isWeb ? acc.web_cooldown_until : acc.build_cooldown_until;
    const chReady = isWeb ? !!acc.web_ready : !!acc.build_ready;

    if (chNeedsReauth || effectiveStatus === 'expired' || effectiveStatus === 'reauthrequired') {
      return {
        state: 'err',
        badgeCls: 'pg-badge-err',
        headText: `${label} 已过期`,
        rowText: '需重登',
        subText: '凭据已过期',
        ready: false,
      };
    }
    if (effectiveStatus === 'err' || effectiveStatus === 'error' || effectiveStatus === 'invalid' || effectiveStatus === 'failed') {
      return {
        state: 'err',
        badgeCls: 'pg-badge-err',
        headText: `${label} 异常`,
        rowText: '异常',
        subText: '状态异常',
        ready: false,
      };
    }
    if (effectiveStatus === 'cooldown' || effectiveStatus === 'rate_limited' || isGrokCooldownActive(chCooldown)) {
      return {
        state: 'warn',
        badgeCls: 'pg-badge-warn',
        headText: `${label} 冷却中`,
        rowText: '冷却中',
        subText: '限流冷却',
        ready: false,
      };
    }
    if (effectiveStatus === 'recovering' || effectiveStatus === 'recovery') {
      return {
        state: 'warn',
        badgeCls: 'pg-badge-warn',
        headText: `${label} 恢复中`,
        rowText: '恢复中',
        subText: '自动恢复中',
        ready: false,
      };
    }
    if (effectiveStatus === 'warn') {
      return {
        state: 'warn',
        badgeCls: 'pg-badge-warn',
        headText: `${label} 告警`,
        rowText: '告警',
        subText: '需关注',
        ready: false,
      };
    }
    if (effectiveStatus === 'unknown' || (!chReady && !effectiveStatus)) {
      return {
        state: 'unknown',
        badgeCls: 'pg-badge-muted',
        headText: `${label} 未知`,
        rowText: '状态未知',
        subText: '状态未知',
        ready: false,
      };
    }
    if (!chReady) {
      return {
        state: 'warn',
        badgeCls: 'pg-badge-warn',
        headText: `${label} 待处理`,
        rowText: '待处理',
        subText: '未就绪',
        ready: false,
      };
    }
    return {
      state: 'ok',
      badgeCls: 'pg-badge-ok',
      headText: label,
      rowText: '可用',
      subText: isWeb ? '已接入' : '已同步',
      ready: true,
    };
  }

  function publicGrokAccount(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const rawProvider = normalizeGrokProvider(src.provider);
    const provider = rawProvider === 'console'
      ? (src.web_id ? 'web' : (src.build_id ? 'build' : 'console'))
      : (rawProvider || 'web');
    const status = String(src.status || '');
    const enabled = src.enabled !== false;
    const needsReauth = !!src.needs_reauth;
    const webId = String(src.web_id || (provider === 'web' ? src.id : '') || '');
    const buildId = String(src.build_id || (provider === 'build' ? src.id : '') || '');
    const hasWeb = !!(webId || provider === 'web');
    const hasBuild = !!(buildId || provider === 'build');
    const webNeedsReauth = src.web_needs_reauth == null ? null : !!src.web_needs_reauth;
    const buildNeedsReauth = src.build_needs_reauth == null ? null : !!src.build_needs_reauth;
    const webStatus = String(src.web_status || '');
    const buildStatus = String(src.build_status || '');
    const webEnabled = src.web_enabled == null ? null : !!src.web_enabled;
    const buildEnabled = src.build_enabled == null ? null : !!src.build_enabled;

    const webStatusHealthy = webStatus ? isHealthyGrokStatus(webStatus) : (status ? isHealthyGrokStatus(status) : true);
    const buildStatusHealthy = buildStatus
      ? isHealthyGrokStatus(buildStatus)
      : (provider === 'build' && status ? isHealthyGrokStatus(status) : true);

    const webReady = hasWeb
      && enabled
      && webEnabled !== false
      && !needsReauth
      && webNeedsReauth !== true
      && (typeof src.web_ready === 'boolean' ? src.web_ready : webStatusHealthy)
      && webStatusHealthy;

    const buildReady = hasBuild
      && enabled
      && buildEnabled !== false
      && buildNeedsReauth !== true
      && !(provider === 'build' && needsReauth)
      && (typeof src.build_ready === 'boolean' ? src.build_ready : buildStatusHealthy)
      && buildStatusHealthy;

    return {
      id: String(src.id || ''),
      label: String(src.label || '未命名账号'),
      provider,
      status,
      enabled,
      quota: String(src.quota == null ? '—' : src.quota),
      web_quota: String(src.web_quota || ''),
      build_quota: String(src.build_quota || ''),
      plan: String(src.plan || ''),
      quota_lines: Array.isArray(src.quota_lines) ? src.quota_lines.map(String) : [],
      needs_reauth: needsReauth,
      has_profile: !!src.has_profile,
      browser_open: !!src.browser_open,
      web_id: webId,
      build_id: buildId,
      web_ready: webReady,
      build_ready: buildReady,
      web_status: webStatus,
      build_status: buildStatus,
      web_enabled: webEnabled,
      build_enabled: buildEnabled,
      web_needs_reauth: webNeedsReauth,
      build_needs_reauth: buildNeedsReauth,
      build_refreshable: typeof src.build_refreshable === 'boolean' ? src.build_refreshable : null,
      build_refresh_due_at: typeof src.build_refresh_due_at === 'string' ? src.build_refresh_due_at.trim() : '',
      build_expires_at: typeof src.build_expires_at === 'string' ? src.build_expires_at.trim() : '',
      web_cooldown_until: src.web_cooldown_until || '',
      build_cooldown_until: src.build_cooldown_until || '',
      web_error: String(src.web_error || ''),
      build_error: String(src.build_error || ''),
      last_heal_at: src.last_heal_at || 0,
      last_heal_status: String(src.last_heal_status || ''),
      last_heal_message: String(src.last_heal_message || ''),
      providers: (Array.isArray(src.providers) ? src.providers.map(String) : [provider]).filter((p) => !isHiddenGrokConsoleChannel(p)),
      product_status: (src.product_status && typeof src.product_status === 'object') ? src.product_status : null,
    };
  }

  function setAccountHostTab(tab, opts) {
    const doc = getDoc();
    const prev = state.accountHostTab;
    const next = (tab === 'grok' || tab === 'muse') ? tab : 'google';
    state.accountHostTab = next;

    if (prev === 'muse' && next !== 'muse') {
      stopMusePolling();
      cancelMuseRename({ silent: true });
      if (state.museDeleteConfirmOpen && !state.museDeleteInFlight) {
        closeMuseDeleteConfirm();
      }
    }

    if (!doc) return next;

    const googleTab = doc.getElementById('accountTabGoogle');
    const grokTab = doc.getElementById('accountTabGrok');
    const museTab = doc.getElementById('accountTabMuse');
    const googlePanel = doc.getElementById('googleAccountPanel');
    const grokPanel = doc.getElementById('grokAccountPanel');
    const musePanel = doc.getElementById('museAccountPanel');
    const syncAllBtn = doc.getElementById('btnSyncAllAccounts');

    if (googleTab) {
      googleTab.classList.toggle('active', next === 'google');
      googleTab.setAttribute('aria-selected', next === 'google' ? 'true' : 'false');
    }
    if (grokTab) {
      grokTab.classList.toggle('active', next === 'grok');
      grokTab.setAttribute('aria-selected', next === 'grok' ? 'true' : 'false');
    }
    if (museTab) {
      museTab.classList.toggle('active', next === 'muse');
      museTab.setAttribute('aria-selected', next === 'muse' ? 'true' : 'false');
    }
    if (googlePanel) googlePanel.hidden = next !== 'google';
    if (grokPanel) grokPanel.hidden = next !== 'grok';
    if (musePanel) musePanel.hidden = next !== 'muse';
    if (syncAllBtn) syncAllBtn.hidden = next !== 'google';
    if (global.PrismGateNav && typeof global.PrismGateNav.syncAddDisclosureUi === 'function') {
      global.PrismGateNav.syncAddDisclosureUi();
    }

    if (next === 'grok') {
      refreshGrokPanel(true);
    } else if (next === 'muse') {
      state.musePollEpoch += 1;
      refreshMusePanel({ source: 'tab-open', quiet: false });
    } else if (
      next === 'google' &&
      !(opts && opts.skipGoogleRefresh) &&
      typeof global.refreshAccountSyncState === 'function' &&
      (prev !== 'google' || (typeof global.hasAccountSyncLoadError === 'function' && global.hasAccountSyncLoadError()))
    ) {
      global.refreshAccountSyncState({ reason: 'tab-switch' });
    }
    return next;
  }

  function renderGrokAuthState() {
    const doc = getDoc();
    if (!doc) return;
    const loginBox = doc.getElementById('grokLoginBox');
    const authedBox = doc.getElementById('grokAuthedBox');
    const hint = doc.getElementById('grokLoginHint');
    const fail = doc.getElementById('grokLoginFail');
    const failText = doc.getElementById('grokLoginFailText');
    const loadingBox = doc.getElementById('grokLoadingBox');
    if (loadingBox) loadingBox.hidden = !state.grokLoading;
    if (loginBox) loginBox.hidden = !!state.grokLoading || !!state.grokLoggedIn;
    if (authedBox) authedBox.hidden = !!state.grokLoading || !state.grokLoggedIn;
    if (hint) hint.hidden = !!state.grokAuthError;
    if (fail) fail.hidden = !state.grokAuthError;
    if (failText && state.grokAuthError) failText.textContent = state.grokAuthError;
    renderGrokChannelBar();
    renderGrokWebLoginBox();
  }

  function renderGrokChannelBar() {
    const doc = getDoc();
    if (!doc) return;
    const label = doc.getElementById('grokChannelLabel');
    const btn = doc.getElementById('btnGrokEnableBuild');
    const channels = visibleGrokChannels(state.grokChannels);
    const bar = doc.getElementById('grokChannelBar');
    if (label) label.textContent = '当前渠道：' + channels.join(' / ');
    if (btn) btn.hidden = !!state.grokBuildEnabled;
    if (bar) bar.hidden = !!state.grokBuildEnabled;
  }

  function renderGrokWebLoginBox() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('grokWebLoginBox');
    const statusEl = doc.getElementById('grokWebLoginStatus');
    const startBtn = doc.getElementById('btnGrokWebLogin');
    if (startBtn) startBtn.disabled = !!state.grokBusy;
    if (!box) return;
    if (!state.grokWebLogin) {
      box.hidden = true;
      if (statusEl) statusEl.textContent = '请在独立浏览器中完成 Grok 登录，完成后会自动接入。';
      return;
    }
    box.hidden = false;
    if (statusEl) statusEl.textContent = state.grokWebLogin.statusText || '请在独立浏览器中完成 Grok 登录，完成后会自动接入。';
  }

  function renderGrokDeviceBox() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('grokDeviceBox');
    const codeEl = doc.getElementById('grokDeviceCode');
    const linkEl = doc.getElementById('grokDeviceLink');
    const statusEl = doc.getElementById('grokDeviceStatus');
    const startBtn = doc.getElementById('btnGrokDeviceStart');
    const device = state.grokDevice;
    if (startBtn) startBtn.disabled = !!device || state.grokBusy;
    if (!box) return;
    if (!device) {
      box.hidden = true;
      if (codeEl) codeEl.textContent = '--------';
      if (linkEl) {
        if (typeof linkEl.removeAttribute === 'function') linkEl.removeAttribute('href');
        else linkEl.href = '';
        linkEl.textContent = '打开官方验证页';
      }
      if (statusEl) statusEl.textContent = '等待你在官方页面完成授权…';
      return;
    }
    box.hidden = false;
    if (codeEl) codeEl.textContent = device.userCode || '短码无效';
    if (linkEl) {
      if (device.verificationUrl) {
        if (typeof linkEl.setAttribute === 'function') linkEl.setAttribute('href', device.verificationUrl);
        else linkEl.href = device.verificationUrl;
        linkEl.textContent = device.verificationUrl;
      } else {
        if (typeof linkEl.removeAttribute === 'function') linkEl.removeAttribute('href');
        else linkEl.href = '';
        linkEl.textContent = '验证链接未通过安全校验';
      }
    }
    if (statusEl) statusEl.textContent = device.statusText || '等待你在官方页面完成授权…';
  }

  function renderGrokAccounts() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('grokAccountList');
    if (!box) return;
    const list = (Array.isArray(state.grokAccounts) ? state.grokAccounts : []).filter((acc) => !isConsoleOnlyGrokAccount(acc));
    if (!list.length) {
      box.innerHTML = '<div class="pg-acc-foot host-acc-empty">暂无已托管的 Grok 账号。点上方「添加账号」登录一次，即可同时接入 Web 和 Build。</div>';
      return;
    }
    box.innerHTML = list.map((acc) => {
      const id = esc(acc.id);
      const meta = grokStatusMeta(acc);
      const webCh = classifyGrokChannelState(acc, 'web');
      const buildCh = classifyGrokChannelState(acc, 'build');
      const loginId = acc.web_id || '';
      const loggedIn = webCh.ready && !acc.needs_reauth;
      const loginLabel = acc.browser_open ? '登录窗口已开' : (loggedIn ? '重新登录' : '登录');
      const healText = !loggedIn ? '登录后可自动续登' : (acc.has_profile ? '失效后自动续登' : '已登录，独立续登环境待补齐');
      const lastHealNote = acc.last_heal_message
        ? ` · 上次托管：${acc.last_heal_message}`
        : (acc.last_heal_status ? ` · 上次托管：${acc.last_heal_status}` : '');
      const channelText = `Web ${webCh.subText} · Build ${buildCh.subText}`;
      let cardLiveState = meta.state;
      if (!acc.enabled) {
        cardLiveState = 'disabled';
      } else if (webCh.state === 'err' || buildCh.state === 'err') {
        cardLiveState = 'err';
      } else if (webCh.state === 'warn' || buildCh.state === 'warn') {
        cardLiveState = 'warn';
      } else if (webCh.state === 'unknown' || buildCh.state === 'unknown') {
        cardLiveState = 'unknown';
      }
      const headStatusMeta = cardLiveState === meta.state
        ? meta
        : (cardLiveState === 'err'
          ? { state: 'err', cls: 'pg-badge-err', text: '需重新授权' }
          : (cardLiveState === 'warn'
            ? { state: 'warn', cls: 'pg-badge-warn', text: '部分告警' }
            : { state: 'unknown', cls: 'pg-badge-muted', text: '状态未知' }));
      const showHeadStatusBadge = headStatusMeta.state !== 'ok' && headStatusMeta.state !== 'disabled';
      const webRowCls = [
        'pg-gw-row',
        'grok-channel-row',
        webCh.state === 'disabled' ? 'is-disabled' : '',
        webCh.state === 'err' ? 'is-err' : (webCh.state === 'warn' ? 'is-warn' : ''),
      ].filter(Boolean).join(' ');
      const buildRowCls = [
        'pg-gw-row',
        'grok-channel-row',
        buildCh.state === 'disabled' ? 'is-disabled' : '',
        buildCh.state === 'err' ? 'is-err' : (buildCh.state === 'warn' ? 'is-warn' : ''),
      ].filter(Boolean).join(' ');
      const webNeedsReauth = webCh.state === 'err' && webCh.rowText === '需重登';
      const webBaseMsg = acc.web_error
        ? `${acc.web_error}${acc.web_quota ? ` · ${acc.web_quota}` : ''}`
        : (acc.web_quota || acc.quota || '额度未同步');
      const webMsg = webNeedsReauth
        ? `需重新登录（点「重新登录」恢复）${webBaseMsg && webBaseMsg !== '额度未同步' ? ` · ${webBaseMsg}` : ''}`
        : webBaseMsg;
      const hasBuildChannel = !!(acc.build_id || acc.provider === 'build');
      const buildNeedsReauth = (buildCh.state === 'err' && buildCh.rowText === '需重登')
        || acc.build_needs_reauth === true
        || (acc.build_needs_reauth == null && acc.provider === 'build' && !!acc.needs_reauth);
      let buildMsg = '';
      if (!hasBuildChannel) {
        const showQuota = acc.build_quota && acc.build_quota !== acc.build_error;
        buildMsg = acc.build_error
          ? `${acc.build_error}${showQuota ? ` · ${acc.build_quota}` : ''}`
          : (acc.build_quota || '额度未同步');
      } else if (buildNeedsReauth) {
        const parts = ['需设备授权（点「重新同步 Build」或「重新登录」重新授权）'];
        if (acc.build_error && !parts[0].includes(acc.build_error)) parts.push(acc.build_error);
        const expText = formatIsoLocal(acc.build_expires_at);
        if (expText) parts.push(`令牌到期 ${expText}`);
        buildMsg = parts.join(' · ');
      } else {
        const parts = [];
        if (acc.build_error) parts.push(acc.build_error);
        if (acc.build_quota && !parts.includes(acc.build_quota)) parts.push(acc.build_quota);
        if (acc.build_refreshable === true) parts.push('支持自动刷新');
        else if (acc.build_refreshable === false) parts.push('不支持自动刷新');
        const dueText = formatIsoLocal(acc.build_refresh_due_at);
        if (dueText) parts.push(`预计刷新 ${dueText}`);
        const expText = formatIsoLocal(acc.build_expires_at);
        if (expText) parts.push(`令牌到期 ${expText}`);
        buildMsg = parts.length ? parts.join(' · ') : '额度未同步';
      }
      const showBuildSyncBtn = acc.enabled && !buildCh.ready && buildCh.state !== 'disabled';
      return `
        <div class="pg-acc-card grok-acc-card" data-grok-account-id="${id}" data-grok-provider="${esc(acc.provider)}" data-grok-enabled="${acc.enabled ? '1' : '0'}" data-grok-reauth="${(acc.needs_reauth || webNeedsReauth || buildNeedsReauth) ? '1' : '0'}" data-pg-live-status="${esc(cardLiveState)}">
          <div class="pg-acc-head">
            <div class="pg-acc-meta">
              <strong class="pg-acc-email">${esc(acc.label)}</strong>
              ${acc.plan ? `<span class="pg-badge pg-badge-run">${esc(acc.plan)}</span>` : ''}
              <span class="pg-badge ${webCh.badgeCls}" data-grok-channel-badge="web" data-pg-live-state="${esc(webCh.state)}">${esc(webCh.headText)}</span>
              <span class="pg-badge ${buildCh.badgeCls}" data-grok-channel-badge="build" data-pg-live-state="${esc(buildCh.state)}">${esc(buildCh.headText)}</span>
              ${acc.enabled ? '' : '<span class="pg-badge pg-badge-muted">已停用</span>'}
              ${showHeadStatusBadge ? `<span class="pg-badge ${headStatusMeta.cls}" data-grok-status-badge="${esc(headStatusMeta.state)}">${esc(headStatusMeta.text)}</span>` : ''}
              ${acc.browser_open ? '<span class="pg-badge pg-badge-run">登录窗口已开</span>' : ''}
            </div>
            <div class="pg-acc-actions">
              <button type="button" class="btn btn-sm${loggedIn ? '' : ' btn-primary'}" data-pg-grok-action="web-login-start" data-grok-id="${esc(loginId)}">${esc(loginLabel)}</button>
              ${showBuildSyncBtn ? `<button type="button" class="btn btn-sm btn-primary" data-pg-grok-action="build-sync" data-grok-id="${esc(loginId || id)}" title="发起 Build 设备授权以补齐或重新同步令牌">${acc.build_id ? '重新同步 Build' : '补齐 Build'}</button>` : ''}
              <button type="button" class="btn btn-sm" data-pg-grok-action="refresh" data-grok-id="${id}" title="${acc.provider === 'build' ? '仅刷新 Build 令牌；如令牌失效需重新设备授权' : (acc.build_id ? 'Web 仅刷新额度（不续期），Build 刷新令牌；如凭据失效需设备授权或重新登录' : '仅刷新 Web 额度，不续期；会话失效请点「重新登录」')}">刷新</button>
              <button type="button" class="btn btn-sm" data-pg-grok-action="toggle" data-grok-id="${id}" data-grok-enabled="${acc.enabled ? '0' : '1'}">${acc.enabled ? '停用' : '启用'}</button>
              <button type="button" class="btn btn-sm btn-danger" data-pg-grok-action="delete" data-grok-id="${id}" data-grok-label="${esc(acc.label)}">删除</button>
            </div>
          </div>
          <div class="pg-gw-matrix">
            <div class="${webRowCls}" data-grok-channel="web" data-pg-live-state="${esc(webCh.state)}">
              <div class="pg-gw-name">Web<span class="pg-gw-live">${esc(webCh.subText)}</span></div>
              <span class="pg-badge ${webCh.badgeCls}" data-pg-live-badge="${esc(webCh.state)}">${esc(webCh.rowText)}</span>
              <div class="pg-gw-msg" title="${esc(webMsg)}">${esc(webMsg)}</div>
            </div>
            <div class="${buildRowCls}" data-grok-channel="build" data-pg-live-state="${esc(buildCh.state)}">
              <div class="pg-gw-name">Build<span class="pg-gw-live">${esc(buildCh.subText)}</span></div>
              <span class="pg-badge ${buildCh.badgeCls}" data-pg-live-badge="${esc(buildCh.state)}">${esc(buildCh.rowText)}</span>
              <div class="pg-gw-msg" title="${esc(buildMsg)}">${esc(buildMsg)}</div>
            </div>
          </div>
          <div class="pg-acc-foot">${esc(channelText)} · ${esc(healText)}${esc(lastHealNote)}</div>
        </div>
      `;
    }).join('');
  }

  function renderGrokPanel() {
    renderGrokAuthState();
    renderGrokDeviceBox();
    if (state.grokLoggedIn) renderGrokAccounts();
  }

  function clearGrokSecretsFromDom() {
    const doc = getDoc();
    if (!doc) return;
    const pwd = doc.getElementById('grokAdminPassword');
    if (pwd) pwd.value = '';
  }

  function stopGrokDevicePoll() {
    state.grokPollSeq += 1;
    if (state.grokPollTimer) {
      clearTimeout(state.grokPollTimer);
      state.grokPollTimer = null;
    }
  }

  function cancelGrokDeviceLogin(opts) {
    stopGrokDevicePoll();
    state.grokDevice = null;
    renderGrokDeviceBox();
    if (!(opts && opts.silent)) {
      showToast('已取消 Build 设备登录轮询', true);
    }
  }

  async function refreshGrokPanel(autoLogin = false) {
    if (autoLogin === true) {
      state.grokAuthPending = true;
      state.grokAuthError = '';
    }
    state.grokLoading = true;
    renderGrokPanel();
    try {
      const resp = await grokApi('list', autoLogin === true ? { auto_login: true } : {});
      const data = resp.data || {};
      if (resp.ok && data.ok) {
        state.grokLoggedIn = true;
        state.grokAuthPending = false;
        state.grokAuthError = '';
        state.grokAccounts = (Array.isArray(data.accounts) ? data.accounts : []).map(publicGrokAccount).filter((a) => a.id && !isConsoleOnlyGrokAccount(a));
        state.grokChannels = visibleGrokChannels(data.channels);
        state.grokBuildEnabled = !!data.build_enabled || state.grokChannels.indexOf('Build') !== -1;
        renderGrokPanel();
        return data;
      }
      state.grokLoggedIn = false;
      state.grokAccounts = [];
      state.grokAuthPending = false;
      state.grokAuthError = grokErrorMessage(data, '统一登录未完成。请到「设置 → 管理后台密码」检查凭据后重试。');
      cancelGrokDeviceLogin({ silent: true });
      cancelGrokWebLogin({ silent: true });
      renderGrokPanel();
      return data;
    } catch (err) {
      state.grokLoggedIn = false;
      state.grokAccounts = [];
      state.grokAuthPending = false;
      state.grokAuthError = '读取 Grok 账号失败：' + (err && err.message ? err.message : '网络错误');
      renderGrokPanel();
      showToast(state.grokAuthError, false);
      return null;
    } finally {
      state.grokLoading = false;
      renderGrokPanel();
    }
  }

  async function loginGrokAdmin() {
    const doc = getDoc();
    const input = doc && doc.getElementById('grokAdminPassword');
    const password = input ? String(input.value || '') : '';
    if (!password) {
      showToast('请输入本机管理员密码', false);
      return null;
    }
    if (state.grokBusy) return null;
    state.grokBusy = true;
    try {
      const resp = await grokApi('login', { password });
      const data = resp.data || {};
      clearGrokSecretsFromDom();
      if (!(resp.ok && data.ok)) {
        showToast(grokErrorMessage(data, '管理员登录失败', [password]), false);
        return data;
      }
      state.grokLoggedIn = true;
      state.grokAuthError = '';
      showToast('已使用统一凭据进入 Grok 托管', true);
      await refreshGrokPanel();
      return data;
    } catch (err) {
      clearGrokSecretsFromDom();
      showToast('管理员登录异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    } finally {
      state.grokBusy = false;
      renderGrokDeviceBox();
    }
  }

  async function logoutGrokAdmin() {
    cancelGrokDeviceLogin({ silent: true });
    clearGrokSecretsFromDom();
    try {
      const resp = await grokApi('logout', {});
      const data = resp.data || {};
      state.grokLoggedIn = false;
      state.grokAccounts = [];
      state.grokAuthError = '';
      cancelGrokWebLogin({ silent: true });
      renderGrokPanel();
      showToast(data.ok ? '已退出本机 Grok 管理员' : grokErrorMessage(data, '退出失败'), !!data.ok);
      if (data.ok) refreshGrokPanel(true);
      return data;
    } catch (err) {
      state.grokLoggedIn = false;
      state.grokAccounts = [];
      renderGrokPanel();
      showToast('退出异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  function scheduleGrokDevicePoll() {
    stopGrokDevicePoll();
    const device = state.grokDevice;
    if (!device || !device.sessionId) return;
    const seq = state.grokPollSeq;
    const waitMs = Math.max(1000, Math.min(15000, Number(device.intervalMs) || 5000));
    state.grokPollTimer = setTimeout(() => {
      pollGrokDevice(seq);
    }, waitMs);
  }

  function pollGrokDeviceNow() {
    return pollGrokDevice(state.grokPollSeq);
  }

  async function pollGrokDevice(seq) {
    if (seq !== state.grokPollSeq || !state.grokDevice) return null;
    const sessionId = state.grokDevice.sessionId;
    try {
      const resp = await grokApi('device-poll', { session_id: sessionId });
      if (seq !== state.grokPollSeq || !state.grokDevice) return null;
      const data = resp.data || {};
      if (!(resp.ok && data.ok !== false)) {
        state.grokDevice.statusText = grokErrorMessage(data, '设备登录轮询失败');
        renderGrokDeviceBox();
        scheduleGrokDevicePoll();
        return data;
      }
      const status = String(data.status || '').toLowerCase();
      if (status === 'succeeded' || status === 'syncfailed') {
        stopGrokDevicePoll();
        state.grokDevice = null;
        renderGrokDeviceBox();
        showToast(status === 'succeeded' ? 'Build 设备登录成功' : '设备授权已完成，但账号同步失败，请检查账号状态', status === 'succeeded');
        await refreshGrokPanel();
        return data;
      }
      if (status === 'expired') {
        stopGrokDevicePoll();
        state.grokDevice.statusText = '短码已过期，请重新开始设备登录';
        renderGrokDeviceBox();
        showToast('Build 设备登录已过期', false);
        state.grokDevice = null;
        renderGrokDeviceBox();
        return data;
      }
      state.grokDevice.statusText = '等待你在官方页面完成授权…';
      renderGrokDeviceBox();
      scheduleGrokDevicePoll();
      return data;
    } catch (err) {
      if (seq !== state.grokPollSeq || !state.grokDevice) return null;
      state.grokDevice.statusText = '轮询异常，稍后重试';
      renderGrokDeviceBox();
      scheduleGrokDevicePoll();
      return null;
    }
  }

  async function startGrokDeviceLogin() {
    if (!state.grokLoggedIn) {
      showToast('请先登录本机管理员', false);
      return null;
    }
    if (state.grokDevice) return null;
    try {
      const resp = await grokApi('device-start', {});
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        showToast(grokErrorMessage(data, '无法开始 Build 设备登录'), false);
        return data;
      }
      const userCode = sanitizeGrokUserCode(data.user_code);
      const verificationUrl = sanitizeGrokVerificationUrl(data.verification_url);
      const sessionId = String(data.session_id || '').trim();
      if (!sessionId || !userCode) {
        showToast('设备登录返回的短码或会话无效', false);
        return data;
      }
      const intervalSec = Number(data.interval);
      state.grokDevice = {
        sessionId,
        userCode,
        verificationUrl,
        intervalMs: Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec * 1000 : 5000,
        statusText: verificationUrl ? '等待你在官方页面完成授权…' : '验证链接未通过安全校验，请取消后重试',
      };
      renderGrokDeviceBox();
      if (verificationUrl) {
        scheduleGrokDevicePoll();
      }
      return data;
    } catch (err) {
      showToast('开始设备登录异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  function parseSsoLines(raw) {
    return String(raw || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  async function importGrokSsoAccounts() {
    const doc = getDoc();
    if (!state.grokLoggedIn) {
      showToast('请先登录本机管理员', false);
      return null;
    }
    const providerEl = doc && doc.getElementById('grokImportProvider');
    const ssoEl = doc && doc.getElementById('grokSsoInput');
    const provider = normalizeGrokProvider(providerEl && providerEl.value) || 'web';
    if (provider !== 'web') {
      showToast('仅支持导入 Web 账号', false);
      return null;
    }
    const lines = parseSsoLines(ssoEl && ssoEl.value);
    if (!lines.length) {
      showToast('请粘贴至少一条 SSO', false);
      return null;
    }
    if (ssoEl) ssoEl.value = '';
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const sso = lines[i];
      try {
        const resp = await grokApi('import', { provider, sso });
        const data = resp.data || {};
        if (resp.ok && data.ok) okCount += 1;
        else {
          failCount += 1;
          showToast(grokErrorMessage(data, `第 ${i + 1} 条导入失败`, [sso]), false);
        }
      } catch (err) {
        failCount += 1;
        showToast('导入异常：' + (err && err.message ? err.message : '网络错误'), false);
      }
    }
    await refreshGrokPanel();
    if (okCount) {
      showToast(`已导入 ${okCount} 个 ${grokProviderLabel(provider)} 账号${failCount ? `，失败 ${failCount} 条` : ''}`, failCount === 0);
    }
    return { okCount, failCount, provider };
  }

  async function refreshGrokAccount(id) {
    const acc = state.grokAccounts.find((item) => item.id === id);
    if (!acc) return null;
    try {
      const resp = await grokApi('refresh', { id });
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        const fallbackErr = acc.provider === 'build'
          ? '刷新 Build 令牌失败，如需恢复请重新完成设备授权'
          : '刷新 Web 额度失败（刷新不续期，会话失效请重新登录）';
        showToast(grokErrorMessage(data, fallbackErr), false);
        return data;
      }
      const okMsg = acc.provider === 'build'
        ? '已刷新 Build 令牌'
        : (acc.build_id ? '已刷新 Web 额度与 Build 令牌' : '已刷新 Web 额度（仅探活，不续期）');
      showToast(okMsg, true);
      await refreshGrokPanel();
      if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
      return data;
    } catch (err) {
      showToast('刷新异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  async function toggleGrokAccount(id, enabled) {
    try {
      const resp = await grokApi('toggle', { id, enabled: !!enabled });
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        showToast(grokErrorMessage(data, '更新启用状态失败'), false);
        return data;
      }
      showToast(enabled ? '已启用账号' : '已停用账号', true);
      await refreshGrokPanel();
      if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
      return data;
    } catch (err) {
      showToast('停启异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  async function deleteGrokAccount(id, label) {
    if (!id) {
      showToast('账号参数无效', false);
      return null;
    }
    if (!confirm('确定删除 ' + label + ' 吗？这会同时移除该账号的 Web、Build 和独立登录环境。')) {
      return null;
    }
    try {
      const resp = await grokApi('delete', { id: String(id) });
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        showToast(grokErrorMessage(data, '删除账号失败'), false);
        return data;
      }
      showToast('已删除账号', true);
      await refreshGrokPanel();
      if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
      return data;
    } catch (err) {
      showToast('删除异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  function stopGrokWebPoll() {
    state.grokWebPollSeq += 1;
    if (state.grokWebPollTimer) {
      clearTimeout(state.grokWebPollTimer);
      state.grokWebPollTimer = null;
    }
  }

  function cancelGrokWebLogin(opts) {
    const sessionId = state.grokWebLogin && state.grokWebLogin.sessionId;
    stopGrokWebPoll();
    state.grokWebLogin = null;
    renderGrokWebLoginBox();
    if (state.grokDevice) {
      stopGrokDevicePoll();
      state.grokDevice = null;
      renderGrokDeviceBox();
    }
    if (sessionId) {
      grokApi('web-login-cancel', { session_id: sessionId }).catch(() => {});
    }
    if (!(opts && opts.silent)) {
      showToast('已取消网页登录', true);
    }
  }

  function scheduleGrokWebPoll() {
    stopGrokWebPoll();
    const session = state.grokWebLogin;
    if (!session || !session.sessionId) return;
    const seq = state.grokWebPollSeq;
    state.grokWebPollTimer = setTimeout(() => {
      pollGrokWebLogin(seq);
    }, 2000);
  }

  async function pollGrokWebLogin(seq) {
    if (seq !== state.grokWebPollSeq || !state.grokWebLogin) return null;
    const sessionId = state.grokWebLogin.sessionId;
    try {
      const resp = await grokApi('web-login-poll', { session_id: sessionId });
      if (seq !== state.grokWebPollSeq || !state.grokWebLogin) return null;
      const data = resp.data || {};
      if (!(resp.ok && data.ok !== false)) {
        state.grokWebLogin.statusText = grokErrorMessage(data, '网页登录轮询失败');
        renderGrokWebLoginBox();
        scheduleGrokWebPoll();
        return data;
      }
      const status = String(data.status || '').toLowerCase();
      if (status === 'succeeded') {
        stopGrokWebPoll();
        state.grokWebLogin = null;
        renderGrokWebLoginBox();
        if (state.grokDevice) {
          stopGrokDevicePoll();
          state.grokDevice = null;
          renderGrokDeviceBox();
        }
        showToast(data.build_linked ? 'Web 和 Build 已接入' : '账号已接入', true);
        await refreshGrokPanel();
        return data;
      }
      if (status === 'expired' || status === 'cancelled') {
        stopGrokWebPoll();
        state.grokWebLogin = null;
        renderGrokWebLoginBox();
        showToast('登录已结束，请重新打开', false);
        return data;
      }
      if (data.needs_device && data.user_code) {
        beginGrokDeviceFromResult({
          session_id: data.device_session_id || data.session_id,
          user_code: data.user_code,
          verification_url: data.verification_url,
          interval: data.interval,
        }, data.web_ready
          ? 'Web 已接入。请在同一独立浏览器中批准 Build 授权。'
          : '请在同一独立浏览器中完成 Web 登录，并批准 Build 授权。', false, false);
      }
      state.grokWebLogin.statusText = data.build_error
        ? data.build_error
        : (data.web_ready
          ? 'Web 已接入，登录窗口会保持打开。请在同一浏览器中批准 Build 授权…'
          : '请在独立浏览器中完成 Web 登录。登录完成后窗口不会关闭。');
      renderGrokWebLoginBox();
      scheduleGrokWebPoll();
      return data;
    } catch (err) {
      if (state.grokWebLogin) {
        state.grokWebLogin.statusText = '网页登录轮询异常：' + (err && err.message ? err.message : '网络错误');
        renderGrokWebLoginBox();
        scheduleGrokWebPoll();
      }
      return null;
    }
  }

  async function startGrokWebLogin(accountId) {
    if (!state.grokLoggedIn) {
      showToast('请先完成统一登录', false);
      return null;
    }
    if (state.grokBusy) return null;
    if (state.grokWebLogin && accountId && state.grokWebLogin.accountId && state.grokWebLogin.accountId !== String(accountId)) {
      showToast('请先完成或取消当前登录窗口，再打开另一个账号', false);
      return null;
    }
    if (state.grokWebLogin && !accountId) {
      showToast('登录窗口已打开，请在该独立浏览器中完成 Web 登录和 Build 授权', true);
    }
    state.grokBusy = true;
    renderGrokWebLoginBox();
    try {
      const payload = accountId ? { id: String(accountId) } : {};
      const resp = await grokApi('web-login-start', payload);
      const data = resp.data || {};
      if (!(resp.ok && data.ok && data.session_id)) {
        showToast(grokErrorMessage(data, '无法打开网页登录'), false);
        return data;
      }
      state.grokWebLogin = {
        sessionId: String(data.session_id),
        accountId: accountId ? String(accountId) : '',
        statusText: data.reused
          ? '该账号的独立登录窗口已在运行。请先完成 Web 登录，窗口会保持打开。'
          : '已打开该账号的独立浏览器。请先完成 Web 登录，完成后窗口会继续打开 Build 授权页。',
      };
      if (data.needs_device && data.user_code) {
        beginGrokDeviceFromResult({
          session_id: data.device_session_id,
          user_code: data.user_code,
          verification_url: data.verification_url,
          interval: data.interval,
        }, '请在同一独立浏览器中完成 Web 登录，并批准 Build 授权。', false);
      }
      renderGrokWebLoginBox();
      if (global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
        global.PrismGateNav.setAddPanelOpen('grok', true);
      }
      scheduleGrokWebPoll();
      return data;
    } catch (err) {
      showToast('打开网页登录失败：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    } finally {
      state.grokBusy = false;
      renderGrokWebLoginBox();
    }
  }

  function beginGrokDeviceFromResult(data, statusText, pollDevice, openPanel) {
    const userCode = sanitizeGrokUserCode(data.user_code);
    const verificationUrl = sanitizeGrokVerificationUrl(data.verification_url);
    const sessionId = String(data.session_id || '').trim();
    if (!sessionId || !userCode) {
      showToast('Build 设备授权返回无效', false);
      return null;
    }
    const intervalSec = Number(data.interval);
    const sameSession = state.grokDevice && state.grokDevice.sessionId === sessionId;
    state.grokDevice = {
      sessionId,
      userCode,
      verificationUrl,
      intervalMs: Number.isFinite(intervalSec) && intervalSec > 0 ? intervalSec * 1000 : 5000,
      statusText: statusText || '等待你在官方页面完成 Build 授权…',
    };
    renderGrokDeviceBox();
    if (openPanel !== false && !sameSession && global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
      global.PrismGateNav.setAddPanelOpen('grok', true);
    }
    if (verificationUrl && !sameSession && pollDevice !== false) scheduleGrokDevicePoll();
    if (!sameSession) showToast('请在独立浏览器中完成登录授权', true);
    return state.grokDevice;
  }

  async function syncGrokBuild(accountId) {
    if (!state.grokLoggedIn) {
      showToast('请先完成统一登录', false);
      return null;
    }
    if (!accountId) {
      showToast('账号参数无效', false);
      return null;
    }
    try {
      const resp = await grokApi('build-sync', { id: String(accountId) });
      const data = resp.data || {};
      if (!(resp.ok && data.ok !== false)) {
        showToast(grokErrorMessage(data, '补齐 Build 失败'), false);
        return data;
      }
      if (data.needs_device) {
        beginGrokDeviceFromResult(data, '请在该账号的独立浏览器中批准 Build 授权。');
        return data;
      }
      showToast(data.build_linked ? 'Build 已接入' : 'Build 仍未完成', !!data.build_linked);
      await refreshGrokPanel();
      return data;
    } catch (err) {
      showToast('补齐 Build 异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  async function enableGrokBuildChannel() {
    if (!state.grokLoggedIn) {
      showToast('请先完成统一登录', false);
      return null;
    }
    try {
      const resp = await grokApi('enable-build', {});
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        showToast(grokErrorMessage(data, '开启 Build 失败'), false);
        return data;
      }
      showToast('已开启 Build 目录，仅用于查看模型和路由', true);
      await refreshGrokPanel();
      if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
      return data;
    } catch (err) {
      showToast('开启 Build 异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  function beginGrokReauth(id, provider) {
    const doc = getDoc();
    const kind = normalizeGrokProvider(provider);
    if (kind === 'web') {
      startGrokWebLogin(id);
      return;
    }
    if (kind === 'build') {
      startGrokDeviceLogin();
      return;
    }
    if (kind === 'console') {
      showToast('当前仅开放 Web / Build 渠道', true);
      return;
    }
    const select = doc && doc.getElementById('grokImportProvider');
    const sso = doc && doc.getElementById('grokSsoInput');
    if (select) select.value = 'web';
    if (sso && typeof sso.focus === 'function') sso.focus();
    showToast('请粘贴该 Web 账号的新 SSO 后重新导入', true);
  }

  function handleGrokAction(act, target) {
    if (act === 'login') return loginGrokAdmin();
    if (act === 'retry-login') return refreshGrokPanel(true);
    if (act === 'open-auth-settings') {
      if (typeof global.openAdminAuthModal === 'function') global.openAdminAuthModal();
      return null;
    }
    if (act === 'logout') return logoutGrokAdmin();
    if (act === 'reload') return refreshGrokPanel();
    if (act === 'enable-build') return enableGrokBuildChannel();
    if (act === 'web-login-start') {
      const accountId = target && target.getAttribute ? (target.getAttribute('data-grok-id') || '') : '';
      return startGrokWebLogin(accountId);
    }
    if (act === 'web-login-cancel') {
      cancelGrokWebLogin();
      return null;
    }
    if (act === 'build-sync') {
      const accountId = target && target.getAttribute ? (target.getAttribute('data-grok-id') || '') : '';
      return syncGrokBuild(accountId);
    }
    if (act === 'device-start') return startGrokDeviceLogin();
    if (act === 'device-cancel') {
      cancelGrokDeviceLogin();
      return null;
    }
    if (act === 'import') return importGrokSsoAccounts();
    const id = target && target.getAttribute ? (target.getAttribute('data-grok-id') || '') : '';
    if (act === 'refresh') return refreshGrokAccount(id);
    if (act === 'toggle') {
      const enabled = target.getAttribute('data-grok-enabled') === '1';
      return toggleGrokAccount(id, enabled);
    }
    if (act === 'delete') {
      const label = target && target.getAttribute ? (target.getAttribute('data-grok-label') || '该账号') : '该账号';
      return deleteGrokAccount(id, label);
    }
    if (act === 'reauth') {
      beginGrokReauth(id, target.getAttribute('data-grok-provider'));
      return null;
    }
    return null;
  }

  // ==================== 四点五、Muse 多账号原生托管（只读轮询 + 主动检测/保活 + 扩展引导 + 保留高级后台） ====================

  const MUSE_POLL_MS = 4000;
  const DEFAULT_MUSE_PORT = 18610;
  const DEFAULT_MUSE_HOST = '127.0.0.1';
  const DEFAULT_MUSE_EXT_PATH = '/admin/extension';
  const MUSE_ADMIN_ALLOWED_PATHS = ['/', '/admin', '/admin/'];
  const MUSE_NEAR_EXPIRY_SEC = 72 * 3600;

  function museApi(action, payload) {
    return fetchJson('/api/muse-accounts/' + encodeURIComponent(action), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
    });
  }

  function parseUnixSec(val) {
    if (val === null || val === undefined || val === '') return null;
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return null;
    return Math.floor(num);
  }

  function formatMuseShortId(id) {
    const clean = String(id == null ? '' : id).trim();
    if (!clean) return '—';
    return clean.length <= 8 ? clean : clean.slice(0, 8);
  }

  function formatRemainingDuration(diffSec) {
    const sec = Math.max(0, Math.floor(Number(diffSec) || 0));
    if (sec <= 0) return '已到期';
    if (sec < 60) return '不到 1 分钟';
    if (sec < 3600) return `${Math.ceil(sec / 60)} 分钟`;
    if (sec < 86400) {
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      return m > 0 ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
    }
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    return h > 0 ? `${d} 天 ${h} 小时` : `${d} 天`;
  }

  function getTrustedMusePortFromSnapshot(snapshot) {
    const svcs = (snapshot && Array.isArray(snapshot.services)) ? snapshot.services : [];
    const museSvc = svcs.find((s) => s && s.id === 'muse2api');
    const p = Number(museSvc && museSvc.port);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    return null;
  }

  function getExpectedMusePort() {
    const trusted = getTrustedMusePortFromSnapshot(state.statusSnapshot);
    return trusted !== null ? trusted : DEFAULT_MUSE_PORT;
  }

  function isMuseLoopbackCandidateForPending(raw, kind) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return false;
    if (text.startsWith('//') || text.indexOf('\\') !== -1) return false;
    try {
      const parsed = text.startsWith('/')
        ? new URL(text, `http://${DEFAULT_MUSE_HOST}:${DEFAULT_MUSE_PORT}/`)
        : new URL(text);
      if (parsed.protocol !== 'http:') return false;
      if (parsed.username || parsed.password) return false;
      if (parsed.hostname !== DEFAULT_MUSE_HOST) return false;
      const p = Number(parsed.port || '80');
      if (!Number.isInteger(p) || p < 1 || p > 65535) return false;
      if (parsed.search || parsed.hash) return false;
      if (kind === 'extension') return parsed.pathname === DEFAULT_MUSE_EXT_PATH;
      if (kind === 'admin') return MUSE_ADMIN_ALLOWED_PATHS.indexOf(parsed.pathname) !== -1;
      return false;
    } catch (_) {
      return false;
    }
  }

  function applyMuseTrustedUrlField(kind, rawValue) {
    const isExt = kind === 'extension';
    const urlKey = isExt ? 'museExtensionUrl' : 'museAdminUrl';
    const invKey = isExt ? 'museExtensionUrlInvalid' : 'museAdminUrlInvalid';
    const pendKey = isExt ? 'museExtensionUrlPending' : 'museAdminUrlPending';
    const relKey = isExt ? 'museExtensionUrlFromRelative' : 'museAdminUrlFromRelative';
    const raw = rawValue == null ? '' : String(rawValue).trim();
    if (!raw) {
      state[urlKey] = '';
      state[invKey] = false;
      state[pendKey] = '';
      state[relKey] = false;
      return;
    }
    const hasTrustedPort = state.museTrustedPort !== null;
    const safe = sanitizeMuseTrustedUrl(raw, kind);
    state[urlKey] = safe;
    state[invKey] = !safe;
    state[relKey] = !!(safe && raw.startsWith('/'));
    if (!hasTrustedPort && isMuseLoopbackCandidateForPending(raw, kind)) {
      state[pendKey] = raw;
    } else {
      state[pendKey] = '';
    }
  }

  function reconcileMuseTrustedUrls(prevTrustedPort, nextTrustedPort) {
    ['extension', 'admin'].forEach((kind) => {
      const isExt = kind === 'extension';
      const urlKey = isExt ? 'museExtensionUrl' : 'museAdminUrl';
      const invKey = isExt ? 'museExtensionUrlInvalid' : 'museAdminUrlInvalid';
      const pendKey = isExt ? 'museExtensionUrlPending' : 'museAdminUrlPending';
      const relKey = isExt ? 'museExtensionUrlFromRelative' : 'museAdminUrlFromRelative';
      const pending = state[pendKey];
      if (pending && nextTrustedPort !== null) {
        state[pendKey] = '';
        const safe = sanitizeMuseTrustedUrl(pending, kind);
        state[urlKey] = safe;
        state[invKey] = !safe;
        state[relKey] = !!(safe && pending.startsWith('/'));
        return;
      }
      if (prevTrustedPort !== null && prevTrustedPort !== nextTrustedPort && !state[invKey]) {
        if (state[relKey] && nextTrustedPort !== null) {
          const path = isExt ? DEFAULT_MUSE_EXT_PATH : '/';
          state[urlKey] = sanitizeMuseTrustedUrl(path, kind);
        } else if (state[urlKey]) {
          state[urlKey] = '';
          state[relKey] = false;
        }
      }
    });
  }

  function sanitizeMuseTrustedUrl(raw, kind) {
    const text = String(raw == null ? '' : raw).trim();
    if (!text) return '';
    // 禁止协议相对 URL（如 //evil.example/admin/extension）及反斜杠混淆
    if (text.startsWith('//') || text.indexOf('\\') !== -1) return '';
    const expectedPort = getExpectedMusePort();
    const expectedBase = `http://${DEFAULT_MUSE_HOST}:${expectedPort}/`;
    try {
      const parsed = text.startsWith('/') ? new URL(text, expectedBase) : new URL(text);
      if (parsed.protocol !== 'http:') return '';
      if (parsed.username || parsed.password) return '';
      if (parsed.hostname !== DEFAULT_MUSE_HOST) return '';
      const parsedPort = parsed.port || '80';
      if (String(parsedPort) !== String(expectedPort)) return '';
      if (parsed.search || parsed.hash) return '';
      if (kind === 'extension') {
        if (parsed.pathname !== DEFAULT_MUSE_EXT_PATH) return '';
      } else if (kind === 'admin') {
        if (MUSE_ADMIN_ALLOWED_PATHS.indexOf(parsed.pathname) === -1) return '';
      } else {
        return '';
      }
      return parsed.toString();
    } catch (_) {
      return '';
    }
  }

  function resolveMuseAdminUrl() {
    if (state.museAdminUrlInvalid) return '';
    const direct = sanitizeMuseTrustedUrl(state.museAdminUrl, 'admin');
    if (direct) return direct;
    const svcs = (state.statusSnapshot && Array.isArray(state.statusSnapshot.services))
      ? state.statusSnapshot.services
      : [];
    const museSvc = svcs.find((s) => s && s.id === 'muse2api');
    const fromStatus = sanitizeMuseTrustedUrl(museSvc && museSvc.admin_url, 'admin');
    if (fromStatus) return fromStatus;
    return `http://${DEFAULT_MUSE_HOST}:${getExpectedMusePort()}/`;
  }

  function resolveMuseExtensionUrl() {
    if (state.museExtensionUrlInvalid) return '';
    const direct = sanitizeMuseTrustedUrl(state.museExtensionUrl, 'extension');
    if (direct) return direct;
    return `http://${DEFAULT_MUSE_HOST}:${getExpectedMusePort()}${DEFAULT_MUSE_EXT_PATH}`;
  }

  async function openDesktopBrowserUrl(safeUrl, label) {
    if (!safeUrl) {
      showToast(`${label || '链接'}未通过本机安全校验，已阻止打开`, false);
      return false;
    }
    try {
      if (typeof global.openUrl === 'function') {
        const res = await Promise.resolve(global.openUrl(safeUrl));
        if (res && res.ok === false) {
          showToast(res.message || `打开${label || '链接'}失败`, false);
          return false;
        }
      } else {
        const resp = await fetchJson('/api/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'url', target: safeUrl }),
        });
        if (!resp.ok || (resp.data && resp.data.ok === false)) {
          showToast((resp.data && (resp.data.message || resp.data.error)) || `打开${label || '链接'}失败`, false);
          return false;
        }
      }
      showToast(`已通过系统浏览器打开${label || '链接'}`, true);
      return true;
    } catch (err) {
      showToast(`打开${label || '链接'}失败：` + (err && err.message ? err.message : '网络错误'), false);
      return false;
    }
  }

  function openMuseExtensionDownload() {
    const safeUrl = sanitizeMuseTrustedUrl(resolveMuseExtensionUrl(), 'extension');
    return openDesktopBrowserUrl(safeUrl, ' Muse2API 扩展下载地址');
  }

  function openMuseAdminPage() {
    const safeUrl = sanitizeMuseTrustedUrl(resolveMuseAdminUrl(), 'admin');
    return openDesktopBrowserUrl(safeUrl, ' Muse2API 高级后台');
  }

  function museErrorMessage(data, fallback) {
    const raw = (data && (data.error || data.message)) || fallback || '请求失败';
    return String(raw);
  }

  function normalizeMuseAccount(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const id = String(src.id == null ? '' : src.id).trim();
    const rawLabel = String(src.label == null ? '' : src.label).trim();
    const enabled = typeof src.enabled === 'boolean' ? src.enabled : null;
    const rawState = String(src.state == null ? '' : src.state).trim().toLowerCase();
    const validStates = ['ok', 'warn', 'err', 'unknown', 'disabled'];
    let resolvedState = validStates.indexOf(rawState) !== -1 ? rawState : 'unknown';
    if (enabled === false) resolvedState = 'disabled';
    const rawKind = src.keepalive_kind == null ? '' : String(src.keepalive_kind).trim().toLowerCase();
    const validKinds = ['success', 'transient', 'reauth', 'busy', 'skipped', 'none'];
    return {
      id,
      shortId: formatMuseShortId(id),
      label: rawLabel || '未命名账号',
      rawLabel,
      enabled: enabled === null ? (resolvedState !== 'disabled') : enabled,
      state: resolvedState,
      usable: typeof src.usable === 'boolean' ? src.usable : null,
      video_usable: typeof src.video_usable === 'boolean' ? src.video_usable : null,
      expires_at: parseUnixSec(src.expires_at),
      video_cooldown_until: parseUnixSec(src.video_cooldown_until),
      one_tap_due: typeof src.one_tap_due === 'boolean' ? src.one_tap_due : null,
      last_keepalive_at: parseUnixSec(src.last_keepalive_at),
      last_keepalive_action_at: parseUnixSec(src.last_keepalive_action_at),
      last_keepalive_status: src.last_keepalive_status == null || String(src.last_keepalive_status).trim() === ''
        ? null
        : String(src.last_keepalive_status).trim(),
      keepalive_kind: validKinds.indexOf(rawKind) !== -1 ? rawKind : null,
      needs_reauth: typeof src.needs_reauth === 'boolean' ? src.needs_reauth : null,
      transient_failure: typeof src.transient_failure === 'boolean' ? src.transient_failure : null,
      reason: src.reason == null ? '' : String(src.reason).trim(),
    };
  }

  function buildMuseAccountsFingerprint(list) {
    return (Array.isArray(list) ? list : [])
      .map((a) => [
        a.id,
        a.label,
        a.enabled ? '1' : '0',
        a.state,
        a.usable === null ? '?' : (a.usable ? '1' : '0'),
        a.video_usable === null ? '?' : (a.video_usable ? '1' : '0'),
        a.expires_at === null ? '' : String(a.expires_at),
        a.video_cooldown_until === null ? '' : String(a.video_cooldown_until),
        a.one_tap_due === null ? '?' : (a.one_tap_due ? '1' : '0'),
        a.last_keepalive_at === null ? '' : String(a.last_keepalive_at),
        a.last_keepalive_action_at === null ? '' : String(a.last_keepalive_action_at),
        a.last_keepalive_status == null ? '' : a.last_keepalive_status,
        a.keepalive_kind == null ? '' : a.keepalive_kind,
        a.needs_reauth === null ? '?' : (a.needs_reauth ? '1' : '0'),
        a.transient_failure === null ? '?' : (a.transient_failure ? '1' : '0'),
        a.reason || '',
        JSON.stringify(museProductStatusFor(a) || null),
      ].join('|'))
      .sort()
      .join('\n');
  }

  function indexMuseProductStatus(list) {
    const map = {};
    (Array.isArray(list) ? list : []).forEach((item) => {
      const key = String((item && item.account_key) || '').trim();
      if (key) map[key] = item;
    });
    return map;
  }

  function museProductStatusFor(acc) {
    const key = String((acc && acc.id) || '').trim();
    if (!key) return null;
    const map = state.museProductStatusByKey || {};
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
  }

  function classifyMuseHealth(acc, nowSec) {
    const unified = museProductStatusFor(acc);
    if (unified) {
      if (unified.manually_disabled === true || unified.state === 'disabled') {
        return {
          state: 'disabled',
          badgeCls: 'pg-badge-muted',
          badgeText: '已停用',
          usableSub: '已停用',
          detailText: '账号已停用',
          expiryBadgeHtml: '',
        };
      }
      if (unified.pending_confirmation === true || unified.state === 'pending') {
        return {
          state: 'warn',
          badgeCls: 'pg-badge-warn',
          badgeText: '待确认',
          usableSub: '待确认',
          detailText: '当前状态待确认',
          expiryBadgeHtml: '',
        };
      }
      const alerts = Array.isArray(unified.alerts) ? unified.alerts.map((a) => String(a || '').toLowerCase()) : [];
      const reason = String(unified.reason || '').trim().toLowerCase();
      const explicitReauth = acc.needs_reauth === true || alerts.includes('needs_reauth') || alerts.includes('reauth_required');
      const isTransientUnconfirmed = !explicitReauth && (
        alerts.includes('keepalive_unconfirmed')
        || reason === 'keepalive_unconfirmed'
        || acc.transient_failure === true
        || acc.keepalive_kind === 'transient'
      );
      if (explicitReauth && unified.callable !== true) {
        const isExpired = alerts.some((a) => /expired/.test(a)) || /expired/.test(reason);
        return {
          state: 'err',
          badgeCls: 'pg-badge-err',
          badgeText: isExpired ? '已过期' : '需插件重导',
          usableSub: '对话/生图不可用',
          detailText: '登录态已失效，需重新授权（不会自动重登）；请点「更新登录」通过浏览器扩展重新导入',
          expiryBadgeHtml: isExpired ? '<span class="pg-badge pg-badge-err" data-muse-expiry-badge="expired">已过期</span>' : '',
        };
      }
      const imageOk = unified.capabilities && unified.capabilities.image ? unified.capabilities.image.callable === true : unified.callable === true;
      if (unified.callable === true || imageOk) {
        const videoCooling = (unified.capabilities && unified.capabilities.video && unified.capabilities.video.cooldown === true)
          || alerts.some((a) => a === 'video_cooldown');
        const isDue = alerts.includes('renewal_due') || reason === 'renewal_due' || acc.one_tap_due === true;
        const isExpiring = isDue || alerts.includes('expiring') || reason === 'expiring';
        const unconfirmedSuffix = isTransientUnconfirmed ? '；最近保活未确认，可稍后重试' : '';
        if (isExpiring) {
          return {
            state: 'warn',
            badgeCls: 'pg-badge-warn',
            badgeText: '临期告警',
            usableSub: '对话/生图可用',
            detailText: (videoCooling
              ? '账号临期（可点「尝试续期」延长有效会话），且视频通道冷却中；失效需扩展重新授权，不会自动重登'
              : '账号临期，可点「尝试续期」延长有效会话；失效后需通过扩展重新授权，不会自动重登') + unconfirmedSuffix,
            expiryBadgeHtml: `<span class="pg-badge pg-badge-warn" data-muse-expiry-badge="soon">${isDue ? '临期 · 待续签' : '临期'}</span>`,
          };
        }
        if (videoCooling) {
          return {
            state: 'warn',
            badgeCls: 'pg-badge-warn',
            badgeText: '对话/生图可用',
            usableSub: '对话/生图可用',
            detailText: '视频通道冷却中（不影响对话和生图，非凭据失效）' + unconfirmedSuffix,
            expiryBadgeHtml: '',
          };
        }
        if (isTransientUnconfirmed) {
          return {
            state: 'warn',
            badgeCls: 'pg-badge-warn',
            badgeText: '保活未确认',
            usableSub: '对话/生图可用',
            detailText: '保活未确认（超时或网络抖动，非登录过期），会话仍可能可用，可稍后重试',
            expiryBadgeHtml: '',
          };
        }
        if (unified.state === 'warn') {
          return {
            state: 'warn',
            badgeCls: 'pg-badge-warn',
            badgeText: '告警',
            usableSub: '对话/生图可用',
            detailText: '当前可用，但有告警',
            expiryBadgeHtml: '',
          };
        }
        return {
          state: 'ok',
          badgeCls: 'pg-badge-ok',
          badgeText: '正常',
          usableSub: '对话/生图可用',
          detailText: '正常',
          expiryBadgeHtml: '',
        };
      }
      if (unified.callable === false && (unified.state === 'unknown' || unified.authorized === null)) {
        return {
          state: 'unknown',
          badgeCls: 'pg-badge-muted',
          badgeText: '状态未知',
          usableSub: '可用性未知',
          detailText: '当前健康状态未知',
          expiryBadgeHtml: '',
        };
      }
      if (unified.callable === false) {
        const isExpired = alerts.some((a) => /expired/.test(a)) || /expired/.test(reason);
        return {
          state: 'err',
          badgeCls: 'pg-badge-err',
          badgeText: isExpired ? '已过期' : '需插件重导',
          usableSub: '对话/生图不可用',
          detailText: '登录态已失效，需重新授权（不会自动重登）；请点「更新登录」通过浏览器扩展重新导入',
          expiryBadgeHtml: isExpired ? '<span class="pg-badge pg-badge-err" data-muse-expiry-badge="expired">已过期</span>' : '',
        };
      }
      return {
        state: 'unknown',
        badgeCls: 'pg-badge-muted',
        badgeText: '状态未知',
        usableSub: '可用性未知',
        detailText: '当前健康状态未知',
        expiryBadgeHtml: '',
      };
    }
    const isDisabled = !acc.enabled || acc.state === 'disabled';
    const isExpired = !isDisabled && acc.expires_at !== null && acc.expires_at <= nowSec;
    const isSoonByExp = !isDisabled && !isExpired && acc.expires_at !== null && (acc.expires_at - nowSec) <= MUSE_NEAR_EXPIRY_SEC;
    const isDue = !isDisabled && !isExpired && acc.one_tap_due === true;
    const isExpiringSoon = isSoonByExp || isDue;
    const isExplicitReauth = !isDisabled && (acc.state === 'err' || acc.needs_reauth === true || acc.keepalive_kind === 'reauth');
    const isTransientUnconfirmed = !isDisabled && !isExplicitReauth && (
      acc.transient_failure === true
      || acc.keepalive_kind === 'transient'
      || acc.reason === 'keepalive_unconfirmed'
    );

    let stateCode = acc.state;
    let badgeCls = 'pg-badge-muted';
    let badgeText = '状态未知';

    if (isDisabled) {
      stateCode = 'disabled';
      badgeCls = 'pg-badge-muted';
      badgeText = '已停用';
    } else if (isExplicitReauth) {
      stateCode = 'err';
      badgeCls = 'pg-badge-err';
      badgeText = isExpired ? '已过期' : '需重新授权';
    } else if (acc.state === 'warn') {
      stateCode = 'warn';
      badgeCls = 'pg-badge-warn';
      badgeText = isExpiringSoon ? '临期告警' : (isTransientUnconfirmed ? '保活未确认' : '告警');
    } else if (acc.state === 'ok') {
      if (acc.usable === false) {
        stateCode = 'warn';
        badgeCls = 'pg-badge-warn';
        badgeText = '暂不可用';
      } else if (isTransientUnconfirmed) {
        stateCode = 'warn';
        badgeCls = 'pg-badge-warn';
        badgeText = '保活未确认';
      } else {
        stateCode = 'ok';
        badgeCls = 'pg-badge-ok';
        badgeText = '正常';
      }
    } else {
      stateCode = 'unknown';
      badgeCls = 'pg-badge-muted';
      badgeText = '状态未知';
    }

    let usableSub = '可用性未上报';
    if (isDisabled) {
      usableSub = '已停用';
    } else if (acc.usable === true) {
      usableSub = '对话/生图可用';
    } else if (acc.usable === false) {
      usableSub = '对话/生图不可用';
    }

    let expiryText = '有效期：未上报';
    if (acc.expires_at !== null) {
      if (acc.expires_at <= nowSec) {
        expiryText = `已过期（${formatTs(acc.expires_at)}）`;
      } else if ((acc.expires_at - nowSec) <= MUSE_NEAR_EXPIRY_SEC) {
        expiryText = `临期 · 剩 ${formatRemainingDuration(acc.expires_at - nowSec)}（至 ${formatTs(acc.expires_at)}）`;
      } else {
        expiryText = `剩 ${formatRemainingDuration(acc.expires_at - nowSec)}（至 ${formatTs(acc.expires_at)}）`;
      }
    }

    const parts = [expiryText];
    if (isDue) {
      parts.push('One-Tap 待续签');
    }
    if (stateCode === 'err') {
      parts.push('需重新授权/重新导入（不会自动重登）');
    } else if (isTransientUnconfirmed) {
      parts.push('保活未确认，可稍后重试（非登录过期）');
    }
    if (acc.reason && acc.reason !== 'keepalive_unconfirmed') {
      parts.push(acc.reason);
    }

    let expiryBadgeHtml = '';
    if (isExpired) {
      expiryBadgeHtml = '<span class="pg-badge pg-badge-err" data-muse-expiry-badge="expired">已过期</span>';
    } else if (isExpiringSoon) {
      expiryBadgeHtml = `<span class="pg-badge pg-badge-warn" data-muse-expiry-badge="soon">${isDue ? '临期 · 待续签' : '临期'}</span>`;
    }

    return {
      state: stateCode,
      badgeCls,
      badgeText,
      usableSub,
      detailText: parts.join(' · '),
      expiryBadgeHtml,
    };
  }

  function classifyMuseVideo(acc, nowSec) {
    const unified = museProductStatusFor(acc);
    if (unified) {
      if (unified.manually_disabled === true || unified.state === 'disabled') {
        return { state: 'disabled', badgeCls: 'pg-badge-muted', badgeText: '已停用', detailText: '账号已停用，不参与视频调度' };
      }
      const video = unified.capabilities && unified.capabilities.video;
      if (video && video.cooldown === true) {
        return { state: 'cooldown', badgeCls: 'pg-badge-warn', badgeText: '冷却中', detailText: '视频冷却中（仅影响视频生成，对话和生图仍可用，非凭据失效）' };
      }
      if (video && video.callable === true) {
        return { state: 'ok', badgeCls: 'pg-badge-ok', badgeText: '视频可用', detailText: '当前可用于视频生成' };
      }
      if (video && video.callable === false) {
        return { state: 'err', badgeCls: 'pg-badge-err', badgeText: '视频不可用', detailText: '当前不可用于视频生成' };
      }
      if (!video || video.callable === null) {
        return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: '视频未知', detailText: '视频可用性未知' };
      }
      return { state: 'unknown', badgeCls: 'pg-badge-muted', badgeText: '视频未知', detailText: '视频可用性未知' };
    }
    const isDisabled = !acc.enabled || acc.state === 'disabled';
    if (isDisabled) {
      return {
        state: 'disabled',
        badgeCls: 'pg-badge-muted',
        badgeText: '已停用',
        detailText: '账号已停用，不参与视频调度',
      };
    }

    const cooldownActive = acc.video_cooldown_until !== null && acc.video_cooldown_until > nowSec;
    if (cooldownActive) {
      const suffix = acc.video_usable === false ? ' · 当前视频不可用' : '';
      return {
        state: 'cooldown',
        badgeCls: 'pg-badge-warn',
        badgeText: '冷却中',
        detailText: `视频冷却至 ${formatTs(acc.video_cooldown_until)}（剩 ${formatRemainingDuration(acc.video_cooldown_until - nowSec)}，仅影响视频，对话/生图不受影响）${suffix}`,
      };
    }

    if (acc.video_usable === true) {
      const detail = acc.video_cooldown_until !== null
        ? `冷却已于 ${formatTs(acc.video_cooldown_until)} 结束 · 当前可用于视频`
        : '当前可用于视频生成';
      return {
        state: 'ok',
        badgeCls: 'pg-badge-ok',
        badgeText: '视频可用',
        detailText: detail,
      };
    }

    if (acc.video_usable === false) {
      const detail = acc.video_cooldown_until !== null
        ? `当前不可用于视频生成（最近冷却记录 ${formatTs(acc.video_cooldown_until)}）`
        : '当前不可用于视频生成（未上报冷却截止时间）';
      return {
        state: 'err',
        badgeCls: 'pg-badge-err',
        badgeText: '视频不可用',
        detailText: detail,
      };
    }

    return {
      state: 'unknown',
      badgeCls: 'pg-badge-muted',
      badgeText: '状态未知',
      detailText: '未上报视频可用与冷却状态',
    };
  }

  function formatMuseKeepaliveHistory(acc, liveState) {
    const timeText = acc.last_keepalive_at !== null ? formatTs(acc.last_keepalive_at) : '未记录';
    const actionTimeText = acc.last_keepalive_action_at !== null ? formatTs(acc.last_keepalive_action_at) : '';
    const kind = acc.keepalive_kind || '';
    const rawStatus = acc.last_keepalive_status;
    let statusText = '未记录';

    if (kind === 'transient' || (acc.transient_failure === true && liveState !== 'err' && liveState !== 'disabled')) {
      statusText = '保活未确认（临时失败，可稍后重试）';
    } else if (kind === 'reauth' && liveState !== 'disabled') {
      statusText = '明确失效（需重新授权）';
    } else if (kind === 'busy') {
      statusText = '忙碌中（重启后不保留）';
    } else if (kind === 'skipped') {
      statusText = liveState === 'ok' ? '已跳过' : '已跳过（历史）';
    } else if (kind === 'success') {
      statusText = liveState === 'ok' ? '成功' : '成功（历史）';
    } else if (rawStatus) {
      const low = rawStatus.toLowerCase();
      if (low === 'ok' || low === 'success' || low === 'succeeded') {
        statusText = liveState === 'ok' ? '成功' : '成功（历史）';
      } else if (low === 'warn' || low === 'warning') {
        statusText = '告警';
      } else if (low === 'err' || low === 'error' || low === 'fail' || low === 'failed') {
        statusText = '失败';
      } else if (low === 'busy') {
        statusText = '忙碌中';
      } else if (low === 'skipped') {
        statusText = liveState === 'ok' ? '已跳过' : '已跳过（历史）';
      } else if (low === 'unknown') {
        statusText = '未确认';
      } else {
        statusText = rawStatus;
      }
    }
    return { timeText, actionTimeText, statusText };
  }

  function parseNonNegInt(val) {
    if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return null;
    return Math.floor(num);
  }

  function formatMuseKeepaliveAllFeedback(data) {
    const rawSummary = (data && data.summary && typeof data.summary === 'object' && !Array.isArray(data.summary))
      ? data.summary
      : null;
    const partial = !!(data && data.partial === true);
    const keys = ['succeeded', 'failed', 'busy', 'skipped', 'unknown'];
    const hasSummary = !!(rawSummary && keys.some((k) => parseNonNegInt(rawSummary[k]) !== null));

    if (!hasSummary) {
      if (partial) {
        return {
          tone: 'warn',
          title: '全部保活存在失败或未确认项',
          text: '全部保活存在部分失败或未确认项（未返回详细汇总计数，请核对下方各账号状态）',
          toastOk: false,
          counts: null,
          partial: true,
          missingSummary: true,
        };
      }
      return {
        tone: 'muted',
        title: '全部保活请求已返回（缺少汇总计数）',
        text: '全部保活请求已返回（服务端未提供汇总计数，请核对下方各账号状态）',
        toastOk: true,
        counts: null,
        partial: false,
        missingSummary: true,
      };
    }

    const counts = {
      succeeded: parseNonNegInt(rawSummary.succeeded) || 0,
      failed: parseNonNegInt(rawSummary.failed) || 0,
      busy: parseNonNegInt(rawSummary.busy) || 0,
      skipped: parseNonNegInt(rawSummary.skipped) || 0,
      unknown: parseNonNegInt(rawSummary.unknown) || 0,
    };
    const total = counts.succeeded + counts.failed + counts.busy + counts.skipped + counts.unknown;
    const parts = [];
    if (counts.succeeded > 0) parts.push(`成功 ${counts.succeeded}`);
    if (counts.failed > 0) parts.push(`失败 ${counts.failed}`);
    if (counts.unknown > 0) parts.push(`未确认 ${counts.unknown}`);
    if (counts.busy > 0) parts.push(`忙碌 ${counts.busy}`);
    if (counts.skipped > 0) parts.push(`跳过 ${counts.skipped}`);
    const detail = parts.join('、') || '无可保活账号';

    const hasFailOrUnknown = counts.failed > 0 || counts.unknown > 0 || partial;

    if (total === 0 && !partial) {
      return {
        tone: 'muted',
        title: '全部保活已执行',
        text: '全部保活已执行：当前没有可保活账号',
        toastOk: true,
        counts,
        partial,
        missingSummary: false,
      };
    }

    if (counts.succeeded === 0 && (counts.failed > 0 || counts.unknown > 0)) {
      let title = '全部保活失败';
      if (counts.failed === 0 && counts.unknown > 0) {
        title = '全部保活未确认';
      } else if (counts.busy > 0 || counts.skipped > 0 || counts.unknown > 0) {
        title = '全部保活均未成功';
      }
      return {
        tone: 'err',
        title,
        text: `${title}：${detail}（请检查下方各账号状态）`,
        toastOk: false,
        counts,
        partial: true,
        missingSummary: false,
      };
    }

    if (hasFailOrUnknown) {
      let title = '全部保活部分失败';
      if (counts.failed > 0 && counts.unknown > 0) {
        title = '全部保活部分失败且含未确认项';
      } else if (counts.failed === 0 && counts.unknown > 0) {
        title = '全部保活含未确认项';
      } else if (counts.failed === 0 && counts.unknown === 0 && partial) {
        title = '全部保活存在未完成项';
      }
      return {
        tone: 'warn',
        title,
        text: `${title}：${detail}`,
        toastOk: false,
        counts,
        partial: true,
        missingSummary: false,
      };
    }

    if (counts.busy > 0 || counts.skipped > 0) {
      let title = '全部保活已执行';
      if (counts.succeeded === 0 && counts.busy > 0 && counts.skipped === 0) {
        title = '全部保活未执行（账号忙碌中）';
      } else if (counts.succeeded === 0 && counts.skipped > 0 && counts.busy === 0) {
        title = '全部保活已跳过';
      } else if (counts.succeeded === 0) {
        title = '无账号完成保活（忙碌或跳过）';
      } else if (counts.busy > 0 && counts.skipped > 0) {
        title = '全部保活已执行（含忙碌与跳过）';
      } else if (counts.busy > 0) {
        title = '全部保活已执行（含忙碌账号）';
      } else {
        title = '全部保活已执行（含跳过）';
      }
      return {
        tone: counts.busy > 0 ? 'warn' : 'muted',
        title,
        text: `${title}：${detail}`,
        toastOk: counts.busy === 0,
        counts,
        partial: false,
        missingSummary: false,
      };
    }

    return {
      tone: 'ok',
      title: '全部保活成功',
      text: `全部保活成功：共成功 ${counts.succeeded} 个账号`,
      toastOk: true,
      counts,
      partial: false,
      missingSummary: false,
    };
  }

  function isMuseActionBusy(action, id) {
    return !!(state.museActionBusy && state.museActionBusy[`${action}:${id}`]);
  }

  function setMuseActionBusy(action, id, busy) {
    const key = `${action}:${id}`;
    if (busy) state.museActionBusy[key] = true;
    else delete state.museActionBusy[key];
  }

  function isMuseModalOpen() {
    const doc = getDoc();
    const modal = doc && doc.getElementById('accountSyncModal');
    if (!modal || !modal.classList) return false;
    return modal.classList.contains('show');
  }

  function stopMusePolling() {
    state.musePollEpoch += 1;
    state.museListSeq += 1;
    if (state.musePollTimer) {
      clearTimeout(state.musePollTimer);
      state.musePollTimer = null;
    }
  }

  function scheduleMusePoll() {
    if (state.musePollTimer) {
      clearTimeout(state.musePollTimer);
      state.musePollTimer = null;
    }
    if (state.accountHostTab !== 'muse') return;
    if (!isMuseModalOpen()) return;
    const epoch = state.musePollEpoch;
    state.musePollTimer = setTimeout(() => {
      state.musePollTimer = null;
      if (epoch !== state.musePollEpoch || state.accountHostTab !== 'muse' || !isMuseModalOpen()) {
        stopMusePolling();
        return;
      }
      refreshMusePanel({ source: 'poll', quiet: true });
    }, MUSE_POLL_MS);
  }

  function updateMuseGuideObservation(nextAccounts) {
    if (state.museGuideMode === 'idle') return;
    const baselineSet = new Set(state.museGuideBaselineIds || []);
    const added = nextAccounts.filter((a) => a.id && !baselineSet.has(a.id));

    if (state.museGuideMode === 'add') {
      if (added.length > 0) {
        const desc = added.map((a) => `「${a.label}」(#${a.shortId})`).join('、');
        const allVerified = added.every((a) => a.state === 'ok' && a.usable === true);
        state.museGuideNotice = allVerified
          ? {
            tone: 'ok',
            text: `列表已出现新增账号：${desc}（仅表示已写入列表，不代表授权已核验）。请点该账号的「检测可用性」核验会话无误后再收起引导。`,
          }
          : {
            tone: 'warn',
            text: `列表已出现新增账号：${desc}，当前尚未核验可用（写入列表或时间变化不代表授权成功）。请点该账号的「检测可用性」核验会话。`,
          };
      }
      return;
    }

    if (state.museGuideMode === 'update' && state.museGuideTarget) {
      const target = state.museGuideTarget;
      const cur = nextAccounts.find((a) => a.id === target.id);
      if (!cur) {
        state.museGuideNotice = {
          tone: 'warn',
          text: `目标账号「${target.label}」(#${target.shortId}) 当前不在列表中，请先点「刷新列表」确认。`,
        };
        return;
      }

      const expChanged = cur.expires_at !== null && (target.baselineExpiresAt === null || cur.expires_at > target.baselineExpiresAt);
      const kaTimeChanged = cur.last_keepalive_at !== null && (target.baselineLastKeepaliveAt === null || cur.last_keepalive_at > target.baselineLastKeepaliveAt);
      const timeOnlyChanged = expChanged || kaTimeChanged;
      const stateImproved = target.baselineState !== 'ok' && cur.state === 'ok';
      const usableImproved = target.baselineUsable !== true && cur.usable === true;
      const nowHealthy = cur.state === 'ok' && cur.usable === true;

      if (nowHealthy && (stateImproved || usableImproved)) {
        state.museGuideNotice = {
          tone: 'ok',
          text: `检测到目标账号「${cur.label}」(#${cur.shortId}) 状态已更新且当前列表显示可用，仍建议点「检测目标可用性」复核会话。`,
        };
      } else if (timeOnlyChanged) {
        state.museGuideNotice = {
          tone: 'warn',
          text: `仅检测到目标账号「${cur.label}」(#${cur.shortId}) 的时间或有效期字段变化，不能仅凭时间变化视为授权成功；请点「检测目标可用性」核验当前登录态。`,
        };
      } else if (added.length > 0) {
        const addedNames = added.map((a) => `「${a.label}」(#${a.shortId})`).join('、');
        state.museGuideNotice = {
          tone: 'warn',
          text: `检测到列表新增了账号 ${addedNames}，但目标账号「${cur.label}」(#${cur.shortId}) 尚未更新！扩展 1.0.4 起才支持「更新已有账号」，旧版扩展（1.0.4 以前）仅支持「新增账号」；请先点「下载扩展」升级至 1.0.4+ 并在浏览器扩展页重新加载后重试。`,
        };
      }
    }
  }

  function renderMuseGuideBox() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('museGuideBox');
    const closeBtn = doc.getElementById('btnMuseGuideClose');
    const titleEl = doc.getElementById('museAddTitle');
    if (!box) return;

    const mode = state.museGuideMode;
    if (closeBtn) closeBtn.hidden = mode === 'idle';
    if (mode === 'idle') {
      box.hidden = true;
      box.innerHTML = '';
      if (titleEl) titleEl.textContent = '添加 Muse 账号 / 更新登录';
      return;
    }

    box.hidden = false;
    const notice = state.museGuideNotice;
    const noticeHtml = notice && notice.text
      ? `<div class="muse-guide-notice is-${esc(notice.tone || 'muted')}" data-muse-guide-notice="${esc(notice.tone || 'muted')}">${esc(notice.text)}</div>`
      : '<div class="muse-guide-notice" data-muse-guide-notice="waiting">等待扩展提交并核验… 点击按钮、刷新列表或仅时间变化均不视为授权成功；请以目标账号实际状态变化及「检测可用性」核验结果为准。</div>';

    if (mode === 'update' && state.museGuideTarget) {
      const t = state.museGuideTarget;
      const targetTesting = isMuseActionBusy('test', t.id);
      if (titleEl) titleEl.textContent = `更新账号登录：${t.label} (#${t.shortId})`;
      box.innerHTML = `
        <div class="muse-guide-head">
          <strong>更新原账号登录（沿用现有扩展）</strong>
          <span class="pg-badge pg-badge-run">更新已有账号</span>
        </div>
        <div class="muse-guide-target" data-muse-guide-target="${esc(t.id)}">
          <span>目标账号：</span>
          <strong>${esc(t.label)}</strong>
          <span class="muse-id-chip">短 ID: #${esc(t.shortId)}</span>
          <code title="完整账号 ID">${esc(t.id)}</code>
        </div>
        <ol class="muse-guide-steps">
          <li>在系统浏览器确认当前窗口登录的是目标账号 <strong>${esc(t.label)}</strong> 对应的 <code>muse.ai</code> 身份（多账号时防止切错窗口误覆盖）。</li>
          <li>点扩展图标选 <strong>「更新已有账号」</strong>，先在扩展内刷新列表，核对标签 <strong>${esc(t.label)}</strong> 与短 ID <strong>#${esc(t.shortId)}</strong> 后确认提交。</li>
          <li>返回本页点下方 <strong>「检测目标可用性」</strong>（或卡片的「检测可用性」）核验会话；仅点击按钮、刷新列表或时间变化不代表授权成功。</li>
        </ol>
        <div class="muse-guide-warn" data-muse-old-ext-warning="1">
          <strong>扩展兼容提示：</strong>新版扩展 <strong>1.0.5</strong> 增强了本地目标确认保护；<strong>1.0.4 起</strong>可更新指定账号但无此保护；旧版扩展（1.0.4 以前）仅支持「新增账号」，不会覆盖原账号。升级后须在浏览器扩展页重新加载，且更新时仍需手动核对当前窗口的 <code>muse.ai</code> 官网身份。
        </div>
        ${noticeHtml}
        <div class="muse-guide-actions">
          <button type="button" class="btn btn-sm btn-primary" data-pg-muse-action="download-ext">下载扩展</button>
          <button type="button" class="btn btn-sm" data-pg-muse-action="reload">刷新列表</button>
          <button type="button" class="btn btn-sm" data-pg-muse-action="test" data-muse-id="${esc(t.id)}" title="检测目标账号可用性（可能附带保活，不承诺不续期）" ${targetTesting ? 'disabled' : ''}>${targetTesting ? '检测中…' : '检测目标可用性'}</button>
          <button type="button" class="btn btn-sm" data-pg-muse-action="guide-close">收起引导</button>
        </div>
      `;
      return;
    }

    if (titleEl) titleEl.textContent = '添加 Muse 账号（扩展引导）';
    box.innerHTML = `
      <div class="muse-guide-head">
        <strong>新增 Muse 账号（沿用现有扩展）</strong>
        <span class="pg-badge pg-badge-run">新增账号</span>
      </div>
      <ol class="muse-guide-steps">
        <li>未安装或需升级时点下方「下载扩展」，解压后在 Chrome / Edge 扩展页加载。</li>
        <li>在系统浏览器登录 <code>muse.ai</code>，点扩展图标选 <strong>「新增账号」</strong>，填写标签后提交。</li>
        <li>返回本页等待列表出现新账号，并点该账号的 <strong>「检测可用性」</strong> 核验会话。</li>
      </ol>
      <div class="muse-guide-warn" data-muse-old-ext-warning="1">
        <strong>说明与防误判：</strong>扩展 <strong>1.0.5</strong> 增强本地目标确认保护，<strong>1.0.4 起</strong>支持「新增账号」与「更新已有账号」（无 1.0.5 保护），旧版扩展（1.0.4 以前）仅支持「新增账号」。升级后须在扩展页重新加载并手动核对官网身份；打开引导、下载扩展、刷新列表或仅时间变化均不代表授权成功，勿误判成功；本页不接收任何凭证，也不会自动重登。
      </div>
      ${noticeHtml}
      <div class="muse-guide-actions">
        <button type="button" class="btn btn-sm btn-primary" data-pg-muse-action="download-ext">下载扩展</button>
        <button type="button" class="btn btn-sm" data-pg-muse-action="reload">刷新列表</button>
        <button type="button" class="btn btn-sm" data-pg-muse-action="guide-close">收起引导</button>
      </div>
    `;
  }

  function renderMuseToolbarAndErrors() {
    const doc = getDoc();
    if (!doc) return;

    const summaryEl = doc.getElementById('museSessionSummary');
    const reloadBtn = doc.getElementById('btnMuseReload');
    const keepaliveAllBtn = doc.getElementById('btnMuseKeepaliveAll');
    const errBox = doc.getElementById('museErrorBox');
    const errTitle = doc.getElementById('museErrorTitle');
    const errText = doc.getElementById('museErrorText');
    const loadingBox = doc.getElementById('museLoadingBox');

    const list = state.museAccounts;
    const total = list.length;
    const nowSec = Math.floor(Date.now() / 1000);
    let okCnt = 0;
    let issueCnt = 0;
    list.forEach((a) => {
      if (!a.enabled) return;
      const h = classifyMuseHealth(a, nowSec);
      if (h.state === 'ok') okCnt += 1;
      else if (h.state === 'warn' || h.state === 'err') issueCnt += 1;
    });
    const checkedStr = state.museCheckedAt ? formatTs(state.museCheckedAt) : '';

    if (summaryEl) {
      if (state.museLoading && !state.museLoaded) {
        summaryEl.textContent = '正在加载 Muse 账号状态…';
      } else if (state.museError && !state.museLoaded) {
        if (state.museErrorKind === 'offline') summaryEl.textContent = 'Muse2API 离线或不可达';
        else if (state.museErrorKind === 'network') summaryEl.textContent = '网络或连接错误（非账号失效）';
        else summaryEl.textContent = '读取 Muse 账号失败';
      } else {
        const base = `共 ${total} 个账号 · 正常 ${okCnt}${issueCnt > 0 ? ` · 异常/告警 ${issueCnt}` : ''}`;
        const staleTag = state.museError
          ? (state.museErrorKind === 'offline'
            ? ' · 当前离线（列表为上次缓存）'
            : (state.museErrorKind === 'network'
              ? ' · 最近遇网络错误（非账号失效）'
              : (!state.museErrorFromAction ? ' · 最近刷新失败' : '')))
          : '';
        summaryEl.textContent = (checkedStr ? `${base} · 检查于 ${checkedStr}` : base) + staleTag;
      }
    }

    if (reloadBtn) {
      reloadBtn.disabled = !!state.museLoading;
      reloadBtn.textContent = state.museLoading ? '刷新中…' : '刷新列表';
    }
    if (keepaliveAllBtn) {
      keepaliveAllBtn.disabled = !!state.museKeepaliveAllBusy || total === 0 || (!!state.museError && !state.museLoaded);
      keepaliveAllBtn.textContent = state.museKeepaliveAllBusy ? '续期中…' : '全部尝试续期';
    }
    if (loadingBox) {
      loadingBox.hidden = !(state.museLoading && !state.museLoaded);
    }

    if (errBox) {
      errBox.hidden = !state.museError;
      if (state.museError) {
        errBox.className = state.museErrorKind === 'network' ? 'muse-alert-box is-network' : 'muse-alert-box';
        errBox.setAttribute('data-muse-error-kind', state.museErrorKind || 'error');
        if (errTitle) {
          if (state.museErrorKind === 'auth') errTitle.textContent = 'Muse 管理保护校验未通过';
          else if (state.museErrorKind === 'offline') errTitle.textContent = 'Muse2API 服务离线或不可达';
          else if (state.museErrorKind === 'network') errTitle.textContent = '网络或连接错误（非账号失效）';
          else if (state.museErrorFromAction) errTitle.textContent = 'Muse 账号操作未完成';
          else errTitle.textContent = '读取或操作 Muse 账号失败';
        }
        if (errText) errText.textContent = state.museError;
      } else {
        errBox.className = 'muse-alert-box';
        errBox.removeAttribute('data-muse-error-kind');
      }
    }

    const sumBox = doc.getElementById('museKeepaliveSummaryBox');
    const sumTitle = doc.getElementById('museKeepaliveSummaryTitle');
    const sumText = doc.getElementById('museKeepaliveSummaryText');
    if (sumBox) {
      const ks = state.museKeepaliveSummary;
      sumBox.hidden = !ks;
      if (ks) {
        const tone = ks.tone || 'muted';
        sumBox.className = `muse-summary-box is-${tone}`;
        sumBox.setAttribute('data-muse-keepalive-summary-tone', tone);
        if (sumTitle) sumTitle.textContent = ks.title || '全部保活结果';
        if (sumText) sumText.textContent = ks.text || '';
      } else {
        sumBox.removeAttribute('data-muse-keepalive-summary-tone');
      }
    }
  }

  function renderMuseAccounts() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('museAccountList');
    if (!box) return;

    if (state.museLoading && !state.museLoaded) {
      box.innerHTML = '';
      return;
    }

    const list = state.museAccounts;
    if (!list.length) {
      if (state.museError) {
        box.innerHTML = '<div class="pg-acc-foot host-acc-empty">当前无法读取 Muse 账号列表，请先处理上方提示或启动 Muse2API 后重试。</div>';
      } else {
        box.innerHTML = '<div class="pg-acc-foot host-acc-empty">暂无已托管的 Muse 账号。点上方「添加账号」按引导通过浏览器扩展同步登录态。</div>';
      }
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    box.innerHTML = list.map((acc) => {
      const id = esc(acc.id);
      const shortId = esc(acc.shortId);
      const label = esc(acc.label);
      const health = classifyMuseHealth(acc, nowSec);
      const video = classifyMuseVideo(acc, nowSec);
      const ka = formatMuseKeepaliveHistory(acc, health.state);

      const testing = isMuseActionBusy('test', acc.id);
      const keepaliving = isMuseActionBusy('keepalive', acc.id) || state.museKeepaliveAllBusy;
      const toggling = isMuseActionBusy('enable', acc.id);
      const renaming = state.museRenamingId === acc.id;

      const healthRowCls = [
        'pg-gw-row',
        'muse-row',
        health.state === 'disabled' ? 'is-disabled' : '',
        health.state === 'err' ? 'is-err' : (health.state === 'warn' ? 'is-warn' : ''),
      ].filter(Boolean).join(' ');

      const videoRowCls = [
        'pg-gw-row',
        'muse-row',
        video.state === 'disabled' ? 'is-disabled' : '',
        video.state === 'err' ? 'is-err' : (video.state === 'cooldown' ? 'is-warn' : ''),
      ].filter(Boolean).join(' ');

      const renameHtml = renaming
        ? `
          <div class="muse-rename-row" data-muse-rename-box="${id}">
            <input class="ui-field ui-field-sm" type="text" id="museRenameInput" data-muse-rename-input="${id}" value="${esc(state.museRenameDraft)}" maxlength="64" placeholder="输入新的账号标签" aria-label="输入新的账号标签" ${state.museRenameSaving ? 'disabled' : ''}>
            <button type="button" class="btn btn-sm btn-primary" data-pg-muse-action="rename-save" data-muse-id="${id}" ${state.museRenameSaving ? 'disabled' : ''}>${state.museRenameSaving ? '保存中…' : '保存'}</button>
            <button type="button" class="btn btn-sm" data-pg-muse-action="rename-cancel" data-muse-id="${id}" ${state.museRenameSaving ? 'disabled' : ''}>取消</button>
          </div>
        `
        : '';

      return `
        <div class="pg-acc-card muse-acc-card" data-muse-account-id="${id}" data-muse-enabled="${acc.enabled ? '1' : '0'}" data-pg-live-status="${esc(health.state)}">
          <div class="pg-acc-head">
            <div class="pg-acc-meta">
              <strong class="pg-acc-email">${label}</strong>
              <code class="muse-id-chip" data-muse-short-id="${shortId}" title="完整 ID：${id}">#${shortId}</code>
              <span class="pg-badge ${health.badgeCls}" data-muse-head-badge="${esc(health.state)}">${esc(health.badgeText)}</span>
              ${health.expiryBadgeHtml}
            </div>
            <div class="pg-acc-actions">
              <button type="button" class="btn btn-sm" data-pg-muse-action="test" data-muse-id="${id}" title="检测当前账号可用性（远端探活可能附带保活/刷新会话，不承诺不续期）" ${testing ? 'disabled' : ''}>${testing ? '检测中…' : '检测可用性'}</button>
              <button type="button" class="btn btn-sm" data-pg-muse-action="keepalive" data-muse-id="${id}" title="对当前仍有效会话尝试续期保活；不会自动重登，已失效需通过扩展重新授权" ${keepaliving ? 'disabled' : ''}>${keepaliving ? '续期中…' : '尝试续期'}</button>
              <button type="button" class="btn btn-sm${health.state === 'err' ? ' btn-primary' : ''}" data-pg-muse-action="web-relogin" data-muse-id="${id}" title="打开该账号独立浏览器窗口重新登录 muse.ai（免插件，登录后自动更新并验证）">网页续登</button>
              <button type="button" class="btn btn-sm${health.state === 'err' ? ' btn-primary' : ''}" data-pg-muse-action="guide-update" data-muse-id="${id}" title="打开扩展重新授权引导（不会自动重登），核对目标标签与短 ID 后提交">更新登录</button>
              <button type="button" class="btn btn-sm" data-pg-muse-action="rename-start" data-muse-id="${id}" ${renaming ? 'disabled' : ''}>重命名</button>
              <button type="button" class="btn btn-sm" data-pg-muse-action="toggle" data-muse-id="${id}" data-muse-enabled="${acc.enabled ? '0' : '1'}" ${toggling ? 'disabled' : ''}>${acc.enabled ? '停用' : '启用'}</button>
              <button type="button" class="btn btn-sm btn-danger" data-pg-muse-action="delete" data-muse-id="${id}" data-muse-label="${label}">删除</button>
            </div>
          </div>
          ${renameHtml}
          <div class="pg-gw-matrix">
            <div class="${healthRowCls}" data-muse-row="health" data-pg-live-state="${esc(health.state)}">
              <div class="pg-gw-name">当前状态<span class="pg-gw-live">${esc(health.usableSub)}</span></div>
              <span class="pg-badge ${health.badgeCls}" data-pg-live-badge="${esc(health.state)}">${esc(health.badgeText)}</span>
              <div class="pg-gw-msg" title="${esc(health.detailText)}">${esc(health.detailText)}</div>
            </div>
            <div class="${videoRowCls}" data-muse-row="video" data-muse-video-state="${esc(video.state)}">
              <div class="pg-gw-name">视频通道<span class="pg-gw-live">独立可用/冷却</span></div>
              <span class="pg-badge ${video.badgeCls}" data-muse-video-badge="${esc(video.state)}">${esc(video.badgeText)}</span>
              <div class="pg-gw-msg" title="${esc(video.detailText)}">${esc(video.detailText)}</div>
            </div>
          </div>
          <div class="pg-acc-foot muse-foot-line" data-muse-keepalive-history="1">
            <span>上次动作（保活）：上次成功保活 ${esc(ka.timeText)}${ka.actionTimeText ? ` · 最近动作 ${esc(ka.actionTimeText)}` : ''} · 最近状态：${esc(ka.statusText)}${health.state !== 'ok' && ka.statusText.indexOf('历史') !== -1 ? '（不代表当前可用）' : ''}${health.state === 'err' ? ' · 不会自动重登' : ''}${health.state === 'disabled' ? ' · 已停用，不自动保活' : ''}</span>
            ${acc.reason && acc.reason !== 'keepalive_unconfirmed' ? `<span>原因：${esc(acc.reason)}</span>` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  function renderMuseWebLoginBox() {
    const doc = getDoc();
    if (!doc) return;
    const box = doc.getElementById('museWebLoginBox');
    const statusEl = doc.getElementById('museWebLoginStatus');
    const startBtn = doc.getElementById('btnMuseWebLoginStart');
    if (startBtn) startBtn.disabled = !!state.museWebLogin;
    if (!box) return;
    if (!state.museWebLogin) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    if (statusEl) {
      statusEl.textContent = state.museWebLogin.statusText || '请在独立浏览器中完成 Muse 登录，进入工作区后会自动导入并验证。';
    }
  }

  function stopMuseWebLoginPoll() {
    state.museWebPollSeq += 1;
    if (state.museWebPollTimer) {
      global.clearTimeout(state.museWebPollTimer);
      state.museWebPollTimer = null;
    }
  }

  function cancelMuseWebLogin(opts) {
    const sessionId = state.museWebLogin && state.museWebLogin.sessionId;
    stopMuseWebLoginPoll();
    state.museWebLogin = null;
    renderMuseWebLoginBox();
    if (sessionId) {
      museApi('web-login-cancel', { session_id: sessionId }).catch(() => {});
    }
    if (!(opts && opts.silent)) {
      showToast('已取消 Muse 网页登录', false);
    }
  }

  function scheduleMuseWebLoginPoll(seq) {
    if (seq !== state.museWebPollSeq || !state.museWebLogin) return;
    if (state.museWebPollTimer) {
      global.clearTimeout(state.museWebPollTimer);
      state.museWebPollTimer = null;
    }
    state.museWebPollTimer = global.setTimeout(() => {
      state.museWebPollTimer = null;
      pollMuseWebLogin(seq);
    }, 2500);
  }

  async function pollMuseWebLogin(seq) {
    if (seq !== state.museWebPollSeq || !state.museWebLogin) return null;
    const sessionId = state.museWebLogin.sessionId;
    if (!sessionId) return null;
    try {
      const resp = await museApi('web-login-poll', { session_id: sessionId });
      const data = (resp && resp.data) || {};
      if (seq !== state.museWebPollSeq || !state.museWebLogin) return null;
      if (!resp || !resp.ok || !data.ok) {
        state.museWebLogin.statusText = data.error ? String(data.error) : 'Muse 网页登录状态检查失败';
        renderMuseWebLoginBox();
        scheduleMuseWebLoginPoll(seq);
        return null;
      }
      const st = String(data.status || 'pending');
      if (st === 'expired') {
        stopMuseWebLoginPoll();
        state.museWebLogin = null;
        renderMuseWebLoginBox();
        showToast('Muse 登录窗口已关闭，未完成登录', false);
        return data;
      }
      if (st === 'succeeded') {
        stopMuseWebLoginPoll();
        state.museWebLogin = null;
        renderMuseWebLoginBox();
        state.museListSeq += 1;
        if (Array.isArray(data.accounts)) {
          applyMuseListPayload(data, { source: 'mutation', syncHome: true });
        } else {
          if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
          await refreshMusePanel({ source: 'mutation', quiet: true });
        }
        showToast(
          data.verified ? 'Muse 网页登录已导入并通过可用性验证' : 'Muse 网页登录已导入，建议点「检测可用性」确认',
          true,
        );
        return data;
      }
      scheduleMuseWebLoginPoll(seq);
      return data;
    } catch (err) {
      if (seq === state.museWebPollSeq && state.museWebLogin) {
        state.museWebLogin.statusText = '网页登录轮询异常：' + (err && err.message ? err.message : '网络错误');
        renderMuseWebLoginBox();
        scheduleMuseWebLoginPoll(seq);
      }
      return null;
    }
  }

  async function startMuseWebLogin(accountId) {
    const aid = String(accountId || '').trim();
    if (global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
      global.PrismGateNav.setAddPanelOpen('muse', true);
    }
    const targetAcc = aid ? state.museAccounts.find((a) => a.id === aid) : null;
    const targetDesc = targetAcc ? `${targetAcc.label} (#${formatMuseShortId(targetAcc.id)})` : (aid ? `#${formatMuseShortId(aid)}` : '');
    stopMuseWebLoginPoll();
    state.museWebLogin = {
      sessionId: '',
      accountId: aid,
      statusText: aid ? `正在打开 ${targetDesc} 的独立浏览器窗口…` : '正在打开 Muse 独立浏览器窗口…',
    };
    renderMuseWebLoginBox();
    try {
      const resp = await museApi('web-login-start', aid ? { id: aid } : {});
      const data = (resp && resp.data) || {};
      if (!resp || !resp.ok || !data.ok || !data.session_id) {
        state.museWebLogin = null;
        renderMuseWebLoginBox();
        const msg = data.error ? String(data.error) : '无法启动 Muse 网页登录';
        showToast(msg, false);
        return null;
      }
      state.museWebLogin = {
        sessionId: String(data.session_id),
        accountId: String(data.account_id || aid),
        statusText: aid
          ? `已在独立浏览器打开 ${targetDesc}：请完成 muse.ai 登录并进入工作区，系统会自动更新并验证（可随时取消）。`
          : '已在独立浏览器打开 muse.ai：请完成登录并进入工作区，系统会自动导入并验证（可随时取消）。',
      };
      renderMuseWebLoginBox();
      const seq = state.museWebPollSeq;
      scheduleMuseWebLoginPoll(seq);
      return data;
    } catch (err) {
      state.museWebLogin = null;
      renderMuseWebLoginBox();
      showToast('启动 Muse 网页登录异常：' + (err && err.message ? err.message : '网络错误'), false);
      return null;
    }
  }

  function renderMusePanel(opts) {
    renderMuseToolbarAndErrors();
    renderMuseWebLoginBox();
    renderMuseGuideBox();
    if (!(opts && opts.skipListWhileRenaming && state.museRenamingId)) {
      renderMuseAccounts();
    }
  }

  function applyMuseListPayload(data, opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const prevList = state.museAccounts.slice();
    const prevLoaded = state.museLoaded;
    const prevHadError = !!state.museError && !state.museErrorFromAction;
    const prevFp = buildMuseAccountsFingerprint(prevList);
    const prevIds = new Set(prevList.map((a) => a.id));

    const nextList = (Array.isArray(data.accounts) ? data.accounts : [])
      .map(normalizeMuseAccount)
      .filter((a) => a.id);

    state.museAccounts = nextList;
    state.museProductStatusByKey = indexMuseProductStatus(data.product_status);
    state.museLoaded = true;

    if (options.preserveError && options.preserveError.message) {
      state.museError = options.preserveError.message;
      state.museErrorKind = options.preserveError.kind || 'error';
      state.museErrorFromAction = true;
    } else if (!(options.source === 'poll' && state.museErrorFromAction)) {
      state.museError = '';
      state.museErrorKind = '';
      state.museErrorFromAction = false;
    }

    if (Object.prototype.hasOwnProperty.call(data, 'extension_url')) {
      applyMuseTrustedUrlField('extension', data.extension_url);
    }
    if (Object.prototype.hasOwnProperty.call(data, 'admin_url')) {
      applyMuseTrustedUrlField('admin', data.admin_url);
    }
    state.museCheckedAt = parseUnixSec(data.checked_at);

    if (state.museRenamingId && !nextList.some((a) => a.id === state.museRenamingId)) {
      state.museRenamingId = '';
      state.museRenameDraft = '';
      state.museRenameSaving = false;
    }

    updateMuseGuideObservation(nextList);

    const nextFp = buildMuseAccountsFingerprint(nextList);
    const added = nextList.filter((a) => !prevIds.has(a.id));
    const changed = prevLoaded && prevFp !== nextFp;

    renderMusePanel({ skipListWhileRenaming: !!(options.source === 'poll') });

    if (options.source === 'poll' && prevLoaded && added.length > 0 && state.museGuideMode === 'idle') {
      showToast('检测到新增 Muse 账号：' + added.map((a) => a.label).join('、'), true);
    }

    if (((options.source === 'poll' && (changed || prevHadError)) || options.syncHome === true) && typeof global.pollStatus === 'function') {
      global.pollStatus({ manual: true });
    }
  }

  function classifyMuseHttpErrorKind(status, action, errMsg) {
    if (status === 401 || status === 403) return 'auth';
    const msg = String(errMsg || '');
    const looksOffline = /离线|未运行|未启动|无法连接|不可达|连接失败/.test(msg);
    const looksNetwork = /超时|网络|代理|timeout|network|fetch/i.test(msg);
    if (status === 503 || looksOffline) return 'offline';
    if (status === 504 || status === 0 || looksNetwork) return 'network';
    // 单号 test / keepalive 等返回 502（如暂未确认）不代表整个 Muse2API 服务离线
    if (status === 502 && action === 'list') return 'offline';
    return 'error';
  }

  async function refreshMusePanel(opts) {
    const options = opts && typeof opts === 'object' ? opts : {};
    const reqSeq = ++state.museListSeq;
    const epoch = state.musePollEpoch;
    const isQuiet = !!options.quiet;
    const preserveErr = options.preserveError && options.preserveError.message ? options.preserveError : null;

    if (!isQuiet) {
      state.museLoading = true;
      renderMusePanel({ skipListWhileRenaming: false });
    }

    try {
      const resp = await museApi('list', {});
      if (reqSeq !== state.museListSeq || epoch !== state.musePollEpoch) {
        return null;
      }
      const data = resp.data || {};
      if (resp.ok && data.ok) {
        applyMuseListPayload(data, options);
        return data;
      }
      if (preserveErr) {
        state.museErrorKind = preserveErr.kind || 'error';
        state.museError = preserveErr.message;
        state.museErrorFromAction = true;
      } else {
        state.museErrorFromAction = false;
        if (resp.status === 401 || resp.status === 403) {
          state.museErrorKind = 'auth';
          state.museError = museErrorMessage(data, '管理保护校验未通过，请确认本机访问权限或到「设置 → 管理后台密码」检查。');
        } else if (resp.status === 504 || resp.status === 0) {
          state.museErrorKind = 'network';
          state.museError = museErrorMessage(data, '请求超时或网络异常（非账号失效），请稍后重试。');
        } else if (resp.status === 502 || resp.status === 503) {
          state.museErrorKind = 'offline';
          state.museError = museErrorMessage(data, 'Muse2API 服务当前离线或暂不可达，请先启动 Muse2API 后重试。');
        } else {
          state.museErrorKind = 'error';
          state.museError = museErrorMessage(data, `读取 Muse 账号失败（HTTP ${resp.status}）`);
        }
      }
      renderMusePanel({ skipListWhileRenaming: isQuiet });
      if (!isQuiet) {
        showToast(state.museError, false);
      }
      return data;
    } catch (err) {
      if (reqSeq !== state.museListSeq || epoch !== state.musePollEpoch) {
        return null;
      }
      if (preserveErr) {
        state.museErrorKind = preserveErr.kind || 'error';
        state.museError = preserveErr.message;
        state.museErrorFromAction = true;
      } else {
        state.museErrorFromAction = false;
        state.museErrorKind = 'network';
        state.museError = '网络或连接错误（非账号失效），请检查本机服务与网络后重试：' + (err && err.message ? err.message : '网络错误');
      }
      renderMusePanel({ skipListWhileRenaming: isQuiet });
      if (!isQuiet) {
        showToast(state.museError, false);
      }
      return null;
    } finally {
      if (reqSeq === state.museListSeq) {
        state.museLoading = false;
        renderMuseToolbarAndErrors();
      }
      if (epoch === state.musePollEpoch && state.accountHostTab === 'muse') {
        scheduleMusePoll();
      }
    }
  }

  async function syncMuseReadonlyAfterFailure(errKind, errMsg) {
    state.museErrorKind = errKind || 'error';
    state.museError = String(errMsg || '操作失败');
    state.museErrorFromAction = true;
    showToast(state.museError, false);
    renderMuseToolbarAndErrors();
    if (typeof global.pollStatus === 'function') {
      global.pollStatus({ manual: true });
    }
    // 仅发起一次只读 list 刷新同步真实状态，绝不重试写操作、绝不递归循环，且保留原错误文案
    await refreshMusePanel({
      source: 'after-error',
      quiet: true,
      preserveError: { kind: state.museErrorKind, message: state.museError },
    });
  }

  function startMuseGuideAdd() {
    state.museGuideMode = 'add';
    state.museGuideTarget = null;
    state.museGuideBaselineIds = state.museAccounts.map((a) => a.id);
    state.museGuideNotice = null;
    if (global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
      global.PrismGateNav.setAddPanelOpen('muse', true);
    }
    renderMuseGuideBox();
  }

  function startMuseGuideUpdate(id) {
    const acc = state.museAccounts.find((a) => a.id === String(id || ''));
    if (!acc) {
      showToast('未找到要更新登录的 Muse 账号', false);
      return;
    }
    state.museGuideMode = 'update';
    state.museGuideTarget = {
      id: acc.id,
      shortId: acc.shortId,
      label: acc.label,
      baselineState: acc.state,
      baselineUsable: acc.usable,
      baselineExpiresAt: acc.expires_at,
      baselineLastKeepaliveAt: acc.last_keepalive_at,
    };
    state.museGuideBaselineIds = state.museAccounts.map((a) => a.id);
    state.museGuideNotice = null;
    if (global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
      global.PrismGateNav.setAddPanelOpen('muse', true);
    }
    renderMuseGuideBox();
  }

  function closeMuseGuide() {
    state.museGuideMode = 'idle';
    state.museGuideTarget = null;
    state.museGuideNotice = null;
    renderMuseGuideBox();
  }

  async function runMuseMutation(action, payload, opts) {
    const options = opts || {};
    const id = payload && payload.id ? String(payload.id) : '';
    if (action === 'keepalive-all') {
      if (state.museKeepaliveAllBusy) return null;
      state.museKeepaliveAllBusy = true;
    } else if (id) {
      if (isMuseActionBusy(action, id)) return null;
      setMuseActionBusy(action, id, true);
    }
    // 递增序号，防止更早发起的后台轮询晚到后覆盖本次主动操作结果
    state.museListSeq += 1;
    renderMusePanel({ skipListWhileRenaming: false });

    try {
      const resp = await museApi(action, payload || {});
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        const errMsg = museErrorMessage(data, options.failMessage || '操作失败');
        const errKind = classifyMuseHttpErrorKind(resp.status, action, errMsg);
        await syncMuseReadonlyAfterFailure(errKind, errMsg);
        return data;
      }

      state.museListSeq += 1;
      if (action === 'keepalive-all') {
        const feedback = formatMuseKeepaliveAllFeedback(data);
        state.museKeepaliveSummary = feedback;
        if (Array.isArray(data.accounts)) {
          applyMuseListPayload(data, { source: 'mutation', syncHome: true });
        } else {
          if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
          await refreshMusePanel({ source: 'mutation', quiet: true });
        }
        showToast(feedback.text, feedback.toastOk);
        return data;
      }

      if (Array.isArray(data.accounts)) {
        applyMuseListPayload(data, { source: 'mutation', syncHome: true });
      } else {
        if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
        await refreshMusePanel({ source: 'mutation', quiet: true });
      }
      showToast(data.message || options.okMessage || '操作已完成', true);
      return data;
    } catch (err) {
      const msg = (options.failMessage || '操作异常') + '（网络或连接错误，非账号失效）：' + (err && err.message ? err.message : '网络错误');
      await syncMuseReadonlyAfterFailure('network', msg);
      return null;
    } finally {
      if (action === 'keepalive-all') {
        state.museKeepaliveAllBusy = false;
      } else if (id) {
        setMuseActionBusy(action, id, false);
      }
      renderMusePanel({ skipListWhileRenaming: false });
    }
  }

  function testMuseAccount(id) {
    if (!id) return null;
    return runMuseMutation('test', { id: String(id) }, {
      okMessage: '可用性检测已完成（可能附带保活），请核对当前状态',
      failMessage: '可用性检测失败',
    });
  }

  function keepaliveMuseAccount(id) {
    if (!id) return null;
    return runMuseMutation('keepalive', { id: String(id) }, {
      okMessage: '已尝试续期，请核对当前状态与有效期',
      failMessage: '尝试续期失败',
    });
  }

  function keepaliveAllMuseAccounts() {
    return runMuseMutation('keepalive-all', {}, {
      okMessage: '全部 Muse 账号续期请求已返回',
      failMessage: '全部尝试续期失败',
    });
  }

  function startMuseRename(id) {
    const acc = state.museAccounts.find((a) => a.id === String(id || ''));
    if (!acc) return;
    state.museRenamingId = acc.id;
    state.museRenameDraft = acc.rawLabel || acc.label;
    state.museRenameSaving = false;
    renderMuseAccounts();
    const doc = getDoc();
    const input = doc && doc.getElementById('museRenameInput');
    if (input && typeof input.focus === 'function') {
      input.focus();
      if (typeof input.select === 'function') {
        try { input.select(); } catch (_) {}
      }
    }
  }

  function cancelMuseRename(opts) {
    if (!state.museRenamingId) return;
    state.museRenamingId = '';
    state.museRenameDraft = '';
    state.museRenameSaving = false;
    if (!(opts && opts.silent)) {
      renderMuseAccounts();
    }
  }

  async function saveMuseRename(id, explicitLabel) {
    const targetId = String(id || state.museRenamingId || '').trim();
    if (!targetId || state.museRenameSaving) return null;
    const doc = getDoc();
    const input = doc && doc.getElementById('museRenameInput');
    const rawLabel = explicitLabel !== undefined
      ? String(explicitLabel)
      : (input ? String(input.value || '') : String(state.museRenameDraft || ''));
    const label = rawLabel.trim();
    if (!label) {
      showToast('请输入新的账号标签', false);
      if (input && typeof input.focus === 'function') input.focus();
      return null;
    }

    state.museRenameSaving = true;
    state.museListSeq += 1;
    renderMuseAccounts();
    try {
      const resp = await museApi('rename', { id: targetId, label });
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        const errMsg = museErrorMessage(data, '重命名失败');
        const errKind = classifyMuseHttpErrorKind(resp.status, 'rename', errMsg);
        await syncMuseReadonlyAfterFailure(errKind, errMsg);
        return data;
      }
      state.museRenamingId = '';
      state.museRenameDraft = '';
      state.museListSeq += 1;
      if (state.museGuideMode === 'update' && state.museGuideTarget && state.museGuideTarget.id === targetId) {
        state.museGuideTarget.label = label;
      }
      if (Array.isArray(data.accounts)) {
        applyMuseListPayload(data, { source: 'mutation', syncHome: true });
      } else {
        if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
        await refreshMusePanel({ source: 'mutation', quiet: true });
      }
      showToast('已更新账号标签', true);
      return data;
    } catch (err) {
      const msg = '重命名异常（网络或连接错误，非账号失效）：' + (err && err.message ? err.message : '网络错误');
      await syncMuseReadonlyAfterFailure('network', msg);
      return null;
    } finally {
      state.museRenameSaving = false;
      renderMusePanel({ skipListWhileRenaming: false });
    }
  }

  function toggleMuseAccount(id, enabled) {
    if (!id) return null;
    const nextEnabled = !!enabled;
    return runMuseMutation('enable', { id: String(id), enabled: nextEnabled }, {
      okMessage: nextEnabled ? '已启用该 Muse 账号' : '已停用该 Muse 账号',
      failMessage: nextEnabled ? '启用账号失败' : '停用账号失败',
    });
  }

  function ensureMuseDeleteConfirmOverlay() {
    const doc = getDoc();
    if (!doc || !doc.body) return null;
    let overlay = doc.getElementById('pgMuseDeleteOverlay');
    if (overlay) return overlay;

    overlay = doc.createElement('div');
    overlay.id = 'pgMuseDeleteOverlay';
    overlay.className = 'pg-confirm-overlay';
    overlay.setAttribute('role', 'alertdialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'pgMuseDeleteTitle');
    overlay.innerHTML = `
      <div class="pg-confirm-dialog">
        <div class="pg-confirm-head">
          <span id="pgMuseDeleteTitle">确认删除 Muse 账号</span>
          <button type="button" class="btn btn-sm pg-btn" id="pgBtnCloseMuseDelete" data-pg-muse-confirm="cancel" aria-label="关闭确认框">✕</button>
        </div>
        <div class="pg-confirm-body">
          <div class="pg-confirm-summary" id="pgMuseDeleteSummary"></div>
          <ul class="pg-confirm-impact">
            <li>删除后将从本机 Muse2API 移除该账号的托管会话，此操作不可撤销。</li>
            <li>如后续需再次使用，需通过浏览器扩展重新同步登录态。</li>
          </ul>
        </div>
        <div class="pg-confirm-foot">
          <button type="button" class="btn pg-btn" id="pgBtnCancelMuseDelete" data-pg-muse-confirm="cancel">取消</button>
          <button type="button" class="btn btn-danger pg-btn" id="pgBtnConfirmMuseDelete" data-pg-muse-confirm="confirm">确认删除</button>
        </div>
      </div>
    `;
    doc.body.appendChild(overlay);

    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay && !state.museDeleteInFlight) {
        closeMuseDeleteConfirm();
        return;
      }
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-pg-muse-confirm]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-pg-muse-confirm');
      if (act === 'cancel' && !state.museDeleteInFlight) {
        closeMuseDeleteConfirm();
      } else if (act === 'confirm') {
        confirmMuseDelete();
      }
    });

    overlay.addEventListener('keydown', (ev) => {
      if (!state.museDeleteConfirmOpen) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
        if (!state.museDeleteInFlight) closeMuseDeleteConfirm();
        return;
      }
      if (ev.key === 'Tab') {
        const focusables = overlay.querySelectorAll('button:not([disabled])');
        if (focusables.length >= 2) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (ev.shiftKey && doc.activeElement === first) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && doc.activeElement === last) {
            ev.preventDefault();
            first.focus();
          }
        }
      }
    });

    return overlay;
  }

  function requestDeleteMuseAccount(id, labelOverride, triggerEl) {
    const doc = getDoc();
    if (!doc || state.museDeleteConfirmOpen) return;
    const targetId = String(id || '').trim();
    if (!targetId) {
      showToast('账号参数无效', false);
      return;
    }
    const acc = state.museAccounts.find((a) => a.id === targetId);
    const label = String(labelOverride || (acc && acc.label) || '未命名账号');
    const shortId = (acc && acc.shortId) || formatMuseShortId(targetId);

    state.museDeleteTarget = { id: targetId, shortId, label };
    state.museDeleteReturnFocusEl = triggerEl || doc.activeElement || null;

    const overlay = ensureMuseDeleteConfirmOverlay();
    if (!overlay) return;

    const summaryEl = doc.getElementById('pgMuseDeleteSummary');
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div class="pg-confirm-kv">
          <span>账号标签</span>
          <strong>${esc(label)}</strong>
        </div>
        <div class="pg-confirm-kv">
          <span>账号 ID</span>
          <strong>#${esc(shortId)}（${esc(targetId)}）</strong>
        </div>
      `;
    }

    const confirmBtn = doc.getElementById('pgBtnConfirmMuseDelete');
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = '确认删除';
    }

    state.museDeleteConfirmOpen = true;
    overlay.classList.add('show');

    const cancelBtn = doc.getElementById('pgBtnCancelMuseDelete');
    if (cancelBtn && typeof cancelBtn.focus === 'function') {
      cancelBtn.focus();
    }
  }

  function closeMuseDeleteConfirm() {
    const doc = getDoc();
    const overlay = doc && doc.getElementById('pgMuseDeleteOverlay');
    if (overlay) overlay.classList.remove('show');
    state.museDeleteConfirmOpen = false;
    state.museDeleteTarget = null;
    const ret = state.museDeleteReturnFocusEl;
    state.museDeleteReturnFocusEl = null;
    if (ret && typeof ret.focus === 'function') {
      try { ret.focus(); } catch (_) {}
    }
  }

  async function confirmMuseDelete() {
    if (state.museDeleteInFlight || !state.museDeleteTarget) return null;
    const doc = getDoc();
    const confirmBtn = doc && doc.getElementById('pgBtnConfirmMuseDelete');
    const cancelBtn = doc && doc.getElementById('pgBtnCancelMuseDelete');
    const targetId = state.museDeleteTarget.id;

    state.museDeleteInFlight = true;
    state.museListSeq += 1;
    if (confirmBtn) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = '删除中…';
    }
    if (cancelBtn) cancelBtn.disabled = true;

    try {
      const resp = await museApi('delete', { id: targetId });
      const data = resp.data || {};
      if (!(resp.ok && data.ok)) {
        const errMsg = museErrorMessage(data, '删除 Muse 账号失败');
        const errKind = classifyMuseHttpErrorKind(resp.status, 'delete', errMsg);
        closeMuseDeleteConfirm();
        await syncMuseReadonlyAfterFailure(errKind, errMsg);
        return data;
      }
      if (state.museGuideMode === 'update' && state.museGuideTarget && state.museGuideTarget.id === targetId) {
        closeMuseGuide();
      }
      if (state.museRenamingId === targetId) {
        cancelMuseRename({ silent: true });
      }
      state.museListSeq += 1;
      if (Array.isArray(data.accounts)) {
        applyMuseListPayload(data, { source: 'mutation', syncHome: true });
      } else {
        if (typeof global.pollStatus === 'function') global.pollStatus({ manual: true });
        await refreshMusePanel({ source: 'mutation', quiet: true });
      }
      showToast('已删除 Muse 账号', true);
      closeMuseDeleteConfirm();
      return data;
    } catch (err) {
      const msg = '删除 Muse 账号异常（网络或连接错误，非账号失效）：' + (err && err.message ? err.message : '网络错误');
      closeMuseDeleteConfirm();
      await syncMuseReadonlyAfterFailure('network', msg);
      return null;
    } finally {
      state.museDeleteInFlight = false;
      if (confirmBtn) confirmBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
    }
  }

  function dismissMuseKeepaliveSummary() {
    state.museKeepaliveSummary = null;
    renderMuseToolbarAndErrors();
  }

  function handleMuseAction(act, target) {
    if (act === 'reload') return refreshMusePanel({ source: 'manual', quiet: false });
    if (act === 'keepalive-all') return keepaliveAllMuseAccounts();
    if (act === 'download-ext') return openMuseExtensionDownload();
    if (act === 'open-admin') return openMuseAdminPage();
    if (act === 'guide-add') { startMuseGuideAdd(); return null; }
    if (act === 'guide-close') { closeMuseGuide(); return null; }
    if (act === 'web-login-start') return startMuseWebLogin('');
    if (act === 'web-login-cancel') { cancelMuseWebLogin(); return null; }
    if (act === 'dismiss-keepalive-summary') { dismissMuseKeepaliveSummary(); return null; }

    const id = target && target.getAttribute ? (target.getAttribute('data-muse-id') || '') : '';
    if (act === 'web-relogin') return startMuseWebLogin(id);
    if (act === 'guide-update') { startMuseGuideUpdate(id); return null; }
    if (act === 'test') return testMuseAccount(id);
    if (act === 'keepalive') return keepaliveMuseAccount(id);
    if (act === 'rename-start') { startMuseRename(id); return null; }
    if (act === 'rename-save') return saveMuseRename(id);
    if (act === 'rename-cancel') { cancelMuseRename(); return null; }
    if (act === 'toggle') {
      const nextEnabled = target && target.getAttribute ? target.getAttribute('data-muse-enabled') === '1' : true;
      return toggleMuseAccount(id, nextEnabled);
    }
    if (act === 'delete') {
      const label = target && target.getAttribute ? (target.getAttribute('data-muse-label') || '') : '';
      requestDeleteMuseAccount(id, label, target);
      return null;
    }
    return null;
  }

  // ==================== 五、容器级事件委托与兼容桥接 ====================

  function bindDelegatedEvents() {
    const doc = getDoc();
    if (!doc) return;

    // 1) 新手引导条事件委托
    const banner = doc.getElementById('onboardingBanner');
    if (banner && !banner.__pgBound) {
      banner.__pgBound = true;
      banner.addEventListener('click', (ev) => {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-pg-action]') : null;
        if (!target) return;
        const act = target.getAttribute('data-pg-action');
        if (act === 'open-settings' && typeof global.openAlertSettingsModal === 'function') {
          global.openAlertSettingsModal();
        } else if (act === 'quick-detect-proxy') {
          quickDetectProxyFromBanner();
        } else if (act === 'toggle-skip') {
          toggleOnboardingSkip(target.getAttribute('data-pg-step'));
        } else if (act === 'open-account-sync' && typeof global.openAccountSyncModal === 'function') {
          global.openAccountSyncModal();
        } else if (act === 'open-muse') {
          if (typeof global.openAccountSyncModal === 'function') {
            global.openAccountSyncModal({ tab: 'muse' });
          } else {
            openMuseAdminPage();
          }
        } else if (act === 'open-v1' && typeof global.openV1Gateway === 'function') {
          global.openV1Gateway();
        } else if (act === 'open-preflight' && typeof global.openPreflightModal === 'function') {
          global.openPreflightModal();
        } else if (act === 'dismiss-onboarding' && typeof global.dismissOnboardingBanner === 'function') {
          global.dismissOnboardingBanner();
        } else if (act === 'run-verify') {
          runReadonlyVerify('banner');
        } else if (act === 'open-manual-test') {
          openManualTestTrigger();
        }
      });
    }

    // 2) 快速接入面板只读验证卡片委托
    const v1Connect = doc.getElementById('v1PanelConnect');
    if (v1Connect && !v1Connect.__pgBound) {
      v1Connect.__pgBound = true;
      v1Connect.addEventListener('click', (ev) => {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-pg-action]') : null;
        if (!target) return;
        const act = target.getAttribute('data-pg-action');
        if (act === 'run-verify') {
          runReadonlyVerify('v1-connect');
        } else if (act === 'open-manual-test') {
          openManualTestTrigger();
        }
      });
    }

    // 3) 账号托管弹窗事件委托（点击与勾选）
    const accModal = doc.getElementById('accountSyncModal');
    if (accModal && !accModal.__pgBound) {
      accModal.__pgBound = true;
      accModal.addEventListener('click', (ev) => {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-pg-action]') : null;
        if (!target) return;
        const act = target.getAttribute('data-pg-action');
        const email = target.getAttribute('data-pg-email') || '';
        if (act === 'login' && typeof global.openSyncLogin === 'function') {
          global.openSyncLogin(email, target);
        } else if (act === 'sync-account' && typeof global.runSyncAccount === 'function') {
          global.runSyncAccount(email, target);
        } else if (act === 'delete-account' && typeof global.deleteSyncAccount === 'function') {
          global.deleteSyncAccount(email, target);
        } else if (act === 'retry-failed') {
          const targets = target.getAttribute('data-pg-targets') || '';
          retryFailedAccountSync(email, targets, target);
        } else if (act === 'retry-one') {
          const sid = target.getAttribute('data-pg-target') || '';
          retryFailedAccountSync(email, [sid], target);
        } else if (act === 'query-status') {
          queryUnconfirmedAccountStatus(email, target);
        } else if (act === 'verify-status') {
          verifyUnconfirmedAccountStatus(email, target.getAttribute('data-pg-target') || '', target);
        }
      });
      accModal.addEventListener('change', (ev) => {
        const input = ev.target;
        if (!input || !input.getAttribute) return;
        const flag = input.getAttribute('data-pg-flag');
        const email = input.getAttribute('data-pg-email');
        if (flag && email && typeof global.updateSyncFlag === 'function') {
          global.updateSyncFlag(email, flag, !!input.checked, input);
        }
      });
    }

    // 4) 账号托管渠道切换与 Grok 面板操作
    const hostTabs = doc.getElementById('accountHostTabs');
    if (hostTabs && !hostTabs.__pgBound) {
      hostTabs.__pgBound = true;
      hostTabs.addEventListener('click', (ev) => {
        const tab = ev.target && ev.target.closest ? ev.target.closest('[data-account-tab]') : null;
        if (!tab) return;
        setAccountHostTab(tab.getAttribute('data-account-tab'));
      });
    }

    const grokPanel = doc.getElementById('grokAccountPanel');
    if (grokPanel && !grokPanel.__pgBound) {
      grokPanel.__pgBound = true;
      grokPanel.addEventListener('click', (ev) => {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-pg-grok-action]') : null;
        if (!target) return;
        handleGrokAction(target.getAttribute('data-pg-grok-action'), target);
      });
      grokPanel.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && ev.target && ev.target.id === 'grokAdminPassword') {
          ev.preventDefault();
          loginGrokAdmin();
        }
      });
    }

    const musePanel = doc.getElementById('museAccountPanel');
    if (musePanel && !musePanel.__pgBound) {
      musePanel.__pgBound = true;
      musePanel.addEventListener('click', (ev) => {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-pg-muse-action]') : null;
        if (!target) return;
        handleMuseAction(target.getAttribute('data-pg-muse-action'), target);
      });
      musePanel.addEventListener('input', (ev) => {
        if (ev.target && ev.target.id === 'museRenameInput') {
          state.museRenameDraft = String(ev.target.value || '');
        }
      });
      musePanel.addEventListener('keydown', (ev) => {
        if (!ev.target || ev.target.id !== 'museRenameInput') return;
        if (ev.key === 'Enter') {
          ev.preventDefault();
          saveMuseRename(state.museRenamingId);
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          cancelMuseRename();
        }
      });
    }

    // 5) Escape 兜底：若焦点未落在确认框内时仍只关最上层确认框 / 行内重命名
    if (!doc.__pgReleaseEscBound) {
      doc.__pgReleaseEscBound = true;
      doc.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        if (state.museDeleteConfirmOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          if (!state.museDeleteInFlight) closeMuseDeleteConfirm();
          return;
        }
        if (state.releaseConfirmOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          if (!state.releaseInFlight) closeColabReleaseConfirm();
          return;
        }
        if (state.museRenamingId && state.accountHostTab === 'muse') {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          if (!state.museRenameSaving) cancelMuseRename();
        }
      }, true);
    }
  }

  function installCompatibleWrappers() {
    // 1) applyState 后置通知（仅在宿主未显式通知时安装兼容包装，避免重复订阅）
    if (typeof global.applyState === 'function' && !global.applyState.__pgWrapped && !global.applyState.__pgNotifiesAccess) {
      const origApply = global.applyState;
      const wrappedApply = function (d, forceRender) {
        const ret = origApply.apply(this, arguments);
        if (d) onStatusUpdate(d);
        return ret;
      };
      wrappedApply.__pgWrapped = true;
      global.applyState = wrappedApply;
    }

    // 2) renderAccountSyncState 升级为按网关同步详情 + 局部失败仅重试失败项
    if (typeof global.renderAccountSyncState === 'function' && !global.renderAccountSyncState.__pgWrapped) {
      const wrappedRenderAcc = function (st) {
        return renderAccountSync(st);
      };
      wrappedRenderAcc.__pgWrapped = true;
      global.renderAccountSyncState = wrappedRenderAcc;
    }

    // 3) renderColabModal 后置更新三态指示条
    if (typeof global.renderColabModal === 'function' && !global.renderColabModal.__pgWrapped) {
      const origRenderColab = global.renderColabModal;
      const wrappedRenderColab = function (c) {
        const ret = origRenderColab.apply(this, arguments);
        if (c) renderColabTriState(c);
        return ret;
      };
      wrappedRenderColab.__pgWrapped = true;
      global.renderColabModal = wrappedRenderColab;
    }

    // 4) stopAllColabSessions 走释放前确认框（标明会话数和影响，取消绝不发请求）
    if (typeof global.stopAllColabSessions === 'function' && !global.stopAllColabSessions.__pgWrapped) {
      state.origStopAllColab = global.stopAllColabSessions;
      const wrappedStop = function (emailOverride) {
        const em = typeof emailOverride === 'string' ? emailOverride : '';
        requestStopAllColabSessions(em, getDoc() && getDoc().activeElement);
      };
      wrappedStop.__pgWrapped = true;
      global.stopAllColabSessions = wrappedStop;
    }

    // 5) 打开账号托管时按入参切到目标渠道（默认 Google）；关闭时停止 Grok/Muse 轮询并清理状态
    if (typeof global.openAccountSyncModal === 'function' && !global.openAccountSyncModal.__pgGrokWrapped) {
      const origOpenAcc = global.openAccountSyncModal;
      const wrappedOpenAcc = function (opts) {
        const ret = origOpenAcc.apply(this, arguments);
        const targetTab = (opts && (opts.tab === 'muse' || opts.tab === 'grok' || opts.tab === 'google'))
          ? opts.tab
          : (opts && opts.focusServiceId === 'muse2api'
            ? 'muse'
            : (opts && opts.focusServiceId === 'grok2api' ? 'grok' : 'google'));
        setAccountHostTab(targetTab, { skipGoogleRefresh: true });
        if (opts && opts.openAdd && global.PrismGateNav && typeof global.PrismGateNav.setAddPanelOpen === 'function') {
          global.PrismGateNav.setAddPanelOpen(targetTab, true, { focus: true });
        }
        return ret;
      };
      wrappedOpenAcc.__pgGrokWrapped = true;
      global.openAccountSyncModal = wrappedOpenAcc;
    }

    if (typeof global.closeModal === 'function' && !global.closeModal.__pgGrokWrapped) {
      const origClose = global.closeModal;
      const wrappedClose = function (id) {
        if (id === 'accountSyncModal') {
          cancelGrokDeviceLogin({ silent: true });
          clearGrokSecretsFromDom();
          stopMusePolling();
          cancelMuseRename({ silent: true });
          if (state.museDeleteConfirmOpen && !state.museDeleteInFlight) {
            closeMuseDeleteConfirm();
          }
        }
        return origClose.apply(this, arguments);
      };
      wrappedClose.__pgGrokWrapped = true;
      global.closeModal = wrappedClose;
    }
  }

  // ==================== 六、显式接入点 API ====================

  function syncInitialStatusFromHost() {
    if (state.statusSnapshot) return;
    if (typeof global.getLatestStatus !== 'function') return;
    try {
      const latest = global.getLatestStatus();
      if (latest && typeof latest === 'object') {
        onStatusUpdate(latest);
      }
    } catch (_) {
      // ignore host snapshot read failure
    }
  }

  function onStatusUpdate(statusData) {
    if (!statusData || typeof statusData !== 'object') return;
    const prevTrustedPort = state.museTrustedPort;
    state.statusSnapshot = statusData;
    const nextTrustedPort = getTrustedMusePortFromSnapshot(statusData);
    state.museTrustedPort = nextTrustedPort;
    reconcileMuseTrustedUrls(prevTrustedPort, nextTrustedPort);
    if (statusData.colab) {
      state.colabSnapshot = statusData.colab;
    }
    if (!state.initialized) return;
    renderOnboardingBanner();
    updateMainTableColabTriBadge(statusData);
    const doc = getDoc();
    if (doc && doc.getElementById('colabModal') && doc.getElementById('colabModal').classList.contains('show')) {
      renderColabTriState(state.colabSnapshot);
    }
  }

  function onPreflightUpdate(preflightData) {
    if (!preflightData || typeof preflightData !== 'object') return;
    state.preflightSnapshot = preflightData;
    renderOnboardingBanner();
  }

  function init() {
    if (state.initialized) return api;
    state.initialized = true;
    loadSkips();
    installCompatibleWrappers();
    syncInitialStatusFromHost();
    bindDelegatedEvents();
    renderOnboardingBanner();
    renderV1ConnectVerifyBox();
    renderGrokPanel();
    renderMusePanel();
    return api;
  }

  const api = {
    init,
    onStatusUpdate,
    onPreflightUpdate,
    computeOnboardingSteps,
    toggleOnboardingSkip,
    runReadonlyVerify,
    renderAccountSync,
    retryFailedAccountSync,
    queryUnconfirmedAccountStatus,
    verifyUnconfirmedAccountStatus,
    isAccountSyncRetryBusy,
    classifyColabState,
    renderColab: renderColabTriState,
    requestStopAllColabSessions,
    confirmColabRelease,
    closeColabReleaseConfirm,
    setAccountHostTab,
    refreshGrokPanel,
    loginGrokAdmin,
    logoutGrokAdmin,
    startGrokDeviceLogin,
    cancelGrokDeviceLogin,
    pollGrokDevice: pollGrokDeviceNow,
    startGrokWebLogin,
    cancelGrokWebLogin,
    enableGrokBuildChannel,
    importGrokSsoAccounts,
    refreshGrokAccount,
    toggleGrokAccount,
    sanitizeGrokVerificationUrl,
    refreshMusePanel,
    stopMusePolling,
    startMuseGuideAdd,
    startMuseGuideUpdate,
    closeMuseGuide,
    openMuseExtensionDownload,
    openMuseAdminPage,
    testMuseAccount,
    keepaliveMuseAccount,
    keepaliveAllMuseAccounts,
    startMuseRename,
    saveMuseRename,
    cancelMuseRename,
    toggleMuseAccount,
    requestDeleteMuseAccount,
    confirmMuseDelete,
    closeMuseDeleteConfirm,
    dismissMuseKeepaliveSummary,
    classifyGatewayLiveHealth,
    classifyGrokChannelState,
    classifyMuseHealth,
    classifyMuseVideo,
    indexMuseProductStatus,
    museProductStatusFor,
    applyMuseListPayload,
    sanitizeMuseTrustedUrl,
    formatMuseKeepaliveAllFeedback,
    getState() {
      return {
        skips: Object.assign({}, state.skips),
        verifyResult: state.verifyResult,
        releaseConfirmOpen: state.releaseConfirmOpen,
        releaseContext: state.releaseContext,
        accountHostTab: state.accountHostTab,
        grokLoggedIn: state.grokLoggedIn,
        grokAccounts: state.grokAccounts.map((a) => Object.assign({}, a)),
        grokDevice: state.grokDevice ? {
          userCode: state.grokDevice.userCode,
          verificationUrl: state.grokDevice.verificationUrl,
          statusText: state.grokDevice.statusText,
        } : null,
        grokAuthError: state.grokAuthError,
        grokBuildEnabled: state.grokBuildEnabled,
        grokChannels: state.grokChannels.slice(),
        grokWebLogin: state.grokWebLogin ? { sessionId: state.grokWebLogin.sessionId } : null,
        museAccounts: state.museAccounts.map((a) => Object.assign({}, a)),
        museProductStatusByKey: Object.assign({}, state.museProductStatusByKey),
        museLoaded: state.museLoaded,
        museLoading: state.museLoading,
        museError: state.museError,
        museErrorKind: state.museErrorKind,
        museErrorFromAction: state.museErrorFromAction,
        museExtensionUrl: state.museExtensionUrl,
        museAdminUrl: state.museAdminUrl,
        museCheckedAt: state.museCheckedAt,
        museKeepaliveSummary: state.museKeepaliveSummary ? Object.assign({}, state.museKeepaliveSummary) : null,
        museGuideMode: state.museGuideMode,
        museGuideTarget: state.museGuideTarget ? Object.assign({}, state.museGuideTarget) : null,
        museGuideNotice: state.museGuideNotice ? Object.assign({}, state.museGuideNotice) : null,
        museRenamingId: state.museRenamingId,
        museDeleteConfirmOpen: state.museDeleteConfirmOpen,
        musePollingActive: !!state.musePollTimer,
      };
    },
  };

  global.PrismGateAccess = api;
  syncInitialStatusFromHost();

  const doc = getDoc();
  if (doc) {
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
      init();
    }
  }
})(typeof window !== 'undefined' ? window : globalThis);
