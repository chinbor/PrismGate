import fs from 'node:fs';
import path from 'node:path';
import {
  bundleDigest,
  codeFiles,
  isCodeManifest,
  safeFile,
  safeIconDataUrl,
  safeSvgDataUrl,
  validatePermissions,
  validatePrerequisites,
} from './code-bundle.js';
import { pair, parsePluginPackage } from './packages.js';
// @ts-expect-error SDK 校验模块没有独立的 .d.mts 声明
import { scanPluginSecurity, validateDeclarativeManifestFields, validatePluginKind } from '../../plugin-sdk/validation.mjs';

function declarativeFields(manifest: Record<string, any>) {
  return validateDeclarativeManifestFields(manifest);
}

export type DevPluginMount = {
  id: string;
  dir: string;
  item: Record<string, any>;
  isOfficialMatch: boolean;
  loadedAt: number;
};

export type ResolveDevPluginDirsOptions = {
  envValue?: string;
  configPath?: string;
  workspaceRoot?: string;
};

export type LoadDevPluginsOptions = ResolveDevPluginDirsOptions & {
  builtinProducts: readonly Record<string, any>[];
};

export type DevPluginWatcher = {
  close(): void;
  watchedIds(): string[];
};

export type DevPluginWatcherOptions = {
  debounceMs?: number;
};

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;
const DEV_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const IGNORED_CHILD_DIRS = new Set(['.git', 'node_modules']);
const WATCHED_EXT_RE = /\.(?:mjs|js|json|svg|md)$/i;
const IGNORED_TEMP_RE = /(?:\.tmp|\.bak|\.swp|\.swo|~)$/i;

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function cleanPublicUrl(raw: unknown): string | undefined {
  let s = '';
  if (typeof raw === 'string') s = raw.trim();
  else if (raw && typeof raw === 'object' && typeof (raw as any).url === 'string') {
    s = (raw as any).url.trim();
  }
  if (!s) return undefined;
  s = s.replace(/^git\+/, '').replace(/\.git$/, '');
  try {
    const u = new URL(s);
    if (['https:', 'http:'].includes(u.protocol) && !u.username && !u.password) {
      return u.toString();
    }
  } catch {}
  return undefined;
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPluginDir(dir: string): boolean {
  return (
    isRegularFile(path.join(dir, 'package.json')) &&
    isRegularFile(path.join(dir, 'prism-plugin.json'))
  );
}

function dedupeKey(realPath: string): string {
  return process.platform === 'win32' ? realPath.toLowerCase() : realPath;
}

function isInsideParent(parentReal: string, childReal: string): boolean {
  const parentNorm = dedupeKey(parentReal);
  const childNorm = dedupeKey(childReal);
  const prefix = parentNorm.endsWith(path.sep) ? parentNorm : parentNorm + path.sep;
  return childNorm.startsWith(prefix);
}

function parseEnvPluginPaths(envValue: string | undefined, baseDir: string): string[] {
  if (typeof envValue !== 'string' || !envValue.trim()) return [];
  // 仅按分号、逗号与换行分隔，绝不按冒号分隔以免误拆 Windows 盘符（如 C:\...）。
  return envValue
    .split(/[;,\r\n]+/)
    .map(stripQuotes)
    .filter(Boolean)
    .map((entry) => (path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(baseDir, entry)));
}

function parseConfigPluginPaths(options?: ResolveDevPluginDirsOptions): string[] {
  const isPackaged = Boolean((process as any).resourcesPath);
  let targetConfigPath: string | null = null;
  if (typeof options?.configPath === 'string' && options.configPath.trim()) {
    const candidate = path.resolve(options.configPath.trim());
    if (isRegularFile(candidate)) targetConfigPath = candidate;
  } else if (!isPackaged && typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim()) {
    const candidate = path.join(path.resolve(options.workspaceRoot.trim()), '.prismgate-dev.json');
    if (isRegularFile(candidate)) targetConfigPath = candidate;
  }
  if (!targetConfigPath) return [];

  try {
    const parsed = JSON.parse(fs.readFileSync(targetConfigPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.plugins)) {
      return [];
    }
    const configDir = path.dirname(targetConfigPath);
    return parsed.plugins
      .filter((item: unknown): item is string => typeof item === 'string')
      .map(stripQuotes)
      .filter(Boolean)
      .map((entry: string) =>
        path.isAbsolute(entry) ? path.resolve(entry) : path.resolve(configDir, entry),
      );
  } catch (err) {
    console.warn('[dev-plugins] 解析 .prismgate-dev.json 失败，已忽略:', targetConfigPath, (err as Error)?.message || err);
    return [];
  }
}

/**
 * 解析本地开发插件目录列表。
 * 安全底线：仅在显式提供 `PRISMGATE_DEV_PLUGINS` 或显式存在 `.prismgate-dev.json` 时加载，绝不自动扫描系统盘。
 * 顺序：先加载 `.prismgate-dev.json`，再加载 `PRISMGATE_DEV_PLUGINS`（同名 ID 时后者覆盖前者）。
 */
export function resolveDevPluginDirs(options?: ResolveDevPluginDirsOptions): string[] {
  const baseDir =
    typeof options?.workspaceRoot === 'string' && options.workspaceRoot.trim()
      ? path.resolve(options.workspaceRoot.trim())
      : process.cwd();

  const rawCandidates = [
    ...parseConfigPluginPaths(options),
    ...parseEnvPluginPaths(options?.envValue, baseDir),
  ];

  if (rawCandidates.length === 0) return [];

  const result: string[] = [];
  const seen = new Set<string>();
  const addDir = (realDir: string) => {
    const key = dedupeKey(realDir);
    if (seen.has(key)) return;
    seen.add(key);
    result.push(realDir);
  };

  for (const candidate of rawCandidates) {
    let realCandidate: string;
    try {
      if (!fs.statSync(candidate).isDirectory()) continue;
      realCandidate = fs.realpathSync(candidate);
    } catch {
      continue;
    }

    if (isPluginDir(realCandidate)) {
      addDir(realCandidate);
      continue;
    }

    // 父目录自动展开：仅向下扫描一层直接子目录，忽略 .git、node_modules 与符号链接越界。
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(realCandidate, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_CHILD_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      const childPath = path.join(realCandidate, entry.name);
      try {
        const realChild = fs.realpathSync(childPath);
        if (!isInsideParent(realCandidate, realChild)) continue;
        if (!fs.statSync(realChild).isDirectory()) continue;
        if (isPluginDir(realChild)) {
          addDir(realChild);
        }
      } catch {
        continue;
      }
    }
  }

  return result;
}

/**
 * 读取并校验单个本地开发插件目录，构造符合网关规范的 `DevPluginMount`。
 * 允许挂载官方插件独立仓库（id 命中 `builtinProducts`）与任意社区/个人插件仓库。
 */
export function readDevPluginDir(
  dir: string,
  builtinProducts: readonly Record<string, any>[],
): DevPluginMount {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw Error('本地开发插件目录无效');
  }
  const realDir = fs.realpathSync(dir);
  if (!fs.statSync(realDir).isDirectory()) {
    throw Error('本地开发插件路径不是目录');
  }

  const raw = pair(realDir);
  const pkg = JSON.parse(raw.package);
  const m = JSON.parse(raw.manifest);

  if (!pkg || typeof pkg !== 'object' || typeof pkg.name !== 'string' || !pkg.name.trim()) {
    throw Error('package.json 缺少有效的 name 字段');
  }
  if (!['prism-plugin.json', './prism-plugin.json'].includes(pkg.prismGate?.manifest)) {
    throw Error('package.json 缺少 prismGate.manifest 声明');
  }
  if (!m || typeof m !== 'object') {
    throw Error('prism-plugin.json 格式无效');
  }
  if (typeof m.id !== 'string' || !PLUGIN_ID_RE.test(m.id)) {
    throw Error('插件 id 格式无效');
  }
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.length > 48) {
    throw Error('插件 name 格式无效');
  }
  if (typeof m.version !== 'string' || !DEV_VERSION_RE.test(m.version.trim())) {
    throw Error('插件 version 格式无效');
  }
  const extension = validatePluginKind(m.pluginKind) !== 'provider';
  const parsed = extension ? parsePluginPackage(raw) : null;
  if (!extension && !isCodeManifest(m)) {
    throw Error('本地开发挂载仅支持代码插件（请检查 entry、adapter 和 accountDriver）');
  }

  const permissions = validatePermissions(m.permissions);
  const prerequisites = validatePrerequisites(m.prerequisites);
  const fileList = parsed && !parsed.codePlugin ? ['package.json', 'prism-plugin.json'] : codeFiles(pkg, m);

  const files: Record<string, string> = {};
  for (const name of fileList) {
    if (!safeFile(name)) throw Error('代码插件文件名无效: ' + name);
    const full = path.join(realDir, name);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 262144) {
      throw Error('代码插件文件无效或超过大小限制: ' + name);
    }
    const realFile = fs.realpathSync(full);
    if (!isInsideParent(realDir, realFile)) {
      throw Error('代码插件文件路径越界: ' + name);
    }
    files[name] = fs.readFileSync(realFile, 'utf8');
  }
  const bundleSha256 = bundleDigest(fileList, files);

  const builtinMatch = builtinProducts.find((p) => p && typeof p.id === 'string' && p.id === m.id) || null;
  const isOfficialMatch = Boolean(builtinMatch);

  if (parsed) {
    if (isOfficialMatch) throw Error('扩展不可覆盖内置产品');
    const securityReport = scanPluginSecurity(files, parsed);
    if (securityReport.level === 'block') throw Error('插件静态安全扫描未通过（高危拦截）');
    const item = { ...parsed, securityReport, bundleSha256, kind: 'dev', source: realDir,
      devMount: true, devDir: realDir, layer: 'dev' };
    return { id: m.id, dir: realDir, item, isOfficialMatch, loadedAt: Date.now() };
  }

  const service = isOfficialMatch
    ? String(builtinMatch!.service || m.service || m.id)
    : typeof m.service === 'string' && m.service.trim()
      ? m.service.trim()
      : m.id;

  const family =
    typeof m.family === 'string' && m.family.trim()
      ? m.family.trim()
      : builtinMatch?.family || '扩展平台';

  const summary =
    (typeof m.summary === 'string' && m.summary.trim()) ||
    (typeof m.usage?.summary === 'string' && m.usage.summary.trim()) ||
    (typeof pkg.description === 'string' && pkg.description.trim().slice(0, 400)) ||
    undefined;

  const notices: string[] = Array.isArray(m.notices)
    ? m.notices.filter((n: unknown): n is string => typeof n === 'string').map((s: string) => s.trim()).filter(Boolean)
    : typeof m.usage?.note === 'string' && m.usage.note.trim()
      ? [m.usage.note.trim()]
      : [];

  const riskNote = typeof m.riskNote === 'string' && m.riskNote.trim() ? m.riskNote.trim() : undefined;
  const license = typeof pkg.license === 'string' && pkg.license.trim() ? pkg.license.trim().slice(0, 64) : undefined;
  const repository = cleanPublicUrl(pkg.repository);
  const icon = safeSvgDataUrl(files['icon.svg'] ?? raw.icon) || safeIconDataUrl(raw.icon);
  const readme = typeof files['README.md'] === 'string' ? files['README.md'] : raw.readme;
  const changelog = raw.changelog;

  const item: Record<string, any> = {
    id: m.id,
    name: m.name.trim(),
    version: m.version.trim(),
    packageName: pkg.name.trim(),
    family,
    service,
    adapter: m.adapter,
    entry: m.entry,
    accountDriver: m.accountDriver ?? 'web',
    ...(m.mediaHosts !== undefined && { mediaHosts: validatePermissions({ network: m.mediaHosts })!.network }),
    ...declarativeFields(m),
    capabilities: m.capabilities,
    ...(summary ? { summary } : {}),
    ...(riskNote ? { riskNote } : {}),
    ...(notices.length ? { notices } : {}),
    ...(permissions ? { permissions } : {}),
    ...(prerequisites ? { prerequisites } : {}),
    codePlugin: true,
    fileList,
    ...(license ? { license } : {}),
    ...(repository ? { repository } : {}),
    ...(icon ? { icon } : {}),
    ...(readme ? { readme } : {}),
    ...(changelog ? { changelog } : {}),
    bundleSha256,
    kind: 'dev',
    source: realDir,
    devMount: true,
    devDir: realDir,
    layer: 'dev',
  };

  return {
    id: m.id,
    dir: realDir,
    item,
    isOfficialMatch,
    loadedAt: Date.now(),
  };
}

