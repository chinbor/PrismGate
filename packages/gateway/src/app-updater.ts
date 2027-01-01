import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareSemver, extractChangelogRange } from './changelog.js';

declare const __filename: string | undefined;
declare const __PRISMGATE_APP_VERSION__: string | undefined;

export const DEFAULT_RELEASE_API_URL = 'https://api.github.com/repos/prismgate-dev/PrismGate/releases/latest';
export const DEFAULT_RELEASE_LIST_URL = 'https://api.github.com/repos/prismgate-dev/PrismGate/releases?per_page=100';
const DEFAULT_RELEASE_REPO = 'prismgate-dev/PrismGate';
const DEFAULT_RELEASE_PAGE_URL = 'https://github.com/prismgate-dev/PrismGate/releases';
const DEFAULT_CHECK_TIMEOUT_MS = 8000;
const ENRICH_NOTES_TIMEOUT_MS = 6000;
const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 180000;
const APP_PACKAGE_NAMES = new Set(['prismgate', 'prismgate-desktop']);
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const DESKTOP_ASSET_RE =
  /^PrismGate-Desktop-v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-windows-amd64\.zip$/i;
const MAX_COMPARE_COMMITS = 30;
const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);
const ALLOWED_API_HOSTS = new Set(['api.github.com', 'github.com']);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const FULL_CHANGELOG_LINE_RE = /^\*{0,2}\s*Full\s+Changelog\s*\*{0,2}\s*:?\s*(https?:\/\/\S+)?\s*$/i;
const COMPARE_URL_RE = /https?:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/compare\/([^\s)\]>]+?)\.\.\.([^\s)\]>]+)/i;
const API_REPO_RE = /^\/repos\/([\w-]+\/[\w.-]+)\//i;

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'up-to-date'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'applying'
  | 'error';

export type AppUpdateCheckOptions = {
  currentVersion?: string;
  baseDir?: string;
  apiUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  allowLocalHttp?: boolean;
};

export type AppUpdateCheckResult = {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
  sha256SumsUrl: string;
  checksumAvailable: boolean;
  checkedAt: string;
};

export type AppUpdateProgress = {
  state: 'downloading' | 'verifying' | 'ready';
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
};

export type DownloadAppUpdateOptions = {
  version: string;
  assetName: string;
  assetUrl: string;
  assetSize?: number;
  sha256SumsUrl?: string;
  expectedSha256?: string;
  updatesDir: string;
  fetchImpl?: typeof fetch;
  allowLocalHttp?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  onProgress?: (progress: AppUpdateProgress) => void;
};

export type DownloadAppUpdateResult = {
  filePath: string;
  sha256: string;
  bytes: number;
  verified: boolean;
};

export type WindowsApplyScriptOptions = {
  pid: number;
  backendPid?: number;
  zipPath: string;
  installDir: string;
  exePath: string;
  logPath?: string;
};

function normalizeVersion(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^v+(?=\d)/i, '');
}

function isValidAppVersion(raw: string): boolean {
  return SEMVER_RE.test(normalizeVersion(raw));
}

function readPackageVersion(filePath: string, requireAppName: boolean): string {
  try {
    if (!fs.existsSync(filePath)) return '';
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (requireAppName && !APP_PACKAGE_NAMES.has(String(parsed?.name || ''))) return '';
    if (typeof parsed?.version === 'string' && isValidAppVersion(parsed.version)) {
      return normalizeVersion(parsed.version);
    }
  } catch {}
  return '';
}

function currentModuleDirs(): string[] {
  const dirs: string[] = [];
  const add = (dir: string) => {
    if (dir && !dirs.includes(dir)) dirs.push(dir);
  };
  try {
    const url = import.meta.url;
    if (typeof url === 'string' && url.startsWith('file:')) {
      add(path.dirname(fileURLToPath(url)));
    }
  } catch {}
  try {
    // CJS 打包后的 service.cjs 即使通过 node -e require() 启动也能拿到真实文件路径。
    if (typeof __filename === 'string' && __filename) add(path.dirname(__filename));
  } catch {}
  const entry = process.argv[1];
  if (typeof entry === 'string' && entry.trim() && entry !== '-e') {
    add(path.dirname(path.resolve(entry)));
  }
  return dirs;
}

function readBundledAppVersion(): string {
  try {
    // 由 desktop/build.mjs 注入；未打包的源码测试环境中该常量不存在。
    const bundled = typeof __PRISMGATE_APP_VERSION__ === 'string' ? __PRISMGATE_APP_VERSION__ : '';
    return isValidAppVersion(bundled) ? normalizeVersion(bundled) : '';
  } catch {
    return '';
  }
}

