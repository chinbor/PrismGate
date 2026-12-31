import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const tar = createRequire(join(desktopDir, 'package.json'))('tar');

const SVG_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="28" height="28" x="2" y="2" rx="6" fill="#3b82f6"/></svg>';

function buildCodePluginFiles({
  id,
  packageName = id,
  name = 'Demo Plugin',
  version = '1.0.0',
  modelId = `${id}-model-${version}`,
  replyText = `reply-${version}`,
  changelog = `# Changelog\n\n## [${version}]\n- 发布 ${version}\n`,
}) {
  const files = ['README.md', 'CHANGELOG.md', 'icon.svg', 'prism-plugin.json', 'index.mjs'];
  const pkg = {
    name: packageName,
    version,
    files,
    prismGate: { manifest: './prism-plugin.json' },
  };
  const manifest = {
    id,
    name,
    adapter: id,
    version,
    protocolVersion: 1,
    accountDriver: 'web',
    capabilities: ['text'],
    entry: 'index.mjs',
    permissions: { network: ['example.invalid'], browser: false, filesystem: 'plugin-data' },
  };
  const indexCode = `export default ({ webProvider }) => webProvider({
  id: ${JSON.stringify(id)},
  webUrl: 'https://example.invalid',
  execute: () => ({ status: 200, body: { text: ${JSON.stringify(replyText)} } }),
  discoverModels: () => [{ id: ${JSON.stringify(modelId)}, category: 'text' }],
});`;
  return {
    'package.json': JSON.stringify(pkg),
    'prism-plugin.json': JSON.stringify(manifest),
    'README.md': `# ${name} v${version}\n`,
    'CHANGELOG.md': changelog,
    'icon.svg': SVG_ICON,
    'index.mjs': indexCode,
  };
}

async function packTgz(workDir, fileName, fileMap) {
  const srcDir = join(workDir, 'src-' + fileName.replace(/[^a-zA-Z0-9._-]/g, '_'));
  mkdirSync(srcDir, { recursive: true });
  for (const [name, content] of Object.entries(fileMap)) {
    writeFileSync(join(srcDir, name), content, 'utf8');
  }
  const outFile = join(workDir, fileName);
  await tar.create({ cwd: srcDir, prefix: 'package', file: outFile, gzip: true }, Object.keys(fileMap));
  return readFileSync(outFile);
}

async function startService(t, { mockConfigPath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-modes-'));
  const home = join(dir, 'home');
  const hook = mockConfigPath
    ? `
      import fs from 'node:fs';
      const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(mockConfigPath)}, 'utf8'));
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (cfg.json && Object.hasOwn(cfg.json, u)) {
          return Response.json(cfg.json[u]);
        }
        if (cfg.text && Object.hasOwn(cfg.text, u)) {
          return new Response(cfg.text[u], { status: 200 });
        }
        if (cfg.binary && Object.hasOwn(cfg.binary, u)) {
          return new Response(fs.readFileSync(cfg.binary[u]), { status: 200 });
        }
        if (u.startsWith('https://api.github.com/') || u.startsWith('https://raw.githubusercontent.com/') || u.startsWith('https://registry.npmjs.org/')) {
          return new Response('not found', { status: 404 });
        }
        return origFetch(url, init);
      };
    `
    : '';
  const child = fork(resolve(desktopDir, 'dist/service.cjs'), [], {
    cwd: desktopDir,
    ...(hook ? { execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] } : {}),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
    },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });

  const file = join(home, 'runtime.json');
  for (let i = 0; i < 200 && !existsSync(file); i++) await wait(25);
  const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
  async function rpc(action, args = {}) {
    const res = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const body = await res.json();
    if (body.error) throw Error(body.error);
    return body.data;
  }
  return { dir, home, rpc };
}