/**
 * 批量加载本地开发插件目录。
 * 单个目录损坏或校验失败时仅 `console.warn` 跳过，绝不阻塞网关启动。
 * 若存在同 ID 插件，后挂载项按顺序覆盖前项（`PRISMGATE_DEV_PLUGINS` 优先级高于 `.prismgate-dev.json`）。
 */
export function loadDevPlugins(options: LoadDevPluginsOptions): Map<string, DevPluginMount> {
  const dirs = resolveDevPluginDirs(options);
  const mounts = new Map<string, DevPluginMount>();
  for (const dir of dirs) {
    try {
      const mount = readDevPluginDir(dir, options.builtinProducts);
      mounts.set(mount.id, mount);
    } catch (err) {
      console.warn('[dev-plugins] 跳过无效开发插件目录:', dir, (err as Error)?.message || err);
    }
  }
  return mounts;
}

function normalizeWatchedFilename(filename: string | Buffer | null | undefined): string | null {
  if (filename === null || filename === undefined) return null;
  const normalized = String(filename).replace(/\\/g, '/').trim();
  if (!normalized) return null;
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (IGNORED_CHILD_DIRS.has(seg) || seg.startsWith('.')) return null;
  }
  const baseName = segments[segments.length - 1];
  if (IGNORED_TEMP_RE.test(baseName)) return null;
  if (!WATCHED_EXT_RE.test(baseName)) return null;
  return segments.join('/');
}

