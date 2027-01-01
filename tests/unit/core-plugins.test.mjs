import { createServer } from 'node:http';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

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

const coreMod = await loadTsModule('packages/gateway/src/core-plugins.ts');
const workbenchMod = await loadTsModule('desktop/src/workbench/kernel.ts');
const {
  CORE_PLUGINS,
  CORE_PLUGIN_IDS,
  WORKSPACE_PROFILES,
  createPluginKernel,
  resolveCorePluginStates,
  resolveCorePluginConfig,
  validateCorePluginConfig,
} = coreMod;
const { DEFAULT_WORKSPACE_PROFILES } = workbenchMod;

async function startService(home, pluginsDir = join(root, 'plugins')) {
  const proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_PLUGINS_DIR: pluginsDir,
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
  assert.equal(runtime?.pid, proc.pid, 'service.cjs 应成功启动并写入 runtime.json');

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

  async function stop() {
    if (proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
  }

  return { proc, runtime, rpc, stop };
}

test('createPluginKernel：mount/unmount 自动回收 tabs/themes/commands/hooks 与逆序 onDispose，支持回滚与重复开关', async () => {
  const kernel = createPluginKernel();
  const disposeOrder = [];

  const pluginA = {
    id: 'test.a',
    name: 'Plugin A',
    description: 'test plugin A',
    category: 'workspace',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({ id: 'tab.a', pageKey: 'a', group: 'workspace', label: 'A', order: 30 });
      ctx.registerTheme({ id: 'theme.a', name: 'Theme A', mode: 'dark', tokens: { accent: '#111' } });
      ctx.registerCommand({ id: 'cmd.a', title: 'Cmd A', section: '工作区', pageKey: 'a' });
      ctx.hook('pre-route', async (payload, next) => {
        payload.trace.push('a');
        return next();
      });
      ctx.onDispose(() => disposeOrder.push('a-1'));
      ctx.onDispose(() => disposeOrder.push('a-2'));
    },
  };

  const pluginB = {
    id: 'test.b',
    name: 'Plugin B',
    description: 'test plugin B',
    category: 'workspace',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({ id: 'tab.b', pageKey: 'b', group: 'workspace', label: 'B', order: 10 });
      ctx.onDispose(() => disposeOrder.push('b-1'));
    },
  };

  kernel.mount(pluginA);
  kernel.mount(pluginB);

  assert.equal(kernel.isMounted('test.a'), true);
  assert.equal(kernel.isMounted('test.b'), true);
  // listTabs 按 order 升序
  assert.deepEqual(
    kernel.listTabs().map((t) => t.id),
    ['tab.b', 'tab.a'],
  );
  assert.equal(kernel.listThemes().length, 3);
  assert.equal(kernel.listCommands().length, 1);

  // 卸载 pluginA：逆序执行 onDispose，全部贡献零残留
  assert.equal(kernel.unmount('test.a'), true);
  assert.equal(kernel.unmount('test.a'), false);
  assert.equal(kernel.isMounted('test.a'), false);
  assert.deepEqual(disposeOrder, ['a-2', 'a-1']);
  assert.deepEqual(
    kernel.listTabs().map((t) => t.id),
    ['tab.b'],
  );
  assert.equal(kernel.listThemes().length, 2);
  assert.equal(kernel.listCommands().length, 0);

  const afterUnmountHook = await kernel.runHook('pre-route', { trace: [] });
  assert.deepEqual(afterUnmountHook.trace, []);

  // 重复挂载再卸载无残留
  kernel.mount(pluginA);
  kernel.mount(pluginA);
  assert.equal(kernel.listTabs().filter((t) => t.id === 'tab.a').length, 1);
  assert.equal(kernel.listThemes().length, 3);
  assert.equal(kernel.listCommands().length, 1);

  // apply 失败自动回滚已注册资源
  const rollbackLog = [];
  assert.throws(() => {
    kernel.mount({
      id: 'test.broken',
      name: 'Broken',
      description: 'throws during apply',
      category: 'system',
      defaultEnabled: true,
      apply(ctx) {
        ctx.registerTab({ id: 'tab.broken', pageKey: 'broken', group: 'manage', label: 'Broken', order: 99 });
        ctx.registerCommand({ id: 'cmd.broken', title: 'Broken', section: '系统' });
        ctx.onDispose(() => rollbackLog.push('cleaned'));
        throw new Error('boom');
      },
    });
  }, /boom/);
  assert.equal(kernel.isMounted('test.broken'), false);
  assert.deepEqual(rollbackLog, ['cleaned']);
  assert.equal(kernel.listTabs().some((t) => t.id === 'tab.broken'), false);
  assert.equal(kernel.listCommands().some((c) => c.id === 'cmd.broken'), false);

  // disposeAll 清理剩余全部插件
  kernel.disposeAll();
  assert.equal(kernel.isMounted('test.a'), false);
  assert.equal(kernel.isMounted('test.b'), false);
  assert.equal(kernel.listTabs().length, 0);
  assert.equal(kernel.listThemes().length, 2);
  assert.equal(kernel.listCommands().length, 0);
});

