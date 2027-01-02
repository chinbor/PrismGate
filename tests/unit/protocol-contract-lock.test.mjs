import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  ACCOUNT_PROMPT_EXTRA_KEYS,
  ACCOUNT_PROMPT_EXTRA_TYPES,
  ACCOUNT_PROMPT_KEYS,
  COMMON_MANIFEST_FIELDS,
  PLUGIN_KINDS,
  PROVIDER_DECLARATIVE_FIELDS,
  SYSTEM_EVENTS,
  capabilities,
} from '../../packages/plugin-sdk/validation.mjs';

const root = resolve(import.meta.dirname, '../..');

/**
 * 解析 index.d.ts 中指定顶层 interface 的直接属性名（忽略注释与嵌套大括号内部）。
 */
function extractInterfaceKeys(source, interfaceName) {
  const startMatch = new RegExp(`export\\s+interface\\s+${interfaceName}\\b[^{]*\\{`).exec(source);
  assert.ok(startMatch, `未找到导出接口 ${interfaceName}`);
  let i = startMatch.index + startMatch[0].length;
  let depth = 1;
  let body = '';
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth > 0) body += ch;
    i++;
  }
  // 去掉块注释和行注释，只扫描 depth === 0 的直接成员行
  const cleaned = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const keys = [];
  let innerDepth = 0;
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (innerDepth === 0 && line) {
      const m = /^([a-zA-Z_][a-zA-Z0-9_]*)\??\s*[:(]/.exec(line);
      if (m) keys.push(m[1]);
    }
    for (const ch of rawLine) {
      if (ch === '{') innerDepth++;
      else if (ch === '}') innerDepth--;
    }
  }
  return keys.sort();
}

const CONTRACT_LOCK_MESSAGE =
  '检测到宿主插件协议（protocolVersion: 1）契约快照变更！' +
  '请确认该变更符合 AGENTS.md 的「3 次法则」（至少 2-3 个不同品类插件共同需求、非单产品驱动）且走独立协议升级 PR，再显式更新本契约锁与文档。';

test('协议契约快照锁：validation.mjs 公开协议常量不得静默漂移', () => {
  assert.deepEqual([...PLUGIN_KINDS], ['provider', 'theme', 'panel', 'middleware'], CONTRACT_LOCK_MESSAGE);
  assert.deepEqual(
    [...capabilities],
    ['text', 'image', 'video', 'music', 'speech', 'audio', 'transcribe', 'web', 'build'],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...SYSTEM_EVENTS],
    [
      'account.changed',
      'quota.changed',
      'task.started',
      'task.finished',
      'task.failed',
      'theme.changed',
      'plugin.lifecycle',
    ],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...COMMON_MANIFEST_FIELDS],
    [
      'id',
      'name',
      'family',
      'version',
      'protocolVersion',
      'pluginKind',
      'summary',
      'notices',
      'riskNote',
      'usage',
      'permissions',
      'prerequisites',
      'minHostVersion',
      'configSchema',
      'contributes',
      'provides',
      'requires',
      'optionalDependencies',
      'panelIcon',
    ],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...PROVIDER_DECLARATIVE_FIELDS],
    [
      'contributes',
      'provides',
      'requires',
      'optionalDependencies',
      'accountPrompt',
      'identityMissingHint',
      'creditsDisplay',
      'mediaHosts',
      'tiers',
      'panelIcon',
    ],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...ACCOUNT_PROMPT_KEYS],
    [
      'title',
      'identifierLabel',
      'identifierPlaceholder',
      'syncLabel',
      'labelField',
      'secretField',
      'hideBaseUrl',
      'extraFields',
    ],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...ACCOUNT_PROMPT_EXTRA_TYPES],
    ['string', 'password', 'number', 'boolean', 'select', 'textarea'],
    CONTRACT_LOCK_MESSAGE,
  );
  assert.deepEqual(
    [...ACCOUNT_PROMPT_EXTRA_KEYS],
    ['key', 'label', 'type', 'default', 'options', 'min', 'max', 'step', 'placeholder', 'description', 'optional'],
    CONTRACT_LOCK_MESSAGE,
  );
});

