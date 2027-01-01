import type { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { capabilities as allowedCapabilities, codeFiles, staticFiles, bundleDigest, isCodeManifest, safeFile, readBundle, safeSvgDataUrl, safeIconDataUrl, validatePermissions, validatePrerequisites } from './code-bundle.js';
// @ts-expect-error ESM single-source validation module without a sibling .d.mts declaration
import * as sdkValidation from '../../plugin-sdk/validation.mjs';
import { diffPermissions, extractChangelogRange, fetchGitHubCompareSummary } from './changelog.js';
import { createCodeInstaller, extractGitHubRepo, samePluginSource, SOURCE_CONFLICT_REPO_ERROR } from './code-install.js';
import { isOfficialOverridePackage, OFFICIAL_PLUGIN_PREFIX } from './plugin-registry.js';
import { fetchSignedRegistry } from './registry-client.js';
import { getAppVersion } from './app-updater.js';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { list } from 'tar';
import { gunzipSync } from 'node:zlib';

const root = path.resolve(__dirname, '..');
const preinstallPath = path.resolve(root, '../config/preinstalled.json');
const preinstalled: string[] = fs.existsSync(preinstallPath)
  ? JSON.parse(fs.readFileSync(preinstallPath, 'utf8'))
  : [];
const pluginsRoot = process.env.PRISMGATE_PLUGINS_DIR
  ? path.resolve(process.env.PRISMGATE_PLUGINS_DIR)
  : path.resolve(root, '../plugins');

function readOptionalText(dir: string, names: string[], max = 262144): string | undefined {
  for (const name of names) {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) continue;
    const raw = fs.readFileSync(p);
    if (raw.byteLength <= max) return raw.toString('utf8');
  }
  return undefined;
}

export function pair(dir: string) {
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
  return {
    package: read('package.json'),
    manifest: read('prism-plugin.json'),
    readme: readOptionalText(dir, ['README.md', 'readme.md']),
    changelog: readOptionalText(dir, ['CHANGELOG.md', 'changelog.md']),
    icon: readOptionalText(dir, ['icon.svg'], 16384),
    panelNavIcon: readOptionalText(dir, ['panel-icon.svg'], 16384),
  };
}
const pkgPattern = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(latest|\d+\.\d+\.\d+))?$/;
const gitPattern = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:#([\w./-]+))?$/;
const gitSubdirPattern =
  /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/tree\/([\w.-]+)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,2})$/;
const officialGitSpecPattern =
  /^https:\/\/github\.com\/prismgate-dev\/(?:prismgate-plugin-[a-z][a-z0-9-]{1,62}(?:#(?:main|[a-f0-9]{40}))?|PrismGate\/tree\/(?:main|[a-f0-9]{40})\/plugins\/[a-z][a-z0-9-]{1,62})$/;
function check(ok: unknown, msg = '插件包格式错误'): asserts ok {
  if (!ok) throw Error(msg);
}

function cleanPublicUrl(raw: unknown): string | undefined {
  let s = '';
  if (typeof raw === 'string') s = raw.trim();
  else if (raw && typeof raw === 'object' && typeof (raw as any).url === 'string') s = (raw as any).url.trim();
  if (!s) return undefined;
  s = s.replace(/^git\+/, '').replace(/\.git$/, '');
  try {
    const u = new URL(s);
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) return u.toString();
  } catch {}
  return undefined;
}

function checkDocsMeta(m: any) {
  const text = (s: unknown, max = 400) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
  if (m.summary !== undefined) {
    check(text(m.summary, 400), '插件简介格式无效');
  }
  if (m.riskNote !== undefined) {
    check(text(m.riskNote, 48), '插件风险提示格式无效');
  }
  if (m.notices !== undefined) {
    check(
      Array.isArray(m.notices) && m.notices.length <= 20 && m.notices.every((n: unknown) => text(n, 400)),
      '插件注意事项格式无效',
    );
  }
  if (m.usage !== undefined) {
    check(
      text(m.usage?.summary) &&
        Array.isArray(m.usage.steps) &&
        m.usage.steps.length > 0 &&
        m.usage.steps.length <= 8 &&
        m.usage.steps.every((s: unknown) => text(s)) &&
        (m.usage.note === undefined || text(m.usage.note)),
      '插件使用说明格式无效',
    );
  }
}

function extractDocsFields(meta: any, m: any, p: any) {
  const readme = typeof p?.readme === 'string' && Buffer.byteLength(p.readme) <= 262144 ? p.readme : undefined;
  const changelog =
    typeof p?.changelog === 'string' && Buffer.byteLength(p.changelog) <= 262144 ? p.changelog : undefined;
  const summary =
    (typeof m.summary === 'string' && m.summary.trim()) ||
    (typeof m.usage?.summary === 'string' && m.usage.summary.trim()) ||
    (typeof meta?.description === 'string' && meta.description.trim().slice(0, 400)) ||
    undefined;
  const notices: string[] = Array.isArray(m.notices)
    ? m.notices.map((s: string) => s.trim()).filter(Boolean)
    : typeof m.usage?.note === 'string' && m.usage.note.trim()
      ? [m.usage.note.trim()]
      : [];
  const license = typeof meta?.license === 'string' && meta.license.trim() ? meta.license.trim().slice(0, 64) : undefined;
  const repository = cleanPublicUrl(meta?.repository);
  const homepage = cleanPublicUrl(meta?.homepage);
  const icon = safeSvgDataUrl(p?.icon) || safeIconDataUrl(p?.icon);
  const panelNavIcon = safeSvgDataUrl(p?.panelNavIcon) || safeIconDataUrl(p?.panelNavIcon);
  return {
    ...(summary ? { summary } : {}),
    ...(notices.length ? { notices } : {}),
    ...(typeof m.riskNote === 'string' && m.riskNote.trim() ? { riskNote: m.riskNote.trim() } : {}),
    ...(license ? { license } : {}),
    ...(repository ? { repository } : {}),
    ...(homepage ? { homepage } : {}),
    ...(icon ? { icon } : {}),
    ...(panelNavIcon ? { panelNavIcon } : {}),
    ...(readme ? { readme } : {}),
    ...(changelog ? { changelog } : {}),
  };
}

function discoverBuiltinIds(): string[] {
  const dir = pluginsRoot;
  if (!fs.existsSync(dir)) return [];
  const found = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith('_') &&
        !d.name.startsWith('core-') &&
        fs.existsSync(path.join(dir, d.name, 'prism-plugin.json')),
    )
    .map((d) => d.name);
  return found.sort();
}

export const ids = discoverBuiltinIds();

function validateRuntime(runtime: any) {
  check(runtime && typeof runtime === 'object' && runtime.type === 'openai-http', '不支持的插件运行时类型');
  check(typeof runtime.baseUrl === 'string' && runtime.baseUrl.length <= 300, '运行时地址无效');
  let parsed: URL;
  try {
    parsed = new URL(runtime.baseUrl);
  } catch {
    throw Error('运行时地址格式错误');
  }
  check(
    ['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password,
    '运行时地址不允许包含凭据',
  );
  return {
    type: 'openai-http' as const,
    baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''),
  };
}

