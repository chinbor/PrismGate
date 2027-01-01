import type { ContributionSummary, ResolvedContributions } from '../../plugin-sdk/index.js';
// @ts-expect-error SDK 校验模块没有独立的 .d.mts 声明
import { pluginSettings } from '../../plugin-sdk/validation.mjs';

export type PluginLayer = 'dev' | 'override' | 'installed' | 'builtin';

export type PluginRecord = {
  current: Record<string, any>;
  previous?: Record<string, any> | null;
  enabled?: boolean;
};

export type CatalogViewInput = {
  builtins: readonly Record<string, any>[];
  installed?: Record<string, PluginRecord> | readonly PluginRecord[];
  overrides?: Record<string, PluginRecord> | readonly PluginRecord[];
  devMounts?: Record<string, PluginRecord> | readonly PluginRecord[];
  removedBuiltins?: ReadonlySet<string> | readonly string[];
};

export type ResolvedPluginEntry = {
  id: string;
  layer: PluginLayer;
  manifest: Record<string, any>;
  record: PluginRecord | null;
  builtin: Record<string, any> | null;
  officialOverride: boolean;
  builtinVersion?: string;
  enabled: boolean;
};

export type ResolvedCatalogView = {
  products: Record<string, any>[];
  installed: PluginRecord[];
  overrides: (PluginRecord & { id: string; builtinVersion?: string })[];
  entries: ResolvedPluginEntry[];
  byId: ReadonlyMap<string, ResolvedPluginEntry>;
};

export const OFFICIAL_PLUGIN_PREFIX = '@prismgate/plugin-';

/** 投影只返回公开声明，绝不把运行时配置或账号记录带入贡献目录。 */
export function resolveContributions(manifest: Record<string, any>): ResolvedContributions {
  const { contributes = {}, panel, theme, middleware } = manifest;
  const views = [...(contributes.views ?? [])];
  if (panel && !views.some(view => view.id === manifest.id)) {
    views.push({
      id: manifest.id, title: panel.label, placement: panel.group ?? 'extensions', order: panel.order ?? 100,
      ...(panel.icon && { icon: panel.icon }),
    });
  }
  return {
    views,
    commands: contributes.commands ?? [],
    settings: pluginSettings(manifest),
    events: contributes.events ?? [],
    mediaResolvers: [...new Set<string>([...(manifest.mediaHosts ?? []), ...(contributes.mediaResolvers ?? [])])],
    themes: theme ? [theme] : [],
    middleware: middleware ? [middleware] : [],
  };
}

type CatalogEntry = Pick<ResolvedPluginEntry, 'id' | 'manifest' | 'enabled'>;

export function resolveDependencies(entries: readonly CatalogEntry[]) {
  const active = entries.filter(entry => entry.enabled !== false);
  const provided = new Set(active.flatMap(({ id, manifest }) => [id, ...(manifest.provides ?? [])]));
  const missingDependencies: string[] = [];
  for (const { id, manifest } of active) {
    for (const name of manifest.requires ?? []) {
      if (!provided.has(name)) missingDependencies.push(`插件「${id}」缺少依赖「${name}」，请安装或启用对应插件`);
    }
  }
  return { missingDependencies };
}

export function contributionSummary(entries: readonly CatalogEntry[]): ContributionSummary {
  return {
    contributions: entries.filter(entry => entry.enabled !== false)
      .map(({ id, manifest }) => ({ pluginId: id, ...resolveContributions(manifest) })),
    ...resolveDependencies(entries),
  };
}
const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;

/**
 * 校验某个包是否具备覆盖指定内置插件的官方热覆盖资格。
 * 仅允许 `@prismgate/plugin-<id>` 官方作用域包覆盖同 ID 内置插件。
 */
export function isOfficialOverridePackage(
  pkgName: unknown,
  id: unknown,
  builtinIds: readonly string[] | ReadonlySet<string>,
): boolean {
  if (typeof pkgName !== 'string' || typeof id !== 'string') return false;
  if (!PLUGIN_ID_RE.test(id)) return false;
  const hasBuiltin = Array.isArray(builtinIds)
    ? builtinIds.includes(id)
    : (builtinIds as ReadonlySet<string>).has(id);
  if (!hasBuiltin) return false;
  return pkgName === OFFICIAL_PLUGIN_PREFIX + id;
}

