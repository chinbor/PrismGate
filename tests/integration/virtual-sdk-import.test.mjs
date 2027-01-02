import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { bundleDigest } from '../../packages/plugin-sdk/validation.mjs';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const requireFromDesktop = createRequire(join(desktopDir, 'package.json'));
const { build } = requireFromDesktop('esbuild');
const pluginHostBundle = await build({
  entryPoints: [join(root, 'packages/gateway/src/plugin-host.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  packages: 'external',
  logOverride: { 'empty-import-meta': 'silent' },
  nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
});
const hostMod = { exports: {} };
new Function('require', 'module', 'exports', '__dirname', pluginHostBundle.outputFiles[0].text)(
  requireFromDesktop,
  hostMod,
  hostMod.exports,
  join(desktopDir, 'dist'),
);
const { PluginHost } = hostMod.exports;

test('无 node_modules 插件在真实宿主 Worker（含受限权限模式）可直接 import @prismgate/plugin-sdk', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-virtual-sdk-'));
  const homeDir = join(dir, 'home');
  const id = 'virtual-sdk-demo';
  const pluginDir = join(homeDir, 'installed-plugins', id);
  mkdirSync(pluginDir, { recursive: true });

  const diskManifest = {
    id,
    name: 'Virtual SDK Demo',
    version: '1.0.0',
    protocolVersion: 1,
    adapter: id,
    entry: 'index.mjs',
    accountDriver: 'web',
    capabilities: ['text'],
    permissions: {
      network: ['example.invalid'],
      browser: false,
      filesystem: 'plugin-data',
    },
  };
  const files = {
    'package.json': JSON.stringify(
      {
        name: 'prismgate-plugin-virtual-sdk-demo',
        version: '1.0.0',
        type: 'module',
        main: './index.mjs',
        files: ['README.md', 'prism-plugin.json', 'index.mjs'],
        prismGate: { manifest: './prism-plugin.json', entry: './index.mjs' },
      },
      null,
      2,
    ),
    'prism-plugin.json': JSON.stringify(diskManifest, null, 2),
    'README.md': '# Virtual SDK Demo\n',
    'index.mjs': `import { webProvider, failoverError } from '@prismgate/plugin-sdk';
import { validatePluginKind } from '@prismgate/plugin-sdk/validation';

export default webProvider({
  id: 'virtual-sdk-demo',
  webUrl: 'https://example.invalid/',
  requiredCookies: ['sid'],
  async discoverModels() {
    return [{ id: 'virtual-echo', title: 'Virtual Echo', category: 'text' }];
  },
  async execute(_ctx, req) {
    if (req?.body?.triggerFailover) {
      return failoverError({ status: 429, cooldownScope: 'model', retryAfterMs: 30000 });
    }
    return {
      status: 200,
      body: {
        kind: validatePluginKind('provider'),
        echo: req?.body?.prompt || 'ok',
      },
    };
  },
});
`,
  };
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(pluginDir, name), content, 'utf8');
  }

  // 1. 离线黑盒 Mock Host 契约测试（无 node_modules）
  const testOut = execFileSync(
    process.execPath,
    [join(root, 'packages/plugin-sdk/cli.mjs'), 'test', pluginDir, '--strict', '--security', '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(testOut).ok, true);

  // 2. 真实宿主 PluginHost（独立受限子进程 + Worker）加载并执行
  const fileList = ['README.md', 'index.mjs', 'package.json', 'prism-plugin.json'].sort();
  const manifest = {
    ...diskManifest,
    codePlugin: true,
    fileList,
    bundleSha256: bundleDigest(fileList, files),
  };
  const store = new Map([
    [
      'ext-accounts/virtual-sdk-demo',
      [{ id: 'acc-1', profileId: 'prof-1', label: 'Demo', mode: 'web', enabled: true, status: 'ok', session: { sid: '1' } }],
    ],
  ]);
  const host = new PluginHost({
    home: homeDir,
    pluginsRoot: join(homeDir, 'builtin'),
    read: (k) => store.get(k),
    save: (k, v) => store.set(k, v),
  });
  t.after(async () => {
    await host.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  host.registerExternal(manifest, pluginDir);
  const status = await host.callPlugin(id, 'status', {});
  assert.equal(status.running, true);

  const models = await host.callPlugin(id, 'models', {});
  assert.equal(models[0]?.id, 'virtual-echo');

  const execOk = await host.callPlugin(id, 'execute', {
    model: 'virtual-echo',
    accountId: 'acc-1',
    body: { prompt: 'hello-virtual-sdk' },
  });
  assert.equal(execOk.status, 200);
  assert.equal(execOk.body.kind, 'provider');
  assert.equal(execOk.body.echo, 'hello-virtual-sdk');

  const execFailover = await host.callPlugin(id, 'execute', {
    model: 'virtual-echo',
    accountId: 'acc-1',
    body: { triggerFailover: true },
  });
  assert.equal(execFailover.status, 429);
  assert.equal(execFailover.retryable, true);
});
