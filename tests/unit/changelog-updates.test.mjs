import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const fixtureRoot = useProviders({ colab: {} });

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
const pluginsPageMod = await loadTsModule('desktop/src/pages/PluginsPage.tsx');

const { compareSemver, extractChangelogRange, diffPermissions, fetchGitHubCompareSummary } = changelogMod;
const { marketEntries, checkGitHubTopicUpdates, fetchPluginRemoteVersions, discover, preview, ids } = packagesMod;
const { resolveDiscoverVersionDisplay, formatSyncTime } = pluginsPageMod;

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

test('discover(community/topic) 与 checkGitHubTopicUpdates 发送防缓存请求头并安全处理空分支', async (t) => {
  const seen = [];
  const commitSha = 'a'.repeat(40);
  const previousMarket = process.env.PRISMGATE_MARKET_URL;
  process.env.PRISMGATE_MARKET_URL = 'https://market.example.test/community.json';
  t.after(() => {
    if (previousMarket === undefined) delete process.env.PRISMGATE_MARKET_URL;
    else process.env.PRISMGATE_MARKET_URL = previousMarket;
  });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const u = String(url);
    seen.push({ url: u, init });
    if (u === 'https://market.example.test/community.json') {
      return Response.json({
        schemaVersion: 2,
        official: [],
        community: [
          {
            id: 'demo-market-plugin',
            name: 'Demo Market Plugin',
            version: '1.0.4',
            kind: 'git',
            spec: `https://github.com/demo-org/demo-plugin#${commitSha}`,
            commit: commitSha,
          },
        ],
      });
    }
    if (u.startsWith('https://api.github.com/search/repositories')) {
      return Response.json({
        items: [
          {
            name: 'topic-demo',
            full_name: 'demo-org/topic-demo',
            description: 'Demo topic plugin',
            default_branch: 'main',
            stargazers_count: 12,
            pushed_at: '2026-05-01T00:00:00Z',
            owner: { login: 'demo-org' },
          },
        ],
      });
    }
    if (u.endsWith('/icon.svg')) return new Response('not found', { status: 404 });
    throw Error('unexpected url: ' + u);
  });

  const community = await discover('community');
  assert.equal(community.length, 1);
  assert.equal(community[0].version, '1.0.4');

  const topic = await discover('topic');
  assert.equal(topic.length, 1);
  assert.equal(topic[0].fullName, 'demo-org/topic-demo');

  const marketReq = seen.find((x) => x.url === 'https://market.example.test/community.json');
  assert.ok(marketReq, '应发起社区精选请求');
  assert.equal(seen.some((x) => x.url.includes('plugin-market.json')), false);
  assert.equal(marketReq.init?.cache, 'no-store');
  assert.equal(marketReq.init?.headers?.['cache-control'], 'no-cache');
  assert.equal(marketReq.init?.headers?.pragma, 'no-cache');

  const topicReq = seen.find((x) => x.url.startsWith('https://api.github.com/search/repositories'));
  assert.ok(topicReq, '应发起 GitHub topic 搜索请求');
  assert.equal(topicReq.init?.cache, 'no-store');
  assert.equal(topicReq.init?.headers?.['cache-control'], 'no-cache');
  assert.equal(topicReq.init?.headers?.pragma, 'no-cache');
  assert.equal(topicReq.init?.headers?.accept, 'application/vnd.github+json');
  assert.equal(topicReq.init?.headers?.['user-agent'], 'PrismGate');

  // checkGitHubTopicUpdates 防缓存请求头与空 default_branch 容错
  const updateCalls = [];
  const updates = await checkGitHubTopicUpdates(
    [
      {
        id: 'empty-branch-plugin',
        current: { kind: 'git', source: `https://github.com/org/empty-branch#${commitSha}`, commit: commitSha },
      },
    ],
    async (url, init) => {
      updateCalls.push({ url: String(url), init });
      return Response.json({ default_branch: '   ' });
    },
  );
  assert.deepEqual(updates, []);
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].init?.cache, 'no-store');
  assert.equal(updateCalls[0].init?.headers?.['cache-control'], 'no-cache');
  assert.equal(updateCalls[0].init?.headers?.pragma, 'no-cache');
});

