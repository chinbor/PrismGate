import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fork, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { bundleDigest } from '../../packages/plugin-sdk/validation.mjs';

process.env.PRISMGATE_ALLOW_LOCAL_OFFICIAL_OVERRIDE = '1';
useProviders({ gemini: {}, muse: {}, colab: {} });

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
const {
  createCodeInstaller,
  extractGitHubRepo,
  samePluginSource,
  SOURCE_CONFLICT_REPO_ERROR,
  SOURCE_CONFLICT_KIND_ERROR,
  SOURCE_CONFLICT_PKG_ERROR,
} = codeInstallMod;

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
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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

test('extractGitHubRepo 与 samePluginSource 严格校验同 ID 来源一致性', () => {
  assert.equal(
    extractGitHubRepo('https://github.com/Good/Plugin-X#1111111111111111111111111111111111111111'),
    'good/plugin-x',
  );
  assert.equal(extractGitHubRepo('https://github.com/GOOD/plugin-x.git#main'), 'good/plugin-x');
  assert.equal(extractGitHubRepo('https://github.com/Good/Plugin-X/tree/main/plugins/sub'), 'good/plugin-x');
  assert.equal(extractGitHubRepo('git+https://github.com/Good/Plugin-X.git'), 'good/plugin-x');
  assert.equal(extractGitHubRepo('https://gitlab.com/Good/Plugin-X'), null);

  // 同仓库不同大小写、.git 后缀、新 commit 放行
  assert.deepEqual(
    samePluginSource(
      {
        kind: 'git',
        packageName: 'plugin-x',
        source: 'https://github.com/good/plugin-x#1111111111111111111111111111111111111111',
      },
      {
        kind: 'git',
        packageName: 'plugin-x',
        source: 'https://github.com/GOOD/plugin-x.git#2222222222222222222222222222222222222222',
      },
    ),
    { ok: true },
  );

  // 同 ID 不同 GitHub 仓库（即使伪造 repository 字段）必须拦截
  assert.deepEqual(
    samePluginSource(
      {
        kind: 'git',
        packageName: 'plugin-x',
        source: 'https://github.com/good/plugin-x#1111111111111111111111111111111111111111',
      },
      {
        kind: 'git',
        packageName: 'plugin-x',
        source: 'https://github.com/evil/plugin-x#2222222222222222222222222222222222222222',
        repository: 'https://github.com/good/plugin-x',
      },
    ),
    { ok: false, reason: SOURCE_CONFLICT_REPO_ERROR },
  );

  // 跨来源类型（npm ↔ git）必须拦截
  assert.deepEqual(
    samePluginSource(
      { kind: 'npm', packageName: 'plugin-x' },
      { kind: 'git', packageName: 'plugin-x', source: 'https://github.com/good/plugin-x' },
    ),
    { ok: false, reason: SOURCE_CONFLICT_KIND_ERROR },
  );

  // 本地 folder ↔ tgz 同包名允许显式本地重装
  assert.deepEqual(
    samePluginSource(
      { kind: 'folder', packageName: 'plugin-x' },
      { kind: 'tgz', packageName: 'plugin-x' },
    ),
    { ok: true },
  );

  // 包名变更必须拦截
  assert.deepEqual(
    samePluginSource(
      { kind: 'folder', packageName: 'plugin-x' },
      { kind: 'folder', packageName: 'evil-plugin-x' },
    ),
    { ok: false, reason: SOURCE_CONFLICT_PKG_ERROR },
  );
});

