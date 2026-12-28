// =========================================================================
// Desktop Navigation Controller
// Independent navigation module loaded after ops.js via /nav.js.
// Does not auto-boot on load; ui/index.html calls window.PrismGateNav.init()
// once so Node/VM sandboxes remain side-effect free.
// =========================================================================
(function initPrismGateNavModule(root) {
  'use strict';
  if (!root || typeof root !== 'object') return;

  var ACCOUNT_ISSUE_TYPES = {
    credential: true,
    account_empty: true,
    account_disabled: true,
    quota: true,
    account_unknown: true,
    account_unspecified: true,
    video_cooldown: true
  };

  function createPrismGateNavController(env) {
    var win = (env && env.window) || root;
    var doc = (env && env.document) || (win && win.document) || null;
    var ObserverCtor = (env && Object.prototype.hasOwnProperty.call(env, 'MutationObserver'))
      ? env.MutationObserver
      : (typeof MutationObserver !== 'undefined' ? MutationObserver : null);
    var scheduleTimer = (env && typeof env.setTimeout === 'function')
      ? env.setTimeout
      : (typeof setTimeout === 'function' ? setTimeout : function (fn) { fn(); });

    var currentView = 'overview';
    var pgEntry = 'overview';
    var applyingView = false;
    var addPanelOpen = { google: false, grok: false, muse: false };
    var compactingCards = false;
    var openAccountDetails = {};
    var booted = false;

    var ADD_PANEL_META = {
      google: { panelId: 'googleAddFold', focusId: 'asNewEmail', openLabel: '添加 Google 账号', closeLabel: '收起添加 Google' },
      grok: { panelId: 'grokAddFold', focusId: 'btnGrokWebLogin', openLabel: '添加 Grok 账号', closeLabel: '收起添加 Grok' },
      muse: { panelId: 'museAddFold', focusId: 'btnMuseGuideAdd', openLabel: '添加 Muse 账号', closeLabel: '收起添加 Muse' }
    };

    function getActiveAccountTab() {
      var grokPanel = $('grokAccountPanel');
      var musePanel = $('museAccountPanel');
      if (grokPanel && !grokPanel.hidden) return 'grok';
      if (musePanel && !musePanel.hidden) return 'muse';
      return 'google';
    }

    function syncAddDisclosureUi() {
      var activeTab = getActiveAccountTab();
      ['google', 'grok', 'muse'].forEach(function (tab) {
        var meta = ADD_PANEL_META[tab];
        var panel = $(meta.panelId);
        if (!panel) return;
        var wantHidden = !addPanelOpen[tab];
        if (panel.hidden !== wantHidden) panel.hidden = wantHidden;
      });
      var btn = $('btnAccountAddJump');
      if (!btn) return;
      var activeMeta = ADD_PANEL_META[activeTab] || ADD_PANEL_META.google;
      var expanded = !!addPanelOpen[activeTab];
      var wantExpanded = expanded ? 'true' : 'false';
      if (btn.getAttribute('aria-expanded') !== wantExpanded) {
        btn.setAttribute('aria-expanded', wantExpanded);
      }
      if (btn.getAttribute('aria-controls') !== activeMeta.panelId) {
        btn.setAttribute('aria-controls', activeMeta.panelId);
      }
      if (btn.classList && typeof btn.classList.contains === 'function' && typeof btn.classList.toggle === 'function') {
        if (btn.classList.contains('is-expanded') !== expanded) {
          btn.classList.toggle('is-expanded', expanded);
        }
      }
      var wantArrow = expanded ? '▾' : '▸';
      var wantLabel = expanded ? activeMeta.closeLabel : activeMeta.openLabel;
      var arrow = typeof btn.querySelector === 'function' ? btn.querySelector('.pg-disclosure-arrow') : null;
      var label = typeof btn.querySelector === 'function' ? btn.querySelector('.pg-disclosure-label') : null;
      if (arrow) {
        if (arrow.textContent !== wantArrow) arrow.textContent = wantArrow;
      }
      if (label) {
        if (label.textContent !== wantLabel) label.textContent = wantLabel;
      } else if (!arrow) {
        var wantCombined = wantArrow + ' ' + wantLabel;
        if (btn.textContent !== wantCombined) btn.textContent = wantCombined;
      }
    }

    function setAddPanelOpen(tab, open, opts) {
      var targetTab = (tab === 'grok' || tab === 'muse') ? tab : 'google';
      var next = !!open;
      addPanelOpen[targetTab] = next;
      syncAddDisclosureUi();
      if (next && opts && opts.focus) {
        var meta = ADD_PANEL_META[targetTab];
        var panel = $(meta.panelId);
        if (panel && typeof panel.scrollIntoView === 'function') panel.scrollIntoView({ block: 'nearest' });
        var focusTarget = $(meta.focusId);
        if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus();
      }
      return next;
    }

    function toggleAddPanel(tab, opts) {
      var targetTab = (tab === 'grok' || tab === 'muse' || tab === 'google') ? tab : getActiveAccountTab();
      return setAddPanelOpen(targetTab, !addPanelOpen[targetTab], opts);
    }

    function $(id) {
      return (doc && typeof doc.getElementById === 'function') ? doc.getElementById(id) : null;
    }

    function queryAll(parent, selector) {
      if (!parent || typeof parent.querySelectorAll !== 'function') return [];
      return Array.prototype.slice.call(parent.querySelectorAll(selector));
    }

    function overlayShown(id) {
      var el = $(id);
      return !!(el && el.classList && el.classList.contains('show'));
    }

    function callGlobal(name, arg) {
      var fn = win && win[name];
      if (typeof fn === 'function') return fn(arg);
      return undefined;
    }

    function closeIfOpen(id) {
      if (overlayShown(id)) return callGlobal('closeModal', id);
      return undefined;
    }

    function setViewUi(view) {
      var prevView = currentView;
      currentView = view || 'overview';
      if (currentView === 'overview' && !overlayShown('v1Overlay')) pgEntry = 'overview';
      if (currentView !== 'accounts') {
        var hadOpen = !!(addPanelOpen.google || addPanelOpen.grok || addPanelOpen.muse);
        addPanelOpen = { google: false, grok: false, muse: false };
        openAccountDetails = {};
        if (hadOpen || prevView === 'accounts') {
          syncAddDisclosureUi();
        }
      } else if (prevView !== 'accounts') {
        syncAddDisclosureUi();
      }
      if (doc && doc.body) {
        if (typeof doc.body.setAttribute === 'function') {
          doc.body.setAttribute('data-pg-view', currentView);
          doc.body.setAttribute('data-pg-entry', pgEntry);
        }
        if (doc.body.classList && typeof doc.body.classList.toggle === 'function') {
          doc.body.classList.toggle('pg-nav-page', currentView !== 'overview' || pgEntry === 'gateway');
        }
      }
      var title = $('v1ModalTitle');
      if (title) {
        var nextTitle = pgEntry === 'tasks' ? '任务与作品' : (pgEntry === 'models' ? '模型' : '聚合网关');
        if (title.textContent !== nextTitle) title.textContent = nextTitle;
      }
      if (pgEntry === 'models') polishModelsPage();
      var v1Close = $('btnV1PageClose');
      if (v1Close) {
        var closeText = (pgEntry === 'tasks' || pgEntry === 'models') ? '返回概览' : '关闭';
        if (v1Close.textContent !== closeText) v1Close.textContent = closeText;
      }
      var nav = $('desktopNav');
      if (nav) {
        queryAll(nav, '.desktop-nav-item').forEach(function (btn) {
          var active = btn.getAttribute('data-view') === currentView;
          if (btn.classList && typeof btn.classList.toggle === 'function') {
            btn.classList.toggle('is-active', active);
          }
          if (active) btn.setAttribute('aria-current', 'page');
          else if (typeof btn.removeAttribute === 'function') btn.removeAttribute('aria-current');
        });
      }
    }

    function detectOpenView() {
      if (overlayShown('accountSyncModal')) return 'accounts';
      if (overlayShown('alertSettingsModal') || overlayShown('adminAuthModal')) return 'settings';
      if (overlayShown('v1Overlay')) {
        if (pgEntry === 'tasks' || pgEntry === 'models') return pgEntry;
        return 'gateway';
      }
      return 'overview';
    }

    function syncFromDom() {
      if (applyingView) return;
      setViewUi(detectOpenView());
      refreshOverviewGlance();
      compactAccountCards();
    }

    function goOverview() {
      applyingView = true;
      pgEntry = 'overview';
      closeIfOpen('accountSyncModal');
      closeIfOpen('v1Overlay');
      closeIfOpen('alertSettingsModal');
      closeIfOpen('adminAuthModal');
      applyingView = false;
      setViewUi('overview');
      var first = (doc && typeof doc.querySelector === 'function')
        ? doc.querySelector('.desktop-nav-item[data-view="overview"]')
        : null;
      if (first && typeof first.focus === 'function') first.focus();
    }

    function openView(view) {
      if (view === 'overview') {
        goOverview();
        return;
      }
      applyingView = true;
      pgEntry = view;
      if (view !== 'accounts') closeIfOpen('accountSyncModal');
      if (view !== 'tasks' && view !== 'models') closeIfOpen('v1Overlay');
      if (view !== 'settings') {
        closeIfOpen('alertSettingsModal');
        closeIfOpen('adminAuthModal');
      }
      setViewUi(view);
      var opened;
      if (view === 'accounts') opened = callGlobal('openAccountSyncModal');
      else if (view === 'settings') opened = callGlobal('openAlertSettingsModal');
      else if (view === 'models' || view === 'tasks') {
        opened = callGlobal('openV1Gateway');
        Promise.resolve(opened).then(function () {
          if (view === 'models') {
            callGlobal('switchV1Tab', 'models');
            var rec = $('v1OnlyRecommended');
            if (rec) rec.checked = false;
            callGlobal('renderV1Models');
          } else if (win && win.PrismGateHistory && typeof win.PrismGateHistory.open === 'function') {
            win.PrismGateHistory.open();
          } else {
            callGlobal('switchV1Tab', 'monitor');
          }
          applyingView = false;
          setViewUi(view);
        }).catch(function () {
          applyingView = false;
          syncFromDom();
        });
        return;
      }
      Promise.resolve(opened).then(function () {
        applyingView = false;
        setViewUi(view);
      }).catch(function () {
        applyingView = false;
        syncFromDom();
      });
    }

    function serviceRows() {
      return queryAll(doc, '#tbody tr[data-service-id]');
    }

    function rowLooksAvailable(row) {
      var text = (row.textContent || '').replace(/\s+/g, ' ');
      if (/异常离线|人工停用|状态未知/.test(text)) return false;
      return /运行中/.test(text);
    }

    function collectAccountIssues() {
      return queryAll(doc, '#issuesList .issue-item').filter(function (item) {
        return ACCOUNT_ISSUE_TYPES[item.getAttribute('data-issue-type') || ''];
      });
    }

    function compactAccountCards() {
      var list = $('accountSyncList');
      if (!list || compactingCards || !doc || typeof doc.createElement !== 'function') return;
      compactingCards = true;
      try {
        var empty = typeof list.querySelector === 'function' ? list.querySelector('.pg-acc-foot') : null;
        if (empty && (empty.textContent || '').trim() === '暂无已纳管账号，请在上方输入 Google 邮箱添加。') {
          empty.textContent = '暂无已纳管账号。点上方「添加账号」开始。';
        }
        queryAll(list, '.pg-acc-card').forEach(function (card) {
          if (card.dataset && card.dataset.pgCompact === '1') return;
          var email = card.getAttribute('data-account-email') || '';
          var matrix = card.querySelector('.pg-gw-matrix');
          var flags = card.querySelector('.pg-acc-flags');
          var foot = card.querySelector('.pg-acc-foot');
          if (!matrix) return;
          var rows = queryAll(matrix, '.pg-gw-row');
          var chips = doc.createElement('div');
          chips.className = 'pg-acc-compact';
          var risk = doc.createElement('div');
          risk.className = 'pg-acc-risk-actions';
          var unknownOnly = true;
          rows.forEach(function (row) {
            var name = ((row.querySelector('.pg-gw-name span') || {}).textContent || '').trim();
            var badge = row.querySelector('[data-pg-live-badge]');
            var state = badge ? (badge.getAttribute('data-pg-live-badge') || '') : '';
            var label = badge ? (badge.textContent || '').trim() : '未知';
            if (state && state !== 'unknown') unknownOnly = false;
            var action = ((row.querySelector('.pg-gw-action-tag') || {}).textContent || '').replace(/^上次动作：/, '').trim();
            var times = row.querySelectorAll('.pg-gw-time b');
            var nextRetry = times.length > 1 ? (times[1].textContent || '').trim() : '';
            var extra = [];
            if (action && action !== '未同步' && action !== '同步成功' && action !== '健康跳过' && action !== '已核实可用' && action !== '未启用') extra.push(action);
            if (nextRetry === '待查询确认' || nextRetry === '待人工核实' || nextRetry === '可立即重试') extra.push(nextRetry);
            var shortLabel = label.replace(/^●\s*/, '');
            if (extra.indexOf('待人工核实') >= 0 || extra.indexOf('结果待确认') >= 0) shortLabel = extra.join(' · ');
            else if (extra.length) shortLabel = shortLabel + ' · ' + extra.join(' · ');
            var chip = doc.createElement('span');
            chip.className = 'pg-acc-chip' + (row.classList.contains('is-err') ? ' is-err' : ((row.classList.contains('is-warn') || extra.indexOf('待人工核实') >= 0) ? ' is-warn' : ''));
            chip.setAttribute('data-pg-chip-name', name);
            chip.setAttribute('data-pg-chip-label', shortLabel);
            chip.textContent = name + ' ' + chip.getAttribute('data-pg-chip-label');
            chips.appendChild(chip);
            queryAll(row, '[data-pg-action="verify-status"], [data-pg-action="query-status"], [data-pg-action="retry-one"]').forEach(function (btn) {
              var clone = btn.cloneNode(true);
              clone.classList.add('pg-acc-risk-clone');
              risk.appendChild(clone);
            });
          });
          if (unknownOnly) {
            queryAll(chips, '.pg-acc-chip').forEach(function (chip) {
              var chipLabel = chip.getAttribute('data-pg-chip-label') || '';
              var extraOnly = chipLabel.indexOf(' · ') >= 0 ? chipLabel.slice(chipLabel.indexOf(' · ')) : '';
              chip.textContent = (chip.getAttribute('data-pg-chip-name') || chip.textContent) + extraOnly;
            });
            var once = doc.createElement('div');
            once.className = 'pg-acc-unknown-once';
            once.textContent = '状态尚未确认。';
            chips.appendChild(once);
          }
          queryAll(card, '.pg-acc-head .pg-badge').forEach(function (badge) {
            if ((badge.textContent || '').indexOf('状态未知') >= 0) badge.classList.add('pg-acc-hide-unknown');
          });
          var details = doc.createElement('details');
          details.className = 'pg-acc-detail';
          var summary = doc.createElement('summary');
          summary.textContent = '详情';
          details.appendChild(summary);
          details.appendChild(matrix);
          if (flags) details.appendChild(flags);
          if (foot) details.appendChild(foot);
          if (openAccountDetails[email]) details.open = true;
          details.addEventListener('toggle', function () {
            if (details.open) openAccountDetails[email] = true;
            else delete openAccountDetails[email];
          });
          var head = card.querySelector('.pg-acc-head');
          if (head && head.nextSibling) {
            card.insertBefore(chips, head.nextSibling);
            card.insertBefore(risk, chips.nextSibling);
            card.insertBefore(details, risk.nextSibling);
          } else {
            card.appendChild(chips);
            card.appendChild(risk);
            card.appendChild(details);
          }
          card.dataset.pgCompact = '1';
        });
      } finally {
        compactingCards = false;
      }
    }

    function syncAccountFolds() {
      syncAddDisclosureUi();
    }

    function refreshOverviewGlance() {
      var bar = $('overviewIssueBar');
      var listEl = $('overviewActionList');
      if (!bar || !listEl) return;

      var disconnected = $('connectionBanner') && !$('connectionBanner').hidden;
      var issues = queryAll(doc, '#issuesList .issue-item');
      var accountIssues = collectAccountIssues();
      var rows = serviceRows();
      var available = rows.filter(rowLooksAvailable);
      var show = disconnected || issues.length > 0 || (rows.length > 0 && available.length === 0);

      if (!show) {
        bar.hidden = true;
        listEl.innerHTML = '';
        return;
      }

      bar.hidden = false;
      if (disconnected) {
        listEl.innerHTML = '<div class="overview-empty" role="listitem">状态读取失败。可点「立即重试」，恢复后再处理账号。</div>';
        return;
      }
      if (!available.length) {
        listEl.innerHTML = '<div class="overview-action-item" role="listitem"><div class="overview-action-copy"><strong>当前没有可用服务</strong><span>可在下方服务表启动，或先处理账号与设置。</span></div></div>';
      }

      var source = accountIssues.length ? accountIssues : issues;
      if (!source.length) return;
      listEl.innerHTML = source.map(function (item) {
        var title = item.querySelector('.issue-item-title');
        var detail = item.querySelector('.issue-item-detail');
        var action = item.querySelector('.issue-item-actions .btn');
        var issueId = item.getAttribute('data-issue-id') || '';
        var titleText = title ? title.textContent.trim() : '需要处理';
        var detailText = detail ? detail.textContent.trim() : '';
        var actionText = action ? action.textContent.trim() : '处理';
        return '<div class="overview-action-item" role="listitem">' +
          '<div class="overview-action-copy"><strong>' + titleText.replace(/</g, '&lt;') + '</strong>' +
          '<span>' + detailText.replace(/</g, '&lt;') + '</span></div>' +
          '<button class="btn btn-sm" type="button" data-overview-issue="' + issueId.replace(/"/g, '') + '">' +
          actionText.replace(/</g, '&lt;') + '</button></div>';
      }).join('');
    }

    function polishModelsPage() {
      var list = $('v1ModelList');
      if (!list) return;
      queryAll(list, '[data-md-action="toggle-detail"]').forEach(function (btn) {
        var nextLabel = btn.getAttribute('aria-expanded') === 'true' ? '收起路由详情' : '路由详情';
        if ((btn.textContent || '') !== nextLabel && ((btn.textContent || '').indexOf('详情') >= 0 || (btn.textContent || '').indexOf('路由') >= 0)) btn.textContent = nextLabel;
      });
      queryAll(list, '.md-card').forEach(function (card) {
        var id = card.getAttribute('data-model-id') || '';
        if (/console/i.test(id) && !card.hidden) card.hidden = true;
      });
      applyModelServiceFilter();
      fillModelServiceFilter();
      compactModelRouteDetails();
    }

    function compactModelRouteDetails() {
      var list = $('v1ModelList');
      if (!list) return;
      queryAll(list, '.md-card.is-expanded').forEach(function (card) {
        var panel = card.querySelector('.md-detail-panel');
        if (!panel || panel.hidden || (panel.dataset && panel.dataset.pgRouteCompact === '1')) return;
        var use = ((panel.querySelector('[data-md-field="use_case"]') || {}).textContent || '').trim();
        var refs = ((panel.querySelector('[data-md-field="ref_images"]') || {}).textContent || '').trim();
        var duration = ((panel.querySelector('[data-md-field="duration"]') || {}).textContent || '').trim();
        var cost = ((panel.querySelector('[data-md-field="cost"]') || {}).textContent || '').trim();
        var tested = ((panel.querySelector('[data-md-field="last_tested"]') || {}).textContent || '').trim();
        var targets = ((panel.querySelector('.md-targets-code') || {}).textContent || '').trim();
        var params = panel.querySelector('.md-params-list');
        var paramHtml = params ? params.innerHTML : '';
        var statusBits = [];
        if (cost) statusBits.push('费用：' + cost);
        if (tested) statusBits.push('测试：' + tested);
        panel.innerHTML =
          '<div class="pg-route-detail">' +
          (targets ? '<div><strong>候选顺序</strong> <code>' + targets.replace(/</g, '&lt;') + '</code></div>' : '') +
          '<div><strong>用途</strong> <span data-md-field="use_case">' + use.replace(/</g, '&lt;') + '</span></div>' +
          (refs ? '<div><strong>必要限制</strong> 参考图 ' + refs.replace(/</g, '&lt;') + (duration ? ' · 时长 ' + duration.replace(/</g, '&lt;') : '') + '</div>' : '') +
          (statusBits.length ? '<div class="pg-route-status">' + statusBits.join(' · ').replace(/</g, '&lt;') + '</div>' : '') +
          (paramHtml ? '<div><strong>参数</strong><div class="md-params-list">' + paramHtml + '</div></div>' : '') +
          '</div>';
        if (panel.dataset) panel.dataset.pgRouteCompact = '1';
        var strip = card.querySelector('.md-summary-strip');
        if (strip) strip.hidden = true;
        queryAll(card, '.md-card-head [data-md-cost-badge], .md-card-head [data-md-health-badge]').forEach(function (badge) {
          badge.hidden = true;
        });
      });
      queryAll(list, '.md-card:not(.is-expanded)').forEach(function (card) {
        var strip = card.querySelector('.md-summary-strip');
        if (strip) strip.hidden = false;
        queryAll(card, '.md-card-head [data-md-cost-badge], .md-card-head [data-md-health-badge]').forEach(function (badge) {
          badge.hidden = false;
        });
      });
    }

    function fillModelServiceFilter() {
      var sel = $('v1ServiceFilter');
      var list = $('v1ModelList');
      if (!sel || !list) return;
      var current = sel.value || 'all';
      var names = [];
      queryAll(list, '.md-gateway-name').forEach(function (el) {
        var name = (el.textContent || '').trim();
        if (name && names.indexOf(name) < 0) names.push(name);
      });
      var html = '<option value="all">全部服务</option>' + names.map(function (name) {
        return '<option value="' + name.replace(/"/g, '') + '">' + name.replace(/</g, '') + '</option>';
      }).join('');
      if (sel.dataset && sel.dataset.pgFilled === html) {
        sel.value = names.indexOf(current) >= 0 || current === 'all' ? current : 'all';
        return;
      }
      if (sel.dataset) sel.dataset.pgFilled = html;
      sel.innerHTML = html;
      sel.value = names.indexOf(current) >= 0 || current === 'all' ? current : 'all';
    }

    function applyModelServiceFilter() {
      var sel = $('v1ServiceFilter');
      var list = $('v1ModelList');
      if (!list) return;
      var want = sel ? (sel.value || 'all') : 'all';
      queryAll(list, '.md-card').forEach(function (card) {
        var gw = ((card.querySelector('.md-gateway-name') || {}).textContent || '').trim();
        var id = card.getAttribute('data-model-id') || '';
        var hide = /console/i.test(id) || (want !== 'all' && gw !== want);
        if (card.hidden !== hide) card.hidden = hide;
      });
    }

    function bindNav() {
      var nav = $('desktopNav');
      if (!nav || (nav.dataset && nav.dataset.pgNavBound)) return;
      if (nav.dataset) nav.dataset.pgNavBound = '1';
      nav.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('.desktop-nav-item') : null;
        if (!btn) return;
        openView(btn.getAttribute('data-view') || 'overview');
      });
      nav.addEventListener('keydown', function (ev) {
        var items = queryAll(nav, '.desktop-nav-item');
        var idx = items.indexOf(doc ? doc.activeElement : null);
        if (idx < 0) return;
        var next = idx;
        if (ev.key === 'ArrowRight' || ev.key === 'ArrowDown') next = (idx + 1) % items.length;
        else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowUp') next = (idx - 1 + items.length) % items.length;
        else if (ev.key === 'Home') next = 0;
        else if (ev.key === 'End') next = items.length - 1;
        else return;
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        if (items[next] && typeof items[next].focus === 'function') items[next].focus();
      });
      var gatewayBtn = $('btnV1Gateway');
      if (gatewayBtn && !(gatewayBtn.dataset && gatewayBtn.dataset.pgGatewayBound)) {
        if (gatewayBtn.dataset) gatewayBtn.dataset.pgGatewayBound = '1';
        gatewayBtn.addEventListener('click', function () {
          pgEntry = 'gateway';
          setViewUi('gateway');
          scheduleTimer(function () { callGlobal('switchV1Tab', 'connect'); }, 0);
        });
      }
      var addJump = $('btnAccountAddJump');
      if (addJump && !(addJump.dataset && addJump.dataset.pgAddJumpBound)) {
        if (addJump.dataset) addJump.dataset.pgAddJumpBound = '1';
        addJump.addEventListener('click', function (ev) {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          toggleAddPanel(getActiveAccountTab(), { focus: true });
        });
      }
      var listEl = $('overviewActionList');
      if (listEl && !(listEl.dataset && listEl.dataset.pgOverviewActionBound)) {
        if (listEl.dataset) listEl.dataset.pgOverviewActionBound = '1';
        listEl.addEventListener('click', function (ev) {
          var btn = ev.target && ev.target.closest ? ev.target.closest('[data-overview-issue]') : null;
          if (!btn) return;
          callGlobal('handleHomeIssueAction', btn.getAttribute('data-overview-issue'));
        });
      }
    }

    function syncChromeInset() {
      if (!doc || !doc.documentElement || !doc.documentElement.style) return;
      if (typeof doc.querySelector !== 'function') return;
      var topbar = doc.querySelector('.topbar');
      if (!topbar || typeof topbar.getBoundingClientRect !== 'function') return;
      var rect = topbar.getBoundingClientRect();
      var bottom = Math.ceil(Number(rect && rect.bottom) || 0);
      if (!(bottom > 0)) return;
      var next = bottom + 'px';
      var style = doc.documentElement.style;
      var current = typeof style.getPropertyValue === 'function' ? style.getPropertyValue('--pg-chrome-top') : '';
      if (current !== next && typeof style.setProperty === 'function') {
        style.setProperty('--pg-chrome-top', next);
      }
    }

    function bindChromeInset() {
      syncChromeInset();
      if (typeof doc.querySelector !== 'function') return;
      var topbar = doc.querySelector('.topbar');
      var ResizeObs = (env && env.ResizeObserver) || (win && win.ResizeObserver) || (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
      if (typeof ResizeObs === 'function' && topbar) {
        var chromeObs = new ResizeObs(function () { syncChromeInset(); });
        chromeObs.observe(topbar);
      }
      if (win && typeof win.addEventListener === 'function') {
        win.addEventListener('resize', syncChromeInset);
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('scroll', syncChromeInset, true);
      }
    }

    function observe() {
      var targets = ['accountSyncModal', 'v1Overlay', 'alertSettingsModal', 'adminAuthModal', 'issuesList', 'tbody', 'statPill', 'connectionBanner', 'v1Tabs', 'v1ModelList', 'accountSyncList', 'grokAccountList', 'museAccountList', 'btnSyncAllAccounts'];
      if (typeof ObserverCtor === 'function') {
        var obs = new ObserverCtor(function () { syncFromDom(); compactAccountCards(); });
        targets.forEach(function (id) {
          var el = $(id);
          if (!el) return;
          obs.observe(el, { attributes: true, childList: true, subtree: true, characterData: true, attributeFilter: ['class', 'hidden'] });
        });
      }
      if (doc && typeof doc.addEventListener === 'function') {
        doc.addEventListener('click', function () { scheduleTimer(syncFromDom, 0); }, true);
      }
    }

    function boot() {
      if (booted) return;
      booted = true;
      bindNav();
      observe();
      bindChromeInset();
      setViewUi('overview');
      refreshOverviewGlance();
      compactAccountCards();
      syncAccountFolds();
    }

    function init() {
      if (!doc) return;
      if (doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
        doc.addEventListener('DOMContentLoaded', boot);
      } else {
        boot();
      }
    }

    return {
      boot: boot,
      init: init,
      openView: openView,
      goOverview: goOverview,
      syncFromDom: syncFromDom,
      setViewUi: setViewUi,
      setAddPanelOpen: setAddPanelOpen,
      toggleAddPanel: toggleAddPanel,
      syncAddDisclosureUi: syncAddDisclosureUi,
      applyModelServiceFilter: applyModelServiceFilter,
      getState: function () {
        return {
          currentView: currentView,
          pgEntry: pgEntry,
          booted: booted,
          addPanelOpen: { google: !!addPanelOpen.google, grok: !!addPanelOpen.grok, muse: !!addPanelOpen.muse }
        };
      }
    };
  }

  var defaultController = createPrismGateNavController({ window: root });
  root.createPrismGateNavController = createPrismGateNavController;
  root.PrismGateNav = defaultController;
  root.PrismGateNavModels = { applyServiceFilter: defaultController.applyModelServiceFilter };
})(typeof window !== 'undefined' ? window : globalThis);
