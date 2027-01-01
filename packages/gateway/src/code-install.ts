import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bundleDigest, safeFile } from './code-bundle.js';
import { isOfficialOverridePackage } from './plugin-registry.js';
import { getAppVersion } from './app-updater.js';
// @ts-expect-error SDK 校验模块没有独立的 .d.mts 声明
import { checkHostCompatibility, validateMinHostVersion } from '../../plugin-sdk/validation.mjs';
import type { PluginHost } from './plugin-host.js';

const RENAME_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

function renameDirSync(from: string, to: string, maxRetries = 6): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err: any) {
      const code = err?.code;
      if (attempt >= maxRetries || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw err;
      }
      Atomics.wait(RENAME_WAIT_BUF, 0, 0, 25 * (attempt + 1));
    }
  }
}

type CodeInstallDependencies = {
  home: string;
  pluginHost: Pick<PluginHost, 'registerExternal' | 'unregisterExternal' | 'has'> & {
    registerOverride?: PluginHost['registerOverride'];
    loadOne?: (id: string, reload?: boolean) => Promise<unknown>;
  };
  products: readonly { id?: string; service: string; version?: string }[];
  saveCodeVersion: (id: string, installed: Record<string, any>) => void;
  saveOverrideVersion?: (id: string, overrides: Record<string, any>) => void;
};

export const SOURCE_CONFLICT_REPO_ERROR =
  '检测到同名插件来源仓库变更，为防止账号与数据被劫持，请先卸载原插件后再安装';
export const SOURCE_CONFLICT_KIND_ERROR =
  '检测到同名插件安装来源类型变更，为防止账号与数据被劫持，请先卸载原插件后再安装';
export const SOURCE_CONFLICT_PKG_ERROR =
  '检测到同名插件包名变更，为防止账号与数据被劫持，请先卸载原插件后再安装';

export function extractGitHubRepo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^git\+/, '');
  if (!trimmed) return null;
  const sub = trimmed.match(
    /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?\/tree\/[^?#]+/i,
  );
  if (sub) return sub[1].replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
  const base = trimmed.match(
    /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i,
  );
  if (!base) return null;
  return base[1].replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
}

export type PluginVersionSnapshot = {
  snapshotId: string;
  version: string;
  commit?: string;
  bundleSha256: string;
  savedAt: number;
  item: any;
};

const MAX_HISTORY_SNAPSHOTS = 5;
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;
const STAGE_ORPHAN_RE =
  /^\.(?:stage-[A-Za-z0-9._-]+(?:-old|-prev)?|rollback(?:-stage)?-[A-Za-z0-9._-]+(?:-old|-prev)?|restore-[A-Za-z0-9._-]+(?:-prev)?)$/;

function isInsideRoot(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (process.platform === 'win32') {
    const rootNorm = resolvedRoot.toLowerCase();
    const targetNorm = resolvedTarget.toLowerCase();
    const prefixNorm = prefix.toLowerCase();
    return targetNorm === rootNorm || targetNorm.startsWith(prefixNorm);
  }
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(prefix);
}

function isPlainDirectory(dir: string): boolean {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readManifestId(dir: string): string | null {
  try {
    if (!isPlainDirectory(dir)) return null;
    const manifestPath = path.join(dir, 'prism-plugin.json');
    const stat = fs.lstatSync(manifestPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) return null;
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return typeof parsed?.id === 'string' && PLUGIN_ID_RE.test(parsed.id) ? parsed.id : null;
  } catch {
    return null;
  }
}

function snapshotDigestMatches(dir: string, item: any): boolean {
  try {
    if (!Array.isArray(item?.fileList) || typeof item.bundleSha256 !== 'string') return false;
    if (!isPlainDirectory(dir)) return false;
    const realRoot = fs.realpathSync(dir);
    const files: Record<string, string> = {};
    for (const name of item.fileList) {
      if (!safeFile(name)) return false;
      const full = path.join(realRoot, name);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) return false;
      const real = fs.realpathSync(full);
      if (!isInsideRoot(realRoot, real)) return false;
      files[name] = fs.readFileSync(real, 'utf8');
    }
    return bundleDigest(item.fileList, files) === item.bundleSha256;
  } catch {
    return false;
  }
}

function resolveInstalledRoot(baseDir: string): string {
  const resolved = path.resolve(baseDir);
  if (path.basename(resolved) === 'installed-plugins') return resolved;
  return path.join(resolved, 'installed-plugins');
}

function normalizeInstalledRecords(installedRecords: unknown): Record<string, any> {
  if (!installedRecords || typeof installedRecords !== 'object') return {};
  if (Array.isArray(installedRecords)) {
    const out: Record<string, any> = {};
    for (const rec of installedRecords) {
      const id = rec?.current?.id;
      if (typeof id === 'string' && id) out[id] = rec;
    }
    return out;
  }
  return installedRecords as Record<string, any>;
}

