import { buildIndex } from '../../scripts/build-market.mjs';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { renameSync, symlinkSync, unlinkSync, existsSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

test('代码插件支持白名单子目录、icon.svg、权限/依赖自检、升级快照与回滚以及 CLI 预检', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const home = mkdtempSync(join(tmpdir(), 'Prism Eco '));
  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  // 1. 验证 SDK CLI 脚手架 (web 模板) + --strict 市场级预检
  const cliDir = join(home, 'scaffold-web');
  execFileSync(
    process.execPath,
    [join(root, 'packages/plugin-sdk/cli.mjs'), 'new', 'eco-demo', '--template', 'web', '--dir', cliDir],
    { windowsHide: true, stdio: 'pipe' },
  );
  execFileSync(
    process.execPath,
    [join(root, 'packages/plugin-sdk/cli.mjs'), 'check', cliDir, '--strict'],
    { windowsHide: true, stdio: 'pipe' },
  );

  // 2. 启动 service 测试子目录、权限声明、环境依赖自检、升级与代码回滚
  let runtime;
  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_TEST_PRESENT_ENV: '1',
    },
  });
  for (let i = 0; i < 200; i++) {
    try {
      runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
    } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid);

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

  const makePayload = (version, modelId) => {
    const id = 'sub-demo';
    const files = ['README.md', 'prism-plugin.json', 'icon.svg', 'index.mjs', 'lib/helper.mjs'];
    const pkg = { name: 'prismgate-plugin-' + id, version, files, prismGate: { manifest: './prism-plugin.json' } };
    const manifest = {
      id,
      name: 'Subdir Demo',
      adapter: id,
      version,
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
      permissions: { network: ['example.com'], cli: ['node'], browser: false, filesystem: 'plugin-data' },
      prerequisites: [
        { kind: 'env', name: 'PRISMGATE_TEST_PRESENT_ENV', label: 'Present Env' },
        { kind: 'env', name: 'PRISMGATE_TEST_MISSING_ENV', label: 'Missing Env', optional: true },
      ],
    };
    return {
      kind: 'folder',
      package: JSON.stringify(pkg),
      manifest: JSON.stringify(manifest),
      bundleFiles: {
        'README.md': `# Subdir Demo v${version}`,
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="16" fill="#4285f4"/></svg>',
        'lib/helper.mjs': `export const modelId = ${JSON.stringify(modelId)};`,
        'index.mjs': `import { modelId } from './lib/helper.mjs';
          export default ({ webProvider }) => webProvider({
            id: 'sub-demo', webUrl: 'https://example.invalid',
            execute: () => ({ status: 200, body: { text: 'v:' + modelId } }),
            discoverModels: () => [{ id: modelId, category: 'text' }],
          });`,
      },
    };
  };

  // 拒绝 node_modules 与超过 2 级子目录
  const v1 = makePayload('1.0.0', 'model-v1');
  for (const bad of ['node_modules/a.mjs', 'a/b/c/too-deep.mjs']) {
    const badPkg = JSON.parse(v1.package);
    badPkg.files.push(bad);
    await assert.rejects(rpc('preview', { ...v1, package: JSON.stringify(badPkg) }));
  }

  // 安装 v1.0.0 并校验 icon.svg、permissions、prerequisites
  const p1 = await rpc('preview', v1);
  assert.ok(p1.item.icon?.startsWith('data:image/svg+xml;base64,'));
  assert.deepEqual(p1.item.permissions.network, ['example.com']);
  await rpc('install', { ticket: p1.ticket });
  await rpc('syncWebAccount', { product: 'sub-demo', profileId: 'p1', label: 'U1' });
  assert.equal((await rpc('models', { product: 'sub-demo' }))[0].id, 'model-v1');

  await assert.rejects(rpc('checkPrerequisites', { prerequisites: [{ kind: 'cli', name: '--help' }] }));
  const prereqRes = await rpc('checkPrerequisites', { product: 'sub-demo' });
  assert.equal(prereqRes.length, 2);
  assert.equal(prereqRes[0].ok, true);
  assert.equal(prereqRes[1].ok, false);

  // 升级到 v1.1.0，校验保留 previous 快照
  const v2 = makePayload('1.1.0', 'model-v2');
  const p2 = await rpc('preview', v2);
  assert.equal(p2.before.version, '1.0.0');
  await rpc('install', { ticket: p2.ticket });
  assert.equal((await rpc('models', { product: 'sub-demo' }))[0].id, 'model-v2');
  const catAfterUpgrade = await rpc('catalog');
  assert.equal(catAfterUpgrade.installed[0].previous.version, '1.0.0');

  // 即使文件内容完全一致，快照也不能通过目录链接读取包外文件。
  const prevLib = join(home, 'installed-plugins', 'sub-demo.prev', 'lib');
  const outside = join(home, 'outside');
  renameSync(prevLib, outside);
  symlinkSync(outside, prevLib, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(rpc('rollback', { id: 'sub-demo' }));
    assert.throws(() => execFileSync(process.execPath, [
      join(root, 'packages/plugin-sdk/cli.mjs'), 'check', join(home, 'installed-plugins', 'sub-demo.prev'),
    ], { windowsHide: true, stdio: 'pipe' }), /越界/);
  } finally {
    unlinkSync(prevLib);
    renameSync(outside, prevLib);
  }

  // 在目录切换后模拟数据库写入失败，必须同时保留当前插件和可再次回滚的快照。
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    db.exec("CREATE TRIGGER deny_save BEFORE INSERT ON config WHEN NEW.id='plugins' BEGIN SELECT RAISE(ABORT,'test'); END");
    const p3 = await rpc('preview', makePayload('1.2.0', 'model-v3'));
    await assert.rejects(rpc('install', { ticket: p3.ticket }));
    assert.equal((await rpc('refreshModels', { product: 'sub-demo' }))[0].id, 'model-v2');
    await assert.rejects(rpc('rollback', { id: 'sub-demo' }));
    assert.equal((await rpc('refreshModels', { product: 'sub-demo' }))[0].id, 'model-v2');
    db.exec('DROP TRIGGER deny_save');
  } finally {
    db.close();
  }

  // 执行代码插件回滚，验证切回 v1.0.0 且可正常发现旧模型
  await rpc('rollback', { id: 'sub-demo' });
  assert.equal((await rpc('models', { product: 'sub-demo' }))[0].id, 'model-v1');
  const catAfterRollback = await rpc('catalog');
  assert.equal(catAfterRollback.installed[0].current.version, '1.0.0');
  assert.equal(catAfterRollback.installed[0].previous, null);

  await rpc('uninstall', { id: 'sub-demo' });
  assert.equal(existsSync(join(home, 'installed-plugins', 'sub-demo.prev')), false);
});