function readVersionFromTree(startDir: string, requireAppName: boolean): string {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 10; depth++) {
    const candidates = [
      path.join(dir, 'resources', 'app', 'package.json'),
      path.join(dir, 'desktop', 'package.json'),
      path.join(dir, 'package.json'),
    ];
    for (const candidate of candidates) {
      const ver = readPackageVersion(candidate, requireAppName);
      if (ver) return ver;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return '';
}

export function isPrereleaseVersion(raw: string): boolean {
  return /^\d+\.\d+\.\d+-/.test(normalizeVersion(raw));
}

export function isDesktopWindowsAssetName(name: string): boolean {
  return DESKTOP_ASSET_RE.test(String(name || '').trim());
}

export function getAppVersion(opts?: { currentVersion?: string; baseDir?: string }): string {
  const explicit = normalizeVersion(opts?.currentVersion || '');
  if (explicit) {
    if (!isValidAppVersion(explicit)) {
      throw new Error(`无效的应用版本号: ${opts?.currentVersion}`);
    }
    return explicit;
  }

  const fromEnv = normalizeVersion(process.env.PRISMGATE_APP_VERSION || '');
  if (fromEnv) {
    if (!isValidAppVersion(fromEnv)) {
      throw new Error(`无效的 PRISMGATE_APP_VERSION: ${process.env.PRISMGATE_APP_VERSION}`);
    }
    return fromEnv;
  }

  if (opts?.baseDir) {
    const fromBase = readVersionFromTree(opts.baseDir, false);
    if (fromBase) return fromBase;
    throw new Error('无法确定 PrismGate 应用版本');
  }

  const bundled = readBundledAppVersion();
  if (bundled) return bundled;

  for (const moduleDir of currentModuleDirs()) {
    const fromModule = readVersionFromTree(moduleDir, true);
    if (fromModule) return fromModule;
  }

  throw new Error('无法确定 PrismGate 应用版本');
}

function isLocalLoopbackHttp(parsed: URL): boolean {
  return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
}

export function isAllowedDownloadUrl(rawUrl: string, allowLocalHttp = process.env.NODE_ENV === 'test'): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') {
    return ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase());
  }
  if (allowLocalHttp && isLocalLoopbackHttp(parsed)) {
    return true;
  }
  return false;
}

function isAllowedApiUrl(rawUrl: string, allowLocalHttp: boolean): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:') {
    return ALLOWED_API_HOSTS.has(parsed.hostname.toLowerCase());
  }
  if (allowLocalHttp && isLocalLoopbackHttp(parsed)) {
    return true;
  }
  return false;
}

function sanitizeReleaseUrl(rawUrl: unknown, allowLocalHttp: boolean): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return DEFAULT_RELEASE_PAGE_URL;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.username || parsed.password) return DEFAULT_RELEASE_PAGE_URL;
    if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'github.com') {
      return parsed.toString();
    }
    if (allowLocalHttp && isLocalLoopbackHttp(parsed)) {
      return parsed.toString();
    }
  } catch {}
  return DEFAULT_RELEASE_PAGE_URL;
}

function sanitizePathSegment(raw: string, fallback: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    return fallback;
  }
  return cleaned;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanReleaseBody(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*$/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function hasSubstantiveNotes(cleaned: string): boolean {
  const normalized = cleanReleaseBody(cleaned);
  if (!normalized) return false;
  const lines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !FULL_CHANGELOG_LINE_RE.test(line));
  if (!lines.length) return false;
  return lines.some((line) => {
    if (/^[-*+]\s+\S/.test(line)) return true;
    if (/^#{1,6}\s+\S/.test(line)) return true;
    if (/^[-*_=\s]+$/.test(line)) return false;
    return /[\p{L}\p{N}]/u.test(line);
  });
}

function resolveTargetRepo(apiUrl: string): string {
  try {
    const parsed = new URL(apiUrl);
    const match = API_REPO_RE.exec(parsed.pathname);
    if (match?.[1]) return match[1];
  } catch {}
  return DEFAULT_RELEASE_REPO;
}

function extractCompareRef(text: string): { base: string; head: string; fullChangelogLine: string } | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fullChangelogLine = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (FULL_CHANGELOG_LINE_RE.test(trimmed)) {
      fullChangelogLine = trimmed;
      break;
    }
  }
  const match = COMPARE_URL_RE.exec(text);
  if (!match) return null;
  const base = match[3].trim();
  const head = match[4].trim();
  if (!base || !head || base === head) return null;
  return {
    base,
    head,
    fullChangelogLine: fullChangelogLine || `**Full Changelog**: ${match[0]}`,
  };
}

function formatCompareCommitsMarkdown(commits: Array<{ sha: string; message: string }>): string {
  if (!commits.length) return '';
  const groups: Record<'feat' | 'fix' | 'refactor' | 'other', string[]> = {
    feat: [],
    fix: [],
    refactor: [],
    other: [],
  };

  for (const item of commits) {
    const msg = cleanReleaseBody(item.message).replace(/\s+/g, ' ').trim();
    if (!msg) continue;
    const shortSha = item.sha.slice(0, 7);
    const bullet = shortSha ? `- ${msg} (\`${shortSha}\`)` : `- ${msg}`;
    if (/^feat(?:\([^)]*\))?!?:\s*/i.test(msg)) groups.feat.push(bullet);
    else if (/^fix(?:\([^)]*\))?!?:\s*/i.test(msg)) groups.fix.push(bullet);
    else if (/^refactor(?:\([^)]*\))?!?:\s*/i.test(msg)) groups.refactor.push(bullet);
    else groups.other.push(bullet);
  }

  const sections: string[] = [];
  if (groups.feat.length) sections.push(`### 新功能\n${groups.feat.join('\n')}`);
  if (groups.fix.length) sections.push(`### 修复\n${groups.fix.join('\n')}`);
  if (groups.refactor.length) sections.push(`### 重构与优化\n${groups.refactor.join('\n')}`);
  if (groups.other.length) sections.push(`### 其他变更\n${groups.other.join('\n')}`);
  return sections.join('\n\n').trim();
}