export function parsePluginPackage(p: any, builtin = false) {
  check(
    typeof p.package === 'string' &&
      typeof p.manifest === 'string' &&
      Buffer.byteLength(p.package) <= 262144 &&
      Buffer.byteLength(p.manifest) <= 262144,
  );
  const meta = JSON.parse(p.package),
    m = JSON.parse(p.manifest);
  check(
    ['prism-plugin.json', './prism-plugin.json'].includes(meta.prismGate?.manifest) &&
      typeof meta.name === 'string' &&
      meta.name.match(pkgPattern)?.[1] === meta.name,
  );
  check(
    typeof m.version === 'string' &&
      /^\d+\.\d+\.\d+$/.test(m.version) &&
      m.version === meta.version &&
      m.protocolVersion === 1,
    '版本不匹配',
  );
  const pluginKind = sdkValidation.validatePluginKind(m.pluginKind);
  if (m.configSchema !== undefined) sdkValidation.validateConfigSchema(m.configSchema);
  if (!builtin && pluginKind !== 'provider') {
    const codePlugin = pluginKind === 'middleware' || (pluginKind === 'panel' && m.entry !== undefined);
    const allowedExtensionKeys = new Set([
      'id',
      'version',
      'minHostVersion',
      'protocolVersion',
      'name',
      'pluginKind',
      'configSchema',
      'family',
      'summary',
      'notices',
      'riskNote',
      'usage',
      'permissions',
      'prerequisites',
      pluginKind,
      ...(codePlugin ? ['entry'] : []),
    ]);
    check(
      Object.keys(m).every((k) => allowedExtensionKeys.has(k)) &&
        typeof m.id === 'string' &&
        /^[a-z][a-z0-9-]{1,62}$/.test(m.id) &&
        typeof m.name === 'string' &&
        m.name.length > 0 &&
        m.name.length <= 48,
    );
    check(!ids.includes(m.id), '内置产品不可覆盖');
    checkDocsMeta(m);
    const minHostVersion = sdkValidation.validateMinHostVersion(m.minHostVersion);
    const permissions = validatePermissions(m.permissions);
    const prerequisites = validatePrerequisites(m.prerequisites);
    const common = {
      ...m,
      pluginKind,
      ...(minHostVersion ? { minHostVersion } : {}),
      ...(permissions ? { permissions } : {}),
      ...(prerequisites ? { prerequisites } : {}),
      ...extractDocsFields(meta, m, p),
      codePlugin,
      ...(codePlugin && { fileList: codeFiles(meta, m), service: 'extension-' + m.id }),
      accountDriver: 'none' as const,
      capabilities: [] as string[],
      packageName: meta.name,
      sha256: createHash('sha256').update(p.manifest).digest('hex'),
    };
    if (pluginKind === 'theme') {
      const theme = sdkValidation.validateThemeContribution(m.theme);
      return {
        ...common,
        theme,
        family: typeof m.family === 'string' && m.family.trim() ? m.family.trim() : '主题扩展',
      };
    }
    if (pluginKind === 'middleware') {
      const middleware = sdkValidation.validateMiddlewareContribution(m.middleware);
      return { ...common, middleware, family: typeof m.family === 'string' && m.family.trim() ? m.family.trim() : '中间件扩展' };
    }
    const panel = sdkValidation.validatePanelContribution(m.panel, codePlugin);
    return {
      ...common,
      panel,
      family: typeof m.family === 'string' && m.family.trim() ? m.family.trim() : '面板扩展',
    };
  }
  const officialOverride = !builtin && isOfficialOverridePackage(meta.name, m.id, ids);
  const isNewOfficialPackage = !builtin && !ids.includes(m.id) && meta.name === `@prismgate/plugin-${m.id}`;
  const isCodePlugin = !builtin && isCodeManifest(m);
  const allowedKeys = new Set([
    'id',
    'version',
    'minHostVersion',
    'protocolVersion',
    'name',
    'pluginKind',
    'configSchema',
    'adapter',
    'capabilities',
    'family',
    'service',
    'accountDriver',
    'mediaHosts',
    'summary',
    'notices',
    'riskNote',
    'usage',
    'runtime',
    'permissions',
    'prerequisites',
    ...sdkValidation.PROVIDER_DECLARATIVE_FIELDS,
    ...(builtin || isCodePlugin ? ['entry'] : []),
  ]);
  check(
    Object.keys(m).every((k) => allowedKeys.has(k)) &&
      typeof m.id === 'string' &&
      /^[a-z][a-z0-9-]{1,62}$/.test(m.id) &&
      typeof m.name === 'string' &&
      m.name.length > 0 &&
      m.name.length <= 48,
  );
  checkDocsMeta(m);
  const minHostVersion = sdkValidation.validateMinHostVersion(m.minHostVersion);
  const permissions = validatePermissions(m.permissions);
  const prerequisites = validatePrerequisites(m.prerequisites);
  if (m.mediaHosts !== undefined) m.mediaHosts = validatePermissions({ network: m.mediaHosts })!.network;
  const declarative = sdkValidation.validateDeclarativeManifestFields(m);
  const isHttpRuntime = !builtin && m.adapter === 'openai-http';
  // 本地目录自行声明入口，外部声明式别名仍只允许引用已登记的适配器。
  check(isCodePlugin || isHttpRuntime || (ids.includes(m.adapter) && (builtin || preinstalled.includes(m.adapter))), '不支持的产品适配器');
  if (builtin) {
    check(m.id === m.adapter, '内置产品不可覆盖');
  } else if (ids.includes(m.id)) {
    check(officialOverride, '内置产品不可覆盖');
    check(isCodePlugin, '官方热覆盖包必须为代码插件');
  }
  check(
    Array.isArray(m.capabilities) &&
      m.capabilities.length > 0 &&
      new Set(m.capabilities).size === m.capabilities.length,
  );
  if (isHttpRuntime) {
    check(
      m.capabilities.every((c: string) => allowedCapabilities.includes(c)),
      '包含不支持的能力类型',
    );
    m.runtime = validateRuntime(m.runtime);
  } else if (!builtin && !isCodePlugin) {
    check(
      m.capabilities.every((c: string) => products.find((x) => x.id === m.adapter)?.capabilities.includes(c)),
      '不支持的产品能力',
    );
  }
  const builtinTarget = officialOverride ? products.find((x) => x.id === m.id) : undefined;
  return {
    ...m,
    ...declarative,
    ...(minHostVersion ? { minHostVersion } : {}),
    ...(permissions ? { permissions } : {}),
    ...(prerequisites ? { prerequisites } : {}),
    ...(isCodePlugin && { codePlugin: true, fileList: codeFiles(meta, m) }),
    ...(officialOverride && { officialOverride: true }),
    ...(isNewOfficialPackage && { tier: 'official' as const, officialOverride: false }),
    ...extractDocsFields(meta, m, p),
    family:
      typeof m.family === 'string' && m.family.trim()
        ? m.family.trim()
        : builtinTarget?.family || '扩展平台',
    service:
      typeof m.service === 'string' && m.service.trim()
        ? m.service.trim()
        : builtinTarget?.service || m.id,
    accountDriver:
      typeof m.accountDriver === 'string' ? m.accountDriver : isHttpRuntime ? 'api-key' :
        builtinTarget?.accountDriver || (m.entry ? 'web' : 'none'),
    packageName: meta.name,
    sha256: createHash('sha256').update(p.manifest).digest('hex'),
  };
}

export const providerDirs = new Map<string, string>();
export function inspectProvider(dir: string) {
  const raw = pair(dir);
  const pkg = JSON.parse(raw.package);
  if (!pkg.prism) return parsePluginPackage(raw, true);
  const manifest = JSON.parse(raw.manifest);
  check(
    pkg.prism.runtime === 'node-stdio' &&
      pkg.prism.protocolVersion === 1 &&
      pkg.prism.manifest === './prism-plugin.json' &&
      manifest.protocolVersion === 1 &&
      manifest.adapter === 'node-stdio',
    '不兼容的插件协议',
  );
  check(
    typeof pkg.name === 'string' &&
      pkg.name.match(pkgPattern)?.[1] === pkg.name &&
      typeof pkg.version === 'string' &&
      /^\d+\.\d+\.\d+$/.test(pkg.version) &&
      pkg.version === manifest.version &&
      pkg.type === 'module' &&
      /^\.\/[a-zA-Z0-9_-]+\.m?js$/.test(pkg.main) &&
      typeof manifest.id === 'string' &&
      /^[a-z][a-z0-9.-]{1,62}$/.test(manifest.id) &&
      !manifest.id.endsWith('.') &&
      !['group', 'auto', 'constructor', 'prototype'].includes(manifest.id) &&
      !manifest.id.includes('..') &&
      typeof manifest.name === 'string',
    '无效插件声明',
  );
  checkDocsMeta(manifest);
  check(Array.isArray(manifest.permissions) && manifest.permissions.length === 0, '插件要求未支持的权限');
  check(
    Array.isArray(manifest.models) &&
      manifest.models.length > 0 &&
      manifest.models.every(
        (m: any) =>
          typeof m.id === 'string' &&
          m.id.length > 0 &&
          m.capabilities?.length === 1 &&
          m.capabilities[0] === 'text.generate',
      ),
    '只支持 text.generate 通用能力',
  );
  return {
    sha256: createHash('sha256').update(raw.manifest).digest('hex'),
    name: manifest.name,
    id: manifest.id,
    version: manifest.version,
    adapter: manifest.adapter,
    protocolVersion: 1,
    models: manifest.models,
    usage: manifest.usage,
    ...extractDocsFields(pkg, manifest, raw),
    entry: pkg.main.slice(2),
    service: manifest.id,
    accountDriver: 'none',
    packageName: pkg.name,
    capabilities: ['text'],
    family: 'Prism',
  };
}
export const products: any[] = [];
for (const id of ids) {
  try {
    const m = inspectProvider(path.join(pluginsRoot, id));
    check(m.id === id, '插件标识与目录不一致');
    products.push(m);
  } catch (error) {
    console.error('跳过插件', id, error instanceof SyntaxError ? '清单格式无效' : (error as Error).message);
  }
}

