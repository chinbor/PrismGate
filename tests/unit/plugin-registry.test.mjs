import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { bundleDigest } from '../../packages/plugin-sdk/validation.mjs';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopPkgUrl = pathToFileURL(resolve(desktopDir, 'package.json')).href;
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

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

const registryMod = await loadTsModule('packages/gateway/src/plugin-registry.ts');
const packagesMod = await loadTsModule('packages/gateway/src/packages.ts');
const codeInstallMod = await loadTsModule('packages/gateway/src/code-install.ts');

const { isOfficialOverridePackage, resolveCatalogView, createPluginRegistry } = registryMod;
const { preview, products: builtinProducts } = packagesMod;
const { createCodeInstaller } = codeInstallMod;

function makeOfficialOverridePayload(id, version, pkgName = `@prismgate/plugin-${id}`, extra = {}) {
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  const pkg = {
    name: pkgName,
    version,
    files,
    prismGate: { manifest: './prism-plugin.json' },
  };
  const manifest = {
    id,
    name: extra.name || 'Gemini',
    adapter: extra.adapter ?? id,
    version,
    protocolVersion: 1,
    accountDriver: extra.accountDriver ?? 'web',
    capabilities: extra.capabilities ?? ['text', 'image', 'speech'],
    entry: 'index.mjs',
    ...(extra.service ? { service: extra.service } : {}),
  };
  const bundleFiles = {
    'README.md': `# Official Override ${id} v${version}`,
    'index.mjs': `export default ({ webProvider }) => webProvider({
      id: ${JSON.stringify(id)},
      webUrl: 'https://gemini.google.com',
      execute: () => ({ status: 200, body: { text: 'override-${version}' } }),
      discoverModels: () => [{ id: 'gemini-override-${version}', category: 'text' }],
    });`,
  };
  return {
    kind: 'folder',
    package: JSON.stringify(pkg),
    manifest: JSON.stringify(manifest),
    bundleFiles,
  };
}

test('isOfficialOverridePackage 仅放行 @prismgate/plugin-<id> 覆盖同 ID 内置插件', () => {
  const builtins = ['gemini', 'flow', 'grok'];
  assert.equal(isOfficialOverridePackage('@prismgate/plugin-gemini', 'gemini', builtins), true);
  assert.equal(isOfficialOverridePackage('@prismgate/plugin-flow', 'flow', new Set(builtins)), true);

  // 非官方作用域、错配 ID、非内置 ID、格式非法均必须拒绝
  assert.equal(isOfficialOverridePackage('gemini', 'gemini', builtins), false);
  assert.equal(isOfficialOverridePackage('prismgate-plugin-gemini', 'gemini', builtins), false);
  assert.equal(isOfficialOverridePackage('@community/plugin-gemini', 'gemini', builtins), false);
  assert.equal(isOfficialOverridePackage('@prismgate/plugin-flow', 'gemini', builtins), false);
  assert.equal(isOfficialOverridePackage('@prismgate/plugin-gemini-extra', 'gemini', builtins), false);
  assert.equal(isOfficialOverridePackage('@prismgate/plugin-unknown', 'unknown', builtins), false);
  assert.equal(isOfficialOverridePackage(null, 'gemini', builtins), false);
});

