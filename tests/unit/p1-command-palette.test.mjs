import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopPkgUrl = pathToFileURL(resolve(desktopDir, 'package.json')).href;
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    jsx: 'automatic',
    nodePaths: [resolve(desktopDir, 'node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(desktopDir, 'dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

async function loadTsxModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    jsx: 'automatic',
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(desktopRequire, mod, mod.exports);
  return mod.exports;
}

const kernel = await loadTsModule('desktop/src/workbench/kernel.ts');
const registry = await loadTsModule('desktop/src/workbench/commandRegistry.ts');
const panelState = await loadTsModule('desktop/src/workbench/panelState.ts');
const paletteMod = await loadTsxModule('desktop/src/modals/CommandPaletteModal.tsx');

const {
  CORE_VIEW_REGISTRY,
  resolvePageKeyByIndex,
  resolveIndexByPageKey,
  canonicalizePageKey,
} = kernel;

const {
  buildCommandRegistry,
  searchCommands,
  pinyinInitials,
  collectEnabledPluginManifests,
  executePluginCommand,
} = registry;

const { createPanelStateController, panelStateKey } = panelState;
const { shouldIgnorePaletteKeyEvent } = paletteMod;

function stubActions(overrides = {}) {
  return {
    navigate() {},
    openDiagnostics() {},
    openAccessKeys() {},
    refreshAllQuotas() {},
    dispatchPluginCommand() {},
    isPageEnabled() {
      return true;
    },
    ...overrides,
  };
}

const demoPlugin = {
  id: 'demo-widget',
  enabled: true,
  current: {
    id: 'demo-widget',
    name: '演示组件',
    contributes: {
      commands: [
        {
          id: 'open-panel',
          title: '打开演示面板',
          category: '扩展',
          description: '查看实时配额巡检结果',
          keywords: ['demo', 'panel'],
          shortcut: 'Ctrl+Shift+D',
          panelId: 'demo-widget.main',
          actionId: 'inspect',
        },
      ],
    },
  },
};

test('宿主命令含用量统计且标题风格统一，并与插件 contributes.commands 合并进统一注册表', () => {
  const commands = buildCommandRegistry({
    actions: stubActions(),
    products: [],
    installed: [demoPlugin],
  });
  const titles = commands.map((item) => item.title);
  for (const title of [
    '概览',
    '插件管理',
    '演练场',
    '路由策略',
    '任务与作品',
    '用量统计',
    'API 接入',
    'MCP & Skills',
    '系统设置',
    '系统诊断',
    '刷新全部账号额度',
  ]) {
    assert.ok(titles.includes(title), `缺少宿主命令 ${title}`);
  }
  const pluginCommand = commands.find((item) => item.id === 'demo-widget:open-panel');
  assert.ok(pluginCommand);
  assert.equal(pluginCommand.source, 'plugin');
  assert.equal(pluginCommand.pluginId, 'demo-widget');
  assert.equal(pluginCommand.pluginName, '演示组件');
  assert.equal(pluginCommand.title, '打开演示面板');
  assert.equal(pluginCommand.description, '查看实时配额巡检结果');
  assert.equal(commands.filter((item) => item.source === 'host').length, 11);
});

test('模糊搜索支持中文、拼音首字母、描述与英文子串，并能命中用量统计', () => {
  const commands = buildCommandRegistry({
    actions: stubActions(),
    installed: [demoPlugin],
  });
  assert.equal(pinyinInitials('用量统计'), 'yltj');
  assert.equal(pinyinInitials('插件管理'), 'cjgl');

  assert.equal(searchCommands(commands, '概览')[0].title, '概览');
  assert.equal(searchCommands(commands, 'gl')[0].title, '概览');
  assert.equal(searchCommands(commands, 'tzgl')[0].title, '概览');
  assert.equal(searchCommands(commands, '用量')[0].title, '用量统计');
  assert.equal(searchCommands(commands, 'yltj')[0].title, '用量统计');
  assert.equal(searchCommands(commands, 'usage')[0].title, '用量统计');
  assert.equal(searchCommands(commands, 'play')[0].title, '演练场');
  assert.equal(searchCommands(commands, '巡检')[0].id, 'demo-widget:open-panel');

  const ranked = searchCommands(commands, '插件');
  assert.equal(ranked[0].title, '插件管理');
  assert.ok(ranked[0].score >= ranked[ranked.length - 1].score);
});

test('接入 kernelContributions.commands 并按 id 与规范化 pageKey 去重', () => {
  const navigated = [];
  const commands = buildCommandRegistry({
    actions: stubActions({
      navigate: (pageKey) => navigated.push(pageKey),
      isPageEnabled: (pageKey) => pageKey !== 'tasks',
    }),
    kernelCommands: [
      { id: 'nav.overview', title: '打开工作台概览', section: '工作区', pageKey: 'overview' },
      { id: 'nav.stats', title: '打开用量统计', section: '管理', pageKey: 'stats' },
      { id: 'nav.access', title: '打开API 接入', section: '管理', pageKey: 'access' },
      { id: 'nav.tasks', title: '打开任务与作品', section: '工作区', pageKey: 'tasks' },
      { id: 'kernel.custom', title: '内核自定义命令', section: '系统', pageKey: 'custom-kernel-page' },
      { id: 'kernel.custom', title: '重复内核命令', section: '系统' },
    ],
  });

  // 与宿主导航 pageKey 重合的 kernel 命令已去重，停用页未纳入
  assert.equal(commands.filter((c) => c.pageKey === 'overview').length, 1);
  assert.equal(commands.filter((c) => c.pageKey === 'usage').length, 1);
  assert.equal(commands.filter((c) => c.pageKey === 'keys').length, 1);
  assert.equal(commands.filter((c) => c.pageKey === 'tasks').length, 0);

  // 独有的 kernel 命令被接入且不会重复
  const custom = commands.filter((c) => c.id === 'kernel.custom');
  assert.equal(custom.length, 1);
  assert.equal(custom[0].title, '内核自定义命令');
  custom[0].run();
  assert.deepEqual(navigated, ['custom-kernel-page']);
});

test('executePluginCommand：pageKey 跳转、actionId 调面板动作并提示成败消息、缺省打开详情页', async () => {
  // 1. 有 pageKey -> 跳转
  const navigated = [];
  const toasts = [];
  const resPage = await executePluginCommand(
    'demo',
    { id: 'go', title: '去统计', pageKey: 'stats' },
    {
      navigateToPageKey: (k) => navigated.push(k),
      isPageEnabled: () => true,
      openPluginDetail() {
        throw Error('不应打开详情页');
      },
      invokePanelAction: async () => {
        throw Error('不应调用 panelAction');
      },
      showToast: (m) => toasts.push(m),
    },
  );
  assert.equal(resPage.ok, true);
  assert.deepEqual(navigated, ['usage']);

  // 2. 有 actionId -> 执行 panelAction，成功展示返回消息
  const invoked = [];
  const toastsOk = [];
  const resOk = await executePluginCommand(
    'radar',
    { id: 'scan', title: '立即巡检', actionId: 'scan-now' },
    {
      navigateToPageKey() {},
      openPluginDetail() {
        throw Error('不应跳转到详情页');
      },
      invokePanelAction: async (args) => {
        invoked.push(args);
        return { message: '已完成 3 个账号巡检' };
      },
      showToast: (m) => toastsOk.push(m),
    },
  );
  assert.equal(resOk.ok, true);
  assert.deepEqual(invoked, [{ pluginId: 'radar', actionId: 'scan-now', payload: {} }]);
  assert.deepEqual(toastsOk, ['已完成 3 个账号巡检']);

  // 3. 有 actionId 但失败 -> 提示具体失败原因，不静默吞错、不误跳详情页
  const toastsErr = [];
  let openedDetail = false;
  const resErr = await executePluginCommand(
    'provider-x',
    { id: 'bad', title: '无效面板动作', actionId: 'run-fail' },
    {
      navigateToPageKey() {},
      openPluginDetail() {
        openedDetail = true;
      },
      invokePanelAction: async () => {
        throw Error('动态面板未启用或不存在');
      },
      showToast: (m) => toastsErr.push(m),
    },
  );
  assert.equal(resErr.ok, false);
  assert.equal(openedDetail, false);
  assert.match(toastsErr[0], /执行「无效面板动作」失败：动态面板未启用或不存在/);

  // 4. 既无 pageKey 又无 actionId（也无 panelId）-> 打开插件详情页，绝不调用 panelAction
  const openedDetails = [];
  const resDetail = await executePluginCommand(
    'provider-y',
    { id: 'about', title: '查看插件', description: '打开插件详情' },
    {
      navigateToPageKey() {},
      openPluginDetail: (id) => openedDetails.push(id),
      invokePanelAction: async () => {
        throw Error('不应调用 panelAction');
      },
      showToast() {},
    },
  );
  assert.equal(resDetail.ok, true);
  assert.equal(resDetail.mode, 'detail');
  assert.deepEqual(openedDetails, ['provider-y']);
});

test('中文输入法拼写期间按 Enter 不会触发命令执行（isComposing / Process / 229）', () => {
  assert.equal(shouldIgnorePaletteKeyEvent({ key: 'Enter', nativeEvent: { isComposing: true } }), true);
  assert.equal(shouldIgnorePaletteKeyEvent({ key: 'Process', nativeEvent: { isComposing: false } }), true);
  assert.equal(shouldIgnorePaletteKeyEvent({ key: 'Enter', keyCode: 229 }), true);
  assert.equal(shouldIgnorePaletteKeyEvent({ key: 'Enter' }, true), true);
  assert.equal(shouldIgnorePaletteKeyEvent({ key: 'Enter', nativeEvent: { isComposing: false } }, false), false);
});

test('动态面板状态按插件和面板隔离，并丢弃切换或交错请求中的迟到响应', async () => {
  const ctrl = createPanelStateController();
  const keyA = panelStateKey('plugin-a', 'panel-a');
  const keyB = panelStateKey('plugin-b', 'panel-b');
  const keyA2 = panelStateKey('plugin-a', 'panel-a-secondary');
  assert.notEqual(keyA, keyB);
  assert.notEqual(keyA, keyA2);

  // 1. 打开面板 A 发起慢请求，切到面板 B 后 B 先返回，A 迟到返回不得覆盖 B，且 A 的过期响应被丢弃
  ctrl.setActiveKey(keyA);
  const tokenA = ctrl.begin(keyA, { dynamic: true });
  ctrl.setActiveKey(keyB);
  const tokenB = ctrl.begin(keyB, { dynamic: true });

  assert.equal(
    ctrl.commit(tokenB, { schema: { title: 'Panel B', blocks: [] }, loading: false, error: '' }),
    true,
  );
  assert.equal(
    ctrl.commit(tokenA, { schema: { title: 'Stale Panel A', blocks: [] }, loading: false, error: '' }),
    false,
  );

  assert.equal(ctrl.getState(keyB).schema?.title, 'Panel B');
  assert.equal(ctrl.getState(keyB).loading, false);
  assert.equal(ctrl.getState(keyA).schema, null);
  assert.equal(ctrl.getState(keyA).loading, false);

  // 2. 同一面板连续两次请求交错返回：先发的 req1 晚到报错，不得覆盖后发已成功的 req2
  const req1 = ctrl.begin(keyB, { dynamic: true });
  const req2 = ctrl.begin(keyB, { dynamic: true });
  assert.equal(
    ctrl.commit(req2, { schema: { title: 'Panel B v2', blocks: [] }, loading: false, error: '' }),
    true,
  );
  assert.equal(
    ctrl.commit(req1, { schema: null, loading: false, error: '旧请求超时' }),
    false,
  );
  assert.equal(ctrl.getState(keyB).schema?.title, 'Panel B v2');
  assert.equal(ctrl.getState(keyB).error, '');

  // 3. 同一插件下的第二个面板状态完全独立
  ctrl.setActiveKey(keyA2);
  const tokenA2 = ctrl.begin(keyA2, { dynamic: true });
  assert.equal(
    ctrl.commit(tokenA2, { schema: { title: 'Panel A Secondary', blocks: [] }, loading: false, error: '' }),
    true,
  );
  assert.equal(ctrl.getState(keyA2).schema?.title, 'Panel A Secondary');
  assert.equal(ctrl.getState(keyB).schema?.title, 'Panel B v2');
});

test('停用插件后其声明命令会自动从注册表移除', () => {
  const enabled = collectEnabledPluginManifests({ installed: [demoPlugin] });
  assert.equal(enabled.length, 1);

  const disabled = buildCommandRegistry({
    actions: stubActions(),
    products: [{ id: 'demo-widget', name: '演示组件', contributes: demoPlugin.current.contributes }],
    installed: [{ ...demoPlugin, enabled: false }],
  });
  assert.equal(
    disabled.some((item) => item.pluginId === 'demo-widget'),
    false,
  );
  assert.equal(
    collectEnabledPluginManifests({
      products: [{ id: 'demo-widget', name: '演示组件' }],
      installed: [{ ...demoPlugin, enabled: false }],
    }).length,
    0,
  );
});

test('语义化 pageKey 与数字索引可双向映射，并兼容 routes 别名', () => {
  assert.equal(CORE_VIEW_REGISTRY.length, 9);
  for (const view of CORE_VIEW_REGISTRY) {
    assert.equal(resolvePageKeyByIndex(view.index), view.pageKey);
    assert.equal(resolveIndexByPageKey(view.pageKey), view.index);
  }
  assert.equal(resolveIndexByPageKey('overview'), 0);
  assert.equal(resolveIndexByPageKey('plugins'), 1);
  assert.equal(resolveIndexByPageKey('routes'), 2);
  assert.equal(resolvePageKeyByIndex(2), 'route');
  assert.equal(canonicalizePageKey('routes'), 'route');
  assert.equal(resolveIndexByPageKey('mcp'), 8);
  assert.equal(resolvePageKeyByIndex(99), undefined);
  assert.equal(resolveIndexByPageKey('missing'), -1);
});
