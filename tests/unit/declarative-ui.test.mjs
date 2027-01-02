import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

const desktop = resolve(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: join(desktop, 'src'),
    contents: `
      export { OverviewPage, accountHasQuotaData, entryHasPendingQuota, entryHasQuotaData } from './pages/OverviewPage.tsx';
      export { AccountBenefits, PluginAccountsTab } from './pages/PluginAccountsTab.tsx';
      export { PluginModelsTab } from './pages/PluginModelsTab.tsx';
      export { PluginAboutView } from './pages/PluginAboutView.tsx';
      export { NonProviderPluginDetail } from './pages/NonProviderPluginDetail.tsx';
      export { DeclarativePanelView, normalizePanelFormValues } from './pages/DeclarativePanelView.tsx';
      export { PermissionValueTags, DeclaredPermissionList, normalizePermissionValues, isUndeclaredCodePlugin } from './pages/PermissionTags.tsx';
      export { PluginConfigPanel, buildPluginConfigPayload } from './pages/PluginConfigPanel.tsx';
      export { PluginsPage } from './pages/PluginsPage.tsx';
      export { RoutesPage } from './pages/RoutesPage.tsx';
      export { AccountModals } from './modals/AccountModals.tsx';
      export { ConfirmInstallModal } from './modals/InstallPluginModal.tsx';
      export { McpPage } from '../../plugins/core-mcp/McpPage.tsx';
    `,
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external', jsx: 'automatic',
});
const mod = { exports: {} };
new Function('require', 'module', bundle.outputFiles[0].text)(require, mod);
const render = (name, props) => renderToStaticMarkup(createElement(mod.exports[name], props));

test('概览按总量加权计算百分比，合计同名指标且不重复计算首号', () => {
  const row = (value, remaining, total = 100) => ({
    metrics: [{ key: 'units', label: '计算单元', value, unit: 'CU' }],
    quotas: [{ label: '周配额', remaining, total, unit: '%' }, { label: '次数', remaining: 60, total: 100, unit: '次' }],
  });
  const overview = accounts => render('OverviewPage', { jobs: [], expandedQuotas: {}, endpointUrl: 'local',
    accountQuotas: [{ pluginId: 'demo', pluginName: '演示', ...accounts[0], accounts }] });
  const html = overview([row(11, 72.25), row(23, 42.75)]);
  assert.match(html, />57\.5%</);
  assert.doesNotMatch(html, />115%<|>11 CU</);
  assert.match(html, />34 CU</);
  assert.match(html, />120\/200</);
  assert.match(overview([row(11, 50), row(23, 10, 20)]), />50%</);
  assert.match(overview([row(11, 72.25)]), />72\.25%</);
  const legacy = [60, 55].map(remaining => ({ quotas: [{ label: '剩余百分比', remaining, total: 100 }] }));
  assert.match(overview(legacy), />57\.5%</);
  assert.match(html, /正在加载最近任务|暂无近期任务记录/);
  const hiddenTasks = render('OverviewPage', {
    jobs: [], expandedQuotas: {}, endpointUrl: 'local', showRecentTasks: false, accountQuotas: [],
  });
  assert.doesNotMatch(hiddenTasks, /正在加载最近任务|暂无近期任务记录/);
});

