export type CorePluginCategory = 'workspace' | 'manage' | 'protocol' | 'system' | 'theme';

export type CorePluginItem = {
  id: string;
  name: string;
  description: string;
  category: CorePluginCategory;
  pageKey?: string;
  featureKey?: string;
  enabled: boolean;
  defaultEnabled: boolean;
  disableImpact?: string;
  configSchema?: any[];
  config?: Record<string, any>;
};

export type WorkspaceProfile = {
  id: string;
  name: string;
  description: string;
  enabledIds: string[];
};

export const CORE_PLUGIN_CATEGORY_LABELS: Record<CorePluginCategory, string> = {
  workspace: '工作区页面',
  manage: '管理页面',
  protocol: '协议扩展',
  system: '系统能力',
  theme: '外观主题',
};

export const ALWAYS_ON_PAGE_KEYS = new Set<string>(['plugins', 'settings']);

export type CoreViewGroup = 'workspace' | 'manage';

export type CoreViewDescriptor = {
  pageKey: string;
  index: number;
  title: string;
  glyph: number;
  group: CoreViewGroup;
  aliases?: readonly string[];
};

/**
 * 核心视图声明表：语义化 pageKey 与宿主数字索引的唯一对照源。
 * 工作台侧边栏、命令面板与启动页均按此表导航，避免散落硬编码页码。
 */
export const CORE_VIEW_REGISTRY: readonly CoreViewDescriptor[] = [
  { pageKey: 'overview', index: 0, title: '概览', glyph: 16, group: 'workspace' },
  { pageKey: 'plugins', index: 1, title: '插件', glyph: 0, group: 'workspace' },
  { pageKey: 'route', index: 2, title: '路由策略', glyph: 21, group: 'workspace', aliases: ['routes'] },
  { pageKey: 'tasks', index: 3, title: '任务与作品', glyph: 2, group: 'workspace' },
  { pageKey: 'usage', index: 4, title: '用量统计', glyph: 14, group: 'manage', aliases: ['stats'] },
  { pageKey: 'keys', index: 5, title: 'API 接入', glyph: 15, group: 'manage', aliases: ['access'] },
  { pageKey: 'settings', index: 6, title: '设置', glyph: 3, group: 'manage' },
  { pageKey: 'playground', index: 7, title: '演练场', glyph: 20, group: 'workspace' },
  { pageKey: 'mcp', index: 8, title: 'MCP 服务', glyph: 22, group: 'manage' },
];

const PAGE_KEY_ALIASES: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const view of CORE_VIEW_REGISTRY) {
    map[view.pageKey] = view.pageKey;
    for (const alias of view.aliases || []) map[alias] = view.pageKey;
  }
  return map;
})();

export function canonicalizePageKey(pageKey: string): string {
  const raw = String(pageKey || '').trim();
  return PAGE_KEY_ALIASES[raw] || raw;
}

export function resolvePageKeyByIndex(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0) return undefined;
  return CORE_VIEW_REGISTRY.find((view) => view.index === index)?.pageKey;
}

export function resolveIndexByPageKey(pageKey: string): number {
  const canonical = canonicalizePageKey(pageKey);
  const found = CORE_VIEW_REGISTRY.find((view) => view.pageKey === canonical);
  return found ? found.index : -1;
}

export function resolveCoreView(pageKey: string): CoreViewDescriptor | undefined {
  const canonical = canonicalizePageKey(pageKey);
  return CORE_VIEW_REGISTRY.find((view) => view.pageKey === canonical);
}

const SIDEBAR_GROUP_ORDER: Record<CoreViewGroup, readonly string[]> = {
  workspace: ['overview', 'plugins', 'playground', 'route', 'tasks'],
  manage: ['usage', 'keys', 'mcp', 'settings'],
};

export function listCoreViewsByGroup(group: CoreViewGroup): CoreViewDescriptor[] {
  const order = SIDEBAR_GROUP_ORDER[group];
  return order
    .map((pageKey) => CORE_VIEW_REGISTRY.find((view) => view.pageKey === pageKey))
    .filter((view): view is CoreViewDescriptor => Boolean(view));
}