test('createPluginKernel：runHook 洋葱管线顺序执行、载荷转换、短路返回与卸载摘除', async () => {
  const kernel = createPluginKernel();

  kernel.mount({
    id: 'hook.outer',
    name: 'Outer',
    description: 'outer middleware',
    category: 'system',
    defaultEnabled: true,
    apply(ctx) {
      ctx.hook('post-generate', async (payload, next) => {
        payload.steps.push('outer:before');
        const out = await next();
        out.steps.push('outer:after');
        return { ...out, wrapped: true };
      });
    },
  });

  kernel.mount({
    id: 'hook.inner',
    name: 'Inner',
    description: 'inner middleware',
    category: 'system',
    defaultEnabled: true,
    apply(ctx) {
      ctx.hook('post-generate', async (payload, next) => {
        payload.steps.push('inner:before');
        const out = await next();
        out.steps.push('inner:after');
        return { ...out, text: `${out.text}!` };
      });
    },
  });

  const result1 = await kernel.runHook('post-generate', { text: 'hello', steps: [] });
  assert.deepEqual(result1.steps, ['outer:before', 'inner:before', 'inner:after', 'outer:after']);
  assert.equal(result1.text, 'hello!');
  assert.equal(result1.wrapped, true);

  // 卸载 inner 后立即从管线摘除
  kernel.unmount('hook.inner');
  const result2 = await kernel.runHook('post-generate', { text: 'world', steps: [] });
  assert.deepEqual(result2.steps, ['outer:before', 'outer:after']);
  assert.equal(result2.text, 'world');
  assert.equal(result2.wrapped, true);

  // 短路返回：不调用 next() 时后续钩子不执行
  kernel.mount({
    id: 'hook.guard',
    name: 'Guard',
    description: 'short-circuit guard',
    category: 'system',
    defaultEnabled: true,
    apply(ctx) {
      ctx.hook('on-task-error', (payload) => {
        return { ...payload, handled: true, source: 'guard' };
      });
    },
  });
  kernel.mount({
    id: 'hook.never',
    name: 'Never',
    description: 'should be skipped on short-circuit',
    category: 'system',
    defaultEnabled: true,
    apply(ctx) {
      ctx.hook('on-task-error', (payload, next) => {
        payload.reachedNever = true;
        return next();
      });
    },
  });

  const shortResult = await kernel.runHook('on-task-error', { code: 500, reachedNever: false });
  assert.equal(shortResult.handled, true);
  assert.equal(shortResult.source, 'guard');
  assert.equal(shortResult.reachedNever, false);
});

