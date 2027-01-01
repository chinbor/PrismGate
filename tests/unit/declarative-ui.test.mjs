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
      export { OverviewPage } from './pages/OverviewPage.tsx';
      export { AccountBenefits, PluginAccountsTab } from './pages/PluginAccountsTab.tsx';
      export { PluginModelsTab } from './pages/PluginModelsTab.tsx';
      export { PluginAboutView } from './pages/PluginAboutView.tsx';
      export { DeclarativePanelView } from './pages/DeclarativePanelView.tsx';
      export { AccountModals } from './modals/AccountModals.tsx';
    `,
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external', jsx: 'automatic',
});
const mod = { exports: {} };
new Function('require', 'module', bundle.outputFiles[0].text)(require, mod);
const render = (name, props) => renderToStaticMarkup(createElement(mod.exports[name], props));

test('概览按总量加权计算百分比，合计同名指标且不重复计算首号', () => {
  const row = (value, remaining, total = 100) => ({
    computeUnits: value,
    metrics: [{ key: 'computeUnits', label: '计算单元', value, unit: 'CU' }],
    quotas: [{ label: '周配额', remaining, total, unit: '%' }, { label: '次数', remaining: 60, total: 100, unit: '次' }],
  });
  const overview = accounts => render('OverviewPage', { jobs: [], expandedQuotas: {}, endpointUrl: 'local',
    accountQuotas: [{ pluginId: 'demo', pluginName: '演示', ...accounts[0], accounts }] });
  const html = overview([row(11, 72.25), row(23, 42.75)]);
  assert.match(html, />57\.5%</);
  assert.doesNotMatch(html, />115%<|>11 CU</);
  assert.match(html, />34 CU</);
  assert.match(html, />120\/200</);
  assert.match(overview([row(11, 50), row(23, 10, 20)]), />50%</);
  assert.match(overview([row(11, 72.25)]), />72\.25%</);
  const legacy = [60, 55].map(remaining => ({ quotas: [{ label: '剩余百分比', remaining, total: 100 }] }));
  assert.match(overview(legacy), />57\.5%</);
});

test('非网页登录账号也展示插件返回的余额', () => {
  for (const mode of ['api-key', 'device-oauth']) {
    const html = render('PluginAccountsTab', {
      target: { id: 'demo', accountDriver: mode }, profiles: [], loaded: true, canWebLogin: false, tr: x => x,
      rows: [{ id: 'a', label: '演示账号', mode, enabled: true, status: 'ok', accountInfo: { credits: 37 } }],
    });
    assert.match(html, /剩余 37 额度/);
  }
});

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

test('插件说明页把外网域名拆成可换行标签，避免单行溢出', () => {
  const hosts = [
    'aistudio.google.com',
    '*.googleapis.com',
    'accounts.google.com',
    'one.google.com',
    'alkalimakersuite-pa.clients6.google.com',
    'waa-pa.clients6.google.com',
    'www.google.com',
  ];
  const html = render('PluginAboutView', {
    target: { id: 'aistudio', name: 'AI Studio' },
    pack: { id: 'aistudio', name: 'AI Studio', permissions: { network: hosts, browser: true, filesystem: 'plugin-data' } },
    tr: (x) => x,
    rows: [],
    onAction: {},
  });
  assert.match(html, /声明权限/);
  assert.match(html, />外网</);
  for (const host of hosts) assert.match(html, new RegExp(host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.doesNotMatch(html, /外网：aistudio\.google\.com, \*\.googleapis\.com/);
});

test('声明式面板不再重复渲染工作区分组和插件 ID 面包屑', () => {
  const html = render('DeclarativePanelView', {
    panel: {
      id: 'quota-radar.main',
      pluginId: 'quota-radar',
      name: '配额雷达',
      label: '配额雷达',
      group: 'workspace',
      schema: {
        subtitle: '工作台实时统计，数据仅保存在本插件私有存储。',
        blocks: [{ type: 'notice', text: '还没有巡检记录。' }],
      },
    },
    dynamic: true,
    onRefresh() {},
  });
  assert.match(html, /工作台实时统计，数据仅保存在本插件私有存储。/);
  assert.match(html, />刷新</);
  assert.doesNotMatch(html, /quota-radar/);
  assert.doesNotMatch(html, />工作区</);
});