function normalizeRecordMap(
  input?: Record<string, PluginRecord> | readonly PluginRecord[],
): Map<string, PluginRecord> {
  const out = new Map<string, PluginRecord>();
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const rec of input) {
      const id = rec?.current?.id;
      if (typeof id === 'string' && id) out.set(id, rec);
    }
    return out;
  }
  for (const [key, rec] of Object.entries(input)) {
    if (!rec || typeof rec !== 'object' || !rec.current || typeof rec.current !== 'object') continue;
    const id = typeof rec.current.id === 'string' && rec.current.id ? rec.current.id : key;
    if (id) out.set(id, rec);
  }
  return out;
}

/**
 * 按 `dev > override > installed > builtin` 四层优先级栈解析统一目录视图。
 * - `products`：随包内置插件与官方本地开发挂载 / 合法官方热覆盖合并后的视图；
 * - `installed`：社区/扩展插件列表（包含社区本地开发挂载，同 ID 时 dev 覆盖 installed 且不重复，绝不包含内置插件 ID）；
 * - `overrides`：当前生效的官方热覆盖记录列表；
 * - `entries` / `byId`：四层优先级栈的统一只读寻址索引。
 */
export function resolveCatalogView({
  builtins,
  installed,
  overrides,
  devMounts,
  removedBuiltins,
}: CatalogViewInput): ResolvedCatalogView {
  const builtinMap = new Map<string, Record<string, any>>();
  for (const item of builtins) {
    if (item && typeof item.id === 'string' && item.id) {
      builtinMap.set(item.id, item);
    }
  }
  const builtinIds = new Set(builtinMap.keys());
  const removedSet = new Set<string>(removedBuiltins ? Array.from(removedBuiltins) : []);

  const rawInstalled = normalizeRecordMap(installed);
  const rawOverrides = normalizeRecordMap(overrides);
  const rawDevMounts = normalizeRecordMap(devMounts);

  // 兼容将 officialOverride 存在 installed 表中的情况，统一归入 override 层。
  const effectiveOverrides = new Map<string, PluginRecord>();
  for (const [id, rec] of rawInstalled.entries()) {
    if (
      rec.current?.officialOverride === true &&
      isOfficialOverridePackage(rec.current?.packageName, id, builtinIds)
    ) {
      effectiveOverrides.set(id, rec);
    }
  }
  for (const [id, rec] of rawOverrides.entries()) {
    if (isOfficialOverridePackage(rec.current?.packageName, id, builtinIds)) {
      effectiveOverrides.set(id, rec);
    }
  }

  const byId = new Map<string, ResolvedPluginEntry>();
  const products: Record<string, any>[] = [];
  const activeOverrides: (PluginRecord & { id: string; builtinVersion?: string })[] = [];

  for (const builtin of builtins) {
    const id = String(builtin.id);
    const devRec = rawDevMounts.get(id);
    const devActive = Boolean(devRec && devRec.enabled !== false);
    const overrideRec = effectiveOverrides.get(id);
    const overrideActive = Boolean(overrideRec && overrideRec.enabled !== false);
    if (devRec && devActive) {
      const merged = {
        ...builtin,
        ...devRec.current,
        id: builtin.id,
        service: builtin.service,
        officialOverride: false,
        devMount: true,
        devDir: devRec.current.devDir ?? devRec.current.source,
        builtinVersion: builtin.version,
        layer: 'dev' as const,
      };
      products.push(merged);
      byId.set(id, {
        id,
        layer: 'dev',
        manifest: merged,
        record: devRec,
        builtin,
        officialOverride: false,
        builtinVersion: builtin.version,
        enabled: true,
      });
    } else if (removedSet.has(id)) {
      continue;
    } else if (overrideRec && overrideActive) {
      const merged = {
        ...builtin,
        ...overrideRec.current,
        id: builtin.id,
        service: builtin.service,
        officialOverride: true,
        builtinVersion: builtin.version,
        layer: 'override' as const,
      };
      products.push(merged);
      activeOverrides.push({
        ...overrideRec,
        id,
        builtinVersion: builtin.version,
      });
      byId.set(id, {
        id,
        layer: 'override',
        manifest: merged,
        record: overrideRec,
        builtin,
        officialOverride: true,
        builtinVersion: builtin.version,
        enabled: true,
      });
    } else {
      const copy = { ...builtin };
      products.push(copy);
      byId.set(id, {
        id,
        layer: 'builtin',
        manifest: copy,
        record: null,
        builtin,
        officialOverride: false,
        builtinVersion: builtin.version,
        enabled: true,
      });
    }
  }

  const installedList: PluginRecord[] = [];
  const seenCommunityIds = new Set<string>();
  for (const [id, rec] of rawDevMounts.entries()) {
    if (builtinIds.has(id) || rec.enabled === false) continue;
    const devManifest = {
      ...rec.current,
      devMount: true,
      devDir: rec.current.devDir ?? rec.current.source,
      layer: 'dev' as const,
    };
    const devRecord: PluginRecord = {
      ...rec,
      current: devManifest,
      enabled: true,
    };
    installedList.push(devRecord);
    seenCommunityIds.add(id);
    byId.set(id, {
      id,
      layer: 'dev',
      manifest: devManifest,
      record: devRecord,
      builtin: null,
      officialOverride: false,
      enabled: true,
    });
  }
  for (const [id, rec] of rawInstalled.entries()) {
    // 社区插件不得占用内置插件 ID；同 ID 已被 dev 挂载时以 dev 为准，避免重复条目。
    if (builtinIds.has(id) || seenCommunityIds.has(id)) continue;
    installedList.push(rec);
    byId.set(id, {
      id,
      layer: 'installed',
      manifest: rec.current,
      record: rec,
      builtin: null,
      officialOverride: false,
      enabled: rec.enabled !== false,
    });
  }

  return {
    products,
    installed: installedList,
    overrides: activeOverrides,
    entries: Array.from(byId.values()),
    byId,
  };
}