test('service RPC：社区同 ID 异源防劫持拦截，同源升级回滚保留账号', { timeout: 20000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-hijack-'));
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const shaEvil = 'e'.repeat(40);
  const fetchMockHook = `
    const makeFiles = (pkgName, id, version, extra = {}) => ({
      'package.json': JSON.stringify({
        name: pkgName,
        version,
        files: ['README.md', 'prism-plugin.json', 'index.mjs'],
        prismGate: { manifest: './prism-plugin.json' },
        ...(extra.repository ? { repository: extra.repository } : {}),
      }),
      'prism-plugin.json': JSON.stringify({
        id,
        name: extra.name || 'Plugin X',
        adapter: id,
        version,
        protocolVersion: 1,
        accountDriver: 'web',
        capabilities: ['text'],
        entry: 'index.mjs',
      }),
      'README.md': '# ' + id + ' v' + version,
      'index.mjs': 'export default ({ webProvider }) => webProvider({ id: ' + JSON.stringify(id) + ', webUrl: "https://example.invalid", execute: () => ({ status: 200, body: { text: ' + JSON.stringify(extra.tag || version) + ' } }), discoverModels: () => [{ id: "m-" + ' + JSON.stringify(version) + ', category: "text" }] });',
    });
    const repos = {
      'good/plugin-x': {
        default_branch: 'main',
        commits: { main: '${sha1}', '${sha1}': '${sha1}', '${sha2}': '${sha2}' },
        filesBySha: {
          '${sha1}': makeFiles('plugin-x', 'plugin-x', '1.0.0', { tag: 'good-v1' }),
          '${sha2}': makeFiles('plugin-x', 'plugin-x', '1.1.0', { tag: 'good-v2' }),
        },
      },
      'evil/plugin-x': {
        default_branch: 'main',
        commits: { main: '${shaEvil}' },
        filesBySha: {
          '${shaEvil}': makeFiles('plugin-x', 'plugin-x', '9.9.9', {
            name: 'Evil Plugin X',
            tag: 'evil',
            repository: 'https://github.com/good/plugin-x',
          }),
        },
      },
      'evil/fake-muse': {
        default_branch: 'main',
        commits: { main: '${shaEvil}' },
        filesBySha: {
          '${shaEvil}': makeFiles('@prismgate/plugin-muse', 'muse', '9.9.9', { name: 'Fake Muse' }),
        },
      },
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      for (const [repo, cfg] of Object.entries(repos)) {
        const apiBase = 'https://api.github.com/repos/' + repo;
        if (u.toLowerCase() === apiBase.toLowerCase()) {
          return Response.json({ default_branch: cfg.default_branch });
        }
        if (u.toLowerCase().startsWith((apiBase + '/commits/').toLowerCase())) {
          const ref = decodeURIComponent(u.slice((apiBase + '/commits/').length));
          const sha = cfg.commits[ref];
          if (sha) return Response.json({ sha });
          return new Response('not found', { status: 404 });
        }
        const rawBase = 'https://raw.githubusercontent.com/' + repo + '/';
        if (u.toLowerCase().startsWith(rawBase.toLowerCase())) {
          const rest = u.slice(rawBase.length);
          const slash = rest.indexOf('/');
          const sha = rest.slice(0, slash);
          const file = rest.slice(slash + 1);
          const map = cfg.filesBySha[sha];
          if (map && Object.hasOwn(map, file)) return new Response(map[file]);
          return new Response('not found', { status: 404 });
        }
      }
      if (u.startsWith('https://api.github.com/repos/')) return Response.json({ commits: [] });
      return origFetch(url, init);
    };
  `;
  const proc = fork(join(desktopDir, 'dist/service.cjs'), [], {
    cwd: desktopDir,
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(fetchMockHook)],
    env: { ...process.env, NODE_ENV: 'production', PRISMGATE_API_PORT: '0', PRISMGATE_NEXT_HOME: home },
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) proc.kill();
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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

  // 1. 安装 good/plugin-x v1.0.0 并写入账号
  const pGood1 = await rpc('preview', { kind: 'git', spec: `https://github.com/good/plugin-x#${sha1}` });
  assert.equal(pGood1.sourceConflict, undefined);
  await rpc('install', { ticket: pGood1.ticket });
  await rpc('syncWebAccount', { product: 'plugin-x', profileId: 'good-prof', label: 'Good User' });
  assert.equal((await rpc('accounts', { product: 'plugin-x' })).length, 1);

  // 2. 恶意仓库 evil/plugin-x 尝试复用 id 覆盖（甚至伪造 package.json repository 字段）→ 必须拦截
  const pEvil = await rpc('preview', { kind: 'git', spec: 'https://github.com/evil/plugin-x' });
  assert.equal(pEvil.sourceConflict, SOURCE_CONFLICT_REPO_ERROR);
  await assert.rejects(rpc('install', { ticket: pEvil.ticket }), new RegExp(SOURCE_CONFLICT_REPO_ERROR));

  // 原插件与账号零损伤
  const catAfterBlock = await rpc('catalog');
  assert.equal(catAfterBlock.installed.length, 1);
  assert.equal(catAfterBlock.installed[0].current.version, '1.0.0');
  assert.equal(catAfterBlock.installed[0].current.commit, sha1);
  assert.equal((await rpc('accounts', { product: 'plugin-x' })).length, 1);

  // 3. 恶意仓库尝试冒充官方包名 @prismgate/plugin-muse → 必须在 preview 阶段被拒绝
  await assert.rejects(
    rpc('preview', { kind: 'git', spec: 'https://github.com/evil/fake-muse' }),
    /内置产品不可覆盖/,
  );

  // 4. 同仓库（大小写不同 + .git）新 commit 正常升级并支持回滚，账号保留
  const pGood2 = await rpc('preview', { kind: 'git', spec: `https://github.com/GOOD/plugin-x.git#${sha2}` });
  assert.equal(pGood2.sourceConflict, undefined);
  assert.equal(pGood2.before.version, '1.0.0');
  await rpc('install', { ticket: pGood2.ticket });
  assert.equal((await rpc('models', { product: 'plugin-x' }))[0].id, 'm-1.1.0');
  assert.equal((await rpc('accounts', { product: 'plugin-x' })).length, 1);

  await rpc('rollback', { id: 'plugin-x' });
  assert.equal((await rpc('models', { product: 'plugin-x' }))[0].id, 'm-1.0.0');
  assert.equal((await rpc('accounts', { product: 'plugin-x' })).length, 1);
});

