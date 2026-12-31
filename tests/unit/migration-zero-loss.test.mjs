import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const desktop = join(root, 'desktop');
const { build } = createRequire(join(desktop, 'package.json'))('esbuild');
const sandbox = mkdtempSync(join(tmpdir(), 'prismgate-migration-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
const local = join(sandbox, 'plugins');
const commit = 'a'.repeat(40);
const version = '1.0.0';
function files(id) {
  return {
    'package.json': JSON.stringify({
      name: '@prismgate/plugin-' + id, version, prismGate: { manifest: './prism-plugin.json' },
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
    }),
    'prism-plugin.json': JSON.stringify({
      id, version, name: id, adapter: id, protocolVersion: 1, accountDriver: 'web',
      capabilities: ['text'], entry: 'index.mjs',
    }),
    'README.md': '# ' + id,
    'index.mjs': 'export default () => ({});',
  };
}
for (const id of ['core-example', 'localdemo']) {
  mkdirSync(join(local, id), { recursive: true });
  for (const [name, data] of Object.entries(files(id))) writeFileSync(join(local, id, name), data);
}
const result = await build({
  entryPoints: [join(root, 'packages/gateway/src/packages.ts')],
  bundle: true, write: false, format: 'cjs', platform: 'node',
  nodePaths: [join(desktop, 'node_modules')],
  define: { 'process.env.PRISMGATE_PLUGINS_DIR': JSON.stringify(local) },
});
const entry = join(sandbox, 'packages.cjs');
writeFileSync(entry, result.outputFiles[0].contents);
const { migrateLegacyOfficialPlugins, ids, products } = createRequire(import.meta.url)(entry);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const registry = JSON.stringify({
  community: [],
  official: ['aistudio', 'flow'].map(id => ({
    id, version, kind: 'git', commit, spec: 'https://github.com/prismgate-dev/prismgate-plugin-' + id,
  })),
});
function fixture(t) {
  const home = mkdtempSync(join(sandbox, 'home-'));
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const put = (key, data) => db.prepare('INSERT INTO config VALUES(?,?)').run(key, JSON.stringify(data, null, 2));
  const state = () => JSON.parse(db.prepare("SELECT value FROM config WHERE id='plugins'").get()?.value || '{}');
  const snapshot = () => db.prepare("SELECT * FROM config WHERE id!='plugins' ORDER BY id").all();
  const profilePath = join(home, 'web-profiles.json');
  const mounted = new Set();
  const pluginHost = {
    has: id => mounted.has(id),
    unregisterExternal: async id => mounted.delete(id),
    registerExternal: (item, dir) => {
      assert.equal(dir, join(home, 'installed-plugins', item.id));
      assert.equal(readFileSync(join(dir, 'index.mjs'), 'utf8'), files(item.id)['index.mjs']);
      mounted.add(item.id);
    },
  };
  const requests = [];
  const failures = new Set();
  const env = {
    PRISMGATE_REGISTRY_DISABLED: '0',
    PRISMGATE_REGISTRY_URL: 'https://example.invalid/registry.json',
    PRISMGATE_REGISTRY_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url.endsWith('/registry.json')) return new Response(registry);
    if (url.endsWith('/registry.sig')) return Response.json({
      signature: sign(null, Buffer.from(failures.has('signature') ? 'invalid' : registry), privateKey).toString('base64'),
    });
    const id = url.match(/prismgate-plugin-([a-z]+)/)?.[1];
    if (!id || failures.has(id)) throw Error('模拟下载失败');
    if (url.includes('/commits/')) return Response.json({ sha: commit });
    if (url.startsWith('https://api.github.com/')) return Response.json({ default_branch: 'main' });
    const file = files(id)[url.split('/').at(-1)];
    return file ? new Response(file) : new Response(null, { status: 404 });
  });
  return { home, put, state, snapshot, profilePath, requests, failures, mounted,
    migrate: () => migrateLegacyOfficialPlugins({ home, db, pluginHost }) };
}

test('保留原始账号和网页分区记录，安装并启用两个官方插件，重复启动不下载', async t => {
  const f = fixture(t);
  f.put('ext-accounts/aistudio', [{ id: 'fake', cachedModels: ['demo'], modelsUpdatedAt: 10 }]);
  f.put('groups', [{ id: 'demo' }]);
  const profiles = JSON.stringify([{ product: 'flow', partition: 'persist:fake' }]);
  writeFileSync(f.profilePath, profiles);
  const before = f.snapshot();
  await f.migrate();
  assert.deepEqual(f.snapshot(), before);
  assert.equal(readFileSync(f.profilePath, 'utf8'), profiles);
  assert.deepEqual([...f.mounted].sort(), ['aistudio', 'flow']);
  for (const id of f.mounted) assert.equal(f.state()[id].enabled, true);
  f.requests.length = 0;
  await f.migrate();
  assert.equal(f.requests.length, 0);
});

test('新用户、空账号、已有本地或已安装目录均不触发网络请求', async t => {
  const f = fixture(t);
  await f.migrate();
  assert.deepEqual(ids, ['localdemo']);
  assert.equal(products[0].id, 'localdemo');
  f.put('ext-accounts/aistudio', []);
  f.put('plugin/other/ext-accounts/aistudio', [{}]);
  f.put('ext-accounts/localdemo', [{}]);
  f.put('ext-accounts/flow', [{}]);
  mkdirSync(join(f.home, 'installed-plugins', 'flow'), { recursive: true });
  await f.migrate();
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.state(), {});
});

test('单个下载失败不影响其他插件，保留命名空间账号并允许下次重试', async t => {
  const f = fixture(t);
  for (const id of ['aistudio', 'flow']) f.put('plugin/' + id + '/ext-accounts/' + id, [{ id: 'fake' }]);
  const before = f.snapshot();
  f.failures.add('aistudio');
  await f.migrate();
  assert.deepEqual(Object.keys(f.state()), ['flow']);
  assert.deepEqual(f.snapshot(), before);
  f.failures.clear();
  await f.migrate();
  assert.deepEqual(Object.keys(f.state()).sort(), ['aistudio', 'flow']);
  assert.deepEqual(f.snapshot(), before);
});

test('签名无效时不从未验签的市场自动安装', async t => {
  const f = fixture(t);
  f.put('ext-accounts/aistudio', [{}]);
  f.failures.add('signature');
  await f.migrate();
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.state(), {});
});
