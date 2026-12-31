export type CorePluginCategory = 'workspace' | 'manage' | 'system' | 'theme';

export type TabContribution = {
  id: string;
  pageKey: string;
  group: 'workspace' | 'manage';
  label: string;
  order: number;
};

export type ThemeContribution = {
  id: string;
  name: string;
  mode: 'dark' | 'light';
  builtin?: boolean;
  tokens?: Record<string, string>;
};

export type CommandContribution = {
  id: string;
  title: string;
  section: string;
  pageKey?: string;
};

export type HookStage = 'pre-route' | 'post-generate' | 'on-task-error';

export type HookHandler<T = any> = (ctx: T, next: () => Promise<T> | T) => Promise<T> | T;

export type PluginContext = {
  registerTab: (tab: TabContribution) => () => void;
  registerTheme: (theme: ThemeContribution) => () => void;
  registerCommand: (command: CommandContribution) => () => void;
  hook: <T = any>(stage: HookStage, handler: HookHandler<T>) => () => void;
  onDispose: (fn: () => void) => () => void;
};

export type CorePluginDefinition = {
  id: string;
  name: string;
  description: string;
  category: CorePluginCategory;
  pageKey?: string;
  featureKey?: string;
  defaultEnabled: boolean;
  apply: (ctx: PluginContext) => void;
};

export type CorePluginState = {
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

export type PluginKernel = {
  mount: (def: CorePluginDefinition) => void;
  unmount: (id: string) => boolean;
  isMounted: (id: string) => boolean;
  listTabs: () => TabContribution[];
  listThemes: () => ThemeContribution[];
  listCommands: () => CommandContribution[];
  runHook: <T>(stage: HookStage, payload: T) => Promise<T>;
  disposeAll: () => void;
};

type ScopedEntry<T> = {
  pluginId: string;
  value: T;
};

type PluginScope = {
  id: string;
  disposers: Array<() => void>;
};

function makeIdempotent(fn: () => void): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    fn();
  };
}

