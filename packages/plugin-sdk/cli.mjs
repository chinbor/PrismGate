#!/usr/bin/env node
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';
import { validate } from './check.mjs';
import { serve } from './host.mjs';

const {
  positionals: [command, ...args],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    watch: { type: 'boolean' },
    ...Object.fromEntries(
      ['baseUrl', 'dir', 'name', 'family', 'port'].map((key) => [key, { type: 'string' }]),
    ),
  },
});
if (command === 'new') {
  const [id] = args;
  if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id)) throw Error('请提供有效插件 ID');
  const dir = resolve(values.dir || id);
  const name = values.name || id;
  const pkg = {
    name: 'prismgate-plugin-' + id,
    version: '1.0.0',
    type: 'module',
    files: ['prism-plugin.json'],
    keywords: ['prismgate-plugin'],
    prismGate: { manifest: './prism-plugin.json' },
    scripts: { dev: 'node check.mjs --watch', test: 'node check.mjs', prepack: 'node check.mjs' },
  };
  const manifest = {
    id,
    name,
    family: values.family || name,
    version: '1.0.0',
    protocolVersion: 1,
    adapter: 'openai-http',
    capabilities: ['text'],
    runtime: { type: 'openai-http', baseUrl: values.baseUrl || 'https://api.example.com/v1' },
  };
  validate(pkg, manifest);
  mkdirSync(dir);
  const write = (file, value) =>
    writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  write('package.json', pkg);
  write('prism-plugin.json', manifest);
  copyFileSync(new URL('./check.mjs', import.meta.url), join(dir, 'check.mjs'));
  console.log('已创建 ' + dir + '，进入目录后运行 npm run dev 或 npm pack');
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
  console.error('prismgate new <id> [--baseUrl URL] | prismgate serve <目录...> [--port 端口] [--watch]');
  process.exitCode = 1;
}
