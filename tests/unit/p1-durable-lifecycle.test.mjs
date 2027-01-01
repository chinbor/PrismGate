import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopRequire = createRequire(join(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath, extra = {}) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    packages: 'external',
    nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
    ...extra,
  });
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', out.outputFiles[0].text)(
    desktopRequire,
    mod,
    join(desktopDir, 'dist'),
  );
  return mod.exports;
}

const executorMod = await loadTsModule('packages/gateway/src/executor.ts');
const checkpointMod = await loadTsModule('packages/gateway/src/task-checkpoint.ts');
const codeInstallMod = await loadTsModule('packages/gateway/src/code-install.ts');

const sandbox = mkdtempSync(join(tmpdir(), 'prismgate-p1-durable-'));
after(() => rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 }));
const localPlugins = join(sandbox, 'plugins');
mkdirSync(localPlugins, { recursive: true });
const packagesBundle = await build({
  entryPoints: [join(root, 'packages/gateway/src/packages.ts')],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  nodePaths: [join(root, 'node_modules'), join(desktopDir, 'node_modules')],
  define: { 'process.env.PRISMGATE_PLUGINS_DIR': JSON.stringify(localPlugins) },
});
const packagesEntry = join(sandbox, 'packages.cjs');
writeFileSync(packagesEntry, packagesBundle.outputFiles[0].contents);
const packagesMod = createRequire(import.meta.url)(packagesEntry);

const { executor } = executorMod;
const { listActiveCheckpoints } = checkpointMod;
const { createCodeInstaller } = codeInstallMod;
const { migrateLegacyOfficialPlugins, recordUninstalledPlugin, readUninstalledPlugins } = packagesMod;

function pluginHostFixture(respond) {
  const calls = [];
  return {
    calls,
    has: () => true,
    async callPlugin(_, action, args) {
      if (action === 'endpoint') return { mode: 'web', accountId: args.accountId || 'a', baseUrl: 'plugin:demo' };
      if (action === 'execute') {
        calls.push(args);
        return respond(args, calls.length);
      }
      return {};
    },
  };
}

function openExecutor(home, host) {
  return executor(home, host, () => null);
}

function checkpointRow(home, jobId) {
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    return db.prepare('SELECT * FROM task_checkpoints WHERE job_id=?').get(jobId) ?? null;
  } finally {
    db.close();
  }
}

test('异步任务 202 落盘检查点，进程重启后按检查点恢复纯模型 ID 并在终态清理', async (t) => {
  const home = mkdtempSync(join(sandbox, 'jobs-'));
  const host = pluginHostFixture((args) =>
    args.task
      ? { status: 200, state: 'succeeded', body: { videos: [] } }
      : { status: 202, state: 'processing', remote: 'upstream-202' },
  );
  let run = openExecutor(home, host);
  t.after(() => {
    try { run.close(); } catch {}
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const submitted = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    model: 'clip-v1',
    accountId: 'a',
    kind: 'video',
    requestId: 'durable-1',
    body: { model: 'clip-v1', prompt: 'checkpoint' },
    port: 0,
  });
  assert.equal(submitted.status, 202);
  assert.equal(submitted.body.status, 'processing');
  const jobId = submitted.body.id;
  const saved = checkpointRow(home, jobId);
  assert.ok(saved, '收到 202/remote 后应写入 task_checkpoints');
  assert.equal(saved.product, 'demo');
  assert.equal(saved.account_id, 'a');
  assert.equal(saved.provider_model, 'clip-v1');
  assert.equal(saved.remote, 'upstream-202');
  assert.equal(saved.origin, 'plugin:demo');
  assert.deepEqual(listActiveCheckpoints('demo', home).map((row) => row.job_id), [jobId]);

  run.close();
  const drifted = new DatabaseSync(join(home, 'tasks.db'));
  drifted.prepare('UPDATE jobs SET model=? WHERE id=?').run('legacy2api/clip-v1', jobId);
  drifted.close();

  run = openExecutor(home, host);
  const polled = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    task: jobId,
    kind: 'video',
    port: 0,
  });
  assert.equal(polled.body.status, 'succeeded');
  const pollCall = host.calls.find((item) => item.task === jobId);
  assert.ok(pollCall, '重启后应继续轮询原任务');
  assert.equal(pollCall.model, 'clip-v1');
  assert.equal(pollCall.remote, 'upstream-202');
  assert.equal(checkpointRow(home, jobId), null);
  assert.deepEqual(listActiveCheckpoints('demo', home), []);
});