async function fetchCompareMarkdown(
  repo: string,
  base: string,
  head: string,
  fetchImpl: typeof fetch,
  deadline: number,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 100) return '';
  const url = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(remaining),
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'PrismGate',
      },
    });
    if (!res.ok) return '';
    const data: any = await res.json();
    if (!Array.isArray(data?.commits) || !data.commits.length) return '';
    const filtered = data.commits
      .map((item: any) => ({
        sha: typeof item?.sha === 'string' ? item.sha.trim().slice(0, 40) : '',
        message:
          typeof item?.commit?.message === 'string'
            ? cleanReleaseBody(item.commit.message.split(/\r?\n/)[0]).trim().slice(0, 200)
            : '',
      }))
      .filter((c: { sha: string; message: string }) => Boolean(c.message) && !/^Merge\s+(pull request|branch)\b/i.test(c.message));
    const truncated = filtered.length > MAX_COMPARE_COMMITS;
    const commits = truncated ? filtered.slice(-MAX_COMPARE_COMMITS) : filtered;
    const md = formatCompareCommitsMarkdown(commits);
    if (!md) return '';
    return truncated
      ? `${md}\n\n> 仅展示最近 ${MAX_COMPARE_COMMITS} 条变更（共 ${filtered.length} 条），完整记录请查看下方 Full Changelog。`
      : md;
  } catch {
    return '';
  }
}

async function fetchChangelogSection(
  repo: string,
  tagName: string,
  latestVersion: string,
  prevVersion: string | undefined,
  fetchImpl: typeof fetch,
  deadline: number,
): Promise<string> {
  const remaining = deadline - Date.now();
  if (remaining <= 100 || !tagName || !latestVersion) return '';
  const url = `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(tagName)}/CHANGELOG.md`;
  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(remaining),
      headers: { 'user-agent': 'PrismGate' },
    });
    if (!res.ok) return '';
    const markdown = await res.text();
    if (!markdown.trim()) return '';
    const versionHeadingRe = new RegExp(`^##\\s+\\[?v?${escapeRegExp(latestVersion)}(?![0-9A-Za-z.-])`, 'im');
    if (!versionHeadingRe.test(markdown)) return '';
    const extracted = cleanReleaseBody(extractChangelogRange(markdown, prevVersion, latestVersion) || '');
    if (!extracted || !versionHeadingRe.test(extracted)) return '';
    return extracted;
  } catch {
    return '';
  }
}

async function enrichReleaseNotes(opts: {
  cleaned: string;
  apiUrl: string;
  tagName: string;
  latestVersion: string;
  currentVersion: string;
  fetchImpl: typeof fetch;
}): Promise<string> {
  const deadline = Date.now() + ENRICH_NOTES_TIMEOUT_MS;
  const repo = resolveTargetRepo(opts.apiUrl);
  const compareRef = extractCompareRef(opts.cleaned);
  const baseTag = compareRef?.base || (opts.currentVersion && opts.currentVersion !== opts.latestVersion ? `v${opts.currentVersion}` : '');
  const headTag = compareRef?.head || opts.tagName;
  const prevVersion = compareRef?.base ? normalizeVersion(compareRef.base) : opts.currentVersion;

  const [changelogRes, compareRes] = await Promise.allSettled([
    fetchChangelogSection(repo, opts.tagName, opts.latestVersion, prevVersion || undefined, opts.fetchImpl, deadline),
    baseTag && headTag && baseTag !== headTag
      ? fetchCompareMarkdown(repo, baseTag, headTag, opts.fetchImpl, deadline)
      : Promise.resolve(''),
  ]);

  const changelogSection = changelogRes.status === 'fulfilled' ? changelogRes.value : '';
  const compareMarkdown = compareRes.status === 'fulfilled' ? compareRes.value : '';

  const parts: string[] = [];
  if (changelogSection) parts.push(changelogSection);
  if (compareMarkdown) parts.push(compareMarkdown);
  if (!parts.length) return opts.cleaned;

  if (compareRef?.fullChangelogLine) {
    parts.push(compareRef.fullChangelogLine);
  }
  return parts.join('\n\n').trim();
}

function emptyUpdateResult(currentVersion: string): AppUpdateCheckResult {
  return {
    currentVersion,
    latestVersion: currentVersion,
    hasUpdate: false,
    releaseName: '',
    releaseUrl: DEFAULT_RELEASE_PAGE_URL,
    releaseNotes: '',
    publishedAt: '',
    assetName: '',
    assetUrl: '',
    assetSize: 0,
    sha256SumsUrl: '',
    checksumAvailable: false,
    checkedAt: new Date().toISOString(),
  };
}

