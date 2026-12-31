import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { inspect } from '../../packages/plugin-sdk/check.mjs';
import {
  PLUGIN_KINDS,
  validatePanelContribution,
  validatePanelSchema,
  validatePluginKind,
  validateThemeContribution,
  validateThemeTokens,
} from '../../packages/plugin-sdk/validation.mjs';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');

async function startService(home) {
  const proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'test',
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

test('validatePluginKind 与 PLUGIN_KINDS 校验', () => {
  assert.deepEqual(PLUGIN_KINDS, ['provider', 'theme', 'panel', 'middleware']);
  assert.equal(validatePluginKind(undefined), 'provider');
  assert.equal(validatePluginKind(null), 'provider');
  assert.equal(validatePluginKind(''), 'provider');
  assert.equal(validatePluginKind('theme'), 'theme');
  assert.equal(validatePluginKind('panel'), 'panel');
  assert.equal(validatePluginKind('middleware'), 'middleware');
  assert.throws(() => validatePluginKind('unknown-kind'), /pluginKind 无效/);
});

test('validateThemeTokens：零 XSS 白名单拦截危险 CSS，放行合法 --prism-* 令牌', () => {
  const valid = validateThemeTokens({
    '--prism-bg-base': ' #0d1117 ',
    '--prism-accent': '#58a6ff',
    '--prism-surface-1': 'rgba(22, 27, 34, 0.92)',
  });
  assert.deepEqual(valid, {
    '--prism-bg-base': '#0d1117',
    '--prism-accent': '#58a6ff',
    '--prism-surface-1': 'rgba(22, 27, 34, 0.92)',
  });

  // 危险 CSS 载荷全部拦截
  const maliciousValues = [
    'url(https://evil.example/x.png)',
    'URL (https://evil.example/x.png)',
    'expression(alert(1))',
    '@import "https://evil.example/a.css"',
    'javascript:alert(1)',
    '#fff; background: red',
    '#fff } body { color: red',
    '<script>alert(1)</script>',
    '#fff\ncolor: red',
    '#fff\rcolor: red',
  ];
  for (const val of maliciousValues) {
    assert.throws(
      () => validateThemeTokens({ '--prism-accent': val }),
      /不安全的 CSS/,
      `应拦截恶意值: ${val}`,
    );
  }

  // 非 --prism-* 键拦截
  assert.throws(() => validateThemeTokens({ '--accent': '#fff' }), /仅允许 --prism-/);
  assert.throws(() => validateThemeTokens({ color: '#fff' }), /仅允许 --prism-/);
  assert.throws(() => validateThemeTokens({ '--prism-BadCase': '#fff' }), /仅允许 --prism-/);

  // 空对象、超长值、超多键拦截
  assert.throws(() => validateThemeTokens({}), /不能为空对象/);
  assert.throws(() => validateThemeTokens({ '--prism-bg': 'a'.repeat(121) }), /不超过 120/);
  const tooMany = {};
  for (let i = 0; i < 81; i++) tooMany[`--prism-tok-${i}`] = '#111';
  assert.throws(() => validateThemeTokens(tooMany), /最多允许定义 80 个变量/);
});

test('validateThemeContribution：校验 id / name / mode / tokens', () => {
  const checked = validateThemeContribution({
    id: 'midnight-ocean',
    name: '午夜深海',
    mode: 'dark',
    tokens: { '--prism-bg-base': '#08101c', '--prism-accent': '#38bdf8' },
  });
  assert.equal(checked.id, 'midnight-ocean');
  assert.equal(checked.mode, 'dark');
  assert.equal(checked.tokens['--prism-accent'], '#38bdf8');

  assert.throws(
    () => validateThemeContribution({ id: 'Bad_Id', name: 'X', mode: 'dark', tokens: { '--prism-a': '#111' } }),
    /id 格式无效/,
  );
  assert.throws(
    () => validateThemeContribution({ id: 'ok-id', name: 'X', mode: 'sepia', tokens: { '--prism-a': '#111' } }),
    /仅支持 dark 或 light/,
  );
});

test('validatePanelSchema & validatePanelContribution：放行 5 种声明式块并拒绝非法块与超限字段', () => {
  const validPanel = validatePanelContribution({
    label: '系统看板',
    group: 'extensions',
    order: 20,
    schema: {
      title: '插件概览面板',
      subtitle: '纯声明式零脚本 UI',
      blocks: [
        {
          type: 'stats',
          items: [
            { label: '活跃任务', value: '3', hint: '运行中' },
            { label: '成功率', value: '99.2%' },
          ],
        },
        { type: 'notice', tone: 'info', text: '所有数据均在本地处理' },
        {
          type: 'kv',
          title: '连接信息',
          items: [{ key: 'Endpoint', value: 'http://127.0.0.1:18998', copyable: true }],
        },
        {
          type: 'table',
          title: '最近记录',
          columns: ['时间', '状态'],
          rows: [
            ['12:00', 'OK'],
            ['12:05', 'OK'],
          ],
        },
        { type: 'markdown', content: '## 使用说明\n- 无原生脚本注入\n- 完全声明式渲染' },
      ],
    },
  });
  assert.equal(validPanel.label, '系统看板');
  assert.equal(validPanel.group, 'extensions');
  assert.equal(validPanel.order, 20);
  assert.equal(validPanel.schema.blocks.length, 5);

  // 非法块类型
  assert.throws(
    () => validatePanelSchema({ blocks: [{ type: 'html', content: '<script>alert(1)</script>' }] }),
    /不支持的面板块类型/,
  );
  assert.throws(
    () => validatePanelSchema({ blocks: [{ type: 'iframe', src: 'https://evil.example' }] }),
    /不支持的面板块类型/,
  );
  // 空 blocks 与超限 blocks
  assert.throws(() => validatePanelSchema({ blocks: [] }), /1-24 个声明式块/);
  assert.throws(
    () =>
      validatePanelSchema({
        blocks: Array.from({ length: 25 }, (_, i) => ({ type: 'notice', text: `n-${i}` })),
      }),
    /1-24 个声明式块/,
  );
  // markdown 超长
  assert.throws(
    () => validatePanelSchema({ blocks: [{ type: 'markdown', content: 'x'.repeat(16385) }] }),
    /不超过 16384 字符/,
  );
  // 非法 notice tone 与非法 panel group
  assert.throws(
    () => validatePanelSchema({ blocks: [{ type: 'notice', tone: 'danger', text: 'bad' }] }),
    /tone 仅支持/,
  );
  assert.throws(
    () =>
      validatePanelContribution({
        label: '测试',
        group: 'root',
        schema: { blocks: [{ type: 'notice', text: 'ok' }] },
      }),
    /group 仅支持/,
  );
});

test('SDK inspect() 支持 theme 与 panel 声明式插件目录校验', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-sdk-kinds-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const tDir = mkdtempSync(join(dir, 'theme-'));
  writeFileSync(
    join(tDir, 'package.json'),
    JSON.stringify({ name: 'prismgate-theme-ocean', version: '1.0.0', prismGate: { manifest: './prism-plugin.json' } }),
  );
  writeFileSync(
    join(tDir, 'prism-plugin.json'),
    JSON.stringify({
      id: 'theme-ocean',
      name: '深海主题',
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'theme',
      theme: {
        id: 'ocean-dark',
        name: '深海暗色',
        mode: 'dark',
        tokens: { '--prism-bg-base': '#0a192f', '--prism-accent': '#64ffda' },
      },
    }),
  );
  const themeInspected = inspect(tDir);
  assert.equal(themeInspected.pluginKind, 'theme');
  assert.equal(themeInspected.security.level, 'pass');
  assert.equal(themeInspected.theme.id, 'ocean-dark');

  const pDir = mkdtempSync(join(dir, 'panel-'));
  writeFileSync(
    join(pDir, 'package.json'),
    JSON.stringify({ name: 'prismgate-panel-status', version: '1.0.0', prismGate: { manifest: './prism-plugin.json' } }),
  );
  writeFileSync(
    join(pDir, 'prism-plugin.json'),
    JSON.stringify({
      id: 'panel-status',
      name: '状态面板',
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'panel',
      panel: {
        label: '状态',
        group: 'extensions',
        order: 15,
        schema: {
          title: '运行状态',
          blocks: [{ type: 'notice', tone: 'success', text: '一切正常' }],
        },
      },
    }),
  );
  const panelInspected = inspect(pDir);
  assert.equal(panelInspected.pluginKind, 'panel');
  assert.equal(panelInspected.security.level, 'pass');
  assert.equal(panelInspected.panel.label, '状态');
});