export function createPluginKernel(): PluginKernel {
  const scopes = new Map<string, PluginScope>();
  const tabs: Array<ScopedEntry<TabContribution>> = [];
  const themes: Array<ScopedEntry<ThemeContribution>> = [];
  const commands: Array<ScopedEntry<CommandContribution>> = [];
  const hooks = new Map<HookStage, Array<ScopedEntry<HookHandler<any>>>>([
    ['pre-route', []],
    ['post-generate', []],
    ['on-task-error', []],
  ]);

  function removeFromList<T>(list: T[], item: T) {
    const idx = list.indexOf(item);
    if (idx >= 0) list.splice(idx, 1);
  }

  function unmount(id: string): boolean {
    const scope = scopes.get(id);
    if (!scope) return false;
    scopes.delete(id);
    for (let i = scope.disposers.length - 1; i >= 0; i--) {
      try {
        scope.disposers[i]();
      } catch {
        // 保证其余清理回调继续执行，避免资源泄漏
      }
    }
    scope.disposers.length = 0;
    return true;
  }

  function mount(def: CorePluginDefinition): void {
    if (scopes.has(def.id)) {
      unmount(def.id);
    }
    const scope: PluginScope = { id: def.id, disposers: [] };
    scopes.set(def.id, scope);

    const ctx: PluginContext = {
      registerTab(tab) {
        const entry: ScopedEntry<TabContribution> = { pluginId: def.id, value: { ...tab } };
        tabs.push(entry);
        const dispose = makeIdempotent(() => removeFromList(tabs, entry));
        scope.disposers.push(dispose);
        return dispose;
      },
      registerTheme(theme) {
        const entry: ScopedEntry<ThemeContribution> = {
          pluginId: def.id,
          value: theme.tokens ? { ...theme, tokens: { ...theme.tokens } } : { ...theme },
        };
        themes.push(entry);
        const dispose = makeIdempotent(() => removeFromList(themes, entry));
        scope.disposers.push(dispose);
        return dispose;
      },
      registerCommand(command) {
        const entry: ScopedEntry<CommandContribution> = { pluginId: def.id, value: { ...command } };
        commands.push(entry);
        const dispose = makeIdempotent(() => removeFromList(commands, entry));
        scope.disposers.push(dispose);
        return dispose;
      },
      hook<T = any>(stage: HookStage, handler: HookHandler<T>) {
        let bucket = hooks.get(stage);
        if (!bucket) {
          bucket = [];
          hooks.set(stage, bucket);
        }
        const entry: ScopedEntry<HookHandler<any>> = { pluginId: def.id, value: handler };
        bucket.push(entry);
        const targetBucket = bucket;
        const dispose = makeIdempotent(() => removeFromList(targetBucket, entry));
        scope.disposers.push(dispose);
        return dispose;
      },
      onDispose(fn) {
        const dispose = makeIdempotent(fn);
        scope.disposers.push(dispose);
        return dispose;
      },
    };

    try {
      def.apply(ctx);
    } catch (error) {
      unmount(def.id);
      throw error;
    }
  }

  function isMounted(id: string): boolean {
    return scopes.has(id);
  }

  function listTabs(): TabContribution[] {
    return tabs.map((item) => ({ ...item.value })).sort((a, b) => a.order - b.order);
  }

  function listThemes(): ThemeContribution[] {
    return themes.map((item) =>
      item.value.tokens
        ? { ...item.value, tokens: { ...item.value.tokens } }
        : { ...item.value },
    );
  }

  function listCommands(): CommandContribution[] {
    return commands.map((item) => ({ ...item.value }));
  }

  async function runHook<T>(stage: HookStage, payload: T): Promise<T> {
    const stack = [...(hooks.get(stage) || [])];
    let current = payload;
    const dispatch = async (index: number): Promise<T> => {
      if (index >= stack.length) return current;
      const entry = stack[index];
      let nextCalled = false;
      const next = async (): Promise<T> => {
        if (nextCalled) throw new Error('Hook next() called multiple times');
        nextCalled = true;
        return dispatch(index + 1);
      };
      const result = await entry.value(current, next);
      if (result !== undefined) {
        current = result;
      }
      return current;
    };
    return dispatch(0);
  }

  function disposeAll(): void {
    const ids = [...scopes.keys()].reverse();
    for (const id of ids) {
      unmount(id);
    }
  }

  return {
    mount,
    unmount,
    isMounted,
    listTabs,
    listThemes,
    listCommands,
    runHook,
    disposeAll,
  };
}

