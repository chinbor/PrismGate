// 桌面插件工作区共享现有控制台的状态、登录与任务操作。
(() => {
  'use strict';
  const host = document.createElement('div');
  document.body.append(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<link rel="stylesheet" href="/plugins.css?v=20261228plugins1">
    <dialog aria-label="插件工作区"><section class="app">
    <aside id="side"></aside><div class="main"><header id="head"></header>
    <div class="scroll" id="view"></div><footer id="foot"></footer></div>
    <div id="layer"></div></section></dialog>`;
  const dialog = root.querySelector('dialog');
  const el = (id) => root.getElementById(id);
  const svg = (d, s = 24, v = 48) =>
    `<svg width="${s}" height="${s}" viewBox="0 0 ${v} ${v}" fill="currentColor">${d}</svg>`;
  const icons = [
    '<path fill="#4285f4" d="M5 37Q18 5 43 9L34 22Q21 20 15 39Z"/><path fill="#12bba1" d="M18 39Q26 22 43 23L33 38Z"/>',
    '<path fill="#ab5ccf" d="M18 11 40 6V32a8 7 0 1 1-5-7V15L22 18V36a8 7 0 1 1-5-7Z"/>',
    '<g fill="none" stroke="#4078e9" stroke-width="4"><rect x="6" y="9" width="36" height="29" rx="7"/><path d="m15 19 6 5-6 5m10 0h8"/></g>',
    '<defs><linearGradient id="gem" x2="1" y2="1"><stop stop-color="#fa7662"/><stop offset=".48" stop-color="#5374f7"/><stop offset="1" stop-color="#14bdaf"/></linearGradient></defs><path fill="url(#gem)" d="M24 2Q27 21 46 24 27 27 24 46 21 27 2 24 21 21 24 2"/>',
    '<rect x="5" y="9" width="38" height="30" rx="8" fill="#17af89"/><path fill="white" d="M20 16 33 24 20 32Z"/>',
    '<circle cx="23" cy="25" r="16" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="78 23" transform="rotate(-17 23 25)"/><path d="M44 3 26 29 16 32Z"/>',
    '<path d="M5 34V14L19 30 28 14V34M35 14V34" stroke="#ee6555" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  ];

  const paths = [
    'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    'm12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5',
    'M21 12a9 9 0 1 1-9-9 M12 7v5l3 2 M16 3h5v5',
    'M4 6h16M4 12h16M4 18h16 M8 4v4 M16 10v4 M10 16v4',
    'M4 20 12 4l8 16-8-4z',
    'M3 12h18 M12 3v18',
    'M10 17a7 7 0 1 1 .1 0 M15 15l6 6',
    'm9 6 6 6-6 6',
    'M3 6h18 M6 12h12 M9 18h6',
    'M5 12h14 M11 6l-6 6 6 6',
    'M4 4h16v16H4z M10 4v16',
    'm5 12 4 4L19 6',
  ];
  const ic = (i, s = 16) =>
    svg(
      '<path d="' +
        paths[i] +
        '" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" stroke-linecap="round"/>',
      s,
      24,
    );

  paths.push(
    'M15 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M16 4a4 4 0 0 1 0 7M18 14q4 1 4 6',
    'M12 3v18M3 12h18M3 3h18v18H3z',
    'M4 20V9M11 20V4M18 20v-7',
    'M14 10a5 5 0 1 1-5-5 5 5 0 0 1 5 5zM13 14l8 8M17 18l3-3',
    'M4 5h16v14H4zM4 10h16M9 10v9',
    'M2 12h5l3-8 4 16 3-8h5',
  );

  const caps = {
    image: '图像',
    video: '视频',
    text: '对话',
    speech: '语音',
    music: '音乐',
    web: 'Web',
    build: 'Build',
  };
  const sources = ['npm', 'git', 'folder'];
  const sourceNames = ['npm 包', 'Git 仓库', '本地文件夹'];
  const nav = [
    '概览',
    '插件',
    '插件市场',
    '账号',
    '模型',
    '任务与作品',
    '用量统计',
    'API 接入',
    '设置',
    '路由预检',
  ];
  const glyphs = [16, 0, 13, 12, 1, 2, 14, 15, 3, 4];
  const esc = (value) =>
    String(value)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  const button = (title, action, cls = 'btn') =>
    `<button type="button" class="${cls}" data-act="${esc(action)}">${title}</button>`;
  const main = (title, action) => button(title, action, 'btn primary');
  const panel = (html) => '<div class="panel">' + html + '</div>';
  const tabs = (list, n, action) =>
    '<div class="tabs">' +
    list.map((x, j) => button(x, action + ':' + j, n === j ? 'active' : '')).join('') +
    '</div>';
  const title = (name, actions = '') =>
    '<div class="heading"><h1 class="fill">' + name + '</h1>' + actions + '</div>';
  const capText = (p) => p.capabilities.map((x) => caps[x]).join('、');
  let products = [],
    installed = [],
    snapshot = [],
    section = 1,
    selected = '',
    query = '',
    issues = false,
    category = '',
    market = 0;
  let busy = false,
    ticket = '',
    requestId = 0,
    source = 0,
    focusBefore;
  const byId = (id) => products.find((x) => x.id === id);
  const state = (p) => snapshot.find((s) => s.id === p.service);
  const custom = (id) => installed.find((x) => x.current.id === id);
  const icon = (p) =>
    svg(icons[['flow', 'flowmusic', 'aistudio', 'gemini', 'vids', 'grok', 'muse'].indexOf(p.id)] || '');
  const cacheKey = (k) => 'prismgate.market.' + k;
  function cached(k) {
    try {
      const entries = JSON.parse(localStorage.getItem(cacheKey(k)));
      return Array.isArray(entries)
        ? entries
            .filter((x) => x && ['git', 'npm'].includes(x.kind) && typeof x.spec === 'string')
            .slice(0, 200)
        : [];
    } catch {
      return [];
    }
  }
  let catalogs = [[], cached(1), cached(2)];
  let notes = ['', '', ''];
  async function api(data) {
    const res = await fetch(
      '/api/plugins',
      data
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
        : {},
    );
    const value = await res.json();
    if (!res.ok || value.error) throw new Error(value.error || '插件请求失败');
    return value;
  }
  function hide() {
    requestId++;
    ticket = '';
    el('layer').replaceChildren();
    el('side').inert = false;
    root.querySelector('.main').inert = false;
    focusBefore?.focus();
  }
  function modal(name, body, actions = '') {
    if (!el('box')) focusBefore = root.activeElement;
    root.querySelector('.main').inert = true;
    el('side').inert = true;
    el('layer').innerHTML =
      `<div class="cover"><div role="dialog" aria-modal="true" aria-label="${esc(name)}" id="box" class="dialog">
      <div class="r split"><h2>${esc(name)}</h2>${button('关闭', 'hide', 'hover')}</div><br>${body}
      <div role="alert" class="alert" id="error"></div><div class="r actions">${actions}</div></div></div>`;
    el('box').querySelector('button').focus();
  }
  function fail(e) {
    if (el('error')) el('error').textContent = e.message;
    else modal('操作未完成', esc(e.message));
  }
  function navTo(k) {
    if (k === 1 || k === 2) {
      section = k;
      selected = '';
      query = '';
      category = '';
      issues = false;
      render();
      return;
    }
    dialog.close();
    if ([6, 7, 9].includes(k)) {
      openV1Gateway();
      switchV1Tab(k === 6 ? 'monitor' : 'connect');
      if (k !== 7) {
        const drawer = document.querySelector('.v1-ops-drawer');
        drawer.open = true;
        drawer.scrollIntoView({ block: 'nearest' });
        if (k === 6) window.opsLoadAnalytics();
        else document.getElementById('opsRouteModel').focus();
      }
    } else PrismGateNav.openView(['overview', '', '', 'accounts', 'models', 'tasks', '', '', 'settings'][k]);
  }
  function search() {
    return `<div class="toolbar r"><label class="search">${ic(6)}<input id="q" value="${esc(query)}" placeholder="搜索插件"></label>
      ${section === 1 ? button(issues ? '显示全部' : '待处理', 'issues') : ''}
      ${
        section === 1 || market === 0
          ? '<select aria-label="能力" id="cap" class="btn"><option value="">全部能力</option>' +
            Object.entries(caps)
              .map(
                ([v, t]) =>
                  '<option ' + (v === category ? 'selected' : '') + ' value="' + v + '">' + t + '</option>',
              )
              .join('') +
            '</select>'
          : ''
      }</div><div id="list"></div>`;
  }
  function health(p) {
    const s = state(p);
    const text = !s
      ? '未知'
      : s.pending
        ? '处理中'
        : !s.running
          ? '未运行'
          : ['warn', 'err'].includes(s.account?.state)
            ? '需处理'
            : '运行中';
    return `<span class="num hide">${Number.isInteger(s?.account?.total) ? s.account.total + ' 个账号' : '—'}</span>
      <span class="status ${text === '需处理' ? 'warn' : text === '运行中' ? '' : 'off'}"><i class="dot"></i>${text}</span>`;
  }
  function productRow(p) {
    return button(
      icon(p) +
        '<b class="name">' +
        p.name +
        '</b><span class="fill desc">' +
        capText(p) +
        '</span>' +
        health(p) +
        ic(7, 14),
      'detail:' + p.id,
      'line',
    );
  }
  function list() {
    if (!el('list')) return;
    const match = (s) => s.toLowerCase().includes(query.trim().toLowerCase());
    let out = '';
    if (section === 2 && market) {
      const rows = catalogs[market];
      out = rows
        .map((x, i) =>
          match(x.spec)
            ? button(
                '<span class="tag">' +
                  esc(x.kind) +
                  '</span><span class="fill">' +
                  esc(x.spec) +
                  '</span>预览' +
                  ic(7, 14),
                'review:' + i,
                'line',
              )
            : '',
        )
        .join('');
      if (!rows.length)
        out = '<div class="blank">' + (notes[market] || '尚无缓存。点击同步获取公开目录。') + '</div>';
    } else {
      for (const family of ['Google', 'Grok', 'Muse']) {
        const items = products.filter(
          (p) =>
            p.family === family &&
            match([p.name, p.id, p.family, capText(p)].join(' ')) &&
            (!category || p.capabilities.includes(category)) &&
            (!issues || !state(p)?.running || ['err', 'warn'].includes(state(p)?.account?.state)),
        );
        if (items.length)
          out +=
            '<div class="group">' + family + '　' + items.length + '</div>' + items.map(productRow).join('');
      }
      if (section === 2 && match('Flow 视频 示例') && (!category || category === 'video')) {
        out =
          '<div class="group">离线示例</div>' +
          button(
            icon(byId('flow')) +
              '<span class="fill">Flow 视频</span><span class="muted">仅显示视频模型</span>预览' +
              ic(7, 14),
            'example',
            'line',
          ) +
          out;
      }
      if (section === 1) {
        const ext = installed.filter(
          ({ current: c }) =>
            match(c.name + c.packageName + c.id) && (!category || c.capabilities.includes(category)),
        );
        if (ext.length && !issues)
          out +=
            '<div class="group">已安装扩展</div>' +
            ext
              .map(({ current: c, enabled }) =>
                button(
                  icon(byId(c.adapter)) +
                    '<span class="fill">' +
                    esc(c.name) +
                    ' · ' +
                    esc(c.version) +
                    '</span><span class="muted">' +
                    (enabled ? '已启用' : '已停用') +
                    '</span>' +
                    ic(7, 14),
                  'detail:' + c.id,
                  'line',
                ),
              )
              .join('');
      }
    }
    el('list').innerHTML = out || '<div class="blank">没有匹配的插件</div>';
  }
  function detail() {
    const ext = custom(selected),
      c = ext?.current,
      p = byId(c?.adapter || selected),
      s = state(p);
    const actions = !ext || ext.enabled ? button('管理账号', 'accounts') + main('查看模型', 'models') : '';
    return (
      title(button('← 返回', 'back', 'hover') + '　' + esc(c?.name || p.name)) +
      `<div class="pad">
      ${panel('<div class="r">' + icon(p) + '<b>' + p.name + '</b><span class="fill">' + capText(c || p) + '</span>' + health(p) + '</div><p class="muted">' + (ext ? '使用内置网关的账号和服务。扩展只筛选模型视图，不改变全局路由。' : '内置产品适配器 · ' + p.family + ' 账号体系') + '</p><div class="r wrap">' + actions + (!ext && s && !s.pending ? button(s.running ? '停止服务' : '启动服务', s.running ? 'stop' : 'start') : '') + '</div>')}
      ${ext ? panel('<b>' + esc(c.packageName) + ' · ' + esc(c.version) + '</b><p>' + esc(c.source) + '</p><code>SHA-256　' + esc(c.sha256) + '</code><div class="r wrap">' + button(ext.enabled ? '停用' : '启用', 'toggle') + button(c.kind === 'folder' ? '重新加载' : '检查更新', 'update') + (ext.previous ? button('回滚至 ' + esc(ext.previous.version), 'rollback') : '') + button('卸载', 'remove', 'btn alert') + '</div>') : panel('<b>多账号登录</b><p class="muted">使用现有账号托管流程。添加账号不会替换其他登录态。</p>' + button('添加账号', 'login'))}
      </div>`
    );
  }
  function render() {
    el('side').innerHTML =
      '<div class="brand"><img width="30" height="30" src="/logo.png?v=g1" alt=""><span class="hide">PrismGate</span></div>' +
      nav
        .map(
          (t, i) =>
            (i === 0
              ? '<div class="caption">工作区</div>'
              : i === 6
                ? '<div class="fill"></div><div class="caption">管理</div>'
                : '') +
            `<button title="${t}" aria-label="${t}" data-act="nav:${i}" class="menu ${section === i ? 'active' : ''}">${ic(glyphs[i])}<span class="hide">${t}</span>${i === 1 ? '<span class="count">' + (products.length + installed.length) + '</span>' : ''}</button>`,
        )
        .join('') +
      '<div class="local r">' +
      ic(17) +
      '<span class="hide">本机网关</span></div>';
    el('head').innerHTML =
      ic(glyphs[section]) +
      nav[section] +
      '<span class="fill"></span>' +
      button('返回控制台', 'nav:0', 'hover');
    el('view').innerHTML = selected
      ? detail()
      : title(
          section === 1 ? '产品插件' : '插件市场',
          (section === 1 ? button('浏览市场', 'nav:2') : '') + main('＋ 安装插件', 'install'),
        ) +
        (section === 2
          ? tabs(['内置产品', '社区清单', 'GitHub 发现'], market, 'market') +
            (market
              ? '<div class="pad"><div class="r split"><span class="muted">' +
                (market === 1 ? '社区提交 · 固定版本' : 'Topic: prismgate-plugin · 未审核') +
                '</span>' +
                button('同步', 'sync') +
                '</div><div class="quiet">' +
                notes[market] +
                '</div></div>'
              : '')
          : '') +
        search();
    el('foot').innerHTML =
      '<span class="fill">' +
      products.length +
      ' 个内置适配器 · ' +
      installed.length +
      ' 个扩展</span>声明协议 v1';
    list();
  }
  async function refresh() {
    ({ products, installed } = await api());
    if (selected && !byId(selected) && !custom(selected)) selected = '';
    render();
  }
  function form(n, spec = '') {
    source = n;
    modal(
      '安装插件',
      tabs(sourceNames, n, 'source') +
        (n === 2
          ? '<label>选择包含 package.json 和 prism-plugin.json 的插件文件夹<input type="file" id="folder" webkitdirectory multiple></label>'
          : `<label>${n ? '公开 GitHub HTTPS 地址，可带 #分支、标签或提交' : 'npm 包名，可带 @版本'}<input class="field" id="spec" autocomplete="off" value="${esc(spec)}" placeholder="${n ? 'https://github.com/owner/repo#main' : '@scope/plugin-name@1.0.0'}"></label>`) +
        '<div class="notice">只读取声明，不执行包内代码。请勿输入凭据。' +
        (n === 2 ? '仅选择插件目录，两个根文件将提交给本机服务。' : '预览会访问所选公共来源。') +
        '</div>',
      main('预览安装', 'preview'),
    );
  }
  async function preview(input) {
    const id = ++requestId;
    modal('读取插件声明', '正在核对包名、版本和协议…');
    const data = await api({ action: 'preview', ...input });
    if (requestId !== id) return;
    ticket = data.token;
    const c = data.candidate,
      old = data.current;
    modal(
      '确认安装',
      panel(
        '<b>' +
          esc(c.name) +
          '</b> · ' +
          esc(c.packageName) +
          '<p>' +
          esc(c.id) +
          '　' +
          (old ? esc(old.version) + ' → ' : '') +
          esc(c.version) +
          '</p>' +
          byId(c.adapter).name +
          ' · ' +
          capText(c),
      ) +
        '<p>' +
        esc(c.source) +
        '</p><code>' +
        (c.commit ? 'Git ' + esc(c.commit) : esc(c.integrity || '')) +
        '<br>SHA-256 ' +
        esc(c.sha256) +
        '</code>' +
        '<div class="notice">' +
        (old ? '将替换同 ID 的扩展，保留上一个版本。' : '') +
        '仅注册现有产品的能力视图。来源与作者身份请自行核对。</div>',
      button('取消', 'hide') + main('确认安装', 'confirm'),
    );
  }
  async function localPreview() {
    const files = [...el('folder').files];
    async function read(name) {
      const f = files.find((f) => f.webkitRelativePath.split('/').length === 2 && f.name === name);
      if (!f || f.size > 262144) throw new Error('缺少根目录 ' + name + ' 或超过 256 KiB');
      return f.text();
    }
    await preview({
      kind: 'folder',
      package: await read('package.json'),
      manifest: await read('prism-plugin.json'),
    });
  }
  async function act(action, arg) {
    const n = Number(arg),
      ext = custom(selected),
      c = ext?.current,
      p = byId(c?.adapter || selected);
    switch (action) {
      case 'nav':
        return navTo(n);
      case 'detail':
        selected = arg;
        return render();
      case 'back':
        selected = '';
        return render();
      case 'issues':
        issues = !issues;
        return render();
      case 'market':
        market = n;
        query = '';
        category = '';
        return render();
      case 'install':
        return form(0);
      case 'source':
        return form(n);
      case 'example':
        return preview({ kind: 'example' });
      case 'update':
        return c.kind === 'example' ? preview({ kind: 'example' }) : form(sources.indexOf(c.kind), c.source);
      case 'hide':
        return hide();
      case 'preview':
        return source === 2
          ? localPreview()
          : preview({ kind: sources[source], spec: el('spec').value.trim() });
      case 'review':
        return preview(catalogs[market][n]);
      case 'sync': {
        const k = market;
        notes[k] = '正在同步…';
        render();
        let entries;
        try {
          ({ entries } = await api({ action: 'discover', kind: k === 1 ? 'community' : 'topic' }));
        } catch (error) {
          notes[k] = '同步失败，已保留本地缓存';
          render();
          throw error;
        }
        localStorage.setItem(cacheKey(k), JSON.stringify(entries));
        catalogs[k] = entries;
        notes[k] = '同步完成 · ' + entries.length + ' 项';
        return render();
      }
      case 'confirm':
        await api({ action: 'install', token: ticket });
        hide();
        section = 1;
        selected = '';
        query = '';
        issues = false;
        category = '';
        return refresh();
      case 'remove':
        return modal(
          '卸载扩展',
          '删除扩展及其回滚版本，保留网关、账号和任务。',
          main('确认卸载', 'uninstall'),
        );
      case 'rollback':
      case 'toggle':
      case 'uninstall':
        await api({ action, id: selected });
        hide();
        return refresh();
      case 'login':
      case 'accounts':
        dialog.close();
        return openAccountSyncModal({ focusServiceId: p.service, openAdd: action === 'login' });
      case 'models':
        dialog.close();
        return openTestModal(p.service, p.name, c?.capabilities);
      case 'stop':
        return modal(
          '停止 ' + p.name,
          '可能中断执行中的任务，请确认没有进行中的请求。',
          main('确认停止', 'stopNow'),
        );
      case 'stopNow':
      case 'start':
        hide();
        await ctrlService(p.service, action === 'start' ? 'start' : 'stop');
        return render();
    }
  }
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const [action, arg] = b.dataset.act.split(':');
    if (action === 'hide') return hide();
    if (busy) return;
    busy = true;
    try {
      await act(action, arg);
    } catch (error) {
      fail(error);
    } finally {
      busy = false;
    }
  });
  root.addEventListener('input', (e) => {
    if (e.target.id === 'q') {
      query = e.target.value;
      list();
    }
    if (e.target.id === 'cap') {
      category = e.target.value;
      list();
    }
  });
  dialog.oncancel = (e) => {
    if (el('box')) {
      e.preventDefault();
      hide();
    }
  };
  dialog.onclose = hide;
  async function open() {
    if (!dialog.open) dialog.showModal();
    try {
      await refresh();
    } catch (e) {
      fail(e);
    }
  }
  window.PrismGatePlugins = {
    open,
    status(data) {
      snapshot = data.services || [];
      if (!dialog.open || !products.length || el('box')) return;
      if (selected) {
        const product = byId(custom(selected)?.current.adapter || selected);
        const node = el('view').querySelector('.status');
        if (node && product && node.previousElementSibling?.classList.contains('num')) {
          node.previousElementSibling.remove();
          node.outerHTML = health(product);
        }
      } else if ((section === 1 || !market) && !el('list')?.contains(root.activeElement)) list();
    },
  };
  const launch = document.getElementById('pluginLaunch');
  launch.hidden = false;
  launch.onclick = open;
  if (location.hash === '#plugins') open();
})();