/**
 * 只读统一插件寻址注册表（优先级栈：`dev > override > installed > builtin`）。
 */
export class PluginRegistry {
  private readonly view: ResolvedCatalogView;

  constructor(input: CatalogViewInput) {
    this.view = resolveCatalogView(input);
  }

  resolve(id: string): ResolvedPluginEntry | null {
    return this.view.byId.get(id) ?? null;
  }

  has(id: string): boolean {
    return this.view.byId.has(id);
  }

  getLayer(id: string): PluginLayer | null {
    return this.view.byId.get(id)?.layer ?? null;
  }

  isBuiltin(id: string): boolean {
    const entry = this.view.byId.get(id);
    return Boolean(entry?.builtin);
  }

  isOverridden(id: string): boolean {
    return this.view.byId.get(id)?.layer === 'override';
  }

  list(): readonly ResolvedPluginEntry[] {
    return this.view.entries;
  }

  catalogView(): ResolvedCatalogView {
    return this.view;
  }
}

export function createPluginRegistry(input: CatalogViewInput): PluginRegistry {
  return new PluginRegistry(input);
}

/**
 * 单一有效注册表寻址：仅返回当前启用且可路由的插件条目。
 */
export function resolveEffectivePlugin(
  registry: PluginRegistry,
  id: string,
): ResolvedPluginEntry | null {
  const entry = registry.resolve(id);
  if (!entry || entry.enabled === false) return null;
  return entry;
}

export function isPluginEffectivelyAvailable(registry: PluginRegistry, id: string): boolean {
  return resolveEffectivePlugin(registry, id) !== null;
}

/**
 * Canary 自检计划：握手后只调用无副作用的 status。
 */
export function canaryStatusPlan(registry: PluginRegistry, id: string): {
  id: string;
  handshake: true;
  method: 'status';
} | null {
  const entry = resolveEffectivePlugin(registry, id);
  if (!entry) return null;
  return { id: entry.id, handshake: true, method: 'status' };
}
