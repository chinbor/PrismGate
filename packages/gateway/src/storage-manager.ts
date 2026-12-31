import fs, { type Stats } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const MiB = 1024 ** 2;
const DAY = 24 * 60 * 60 * 1000;
const globalCacheDirs = ['Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache'];
const cacheDirs = [
  ...globalCacheDirs, 'GrShaderCache', 'Service Worker/CacheStorage', 'Service Worker/ScriptCache', 'blob_storage',
];
const chromeProfileName = /^(Default|Profile \d+|Guest Profile|System Profile)$/;
const productName = /^[a-z0-9_][a-z0-9_.-]*$/i;
const accountPart = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/i;
const partitionName = /^pg-(.+)-([a-z0-9_]+)$/i;
const uuidPartitionName = /^pg-(.+)-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const databaseName = /\.(sqlite3?|db)$/i;
const managedChromeRootName = /^[a-z][a-z0-9-]{1,62}-profiles$/;

type ExternalProfile = { path: string; name?: string };

export type StorageManagerOptions = {
  userDataDir: string;
  serviceDir?: string;
  isPartitionActive?: (name: string) => boolean;
  /** Chrome 目录可能在其他进程中使用，由宿主报告其活跃状态。 */
  isManagedChromeActive?: (directory: string) => boolean;
  externalProfiles?: readonly ExternalProfile[];
  now?: () => number;
  vacuumMinBytes?: number;
  vacuumMinRatio?: number;
  partitionCacheMaxBytes?: number;
  totalPartitionCacheMaxBytes?: number;
};

type Issue = { path: string; reason: string };
type Notes = { skipped: Issue[]; errors: Issue[] };
type CleanupResult = Notes & { freedBytes: number; removedCount: number };
type Candidate = { name: string; bytes: number };
type FileEntry = { path: string; stat: Stats };
type DatabaseReport = { name: string; path: string } & ReturnType<typeof databaseFootprint> & {
  [Field in keyof ReturnType<typeof databaseStats>]: number | null;
};
type ChromeConfig = { defaultProfileDir?: unknown; profiles?: unknown; profilesDir?: unknown };

function notes(): Notes {
  return { skipped: [], errors: [] };
}

function cleanupResult(): CleanupResult {
  return { ...notes(), freedBytes: 0, removedCount: 0 };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function nameKey(name: string) {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function boundedNumber(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0) throw new RangeError('存储治理阈值必须是非负有限数值');
  return value;
}

function readStat(file: string, result: Notes) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (!missing(error)) result.errors.push({ path: file, reason: message(error) });
  }
}

function list(dir: string, result: Notes): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (error) {
    if (!missing(error)) result.errors.push({ path: dir, reason: message(error) });
    return [];
  }
}

function safeEntry(file: string, root: string, result: Notes) {
  const stat = readStat(file, result);
  if (!stat) return;
  try {
    const actual = fs.realpathSync(file);
    if (stat.isSymbolicLink() || !inside(root, actual) || path.relative(file, actual) !== '') {
      result.skipped.push({ path: file, reason: '路径包含链接或超出清理范围' });
      return;
    }
    if (stat.isDirectory() || stat.isFile()) return stat;
    result.skipped.push({ path: file, reason: '非普通文件或目录' });
  } catch (error) {
    if (!missing(error)) result.errors.push({ path: file, reason: message(error) });
  }
}

function directoryRoot(dir: string, result: Notes): string | undefined {
  return safeEntry(dir, path.dirname(dir), result)?.isDirectory() ? dir : undefined;
}

function directories(root: string, result: Notes) {
  return list(root, result)
    .map((name) => ({ name, path: path.join(root, name) }))
    .filter((item) => safeEntry(item.path, root, result)?.isDirectory());
}

function tree(file: string, result: Notes, stat = readStat(file, result)) {
  const size = { totalBytes: 0, fileCount: 0, lastModified: 0 };
  if (!stat) return size;
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    result.skipped.push({ path: file, reason: '扫描跳过链接或特殊文件' });
    return size;
  }
  size.lastModified = stat.mtimeMs;
  if (stat.isFile()) return { ...size, totalBytes: stat.size, fileCount: 1 };
  for (const name of list(file, result)) {
    const child = tree(path.join(file, name), result);
    size.totalBytes += child.totalBytes;
    size.fileCount += child.fileCount;
    size.lastModified = Math.max(size.lastModified, child.lastModified);
  }
  return size;
}