test('CORE_PLUGINS 清单与 resolveCorePluginStates：9 项默认全开，不含常驻基石 plugins/settings', () => {
  assert.equal(CORE_PLUGINS.length, 9);
  assert.equal(CORE_PLUGIN_IDS.size, 9);
  assert.equal(CORE_PLUGIN_IDS.has('plugins'), false);
  assert.equal(CORE_PLUGIN_IDS.has('settings'), false);
  assert.equal(CORE_PLUGIN_IDS.has('core.plugins'), false);
  assert.equal(CORE_PLUGIN_IDS.has('core.settings'), false);

  assert.equal(CORE_PLUGIN_IDS.has('core.themes'), false);
  for (const { apply, ...manifest } of CORE_PLUGINS) {
    assert.equal(manifest.dir, manifest.id.replace('.', '-'));
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'plugins', manifest.dir, 'plugin.json'), 'utf8')), manifest);
  }
  const defaults = resolveCorePluginStates();
  for (const state of defaults) {
    assert.equal(state.physicalDir, state.dir);
    assert.deepEqual(state.config, Object.fromEntries(state.configSchema.map(f => [f.key, f.default])));
  }
  assert.equal(defaults.length, 9);
  assert.equal(defaults.every((p) => p.enabled === true && p.defaultEnabled === true), true);

  const partial = resolveCorePluginStates({ 'core.routes': false, 'core.mcp': false });
  assert.equal(partial.find((p) => p.id === 'core.routes')?.enabled, false);
  assert.equal(partial.find((p) => p.id === 'core.mcp')?.enabled, false);
  assert.equal(partial.find((p) => p.id === 'core.overview')?.enabled, true);

  assert.deepEqual(
    WORKSPACE_PROFILES.map((p) => p.id),
    ['full', 'gateway-minimal', 'creator-studio', 'mcp-developer'],
  );
  // 前后端工作区预设 ID 与启用集合完全统一
  assert.deepEqual(
    DEFAULT_WORKSPACE_PROFILES.map((p) => ({ id: p.id, enabledIds: [...p.enabledIds].sort() })),
    WORKSPACE_PROFILES.map((p) => ({ id: p.id, enabledIds: [...p.enabledIds].sort() })),
  );

  // 已隐藏的 5 项无效配置不再暴露于 configSchema，但旧已保存值平滑兼容不报错
  const retiredByPlugin = {
    'core.playground': { defaultTimeoutSec: 180 },
    'core.routes': { cooldownSeconds: 90 },
    'core.tasks': { autoArchiveDays: 45 },
    'core.analytics': { defaultDays: 14 },
    'core.storage': { autoCleanEnabled: false, assetMaxGb: 20 },
  };
  for (const [pluginId, legacySaved] of Object.entries(retiredByPlugin)) {
    const def = CORE_PLUGINS.find((p) => p.id === pluginId);
    assert.ok(def);
    for (const retiredKey of Object.keys(legacySaved)) {
      if (retiredKey === 'autoCleanEnabled') continue;
      assert.equal(def.configSchema.some((f) => f.key === retiredKey), false, `${pluginId} 不应暴露 ${retiredKey}`);
    }
    const resolved = resolveCorePluginConfig(def, legacySaved);
    const validated = validateCorePluginConfig(def, legacySaved);
    if (pluginId === 'core.storage') {
      assert.deepEqual(resolved, { autoCleanEnabled: false });
      assert.deepEqual(validated, { autoCleanEnabled: false });
    } else {
      assert.deepEqual(resolved, {});
      assert.deepEqual(validated, {});
    }
  }
});