/**
 * 为本地开发挂载的插件目录建立防抖文件监听。
 * - Windows / macOS 启用 `recursive: true`，Linux 若底层不支持自动降级为非递归监听，绝不崩溃；
 * - 忽略 `.git`、`node_modules`、隐藏/临时文件与非源码扩展名；
 * - 按插件 ID 独立防抖（默认 300ms）触发 `onChange(id, filename)`。
 */
export function createDevPluginWatcher(
  mounts: Map<string, DevPluginMount>,
  onChange: (id: string, filename: string) => void | Promise<void>,
  options?: DevPluginWatcherOptions,
): DevPluginWatcher {
  const debounceMs =
    typeof options?.debounceMs === 'number' &&
    Number.isFinite(options.debounceMs) &&
    options.debounceMs >= 0
      ? options.debounceMs
      : 300;
  const watchers = new Map<string, fs.FSWatcher>();
  const timers = new Map<string, NodeJS.Timeout>();
  let closed = false;

  const wantRecursive = process.platform === 'win32' || process.platform === 'darwin';

  for (const [id, mount] of mounts.entries()) {
    const onFsEvent: fs.WatchListener<string> = (_eventType, rawFilename) => {
      if (closed) return;
      const file = normalizeWatchedFilename(rawFilename);
      if (!file) return;
      const prevTimer = timers.get(id);
      if (prevTimer) clearTimeout(prevTimer);
      const timer = setTimeout(() => {
        timers.delete(id);
        if (closed) return;
        Promise.resolve(onChange(id, file)).catch((err) => {
          console.warn(
            '[dev-plugins] 开发插件热重载回调失败:',
            id,
            (err as Error)?.message || err,
          );
        });
      }, debounceMs);
      timer.unref();
      timers.set(id, timer);
    };

    let watcher: fs.FSWatcher | null = null;
    try {
      watcher = fs.watch(mount.dir, { recursive: wantRecursive }, onFsEvent);
    } catch {
      try {
        watcher = fs.watch(mount.dir, { recursive: false }, onFsEvent);
      } catch (err) {
        console.warn(
          '[dev-plugins] 启动开发插件文件监听失败:',
          id,
          (err as Error)?.message || err,
        );
      }
    }

    if (watcher) {
      watcher.on('error', (err) => {
        console.warn(
          '[dev-plugins] 开发插件文件监听异常:',
          id,
          (err as Error)?.message || err,
        );
      });
      watchers.set(id, watcher);
    }
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const watcher of watchers.values()) {
        try {
          watcher.close();
        } catch {}
      }
      watchers.clear();
    },
    watchedIds() {
      return Array.from(watchers.keys());
    },
  };
}
