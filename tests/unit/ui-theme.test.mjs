import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '../..');
const desktopRequire = createRequire(resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

test('@prismgate/ui 双主题 CSS Token 定义完整且区分明暗配色', () => {
  const css = readFileSync(resolve(root, 'packages/ui/src/theme.css'), 'utf8');
  assert.match(css, /:root\[data-theme='dark'\]/);
  assert.match(css, /:root\[data-theme='light'\]/);
  const requiredTokens = [
    '--prism-bg-base',
    '--prism-bg-surface',
    '--prism-bg-raised',
    '--prism-bg-hover',
    '--prism-border',
    '--prism-border-strong',
    '--prism-text',
    '--prism-text-soft',
    '--prism-text-muted',
    '--prism-accent',
    '--prism-success',
    '--prism-warning',
    '--prism-danger',
    '--prism-backdrop',
  ];
  const lightBlock = css.slice(css.indexOf(":root[data-theme='light']"));
  for (const token of requiredTokens) {
    assert.ok(css.includes(token), `深色主题缺少令牌 ${token}`);
    assert.ok(lightBlock.includes(token), `浅色主题缺少令牌 ${token}`);
  }
  assert.match(lightBlock, /color-scheme:\s*light/);
});

test('@prismgate/ui 主题运行时与标准组件导出完整', async () => {
  const themeBundle = await build({
    entryPoints: [resolve(root, 'packages/ui/src/theme.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const modUrl =
    'data:text/javascript;base64,' + Buffer.from(themeBundle.outputFiles[0].text).toString('base64');
  const theme = await import(modUrl);

  assert.equal(theme.normalizeThemeMode('light'), 'light');
  assert.equal(theme.normalizeThemeMode('dark'), 'dark');
  assert.equal(theme.normalizeThemeMode('system'), 'system');
  assert.equal(theme.normalizeThemeMode('invalid'), 'dark');
  assert.equal(theme.resolveTheme('dark', false), 'dark');
  assert.equal(theme.resolveTheme('light', true), 'light');
  assert.equal(theme.resolveTheme('system', true), 'dark');
  assert.equal(theme.resolveTheme('system', false), 'light');
  assert.equal(theme.THEME_OPTIONS.length, 3);

  const fakeRoot = { dataset: {}, style: {} };
  assert.equal(theme.applyTheme('light', fakeRoot, true), 'light');
  assert.equal(fakeRoot.dataset.theme, 'light');
  assert.equal(fakeRoot.dataset.themeMode, 'light');
  assert.equal(fakeRoot.style.colorScheme, 'light');

  assert.equal(theme.applyTheme('system', fakeRoot, true), 'dark');
  assert.equal(fakeRoot.dataset.theme, 'dark');
  assert.equal(fakeRoot.dataset.themeMode, 'system');

  const indexSrc = readFileSync(resolve(root, 'packages/ui/src/index.ts'), 'utf8');
  for (const name of [
    'Button',
    'Badge',
    'Tag',
    'Card',
    'Panel',
    'Modal',
    'Tabs',
    'Input',
    'Field',
    'Select',
    'SearchBox',
    'Toast',
    'ThemeToggle',
    'ThemeSwitcher',
    'EmptyState',
    'DataTable',
    'StatCard',
    'CodeBar',
    'cn',
  ]) {
    assert.ok(indexSrc.includes(name), `@prismgate/ui 缺少标准组件导出 ${name}`);
  }
});
