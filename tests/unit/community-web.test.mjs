import { buildIndex } from '../../scripts/build-market.mjs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');

test('社区网页插件从预览、独立进程运行到卸载', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'Prism 隔离 '));
  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  let runtime;
  async function start() {
    proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
      cwd: desktopDir,
      windowsHide: true,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PRISMGATE_API_PORT: '0',
        PRISMGATE_NEXT_HOME: home,
      },
    });

    for (let i = 0; i < 150; i++) {
      try {
        runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
      } catch {}
      if (runtime?.pid === proc.pid) break;
      await wait(50);
    }
    assert.equal(runtime?.pid, proc.pid);

  }
  await start();
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }
  const id = 'demo-web', product = id, version = '1.0.0';
  const files = ['README.md', 'prism-plugin.json', 'index.mjs', 'models.mjs'];
  const pkg = { name: id, version, files, prismGate: { manifest: './prism-plugin.json' } };
  const input = {
    kind: 'folder', package: JSON.stringify(pkg),
    manifest: JSON.stringify({ id, name: 'Demo', adapter: id, version, protocolVersion: 1,
      accountDriver: 'web', capabilities: ['text'], entry: 'index.mjs' }),
    bundleFiles: {
      'README.md': '# Demo',
      'models.mjs': 'export const model = "offline-demo";',
      'index.mjs': `import { model } from './models.mjs';
        export default ({ webProvider }) => webProvider({
          id: 'demo-web', webUrl: 'https://example.invalid',
          execute: () => ({ status: 200, body: { text: 'demo reply' } }),
          discoverModels: () => [{ id: model, category: 'text', pid: process.pid }],
        });`,
    },
  };
  for (const bad of ['../outside.mjs', 'bin.exe', 'INDEX.mjs', 'aux.md'])
    await assert.rejects(rpc('preview', { ...input, package: JSON.stringify({ ...pkg, files: [...files, bad] }) }));
  const { ticket, item } = await rpc('preview', input);
  assert.equal(item.codePlugin, true);
  assert.equal(item.bundleFiles, undefined);
  assert.match(item.bundleSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(item.fileList, [...files, 'package.json'].sort());
  const dir = join(home, 'installed-plugins', id);
  assert.equal(existsSync(dir), false);
  await rpc('install', { ticket });
  assert.equal((await rpc('catalog')).installed[0].current.bundleFiles, undefined);
  await rpc('syncWebAccount', { product, profileId: 'sample', label: 'Demo' });
  assert.equal((await rpc('accounts', { product })).length, 1);
  const [model] = await rpc('models', { product });
  assert.equal(model.id, 'offline-demo');
  const result = await rpc('testModel', { product, model: model.id, prompt: 'demo' });
  assert.equal(result.text, 'demo reply');
  assert.ok(model.pid && model.pid !== proc.pid);
  assert.ok((await rpc('options')).some(x => x.id === id + '/' + model.id));
  const exited = once(proc, 'exit');
  proc.kill();
  await exited;
  await start();
  assert.equal((await rpc('accounts', { product })).length, 1);
  await rpc('toggle', { id });
  await assert.rejects(rpc('accounts', { product }));
  await rpc('toggle', { id });
  assert.equal((await rpc('accounts', { product })).length, 1);
  await rpc('install', { ticket: (await rpc('preview', input)).ticket });
  writeFileSync(join(dir, 'models.mjs'), 'export const model = "changed";');
  await assert.rejects(rpc('accounts', { product }), /文件已变更/);
  await rpc('uninstall', { id });
  assert.equal(existsSync(dir), false);
  await assert.rejects(rpc('models', { product }));
  await rpc('install', { ticket: (await rpc('preview', input)).ticket });
  assert.deepEqual(await rpc('accounts', { product }), []);
  await rpc('uninstall', { id });
});

test('市场按提交和 npm 完整性审核代码包，拒绝超限源码和重复 ID', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-market-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const id = 'demo-market', version = '1.0.0', commit = 'a'.repeat(40);
  const names = ['prism-plugin.json', 'README.md', 'index.mjs'];
  const files = {
    'package.json': JSON.stringify({ name: id, version, files: names, prismGate: { manifest: 'prism-plugin.json' } }),
    'prism-plugin.json': JSON.stringify({ id, adapter: id, accountDriver: 'web+api-key', entry: 'index.mjs',
      version, protocolVersion: 1, name: 'Demo', capabilities: ['text'] }),
    'README.md': '# Demo',
    'index.mjs': 'throw Error("审核期间不得执行")',
  };
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const tar = createRequire(join(desktopDir, 'package.json'))('tar');
  const archive = join(dir, 'demo.tgz');
  await tar.create({ cwd: dir, prefix: 'package', file: archive, gzip: true }, Object.keys(files));
  const raw = readFileSync(archive);
  const tarball = 'https://registry.npmjs.org/demo-market/-/demo-market-1.0.0.tgz';
  const dist = { tarball, integrity: 'sha512-' + createHash('sha512').update(raw).digest('base64') };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === tarball) return new Response(raw);
    if (url === 'https://registry.npmjs.org/demo-market/1.0.0') return Response.json({ name: id, version, dist });
    assert.ok(url.startsWith('https://raw.githubusercontent.com/demo/market/' + commit + '/'));
    return new Response(files[url.split('/').pop()]);
  });
  const git = { tier: 'verified', kind: 'git', spec: 'https://github.com/demo/market#' + commit };
  const npm = { tier: 'verified', kind: 'npm', spec: id + '@' + version };
  for (const source of [git, npm]) assert.equal((await buildIndex([source])).community[0].codePlugin, true);
  await assert.rejects(buildIndex([git, npm]), /重复插件 ID/);
  files['index.mjs'] = 'x'.repeat(262145);
  await assert.rejects(buildIndex([git]), /超出大小限制/);
  dist.integrity = 'sha512-invalid';
  await assert.rejects(buildIndex([npm]), /完整性错误/);
});