test('service.cjs 端到端：安装/切换/卸载纯声明式 theme 与 panel 插件，零账号破坏', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-ext-kinds-e2e-'));
  let svc = null;

  t.after(async () => {
    if (svc) {
      await svc.stop();
      svc = null;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  // 预埋既有账号数据，确保整个 theme/panel 生命周期零破坏
  const seedAccounts = [
    { id: 'acc-keep', label: 'Important Account', apiKey: 'sk-keep-9999', enabled: true },
  ];
  const seedDb = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    seedDb.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
    seedDb.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run('ext-accounts/demo-keep', JSON.stringify(seedAccounts));
  } finally {
    seedDb.close();
  }

  svc = await startService(home);

  // 1. 预览并安装纯声明式 theme 插件
  const themePkg = JSON.stringify({
    name: 'prismgate-theme-nordic',
    version: '1.0.0',
    prismGate: { manifest: './prism-plugin.json' },
  });
  const themeManifest = JSON.stringify({
    id: 'theme-nordic',
    name: '北欧极光主题',
    version: '1.0.0',
    protocolVersion: 1,
    pluginKind: 'theme',
    theme: {
      id: 'nordic-dark',
      name: '北欧暗色',
      mode: 'dark',
      tokens: {
        '--prism-bg-base': '#2e3440',
        '--prism-accent': '#88c0d0',
      },
    },
  });
  const themePreview = await svc.rpc('preview', {
    kind: 'folder',
    package: themePkg,
    manifest: themeManifest,
  });
  assert.equal(themePreview.item.pluginKind, 'theme');
  assert.equal(themePreview.item.securityReport.level, 'pass');
  assert.deepEqual(themePreview.item.securityReport.findings, []);

  await svc.rpc('install', { ticket: themePreview.ticket });

  const catAfterTheme = await svc.rpc('catalog');
  const installedTheme = catAfterTheme.registeredThemes.find((x) => x.id === 'nordic-dark');
  assert.ok(installedTheme, 'catalog.registeredThemes 应包含已安装的 theme 插件');
  assert.equal(installedTheme.builtin, false);
  assert.equal(installedTheme.pluginId, 'theme-nordic');
  assert.equal(installedTheme.tokens['--prism-accent'], '#88c0d0');

  // 2. 通过 settings 持久化 themeId，再清空回退
  await svc.rpc('settings', { refresh: 10, start: 1, theme: 'dark', themeId: 'nordic-dark' });
  const catWithThemeId = await svc.rpc('catalog');
  assert.equal(catWithThemeId.settings.themeId, 'nordic-dark');

  await svc.rpc('settings', { refresh: 10, start: 1, theme: 'dark', themeId: '' });
  const catClearedThemeId = await svc.rpc('catalog');
  assert.equal(catClearedThemeId.settings.themeId, undefined);

  // 3. 卸载 theme 插件 → 从 registeredThemes 消失
  await svc.rpc('uninstall', { id: 'theme-nordic' });
  const catAfterThemeUninstall = await svc.rpc('catalog');
  assert.equal(
    catAfterThemeUninstall.registeredThemes.some((x) => x.id === 'nordic-dark'),
    false,
  );
  // 内置 dark / light 主题仍在
  assert.ok(catAfterThemeUninstall.registeredThemes.some((x) => x.id === 'dark' && x.builtin === true));

  // 4. 预览并安装纯声明式 panel 插件
  const panelPkg = JSON.stringify({
    name: 'prismgate-panel-ops',
    version: '1.0.0',
    prismGate: { manifest: './prism-plugin.json' },
  });
  const panelManifest = JSON.stringify({
    id: 'panel-ops',
    name: '运维状态板',
    version: '1.0.0',
    protocolVersion: 1,
    pluginKind: 'panel',
    panel: {
      label: '运维板',
      group: 'extensions',
      order: 10,
      schema: {
        title: '本地服务指标',
        blocks: [
          { type: 'stats', items: [{ label: '节点数', value: '1' }] },
          { type: 'notice', tone: 'success', text: '服务运行正常' },
        ],
      },
    },
  });
  const panelPreview = await svc.rpc('preview', {
    kind: 'folder',
    package: panelPkg,
    manifest: panelManifest,
  });
  assert.equal(panelPreview.item.pluginKind, 'panel');
  assert.equal(panelPreview.item.securityReport.level, 'pass');

  await svc.rpc('install', { ticket: panelPreview.ticket });

  const catAfterPanel = await svc.rpc('catalog');
  const installedPanel = catAfterPanel.registeredPanels.find((p) => p.id === 'panel-ops');
  assert.ok(installedPanel, 'catalog.registeredPanels 应包含已安装的 panel 插件');
  assert.equal(installedPanel.label, '运维板');
  assert.equal(installedPanel.group, 'extensions');
  assert.equal(installedPanel.order, 10);
  assert.equal(installedPanel.schema.blocks.length, 2);

  // 5. 停用 panel → 从 registeredPanels 消失；重新启用 → 恢复
  await svc.rpc('toggle', { id: 'panel-ops' });
  const catPanelDisabled = await svc.rpc('catalog');
  assert.equal(
    catPanelDisabled.registeredPanels.some((p) => p.id === 'panel-ops'),
    false,
  );

  await svc.rpc('toggle', { id: 'panel-ops' });
  const catPanelReenabled = await svc.rpc('catalog');
  assert.equal(
    catPanelReenabled.registeredPanels.some((p) => p.id === 'panel-ops'),
    true,
  );

  // 6. 卸载 panel → 清理干净
  await svc.rpc('uninstall', { id: 'panel-ops' });
  const catPanelUninstalled = await svc.rpc('catalog');
  assert.equal(
    catPanelUninstalled.registeredPanels.some((p) => p.id === 'panel-ops'),
    false,
  );

  await svc.stop();
  svc = null;

  // 7. 验证既有账号数据毫发无损
  const verifyDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  try {
    const saved = JSON.parse(
      String(verifyDb.prepare('SELECT value FROM config WHERE id=?').get('ext-accounts/demo-keep')?.value || 'null'),
    );
    assert.deepEqual(saved, seedAccounts);
  } finally {
    verifyDb.close();
  }
});

test('fetch-official-plugins.mjs：语法检查与 --help 正常输出', () => {
  const scriptPath = resolve(root, 'scripts/fetch-official-plugins.mjs');
  execFileSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
  const helpOutput = execFileSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.match(helpOutput, /PrismGate 官方插件签名拉取器/);
  assert.match(helpOutput, /--dry-run/);
});