/**
 * 页面 Key 到内置核心插件 ID 的映射。
 * 同时兼容 `stats`/`usage`、`access`/`keys` 与 `routes`/`route` 命名约定。
 */
export const PAGE_TO_CORE_PLUGIN: Record<string, string> = {
  overview: 'core.overview',
  playground: 'core.playground',
  route: 'core.routes',
  routes: 'core.routes',
  tasks: 'core.tasks',
  stats: 'core.analytics',
  usage: 'core.analytics',
  access: 'core.access',
  keys: 'core.access',
  mcp: 'core.mcp',
};

/**
 * 前端内置插件元信息兜底常量（对齐 9 项物理内置插件）。
 * 在后端 `catalog.corePlugins` 尚未加载或字段缺失时默认全部启用，保证零闪烁与 100% 向后兼容。
 */
export const DEFAULT_CORE_PLUGINS: CorePluginItem[] = [
  {
    id: 'core.overview',
    name: '概览',
    description: '查看网关在线状态、可用账号数、近期任务与本地接口入口',
    category: 'workspace',
    pageKey: 'overview',
    disableImpact: '关闭后隐藏侧边栏「概览」入口，启动默认页自动切换至「插件」',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.playground',
    name: '演练场',
    description: '在独立调试台直接测试对话、图像、视频与音频模型响应',
    category: 'workspace',
    pageKey: 'playground',
    disableImpact: '关闭后隐藏侧边栏「演练场」调试页，不影响模型试运行弹窗与网关接口',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.routes',
    name: '路由策略',
    description: '配置模型路由组、优先级、固定首项与会话粘性策略',
    category: 'workspace',
    pageKey: 'route',
    disableImpact: '关闭后隐藏「路由策略」管理入口，已保存的路由组仍继续生效',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.tasks',
    name: '任务与作品',
    description: '实时跟踪生成任务进度、查询结果详情及只读连接旧版作品库',
    category: 'workspace',
    pageKey: 'tasks',
    disableImpact: '关闭后隐藏「任务与作品」页面并暂停任务轮询，历史记录不会删除',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.analytics',
    name: '用量统计',
    description: '按时间维度统计各网关、模型与账号的调用量与成功率',
    category: 'manage',
    pageKey: 'usage',
    disableImpact: '关闭后隐藏「用量统计」页面，底层调用统计数据仍照常记录',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.access',
    name: 'API 接入',
    description: '签发与撤销本机子密钥，管理外部应用接入地址',
    category: 'manage',
    pageKey: 'keys',
    disableImpact: '关闭后隐藏「API 接入」管理页，已签发的子密钥仍可继续调用',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.mcp',
    name: 'MCP 服务',
    description: '对外提供 Model Context Protocol 工具调用与客户端配置示例',
    category: 'protocol',
    pageKey: 'mcp',
    disableImpact: '关闭后隐藏「MCP 服务」配置页并停用 MCP 协议桥接入口',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.storage',
    name: '存储治理',
    description: '在设置中提供分区缓存、孤儿分区、生成资产与数据库优化工具',
    category: 'system',
    featureKey: 'storage',
    disableImpact: '关闭后隐藏设置中的存储空间治理面板并停用后台自动缓存清理',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.backup',
    name: '备份与迁移',
    description: '在设置中管理非敏感配置安全备份与一键恢复',
    category: 'system',
    featureKey: 'backup',
    disableImpact: '关闭后隐藏设置中的「备份与迁移」分类，已有备份文件保持原样',
    enabled: true,
    defaultEnabled: true,
  },
];

