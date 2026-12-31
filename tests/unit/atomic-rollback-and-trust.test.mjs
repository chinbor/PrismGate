import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundleDigest } from '../../packages/plugin-sdk/validation.mjs';
import { useProviders } from '../protocol-fixtures.mjs';

const fixtureRoot = useProviders({ gemini: {}, muse: {}, colab: {} });

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopPkgUrl = pathToFileURL(resolve(desktopDir, 'package.json')).href;
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');
const tar = desktopRequire('tar');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [resolve(desktopDir, 'node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(desktopDir, 'dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const packagesMod = await loadTsModule('packages/gateway/src/packages.ts');
const codeInstallMod = await loadTsModule('packages/gateway/src/code-install.ts');
const registryMod = await loadTsModule('packages/gateway/src/plugin-registry.ts');
const hostMod = await loadTsModule('packages/gateway/src/plugin-host.ts');

const { preview, products: builtinProducts } = packagesMod;
const { createCodeInstaller, reconcileStagedOrphans } = codeInstallMod;
const { createPluginRegistry, isPluginEffectivelyAvailable, canaryStatusPlan } = registryMod;
const { PluginHost, probeLoadedPlugin } = hostMod;

function makeCommunityPayload(id, version, extra = {}) {
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  const pkg = {
    name: extra.packageName || id,
    version,
    files,
    prismGate: { manifest: './prism-plugin.json' },
  };
  const manifest = {
    id,
    name: extra.name || 'Atomic Demo',
    adapter: extra.adapter ?? id,
    version,
    protocolVersion: 1,
    accountDriver: extra.accountDriver ?? 'web',
    capabilities: extra.capabilities ?? ['text'],
    entry: 'index.mjs',
    ...(extra.service ? { service: extra.service } : {}),
  };
  return {
    kind: extra.kind || 'folder',
    package: JSON.stringify(pkg),
    manifest: JSON.stringify(manifest),
    bundleFiles: {
      'README.md': `# ${id} v${version}`,
      'index.mjs': `export default ({ webProvider }) => webProvider({
        id: ${JSON.stringify(id)},
        webUrl: 'https://example.invalid',
        execute: () => ({ status: 200, body: { text: ${JSON.stringify(version)} } }),
        discoverModels: () => [{ id: ${JSON.stringify('m-' + version)}, category: 'text' }],
      });`,
    },
  };
}

function listStageLeftovers(home) {
  const dir = join(home, 'installed-plugins');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => name.startsWith('.stage-') || name.startsWith('.rollback') || name.startsWith('.restore-'));
}

function makeFakeHost() {
  const registered = new Map();
  return {
    registered,
    has: (id) => registered.has(id),
    registerExternal: (manifest, dir) => {
      registered.set(manifest.id, { manifest, dir });
    },
    unregisterExternal: async (id) => {
      registered.delete(id);
    },
    loadOne: async () => {},
  };
}

async function installVersion(installer, previewItem, installed, persist) {
  const parsed = await preview(previewItem);
  const { bundleFiles, ...item } = parsed;
  await installer.installCode(item, bundleFiles, installed);
  persist(installed);
  return item;
}

test('连续升级 5 次满 5 份历史后可回滚到最旧版且可逆', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-atomic-rollback-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fakeHost = makeFakeHost();
  let persisted = {};
  const installer = createCodeInstaller({
    home,
    pluginHost: fakeHost,
    products: [],
    saveCodeVersion: (_id, next) => {
      persisted = structuredClone(next);
    },
  });
  const installed = {};
  const id = 'atomic-hist-demo';
  const versions = ['1.0.0', '1.1.0', '1.2.0', '1.3.0', '1.4.0', '1.5.0'];
  for (const version of versions) {
    await installVersion(installer, makeCommunityPayload(id, version), installed, () => {});
  }
  assert.equal(installed[id].current.version, '1.5.0');
  assert.equal(installed[id].history.length, 5);
  const oldest = installed[id].history.find((s) => s.version === '1.0.0');
  assert.ok(oldest, '满 5 份历史时应仍保留最旧版 v1.0.0');
  assert.equal(existsSync(join(home, 'installed-plugins', `${id}.history`, oldest.snapshotId)), true);

  const rolled = await installer.rollbackToVersion(id, { snapshotId: oldest.snapshotId }, installed);
  assert.equal(rolled.ok, true);
  assert.equal(rolled.version, '1.0.0');
  assert.equal(installed[id].current.version, '1.0.0');
  assert.equal(readFileSync(join(home, 'installed-plugins', id, 'README.md'), 'utf8').includes('1.0.0'), true);
  assert.ok(Array.isArray(installed[id].history) && installed[id].history.length > 0);
  assert.equal(persisted[id].current.version, '1.0.0');

  const newest = installed[id].history.find((s) => s.version === '1.5.0');
  assert.ok(newest, '回滚到最旧版后应仍能切回刚归档的上一版本');
  const restored = await installer.rollbackToVersion(id, { snapshotId: newest.snapshotId }, installed);
  assert.equal(restored.version, '1.5.0');
  assert.equal(installed[id].current.version, '1.5.0');
});