test('service RPC discover 持久化 communityUpdatedAt 与 topicUpdatedAt 并在 catalog 返回', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-market-ts-'));
  const home = join(dir, 'backend');
  const commitSha = 'f'.repeat(40);
  const fetchMockHook = `
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u === 'https://market.example.test/community.json') {
        return Response.json({
          schemaVersion: 2,
          official: [],
          community: [{
            id: 'cached-demo',
            name: 'Cached Demo',
            version: '1.0.4',
            kind: 'git',
            spec: 'https://github.com/demo/cached-demo#${commitSha}',
            commit: '${commitSha}'
          }]
        });
      }
      if (u.startsWith('https://api.github.com/search/repositories')) {
        return Response.json({
          items: [{
            name: 'open-demo',
            full_name: 'demo/open-demo',
            description: 'Open demo',
            default_branch: 'main',
            stargazers_count: 5,
            owner: { login: 'demo' }
          }]
        });
      }
      if (u.endsWith('/icon.svg')) return new Response('not found', { status: 404 });
      return origFetch(url, init);
    };
  `;
  const child = fork(resolve(root, 'desktop/dist/service.cjs'), [], {
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(fetchMockHook)],
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_REGISTRY_DISABLED: '1',
      PRISMGATE_MARKET_URL: 'https://market.example.test/community.json' },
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
    assert.equal(body.error, undefined);
    return body.data;
  }

  const before = await rpc('catalog');
  assert.equal(before.communityUpdatedAt, null);
  assert.equal(before.topicUpdatedAt, null);

  const t0 = Date.now();
  const communityEntries = await rpc('discover', { kind: 'community' });
  assert.equal(communityEntries.length, 1);
  assert.equal(communityEntries[0].version, '1.0.4');

  const afterCommunity = await rpc('catalog');
  assert.equal(typeof afterCommunity.communityUpdatedAt, 'number');
  assert.ok(afterCommunity.communityUpdatedAt >= t0);
  assert.equal(afterCommunity.topicUpdatedAt, null);

  const t1 = Date.now();
  const topicEntries = await rpc('discover', { kind: 'topic' });
  assert.equal(topicEntries.length, 1);

  const afterTopic = await rpc('catalog');
  assert.equal(typeof afterTopic.topicUpdatedAt, 'number');
  assert.ok(afterTopic.topicUpdatedAt >= t1);
});

test('resolveDiscoverVersionDisplay 与 formatSyncTime 正确区分本地与目录版本关系', () => {
  const upgrade = resolveDiscoverVersionDisplay('1.0.1', '1.0.4');
  assert.equal(upgrade.relation, 'upgrade');
  assert.equal(upgrade.text, 'v1.0.1 → v1.0.4');

  const localNewer = resolveDiscoverVersionDisplay('1.0.4', '1.0.1');
  assert.equal(localNewer.relation, 'local-newer');
  assert.equal(localNewer.text, '已装 v1.0.4');
  assert.match(localNewer.title || '', /1\.0\.1/);

  const same = resolveDiscoverVersionDisplay('1.0.4', '1.0.4');
  assert.equal(same.relation, 'same');
  assert.equal(same.text, 'v1.0.4');

  const remoteOnly = resolveDiscoverVersionDisplay(undefined, '1.0.4');
  assert.equal(remoteOnly.relation, 'remote-only');
  assert.equal(remoteOnly.text, 'v1.0.4');

  const now = 1_700_000_000_000;
  assert.equal(formatSyncTime(null, now), '尚未同步');
  assert.equal(formatSyncTime(now - 10_000, now), '刚刚同步');
  assert.equal(formatSyncTime(now - 3 * 60_000, now), '3 分钟前同步');
  assert.equal(formatSyncTime(now - 2 * 3_600_000, now), '2 小时前同步');
});

