import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import test from 'node:test';

const desktop = resolve(import.meta.dirname, '../../desktop');
const require = createRequire(join(desktop, 'package.json'));
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: join(desktop, 'src'),
    contents: `
      export { AccountBenefits, PluginAccountsTab } from './pages/PluginAccountsTab.tsx';
      export { PluginModelsTab } from './pages/PluginModelsTab.tsx';
      export { PluginAboutView } from './pages/PluginAboutView.tsx';
      export { AccountModals } from './modals/AccountModals.tsx';
    `,
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external', jsx: 'automatic',
});
const mod = { exports: {} };
new Function('require', 'module', bundle.outputFiles[0].text)(require, mod);
const render = (name, props) => renderToStaticMarkup(createElement(mod.exports[name], props));

test('额度、单位和百分比仅读声明，账号级声明优先于清单', () => {
  const info = { credits: 0, quotas: [
    { label: '百分比', remaining: 2, total: 5 },
    { label: '用量', remaining: 30, total: 100, unit: '%' },
  ] };
  const plugin = { id: 'autodl' };
  const html = render('AccountBenefits', { info, plugin });
  assert.match(html, /剩余 0 额度/);
  assert.match(html, /百分比 剩余 2\/5/);
  assert.match(html, /用量 剩余 30%/);
  plugin.creditsDisplay = { label: '点数', unit: '点' };
  assert.match(render('AccountBenefits', { info, plugin }), /剩余 0 点 点数/);
  assert.match(render('AccountBenefits', {
    info: { ...info, creditsLabel: '余额', creditsCurrency: 'USD' }, plugin,
  }), /剩余 \$0 余额/);
});

test('模型按类别、档位与离线声明渲染，旧字段不改变试运行权限', () => {
  const props = {
    viewState: {}, target: {}, ext: {}, query: '', match: () => true, tr: (x) => x, renderLogo: () => null,
    pack: { capabilities: ['web', 'speech'], tiers: [{ id: 'custom', label: '专业档', tone: 'warn' }] },
  };
  const model = {
    id: 'other/model', category: 'audio', offline: true, requiredTier: 'custom',
    computePlan: { cliBinaryFound: true }, notebookUrl: 'https://example.invalid/old',
  };
  const html = render('PluginModelsTab', { ...props, rows: [model, { id: 'web/hidden', category: 'text' }] });
  assert.match(html, /other\/model/);
  assert.match(html, /专业档/);
  assert.doesNotMatch(html, /web\/hidden|试运行|Notebook|查看说明/);
  const guided = render('PluginModelsTab', { ...props, rows: [{
    ...model, canTestWhenOffline: true, offlineGuide: { label: '需配置', detail: '打开设置' },
    guideUrl: 'https://example.invalid/guide',
  }] });
  for (const label of ['试运行', '需配置', '打开设置', '查看说明']) assert.ok(guided.includes(label), label);
});

test('登录提示按 accountPrompt 声明，说明页只按 kind 过滤授权引导', () => {
  const target = { id: 'demo', name: 'Demo', family: 'Google' };
  const props = { target, modal: '添加账号', spec: '' };
  assert.match(render('AccountModals', props), /账号标识/);
  target.accountPrompt = { identifierLabel: '会员编号', syncLabel: '同步至 {name}' };
  assert.match(render('AccountModals', props), /会员编号/);
  const pending = render('PluginAccountsTab', {
    target, rows: [], canWebLogin: true, profiles: [{ id: 'pending', windowOpen: true }],
  });
  assert.match(pending, /同步至 Demo/);
  const html = render('PluginAboutView', {
    target, pack: target, tr: (x) => x, rows: [], onAction: {},
    serviceState: { guides: [
      { id: 'login', title: '登录流程介绍' },
      { id: 'next', kind: 'auth', title: '前往下一步' },
    ] },
  });
  assert.match(html, /自定义账号驱动/);
  assert.match(html, /登录流程介绍/);
  assert.doesNotMatch(html, /前往下一步/);
});
