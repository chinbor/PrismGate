import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
const appVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
mkdirSync('dist', { recursive: true });
for (const name of ['main', 'preload', 'service'])
  await build({
    entryPoints: [name === 'service' ? '../packages/gateway/src/service.ts' : 'src/' + name + '.ts'],
    outfile: 'dist/' + name + '.cjs',
    bundle: true,
    nodePaths: ['node_modules'],
    platform: 'node',
    packages: name === 'service' ? 'bundle' : 'external',
    format: 'cjs',
    define: { __PRISMGATE_APP_VERSION__: JSON.stringify(appVersion) },
  });
await build({
  entryPoints: ['src/index.tsx'],
  outfile: 'dist/view.js',
  bundle: true,
  jsx: 'automatic',
  nodePaths: ['node_modules'],
  define: { 'process.env.NODE_ENV': '"production"' },
  platform: 'browser',
});
copyFileSync('src/index.html', 'dist/index.html');
copyFileSync('../assets/logo.svg', 'dist/logo.svg');
