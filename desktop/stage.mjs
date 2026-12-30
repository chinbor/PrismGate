import {
  readFileSync,
  existsSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

// 只带入构建产物和内置清单，不复制工作区的运行数据或第三方插件。
if (!process.argv[2] || process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('需要 Windows x64 和空的暂存目录');
const dest = resolve(process.argv[2]);
if (existsSync(dest) && readdirSync(dest).length) throw Error('需要空的暂存目录');
const desktop = import.meta.dirname;
const electron = join(desktop, 'node_modules/electron/dist');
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
    version: '0.1.0',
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
mkdirSync(join(dest, 'config'), { recursive: true });
copyFileSync(resolve(desktop, '../config/preinstalled.json'), join(dest, 'config/preinstalled.json'));
const example = 'config/plugin-examples/flow-video';
mkdirSync(join(dest, example), { recursive: true });
for (const file of ['package.json', 'prism-plugin.json'])
  copyFileSync(resolve(desktop, '..', example, file), join(dest, example, file));
const pluginsDir = resolve(desktop, '../plugins');
const sdk = 'packages/plugin-sdk';
mkdirSync(join(dest, sdk), { recursive: true });
for (const f of ['index.mjs', 'instantiate.mjs', 'web-provider.mjs', 'provider.mjs', 'validation.mjs'])
  copyFileSync(resolve(desktop, '..', sdk, f), join(dest, sdk, f));
for (const id of JSON.parse(readFileSync(resolve(desktop, '../config/preinstalled.json'), 'utf8'))) {
  if (!existsSync(join(pluginsDir, id, 'prism-plugin.json'))) continue;
  mkdirSync(join(dest, 'plugins', id), { recursive: true });
  for (const file of ['index.mjs', 'prism-plugin.json', 'package.json'])
    copyFileSync(join(pluginsDir, id, file), join(dest, 'plugins', id, file));
  if (existsSync(join(pluginsDir, id, 'icon.svg')))
    copyFileSync(join(pluginsDir, id, 'icon.svg'), join(dest, 'plugins', id, 'icon.svg'));
}
mkdirSync(join(dest, 'notebooks'), { recursive: true });
copyFileSync(
  resolve(desktop, '../notebooks/MiniMax_H3_A100.ipynb'),
  join(dest, 'notebooks/MiniMax_H3_A100.ipynb'),
);