type FetchOptions = {
  noCache?: boolean;
  headers?: Record<string, string>;
  allowRedirect?: boolean;
};

async function get(url: string, max = 262144, options: FetchOptions = {}) {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (url.startsWith('https://api.github.com/')) {
    if (!headers.accept) headers.accept = 'application/vnd.github+json';
    if (!headers['user-agent']) headers['user-agent'] = 'PrismGate';
    const ghToken = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (ghToken && !headers.authorization) headers.authorization = 'Bearer ' + ghToken;
  }
  if (options.noCache) {
    headers['cache-control'] = 'no-cache';
    headers.pragma = 'no-cache';
  }
  const init: RequestInit = {
    redirect: options.allowRedirect ? 'follow' : 'error',
    signal: AbortSignal.timeout(15000),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(options.noCache ? { cache: 'no-store' as RequestCache } : {}),
  };
  const r = await fetch(url, init);
  if (!r.ok || !r.body) throw Error('来源暂不可用 HTTP ' + r.status);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of r.body as any) {
    size += chunk.length;
    check(size <= max, '来源文件过大');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
const json = async (url: string, options: FetchOptions = {}) =>
  JSON.parse((await get(url, 2097152, options)).toString());
export function marketEntries(data: any) {
  check(data.schemaVersion === 1 || data.schemaVersion === 2);
  const community = data.schemaVersion === 1 ? data.plugins : data.community;
  const official = data.schemaVersion === 1 ? [] : data.official;
  check(Array.isArray(community) && community.length <= 200 && Array.isArray(official) && official.length <= 200);
  function normalize(x: any, tier: 'official' | 'verified') {
    const { kind, spec } = x;
    check(
      typeof spec === 'string' && spec.length <= 300 && !spec.includes('..') &&
        (kind === 'npm'
          ? pkgPattern.test(spec) && /@\d+\.\d+\.\d+$/.test(spec)
          : kind === 'git' &&
            ((gitPattern.test(spec) && /#[a-f0-9]{40}$/.test(spec)) ||
              (tier === 'official' && officialGitSpecPattern.test(spec)))),
    );
    const fields: Record<string, string> = {};
    for (const key of ['id', 'name', 'version', 'summary', 'author', 'repository', 'pluginDir', 'family', 'packageName',
      'license', 'accountDriver', 'riskNote', 'integrity', 'commit']) {
      if (typeof x[key] === 'string') fields[key] = x[key].slice(0, 400);
    }
    const recentChangelog =
      typeof x.recentChangelog === 'string' && x.recentChangelog.trim() && Buffer.byteLength(x.recentChangelog, 'utf8') <= 16384
        ? x.recentChangelog
        : undefined;
    const capabilities = Array.isArray(x.capabilities)
      ? x.capabilities.filter((c: unknown) => typeof c === 'string' && allowedCapabilities.includes(c))
      : undefined;
    const icon = safeIconDataUrl(x.icon);
    let permissions: any;
    let prerequisites: any;
    try { permissions = validatePermissions(x.permissions); } catch {}
    try { prerequisites = validatePrerequisites(x.prerequisites); } catch {}
    return {
      kind,
      spec,
      tier,
      ...(x.codePlugin === true && { codePlugin: true }),
      ...fields,
      ...(recentChangelog ? { recentChangelog } : {}),
      ...(icon ? { icon } : {}),
      ...(permissions ? { permissions } : {}),
      ...(prerequisites ? { prerequisites } : {}),
      ...(capabilities && { capabilities }),
    };
  }
  return [
    ...community.map(x => normalize(x, 'verified')),
    ...official.map(x => normalize(x, 'official')),
  ];
}

export type GitHubTopicUpdate = {
  id: string;
  latestCommit: string;
  compareUrl: string;
  latestSpec: string;
  transferredFrom?: string;
};

export type PluginRemoteVersion = {
  ref: string;
  version?: string;
  commit: string;
  date?: string;
  message?: string;
  spec: string;
  isTag: boolean;
};

export async function fetchPluginRemoteVersions(
  repoUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<PluginRemoteVersion[]> {
  const repo = extractGitHubRepo(repoUrl);
  if (!repo || !SAFE_REPO_FULLNAME_RE.test(repo)) return [];
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'PrismGate',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
  };
  const fetchJson = async (url: string) => {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(5000),
      headers,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return res.json();
  };
  try {
    const [tagsRaw, commitsRaw] = await Promise.all([
      fetchJson(`https://api.github.com/repos/${repo}/tags?per_page=10`).catch(() => null),
      fetchJson(`https://api.github.com/repos/${repo}/commits?per_page=10`).catch(() => null),
    ]);
    const byCommit = new Map<string, PluginRemoteVersion>();
    const order: string[] = [];

    if (Array.isArray(tagsRaw)) {
      for (const tag of tagsRaw) {
        const name = typeof tag?.name === 'string' ? tag.name.trim() : '';
        const sha = typeof tag?.commit?.sha === 'string' ? tag.commit.sha.trim() : '';
        if (!name || !/^[a-f0-9]{40}$/.test(sha)) continue;
        if (byCommit.has(sha)) continue;
        const verMatch = name.match(/^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
        byCommit.set(sha, {
          ref: name,
          ...(verMatch ? { version: verMatch[1] } : {}),
          commit: sha,
          spec: `https://github.com/${repo}#${sha}`,
          isTag: true,
        });
        order.push(sha);
      }
    }

    if (Array.isArray(commitsRaw)) {
      for (const c of commitsRaw) {
        const sha = typeof c?.sha === 'string' ? c.sha.trim() : '';
        if (!/^[a-f0-9]{40}$/.test(sha)) continue;
        const date = typeof c?.commit?.author?.date === 'string' ? c.commit.author.date : undefined;
        const firstLine =
          typeof c?.commit?.message === 'string'
            ? c.commit.message.split(/\r?\n/, 1)[0].trim().slice(0, 120)
            : undefined;
        const existing = byCommit.get(sha);
        if (existing) {
          if (date && !existing.date) existing.date = date;
          if (firstLine && !existing.message) existing.message = firstLine;
        } else {
          byCommit.set(sha, {
            ref: sha.slice(0, 7),
            commit: sha,
            ...(date ? { date } : {}),
            ...(firstLine ? { message: firstLine } : {}),
            spec: `https://github.com/${repo}#${sha}`,
            isTag: false,
          });
          order.push(sha);
        }
      }
    }

    return order.slice(0, 10).map((sha) => byCommit.get(sha)!);
  } catch {
    return [];
  }
}

export async function verifyGitHubRepoTransfer(
  before: any,
  next: any,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ from: string; to: string } | null> {
  if (!before || !next || before.kind !== 'git' || next.kind !== 'git') return null;
  const beforeRepo = extractGitHubRepo(before.source ?? before.spec);
  const nextRepo = extractGitHubRepo(next.source ?? next.spec);
  if (!beforeRepo || !nextRepo || beforeRepo === nextRepo) return null;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${beforeRepo}`, {
      signal: AbortSignal.timeout(8000),
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'PrismGate',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
      },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const meta: any = await res.json();
    const resolvedFullName =
      typeof meta?.full_name === 'string' && SAFE_REPO_FULLNAME_RE.test(meta.full_name.trim())
        ? meta.full_name.trim()
        : '';
    if (resolvedFullName && resolvedFullName.toLowerCase() === nextRepo.toLowerCase()) {
      return { from: beforeRepo, to: nextRepo };
    }
  } catch {
    // 校验异常时严格保持拒绝，防止伪造迁移
  }
  return null;
}

export async function checkGitHubTopicUpdates(
  installedList: any[],
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GitHubTopicUpdate[]> {
  if (!Array.isArray(installedList) || !installedList.length) return [];
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'PrismGate',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
  };
  const fetchJson = async (url: string) => {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(8000),
      headers,
      cache: 'no-store',
    });
    if (!res.ok) return null;
    return res.json();
  };

  const results = await Promise.all(
    installedList.map(async (raw): Promise<GitHubTopicUpdate | null> => {
      const entry = raw?.current && typeof raw.current === 'object' ? raw.current : raw;
      if (!entry || entry.kind !== 'git') return null;
      const id = typeof raw?.id === 'string' ? raw.id : typeof entry.id === 'string' ? entry.id : '';
      const localCommit = typeof entry.commit === 'string' ? entry.commit.trim() : '';
      if (!id || !/^[a-f0-9]{40}$/.test(localCommit)) return null;

      const candidates = [entry.source, entry.spec, entry.repository];
      let repo = '';
      for (const candidate of candidates) {
        if (typeof candidate !== 'string') continue;
        const m = gitPattern.exec(candidate.trim());
        if (m && !m[1].endsWith('/.')) {
          repo = m[1];
          break;
        }
      }
      if (!repo) return null;

      try {
        const repoMeta: any = await fetchJson(`https://api.github.com/repos/${repo}`);
        const defaultBranch = typeof repoMeta?.default_branch === 'string' ? repoMeta.default_branch.trim() : '';
        if (!defaultBranch) return null;
        const canonicalRepo =
          typeof repoMeta?.full_name === 'string' && SAFE_REPO_FULLNAME_RE.test(repoMeta.full_name.trim())
            ? repoMeta.full_name.trim()
            : repo;
        const commitMeta: any = await fetchJson(
          `https://api.github.com/repos/${canonicalRepo}/commits/${encodeURIComponent(defaultBranch)}`,
        );
        const latestCommit = typeof commitMeta?.sha === 'string' ? commitMeta.sha.trim() : '';
        if (!/^[a-f0-9]{40}$/.test(latestCommit) || latestCommit === localCommit) return null;
        const transferred = canonicalRepo.toLowerCase() !== repo.toLowerCase();
        return {
          id,
          latestCommit,
          compareUrl: `https://github.com/${canonicalRepo}/compare/${localCommit}...${latestCommit}`,
          latestSpec: `https://github.com/${canonicalRepo}#${latestCommit}`,
          ...(transferred ? { transferredFrom: repo } : {}),
        };
      } catch {
        return null;
      }
    }),
  );

  return results.filter((item): item is GitHubTopicUpdate => item !== null);
}