function cacheRoots(dir: string, result: Notes, names = cacheDirs) {
  return names.map((name) => path.join(dir, name))
    .filter((file) => safeEntry(file, dir, result)?.isDirectory());
}

function cacheBytes(dir: string, result: Notes, names = cacheDirs) {
  return cacheRoots(dir, result, names).reduce((total, file) => total + tree(file, result).totalBytes, 0);
}

function remove(file: string, root: string, result: CleanupResult, expected?: Stats) {
  const stat = safeEntry(file, root, result);
  if (!stat) return;
  if (expected && (stat.dev !== expected.dev || stat.ino !== expected.ino ||
      stat.mtimeMs !== expected.mtimeMs || stat.size !== expected.size)) {
    result.skipped.push({ path: file, reason: '文件或目录已变化' });
    return;
  }
  try {
    if (stat.isDirectory()) {
      for (const name of list(file, result)) remove(path.join(file, name), root, result);
      fs.rmdirSync(file);
    } else {
      fs.unlinkSync(file);
      result.freedBytes += stat.size;
    }
    result.removedCount++;
  } catch (error) {
    if (!missing(error)) result.errors.push({ path: file, reason: message(error) });
  }
}

function databaseFootprint(file: string) {
  const fileBytes = fs.lstatSync(file).size;
  const walBytes = fs.lstatSync(file + '-wal', { throwIfNoEntry: false })?.size ?? 0;
  const shmBytes = fs.lstatSync(file + '-shm', { throwIfNoEntry: false })?.size ?? 0;
  return { fileBytes, walBytes, shmBytes, totalBytes: fileBytes + walBytes + shmBytes };
}

function databaseStats(db: DatabaseSync) {
  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count);
  const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count);
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size);
  return { pageCount, freelistCount, pageSize, reclaimableBytes: freelistCount * pageSize };
}

function withDatabase<T>(file: string, readOnly: boolean, run: (db: DatabaseSync) => T) {
  const wal = fs.lstatSync(file + '-wal', { throwIfNoEntry: false });
  const shm = fs.lstatSync(file + '-shm', { throwIfNoEntry: false });
  const journal = fs.lstatSync(file + '-journal', { throwIfNoEntry: false });
  if ([wal, shm, journal].some((stat) => stat && (!stat.isFile() || stat.nlink !== 1))) {
    throw Error('SQLite 辅助文件包含链接或特殊文件');
  }
  const url = pathToFileURL(file);
  // 没有 WAL 内容时以 immutable 打开，避免只读扫描创建 WAL/SHM 文件。
  if (readOnly && !(wal && shm) && !wal?.size && !journal?.size) url.searchParams.set('immutable', '1');
  else if (readOnly && wal?.size && !shm) throw Error('WAL 尚无 SHM，无法在不创建辅助文件的情况下读取');
  const db = new DatabaseSync(url, { readOnly });
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    return run(db);
  } finally {
    db.close();
  }
}

// 仅解析受信根的父路径（例如 macOS 的 /var → /private/var），根本身及子目录仍须通过链接检查。
function safeRealpath(dir: string) {
  const resolved = path.resolve(dir);
  try {
    return path.join(fs.realpathSync(path.dirname(resolved)), path.basename(resolved));
  } catch {
    return resolved;
  }
}

