import {
  readFileSync,
  existsSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

// 只带入构建产物和内置清单，不复制工作区的运行数据或第三方插件。
if (!process.argv[2] || process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('需要 Windows x64 和空的暂存目录');
const dest = resolve(process.argv[2]);
if (existsSync(dest) && readdirSync(dest).length) throw Error('需要空的暂存目录');
const desktop = import.meta.dirname;
const electron = join(desktop, 'node_modules/electron/dist');
const appVersion = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version;
if (typeof appVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(appVersion.trim()))
  throw Error('desktop/package.json 缺少有效的 SemVer 版本号');
for (const name of ['resources/app', 'runtime', 'desktop/dist', 'plugins']) {
  mkdirSync(join(dest, name), { recursive: true });
}
cpSync(electron, dest, {
  recursive: true,
  filter: (src) => !['electron.exe', 'default_app.asar', 'LICENSE'].includes(src.split(/[\\/]/).pop()),
});
copyFileSync(join(electron, 'LICENSE'), join(dest, 'LICENSE.electron'));
copyFileSync(join(electron, 'electron.exe'), join(dest, 'PrismGate.exe'));
copyFileSync(process.execPath, join(dest, 'runtime/node.exe'));
writeFileSync(
  join(dest, 'resources/app/package.json'),
  JSON.stringify({
    name: 'prismgate-desktop',
    version: appVersion.trim(),
    main: 'index.cjs',
  }),
);
writeFileSync(join(dest, 'resources/app/index.cjs'), "require('../../desktop/dist/main.cjs');\n");
for (const file of [
  'plugin-thread.mjs',
  'plugin-process.mjs',
  'mcp.mjs',
  'mcp-tools.json',
  'dist/main.cjs',
  'dist/preload.cjs',
  'dist/service.cjs',
  'dist/view.css',
  'dist/view.js',
  'dist/logo.svg',
  'dist/index.html',
]) {
  copyFileSync(join(desktop, file), join(dest, 'desktop', file));
}
mkdirSync(join(dest, 'assets'), { recursive: true });
copyFileSync(resolve(desktop, '../assets/logo.png'), join(dest, 'assets/logo.png'));
for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  copyFileSync(resolve(desktop, '..', file), join(dest, file));
}
const preinstallPath = resolve(desktop, '../config/preinstalled.json');
const preinstalled = existsSync(preinstallPath) ? JSON.parse(readFileSync(preinstallPath, 'utf8')) : [];
if (existsSync(preinstallPath)) {
  mkdirSync(join(dest, 'config'), { recursive: true });
  copyFileSync(preinstallPath, join(dest, 'config/preinstalled.json'));
}
const pluginsDir = resolve(desktop, '../plugins');
const sdk = 'packages/plugin-sdk';
mkdirSync(join(dest, sdk), { recursive: true });
for (const f of ['index.mjs', 'instantiate.mjs', 'context.mjs', 'google-web.mjs', 'entitlement.mjs', 'web-provider.mjs', 'provider.mjs', 'testing.mjs', 'validation.mjs'])
  copyFileSync(resolve(desktop, '..', sdk, f), join(dest, sdk, f));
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
  const srcFile = join(pluginsDir, dir, 'plugin.json');
  if (!existsSync(srcFile)) continue;
  const dstFile = join(dest, 'plugins', dir, 'plugin.json');
  mkdirSync(dirname(dstFile), { recursive: true });
  copyFileSync(srcFile, dstFile);
}
const SAFE_PLUGIN_FILE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
for (const id of preinstalled) {
  const pluginDir = join(pluginsDir, id);
  const pkgPath = join(pluginDir, 'package.json');
  if (!existsSync(join(pluginDir, 'prism-plugin.json')) || !existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const declared = Array.isArray(pkg.files) && pkg.files.length
    ? pkg.files
    : ['index.mjs', 'prism-plugin.json', 'icon.svg', 'README.md', 'CHANGELOG.md'];
  const fileSet = new Set(['package.json']);
  for (const raw of declared) {
    if (typeof raw !== 'string') continue;
    const rel = raw.replace(/^\.\//, '').replace(/\\/g, '/').trim();
    if (!rel || rel.includes('..') || !SAFE_PLUGIN_FILE.test(rel)) {
      throw Error(`插件 ${id} 声明了不安全文件路径: ${raw}`);
    }
    fileSet.add(rel);
  }
  for (const rel of fileSet) {
    const srcFile = join(pluginDir, rel);
    if (!existsSync(srcFile)) continue;
    const dstFile = join(dest, 'plugins', id, rel);
    mkdirSync(dirname(dstFile), { recursive: true });
    copyFileSync(srcFile, dstFile);
  }
}