function safeRemoveInsideRoot(root: string, target: string) {
  if (!isInsideRoot(root, target)) return;
  try {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) return;
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    console.warn('插件临时快照清理失败');
  }
}

/**
 * 启动时保守对账 installed-plugins 中的 `.stage-*-old` 等临时目录。
 * 主目录健康存在时清理多余临时副本；主目录缺失时保留唯一可恢复副本，绝不跟随符号链接越界。
 */
export function reconcileStagedOrphans(baseDir: string, installedRecords: unknown = {}) {
  const installedRoot = resolveInstalledRoot(baseDir);
  const result = { cleaned: [] as string[], restored: [] as string[], preserved: [] as string[] };
  if (!fs.existsSync(installedRoot) || !isPlainDirectory(installedRoot)) return result;
  const records = normalizeInstalledRecords(installedRecords);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(installedRoot);
  } catch {
    return result;
  }

  const orphans: { name: string; full: string; id: string | null }[] = [];
  for (const name of fs.readdirSync(installedRoot)) {
    if (!STAGE_ORPHAN_RE.test(name)) continue;
    const full = path.join(installedRoot, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    let realFull: string;
    try {
      realFull = fs.realpathSync(full);
      if (!isInsideRoot(realRoot, realFull)) continue;
    } catch {
      continue;
    }
    orphans.push({ name, full: realFull, id: readManifestId(realFull) });
  }

  const byId = new Map<string, typeof orphans>();
  const unidentified: typeof orphans = [];
  for (const orphan of orphans) {
    if (!orphan.id) {
      unidentified.push(orphan);
      continue;
    }
    const list = byId.get(orphan.id) ?? [];
    list.push(orphan);
    byId.set(orphan.id, list);
  }

  const mainHealthy = (id: string) => {
    const dir = path.join(installedRoot, id);
    if (!isPlainDirectory(dir)) return false;
    try {
      if (!isInsideRoot(realRoot, fs.realpathSync(dir))) return false;
    } catch {
      return false;
    }
    return fs.existsSync(path.join(dir, 'prism-plugin.json'));
  };

  for (const orphan of unidentified) {
    result.preserved.push(orphan.name);
  }

  for (const [id, list] of byId.entries()) {
    const record = records[id];
    const item = record?.current;
    if (mainHealthy(id)) {
      for (const orphan of list) {
        safeRemoveInsideRoot(realRoot, orphan.full);
        result.cleaned.push(orphan.name);
      }
      continue;
    }

    const matching = item ? list.filter((orphan) => snapshotDigestMatches(orphan.full, item)) : [];
    const unique = matching.length === 1 ? matching[0] : list.length === 1 ? list[0] : null;
    if (unique && (!item || snapshotDigestMatches(unique.full, item) || matching.length === 1)) {
      const dest = path.join(realRoot, id);
      if (!fs.existsSync(dest) && isInsideRoot(realRoot, unique.full)) {
        try {
          renameDirSync(unique.full, dest);
          result.restored.push(id);
        } catch {
          result.preserved.push(unique.name);
        }
      } else {
        result.preserved.push(unique.name);
      }
      for (const orphan of list) {
        if (orphan.full === unique.full) continue;
        if (matching.length === 1 || (item && !snapshotDigestMatches(orphan.full, item))) {
          safeRemoveInsideRoot(realRoot, orphan.full);
          result.cleaned.push(orphan.name);
        } else {
          result.preserved.push(orphan.name);
        }
      }
      continue;
    }

    if (matching.length > 1) {
      result.preserved.push(...matching.map((x) => x.name));
      for (const orphan of list) {
        if (matching.includes(orphan)) continue;
        safeRemoveInsideRoot(realRoot, orphan.full);
        result.cleaned.push(orphan.name);
      }
      continue;
    }

    result.preserved.push(...list.map((x) => x.name));
  }

  return result;
}

export function samePluginSource(
  before: any,
  next: any,
  options?: { allowOfficialOverride?: boolean; allowedTransferredFrom?: string },
): { ok: boolean; reason?: string } {
  if (!before || !next) return { ok: true };
  if (options?.allowOfficialOverride || (before.officialOverride && next.officialOverride)) {
    if (before.packageName && next.packageName && before.packageName !== next.packageName) {
      return { ok: false, reason: SOURCE_CONFLICT_PKG_ERROR };
    }
    return { ok: true };
  }
  if (before.packageName !== next.packageName) {
    return { ok: false, reason: SOURCE_CONFLICT_PKG_ERROR };
  }
  const beforeKind = typeof before.kind === 'string' ? before.kind : '';
  const nextKind = typeof next.kind === 'string' ? next.kind : '';
  const isLocalKind = (k: string) => k === 'folder' || k === 'tgz';
  if (beforeKind && nextKind && beforeKind !== nextKind) {
    if (!(isLocalKind(beforeKind) && isLocalKind(nextKind))) {
      return { ok: false, reason: SOURCE_CONFLICT_KIND_ERROR };
    }
  }
  if (beforeKind === 'git' || nextKind === 'git') {
    const beforeRepo = extractGitHubRepo(before.source ?? before.spec);
    const nextRepo = extractGitHubRepo(next.source ?? next.spec);
    if (!beforeRepo || !nextRepo || beforeRepo !== nextRepo) {
      const allowedFrom = options?.allowedTransferredFrom
        ? options.allowedTransferredFrom.toLowerCase()
        : typeof next?.repoTransferred?.from === 'string' &&
            typeof next?.repoTransferred?.to === 'string' &&
            next.repoTransferred.to.toLowerCase() === nextRepo
          ? next.repoTransferred.from.toLowerCase()
          : '';
      if (beforeRepo && nextRepo && allowedFrom && beforeRepo === allowedFrom) {
        return { ok: true };
      }
      return { ok: false, reason: SOURCE_CONFLICT_REPO_ERROR };
    }
  }
  return { ok: true };
}

