import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { scanPluginSecurity } from '../../packages/plugin-sdk/validation.mjs';

const desktop = resolve(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: join(desktop, 'src'),
    contents: `
      export { ConfirmInstallModal } from './modals/InstallPluginModal.tsx';
      export { PluginAboutView } from './pages/PluginAboutView.tsx';
      export { NonProviderPluginDetail } from './pages/NonProviderPluginDetail.tsx';
      export {
        fullLocalPermissionReasons,
        isUndeclaredCodePlugin,
        runsWithFullLocalPermissions,
        upgradeLosesSandbox,
      } from './pages/PermissionTags.tsx';
    `,
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external', jsx: 'automatic',
});
const mod = { exports: {} };
new Function('require', 'module', bundle.outputFiles[0].text)(require, mod);
const render = (name, props) => renderToStaticMarkup(createElement(mod.exports[name], props));

const modalProps = (info) => ({
  info,
  loading: false,
  tr: (x) => x,
  logo: () => null,
  copyText() {},
  close() {},
  mutate() {},
  preview() {},
});

const codeProvider = (extra = {}) => ({
  id: 'raw-code',
  name: '代码提供方',
  packageName: 'prismgate-raw-code',
  version: '1.0.0',
  kind: 'npm',
  source: 'prismgate-raw-code',
  codePlugin: true,
  adapter: 'raw-code',
  fileList: ['index.mjs', 'prism-plugin.json'],
  securityReport: { level: 'pass', findings: [] },
  capabilities: ['text'],
  ...extra,
});

test('完整本机权限判定对照 plugin-host：未声明、host、CLI 才触发，受限形态不误报', () => {
  assert.deepEqual(mod.exports.fullLocalPermissionReasons(codeProvider()), ['undeclared']);
  assert.deepEqual(
    mod.exports.fullLocalPermissionReasons(codeProvider({ permissions: { filesystem: 'host' } })),
    ['host'],
  );
  assert.deepEqual(
    mod.exports.fullLocalPermissionReasons(codeProvider({ permissions: { cli: ['ffmpeg'], filesystem: 'plugin-data' } })),
    ['cli'],
  );
  assert.deepEqual(
    mod.exports.fullLocalPermissionReasons(codeProvider({
      permissions: { filesystem: 'host', cli: ['ffmpeg'] },
    })),
    ['host', 'cli'],
  );
  assert.equal(
    mod.exports.runsWithFullLocalPermissions(codeProvider({
      permissions: { filesystem: 'plugin-data', browser: false },
    })),
    false,
  );

  const restricted = [
    { pluginKind: 'theme', codePlugin: false },
    { adapter: 'openai-http', runtime: { type: 'openai-http' }, codePlugin: false },
    { pluginKind: 'panel', codePlugin: false },
    { pluginKind: 'panel', codePlugin: true, entry: 'index.mjs' },
    { pluginKind: 'middleware', codePlugin: true, entry: 'index.mjs' },
    { adapter: 'node-stdio', entry: 'index.mjs', codePlugin: true },
  ];
  for (const item of restricted) {
    assert.equal(mod.exports.runsWithFullLocalPermissions(codeProvider(item)), false, JSON.stringify(item));
    assert.equal(mod.exports.isUndeclaredCodePlugin(codeProvider(item)), false, JSON.stringify(item));
    assert.equal(
      mod.exports.runsWithFullLocalPermissions(codeProvider({
        ...item,
        permissions: { filesystem: 'host', cli: ['ffmpeg'] },
      })),
      false,
      JSON.stringify(item),
    );
  }
});

