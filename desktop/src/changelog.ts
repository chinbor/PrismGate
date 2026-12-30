import type { PluginPermissions } from './code-bundle.js';

export type PermissionDiff = {
  expanded: boolean;
  addedNetwork: string[];
  addedCli: string[];
  browserExpanded: boolean;
  filesystemExpanded?: { from: string; to: string };
};

export type GitHubCompareCommit = {
  sha: string;
  message: string;
  author: string;
  date: string;
};

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;
const HEADING_RE = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?(?:[\s\-–—:(].*)?$/i;
const GITHUB_REPO_RE = /^(?:https?:\/\/github\.com\/)?([\w-]+\/[\w.-]+?)(?:\.git)?(?:#[\w./-]+)?(?:\/.*)?$/i;
const SHA_RE = /^[a-f0-9]{7,40}$/i;
const MAX_CHANGELOG_BYTES = 16 * 1024;
const COMPARE_TIMEOUT_MS = 8000;
const MAX_COMPARE_COMMITS = 20;

const FILESYSTEM_RANK: Record<string, number> = {
  none: 0,
  'plugin-data': 1,
  host: 2,
};

function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const diff = Number(a) - Number(b);
    return diff === 0 ? 0 : diff > 0 ? 1 : -1;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    const sa = String(a ?? '').trim();
    const sb = String(b ?? '').trim();
    if (sa === sb) return 0;
    return sa > sb ? 1 : -1;
  }
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1;
  }
  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const cmp = compareIdentifiers(pa.prerelease[i], pb.prerelease[i]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

function truncateUtf8(text: string, maxBytes = MAX_CHANGELOG_BYTES): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low).trimEnd();
}

export function extractChangelogRange(markdown: string, fromVersion?: string, toVersion?: string): string {
  if (typeof markdown !== 'string' || !markdown.trim()) return '';
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const sections: Array<{ version: string; content: string }> = [];
  let currentVersion: string | null = null;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentVersion !== null) {
      const content = currentLines.join('\n').trim();
      if (content) sections.push({ version: currentVersion, content });
    }
    currentVersion = null;
    currentLines = [];
  };

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      flush();
      const match = HEADING_RE.exec(line.trim());
      if (match) {
        currentVersion = match[1];
        currentLines = [line];
      }
      continue;
    }
    if (currentVersion !== null) {
      currentLines.push(line);
    }
  }
  flush();

  if (!sections.length) {
    return truncateUtf8(markdown.trim());
  }

  const hasFrom = typeof fromVersion === 'string' && parseSemver(fromVersion) !== null;
  const hasTo = typeof toVersion === 'string' && parseSemver(toVersion) !== null;

  let selected: Array<{ version: string; content: string }> = [];
  if (hasFrom) {
    selected = sections.filter((sec) => {
      const afterFrom = compareSemver(sec.version, fromVersion!) > 0;
      const beforeOrAtTo = !hasTo || compareSemver(sec.version, toVersion!) <= 0;
      return afterFrom && beforeOrAtTo;
    });
  }

  if (!selected.length) {
    if (hasTo) {
      selected = sections.filter((sec) => compareSemver(sec.version, toVersion!) <= 0).slice(0, 2);
    }
    if (!selected.length) {
      selected = sections.slice(0, 2);
    }
  }

  return truncateUtf8(selected.map((s) => s.content).join('\n\n'));
}

export function diffPermissions(
  beforePerms?: PluginPermissions | null,
  afterPerms?: PluginPermissions | null,
): PermissionDiff {
  const beforeNet = new Set(
    (Array.isArray(beforePerms?.network) ? beforePerms!.network : []).map((h) => String(h).trim().toLowerCase()),
  );
  const addedNetwork: string[] = [];
  const seenNet = new Set<string>();
  for (const raw of Array.isArray(afterPerms?.network) ? afterPerms!.network : []) {
    const host = String(raw).trim().toLowerCase();
    if (host && !beforeNet.has(host) && !seenNet.has(host)) {
      seenNet.add(host);
      addedNetwork.push(host);
    }
  }

  const beforeCli = new Set(
    (Array.isArray(beforePerms?.cli) ? beforePerms!.cli : []).map((c) => String(c).trim()),
  );
  const addedCli: string[] = [];
  const seenCli = new Set<string>();
  for (const raw of Array.isArray(afterPerms?.cli) ? afterPerms!.cli : []) {
    const cmd = String(raw).trim();
    if (cmd && !beforeCli.has(cmd) && !seenCli.has(cmd)) {
      seenCli.add(cmd);
      addedCli.push(cmd);
    }
  }

  const browserExpanded = !Boolean(beforePerms?.browser) && Boolean(afterPerms?.browser);

  const beforeFs =
    beforePerms?.filesystem && beforePerms.filesystem in FILESYSTEM_RANK ? beforePerms.filesystem : 'none';
  const afterFs =
    afterPerms?.filesystem && afterPerms.filesystem in FILESYSTEM_RANK ? afterPerms.filesystem : 'none';
  const filesystemExpanded =
    FILESYSTEM_RANK[afterFs] > FILESYSTEM_RANK[beforeFs] ? { from: beforeFs, to: afterFs } : undefined;

  const expanded =
    addedNetwork.length > 0 || addedCli.length > 0 || browserExpanded || Boolean(filesystemExpanded);

  return {
    expanded,
    addedNetwork,
    addedCli,
    browserExpanded,
    ...(filesystemExpanded ? { filesystemExpanded } : {}),
  };
}

function parseGitHubRepo(repoUrl: string): string | null {
  if (typeof repoUrl !== 'string') return null;
  const trimmed = repoUrl.trim().replace(/^git\+/, '');
  if (!trimmed || trimmed.includes('..')) return null;
  const match = GITHUB_REPO_RE.exec(trimmed);
  if (!match || match[1].endsWith('/.')) return null;
  return match[1];
}

export async function fetchGitHubCompareSummary(
  repoUrl: string,
  baseSha: string,
  headSha: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GitHubCompareCommit[]> {
  const repo = parseGitHubRepo(repoUrl);
  if (!repo || typeof baseSha !== 'string' || typeof headSha !== 'string') return [];
  const base = baseSha.trim();
  const head = headSha.trim();
  if (!SHA_RE.test(base) || !SHA_RE.test(head) || base.toLowerCase() === head.toLowerCase()) return [];

  const url = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`;
  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(COMPARE_TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'PrismGate',
      },
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    if (!Array.isArray(data?.commits)) return [];
    return data.commits
      .slice(0, MAX_COMPARE_COMMITS)
      .map((item: any) => ({
        sha: typeof item?.sha === 'string' ? item.sha.slice(0, 40) : '',
        message: typeof item?.commit?.message === 'string'
          ? item.commit.message.split(/\r?\n/)[0].trim().slice(0, 200)
          : '',
        author: String(item?.commit?.author?.name || item?.author?.login || '').trim().slice(0, 100),
        date: String(item?.commit?.author?.date || item?.commit?.committer?.date || '').trim().slice(0, 64),
      }))
      .filter((c: GitHubCompareCommit) => Boolean(c.sha));
  } catch {
    return [];
  }
}