export function assertHostVersion(item: any, manifestText?: string) {
  const versions = [item?.minHostVersion];
  if (manifestText) versions.push(JSON.parse(manifestText).minHostVersion);
  for (const value of versions) {
    if (value == null) continue;
    const check = checkHostCompatibility(validateMinHostVersion(value), getAppVersion());
    if (!check.compatible) throw Error(check.reason || '宿主版本不兼容');
  }
}

// 启动和自动回滚逐个隔离不兼容的版本，避免阻断其他插件的恢复。
export function recheckInstalled(record: any, dir?: string) {
  if (!record?.current) return;
  const item = record.current;
  try {
    const file = dir && path.join(dir, 'prism-plugin.json');
    let manifest: string | undefined;
    if (file && fs.existsSync(file)) {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 262144) throw Error('插件清单无效');
      manifest = fs.readFileSync(file, 'utf8');
    }
    assertHostVersion(item, manifest);
    if (item.hostCompatible === false) {
      item.hostCompatible = true;
      delete item.hostCompatReason;
    }
  } catch (error) {
    record.enabled = false;
    item.hostCompatible = false;
    item.hostCompatReason = error instanceof Error && /^(插件|当前|宿主)/.test(error.message)
      ? error.message : '插件清单不可用';
  }
}

export function createCodeInstaller({
  home,
  pluginHost,
  products,
  saveCodeVersion,
  saveOverrideVersion,
}: CodeInstallDependencies) {
  const installedRoot = path.resolve(home, 'installed-plugins');
  fs.mkdirSync(installedRoot, { recursive: true, mode: 0o700 });
  async function retirePlugin(id: string) {
    await pluginHost.unregisterExternal(id, { drain: true });
  }
  function codeDir(id: string) {
    if (!/^[a-z][a-z0-9-]{1,62}$/.test(id) || !fs.lstatSync(installedRoot).isDirectory())
      throw Error('插件目录无效');
    return path.join(installedRoot, id);
  }
  function prevCodeDir(id: string) {
    return codeDir(id) + '.prev';
  }
  function historyDir(id: string) {
    return codeDir(id) + '.history';
  }
  function makeSnapshotId(item: any, savedAt: number): string {
    const ver = String(item?.version || '0.0.0').replace(/[^0-9A-Za-z._-]/g, '_');
    const hash = String(item?.commit || item?.bundleSha256 || randomUUID())
      .slice(0, 8)
      .replace(/[^0-9A-Za-z_-]/g, '');
    return `${ver}-${hash}-${savedAt}`;
  }
  function archiveDirToHistory(
    id: string,
    srcDir: string,
    item: any,
    existingHistory?: unknown,
    options?: { prune?: boolean },
  ): PluginVersionSnapshot[] {
    const prune = options?.prune !== false;
    const baseList: PluginVersionSnapshot[] = Array.isArray(existingHistory)
      ? existingHistory.filter(
          (x): x is PluginVersionSnapshot =>
            Boolean(x && typeof x === 'object' && typeof (x as any).snapshotId === 'string' && typeof (x as any).version === 'string'),
        )
      : [];
    if (!item?.codePlugin || typeof item.bundleSha256 !== 'string' || !fs.existsSync(srcDir) || !fs.lstatSync(srcDir).isDirectory()) {
      return prune ? pruneHistorySnapshots(id, baseList) : baseList;
    }
    const histRoot = historyDir(id);
    fs.mkdirSync(histRoot, { recursive: true, mode: 0o700 });
    const now = Date.now();
    const matchKey = (s: { version?: string; commit?: string; bundleSha256?: string }) =>
      `${s.version || ''}|${s.commit || ''}|${s.bundleSha256 || ''}`;
    const itemKey = matchKey(item);
    const existingIdx = baseList.findIndex((s) => matchKey(s) === itemKey);
    let snapshotId = '';
    if (existingIdx >= 0) {
      snapshotId = baseList[existingIdx].snapshotId;
      const existingDir = path.join(histRoot, snapshotId);
      if (!fs.existsSync(existingDir) || !fs.lstatSync(existingDir).isDirectory()) {
        fs.cpSync(srcDir, existingDir, { recursive: true });
      }
    } else {
      snapshotId = makeSnapshotId(item, now);
      let destDir = path.join(histRoot, snapshotId);
      while (fs.existsSync(destDir)) {
        snapshotId = `${makeSnapshotId(item, now)}-${randomUUID().slice(0, 4)}`;
        destDir = path.join(histRoot, snapshotId);
      }
      fs.cpSync(srcDir, destDir, { recursive: true });
    }
    const entry: PluginVersionSnapshot = {
      snapshotId,
      version: String(item.version),
      ...(typeof item.commit === 'string' && item.commit ? { commit: item.commit } : {}),
      bundleSha256: item.bundleSha256,
      savedAt: now,
      item: { ...item },
    };
    const nextList = [entry, ...baseList.filter((s) => matchKey(s) !== itemKey)];
    return prune ? pruneHistorySnapshots(id, nextList) : nextList;
  }
  function pruneHistorySnapshots(
    id: string,
    history: PluginVersionSnapshot[],
    protect: { snapshotIds?: Array<string | undefined>; versions?: Array<string | undefined>; bundleSha256s?: Array<string | undefined> } = {},
  ): PluginVersionSnapshot[] {
    const snapshotIds = new Set((protect.snapshotIds ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0));
    const versions = new Set((protect.versions ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0));
    const digests = new Set((protect.bundleSha256s ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0));
    const isProtected = (s: PluginVersionSnapshot) =>
      snapshotIds.has(s.snapshotId) || versions.has(s.version) || digests.has(s.bundleSha256);
    const kept: PluginVersionSnapshot[] = [];
    const dropped: PluginVersionSnapshot[] = [];
    for (const snap of history) {
      if (kept.length < MAX_HISTORY_SNAPSHOTS || isProtected(snap)) kept.push(snap);
      else dropped.push(snap);
    }
    if (kept.length > MAX_HISTORY_SNAPSHOTS) {
      const overflow: PluginVersionSnapshot[] = [];
      const trimmed: PluginVersionSnapshot[] = [];
      for (const snap of kept) {
        if (isProtected(snap) || trimmed.length < MAX_HISTORY_SNAPSHOTS) trimmed.push(snap);
        else overflow.push(snap);
      }
      dropped.push(...overflow);
      kept.length = 0;
      kept.push(...trimmed);
    }
    const histRoot = historyDir(id);
    for (const d of dropped) {
      if (isProtected(d)) continue;
      const target = path.join(histRoot, d.snapshotId);
      if (path.dirname(path.resolve(target)) === path.resolve(histRoot)) {
        cleanupSnapshot(target);
      }
    }
    return kept;
  }
  function verifyCodeSnapshot(dir: string, item: any) {
    if (!Array.isArray(item?.fileList) || !fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory())
      throw Error('上一版本快照目录不可用');
    if (fs.lstatSync(dir).isSymbolicLink()) throw Error('上一版本快照目录不可用');
    const realDir = fs.realpathSync(dir);
    const files: Record<string, string> = {};
    for (const name of item.fileList) {
      if (!safeFile(name)) throw Error('快照文件名无效');
      const full = path.join(realDir, name);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) throw Error('快照文件无效');
      const real = fs.realpathSync(full);
      if (!isInsideRoot(realDir, real)) throw Error('快照文件路径越界');
      files[name] = fs.readFileSync(real, 'utf8');
    }
    if (bundleDigest(item.fileList, files) !== item.bundleSha256)
      throw Error('上一版本快照 SHA-256 完整性校验失败');
    assertHostVersion(item, files['prism-plugin.json']);
  }

  type CanaryOptions = {
    canaryVerify?: (id: string, item: any, dir: string) => Promise<void>;
  };

  async function installCode(
    item: any,
    files: Record<string, string>,
    installed: any,
    options?: CanaryOptions,
  ) {
    const { id, fileList } = item;
    const executable = Boolean(item.codePlugin);
    if (executable !== Boolean(item.entry)) throw Error('插件入口与类型不匹配');
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const old = installed[id];
    if (old?.current) {
      if (Boolean(old.current.codePlugin) !== executable) throw Error('插件类型冲突');
      const sourceCheck = samePluginSource(old.current, item);
      if (!sourceCheck.ok) throw Error(sourceCheck.reason || SOURCE_CONFLICT_REPO_ERROR);
    }
    if (!files || Object.keys(files).length !== fileList.length || bundleDigest(fileList, files) !== item.bundleSha256)
      throw Error('安装文件与预览不一致');
    assertHostVersion(item, files['prism-plugin.json']);
    if (item.service && (products.some(p => p.service === item.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === item.service)))
      throw Error('插件服务标识冲突');
    const stage = fs.mkdtempSync(path.join(installedRoot, '.stage-'));
    const backup = stage + '-old';
    const retired = stage + '-prev';
    let moved = false, replaced = false, snapshotSaved = false, retiredPrev = false, persisted = false;
    try {
      for (const name of fileList) {
        const dest = path.join(stage, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dest, files[name], { flag: 'wx', mode: 0o600 });
      }
      if (executable) await retirePlugin(id);
      if (fs.existsSync(dir)) {
        const isDir = fs.lstatSync(dir).isDirectory();
        if (!isDir || (!executable && !old?.current?.bundleSha256)) throw Error('插件目录冲突');
        renameDirSync(dir, backup);
        moved = true;
      }
      renameDirSync(stage, dir);
      replaced = true;
      const enabled = old?.enabled ?? true;
      if (executable && enabled) pluginHost.registerExternal(item, dir);
      // 兼容仅保存在 gate.sqlite、尚无文件快照的声明式旧版本。
      let previous = !executable && !old?.current?.bundleSha256 ? old?.current ?? null : null;
      let history: PluginVersionSnapshot[] = Array.isArray(old?.history) ? [...old.history] : [];
      if (moved && old?.current) {
        if (fs.existsSync(prevDir)) {
          renameDirSync(prevDir, retired);
          retiredPrev = true;
        }
        renameDirSync(backup, prevDir);
        previous = old.current;
        snapshotSaved = true;
        if (executable) history = archiveDirToHistory(id, prevDir, old.current, history);
      }
      installed[id] = { current: item, previous, history, enabled };
      saveCodeVersion(id, installed);
      persisted = true;
      if (executable && moved && old?.current && enabled && options?.canaryVerify) {
        try {
          await options.canaryVerify(id, item, dir);
        } catch (canaryErr: any) {
          const msg = canaryErr instanceof Error ? canaryErr.message : String(canaryErr || '未知错误');
          throw Error('新版本启动自检失败，已自动回滚至上一健康版本（账号与数据未受影响）：' + msg);
        }
      }
    } catch (error) {
      if (replaced) {
        if (executable) await retirePlugin(id);
        renameDirSync(dir, stage);
      }
      if (moved) renameDirSync(snapshotSaved ? prevDir : backup, dir);
      if (retiredPrev) renameDirSync(retired, prevDir);
      recheckInstalled(old, dir);
      if (old) installed[id] = old;
      else delete installed[id];
      if (persisted || old?.current?.hostCompatible === false) saveCodeVersion(id, installed);
      if (executable && old?.enabled && !pluginHost.has(id) && fs.existsSync(dir)) {
        pluginHost.registerExternal(old.current, dir);
        if (pluginHost.loadOne) {
          await pluginHost.loadOne(id, true).catch(() => {});
        }
      }
      throw error;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (retiredPrev) cleanupSnapshot(retired);
    if (moved && !snapshotSaved) cleanupSnapshot(backup);
    return true;
  }

  function cleanupSnapshot(dir: string) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch { console.warn('插件临时快照清理失败'); }
  }

  async function rollbackCode(id: string, installed: any) {
    const old = installed[id];
    if (!old?.previous || Boolean(old.current.codePlugin) !== Boolean(old.previous.codePlugin))
      throw Error('没有可回滚的插件旧版本');
    const executable = Boolean(old.current.codePlugin);
    const legacy = !executable && !old.previous.bundleSha256;
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    if (old.previous.id !== id || (old.previous.service && (products.some(p => p.service === old.previous.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === old.previous.service))))
      throw Error('旧版本插件标识或服务冲突');
    if (!legacy) verifyCodeSnapshot(prevDir, old.previous);
    else assertHostVersion(old.previous);
    const historyList: PluginVersionSnapshot[] = Array.isArray(old.history) ? [...old.history] : [];
    const temp = path.join(installedRoot, '.rollback-' + randomUUID().slice(0, 8));
    let movedCur = false, restoredPrev = false;
    try {
      if (executable) await retirePlugin(id);
      if ((executable || old.current.bundleSha256) && fs.existsSync(dir)) {
        renameDirSync(dir, temp);
        movedCur = true;
      }
      if (!legacy) {
        renameDirSync(prevDir, dir);
        restoredPrev = true;
      }
      if (executable && old.enabled) pluginHost.registerExternal(old.previous, dir);
      const archived =
        movedCur && old.current?.codePlugin
          ? archiveDirToHistory(id, temp, old.current, historyList, { prune: false })
          : historyList;
      const history = pruneHistorySnapshots(id, archived, {
        versions: [old.previous?.version, old.current?.version],
        bundleSha256s: [old.previous?.bundleSha256, old.current?.bundleSha256],
      });
      installed[id] = { current: old.previous, previous: null, history, enabled: old.enabled };
      saveCodeVersion(id, installed);
    } catch (error) {
      installed[id] = old;
      if (restoredPrev) {
        if (executable) await retirePlugin(id);
        renameDirSync(dir, prevDir);
      }
      if (movedCur) renameDirSync(temp, dir);
      recheckInstalled(old, dir);
      if (old.current.hostCompatible === false) saveCodeVersion(id, installed);
      if (executable && old.enabled && !pluginHost.has(id) && fs.existsSync(dir)) pluginHost.registerExternal(old.current, dir);
      throw error;
    }
    if (movedCur) cleanupSnapshot(temp);
    return true;
  }

  async function tryRegisterOfficialOverride(item: any, dir: string): Promise<boolean> {
    assertHostVersion(item);
    if (typeof pluginHost.registerOverride === 'function') {
      await pluginHost.registerOverride(item, dir);
      return true;
    }
    try {
      pluginHost.registerExternal(item, dir);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message === '社区插件标识或目录无效') {
        return false;
      }
      throw error;
    }
  }

  async function installOfficialOverride(
    item: any,
    files: Record<string, string>,
    overrides: Record<string, any>,
    options?: CanaryOptions,
  ) {
    const { id, fileList } = item;
    const builtinIds = products.map((p) => p.id).filter((x): x is string => typeof x === 'string' && x.length > 0);
    const builtinTarget = products.find((p) => p.id === id);
    if (!item?.officialOverride || !builtinTarget || !isOfficialOverridePackage(item.packageName, id, builtinIds)) {
      throw Error('内置产品不可覆盖');
    }
    if (!item.codePlugin || !Array.isArray(fileList) || !files || Object.keys(files).length !== fileList.length ||
        bundleDigest(fileList, files) !== item.bundleSha256) {
      throw Error('安装文件与预览不一致');
    }
    assertHostVersion(item, files['prism-plugin.json']);
    if (item.service !== builtinTarget.service) {
      throw Error('官方热覆盖服务标识与内置插件不一致');
    }
    if (products.some((p) => p.id !== id && p.service === item.service)) {
      throw Error('插件服务标识冲突');
    }
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const old = overrides[id];
    const stage = fs.mkdtempSync(path.join(installedRoot, '.stage-'));
    const backup = stage + '-old';
    const retired = stage + '-prev';
    let moved = false, replaced = false, snapshotSaved = false, retiredPrev = false, hostRegistered = false, persisted = false;
    const persist = saveOverrideVersion ?? saveCodeVersion;
    try {
      for (const name of fileList) {
        const dest = path.join(stage, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dest, files[name], { flag: 'wx', mode: 0o600 });
      }
      await retirePlugin(id);
      if (fs.existsSync(dir)) {
        if (!fs.lstatSync(dir).isDirectory()) throw Error('插件目录冲突');
        renameDirSync(dir, backup);
        moved = true;
      }
      renameDirSync(stage, dir);
      replaced = true;
      hostRegistered = await tryRegisterOfficialOverride(item, dir);
      let previous = null;
      let history: PluginVersionSnapshot[] = Array.isArray(old?.history) ? [...old.history] : [];
      if (moved && old?.current?.codePlugin) {
        if (fs.existsSync(prevDir)) {
          renameDirSync(prevDir, retired);
          retiredPrev = true;
        }
        renameDirSync(backup, prevDir);
        previous = old.current;
        snapshotSaved = true;
        history = archiveDirToHistory(id, prevDir, old.current, history);
      }
      overrides[id] = { current: { ...item, officialOverride: true }, previous, history, enabled: true };
      persist(id, overrides);
      persisted = true;
      if (hostRegistered && options?.canaryVerify) {
        try {
          await options.canaryVerify(id, item, dir);
        } catch (canaryErr: any) {
          const msg = canaryErr instanceof Error ? canaryErr.message : String(canaryErr || '未知错误');
          throw Error('新版本启动自检失败，已自动回滚至上一健康版本（账号与数据未受影响）：' + msg);
        }
      } else if (hostRegistered && pluginHost.loadOne) {
        await pluginHost.loadOne(id, true).catch(() => {});
      }
    } catch (error) {
      if (replaced) {
        await retirePlugin(id);
        renameDirSync(dir, stage);
      }
      if (moved) renameDirSync(snapshotSaved ? prevDir : backup, dir);
      if (retiredPrev) renameDirSync(retired, prevDir);
      recheckInstalled(old, dir);
      if (persisted || old?.current?.hostCompatible === false) {
        if (old) overrides[id] = old;
        else delete overrides[id];
        persist(id, overrides);
      }
      if (old?.current && old.enabled !== false && fs.existsSync(dir)) {
        await tryRegisterOfficialOverride(old.current, dir);
      }
      if (pluginHost.loadOne) {
        await pluginHost.loadOne(id, true).catch(() => {});
      }
      throw error;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (retiredPrev) cleanupSnapshot(retired);
    if (moved && !snapshotSaved) cleanupSnapshot(backup);
    return { ok: true, id, version: item.version, hostRegistered };
  }

  async function restoreBuiltin(id: string, overrides: Record<string, any>) {
    const builtinTarget = products.find((p) => p.id === id);
    if (!builtinTarget || !overrides[id]?.current) {
      throw Error('该插件未安装官方热覆盖版本');
    }
    assertHostVersion(builtinTarget);
    const old = overrides[id];
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const tempDir = path.join(installedRoot, '.restore-' + randomUUID().slice(0, 8));
    const tempPrev = tempDir + '-prev';
    let movedCur = false, movedPrev = false;
    const persist = saveOverrideVersion ?? saveCodeVersion;
    try {
      await retirePlugin(id);
      if (fs.existsSync(dir)) {
        renameDirSync(dir, tempDir);
        movedCur = true;
      }
      if (fs.existsSync(prevDir)) {
        renameDirSync(prevDir, tempPrev);
        movedPrev = true;
      }
      delete overrides[id];
      persist(id, overrides);
    } catch (error) {
      overrides[id] = old;
      if (movedCur && fs.existsSync(tempDir)) renameDirSync(tempDir, dir);
      if (movedPrev && fs.existsSync(tempPrev)) renameDirSync(tempPrev, prevDir);
      if (old?.current && old.enabled !== false && fs.existsSync(dir)) {
        await tryRegisterOfficialOverride(old.current, dir);
      }
      throw error;
    }
    if (movedCur) cleanupSnapshot(tempDir);
    if (movedPrev) cleanupSnapshot(tempPrev);
    if (pluginHost.loadOne) {
      await pluginHost.loadOne(id, true).catch(() => {});
    }
    return { ok: true, id, restoredVersion: builtinTarget.version };
  }

  async function rollbackToVersion(
    id: string,
    target: { snapshotId?: string; toBuiltin?: boolean },
    storeMap: Record<string, any>,
    options?: { isOfficial?: boolean },
  ) {
    const isOfficial = Boolean(options?.isOfficial);
    const persist = isOfficial ? (saveOverrideVersion ?? saveCodeVersion) : saveCodeVersion;
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const old = storeMap[id];

    // 分支 A：官方插件回滚到随包基线（保留 .history 以便随时切回已下载快照）
    if (isOfficial && target?.toBuiltin) {
      const builtinTarget = products.find((p) => p.id === id);
      if (!builtinTarget) throw Error('未找到指定官方插件');
      assertHostVersion(builtinTarget);
      if (!old?.current) {
        return { ok: true, id, version: builtinTarget.version, isBuiltin: true };
      }
      const nextHistory = fs.existsSync(dir)
        ? archiveDirToHistory(id, dir, old.current, old.history, { prune: false })
        : Array.isArray(old.history)
          ? [...old.history]
          : [];
      const prunedHistory = pruneHistorySnapshots(id, nextHistory, {
        versions: [old.current?.version],
        bundleSha256s: [old.current?.bundleSha256],
        snapshotIds: [nextHistory[0]?.snapshotId],
      });
      const tempDir = path.join(installedRoot, '.restore-' + randomUUID().slice(0, 8));
      const tempPrev = tempDir + '-prev';
      let movedCur = false, movedPrev = false;
      try {
        await retirePlugin(id);
        if (fs.existsSync(dir)) {
          renameDirSync(dir, tempDir);
          movedCur = true;
        }
        if (fs.existsSync(prevDir)) {
          renameDirSync(prevDir, tempPrev);
          movedPrev = true;
        }
        if (prunedHistory.length > 0) {
          storeMap[id] = { current: null, previous: null, history: prunedHistory, enabled: true };
        } else {
          delete storeMap[id];
        }
        persist(id, storeMap);
      } catch (error) {
        storeMap[id] = old;
        if (movedCur && fs.existsSync(tempDir)) renameDirSync(tempDir, dir);
        if (movedPrev && fs.existsSync(tempPrev)) renameDirSync(tempPrev, prevDir);
        if (old?.current && old.enabled !== false && fs.existsSync(dir)) {
          await tryRegisterOfficialOverride(old.current, dir);
        }
        throw error;
      }
      if (movedCur) cleanupSnapshot(tempDir);
      if (movedPrev) cleanupSnapshot(tempPrev);
      if (pluginHost.loadOne) {
        await pluginHost.loadOne(id, true).catch(() => {});
      }
      return { ok: true, id, version: builtinTarget.version, isBuiltin: true };
    }

    // 分支 B：按 snapshotId 回滚到指定本地快照
    const snapshotId = typeof target?.snapshotId === 'string' ? target.snapshotId.trim() : '';
    if (!snapshotId) throw Error('请指定要回滚的目标版本');

    const histRoot = historyDir(id);
    const historyList: PluginVersionSnapshot[] = Array.isArray(old?.history) ? old.history : [];
    const matched = historyList.find((s) => s?.snapshotId === snapshotId);
    let targetItem: any = null;
    let snapDir = '';
    if (matched) {
      const candidate = path.join(histRoot, matched.snapshotId);
      if (path.dirname(path.resolve(candidate)) !== path.resolve(histRoot)) {
        throw Error('快照路径无效');
      }
      targetItem = matched.item;
      snapDir = candidate;
    } else if (snapshotId === 'previous' && old?.previous?.codePlugin) {
      targetItem = old.previous;
      snapDir = prevDir;
    } else {
      throw Error('未找到指定的本地版本快照');
    }

    const builtinIds = products.map((p) => p.id).filter((x): x is string => typeof x === 'string' && x.length > 0);
    if (isOfficial) {
      const builtinTarget = products.find((p) => p.id === id);
      if (!builtinTarget || !isOfficialOverridePackage(targetItem?.packageName, id, builtinIds)) {
        throw Error('快照不是合法的官方热覆盖版本');
      }
      if (targetItem.service !== builtinTarget.service) {
        throw Error('官方热覆盖服务标识与内置插件不一致');
      }
    } else {
      if (
        targetItem?.id !== id ||
        products.some((p) => p.service === targetItem.service) ||
        Object.values(storeMap).some((x: any) => x?.current && x.current.id !== id && x.current.service === targetItem.service)
      ) {
        throw Error('目标版本插件标识或服务冲突');
      }
    }

    if (!targetItem?.codePlugin) throw Error('代码插件快照无效');
    verifyCodeSnapshot(snapDir, targetItem);

    // 先把目标快照复制到临时 staging 固定下来，避免后续归档裁剪误删最旧目标。
    const stage = fs.mkdtempSync(path.join(installedRoot, '.rollback-stage-'));
    const backup = stage + '-old';
    const retiredPrevDir = stage + '-prev';
    let nextHistory: PluginVersionSnapshot[] = [...historyList];
    try {
      fs.cpSync(snapDir, stage, { recursive: true });
      verifyCodeSnapshot(stage, targetItem);
      // 再归档当前活跃版本；此时不裁剪，待目录切换成功后再保护性裁剪。
      nextHistory =
        old?.current?.codePlugin && fs.existsSync(dir)
          ? archiveDirToHistory(id, dir, old.current, historyList, { prune: false })
          : [...historyList];
    } catch (error) {
      cleanupSnapshot(stage);
      throw error;
    }

    let movedCur = false, replaced = false, savedPrev = false, retiredPrev = false, hostRegistered = false;
    try {
      await retirePlugin(id);
      if (fs.existsSync(dir)) {
        renameDirSync(dir, backup);
        movedCur = true;
      }
      renameDirSync(stage, dir);
      replaced = true;

      if (isOfficial) {
        hostRegistered = await tryRegisterOfficialOverride(targetItem, dir);
      } else {
        const enabled = old?.enabled ?? true;
        if (enabled) pluginHost.registerExternal(targetItem, dir);
      }

      let previous = null;
      if (movedCur && old?.current?.codePlugin) {
        if (fs.existsSync(prevDir)) {
          renameDirSync(prevDir, retiredPrevDir);
          retiredPrev = true;
        }
        renameDirSync(backup, prevDir);
        previous = old.current;
        savedPrev = true;
      }

      const prunedHistory = pruneHistorySnapshots(id, nextHistory, {
        snapshotIds: [matched?.snapshotId, nextHistory[0]?.snapshotId],
        versions: [targetItem?.version, old?.current?.version, previous?.version],
        bundleSha256s: [targetItem?.bundleSha256, old?.current?.bundleSha256, previous?.bundleSha256],
      });
      if (isOfficial) {
        storeMap[id] = {
          current: { ...targetItem, officialOverride: true },
          previous,
          history: prunedHistory,
          enabled: true,
        };
      } else {
        storeMap[id] = {
          current: targetItem,
          previous,
          history: prunedHistory,
          enabled: old?.enabled ?? true,
        };
      }
      persist(id, storeMap);
      if (isOfficial && hostRegistered && pluginHost.loadOne) {
        await pluginHost.loadOne(id, true).catch(() => {});
      }
    } catch (error) {
      if (replaced) {
        await retirePlugin(id);
        renameDirSync(dir, stage);
      }
      if (movedCur) renameDirSync(savedPrev ? prevDir : backup, dir);
      if (retiredPrev) renameDirSync(retiredPrevDir, prevDir);
      if (isOfficial) {
        if (old?.current && old.enabled !== false && fs.existsSync(dir)) {
          await tryRegisterOfficialOverride(old.current, dir);
        }
      } else if (old?.enabled && !pluginHost.has(id) && fs.existsSync(dir)) {
        assertHostVersion(old.current);
        pluginHost.registerExternal(old.current, dir);
      }
      throw error;
    } finally {
      fs.rmSync(stage, { recursive: true, force: true });
    }
    if (retiredPrev) cleanupSnapshot(retiredPrevDir);
    if (movedCur && !savedPrev) cleanupSnapshot(backup);
    return { ok: true, id, version: targetItem.version, isBuiltin: false };
  }

  return {
    codeDir,
    prevCodeDir,
    historyDir,
    installCode,
    rollbackCode,
    installOfficialOverride,
    restoreBuiltin,
    rollbackToVersion,
  };
}