function resolveReleaseCheckUrl(apiUrl: string, currentVersion: string): string {
  if (!isPrereleaseVersion(currentVersion)) return apiUrl;
  if (apiUrl === DEFAULT_RELEASE_API_URL) return DEFAULT_RELEASE_LIST_URL;
  try {
    const parsed = new URL(apiUrl);
    if (/\/releases\/latest\/?$/i.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/releases\/latest\/?$/i, '/releases');
      if (!parsed.searchParams.has('per_page')) parsed.searchParams.set('per_page', '100');
      return parsed.toString();
    }
  } catch {}
  return apiUrl;
}

function isEligibleRelease(release: any, currentVersion: string): boolean {
  if (!release || release.draft === true) return false;
  const version = normalizeVersion(typeof release.tag_name === 'string' ? release.tag_name : '');
  if (!isValidAppVersion(version)) return false;
  if (!isPrereleaseVersion(currentVersion) && (release.prerelease === true || isPrereleaseVersion(version))) {
    return false;
  }
  return compareSemver(version, currentVersion) > 0;
}

function pickBestRelease(releases: any[], currentVersion: string): any | null {
  let best: any = null;
  let bestVersion = '';
  for (const release of releases) {
    if (!isEligibleRelease(release, currentVersion)) continue;
    const version = normalizeVersion(release.tag_name);
    if (!best || compareSemver(version, bestVersion) > 0) {
      best = release;
      bestVersion = version;
    }
  }
  return best;
}

function pickDesktopAsset(assets: any[], latestVersion: string): any | null {
  const expected = new Set([
    `prismgate-desktop-v${latestVersion}-windows-amd64.zip`.toLowerCase(),
    `prismgate-desktop-${latestVersion}-windows-amd64.zip`.toLowerCase(),
  ]);
  return (
    assets.find((item) => {
      if (typeof item?.name !== 'string') return false;
      const name = item.name.trim();
      return isDesktopWindowsAssetName(name) && expected.has(name.toLowerCase());
    }) || null
  );
}

async function materializeReleaseResult(
  release: any,
  currentVersion: string,
  apiUrl: string,
  allowLocalHttp: boolean,
  fetchImpl: typeof fetch,
): Promise<AppUpdateCheckResult> {
  const tagName = typeof release?.tag_name === 'string' ? release.tag_name.trim() : '';
  const latestVersion = normalizeVersion(tagName);
  if (!latestVersion || !isValidAppVersion(latestVersion)) {
    throw new Error('远端 Release 缺少有效的 tag_name 版本号');
  }

  const assets: any[] = Array.isArray(release?.assets) ? release.assets : [];
  const winAsset = pickDesktopAsset(assets, latestVersion);
  const shaAsset = assets.find(
    (item) => typeof item?.name === 'string' && item.name.trim().toLowerCase() === 'sha256sums.txt',
  );

  let assetName = '';
  let assetUrl = '';
  let assetSize = 0;
  if (winAsset) {
    const candidateUrl = String(winAsset.browser_download_url || '').trim();
    if (!isAllowedDownloadUrl(candidateUrl, allowLocalHttp)) {
      throw new Error(`更新包下载地址不在白名单内: ${candidateUrl}`);
    }
    assetName = String(winAsset.name).trim();
    assetUrl = candidateUrl;
    assetSize = Number.isFinite(Number(winAsset.size)) && Number(winAsset.size) > 0 ? Number(winAsset.size) : 0;
  }

  let sha256SumsUrl = '';
  if (shaAsset) {
    const candidateUrl = String(shaAsset.browser_download_url || '').trim();
    if (!isAllowedDownloadUrl(candidateUrl, allowLocalHttp)) {
      throw new Error(`校验文件下载地址不在白名单内: ${candidateUrl}`);
    }
    sha256SumsUrl = candidateUrl;
  }

  const hasUpdate = compareSemver(latestVersion, currentVersion) > 0;
  const cleanedNotes = cleanReleaseBody(typeof release?.body === 'string' ? release.body : '');
  let releaseNotes = cleanedNotes;
  if (!hasSubstantiveNotes(cleanedNotes)) {
    releaseNotes = await enrichReleaseNotes({
      cleaned: cleanedNotes,
      apiUrl,
      tagName,
      latestVersion,
      currentVersion,
      fetchImpl,
    });
  }

  return {
    currentVersion,
    latestVersion,
    hasUpdate,
    releaseName: typeof release?.name === 'string' && release.name.trim() ? release.name.trim() : `v${latestVersion}`,
    releaseUrl: sanitizeReleaseUrl(release?.html_url, allowLocalHttp),
    releaseNotes,
    publishedAt: typeof release?.published_at === 'string' ? release.published_at.trim() : '',
    assetName,
    assetUrl,
    assetSize,
    sha256SumsUrl,
    checksumAvailable: Boolean(sha256SumsUrl),
    checkedAt: new Date().toISOString(),
  };
}