test('service.cjs 端到端：catalog 默认值、toggleCorePlugin、跨重启持久化、applyWorkspaceProfile 与零数据破坏', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-core-plugins-e2e-'));
  let activeService = null;

  t.after(async () => {
    if (activeService) {
      await activeService.stop();
      activeService = null;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  // 预埋已有 plugins / overrides / ext-accounts 数据，验证整个操作过程零破坏
  const upstream = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'direct-ok' } }] }));
      return;
    }
    res.end(JSON.stringify({ data: [{ id: 'demo', category: 'text' }] }));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const seedPlugins = {
    'demo-http': {
      current: {
        id: 'demo-http',
        name: 'Demo HTTP',
        version: '1.0.0',
        service: 'demo-http-svc',
        runtime: { type: 'openai-http', baseUrl: 'http://127.0.0.1:' + upstream.address().port + '/v1' },
      },
      enabled: true,
    },
  };
  const seedOverrides = {
    muse: {
      current: { id: 'muse', version: '1.0.1', packageName: '@prismgate/plugin-muse', officialOverride: true },
      enabled: false,
    },
  };
  const seedExtAccounts = [
    { id: 'acc-1', label: 'Primary Key', apiKey: 'sk-test-1234', enabled: true },
  ];

  const seedDb = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    seedDb.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
    const stmt = seedDb.prepare('INSERT OR REPLACE INTO config VALUES(?,?)');
    stmt.run('groups', JSON.stringify([{ name: 'demo', targets: ['demo-http/demo'], policy: 'manual' }]));
    stmt.run('core-plugins', JSON.stringify({ 'core.themes': false }));
    stmt.run('core-plugin-config/core.storage', JSON.stringify({ autoCleanEnabled: true, assetMaxGb: 12 }));
    stmt.run('core-plugin-config/core.routes', JSON.stringify({ cooldownSeconds: 90 }));
    stmt.run('plugins', JSON.stringify(seedPlugins));
    stmt.run('overrides', JSON.stringify(seedOverrides));
    stmt.run('ext-accounts/demo-http', JSON.stringify(seedExtAccounts));
  } finally {
    seedDb.close();
  }

  // 1. 首次启动：验证 catalog 默认返回全部 9 个 corePlugins（全部 enabled: true）与 4 个 workspaceProfiles
  activeService = await startService(home);
  const cat1 = await activeService.rpc('catalog');
  assert.equal(cat1.corePlugins.length, 9);
  assert.equal(cat1.corePlugins.every((p) => p.enabled === true), true);
  assert.equal(cat1.workspaceProfiles.length, 4);
  assert.deepEqual(
    cat1.kernelContributions.tabs.map((tab) => tab.pageKey),
    ['overview', 'playground', 'route', 'tasks', 'stats', 'access', 'mcp'],
  );
  assert.deepEqual(
    cat1.kernelContributions.themes.map((th) => th.id),
    ['dark', 'light'],
  );
  assert.equal(cat1.kernelContributions.commands.length, 7);

  const key = await activeService.rpc('issueKey', { name: 'routing' });
  const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' };
  const base = 'http://127.0.0.1:' + cat1.apiPort;
  const preview = model => fetch(base + '/api/v1-gateway/route-preview?model=' + encodeURIComponent(model), { headers });
  assert.equal((await (await preview('group/demo')).json()).selected, 'demo-http/demo');
  assert.equal(cat1.mcpEnabled, true);
  const mcp = await activeService.rpc('mcpConfig');
  assert.equal(mcp.baseUrl, base);
  assert.equal(mcp.entryPath, join(desktopDir, 'mcp.mjs'));
  assert.equal(mcp.nodePath, process.execPath);
  assert.ok(mcp.tools.some(t => t.name === 'generate_video'));
  const id = 'core.storage';
  const storage = await activeService.rpc('corePluginConfig', { id });
  assert.deepEqual(storage.config, { autoCleanEnabled: true });
  const config = { autoCleanEnabled: false };
  const saved = await activeService.rpc('saveCorePluginConfig', { id, config: { ...config, assetMaxGb: 15 } });
  assert.deepEqual(saved.config, config);
  assert.deepEqual(saved.corePlugins.find(p => p.id === id).config, config);
  for (const invalid of [null, [], { other: true }, { autoCleanEnabled: 'false' }]) {
    await assert.rejects(activeService.rpc('saveCorePluginConfig', { id, config: invalid }), /配置|必须/);
  }
  await activeService.rpc('saveCorePluginConfig', { id: 'core.mcp', config: { exposeVideo: false } });
  const filtered = await activeService.rpc('mcpConfig');
  assert.ok(!filtered.tools.some(t => t.name === 'generate_video'));
  assert.ok(filtered.tools.some(t => t.name === 'generate_image'));

  // 2. toggleCorePlugin 关闭 core.analytics 与 core.routes，验证实时生效
  const t1 = await activeService.rpc('toggleCorePlugin', { id: 'core.analytics', enabled: false });
  assert.equal(t1.id, 'core.analytics');
  assert.equal(t1.enabled, false);
  assert.equal(t1.corePlugins.find((p) => p.id === 'core.analytics')?.enabled, false);

  const t2 = await activeService.rpc('toggleCorePlugin', { id: 'core.routes' });
  assert.equal(t2.id, 'core.routes');
  assert.equal(t2.enabled, false);

  assert.deepEqual(await activeService.rpc('usage'), {
    disabled: true, total: 0, ok: 0, rate: 0, avgMs: 0, byProduct: [], topModels: [], byDay: [],
  });
  const blocked = await fetch(base + '/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model: 'group/demo', messages: [] }),
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).error, '路由策略内置插件已停用，请改用直连模型或重新开启路由策略');
  assert.equal((await preview('group/demo')).status, 403);
  assert.equal((await (await preview('demo-http/demo')).json()).selected, 'demo-http/demo');
  const direct = await fetch(base + '/v1/chat/completions', {
    method: 'POST', headers, body: JSON.stringify({ model: 'demo-http/demo', messages: [{ role: 'user', content: 'test' }] }),
  });
  assert.equal(direct.status, 200);
  assert.equal((await direct.json()).choices[0].message.content, 'direct-ok');
  await activeService.rpc('toggleCorePlugin', { id: 'core.mcp', enabled: false });
  assert.equal((await activeService.rpc('mcpConfig')).enabled, false);
  assert.equal((await activeService.rpc('catalog')).mcpEnabled, false);
  await activeService.rpc('toggleCorePlugin', { id: 'core.mcp', enabled: true });
  const cat2 = await activeService.rpc('catalog');
  assert.equal(cat2.corePlugins.find((p) => p.id === 'core.analytics')?.enabled, false);
  assert.equal(cat2.corePlugins.find((p) => p.id === 'core.routes')?.enabled, false);
  assert.deepEqual(
    cat2.kernelContributions.tabs.map((tab) => tab.pageKey),
    ['overview', 'playground', 'tasks', 'access', 'mcp'],
  );

  // 3. 重启 service.cjs，验证跨重启持久化
  await activeService.stop();
  activeService = await startService(home, join(home, 'missing-plugins'));

  const catAfterRestart = await activeService.rpc('catalog');
  assert.deepEqual(catAfterRestart.corePlugins.map(({ enabled, config, ...def }) => def),
    cat1.corePlugins.map(({ enabled, config, ...def }) => def));
  assert.deepEqual((await activeService.rpc('corePluginConfig', { id })).config, config);
  assert.equal(catAfterRestart.corePlugins.find(p => p.id === 'core.mcp').config.exposeVideo, false);
  assert.equal(catAfterRestart.corePlugins.find((p) => p.id === 'core.analytics')?.enabled, false);
  assert.equal(catAfterRestart.corePlugins.find((p) => p.id === 'core.routes')?.enabled, false);
  assert.equal(catAfterRestart.corePlugins.find((p) => p.id === 'core.overview')?.enabled, true);
  assert.deepEqual(
    catAfterRestart.kernelContributions.tabs.map((tab) => tab.pageKey),
    ['overview', 'playground', 'tasks', 'access', 'mcp'],
  );

  // 4. applyWorkspaceProfile 切换 gateway-minimal 与 full
  const pMinimal = await activeService.rpc('applyWorkspaceProfile', { profileId: 'gateway-minimal' });
  assert.equal(pMinimal.profileId, 'gateway-minimal');
  const minimalEnabled = pMinimal.corePlugins.filter((p) => p.enabled).map((p) => p.id);
  assert.deepEqual(minimalEnabled, ['core.overview', 'core.routes', 'core.access']);

  const catMinimal = await activeService.rpc('catalog');
  assert.deepEqual(
    catMinimal.kernelContributions.tabs.map((tab) => tab.pageKey),
    ['overview', 'route', 'access'],
  );
  assert.deepEqual(
    catMinimal.kernelContributions.themes.map((th) => th.id),
    ['dark', 'light'],
  );

  for (const [profileId, expected] of [
    ['creator-studio', ['core.overview', 'core.playground', 'core.tasks', 'core.storage']],
    ['mcp-developer', ['core.overview', 'core.access', 'core.mcp', 'core.routes', 'core.analytics']],
  ]) {
    const result = await activeService.rpc('applyWorkspaceProfile', { profileId });
    assert.deepEqual(result.corePlugins.filter(p => p.enabled).map(p => p.id).sort(), expected.sort());
    assert.deepEqual((await activeService.rpc('catalog')).registeredThemes.map(t => t.id), ['dark', 'light']);
  }
  const pFull = await activeService.rpc('applyWorkspaceProfile', { profileId: 'full' });
  assert.equal(pFull.profileId, 'full');
  assert.equal(pFull.corePlugins.every((p) => p.enabled === true), true);

  assert.equal((await activeService.rpc('usage', { days: 7 })).disabled, undefined);
  const catFull = await activeService.rpc('catalog');
  assert.deepEqual(
    catFull.kernelContributions.tabs.map((tab) => tab.pageKey),
    ['overview', 'playground', 'route', 'tasks', 'stats', 'access', 'mcp'],
  );

  // 5. 非法 id / profileId 返回明确中文错误
  await assert.rejects(
    activeService.rpc('toggleCorePlugin', { id: 'core.nonexistent' }),
    /未知的内置功能插件/,
  );
  await assert.rejects(
    activeService.rpc('toggleCorePlugin', { id: 'settings' }),
    /未知的内置功能插件/,
  );
  await assert.rejects(
    activeService.rpc('applyWorkspaceProfile', { profileId: 'unknown-profile' }),
    /未知的工作区预设/,
  );

  await activeService.stop();
  activeService = null;

  // 6. 验证既有 plugins / overrides / ext-accounts 数据毫发无损
  const verifyDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  try {
    const readRow = (key) =>
      JSON.parse(String(verifyDb.prepare('SELECT value FROM config WHERE id=?').get(key)?.value || 'null'));
    assert.deepEqual(readRow('plugins'), seedPlugins);
    assert.deepEqual(readRow('overrides'), seedOverrides);
    assert.deepEqual(readRow('ext-accounts/demo-http'), seedExtAccounts);
  } finally {
    verifyDb.close();
  }
});
