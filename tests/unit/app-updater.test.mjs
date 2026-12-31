import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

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
    fs.writeFileSync(path.join(tmpDir, 'desktop', 'package.json'), JSON.stringify({ version: '0.9.5' }));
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

test('checkForAppUpdate 正确识别新版本、已是最新、离线容错与白名单拦截', async () => {
  const sampleRelease = {
    tag_name: 'v0.3.0',
    name: 'PrismGate v0.3.0',
    body: '## 新特性\n- 支持自动更新',
    html_url: 'https://github.com/prismgate-dev/PrismGate/releases/tag/v0.3.0',
    published_at: '2026-06-01T12:00:00Z',
    assets: [
      {
        name: 'PrismGate-v0.3.0-windows-amd64.zip',
        size: 12345678,
        browser_download_url:
          'https://github.com/prismgate-dev/PrismGate/releases/download/v0.3.0/PrismGate-v0.3.0-windows-amd64.zip',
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
  assert.equal(found.assetName, 'PrismGate-v0.3.0-windows-amd64.zip');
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
        name: 'PrismGate-v0.3.0-windows-amd64.zip',
        size: 1024,
        browser_download_url: 'https://evil.example.com/PrismGate-v0.3.0-windows-amd64.zip',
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
    `${hashA}  PrismGate-v0.3.0-windows-amd64.zip`,
    `${hashB} *./other-file.zip`,
    'invalid-line',
  ].join('\r\n');

  assert.equal(parseSha256Sums(text, 'PrismGate-v0.3.0-windows-amd64.zip'), hashA);
  assert.equal(parseSha256Sums(text, 'other-file.zip'), hashB);
  assert.equal(parseSha256Sums(text, 'missing.zip'), null);
});

test('downloadAppUpdate 支持本地 HTTP 流式下载、进度递增、SHA-256 校验通过与篡改后自动删除脏文件', async () => {
  const assetName = 'PrismGate-v0.3.0-windows-amd64.zip';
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
    zipPath: "D:\\测试目录\\PrismGate's Update\\PrismGate-v0.3.0-windows-amd64.zip",
    installDir: 'D:\\Program Files\\PrismGate',
    exePath: 'D:\\Program Files\\PrismGate\\PrismGate.exe',
  });

  // 等待 PID 退出
  assert.match(script, /\$TargetPid = 43210/);
  assert.match(script, /Get-Process -Id \$TargetPid/);
  // 解压与替换、回滚
  assert.match(script, /Expand-Archive -LiteralPath \$ZipPath -DestinationPath \$StagingDir -Force/);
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