export async function checkForAppUpdate(opts: AppUpdateCheckOptions = {}): Promise<AppUpdateCheckResult> {
  const currentVersion = getAppVersion({ currentVersion: opts.currentVersion, baseDir: opts.baseDir });
  const configuredUrl = (opts.apiUrl || process.env.PRISMGATE_RELEASE_API_URL || DEFAULT_RELEASE_API_URL).trim();
  const apiUrl = resolveReleaseCheckUrl(configuredUrl, currentVersion);
  const allowLocalHttp = opts.allowLocalHttp ?? process.env.NODE_ENV === 'test';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const useReleaseList = isPrereleaseVersion(currentVersion);

  if (!isAllowedApiUrl(apiUrl, allowLocalHttp)) {
    throw new Error(`更新检查地址不在白名单内: ${apiUrl}`);
  }

  const res = await fetchImpl(apiUrl, {
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'PrismGate',
    },
  });

  if (res.status === 404) {
    return emptyUpdateResult(currentVersion);
  }
  if (!res.ok) {
    throw new Error(`检查更新失败（HTTP ${res.status}）`);
  }

  const payload: any = await res.json();
  if (useReleaseList) {
    const releases = Array.isArray(payload) ? payload : [];
    const best = pickBestRelease(releases, currentVersion);
    if (!best) return emptyUpdateResult(currentVersion);
    return materializeReleaseResult(best, currentVersion, apiUrl, allowLocalHttp, fetchImpl);
  }

  if (!payload || payload.draft === true) {
    return emptyUpdateResult(currentVersion);
  }
  const latestVersion = normalizeVersion(typeof payload?.tag_name === 'string' ? payload.tag_name : '');
  if (!latestVersion) {
    throw new Error('远端 Release 缺少有效的 tag_name 版本号');
  }
  if (!isEligibleRelease(payload, currentVersion) && compareSemver(latestVersion, currentVersion) <= 0) {
    return materializeReleaseResult(payload, currentVersion, apiUrl, allowLocalHttp, fetchImpl);
  }
  if (!isEligibleRelease(payload, currentVersion)) {
    return emptyUpdateResult(currentVersion);
  }
  return materializeReleaseResult(payload, currentVersion, apiUrl, allowLocalHttp, fetchImpl);
}

export function parseSha256Sums(text: string, fileName: string): string | null {
  if (typeof text !== 'string' || typeof fileName !== 'string' || !fileName.trim()) return null;
  const target = path.basename(fileName.trim()).toLowerCase();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const candidateName = path.basename(match[2].trim().replace(/^\.\//, '')).toLowerCase();
    if (candidateName === target) {
      return hash;
    }
  }
  return null;
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()));
  });
}

function safeUnlink(filePath: string) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