test('旧服务前缀任务在缺少检查点时仍能恢复纯模型 ID', async (t) => {
  const home = mkdtempSync(join(sandbox, 'prefix-'));
  const host = pluginHostFixture((args) =>
    args.task
      ? { status: 200, state: 'succeeded', body: { videos: [] } }
      : { status: 202, state: 'processing', remote: 'upstream-prefix' },
  );
  const run = openExecutor(home, host);
  t.after(() => {
    run.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const submitted = await run('execute', {
    principal: 'desktop',
    product: 'demo',
    external: true,
    model: 'clip-v2',
    accountId: 'a',
    kind: 'video',
    requestId: 'prefix-1',
    body: { model: 'clip-v2' },
    port: 0,
  });
  const jobId = submitted.body.id;
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.prepare('DELETE FROM task_checkpoints WHERE job_id=?').run(jobId);
  db.prepare('UPDATE jobs SET model=? WHERE id=?').run('legacy2api/clip-v2', jobId);
  db.close();

  const polled = await run('execute', {
    principal: 'desktop',
    task: jobId,
    kind: 'video',
    port: 0,
  });
  assert.equal(polled.body.status, 'succeeded');
  assert.equal(host.calls.at(-1).model, 'clip-v2');
});

function communityPayload(id, version) {
  const files = ['README.md', 'prism-plugin.json', 'index.mjs'];
  return {
    id,
    version,
    codePlugin: true,
    entry: 'index.mjs',
    fileList: files,
    bundleSha256: 'unused',
    packageName: id,
    service: 'extension-' + id,
    bundleFiles: {
      'README.md': `# ${id} ${version}`,
      'prism-plugin.json': JSON.stringify({ id, version }),
      'index.mjs': `export default () => ({ version: ${JSON.stringify(version)} });`,
    },
  };
}

test('热升级注销旧进程前触发限时排空，异常不阻塞且保留检查点', async (t) => {
  const home = mkdtempSync(join(sandbox, 'drain-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const drains = [];
  const registered = new Map();
  const pluginHost = {
    has: (id) => registered.has(id),
    registerExternal: (manifest) => registered.set(manifest.id, manifest),
    unregisterExternal: async (id) => {
      registered.delete(id);
    },
    callPlugin: async (id, action, args) => {
      drains.push({ id, action, args });
      if (action === 'drain') throw Error('插件排空失败');
      return {};
    },
  };
  const installer = createCodeInstaller({
    home,
    pluginHost,
    products: [],
    saveCodeVersion: () => {},
  });
  const { bundleDigest } = await import('../../packages/plugin-sdk/validation.mjs');
  const installed = {};
  async function install(version) {
    const item = communityPayload('drain-demo', version);
    item.bundleSha256 = bundleDigest(item.fileList, item.bundleFiles);
    const { bundleFiles, ...meta } = item;
    await installer.installCode(meta, bundleFiles, installed);
  }
  await install('1.0.0');
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.exec(`CREATE TABLE IF NOT EXISTS task_checkpoints(
    job_id TEXT PRIMARY KEY, product TEXT, account_id TEXT, provider_model TEXT,
    remote TEXT, origin TEXT, state_json TEXT, updated_at REAL)`);
  db.prepare(
    'INSERT INTO task_checkpoints VALUES(?,?,?,?,?,?,?,?)',
  ).run('job-drain', 'drain-demo', 'a', 'clip-v1', 'remote-1', 'plugin:drain-demo', '{}', Date.now() / 1000);
  db.close();

  const started = Date.now();
  await install('1.1.0');
  assert.ok(Date.now() - started < 2500, '排空异常不得长时间阻塞升级');
  assert.equal(installed['drain-demo'].current.version, '1.1.0');
  assert.ok(drains.some((item) => item.action === 'drain' && item.id === 'drain-demo'));
  assert.equal(listActiveCheckpoints('drain-demo', home).length, 1);

  pluginHost.callPlugin = async () => new Promise(() => {});
  const hangStarted = Date.now();
  await install('1.2.0');
  const elapsed = Date.now() - hangStarted;
  assert.ok(elapsed >= 1900 && elapsed < 4000, '排空最多等待约 2 秒，实际 ' + elapsed);
  assert.equal(installed['drain-demo'].current.version, '1.2.0');
  assert.equal(listActiveCheckpoints('drain-demo', home)[0].provider_model, 'clip-v1');
});

test('用户卸载插件后，历史网页会话迁移不得自动装回', async (t) => {
  const home = mkdtempSync(join(sandbox, 'migrate-'));
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  t.after(() => {
    db.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  db.exec('CREATE TABLE config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const put = (key, data) => db.prepare('INSERT INTO config VALUES(?,?)').run(key, JSON.stringify(data));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const commit = 'a'.repeat(40);
  const version = '1.0.0';
  const registry = JSON.stringify({
    community: [],
    official: ['flow'].map((id) => ({
      id, version, kind: 'git', commit, spec: 'https://github.com/prismgate-dev/prismgate-plugin-' + id,
    })),
  });
  const files = (id) => ({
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
  });
  const env = {
    PRISMGATE_REGISTRY_DISABLED: '0',
    PRISMGATE_REGISTRY_URL: 'https://example.invalid/registry.json',
    PRISMGATE_REGISTRY_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }),
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(url);
    if (String(url).endsWith('/registry.json')) return new Response(registry);
    if (String(url).endsWith('/registry.sig')) {
      return Response.json({
        signature: sign(null, Buffer.from(registry), privateKey).toString('base64'),
      });
    }
    const id = String(url).match(/prismgate-plugin-([a-z]+)/)?.[1];
    if (String(url).includes('/commits/')) return Response.json({ sha: commit });
    if (String(url).startsWith('https://api.github.com/')) return Response.json({ default_branch: 'main' });
    const file = id ? files(id)[String(url).split('/').at(-1)] : null;
    return file ? new Response(file) : new Response(null, { status: 404 });
  });

  writeFileSync(join(home, 'web-profiles.json'), JSON.stringify([{ product: 'flow', partition: 'persist: leftover' }]));
  recordUninstalledPlugin(db, 'flow');
  assert.deepEqual(readUninstalledPlugins(db), ['flow']);
  const mounted = new Set();
  await migrateLegacyOfficialPlugins({
    home,
    db,
    pluginHost: {
      has: (id) => mounted.has(id),
      unregisterExternal: async (id) => mounted.delete(id),
      registerExternal: (item) => mounted.add(item.id),
    },
  });
  assert.equal(requests.length, 0);
  assert.deepEqual([...mounted], []);
  assert.equal(db.prepare("SELECT value FROM config WHERE id='plugins'").get(), undefined);
  assert.equal(readFileSync(join(home, 'web-profiles.json'), 'utf8').includes('flow'), true);
});
