import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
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
