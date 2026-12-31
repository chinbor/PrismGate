export type CorePluginCategory = 'workspace' | 'manage' | 'system' | 'theme';

export type CorePluginItem = {
  id: string;
  name: string;
  description: string;
  category: CorePluginCategory;
  pageKey?: string;
  featureKey?: string;
  enabled: boolean;
  defaultEnabled: boolean;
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
  system: '系统能力',
  theme: '外观主题',
};

export const ALWAYS_ON_PAGE_KEYS = new Set<string>(['plugins', 'settings']);

/**
 * 页面 Key 到内置核心插件 ID 的映射。
 * 同时兼容 `stats`/`usage` 与 `access`/`keys` 两种命名约定。
 */
export const PAGE_TO_CORE_PLUGIN: Record<string, string> = {
  overview: 'core.overview',
  route: 'core.routes',
  tasks: 'core.tasks',
  stats: 'core.analytics',
  usage: 'core.analytics',
  access: 'core.access',
  keys: 'core.access',
};

/**
 * 前端内置插件元信息兜底常量。
 * 在后端 `catalog.corePlugins` 尚未加载或字段缺失时默认全部启用，保证零闪烁与 100% 向后兼容。
 */
export const DEFAULT_CORE_PLUGINS: CorePluginItem[] = [
  {
    id: 'core.overview',
    name: '概览',
    description: '查看网关在线状态、可用账号数、近期任务与本地接口入口',
    category: 'workspace',
    pageKey: 'overview',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.routes',
    name: '路由策略',
    description: '配置模型路由组、优先级、固定首项与会话粘性策略',
    category: 'workspace',
    pageKey: 'route',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.tasks',
    name: '任务与作品',
    description: '实时跟踪生成任务进度、查询结果详情及只读连接旧版作品库',
    category: 'workspace',
    pageKey: 'tasks',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.analytics',
    name: '用量统计',
    description: '按时间维度统计各网关、模型与账号的调用量与成功率',
    category: 'manage',
    pageKey: 'usage',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.access',
    name: 'API 接入',
    description: '签发与撤销本机子密钥，管理外部应用接入地址',
    category: 'manage',
    pageKey: 'keys',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.storage',
    name: '存储治理',
    description: '在设置中提供分区缓存、孤儿分区、生成资产与数据库优化工具',
    category: 'system',
    featureKey: 'storage',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.mcp',
    name: 'MCP 服务',
    description: '对外提供 Model Context Protocol 工具调用能力',
    category: 'system',
    featureKey: 'mcp',
    enabled: true,
    defaultEnabled: true,
  },
  {
    id: 'core.themes',
    name: '默认双主题',
    description: '在顶栏提供深色、浅色与跟随系统外观快速切换入口',
    category: 'theme',
    featureKey: 'themes',
    enabled: true,
    defaultEnabled: true,
  },
];

export const DEFAULT_WORKSPACE_PROFILES: WorkspaceProfile[] = [
  {
    id: 'full',
    name: '全能创作工作台',
    description: '开启全部工作区页面与系统能力，适合日常完整使用',
    enabledIds: DEFAULT_CORE_PLUGINS.map((item) => item.id),
  },
  {
    id: 'gateway',
    name: '极简纯网关',
    description: '仅保留概览、路由策略、API 接入、MCP 与主题切换',
    enabledIds: ['core.overview', 'core.routes', 'core.access', 'core.mcp', 'core.themes'],
  },
  {
    id: 'creator',
    name: '多模态创作台',
    description: '聚焦概览、路由策略、任务与作品、用量统计与主题切换',
    enabledIds: ['core.overview', 'core.routes', 'core.tasks', 'core.analytics', 'core.themes'],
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
    if (ALWAYS_ON_PAGE_KEYS.has(pageKey)) return true;
    const mappedId = PAGE_TO_CORE_PLUGIN[pageKey];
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
