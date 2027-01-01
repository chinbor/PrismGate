// 从明确列出的文件生成独立源码树，不遍历临时产物、安装目录或账号数据。
import { copyFileSync, existsSync, mkdirSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

if (!process.argv[2]) throw Error('请提供尚不存在的源码输出目录');
const root = realpathSync(resolve(import.meta.dirname, '..'));
const preinstallPath = join(root, 'config/preinstalled.json');
const plugins = existsSync(preinstallPath) ? JSON.parse(readFileSync(preinstallPath, 'utf8')) : [];
const dest = resolve(process.argv[2]);
mkdirSync(dest);
function include(dir, names) {
  for (const name of names.split(/\s+/)) {
    const file = join(root, dir, name);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error('无效源文件 ' + name);
    const out = join(dest, dir, name);
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(file, out);
  }
}
include('', 'package.json README.md LICENSE THIRD_PARTY_NOTICES.md AGENTS.md CONTRIBUTING.md CHANGELOG.md biome.json');
include('docs', 'architecture.md inventory.md plugin-development.md');
include('assets', 'logo.png logo.svg logo.ico');
include('scripts', 'stage-source.mjs plugin-dev.mjs generate-inventory.mjs');
for (const name of ['build-market.mjs', 'sync-official-plugins.mjs', 'fetch-official-plugins.mjs']) {
  if (existsSync(join(root, 'scripts', name))) include('scripts', name);
}
for (const name of ['preinstalled.json', 'plugin-market.json', 'market-submissions.json']) {
  if (existsSync(join(root, 'config', name))) include('config', name);
}
include('packages/gateway', 'package.json README.md');
include(
  'packages/gateway/src',
  'account-scheduler.ts analytics.ts app-updater.ts archive.ts task-filters.ts changelog.ts code-bundle.ts code-install.ts core-plugins.ts dev-plugins.ts entitlements.ts executor.ts health.ts local-providers.ts media-preview.ts packages.ts plugin-host.ts plugin-registry.ts prerequisite-manager.ts registry-client.ts routes.ts service.ts storage-manager.ts',
);
include(
  'desktop',
  'package.json package-lock.json tsconfig.json build.mjs dev.mjs launch.mjs stage.mjs mcp.mjs mcp-tools.json plugin-process.mjs plugin-thread.mjs fixture.mjs',
);
include(
  'desktop/src',
  'ThemeEffectsCanvas.tsx ViewScroll.tsx components.tsx icons.ts index.html index.tsx main.ts preload.ts profiles.ts theme.css tray.ts',
);
include('desktop/src/workbench', 'kernel.ts');
include(
  'desktop/src/pages',
  'AccessPage.tsx DeclarativePanelView.tsx MarkdownView.tsx MediaPreview.tsx NonProviderPluginDetail.tsx OverviewPage.tsx PermissionTags.tsx PluginAboutView.tsx PluginAccountsTab.tsx PluginConfigPanel.tsx PluginLogsPanel.tsx PluginModelsTab.tsx PluginsPage.tsx RoutesPage.tsx SettingsPage.tsx StatsPage.tsx TasksPage.tsx',
);
include(
  'desktop/src/modals',
  'AccountModals.tsx AppModals.tsx AppUpdateModal.tsx CorePluginConfigModal.tsx DeviceOAuthModal.tsx InstallPluginModal.tsx ModelTestModal.tsx QuickNavModal.tsx TaskDetailModal.tsx VersionHistoryModal.tsx',
);
include('packages/ui', 'package.json README.md');
include('packages/ui/src', 'forms.tsx icons.ts index.ts layout.tsx pagination.tsx overlay.tsx primitives.tsx theme.css theme.ts');
include(
  'packages/plugin-sdk',
  'package.json README.md check.mjs cli.mjs entitlement.mjs host.mjs index.d.ts index.mjs instantiate.mjs context.mjs google-web.mjs provider-test.mjs provider.mjs testing.mjs validation.mjs web-provider.mjs worker.mjs',
);
include('tests', 'protocol-fixtures.mjs');
include(
  'tests/unit',
  'account-scheduler.test.mjs analytics-and-apikey.test.mjs app-updater.test.mjs atomic-rollback-and-trust.test.mjs changelog-updates.test.mjs community-web.test.mjs core-plugins.test.mjs dev-dx.test.mjs dev-plugins.test.mjs entitlement-and-failover.test.mjs extension-kinds.test.mjs four-kinds-runtime.test.mjs gateway-health-mcp.test.mjs health-backup-diag.test.mjs identity-and-multi-account.test.mjs media-preview.test.mjs migration-zero-loss.test.mjs non-provider-config-and-theme.test.mjs plugin-engine-v3.test.mjs plugin-install-modes.test.mjs plugin-platform-v2.test.mjs plugin-registry.test.mjs plugin-sdk.test.mjs prerequisite-manager.test.mjs storage-manager.test.mjs storage-rpc.test.mjs pagination.test.mjs ui-theme.test.mjs',
);
include(
  'tests/integration',
  'contract.test.mjs native-gateway.test.mjs process-isolation.test.mjs session-isolation.test.mjs',
);
include('tests/e2e', 'desktop.test.mjs portable.test.mjs');
const CORE_PLUGIN_DIRS = [
  'core-overview',
  'core-playground',
  'core-routes',
  'core-tasks',
  'core-analytics',
  'core-access',
  'core-mcp',
  'core-storage',
  'core-backup',
];
for (const dir of CORE_PLUGIN_DIRS) {
  include('plugins/' + dir, 'plugin.json');
}
include('plugins/core-playground', 'PlaygroundPage.tsx');
include('plugins/core-mcp', 'McpPage.tsx');
const SAFE_PLUGIN_FILE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
for (const id of plugins) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('无效插件 ID');
  const pkgPath = join(root, 'plugins', id, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const declared = Array.isArray(pkg.files) && pkg.files.length
    ? pkg.files
    : ['icon.svg', 'index.mjs', 'prism-plugin.json'];
  const fileSet = new Set(['package.json']);
  for (const raw of declared) {
    if (typeof raw !== 'string') continue;
    const rel = raw.replace(/^\.\//, '').replace(/\\/g, '/').trim();
    if (!rel || rel.includes('..') || !SAFE_PLUGIN_FILE.test(rel)) {
      throw Error('无效插件文件路径 ' + raw);
    }
    if (existsSync(join(root, 'plugins', id, rel))) fileSet.add(rel);
  }
  include('plugins/' + id, Array.from(fileSet).join(' '));
}