test('概览待同步按账号计数，并在对应账号旁给出同步按钮', () => {
  const renderOverview = (accountQuotas, extra = {}) => render('OverviewPage', {
    jobs: [], expandedQuotas: {}, endpointUrl: 'local', productsCount: 1, installedCount: 0,
    accountQuotas, onSyncQuotaAccount() {}, ...extra,
  });
  const pending = { accountId: 'p1', label: '待同步号', profileId: 'prof-1', mode: 'web', hasQuotaData: false };
  const ready = { accountId: 'r1', label: '已同步号', credits: 12, hasQuotaData: true };
  const zeroCredits = { accountId: 'z1', label: '零余额', credits: 0, hasQuotaData: true };
  const metricsOnly = { accountId: 'm1', label: '指标号', metrics: [{ key: 'cu', label: '算力', value: 3 }], hasQuotaData: true };

  const pendingHtml = renderOverview([{
    pluginId: 'flow', pluginName: 'Flow', hasQuotaData: false, accounts: [pending],
  }]);
  assert.match(pendingHtml, /待同步 1/);
  assert.match(pendingHtml, /已同步 0/);
  assert.match(pendingHtml, /全部 1/);
  assert.match(pendingHtml, /待同步号/);
  assert.match(pendingHtml, />同步</);
  assert.match(pendingHtml, /aria-label="同步 待同步号"/);
  assert.match(pendingHtml, /点击对应账号旁的同步可刷新/);
  assert.equal((pendingHtml.match(/>同步</g) || []).length, 1);
  const unsupported = renderOverview([{
    pluginId: 'demo', accounts: [{ ...pending, label: '密钥账号', mode: 'api-key', quotaSyncSupported: false }],
  }]);
  assert.match(unsupported, /不支持额度查询/);
  assert.doesNotMatch(unsupported, /待同步 \d|aria-label="同步 密钥账号"/);

  const readyHtml = renderOverview([{
    pluginId: 'gemini', pluginName: 'Gemini', hasQuotaData: true, accounts: [ready],
  }]);
  assert.match(readyHtml, /已同步 1/);
  assert.doesNotMatch(readyHtml, /待同步 \d/);
  assert.doesNotMatch(readyHtml, />同步</);
  assert.doesNotMatch(readyHtml, /aria-label="同步 /);

  const mixedHtml = renderOverview([{
    pluginId: 'grok', pluginName: 'Grok', hasQuotaData: true, credits: 12, accounts: [ready, pending],
  }]);
  assert.match(mixedHtml, /全部 2/);
  assert.match(mixedHtml, /已同步 1/);
  assert.match(mixedHtml, /待同步 1/);
  assert.match(mixedHtml, /待同步号/);
  assert.equal((mixedHtml.match(/>同步</g) || []).length, 1);
  assert.match(mixedHtml, /aria-label="同步 待同步号"/);
  assert.doesNotMatch(mixedHtml, /aria-label="同步 已同步号"/);

  const twoPendingHtml = renderOverview([{
    pluginId: 'muse', pluginName: 'Muse', hasQuotaData: false, accounts: [
      pending,
      { accountId: 'p2', label: '另一待同步号', hasQuotaData: false },
    ],
  }]);
  assert.match(twoPendingHtml, /待同步 2/);
  assert.equal((twoPendingHtml.match(/>同步</g) || []).length, 2);
  assert.match(twoPendingHtml, /aria-label="同步 另一待同步号"/);

  const zeroHtml = renderOverview([{
    pluginId: 'zero', pluginName: 'Zero', hasQuotaData: true, accounts: [zeroCredits],
  }]);
  assert.doesNotMatch(zeroHtml, />同步</);
  assert.match(zeroHtml, /已同步 1/);

  const metricsHtml = renderOverview([{
    pluginId: 'metrics', pluginName: 'Metrics', hasQuotaData: true, accounts: [metricsOnly],
  }]);
  assert.doesNotMatch(metricsHtml, />同步</);

  const inferredPending = renderOverview([{
    pluginId: 'legacy', pluginName: 'Legacy', accounts: [{ accountId: 'l1', label: '旧账号' }],
  }]);
  assert.match(inferredPending, />同步</);
  assert.equal(mod.exports.accountHasQuotaData({ credits: 0 }), true);
  assert.equal(mod.exports.accountHasQuotaData({}), false);
  assert.equal(mod.exports.entryHasPendingQuota({ pluginId: 'g', pluginName: 'G', accounts: [ready, pending] }), true);
  assert.equal(mod.exports.entryHasQuotaData({ pluginId: 'g', pluginName: 'G', hasQuotaData: true, accounts: [ready, pending] }), true);

  const noHandlerHtml = render('OverviewPage', {
    jobs: [], expandedQuotas: {}, endpointUrl: 'local',
    accountQuotas: [{ pluginId: 'flow', pluginName: 'Flow', accounts: [pending] }],
  });
  assert.match(noHandlerHtml, />同步</);
});

test('非网页登录账号也展示插件返回的余额', () => {
  for (const mode of ['api-key', 'device-oauth']) {
    const html = render('PluginAccountsTab', {
      target: { id: 'demo', accountDriver: mode }, profiles: [], loaded: true, canWebLogin: false, tr: x => x,
      rows: [{ id: 'a', label: '演示账号', mode, enabled: true, status: 'ok', accountInfo: { credits: 37 } }],
    });
    assert.match(html, /剩余 37 额度/);
  }
});

test('额度、单位和百分比仅读声明，账号级声明优先于清单', () => {
  const info = { credits: 0, quotas: [
    { label: '百分比', remaining: 2, total: 5 },
    { label: '用量', remaining: 30, total: 100, unit: '%' },
  ] };
  const plugin = { id: 'autodl' };
  const html = render('AccountBenefits', { info, plugin });
  assert.match(html, /剩余 0 额度/);
  assert.match(html, /百分比 剩余 2\/5/);
  assert.match(html, /用量 剩余 30%/);
  plugin.creditsDisplay = { label: '点数', unit: '点' };
  assert.match(render('AccountBenefits', { info, plugin }), /剩余 0 点 点数/);
  assert.match(render('AccountBenefits', {
    info: { ...info, creditsLabel: '余额', creditsCurrency: 'USD' }, plugin,
  }), /剩余 \$0 余额/);
});

test('模型按类别、档位与离线声明渲染，旧字段不改变试运行权限', () => {
  const props = {
    viewState: {}, target: {}, ext: {}, query: '', match: () => true, tr: (x) => x, renderLogo: () => null,
    pack: { capabilities: ['web', 'speech'], tiers: [{ id: 'custom', label: '专业档', tone: 'warn' }] },
  };
  const model = {
    id: 'other/model', category: 'audio', offline: true, requiredTier: 'custom',
    computePlan: { cliBinaryFound: true }, notebookUrl: 'https://example.invalid/old',
  };
  const html = render('PluginModelsTab', { ...props, rows: [model, { id: 'web/hidden', category: 'text' }] });
  assert.match(html, /other\/model/);
  assert.match(html, /专业档/);
  assert.doesNotMatch(html, /web\/hidden|试运行|Notebook|查看说明/);
  const guided = render('PluginModelsTab', { ...props, rows: [{
    ...model, canTestWhenOffline: true, offlineGuide: { label: '需配置', detail: '打开设置' },
    guideUrl: 'https://example.invalid/guide',
  }] });
  for (const label of ['试运行', '需配置', '打开设置', '查看说明']) assert.ok(guided.includes(label), label);
});

test('登录提示按 accountPrompt 声明，说明页只按 kind 过滤授权引导', () => {
  const target = { id: 'demo', name: 'Demo', family: 'Google' };
  const props = { target, modal: '添加账号', spec: '' };
  assert.match(render('AccountModals', props), /账号标识/);
  target.accountPrompt = { identifierLabel: '会员编号', syncLabel: '同步至 {name}' };
  assert.match(render('AccountModals', props), /会员编号/);
  const pending = render('PluginAccountsTab', {
    target, rows: [], canWebLogin: true, profiles: [{ id: 'pending', windowOpen: true }],
  });
  assert.match(pending, /同步至 Demo/);
  const html = render('PluginAboutView', {
    target, pack: target, tr: (x) => x, rows: [], onAction: {},
    serviceState: { guides: [
      { id: 'login', title: '登录流程介绍' },
      { id: 'next', kind: 'auth', title: '前往下一步' },
    ] },
  });
  assert.match(html, /自定义账号驱动/);
  assert.match(html, /登录流程介绍/);
  assert.doesNotMatch(html, /前往下一步/);
});

test('插件说明页与 PermissionValueTags：拆分为可截断标签、防御非数组输入并去重', () => {
  const hosts = [
    'aistudio.google.com',
    '*.googleapis.com',
    'accounts.google.com',
    'one.google.com',
    'alkalimakersuite-pa.clients6.google.com',
    'waa-pa.clients6.google.com',
    'www.google.com',
  ];
  const html = render('PluginAboutView', {
    target: { id: 'aistudio', name: 'AI Studio' },
    pack: { id: 'aistudio', name: 'AI Studio', permissions: { network: hosts, browser: true, filesystem: 'plugin-data' } },
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.match(html, /声明权限/);
  assert.match(html, />外网</);
  assert.match(html, />浏览器</);
  assert.match(html, />需要</);
  assert.match(html, />文件</);
  assert.match(html, /插件数据目录/);
  assert.match(html, /grid-cols-\[72px_minmax\(0,1fr\)\]/);
  for (const host of hosts) assert.match(html, new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(html, /外网：aistudio\.google\.com, \*\.googleapis\.com/);
  assert.doesNotMatch(html, /浏览器：需要/);
  assert.doesNotMatch(html, /文件：插件数据目录/);

  // 防御非数组输入与重复值
  for (const invalid of [null, undefined, 'api.example.com', 123, { host: 'a' }]) {
    assert.equal(render('PermissionValueTags', { values: invalid }), '');
  }
  assert.deepEqual(
    mod.exports.normalizePermissionValues(['dup.example.com', 'dup.example.com', '', '  ', null, 'b.example.com']),
    ['dup.example.com', 'b.example.com'],
  );
  const dedupedHtml = render('PermissionValueTags', {
    values: ['dup.example.com', 'dup.example.com', 'very-long-subdomain-host.example.invalid'],
  });
  assert.equal((dedupedHtml.match(/dup\.example\.com/g) || []).length, 2); // title + text，只渲染 1 个标签
  assert.match(dedupedHtml, /min-w-0 shrink overflow-hidden/);
  assert.match(dedupedHtml, /min-w-0 max-w-full truncate/);

  // wrap 模式用于安装弹窗完整显示权限值
  const wrapHtml = render('PermissionValueTags', {
    values: ['ultra-long-host-for-install-verification.example.invalid'],
    wrap: true,
  });
  assert.match(wrapHtml, /whitespace-normal/);
  assert.match(wrapHtml, /break-all/);
  assert.doesNotMatch(wrapHtml, /\btruncate\b/);
});

test('声明式面板展示轻量来源标识且不再重复渲染工作区分组与插件 ID 面包屑', () => {
  const html = render('DeclarativePanelView', {
    panel: {
      id: 'quota-radar.main',
      pluginId: 'quota-radar',
      name: '配额雷达',
      label: '配额雷达',
      group: 'workspace',
      schema: {
        subtitle: '工作台实时统计，数据仅保存在本插件私有存储。',
        blocks: [{ type: 'notice', text: '还没有巡检记录。' }],
      },
    },
    dynamic: true,
    onRefresh() {},
  });
  assert.match(html, /由 配额雷达 提供/);
  assert.match(html, /工作台实时统计，数据仅保存在本插件私有存储。/);
  assert.match(html, />刷新</);
  assert.doesNotMatch(html, /quota-radar/);
  assert.doesNotMatch(html, />工作区</);

  // 即使无副标题与刷新按钮，带表单的第三方面板仍保留来源标识防仿冒
  const formOnlyHtml = render('DeclarativePanelView', {
    panel: {
      id: 'third-party-form',
      pluginId: 'third-party-form',
      name: '第三方表单插件',
      label: '设置',
      schema: {
        blocks: [{ type: 'form', fields: [{ name: 'limit', label: '上限', type: 'number', defaultValue: 5 }] }],
      },
    },
  });
  assert.match(formOnlyHtml, /由 第三方表单插件 提供/);
});

test('代码插件未声明 permissions 时在安装弹窗与详情页展示警示且不显示绿色安全通过标识', () => {
  const undeclaredItem = {
    id: 'raw-code',
    name: '未声明权限插件',
    packageName: 'prismgate-raw-code',
    version: '1.0.0',
    kind: 'git',
    source: 'https://github.com/example/raw-code',
    codePlugin: true,
    fileList: ['index.mjs', 'prism-plugin.json'],
    securityReport: { level: 'pass', findings: [] },
    capabilities: ['text'],
  };
  assert.equal(mod.exports.isUndeclaredCodePlugin(undeclaredItem), true);

  const modalHtml = render('ConfirmInstallModal', {
    info: { ticket: 't-1', item: undeclaredItem },
    loading: false,
    tr: (x) => x,
    logo: () => null,
    copyText() {},
    close() {},
    mutate() {},
    preview() {},
  });
  assert.match(modalHtml, /未声明权限，将以完整本机权限运行/);
  assert.doesNotMatch(modalHtml, /安全扫描通过/);

  // 声明权限时安装弹窗完整展示权限值并正常显示安全扫描通过
  const declaredItem = {
    ...undeclaredItem,
    permissions: {
      network: ['very-long-api-endpoint.example.invalid'],
      browser: false,
      filesystem: 'plugin-data',
    },
  };
  assert.equal(mod.exports.isUndeclaredCodePlugin(declaredItem), false);
  const declaredModalHtml = render('ConfirmInstallModal', {
    info: { ticket: 't-2', item: declaredItem },
    loading: false,
    tr: (x) => x,
    logo: () => null,
    copyText() {},
    close() {},
    mutate() {},
    preview() {},
  });
  assert.match(declaredModalHtml, /安全扫描通过/);
  assert.match(declaredModalHtml, /very-long-api-endpoint\.example\.invalid/);
  assert.match(declaredModalHtml, /break-all/);
  assert.match(declaredModalHtml, /复制完整清单/);
  assert.doesNotMatch(declaredModalHtml, /未声明权限，将以完整本机权限运行/);

  // Provider 详情页
  const aboutHtml = render('PluginAboutView', {
    target: undeclaredItem,
    pack: undeclaredItem,
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.match(aboutHtml, /未声明权限，将以完整本机权限运行/);

  // NonProvider 详情页
  const nonProviderHtml = render('NonProviderPluginDetail', {
    tab: 0,
    setTab() {},
    ext: { enabled: true, current: { ...undeclaredItem, pluginKind: 'middleware' } },
    pack: { ...undeclaredItem, pluginKind: 'middleware', middleware: { hooks: ['pre-route'] } },
    logo: null,
    loading: false,
    registeredPanels: [],
    activeThemeId: '',
    onToggle() {},
    onOpenVersions() {},
    onRollback() {},
    onUninstall() {},
    onApplyTheme() {},
    onOpenPanel() {},
    onLoadConfig: async () => null,
    onSaveConfig: async () => null,
    onCatalogRefresh: async () => null,
    onToast() {},
    onCopy() {},
    onOpenUrl() {},
  });
  assert.doesNotMatch(nonProviderHtml, /未声明权限，将以完整本机权限运行/);
  assert.match(nonProviderHtml, /未声明额外权限/);
});

test('PluginConfigPanel 支持 select/color/清空 number，DeclarativePanelView 表单 number 提交数字', () => {
  const schema = [
    {
      key: 'mode',
      label: '运行模式',
      type: 'select',
      default: 'fast',
      options: [{ value: 'fast', label: '极速' }, { value: 'quality', label: '高质量' }],
    },
    { key: 'accent', label: '主题色', type: 'color', default: '#f05110' },
    { key: 'retries', label: '重试次数', type: 'number', default: 3, min: 0, max: 10 },
    { key: 'optionalLimit', label: '可选上限', type: 'number', min: 1, max: 100 },
  ];
  const html = render('PluginConfigPanel', {
    pluginId: 'demo',
    initialSchema: schema,
    onLoadConfig: async () => ({ configSchema: schema, defaults: { mode: 'fast', accent: '#f05110', retries: 3 }, config: {} }),
    onSaveConfig: async () => ({}),
  });
  assert.match(html, /type="color"/);
  assert.match(html, /运行模式/);
  assert.match(html, /极速/);

  // 正常提交 + 清空 number（有 default 回落默认，无 default 省略）
  const payload = mod.exports.buildPluginConfigPayload(schema, {
    mode: 'quality',
    accent: '#22aa88',
    retries: '',
    optionalLimit: '',
  });
  assert.deepEqual(payload, {
    mode: 'quality',
    accent: '#22aa88',
    retries: 3,
  });
  assert.equal('optionalLimit' in payload, false);

  assert.throws(
    () => mod.exports.buildPluginConfigPayload(schema, { mode: 'fast', retries: 99 }),
    /不能大于 10/,
  );

  // DeclarativePanelView 表单 number 字段转为数字
  const formFields = [
    { name: 'title', type: 'text' },
    { name: 'count', type: 'number' },
    { name: 'emptyNum', type: 'number' },
    { name: 'enabled', type: 'checkbox' },
  ];
  const submitted = mod.exports.normalizePanelFormValues(formFields, {
    title: '任务',
    count: '42',
    emptyNum: '',
    enabled: 1,
  });
  assert.deepEqual(submitted, { title: '任务', count: 42, enabled: true });
  assert.equal(typeof submitted.count, 'number');
  assert.equal('emptyNum' in submitted, false);
});

test('PluginsPage 展示 missingDependencies 非阻断提示，RoutesPage 含 auto/transcribe-best', () => {
  const pluginsHtml = render('PluginsPage', {
    viewState: { discoverCap: '', setDiscoverCap() {}, discoverSort: 'default', setDiscoverSort() {} },
    tab: 0,
    onTabChange() {},
    query: '',
    onQueryChange() {},
    filterAttention: false,
    onToggleFilterAttention() {},
    capFilter: '',
    onCapFilterChange() {},
    products: [{ id: 'demo', name: '演示插件', capabilities: ['text'] }],
    installed: [],
    topic: [],
    services: [],
    online: true,
    loading: false,
    busyKey: '',
    missingDependencies: ['插件「demo」缺少依赖「base-helper」，请安装或启用对应插件'],
    tr: (x) => x,
    renderLogo: () => null,
    onOpenPlugin() {},
    onPowerAll() {},
    onPreview() {},
    onDiscover() {},
  });
  assert.match(pluginsHtml, /插件依赖提示/);
  assert.match(pluginsHtml, /缺少依赖「base-helper」/);
  assert.match(pluginsHtml, /演示插件/);

  const routesHtml = render('RoutesPage', {
    viewState: {
      group: '', setGroup() {}, strategy: 'priority', setStrategy() {},
      targets: [], setTargets() {}, sessionId: '', setSessionId() {},
    },
    groups: [],
    options: [],
    model: '',
    onModelChange() {},
    loading: false,
    busyKey: '',
    tr: (x) => x,
    work() {},
    confirm() {},
    reload: async () => null,
    showToast() {},
  });
  assert.match(routesHtml, /auto\/transcribe-best/);
});

test('McpPage 使用真实端口与 PRISMGATE_* 环境变量，端口未就绪时禁用复制配置', () => {
  const readyHtml = render('McpPage', {
    clientTab: 'claude',
    setClientTab() {},
    apiPort: 19001,
    mcpInfo: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:19001',
      entryPath: '/app/mcp.mjs',
      nodePath: 'node',
      config: { exposeImage: true, exposeVideo: false, exposeAudio: true },
      tools: [
        { name: 'generate_image', description: '生图' },
        { name: 'generate_video', description: '生视频' },
      ],
    },
    loading: false,
    onRefresh() {},
    onCopy() {},
  });
  assert.match(readyHtml, /http:\/\/127\.0\.0\.1:19001/);
  assert.match(readyHtml, /PRISMGATE_API_BASE/);
  assert.match(readyHtml, /PRISMGATE_API_KEY_FILE/);
  assert.doesNotMatch(readyHtml, /8787|GM_BASE_URL|GM_API_KEY_FILE/);
  assert.match(readyHtml, /1 \/ 2 工具可用/);

  const notReadyHtml = render('McpPage', {
    clientTab: 'claude',
    setClientTab() {},
    apiPort: 0,
    mcpInfo: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:18998',
      entryPath: '/app/mcp.mjs',
      nodePath: 'node',
      tools: [],
    },
    loading: false,
    onRefresh() {},
    onCopy() {},
  });
  assert.match(notReadyHtml, /端口未就绪/);
  assert.doesNotMatch(notReadyHtml, /18998/);
  assert.match(notReadyHtml, /disabled=""[^>]*>复制配置 JSON/);
});

test('McpPage 传入 skill 数据时默认展示 Magpie 风格托管库与 Agent 符号链接矩阵，端口未就绪时禁用链接', () => {
  const skillBundle = {
    skillName: 'prismgate',
    version: '1.1.0',
    baseUrl: 'http://127.0.0.1:19001',
    library: {
      root: '/tmp/prismgate/agent-library',
      skillDir: '/tmp/prismgate/agent-library/skills/prismgate',
      skillFilePath: '/tmp/prismgate/agent-library/skills/prismgate/SKILL.md',
      scriptFilePath: '/tmp/prismgate/agent-library/skills/prismgate/scripts/prismgate.mjs',
      mcpManifestPath: '/tmp/prismgate/agent-library/mcp/prismgate.json',
    },
    skillMarkdown: '---\nname: prismgate\n---\n# PrismGate',
    scriptSource: '// cli',
    mcpManifest: '{"mcpServers":{}}',
    agents: [
      {
        id: 'claude-code',
        label: 'Claude Code',
        description: 'Anthropic CLI Agent',
        detected: true,
        skill: {
          supported: true,
          status: 'unlinked',
          skillsDir: '/home/demo/.claude/skills',
          installDir: '/home/demo/.claude/skills/prismgate',
          linkTarget: null,
          installedVersion: null,
        },
        mcp: {
          supported: true,
          status: 'unconfigured',
          configPath: '/home/demo/.claude.json',
          format: 'mcpServers',
          note: '合并写入',
        },
      },
    ],
    quickCommands: {
      checkModels: 'node scripts/prismgate.mjs models',
      generateImage: 'node scripts/prismgate.mjs image --prompt "test"',
      routePreview: 'node scripts/prismgate.mjs route --model auto/image-best',
    },
  };

  const html = render('McpPage', {
    clientTab: 'claude',
    setClientTab() {},
    apiPort: 19001,
    mcpInfo: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:19001',
      entryPath: '/app/mcp.mjs',
      nodePath: 'node',
      tools: [{ name: 'generate_image', description: '生图' }],
      skill: skillBundle,
    },
    loading: false,
    onRefresh() {},
    onCopy() {},
    onLinkSkill() {},
    onSyncMcp() {},
    onLinkCustomSkill() {},
  });
  assert.match(html, /MCP &amp; Skills/);
  assert.match(html, /Skills（符号链接）/);
  assert.match(html, /MCP（自动配置）/);
  assert.match(html, /本机已发现 \(1\)/);
  assert.match(html, /Claude Code/);
  assert.match(html, /role="switch"[^>]*aria-label="Claude Code Skill 符号链接"/);
  assert.match(html, /本机专用子密钥/);
  assert.doesNotMatch(html, /高级选项、托管库与手动配置/);

  const disabledHtml = render('McpPage', {
    clientTab: 'claude',
    setClientTab() {},
    apiPort: 0,
    mcpInfo: {
      enabled: true,
      baseUrl: 'http://127.0.0.1:19001',
      tools: [],
      skill: skillBundle,
    },
    loading: false,
    onRefresh() {},
    onCopy() {},
    onLinkSkill() {},
    onSyncMcp() {},
  });
  assert.match(disabledHtml, /aria-label="Claude Code Skill 符号链接"[^>]*disabled=""/);
  assert.match(disabledHtml, /端口未就绪/);
});