test('安装预览对 host/CLI 给出完整本机权限提示，受限插件不误报', () => {
  const hostHtml = render('ConfirmInstallModal', modalProps({
    ticket: 't-host',
    item: codeProvider({ permissions: { filesystem: 'host', browser: false } }),
  }));
  assert.match(hostHtml, /可访问本机文件，将以完整本机权限运行/);
  assert.match(hostHtml, /完整本机权限/);
  assert.doesNotMatch(hostHtml, /安全扫描通过/);
  assert.doesNotMatch(hostHtml, /未声明权限，将以完整本机权限运行/);

  const cliHtml = render('ConfirmInstallModal', modalProps({
    ticket: 't-cli',
    item: codeProvider({ permissions: { cli: ['ffmpeg'], filesystem: 'plugin-data' } }),
  }));
  assert.match(cliHtml, /已声明外部 CLI，将以完整本机权限运行/);
  assert.match(cliHtml, /ffmpeg/);
  assert.doesNotMatch(cliHtml, /安全扫描通过/);

  const sandboxHtml = render('ConfirmInstallModal', modalProps({
    ticket: 't-sandbox',
    item: codeProvider({ permissions: { filesystem: 'plugin-data', browser: false } }),
  }));
  assert.match(sandboxHtml, /安全扫描通过/);
  assert.doesNotMatch(sandboxHtml, /完整本机权限/);

  for (const item of [
    codeProvider({ pluginKind: 'theme', codePlugin: false, adapter: undefined, capabilities: [] }),
    codeProvider({ adapter: 'openai-http', runtime: { type: 'openai-http' }, codePlugin: false, entry: undefined }),
    codeProvider({ pluginKind: 'panel', codePlugin: false, entry: undefined }),
    codeProvider({ pluginKind: 'middleware', codePlugin: true, entry: 'index.mjs' }),
    codeProvider({ adapter: 'node-stdio', entry: 'index.mjs' }),
  ]) {
    const html = render('ConfirmInstallModal', modalProps({ ticket: 't-safe', item }));
    assert.doesNotMatch(html, /完整本机权限|未声明权限/);
  }
});

test('真实扫描结果下，未声明的中间件和动态面板安装确认不写成完整本机权限', () => {
  const files = { 'index.mjs': 'export default () => ({ ok: true });' };
  for (const extra of [
    { pluginKind: 'middleware', codePlugin: true, entry: 'index.mjs' },
    { pluginKind: 'panel', codePlugin: true, entry: 'index.mjs' },
    { adapter: 'node-stdio', entry: 'index.mjs' },
  ]) {
    const item = codeProvider({
      ...extra,
      securityReport: scanPluginSecurity(files, extra),
    });
    assert.equal(item.securityReport.level, 'warn');
    assert.doesNotMatch(item.securityReport.findings[0].message, /完整本机权限/);
    const html = render('ConfirmInstallModal', modalProps({ ticket: 't-scan', item }));
    assert.doesNotMatch(html, /完整本机权限/);
    assert.match(html, /插件在受限独立进程中运行/);
    assert.doesNotMatch(html, /仍可访问本机文件和网络/);
  }

  const provider = codeProvider({
    pluginKind: 'provider',
    securityReport: scanPluginSecurity(files, { pluginKind: 'provider', entry: 'index.mjs' }),
  });
  const providerHtml = render('ConfirmInstallModal', modalProps({ ticket: 't-provider', item: provider }));
  assert.match(providerHtml, /未声明权限，将以完整本机权限运行/);
  assert.match(providerHtml, /仍可访问本机文件和网络/);
});