const OFFICIAL_ORG = 'prismgate-dev';
const OFFICIAL_REPO_RE = /^prismgate-dev\/prismgate-plugin-([a-z][a-z0-9-]{1,62})$/i;
const SAFE_REPO_FULLNAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function fetchStaticMarketEntries() {
  const override = process.env.PRISMGATE_MARKET_URL;
  if (override) {
    const url = new URL(override);
    check(url.protocol === 'https:' && !url.username && !url.password, '注册表须使用无凭据 HTTPS 地址');
    return marketEntries(await json(url.href, { noCache: true }));
  }
  try {
    return marketEntries(
      await json('https://raw.githubusercontent.com/prismgate-dev/PrismGate/main/config/plugin-market.json', {
        noCache: true,
      }),
    );
  } catch {
    return marketEntries(
      await json('https://cdn.jsdelivr.net/gh/prismgate-dev/PrismGate@main/config/plugin-market.json', {
        noCache: true,
      }),
    );
  }
}

function readLocalOfficialMarketEntries() {
  const localPath = path.resolve(root, '../config/plugin-market.json');
  if (!fs.existsSync(localPath)) return [];
  try {
    return marketEntries(JSON.parse(fs.readFileSync(localPath, 'utf8'))).filter((x) => x.tier === 'official');
  } catch {
    return [];
  }
}

async function discoverOfficialFromGitHub() {
  const d = await json(
    `https://api.github.com/search/repositories?q=org:${OFFICIAL_ORG}+topic:prismgate-official-plugin+archived:false&per_page=30`,
    { noCache: true },
  );
  const rawItems = Array.isArray(d?.items) ? d.items : [];
  const resolved = await Promise.all(
    rawItems.map(async (x: any) => {
      const fullName = typeof x.full_name === 'string' ? x.full_name.trim() : '';
      const repoMatch = OFFICIAL_REPO_RE.exec(fullName);
      if (!repoMatch) return null;
      const repoName = fullName.split('/')[1];
      const branch =
        typeof x.default_branch === 'string' && x.default_branch.trim() ? x.default_branch.trim() : 'main';
      try {
        const commitMeta = await json(
          `https://api.github.com/repos/${fullName}/commits/${encodeURIComponent(branch)}`,
          { noCache: true },
        );
        const commit = typeof commitMeta?.sha === 'string' ? commitMeta.sha.trim() : '';
        if (!/^[a-f0-9]{40}$/.test(commit)) return null;
        const rawBase = `https://raw.githubusercontent.com/${fullName}/${commit}/`;
        const [pkgBuf, manifestBuf, iconBuf, changelogBuf] = await Promise.all([
          get(rawBase + 'package.json', 262144, { noCache: true }),
          get(rawBase + 'prism-plugin.json', 262144, { noCache: true }),
          get(rawBase + 'icon.svg', 16384, { noCache: true }).catch(() => null),
          get(rawBase + 'CHANGELOG.md', 65536, { noCache: true }).catch(() => null),
        ]);
        const pkg = JSON.parse(pkgBuf.toString('utf8'));
        const m = JSON.parse(manifestBuf.toString('utf8'));
        const id = typeof m.id === 'string' ? m.id.trim() : '';
        const version = typeof m.version === 'string' ? m.version.trim() : '';
        if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id) || !/^\d+\.\d+\.\d+$/.test(version)) return null;
        if (typeof pkg.version === 'string' && pkg.version !== version) return null;
        const capabilities = Array.isArray(m.capabilities)
          ? m.capabilities.filter((c: unknown) => typeof c === 'string' && allowedCapabilities.includes(c))
          : undefined;
        const icon = safeSvgDataUrl(iconBuf?.toString('utf8'));
        const recentChangelog =
          changelogBuf && changelogBuf.byteLength <= 65536
            ? extractChangelogRange(changelogBuf.toString('utf8')) || undefined
            : undefined;
        let permissions: any;
        let prerequisites: any;
        try { permissions = validatePermissions(m.permissions); } catch {}
        try { prerequisites = validatePrerequisites(m.prerequisites); } catch {}
        const summary =
          (typeof m.summary === 'string' && m.summary.trim()) ||
          (typeof pkg.description === 'string' && pkg.description.trim()) ||
          (typeof x.description === 'string' && x.description.trim()) ||
          m.name ||
          id;
        return {
          id,
          name: typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, 48) : id,
          version,
          packageName: typeof pkg.name === 'string' ? pkg.name : `@prismgate/plugin-${id}`,
          family: typeof m.family === 'string' ? m.family.trim().slice(0, 64) : '',
          summary: String(summary).slice(0, 400),
          ...(capabilities?.length ? { capabilities } : {}),
          ...(typeof m.accountDriver === 'string' ? { accountDriver: m.accountDriver } : {}),
          ...(typeof pkg.license === 'string' ? { license: pkg.license.slice(0, 64) } : {}),
          ...(typeof m.riskNote === 'string' ? { riskNote: m.riskNote.slice(0, 48) } : {}),
          ...(permissions ? { permissions } : {}),
          ...(prerequisites ? { prerequisites } : {}),
          tier: 'official',
          kind: 'git',
          spec: `https://github.com/${OFFICIAL_ORG}/${repoName}#${commit}`,
          repository: `https://github.com/${fullName}`,
          commit,
          ...(isCodeManifest(m) ? { codePlugin: true } : {}),
          ...(icon ? { icon } : {}),
          ...(recentChangelog ? { recentChangelog } : {}),
          updatedAt: x.pushed_at || x.updated_at || '',
        };
      } catch {
        return null;
      }
    }),
  );
  return resolved.filter((item): item is NonNullable<typeof item> => item !== null).sort((a, b) => a.id.localeCompare(b.id));
}

