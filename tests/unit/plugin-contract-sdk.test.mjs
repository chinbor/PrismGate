import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import test from 'node:test';
import { inspect } from '../../packages/plugin-sdk/check.mjs';
import {
  scanPluginSecurity,
  validateCommandTargets,
  validateHttpRuntimeUrl,
} from '../../packages/plugin-sdk/validation.mjs';
import * as sdk from '../../packages/plugin-sdk/index.mjs';

const root = resolve(import.meta.dirname, '../..');
const cli = resolve(root, 'packages/plugin-sdk/cli.mjs');
const desktopRequire = createRequire(resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadPackages() {
  const out = await build({
    entryPoints: [resolve(root, 'packages/gateway/src/packages.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [resolve(root, 'desktop/node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(pathToFileURL(resolve(root, 'desktop/package.json')).href)}); const __dirname = ${JSON.stringify(resolve(root, 'desktop/dist'))};`,
    },
  });
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'));
}

test('HTTP 地址规则：远程 HTTPS、回环 HTTP、拒绝查询参数', () => {
  assert.equal(validateHttpRuntimeUrl('https://api.example.com/v1/'), 'https://api.example.com/v1');
  assert.equal(validateHttpRuntimeUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
  assert.throws(() => validateHttpRuntimeUrl('http://api.example.com/v1'), /HTTPS/);
  assert.throws(() => validateHttpRuntimeUrl('https://api.example.com/v1?x=1'), /不含凭据和参数/);
});

test('未声明权限的代码插件扫描为 warn，且不会升为 block', () => {
  const report = scanPluginSecurity({ 'index.mjs': 'export default () => ({ ok: true });' }, {});
  assert.equal(report.level, 'warn');
  assert.equal(report.findings[0].message, '未声明权限，将以完整本机权限运行');
});

test('未声明权限的中间件、动态面板和 node-stdio 不写成完整本机权限', () => {
  const files = { 'index.mjs': 'export default () => ({ ok: true });' };
  for (const manifest of [
    { pluginKind: 'middleware', entry: 'index.mjs' },
    { pluginKind: 'panel', entry: 'index.mjs' },
    { adapter: 'node-stdio', entry: 'index.mjs' },
  ]) {
    const report = scanPluginSecurity(files, manifest);
    assert.equal(report.level, 'warn', JSON.stringify(manifest));
    assert.equal(report.findings[0].code, 'UNDECLARED_PERMISSIONS');
    assert.equal(report.findings[0].message, '未声明权限。该插件仍在受限进程中运行，请核对来源后再安装。');
    assert.doesNotMatch(report.findings[0].message, /完整本机权限/);
  }
  const provider = scanPluginSecurity(files, { pluginKind: 'provider', entry: 'index.mjs' });
  assert.equal(provider.findings[0].message, '未声明权限，将以完整本机权限运行');
});

test('命令目标契约：pageKey 与 actionId 互斥，panelId 只能指向本插件面板', () => {
  validateCommandTargets({
    id: 'radar', pluginKind: 'panel', entry: 'index.mjs', panel: { label: '雷达' },
    contributes: { commands: [{ id: 'open', title: '打开', pageKey: 'plugins' }] },
  });
  assert.throws(() => validateCommandTargets({
    id: 'radar', pluginKind: 'theme',
    contributes: { commands: [{ id: 'run', title: '执行', actionId: 'refresh' }] },
  }), /不是动态面板/);
});

test('SDK 运行时导出与类型声明对齐，独立 TypeScript 消费者可编译', async () => {
  const declarations = readFileSync(resolve(root, 'packages/plugin-sdk/index.d.ts'), 'utf8');
  for (const [, name] of declarations.matchAll(/^export function (\w+)/gm)) {
    assert.equal(typeof sdk[name], 'function', name);
  }
  for (const [, name] of declarations.matchAll(/^export const (\w+)/gm)) {
    assert.notEqual(sdk[name], undefined, name);
  }
  assert.equal(typeof sdk.evaluateEntitlement, 'function');
  assert.equal(typeof sdk.formatUnavailableReason, 'function');

  const dir = mkdtempSync(join(tmpdir(), 'pg-sdk-ts-'));
  try {
    const sdkTarget = join(dir, 'node_modules', '@prismgate', 'plugin-sdk');
    mkdirSync(sdkTarget, { recursive: true });
    cpSync(resolve(root, 'packages/plugin-sdk'), sdkTarget, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(dir, 'consumer.ts'), `
      import {
        evaluateEntitlement, formatUnavailableReason, type PluginManifest, type PluginContributions,
      } from '@prismgate/plugin-sdk';
      const commands: PluginContributions['commands'] = [{
        id: 'open', title: '打开', keywords: ['工具'], pageKey: 'plugins',
      }];
      const manifest: PluginManifest = {
        id: 'demo', name: 'Demo', version: '1.0.0', protocolVersion: 1,
        pluginKind: 'theme', panelIcon: 'panel-icon.svg',
        theme: { id: 'demo', name: 'Demo', mode: 'dark', css: '.x{}', effects: { preset: 'none' } },
        panel: { label: '面板', icon: 'star' },
        contributes: { commands },
      };
      evaluateEntitlement({ accountRequired: false });
      formatUnavailableReason('offline');
      void manifest;
    `);
    const tsc = spawnSync(process.execPath, [
      resolve(root, 'desktop/node_modules/typescript/bin/tsc'),
      '--strict', '--module', 'nodenext', '--moduleResolution', 'nodenext',
      '--target', 'es2023', '--noEmit', '--skipLibCheck', 'false',
      '--types', 'node',
      '--typeRoots', resolve(root, 'desktop/node_modules/@types'),
      join(dir, 'consumer.ts'),
    ], { encoding: 'utf8' });
    assert.equal(tsc.status, 0, tsc.stdout + tsc.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('CLI --security / --strict 在扫描 block 时返回非零，脚手架模板可在仓库外校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-cli-'));
  try {
    const created = spawnSync(process.execPath, [cli, 'new', 'safe-web', '--template', 'web', '--dir', join(dir, 'safe-web')], {
      encoding: 'utf8',
    });
    assert.equal(created.status, 0, created.stderr);
    const pluginDir = join(dir, 'safe-web');
    assert.equal(existsSync(join(pluginDir, 'validation.mjs')), true);
    const ok = spawnSync(process.execPath, [cli, 'check', pluginDir, '--strict', '--security'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr + ok.stdout);

    const manifestPath = join(pluginDir, 'prism-plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    delete manifest.permissions;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const warned = spawnSync(process.execPath, [cli, 'check', pluginDir, '--security'], { encoding: 'utf8' });
    assert.equal(warned.status, 0, warned.stderr + warned.stdout);
    assert.match(warned.stderr + warned.stdout, /未声明权限，将以完整本机权限运行/);
    const strictPerms = spawnSync(process.execPath, [cli, 'check', pluginDir, '--strict'], { encoding: 'utf8' });
    assert.notEqual(strictPerms.status, 0);
    manifest.permissions = { filesystem: 'plugin-data', browser: false, network: ['example.com'] };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    writeFileSync(join(pluginDir, 'index.mjs'), 'export default () => eval("1");\n');
    const blocked = spawnSync(process.execPath, [cli, 'check', pluginDir, '--security'], { encoding: 'utf8' });
    assert.notEqual(blocked.status, 0);
    const strictBlocked = spawnSync(process.execPath, [cli, 'check', pluginDir, '--strict'], { encoding: 'utf8' });
    assert.notEqual(strictBlocked.status, 0);

    const themeDir = join(dir, 'theme-demo');
    assert.equal(spawnSync(process.execPath, [cli, 'new', 'theme-demo', '--template', 'theme', '--dir', themeDir]).status, 0);
    const themeManifest = JSON.parse(readFileSync(join(themeDir, 'prism-plugin.json'), 'utf8'));
    assert.equal(themeManifest.theme.tokens['--prism-bg-base'] !== undefined, true);
    assert.equal(themeManifest.theme.tokens['--prism-bg'], undefined);
    inspect(themeDir, { marketStrict: true });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});

test('网关安装接受非 Provider 贡献点，并统一 HTTP 地址规则', async () => {
  const { parsePluginPackage } = await loadPackages();
  const panel = parsePluginPackage({
    package: JSON.stringify({ name: 'ops-panel', version: '1.0.0', prismGate: { manifest: './prism-plugin.json' } }),
    manifest: JSON.stringify({
      id: 'ops-panel', name: 'Ops', version: '1.0.0', protocolVersion: 1, pluginKind: 'panel',
      contributes: { commands: [{ id: 'open', title: '打开', keywords: ['ops'] }] },
      provides: ['panel.ops'], requires: ['catalog'],
      panel: { label: 'Ops', schema: { blocks: [{ type: 'notice', text: 'hi' }] } },
    }),
  });
  assert.equal(panel.pluginKind, 'panel');
  assert.deepEqual(panel.requires, ['catalog']);

  assert.throws(() => parsePluginPackage({
    package: JSON.stringify({ name: 'remote-http', version: '1.0.0', prismGate: { manifest: './prism-plugin.json' } }),
    manifest: JSON.stringify({
      id: 'remote-http', name: 'HTTP', version: '1.0.0', protocolVersion: 1,
      adapter: 'openai-http', capabilities: ['text'],
      runtime: { type: 'openai-http', baseUrl: 'http://api.example.com/v1' },
    }),
  }), /HTTPS/);
  assert.throws(() => parsePluginPackage({
    package: JSON.stringify({ name: 'query-http', version: '1.0.0', prismGate: { manifest: './prism-plugin.json' } }),
    manifest: JSON.stringify({
      id: 'query-http', name: 'HTTP', version: '1.0.0', protocolVersion: 1,
      adapter: 'openai-http', capabilities: ['text'],
      runtime: { type: 'openai-http', baseUrl: 'https://api.example.com/v1?x=1' },
    }),
  }), /参数/);
});

test('plugin-dev check --watch 不会立即退出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-watch-'));
  const pluginDir = join(dir, 'watch-http');
  try {
    assert.equal(spawnSync(process.execPath, [cli, 'new', 'watch-http', '--template', 'http', '--dir', pluginDir]).status, 0);
    const child = spawnSync(process.execPath, [resolve(root, 'scripts/plugin-dev.mjs'), 'check', pluginDir, '--watch'], {
      encoding: 'utf8',
      timeout: 1500,
    });
    assert.equal(child.error?.code, 'ETIMEDOUT');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
});
