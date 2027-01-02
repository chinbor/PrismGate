import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { checkContextIntegrity, loadContextMap, matchDomainsForFiles } from '../../scripts/agent-context.mjs';
import {
  buildResumeReport,
  clearState,
  readState,
  redactState,
  saveState,
} from '../../scripts/agent-state.mjs';

const root = resolve(import.meta.dirname, '../..');
const cliPath = join(root, 'packages/plugin-sdk/cli.mjs');

test('agent-state：检查点读写、HEAD 漂移检测与脱敏导出', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-agent-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  const empty = buildResumeReport(dir, { git: { branch: 'feat/x', head: '1111111', dirty: false, dirtyCount: 0 } });
  assert.equal(empty.found, false);

  saveState(
    dir,
    {
      goal: '验证低干预检查点',
      mode: 'implement',
      scope: ['scripts/'],
      excluded: ['真实付费'],
      userQuotes: ['不要让我一直盯屏'],
      decisions: ['使用 /.cache/agent/'],
      checks: [{ cmd: 'npm run test:unit', status: 'pass' }],
      next: '运行 release:check',
    },
    { git: { branch: 'feat/x', head: '1111111', dirty: false, dirtyCount: 0 } },
  );

  const saved = readState(dir);
  assert.equal(saved.goal, '验证低干预检查点');
  assert.deepEqual(saved.userQuotes, ['不要让我一直盯屏']);

  // 同一 HEAD 且干净 -> 非过期
  const same = buildResumeReport(dir, { git: { branch: 'feat/x', head: '1111111', dirty: false, dirtyCount: 0 } });
  assert.equal(same.found, true);
  assert.equal(same.headDrifted, false);
  assert.equal(same.staleChecks, false);

  // HEAD 变化 -> 自动标为漂移/待复验
  const drifted = buildResumeReport(dir, { git: { branch: 'feat/x', head: '2222222', dirty: false, dirtyCount: 0 } });
  assert.equal(drifted.headDrifted, true);
  assert.equal(drifted.staleChecks, true);
  assert.match(drifted.summary, /HEAD 已漂移/);

  // 脱敏校验
  const redacted = redactState({
    token: 'raw-secret',
    note: 'contact alice@example.com with pgk-1234567890abcdef at C:\\Users\\alice\\repo',
  });
  assert.equal(redacted.token, '[REDACTED]');
  assert.doesNotMatch(redacted.note, /alice@example\.com|pgk-1234567890abcdef|C:\\Users\\alice/);

  assert.equal(clearState(dir), true);
  assert.equal(readState(dir), null);
});

test('agent-context：仓库上下文索引完整性校验与 diff 领域反查', () => {
  const integrity = checkContextIntegrity(root);
  assert.equal(integrity.ok, true, integrity.errors.join('\n'));

  const map = loadContextMap(root);
  const hits = matchDomainsForFiles(map, [
    'packages/plugin-sdk/validation.mjs',
    'packages/gateway/src/routes.ts',
    'desktop/src/pages/PluginAccountsTab.tsx',
  ]);
  const names = hits.map((h) => h.name).sort();
  assert.deepEqual(names, ['desktop', 'gateway', 'protocol']);
});

test('黑盒 SDK CLI：check --json 输出结构化错误码与修复建议', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-check-json-'));
  const target = join(dir, 'bad-http');
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  execFileSync(process.execPath, [cliPath, 'new', 'bad-http', '--template', 'http', '--dir', target], {
    stdio: 'pipe',
  });
  const okOut = execFileSync(process.execPath, [cliPath, 'check', target, '--json'], { encoding: 'utf8' });
  const okJson = JSON.parse(okOut);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.id, 'bad-http');

  // 注入未知字段验证结构化报错
  const mfPath = join(target, 'prism-plugin.json');
  const mf = JSON.parse(readFileSync(mfPath, 'utf8'));
  mf.unknownCustomField = true;
  writeFileSync(mfPath, JSON.stringify(mf, null, 2), 'utf8');

  let failedStdout = '';
  try {
    execFileSync(process.execPath, [cliPath, 'check', target, '--json'], { encoding: 'utf8', stdio: 'pipe' });
    assert.fail('包含未知字段时应校验失败');
  } catch (err) {
    failedStdout = String(err.stdout || '');
  }
  const failJson = JSON.parse(failedStdout);
  assert.equal(failJson.ok, false);
  assert.equal(failJson.error.code, 'PG_MANIFEST_UNKNOWN_FIELD');
  assert.equal(failJson.error.path, 'prism-plugin.json.unknownCustomField');
  assert.ok(Array.isArray(failJson.error.allowed));
  assert.ok(typeof failJson.error.fix === 'string' && failJson.error.fix.length > 0);
});

test('黑盒 SDK Mock Host：prismgate test 离线覆盖 web / panel-dynamic / middleware / http / theme', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-mock-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));

  for (const [id, template] of [
    ['bb-web', 'web'],
    ['bb-panel', 'panel-dynamic'],
    ['bb-mw', 'middleware'],
    ['bb-http', 'http'],
    ['bb-theme', 'theme'],
  ]) {
    const target = join(dir, id);
    execFileSync(process.execPath, [cliPath, 'new', id, '--template', template, '--dir', target], {
      stdio: 'pipe',
    });
    const out = execFileSync(process.execPath, [cliPath, 'test', target, '--strict', '--security', '--json'], {
      encoding: 'utf8',
    });
    const report = JSON.parse(out);
    assert.equal(report.ok, true, `${template} 黑盒契约测试应通过`);
    assert.equal(report.id, id);
    assert.ok(Array.isArray(report.checks) && report.checks.length >= 2);
  }
});