function normalizeSecuritySummary(raw: any) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (!['pass', 'warn', 'block'].includes(raw.level)) return undefined;
  const findings = Array.isArray(raw.findings)
    ? raw.findings
        .filter((f: any) => f && typeof f === 'object' && typeof f.code === 'string' && typeof f.message === 'string')
        .slice(0, 30)
        .map((f: any) => ({
          severity: ['high', 'medium', 'low'].includes(f.severity) ? f.severity : 'low',
          code: String(f.code).slice(0, 64),
          file: typeof f.file === 'string' ? f.file.slice(0, 160) : '',
          message: String(f.message).slice(0, 240),
        }))
    : [];
  return { level: raw.level as 'pass' | 'warn' | 'block', findings };
}

function normalizeCatalogPluginKind(raw: any): 'provider' | 'theme' | 'panel' | 'middleware' | undefined {
  const value = typeof raw?.pluginKind === 'string' ? raw.pluginKind.trim() : typeof raw?.pluginType === 'string' ? raw.pluginType.trim() : '';
  if (value === 'provider' || value === 'theme' || value === 'panel' || value === 'middleware') return value;
  return undefined;
}

function normalizeSignedOfficialEntry(x: any, verified: boolean) {
  if (!x || typeof x !== 'object') return null;
  const id = typeof x.id === 'string' ? x.id.trim() : '';
  const version = typeof x.version === 'string' ? x.version.trim() : '';
  const spec = typeof x.spec === 'string' ? x.spec.trim() : '';
  if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id) || !spec || spec.includes('..')) return null;
  const capabilities = Array.isArray(x.capabilities)
    ? x.capabilities.filter((c: unknown) => typeof c === 'string' && allowedCapabilities.includes(c))
    : undefined;
  const icon = safeIconDataUrl(x.icon) || safeSvgDataUrl(x.icon);
  const pluginKind = normalizeCatalogPluginKind(x);
  const security = normalizeSecuritySummary(x.security);
  let minHostVersion: string | undefined;
  let permissions: any;
  let prerequisites: any;
  try { minHostVersion = sdkValidation.validateMinHostVersion(x.minHostVersion); } catch {}
  try { permissions = validatePermissions(x.permissions); } catch {}
  try { prerequisites = validatePrerequisites(x.prerequisites); } catch {}
  const recentChangelog =
    typeof x.recentChangelog === 'string' && x.recentChangelog.trim() && Buffer.byteLength(x.recentChangelog, 'utf8') <= 16384
      ? x.recentChangelog
      : undefined;
  return {
    id,
    name: typeof x.name === 'string' && x.name.trim() ? x.name.trim().slice(0, 48) : id,
    ...(version ? { version } : {}),
    packageName: typeof x.packageName === 'string' ? x.packageName.slice(0, 128) : `@prismgate/plugin-${id}`,
    family: typeof x.family === 'string' ? x.family.trim().slice(0, 64) : '',
    summary: typeof x.summary === 'string' ? x.summary.slice(0, 400) : '',
    ...(capabilities?.length ? { capabilities } : {}),
    ...(pluginKind ? { pluginKind } : {}),
    ...(typeof x.accountDriver === 'string' ? { accountDriver: x.accountDriver.slice(0, 32) } : {}),
    ...(typeof x.license === 'string' ? { license: x.license.slice(0, 64) } : {}),
    ...(typeof x.riskNote === 'string' ? { riskNote: x.riskNote.slice(0, 48) } : {}),
    ...(minHostVersion ? { minHostVersion } : {}),
    ...(permissions ? { permissions } : {}),
    ...(prerequisites ? { prerequisites } : {}),
    tier: 'official' as const,
    kind: x.kind === 'npm' ? 'npm' : 'git',
    spec: spec.slice(0, 300),
    ...(typeof x.repository === 'string' ? { repository: x.repository.slice(0, 300) } : {}),
    ...(typeof x.commit === 'string' ? { commit: x.commit.slice(0, 64) } : {}),
    ...(x.codePlugin === true ? { codePlugin: true } : {}),
    ...(icon ? { icon } : {}),
    ...(recentChangelog ? { recentChangelog } : {}),
    ...(security ? { security } : {}),
    verifiedSignature: verified,
    updatedAt: typeof x.updatedAt === 'string' ? x.updatedAt : '',
  };
}

function normalizeSignedCommunityEntry(x: any) {
  if (!x || typeof x !== 'object') return null;
  if (x.tier === 'official') return null;
  const id = typeof x.id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(x.id.trim()) ? x.id.trim() : undefined;
  if (id && ids.includes(id)) return null;
  const fullName = typeof x.fullName === 'string' ? x.fullName.trim() : '';
  const officialRepoMatch = fullName ? OFFICIAL_REPO_RE.exec(fullName) : null;
  if (officialRepoMatch && ids.includes(officialRepoMatch[1].toLowerCase())) return null;
  const spec = typeof x.spec === 'string' ? x.spec.trim() : fullName ? `https://github.com/${fullName}` : '';
  if (!spec || spec.includes('..')) return null;
  const capabilities = Array.isArray(x.capabilities)
    ? x.capabilities.filter((c: unknown) => typeof c === 'string' && allowedCapabilities.includes(c))
    : undefined;
  const icon = safeIconDataUrl(x.icon) || safeSvgDataUrl(x.icon);
  const avatar =
    typeof x.avatarUrl === 'string' && x.avatarUrl.startsWith('https://avatars.githubusercontent.com/')
      ? x.avatarUrl
      : undefined;
  const pluginKind = normalizeCatalogPluginKind(x);
  const security = normalizeSecuritySummary(x.security);
  let minHostVersion: string | undefined;
  try { minHostVersion = sdkValidation.validateMinHostVersion(x.minHostVersion); } catch {}
  return {
    kind: x.kind === 'npm' ? 'npm' : 'git',
    spec: spec.slice(0, 300),
    ...(id ? { id } : {}),
    ...(pluginKind ? { pluginKind } : {}),
    name: typeof x.name === 'string' && x.name.trim() ? x.name.trim().slice(0, 48) : id || fullName || spec,
    ...(fullName ? { fullName } : {}),
    ...(typeof x.version === 'string' && /^\d+\.\d+\.\d+$/.test(x.version.trim()) ? { version: x.version.trim() } : {}),
    ...(capabilities?.length ? { capabilities } : {}),
    summary: typeof x.summary === 'string' ? x.summary.slice(0, 240) : '',
    author: typeof x.author === 'string' ? x.author.slice(0, 64) : '',
    ...(icon ? { icon } : {}),
    ...(avatar ? { avatarUrl: avatar } : {}),
    ...(typeof x.commit === 'string' ? { commit: x.commit.slice(0, 64) } : {}),
    ...(typeof x.repository === 'string' ? { repository: x.repository.slice(0, 300) } : {}),
    ...(minHostVersion ? { minHostVersion } : {}),
    ...(security ? { security } : {}),
    stars: Number(x.stars || 0),
    updatedAt: typeof x.updatedAt === 'string' ? x.updatedAt : '',
    tier: x.tier === 'verified' ? 'verified' : 'unverified',
  };
}

async function fetchOfficialRegistry() {
  const reg = await fetchSignedRegistry({ requireSignature: true });
  if (!reg?.verified) return [];
  return reg.official
    .map((x) => normalizeSignedOfficialEntry(x, true))
    .filter((item): item is NonNullable<typeof item> => item !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
}

type MigrationOptions = {
  home: string;
  db: DatabaseSync;
  pluginHost: Parameters<typeof createCodeInstaller>[0]['pluginHost'];
  serialize?: (install: () => Promise<void>) => Promise<void>;
};

export const UNINSTALLED_PLUGINS_KEY = 'uninstalled-plugins';

function normalizePluginId(id: unknown): string | null {
  return typeof id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(id) ? id : null;
}

export function readUninstalledPlugins(db: DatabaseSync): string[] {
  try {
    const row = db.prepare('SELECT value FROM config WHERE id=?').get(UNINSTALLED_PLUGINS_KEY) as
      | { value?: string }
      | undefined;
    const parsed = JSON.parse(String(row?.value || '[]'));
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.map(normalizePluginId).filter((id): id is string => Boolean(id)))];
  } catch {
    return [];
  }
}

