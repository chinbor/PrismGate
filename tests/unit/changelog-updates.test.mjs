import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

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

const changelogMod = await loadTsModule('packages/gateway/src/changelog.ts');
const packagesMod = await loadTsModule('packages/gateway/src/packages.ts');

const { compareSemver, extractChangelogRange, diffPermissions, fetchGitHubCompareSummary } = changelogMod;
const { marketEntries, checkGitHubTopicUpdates, preview, ids } = packagesMod;

test('compareSemver 正确比较语义化版本与预发布号', () => {
  assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
  assert.equal(compareSemver('1.2.0', '1.10.0'), -1);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('2.0.0', '1.99.99'), 1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1);
  assert.equal(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2'), 1);
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0-alpha.9'), 1);
});

test('extractChangelogRange 支持区间截取、单版本与缺省兜底并限制 16 KiB', () => {
  const md = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '- 草稿内容不应混入版本区间',
    '',
    '## [1.3.0] - 2026-05-01',
    '- 新增 1.3 特性',
    '',
    '## v1.2.0 - 2026-04-15',
    '- 修复 1.2 问题',
    '',
    '## 1.1.0',
    '- 新增 1.1 能力',
    '',
    '## [1.0.0] - 2026-03-01',
    '- 初始发布',
  ].join('\n');

  // 精确区间 (1.0.0, 1.2.0]
  const range = extractChangelogRange(md, '1.0.0', '1.2.0');
  assert.match(range, /v1\.2\.0/);
  assert.match(range, /1\.1\.0/);
  assert.doesNotMatch(range, /1\.3\.0/);
  assert.doesNotMatch(range, /1\.0\.0/);
  assert.doesNotMatch(range, /Unreleased/);

  // 单版本区间 (1.2.0, 1.3.0]
  const single = extractChangelogRange(md, '1.2.0', '1.3.0');
  assert.match(single, /1\.3\.0/);
  assert.doesNotMatch(single, /1\.2\.0/);

  // 缺省 fromVersion 返回最新 2 个版本章节
  const fallback = extractChangelogRange(md);
  assert.match(fallback, /1\.3\.0/);
  assert.match(fallback, /v1\.2\.0/);
  assert.doesNotMatch(fallback, /1\.1\.0/);

  // 未匹配区间时回退到最新 1~2 个版本章节
  const unmatched = extractChangelogRange(md, '9.0.0', '9.1.0');
  assert.match(unmatched, /1\.3\.0/);
  assert.match(unmatched, /v1\.2\.0/);

  // 限制 ≤ 16 KiB
  const huge = '## 2.0.0\n' + '中文变更条目内容。\n'.repeat(2000);
  const clipped = extractChangelogRange(huge, '1.0.0', '2.0.0');
  assert.ok(Buffer.byteLength(clipped, 'utf8') <= 16 * 1024);
});

test('diffPermissions 准确区分权限扩大与权限收缩/不变', () => {
  const expanded = diffPermissions(
    { network: ['api.example.com'], cli: ['node'], browser: false, filesystem: 'none' },
    { network: ['API.EXAMPLE.COM', 'cdn.example.com'], cli: ['node', 'ffmpeg'], browser: true, filesystem: 'plugin-data' },
  );
  assert.equal(expanded.expanded, true);
  assert.deepEqual(expanded.addedNetwork, ['cdn.example.com']);
  assert.deepEqual(expanded.addedCli, ['ffmpeg']);
  assert.equal(expanded.browserExpanded, true);
  assert.deepEqual(expanded.filesystemExpanded, { from: 'none', to: 'plugin-data' });

  const fsHost = diffPermissions({ filesystem: 'plugin-data' }, { filesystem: 'host' });
  assert.equal(fsHost.expanded, true);
  assert.deepEqual(fsHost.filesystemExpanded, { from: 'plugin-data', to: 'host' });

  // 权限收缩
  const shrunk = diffPermissions(
    { network: ['a.com', 'b.com'], cli: ['node', 'git'], browser: true, filesystem: 'host' },
    { network: ['a.com'], cli: ['node'], browser: false, filesystem: 'plugin-data' },
  );
  assert.equal(shrunk.expanded, false);
  assert.deepEqual(shrunk.addedNetwork, []);
  assert.deepEqual(shrunk.addedCli, []);
  assert.equal(shrunk.browserExpanded, false);
  assert.equal(shrunk.filesystemExpanded, undefined);

  // 权限不变 / 空权限
  const same = diffPermissions(undefined, { filesystem: 'none', browser: false });
  assert.equal(same.expanded, false);
});