test('PluginRegistry 与 resolveCatalogView 严格遵循 override > installed > builtin 优先级栈', () => {
  const builtins = [
    { id: 'gemini', name: 'Gemini', version: '1.0.0', service: 'gemini2api', family: 'Google' },
    { id: 'flow', name: 'Flow', version: '1.0.0', service: 'flow2api', family: 'Google' },
  ];
  const installed = {
    // 恶意尝试在 installed 表里塞入内置 ID，不得覆盖 builtin，也不得出现在 installed 列表
    gemini: {
      current: { id: 'gemini', name: 'Fake Gemini', version: '9.9.9', packageName: 'evil-gemini' },
      enabled: true,
    },
    'demo-community': {
      current: { id: 'demo-community', name: 'Demo Community', version: '1.2.0', packageName: 'demo-community' },
      enabled: true,
    },
  };
  const overrides = {
    gemini: {
      current: {
        id: 'gemini',
        name: 'Gemini',
        version: '1.4.0',
        service: 'gemini2api',
        packageName: '@prismgate/plugin-gemini',
        officialOverride: true,
      },
      previous: null,
      enabled: true,
    },
    // 非法包名即使写入 overrides 表也会被过滤忽略
    flow: {
      current: {
        id: 'flow',
        name: 'Fake Flow',
        version: '9.0.0',
        service: 'flow2api',
        packageName: '@evil/plugin-flow',
        officialOverride: true,
      },
      previous: null,
      enabled: true,
    },
  };

  const registry = createPluginRegistry({ builtins, installed, overrides });
  assert.equal(registry.getLayer('gemini'), 'override');
  assert.equal(registry.isOverridden('gemini'), true);
  assert.equal(registry.isBuiltin('gemini'), true);
  assert.equal(registry.resolve('gemini')?.manifest.version, '1.4.0');
  assert.equal(registry.resolve('gemini')?.officialOverride, true);
  assert.equal(registry.resolve('gemini')?.builtinVersion, '1.0.0');

  assert.equal(registry.getLayer('flow'), 'builtin');
  assert.equal(registry.isOverridden('flow'), false);
  assert.equal(registry.resolve('flow')?.manifest.version, '1.0.0');

  assert.equal(registry.getLayer('demo-community'), 'installed');
  assert.equal(registry.isBuiltin('demo-community'), false);
  assert.equal(registry.resolve('demo-community')?.manifest.version, '1.2.0');

  assert.equal(registry.resolve('nonexistent'), null);

  const view = resolveCatalogView({ builtins, installed, overrides });
  assert.equal(view.products.length, 2);
  assert.equal(view.products[0].id, 'gemini');
  assert.equal(view.products[0].version, '1.4.0');
  assert.equal(view.products[0].officialOverride, true);
  assert.equal(view.products[0].builtinVersion, '1.0.0');
  assert.equal(view.products[1].id, 'flow');
  assert.equal(view.products[1].version, '1.0.0');
  assert.equal(view.products[1].officialOverride, undefined);

  assert.deepEqual(
    view.installed.map((x) => x.current.id),
    ['demo-community'],
  );
  assert.deepEqual(
    view.overrides.map((x) => ({ id: x.id, version: x.current.version, builtinVersion: x.builtinVersion })),
    [{ id: 'gemini', version: '1.4.0', builtinVersion: '1.0.0' }],
  );
});

test('packages.ts preview 放行合法官方热覆盖包并拒绝社区包冒充内置 ID', async () => {
  const valid = makeOfficialOverridePayload('gemini', '1.2.0', '@prismgate/plugin-gemini', {
    service: 'gemini2api',
  });
  const parsed = await preview(valid);
  assert.equal(parsed.id, 'gemini');
  assert.equal(parsed.version, '1.2.0');
  assert.equal(parsed.officialOverride, true);
  assert.equal(parsed.codePlugin, true);
  assert.match(parsed.bundleSha256, /^[a-f0-9]{64}$/);

  const badNames = [
    'gemini',
    'prismgate-plugin-gemini',
    '@evil/plugin-gemini',
    '@prismgate/plugin-flow',
  ];
  for (const pkgName of badNames) {
    const spoofed = makeOfficialOverridePayload('gemini', '1.2.0', pkgName, { service: 'gemini2api' });
    await assert.rejects(preview(spoofed), /内置产品不可覆盖/);
  }
});

test('createCodeInstaller 支持官方热覆盖 SHA-256 校验、落盘与一键恢复随包内置版', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-override-unit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const registered = new Map();
  const reloaded = [];
  const fakeHost = {
    has: (id) => registered.has(id),
    registerExternal: (manifest, dir) => {
      registered.set(manifest.id, { manifest, dir });
    },
    unregisterExternal: async (id) => {
      registered.delete(id);
    },
    loadOne: async (id, reload) => {
      reloaded.push({ id, reload });
    },
  };

  let persistedOverrides = {};
  const installer = createCodeInstaller({
    home,
    pluginHost: fakeHost,
    products: [{ id: 'gemini', service: 'gemini2api', version: '1.0.0' }],
    saveCodeVersion: () => {},
    saveOverrideVersion: (_id, next) => {
      persistedOverrides = structuredClone(next);
    },
  });

  const payload = makeOfficialOverridePayload('gemini', '1.2.0', '@prismgate/plugin-gemini', {
    service: 'gemini2api',
  });
  const parsed = await preview(payload);
  const { bundleFiles, ...item } = parsed;

  // 篡改文件导致 SHA-256 不一致，必须拒绝安装
  const tampered = { ...bundleFiles, 'index.mjs': 'export default () => ({}); // tampered' };
  const overrides = {};
  await assert.rejects(installer.installOfficialOverride(item, tampered, overrides), /安装文件与预览不一致/);
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini')), false);

  // 合法安装官方热覆盖
  const res = await installer.installOfficialOverride(item, bundleFiles, overrides);
  assert.equal(res.ok, true);
  assert.equal(res.hostRegistered, true);
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini', 'index.mjs')), true);
  assert.equal(persistedOverrides.gemini.current.version, '1.2.0');
  assert.equal(persistedOverrides.gemini.current.officialOverride, true);
  assert.equal(registered.has('gemini'), true);

  // 校验落盘文件的 SHA-256 与预览摘要一致
  const diskFiles = {};
  for (const name of item.fileList) {
    diskFiles[name] = readFileSync(join(home, 'installed-plugins', 'gemini', name), 'utf8');
  }
  assert.equal(bundleDigest(item.fileList, diskFiles), item.bundleSha256);

  // 一键恢复随包内置版
  const restored = await installer.restoreBuiltin('gemini', overrides);
  assert.equal(restored.ok, true);
  assert.equal(restored.restoredVersion, '1.0.0');
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini')), false);
  assert.equal(registered.has('gemini'), false);
  assert.equal(Object.hasOwn(persistedOverrides, 'gemini'), false);
  assert.deepEqual(reloaded.at(-1), { id: 'gemini', reload: true });

  // 重复恢复报错
  await assert.rejects(installer.restoreBuiltin('gemini', overrides), /未安装官方热覆盖/);
});