export function recordUninstalledPlugin(db: DatabaseSync, id: unknown) {
  const pluginId = normalizePluginId(id);
  if (!pluginId) return;
  const next = readUninstalledPlugins(db);
  if (!next.includes(pluginId)) next.push(pluginId);
  db.prepare('INSERT OR REPLACE INTO config(id,value) VALUES(?,?)').run(
    UNINSTALLED_PLUGINS_KEY,
    JSON.stringify(next),
  );
}

export async function migrateLegacyOfficialPlugins({
  home, db, pluginHost, serialize = (install) => install(),
}: MigrationOptions) {
  const uninstalled = new Set(readUninstalledPlugins(db));
  const candidates = new Set<string>();
  const add = (id: unknown) => {
    if (typeof id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(id) && !id.startsWith('core-') && !uninstalled.has(id))
      candidates.add(id);
  };
  const rows = db.prepare("SELECT id,value FROM config WHERE id GLOB 'ext-accounts/*' OR id GLOB 'plugin/*/ext-accounts/*'");
  for (const row of rows.iterate()) {
    const match = /^(?:plugin\/([^/]+)\/)?ext-accounts\/([^/]+)$/.exec(String(row.id));
    if (!match || (match[1] && match[1] !== match[2])) continue;
    try {
      const accounts = JSON.parse(String(row.value));
      if (Array.isArray(accounts) && accounts.length) add(match[2]);
    } catch { /* 跳过损坏的记录，保留原始内容 */ }
  }
  try {
    const profiles = JSON.parse(fs.readFileSync(path.join(home, 'web-profiles.json'), 'utf8'));
    if (Array.isArray(profiles)) for (const profile of profiles) add(profile?.product);
  } catch { /* 没有可读的网页账号时仍迁移 SQLite 账号 */ }

  const readInstalled = () => JSON.parse(String(db.prepare("SELECT value FROM config WHERE id='plugins'").get()?.value || '{}'));
  const missing = (id: string, installed: Record<string, unknown>) => {
    if (Object.hasOwn(installed, id) || pluginHost.has(id)) return false;
    if (fs.existsSync(path.join(pluginsRoot, id, 'prism-plugin.json'))) return false;
    const dir = path.join(home, 'installed-plugins', id);
    // 空目录（测试/占位）不触发网络迁移；已有旧版清单但未登记在 config.plugins 的残留目录（如旧热覆盖）仍走官方签名迁移转正。
    return !fs.existsSync(dir) || fs.existsSync(path.join(dir, 'prism-plugin.json'));
  };
  if (!candidates.size) return;
  const installed = readInstalled();
  const pending = [...candidates].filter((id) => missing(id, installed));
  if (!pending.length) return;

  // 自动执行仅信任签名目录，不使用手动浏览市场时的未签名回退来源。
  const entries = await fetchOfficialRegistry();
  if (!entries.length) return;
  const { installCode } = createCodeInstaller({
    home, pluginHost, products,
    // 常规升级会清理账号模型缓存。迁移只写插件状态。
    saveCodeVersion: (_, state) => {
      db.prepare("INSERT OR REPLACE INTO config(id,value) VALUES('plugins',?)").run(JSON.stringify(state));
    },
  });
  for (const id of pending) {
    const entry = entries.find((x) => x.id === id && x.tier === 'official' && x.verifiedSignature === true);
    if (!entry || entry.security?.level === 'block') continue;
    try {
      let spec = entry.spec;
      if (entry.kind === 'git' && entry.commit) {
        if (!/^[a-f0-9]{40}$/.test(entry.commit)) continue;
        const repo = gitPattern.exec(spec);
        if (repo) spec = 'https://github.com/' + repo[1] + '#' + entry.commit;
      }
      const { bundleFiles, ...item } = await preview({ kind: entry.kind, spec });
      if (item.id !== id || item.packageName !== '@prismgate/plugin-' + id || !item.codePlugin ||
          item.hostCompatible === false || item.securityReport?.level === 'block' ||
          (entry.commit && entry.commit !== item.commit) || (entry.version && entry.version !== item.version)) continue;
      await serialize(async () => {
        const latest = readInstalled();
        if (!missing(id, latest)) return;
        await installCode({ ...item, verifiedInMarket: true }, bundleFiles, latest);
      });
    } catch {
      console.warn('旧版官方插件迁移失败，将在下次启动时重试', id);
    }
  }
}

export async function discover(kind: string) {
  if (kind === 'official') {
    if (!process.env.PRISMGATE_MARKET_URL) {
      const entries = await fetchOfficialRegistry();
      if (entries.length) return entries;
    }
    try {
      const live = await discoverOfficialFromGitHub();
      if (live.length > 0) return live;
    } catch {
      // GitHub API 不可达或限流时自动回退静态官方清单
    }
    try {
      const fallback = (await fetchStaticMarketEntries()).filter((x) => x.tier === 'official');
      if (fallback.length > 0) return fallback;
    } catch {
      // 远端静态市场不可达时回退本地随包静态清单
    }
    return readLocalOfficialMarketEntries();
  }
  if (kind === 'topic') {
    if (!process.env.PRISMGATE_MARKET_URL) {
      const reg = await fetchSignedRegistry();
      if (reg && reg.community.length > 0) {
        const normalized = reg.community
          .map((x) => normalizeSignedCommunityEntry(x))
          .filter((item): item is NonNullable<typeof item> => item !== null);
        if (normalized.length > 0) return normalized;
      }
    }
    const d = await json(
      'https://api.github.com/search/repositories?q=topic:prismgate-plugin+archived:false&per_page=30',
      { noCache: true },
    );
    const rawItems = Array.isArray(d?.items) ? d.items : [];
    const entries = await Promise.all(
      rawItems.map(async (x: any) => {
        const topics = Array.isArray(x.topics) ? x.topics.map((t: unknown) => String(t).toLowerCase()) : [];
        if (topics.includes('prismgate-official-plugin')) return null;
        const fullName = typeof x.full_name === 'string' ? x.full_name.trim() : '';
        const officialRepoMatch = OFFICIAL_REPO_RE.exec(fullName);
        if (officialRepoMatch && ids.includes(officialRepoMatch[1].toLowerCase())) return null;
        const avatar =
          typeof x.owner?.avatar_url === 'string' &&
          x.owner.avatar_url.startsWith('https://avatars.githubusercontent.com/')
            ? x.owner.avatar_url
            : undefined;
        let icon: string | undefined;
        let manifestMeta: any = null;
        const branch =
          typeof x.default_branch === 'string' && x.default_branch.trim() ? x.default_branch.trim() : 'main';
        if (SAFE_REPO_FULLNAME_RE.test(fullName)) {
          const rawBase = `https://raw.githubusercontent.com/${fullName}/${encodeURIComponent(branch)}/`;
          const [rawIcon, rawManifest] = await Promise.all([
            get(rawBase + 'icon.svg', 16384, { noCache: true }).catch(() => null),
            get(rawBase + 'prism-plugin.json', 65536, { noCache: true }).catch(() => null),
          ]);
          if (rawIcon) icon = safeSvgDataUrl(rawIcon.toString('utf8'));
          if (rawManifest) {
            try {
              const parsed = JSON.parse(rawManifest.toString('utf8'));
              if (parsed && typeof parsed === 'object') manifestMeta = parsed;
            } catch {}
          }
        }
        const manifestId =
          typeof manifestMeta?.id === 'string' && /^[a-z][a-z0-9-]{1,62}$/.test(manifestMeta.id.trim())
            ? manifestMeta.id.trim()
            : undefined;
        if (manifestId && ids.includes(manifestId)) return null;
        const manifestName =
          typeof manifestMeta?.name === 'string' && manifestMeta.name.trim()
            ? manifestMeta.name.trim().slice(0, 48)
            : undefined;
        const manifestVersion =
          typeof manifestMeta?.version === 'string' && /^\d+\.\d+\.\d+$/.test(manifestMeta.version.trim())
            ? manifestMeta.version.trim()
            : undefined;
        const manifestCaps = Array.isArray(manifestMeta?.capabilities)
          ? manifestMeta.capabilities.filter((c: unknown) => typeof c === 'string' && allowedCapabilities.includes(c))
          : undefined;
        const manifestSummary =
          typeof manifestMeta?.summary === 'string' && manifestMeta.summary.trim()
            ? manifestMeta.summary.trim().slice(0, 240)
            : undefined;
        const manifestPluginKind = normalizeCatalogPluginKind(manifestMeta);
        return {
          kind: 'git',
          spec: 'https://github.com/' + fullName,
          ...(manifestId ? { id: manifestId } : {}),
          ...(manifestPluginKind ? { pluginKind: manifestPluginKind } : {}),
          name: manifestName || x.name,
          fullName,
          ...(manifestVersion ? { version: manifestVersion } : {}),
          ...(manifestCaps?.length ? { capabilities: manifestCaps } : {}),
          summary: manifestSummary || (typeof x.description === 'string' ? x.description.slice(0, 240) : ''),
          author: x.owner?.login || '',
          ...(icon ? { icon } : {}),
          ...(avatar ? { avatarUrl: avatar } : {}),
          stars: Number(x.stargazers_count || 0),
          updatedAt: x.pushed_at || x.updated_at || '',
          tier: 'unverified',
        };
      }),
    );
    return entries.filter((item): item is NonNullable<typeof item> => item !== null);
  }
  check(kind === 'community');
  try {
    return await fetchStaticMarketEntries();
  } catch {
    return discover('official');
  }
}
async function bundled(input: any, load: (name: string) => Promise<string | undefined>) {
  const parsed = parsePluginPackage(input);
  if (!parsed.codePlugin) {
    const files: Record<string, string> = { 'package.json': input.package, 'prism-plugin.json': input.manifest };
    for (const [name, value] of Object.entries({
      'README.md': input.readme, 'CHANGELOG.md': input.changelog,
      'icon.svg': input.icon, 'panel-icon.svg': input.panelNavIcon,
    })) {
      if (typeof value === 'string') files[name] = value;
    }
    for (const name of staticFiles(JSON.parse(input.package))) {
      if (Object.hasOwn(files, name)) continue;
      // 旧版 folder RPC 只传两份清单和可选文档，无法再向原目录取文件。
      if (input.kind === 'folder' && input.bundleFiles === undefined) continue;
      const data = await load(name);
      check(typeof data === 'string', '缺少声明式插件文件 ' + name);
      files[name] = data;
    }
    for (const [name, data] of Object.entries(files)) {
      if (/\.svg$/i.test(name)) check(safeSvgDataUrl(data), '声明式插件 SVG 文件无效或不安全 ' + name);
    }
    const fileList = Object.keys(files).sort();
    check(new Set(fileList.map(name => name.toLowerCase())).size === fileList.length, '声明式插件文件名重复');
    return { ...parsed, codePlugin: false, fileList, bundleFiles: files, bundleSha256: bundleDigest(fileList, files) };
  }
  return { ...parsed, ...await readBundle(JSON.parse(input.package), JSON.parse(input.manifest), input, load) };
}