test('模式 1（GitHub 仓库）：预览、安装、运行、同源升级、回滚与卸载', { timeout: 25000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'prism-git-mock-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 4 }));

  const id = 'mode-git-demo';
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const v1Files = buildCodePluginFiles({
    id,
    packageName: 'prismgate-plugin-mode-git-demo',
    name: 'Git Mode Demo',
    version: '1.0.0',
    modelId: 'git-model-v1',
    replyText: 'git-v1-ok',
    changelog: '# Changelog\n\n## [1.0.0]\n- 初始版本\n',
  });
  const v2Files = buildCodePluginFiles({
    id,
    packageName: 'prismgate-plugin-mode-git-demo',
    name: 'Git Mode Demo',
    version: '1.1.0',
    modelId: 'git-model-v2',
    replyText: 'git-v2-ok',
    changelog: '# Changelog\n\n## [1.1.0]\n- 新增 v2 推理支持\n\n## [1.0.0]\n- 初始版本\n',
  });

  const mockCfg = {
    json: {
      'https://api.github.com/repos/demo-org/git-demo': { default_branch: 'main' },
      'https://api.github.com/repos/demo-org/git-demo/commits/main': { sha: sha1 },
      [`https://api.github.com/repos/demo-org/git-demo/commits/${sha2}`]: { sha: sha2 },
    },
    text: {},
  };
  for (const [name, content] of Object.entries(v1Files)) {
    mockCfg.text[`https://raw.githubusercontent.com/demo-org/git-demo/${sha1}/${name}`] = content;
  }
  for (const [name, content] of Object.entries(v2Files)) {
    mockCfg.text[`https://raw.githubusercontent.com/demo-org/git-demo/${sha2}/${name}`] = content;
  }
  const mockConfigPath = join(workDir, 'mock.json');
  writeFileSync(mockConfigPath, JSON.stringify(mockCfg), 'utf8');

  const { rpc } = await startService(t, { mockConfigPath });

  // 1. 首次预览与安装
  const p1 = await rpc('preview', { kind: 'git', spec: 'https://github.com/demo-org/git-demo' });
  assert.equal(p1.item.kind, 'git');
  assert.equal(p1.item.commit, sha1);
  assert.equal(p1.item.version, '1.0.0');
  assert.equal(p1.sourceConflict, undefined);
  await rpc('install', { ticket: p1.ticket });

  await rpc('syncWebAccount', { product: id, profileId: 'p1', label: 'GitUser' });
  const models1 = await rpc('models', { product: id });
  assert.equal(models1[0].id, 'git-model-v1');
  const test1 = await rpc('testModel', { product: id, model: 'git-model-v1', prompt: 'hi' });
  assert.equal(test1.text, 'git-v1-ok');

  // 2. 同源新提交升级
  const p2 = await rpc('preview', { kind: 'git', spec: `https://github.com/demo-org/git-demo#${sha2}` });
  assert.equal(p2.before.version, '1.0.0');
  assert.equal(p2.item.version, '1.1.0');
  assert.match(p2.item.changelogRange || '', /新增 v2 推理支持/);
  assert.equal(p2.sourceConflict, undefined);
  await rpc('install', { ticket: p2.ticket });
  assert.equal((await rpc('models', { product: id }))[0].id, 'git-model-v2');

  // 3. 回滚与卸载
  await rpc('rollback', { id });
  assert.equal((await rpc('models', { product: id }))[0].id, 'git-model-v1');
  await rpc('uninstall', { id });
  assert.equal((await rpc('catalog')).installed.some((x) => x.current?.id === id), false);
});

