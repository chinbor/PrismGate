import { readFile, writeFile } from 'node:fs/promises';
import { instantiate } from '../packages/plugin-sdk/instantiate.mjs';
import { existsSync } from 'node:fs';
import tools from '../desktop/mcp-tools.json' with { type: 'json' };

const preinstallPath = new URL('../config/preinstalled.json', import.meta.url);
const ids = existsSync(preinstallPath) ? JSON.parse(await readFile(preinstallPath, 'utf8')) : [];
const root = new URL('../plugins/', import.meta.url);
const rows = [
  '# PrismGate 离线能力清单',
  '',
  '运行 `node scripts/generate-inventory.mjs` 更新。插件声明的类别用于描述接入范围，实际可用模型由账号连接的服务返回。',
  '',
  '| 插件 | 版本 | 类别 | 接入方式 |',
  '| --- | --- | --- | --- |',
];
const offline = [];
for (const id of ids.toSorted()) {
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw Error('预装插件标识无效');
  const manifest = JSON.parse(await readFile(new URL(id + '/prism-plugin.json', root), 'utf8'));
  const factory = (await import(new URL(id + '/index.mjs', root))).default;
  const plugin = instantiate(factory);
  if (plugin.id !== manifest.id || manifest.id !== id) throw Error('插件标识不一致');
  const ctx = { manifest, store: { read: () => null } };
  const status = await plugin.status(ctx);
  rows.push(
    '| ' +
      manifest.name +
      ' | ' +
      manifest.version +
      ' | ' +
      manifest.capabilities.join(', ') +
      ' | ' +
      (status.supportsWebAuth
        ? status.defaultUrl
          ? `网页登录 / ${status.defaultUrl}`
          : '网页登录（原生协议）'
        : status.defaultUrl || '需配置') +
      ' |',
  );
  for (const m of await plugin.models(ctx)) {
    if (m.offline) offline.push('- ' + manifest.id + '/' + m.id + ' · ' + m.computeTier);
  }
}
rows.push(
  '',
  '## 离线参考模型',
  '',
  '以下模型不会自动加入路由。',
  '',
  ...offline,
  '',
  '## MCP 工具',
  '',
  ...tools.map((t) => '- `' + t.name + '`'),
  '',
);
const file = new URL('../docs/inventory.md', import.meta.url);
const result = rows.join('\n');
if (process.argv.includes('--check')) {
  if ((await readFile(file, 'utf8')).replaceAll('\r\n', '\n') !== result) throw Error('请重新生成能力清单');
} else await writeFile(file, result);