test('discover(official) 拉取官方独立仓库并识别 muse 新版，异常时回退静态清单', async (t) => {
  const museSha = 'b'.repeat(40);
  const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('org:prismgate-dev+topic:prismgate-official-plugin')) {
      return Response.json({
        items: [
          {
            name: 'prismgate-plugin-muse',
            full_name: 'prismgate-dev/prismgate-plugin-muse',
            description: 'Muse official plugin',
            default_branch: 'main',
            pushed_at: '2026-06-01T00:00:00Z',
            topics: ['prismgate-official-plugin'],
          },
        ],
      });
    }
    if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-muse/commits/main') {
      return Response.json({ sha: museSha });
    }
    if (u === `https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/${museSha}/package.json`) {
      return Response.json({
        name: '@prismgate/plugin-muse',
        version: '1.0.1',
        license: 'MIT',
        prismGate: { manifest: './prism-plugin.json', entry: './index.mjs' },
        files: ['prism-plugin.json', 'index.mjs', 'README.md', 'icon.svg', 'CHANGELOG.md'],
      });
    }
    if (u === `https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/${museSha}/prism-plugin.json`) {
      return Response.json({
        id: 'muse',
        name: 'Muse',
        version: '1.0.1',
        protocolVersion: 1,
        adapter: 'muse',
        entry: 'index.mjs',
        capabilities: ['image', 'video'],
        accountDriver: 'web',
        summary: 'Muse 官方插件热更测试版',
      });
    }
    if (u === `https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/${museSha}/icon.svg`) {
      return new Response(svgIcon, { status: 200 });
    }
    if (u === `https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/${museSha}/CHANGELOG.md`) {
      return new Response('# Changelog\n\n## [1.0.1]\n- 修复图片导出\n\n## [1.0.0]\n- 初始版本\n', { status: 200 });
    }
    throw Error('unexpected url: ' + u);
  });

  const official = await discover('official');
  assert.equal(official.length, 1);
  assert.equal(official[0].id, 'muse');
  assert.equal(official[0].tier, 'official');
  assert.equal(official[0].version, '1.0.1');
  assert.equal(official[0].commit, museSha);
  assert.equal(official[0].spec, `https://github.com/prismgate-dev/prismgate-plugin-muse#${museSha}`);
  assert.ok(official[0].icon?.startsWith('data:image/svg+xml;base64,'));
  assert.match(official[0].recentChangelog || '', /修复图片导出/);

  const hit = pluginsPageMod.findOfficialUpdate({ id: 'muse', version: '1.0.0' }, official);
  assert.ok(hit);
  assert.equal(hit.version, '1.0.1');
});

test('discover(topic) 过滤官方插件并解析社区仓库 icon.svg 与 prism-plugin.json', async (t) => {
  const svgIcon = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="20" height="20"/></svg>';
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.startsWith('https://api.github.com/search/repositories?q=topic:prismgate-plugin')) {
      return Response.json({
        items: [
          {
            name: 'prismgate-plugin-muse',
            full_name: 'prismgate-dev/prismgate-plugin-muse',
            description: 'Official muse repo should be filtered out',
            default_branch: 'main',
            topics: ['prismgate-plugin', 'prismgate-official-plugin'],
            stargazers_count: 99,
            owner: { login: 'prismgate-dev' },
          },
          {
            name: 'community-cool-tool',
            full_name: 'alice/community-cool-tool',
            description: 'Fallback repo description',
            default_branch: 'main',
            topics: ['prismgate-plugin'],
            stargazers_count: 42,
            pushed_at: '2026-06-02T00:00:00Z',
            owner: { login: 'alice' },
          },
        ],
      });
    }
    if (u === 'https://raw.githubusercontent.com/alice/community-cool-tool/main/icon.svg') {
      return new Response(svgIcon, { status: 200 });
    }
    if (u === 'https://raw.githubusercontent.com/alice/community-cool-tool/main/prism-plugin.json') {
      return Response.json({
        id: 'cool-tool',
        name: 'Cool Tool',
        version: '2.1.0',
        capabilities: ['text', 'image'],
        summary: '社区开源工具插件',
      });
    }
    throw Error('unexpected url: ' + u);
  });

  const list = await discover('topic');
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 'cool-tool');
  assert.equal(list[0].name, 'Cool Tool');
  assert.equal(list[0].version, '2.1.0');
  assert.deepEqual(list[0].capabilities, ['text', 'image']);
  assert.equal(list[0].summary, '社区开源工具插件');
  assert.ok(list[0].icon?.startsWith('data:image/svg+xml;base64,'));
  assert.equal(list[0].tier, 'unverified');
});

test('旧社区 colab 记录在升级为官方内置插件后平滑接管且保留账号不冲突', { timeout: 15000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-colab-migrate-'));
  const home = join(dir, 'backend');
  mkdirSync(home, { recursive: true });

  // 预先写入旧版社区 colab 记录和已有账号数据
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT OR REPLACE INTO config VALUES(?, ?)').run(
      'plugins',
      JSON.stringify({
        colab: {
          enabled: true,
          current: {
            id: 'colab',
            name: 'Google Colab (Legacy Community)',
            version: '1.0.3',
            codePlugin: true,
            adapter: 'colab',
            packageName: 'prismgate-plugin-colab',
          },
        },
      }),
    );
    db.prepare('INSERT OR REPLACE INTO config VALUES(?, ?)').run(
      'ext-accounts/colab',
      JSON.stringify([{ id: 'acc-1', label: 'Legacy Colab Account', enabled: true }]),
    );
  } finally {
    db.close();
  }

  const child = fork(resolve(root, 'desktop/dist/service.cjs'), [], {
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home },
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
  const res = await fetch('http://127.0.0.1:' + port + '/rpc', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'catalog', args: {} }),
  });
  const body = await res.json();
  assert.equal(body.error, undefined);
  const catalog = body.data;
  const expectedColabVersion = JSON.parse(
    readFileSync(resolve(fixtureRoot, 'colab/prism-plugin.json'), 'utf8'),
  ).version;
  assert.equal(catalog.products.length, 1);
  assert.ok(catalog.products.some((p) => p.id === 'colab' && p.version === expectedColabVersion));
  assert.equal(
    catalog.installed.some((item) => item?.current?.id === 'colab'),
    false,
    '旧社区 colab 记录不应在 installed 中重复显示',
  );
  assert.ok(Array.isArray(catalog.official));
  assert.equal(catalog.officialUpdatedAt, null);

  // 校验原账号数据完整保留
  const verifyDb = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  try {
    const saved = JSON.parse(String(verifyDb.prepare('SELECT value FROM config WHERE id=?').get('ext-accounts/colab')?.value));
    assert.equal(saved.length, 1);
    assert.equal(saved[0].id, 'acc-1');
  } finally {
    verifyDb.close();
  }
});