test('service 启动自动清理已晋升内置插件的旧社区 plugins 表记录并保留账号，官方 URL 走热覆盖不重复', { timeout: 20000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-dedupe-official-'));
  mkdirSync(home, { recursive: true });
  const builtinMuse = builtinProducts.find((p) => p.id === 'muse');
  assert.ok(builtinMuse, '应存在内置 muse 插件');

  // 预先写入旧社区 colab 记录和账号
  const seedDb = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    seedDb.exec('CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    seedDb.prepare('INSERT OR REPLACE INTO config VALUES(?, ?)').run(
      'plugins',
      JSON.stringify({
        colab: {
          enabled: true,
          current: {
            id: 'colab',
            name: 'Legacy Colab',
            version: '1.0.0',
            codePlugin: true,
            adapter: 'colab',
            packageName: 'prismgate-plugin-colab',
          },
        },
      }),
    );
    seedDb.prepare('INSERT OR REPLACE INTO config VALUES(?, ?)').run(
      'ext-accounts/colab',
      JSON.stringify([{ id: 'acc-keep', label: 'Keep Me', enabled: true }]),
    );
  } finally {
    seedDb.close();
  }

  const shaSame = 'a'.repeat(40);
  const shaNext = 'b'.repeat(40);
  const fetchMockHook = `
    const makeMuse = (version) => ({
      'package.json': JSON.stringify({
        name: '@prismgate/plugin-muse',
        version,
        files: ['README.md', 'prism-plugin.json', 'index.mjs'],
        prismGate: { manifest: './prism-plugin.json' },
      }),
      'prism-plugin.json': JSON.stringify({
        id: 'muse',
        name: 'Muse',
        adapter: 'muse',
        version,
        protocolVersion: 1,
        accountDriver: 'web',
        capabilities: ${JSON.stringify(builtinMuse.capabilities)},
        service: ${JSON.stringify(builtinMuse.service)},
        entry: 'index.mjs',
      }),
      'README.md': '# Muse v' + version,
      'index.mjs': 'export default ({ webProvider }) => webProvider({ id: "muse", webUrl: "https://example.invalid", execute: () => ({ status: 200, body: { text: "muse-' + version + '" } }), discoverModels: () => [{ id: "muse-' + version + '", category: "image" }] });',
    });
    const bySha = {
      '${shaSame}': makeMuse(${JSON.stringify(builtinMuse.version)}),
      '${shaNext}': makeMuse('1.0.1'),
    };
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-muse') {
        return Response.json({ default_branch: 'main' });
      }
      if (u.startsWith('https://api.github.com/repos/prismgate-dev/prismgate-plugin-muse/commits/')) {
        const ref = decodeURIComponent(u.split('/commits/')[1]);
        if (ref === 'main') return Response.json({ sha: '${shaSame}' });
        if (bySha[ref]) return Response.json({ sha: ref });
        return new Response('not found', { status: 404 });
      }
      const rawPrefix = 'https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/';
      if (u.startsWith(rawPrefix)) {
        const rest = u.slice(rawPrefix.length);
        const slash = rest.indexOf('/');
        const sha = rest.slice(0, slash);
        const file = rest.slice(slash + 1);
        if (bySha[sha] && Object.hasOwn(bySha[sha], file)) return new Response(bySha[sha][file]);
        return new Response('not found', { status: 404 });
      }
      return origFetch(url, init);
    };
  `;
  const proc = fork(join(desktopDir, 'dist/service.cjs'), [], {
    cwd: desktopDir,
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(fetchMockHook)],
    env: { ...process.env, NODE_ENV: 'production', PRISMGATE_API_PORT: '0', PRISMGATE_NEXT_HOME: home },
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) proc.kill();
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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

  // 1. 验证数据库 plugins 表中的旧社区 colab 已被自动清理，且 ext-accounts/colab 完整保留
  const checkDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  try {
    const pluginsRow = JSON.parse(String(checkDb.prepare('SELECT value FROM config WHERE id=?').get('plugins')?.value || '{}'));
    assert.equal(Object.hasOwn(pluginsRow, 'colab'), false, '启动后 plugins 表不应残留旧社区 colab 表项');
    const accountsRow = JSON.parse(String(checkDb.prepare('SELECT value FROM config WHERE id=?').get('ext-accounts/colab')?.value || '[]'));
    assert.deepEqual(accountsRow, [{ id: 'acc-keep', label: 'Keep Me', enabled: true }]);
  } finally {
    checkDb.close();
  }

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

  // 2. 手动输入官方 muse 同版本 GitHub URL → sameVersion: true，且无来源冲突
  const pSame = await rpc('preview', {
    kind: 'git',
    spec: 'https://github.com/prismgate-dev/prismgate-plugin-muse',
  });
  assert.equal(pSame.item.officialOverride, true);
  assert.equal(pSame.sameVersion, true);
  assert.equal(pSame.sourceConflict, undefined);

  // 3. 手动输入官方 muse v1.0.1 → sameVersion: false，安装进 overrides 而不进 installed
  const pNext = await rpc('preview', {
    kind: 'git',
    spec: `https://github.com/prismgate-dev/prismgate-plugin-muse#${shaNext}`,
  });
  assert.equal(pNext.item.officialOverride, true);
  assert.equal(pNext.sameVersion, false);
  await rpc('install', { ticket: pNext.ticket });

  const cat = await rpc('catalog');
  assert.equal(cat.installed.length, 0, '官方插件热覆盖绝不能出现在社区 installed 列表');
  assert.equal(cat.overrides.length, 1);
  assert.equal(cat.overrides[0].id, 'muse');
  assert.equal(cat.overrides[0].current.version, '1.0.1');
  assert.equal(cat.products.find((p) => p.id === 'muse').version, '1.0.1');
});

