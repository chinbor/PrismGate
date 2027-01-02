import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const roots = ['desktop/src', 'packages/gateway/src', 'packages/plugin-sdk', 'packages/ui/src', 'scripts'];
const googleAdapter = 'packages/plugin-sdk/google-web.mjs';
const pluginIds = [
  'autodl', 'colab', 'muse', 'grok', 'flow', 'flowmusic', 'gemini', 'aistudio', 'vids', 'quota-radar', 'webhook-alerts',
  'grok-build', 'tokyo-night-studio',
];

// 检查完整字面量，覆盖正反向比较、switch、集合查找和按 ID 建表，避免误报 OAuth Device Flow 等描述。
const pluginLiteral = new RegExp("(['\"`])(?:" + pluginIds.join('|') + ")\\1", 'gi');
const pluginKey = new RegExp('(?:[{,]\\s*|\\.)(?:' + pluginIds.join('|') + ')\\b(?=\\s*:|[.?(\\[])', 'gi');
const googleFamily = /(['"`])google\1/gi;
const vendorDomain = /\b(?:[\w-]+\.google|(?:google|googleusercontent|googleapis|gstatic|gmail|autodl|grok)\.com|x\.ai)\b/gi;
const googleSelector = /WIZ_global_data|Google (?:Account:|账号|帐号)|ms-(?:account|user)-menu|account-menu-button/gi;

function sourceFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') files.push(...sourceFiles(full));
    } else if (/\.(?:[cm]?[jt]sx?|json|css|html)$/i.test(entry.name)) {
      files.push(relative(root, full).replaceAll('\\', '/'));
    }
  }
  return files;
}

function violations(file, source) {
  const rules = [
    ['插件 ID 字面量', pluginLiteral],
    ['插件 ID 映射', pluginKey],
    ['Google family 特判', googleFamily],
  ];
  if (file !== googleAdapter) {
    rules.push(['厂商域名', vendorDomain], ['Google 页面选择器', googleSelector]);
  }
  if (
    file === 'packages/plugin-sdk/web-provider.mjs' ||
    file === 'packages/plugin-sdk/instantiate.mjs' ||
    file === 'packages/plugin-sdk/index.mjs'
  ) {
    rules.push(['通用底座引用厂商适配器', /google-web|googleIdentity|currentGoogleIdentity|buildSapisidAuth/g]);
  }
  const findings = [];
  // 同时检查正则表达式中的转义域名。
  const normalized = source.replaceAll('\\.', '.');
  for (const [reason, pattern] of rules) {
    for (const match of normalized.matchAll(pattern)) {
      const line = normalized.slice(0, match.index).split('\n').length;
      findings.push(`${file}:${line}: ${reason} ${match[0]}`);
    }
  }
  return findings;
}

test('桌面端不得恢复 compat 过渡目录', () => {
  assert.equal(existsSync(join(root, 'desktop/src/compat')), false, '请删除 desktop/src/compat 并改用插件声明');
});

test('桌面、网关与 SDK 的全部源码不得硬编码插件特判、厂商域名或专属选择器', () => {
  const files = roots.flatMap((dir) => {
    const targets = sourceFiles(join(root, dir));
    assert.ok(targets.length, `未找到 ${dir} 源码`);
    return targets;
  });
  files.push(...readdirSync(join(root, 'desktop')).filter(name => name.endsWith('.mjs')).map(name => 'desktop/' + name),
    'desktop/mcp-tools.json');
  for (const entry of readdirSync(join(root, 'plugins'), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith('core-')) files.push(...sourceFiles(join(root, 'plugins', entry.name)));
  }
  assert.ok(files.includes('packages/plugin-sdk/web-provider.mjs'));
  const findings = files.flatMap((file) => violations(file, readFileSync(join(root, file), 'utf8')));
  assert.deepEqual(findings, [], `零耦合门禁未通过：\n${findings.join('\n')}`);
});

test('门禁覆盖反向比较、集合、映射及转义域名，适配器只豁免域名和选择器', () => {
  const core = 'packages/plugin-sdk/web-provider.mjs';
  for (const id of pluginIds) assert.ok(violations(core, `if (id === '${id}') {}`).length);
  for (const source of [
    '"flowmusic" !== value', 'case `quota-radar`:', "['webhook-alerts'].includes(id)", '{ grok: true }',
    "p?.family === 'Google'", "'Google' == p.family", '/labs\\.google/i', 'https://flow-content.google/',
    '*.googleusercontent.com', 'accounts.google.com', 'window.WIZ_global_data',
  ]) assert.ok(violations(core, source).length, source);
  assert.deepEqual(violations(googleAdapter, 'accounts.google.com window.WIZ_global_data'), []);
  assert.ok(violations(googleAdapter, "id === 'flow'").length);
  assert.deepEqual(violations(core, "'OAuth Device Flow' + workflow.id"), []);
});
