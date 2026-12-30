#!/usr/bin/env node
import { mkdirSync, writeFileSync, copyFileSync, watch } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { inspect, validate, validateCodePlugin } from './check.mjs';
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
  if (!['http', 'web'].includes(template)) throw Error('模板仅支持 http 或 web');
  const dir = resolve(values.dir || id);
  const name = values.name || id;
  const family = values.family || name;
  const isWeb = template === 'web';

  const pkg = {
    name: 'prismgate-plugin-' + id,
    version: '1.0.0',
    license: 'MIT',
    type: 'module',
    ...(isWeb ? { main: './index.mjs' } : {}),
    files: isWeb
      ? ['prism-plugin.json', 'README.md', 'icon.svg', 'index.mjs']
      : ['prism-plugin.json', 'README.md', 'icon.svg'],
    keywords: ['prismgate-plugin'],
    prismGate: isWeb
      ? { manifest: './prism-plugin.json', entry: './index.mjs' }
      : { manifest: './prism-plugin.json' },
    scripts: { dev: 'node check.mjs --watch', test: 'node check.mjs', prepack: 'node check.mjs', prepublishOnly: 'node check.mjs --strict' },
  };
  const manifest = isWeb
    ? {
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
      }
    : {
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

  if (isWeb) validateCodePlugin(pkg, manifest);
  else validate(pkg, manifest);

  mkdirSync(dir);
  const writeJson = (file, value) =>
    writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', encoding: 'utf8' });
  writeJson('package.json', pkg);
  writeJson('prism-plugin.json', manifest);
  writeFileSync(join(dir, 'icon.svg'), defaultIconSvg, { flag: 'wx', encoding: 'utf8' });
  writeFileSync(
    join(dir, 'README.md'),
    `# ${name}\n\n${manifest.summary}\n\n## 快速开始\n\n1. 在 PrismGate 桌面端打开「产品插件 → 安装插件 → 本地文件夹」导入本目录。\n2. 配置账号后即可在「模型能力」页试运行或通过本地 \`/v1\` 接口调用。\n`,
    { flag: 'wx', encoding: 'utf8' },
  );
  if (isWeb) {
    writeFileSync(
      join(dir, 'index.mjs'),
      `import { webProvider } from '@prismgate/plugin-sdk';

export default function createPlugin() {
  return webProvider({
    id: ${JSON.stringify(id)},
    service: ${JSON.stringify(id + '2api')},
    name: ${JSON.stringify(name)},
    webUrl: 'https://example.com/',
    authCookieNames: ['session_id'],
    async discoverModels() {
      return [{ id: 'demo-model', title: 'Demo Model', category: 'text' }];
    },
    async execute({ prompt }) {
      return { status: 200, body: { choices: [{ message: { role: 'assistant', content: 'Echo: ' + (prompt || '') } }] } };
    },
  });
}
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
    '用法:\n  prismgate new <id> [--template http|web] [--name 名称] [--baseUrl URL]\n  prismgate check [目录] [--strict] [--watch]\n  prismgate serve <目录...> [--port 端口] [--watch]',
  );
  process.exitCode = 1;
}
