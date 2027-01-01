import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

useProviders({ muse: {}, gemini: {} });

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

const devPluginsMod = await loadTsModule('packages/gateway/src/dev-plugins.ts');
const registryMod = await loadTsModule('packages/gateway/src/plugin-registry.ts');
const packagesMod = await loadTsModule('packages/gateway/src/packages.ts');

const { resolveDevPluginDirs, readDevPluginDir, loadDevPlugins } = devPluginsMod;
const { resolveCatalogView, createPluginRegistry } = registryMod;
const { products: builtinProducts } = packagesMod;

function writeDevCodePlugin(dir, opts) {
  const {
    id,
    name = `Plugin ${id}`,
    version = '1.0.0',
    packageName = `prismgate-plugin-${id}`,
    service,
    models = [`${id}-model-v1`],
    capabilities = ['text'],
    summary = `Dev summary for ${id}`,
  } = opts;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: packageName,
        version,
        type: 'module',
        description: summary,
        files: ['README.md', 'prism-plugin.json', 'index.mjs'],
        prismGate: { manifest: './prism-plugin.json' },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'prism-plugin.json'),
    JSON.stringify(
      {
        id,
        name,
        adapter: id,
        version,
        protocolVersion: 1,
        accountDriver: 'web',
        capabilities,
        entry: 'index.mjs',
        summary,
        ...(service ? { service } : {}),
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, 'README.md'), `# ${name} v${version}\n`);
  writeFileSync(join(dir, 'CHANGELOG.md'), `## ${version}\n- Dev build\n`);
  writeFileSync(
    join(dir, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>',
  );
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default ({ webProvider }) => webProvider({
      id: ${JSON.stringify(id)},
      webUrl: 'https://example.invalid',
      execute: () => ({ status: 200, body: { text: ${JSON.stringify(`${id}-${version}`)} } }),
      discoverModels: () => ${JSON.stringify(models.map((m) => ({ id: m, category: 'text' })))},
    });\n`,
  );
}

test('resolveDevPluginDirs 与 loadDevPlugins：单目录、父目录自动展开、Windows 路径分隔、配置文件与去重', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'prism-dev-dirs-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 未提供任何配置与环境变量时，绝不扫描系统盘，返回空数组
  const emptyWorkspace = join(base, 'empty-ws');
  mkdirSync(emptyWorkspace, { recursive: true });
  assert.deepEqual(resolveDevPluginDirs({ workspaceRoot: emptyWorkspace }), []);

  // 单个独立插件目录
  const singleDir = join(base, 'standalone-alpha');
  writeDevCodePlugin(singleDir, { id: 'dev-alpha', version: '1.0.0' });

  // 父目录包含多个插件仓库 + 非插件目录 + .git / node_modules + 损坏插件目录
  const parentDir = join(base, 'plugins-hub');
  const betaDir = join(parentDir, 'repo-beta');
  const gammaDir = join(parentDir, 'repo-gamma');
  const brokenDir = join(parentDir, 'repo-broken');
  writeDevCodePlugin(betaDir, { id: 'dev-beta', version: '2.0.0' });
  writeDevCodePlugin(gammaDir, { id: 'dev-gamma', version: '3.0.0' });
  mkdirSync(join(parentDir, 'not-a-plugin'), { recursive: true });
  mkdirSync(join(parentDir, '.git'), { recursive: true });
  mkdirSync(join(parentDir, 'node_modules', 'fake-plugin'), { recursive: true });
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(brokenDir, 'package.json'), '{ invalid json');
  writeFileSync(join(brokenDir, 'prism-plugin.json'), '{}');

  // 分号/逗号/引号/换行混排（Windows 盘符 C:\ 或 D:\ 不可被误拆）+ 重复路径去重
  const envValue = `"${singleDir}"; '${parentDir}', ${betaDir}\n"${singleDir}"`;
  const resolved = resolveDevPluginDirs({ envValue });
  const expectedDirs = [
    realpathSync(singleDir),
    realpathSync(betaDir),
    realpathSync(brokenDir),
    realpathSync(gammaDir),
  ];
  assert.deepEqual(resolved, expectedDirs);

  // loadDevPlugins 跳过损坏目录不阻塞，正常加载其余 3 个插件
  const mounts = loadDevPlugins({ builtinProducts: [], envValue });
  assert.deepEqual([...mounts.keys()].sort(), ['dev-alpha', 'dev-beta', 'dev-gamma']);
  assert.equal(mounts.get('dev-alpha')?.item.kind, 'dev');
  assert.equal(mounts.get('dev-alpha')?.item.devMount, true);
  assert.equal(mounts.get('dev-alpha')?.item.layer, 'dev');
  assert.equal(mounts.get('dev-alpha')?.item.devDir, realpathSync(singleDir));

  // .prismgate-dev.json 相对路径解析 + 去重
  const wsDir = join(base, 'workspace');
  mkdirSync(wsDir, { recursive: true });
  const cfgPath = join(wsDir, '.prismgate-dev.json');
  writeFileSync(
    cfgPath,
    JSON.stringify({ plugins: ['../standalone-alpha', '../plugins-hub'] }, null, 2),
  );
  const fromConfig = resolveDevPluginDirs({ configPath: cfgPath, envValue: singleDir });
  assert.deepEqual(fromConfig, expectedDirs);

  // readDevPluginDir 允许挂载官方插件 ID 并继承 service
  const officialMuseDir = join(base, 'prismgate-plugin-muse');
  writeDevCodePlugin(officialMuseDir, {
    id: 'muse',
    name: 'Muse Dev',
    version: '1.9.0-dev',
    packageName: '@prismgate/plugin-muse',
  });
  const museMount = readDevPluginDir(officialMuseDir, [
    { id: 'muse', name: 'Muse', version: '1.0.0', service: 'muse2api', family: 'Muse' },
  ]);
  assert.equal(museMount.isOfficialMatch, true);
  assert.equal(museMount.item.service, 'muse2api');
  assert.equal(museMount.item.version, '1.9.0-dev');
  assert.equal(museMount.item.devMount, true);
});

test('PluginRegistry 与 resolveCatalogView 四层优先级栈：dev > override > installed > builtin', () => {
  const builtins = [
    { id: 'muse', name: 'Muse', version: '1.0.0', service: 'muse2api', family: 'Muse' },
    { id: 'gemini', name: 'Gemini', version: '1.0.0', service: 'gemini2api', family: 'Google' },
    { id: 'flow', name: 'Flow', version: '1.0.0', service: 'flow2api', family: 'Google' },
  ];
  const overrides = {
    muse: {
      current: {
        id: 'muse',
        name: 'Muse Override',
        version: '1.2.0',
        service: 'muse2api',
        packageName: '@prismgate/plugin-muse',
        officialOverride: true,
      },
      enabled: true,
    },
    gemini: {
      current: {
        id: 'gemini',
        name: 'Gemini Override',
        version: '1.3.0',
        service: 'gemini2api',
        packageName: '@prismgate/plugin-gemini',
        officialOverride: true,
      },
      enabled: true,
    },
  };
  const installed = {
    'demo-community': {
      current: { id: 'demo-community', name: 'Demo Installed', version: '1.0.0', packageName: 'demo-community' },
      enabled: true,
    },
    'other-community': {
      current: { id: 'other-community', name: 'Other Installed', version: '1.1.0', packageName: 'other-community' },
      enabled: true,
    },
  };
  const devMounts = {
    // 官方插件 dev 覆盖 override 与 builtin
    muse: {
      current: {
        id: 'muse',
        name: 'Muse Local Dev',
        version: '1.9.0-dev',
        service: 'muse2api',
        packageName: '@prismgate/plugin-muse',
        devMount: true,
        devDir: '/dev/prismgate-plugin-muse',
        layer: 'dev',
      },
      enabled: true,
    },
    // 社区插件 dev 覆盖同 ID installed，且不产生重复记录
    'demo-community': {
      current: {
        id: 'demo-community',
        name: 'Demo Local Dev',
        version: '2.0.0-dev',
        packageName: 'demo-community',
        devMount: true,
        devDir: '/dev/demo-community',
        layer: 'dev',
      },
      enabled: true,
    },
    // 全新社区 dev 插件（未安装过）
    'brand-new-dev': {
      current: {
        id: 'brand-new-dev',
        name: 'Brand New Dev',
        version: '0.1.0-dev',
        packageName: 'brand-new-dev',
        devMount: true,
        devDir: '/dev/brand-new-dev',
        layer: 'dev',
      },
      enabled: true,
    },
  };

  const registry = createPluginRegistry({ builtins, installed, overrides, devMounts });
  assert.equal(registry.getLayer('muse'), 'dev');
  assert.equal(registry.resolve('muse')?.manifest.version, '1.9.0-dev');
  assert.equal(registry.resolve('muse')?.manifest.devMount, true);
  assert.equal(registry.resolve('muse')?.manifest.officialOverride, false);
  assert.equal(registry.resolve('muse')?.manifest.builtinVersion, '1.0.0');

  assert.equal(registry.getLayer('gemini'), 'override');
  assert.equal(registry.resolve('gemini')?.manifest.officialOverride, true);

  assert.equal(registry.getLayer('flow'), 'builtin');

  assert.equal(registry.getLayer('demo-community'), 'dev');
  assert.equal(registry.resolve('demo-community')?.manifest.version, '2.0.0-dev');
  assert.equal(registry.getLayer('other-community'), 'installed');
  assert.equal(registry.getLayer('brand-new-dev'), 'dev');

  const view = resolveCatalogView({ builtins, installed, overrides, devMounts });
  const museProduct = view.products.find((p) => p.id === 'muse');
  assert.equal(museProduct.version, '1.9.0-dev');
  assert.equal(museProduct.devMount, true);
  assert.equal(museProduct.devDir, '/dev/prismgate-plugin-muse');
  assert.equal(museProduct.officialOverride, false);
  assert.equal(museProduct.layer, 'dev');
  assert.equal(museProduct.builtinVersion, '1.0.0');

  // overrides 列表中不包含已被 dev 覆盖的 muse，仅保留 gemini
  assert.deepEqual(
    view.overrides.map((x) => x.id),
    ['gemini'],
  );

  // installed 列表中 demo-community 仅出现一次且为 dev 版本
  const communityIds = view.installed.map((x) => x.current.id);
  assert.equal(communityIds.filter((id) => id === 'demo-community').length, 1);
  assert.deepEqual([...communityIds].sort(), ['brand-new-dev', 'demo-community', 'other-community']);
  const demoEntry = view.installed.find((x) => x.current.id === 'demo-community');
  assert.equal(demoEntry.current.version, '2.0.0-dev');
  assert.equal(demoEntry.current.devMount, true);
  assert.equal(demoEntry.current.layer, 'dev');

  // 向后兼容：未传 devMounts 时保持三层 override > installed > builtin
  const legacyView = resolveCatalogView({ builtins, installed, overrides });
  assert.equal(legacyView.products.find((p) => p.id === 'muse').layer, 'override');
  assert.equal(legacyView.products.find((p) => p.id === 'muse').officialOverride, true);
  assert.deepEqual(
    legacyView.installed.map((x) => x.current.id).sort(),
    ['demo-community', 'other-community'],
  );
});

test('service RPC 端到端：PRISMGATE_DEV_PLUGINS 热挂载、零持久化污染、一键重载保留账号与卸载防护', { timeout: 25000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-dev-e2e-home-'));
  const devRoot = mkdtempSync(join(tmpdir(), 'prism-dev-e2e-repos-'));
  const communityDir = join(devRoot, 'my-dev-community-repo');
  const officialMuseDir = join(devRoot, 'prismgate-plugin-muse');

  const builtinMuse = builtinProducts.find((p) => p.id === 'muse');
  assert.ok(builtinMuse, '应存在内置 muse 插件');

  writeDevCodePlugin(communityDir, {
    id: 'dev-lab',
    name: 'Dev Lab',
    version: '1.0.0',
    packageName: 'prismgate-plugin-dev-lab',
    models: ['dev-lab-v1'],
  });
  writeDevCodePlugin(officialMuseDir, {
    id: 'muse',
    name: 'Muse Dev Local',
    version: '1.8.0-dev',
    packageName: '@prismgate/plugin-muse',
    service: builtinMuse.service,
    capabilities: builtinMuse.capabilities,
    models: ['muse-dev-v1'],
  });

  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    // Windows 下网关退出后，插件子进程可能仍短暂占用作为工作目录的挂载点。
    await rm(devRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_DEV_PLUGINS: `${communityDir};${officialMuseDir}`,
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

  // 1. 验证 catalog 与 devPluginsStatus
  const statusList = await rpc('devPluginsStatus');
  assert.equal(statusList.length, 2);
  const statusById = new Map(statusList.map((s) => [s.id, s]));
  assert.equal(statusById.get('dev-lab')?.isOfficial, false);
  assert.equal(statusById.get('dev-lab')?.version, '1.0.0');
  assert.equal(statusById.get('dev-lab')?.dir, realpathSync(communityDir));
  assert.equal(statusById.get('muse')?.isOfficial, true);
  assert.equal(statusById.get('muse')?.version, '1.8.0-dev');
  assert.equal(statusById.get('muse')?.dir, realpathSync(officialMuseDir));

  const cat1 = await rpc('catalog');
  const museCat = cat1.products.find((p) => p.id === 'muse');
  assert.equal(museCat.version, '1.8.0-dev');
  assert.equal(museCat.devMount, true);
  assert.equal(museCat.layer, 'dev');
  assert.equal(museCat.devDir, realpathSync(officialMuseDir));
  assert.equal(museCat.officialOverride, false);

  const devLabCat = cat1.installed.find((x) => x.current.id === 'dev-lab');
  assert.ok(devLabCat, 'catalog.installed 应包含社区 dev 插件');
  assert.equal(devLabCat.current.version, '1.0.0');
  assert.equal(devLabCat.current.devMount, true);
  assert.equal(devLabCat.current.layer, 'dev');
  assert.equal(devLabCat.current.devDir, realpathSync(communityDir));

  // 2. 验证 installed-plugins/ 与 gate.sqlite 零污染
  assert.equal(existsSync(join(home, 'installed-plugins', 'dev-lab')), false);
  assert.equal(existsSync(join(home, 'installed-plugins', 'muse')), false);
  const checkDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  try {
    const pluginsRow = JSON.parse(String(checkDb.prepare('SELECT value FROM config WHERE id=?').get('plugins')?.value || '{}'));
    const overridesRow = JSON.parse(String(checkDb.prepare('SELECT value FROM config WHERE id=?').get('overrides')?.value || '{}'));
    assert.equal(Object.hasOwn(pluginsRow, 'dev-lab'), false);
    assert.equal(Object.hasOwn(overridesRow, 'muse'), false);
  } finally {
    checkDb.close();
  }

  // 3. 写入账号并验证初始模型
  await rpc('syncWebAccount', { product: 'dev-lab', profileId: 'dev-prof-1', label: 'Dev Account' });
  const accBefore = await rpc('accounts', { product: 'dev-lab' });
  assert.equal(accBefore.length, 1);
  assert.equal(accBefore[0].label, 'Dev Account');

  const modelsBefore = await rpc('models', { product: 'dev-lab' });
  assert.deepEqual(
    modelsBefore.map((m) => m.id),
    ['dev-lab-v1'],
  );

  // 4. 在临时目录直接修改 prism-plugin.json (1.0.0 -> 1.0.9-dev) 与 index.mjs (新增模型) → 调用 reloadDevPlugin
  writeDevCodePlugin(communityDir, {
    id: 'dev-lab',
    name: 'Dev Lab Hot',
    version: '1.0.9-dev',
    packageName: 'prismgate-plugin-dev-lab',
    models: ['dev-lab-v1', 'dev-lab-v2-hot'],
  });
  const reloadRes = await rpc('reloadDevPlugin', { id: 'dev-lab' });
  assert.equal(reloadRes.id, 'dev-lab');
  assert.equal(reloadRes.version, '1.0.9-dev');
  assert.equal(reloadRes.dir, realpathSync(communityDir));
  assert.equal(typeof reloadRes.reloadedAt, 'number');

  const modelsAfter = await rpc('models', { product: 'dev-lab' });
  assert.deepEqual(
    modelsAfter.map((m) => m.id),
    ['dev-lab-v1', 'dev-lab-v2-hot'],
  );

  const cat2 = await rpc('catalog');
  assert.equal(cat2.installed.find((x) => x.current.id === 'dev-lab')?.current.version, '1.0.9-dev');

  // 原有账号与登录态 100% 保留
  const accAfter = await rpc('accounts', { product: 'dev-lab' });
  assert.equal(accAfter.length, 1);
  assert.equal(accAfter[0].label, 'Dev Account');

  // 5. 未挂载插件调用 reloadDevPlugin 应报错
  await assert.rejects(rpc('reloadDevPlugin', { id: 'gemini' }), /该插件未处于本地开发挂载模式/);

  // 6. 对 devMount 插件调用 uninstall / toggle / rollbackToVersion 安全拒绝，且绝不删除源码目录
  await assert.rejects(
    rpc('uninstall', { id: 'dev-lab' }),
    /该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理/,
  );
  await assert.rejects(
    rpc('toggle', { id: 'dev-lab' }),
    /该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理/,
  );
  await assert.rejects(
    rpc('rollbackToVersion', { id: 'muse', toBuiltin: true }),
    /该插件正通过本地开发模式挂载，请移除 PRISMGATE_DEV_PLUGINS 配置后管理/,
  );
  assert.equal(existsSync(join(communityDir, 'index.mjs')), true, '源码目录绝不可被删除');
  assert.equal(existsSync(join(officialMuseDir, 'index.mjs')), true, '官方源码目录绝不可被删除');
});