test('GitHub 仓库迁移规范解析：checkGitHubTopicUpdates / previewCore / 已验证迁移放行与恶意仓库拦截', async (t) => {
  const oldSha = '1'.repeat(40);
  const newSha = '2'.repeat(40);
  const evilSha = 'e'.repeat(40);

  // 1. checkGitHubTopicUpdates 识别迁移后的 canonicalRepo，返回 chinbor 规范地址与 transferredFrom
  const updates = await checkGitHubTopicUpdates(
    [
      {
        id: 'autodl',
        current: {
          kind: 'git',
          source: `https://github.com/prismgate-dev/prismgate-plugin-autodl#${oldSha}`,
          commit: oldSha,
        },
      },
    ],
    async (url) => {
      const u = String(url);
      if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-autodl') {
        return Response.json({
          full_name: 'chinbor/prismgate-plugin-autodl',
          default_branch: 'main',
        });
      }
      if (u === 'https://api.github.com/repos/chinbor/prismgate-plugin-autodl/commits/main') {
        return Response.json({ sha: newSha });
      }
      throw Error('unexpected url: ' + u);
    },
  );
  assert.deepEqual(updates, [
    {
      id: 'autodl',
      latestCommit: newSha,
      compareUrl: `https://github.com/chinbor/prismgate-plugin-autodl/compare/${oldSha}...${newSha}`,
      latestSpec: `https://github.com/chinbor/prismgate-plugin-autodl#${newSha}`,
      transferredFrom: 'prismgate-dev/prismgate-plugin-autodl',
    },
  ]);

  // 2. previewCore('git') 规范化 raw 地址与 source，已验证迁移放行并附带 repoTransferred，恶意仓库严格拦截
  const makeGitFiles = (version) => ({
    'package.json': JSON.stringify({
      name: 'prismgate-plugin-autodl',
      version,
      files: ['README.md', 'prism-plugin.json', 'index.mjs'],
      prismGate: { manifest: './prism-plugin.json' },
    }),
    'prism-plugin.json': JSON.stringify({
      id: 'autodl-demo',
      name: 'AutoDL Demo',
      adapter: 'autodl-demo',
      version,
      protocolVersion: 1,
      accountDriver: 'web',
      capabilities: ['text'],
      entry: 'index.mjs',
    }),
    'README.md': `# AutoDL Demo v${version}`,
    'index.mjs': `export default () => ({ version: ${JSON.stringify(version)} });`,
  });

  const fetchedRawUrls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u === 'https://api.github.com/repos/prismgate-dev/prismgate-plugin-autodl') {
      return Response.json({
        full_name: 'chinbor/prismgate-plugin-autodl',
        default_branch: 'main',
      });
    }
    if (u === 'https://api.github.com/repos/chinbor/prismgate-plugin-autodl') {
      return Response.json({
        full_name: 'chinbor/prismgate-plugin-autodl',
        default_branch: 'main',
      });
    }
    if (
      u === 'https://api.github.com/repos/chinbor/prismgate-plugin-autodl/commits/main' ||
      u === `https://api.github.com/repos/chinbor/prismgate-plugin-autodl/commits/${newSha}`
    ) {
      return Response.json({ sha: newSha });
    }
    if (u === 'https://api.github.com/repos/evil-org/prismgate-plugin-autodl') {
      return Response.json({
        full_name: 'evil-org/prismgate-plugin-autodl',
        default_branch: 'main',
      });
    }
    if (u === 'https://api.github.com/repos/evil-org/prismgate-plugin-autodl/commits/main') {
      return Response.json({ sha: evilSha });
    }
    if (u.startsWith('https://api.github.com/repos/') && u.includes('/compare/')) {
      return Response.json({ commits: [] });
    }
    const rawNewPrefix = `https://raw.githubusercontent.com/chinbor/prismgate-plugin-autodl/${newSha}/`;
    if (u.startsWith(rawNewPrefix)) {
      fetchedRawUrls.push(u);
      const name = u.slice(rawNewPrefix.length);
      const map = makeGitFiles('1.2.0');
      if (Object.hasOwn(map, name)) return new Response(map[name]);
      return new Response('not found', { status: 404 });
    }
    const rawEvilPrefix = `https://raw.githubusercontent.com/evil-org/prismgate-plugin-autodl/${evilSha}/`;
    if (u.startsWith(rawEvilPrefix)) {
      const name = u.slice(rawEvilPrefix.length);
      const map = makeGitFiles('9.9.9');
      if (Object.hasOwn(map, name)) return new Response(map[name]);
      return new Response('not found', { status: 404 });
    }
    throw Error('unexpected fetch: ' + u);
  });

  const beforeInstalled = {
    id: 'autodl-demo',
    kind: 'git',
    packageName: 'prismgate-plugin-autodl',
    version: '1.0.0',
    commit: oldSha,
    source: `https://github.com/prismgate-dev/prismgate-plugin-autodl#${oldSha}`,
  };

  // 使用旧地址拉取：应走 chinbor 规范仓拉取 raw 文件，且因 GitHub 官方确认迁移而放行
  const transferred = await preview(
    { kind: 'git', spec: 'https://github.com/prismgate-dev/prismgate-plugin-autodl' },
    beforeInstalled,
  );
  assert.equal(transferred.source, 'https://github.com/chinbor/prismgate-plugin-autodl');
  assert.equal(transferred.sourceConflict, undefined);
  assert.deepEqual(transferred.repoTransferred, {
    from: 'prismgate-dev/prismgate-plugin-autodl',
    to: 'chinbor/prismgate-plugin-autodl',
  });
  assert.ok(fetchedRawUrls.some((u) => u.includes('raw.githubusercontent.com/chinbor/prismgate-plugin-autodl/')));

  // 未经 GitHub 迁移确认的恶意第三方仓库：必须仍报 sourceConflict
  const blocked = await preview(
    { kind: 'git', spec: 'https://github.com/evil-org/prismgate-plugin-autodl' },
    beforeInstalled,
  );
  assert.equal(blocked.repoTransferred, undefined);
  assert.match(blocked.sourceConflict || '', /来源仓库变更/);
});

