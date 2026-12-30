// 从明确列出的文件生成独立源码树，不遍历临时产物、安装目录或账号数据。
import { copyFileSync, mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import plugins from '../config/preinstalled.json' with { type: 'json' };

if (!process.argv[2]) throw Error('请提供尚不存在的源码输出目录');
const root = realpathSync(resolve(import.meta.dirname, '..'));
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
include('', 'package.json README.md LICENSE THIRD_PARTY_NOTICES.md AGENTS.md CONTRIBUTING.md CHANGELOG.md');
include('docs', 'architecture.md inventory.md');
include('assets', 'logo.png logo.svg logo.ico');
include('scripts', 'stage-source.mjs plugin-dev.mjs generate-inventory.mjs daily-radar.mjs');
include('notebooks', 'MiniMax_H3_A100.ipynb');
include('config', 'preinstalled.json plugin-market.json');
include('config/plugin-examples/flow-video', 'package.json prism-plugin.json');
include(
  'desktop',
  'package.json package-lock.json tsconfig.json build.mjs dev.mjs launch.mjs stage.mjs mcp.mjs mcp-tools.json plugin-process.mjs plugin-thread.mjs fixture.mjs',
);
include(
  'desktop/src',
  'analytics.ts archive.ts components.tsx executor.ts health.ts icons.ts index.html index.tsx local-providers.ts main.ts packages.ts plugin-host.ts preload.ts profiles.ts routes.ts service.ts theme.css tray.ts',
);
include('desktop/src/pages', 'AccessPage.tsx SettingsPage.tsx StatsPage.tsx TasksPage.tsx');
include('desktop/src/modals', 'AppModals.tsx');
include('packages/ui', 'package.json README.md');
include('packages/ui/src', 'forms.tsx icons.ts index.ts layout.tsx overlay.tsx primitives.tsx theme.css theme.ts');
include(
  'packages/plugin-sdk',
  'package.json README.md check.mjs cli.mjs host.mjs index.d.ts index.mjs instantiate.mjs provider-test.mjs provider.mjs web-provider.mjs worker.mjs',
);
include(
  'tests/unit',
  'ui-theme.test.mjs plugins-protocol.test.mjs plugin-sdk.test.mjs flow-colab.test.mjs health-backup-diag.test.mjs',
);
include(
  'tests/integration',
  'contract.test.mjs native-gateway.test.mjs process-isolation.test.mjs session-isolation.test.mjs',
);
include('tests/e2e', 'desktop.test.mjs portable.test.mjs');
for (const id of plugins) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('无效插件 ID');
  include('plugins/' + id, 'index.mjs package.json prism-plugin.json');
}
