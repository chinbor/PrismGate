import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { inspect } from '../../packages/plugin-sdk/check.mjs';
import { provider } from '../../packages/plugin-sdk/provider.mjs';
import {
  mergeAccountMeta,
  validateAccountMeta,
  validateAccountPrompt,
  validateDeclarativeManifestFields,
} from '../../packages/plugin-sdk/validation.mjs';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';
const root = resolve(import.meta.dirname, '../..');
const desktop = resolve(root, 'desktop');
const require = createRequire(join(desktop, 'package.json'));
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { pathToFileURL } = await import('node:url');
const desktopPkgUrl = pathToFileURL(join(desktop, 'package.json')).href;

async function loadTsModule(relPath) {
  const out = await require('esbuild').build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [join(desktop, 'node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(join(desktop, 'dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const accountPrompt = {
  title: '配置计算账号',
  identifierLabel: '账号标识',
  identifierPlaceholder: 'team-a',
  syncLabel: '同步至 {name}',
  labelField: { label: '账号昵称', placeholder: '例如训练集群' },
  secretField: { label: '访问令牌', placeholder: '粘贴 Token' },
  hideBaseUrl: true,
  extraFields: [
    {
      key: 'templateId',
      label: '运行模板',
      type: 'select',
      default: 'standard-gpu',
      description: '按所选模板准备算力与模型目录',
      options: [
        {
          value: 'standard-gpu',
          label: '标准算力模板',
          description: '包含图像与视频基础工作流',
        },
        {
          value: 'lite-cpu',
          label: '轻量模板',
        },
      ],
    },
    {
      key: 'instanceId',
      label: '绑定机器实例 ID',
      placeholder: '可选实例编号',
      description: '留空则由插件自行选择实例',
      optional: true,
    },
    { key: 'region', label: '区域', placeholder: '例如 east' },
    {
      key: 'secondarySecret',
      label: '二级口令',
      type: 'password',
      optional: true,
    },
    {
      key: 'maxConcurrency',
      label: '并发上限',
      type: 'number',
      min: 1,
      max: 16,
      step: 1,
      default: '2',
      optional: true,
    },
    {
      key: 'autoRetry',
      label: '启用自动重试',
      type: 'boolean',
      default: 'true',
      optional: true,
    },
  ],
};

function writeDemoCompute(dir) {
  mkdirSync(dir, { recursive: true });
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'prismgate-plugin-demo-compute',
    version: '1.0.0',
    type: 'module',
    files,
    prismGate: { manifest: './prism-plugin.json' },
  }));
  writeFileSync(join(dir, 'prism-plugin.json'), JSON.stringify({
    id: 'demo-compute',
    name: 'Demo Compute',
    adapter: 'demo-compute',
    version: '1.0.0',
    protocolVersion: 1,
    accountDriver: 'api-key',
    capabilities: ['text'],
    entry: 'index.mjs',
    permissions: { network: ['compute.example.invalid'] },
    accountPrompt,
  }));
  writeFileSync(join(dir, 'README.md'), '# Demo Compute\n');
  writeFileSync(join(dir, 'index.mjs'), `export default ({ provider }) => provider({
    id: 'demo-compute',
    defaultUrl: 'https://compute.example.invalid/v1',
  });`);
}

function memoryStore(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    read: (key) => data.get(key),
    save: (key, value) => data.set(key, value),
    data,
  };
}