function createIdleTimeout(idleMs: number): { signal: AbortSignal; bump: () => void; dispose: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bump = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), idleMs);
  };
  bump();
  return {
    signal: controller.signal,
    bump,
    dispose: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

export async function downloadAppUpdate(opts: DownloadAppUpdateOptions): Promise<DownloadAppUpdateResult> {
  const allowLocalHttp = opts.allowLocalHttp ?? process.env.NODE_ENV === 'test';
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const idleTimeoutMs = opts.idleTimeoutMs ?? opts.timeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;

  if (!isDesktopWindowsAssetName(opts.assetName)) {
    throw new Error(`拒绝下载非桌面版更新包: ${opts.assetName}`);
  }
  if (!isAllowedDownloadUrl(opts.assetUrl, allowLocalHttp)) {
    throw new Error(`更新包下载地址不在白名单内: ${opts.assetUrl}`);
  }
  if (!opts.sha256SumsUrl && !opts.expectedSha256) {
    throw new Error('缺少 SHA256SUMS.txt，已禁止自动应用更新');
  }
  if (opts.sha256SumsUrl && !isAllowedDownloadUrl(opts.sha256SumsUrl, allowLocalHttp)) {
    throw new Error(`校验文件下载地址不在白名单内: ${opts.sha256SumsUrl}`);
  }

  let expectedSha256 = typeof opts.expectedSha256 === 'string' ? opts.expectedSha256.trim().toLowerCase() : '';
  if (expectedSha256 && !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error('期望的 SHA-256 校验值格式无效');
  }

  if (!expectedSha256 && opts.sha256SumsUrl) {
    const sumsRes = await fetchImpl(opts.sha256SumsUrl, {
      signal: AbortSignal.timeout(DEFAULT_CHECK_TIMEOUT_MS),
      headers: { 'user-agent': 'PrismGate' },
    });
    if (!sumsRes.ok) {
      throw new Error(`下载 SHA256SUMS.txt 失败（HTTP ${sumsRes.status}）`);
    }
    if (sumsRes.url && !isAllowedDownloadUrl(sumsRes.url, allowLocalHttp)) {
      throw new Error(`校验文件重定向地址不在白名单内: ${sumsRes.url}`);
    }
    const sumsText = await sumsRes.text();
    const parsed = parseSha256Sums(sumsText, opts.assetName);
    if (!parsed) {
      throw new Error(`SHA256SUMS.txt 中未找到 ${opts.assetName} 的校验值`);
    }
    expectedSha256 = parsed;
  }

  if (!expectedSha256) {
    throw new Error('缺少有效的 SHA-256 校验值，已禁止自动应用更新');
  }

  const safeVersion = sanitizePathSegment(normalizeVersion(opts.version), 'latest');
  const safeAssetName = sanitizePathSegment(path.basename(opts.assetName), 'PrismGate-update.zip');
  const targetDir = path.join(path.resolve(opts.updatesDir), safeVersion);
  fs.mkdirSync(targetDir, { recursive: true });
  const filePath = path.join(targetDir, safeAssetName);
  const partPath = `${filePath}.part`;
  safeUnlink(partPath);

  const idle = createIdleTimeout(idleTimeoutMs);
  let res: Response;
  try {
    res = await fetchImpl(opts.assetUrl, {
      signal: idle.signal,
      headers: { 'user-agent': 'PrismGate' },
    });
  } catch (err) {
    idle.dispose();
    if ((err as Error)?.name === 'AbortError') {
      throw new Error('下载更新包超时（空闲超时）');
    }
    throw err;
  }
  if (!res.ok) {
    idle.dispose();
    throw new Error(`下载更新包失败（HTTP ${res.status}）`);
  }
  if (res.url && !isAllowedDownloadUrl(res.url, allowLocalHttp)) {
    idle.dispose();
    throw new Error(`更新包重定向地址不在白名单内: ${res.url}`);
  }
  if (!res.body) {
    idle.dispose();
    throw new Error('更新包响应体为空');
  }

  const headerLen = Number(res.headers.get('content-length') || 0);
  const totalBytes =
    Number.isFinite(headerLen) && headerLen > 0
      ? headerLen
      : Number.isFinite(Number(opts.assetSize)) && Number(opts.assetSize) > 0
        ? Number(opts.assetSize)
        : 0;

  let downloadedBytes = 0;
  const hash = crypto.createHash('sha256');
  const writer = fs.createWriteStream(partPath);
  const reader = res.body.getReader();

  try {
    opts.onProgress?.({ state: 'downloading', percent: 0, downloadedBytes: 0, totalBytes });
    while (true) {
      idle.bump();
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      idle.bump();
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      hash.update(chunk);
      if (!writer.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          writer.once('drain', resolve);
          writer.once('error', reject);
        });
      }
      downloadedBytes += chunk.byteLength;
      const percent = totalBytes > 0 ? Math.min(99, Math.floor((downloadedBytes / totalBytes) * 100)) : 0;
      opts.onProgress?.({ state: 'downloading', percent, downloadedBytes, totalBytes });
    }
    await new Promise<void>((resolve, reject) => {
      writer.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    writer.destroy();
    safeUnlink(partPath);
    idle.dispose();
    if ((err as Error)?.name === 'AbortError') {
      throw new Error('下载更新包超时（空闲超时）');
    }
    throw err;
  }
  idle.dispose();

  const finalTotal = totalBytes || downloadedBytes;
  opts.onProgress?.({ state: 'verifying', percent: 100, downloadedBytes, totalBytes: finalTotal });

  const actualSha256 = hash.digest('hex').toLowerCase();
  if (actualSha256 !== expectedSha256) {
    safeUnlink(partPath);
    safeUnlink(filePath);
    throw new Error(`安装包 SHA-256 校验失败（期望 ${expectedSha256}，实际 ${actualSha256}）`);
  }

  safeUnlink(filePath);
  fs.renameSync(partPath, filePath);

  opts.onProgress?.({ state: 'ready', percent: 100, downloadedBytes, totalBytes: finalTotal });
  return {
    filePath,
    sha256: actualSha256,
    bytes: downloadedBytes,
    verified: true,
  };
}

function escapePsSingleQuoted(value: string): string {
  return String(value).replace(/'/g, "''");
}

export function buildWindowsApplyScript(opts: WindowsApplyScriptOptions): string {
  const pid = Number(opts.pid);
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error('无效的目标进程 PID');
  }
  const backendPid = Number(opts.backendPid || 0);
  if (opts.backendPid !== undefined && (!Number.isInteger(backendPid) || backendPid < 0)) {
    throw new Error('无效的后台进程 PID');
  }
  const zipPath = String(opts.zipPath || '').trim();
  const installDir = String(opts.installDir || '').trim();
  const exePath = String(opts.exePath || '').trim();
  if (!zipPath || !installDir || !exePath) {
    throw new Error('更新脚本缺少必要路径参数');
  }
  const logPath = String(opts.logPath || path.join(installDir, 'apply-update.log')).trim();

  const psZip = escapePsSingleQuoted(zipPath);
  const psInstall = escapePsSingleQuoted(installDir);
  const psExe = escapePsSingleQuoted(exePath);
  const psLog = escapePsSingleQuoted(logPath);

  return [
    "$ErrorActionPreference = 'Stop'",
    `$TargetPid = ${pid}`,
    `$BackendPid = ${backendPid > 0 ? backendPid : 0}`,
    `$ZipPath = '${psZip}'`,
    `$InstallDir = '${psInstall}'`,
    `$ExePath = '${psExe}'`,
    `$LogPath = '${psLog}'`,
    "$ResultPath = Join-Path (Split-Path -Parent $LogPath) 'apply-update-result.json'",
    "$Stamp = Get-Date -Format 'yyyyMMddHHmmss'",
    "$WorkRoot = Join-Path $InstallDir ('.prismgate-update-' + $Stamp + '-' + $PID)",
    "$StagingDir = Join-Path $WorkRoot 'staging'",
    "$BackupDir = Join-Path $WorkRoot 'backup'",
    "$ProtectedNames = @('data', 'userData', 'web-profiles', 'installed-plugins', 'gate.sqlite', 'tasks.db')",
    "$RequiredFiles = @('PrismGate.exe', 'runtime\\node.exe', 'desktop\\dist\\main.cjs', 'desktop\\dist\\service.cjs', 'resources\\app\\package.json')",
    "$RuntimeNode = Join-Path $InstallDir 'runtime\\node.exe'",
    '$RestoreFailed = $false',
    '$Launched = $false',
    '',
    'function Write-UpdateLog([string]$Message) {',
    "  $line = (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + ' ' + $Message",
    '  try {',
    '    $dir = Split-Path -Parent $LogPath',
    '    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    '    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8',
    '  } catch {}',
    '}',
    '',
    'function Write-UpdateResult([bool]$Ok, [string]$Message) {',
    '  try {',
    '    $dir = Split-Path -Parent $ResultPath',
    '    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }',
    "    $payload = @{ ok = $Ok; message = $Message; logPath = $LogPath; finishedAt = (Get-Date).ToString('o') } | ConvertTo-Json -Compress",
    '    [System.IO.File]::WriteAllText($ResultPath, $payload, [System.Text.UTF8Encoding]::new($false))',
    '  } catch {}',
    '}',
    '',
    'function Clear-WorkRootIfSafe {',
    '  if ($RestoreFailed) { return }',
    '  if ($WorkRoot -and (Test-Path -LiteralPath $WorkRoot)) {',
    '    Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction SilentlyContinue',
    '  }',
    '}',
    '',
    'function Test-PidAlive([int]$ProcessId) {',
    '  if ($ProcessId -le 0) { return $false }',
    '  return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)',
    '}',
    '',
    'function Wait-PidExit([int]$ProcessId, [int]$Seconds, [string]$Label) {',
    '  if ($ProcessId -le 0) { return }',
    '  $Deadline = (Get-Date).AddSeconds($Seconds)',
    '  while (Test-PidAlive $ProcessId) {',
    "    if ((Get-Date) -gt $Deadline) { throw ('等待' + $Label + '退出超时 (PID=' + $ProcessId + ')') }",
    '    Start-Sleep -Milliseconds 400',
    '  }',
    '}',
    '',
    'function Wait-RuntimeNodeExit([int]$Seconds) {',
    '  $Deadline = (Get-Date).AddSeconds($Seconds)',
    '  while ($true) {',
    '    $holders = @(Get-Process -ErrorAction SilentlyContinue | Where-Object {',
    '      try { $_.Path -and ([System.IO.Path]::GetFullPath($_.Path) -eq [System.IO.Path]::GetFullPath($RuntimeNode)) } catch { $false }',
    '    })',
    '    if ($holders.Count -eq 0) { return }',
    "    if ((Get-Date) -gt $Deadline) { throw '等待后台 runtime\\node.exe 退出超时' }",
    '    Start-Sleep -Milliseconds 400',
    '  }',
    '}',
    '',
    'function Start-InstalledApp {',
    '  if ($script:Launched) { return }',
    "  if ($env:PRISMGATE_UPDATE_SKIP_LAUNCH -eq '1') { $script:Launched = $true; return }",
    '  if (Test-Path -LiteralPath $ExePath) {',
    '    Start-Process -FilePath $ExePath -WorkingDirectory $InstallDir',
    '    $script:Launched = $true',
    '  }',
    '}',
    '',
    'function Restore-Backups($Names) {',
    '  $script:RestoreFailed = $false',
    '  foreach ($Name in $Names) {',
    '    $DestPath = Join-Path $InstallDir $Name',
    '    $BackupPath = Join-Path $BackupDir $Name',
    '    try {',
    '      if (Test-Path -LiteralPath $DestPath) {',
    '        Remove-Item -LiteralPath $DestPath -Recurse -Force',
    '      }',
    '      if (Test-Path -LiteralPath $BackupPath) {',
    '        if (Test-Path -LiteralPath $DestPath) { throw "恢复前目标仍存在: $DestPath" }',
    '        Move-Item -LiteralPath $BackupPath -Destination $DestPath',
    '      }',
    '    } catch {',
    '      $script:RestoreFailed = $true',
    '      Write-UpdateLog ("恢复失败: " + $Name + " · " + $_.Exception.Message)',
    '    }',
    '  }',
    '}',
    '',
    'Write-UpdateLog "开始应用更新"',
    'try {',
    "  Wait-PidExit $TargetPid 60 '旧版桌面进程'",
    "  Wait-PidExit $BackendPid 60 '后台服务'",
    '  Wait-RuntimeNodeExit 60',
    '  Start-Sleep -Milliseconds 500',
    '',
    '  if (-not (Test-Path -LiteralPath $ZipPath)) { throw "未找到更新包: $ZipPath" }',
    '  if (-not (Test-Path -LiteralPath $InstallDir)) { throw "未找到安装目录: $InstallDir" }',
    '',
    '  New-Item -ItemType Directory -Path $StagingDir -Force | Out-Null',
    '  New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null',
    // 不用 Expand-Archive：从 PowerShell 7 启动时会继承其模块目录，5.1 加载到不兼容的压缩模块后必然失败。
    '  Add-Type -AssemblyName System.IO.Compression.FileSystem',
    '  [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $StagingDir)',
    '  $Items = @(Get-ChildItem -LiteralPath $StagingDir -Force | Where-Object { $ProtectedNames -notcontains $_.Name })',
    '  $BackedUp = New-Object System.Collections.Generic.List[string]',
    '  $Placed = New-Object System.Collections.Generic.List[string]',
    '',
    '  try {',
    '    foreach ($Item in $Items) {',
    '      $DestPath = Join-Path $InstallDir $Item.Name',
    '      if (Test-Path -LiteralPath $DestPath) {',
    '        $BackupPath = Join-Path $BackupDir $Item.Name',
    '        if (Test-Path -LiteralPath $BackupPath) { throw "备份目标已存在: $BackupPath" }',
    '        Move-Item -LiteralPath $DestPath -Destination $BackupPath',
    '        $BackedUp.Add($Item.Name) | Out-Null',
    '      }',
    '    }',
    '',
    '    foreach ($Item in $Items) {',
    '      $DestPath = Join-Path $InstallDir $Item.Name',
    '      if (Test-Path -LiteralPath $DestPath) { throw "替换前目标仍存在: $DestPath" }',
    '      Move-Item -LiteralPath $Item.FullName -Destination $DestPath',
    '      $Placed.Add($Item.Name) | Out-Null',
    '    }',
    '',
    '    foreach ($Rel in $RequiredFiles) {',
    '      $CheckPath = Join-Path $InstallDir $Rel',
    '      if (-not (Test-Path -LiteralPath $CheckPath)) { throw "替换后缺少关键文件: $Rel" }',
    '    }',
    "    $NestedRuntime = Join-Path $InstallDir 'runtime\\runtime'",
    '    if (Test-Path -LiteralPath $NestedRuntime) { throw "检测到错误的嵌套目录 runtime\\runtime" }',
    '  } catch {',
    '    $failMessage = $_.Exception.Message',
    '    Write-UpdateLog ("替换失败: " + $failMessage)',
    '    foreach ($Name in $Placed) {',
    '      $DestPath = Join-Path $InstallDir $Name',
    '      if ((Test-Path -LiteralPath $DestPath) -and -not ($BackedUp -contains $Name)) {',
    '        Remove-Item -LiteralPath $DestPath -Recurse -Force -ErrorAction SilentlyContinue',
    '      }',
    '    }',
    '    Restore-Backups $BackedUp',
    '    if ($RestoreFailed) {',
    '      Write-UpdateLog "恢复未完成，备份保留在 $BackupDir"',
    '    } else {',
    '      Remove-Item -LiteralPath $WorkRoot -Recurse -Force -ErrorAction SilentlyContinue',
    '    }',
    '    Write-UpdateResult $false $failMessage',
    '    Start-InstalledApp',
    '    exit 1',
    '  }',
    '',
    '  Clear-WorkRootIfSafe',
    '  Write-UpdateLog "更新完成"',
    '  Write-UpdateResult $true "更新完成"',
    '  Start-InstalledApp',
    '} catch {',
    '  Write-UpdateLog ("更新失败: " + $_.Exception.Message)',
    '  Write-UpdateResult $false $_.Exception.Message',
    '  Clear-WorkRootIfSafe',
    '  try { Start-InstalledApp } catch { Write-UpdateLog ("重新拉起旧版失败: " + $_.Exception.Message) }',
    '  exit 1',
    '}',
    '',
  ].join('\r\n');
}

export function listMcpClientsUsingRuntimeNode(installDir: string): Array<{ pid: number; command: string }> {
  if (process.platform !== 'win32') return [];
  const nodePath = path.resolve(installDir, 'runtime', 'node.exe');
  if (!fs.existsSync(nodePath)) return [];
  const psNode = nodePath.replace(/'/g, "''");
  const script = [
    `$target = [System.IO.Path]::GetFullPath('${psNode}')`,
    'Get-CimInstance Win32_Process | ForEach-Object {',
    '  if (-not $_.ExecutablePath -or -not $_.CommandLine) { return }',
    '  try { $exe = [System.IO.Path]::GetFullPath($_.ExecutablePath) } catch { return }',
    '  if ($exe -ne $target) { return }',
    '  if ($_.CommandLine -notmatch "mcp\\.mjs") { return }',
    '  Write-Output ("{0}`t{1}" -f $_.ProcessId, $_.CommandLine)',
    '}',
  ].join('; ');
  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf('\t');
        const pid = Number(tab >= 0 ? line.slice(0, tab) : line);
        const command = tab >= 0 ? line.slice(tab + 1) : '';
        return { pid, command };
      })
      .filter((item) => Number.isInteger(item.pid) && item.pid > 0);
  } catch {
    return [];
  }
}
