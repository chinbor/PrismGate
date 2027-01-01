import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

// 使用宿主注入的 SDK 工厂，临时包无需 node_modules 或网络。
export function writeProvider(root, id, { name = id, capabilities = ['text'], driver = 'web', spec = '' } = {}) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  const version = '1.0.0';
  const files = ['README.md', 'icon.svg', 'prism-plugin.json', 'index.mjs'];
  const pkg = {
    name: '@prismgate/plugin-' + id, type: 'module', main: './index.mjs', version, files,
    prismGate: { manifest: './prism-plugin.json' },
  };
  const manifest = {
    id, name, version, adapter: id, service: id + '2api', protocolVersion: 1,
    accountDriver: driver, capabilities, entry: 'index.mjs', summary: 'Offline SDK protocol fixture',
  };
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(dir, 'prism-plugin.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'README.md'), '# ' + name + '\nOffline SDK protocol fixture.\n');
  writeFileSync(join(dir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>');
  writeFileSync(join(dir, 'index.mjs'), `export default ({ webProvider }) => webProvider({
    id: ${JSON.stringify(id)}, webUrl: 'https://example.invalid/',
    ${spec}
  });`);
  return dir;
}

// node --test 按文件隔离进程。必须在导入网关模块前完成发现目录的设置。
export function useProviders(providers) {
  const root = mkdtempSync(join(tmpdir(), 'prism-protocol-'));
  const prior = process.env.PRISMGATE_PLUGINS_DIR;
  const priorFixtures = process.env.PRISMGATE_TEST_PROVIDERS;
  process.env.PRISMGATE_TEST_PROVIDERS = JSON.stringify(Object.fromEntries(Object.keys(providers).map(id => [id, {
    empty: id === 'flow', running: id === 'flow', offlineSwitch: id === 'vids',
    model: id === 'flow' ? 'fixture'.repeat(30) : 'vid',
  }])));
  after(() => {
    if (priorFixtures === undefined) delete process.env.PRISMGATE_TEST_PROVIDERS;
    else process.env.PRISMGATE_TEST_PROVIDERS = priorFixtures;
    if (prior === undefined) delete process.env.PRISMGATE_PLUGINS_DIR;
    else process.env.PRISMGATE_PLUGINS_DIR = prior;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const [id, options] of Object.entries(providers)) writeProvider(root, id, options);
  process.env.PRISMGATE_PLUGINS_DIR = root;
  return root;
}