test('rollbackCode 保留 history，不因重建记录丢失历史快照', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-rollback-code-hist-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const installer = createCodeInstaller({
    home,
    pluginHost: makeFakeHost(),
    products: [],
    saveCodeVersion: () => {},
  });
  const installed = {};
  const id = 'atomic-prev-demo';
  await installVersion(installer, makeCommunityPayload(id, '1.0.0'), installed, () => {});
  await installVersion(installer, makeCommunityPayload(id, '1.1.0'), installed, () => {});
  await installVersion(installer, makeCommunityPayload(id, '1.2.0'), installed, () => {});
  const beforeHistory = structuredClone(installed[id].history);
  assert.ok(beforeHistory.length >= 2);
  await installer.rollbackCode(id, installed);
  assert.equal(installed[id].current.version, '1.1.0');
  assert.ok(Array.isArray(installed[id].history), 'rollbackCode 后必须保留 history 数组');
  assert.ok(installed[id].history.length >= beforeHistory.length);
  for (const snap of beforeHistory) {
    assert.equal(
      existsSync(join(home, 'installed-plugins', `${id}.history`, snap.snapshotId)),
      true,
      `历史快照 ${snap.snapshotId} 不得被 rollbackCode 删除`,
    );
  }
});

test('篡改历史快照文件后回滚被 SHA-256 拒绝', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-tamper-snap-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const installer = createCodeInstaller({
    home,
    pluginHost: makeFakeHost(),
    products: [],
    saveCodeVersion: () => {},
  });
  const installed = {};
  const id = 'atomic-tamper-demo';
  await installVersion(installer, makeCommunityPayload(id, '1.0.0'), installed, () => {});
  await installVersion(installer, makeCommunityPayload(id, '1.1.0'), installed, () => {});
  const snap = installed[id].history.find((s) => s.version === '1.0.0');
  assert.ok(snap);
  writeFileSync(join(home, 'installed-plugins', `${id}.history`, snap.snapshotId, 'index.mjs'), 'export default () => ({ tampered: true });\n');
  await assert.rejects(
    installer.rollbackToVersion(id, { snapshotId: snap.snapshotId }, installed),
    /SHA-256|完整性校验失败/,
  );
  assert.equal(installed[id].current.version, '1.1.0');
});

test('社区安装覆盖未登记目录后无 .stage-*-old 残留', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-stage-old-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'atomic-orphan-demo';
  const orphanDir = join(home, 'installed-plugins', id);
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, 'prism-plugin.json'), JSON.stringify({ id, version: '0.0.1' }));
  writeFileSync(join(orphanDir, 'index.mjs'), 'export default () => ({ leftover: true });\n');

  const installer = createCodeInstaller({
    home,
    pluginHost: makeFakeHost(),
    products: [],
    saveCodeVersion: () => {},
  });
  const installed = {};
  await installVersion(installer, makeCommunityPayload(id, '1.0.0'), installed, () => {});
  assert.equal(installed[id].current.version, '1.0.0');
  assert.deepEqual(
    listStageLeftovers(home).filter((name) => name.endsWith('-old')),
    [],
  );
  assert.equal(existsSync(join(home, 'installed-plugins', id, 'index.mjs')), true);
});