test('模式 2（npm 包）：预览、安装、升级、卸载与 sha512 篡改拦截', { timeout: 25000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'prism-npm-mock-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 4 }));

  const id = 'mode-npm-demo';
  const pkgName = '@demo/npm-plugin';
  const v1Buf = await packTgz(
    workDir,
    'npm-plugin-1.0.0.tgz',
    buildCodePluginFiles({
      id,
      packageName: pkgName,
      name: 'NPM Mode Demo',
      version: '1.0.0',
      modelId: 'npm-model-v1',
      replyText: 'npm-v1-ok',
    }),
  );
  const v2Buf = await packTgz(
    workDir,
    'npm-plugin-1.1.0.tgz',
    buildCodePluginFiles({
      id,
      packageName: pkgName,
      name: 'NPM Mode Demo',
      version: '1.1.0',
      modelId: 'npm-model-v2',
      replyText: 'npm-v2-ok',
      changelog: '# Changelog\n\n## [1.1.0]\n- npm 升级特性\n\n## [1.0.0]\n- 初始版本\n',
    }),
  );

  const v1Path = join(workDir, 'npm-plugin-1.0.0.tgz');
  const v2Path = join(workDir, 'npm-plugin-1.1.0.tgz');
  const v1Url = 'https://registry.npmjs.org/@demo/npm-plugin/-/npm-plugin-1.0.0.tgz';
  const v2Url = 'https://registry.npmjs.org/@demo/npm-plugin/-/npm-plugin-1.1.0.tgz';
  const badUrl = 'https://registry.npmjs.org/@demo/npm-bad/-/npm-bad-1.0.0.tgz';

  const mockCfg = {
    json: {
      'https://registry.npmjs.org/@demo%2fnpm-plugin/1.0.0': {
        name: pkgName,
        version: '1.0.0',
        dist: {
          tarball: v1Url,
          integrity: 'sha512-' + createHash('sha512').update(v1Buf).digest('base64'),
        },
      },
      'https://registry.npmjs.org/@demo%2fnpm-plugin/1.1.0': {
        name: pkgName,
        version: '1.1.0',
        dist: {
          tarball: v2Url,
          integrity: 'sha512-' + createHash('sha512').update(v2Buf).digest('base64'),
        },
      },
      'https://registry.npmjs.org/@demo%2fnpm-bad/1.0.0': {
        name: '@demo/npm-bad',
        version: '1.0.0',
        dist: {
          tarball: badUrl,
          integrity: 'sha512-tampered-digest',
        },
      },
    },
    binary: {
      [v1Url]: v1Path,
      [v2Url]: v2Path,
      [badUrl]: v1Path,
    },
  };
  const mockConfigPath = join(workDir, 'mock.json');
  writeFileSync(mockConfigPath, JSON.stringify(mockCfg), 'utf8');

  const { rpc } = await startService(t, { mockConfigPath });

  // 1. 安装 v1.0.0
  const p1 = await rpc('preview', { kind: 'npm', spec: `${pkgName}@1.0.0` });
  assert.equal(p1.item.kind, 'npm');
  assert.equal(p1.item.version, '1.0.0');
  assert.ok(p1.item.integrity?.startsWith('sha512-'));
  await rpc('install', { ticket: p1.ticket });
  await rpc('syncWebAccount', { product: id, profileId: 'p1', label: 'NpmUser' });
  assert.equal((await rpc('models', { product: id }))[0].id, 'npm-model-v1');

  // 2. 升级到 v1.1.0
  const p2 = await rpc('preview', { kind: 'npm', spec: `${pkgName}@1.1.0` });
  assert.equal(p2.before.version, '1.0.0');
  assert.match(p2.item.changelogRange || '', /npm 升级特性/);
  await rpc('install', { ticket: p2.ticket });
  assert.equal((await rpc('models', { product: id }))[0].id, 'npm-model-v2');

  // 3. 卸载
  await rpc('uninstall', { id });
  assert.equal((await rpc('catalog')).installed.some((x) => x.current?.id === id), false);

  // 4. sha512 篡改被拒
  await assert.rejects(rpc('preview', { kind: 'npm', spec: '@demo/npm-bad@1.0.0' }), /完整性错误/);
});

