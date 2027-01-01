import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const cli = resolve(root, 'packages/plugin-sdk/cli.mjs');
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

function parentHasSdk(dir) {
  let current = resolve(dir);
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(current, 'node_modules', '@prismgate', 'plugin-sdk'))) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

function readPluginBundle(dir) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(dir, 'prism-plugin.json'), 'utf8'));
  const bundleFiles = {};
  for (const name of pkg.files || []) {
    if (name === 'package.json' || name === 'prism-plugin.json') continue;
    bundleFiles[name] = readFileSync(join(dir, name), 'utf8');
  }
  return {
    kind: 'folder',
    package: JSON.stringify(pkg),
    manifest: JSON.stringify(manifest),
    bundleFiles,
    readme: bundleFiles['README.md'],
    changelog: bundleFiles['CHANGELOG.md'],
    icon: bundleFiles['icon.svg'],
  };
}

test('仓库外脚手架插件可校验、单测、安装并由真实宿主加载', { timeout: 120000 }, async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'pg-outside-sdk-'));
  const home = join(work, 'home');
  mkdirSync(home, { recursive: true });
  let proc;
  let host;
  t.after(async () => {
    try { await host?.close(); } catch {}
    if (proc && proc.exitCode === null && !proc.signalCode) {
      proc.kill();
      await Promise.race([once(proc, 'exit'), wait(3000)]);
    }
    await wait(200);
    rmSync(work, { recursive: true, force: true, maxRetries: 10 });
  });
  assert.equal(parentHasSdk(work), false, '临时目录的父路径不能解析到 SDK');

  const templates = [
    ['http', 'out-http'],
    ['web', 'out-web'],
    ['theme', 'out-theme'],
    ['panel', 'out-panel'],
    ['panel-dynamic', 'out-dyn'],
    ['middleware', 'out-mw'],
  ];
  const dirs = {};
  for (const [template, id] of templates) {
    const dir = join(work, id);
    const created = spawnSync(process.execPath, [cli, 'new', id, '--template', template, '--dir', dir], { encoding: 'utf8' });
    assert.equal(created.status, 0, created.stderr);
    const checked = spawnSync(process.execPath, [cli, 'check', dir, '--strict', '--security'], { encoding: 'utf8' });
    assert.equal(checked.status, 0, checked.stderr + checked.stdout);
    const tested = spawnSync(process.execPath, ['--test', 'plugin.test.mjs'], { cwd: dir, encoding: 'utf8' });
    assert.equal(tested.status, 0, tested.stderr + tested.stdout);
    dirs[id] = dir;
  }

  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_PLUGINS_DIR: join(home, 'empty-plugins'),
      PRISMGATE_DEV_PLUGINS: '',
    },
  });
  let runtime;
  for (let i = 0; i < 240 && proc.exitCode === null; i++) {
    try { runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8')); } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid);
  async function rpc(action, args = {}) {
    const res = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await res.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }

  for (const id of Object.keys(dirs)) {
    const preview = await rpc('preview', readPluginBundle(dirs[id]));
    assert.equal(preview.item.id, id);
    if (preview.item.securityReport) {
      assert.notEqual(preview.item.securityReport.level, 'block');
    }
    await rpc('install', { ticket: preview.ticket });
  }

  const catalog = await rpc('catalog');
  const installedIds = (catalog.installed || []).map((item) => item.current?.id || item.id);
  for (const id of Object.keys(dirs)) assert.ok(installedIds.includes(id), id + ' 应出现在已安装列表');

  const webStatus = await rpc('status', { product: 'out-web' });
  const webRow = Array.isArray(webStatus) ? webStatus.find((item) => item.id === 'out-web') : webStatus;
  assert.equal(typeof webRow?.running, 'boolean');
  assert.ok(await rpc('pluginBridgePolicy', { product: 'out-web' }));

  await rpc('uninstall', { id: 'out-web' });
  assert.equal(await rpc('pluginBridgePolicy', { product: 'out-web' }), null);
  const dbPath = join(home, 'gate.sqlite');
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT value FROM config WHERE id=?').get('uninstalled-plugins');
    db.close();
    assert.match(String(row?.value || ''), /out-web/);
  }
  const again = await rpc('preview', readPluginBundle(dirs['out-web']));
  await rpc('install', { ticket: again.ticket });
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const row = db.prepare('SELECT value FROM config WHERE id=?').get('uninstalled-plugins');
    db.close();
    assert.equal(String(row?.value || '[]').includes('out-web'), false);
  }
  const panel = await rpc('panelQuery', { pluginId: 'out-dyn', params: {} });
  assert.ok(Array.isArray(panel.blocks) || Array.isArray(panel.schema?.blocks));

  const hostOut = join(desktopDir, 'dist', 'plugin-host-smoke.cjs');
  await build({
    entryPoints: [resolve(root, 'packages/gateway/src/plugin-host.ts')],
    platform: 'node',
    bundle: true,
    packages: 'external',
    nodePaths: [join(desktopDir, 'node_modules')],
    outfile: hostOut,
  });
  const { PluginHost } = desktopRequire(hostOut);
  const data = new Map();
  const installedRoot = join(home, 'installed-plugins');
  host = new PluginHost({
    pluginsRoot: existsSync(installedRoot) ? installedRoot : home,
    home,
    read: (key) => data.get(key),
    save: (k, v) => data.set(k, v),
  });
  const webManifest = JSON.parse(readFileSync(join(dirs['out-web'], 'prism-plugin.json'), 'utf8'));
  const installedWeb = join(home, 'installed-plugins', 'out-web');
  const loadDir = existsSync(installedWeb) ? installedWeb : dirs['out-web'];
  host.registerExternal({ ...webManifest, codePlugin: true, permissions: webManifest.permissions }, loadDir);
  const loaded = await host.callPlugin('out-web', 'status', {});
  assert.equal(typeof loaded.running, 'boolean');
  await host.close();
});

test('官方插件清单可通过新契约规则', { timeout: 90000 }, async () => {
  const repos = [
    'prismgate-plugin-aistudio',
    'prismgate-plugin-colab',
    'prismgate-plugin-flow',
    'prismgate-plugin-flowmusic',
    'prismgate-plugin-gemini',
    'prismgate-plugin-grok-web',
    'prismgate-plugin-grok-build',
    'prismgate-plugin-muse',
    'prismgate-plugin-vids',
  ];
  const { inspect } = await import(pathToFileURL(resolve(root, 'packages/plugin-sdk/check.mjs')).href);
  const work = mkdtempSync(join(tmpdir(), 'pg-official-manifests-'));
  try {
    for (const repo of repos) {
      const base = `https://raw.githubusercontent.com/prismgate-dev/${repo}/main/`;
      const pkgText = await (await fetch(base + 'package.json')).text();
      const manifestText = await (await fetch(base + 'prism-plugin.json')).text();
      const pkg = JSON.parse(pkgText);
      const dir = join(work, repo);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), pkgText);
      writeFileSync(join(dir, 'prism-plugin.json'), manifestText);
      for (const name of pkg.files || []) {
        if (name === 'package.json' || name === 'prism-plugin.json') continue;
        const res = await fetch(base + name);
        if (!res.ok) continue;
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), await res.text());
      }
      const inspected = inspect(dir);
      assert.notEqual(inspected.security?.level, 'block', repo);
    }
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  }
});
