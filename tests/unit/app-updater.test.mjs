import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '../..');
const desktopPkgUrl = pathToFileURL(path.resolve(root, 'desktop/package.json')).href;
const desktopRequire = createRequire(path.resolve(root, 'desktop/package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [path.resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [path.resolve(root, 'desktop/node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)});`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const updater = await loadTsModule('packages/gateway/src/app-updater.ts');
const {
  getAppVersion,
  isAllowedDownloadUrl,
  cleanReleaseBody,
  hasSubstantiveNotes,
  checkForAppUpdate,
  parseSha256Sums,
  downloadAppUpdate,
  buildWindowsApplyScript,
  isDesktopWindowsAssetName,
  isPrereleaseVersion,
} = updater;

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('getAppVersion 优先读取显式版本并支持从目录读取 package.json', () => {
  assert.equal(getAppVersion({ currentVersion: 'v1.4.2' }), '1.4.2');
  assert.equal(getAppVersion({ currentVersion: 'vv2.2.2' }), '2.2.2');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ver-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'desktop'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'desktop', 'package.json'),
      JSON.stringify({ name: 'prismgate-desktop', version: '0.9.5' }),
    );
    const prev = process.env.PRISMGATE_APP_VERSION;
    delete process.env.PRISMGATE_APP_VERSION;
    try {
      assert.equal(getAppVersion({ baseDir: tmpDir }), '0.9.5');
    } finally {
      if (prev !== undefined) process.env.PRISMGATE_APP_VERSION = prev;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('getAppVersion 不再依赖 cwd，也不再静默回退到 0.1.0', () => {
  const prevEnv = process.env.PRISMGATE_APP_VERSION;
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ver-empty-'));
  try {
    delete process.env.PRISMGATE_APP_VERSION;
    assert.throws(() => getAppVersion({ baseDir: emptyDir }), /无法确定 PrismGate 应用版本/);
    const resolved = getAppVersion({ baseDir: root });
    assert.equal(resolved, JSON.parse(fs.readFileSync(path.join(root, 'desktop/package.json'), 'utf8')).version);
    assert.notEqual(resolved, '0.1.0');
    assert.equal(getAppVersion(), resolved);
  } finally {
    if (prevEnv !== undefined) process.env.PRISMGATE_APP_VERSION = prevEnv;
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('checkForAppUpdate 正确识别新版本、已是最新、离线容错与白名单拦截', async () => {
  const sampleRelease = {
    tag_name: 'v0.3.0',
    name: 'PrismGate v0.3.0',
    body: '## 新特性\n- 支持自动更新',
    html_url: 'https://github.com/prismgate-dev/PrismGate/releases/tag/v0.3.0',
    published_at: '2026-06-01T12:00:00Z',
    assets: [
      {
        name: 'PrismGate-Desktop-v0.3.0-windows-amd64.zip',
        size: 12345678,
        browser_download_url:
          'https://github.com/prismgate-dev/PrismGate/releases/download/v0.3.0/PrismGate-Desktop-v0.3.0-windows-amd64.zip',
      },
      {
        name: 'SHA256SUMS.txt',
        size: 128,
        browser_download_url:
          'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
      },
    ],
  };

  // 1. 发现新版本
  const found = await checkForAppUpdate({
    currentVersion: '0.1.0',
    allowLocalHttp: false,
    fetchImpl: async () => makeJsonResponse(sampleRelease),
  });
  assert.equal(found.currentVersion, '0.1.0');
  assert.equal(found.latestVersion, '0.3.0');
  assert.equal(found.hasUpdate, true);
  assert.equal(found.assetName, 'PrismGate-Desktop-v0.3.0-windows-amd64.zip');
  assert.equal(found.checksumAvailable, true);
  assert.equal(found.assetSize, 12345678);
  assert.match(found.releaseNotes, /支持自动更新/);

  // 2. 已是最新
  const upToDate = await checkForAppUpdate({
    currentVersion: '0.3.0',
    allowLocalHttp: false,
    fetchImpl: async () => makeJsonResponse(sampleRelease),
  });
  assert.equal(upToDate.hasUpdate, false);

  // 3. 离线 / 网络异常容错
  await assert.rejects(
    () =>
      checkForAppUpdate({
        currentVersion: '0.1.0',
        allowLocalHttp: false,
        fetchImpl: async () => {
          throw new Error('network unreachable');
        },
      }),
    /network unreachable/,
  );

  // 4. 拒绝非白名单恶意下载域
  const evilRelease = {
    ...sampleRelease,
    assets: [
      {
        name: 'PrismGate-Desktop-v0.3.0-windows-amd64.zip',
        size: 1024,
        browser_download_url: 'https://evil.example.com/PrismGate-Desktop-v0.3.0-windows-amd64.zip',
      },
    ],
  };
  await assert.rejects(
    () =>
      checkForAppUpdate({
        currentVersion: '0.1.0',
        allowLocalHttp: false,
        fetchImpl: async () => makeJsonResponse(evilRelease),
      }),
    /白名单/,
  );

  // 5. URL 白名单校验函数边界
  assert.equal(
    isAllowedDownloadUrl('https://release-assets.githubusercontent.com/pkg.zip', false),
    true,
  );
  assert.equal(isAllowedDownloadUrl('http://github.com/pkg.zip', false), false);
  assert.equal(isAllowedDownloadUrl('https://attacker.com/pkg.zip', false), false);
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:8080/pkg.zip', false), false);
  assert.equal(isAllowedDownloadUrl('http://127.0.0.1:8080/pkg.zip', true), true);
});

test('parseSha256Sums 解析多种格式并忽略无关行', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const text = [
    '# checksums',
    `${hashA}  PrismGate-Desktop-v0.3.0-windows-amd64.zip`,
    `${hashB} *./other-file.zip`,
    'invalid-line',
  ].join('\r\n');

  assert.equal(parseSha256Sums(text, 'PrismGate-Desktop-v0.3.0-windows-amd64.zip'), hashA);
  assert.equal(parseSha256Sums(text, 'other-file.zip'), hashB);
  assert.equal(parseSha256Sums(text, 'missing.zip'), null);
});

test('downloadAppUpdate 支持本地 HTTP 流式下载、进度递增、SHA-256 校验通过与篡改后自动删除脏文件', async () => {
  const assetName = 'PrismGate-Desktop-v0.3.0-windows-amd64.zip';
  const payload = Buffer.alloc(128 * 1024, 0x5a);
  const validSha256 = crypto.createHash('sha256').update(payload).digest('hex');
  const tamperedPayload = Buffer.from(payload);
  tamperedPayload[4096] ^= 0xff;

  let serveTampered = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${validSha256}  ${assetName}\n`);
      return;
    }
    if (req.url === `/${assetName}`) {
      const data = serveTampered ? tamperedPayload : payload;
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': String(data.length),
      });
      // 分片发送确保多次触发进度回调
      const chunkSize = 16 * 1024;
      let offset = 0;
      const sendNext = () => {
        if (offset >= data.length) {
          res.end();
          return;
        }
        const slice = data.subarray(offset, offset + chunkSize);
        offset += chunkSize;
        res.write(slice);
        setTimeout(sendNext, 5);
      };
      sendNext();
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upd-'));

  try {
    // 1. 正常下载并校验通过
    const events = [];
    const result = await downloadAppUpdate({
      version: '0.3.0',
      assetName,
      assetUrl: `${baseUrl}/${assetName}`,
      assetSize: payload.length,
      sha256SumsUrl: `${baseUrl}/SHA256SUMS.txt`,
      updatesDir,
      allowLocalHttp: true,
      onProgress: (ev) => events.push(ev),
    });

    assert.equal(result.verified, true);
    assert.equal(result.sha256, validSha256);
    assert.equal(result.bytes, payload.length);
    assert.equal(fs.existsSync(result.filePath), true);
    assert.equal(fs.existsSync(`${result.filePath}.part`), false);
    assert.deepEqual(fs.readFileSync(result.filePath), payload);

    // 进度递增且包含 downloading -> verifying -> ready
    assert.ok(events.length >= 3);
    for (let i = 1; i < events.length; i++) {
      assert.ok(events[i].downloadedBytes >= events[i - 1].downloadedBytes);
      assert.ok(events[i].percent >= events[i - 1].percent);
    }
    assert.equal(events[0].state, 'downloading');
    assert.ok(events.some((e) => e.state === 'verifying'));
    assert.equal(events[events.length - 1].state, 'ready');
    assert.equal(events[events.length - 1].percent, 100);

    // 2. 篡改字节后 SHA-256 校验失败并立即删除脏文件
    serveTampered = true;
    const badUpdatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upd-bad-'));
    try {
      await assert.rejects(
        () =>
          downloadAppUpdate({
            version: '0.3.0',
            assetName,
            assetUrl: `${baseUrl}/${assetName}`,
            assetSize: tamperedPayload.length,
            sha256SumsUrl: `${baseUrl}/SHA256SUMS.txt`,
            updatesDir: badUpdatesDir,
            allowLocalHttp: true,
          }),
        /SHA-256 校验失败/,
      );
      const expectedTarget = path.join(badUpdatesDir, '0.3.0', assetName);
      assert.equal(fs.existsSync(expectedTarget), false);
      assert.equal(fs.existsSync(`${expectedTarget}.part`), false);
    } finally {
      fs.rmSync(badUpdatesDir, { recursive: true, force: true });
    }
  } finally {
    server.close();
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('buildWindowsApplyScript 生成健壮的 PowerShell 脚本且绝不删除用户数据', () => {
  const script = buildWindowsApplyScript({
    pid: 43210,
    zipPath: "D:\\测试目录\\PrismGate's Update\\PrismGate-Desktop-v0.3.0-windows-amd64.zip",
    backendPid: 43211,
    installDir: 'D:\\Program Files\\PrismGate',
    exePath: 'D:\\Program Files\\PrismGate\\PrismGate.exe',
  });

  // 等待 PID 退出
  assert.match(script, /\$TargetPid = 43210/);
  assert.match(script, /\$BackendPid = 43211/);
  assert.match(script, /Wait-PidExit \$TargetPid/);
  assert.match(script, /Join-Path \$InstallDir/);
  assert.doesNotMatch(script, /GetTempPath/);
  // 解压与替换、回滚
  assert.match(script, /\[System\.IO\.Compression\.ZipFile\]::ExtractToDirectory\(\$ZipPath, \$StagingDir\)/);
  assert.match(script, /\$BackupDir/);
  assert.match(script, /catch \{/);
  // 拉起新版 exe
  assert.match(script, /Start-Process -FilePath \$ExePath -WorkingDirectory \$InstallDir/);
  // 路径单引号转义正确
  assert.match(script, /PrismGate''s Update/);
  // 保护用户数据且不包含删除用户数据目录的指令
  for (const name of ['data', 'userData', 'web-profiles', 'installed-plugins', 'gate.sqlite', 'tasks.db']) {
    assert.ok(script.includes(`'${name}'`), `脚本应显式跳过受保护项 ${name}`);
    assert.doesNotMatch(
      script,
      new RegExp(`Remove-Item[^\\r\\n]*${name.replace('.', '\\.')}`, 'i'),
      `脚本不应删除 ${name}`,
    );
  }
});

test('cleanReleaseBody 与 hasSubstantiveNotes 清除 HTML 注释并识别空壳更新说明', () => {
  const emptyShell =
    '<!-- Release notes generated using configuration in .github/release.yml at v2.2.2 -->\n\n**Full Changelog**: https://github.com/chinbor/PrismGate/compare/v2.2.1...v2.2.2';
  const cleaned = cleanReleaseBody(emptyShell);
  assert.doesNotMatch(cleaned, /<!--/);
  assert.equal(cleaned, '**Full Changelog**: https://github.com/chinbor/PrismGate/compare/v2.2.1...v2.2.2');
  assert.equal(hasSubstantiveNotes(cleaned), false);

  const realNotes =
    '<!-- auto -->\n## v2.2.2\n- 修复打包校验\n\n**Full Changelog**: https://github.com/prismgate-dev/PrismGate/compare/v2.2.1...v2.2.2';
  assert.doesNotMatch(cleanReleaseBody(realNotes), /<!--/);
  assert.equal(hasSubstantiveNotes(cleanReleaseBody(realNotes)), true);
});

test('checkForAppUpdate 遇到仅含 HTML 注释和 Full Changelog 的 Release 自动通过 Compare API 与 CHANGELOG.md 补全详情', async () => {
  const requestedUrls = [];
  const bareRelease = {
    tag_name: 'v2.2.2',
    name: 'v2.2.2',
    body:
      '<!-- Release notes generated using configuration in .github/release.yml at v2.2.2 -->\r\n\r\n**Full Changelog**: https://github.com/chinbor/PrismGate/compare/v2.2.1...v2.2.2',
    html_url: 'https://github.com/prismgate-dev/PrismGate/releases/tag/v2.2.2',
    published_at: '2026-12-24T12:00:00Z',
    assets: [],
  };

  const mockFetch = async (url) => {
    const u = String(url);
    requestedUrls.push(u);
    if (u.endsWith('/releases/latest')) {
      return makeJsonResponse(bareRelease);
    }
    if (u === 'https://api.github.com/repos/prismgate-dev/PrismGate/compare/v2.2.1...v2.2.2') {
      return makeJsonResponse({
        commits: [
          { sha: 'abcdef1234567890', commit: { message: 'feat(updater): 自动补全更新说明\n详细描述' } },
          { sha: '1234567890abcdef', commit: { message: 'fix: 修复模型试运行默认提示词' } },
          { sha: 'fedcba9876543210', commit: { message: 'refactor: 抽离更新日志解析逻辑' } },
          { sha: '0011223344556677', commit: { message: 'docs: 补充发布说明文档' } },
        ],
      });
    }
    if (u === 'https://raw.githubusercontent.com/prismgate-dev/PrismGate/v2.2.2/CHANGELOG.md') {
      return new Response(
        '# 变更日志\n\n## v2.2.2 — 2026-12-24\n\n### 文档\n- 补全接入说明。\n\n## v2.2.1 — 2026-12-24\n- 旧版本修复\n',
        { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const result = await checkForAppUpdate({
    currentVersion: '2.2.1',
    allowLocalHttp: false,
    fetchImpl: mockFetch,
  });

  // 兼容老仓库迁移重定向：统一使用 prismgate-dev/PrismGate 调用 Compare API
  assert.ok(
    requestedUrls.includes('https://api.github.com/repos/prismgate-dev/PrismGate/compare/v2.2.1...v2.2.2'),
  );
  assert.ok(
    requestedUrls.includes('https://raw.githubusercontent.com/prismgate-dev/PrismGate/v2.2.2/CHANGELOG.md'),
  );
  assert.doesNotMatch(result.releaseNotes, /<!--/);
  assert.match(result.releaseNotes, /## v2\.2\.2/);
  assert.match(result.releaseNotes, /补全接入说明/);
  assert.match(result.releaseNotes, /### 新功能/);
  assert.match(result.releaseNotes, /feat\(updater\): 自动补全更新说明 \(`abcdef1`\)/);
  assert.match(result.releaseNotes, /### 修复/);
  assert.match(result.releaseNotes, /fix: 修复模型试运行默认提示词 \(`1234567`\)/);
  assert.match(result.releaseNotes, /### 重构与优化/);
  assert.match(result.releaseNotes, /### 其他变更/);
  assert.match(result.releaseNotes, /\*\*Full Changelog\*\*: https:\/\/github\.com\/chinbor\/PrismGate\/compare\/v2\.2\.1\.\.\.v2\.2\.2/);
});

test('checkForAppUpdate 补全更新说明遇网络失败时安全回退且不阻塞检查更新', async () => {
  const bareRelease = {
    tag_name: 'v2.2.2',
    name: 'v2.2.2',
    body: '<!-- auto -->\n**Full Changelog**: https://github.com/prismgate-dev/PrismGate/compare/v2.2.1...v2.2.2',
    html_url: 'https://github.com/prismgate-dev/PrismGate/releases/tag/v2.2.2',
    published_at: '2026-12-24T12:00:00Z',
    assets: [],
  };

  const result = await checkForAppUpdate({
    currentVersion: '2.2.1',
    allowLocalHttp: false,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/releases/latest')) return makeJsonResponse(bareRelease);
      throw new Error('simulated compare failure');
    },
  });

  assert.equal(result.hasUpdate, true);
  assert.equal(result.latestVersion, '2.2.2');
  assert.doesNotMatch(result.releaseNotes, /<!--/);
  assert.match(result.releaseNotes, /Full Changelog/);
});

test('cleanReleaseBody 与 Compare 补全会清除未闭合注释与 commit 内 HTML 注释，并支持无前缀提交列表', async () => {
  const unclosed = '## 说明\n- 正常内容\n<!-- 未闭合注释内容';
  const cleaned = cleanReleaseBody(unclosed);
  assert.doesNotMatch(cleaned, /<!--/);
  assert.match(cleaned, /正常内容/);

  const bareRelease = {
    tag_name: 'v2.2.3',
    name: 'v2.2.3',
    body: '<!-- auto -->\n**Full Changelog**: https://github.com/prismgate-dev/PrismGate/compare/v2.2.2...v2.2.3',
    html_url: 'https://github.com/prismgate-dev/PrismGate/releases/tag/v2.2.3',
    published_at: '2026-12-25T12:00:00Z',
    assets: [],
  };

  const result = await checkForAppUpdate({
    currentVersion: 'v2.2.2',
    allowLocalHttp: false,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/releases/latest')) return makeJsonResponse(bareRelease);
      if (u.includes('/compare/')) {
        return makeJsonResponse({
          commits: [
            { sha: '1111111aaaaaaa', commit: { message: '<!-- hidden -->更新界面细节 polish' } },
            { sha: '2222222bbbbbbb', commit: { message: 'Merge pull request #99 from foo/bar' } },
            { sha: '3333333ccccccc', commit: { message: 'Adjust retry timing for slow networks' } },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  assert.equal(result.currentVersion, '2.2.2');
  assert.equal(result.latestVersion, '2.2.3');
  assert.doesNotMatch(result.releaseNotes, /<!--|hidden/);
  assert.doesNotMatch(result.releaseNotes, /Merge pull request/);
  assert.match(result.releaseNotes, /### 其他变更/);
  assert.match(result.releaseNotes, /更新界面细节 polish \(`1111111`\)/);
  assert.match(result.releaseNotes, /Adjust retry timing for slow networks \(`3333333`\)/);
});

function desktopAsset(version, extra = {}) {
  const tag = version.startsWith('v') ? version : `v${version}`;
  const name = `PrismGate-Desktop-${tag}-windows-amd64.zip`;
  return {
    name,
    size: extra.size ?? 2048,
    browser_download_url:
      extra.url || `https://github.com/prismgate-dev/PrismGate/releases/download/${tag}/${name}`,
  };
}

function releaseFixture(version, extra = {}) {
  const tag = version.startsWith('v') ? version : `v${version}`;
  return {
    tag_name: tag,
    name: `PrismGate ${tag}`,
    body: extra.body ?? `## ${tag}\n- 更新`,
    html_url: `https://github.com/prismgate-dev/PrismGate/releases/tag/${tag}`,
    published_at: extra.published_at ?? '2026-12-30T00:00:00Z',
    draft: extra.draft === true,
    prerelease: extra.prerelease === true || String(version).includes('-'),
    assets: extra.assets ?? [
      desktopAsset(version),
      {
        name: 'SHA256SUMS.txt',
        size: 128,
        browser_download_url: 'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
      },
    ],
  };
}

test('checkForAppUpdate 在 beta 通道读取 releases 列表并按 SemVer 选择最高合格版本', async () => {
  const requested = [];
  const result = await checkForAppUpdate({
    currentVersion: '3.0.0-beta.1',
    allowLocalHttp: false,
    fetchImpl: async (url) => {
      requested.push(String(url));
      if (String(url).includes('/releases?')) {
        return makeJsonResponse([
          releaseFixture('3.0.0-beta.1'),
          releaseFixture('2.2.2', { prerelease: false, assets: [{ name: 'PrismGate-v2.2.2-windows-amd64.zip', size: 1, browser_download_url: 'https://github.com/prismgate-dev/PrismGate/releases/download/v2.2.2/PrismGate-v2.2.2-windows-amd64.zip' }] }),
          releaseFixture('3.0.0-beta.2'),
          releaseFixture('3.0.0-beta.3', { draft: true }),
          releaseFixture('3.0.0', { prerelease: false }),
        ]);
      }
      return new Response('not found', { status: 404 });
    },
  });
  assert.ok(requested.some((url) => url.includes('/releases?')));
  assert.equal(result.hasUpdate, true);
  assert.equal(result.latestVersion, '3.0.0');
  assert.equal(result.assetName, 'PrismGate-Desktop-v3.0.0-windows-amd64.zip');
});

test('checkForAppUpdate 正式版忽略预发布，404 与无合格版本视为暂无更新', async () => {
  const stable = await checkForAppUpdate({
    currentVersion: '3.0.0',
    allowLocalHttp: false,
    fetchImpl: async () => makeJsonResponse(releaseFixture('3.0.0-beta.9')),
  });
  assert.equal(stable.hasUpdate, false);

  const missing = await checkForAppUpdate({
    currentVersion: '3.0.0-beta.1',
    allowLocalHttp: false,
    fetchImpl: async () => new Response('missing', { status: 404 }),
  });
  assert.equal(missing.hasUpdate, false);
  assert.equal(missing.latestVersion, '3.0.0-beta.1');

  const none = await checkForAppUpdate({
    currentVersion: '3.0.0-beta.2',
    allowLocalHttp: false,
    fetchImpl: async () => makeJsonResponse([releaseFixture('3.0.0-beta.1'), releaseFixture('3.0.0-beta.2')]),
  });
  assert.equal(none.hasUpdate, false);
});

test('checkForAppUpdate 拒绝旧资产名，缺摘要时 checksumAvailable 为 false', async () => {
  assert.equal(isDesktopWindowsAssetName('PrismGate-v2.2.2-windows-amd64.zip'), false);
  assert.equal(isDesktopWindowsAssetName('PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip'), true);
  assert.equal(isPrereleaseVersion('3.0.0-beta.1'), true);
  assert.equal(isPrereleaseVersion('3.0.0'), false);

  const oldAsset = await checkForAppUpdate({
    currentVersion: '3.0.0-beta.1',
    allowLocalHttp: false,
    fetchImpl: async () =>
      makeJsonResponse([
        releaseFixture('3.0.0-beta.2', {
          assets: [
            {
              name: 'PrismGate-v3.0.0-beta.2-windows-amd64.zip',
              size: 99,
              browser_download_url:
                'https://github.com/prismgate-dev/PrismGate/releases/download/v3.0.0-beta.2/PrismGate-v3.0.0-beta.2-windows-amd64.zip',
            },
            {
              name: 'SHA256SUMS.txt',
              size: 32,
              browser_download_url: 'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
            },
          ],
        }),
      ]),
  });
  assert.equal(oldAsset.hasUpdate, true);
  assert.equal(oldAsset.assetName, '');
  assert.equal(oldAsset.checksumAvailable, true);

  const noSums = await checkForAppUpdate({
    currentVersion: '3.0.0',
    allowLocalHttp: false,
    fetchImpl: async () =>
      makeJsonResponse(
        releaseFixture('3.1.0', {
          prerelease: false,
          assets: [desktopAsset('3.1.0')],
        }),
      ),
  });
  assert.equal(noSums.hasUpdate, true);
  assert.equal(noSums.assetName, 'PrismGate-Desktop-v3.1.0-windows-amd64.zip');
  assert.equal(noSums.checksumAvailable, false);
  assert.equal(noSums.sha256SumsUrl, '');
});

test('downloadAppUpdate 缺少摘要或条目时拒绝下载', async () => {
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upd-nosum-'));
  try {
    await assert.rejects(
      () =>
        downloadAppUpdate({
          version: '3.0.0-beta.1',
          assetName: 'PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip',
          assetUrl: 'https://github.com/prismgate-dev/PrismGate/releases/download/v3.0.0-beta.1/PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip',
          updatesDir,
        }),
      /缺少 SHA256SUMS/,
    );
    await assert.rejects(
      () =>
        downloadAppUpdate({
          version: '2.2.2',
          assetName: 'PrismGate-v2.2.2-windows-amd64.zip',
          assetUrl: 'https://github.com/prismgate-dev/PrismGate/releases/download/v2.2.2/PrismGate-v2.2.2-windows-amd64.zip',
          sha256SumsUrl: 'https://objects.githubusercontent.com/github-production-release-asset/SHA256SUMS.txt',
          updatesDir,
        }),
      /非桌面版更新包/,
    );
  } finally {
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

test('downloadAppUpdate 在空闲超时后失败', async () => {
  const assetName = 'PrismGate-Desktop-v0.3.0-windows-amd64.zip';
  const payload = Buffer.alloc(1024, 0x11);
  const validSha256 = crypto.createHash('sha256').update(payload).digest('hex');
  const server = http.createServer((req, res) => {
    if (req.url === '/SHA256SUMS.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${validSha256}  ${assetName}\n`);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': String(payload.length) });
    res.write(payload.subarray(0, 16));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const updatesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-upd-idle-'));
  try {
    await assert.rejects(
      () =>
        downloadAppUpdate({
          version: '0.3.0',
          assetName,
          assetUrl: `http://127.0.0.1:${address.port}/${assetName}`,
          sha256SumsUrl: `http://127.0.0.1:${address.port}/SHA256SUMS.txt`,
          updatesDir,
          allowLocalHttp: true,
          idleTimeoutMs: 300,
        }),
      /空闲超时|aborted|AbortError/,
    );
  } finally {
    server.close();
    fs.rmSync(updatesDir, { recursive: true, force: true });
  }
});

function writeFakeInstall(dir, marker) {
  fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'desktop', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'resources', 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe'), path.join(dir, 'PrismGate.exe'));
  fs.writeFileSync(path.join(dir, 'runtime', 'node.exe'), `${marker}-node`);
  fs.writeFileSync(path.join(dir, 'desktop', 'dist', 'main.cjs'), `${marker}-main`);
  fs.writeFileSync(path.join(dir, 'desktop', 'dist', 'service.cjs'), `${marker}-service`);
  fs.writeFileSync(path.join(dir, 'resources', 'app', 'package.json'), JSON.stringify({ name: 'prismgate-desktop', version: marker }));
  fs.writeFileSync(path.join(dir, 'data', 'keep.txt'), 'user-data');
}

function zipDir(src, zipPath) {
  const result = spawnSync('tar.exe', ['-a', '-cf', zipPath, '-C', src, '.'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function cleanupDir(dir) {
  for (let i = 0; i < 15; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (!fs.existsSync(dir)) return;
    } catch {}
    await wait(200);
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}

async function runApplyScript(script, workDir, env = {}) {
  const scriptPath = path.join(workDir, 'apply-update.ps1');
  fs.writeFileSync(scriptPath, '\uFEFF' + script, 'utf8');
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    cwd: workDir,
    env: { ...process.env, PRISMGATE_UPDATE_SKIP_LAUNCH: '1', ...env },
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  await wait(400);
  return { code, stdout, stderr, scriptPath };
}

async function withDummyPid(fn) {
  const dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore', windowsHide: true });
  try {
    return await fn(dummy.pid);
  } finally {
    try {
      dummy.kill();
    } catch {}
  }
}

test('更新脚本在临时目录真实执行：同卷替换成功', { timeout: 60000 }, async () => {
  if (process.platform !== 'win32') return;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-apply-same-'));
  const installDir = path.join(rootDir, 'install');
  const nextDir = path.join(rootDir, 'next');
  const zipPath = path.join(rootDir, 'PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip');
  writeFakeInstall(installDir, 'old');
  writeFakeInstall(nextDir, 'new');
  zipDir(nextDir, zipPath);
  try {
    await withDummyPid(async (pid) => {
      const script = buildWindowsApplyScript({
        pid,
        zipPath,
        installDir,
        exePath: path.join(installDir, 'PrismGate.exe'),
        logPath: path.join(rootDir, 'apply-update.log'),
      });
      const running = runApplyScript(script, rootDir);
      await wait(400);
      try {
        process.kill(pid);
      } catch {}
      const result = await running;
      assert.equal(result.code, 0, result.stderr || result.stdout);
    });
    assert.equal(fs.readFileSync(path.join(installDir, 'runtime', 'node.exe'), 'utf8'), 'new-node');
    assert.equal(fs.readFileSync(path.join(installDir, 'desktop', 'dist', 'service.cjs'), 'utf8'), 'new-service');
    assert.equal(fs.existsSync(path.join(installDir, 'runtime', 'runtime')), false);
    assert.equal(fs.readFileSync(path.join(installDir, 'data', 'keep.txt'), 'utf8'), 'user-data');
  } finally {
    await cleanupDir(rootDir);
  }
});

test('更新脚本不受继承的 PSModulePath 影响，不加载其他版本的压缩模块', { timeout: 60000 }, async () => {
  if (process.platform !== 'win32') return;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-apply-psmodule-'));
  const installDir = path.join(rootDir, 'install');
  const nextDir = path.join(rootDir, 'next');
  const zipPath = path.join(rootDir, 'PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip');
  // 从 PowerShell 7 启动时，子进程会继承它的模块目录，5.1 可能加载到不兼容的同名模块。
  const moduleRoot = path.join(rootDir, 'modules');
  const moduleDir = path.join(moduleRoot, 'Microsoft.PowerShell.Archive');
  fs.mkdirSync(moduleDir, { recursive: true });
  fs.writeFileSync(
    path.join(moduleDir, 'Microsoft.PowerShell.Archive.psm1'),
    "function Expand-Archive { throw 'incompatible archive module' }\r\nExport-ModuleMember -Function Expand-Archive\r\n",
  );
  writeFakeInstall(installDir, 'old');
  writeFakeInstall(nextDir, 'new');
  zipDir(nextDir, zipPath);
  try {
    await withDummyPid(async (pid) => {
      const script = buildWindowsApplyScript({
        pid,
        zipPath,
        installDir,
        exePath: path.join(installDir, 'PrismGate.exe'),
        logPath: path.join(rootDir, 'apply-update.log'),
      });
      const running = runApplyScript(script, rootDir, {
        PSModulePath: [moduleRoot, process.env.PSModulePath].filter(Boolean).join(';'),
      });
      await wait(400);
      try {
        process.kill(pid);
      } catch {}
      const result = await running;
      const logPath = path.join(rootDir, 'apply-update.log');
      assert.equal(result.code, 0, fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : result.stderr);
    });
    assert.equal(fs.readFileSync(path.join(installDir, 'runtime', 'node.exe'), 'utf8'), 'new-node');
    assert.equal(fs.readFileSync(path.join(installDir, 'data', 'keep.txt'), 'utf8'), 'user-data');
  } finally {
    await cleanupDir(rootDir);
  }
});

test('更新脚本等待后台 runtime/node.exe 退出后再替换', { timeout: 60000 }, async () => {
  if (process.platform !== 'win32') return;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-apply-backend-'));
  const installDir = path.join(rootDir, 'install');
  const nextDir = path.join(rootDir, 'next');
  const zipPath = path.join(rootDir, 'update.zip');
  writeFakeInstall(installDir, 'old');
  writeFakeInstall(nextDir, 'new');
  fs.copyFileSync(process.execPath, path.join(installDir, 'runtime', 'node.exe'));
  zipDir(nextDir, zipPath);
  const backend = spawn(path.join(installDir, 'runtime', 'node.exe'), ['-e', 'setInterval(()=>{}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    await withDummyPid(async (pid) => {
      const script = buildWindowsApplyScript({
        pid,
        backendPid: backend.pid,
        zipPath,
        installDir,
        exePath: path.join(installDir, 'PrismGate.exe'),
        logPath: path.join(rootDir, 'apply-update.log'),
      });
      const running = runApplyScript(script, rootDir);
      await wait(400);
      try {
        process.kill(pid);
      } catch {}
      await wait(800);
      assert.equal(fs.readFileSync(path.join(installDir, 'desktop', 'dist', 'service.cjs'), 'utf8'), 'old-service');
      backend.kill();
      const result = await running;
      assert.equal(result.code, 0, result.stderr || result.stdout);
    });
    assert.equal(fs.readFileSync(path.join(installDir, 'desktop', 'dist', 'service.cjs'), 'utf8'), 'new-service');
    assert.equal(fs.existsSync(path.join(installDir, 'runtime', 'runtime')), false);
  } finally {
    try {
      backend.kill();
    } catch {}
    await cleanupDir(rootDir);
  }
});

test('更新脚本替换失败时回滚并写日志', { timeout: 60000 }, async () => {
  if (process.platform !== 'win32') return;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-apply-rollback-'));
  const installDir = path.join(rootDir, 'install');
  const nextDir = path.join(rootDir, 'next');
  const zipPath = path.join(rootDir, 'update.zip');
  writeFakeInstall(installDir, 'old');
  writeFakeInstall(nextDir, 'new');
  fs.rmSync(path.join(nextDir, 'runtime', 'node.exe'));
  zipDir(nextDir, zipPath);
  try {
    await withDummyPid(async (pid) => {
      const script = buildWindowsApplyScript({
        pid,
        zipPath,
        installDir,
        exePath: path.join(installDir, 'PrismGate.exe'),
        logPath: path.join(rootDir, 'apply-update.log'),
      });
      const running = runApplyScript(script, rootDir);
      await wait(400);
      try {
        process.kill(pid);
      } catch {}
      const result = await running;
      assert.notEqual(result.code, 0);
    });
    assert.equal(fs.readFileSync(path.join(installDir, 'runtime', 'node.exe'), 'utf8'), 'old-node');
    assert.equal(fs.readFileSync(path.join(installDir, 'desktop', 'dist', 'service.cjs'), 'utf8'), 'old-service');
    assert.match(fs.readFileSync(path.join(rootDir, 'apply-update.log'), 'utf8'), /失败/);
    const result = JSON.parse(fs.readFileSync(path.join(rootDir, 'apply-update-result.json'), 'utf8'));
    assert.equal(result.ok, false);
    assert.match(String(result.message || ''), /失败|缺少关键文件|runtime/);
    assert.equal(result.logPath, path.join(rootDir, 'apply-update.log'));
  } finally {
    await cleanupDir(rootDir);
  }
});

test('更新脚本解压失败时写结果文件并清理 WorkRoot', { timeout: 60000 }, async () => {
  if (process.platform !== 'win32') return;
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-apply-unzip-'));
  const installDir = path.join(rootDir, 'install');
  writeFakeInstall(installDir, 'old');
  const zipPath = path.join(rootDir, 'broken.zip');
  fs.writeFileSync(zipPath, 'not-a-zip');
  try {
    await withDummyPid(async (pid) => {
      const script = buildWindowsApplyScript({
        pid,
        zipPath,
        installDir,
        exePath: path.join(installDir, 'PrismGate.exe'),
        logPath: path.join(rootDir, 'apply-update.log'),
      });
      const running = runApplyScript(script, rootDir);
      await wait(400);
      try {
        process.kill(pid);
      } catch {}
      const ran = await running;
      assert.notEqual(ran.code, 0);
    });
    assert.equal(fs.readFileSync(path.join(installDir, 'runtime', 'node.exe'), 'utf8'), 'old-node');
    const leftovers = fs.readdirSync(installDir).filter((name) => name.startsWith('.prismgate-update-'));
    assert.deepEqual(leftovers, []);
    const result = JSON.parse(fs.readFileSync(path.join(rootDir, 'apply-update-result.json'), 'utf8'));
    assert.equal(result.ok, false);
  } finally {
    await cleanupDir(rootDir);
  }
});

async function runCrossVolumeApply(installRoot, zipRoot, label) {
  const installDir = path.join(installRoot, 'install');
  const nextDir = path.join(zipRoot, 'next');
  const zipPath = path.join(zipRoot, 'PrismGate-Desktop-v3.0.0-beta.1-windows-amd64.zip');
  writeFakeInstall(installDir, 'old');
  writeFakeInstall(nextDir, 'new');
  zipDir(nextDir, zipPath);
  await withDummyPid(async (pid) => {
    const script = buildWindowsApplyScript({
      pid,
      zipPath,
      installDir,
      exePath: path.join(installDir, 'PrismGate.exe'),
      logPath: path.join(installRoot, 'apply-update.log'),
    });
    const running = runApplyScript(script, zipRoot, { TEMP: zipRoot, TMP: zipRoot });
    await wait(400);
    try {
      process.kill(pid);
    } catch {}
    const result = await running;
    assert.equal(result.code, 0, `${label}: ${result.stderr || result.stdout}`);
  });
  assert.equal(fs.readFileSync(path.join(installDir, 'runtime', 'node.exe'), 'utf8'), 'new-node', label);
  assert.equal(fs.existsSync(path.join(installDir, 'runtime', 'runtime')), false, label);
}

test('更新脚本跨盘替换：安装目录与 TEMP/更新包不在同一卷', { timeout: 90000 }, async () => {
  if (process.platform !== 'win32') return;
  const cRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-xd-c-'));
  const dBase = fs.existsSync('D:\\') ? 'D:\\' : null;
  if (!dBase) {
    await cleanupDir(cRoot);
    return;
  }
  const dRoot = fs.mkdtempSync(path.join(dBase, 'pg-xd-d-'));
  try {
    await runCrossVolumeApply(dRoot, cRoot, 'install-D-temp-C');
    await cleanupDir(path.join(dRoot, 'install'));
    await cleanupDir(path.join(cRoot, 'next'));
    await runCrossVolumeApply(cRoot, dRoot, 'install-C-temp-D');
  } finally {
    await cleanupDir(cRoot);
    await cleanupDir(dRoot);
  }
});