test('reconcileStagedOrphans 保护唯一副本并清理多余旧临时目录', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-reconcile-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const installedRoot = join(home, 'installed-plugins');
  mkdirSync(installedRoot, { recursive: true });

  const healthyId = 'healthy-plugin';
  const healthyDir = join(installedRoot, healthyId);
  mkdirSync(healthyDir, { recursive: true });
  writeFileSync(join(healthyDir, 'prism-plugin.json'), JSON.stringify({ id: healthyId, version: '1.0.0' }));
  const extraOld = join(installedRoot, '.stage-healthy-old');
  mkdirSync(extraOld, { recursive: true });
  writeFileSync(join(extraOld, 'prism-plugin.json'), JSON.stringify({ id: healthyId, version: '0.9.0' }));

  const uniqueId = 'unique-plugin';
  const uniquePayload = makeCommunityPayload(uniqueId, '1.0.0');
  const parsed = await preview(uniquePayload);
  const uniqueOld = join(installedRoot, '.stage-unique-old');
  mkdirSync(uniqueOld, { recursive: true });
  writeFileSync(join(uniqueOld, 'package.json'), uniquePayload.package);
  writeFileSync(join(uniqueOld, 'prism-plugin.json'), uniquePayload.manifest);
  writeFileSync(join(uniqueOld, 'README.md'), uniquePayload.bundleFiles['README.md']);
  writeFileSync(join(uniqueOld, 'index.mjs'), uniquePayload.bundleFiles['index.mjs']);
  const extraJunk = join(installedRoot, '.stage-unique-prev');
  mkdirSync(extraJunk, { recursive: true });
  writeFileSync(join(extraJunk, 'prism-plugin.json'), JSON.stringify({ id: uniqueId, version: '0.0.0' }));
  writeFileSync(join(extraJunk, 'index.mjs'), 'export default () => ({ junk: true });\n');

  const outside = mkdtempSync(join(tmpdir(), 'prism-outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.txt'), 'do-not-touch');
  const linkPath = join(installedRoot, '.stage-link-old');
  let linked = false;
  try {
    symlinkSync(outside, linkPath, 'junction');
    linked = true;
  } catch {
    try {
      symlinkSync(outside, linkPath);
      linked = true;
    } catch {
      linked = false;
    }
  }

  const item = parsed;
  const digestFiles = {};
  for (const name of item.fileList) {
    digestFiles[name] =
      name === 'package.json'
        ? uniquePayload.package
        : name === 'prism-plugin.json'
          ? uniquePayload.manifest
          : readFileSync(join(uniqueOld, name), 'utf8');
  }
  assert.equal(bundleDigest(item.fileList, digestFiles), item.bundleSha256);

  const result = reconcileStagedOrphans(home, {
    [uniqueId]: { current: item, enabled: true },
    [healthyId]: { current: { id: healthyId, codePlugin: true }, enabled: true },
  });

  assert.equal(existsSync(healthyDir), true);
  assert.equal(existsSync(extraOld), false);
  assert.equal(existsSync(join(installedRoot, uniqueId)), true, '主目录缺失时应恢复唯一可校验副本');
  assert.equal(existsSync(uniqueOld), false);
  assert.equal(existsSync(extraJunk), false);
  assert.equal(readFileSync(join(outside, 'secret.txt'), 'utf8'), 'do-not-touch');
  if (linked) {
    assert.equal(existsSync(outside), true);
    assert.equal(lstatSync(linkPath).isSymbolicLink() || !existsSync(linkPath), true);
  }
  assert.ok(result.cleaned.includes('.stage-healthy-old'));
});

