import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const desktopSrc = resolve(root, 'desktop/src');
const compatDir = resolve(desktopSrc, 'compat');

const PLUGIN_IDS = ['autodl', 'colab', 'muse', 'grok', 'flow', 'gemini', 'aistudio', 'vids'];
const PLUGIN_ID_COMPARE_RE = new RegExp(
  String.raw`(?:===|!==|==|!=)\s*['"](?:${PLUGIN_IDS.join('|')})['"]|['"](?:${PLUGIN_IDS.join('|')})['"]\s*(?:===|!==|==|!=)`,
  'g',
);
const GOOGLE_FAMILY_RE = /family\s*(?:===|!==|==|!=)\s*['"]Google['"]|['"]Google['"]\s*(?:===|!==|==|!=)\s*[\w.]*family/g;

function walk(dir, files = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (resolve(full) === compatDir) continue;
      walk(full, files);
      continue;
    }
    if (/\.(tsx?|jsx?)$/.test(name)) files.push(full);
  }
  return files;
}

function collectScanTargets() {
  return [
    resolve(desktopSrc, 'index.tsx'),
    ...walk(resolve(desktopSrc, 'pages')),
    ...walk(resolve(desktopSrc, 'modals')),
  ].filter((file) => !file.startsWith(compatDir));
}

test('宿主 UI 主干不得出现具体插件 ID 或 Google family 特判', () => {
  const files = collectScanTargets();
  assert.ok(files.length > 0, '未找到需要扫描的桌面端 UI 源码');
  assert.ok(
    files.every((file) => !file.includes(`${join('desktop', 'src', 'compat')}`)),
    '扫描范围必须排除 desktop/src/compat/',
  );

  const findings = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    const rel = relative(root, file).replaceAll('\\', '/');
    for (const match of source.matchAll(PLUGIN_ID_COMPARE_RE)) {
      findings.push(`${rel}: 插件 ID 特判 ${match[0]}`);
    }
    for (const match of source.matchAll(GOOGLE_FAMILY_RE)) {
      findings.push(`${rel}: Google family 特判 ${match[0]}`);
    }
  }

  assert.deepEqual(findings, [], `宿主 UI 主干出现零耦合违规：\n${findings.join('\n')}`);
});

test('旧插件 UI 适配集中在 compat 过渡层', () => {
  const compatFile = resolve(compatDir, 'legacyPluginUi.ts');
  const source = readFileSync(compatFile, 'utf8');
  assert.match(source, /@deprecated/);
  assert.match(source, /pluginId === 'autodl'/);
  assert.match(source, /family === 'Google'/);
});