test('fetchGitHubCompareSummary 支持成功提取（最多 20 条）与异常安全容错', async () => {
  const base = 'a'.repeat(40);
  const head = 'b'.repeat(40);
  const commits = Array.from({ length: 25 }, (_, i) => ({
    sha: String(i).padStart(40, 'c'),
    commit: {
      message: `feat: commit #${i}\n\nbody details`,
      author: { name: `Author ${i}`, date: '2026-04-20T10:00:00Z' },
    },
  }));

  let requestedUrl = '';
  const okList = await fetchGitHubCompareSummary(
    'https://github.com/demo-org/demo-plugin.git',
    base,
    head,
    async (url) => {
      requestedUrl = String(url);
      return Response.json({ commits });
    },
  );
  assert.equal(requestedUrl, `https://api.github.com/repos/demo-org/demo-plugin/compare/${base}...${head}`);
  assert.equal(okList.length, 20);
  assert.deepEqual(okList[0], {
    sha: '0'.padStart(40, 'c'),
    message: 'feat: commit #0',
    author: 'Author 0',
    date: '2026-04-20T10:00:00Z',
  });

  // HTTP 错误返回 []
  const errStatus = await fetchGitHubCompareSummary('https://github.com/demo-org/demo-plugin', base, head, async () => {
    return new Response('rate limited', { status: 403 });
  });
  assert.deepEqual(errStatus, []);

  // 网络异常返回 []
  const errThrow = await fetchGitHubCompareSummary('https://github.com/demo-org/demo-plugin', base, head, async () => {
    throw Error('network timeout');
  });
  assert.deepEqual(errThrow, []);

  // 相同 SHA 直接返回 []
  const sameSha = await fetchGitHubCompareSummary('https://github.com/demo-org/demo-plugin', base, base, async () => {
    throw Error('should not fetch');
  });
  assert.deepEqual(sameSha, []);
});

test('checkGitHubTopicUpdates 检测 GitHub 开源插件默认分支最新提交', async () => {
  const oldSha = '1'.repeat(40);
  const newSha = '2'.repeat(40);
  const sameSha = '3'.repeat(40);

  const mockFetch = async (url) => {
    const u = String(url);
    if (u === 'https://api.github.com/repos/org/plugin-a') return Response.json({ default_branch: 'main' });
    if (u === 'https://api.github.com/repos/org/plugin-a/commits/main') return Response.json({ sha: newSha });
    if (u === 'https://api.github.com/repos/org/plugin-b') return Response.json({ default_branch: 'master' });
    if (u === 'https://api.github.com/repos/org/plugin-b/commits/master') return Response.json({ sha: sameSha });
    if (u === 'https://api.github.com/repos/org/plugin-err') return new Response('not found', { status: 404 });
    throw Error('unexpected url: ' + u);
  };

  const updates = await checkGitHubTopicUpdates(
    [
      { id: 'plugin-a', current: { kind: 'git', source: `https://github.com/org/plugin-a#${oldSha}`, commit: oldSha } },
      { id: 'plugin-b', kind: 'git', source: `https://github.com/org/plugin-b#${sameSha}`, commit: sameSha },
      { id: 'plugin-err', kind: 'git', source: `https://github.com/org/plugin-err#${oldSha}`, commit: oldSha },
      { id: 'plugin-npm', kind: 'npm', source: 'demo@1.0.0' },
    ],
    mockFetch,
  );

  assert.deepEqual(updates, [
    {
      id: 'plugin-a',
      latestCommit: newSha,
      compareUrl: `https://github.com/org/plugin-a/compare/${oldSha}...${newSha}`,
      latestSpec: `https://github.com/org/plugin-a#${newSha}`,
    },
  ]);
});

test('marketEntries 保留官方内置插件条目并透传元数据', () => {
  const builtinId = ids[0] || 'flow';
  const entries = marketEntries({
    schemaVersion: 2,
    official: [
      {
        id: builtinId,
        name: 'Official Builtin',
        version: '1.2.0',
        kind: 'npm',
        spec: `@prismgate/plugin-${builtinId}@1.2.0`,
        repository: 'https://github.com/prismgate-dev/PrismGate',
        pluginDir: `plugins/${builtinId}`,
        recentChangelog: '## 1.2.0\n- 更新说明',
      },
    ],
    community: [
      {
        id: 'community-demo',
        name: 'Community Demo',
        version: '1.0.0',
        kind: 'git',
        spec: 'https://github.com/demo/community#' + 'a'.repeat(40),
        commit: 'a'.repeat(40),
      },
    ],
  });

  const officialEntry = entries.find((e) => e.id === builtinId);
  assert.ok(officialEntry, '应保留已内置的官方插件条目');
  assert.equal(officialEntry.tier, 'official');
  assert.equal(officialEntry.pluginDir, `plugins/${builtinId}`);
  assert.equal(officialEntry.repository, 'https://github.com/prismgate-dev/PrismGate');
  assert.match(officialEntry.recentChangelog, /1\.2\.0/);
  assert.equal(entries.find((e) => e.id === 'community-demo')?.tier, 'verified');
});

