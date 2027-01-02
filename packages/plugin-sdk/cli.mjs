#!/usr/bin/env node
import { mkdirSync, writeFileSync, copyFileSync, watch } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import {
  inspect,
  validate,
  validateCodePlugin,
  validatePanelPlugin,
  validateThemePlugin,
  validateMiddlewarePlugin,
  evaluateCheckResult,
  formatValidationError,
} from './check.mjs';
import { serve } from './host.mjs';
import { runBlackboxContractTest } from './testing.mjs';

const {
  positionals: [command, ...args],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    watch: { type: 'boolean' },
    strict: { type: 'boolean' },
    security: { type: 'boolean' },
    json: { type: 'boolean' },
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

const TEMPLATES = ['http', 'web', 'theme', 'panel', 'panel-dynamic', 'dynamic-panel', 'middleware'];

function copySdkCheckFiles(dir) {
  copyFileSync(new URL('./check.mjs', import.meta.url), join(dir, 'check.mjs'));
  copyFileSync(new URL('./validation.mjs', import.meta.url), join(dir, 'validation.mjs'));
}

function printSecurity(report, { security, strict }) {
  if (!report) return;
  if (report.level === 'block') {
    console.error('静态安全扫描未通过（高危拦截）：');
    for (const f of report.findings) {
      console.error(`  [${f.severity.toUpperCase()}] ${f.code} (${f.file}): ${f.message}`);
    }
    return;
  }
  if (report.level === 'warn') {
    console.warn('静态安全扫描存在警告：');
    for (const f of report.findings) {
      console.warn(`  [${f.severity.toUpperCase()}] ${f.code} (${f.file}): ${f.message}`);
    }
    return;
  }
  if (security || strict) console.log('静态安全扫描通过（pass）');
}

if (command === 'new') {
  const [id] = args;
  if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id)) throw Error('请提供有效插件 ID（小写字母开头，含数字或连字符）');
  const rawTemplate = values.template || 'http';
  if (!TEMPLATES.includes(rawTemplate)) {
    throw Error('模板仅支持 http、web、theme、panel、panel-dynamic 或 middleware');
  }
  const template = rawTemplate === 'dynamic-panel' ? 'panel-dynamic' : rawTemplate;
  const dir = resolve(values.dir || id);
  const name = values.name || id;
  const family = values.family || name;
  const isWeb = template === 'web';
  const isTheme = template === 'theme';
  const isPanel = template === 'panel';
  const isDynamicPanel = template === 'panel-dynamic';
  const isMiddleware = template === 'middleware';
  const isCode = isWeb || isDynamicPanel || isMiddleware;

  const pkg = {
    name: 'prismgate-plugin-' + id,
    version: '1.0.0',
    license: 'MIT',
    type: 'module',
    ...(isCode ? { main: './index.mjs' } : {}),
    files: isWeb
      ? ['prism-plugin.json', 'README.md', 'icon.svg', 'index.mjs']
      : isDynamicPanel || isMiddleware
        ? ['prism-plugin.json', 'README.md', 'icon.svg', 'index.mjs']
        : isTheme || isPanel
          ? ['prism-plugin.json', 'README.md', 'CHANGELOG.md', 'icon.svg']
          : ['prism-plugin.json', 'README.md', 'icon.svg'],
    keywords: ['prismgate-plugin'],
    prismGate: isCode
      ? { manifest: './prism-plugin.json', entry: './index.mjs' }
      : { manifest: './prism-plugin.json' },
    scripts: {
      dev: 'node check.mjs --watch',
      test: 'node check.mjs --security && node --test plugin.test.mjs',
      prepack: 'node check.mjs',
      prepublishOnly: 'node check.mjs --strict --security',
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
          '--prism-bg-base': '#0f1117',
          '--prism-bg-surface': '#171a24',
          '--prism-bg-raised': '#1f2433',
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
  } else if (isDynamicPanel) {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'panel',
      entry: 'index.mjs',
      summary: `${name} 动态工作台面板插件（panelQuery / panelAction）。`,
      permissions: { filesystem: 'plugin-data', browser: false },
      panel: {
        label: name,
        group: 'extensions',
        order: 100,
        refreshable: true,
        schema: {
          title: name,
          subtitle: `${name} 动态面板`,
          blocks: [{ type: 'notice', tone: 'info', text: '打开面板后由 panelQuery 刷新实时内容。' }],
        },
      },
      contributes: {
        commands: [{ id: 'refresh', title: '刷新面板', actionId: 'refresh', panelId: id }],
      },
    };
    validatePanelPlugin(pkg, manifest);
  } else if (isMiddleware) {
    manifest = {
      id,
      name,
      family,
      version: '1.0.0',
      protocolVersion: 1,
      pluginKind: 'middleware',
      entry: 'index.mjs',
      summary: `${name} 请求中间件插件（pre-route / pre-generate / post-generate / on-task-error）。`,
      permissions: { filesystem: 'plugin-data', browser: false },
      middleware: { hooks: ['pre-route', 'on-task-error'], order: 100, timeoutMs: 1500 },
    };
    validateMiddlewarePlugin(pkg, manifest);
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
      : isPanel || isDynamicPanel
        ? `# ${name}\n\n${manifest.summary}\n\n## 使用方式\n\n1. 在 PrismGate 桌面端「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 启用后左侧导航栏将自动出现 **${name}** 扩展面板。\n`
        : isMiddleware
          ? `# ${name}\n\n${manifest.summary}\n\n## 使用方式\n\n1. 在 PrismGate 桌面端「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 启用后中间件会按声明的 hooks 参与请求处理。\n`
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
      `export default ({ webProvider }) => webProvider({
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
`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }
  if (isDynamicPanel) {
    writeFileSync(
      join(dir, 'index.mjs'),
      `export function panelQuery() {
  return {
    title: ${JSON.stringify(name)},
    blocks: [
      { type: 'notice', tone: 'info', text: '动态面板已就绪。' },
      { type: 'stats', items: [{ label: '状态', value: '就绪' }] },
    ],
  };
}

export function panelAction(ctx, { actionId }) {
  ctx?.store?.save?.('lastAction', actionId);
  return { ok: true, actionId };
}
`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }
  if (isMiddleware) {
    writeFileSync(
      join(dir, 'index.mjs'),
      `export function middleware(ctx, hook, payload) {
  ctx?.store?.save?.('lastHook', hook);
  return payload;
}
`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }

  const testSource = isWeb
    ? `import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import createPlugin from './index.mjs';
import { inspect } from './check.mjs';

const pluginDir = dirname(fileURLToPath(import.meta.url));

function instantiate(entry) {
  if (typeof entry !== 'function') return entry;
  return entry({
    webProvider(spec) {
      return {
        id: spec.id,
        async models(ctx) {
          const account = { profileId: 'prof-1' };
          return spec.discoverModels ? spec.discoverModels(ctx, account) : [];
        },
        async execute(ctx, req) {
          return spec.execute(ctx, { ...req, account: { profileId: 'prof-1' } });
        },
      };
    },
    failoverError(options = {}) {
      return { status: 429, retryable: true, ...options };
    },
  });
}

test(${JSON.stringify(id + ' 离线单测：清单、models 与 execute')}, async () => {
  const inspected = inspect(pluginDir);
  assert.equal(inspected.id, ${JSON.stringify(id)});
  const calls = [];
  const ctx = {
    webFetch: async (profileId, url) => {
      calls.push([profileId, url]);
      if (String(url).includes('/api/models')) {
        return { ok: true, status: 200, json: () => ({ models: [{ id: 'demo-model', title: 'Demo Model', category: 'text' }] }) };
      }
      return { ok: true, status: 200, json: () => ({ choices: [{ message: { role: 'assistant', content: 'Hello from mock' } }] }) };
    },
  };
  const plugin = instantiate(createPlugin);
  const models = await plugin.models(ctx);
  assert.equal(models[0].id, 'demo-model');
  const res = await plugin.execute(ctx, { model: 'demo-model', body: { messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(res.status, 200);
  assert.equal(res.body.choices[0].message.content, 'Hello from mock');
  assert.equal(calls.length, 2);
});
`
    : isDynamicPanel
      ? `import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check.mjs';
import { panelQuery, panelAction } from './index.mjs';

const pluginDir = dirname(fileURLToPath(import.meta.url));

test(${JSON.stringify(id + ' 动态面板单测')}, async () => {
  const inspected = inspect(pluginDir);
  assert.equal(inspected.pluginKind, 'panel');
  assert.equal(inspected.codePlugin, true);
  const schema = await panelQuery();
  assert.equal(schema.blocks[0].type, 'notice');
  const store = new Map();
  const result = await panelAction({ store: { save: (k, v) => store.set(k, v) } }, { actionId: 'refresh' });
  assert.equal(result.ok, true);
  assert.equal(store.get('lastAction'), 'refresh');
});
`
      : isMiddleware
        ? `import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check.mjs';
import { middleware } from './index.mjs';

const pluginDir = dirname(fileURLToPath(import.meta.url));

test(${JSON.stringify(id + ' 中间件单测')}, async () => {
  const inspected = inspect(pluginDir);
  assert.equal(inspected.pluginKind, 'middleware');
  const store = new Map();
  const payload = { request: { body: { marker: 1 } } };
  const next = await middleware({ store: { save: (k, v) => store.set(k, v) } }, 'pre-route', payload);
  assert.equal(next.request.body.marker, 1);
  assert.equal(store.get('lastHook'), 'pre-route');
});
`
        : `import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from './check.mjs';

const pluginDir = dirname(fileURLToPath(import.meta.url));

test(${JSON.stringify(id + ' 清单校验')}, () => {
  const inspected = inspect(pluginDir);
  assert.equal(inspected.id, ${JSON.stringify(id)});
});
`;
  writeFileSync(join(dir, 'plugin.test.mjs'), testSource, { flag: 'wx', encoding: 'utf8' });
  if (isWeb) writeFileSync(join(dir, 'index.test.mjs'), testSource, { flag: 'wx', encoding: 'utf8' });

  if (isWeb) {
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
      - name: Validate manifest & security scan
        run: node check.mjs --strict --security
      - name: Run offline unit tests
        run: node --test plugin.test.mjs
`,
      { flag: 'wx', encoding: 'utf8' },
    );
  }
  copySdkCheckFiles(dir);
  const pluginAgentsMd = `# ${name} 插件开发规范（AI Agent 红线）

本目录是独立的 PrismGate 外部插件仓库（\`id: ${id}\`，\`protocolVersion: 1\`）。所有 AI Agent（Codex、Claude Code、Gemini、Cursor、Copilot 等）在本仓库开发时必须遵守：

1. **严格黑盒与零宿主耦合**：只消费公开的 \`@prismgate/plugin-sdk\` 契约（\`CONTRACT.md\`）与宿主注入上下文（\`ctx.store\`、\`ctx.config\`、\`ctx.accounts\`、\`ctx.webFetch\` 等），**严禁查阅、假设或修改本机相邻的 \`PrismGate\` 宿主源码**。
2. **在现有通用原语内完成交互**：登录凭据与附加属性用 \`accountPrompt.extraFields\`（\`string / password / number / boolean / select / textarea\`），全局配置用 \`configSchema\`，账号权益用通用 \`metrics[]\` / \`quotas[]\` / \`note\`，复杂运维或动态流程用插件动态面板（\`panelQuery / panelAction\`）。
3. **能力不足时的唯一合法动作（\`PROTOCOL_GAP.md\`）**：若穷尽上述原语仍认为协议存在通用缺口，**禁止触碰宿主代码**；请在插件根目录输出结构化 \`PROTOCOL_GAP.md\`（说明已尝试原语、契约条款、至少 2-3 个不同品类的通用性与最小复现）并立即停止任务，交由宿主维护者单独立项评估。
4. **验证与凭据隔离**：严禁把真实密钥、Token、Cookie、邮箱写入代码、测试、日志或持久化任务记录；发布前必须通过 \`node check.mjs --strict --security\`（或 \`prismgate check --strict --security --json\`）、\`prismgate test\` 与离线单测 \`npm test\`。
`;
  const pluginPointerMd = `@AGENTS.md\n\n请先完整阅读并严格遵循本仓库根目录的 \`AGENTS.md\`（外部黑盒插件禁止修改或耦合 PrismGate 宿主源码）。\n`;
  writeFileSync(join(dir, 'AGENTS.md'), pluginAgentsMd, { flag: 'wx', encoding: 'utf8' });
  writeFileSync(join(dir, 'CLAUDE.md'), pluginPointerMd, { flag: 'wx', encoding: 'utf8' });
  writeFileSync(join(dir, 'GEMINI.md'), pluginPointerMd, { flag: 'wx', encoding: 'utf8' });
  console.log('已创建 ' + dir + '（模板：' + template + '），进入目录后运行 npm test 或在 PrismGate 中导入本地文件夹调试');
} else if (command === 'check') {
  const targetDir = resolve(args[0] || process.cwd());
  const runOnce = () => {
    try {
      const m = inspect(targetDir, { marketStrict: Boolean(values.strict) });
      evaluateCheckResult(m, { strict: Boolean(values.strict), security: Boolean(values.security) });
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              id: m.id,
              version: m.version,
              pluginKind: m.pluginKind || 'provider',
              codePlugin: Boolean(m.codePlugin),
              ...(m.bundleSha256 ? { bundleSha256: m.bundleSha256, fileCount: m.fileList?.length ?? 0 } : {}),
              security: m.security || { level: 'pass', findings: [] },
            },
            null,
            2,
          ),
        );
      } else {
        const extra = m.bundleSha256
          ? ` [codePlugin · ${m.fileList.length} 文件 · sha256=${m.bundleSha256.slice(0, 12)}...]`
          : m.pluginKind === 'theme'
            ? ' [theme]'
            : m.pluginKind === 'panel'
              ? m.codePlugin ? ' [dynamic-panel]' : ' [panel]'
              : m.pluginKind === 'middleware'
                ? ' [middleware]'
                : ' [openai-http]';
        console.log(`✔ ${m.id}@${m.version} 校验通过${extra}`);
        printSecurity(m.security, { security: Boolean(values.security), strict: Boolean(values.strict) });
      }
      process.exitCode = 0;
    } catch (e) {
      const formatted = formatValidationError(e);
      if (values.json) {
        console.log(JSON.stringify({ ok: false, error: formatted }, null, 2));
      } else {
        console.error(`✖ 校验失败 [${formatted.code}]：${formatted.message}`);
        if (formatted.path) console.error(`  path: ${formatted.path}`);
        if (formatted.allowed) console.error(`  allowed: ${Array.isArray(formatted.allowed) ? formatted.allowed.join(', ') : formatted.allowed}`);
        if (formatted.fix) console.error(`  fix: ${formatted.fix}`);
        if (formatted.doc) console.error(`  doc: ${formatted.doc}`);
      }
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
} else if (command === 'test') {
  const targetDir = resolve(args[0] || process.cwd());
  try {
    const result = await runBlackboxContractTest(targetDir, {
      strict: Boolean(values.strict),
      security: Boolean(values.security),
    });
    if (values.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`✔ ${result.id}@${result.version} 黑盒契约测试通过 [${result.pluginKind}]`);
      for (const item of result.checks) {
        console.log(`  ✔ ${item.name} (${item.clause}): ${item.detail}`);
      }
    }
    process.exitCode = 0;
  } catch (e) {
    const formatted = formatValidationError(e);
    if (values.json) {
      console.log(JSON.stringify({ ok: false, error: formatted }, null, 2));
    } else {
      console.error(`✖ 黑盒契约测试失败 [${formatted.code}]：${formatted.message}`);
      if (formatted.path) console.error(`  path: ${formatted.path}`);
      if (formatted.fix) console.error(`  fix: ${formatted.fix}`);
    }
    process.exitCode = 1;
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
    '用法:\n  prismgate new <id> [--template http|web|theme|panel|panel-dynamic|middleware] [--name 名称] [--baseUrl URL]\n  prismgate check [目录] [--strict] [--security] [--json] [--watch]\n  prismgate test [目录] [--strict] [--security] [--json]\n  prismgate serve <目录...> [--port 端口] [--watch]',
  );
  process.exitCode = 1;
}