const OFFICIAL_PACKAGE_SOURCE_ERROR = '非受信任来源不得使用 @prismgate/ 官方包名';

function officialPackageNameFor(id: unknown): string {
  return OFFICIAL_PLUGIN_PREFIX + String(id || '');
}

/**
 * npm / 本地目录 / .tgz 不得仅凭包名静默获得官方身份。
 * 本地目录对随包内置 ID 的精确 `@prismgate/plugin-<id>` 热覆盖仍放行，以兼容现有官方测试夹具。
 */
function assertTrustedOfficialSource(parsed: any, kind: string) {
  const pkg = typeof parsed?.packageName === 'string' ? parsed.packageName : '';
  const id = typeof parsed?.id === 'string' ? parsed.id : '';
  const expected = officialPackageNameFor(id);
  const builtin = ids.includes(id);
  const claimsOfficialScope = pkg.startsWith('@prismgate/');
  const claimsOfficialIdentity = Boolean(
    parsed?.officialOverride || parsed?.tier === 'official' || (claimsOfficialScope && pkg === expected),
  );

  if (claimsOfficialScope && pkg !== expected) {
    throw Error(builtin ? '内置产品不可覆盖' : OFFICIAL_PACKAGE_SOURCE_ERROR);
  }
  if (kind === 'git') return parsed;
  if (
    process.env.PRISMGATE_ALLOW_LOCAL_OFFICIAL_OVERRIDE === '1' &&
    kind === 'folder' &&
    builtin &&
    parsed?.officialOverride === true &&
    pkg === expected
  ) {
    return parsed;
  }
  if (claimsOfficialIdentity || builtin) {
    throw Error(builtin ? '内置产品不可覆盖' : OFFICIAL_PACKAGE_SOURCE_ERROR);
  }
  return parsed;
}

function extractTgzFiles(raw: Buffer): Map<string, string> {
  const chunksByFile = new Map<string, Buffer[]>();
  const tar = list({
    sync: true,
    strict: true,
    onReadEntry(entry) {
      const lower = entry.path.toLowerCase();
      const normalized =
        entry.path === 'package/package.json' || entry.path === 'package/prism-plugin.json'
          ? entry.path
          : lower === 'package/readme.md'
            ? 'package/README.md'
            : lower === 'package/changelog.md'
              ? 'package/CHANGELOG.md'
              : lower === 'package/icon.svg'
                ? 'package/icon.svg'
                : lower === 'package/panel-icon.svg'
                  ? 'package/panel-icon.svg'
                  : entry.path.startsWith('package/') && safeFile(entry.path.slice(8))
                    ? entry.path
                    : '';
      if (!normalized) return;
      check(entry.type === 'File' && entry.size <= 262144 && !chunksByFile.has(normalized));
      const chunks: Buffer[] = [];
      chunksByFile.set(normalized, chunks);
      entry.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    },
  });
  tar.end(gunzipSync(raw, { maxOutputLength: 8388608 }));
  const files = new Map<string, string>();
  for (const [name, chunks] of chunksByFile) {
    files.set(name, Buffer.concat(chunks).toString('utf8'));
  }
  return files;
}