export const DEFAULT_WORKSPACE_PROFILES: WorkspaceProfile[] = [
  {
    id: 'full',
    name: '全能创作工作台',
    description: '开启全部工作区页面、演练场与系统能力，适合日常完整使用',
    enabledIds: DEFAULT_CORE_PLUGINS.map((item) => item.id),
  },
  {
    id: 'gateway',
    name: '极简纯网关',
    description: '仅保留概览、路由策略、API 接入与 MCP 服务，专注接口转发',
    enabledIds: ['core.overview', 'core.routes', 'core.access', 'core.mcp'],
  },
  {
    id: 'creator',
    name: '多模态创作台',
    description: '聚焦概览、演练场、任务与作品、用量统计与存储备份',
    enabledIds: ['core.overview', 'core.playground', 'core.tasks', 'core.analytics', 'core.storage', 'core.backup'],
  },
  {
    id: 'developer',
    name: '调试与协议台',
    description: '聚焦概览、演练场、路由策略、API 接入与 MCP 协议调试',
    enabledIds: ['core.overview', 'core.playground', 'core.routes', 'core.access', 'core.mcp'],
  },
];

export function resolveCorePlugins(corePlugins?: CorePluginItem[]): CorePluginItem[] {
  if (!Array.isArray(corePlugins) || corePlugins.length === 0) {
    return DEFAULT_CORE_PLUGINS;
  }
  return corePlugins;
}

export function resolveWorkspaceProfiles(workspaceProfiles?: WorkspaceProfile[]): WorkspaceProfile[] {
  if (!Array.isArray(workspaceProfiles) || workspaceProfiles.length === 0) {
    return DEFAULT_WORKSPACE_PROFILES;
  }
  return workspaceProfiles;
}

export type WorkbenchState = {
  corePlugins: CorePluginItem[];
  isCoreEnabled: (id: string) => boolean;
  isPageEnabled: (pageKey: string) => boolean;
  enabledPageKeys: Set<string>;
  activeProfileId: (workspaceProfiles?: WorkspaceProfile[]) => string | null;
};

export function resolveWorkbenchState(corePlugins?: CorePluginItem[]): WorkbenchState {
  const list = resolveCorePlugins(corePlugins);
  const byId = new Map<string, CorePluginItem>();
  for (const item of list) {
    if (item?.id) byId.set(item.id, item);
  }

  const isCoreEnabled = (id: string): boolean => {
    const found = byId.get(id);
    if (!found) return true;
    return found.enabled !== false;
  };

  const isPageEnabled = (pageKey: string): boolean => {
    const canonical = canonicalizePageKey(pageKey);
    if (ALWAYS_ON_PAGE_KEYS.has(canonical)) return true;
    const mappedId = PAGE_TO_CORE_PLUGIN[canonical] || PAGE_TO_CORE_PLUGIN[pageKey];
    if (!mappedId) return true;
    return isCoreEnabled(mappedId);
  };

  const enabledPageKeys = new Set<string>(ALWAYS_ON_PAGE_KEYS);
  for (const pageKey of Object.keys(PAGE_TO_CORE_PLUGIN)) {
    if (isPageEnabled(pageKey)) enabledPageKeys.add(pageKey);
  }
  for (const item of list) {
    if (item.pageKey && item.enabled !== false) {
      enabledPageKeys.add(item.pageKey);
    }
  }

  const enabledIdsSet = new Set<string>(
    list.filter((item) => item.enabled !== false).map((item) => item.id),
  );

  const activeProfileId = (workspaceProfiles?: WorkspaceProfile[]): string | null => {
    const profiles = resolveWorkspaceProfiles(workspaceProfiles);
    for (const profile of profiles) {
      const target = new Set<string>(Array.isArray(profile.enabledIds) ? profile.enabledIds : []);
      if (target.size !== enabledIdsSet.size) continue;
      let exact = true;
      for (const id of target) {
        if (!enabledIdsSet.has(id)) {
          exact = false;
          break;
        }
      }
      if (exact) return profile.id;
    }
    return null;
  };

  return {
    corePlugins: list,
    isCoreEnabled,
    isPageEnabled,
    enabledPageKeys,
    activeProfileId,
  };
}
