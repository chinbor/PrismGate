import { readBundle, isCodeManifest, safeFile, safeSvgDataUrl, validatePermissions, validatePrerequisites } from '../packages/gateway/src/code-bundle.ts';
import { extractChangelogRange } from '../packages/gateway/src/changelog.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { validate } from '../packages/plugin-sdk/check.mjs';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
const { schemaVersion, registry, community: submissions } = JSON.parse(read('config/market-submissions.json'));
assert(schemaVersion === 1 && Array.isArray(submissions) && submissions.length <= 200);
assert.equal(registry.officialScope, '@prismgate');
const files = ['package.json', 'prism-plugin.json', 'README.md'];
const limit = 256 * 1024;
const changelogLimit = 64 * 1024;
const npmPin = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+)$/;
const gitPin = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?#([a-f0-9]{40})$/;
const text = value => typeof value === 'string' ? value.trim() : '';

function summarizeChangelog(raw) {
  if (typeof raw !== 'string' || !raw.trim() || Buffer.byteLength(raw, 'utf8') > changelogLimit) return undefined;
  const excerpt = extractChangelogRange(raw);
  return excerpt || undefined;
}

async function download(url, max = limit) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  assert(response.ok && response.body, url + ' HTTP ' + response.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    assert(size <= max, url + ' 超出大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function checkBundle([packageText, manifest, readme], load) {
  const m = JSON.parse(manifest);
  if (isCodeManifest(m))
    await readBundle(JSON.parse(packageText), m, { package: packageText, manifest, readme }, load);
}

async function fetchPackage({ kind, spec }) {
  if (kind === 'git') {
    const match = gitPin.exec(spec);
    assert(match && !match[1].endsWith('/.'), '需要 GitHub 仓库和 40 位提交 SHA');
    const [, repo, commit] = match;
    const base = 'https://raw.githubusercontent.com/' + repo + '/' + commit + '/';
    const [contents, iconBuf, changelogBuf] = await Promise.all([
      Promise.all(files.map(async file => (await download(base + file)).toString())),
      download(base + 'icon.svg', 16384).catch(() => null),
      download(base + 'CHANGELOG.md', changelogLimit).catch(() => null),
    ]);
    await checkBundle(contents, async name => (await download(base + name)).toString());
    const icon = safeSvgDataUrl(iconBuf?.toString('utf8'));
    const recentChangelog = summarizeChangelog(changelogBuf?.toString('utf8'));
    return {
      contents,
      commit,
      repository: 'https://github.com/' + repo,
      ...(icon ? { icon } : {}),
      ...(recentChangelog ? { recentChangelog } : {}),
    };
  }
  const match = npmPin.exec(spec);
  assert(kind === 'npm' && match, '需要精确 npm 版本');
  const [, name, version] = match;
  const base = 'https://registry.npmjs.org/';
  const meta = JSON.parse((await download(base + name.replace('/', '%2f') + '/' + version)).toString());
  const url = base + name + '/-/' + name.split('/').pop() + '-' + version + '.tgz';
  assert(meta.name === name && meta.version === version && meta.dist.tarball === url, 'npm 元数据不匹配');
  const archive = await download(url, 2 * 1024 * 1024);
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  assert.equal(integrity, meta.dist.integrity, 'npm 归档完整性错误');

  // 复用桌面端的 tar 依赖，只在内存中读取声明文件。
  const { list } = createRequire(new URL('desktop/package.json', root))('tar');
  const found = new Map();
  const parser = list({
    sync: true, strict: true,
    onReadEntry(entry) {
      const lower = entry.path.toLowerCase();
      if (lower === 'package/changelog.md') {
        if (entry.type !== 'File' || entry.size > changelogLimit || found.has('CHANGELOG.md')) return;
        const chunks = [];
        found.set('CHANGELOG.md', chunks);
        entry.on('data', chunk => chunks.push(chunk));
        return;
      }
      const file = lower === 'package/readme.md' ? 'README.md'
        : lower === 'package/icon.svg' ? 'icon.svg'
        : entry.path.startsWith('package/') && safeFile(entry.path.slice(8)) ? entry.path.slice(8) : null;
      if (!file) return;
      assert(entry.type === 'File' && entry.size <= limit && !found.has(file), '归档文件无效或重复 ' + file);
      const chunks = [];
      found.set(file, chunks);
      entry.on('data', chunk => chunks.push(chunk));
    },
  });
  parser.end(gunzipSync(archive, { maxOutputLength: 8 * 1024 * 1024 }));
  const contents = files.map(file => {
    assert(found.has(file), '缺少 ' + file);
    return Buffer.concat(found.get(file)).toString();
  });
  await checkBundle(contents, name => found.has(name) ? Buffer.concat(found.get(name)).toString() : undefined);
  const icon = found.has('icon.svg') ? safeSvgDataUrl(Buffer.concat(found.get('icon.svg')).toString('utf8')) : undefined;
  const recentChangelog = found.has('CHANGELOG.md')
    ? summarizeChangelog(Buffer.concat(found.get('CHANGELOG.md')).toString('utf8'))
    : undefined;
  return { contents, integrity, ...(icon ? { icon } : {}), ...(recentChangelog ? { recentChangelog } : {}) };
}

function describe(ids, [packageText, manifestText, readme], source, dir) {
  const pkg = JSON.parse(packageText);
  const m = JSON.parse(manifestText);
  const { id, name, version, family, capabilities, accountDriver, riskNote } = m;
  assert(text(readme) && text(pkg.name) && text(version) && pkg.version === version && text(name));
  const spec = pkg.name + '@' + version;
  assert(npmPin.test(spec) && !spec.includes('..') && spec.length <= 300);
  const scoped = pkg.name.startsWith(registry.officialScope + '/');
  if (dir) {
    assert(scoped && id === dir && m.protocolVersion === 1 && Array.isArray(capabilities) && capabilities.length);
  } else {
    if (isCodeManifest(m)) {
      assert(name.length <= 48 && Object.keys(m).every(k => ['id', 'name', 'version', 'protocolVersion',
        'adapter', 'accountDriver', 'entry', 'capabilities', 'family', 'service', 'summary', 'riskNote',
        'usage', 'notices', 'permissions', 'prerequisites'].includes(k)), '代码插件清单无效');
      source.codePlugin = true;
    } else {
      assert(typeof m.runtime?.baseUrl === 'string', '运行时地址格式无效');
      validate(pkg, m);
      assert(new URL(m.runtime.baseUrl).protocol === 'https:', '市场仅允许 HTTPS');
    }
    assert(!scoped && (source.kind !== 'npm' || source.spec === spec), '社区包名或版本无效');
  }
  const permissions = validatePermissions(m.permissions);
  const prerequisites = validatePrerequisites(m.prerequisites);
  assert(!ids.has(id), '重复插件 ID ' + id);
  ids.add(id);
  const summary = text(m.summary) || text(pkg.description) || readme.split(/\r?\n/).find(line => line.trim() && !line.startsWith('#')) || name;
  const author = text(pkg.author?.name ?? pkg.author).replace(/\s*<[^>]*>/g, '');
  const repository = text(pkg.repository?.url ?? pkg.repository).replace(/^git\+/, '');
  return {
    id, name, version, packageName: pkg.name, family: text(family), summary: summary.slice(0, 400),
    capabilities, accountDriver: text(accountDriver), license: text(pkg.license), riskNote,
    ...(permissions ? { permissions } : {}),
    ...(prerequisites ? { prerequisites } : {}),
    ...(dir
      ? {
          tier: 'official',
          kind: 'git',
          spec: `https://github.com/prismgate-dev/prismgate-plugin-${dir}`,
          repository: `https://github.com/prismgate-dev/prismgate-plugin-${dir}`,
          pluginDir: 'plugins/' + dir,
          ...(source?.icon ? { icon: source.icon } : {}),
          ...(source?.recentChangelog ? { recentChangelog: source.recentChangelog } : {}),
        }
      : { author, repository, ...source }),
  };
}

export async function buildIndex(submissions) {
  const ids = new Set();
  const official = readdirSync(new URL('plugins/', root), { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith('_') &&
        existsSync(new URL('plugins/' + d.name + '/package.json', root)) &&
        existsSync(new URL('plugins/' + d.name + '/prism-plugin.json', root)),
    )
    .map(d => d.name).sort()
    .map(dir => {
      const iconUrl = new URL('plugins/' + dir + '/icon.svg', root);
      const icon = existsSync(iconUrl) ? safeSvgDataUrl(readFileSync(iconUrl, 'utf8')) : undefined;
      const changelogUrl = new URL('plugins/' + dir + '/CHANGELOG.md', root);
      let recentChangelog;
      if (existsSync(changelogUrl)) {
        const rawBuf = readFileSync(changelogUrl);
        if (rawBuf.byteLength <= changelogLimit) {
          recentChangelog = summarizeChangelog(rawBuf.toString('utf8'));
        }
      }
      const meta = {
        ...(icon ? { icon } : {}),
        ...(recentChangelog ? { recentChangelog } : {}),
      };
      return describe(ids, files.map(file => read('plugins/' + dir + '/' + file)), Object.keys(meta).length ? meta : null, dir);
    });
  const community = [];
  for (const entry of submissions) {
    const { kind, spec, tier } = entry;
    assert(tier === 'verified' && Object.keys(entry).length === 3 && typeof spec === 'string' &&
      spec.length <= 300 && !spec.includes('..'), '提交格式无效');
    const { contents, ...proof } = await fetchPackage(entry);
    community.push(describe(ids, contents, { kind, spec, tier, ...proof }));
  }
  return { schemaVersion: 2, registry, official, community, plugins: [] };
}

if (import.meta.main) {
  const index = await buildIndex(submissions);
  const { official, community } = index;
  const output = 'config/plugin-market.json';
  if (process.argv.includes('--check')) {
    assert.deepEqual(JSON.parse(read(output)), JSON.parse(JSON.stringify(index)), '索引不同步，请运行 node scripts/build-market.mjs');
  } else {
    writeFileSync(new URL(output, root), JSON.stringify(index, null, 2) + '\n');
  }
  console.log('市场索引校验通过，官方 %d，社区 %d', official.length, community.length);
}