test('升级预览在失去沙箱时展示前后对比，普通扩权仍列出新增项', () => {
  const before = codeProvider({
    version: '1.0.0',
    permissions: { filesystem: 'plugin-data', browser: false },
  });
  const undeclaredUpgrade = render('ConfirmInstallModal', modalProps({
    ticket: 't-up-undeclared',
    before,
    item: codeProvider({ version: '1.1.0' }),
  }));
  assert.match(undeclaredUpgrade, /未声明权限，将以完整本机权限运行/);
  assert.match(undeclaredUpgrade, /当前：受限权限 → 更新后：完整本机权限（未声明权限）/);
  assert.equal(mod.exports.upgradeLosesSandbox(before, codeProvider({ version: '1.1.0' })), true);

  const hostUpgrade = render('ConfirmInstallModal', modalProps({
    ticket: 't-up-host',
    before,
    item: codeProvider({
      version: '1.1.0',
      permissions: { filesystem: 'host', browser: false },
      permissionDiff: {
        expanded: true,
        addedNetwork: [],
        addedCli: [],
        browserExpanded: false,
        filesystemExpanded: { from: 'plugin-data', to: 'host' },
      },
    }),
  }));
  assert.match(hostUpgrade, /可访问本机文件，将以完整本机权限运行/);
  assert.match(hostUpgrade, /当前：受限权限 → 更新后：完整本机权限（本机文件读写）/);
  assert.match(hostUpgrade, /文件范围扩大：仅插件数据目录 → 本机文件读写/);

  const cliUpgrade = render('ConfirmInstallModal', modalProps({
    ticket: 't-up-cli',
    before,
    item: codeProvider({
      version: '1.1.0',
      permissions: { filesystem: 'plugin-data', cli: ['ffmpeg'] },
      permissionDiff: {
        expanded: true,
        addedNetwork: [],
        addedCli: ['ffmpeg'],
        browserExpanded: false,
      },
    }),
  }));
  assert.match(cliUpgrade, /已声明外部 CLI，将以完整本机权限运行/);
  assert.match(cliUpgrade, /当前：受限权限 → 更新后：完整本机权限（外部 CLI）/);
  assert.match(cliUpgrade, /新增外部 CLI/);

  const networkOnly = render('ConfirmInstallModal', modalProps({
    ticket: 't-up-net',
    before,
    item: codeProvider({
      version: '1.1.0',
      permissions: { filesystem: 'plugin-data', network: ['api.example.invalid'] },
      permissionDiff: {
        expanded: true,
        addedNetwork: ['api.example.invalid'],
        addedCli: [],
        browserExpanded: false,
      },
    }),
  }));
  assert.match(networkOnly, /注意：新版本申请了更多权限/);
  assert.match(networkOnly, /新增外网域名/);
  assert.doesNotMatch(networkOnly, /完整本机权限/);
  assert.equal(
    mod.exports.upgradeLosesSandbox(before, codeProvider({
      permissions: { filesystem: 'plugin-data', network: ['api.example.invalid'] },
    })),
    false,
  );
});

test('详情页对 host/CLI 提示完整本机权限，中间件与主题不误报', () => {
  const aboutHost = render('PluginAboutView', {
    target: { id: 'raw-code', name: '代码提供方' },
    pack: codeProvider({ permissions: { filesystem: 'host' } }),
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.match(aboutHost, /可访问本机文件，将以完整本机权限运行/);

  const aboutCli = render('PluginAboutView', {
    target: { id: 'raw-code', name: '代码提供方' },
    pack: codeProvider({ permissions: { cli: ['ffmpeg'] } }),
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.match(aboutCli, /已声明外部 CLI，将以完整本机权限运行/);

  const aboutStdio = render('PluginAboutView', {
    target: { id: 'core-demo', name: '共享插件' },
    pack: { id: 'core-demo', name: '共享插件', adapter: 'node-stdio', entry: 'index.mjs' },
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.doesNotMatch(aboutStdio, /完整本机权限|未声明权限/);

  const middlewareHtml = render('NonProviderPluginDetail', {
    tab: 0,
    setTab() {},
    ext: { enabled: true, current: codeProvider({ pluginKind: 'middleware', entry: 'index.mjs' }) },
    pack: codeProvider({ pluginKind: 'middleware', entry: 'index.mjs', middleware: { hooks: ['pre-route'] } }),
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
  assert.doesNotMatch(middlewareHtml, /完整本机权限|未声明权限，将以完整本机权限运行/);
  assert.match(middlewareHtml, /未声明额外权限/);
});
