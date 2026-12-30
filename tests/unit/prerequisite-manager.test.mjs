import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validatePrerequisites } from '../../packages/plugin-sdk/validation.mjs';

const root = resolve(import.meta.dirname, '../..');
const desktopPkgUrl = pathToFileURL(resolve(root, 'desktop/package.json')).href;
const desktopRequire = createRequire(resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [resolve(root, 'desktop/node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(root, 'desktop/dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const pmMod = await loadTsModule('packages/gateway/src/prerequisite-manager.ts');
const {
  findCliExecutable,
  detectCliVersion,
  fetchLatestPackageVersion,
  probePrerequisites,
  installPrerequisite,
} = pmMod;

test('validatePrerequisites 向后兼容旧声明并规范化新增 CLI 声明字段', () => {
  const legacy = validatePrerequisites([
    { kind: 'cli', name: 'demo-cli', label: 'Demo CLI', hint: '需要 CLI', command: 'pip install demo-cli' },
    { kind: 'env', name: 'DEMO_TOKEN', optional: true },
  ]);
  assert.equal(legacy.length, 2);
  assert.deepEqual(legacy[0], {
    kind: 'cli',
    name: 'demo-cli',
    label: 'Demo CLI',
    hint: '需要 CLI',
    command: 'pip install demo-cli',
  });
  assert.deepEqual(legacy[1], { kind: 'env', name: 'DEMO_TOKEN', optional: true });

  const enhanced = validatePrerequisites([
    {
      kind: 'cli',
      name: 'demo-cli',
      versionArgs: ['--version'],
      install: { manager: 'pip', package: 'demo-cli-pkg' },
      registry: { type: 'pypi', package: 'demo-cli-pkg' },
      postInstallHint: '  请完成登录后重试  ',
    },
    {
      kind: 'cli',
      name: 'scoped-tool',
      versionArgs: ['-v'],
      install: { manager: 'npm', package: '@demo-org/scoped-tool' },
      registry: { type: 'npm', package: '@demo-org/scoped-tool' },
    },
    {
      kind: 'cli',
      name: 'uv-tool',
      install: { manager: 'uv', package: 'my_uv.tool-1' },
    },
  ]);

  assert.equal(enhanced.length, 3);
  assert.deepEqual(enhanced[0].versionArgs, ['--version']);
  assert.deepEqual(enhanced[0].install, { manager: 'pip', package: 'demo-cli-pkg' });
  assert.deepEqual(enhanced[0].registry, { type: 'pypi', package: 'demo-cli-pkg' });
  assert.equal(enhanced[0].postInstallHint, '请完成登录后重试');
  assert.deepEqual(enhanced[1].install, { manager: 'npm', package: '@demo-org/scoped-tool' });
  assert.deepEqual(enhanced[2].install, { manager: 'uv', package: 'my_uv.tool-1' });
});

test('validatePrerequisites 拒绝非法包管理器、注入包名、非法 versionArgs 与超长提示', () => {
  for (const badManager of ['bash', 'sh', 'cmd', 'brew', 'apt']) {
    assert.throws(() =>
      validatePrerequisites([
        { kind: 'cli', name: 'demo', install: { manager: badManager, package: 'demo-pkg' } },
      ]),
    );
  }

  for (const badPkg of [
    'foo; rm -rf /',
    'pkg && whoami',
    'pkg | cat /etc/passwd',
    '`id`',
    '$(uname)',
    'pkg name',
    '../evil-pkg',
    'pkg..name',
    '@scope/a..b',
    '-leading-dash',
    '',
  ]) {
    assert.throws(() =>
      validatePrerequisites([
        { kind: 'cli', name: 'demo', install: { manager: 'pip', package: badPkg } },
      ]),
    );
    assert.throws(() =>
      validatePrerequisites([
        { kind: 'cli', name: 'demo', registry: { type: 'npm', package: badPkg } },
      ]),
    );
  }

  assert.throws(() =>
    validatePrerequisites([
      { kind: 'cli', name: 'demo', registry: { type: 'github', package: 'demo-pkg' } },
    ]),
  );

  assert.throws(() =>
    validatePrerequisites([
      { kind: 'cli', name: 'demo', versionArgs: ['--a', '--b', '--c', '--d', '--e'] },
    ]),
  );

  assert.throws(() =>
    validatePrerequisites([
      { kind: 'cli', name: 'demo', versionArgs: ['--version; whoami'] },
    ]),
  );

  assert.throws(() =>
    validatePrerequisites([
      { kind: 'cli', name: 'demo', postInstallHint: 'x'.repeat(241) },
    ]),
  );

  assert.throws(() =>
    validatePrerequisites([
      { kind: 'env', name: 'DEMO_ENV', install: { manager: 'pip', package: 'demo-pkg' } },
    ]),
  );
});

test('findCliExecutable 与 detectCliVersion 能定位文件并提取 semver 版本号', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pg-prereq-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const binName = process.platform === 'win32' ? 'fake-cli.cmd' : 'fake-cli';
  const binPath = join(dir, binName);
  if (process.platform === 'win32') {
    writeFileSync(binPath, '@echo off\r\necho fake-cli version 1.4.2\r\n');
  } else {
    writeFileSync(binPath, '#!/bin/sh\necho "fake-cli version 1.4.2"\n', { mode: 0o755 });
  }

  assert.equal(findCliExecutable('bad;name', [dir]), null);
  const found = findCliExecutable('fake-cli', [dir]);
  assert.equal(found, binPath);

  const nodeVer = detectCliVersion(process.execPath, ['-v']);
  assert.match(nodeVer, /^\d+\.\d+\.\d+/);

  if (process.platform === 'win32') {
    const spaceDir = mkdtempSync(join(tmpdir(), 'pg space (x86) '));
    t.after(() => rmSync(spaceDir, { recursive: true, force: true }));
    const spaceCmd = join(spaceDir, 'fake-cli.cmd');
    writeFileSync(spaceCmd, '@echo off\r\necho fake-cli version 2.7.9\r\n');
    assert.equal(detectCliVersion(spaceCmd, ['--version']), '2.7.9');
  }
});

test('fetchLatestPackageVersion 支持 PyPI 与 npm 并在异常时容错返回 null', async () => {
  const seenUrls = [];
  const mockFetch = async (url) => {
    seenUrls.push(String(url));
    if (String(url) === 'https://pypi.org/pypi/demo-py-pkg/json') {
      return Response.json({ info: { version: '2.3.4' } });
    }
    if (String(url) === 'https://registry.npmjs.org/@demo-org/cli-pkg/latest') {
      return Response.json({ version: '1.9.0' });
    }
    if (String(url).includes('not-found')) {
      return new Response('nope', { status: 404 });
    }
    throw new Error('network down');
  };

  assert.equal(
    await fetchLatestPackageVersion({ type: 'pypi', package: 'demo-py-pkg' }, mockFetch),
    '2.3.4',
  );
  assert.equal(
    await fetchLatestPackageVersion({ type: 'npm', package: '@demo-org/cli-pkg' }, mockFetch),
    '1.9.0',
  );
  assert.equal(
    await fetchLatestPackageVersion({ type: 'pypi', package: 'not-found-pkg' }, mockFetch),
    null,
  );
  assert.equal(
    await fetchLatestPackageVersion({ type: 'npm', package: 'error-pkg' }, mockFetch),
    null,
  );
  assert.equal(
    await fetchLatestPackageVersion({ type: 'npm', package: 'bad;pkg' }, mockFetch),
    null,
  );
  assert.deepEqual(seenUrls, [
    'https://pypi.org/pypi/demo-py-pkg/json',
    'https://registry.npmjs.org/@demo-org/cli-pkg/latest',
    'https://pypi.org/pypi/not-found-pkg/json',
    'https://registry.npmjs.org/error-pkg/latest',
  ]);
});

test('probePrerequisites 正确比对已安装版本与远端最新版本并保留全部旧字段', async () => {
  process.env.PG_TEST_PREREQ_ENV = 'ready';
  try {
    const mockFetch = async (url) => {
      if (String(url).includes('outdated-cli')) return Response.json({ info: { version: '0.9.0' } });
      if (String(url).includes('current-cli')) return Response.json({ version: '2.0.0' });
      return new Response('', { status: 404 });
    };

    const results = await probePrerequisites(
      [
        {
          kind: 'cli',
          name: 'outdated-cli',
          label: 'Outdated CLI',
          hint: '需要更新',
          command: 'pip install outdated-cli',
          versionArgs: ['--version'],
          install: { manager: 'pip', package: 'outdated-cli' },
          registry: { type: 'pypi', package: 'outdated-cli' },
          postInstallHint: '执行登录初始化',
        },
        {
          kind: 'cli',
          name: 'current-cli',
          label: 'Current CLI',
          install: { manager: 'npm', package: 'current-cli' },
          registry: { type: 'npm', package: 'current-cli' },
        },
        {
          kind: 'cli',
          name: 'missing-cli',
          label: 'Missing CLI',
          optional: true,
        },
        {
          kind: 'env',
          name: 'PG_TEST_PREREQ_ENV',
          label: 'Test Env',
        },
      ],
      {
        checkLatest: true,
        fetchImpl: mockFetch,
        findExecutableImpl: (name) => (name === 'missing-cli' ? null : `/mock/bin/${name}`),
        detectVersionImpl: (exe) => (exe.endsWith('outdated-cli') ? '0.8.1' : '2.0.0'),
      },
    );

    assert.equal(results.length, 4);

    assert.deepEqual(results[0], {
      kind: 'cli',
      name: 'outdated-cli',
      label: 'Outdated CLI',
      hint: '需要更新',
      command: 'pip install outdated-cli',
      optional: false,
      ok: true,
      executablePath: '/mock/bin/outdated-cli',
      installedVersion: '0.8.1',
      latestVersion: '0.9.0',
      hasUpdate: true,
      canInstall: true,
      installManager: 'pip',
      installPackage: 'outdated-cli',
      postInstallHint: '执行登录初始化',
    });

    assert.equal(results[1].ok, true);
    assert.equal(results[1].installedVersion, '2.0.0');
    assert.equal(results[1].latestVersion, '2.0.0');
    assert.equal(results[1].hasUpdate, false);
    assert.equal(results[1].canInstall, true);
    assert.equal(results[1].installManager, 'npm');

    assert.equal(results[2].ok, false);
    assert.equal(results[2].optional, true);
    assert.equal(results[2].executablePath, null);
    assert.equal(results[2].installedVersion, null);
    assert.equal(results[2].canInstall, false);
    assert.equal(results[2].hasUpdate, false);

    assert.equal(results[3].kind, 'env');
    assert.equal(results[3].ok, true);
    assert.equal(results[3].canInstall, false);
    assert.equal(results[3].hasUpdate, false);
  } finally {
    delete process.env.PG_TEST_PREREQ_ENV;
  }
});

test('installPrerequisite 严格无 shell 调用 pip/npm/uv（首次安装与 upgrade）并拒绝未声明 install 的依赖', async () => {
  await assert.rejects(
    installPrerequisite({ kind: 'cli', name: 'no-install-cli' }),
    /未声明有效的自动安装方式/,
  );
  await assert.rejects(
    installPrerequisite({ kind: 'env', name: 'DEMO_ENV' }),
    /未声明有效的自动安装方式/,
  );

  const calls = [];
  const makeExecMock = (stdoutText) => (file, args, options, cb) => {
    calls.push({ file, args: [...args], options });
    cb(null, stdoutText, '');
  };

  // pip 首次安装与升级
  let installed = false;
  const pipDecl = {
    kind: 'cli',
    name: 'demo-py',
    install: { manager: 'pip', package: 'demo-py-pkg' },
    registry: { type: 'pypi', package: 'demo-py-pkg' },
  };
  const pipInstall = await installPrerequisite(pipDecl, {
    upgrade: false,
    execFileImpl: (file, args, options, cb) => {
      installed = true;
      calls.push({ file, args: [...args], options });
      cb(null, 'x'.repeat(4500) + 'TAIL_MARKER', '');
    },
    findExecutableImpl: () => (installed ? '/mock/demo-py' : null),
    detectVersionImpl: () => '1.0.0',
    checkLatest: true,
    fetchImpl: async () => Response.json({ info: { version: '1.2.0' } }),
  });
  assert.equal(pipInstall.ok, true);
  assert.equal(pipInstall.installedVersion, '1.0.0');
  assert.equal(pipInstall.latestVersion, '1.2.0');
  assert.equal(pipInstall.hasUpdate, true);
  assert.equal(pipInstall.output.length, 4000);
  assert.ok(pipInstall.output.endsWith('TAIL_MARKER'));
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);
  assert.ok(
    (calls[0].args[0] === '-m' &&
      calls[0].args[1] === 'pip' &&
      calls[0].args[2] === 'install' &&
      calls[0].args[3] === 'demo-py-pkg') ||
      (calls[0].args[0] === 'install' && calls[0].args[1] === 'demo-py-pkg'),
  );

  await installPrerequisite(pipDecl, {
    upgrade: true,
    execFileImpl: makeExecMock('upgraded'),
    findExecutableImpl: () => '/mock/demo-py',
    detectVersionImpl: () => '1.2.0',
  });
  assert.equal(calls[1].options.shell, false);
  assert.ok(calls[1].args.includes('--upgrade'));
  assert.equal(calls[1].args.at(-1), 'demo-py-pkg');

  // npm 首次安装与升级
  const npmDecl = {
    kind: 'cli',
    name: 'demo-js',
    install: { manager: 'npm', package: '@demo/js-cli' },
  };
  await installPrerequisite(npmDecl, {
    upgrade: false,
    execFileImpl: makeExecMock('installed'),
    findExecutableImpl: () => '/mock/demo-js',
    detectVersionImpl: () => '0.5.0',
  });
  assert.equal(calls[2].options.shell, false);
  assert.deepEqual(calls[2].args, ['install', '-g', '@demo/js-cli']);

  await installPrerequisite(npmDecl, {
    upgrade: true,
    execFileImpl: makeExecMock('upgraded'),
    findExecutableImpl: () => '/mock/demo-js',
    detectVersionImpl: () => '0.6.0',
  });
  assert.equal(calls[3].options.shell, false);
  assert.deepEqual(calls[3].args, ['install', '-g', '@demo/js-cli@latest']);

  // uv 首次安装与升级
  const uvDecl = {
    kind: 'cli',
    name: 'demo-uv',
    install: { manager: 'uv', package: 'demo-uv-pkg' },
  };
  await installPrerequisite(uvDecl, {
    upgrade: false,
    execFileImpl: makeExecMock('installed'),
    findExecutableImpl: () => '/mock/demo-uv',
    detectVersionImpl: () => '0.1.0',
  });
  assert.equal(calls[4].options.shell, false);
  assert.deepEqual(calls[4].args, ['tool', 'install', 'demo-uv-pkg']);

  await installPrerequisite(uvDecl, {
    upgrade: true,
    execFileImpl: makeExecMock('upgraded'),
    findExecutableImpl: () => '/mock/demo-uv',
    detectVersionImpl: () => '0.2.0',
  });
  assert.equal(calls[5].options.shell, false);
  assert.deepEqual(calls[5].args, ['tool', 'upgrade', 'demo-uv-pkg']);

  // 执行失败场景
  const failed = await installPrerequisite(uvDecl, {
    upgrade: false,
    execFileImpl: (_file, _args, _opts, cb) => cb(new Error('exit code 1'), '', 'boom details'),
    findExecutableImpl: () => null,
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /执行安装命令失败/);
  assert.equal(failed.output, 'boom details');
});