test('accountPrompt 新字段通过校验并完整保留', () => {
  const checked = validateAccountPrompt(accountPrompt);
  assert.deepEqual(checked, accountPrompt);
  const declared = validateDeclarativeManifestFields({ accountPrompt });
  assert.deepEqual(declared.accountPrompt, accountPrompt);
  assert.throws(() => validateAccountPrompt({ extraFields: [{ key: '1bad', label: '坏键' }] }));
  assert.throws(() => validateAccountPrompt({
    extraFields: Array.from({ length: 7 }, (_, i) => ({ key: 'field' + i, label: '字段' })),
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{ key: 'tpl', label: '模板', type: 'checkbox' }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{ key: 'limit', label: '上限', type: 'number', min: 10, max: 5 }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{ key: 'flag', label: '开关', type: 'boolean', default: 'yes' }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{ key: 'limit', label: '上限', type: 'string', min: 1 }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{ key: 'tpl', label: '模板', type: 'select', options: [] }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{
      key: 'tpl',
      label: '模板',
      type: 'select',
      default: 'missing',
      options: [{ value: 'a', label: '方案 A' }],
    }],
  }));
  assert.throws(() => validateAccountPrompt({
    extraFields: [{
      key: 'tpl',
      label: '模板',
      type: 'string',
      options: [{ value: 'a', label: '方案 A' }],
    }],
  }));
  assert.throws(() => validateAccountPrompt({ hideBaseUrl: 'yes' }));
  assert.throws(() => validateAccountMeta({ apiKey: 'secret' }));
  assert.throws(() => validateAccountMeta({ instanceId: { nested: true } }));
  assert.equal(validateAccountMeta({ instanceId: '  box-1  ' }).instanceId, 'box-1');
  assert.deepEqual(mergeAccountMeta({ instanceId: 'box-1', region: 'east' }, { region: '' }), { instanceId: 'box-1' });
});

test('demo-compute 清单经 check、安装解析与开发挂载完整透传 accountPrompt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-demo-compute-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  writeDemoCompute(dir);
  const inspected = inspect(dir);
  assert.deepEqual(inspected.accountPrompt, accountPrompt);
  const packages = await loadTsModule('packages/gateway/src/packages.ts');
  const parsed = packages.parsePluginPackage(packages.pair(dir));
  assert.deepEqual(parsed.accountPrompt, accountPrompt);
  const devPlugins = await loadTsModule('packages/gateway/src/dev-plugins.ts');
  const mounted = devPlugins.readDevPluginDir(dir, []);
  assert.deepEqual(mounted.item.accountPrompt, accountPrompt);
});

test('login 写入、编辑、清空 account.meta，且不污染其他账号', async () => {
  const store = memoryStore();
  const ctx = {
    manifest: { id: 'demo-compute', name: 'Demo Compute', accountDriver: 'api-key', capabilities: ['text'] },
    store,
  };
  const sdk = provider({ id: 'demo-compute', defaultUrl: 'https://compute.example.invalid/v1' });
  await sdk.accounts(ctx, 'login', {
    label: 'alpha',
    apiKey: 'token-a',
    meta: { instanceId: 'box-1', region: 'east' },
  });
  await sdk.accounts(ctx, 'login', {
    label: 'beta',
    apiKey: 'token-b',
    meta: { instanceId: 'box-2', region: 'west' },
  });
  let accounts = await sdk.accounts(ctx, 'accounts');
  assert.equal(accounts.length, 2);
  const alpha = accounts.find((item) => item.label === 'alpha');
  const beta = accounts.find((item) => item.label === 'beta');
  assert.deepEqual(alpha.meta, { instanceId: 'box-1', region: 'east' });
  assert.deepEqual(beta.meta, { instanceId: 'box-2', region: 'west' });
  assert.equal(alpha.apiKey, undefined);
  assert.equal(alpha.meta.apiKey, undefined);

  await sdk.accounts(ctx, 'login', {
    id: alpha.id,
    label: 'alpha',
    apiKey: 'token-a',
    meta: { instanceId: 'box-9', region: '' },
  });
  accounts = await sdk.accounts(ctx, 'accounts');
  const edited = accounts.find((item) => item.id === alpha.id);
  const untouched = accounts.find((item) => item.id === beta.id);
  assert.deepEqual(edited.meta, { instanceId: 'box-9' });
  assert.deepEqual(untouched.meta, { instanceId: 'box-2', region: 'west' });

  const stored = store.read('ext-accounts/demo-compute');
  assert.equal(stored.find((item) => item.id === alpha.id).apiKey, 'token-a');
  assert.equal(stored.find((item) => item.id === alpha.id).meta.apiKey, undefined);
});