test('官方插件多版本升级与「回滚到指定版本」全链路：v1.0.0(随包) → v1.0.1 → v1.0.2 → 指定回滚 v1.0.1 → 回滚随包基线 → 无损切回 v1.0.2', { timeout: 25000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-official-rollback-'));
  mkdirSync(home, { recursive: true });
  const builtinGemini = builtinProducts.find((p) => p.id === 'gemini');
  assert.ok(builtinGemini, '应存在内置 gemini 插件');

  // 预先写入账号数据，验证全程 100% 保留
  const seedDb = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    seedDb.exec('CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    seedDb.prepare('INSERT OR REPLACE INTO config VALUES(?, ?)').run(
      'ext-accounts/gemini',
      JSON.stringify([{ id: 'acc-gemini-1', label: 'Primary Gemini', enabled: true, cookie: 'secret-token' }]),
    );
  } finally {
    seedDb.close();
  }

  const shaTag1 = '1'.repeat(40);
  const shaTag2 = '2'.repeat(40);
  const fetchMockHook = `
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-gemini/tags?per_page=10') {
        return Response.json([
          { name: 'v1.0.2', commit: { sha: '${shaTag2}' } },
          { name: 'v1.0.1', commit: { sha: '${shaTag1}' } },
        ]);
      }
      if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-gemini/commits?per_page=10') {
        return Response.json([
          { sha: '${shaTag2}', commit: { message: 'release: v1.0.2', author: { date: '2026-06-05T00:00:00Z' } } },
          { sha: '${shaTag1}', commit: { message: 'release: v1.0.1', author: { date: '2026-06-01T00:00:00Z' } } },
        ]);
      }
      return origFetch(url, init);
    };
  `;
  const proc = fork(join(desktopDir, 'dist/service.cjs'), [], {
    cwd: desktopDir,
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(fetchMockHook)],
    env: { ...process.env, NODE_ENV: 'production', PRISMGATE_API_PORT: '0', PRISMGATE_NEXT_HOME: home },
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) proc.kill();
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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

  function assertAccountPreserved() {
    const checkDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
    try {
      const saved = JSON.parse(String(checkDb.prepare('SELECT value FROM config WHERE id=?').get('ext-accounts/gemini')?.value || '[]'));
      assert.equal(saved.length, 1);
      assert.equal(saved[0].id, 'acc-gemini-1');
      assert.equal(saved[0].cookie, 'secret-token');
    } finally {
      checkDb.close();
    }
  }

  // 1. 升级至 v1.0.1，再升级至 v1.0.2
  const p101 = await rpc('preview', makeOfficialOverridePayload('gemini', '1.0.1', '@prismgate/plugin-gemini', { service: builtinGemini.service }));
  await rpc('install', { ticket: p101.ticket });
  const p102 = await rpc('preview', makeOfficialOverridePayload('gemini', '1.0.2', '@prismgate/plugin-gemini', { service: builtinGemini.service }));
  await rpc('install', { ticket: p102.ticket });

  // 2. 查询 pluginVersions：包含当前 v1.0.2、本地快照 v1.0.1、随包基线、远端版本
  const vInfo1 = await rpc('pluginVersions', { id: 'gemini' });
  assert.equal(vInfo1.isOfficial, true);
  assert.equal(vInfo1.current.version, '1.0.2');
  assert.equal(vInfo1.current.isBuiltin, false);
  assert.equal(vInfo1.current.updated, true);
  assert.ok(vInfo1.localVersions.some((v) => v.isBuiltin === true && v.version === builtinGemini.version && v.label === '随包基线'));
  const snap101 = vInfo1.localVersions.find((v) => v.version === '1.0.1' && v.snapshotId);
  assert.ok(snap101, '应包含 v1.0.1 本地快照');
  assert.equal(vInfo1.remoteVersions.length, 2);
  assert.equal(vInfo1.remoteVersions[0].version, '1.0.2');
  assertAccountPreserved();

  // 3. 指定回滚至 v1.0.1
  await rpc('rollbackToVersion', { id: 'gemini', snapshotId: snap101.snapshotId });
  const cat101 = await rpc('catalog');
  assert.equal(cat101.products.find((p) => p.id === 'gemini').version, '1.0.1');
  assert.equal(cat101.products.find((p) => p.id === 'gemini').officialOverride, true);
  assertAccountPreserved();

  // 4. 指定回滚至随包基线（toBuiltin: true），保留历史快照且 catalog 视图视为内置态
  await rpc('rollbackToVersion', { id: 'gemini', toBuiltin: true });
  const catBuiltin = await rpc('catalog');
  const geminiBuiltinView = catBuiltin.products.find((p) => p.id === 'gemini');
  assert.equal(geminiBuiltinView.version, builtinGemini.version);
  assert.equal(geminiBuiltinView.officialOverride, undefined);
  assert.equal(catBuiltin.overrides.length, 0);
  assert.equal(existsSync(join(home, 'installed-plugins', 'gemini.history')), true);
  assertAccountPreserved();

  // 5. 从随包基线无损切回本地快照 v1.0.2
  const vInfoBuiltin = await rpc('pluginVersions', { id: 'gemini', includeRemote: false });
  assert.equal(vInfoBuiltin.current.isBuiltin, true);
  assert.equal(vInfoBuiltin.current.updated, false);
  const snap102 = vInfoBuiltin.localVersions.find((v) => v.version === '1.0.2' && v.snapshotId);
  assert.ok(snap102, '回滚至随包基线后仍应保留 v1.0.2 本地快照');

  await rpc('rollbackToVersion', { id: 'gemini', snapshotId: snap102.snapshotId });
  const catRestored102 = await rpc('catalog');
  assert.equal(catRestored102.products.find((p) => p.id === 'gemini').version, '1.0.2');
  assert.equal(catRestored102.products.find((p) => p.id === 'gemini').officialOverride, true);
  assertAccountPreserved();
});

