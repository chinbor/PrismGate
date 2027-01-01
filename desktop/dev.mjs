/**
 * PrismGate 热更新开发启动器（npm run dev --prefix desktop）。
 *
 * 1. esbuild watch 自动增量编译 main / preload / service / view；
 * 2. Tailwind CLI --watch 自动增量编译 view.css；
 * 3. Electron 主进程监听 view.js / view.css 自动热重载页面；
 * 4. 独立 Node 后台开启 PRISMGATE_DEV=1 自动监听 plugins/<id>/index.mjs 热重载插件。
 */
import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const electronBin = require('electron');
const cwd = import.meta.dirname;

mkdirSync(path.join(cwd, 'dist'), { recursive: true });
copyFileSync(path.join(cwd, 'src/index.html'), path.join(cwd, 'dist/index.html'));
copyFileSync(path.join(cwd, '../assets/logo.svg'), path.join(cwd, 'dist/logo.svg'));

const log = (tag, msg) => console.log(`[${tag}] ${msg}`);
const children = [];

function spawnChild(tag, cmd, args, extraEnv = {}) {
  const env = { ...process.env, PRISMGATE_DEV: '1', ...extraEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  const p = spawn(cmd, args, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' && cmd.endsWith('.cmd') });
  children.push(p);
  p.on('exit', (code) => {
    if (tag === 'electron') shutdown(code ?? 0);
  });
  return p;
}

const appVersion = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')).version;
const common = {
  bundle: true,
  nodePaths: [path.join(cwd, 'node_modules')],
  platform: 'node',
  format: 'cjs',
  target: 'node24',
  sourcemap: true,
  define: { __PRISMGATE_APP_VERSION__: JSON.stringify(appVersion) },
};

const contexts = await Promise.all([
  esbuild.context({
    ...common,
    entryPoints: ['src/main.ts', 'src/preload.ts'],
    outdir: 'dist',
    outExtension: { '.js': '.cjs' },
    external: ['electron'],
  }),
  esbuild.context({
    ...common,
    entryPoints: ['../packages/gateway/src/service.ts'],
    outfile: 'dist/service.cjs',
  }),
  esbuild.context({
    bundle: true,
    platform: 'browser',
    nodePaths: [path.join(cwd, 'node_modules')],
    format: 'iife',
    entryPoints: ['src/index.tsx'],
    outfile: 'dist/view.js',
    sourcemap: true,
  }),
]);

// 先执行首次全量构建
await Promise.all(contexts.map((c) => c.rebuild()));
log('build', '首次编译完成，进入 watch 热更新模式');

// 启动 Tailwind CSS watch
// 直接启动 CLI，兼容含空格的 Windows 路径和没有交互式 stdin 的后台启动。
const twBin = path.join(cwd, 'node_modules/@tailwindcss/cli/dist/index.mjs');
spawnChild('css', process.execPath, [twBin, '-i', 'src/theme.css', '-o', 'dist/view.css', '--watch=always']);

// 开启 esbuild watch
await Promise.all(contexts.map((c) => c.watch()));
log('watch', '监听 desktop/src、packages/gateway/src 与 plugins/*/index.mjs 变更中...');

// 拉起 Electron（带 PRISMGATE_DEV=1 热重载）
spawnChild('electron', String(electronBin), ['.']);

async function shutdown(code = 0) {
  for (const c of contexts) {
    try {
      await c.dispose();
    } catch {}
  }
  for (const p of children) {
    try {
      p.kill();
    } catch {}
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