test('fetchPluginRemoteVersions 合并去重 tags 与 commits 并安全容错', async () => {
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const sha3 = 'c'.repeat(40);

  const versions = await fetchPluginRemoteVersions('https://github.com/prismgate-dev/prismgate-plugin-gemini', async (url) => {
    const u = String(url);
    if (u.endsWith('/tags?per_page=10')) {
      return Response.json([
        { name: 'v1.2.0', commit: { sha: sha1 } },
        { name: 'v1.1.0', commit: { sha: sha2 } },
      ]);
    }
    if (u.endsWith('/commits?per_page=10')) {
      return Response.json([
        { sha: sha1, commit: { message: 'release: v1.2.0\n\ndetails', author: { date: '2026-06-02T10:00:00Z' } } },
        { sha: sha3, commit: { message: 'fix: hotfix', author: { date: '2026-06-01T10:00:00Z' } } },
      ]);
    }
    throw Error('unexpected url: ' + u);
  });

  assert.equal(versions.length, 3);
  assert.deepEqual(versions[0], {
    ref: 'v1.2.0',
    version: '1.2.0',
    commit: sha1,
    date: '2026-06-02T10:00:00Z',
    message: 'release: v1.2.0',
    spec: `https://github.com/prismgate-dev/prismgate-plugin-gemini#${sha1}`,
    isTag: true,
  });
  assert.equal(versions[1].ref, 'v1.1.0');
  assert.equal(versions[1].isTag, true);
  assert.equal(versions[2].ref, sha3.slice(0, 7));
  assert.equal(versions[2].isTag, false);
  assert.equal(versions[2].message, 'fix: hotfix');

  // 非 GitHub 地址或异常均安全返回 []
  assert.deepEqual(await fetchPluginRemoteVersions('https://gitlab.com/a/b'), []);
  assert.deepEqual(
    await fetchPluginRemoteVersions('https://github.com/org/repo', async () => {
      throw Error('offline');
    }),
    [],
  );
});