test('模式 3（本地目录）与模式 4（本地 .tgz 压缩包）：全生命周期、互通升级、防劫持拦截与移除校验', { timeout: 30000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'prism-local-modes-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 4 }));

  const { rpc } = await startService(t);

  // --- 移除校验：kind: 'example' 必须被明确拒绝 ---
  await assert.rejects(rpc('preview', { kind: 'example' }), /不支持的安装来源类型|插件包格式错误/);

  // --- 模式 3：本地目录 folder 安装 -> 升级 -> 回滚 -> 卸载 ---
  const folderId = 'mode-folder-demo';
  const makeFolderInput = (version, modelId) => {
    const f = buildCodePluginFiles({
      id: folderId,
      packageName: 'prismgate-plugin-mode-folder-demo',
      name: 'Folder Mode Demo',
      version,
      modelId,
      changelog: `# Changelog\n\n## [${version}]\n- 本地目录版本 ${version}\n`,
    });
    return {
      kind: 'folder',
      package: f['package.json'],
      manifest: f['prism-plugin.json'],
      readme: f['README.md'],
      changelog: f['CHANGELOG.md'],
      icon: f['icon.svg'],
      bundleFiles: {
        'README.md': f['README.md'],
        'CHANGELOG.md': f['CHANGELOG.md'],
        'icon.svg': f['icon.svg'],
        'index.mjs': f['index.mjs'],
      },
    };
  };

  const fp1 = await rpc('preview', makeFolderInput('1.0.0', 'folder-model-v1'));
  assert.equal(fp1.item.kind, 'folder');
  assert.equal(fp1.item.source, '本地文件夹');
  await rpc('install', { ticket: fp1.ticket });
  await rpc('syncWebAccount', { product: folderId, profileId: 'p1', label: 'FolderUser' });
  assert.equal((await rpc('models', { product: folderId }))[0].id, 'folder-model-v1');

  const fp2 = await rpc('preview', makeFolderInput('1.1.0', 'folder-model-v2'));
  assert.equal(fp2.before.version, '1.0.0');
  await rpc('install', { ticket: fp2.ticket });
  assert.equal((await rpc('models', { product: folderId }))[0].id, 'folder-model-v2');

  await rpc('rollback', { id: folderId });
  assert.equal((await rpc('models', { product: folderId }))[0].id, 'folder-model-v1');
  await rpc('uninstall', { id: folderId });
  assert.equal((await rpc('catalog')).installed.some((x) => x.current?.id === folderId), false);

  // --- 模式 4：本地 .tgz 压缩包安装 -> 升级（changelogRange）-> 回滚 -> folder 互通 -> 异包名拦截 -> 卸载 ---
  const tgzId = 'mode-tgz-demo';
  const tgzPkgName = '@local/mode-tgz-demo';
  const tgzV1Buf = await packTgz(
    workDir,
    'mode-tgz-demo-1.0.0.tgz',
    buildCodePluginFiles({
      id: tgzId,
      packageName: tgzPkgName,
      name: 'TGZ Mode Demo',
      version: '1.0.0',
      modelId: 'tgz-model-v1',
      replyText: 'tgz-v1-ok',
      changelog: '# Changelog\n\n## [1.0.0]\n- 压缩包初始版\n',
    }),
  );
  const tgzV2Buf = await packTgz(
    workDir,
    'mode-tgz-demo-1.1.0.tgz',
    buildCodePluginFiles({
      id: tgzId,
      packageName: tgzPkgName,
      name: 'TGZ Mode Demo',
      version: '1.1.0',
      modelId: 'tgz-model-v2',
      replyText: 'tgz-v2-ok',
      changelog: '# Changelog\n\n## [1.1.0]\n- 压缩包新增流式响应\n\n## [1.0.0]\n- 压缩包初始版\n',
    }),
  );

  const tp1 = await rpc('preview', {
    kind: 'tgz',
    fileName: '../evil-path/mode-tgz-demo-1.0.0.tgz',
    archiveBase64: tgzV1Buf.toString('base64'),
  });
  assert.equal(tp1.item.kind, 'tgz');
  assert.equal(tp1.item.source, 'mode-tgz-demo-1.0.0.tgz');
  assert.ok(tp1.item.integrity?.startsWith('sha256-'));
  assert.ok(tp1.item.icon?.startsWith('data:image/svg+xml;base64,'));
  assert.match(tp1.item.bundleSha256 || '', /^[a-f0-9]{64}$/);
  await rpc('install', { ticket: tp1.ticket });

  await rpc('syncWebAccount', { product: tgzId, profileId: 'p1', label: 'TgzUser' });
  assert.equal((await rpc('models', { product: tgzId }))[0].id, 'tgz-model-v1');
  const tgzTest = await rpc('testModel', { product: tgzId, model: 'tgz-model-v1', prompt: 'hi' });
  assert.equal(tgzTest.text, 'tgz-v1-ok');

  // 新版 .tgz 升级并检查 changelogRange
  const tp2 = await rpc('preview', {
    kind: 'tgz',
    fileName: 'mode-tgz-demo-1.1.0.tgz',
    archiveBase64: tgzV2Buf.toString('base64'),
  });
  assert.equal(tp2.before.version, '1.0.0');
  assert.match(tp2.item.changelogRange || '', /压缩包新增流式响应/);
  assert.doesNotMatch(tp2.item.changelogRange || '', /压缩包初始版/);
  assert.equal(tp2.sourceConflict, undefined);
  await rpc('install', { ticket: tp2.ticket });
  assert.equal((await rpc('models', { product: tgzId }))[0].id, 'tgz-model-v2');

  // 回滚到 v1.0.0
  await rpc('rollback', { id: tgzId });
  assert.equal((await rpc('models', { product: tgzId }))[0].id, 'tgz-model-v1');

  // 同包名 folder ↔ tgz 允许本地重装升级
  const folderInteropFiles = buildCodePluginFiles({
    id: tgzId,
    packageName: tgzPkgName,
    name: 'TGZ Mode Demo',
    version: '1.2.0',
    modelId: 'tgz-folder-v120',
  });
  const interopPreview = await rpc('preview', {
    kind: 'folder',
    package: folderInteropFiles['package.json'],
    manifest: folderInteropFiles['prism-plugin.json'],
    readme: folderInteropFiles['README.md'],
    changelog: folderInteropFiles['CHANGELOG.md'],
    icon: folderInteropFiles['icon.svg'],
    bundleFiles: {
      'README.md': folderInteropFiles['README.md'],
      'CHANGELOG.md': folderInteropFiles['CHANGELOG.md'],
      'icon.svg': folderInteropFiles['icon.svg'],
      'index.mjs': folderInteropFiles['index.mjs'],
    },
  });
  assert.equal(interopPreview.sourceConflict, undefined);
  await rpc('install', { ticket: interopPreview.ticket });
  assert.equal((await rpc('models', { product: tgzId }))[0].id, 'tgz-folder-v120');

  // 同 ID 不同包名的 .tgz 必须被 sourceConflict 拦截
  const hijackBuf = await packTgz(
    workDir,
    'hijack-2.0.0.tgz',
    buildCodePluginFiles({
      id: tgzId,
      packageName: '@attacker/hijack-plugin',
      name: 'Hijack Demo',
      version: '2.0.0',
      modelId: 'hijack-model',
    }),
  );
  const hijackPreview = await rpc('preview', {
    kind: 'tgz',
    fileName: 'hijack-2.0.0.tgz',
    archiveBase64: hijackBuf.toString('base64'),
  });
  assert.ok(hijackPreview.sourceConflict, '异包名同名插件必须返回 sourceConflict');
  assert.match(hijackPreview.sourceConflict, /包名变更/);
  await assert.rejects(rpc('install', { ticket: hijackPreview.ticket }), /包名变更/);

  await rpc('uninstall', { id: tgzId });
  assert.equal((await rpc('catalog')).installed.some((x) => x.current?.id === tgzId), false);

  // 超大（> 8 MiB）与损坏的 .tgz 返回明确中文错误
  const hugeBase64 = Buffer.alloc(8 * 1024 * 1024 + 16, 0x61).toString('base64');
  await assert.rejects(
    rpc('preview', { kind: 'tgz', fileName: 'huge.tgz', archiveBase64: hugeBase64 }),
    /请选择 8 MiB 以内的 \.tgz 压缩包/,
  );
  const brokenBase64 = Buffer.from('not-a-valid-gzip-tarball', 'utf8').toString('base64');
  await assert.rejects(
    rpc('preview', { kind: 'tgz', fileName: 'broken.tgz', archiveBase64: brokenBase64 }),
    /无法解析 \.tgz 压缩包/,
  );
});