export function createStorageManager(opts: StorageManagerOptions) {
  const userData = safeRealpath(opts.userDataDir);
  const service = safeRealpath(opts.serviceDir ?? path.join(userData, 'service'));
  const partitionsDir = path.join(userData, 'Partitions');
  const assetsDir = path.join(service, 'assets');
  const registryFile = path.join(service, 'web-profiles.json');
  const now = opts.now ?? Date.now;
  const vacuumMinBytes = boundedNumber(opts.vacuumMinBytes, 32 * MiB);
  const vacuumMinRatio = boundedNumber(opts.vacuumMinRatio, 0.25);
  const partitionCacheMaxBytes = boundedNumber(opts.partitionCacheMaxBytes, 32 * MiB);
  const totalPartitionCacheMaxBytes = boundedNumber(opts.totalPartitionCacheMaxBytes, 256 * MiB);

  function registry() {
    const profiles = new Map<string, { product: string; profileId: string }>();
    try {
      if (!safeEntry(registryFile, service, notes())?.isFile()) throw Error('清单缺失或路径不安全');
      const parsed: unknown = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
      if (!Array.isArray(parsed)) throw Error('清单必须是数组');
      for (const entry of parsed as unknown[]) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('存在格式异常的账号记录');
        const { product, id } = entry as Record<string, unknown>;
        if (typeof product !== 'string' || !productName.test(product) ||
            typeof id !== 'string' || !accountPart.test(id)) throw Error('存在格式异常的账号记录');
        const key = nameKey('pg-' + product + '-' + id);
        if (profiles.has(key)) throw Error('存在重复的分区记录');
        profiles.set(key, { product, profileId: id });
      }
      return { profiles, warning: null };
    } catch (error) {
      return { profiles: null, warning: '无法验证 web-profiles.json，已停用孤儿分区回收。' + message(error) };
    }
  }

  function partitionIdentity(name: string) {
    const match = uuidPartitionName.exec(name) ?? partitionName.exec(name);
    if (match && productName.test(match[1])) return { product: match[1], profileId: match[2] };
  }

  function scannedPartitions(result: Notes, profiles: ReturnType<typeof registry>['profiles']) {
    const root = directoryRoot(partitionsDir, result);
    if (!root) return [];
    return directories(root, result).flatMap(({ name, path: dir }) => {
      const known = profiles?.get(nameKey(name));
      const identity = known ?? partitionIdentity(name);
      if (!identity) return [];
      const size = tree(dir, result);
      return [{
        name, ...identity, totalBytes: size.totalBytes, lastModified: size.lastModified,
        cacheBytes: cacheBytes(dir, result), isOrphan: profiles !== null && !known,
        isActive: opts.isPartitionActive?.(name) ?? false,
      }];
    });
  }

  function chromeConfigs(result: Notes): ChromeConfig[] | undefined {
    const file = path.join(service, 'gate.sqlite');
    const unresolved = result.errors.length + result.skipped.length;
    if (!safeEntry(file, service, result)?.isFile()) {
      return result.errors.length + result.skipped.length === unresolved ? [] : undefined;
    }
    try {
      return withDatabase(file, true, (db) => {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config'").get()) return [];
        const rows = db.prepare("SELECT value FROM config WHERE id GLOB 'plugin/*/chrome-config'").all();
        const configs: ChromeConfig[] = [];
        for (const row of rows) {
          const parsed: unknown = JSON.parse(String(row.value));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('Chrome 配置格式异常');
          configs.push(parsed);
        }
        return configs;
      });
    } catch (error) {
      result.errors.push({ path: file, reason: message(error) });
      return undefined;
    }
  }

  function managedChromeRoots(result: Notes): string[] {
    const root = directoryRoot(service, result);
    if (!root) return [];
    return directories(root, result)
      .filter((item) => managedChromeRootName.test(item.name))
      .map((item) => item.path);
  }

  function chromeProfiles(result: Notes) {
    const configs = chromeConfigs(result);
    const managedRoots = managedChromeRoots(result);
    const profiles = new Map<string, ExternalProfile & { path: string; managed: boolean }>();
    function add(dir: string, managed: boolean, name?: string) {
      const resolved = path.resolve(dir);
      try {
        const actual = fs.realpathSync(resolved);
        if (!fs.statSync(actual).isDirectory()) return;
        const key = nameKey(actual);
        const previous = profiles.get(key);
        // 显式指定的外部目录及其别名优先于按默认目录推断的所有权。
        if (!previous || (previous.managed && !managed)) {
          profiles.set(key, { path: actual, name: name ?? path.basename(actual), managed });
        }
      } catch (error) {
        if (!missing(error)) result.errors.push({ path: resolved, reason: message(error) });
      }
    }
    for (const defaultRoot of managedRoots) {
      for (const item of directories(defaultRoot, result)) add(item.path, configs !== undefined, item.name);
    }
    for (const config of configs ?? []) {
      const configuredRoot = config.profilesDir;
      if (typeof configuredRoot === 'string' && configuredRoot.trim()) {
        const resolvedRoot = path.resolve(configuredRoot);
        if (!managedRoots.some((root) => path.relative(root, resolvedRoot) === '')) {
          const customRoot = directoryRoot(resolvedRoot, result);
          if (customRoot) {
            if (managedRoots.some((root) => inside(root, customRoot))) add(customRoot, false);
            else for (const item of directories(customRoot, result)) add(item.path, false, item.name);
          }
        }
      }
      const bindings = config.profiles;
      for (const dir of Object.values(bindings && typeof bindings === 'object' ? bindings : {})) {
        if (typeof dir === 'string' && dir.trim() && !profiles.has(nameKey(path.resolve(dir)))) add(dir, false);
      }
      if (typeof config.defaultProfileDir === 'string' && config.defaultProfileDir.trim()) {
        add(config.defaultProfileDir, false);
      }
    }
    for (const profile of opts.externalProfiles ?? []) add(profile.path, false, profile.name);
    // 外部引用可以指向托管根、托管用户数据目录或其下某个 Chrome Profile。
    const external = [...profiles.values()].filter((profile) => !profile.managed);
    return [...profiles.values()].map((profile) => ({
      ...profile,
      managed: profile.managed && !external.some((other) =>
        inside(profile.path, other.path) || inside(other.path, profile.path)),
    }));
  }

  function chromeCacheRoots(dir: string, result: Notes) {
    return [dir, ...directories(dir, result)
      .filter((item) => chromeProfileName.test(item.name)).map((item) => item.path)];
  }

  function inspect() {
    const result = notes();
    const { profiles, warning } = registry();
    const partitions = scannedPartitions(result, profiles);
    const root = directoryRoot(userData, result);
    const globalCachesBytes = root ? cacheBytes(root, result, globalCacheDirs) : 0;
    const globalReclaimable = root ? cacheBytes(root, result) : 0;
    const assetsRoot = directoryRoot(assetsDir, result);
    const assets = assetsRoot ? tree(assetsRoot, result) : { fileCount: 0, totalBytes: 0 };

    const externalProfiles = chromeProfiles(result).map((profile) => {
      const isActive = profile.managed && (opts.isManagedChromeActive?.(profile.path) ?? false);
      return {
        ...profile, isActive, totalBytes: tree(profile.path, result).totalBytes,
        cacheBytes: chromeCacheRoots(profile.path, result).reduce((sum, dir) => sum + cacheBytes(dir, result), 0),
      };
    });

    const databaseRoot = directoryRoot(service, result);
    const databases = (databaseRoot ? list(databaseRoot, result) : [])
      .filter((name) => databaseName.test(name))
      .flatMap<DatabaseReport>((name) => {
        const file = path.join(service, name);
        if (!safeEntry(file, service, result)?.isFile()) return [];
        const entry = { name, path: file };
        try {
          const size = databaseFootprint(file);
          try {
            return [{ ...entry, ...size, ...withDatabase(file, true, databaseStats) }];
          } catch (error) {
            result.errors.push({ path: file, reason: message(error) });
            return [{ ...entry, ...size, pageCount: null, freelistCount: null, pageSize: null, reclaimableBytes: null }];
          }
        } catch (error) {
          result.errors.push({ path: file, reason: message(error) });
          return [];
        }
      });

    const totalBytes = (root ? tree(root, result).totalBytes : 0) +
      (!inside(userData, service) && path.relative(userData, service) !== '' && databaseRoot
        ? tree(databaseRoot, result).totalBytes : 0);

    return {
      totalBytes, partitions, globalCachesBytes,
      assets: { fileCount: assets.fileCount, totalBytes: assets.totalBytes },
      databases, externalProfiles, warnings: warning ? [warning] : [],
      reclaimableCacheBytes: globalReclaimable +
        partitions.reduce((sum, p) => sum + (p.isActive ? 0 : p.cacheBytes), 0) +
        externalProfiles.reduce((sum, p) => sum + (p.managed && !p.isActive ? p.cacheBytes : 0), 0),
      reclaimableOrphanBytes: partitions.reduce((sum, p) =>
        sum + (p.isOrphan && !p.isActive ? p.totalBytes : 0), 0),
      ...result,
    };
  }

  function cleanPartition(dir: string, name: string, result: CleanupResult) {
    if (opts.isPartitionActive?.(name)) {
      result.skipped.push({ path: dir, reason: '分区正在使用' });
    } else {
      for (const cache of cacheRoots(dir, result)) remove(cache, dir, result);
    }
  }

  function cleanSafeCaches({ partitionNames, includeGlobal = true, includeManagedChrome = false }: {
    partitionNames?: readonly string[]; includeGlobal?: boolean; includeManagedChrome?: boolean;
  } = {}) {
    const result = cleanupResult();
    const selected = partitionNames && new Set(partitionNames.map(nameKey));
    const root = directoryRoot(partitionsDir, result);
    if (root) {
      const { profiles } = registry();
      for (const { name, path: dir } of directories(root, result)) {
        if (selected && !selected.has(nameKey(name))) continue;
        if (profiles?.has(nameKey(name)) || partitionIdentity(name)) cleanPartition(dir, name, result);
      }
    }
    if (includeGlobal && directoryRoot(userData, result)) {
      for (const cache of cacheRoots(userData, result)) remove(cache, userData, result);
    }
    if (includeManagedChrome) {
      for (const profile of chromeProfiles(result)) {
        if (!profile.managed || opts.isManagedChromeActive?.(profile.path)) {
          result.skipped.push({
            path: profile.path, reason: profile.managed ? 'Chrome 分区正在使用' : '外部 Chrome 目录仅供查看',
          });
          continue;
        }
        for (const dir of chromeCacheRoots(profile.path, result)) {
          for (const cache of cacheRoots(dir, result)) remove(cache, dir, result);
        }
      }
    }
    return result;
  }

  function cleanOrphanPartitions({ dryRun = false, minAgeMs }: { dryRun?: boolean; minAgeMs?: number } = {}) {
    const result = { ...cleanupResult(), dryRun, candidates: [] as Candidate[], reclaimableBytes: 0, warnings: [] as string[] };
    const { profiles, warning } = registry();
    if (!profiles) {
      result.warnings.push(warning);
      return result;
    }
    const root = directoryRoot(partitionsDir, result);
    if (!root) return result;
    const cutoff = now() - boundedNumber(minAgeMs, 7 * DAY);
    for (const { name, path: dir } of directories(root, result)) {
      if (profiles.has(nameKey(name)) || !partitionIdentity(name)) continue;
      if (opts.isPartitionActive?.(name)) {
        result.skipped.push({ path: dir, reason: '孤儿分区正在使用' });
        continue;
      }
      const stat = safeEntry(dir, root, result);
      if (!stat?.isDirectory()) continue;
      const skipped = result.skipped.length;
      const errors = result.errors.length;
      const size = tree(dir, result, stat);
      if (result.skipped.length !== skipped || result.errors.length !== errors) continue;
      if (size.lastModified >= cutoff) {
        result.skipped.push({ path: dir, reason: '孤儿分区尚未超过保留期限' });
        continue;
      }
      if (!dryRun) {
        const current = registry();
        if (!current.profiles) {
          result.warnings.push(current.warning);
          break;
        }
        if (current.profiles.has(nameKey(name)) || opts.isPartitionActive?.(name)) {
          result.skipped.push({ path: dir, reason: '分区已登记或正在使用' });
          continue;
        }
        remove(dir, root, result, stat);
      }
      result.candidates.push({ name, bytes: size.totalBytes });
      result.reclaimableBytes += size.totalBytes;
    }
    return result;
  }

  function cleanAssets({ maxBytes, maxAgeMs, keepPinnedIds, activeAssetIds, dryRun = false }: {
    maxBytes?: number; maxAgeMs?: number; keepPinnedIds?: Iterable<string>;
    activeAssetIds?: Iterable<string>; dryRun?: boolean;
  } = {}) {
    const result = { ...cleanupResult(), dryRun, candidates: [] as Candidate[], reclaimableBytes: 0 };
    const max = boundedNumber(maxBytes, 1024 * MiB);
    const cutoff = now() - boundedNumber(maxAgeMs, 30 * DAY);
    const root = directoryRoot(assetsDir, result);
    if (!root) return result;
    const protectedIds = new Set([...(keepPinnedIds ?? []), ...(activeAssetIds ?? [])].map(nameKey));
    const files: FileEntry[] = [];
    for (const name of list(root, result)) {
      const file = path.join(root, name);
      const stat = safeEntry(file, root, result);
      if (stat?.isFile()) files.push({ path: file, stat });
    }
    files.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.path.localeCompare(b.path));
    let remaining = files.reduce((sum, file) => sum + file.stat.size, 0);
    const target = remaining > max ? Math.floor(max * 0.8) : max;
    for (const file of files) {
      const name = path.basename(file.path);
      if (file.stat.mtimeMs >= cutoff && remaining <= target) break;
      if (protectedIds.has(nameKey(name)) || protectedIds.has(nameKey(path.parse(name).name))) {
        result.skipped.push({ path: file.path, reason: '资产已固定或正被活跃任务引用' });
        continue;
      }
      result.candidates.push({ name, bytes: file.stat.size });
      result.reclaimableBytes += file.stat.size;
      if (dryRun) {
        remaining -= file.stat.size;
      } else {
        const before = result.freedBytes;
        remove(file.path, root, result, file.stat);
        remaining -= result.freedBytes - before;
      }
    }
    return result;
  }

  function maintainDatabase(dbPath: string, { hasActiveTasks }: { hasActiveTasks?: boolean | (() => boolean) } = {}) {
    const result = { ...notes(), checkpointed: false, vacuumed: false, beforeBytes: 0, afterBytes: 0, freedBytes: 0 };
    const file = path.resolve(service, dbPath);
    const isBusy = () => typeof hasActiveTasks === 'function' ? hasActiveTasks() : hasActiveTasks;
    if (isBusy()) {
      result.skipped.push({ path: file, reason: '有活跃任务' });
      return result;
    }
    const stat = safeEntry(file, service, result);
    if (!stat?.isFile() || stat.nlink !== 1 || path.relative(service, path.dirname(file)) !== '' ||
        !databaseName.test(file) || /^v1-tasks\./i.test(path.basename(file))) {
      result.skipped.push({ path: file, reason: '仅维护服务数据目录中的可写 SQLite 文件' });
      return result;
    }
    try {
      result.beforeBytes = result.afterBytes = databaseFootprint(file).totalBytes;
      const archive = withDatabase(file, true, (db) =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v1_tasks'").get());
      if (archive || isBusy()) {
        result.skipped.push({ path: file, reason: archive ? '历史归档库为只读' : '有活跃任务' });
        return result;
      }
      withDatabase(file, false, (db) => {
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint?.busy !== 0) {
          result.skipped.push({ path: file, reason: 'SQLite 检查点繁忙' });
          return;
        }
        result.checkpointed = true;
        const { pageCount, freelistCount, reclaimableBytes } = databaseStats(db);
        if (freelistCount / pageCount > vacuumMinRatio && reclaimableBytes > vacuumMinBytes) {
          if (isBusy()) {
            result.skipped.push({ path: file, reason: '有活跃任务' });
            return;
          }
          db.exec('VACUUM');
          result.vacuumed = true;
          if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) {
            result.skipped.push({ path: file, reason: 'VACUUM 后的 SQLite 检查点繁忙' });
          }
        }
      });
    } catch (error) {
      result.errors.push({ path: file, reason: message(error) });
    }
    try {
      result.afterBytes = databaseFootprint(file).totalBytes;
      result.freedBytes = Math.max(0, result.beforeBytes - result.afterBytes);
    } catch (error) {
      if (!missing(error)) result.errors.push({ path: file, reason: message(error) });
    }
    return result;
  }

  function runAutoMaintenance() {
    const result = { ...cleanupResult(), cleanedPartitions: [] as string[], remainingCacheBytes: 0 };
    const { profiles } = registry();
    const partitions = scannedPartitions(result, profiles);
    partitions.sort((a, b) => a.lastModified - b.lastModified || a.name.localeCompare(b.name));
    result.remainingCacheBytes = partitions.reduce((sum, p) => sum + p.cacheBytes, 0);
    for (const partition of partitions) {
      if (!partition.cacheBytes || (partition.cacheBytes <= partitionCacheMaxBytes &&
          result.remainingCacheBytes <= totalPartitionCacheMaxBytes)) continue;
      const dir = path.join(partitionsDir, partition.name);
      if (!safeEntry(dir, partitionsDir, result)?.isDirectory()) continue;
      const before = result.freedBytes;
      cleanPartition(dir, partition.name, result);
      const freed = result.freedBytes - before;
      result.remainingCacheBytes -= freed;
      if (freed) result.cleanedPartitions.push(partition.name);
    }
    return result;
  }

  return { inspect, cleanSafeCaches, cleanOrphanPartitions, cleanAssets, maintainDatabase, runAutoMaintenance };
}
