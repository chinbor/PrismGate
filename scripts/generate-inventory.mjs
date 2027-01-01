import { readdir, readFile, writeFile } from 'node:fs/promises';
import tools from '../desktop/mcp-tools.json' with { type: 'json' };

const pluginsRoot = new URL('../plugins/', import.meta.url);
const categoryLabels = {
  workspace: '工作区',
  manage: '管理',
  protocol: '协议',
  system: '系统',
};

const dirs = (await readdir(pluginsRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && entry.name.startsWith('core-'))
  .map((entry) => entry.name)
  .toSorted();

const rows = [
  '# PrismGate 离线能力清单',
  '',
  '运行 `node scripts/generate-inventory.mjs` 更新。本表列出宿主内置核心模块。产品插件由市场安装，不随本仓库源码分发。',
  '',
  '| 模块 | 标识 | 分类 | 默认启用 | 说明 |',
  '| --- | --- | --- | --- | --- |',
];

for (const dir of dirs) {
  const manifest = JSON.parse(await readFile(new URL(dir + '/plugin.json', pluginsRoot), 'utf8'));
  if (manifest.dir !== dir) throw Error('内置模块目录与清单不一致：' + dir);
  if (typeof manifest.id !== 'string' || !manifest.id.startsWith('core.')) {
    throw Error('内置模块标识无效：' + dir);
  }
  const category = categoryLabels[manifest.category] || manifest.category || '';
  rows.push(
    '| ' +
      (manifest.name || dir) +
      ' | `' +
      manifest.id +
      '` | ' +
      category +
      ' | ' +
      (manifest.defaultEnabled === false ? '否' : '是') +
      ' | ' +
      (manifest.description || '') +
      ' |',
  );
}

if (dirs.length === 0) throw Error('未找到内置核心模块');

rows.push(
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
