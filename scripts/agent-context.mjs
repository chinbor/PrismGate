#!/usr/bin/env node
/**
 * PrismGate 上下文发现与防漂移校验脚本。
 *
 * 用法：
 *   node scripts/agent-context.mjs                 # 列出全部领域
 *   node scripts/agent-context.mjs <domain>        # 查看指定领域必读文档、测试与审查项
 *   node scripts/agent-context.mjs --changed       # 根据当前 git diff 反查受影响领域与必跑测试
 *   node scripts/agent-context.mjs --check         # CI 硬校验：路径存在性、NOW.md 版本、verify:plugins 覆盖率、文档无宿主源码链接
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function loadContextMap(root) {
  const file = join(resolve(root), 'scripts', 'context-map.json');
  return JSON.parse(readFileSync(file, 'utf8'));
}

function normalizeRel(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

export function matchDomainsForFiles(contextMap, changedFiles) {
  const normalized = changedFiles.map(normalizeRel).filter(Boolean);
  const matched = [];
  for (const [name, domain] of Object.entries(contextMap.domains || {})) {
    const hits = [];
    for (const file of normalized) {
      const hit = (domain.sources || []).some((src) => {
        const s = normalizeRel(src);
        return s.endsWith('/') ? file.startsWith(s) : file === s;
      });
      if (hit) hits.push(file);
    }
    if (hits.length > 0) {
      matched.push({ name, hits, ...domain });
    }
  }
  return matched;
}

export function getChangedFiles(root) {
  const run = (args) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  const tracked = run(['diff', '--name-only', 'HEAD']);
  const staged = run(['diff', '--cached', '--name-only']);
  const untracked = run(['ls-files', '--others', '--exclude-standard']);
  return Array.from(new Set([...tracked, ...staged, ...untracked])).sort();
}

export function checkContextIntegrity(root) {
  const absRoot = resolve(root);
  const map = loadContextMap(absRoot);
  const errors = [];
  const pkg = JSON.parse(readFileSync(join(absRoot, 'package.json'), 'utf8'));
  const scripts = pkg.scripts || {};

  for (const [domainName, domain] of Object.entries(map.domains || {})) {
    for (const field of ['sources', 'read', 'tests']) {
      for (const rel of domain[field] || []) {
        const target = join(absRoot, rel);
        if (!existsSync(target)) {
          errors.push(`context-map.json [${domainName}.${field}] 引用了不存在的路径: ${rel}`);
        }
      }
    }
    for (const cmd of domain.commands || []) {
      const m = /^npm run ([a-z0-9:_-]+)/i.exec(cmd.trim());
      if (m && !Object.hasOwn(scripts, m[1])) {
        errors.push(`context-map.json [${domainName}.commands] 引用了不存在的 npm script: ${m[1]}`);
      }
    }
  }

  // 校验 verify:plugins 覆盖所有必需的插件契约与安全门禁测试
  const verifyCmd = String(scripts['verify:plugins'] || '');
  for (const testRel of map.requiredVerifyPluginTests || []) {
    if (!existsSync(join(absRoot, testRel))) {
      errors.push(`requiredVerifyPluginTests 指向不存在的测试文件: ${testRel}`);
    }
    if (!verifyCmd.includes(testRel)) {
      errors.push(`package.json 的 verify:plugins 遗漏了必需测试: ${testRel}`);
    }
  }

  // 校验 docs/NOW.md 存在、篇幅受控且同步当前源码版本
  const nowPath = join(absRoot, 'docs', 'NOW.md');
  if (!existsSync(nowPath)) {
    errors.push('缺少一页现状入口 docs/NOW.md');
  } else {
    const nowText = readFileSync(nowPath, 'utf8');
    const lineCount = nowText.split(/\r?\n/).length;
    if (lineCount > 80) {
      errors.push(`docs/NOW.md 共 ${lineCount} 行，超过 80 行硬上限，请保持精简`);
    }
    if (!nowText.includes(pkg.version)) {
      errors.push(`docs/NOW.md 未包含当前 package.json 版本号 ${pkg.version}`);
    }
  }

  // 校验面向外部开发者的文档不得反向链接宿主内部源码实现
  for (const rule of map.forbiddenDocHostLinks || []) {
    const docPath = join(absRoot, rule.doc);
    if (!existsSync(docPath)) {
      errors.push(`forbiddenDocHostLinks 指向不存在的文档: ${rule.doc}`);
      continue;
    }
    const content = readFileSync(docPath, 'utf8');
    for (const pattern of rule.patterns || []) {
      if (content.includes(pattern)) {
        errors.push(`文档 ${rule.doc} 不应引用宿主内部源码路径 "${pattern}"，请改引 packages/plugin-sdk/CONTRACT.md`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function formatDomain(name, domain, hits) {
  const lines = [`### [${name}] ${domain.summary}`];
  if (hits?.length) lines.push(`- 命中改动：${hits.join(', ')}`);
  if (domain.read?.length) lines.push(`- 必读文档：${domain.read.join(', ')}`);
  if (domain.tests?.length) lines.push(`- 关联测试：${domain.tests.join(', ')}`);
  if (domain.commands?.length) lines.push(`- 推荐命令：${domain.commands.join(' ; ')}`);
  if (domain.review?.length) {
    lines.push('- 语义审查要点：');
    for (const item of domain.review) lines.push(`  - ${item}`);
  }
  return lines.join('\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(import.meta.dirname, '..');
  const args = process.argv.slice(2);

  if (args.includes('--check')) {
    const result = checkContextIntegrity(root);
    if (!result.ok) {
      console.error('✖ 上下文索引校验失败：');
      for (const err of result.errors) console.error('  - ' + err);
      process.exitCode = 1;
    } else {
      console.log('✔ 上下文索引校验通过（context-map.json / NOW.md / verify:plugins / 黑盒文档边界）');
    }
  } else if (args.includes('--changed')) {
    const map = loadContextMap(root);
    const changed = getChangedFiles(root);
    if (changed.length === 0) {
      console.log('当前工作区无未提交改动。');
    } else {
      const matched = matchDomainsForFiles(map, changed);
      console.log(`检测到 ${changed.length} 个改动文件，命中 ${matched.length} 个领域：\n`);
      if (matched.length === 0) {
        console.log('未命中特定核心领域（普通文档/测试改动按需跑 npm run test:unit 即可）。');
      } else {
        for (const item of matched) {
          console.log(formatDomain(item.name, item, item.hits) + '\n');
        }
      }
    }
  } else if (args[0] && !args[0].startsWith('-')) {
    const map = loadContextMap(root);
    const name = args[0];
    const domain = map.domains?.[name];
    if (!domain) {
      console.error(`未知领域 "${name}"，可用领域：${Object.keys(map.domains || {}).join(', ')}`);
      process.exitCode = 1;
    } else {
      console.log(formatDomain(name, domain));
    }
  } else {
    const map = loadContextMap(root);
    console.log('可用上下文领域（运行 `npm run context -- <领域>` 或 `npm run context -- --changed`）：');
    for (const [name, domain] of Object.entries(map.domains || {})) {
      console.log(`  - ${name}: ${domain.summary}`);
    }
  }
}