test('preview 兼容单参数调用，并在提供 before 时附带 changelogRange、permissionDiff 与 compareCommits', async (t) => {
  const id = 'preview-diff-demo';
  const baseInput = {
    kind: 'folder',
    package: JSON.stringify({
      name: id,
      version: '1.2.0',
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
      prismGate: { manifest: './prism-plugin.json' },
    }),
    manifest: JSON.stringify({
      id,
      name: 'Preview Diff',
      adapter: id,
      version: '1.2.0',
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
      permissions: { network: ['a.com', 'b.com'], browser: true, filesystem: 'plugin-data' },
    }),
    changelog: '## 1.2.0\n- 新增 B 域名\n\n## 1.0.0\n- 初始版本',
    bundleFiles: {
      'README.md': '# Preview Diff',
      'index.mjs': 'export default () => ({});',
    },
  };

  // 单参数兼容
  const single = await preview(baseInput);
  assert.equal(single.version, '1.2.0');
  assert.equal(single.changelogRange, undefined);
  assert.equal(single.permissionDiff, undefined);

  // 传入 before 计算 changelogRange 与 permissionDiff
  const diffed = await preview(baseInput, {
    version: '1.0.0',
    permissions: { network: ['a.com'], browser: false, filesystem: 'none' },
  });
  assert.match(diffed.changelogRange, /1\.2\.0/);
  assert.doesNotMatch(diffed.changelogRange, /1\.0\.0/);
  assert.equal(diffed.permissionDiff.expanded, true);
  assert.deepEqual(diffed.permissionDiff.addedNetwork, ['b.com']);
  assert.equal(diffed.permissionDiff.browserExpanded, true);
  assert.deepEqual(diffed.permissionDiff.filesystemExpanded, { from: 'none', to: 'plugin-data' });

  // git 来源无 CHANGELOG.md 时兜底调用 GitHub Compare
  const oldSha = '4'.repeat(40);
  const newSha = '5'.repeat(40);
  const gitFiles = {
    'package.json': JSON.stringify({
      name: 'git-compare-demo',
      version: '1.0.1',
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
      prismGate: { manifest: './prism-plugin.json' },
    }),
    'prism-plugin.json': JSON.stringify({
      id: 'git-compare-demo',
      name: 'Git Compare Demo',
      adapter: 'git-compare-demo',
      version: '1.0.1',
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
    }),
    'README.md': '# Git Compare Demo',
    'index.mjs': 'export default () => ({});',
  };

  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u === 'https://api.github.com/repos/org/git-compare-demo') return Response.json({ default_branch: 'main' });
    if (u === 'https://api.github.com/repos/org/git-compare-demo/commits/main') return Response.json({ sha: newSha });
    if (u === `https://api.github.com/repos/org/git-compare-demo/compare/${oldSha}...${newSha}`) {
      return Response.json({
        commits: [
          {
            sha: newSha,
            commit: { message: 'fix: handle edge case', author: { name: 'Dev', date: '2026-04-21T00:00:00Z' } },
          },
        ],
      });
    }
    const rawPrefix = `https://raw.githubusercontent.com/org/git-compare-demo/${newSha}/`;
    if (u.startsWith(rawPrefix)) {
      const name = u.slice(rawPrefix.length);
      if (Object.hasOwn(gitFiles, name)) return new Response(gitFiles[name]);
      return new Response('not found', { status: 404 });
    }
    throw Error('unexpected fetch: ' + u);
  });

  const gitPreview = await preview(
    { kind: 'git', spec: 'https://github.com/org/git-compare-demo' },
    { version: '1.0.0', commit: oldSha },
  );
  assert.equal(gitPreview.changelogRange, undefined);
  assert.deepEqual(gitPreview.compareCommits, [
    { sha: newSha, message: 'fix: handle edge case', author: 'Dev', date: '2026-04-21T00:00:00Z' },
  ]);
});
