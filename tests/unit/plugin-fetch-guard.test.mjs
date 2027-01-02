import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');
const { bundleDigest } = await import('../../packages/plugin-sdk/validation.mjs');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    logOverride: { 'empty-import-meta': 'silent' },
    nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
  });
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', out.outputFiles[0].text)(
    desktopRequire,
    mod,
    join(desktopDir, 'dist'),
  );
  return mod.exports;
}

const { PluginHost } = await loadTsModule('packages/gateway/src/plugin-host.ts');

test('受限代码插件进程内 globalThis.fetch 仅放行 permissions.network 白名单域名且不可篡改', async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  t.after(() => server.close());

  const home = mkdtempSync(join(tmpdir(), 'pg-fetch-guard-'));
  const id = 'fetch-guard-demo';
  const dir = join(home, 'installed-plugins', id);
  mkdirSync(dir, { recursive: true });
  const files = {
    'index.mjs': `export default {
      id: ${JSON.stringify(id)},
      status: () => ({ id: ${JSON.stringify(id)}, running: true }),
      async execute(_ctx, args) {
        if (args.tamper) {
          try { globalThis.fetch = () => {}; return { tampered: true }; }
          catch { return { tampered: false }; }
        }
        const r = await fetch(args.url);
        return { status: r.status, body: await r.json() };
      },
    };`,
  };
  const diskManifest = {
    id,
    name: 'Fetch Guard Demo',
    version: '1.0.0',
    protocolVersion: 1,
    adapter: id,
    accountDriver: 'api-key',
    entry: 'index.mjs',
    capabilities: ['text'],
    permissions: { network: ['127.0.0.1'], filesystem: 'none' },
  };
  files['prism-plugin.json'] = JSON.stringify(diskManifest);
  const fileList = ['prism-plugin.json', 'index.mjs'];
  const manifest = {
    ...diskManifest,
    codePlugin: true,
    fileList,
    bundleSha256: bundleDigest(fileList, files),
  };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);

  const host = new PluginHost({
    home,
    pluginsRoot: join(home, 'builtin'),
    read: () => undefined,
    save: () => {},
  });
  t.after(async () => {
    await host.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  host.registerExternal(manifest, dir);
  const ok = await host.callPlugin(id, 'execute', { url: `http://127.0.0.1:${port}/ping` });
  assert.deepEqual(ok, { status: 200, body: { ok: true, path: '/ping' } });

  await assert.rejects(
    host.callPlugin(id, 'execute', { url: 'https://blocked.example.invalid/secret' }),
    /插件网络权限拒绝访问/,
  );

  const tamper = await host.callPlugin(id, 'execute', { tamper: true });
  assert.equal(tamper.tampered, false);
});