test('service RPC 端到端：安装官方热覆盖 → 校验 SHA-256 与 catalog 视图 → restoreBuiltin 恢复内置版', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'Prism Override E2E '));
  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
    },
  });

  let runtime;
  for (let i = 0; i < 200; i++) {
    try {
      runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
    } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid);

  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }

  const builtinGemini = builtinProducts.find((p) => p.id === 'gemini');
  assert.ok(builtinGemini, '应存在内置 gemini 插件');

  // 1. 社区包冒充内置 ID 必须被拒绝
  const spoofed = makeOfficialOverridePayload('gemini', '2.0.0', 'community-gemini', {
    service: builtinGemini.service,
  });
  await assert.rejects(rpc('preview', spoofed), /内置产品不可覆盖/);

  // 2. 官方热覆盖包 preview + install
  const v120 = makeOfficialOverridePayload('gemini', '1.2.0', '@prismgate/plugin-gemini', {
    service: builtinGemini.service,
  });
  const p1 = await rpc('preview', v120);
  assert.equal(p1.item.officialOverride, true);
  assert.equal(p1.before.version, builtinGemini.version);
  assert.match(p1.item.bundleSha256, /^[a-f0-9]{64}$/);
  await rpc('install', { ticket: p1.ticket });

  // 验证落盘文件 SHA-256 与 catalog 视图
  const overrideDir = join(home, 'installed-plugins', 'gemini');
  assert.equal(existsSync(overrideDir), true);
  const diskFiles = {};
  for (const name of p1.item.fileList) {
    diskFiles[name] = readFileSync(join(overrideDir, name), 'utf8');
  }
  assert.equal(bundleDigest(p1.item.fileList, diskFiles), p1.item.bundleSha256);

  const catAfterInstall = await rpc('catalog');
  const geminiEntry = catAfterInstall.products.find((p) => p.id === 'gemini');
  assert.equal(geminiEntry.version, '1.2.0');
  assert.equal(geminiEntry.officialOverride, true);
  assert.equal(geminiEntry.builtinVersion, builtinGemini.version);
  assert.equal(catAfterInstall.installed.length, 0);
  assert.equal(catAfterInstall.overrides.length, 1);

  // 3. 再次热更新至 v1.3.0，校验 .prev 快照生成
  const v130 = makeOfficialOverridePayload('gemini', '1.3.0', '@prismgate/plugin-gemini', {
    service: builtinGemini.service,
  });
  const p2 = await rpc('preview', v130);
  assert.equal(p2.before.version, '1.2.0');
  await rpc('install', { ticket: p2.ticket });
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini.prev')), true);
  const catAfterUpgrade = await rpc('catalog');
  assert.equal(catAfterUpgrade.products.find((p) => p.id === 'gemini').version, '1.3.0');

  // 4. 一键恢复随包内置版
  const restoreRes = await rpc('restoreBuiltin', { id: 'gemini' });
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.restoredVersion, builtinGemini.version);
  assert.equal(existsSync(overrideDir), false);
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini.prev')), false);

  const catAfterRestore = await rpc('catalog');
  const restoredEntry = catAfterRestore.products.find((p) => p.id === 'gemini');
  assert.equal(restoredEntry.version, builtinGemini.version);
  assert.equal(restoredEntry.officialOverride, undefined);
  assert.equal(catAfterRestore.overrides.length, 0);

  await assert.rejects(rpc('restoreBuiltin', { id: 'gemini' }), /未安装官方热覆盖/);
});