export const CORE_PLUGINS: readonly CorePluginDefinition[] = [
  {
    id: 'core.overview',
    name: '概览',
    description: '工作台首页：展示运行状态、网关地址、可用账号概览与近期任务。',
    category: 'workspace',
    pageKey: 'overview',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({
        id: 'core.overview',
        pageKey: 'overview',
        group: 'workspace',
        label: '概览',
        order: 0,
      });
      ctx.registerCommand({
        id: 'nav.overview',
        title: '打开概览',
        section: '工作区',
        pageKey: 'overview',
      });
    },
  },
  {
    id: 'core.routes',
    name: '路由策略',
    description: '配置多模型容灾队列、优先级回退与路由预检。',
    category: 'workspace',
    pageKey: 'route',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({
        id: 'core.routes',
        pageKey: 'route',
        group: 'workspace',
        label: '路由策略',
        order: 20,
      });
      ctx.registerCommand({
        id: 'nav.route',
        title: '打开路由策略',
        section: '工作区',
        pageKey: 'route',
      });
    },
  },
  {
    id: 'core.tasks',
    name: '任务与作品',
    description: '查看历史生成任务、全模态媒体预览（图/音/视频/文本）与作品归档。',
    category: 'workspace',
    pageKey: 'tasks',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({
        id: 'core.tasks',
        pageKey: 'tasks',
        group: 'workspace',
        label: '任务与作品',
        order: 30,
      });
      ctx.registerCommand({
        id: 'nav.tasks',
        title: '打开任务与作品',
        section: '工作区',
        pageKey: 'tasks',
      });
    },
  },
  {
    id: 'core.analytics',
    name: '用量统计',
    description: '按时间维度统计各模型调用次数、成功率与平均耗时分布。',
    category: 'manage',
    pageKey: 'stats',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({
        id: 'core.analytics',
        pageKey: 'stats',
        group: 'manage',
        label: '用量统计',
        order: 40,
      });
      ctx.registerCommand({
        id: 'nav.stats',
        title: '打开用量统计',
        section: '管理',
        pageKey: 'stats',
      });
    },
  },
  {
    id: 'core.access',
    name: 'API 接入',
    description: '管理 OpenAI 兼容网关地址、子密钥签发与客户端接入示例。',
    category: 'manage',
    pageKey: 'access',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTab({
        id: 'core.access',
        pageKey: 'access',
        group: 'manage',
        label: 'API 接入',
        order: 50,
      });
      ctx.registerCommand({
        id: 'nav.access',
        title: '打开 API 接入',
        section: '管理',
        pageKey: 'access',
      });
    },
  },
  {
    id: 'core.storage',
    name: '存储治理',
    description: '管理隔离浏览器缓存、孤儿目录回收、资产配额与 SQLite 空间压缩。',
    category: 'system',
    featureKey: 'storage',
    defaultEnabled: true,
    apply() {},
  },
  {
    id: 'core.mcp',
    name: 'MCP 服务',
    description: '为外部 AI 工具提供 Model Context Protocol 本机桥接能力。',
    category: 'system',
    featureKey: 'mcp',
    defaultEnabled: true,
    apply() {},
  },
  {
    id: 'core.themes',
    name: '默认双主题',
    description: '提供暗夜深色与极简浅色两套内置视觉主题与系统跟随。',
    category: 'theme',
    featureKey: 'themes',
    defaultEnabled: true,
    apply(ctx) {
      ctx.registerTheme({
        id: 'dark',
        name: '暗夜深色',
        mode: 'dark',
        builtin: true,
      });
      ctx.registerTheme({
        id: 'light',
        name: '极简浅色',
        mode: 'light',
        builtin: true,
      });
    },
  },
];

export const CORE_PLUGIN_IDS: ReadonlySet<string> = new Set(CORE_PLUGINS.map((p) => p.id));

export const WORKSPACE_PROFILES: readonly WorkspaceProfile[] = [
  {
    id: 'full',
    name: '全能创作工作台',
    description: '开启全部内置模块，覆盖概览、路由、任务作品、统计、API 接入与系统治理。',
    enabledIds: CORE_PLUGINS.map((p) => p.id),
  },
  {
    id: 'gateway-minimal',
    name: '极简纯网关',
    description: '仅保留概览、路由策略、API 接入与默认双主题，适合纯 API 转发场景。',
    enabledIds: ['core.overview', 'core.routes', 'core.access', 'core.themes'],
  },
  {
    id: 'creator-studio',
    name: '多模态创作台',
    description: '聚焦概览、任务与作品、用量统计、存储治理与默认双主题，适合日常创作。',
    enabledIds: ['core.overview', 'core.tasks', 'core.analytics', 'core.storage', 'core.themes'],
  },
];

export function resolveCorePluginStates(
  savedMap?: Record<string, boolean> | null,
): CorePluginState[] {
  const map = savedMap && typeof savedMap === 'object' ? savedMap : {};
  return CORE_PLUGINS.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    category: plugin.category,
    ...(plugin.pageKey ? { pageKey: plugin.pageKey } : {}),
    ...(plugin.featureKey ? { featureKey: plugin.featureKey } : {}),
    enabled: typeof map[plugin.id] === 'boolean' ? map[plugin.id] : plugin.defaultEnabled,
    defaultEnabled: plugin.defaultEnabled,
  }));
}