test('npm / 本地目录 / .tgz 冒充官方包名被拦截', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'prism-spoof-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));

  const folderSpoof = makeCommunityPayload('fake-official', '1.0.0', {
    packageName: '@prismgate/plugin-fake-official',
  });
  await assert.rejects(preview(folderSpoof), /官方包名|内置产品不可覆盖/);

  const builtin = builtinProducts.find((p) => p.id === 'gemini') || builtinProducts[0];
  assert.ok(builtin, '应存在随包内置插件');
  const folderBuiltinSpoof = makeCommunityPayload(builtin.id, '9.9.9', {
    packageName: 'community-fake-builtin',
    service: builtin.service,
    adapter: builtin.id,
  });
  await assert.rejects(preview(folderBuiltinSpoof), /内置产品不可覆盖/);

  async function packOfficialTgz(id, packageName) {
    const src = join(workDir, 'src-' + id);
    mkdirSync(src, { recursive: true });
    const payload = makeCommunityPayload(id, '1.0.0', { packageName, adapter: id });
    writeFileSync(join(src, 'package.json'), payload.package);
    writeFileSync(join(src, 'prism-plugin.json'), payload.manifest);
    writeFileSync(join(src, 'README.md'), payload.bundleFiles['README.md']);
    writeFileSync(join(src, 'index.mjs'), payload.bundleFiles['index.mjs']);
    const outFile = join(workDir, id + '.tgz');
    await tar.create({ cwd: src, prefix: 'package', file: outFile, gzip: true }, [
      'package.json',
      'prism-plugin.json',
      'README.md',
      'index.mjs',
    ]);
    return readFileSync(outFile);
  }

  const tgzBuf = await packOfficialTgz('fake-tgz-official', '@prismgate/plugin-fake-tgz-official');
  await assert.rejects(
    preview({ kind: 'tgz', fileName: 'fake-tgz-official.tgz', archiveBase64: tgzBuf.toString('base64') }),
    /官方包名|内置产品不可覆盖/,
  );

  const npmId = 'fake-npm-official';
  const npmName = '@prismgate/plugin-fake-npm-official';
  const npmBuf = await packOfficialTgz(npmId, npmName);
  const npmPath = join(workDir, npmId + '.tgz');
  writeFileSync(npmPath, npmBuf);
  const tarball = `https://registry.npmjs.org/${npmName}/-/plugin-fake-npm-official-1.0.0.tgz`;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u === `https://registry.npmjs.org/@prismgate%2fplugin-fake-npm-official/1.0.0`) {
      return Response.json({
        name: npmName,
        version: '1.0.0',
        dist: {
          tarball,
          integrity: 'sha512-' + createHash('sha512').update(npmBuf).digest('base64'),
        },
      });
    }
    if (u === tarball) return new Response(npmBuf, { status: 200 });
    return new Response('not found', { status: 404 });
  });
  await assert.rejects(preview({ kind: 'npm', spec: `${npmName}@1.0.0` }), /官方包名|内置产品不可覆盖/);
});

test('有效注册表与 probeLoadedPlugin：卸载内置后 has 为 false，status 自检可复用', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-host-canary-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new Map();
  const host = new PluginHost({
    pluginsRoot: fixtureRoot,
    home,
    read: (k) => (store.has(k) ? structuredClone(store.get(k)) : undefined),
    save: (k, v) => store.set(k, v),
  });
  t.after(async () => {
    await host.close();
  });

  const builtins = builtinProducts.map((p) => ({ id: p.id, name: p.name, version: p.version, service: p.service }));
  const registry = createPluginRegistry({ builtins, removedBuiltins: [] });
  const first = builtins[0];
  assert.ok(first);
  assert.equal(isPluginEffectivelyAvailable(registry, first.id), true);
  assert.deepEqual(canaryStatusPlan(registry, first.id), { id: first.id, handshake: true, method: 'status' });
  assert.equal(host.has(first.id), true);

  store.set('removed-builtins', [first.id]);
  const removedRegistry = createPluginRegistry({ builtins, removedBuiltins: [first.id] });
  assert.equal(isPluginEffectivelyAvailable(removedRegistry, first.id), false);
  assert.equal(canaryStatusPlan(removedRegistry, first.id), null);
  assert.equal(host.has(first.id), false);
  await assert.rejects(host.callPlugin(first.id, 'status'), /未知或已停用的插件/);
  await assert.rejects(probeLoadedPlugin(host, first.id), /未知或已停用的插件/);
});
