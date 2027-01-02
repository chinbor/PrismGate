#!/usr/bin/env node
/**
 * PrismGate 本地 Agent 任务检查点与 30 秒接管工具（仅存 /.cache/agent/，不进 Git）。
 *
 * 用法：
 *   node scripts/agent-state.mjs resume [--task <id>] [--json]
 *   node scripts/agent-state.mjs save [--task <id>] [--file <json-file>] [--goal <text>] [--mode <mode>] [--next <text>]
 *   node scripts/agent-state.mjs export [--task <id>]
 *   node scripts/agent-state.mjs clear [--task <id>]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const SCHEMA_VERSION = 1;
const SAFE_TASK_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_MODES = new Set(['verify', 'fix', 'implement', 'docs', 'release-prep']);

function getGitSnapshot(root) {
  const run = (args) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return '';
    }
  };
  const branch = run(['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown';
  const head = run(['rev-parse', '--short', 'HEAD']) || 'unknown';
  const statusRaw = run(['status', '--short']);
  const dirtyFiles = statusRaw ? statusRaw.split(/\r?\n/).filter(Boolean) : [];
  return { branch, head, dirty: dirtyFiles.length > 0, dirtyCount: dirtyFiles.length, dirtyFiles };
}

export function resolveStatePath(root, taskId) {
  const baseDir = join(resolve(root), '.cache', 'agent');
  if (!taskId) return join(baseDir, 'current.json');
  if (!SAFE_TASK_ID.test(taskId)) {
    throw new Error(`无效的任务 ID: ${taskId}（仅允许字母、数字、点、下划线和连字符）`);
  }
  return join(baseDir, 'tasks', `${taskId}.json`);
}

export function readState(root, { taskId } = {}) {
  const filePath = resolveStatePath(root, taskId);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

export function saveState(root, patch, { taskId, git } = {}) {
  const filePath = resolveStatePath(root, taskId);
  const existing = existsSync(filePath) ? JSON.parse(readFileSync(filePath, 'utf8')) : {};
  const snapshot = git || getGitSnapshot(root);
  const mode = patch.mode ?? existing.mode ?? 'implement';
  if (!VALID_MODES.has(mode)) {
    throw new Error(`无效的任务模式 mode: ${mode}（仅支持 ${[...VALID_MODES].join(' | ')}）`);
  }
  const next = {
    schemaVersion: SCHEMA_VERSION,
    id: taskId || patch.id || existing.id || 'current',
    updatedAt: new Date().toISOString(),
    branch: snapshot.branch,
    head: snapshot.head,
    dirty: snapshot.dirty,
    goal: patch.goal ?? existing.goal ?? '',
    mode,
    scope: Array.isArray(patch.scope) ? patch.scope : existing.scope ?? [],
    excluded: Array.isArray(patch.excluded) ? patch.excluded : existing.excluded ?? [],
    doneWhen: patch.doneWhen ?? existing.doneWhen ?? '',
    authorization: {
      maxNewCost: 0,
      publish: false,
      ...(existing.authorization || {}),
      ...(patch.authorization || {}),
    },
    userQuotes: Array.isArray(patch.userQuotes) ? patch.userQuotes : existing.userQuotes ?? [],
    decisions: Array.isArray(patch.decisions) ? patch.decisions : existing.decisions ?? [],
    assumptions: Array.isArray(patch.assumptions) ? patch.assumptions : existing.assumptions ?? [],
    checks: Array.isArray(patch.checks) ? patch.checks : existing.checks ?? [],
    blockers: Array.isArray(patch.blockers) ? patch.blockers : existing.blockers ?? [],
    pendingExternalActions: Array.isArray(patch.pendingExternalActions)
      ? patch.pendingExternalActions
      : existing.pendingExternalActions ?? [],
    next: patch.next ?? existing.next ?? '',
    stopWhen: patch.stopWhen ?? existing.stopWhen ?? '',
  };
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return { filePath, state: next };
}

export function clearState(root, { taskId } = {}) {
  const filePath = resolveStatePath(root, taskId);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

export function redactText(text) {
  return String(text ?? '')
    .replace(/\b(?:sk|pgk|ghp|gho|ghu|ghs|xoxb|AIza)[-_A-Za-z0-9]{10,}\b/g, '[REDACTED_SECRET]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`]+/gi, '<USER_HOME>')
    .replace(/\/(?:Users|home)\/[^/\s"'`]+/g, '<USER_HOME>');
}

export function redactState(state) {
  if (!state || typeof state !== 'object') return state;
  const walk = (value) => {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (/token|secret|cookie|password|apiKey|authorizationHeader/i.test(k)) {
          out[k] = '[REDACTED]';
        } else {
          out[k] = walk(v);
        }
      }
      return out;
    }
    return value;
  };
  return walk(state);
}

export function buildResumeReport(root, { taskId, git } = {}) {
  const snapshot = git || getGitSnapshot(root);
  const state = readState(root, { taskId });
  if (!state) {
    return {
      found: false,
      git: snapshot,
      headDrifted: false,
      staleChecks: false,
      summary: [
        '## Agent 30 秒恢复报告',
        `- Git：分支 \`${snapshot.branch}\` · HEAD \`${snapshot.head}\` · 工作区${snapshot.dirty ? `有 ${snapshot.dirtyCount} 处变更` : '干净'}`,
        '- 本机检查点：无活跃任务（`/.cache/agent/current.json` 不存在）',
        '- 建议下一步：阅读 `docs/NOW.md` 与 `AGENTS.md`，开工后用 `npm run agent:state -- save` 记录任务信封。',
      ].join('\n'),
    };
  }

  const headDrifted = Boolean(state.head && snapshot.head && state.head !== snapshot.head);
  const staleChecks = headDrifted || snapshot.dirty;
  const lines = [
    '## Agent 30 秒恢复报告',
    `- Git：分支 \`${snapshot.branch}\` · HEAD \`${snapshot.head}\` · 工作区${snapshot.dirty ? `有 ${snapshot.dirtyCount} 处变更` : '干净'}`,
    `- 检查点：\`${state.id}\` · 更新于 ${state.updatedAt} · 记录 HEAD \`${state.head}\`${headDrifted ? ' **[HEAD 已漂移，历史检查待复验]**' : ''}`,
    `- 目标（${state.mode}）：${state.goal || '未填写'}`,
  ];
  if (state.scope?.length) lines.push(`- 范围：${state.scope.join(', ')}`);
  if (state.excluded?.length) lines.push(`- 排除项：${state.excluded.join(', ')}`);
  lines.push(
    `- 授权边界：maxNewCost=${state.authorization?.maxNewCost ?? 0}, publish=${Boolean(state.authorization?.publish)}`,
  );
  if (state.userQuotes?.length) {
    lines.push('- 用户原话（含纠正）：');
    for (const q of state.userQuotes) lines.push(`  - ${q}`);
  }
  if (state.decisions?.length) {
    lines.push('- 已确认决定：');
    for (const d of state.decisions) lines.push(`  - ${d}`);
  }
  if (state.assumptions?.length) {
    lines.push('- 可逆假设：');
    for (const a of state.assumptions) lines.push(`  - ${a}`);
  }
  if (state.checks?.length) {
    lines.push(`- 已跑检查${staleChecks ? '（代码已变动，须复验）' : ''}：`);
    for (const c of state.checks) {
      lines.push(`  - ${typeof c === 'string' ? c : `${c.cmd}: ${c.status}${c.note ? ` (${c.note})` : ''}`}`);
    }
  }
  if (state.blockers?.length) {
    lines.push('- 当前阻塞：');
    for (const b of state.blockers) lines.push(`  - ${b}`);
  }
  if (state.pendingExternalActions?.length) {
    lines.push('- 外部未决请求（禁止盲目重提，须先查状态）：');
    for (const p of state.pendingExternalActions) lines.push(`  - ${typeof p === 'string' ? p : JSON.stringify(p)}`);
  }
  if (state.next) lines.push(`- 下一可执行动作：${state.next}`);
  if (state.stopWhen) lines.push(`- 停止条件：${state.stopWhen}`);

  return {
    found: true,
    git: snapshot,
    state,
    headDrifted,
    staleChecks,
    summary: lines.join('\n'),
  };
}

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'resume', flags };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '..');
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const taskId = typeof flags.task === 'string' ? flags.task : undefined;

  if (command === 'resume') {
    const report = buildResumeReport(root, { taskId });
    console.log(flags.json ? JSON.stringify(report, null, 2) : report.summary);
  } else if (command === 'save') {
    let payload = {};
    if (typeof flags.file === 'string') {
      payload = JSON.parse(readFileSync(resolve(flags.file), 'utf8'));
    } else if (typeof flags.json === 'string') {
      payload = JSON.parse(flags.json);
    }
    if (typeof flags.goal === 'string') payload.goal = flags.goal;
    if (typeof flags.mode === 'string') payload.mode = flags.mode;
    if (typeof flags.next === 'string') payload.next = flags.next;
    if (typeof flags.stopWhen === 'string') payload.stopWhen = flags.stopWhen;
    if (typeof flags.doneWhen === 'string') payload.doneWhen = flags.doneWhen;
    const { filePath, state } = saveState(root, payload, { taskId });
    console.log(`已保存本机检查点：${filePath}（HEAD=${state.head}，mode=${state.mode}）`);
  } else if (command === 'export') {
    const report = buildResumeReport(root, { taskId });
    const safe = redactState(report.state || {});
    console.log(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          git: report.git,
          headDrifted: report.headDrifted,
          state: safe,
        },
        null,
        2,
      ),
    );
  } else if (command === 'clear') {
    const removed = clearState(root, { taskId });
    console.log(removed ? '已清理本机任务检查点。' : '当前无活跃任务检查点。');
  } else {
    console.error('用法: node scripts/agent-state.mjs <resume|save|export|clear> [--task <id>] [--json]');
    process.exitCode = 1;
  }
}