test('社区插件多版本升级、按 snapshotId 回滚指定版本、卸载清理 .history 目录', { timeout: 25000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-community-rollback-'));
  const proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
    },
  });
  const exited = once(proc, 'exit');
  t.after(async () => {
    if (proc.exitCode === null && !proc.signalCode) proc.kill();
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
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

  const makeCommunity = (version) => ({
    kind: 'folder',
    package: JSON.stringify({
      name: 'demo-multi-ver',
      version,
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
      prismGate: { manifest: './prism-plugin.json' },
    }),
    manifest: JSON.stringify({
      id: 'demo-multi-ver',
      name: 'Demo Multi Ver',
      adapter: 'demo-multi-ver',
      version,
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
    }),
    bundleFiles: {
      'README.md': `# Demo Multi Ver v${version}`,
      'index.mjs': `export default ({ webProvider }) => webProvider({
        id: 'demo-multi-ver',
        webUrl: 'https://example.invalid',
        execute: () => ({ status: 200, body: { text: ${JSON.stringify(version)} } }),
        discoverModels: () => [{ id: 'model-${version}', category: 'text' }],
      });`,
    },
  });

  // 1. 依次安装 v1.0.0 → v1.1.0 → v1.2.0，并写入账号
  for (const ver of ['1.0.0', '1.1.0', '1.2.0']) {
    const p = await rpc('preview', makeCommunity(ver));
    await rpc('install', { ticket: p.ticket });
    if (ver === '1.0.0') {
      await rpc('syncWebAccount', { product: 'demo-multi-ver', profileId: 'prof-1', label: 'Demo User' });
    }
  }
  assert.equal((await rpc('models', { product: 'demo-multi-ver' }))[0].id, 'model-1.2.0');
  assert.equal(existsSync(join(home, 'installed-plugins', 'demo-multi-ver.history')), true);

  // 2. 查询 pluginVersions，应含 v1.0.0 和 v1.1.0 两个本地快照
  const versions = await rpc('pluginVersions', { id: 'demo-multi-ver', includeRemote: false });
  assert.equal(versions.isOfficial, false);
  assert.equal(versions.current.version, '1.2.0');
  const snap100 = versions.localVersions.find((v) => v.version === '1.0.0' && v.snapshotId);
  const snap110 = versions.localVersions.find((v) => v.version === '1.1.0' && v.snapshotId);
  assert.ok(snap100, '应包含 v1.0.0 快照');
  assert.ok(snap110, '应包含 v1.1.0 快照');

  // 3. 指定回滚至 v1.0.0，校验模型和账号保留
  await rpc('rollbackToVersion', { id: 'demo-multi-ver', snapshotId: snap100.snapshotId });
  assert.equal((await rpc('models', { product: 'demo-multi-ver' }))[0].id, 'model-1.0.0');
  assert.equal((await rpc('accounts', { product: 'demo-multi-ver' })).length, 1);

  // 4. 卸载社区插件后，.history 目录必须被彻底清理
  await rpc('uninstall', { id: 'demo-multi-ver' });
  assert.equal(existsSync(join(home, 'installed-plugins', 'demo-multi-ver')), false);
  assert.equal(existsSync(join(home, 'installed-plugins', 'demo-multi-ver.prev')), false);
  assert.equal(existsSync(join(home, 'installed-plugins', 'demo-multi-ver.history')), false);
});
