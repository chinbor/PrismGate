import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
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
    nodePaths: [resolve(desktopDir, 'node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(desktopDir, 'dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const kernel = await loadTsModule('desktop/src/workbench/kernel.ts');
const registry = await loadTsModule('desktop/src/workbench/commandRegistry.ts');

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
} = registry;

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
          keywords: ['demo', 'panel'],
          shortcut: 'Ctrl+Shift+D',
        },
      ],
    },
  },
};

test('宿主命令与虚构插件 contributes.commands 会合并进统一注册表', () => {
  const commands = buildCommandRegistry({
    actions: stubActions(),
    products: [],
    installed: [demoPlugin],
  });
  const titles = commands.map((item) => item.title);
  for (const title of [
    '跳转概览',
    '插件管理',
    '路由策略',
    '任务与作品',
    '演练场',
    'MCP 服务',
    '系统设置',
    '系统诊断',
    '管理子密钥',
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
  assert.equal(commands.filter((item) => item.source === 'host').length, 10);
});

test('模糊搜索支持中文、拼音首字母与英文子串，并按匹配强度排序', () => {
  const commands = buildCommandRegistry({
    actions: stubActions(),
    installed: [demoPlugin],
  });
  assert.equal(pinyinInitials('跳转概览'), 'tzgl');
  assert.equal(pinyinInitials('插件管理'), 'cjgl');

  const byChinese = searchCommands(commands, '概览');
  assert.equal(byChinese[0].title, '跳转概览');

  const byPinyin = searchCommands(commands, 'tzgl');
  assert.ok(byPinyin.some((item) => item.title === '跳转概览'));
  assert.equal(byPinyin[0].title, '跳转概览');
  assert.ok(searchCommands(commands, 'gl').some((item) => item.title === '跳转概览'));

  const byEnglish = searchCommands(commands, 'play');
  assert.equal(byEnglish[0].title, '演练场');

  const ranked = searchCommands(commands, '插件');
  assert.equal(ranked[0].title, '插件管理');
  assert.ok(ranked[0].score >= ranked[ranked.length - 1].score);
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