test('web+api-key 登录同样持久化并回显 account.meta', async () => {
  const store = memoryStore();
  const ctx = {
    manifest: { id: 'demo-compute', name: 'Demo Compute', accountDriver: 'web+api-key', capabilities: ['text'] },
    store,
  };
  const sdk = webProvider({
    id: 'demo-compute',
    webUrl: 'https://compute.example.invalid',
    defaultUrl: 'https://compute.example.invalid/v1',
  });
  await sdk.accounts(ctx, 'login', {
    label: 'gamma',
    apiKey: 'token-c',
    meta: { instanceId: 'box-3' },
  });
  const [account] = await sdk.accounts(ctx, 'accounts');
  assert.equal(account.label, 'gamma');
  assert.deepEqual(account.meta, { instanceId: 'box-3' });
  assert.equal(account.apiKey, undefined);
});

test('桌面弹窗与账号卡片按 accountPrompt 声明渲染 extraFields 与 meta 徽章', async () => {
  const bundle = await require('esbuild').build({
    stdin: {
      resolveDir: join(desktop, 'src'),
      contents: `
        export { AccountModals } from './modals/AccountModals.tsx';
        export { PluginAccountsTab } from './pages/PluginAccountsTab.tsx';
      `,
    },
    write: false,
    platform: 'node',
    format: 'cjs',
    bundle: true,
    packages: 'external',
    jsx: 'automatic',
  });
  const mod = { exports: {} };
  new Function('require', 'module', bundle.outputFiles[0].text)(require, mod);
  const render = (name, props) => renderToStaticMarkup(createElement(mod.exports[name], props));
  const target = {
    id: 'demo-compute',
    name: 'Demo Compute',
    defaultUrl: 'https://compute.example.invalid/v1',
    accountPrompt,
  };
  const modal = render('AccountModals', {
    modal: '配置 API Key 账号',
    spec: '',
    setSpec() {},
    endpoint: '',
    setEndpoint() {},
    secretInput: '',
    setSecretInput() {},
    info: { meta: { instanceId: 'box-1', region: 'east' } },
    target,
    loading: false,
    tr: (value) => value,
    state: () => ({}),
    copyText() {},
    close() {},
    mutate() {},
  });
  assert.match(modal, /账号昵称/);
  assert.match(modal, /访问令牌/);
  assert.match(modal, /运行模板/);
  assert.match(modal, /标准算力模板/);
  assert.match(modal, /包含图像与视频基础工作流/);
  assert.match(modal, /绑定机器实例 ID/);
  assert.match(modal, /区域/);
  assert.match(modal, /box-1/);
  assert.doesNotMatch(modal, /服务地址/);

  const cards = render('PluginAccountsTab', {
    target,
    rows: [{
      id: 'a1',
      label: 'alpha',
      enabled: true,
      status: 'ok',
      meta: {
        templateId: 'standard-gpu',
        instanceId: 'box-1',
        region: 'east',
        secondarySecret: 'top-secret-pass',
        maxConcurrency: '4',
        autoRetry: 'true',
      },
    }],
    profiles: [],
    loaded: true,
    canWebLogin: false,
    canDeviceOAuth: false,
    isHttpExt: true,
    loading: false,
    busyKey: '',
    seq: 1,
    tr: (value) => value,
    work() {},
    mutate() {},
    confirm() {},
    reload: async () => ({}),
    refresh() {},
    showToast() {},
    onUpdateApiKey() {},
    onEditAlias() {},
  });
  assert.match(cards, /运行模板: 标准算力模板/);
  assert.match(cards, /绑定机器实例 ID: box-1/);
  assert.match(cards, /区域: east/);
  assert.match(cards, /二级口令: 已配置/);
  assert.doesNotMatch(cards, /top-secret-pass/);
  assert.match(cards, /并发上限: 4/);
  assert.match(cards, /启用自动重试: 是/);
  assert.equal(readFileSync(join(root, 'desktop/src/modals/AccountModals.tsx'), 'utf8').includes('hideBaseUrl'), true);
});