async function previewCore(a: any) {
  const { kind, spec = '' } = a;
  check(typeof spec === 'string' && spec.length <= 300 && !spec.includes('..'));
  if (kind === 'folder') {
    const parsed = assertTrustedOfficialSource(
      await bundled(a, async name => a.bundleFiles?.[name]),
      kind,
    );
    return { ...parsed, kind, source: '本地文件夹' };
  }
  if (kind === 'tgz') {
    check(typeof a.archiveBase64 === 'string' && a.archiveBase64.length > 0, '请选择有效的 .tgz 压缩包');
    const maxBytes = 8 * 1024 * 1024;
    check(a.archiveBase64.length <= Math.ceil((maxBytes * 4) / 3) + 64, '请选择 8 MiB 以内的 .tgz 压缩包');
    const raw = Buffer.from(a.archiveBase64, 'base64');
    check(raw.byteLength > 0, '请选择有效的 .tgz 压缩包');
    check(raw.byteLength <= maxBytes, '请选择 8 MiB 以内的 .tgz 压缩包');
    let files: Map<string, string>;
    try {
      files = extractTgzFiles(raw);
    } catch (err: any) {
      if (err instanceof Error && err.message === '插件包格式错误') throw err;
      throw Error('无法解析 .tgz 压缩包，请确认是有效的 npm 归档');
    }
    const parsed = assertTrustedOfficialSource(
      await bundled(
        {
          package: files.get('package/package.json'),
          manifest: files.get('package/prism-plugin.json'),
          readme: files.get('package/README.md'),
          changelog: files.get('package/CHANGELOG.md'),
          icon: files.get('package/icon.svg'),
          panelNavIcon: files.get('package/panel-icon.svg'),
        },
        async (name) => files.get('package/' + name),
      ),
      'tgz',
    );
    const safeFileName = path
      .basename(String(a.fileName || ''))
      .replace(/[\x00-\x1f\x7f]/g, '')
      .trim()
      .slice(0, 120);
    const integrity = 'sha256-' + createHash('sha256').update(raw).digest('hex');
    return {
      ...parsed,
      kind: 'tgz',
      source: safeFileName || '本地压缩包 (.tgz)',
      integrity,
    };
  }
  if (kind === 'git') {
    const sub = spec.match(gitSubdirPattern);
    const m = sub ? null : spec.match(gitPattern);
    check(sub || m, '需要公开 GitHub 仓库地址');
    const repo = sub ? sub[1] : m![1];
    const subdir = sub ? sub[3] : '';
    const api = 'https://api.github.com/repos/' + repo;
    const rawRef = sub ? sub[2] : m![2];
    const hasExactSha = typeof rawRef === 'string' && /^[a-f0-9]{40}$/.test(rawRef);
    let repoMeta: any = null;
    try {
      repoMeta = await json(api, { noCache: true, allowRedirect: true });
    } catch (err) {
      if (!hasExactSha) throw err;
    }
    const canonicalRepo =
      typeof repoMeta?.full_name === 'string' && SAFE_REPO_FULLNAME_RE.test(repoMeta.full_name.trim())
        ? repoMeta.full_name.trim()
        : repo;
    const ref = rawRef || repoMeta?.default_branch;
    const canonicalApi = 'https://api.github.com/repos/' + canonicalRepo;
    let commit = '';
    if (hasExactSha) {
      commit = rawRef;
      if (repoMeta) {
        const resolved = await json(canonicalApi + '/commits/' + encodeURIComponent(ref), { noCache: true, allowRedirect: true }).catch(() => null);
        if (resolved?.sha) check(resolved.sha === rawRef);
      }
    } else {
      commit = (await json(canonicalApi + '/commits/' + encodeURIComponent(ref), { noCache: true, allowRedirect: true })).sha;
    }
    check(/^[a-f0-9]{40}$/.test(commit) && (!/^[a-f0-9]{40}$/.test(ref) || commit === ref));
    const subPath = subdir ? subdir + '/' : '';
    const base = 'https://raw.githubusercontent.com/' + canonicalRepo + '/' + commit + '/' + subPath;
    const cdnBase = 'https://cdn.jsdelivr.net/gh/' + canonicalRepo + '@' + commit + '/' + subPath;
    const fetchGitFile = async (rel: string, limit = 262144) => {
      try {
        return await get(base + rel, limit, { noCache: true });
      } catch {
        return await get(cdnBase + rel, limit, { noCache: true });
      }
    };
    const [pkgBuf, manifestBuf, readmeBuf, changelogBuf, iconBuf, panelNavIconBuf] = await Promise.all([
      fetchGitFile('package.json', 262144),
      fetchGitFile('prism-plugin.json', 262144),
      fetchGitFile('README.md', 262144).catch(() => null),
      fetchGitFile('CHANGELOG.md', 262144).catch(() => null),
      fetchGitFile('icon.svg', 16384).catch(() => null),
      fetchGitFile('panel-icon.svg', 16384).catch(() => null),
    ]);
    const parsed = await bundled({
        package: pkgBuf.toString(),
        manifest: manifestBuf.toString(),
        readme: readmeBuf?.toString(),
        changelog: changelogBuf?.toString(),
        icon: iconBuf?.toString('utf8'),
        panelNavIcon: panelNavIconBuf?.toString('utf8'),
      }, async name => (await fetchGitFile(name, 262144)).toString());
    if (parsed.officialOverride || parsed.tier === 'official') {
      const normalizedRepo = canonicalRepo.replace(/\.git$/i, '').toLowerCase();
      const isOfficialRepo =
        OFFICIAL_REPO_RE.test(normalizedRepo) ||
        (normalizedRepo === 'prismgate-dev/prismgate' && subdir === `plugins/${parsed.id}`);
      check(isOfficialRepo, parsed.officialOverride ? '内置产品不可覆盖' : '非官方仓库不得使用 @prismgate/ 官方包名');
    }
    return {
      ...parsed,
      kind,
      source: `https://github.com/${canonicalRepo}${subdir ? `/tree/${commit}/${subdir}` : ''}`,
      commit,
    };
  }
  check(kind === 'npm', '不支持的安装来源类型');
  const m = spec.match(pkgPattern);
  check(m, 'npm 包名无效');
  const name = m[1];
  check(!name.toLowerCase().startsWith('@prismgate/'), OFFICIAL_PACKAGE_SOURCE_ERROR);
  const base = 'https://registry.npmjs.org/',
    meta = await json(base + name.replace('/', '%2f') + '/' + (m[2] || 'latest'));
  check(
    meta.name === name &&
      /^\d+\.\d+\.\d+$/.test(meta.version) &&
      (!m[2] || m[2] === 'latest' || m[2] === meta.version),
  );
  const url = base + name + '/-/' + name.split('/').pop() + '-' + meta.version + '.tgz';
  check(meta.dist.tarball === url);
  const raw = await get(url, 2097152);
  check(
    'sha512-' + createHash('sha512').update(raw).digest('base64') === meta.dist.integrity,
    '归档完整性错误',
  );
  const files = extractTgzFiles(raw);
  const parsed = assertTrustedOfficialSource(await bundled({
    package: files.get('package/package.json'),
    manifest: files.get('package/prism-plugin.json'),
    readme: files.get('package/README.md'),
    changelog: files.get('package/CHANGELOG.md'),
    icon: files.get('package/icon.svg'),
    panelNavIcon: files.get('package/panel-icon.svg'),
  }, async name => files.get('package/' + name)), 'npm');
  check(parsed.packageName === name && parsed.version === meta.version);
  return { ...parsed, source: spec, kind, integrity: meta.dist.integrity };
}

function attachPreviewChecks(item: any, currentHostVersion?: string) {
  const securityReport = item?.codePlugin && item?.bundleFiles
    ? sdkValidation.scanPluginSecurity(item.bundleFiles, item)
    : { level: 'pass' as const, findings: [] };
  const hostCompat = sdkValidation.checkHostCompatibility(
    item?.minHostVersion,
    currentHostVersion || getAppVersion(),
  );
  return {
    ...item,
    securityReport,
    ...(item?.minHostVersion ? { minHostVersion: item.minHostVersion } : {}),
    hostCompatible: hostCompat.compatible,
    ...(hostCompat.reason ? { hostCompatReason: hostCompat.reason } : {}),
  };
}

export async function preview(a: any, before?: any, options?: { currentHostVersion?: string }) {
  const item: any = attachPreviewChecks(await previewCore(a), options?.currentHostVersion);
  if (!before || typeof before !== 'object') return item;

  const hasSourceIdentity =
    before.packageName !== undefined ||
    before.kind !== undefined ||
    before.source !== undefined ||
    before.spec !== undefined;
  let repoTransferred: { from: string; to: string } | undefined;
  if (hasSourceIdentity) {
    const sourceCheck = samePluginSource(before, item, {
      allowOfficialOverride: Boolean(item.officialOverride && isOfficialOverridePackage(item.packageName, item.id, ids)),
    });
    if (!sourceCheck.ok) {
      if (sourceCheck.reason === SOURCE_CONFLICT_REPO_ERROR) {
        const verified = await verifyGitHubRepoTransfer(before, item);
        if (verified) {
          repoTransferred = verified;
        }
      }
      if (!repoTransferred) {
        return {
          ...item,
          sourceConflict: sourceCheck.reason,
        };
      }
    }
  }

  const versionChanged = Boolean(before.version && item.version && before.version !== item.version);
  const commitChanged = Boolean(before.commit && item.commit && before.commit !== item.commit);
  if (!versionChanged && !commitChanged) {
    return repoTransferred ? { ...item, repoTransferred } : item;
  }

  const changelogRange =
    typeof item.changelog === 'string' && item.changelog.trim()
      ? extractChangelogRange(item.changelog, before.version, item.version)
      : '';
  const permissionDiff = diffPermissions(before.permissions, item.permissions);
  let compareCommits: Awaited<ReturnType<typeof fetchGitHubCompareSummary>> | undefined;
  if (item.kind === 'git' && !changelogRange && commitChanged) {
    const repoUrl = item.repository || item.source || a.spec || '';
    const commits = await fetchGitHubCompareSummary(repoUrl, before.commit, item.commit);
    if (commits.length) compareCommits = commits;
  }

  return {
    ...item,
    ...(repoTransferred ? { repoTransferred } : {}),
    ...(changelogRange ? { changelogRange } : {}),
    permissionDiff,
    ...(compareCommits ? { compareCommits } : {}),
  };
}
