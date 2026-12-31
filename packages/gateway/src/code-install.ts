import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { bundleDigest, safeFile } from './code-bundle.js';
import { isOfficialOverridePackage } from './plugin-registry.js';
import type { PluginHost } from './plugin-host.js';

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

export function createCodeInstaller({
  home,
  pluginHost,
  products,
  saveCodeVersion,
  saveOverrideVersion,
}: CodeInstallDependencies) {
  const installedRoot = path.resolve(home, 'installed-plugins');
  fs.mkdirSync(installedRoot, { recursive: true, mode: 0o700 });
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
  ): PluginVersionSnapshot[] {
    const baseList: PluginVersionSnapshot[] = Array.isArray(existingHistory)
      ? existingHistory.filter(
          (x): x is PluginVersionSnapshot =>
            Boolean(x && typeof x === 'object' && typeof (x as any).snapshotId === 'string' && typeof (x as any).version === 'string'),
        )
      : [];
    if (!item?.codePlugin || typeof item.bundleSha256 !== 'string' || !fs.existsSync(srcDir) || !fs.lstatSync(srcDir).isDirectory()) {
      return baseList.slice(0, MAX_HISTORY_SNAPSHOTS);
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
    const kept = nextList.slice(0, MAX_HISTORY_SNAPSHOTS);
    const dropped = nextList.slice(MAX_HISTORY_SNAPSHOTS);
    for (const d of dropped) {
      const target = path.join(histRoot, d.snapshotId);
      if (path.dirname(path.resolve(target)) === path.resolve(histRoot)) {
        cleanupSnapshot(target);
      }
    }
    return kept;
  }
  function verifyCodeSnapshot(dir: string, item: any) {
    if (!item?.codePlugin || !Array.isArray(item.fileList) || !fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory())
      throw Error('上一版本快照目录不可用');
    const realDir = fs.realpathSync(dir);
    const files: Record<string, string> = {};
    for (const name of item.fileList) {
      if (!safeFile(name)) throw Error('快照文件名无效');
      const full = path.join(realDir, name);
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.size > 262144) throw Error('快照文件无效');
      const real = fs.realpathSync(full);
      if (!real.startsWith(realDir + path.sep)) throw Error('快照文件路径越界');
      files[name] = fs.readFileSync(real, 'utf8');
    }
    if (bundleDigest(item.fileList, files) !== item.bundleSha256) throw Error('上一版本快照完整性校验失败');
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
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const old = installed[id];
    if (old?.current) {
      const sourceCheck = samePluginSource(old.current, item);
      if (!sourceCheck.ok) throw Error(sourceCheck.reason || SOURCE_CONFLICT_REPO_ERROR);
    }
    if (!files || Object.keys(files).length !== fileList.length || bundleDigest(fileList, files) !== item.bundleSha256)
      throw Error('安装文件与预览不一致');
    if (products.some(p => p.service === item.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === item.service))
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
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        const isDir = fs.lstatSync(dir).isDirectory();
        if (!isDir || (old && !old.current?.codePlugin)) throw Error('插件目录冲突');
        fs.renameSync(dir, backup);
        moved = true;
      }
      fs.renameSync(stage, dir);
      replaced = true;
      const enabled = old?.enabled ?? true;
      if (enabled) pluginHost.registerExternal(item, dir);
      let previous = null;
      let history: PluginVersionSnapshot[] = Array.isArray(old?.history) ? [...old.history] : [];
      if (moved && old?.current?.codePlugin) {
        if (fs.existsSync(prevDir)) {
          fs.renameSync(prevDir, retired);
          retiredPrev = true;
        }
        fs.renameSync(backup, prevDir);
        previous = old.current;
        snapshotSaved = true;
        history = archiveDirToHistory(id, prevDir, old.current, history);
      }
      installed[id] = { current: item, previous, history, enabled };
      saveCodeVersion(id, installed);
      persisted = true;
      if (moved && old?.current && enabled && options?.canaryVerify) {
        try {
          await options.canaryVerify(id, item, dir);
        } catch (canaryErr: any) {
          const msg = canaryErr instanceof Error ? canaryErr.message : String(canaryErr || '未知错误');
          throw Error('新版本启动自检失败，已自动回滚至上一健康版本（账号与数据未受影响）：' + msg);
        }
      }
    } catch (error) {
      if (replaced) {
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, stage);
      }
      if (moved) fs.renameSync(snapshotSaved ? prevDir : backup, dir);
      if (retiredPrev) fs.renameSync(retired, prevDir);
      if (persisted) {
        if (old) installed[id] = old;
        else delete installed[id];
        saveCodeVersion(id, installed);
      }
      if (old?.enabled && !pluginHost.has(id) && fs.existsSync(dir)) {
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
    return true;
  }

  function cleanupSnapshot(dir: string) {
    try { fs.rmSync(dir, { recursive: true, force: true }); }
    catch { console.warn('插件临时快照清理失败'); }
  }

  async function rollbackCode(id: string, installed: any) {
    const old = installed[id];
    if (!old?.current?.codePlugin || !old?.previous?.codePlugin) throw Error('没有可回滚的代码插件旧版本');
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    if (old.previous.id !== id || products.some(p => p.service === old.previous.service) ||
        Object.values(installed).some((x: any) => x.current.id !== id && x.current.service === old.previous.service))
      throw Error('旧版本插件标识或服务冲突');
    verifyCodeSnapshot(prevDir, old.previous);
    const temp = path.join(installedRoot, '.rollback-' + randomUUID().slice(0, 8));
    let movedCur = false, restoredPrev = false;
    try {
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, temp);
        movedCur = true;
      }
      fs.renameSync(prevDir, dir);
      restoredPrev = true;
      if (old.enabled) pluginHost.registerExternal(old.previous, dir);
      installed[id] = { current: old.previous, previous: null, enabled: old.enabled };
      saveCodeVersion(id, installed);
    } catch (error) {
      if (restoredPrev) {
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, prevDir);
      }
      if (movedCur) fs.renameSync(temp, dir);
      if (old.enabled && !pluginHost.has(id) && fs.existsSync(dir)) pluginHost.registerExternal(old.current, dir);
      throw error;
    }
    if (movedCur) cleanupSnapshot(temp);
    return true;
  }

  async function tryRegisterOfficialOverride(item: any, dir: string): Promise<boolean> {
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
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        if (!fs.lstatSync(dir).isDirectory()) throw Error('插件目录冲突');
        fs.renameSync(dir, backup);
        moved = true;
      }
      fs.renameSync(stage, dir);
      replaced = true;
      hostRegistered = await tryRegisterOfficialOverride(item, dir);
      let previous = null;
      let history: PluginVersionSnapshot[] = Array.isArray(old?.history) ? [...old.history] : [];
      if (moved && old?.current?.codePlugin) {
        if (fs.existsSync(prevDir)) {
          fs.renameSync(prevDir, retired);
          retiredPrev = true;
        }
        fs.renameSync(backup, prevDir);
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
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, stage);
      }
      if (moved) fs.renameSync(snapshotSaved ? prevDir : backup, dir);
      if (retiredPrev) fs.renameSync(retired, prevDir);
      if (persisted) {
        if (old) overrides[id] = old;
        else delete overrides[id];
        persist(id, overrides);
      }
      if (old?.current && fs.existsSync(dir)) {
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
    const old = overrides[id];
    const dir = codeDir(id);
    const prevDir = prevCodeDir(id);
    const tempDir = path.join(installedRoot, '.restore-' + randomUUID().slice(0, 8));
    const tempPrev = tempDir + '-prev';
    let movedCur = false, movedPrev = false;
    const persist = saveOverrideVersion ?? saveCodeVersion;
    try {
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, tempDir);
        movedCur = true;
      }
      if (fs.existsSync(prevDir)) {
        fs.renameSync(prevDir, tempPrev);
        movedPrev = true;
      }
      delete overrides[id];
      persist(id, overrides);
    } catch (error) {
      overrides[id] = old;
      if (movedCur && fs.existsSync(tempDir)) fs.renameSync(tempDir, dir);
      if (movedPrev && fs.existsSync(tempPrev)) fs.renameSync(tempPrev, prevDir);
      if (old?.current && fs.existsSync(dir)) {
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
      if (!old?.current) {
        return { ok: true, id, version: builtinTarget.version, isBuiltin: true };
      }
      const nextHistory = fs.existsSync(dir)
        ? archiveDirToHistory(id, dir, old.current, old.history)
        : Array.isArray(old.history)
          ? [...old.history]
          : [];
      const tempDir = path.join(installedRoot, '.restore-' + randomUUID().slice(0, 8));
      const tempPrev = tempDir + '-prev';
      let movedCur = false, movedPrev = false;
      try {
        await pluginHost.unregisterExternal(id);
        if (fs.existsSync(dir)) {
          fs.renameSync(dir, tempDir);
          movedCur = true;
        }
        if (fs.existsSync(prevDir)) {
          fs.renameSync(prevDir, tempPrev);
          movedPrev = true;
        }
        if (nextHistory.length > 0) {
          storeMap[id] = { current: null, previous: null, history: nextHistory, enabled: true };
        } else {
          delete storeMap[id];
        }
        persist(id, storeMap);
      } catch (error) {
        storeMap[id] = old;
        if (movedCur && fs.existsSync(tempDir)) fs.renameSync(tempDir, dir);
        if (movedPrev && fs.existsSync(tempPrev)) fs.renameSync(tempPrev, prevDir);
        if (old?.current && fs.existsSync(dir)) {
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

    verifyCodeSnapshot(snapDir, targetItem);

    // 先将当前活跃版本归档到 history，保证回滚无损可逆
    const nextHistory =
      old?.current?.codePlugin && fs.existsSync(dir)
        ? archiveDirToHistory(id, dir, old.current, historyList)
        : [...historyList];

    const stage = fs.mkdtempSync(path.join(installedRoot, '.rollback-stage-'));
    const backup = stage + '-old';
    const retiredPrevDir = stage + '-prev';
    let movedCur = false, replaced = false, savedPrev = false, retiredPrev = false, hostRegistered = false;
    try {
      fs.cpSync(snapDir, stage, { recursive: true });
      await pluginHost.unregisterExternal(id);
      if (fs.existsSync(dir)) {
        fs.renameSync(dir, backup);
        movedCur = true;
      }
      fs.renameSync(stage, dir);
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
          fs.renameSync(prevDir, retiredPrevDir);
          retiredPrev = true;
        }
        fs.renameSync(backup, prevDir);
        previous = old.current;
        savedPrev = true;
      }

      if (isOfficial) {
        storeMap[id] = {
          current: { ...targetItem, officialOverride: true },
          previous,
          history: nextHistory,
          enabled: true,
        };
      } else {
        storeMap[id] = {
          current: targetItem,
          previous,
          history: nextHistory,
          enabled: old?.enabled ?? true,
        };
      }
      persist(id, storeMap);
      if (isOfficial && hostRegistered && pluginHost.loadOne) {
        await pluginHost.loadOne(id, true).catch(() => {});
      }
    } catch (error) {
      if (replaced) {
        await pluginHost.unregisterExternal(id);
        fs.renameSync(dir, stage);
      }
      if (movedCur) fs.renameSync(savedPrev ? prevDir : backup, dir);
      if (retiredPrev) fs.renameSync(retiredPrevDir, prevDir);
      if (isOfficial) {
        if (old?.current && fs.existsSync(dir)) {
          await tryRegisterOfficialOverride(old.current, dir);
        }
      } else if (old?.enabled && !pluginHost.has(id) && fs.existsSync(dir)) {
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
