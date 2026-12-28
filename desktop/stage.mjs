import { copyFileSync, cpSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// 只带入构建产物和内置清单，不复制工作区的运行数据或第三方插件。
if (!process.argv[2] || process.platform !== 'win32' || process.arch !== 'x64')
  throw Error('需要 Windows x64 和空的暂存目录');
const dest = resolve(process.argv[2]);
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
  'worker.py',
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
const pluginsDir = resolve(desktop, '../plugins');
for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const id = entry.name;
  mkdirSync(join(dest, 'plugins', id), { recursive: true });
  for (const file of ['package.json', 'prism-plugin.json'])
    copyFileSync(join(pluginsDir, id, file), join(dest, 'plugins', id, file));
}