test('协议契约快照锁：SDK index.d.ts 核心契约接口顶层字段冻结受控', () => {
  const dts = readFileSync(join(root, 'packages/plugin-sdk/index.d.ts'), 'utf8');
  const expected = {
    PluginManifest: [
      'accountDriver',
      'accountPrompt',
      'adapter',
      'capabilities',
      'configSchema',
      'contributes',
      'creditsDisplay',
      'entry',
      'family',
      'id',
      'identityMissingHint',
      'mediaHosts',
      'middleware',
      'minHostVersion',
      'name',
      'notices',
      'optionalDependencies',
      'panel',
      'panelIcon',
      'permissions',
      'pluginKind',
      'prerequisites',
      'protocolVersion',
      'provides',
      'requires',
      'riskNote',
      'runtime',
      'service',
      'summary',
      'theme',
      'tiers',
      'usage',
      'version',
    ],
    AccountInfo: [
      'checkedAt',
      'computeUnits',
      'credits',
      'creditsCurrency',
      'creditsLabel',
      'creditsUnit',
      'eligibleGpus',
      'expiresAt',
      'identityMissingHint',
      'metrics',
      'modelCount',
      'note',
      'quotaState',
      'quotas',
      'refreshAt',
      'runtimeCount',
      'source',
      'tier',
      'tiers',
      'tokens',
      'unitsPerHour',
    ],
    AccountRecord: [
      'accountInfo',
      'baseUrl',
      'enabled',
      'id',
      'identity',
      'label',
      'meta',
      'mode',
      'modelCount',
      'modelsUpdatedAt',
      'profileId',
      'status',
      'statusReason',
    ],
    PluginContext: [
      'accounts',
      'config',
      'contributions',
      'lifecycle',
      'manifest',
      'pluginDir',
      'store',
      'webEval',
      'webFetch',
    ],
    PluginExecuteResult: [
      'audio',
      'body',
      'delegateHttp',
      'invalidateModels',
      'keepAliveMs',
      'markSessionFailure',
      'status',
    ],
  };
  for (const [iface, snapshot] of Object.entries(expected)) {
    assert.deepEqual(extractInterfaceKeys(dts, iface), snapshot, `${iface}: ${CONTRACT_LOCK_MESSAGE}`);
  }
});

test('业务领域词棘轮门禁：核心契约接口禁止新增垂直领域专属字段（遗留字段只减不增）', () => {
  const dts = readFileSync(join(root, 'packages/plugin-sdk/index.d.ts'), 'utf8');
  const domainPattern =
    /(?:gpu|vram|cuda|instance|container|workflow|comfy|notebook|ssh|docker|sandbox|imageUuid|applicationUuid|compute|runtime|unitsPerHour)/i;
  // 只减不增的历史兼容字段白名单；严禁往此集合追加新字段！
  const LEGACY_DOMAIN_FIELDS = new Set([
    'PluginManifest.runtime', // 声明式 HTTP 运行时通用配置
    'AccountInfo.computeUnits',
    'AccountInfo.unitsPerHour',
    'AccountInfo.runtimeCount',
    'AccountInfo.eligibleGpus',
    'ModelInfo.computeTier',
  ]);
  const violations = [];
  for (const iface of ['PluginManifest', 'AccountInfo', 'AccountRecord', 'ModelInfo']) {
    for (const key of extractInterfaceKeys(dts, iface)) {
      const qualified = `${iface}.${key}`;
      if (domainPattern.test(key) && !LEGACY_DOMAIN_FIELDS.has(qualified)) {
        violations.push(qualified);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `禁止在宿主协议中新增垂直领域字段，请改用 metrics[] / meta / configSchema / 动态面板：\n${violations.join('\n')}`,
  );
});

test('AI Agent 多平台协作规则入口保持同步指向 AGENTS.md', () => {
  const agents = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /协议冻结|3 次法则/);
  assert.match(agents, /protocol-contract-lock\.test\.mjs/);
  assert.match(agents, /agent:resume/);
  assert.match(agents, /docs\/NOW\.md/);
  assert.match(agents, /PROTOCOL_GAP\.md/);
  for (const file of ['CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md', '.cursor/rules/prismgate.mdc']) {
    assert.equal(existsSync(join(root, file)), true, `缺少 Agent 规则入口 ${file}`);
    const content = readFileSync(join(root, file), 'utf8');
    assert.match(content, /AGENTS\.md/, `${file} 必须引用唯一事实源 AGENTS.md`);
  }
});

test('脚手架 plugin:new 自动生成 AGENTS.md / CLAUDE.md / GEMINI.md 且不污染分发包', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-scaffold-agents-'));
  const target = join(dir, 'sample-box');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  execFileSync(process.execPath, [join(root, 'packages/plugin-sdk/cli.mjs'), 'new', 'sample-box', '--dir', target], {
    stdio: 'pipe',
  });
  for (const file of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
    assert.equal(existsSync(join(target, file)), true, `脚手架未生成 ${file}`);
  }
  const agents = readFileSync(join(target, 'AGENTS.md'), 'utf8');
  assert.match(agents, /protocolVersion: 1/);
  assert.match(agents, /零宿主耦合/);
  assert.match(agents, /PROTOCOL_GAP\.md/);
  const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  assert.equal(pkg.files.includes('AGENTS.md'), false);
  execFileSync(process.execPath, [join(root, 'packages/plugin-sdk/cli.mjs'), 'check', target, '--strict', '--security'], {
    stdio: 'pipe',
  });
});
