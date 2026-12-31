#!/usr/bin/env node
import { mkdirSync, writeFileSync, copyFileSync, watch } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { inspect, validate, validateCodePlugin, validatePanelPlugin, validateThemePlugin } from './check.mjs';
import { serve } from './host.mjs';

const {
  positionals: [command, ...args],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    watch: { type: 'boolean' },
    strict: { type: 'boolean' },
    ...Object.fromEntries(
      ['baseUrl', 'dir', 'name', 'family', 'port', 'template'].map((key) => [key, { type: 'string' }]),
    ),
  },
});

const defaultIconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
  <rect x="6" y="6" width="36" height="36" rx="10" fill="#5374f7"/>
  <path d="M18 18h12v12H18z" stroke="#ffffff" stroke-width="3.5" stroke-linejoin="round"/>
</svg>
`;

if (command === 'new') {
  const [id] = args;
  if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id)) throw Error('请提供有效插件 ID（小写字母开头，含数字或连字符）');
  const template = values.template || 'http';
  if (!['http', 'web', 'theme', 'panel'].includes(template)) {
    throw Error('模板仅支持 http、web、theme 或 panel');
  }
  const dir = resolve(values.dir || id);
  const name = values.name || id;
  const family = values.family || name;
  const isWeb = template === 'web';
  const isTheme = template === 'theme';
  const isPanel = template === 'panel';

  const pkg = {
    name: 'prismgate-plugin-' + id,
    version: '1.0.0',
    license: 'MIT',
    type: 'module',
    ...(isWeb ? { main: './index.mjs' } : {}),
    files: isWeb
      ? ['prism-plugin.json', 'README.md', 'icon.svg', 'index.mjs']
      : isTheme || isPanel
        ? ['prism-plugin.json', 'README.md', 'CHANGELOG.md', 'icon.svg']
        : ['prism-plugin.json', 'README.md', 'icon.svg'],
    keywords: ['prismgate-plugin'],
    prismGate: isWeb
      ? { manifest: './prism-plugin.json', entry: './index.mjs' }
      : { manifest: './prism-plugin.json' },
    scripts: {
      dev: 'node check.mjs --watch',
      test: 'node check.mjs',
      prepack: 'node check.mjs',
      prepublishOnly: 'node check.mjs --strict',
    },
  };
  let manifest;
  if (isWeb) {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      adapter: id,
      entry: 'index.mjs',
      accountDriver: 'web',
      capabilities: ['text'],
      summary: `${name} 社区代码插件（基于独立进程 webProvider）。`,
      notices: ['请在 README.md 补充登录方式、配额与地区限制说明。'],
      permissions: {
        network: ['example.com'],
        browser: false,
        filesystem: 'plugin-data',
      },
    };
    validateCodePlugin(pkg, manifest);
  } else if (isTheme) {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'theme',
      summary: `${name} 声明式视觉主题插件（纯 --prism-* CSS Token，零脚本注入）。`,
      theme: {
        id,
        name,
        mode: 'dark',
        tokens: {
          '--prism-bg': '#0f1117',
          '--prism-surface': '#171a24',
          '--prism-surface-elevated': '#1f2433',
          '--prism-text': '#e6eaf2',
          '--prism-text-muted': '#9aa4ba',
          '--prism-accent': '#5374f7',
          '--prism-border': '#282d3e',
        },
      },
    };
    validateThemePlugin(pkg, manifest);
  } else if (isPanel) {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'panel',
      summary: `${name} 声明式工作台面板插件（安全 Schema 渲染）。`,
      panel: {
        label: name,
        group: 'extensions',
        order: 100,
        schema: {
          title: name,
          subtitle: `${name} 声明式面板`,
          blocks: [
            {
              type: 'notice',
              tone: 'info',
              text: '该面板由声明式 Schema 渲染，零任意脚本执行。',
            },
            {
              type: 'stats',
              items: [
                { label: '状态', value: '就绪', hint: '已挂载到扩展工作区' },
                { label: '版本', value: '1.0.0' },
              ],
            },
            {
              type: 'kv',
              title: '插件信息',
              items: [
                { key: '插件 ID', value: id, copyable: true },
                { key: '分组', value: 'extensions' },
              ],
            },
          ],
        },
      },
    };
    validatePanelPlugin(pkg, manifest);
  } else {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      adapter: 'openai-http',
      accountDriver: 'api-key',
      capabilities: ['text'],
      summary: `${name} OpenAI 兼容服务插件。`,
      notices: ['计费与配额由上游服务独立核算。'],
      runtime: { type: 'openai-http', baseUrl: values.baseUrl || 'https://api.example.com/v1' },
    };
    validate(pkg, manifest);
  }

  mkdirSync(dir);
  const writeJson = (file, value) =>
    writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
  writeJson('package.json', pkg);
  writeJson('prism-plugin.json', manifest);
  writeFileSync(join(dir, 'icon.svg'), defaultIconSvg, { flag: 'wx', encoding: 'utf8' });
  writeFileSync(
    join(dir, 'README.md'),
    isTheme
      ? `# ${name}\n\n${manifest.summary}\n\n## 使用方式\n\n1. 在 PrismGate 桌面端「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 前往「设置 → 外观主题」即可切换到 **${name}**。\n`
      : isPanel
        ? `# ${name}\n\n${manifest.summary}\n\n## 使用方式\n\n1. 在 PrismGate 桌面端「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 启用后左侧导航栏将自动出现 **${name}** 扩展面板。\n`
        : `# ${name}\n\n${manifest.summary}\n\n## 快速开始\n\n1. 在 PrismGate 桌面端打开「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 配置账号后即可在「模型能力」页试运行或通过本地 \`/v1\` 接口调用。\n`,
    { flag: 'wx', encoding: 'utf8' },
  );
  if (isTheme || isPanel) {
    writeFileSync(
      join(dir, 'CHANGELOG.md'),
      `# Changelog\n\n## 1.0.0\n\n- 初始版本：提供 ${name} ${isTheme ? '声明式主题 Token 配置' : '声明式扩展面板'}。\n`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }
  if (isWeb) {
    writeFileSync(
      join(dir, 'index.mjs'),
      `import { webProvider } from '@prismgate/plugin-sdk';

export default function createPlugin() {
  return webProvider({
    id: ${JSON.stringify(id)},
    webUrl: 'https://example.com/',
    requiredCookies: ['session_id'],
    async discoverModels(ctx, account) {
      if (ctx?.webFetch && account?.profileId) {
        const res = await ctx.webFetch(account.profileId, 'https://example.com/api/models');
        if (res.ok) {
          const data = res.json();
          if (Array.isArray(data?.models)) return data.models;
        }
      }
      return [{ id: 'demo-model', title: 'Demo Model', category: 'text' }];
    },
    async execute(ctx, req) {
      const prompt =
        req?.body?.messages?.at(-1)?.content ||
        req?.body?.prompt ||
        req?.prompt ||
        '';
      if (ctx?.webFetch && req?.account?.profileId) {
        const res = await ctx.webFetch(req.account.profileId, 'https://example.com/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: req.model, prompt }),
        });
        if (res.ok) return { status: res.status, body: res.json() };
      }
      return {
        status: 200,
        body: { choices: [{ message: { role: 'assistant', content: 'Echo: ' + prompt } }] },
      };
    },
  });
}
`,
      { flag: 'wx', encoding: 'utf8' },
    );
    writeFileSync(
      join(dir, 'index.test.mjs'),
      `import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockPluginContext, createMockWebFetch } from '@prismgate/plugin-sdk/testing';
import createPlugin from './index.mjs';

test(${JSON.stringify(id + ' 离线单测：models 与 execute')}, async () => {
  const webFetch = createMockWebFetch({
    'https://example.com/api/models': {
      status: 200,
      json: { models: [{ id: 'demo-model', title: 'Demo Model', category: 'text' }] },
    },
    'https://example.com/api/chat': {
      status: 200,
      json: { choices: [{ message: { role: 'assistant', content: 'Hello from mock' } }] },
    },
  });
  const ctx = createMockPluginContext({
    id: ${JSON.stringify(id)},
    accounts: [{ id: 'acc-1', profileId: 'prof-1', label: 'Offline Tester' }],
    webFetch,
  });
  const plugin = createPlugin();

  const models = await plugin.models(ctx);
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'demo-model');

  const res = await plugin.execute(ctx, {
    model: 'demo-model',
    accountId: 'acc-1',
    body: { messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.choices[0].message.content, 'Hello from mock');
  assert.equal(webFetch.calls.length, 2);
});
`,
      { flag: 'wx', encoding: 'utf8' },
    );
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(dir, '.github', 'workflows', 'plugin-ci.yml'),
      `name: PrismGate Plugin CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - name: Install dependencies
        run: npm install --ignore-scripts
      - name: Validate manifest & security scan
        run: node check.mjs --strict --security
      - name: Run offline unit tests
        run: node --test index.test.mjs
`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }
  copyFileSync(new URL('./check.mjs', import.meta.url), join(dir, 'check.mjs'));
  console.log('已创建 ' + dir + '（模板：' + template + '），进入目录后运行 npm test 或在 PrismGate 中导入本地文件夹调试');
} else if (command === 'check') {
  const targetDir = resolve(args[0] || process.cwd());
  const runOnce = () => {
    try {
      const m = inspect(targetDir, { marketStrict: Boolean(values.strict) });
      const extra = m.bundleSha256
        ? ` [codePlugin · ${m.fileList.length} 文件 · sha256=${m.bundleSha256.slice(0, 12)}...]`
        : m.pluginKind === 'theme'
          ? ' [theme]'
          : m.pluginKind === 'panel'
            ? ' [panel]'
            : ' [openai-http]';
      console.log(`✔ ${m.id}@${m.version} 校验通过${extra}`);
      process.exitCode = 0;
    } catch (e) {
      console.error('✖ 校验失败：' + (e instanceof SyntaxError ? '无效的 JSON' : e.message));
      process.exitCode = 1;
    }
  };
  runOnce();
  if (values.watch) {
    let timer;
    watch(targetDir, (_, file) => {
      if (!file || /\.(?:json|mjs|md|svg)$/i.test(file)) {
        clearTimeout(timer);
        timer = setTimeout(runOnce, 120);
      }
    });
  }
} else if (command === 'serve' && args.length) {
  const key = process.env.PRISMGATE_CLIENT_KEY;
  let accounts;
  try {
    accounts = JSON.parse(process.env.PRISMGATE_ACCOUNTS || '{}');
  } catch {
    throw Error('PRISMGATE_ACCOUNTS 必须是合法的 JSON');
  }
  const server = await serve(args, { key, accounts, hot: values.watch, port: Number(values.port ?? 0) });
  server.on('reloaded', (id) => console.log(id + ' 已重载'));
  server.on('invalid', (id) => console.error(id + ' 配置错误，继续使用上次有效配置'));
  console.log('http://127.0.0.1:' + server.address().port + '/v1');
  process.once('SIGINT', () => server.close());
} else {
  console.error(
    '用法:\n  prismgate new <id> [--template http|web|theme|panel] [--name 名称] [--baseUrl URL]\n  prismgate check [目录] [--strict] [--watch]\n  prismgate serve <目录...> [--port 端口] [--watch]',
  );
  process.exitCode = 1;
}
