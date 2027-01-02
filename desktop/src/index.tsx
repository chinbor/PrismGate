import { ViewScroll } from './ViewScroll.js';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Icon,
  Logo,
  hasBuiltinLogo,
  Tag,
  Badge,
  Tabs,
  Button,
  Row,
  Empty,
  LoadingState,
  Notice,
  PageHeader,
  NavItem,
  Spinner,
  ThemeToggle,
  Toast,
  applyTheme,
  getStoredTheme,
  normalizeThemeMode,
  resolveTheme,
  setStoredTheme,
  subscribeSystemTheme,
  type ThemeMode,
} from './components.js';
import { applyCustomThemeTokens, clearCustomThemeTokens } from '../../packages/ui/src/theme.js';
import { OverviewPage, accountHasQuotaData, type AccountQuotaItem } from './pages/OverviewPage.js';
import {
  DeclarativePanelView,
  type PanelSchema,
  type RegisteredPanelItem,
} from './pages/DeclarativePanelView.js';
import { useRoutesPageState, RoutesPage } from './pages/RoutesPage.js';
import { usePluginModelsTabState, PluginModelsTab } from './pages/PluginModelsTab.js';
import { PluginAccountsTab, ProfileGuide } from './pages/PluginAccountsTab.js';
import { useTasksPageState, TasksPage } from './pages/TasksPage.js';
import { StatsPage } from './pages/StatsPage.js';
import { useAccessPageState, AccessPage } from './pages/AccessPage.js';
import { useSettingsPageState, SettingsPage } from './pages/SettingsPage.js';
import { PluginAboutView } from './pages/PluginAboutView.js';
import { PluginConfigPanel } from './pages/PluginConfigPanel.js';
import { PluginLogsPanel } from './pages/PluginLogsPanel.js';
import { NonProviderPluginDetail } from './pages/NonProviderPluginDetail.js';
import {
  ThemeEffectsCanvas,
  applyCustomThemeCss,
  readThemeCss,
  resolveThemeEffects,
} from './ThemeEffectsCanvas.js';
import { usePluginsPageState, PluginsPage, findCommunityUpdate, findOfficialUpdate } from './pages/PluginsPage.js';
import { AppModals } from './modals/AppModals.js';
import { CommandPaletteModal } from './modals/CommandPaletteModal.js';
import { AppUpdateModal, type AppUpdateInfo } from './modals/AppUpdateModal.js';
import { CorePluginConfigModal } from './modals/CorePluginConfigModal.js';
import { DeviceOAuthModal } from './modals/DeviceOAuthModal.js';
import { usePlaygroundPageState, PlaygroundPage } from '../../plugins/core-playground/PlaygroundPage.js';
import { type ClientTabKey, McpPage } from '../../plugins/core-mcp/McpPage.js';
import { defaultPromptForModel, type ModelTestInfo } from './modals/ModelTestModal.js';
import {
  CORE_VIEW_REGISTRY,
  type CorePluginItem,
  listCoreViewsByGroup,
  resolveCorePlugins,
  resolveCoreView,
  resolveIndexByPageKey,
  resolvePageKeyByIndex,
  resolveWorkbenchState,
  resolveWorkspaceProfiles,
} from './workbench/kernel.js';
import {
  buildCommandRegistry,
  detectShortcutLabel,
  executePluginCommand,
  type CommandContribution,
  type RegisteredCommand,
} from './workbench/commandRegistry.js';
import {
  createPanelStateController,
  panelStateKey,
  type PanelRuntimeState,
} from './workbench/panelState.js';
import { creditsDisplayFor, normalizeMetrics } from './format.js';
declare global {
  interface Window {
    gate: {
      loginState: (fn: (product: string, state: string) => void) => () => void;
      navigate: (fn: (page: string) => void) => () => void;
      call: (action: string, args?: unknown) => Promise<any>;
    };
  }
}
async function api(action: string, args: any = {}) {
  const r = await window.gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}

function mapOverviewQuotaEntry(item: any, accs: any[]) {
  const activeAccs = accs.filter((a: any) => a && a.enabled !== false);
  if (!activeAccs.length) return null;
  const mapped = activeAccs.map((a: any, idx: number) => {
    const info = a.accountInfo || {};
    const display = creditsDisplayFor(info, item.creditsDisplay);
    const metrics = normalizeMetrics(info.metrics);
    const hasQuotaData = Boolean(
      info.tier ||
        typeof info.credits === 'number' ||
        typeof info.tokens === 'number' ||
        (Array.isArray(info.quotas) && info.quotas.length > 0) ||
        metrics.length > 0,
    );
    return {
      accountId: String(a.id || a.profileId || idx),
      quotaSyncSupported: a.quotaSyncSupported,
      label: String(a.identity || a.label || a.name || `账号 ${idx + 1}`),
      profileId: typeof a.profileId === 'string' && a.profileId ? a.profileId : undefined,
      mode: typeof a.mode === 'string' ? a.mode : undefined,
      tier: info.tier ?? null,
      quotaState: typeof info.quotaState === 'string' ? info.quotaState : undefined,
      credits: typeof info.credits === 'number' ? info.credits : null,
      creditsLabel: display.label,
      creditsUnit: display.unit,
      creditsCurrency: display.currency,
      tokens: typeof info.tokens === 'number' ? info.tokens : null,
      quotas: Array.isArray(info.quotas) ? info.quotas : undefined,
      metrics,
      note: typeof info.note === 'string' ? info.note : undefined,
      hasQuotaData,
    };
  });
  const hasAnyQuota = mapped.some((m) => m.hasQuotaData);
  const first = mapped.find((m) => m.hasQuotaData) || mapped[0];
  return {
    pluginId: item.id,
    pluginName: item.name || item.id,
    accountDriver: item.accountDriver,
    creditsLabel: item.creditsDisplay?.label || first.creditsLabel,
    creditsUnit: item.creditsDisplay?.unit || first.creditsUnit,
    creditsCurrency: item.creditsDisplay?.currency || first.creditsCurrency,
    metrics: normalizeMetrics(item.metrics),
    accountCount: mapped.length,
    hasQuotaData: hasAnyQuota,
    tier: first.tier,
    quotaState: first.quotaState,
    credits: first.credits,
    tokens: first.tokens,
    quotas: first.quotas,
    note: first.note,
    accounts: mapped,
  };
}
const pages = CORE_VIEW_REGISTRY.map((view) => [view.pageKey, view.title, view.glyph] as const);
const nav = pages.map((x) => x[1]);
const glyph = pages.map((x) => x[2]);
type PluginsTab = 'installed' | 'official' | 'community' | 'core';
const PLUGINS_TABS: readonly PluginsTab[] = ['installed', 'official', 'community', 'core'];
const labels: Record<string, string> = {
  text: '对话',
  video: '视频',
  image: '图像',
  speech: '语音',
  audio: '音频',
  transcribe: '转写',
  music: '音乐',
  web: 'Web',
  build: 'Build',
  queued: '排队中',
  running: '进行中',
  processing: '执行中',
  failed: '失败',
  succeeded: '已完成',
  cancelled: '已取消',
  ok: '正常',
  warn: '注意',
  err: '异常',
  error: '异常',
  expired: '登录过期',
  verification: '需验证',
  missing: '未登录',
  disabled: '已停用',
  active: '可用',
  unknown: '未知',
  pending: '等待浏览器登录',
  success: '已登录',
  priority: '优先在线',
  manual: '固定首项',
  session: '会话粘性',
};
const tr = (v: string) => labels[v] || v || '未知';

function accountBadgeTone(acc?: any) {
  if (!acc) return { text: '检测中', good: false };
  return {
    text: acc.summary || '未知',
    good: acc.state === 'ok',
  };
}

function startVisibleInterval(fn: () => void, ms: number): () => void {
  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') fn();
  };
  const timer = setInterval(() => {
    if (document.visibilityState !== 'hidden') fn();
  }, ms);
  document.addEventListener('visibilitychange', onVisibilityChange);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
}

function normalizeTopicUpdates(
  res: any,
): Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }> {
  const map: Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }> = {};
  if (Array.isArray(res)) {
    for (const item of res) {
      if (item?.id && item?.latestSpec) {
        map[item.id] = {
          latestCommit: String(item.latestCommit || ''),
          latestSpec: String(item.latestSpec),
          compareUrl: typeof item.compareUrl === 'string' ? item.compareUrl : undefined,
        };
      }
    }
  } else if (res && typeof res === 'object') {
    for (const [id, item] of Object.entries<any>(res)) {
      if (item?.latestSpec) {
        map[id] = {
          latestCommit: String(item.latestCommit || ''),
          latestSpec: String(item.latestSpec),
          compareUrl: typeof item.compareUrl === 'string' ? item.compareUrl : undefined,
        };
      }
    }
  }
  return map;
}

function extractFreedBytes(res: any): number {
  if (typeof res?.freedBytes === 'number' && Number.isFinite(res.freedBytes)) return res.freedBytes;
  if (Array.isArray(res)) return res.reduce((sum, item) => sum + extractFreedBytes(item), 0);
  if (Array.isArray(res?.results)) return res.results.reduce((sum: number, item: any) => sum + extractFreedBytes(item), 0);
  return 0;
}

function formatFreedMb(bytes: number): string {
  const mb = Math.max(0, Number.isFinite(bytes) ? bytes : 0) / (1024 * 1024);
  if (mb === 0) return '0 MB';
  if (mb < 0.01) return '< 0.01 MB';
  return (mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)) + ' MB';
}

const MARKET_SYNC_TTL_MS = 5 * 60 * 1000;
const MARKET_SYNC_RETRY_MS = 60 * 1000;

function isTestRuntime(): boolean {
  try {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'test';
  } catch {
    return false;
  }
}

const NON_PROVIDER_KINDS = new Set(['theme', 'panel', 'middleware']);

function pluginKindOf(ext: any): string {
  return String(ext?.current?.pluginKind || ext?.pluginKind || '');
}

function isNonProviderExtension(ext: any): boolean {
  const cur = ext?.current;
  if (!cur) return false;
  const kind = pluginKindOf(ext);
  if (NON_PROVIDER_KINDS.has(kind)) return true;
  return !cur.runtime && !cur.adapter && kind !== 'provider';
}

function pluginKindLabel(kind?: string): string {
  if (kind === 'theme') return '主题';
  if (kind === 'panel') return '扩展面板';
  if (kind === 'middleware') return '网关钩子';
  return '扩展插件';
}

function panelGroupOf(panel: RegisteredPanelItem): 'workspace' | 'manage' | 'extensions' {
  if (panel.group === 'workspace' || panel.group === 'manage' || panel.group === 'extensions') {
    return panel.group;
  }
  return 'extensions';
}

function themeHasVariants(theme: any): boolean {
  return theme?.mode === 'dual' || Boolean(theme?.variants && (theme.variants.dark || theme.variants.light));
}

function tokensFromVariant(variant: any): Record<string, string> | undefined {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return undefined;
  if (variant.tokens && typeof variant.tokens === 'object' && !Array.isArray(variant.tokens)) {
    return variant.tokens;
  }
  if (Object.keys(variant).some((key) => key.startsWith('--prism-'))) {
    return variant as Record<string, string>;
  }
  return undefined;
}

function resolveCustomThemeTokens(theme: any, resolved: 'dark' | 'light'): Record<string, string> | undefined {
  const picked = tokensFromVariant(theme?.variants?.[resolved]);
  if (picked) return picked;
  if (theme?.tokens && typeof theme.tokens === 'object') return theme.tokens;
  return undefined;
}

function enrichRegisteredThemes(themes: any[], installed: any[]): any[] {
  const byThemeId = new Map<string, any>();
  for (const rec of installed || []) {
    const theme = rec?.current?.theme;
    if (rec?.current?.pluginKind === 'theme' && theme?.id) {
      byThemeId.set(theme.id, {
        ...theme,
        pluginId: rec.current.id,
        css: readThemeCss(theme, rec.current),
        config: rec.config || rec.current.config || theme.config,
      });
    }
  }
  return themes.map((item) => {
    const full = item?.id ? byThemeId.get(item.id) : undefined;
    if (!full) return item;
    return {
      ...item,
      mode: item.mode || full.mode,
      pluginId: item.pluginId || full.pluginId,
      ...(full.tokens && !item.tokens ? { tokens: full.tokens } : {}),
      ...(full.variants ? { variants: full.variants } : {}),
      ...(full.effects && !item.effects ? { effects: full.effects } : {}),
      ...(full.css && !item.css ? { css: full.css, themeCss: full.css } : {}),
      ...(full.config && !item.config ? { config: full.config } : {}),
    };
  });
}

const UNSAFE_PANEL_SVG_RE =
  /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/i;

function svgIconDataUrl(raw?: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/svg+xml;base64,')) {
    return trimmed.length <= 24576 ? trimmed : undefined;
  }
  if (trimmed.length > 16384) return undefined;
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) return undefined;
  if (UNSAFE_PANEL_SVG_RE.test(trimmed)) return undefined;
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(trimmed);
}

function PanelGlyph({ name }: { name: string }) {
  const common = {
    width: 17,
    height: 17,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.65,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (name === 'radar') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.5" />
        <circle cx="12" cy="12" r="4.5" />
        <path d="M12 12 L18.5 7.5" />
      </svg>
    );
  }
  if (name === 'gauge') {
    return (
      <svg {...common}>
        <path d="M5 16a8 8 0 1 1 14 0" />
        <path d="M12 16 L16 10" />
      </svg>
    );
  }
  if (name === 'activity') {
    return (
      <svg {...common}>
        <path d="M3 12h4l2.2-6 3.6 12 2.2-6H21" />
      </svg>
    );
  }
  if (name === 'chart') {
    return (
      <svg {...common}>
        <path d="M4 19V9" />
        <path d="M10 19V5" />
        <path d="M16 19v-7" />
        <path d="M22 19H2" />
      </svg>
    );
  }
  if (name === 'shield') {
    return (
      <svg {...common}>
        <path d="M12 3.5 19 6.5v5.2c0 4.2-2.8 7.3-7 8.8-4.2-1.5-7-4.6-7-8.8V6.5L12 3.5Z" />
      </svg>
    );
  }
  if (name === 'terminal') {
    return (
      <svg {...common}>
        <rect x="3.5" y="5" width="17" height="14" rx="2" />
        <path d="M7 10.5 10 13 7 15.5" />
        <path d="M12.5 15.5H17" />
      </svg>
    );
  }
  if (name === 'layers') {
    return (
      <svg {...common}>
        <path d="M12 4 20 8.5 12 13 4 8.5 12 4Z" />
        <path d="M4 12.5 12 17l8-4.5" />
        <path d="M4 16.5 12 21l8-4.5" />
      </svg>
    );
  }
  if (name === 'grid') {
    return (
      <svg {...common}>
        <rect x="4" y="4" width="6.5" height="6.5" rx="1.2" />
        <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2" />
        <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2" />
        <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.2" />
      </svg>
    );
  }
  if (name === 'sparkles') {
    return (
      <svg {...common}>
        <path d="M12 3.5 13.4 8.6 18.5 10 13.4 11.4 12 16.5 10.6 11.4 5.5 10 10.6 8.6 12 3.5Z" />
        <path d="M18.5 15.5 19.2 17.6 21.3 18.3 19.2 19 18.5 21.1 17.8 19 15.7 18.3 17.8 17.6 18.5 15.5Z" />
      </svg>
    );
  }
  if (name === 'bell') {
    return (
      <svg {...common}>
        <path d="M18 15v-4a6 6 0 1 0-12 0v4l-2 2.5h16L18 15Z" />
        <path d="M9.5 20a2.5 2.5 0 0 0 5 0" />
      </svg>
    );
  }
  if (name === 'cpu') {
    return (
      <svg {...common}>
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <rect x="9.5" y="9.5" width="5" height="5" rx="0.8" />
        <path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5" />
      </svg>
    );
  }
  if (name === 'database') {
    return (
      <svg {...common}>
        <ellipse cx="12" cy="6" rx="7.5" ry="3" />
        <path d="M4.5 6v12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6" />
        <path d="M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3" />
      </svg>
    );
  }
  if (name === 'globe') {
    return (
      <svg {...common}>
        <circle cx="12" cy="12" r="8.5" />
        <ellipse cx="12" cy="12" rx="3.8" ry="8.5" />
        <path d="M3.8 9.5h16.4M3.8 14.5h16.4" />
      </svg>
    );
  }
  if (name === 'zap') {
    return (
      <svg {...common}>
        <path d="M13 2.5 4.8 13.5H12l-1 8 8.2-11H12l1-8Z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <rect x="4" y="4" width="7" height="7" rx="1.4" />
      <rect x="13" y="4" width="7" height="7" rx="1.4" />
      <rect x="4" y="13" width="7" height="7" rx="1.4" />
      <path d="M16.5 13.2v6.6M13.2 16.5h6.6" />
    </svg>
  );
}

function inferPanelGlyphName(panel: RegisteredPanelItem): string {
  if (panel.panelIcon && panel.panelIcon.trim()) return panel.panelIcon.trim().toLowerCase();
  return 'puzzle';
}

function PanelNavIcon({ panel }: { panel: RegisteredPanelItem }) {
  const navIconUrl = svgIconDataUrl(panel.navIcon);
  if (navIconUrl) {
    return (
      <div className="inline-flex size-[18px] items-center justify-center shrink-0">
        <i
          aria-hidden="true"
          className="block size-[17px]"
          style={{
            backgroundColor: 'currentColor',
            WebkitMaskImage: `url("${navIconUrl}")`,
            maskImage: `url("${navIconUrl}")`,
            WebkitMaskRepeat: 'no-repeat',
            maskRepeat: 'no-repeat',
            WebkitMaskPosition: 'center',
            maskPosition: 'center',
            WebkitMaskSize: 'contain',
            maskSize: 'contain',
          }}
        />
      </div>
    );
  }
  return (
    <div className="inline-flex size-[18px] items-center justify-center shrink-0">
      <PanelGlyph name={inferPanelGlyphName(panel)} />
    </div>
  );
}

function Breadcrumb({
  items,
}: {
  items: Array<{ label: string; onClick?: () => void }>;
}) {
  return (
    <nav aria-label="面包屑" className="flex items-center gap-1.5 min-w-0 overflow-hidden flex-1">
      {items.map((item, index) => {
        const last = index === items.length - 1;
        return (
          <React.Fragment key={`${item.label}-${index}`}>
            {index > 0 && <span className="text-muted shrink-0">/</span>}
            {item.onClick && !last ? (
              <button
                type="button"
                onClick={item.onClick}
                className="text-soft text-[13px] font-medium hover:text-ink truncate bg-transparent border-0 p-0 cursor-pointer"
              >
                {item.label}
              </button>
            ) : (
              <span
                className={
                  last
                    ? 'text-[14px] text-ink font-semibold truncate'
                    : 'text-soft text-[13px] font-medium truncate'
                }
              >
                {item.label}
              </span>
            )}
          </React.Fragment>
        );
      })}
    </nav>
  );
}

function pageGroupLabel(pageIndex: number): '工作区' | '管理' {
  return resolveCoreView(resolvePageKeyByIndex(pageIndex) || '')?.group === 'manage' ? '管理' : '工作区';
}

function panelGroupTitle(panel: RegisteredPanelItem): string {
  const group = panelGroupOf(panel);
  if (group === 'workspace') return '工作区';
  if (group === 'manage') return '管理';
  return '扩展面板';
}

function extractPanelSchema(payload: any): PanelSchema | null {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.schema && typeof payload.schema === 'object') return payload.schema;
  if (payload.panel?.schema && typeof payload.panel.schema === 'object') return payload.panel.schema;
  if (Array.isArray(payload.blocks)) {
    return payload as PanelSchema;
  }
  return null;
}

function App() {
  const [clientTab, setClientTab] = useState<ClientTabKey>('claude');
  const [expandedQuotas, setExpandedQuotas] = useState<Record<string, boolean>>({});
  const playgroundPageState = usePlaygroundPageState();
  const routesPageState = useRoutesPageState();
  const pluginModelsTabState = usePluginModelsTabState();
  const settingsPageState = useSettingsPageState();
  const pluginsPageState = usePluginsPageState();
  const accessPageState = useAccessPageState();
  const tasksPageState = useTasksPageState();
  const [taskTotal, setTaskTotal]=useState(0);
  const [taskPending, setTaskPending]=useState(false);
  const { pageSize, modality, status: taskStatus } = tasksPageState;
  const [cat, setCat] = useState<any>({
      products: [],
      installed: [],
      registeredThemes: [],
      registeredPanels: [],
      missingDependencies: [],
      settings: { refresh: 10, start: 1, theme: 'dark', themeId: '', enableTray: true, closeToBackground: true, autoLaunch: false },
      official: [],
      community: [],
      topic: [],
      officialUpdatedAt: null,
      communityUpdatedAt: null,
      topicUpdatedAt: null,
    }),
    [catalogLoaded, setCatalogLoaded] = useState(false),
    [marketSyncing, setMarketSyncing] = useState(false),
    [themeMode, setThemeMode] = useState<ThemeMode>(() => getStoredTheme()),
    [sidebarCollapsed, setSidebarCollapsed] = useState(false),
    [coreConfigPlugin, setCoreConfigPlugin] = useState<CorePluginItem | null>(null),
    [mcpInfo, setMcpInfo] = useState<any>(null),
    [overviewStats, setOverviewStats] = useState<any>(null),
    [overviewQuotas, setOverviewQuotas] = useState<any[]>([]),
    [overviewQuotasLoading, setOverviewQuotasLoading] = useState(false),
    [activePanelId, setActivePanelId] = useState(''),
    [panelStates, setPanelStates] = useState<Record<string, PanelRuntimeState>>({}),
    [page, P] = useState(1),
    [services, S] = useState<any[]>([]),
    [online, O] = useState(false),
    [taskQuery, setTaskQuery] = useState(''),
    [archiveQuery, setArchiveQuery] = useState(''),
    [commandPaletteOpen, setCommandPaletteOpen] = useState(false),
    [modelQuery, setModelQuery] = useState(''),
    [pluginQueries, setPluginQueries] = useState<Partial<Record<PluginsTab, string>>>({}),
    [pluginCaps, setPluginCaps] = useState<Partial<Record<PluginsTab, string>>>({}),
    [usageArchive, setUsageArchive] = useState(false),
    [archive, setArchive] = useState(false),
    [days, setDays] = useState(30),
    [taskPage, setTaskPage] = useState(1),
    [archivePage, setArchivePage] = useState(1),
    [product, Prod] = useState(''),
    [tab, T] = useState(0),
    [extensionTab, setExtensionTab] = useState(0),
    [pluginsTab, setPluginsTab] = useState<PluginsTab>('installed'),
    [filter, F] = useState(false),
    [details, D] = useState(false),
    [data, U] = useState<any>(null),
    [modal, M] = useState(''),
    [info, I] = useState<any>(null),
    [err, E] = useState(''),
    [toast, setToast] = useState(''),
    [loading, L] = useState(false),
    [busyKey, setBusyKey] = useState(''),
    [src, A] = useState(0),
    [spec, V] = useState(''),
    [profiles, setProfiles] = useState<any[]>([]),
    [endpoint, setEndpoint] = useState(''),
    [secretInput, setSecretInput] = useState(''),
    [model, R] = useState(''),
    [options, J] = useState<any[]>([]),
    [testPrompt, setTestPrompt] = useState('你好，请简要介绍一下自己'),
    [testResult, setTestResult] = useState<any>(null),
    [logService, setLogService] = useState('manager'),
    [logText, setLogText] = useState(''),
    [backups, setBackups] = useState<any[]>([]),
    [diagnostics, setDiagnostics] = useState<any>(null),
    [diagLoading, setDiagLoading] = useState(false),
    [cacheStats, setCacheStats] = useState<any>(null),
    [cacheBusy, setCacheBusy] = useState(false),
    [storageReport, setStorageReport] = useState<any>(null),
    [storageBusy, setStorageBusy] = useState(''),
    [topicUpdates, setTopicUpdates] = useState<
      Record<string, { latestCommit: string; latestSpec: string; compareUrl?: string }>
    >({}),
    [usageByProduct, setUsageByProduct] = useState<Record<string, number>>({}),
    [appUpdate, setAppUpdate] = useState<AppUpdateInfo | null>(null),
    [appUpdateOpen, setAppUpdateOpen] = useState(false),
    [appUpdateChecking, setAppUpdateChecking] = useState(false),
    [deviceOAuthOpen, setDeviceOAuthOpen] = useState(false),
    [seq, refresh] = useState(0),
    [activeThemePluginConfig, setActiveThemePluginConfig] = useState<Record<string, any>>({});
  const q = archive ? archiveQuery : taskQuery;
  const offset = ((archive ? archivePage : taskPage) - 1) * pageSize;
  const setCurrentPage = archive ? setArchivePage : setTaskPage;
  const previewSeqRef = useRef(0);
  const versionSeqRef = useRef(0);
  const forceQuotaRefreshRef = useRef(false);
  const quotaSeqRef = useRef(0);
  const panelControllerRef = useRef<ReturnType<typeof createPanelStateController> | null>(null);
  if (!panelControllerRef.current) {
    panelControllerRef.current = createPanelStateController((snapshot) => {
      setPanelStates(snapshot);
    });
  }

  const ext = cat.installed.find((x: any) => x.current.id === product);
  const nonProviderExt = isNonProviderExtension(ext);
  const codeEnabled = Boolean(!nonProviderExt && ext?.enabled && ext.current.codePlugin);
  const products: any[] = cat.products;
  const registeredThemes: any[] = useMemo(
    () =>
      enrichRegisteredThemes(
        Array.isArray(cat.registeredThemes) ? cat.registeredThemes : [],
        Array.isArray(cat.installed) ? cat.installed : [],
      ),
    [cat.registeredThemes, cat.installed],
  );
  const registeredPanels: RegisteredPanelItem[] = useMemo(() => {
      const raw = Array.isArray(cat.registeredPanels) ? [...cat.registeredPanels] : [];
      const installed = Array.isArray(cat.installed) ? cat.installed : [];
      return raw
        .map((item: RegisteredPanelItem) => {
          const rec = installed.find((entry: any) => entry?.current?.id === item.pluginId || entry?.current?.id === item.id);
          const cur = rec?.current;
          return {
            ...item,
            icon: item.icon || cur?.icon,
            navIcon: item.navIcon || cur?.panelNavIcon,
            panelIcon: item.panelIcon || cur?.panel?.panelIcon || cur?.panel?.icon || cur?.panelIcon,
          };
        })
        .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
    }, [cat.registeredPanels, cat.installed]),
    workspacePanels = registeredPanels.filter((item) => panelGroupOf(item) === 'workspace'),
    managePanels = registeredPanels.filter((item) => panelGroupOf(item) === 'manage'),
    extensionPanels = registeredPanels.filter((item) => panelGroupOf(item) === 'extensions'),
    activePanel = activePanelId ? registeredPanels.find((item) => item.id === activePanelId) : undefined,
    activePanelKey = activePanel ? panelStateKey(activePanel.pluginId, activePanel.id) : '',
    activePanelRuntime = activePanelKey
      ? panelStates[activePanelKey] || {
          schema: null,
          loading: false,
          error: '',
          dynamic: Boolean(activePanel?.dynamic || activePanel?.refreshable),
        }
      : null,
    activePanelView = activePanel
      ? { ...activePanel, schema: activePanelRuntime?.schema || activePanel.schema || {} }
      : undefined,
    activeThemeId = typeof cat.settings?.themeId === 'string' ? cat.settings.themeId : '',
    activeCustomTheme = activeThemeId
      ? registeredThemes.find((t) => t && t.id === activeThemeId && !t.builtin)
      : undefined,
    workbench = resolveWorkbenchState(cat.corePlugins),
    p = !nonProviderExt && ext?.current.codePlugin ? ext.current : products.find((x) => x.id === product),
    state = (x: any) => services.find((s) => s.id === x?.service);
  const driver = nonProviderExt
    ? undefined
    : ext?.current?.runtime?.type === 'openai-http'
      ? 'api-key'
      : state(p)?.accountDriver ?? p?.accountDriver;
  const canDeviceOAuth = !nonProviderExt && driver === 'device-oauth';
  const isHttpExt = !nonProviderExt && (driver === 'api-key' || driver === 'web+api-key');
  const canWebLogin =
    !nonProviderExt &&
    ['web', 'web+api-key'].includes(driver) &&
    state(p)?.supportsWebAuth !== false &&
    Boolean(codeEnabled || (!ext && state(p)?.webUrl));
  const target = nonProviderExt
    ? undefined
    : ext?.current?.runtime
      ? ext.current
      : p || products.find((x) => x.id === ext?.current.adapter);
  const logo = (x: any, boxed = true) => {
    if (typeof x?.icon === 'string' && x.icon.startsWith('data:image/svg+xml;base64,')) {
      const img = <img src={x.icon} alt="" width={20} height={20} className="w-5 h-5 object-contain" />;
      return boxed ? <span className="logo-box">{img}</span> : img;
    }
    if (hasBuiltinLogo(x?.id)) return <Logo id={x.id} boxed={boxed} />;
    if (typeof x?.avatarUrl === 'string' && x.avatarUrl.startsWith('https://avatars.githubusercontent.com/')) {
      const img = <img src={x.avatarUrl} alt="" width={22} height={22} className="w-[22px] h-[22px] rounded object-cover" />;
      return boxed ? <span className="logo-box">{img}</span> : img;
    }
    const label = String(x?.name || x?.id || '').trim();
    if (label) {
      const ch = label.slice(0, 1).toUpperCase();
      return (
        <span className="logo-box text-accent-bright text-xs font-semibold">
          {ch}
        </span>
      );
    }
    return (
      <span className="logo-box text-accent-bright">
        <Icon i={0} size={18} />
      </span>
    );
  };
  const title = activePanel ? activePanel.label : details ? ext?.current.name || p?.name : nav[page];
  const enabledExtensions = cat.installed.filter((e: any) => e.enabled && e.current);
  const activeServicesList = [...products, ...enabledExtensions.map((e: any) => e.current)];
  const totalActivePlugins = activeServicesList.length;
  const runningCount = activeServicesList.filter((x) => (x?.service ? Boolean(state(x)?.running) : true)).length;
  const totalReadyAccounts = services.reduce((acc, s) => acc + Number(s.account?.ready || 0), 0);
  const totalAccounts = services.reduce((acc, s) => acc + Number(s.account?.total || 0), 0);
  const warnProductsCount = activeServicesList.filter((x) => {
    const s = state(x);
    if (!x?.service && !s) return false;
    return !s?.running || ['warn', 'missing'].includes(s?.account?.state);
  }).length;
  const matches = (query: string) => (s: string) => s.toLowerCase().includes(query.trim().toLowerCase());

  const showToast = (msg: string) => {
    setToast(msg);
  };
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  const copyText = (text: string, label = '已复制到剪贴板') => {
    void (async () => {
      try {
        await api('copyText', { text });
        showToast(label);
        return;
      } catch {}
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          showToast(label);
          return;
        }
      } catch {}
      showToast('复制失败，请手动选中复制');
    })();
  };

  useEffect(() => {
    const syncOverlay = (resolved: 'dark' | 'light') => {
      void api('setWindowTheme', { theme: resolved }).catch(() => {});
    };
    if (activeCustomTheme) {
      const applyResolvedCustomTheme = (resolvedMode: 'dark' | 'light') => {
        applyTheme(resolvedMode);
        applyCustomThemeTokens(resolveCustomThemeTokens(activeCustomTheme, resolvedMode));
        syncOverlay(resolvedMode);
      };
      if (themeHasVariants(activeCustomTheme)) {
        applyResolvedCustomTheme(resolveTheme(themeMode));
        if (themeMode !== 'system') return;
        return subscribeSystemTheme((prefersDark) => {
          applyResolvedCustomTheme(prefersDark ? 'dark' : 'light');
        });
      }
      const resolvedMode: ThemeMode = activeCustomTheme.mode === 'light' ? 'light' : 'dark';
      applyTheme(resolvedMode);
      applyCustomThemeTokens(resolveCustomThemeTokens(activeCustomTheme, resolvedMode === 'light' ? 'light' : 'dark'));
      syncOverlay(resolvedMode);
      return;
    }
    clearCustomThemeTokens();
    applyTheme(themeMode);
    setStoredTheme(themeMode);
    syncOverlay(resolveTheme(themeMode));
    if (themeMode !== 'system') return;
    return subscribeSystemTheme((prefersDark) => {
      applyTheme('system', document.documentElement, prefersDark);
      syncOverlay(prefersDark ? 'dark' : 'light');
    });
  }, [themeMode, activeCustomTheme]);

  const activeThemePack = useMemo(() => {
    if (!activeCustomTheme) return undefined;
    const pluginId = activeCustomTheme.pluginId;
    const rec = (cat.installed || []).find(
      (entry: any) =>
        entry?.current?.id === pluginId ||
        entry?.current?.theme?.id === activeCustomTheme.id,
    );
    return rec?.current;
  }, [activeCustomTheme, cat.installed]);

  const activeThemeConfig = useMemo(() => {
    return {
      ...(activeCustomTheme?.config && typeof activeCustomTheme.config === 'object' ? activeCustomTheme.config : {}),
      ...activeThemePluginConfig,
    };
  }, [activeCustomTheme, activeThemePluginConfig]);

  const activeThemeEffects = useMemo(
    () => (activeCustomTheme ? resolveThemeEffects(activeCustomTheme, activeThemeConfig) : null),
    [activeCustomTheme, activeThemeConfig],
  );

  useEffect(() => {
    const pluginId = activeCustomTheme?.pluginId || activeThemePack?.id;
    if (!pluginId) {
      setActiveThemePluginConfig({});
      return;
    }
    let cancelled = false;
    api('pluginConfig', { id: pluginId })
      .then((res) => {
        if (!cancelled) setActiveThemePluginConfig(res?.config && typeof res.config === 'object' ? res.config : {});
      })
      .catch(() => {
        if (!cancelled) setActiveThemePluginConfig({});
      });
    return () => {
      cancelled = true;
    };
  }, [activeCustomTheme?.pluginId, activeCustomTheme?.id, activeThemePack?.id, seq]);

  useEffect(() => {
    if (!activeCustomTheme) {
      applyCustomThemeCss('');
      return;
    }
    const css = readThemeCss(activeCustomTheme, activeThemePack);
    const cssEnabled = activeThemeConfig.customCssEnabled !== false;
    applyCustomThemeCss(cssEnabled ? css : '');
    return () => {
      applyCustomThemeCss('');
    };
  }, [activeCustomTheme, activeThemePack, activeThemeConfig.customCssEnabled]);

  const changeTheme = (next: ThemeMode) => {
    const normalized = normalizeThemeMode(next);
    setThemeMode(normalized);
    setStoredTheme(normalized);
    if (activeCustomTheme && themeHasVariants(activeCustomTheme)) {
      const resolved = resolveTheme(normalized);
      applyTheme(normalized);
      applyCustomThemeTokens(resolveCustomThemeTokens(activeCustomTheme, resolved));
      mutate('settings', { ...cat.settings, theme: normalized, themeId: activeThemeId });
      return;
    }
    clearCustomThemeTokens();
    applyTheme(normalized);
    mutate('settings', { ...cat.settings, theme: normalized, themeId: '' });
  };

  const selectThemeId = (nextId: string) => {
    const id = typeof nextId === 'string' ? nextId : '';
    const custom = id ? registeredThemes.find((t) => t && t.id === id && !t.builtin) : undefined;
    if (custom) {
      if (themeHasVariants(custom)) {
        const resolved = resolveTheme(themeMode);
        applyTheme(themeMode);
        applyCustomThemeTokens(resolveCustomThemeTokens(custom, resolved));
      } else {
        const resolvedMode: ThemeMode = custom.mode === 'light' ? 'light' : 'dark';
        applyTheme(resolvedMode);
        applyCustomThemeTokens(resolveCustomThemeTokens(custom, resolvedMode === 'light' ? 'light' : 'dark'));
      }
    } else {
      clearCustomThemeTokens();
      applyTheme(themeMode);
    }
    mutate('settings', { ...cat.settings, themeId: id });
  };

  const busyRef = useRef(false);
  const marketSyncingRef = useRef<{ official: boolean; community: boolean; topic: boolean }>({
    official: false,
    community: false,
    topic: false,
  });
  const marketSyncAttemptRef = useRef<{ official: number; community: number; topic: number }>({
    official: 0,
    community: 0,
    topic: 0,
  });
  const setPage = (n: number, id = '', detail = false) => {
    if (!activePanelId && n === page && id === product && detail === details) {
      M('');
      setCommandPaletteOpen(false);
      return;
    }
    setActivePanelId('');
    P(n);
    Prod(id);
    D(detail);
    T(0);
    setExtensionTab(0);
    setModelQuery('');
    pluginModelsTabState.setModalityFilter('');
    pluginModelsTabState.setOnlyAvailable(false);
    U(null);
    M('');
    E('');
    setCommandPaletteOpen(false);
    refresh((x) => x + 1);
  };
  const navigateToPageKey = (pageKey: string, id = '', detail = false) => {
    const idx = resolveIndexByPageKey(pageKey);
    if (idx >= 0) setPage(idx, id, detail);
  };
  const pluginsPageIndex = resolveIndexByPageKey('plugins');
  const fetchOverviewQuotas = async (forceRefresh = false) => {
    const reqSeq = ++quotaSeqRef.current;
    const activeList = [
      ...products,
      ...enabledExtensions
        .map((e: any) => e?.current)
        .filter((c: any) => c?.id && !products.some((p) => p.id === c.id)),
    ];
    setOverviewQuotasLoading(true);
    const results = await Promise.all(
      activeList.map(async (item) => {
        try {
          const accs = await api('accounts', {
            product: item.id,
            includeIdentity: true,
            includeBenefits: true,
            ...(forceRefresh ? { refreshInfo: true } : {}),
          });
          if (!Array.isArray(accs)) return null;
          return mapOverviewQuotaEntry(item, accs);
        } catch {
          return null;
        }
      }),
    );
    if (reqSeq === quotaSeqRef.current) {
      setOverviewQuotas(results.filter(Boolean));
      setOverviewQuotasLoading(false);
    }
    return results.filter(Boolean);
  };
  const overviewPluginById = (pluginId: string) =>
    products.find((item) => item.id === pluginId) ||
    enabledExtensions.map((e: any) => e?.current).find((c: any) => c?.id === pluginId);
  const refreshOverviewPluginQuota = async (pluginId: string, refreshAccountId?: string) => {
    const item = overviewPluginById(pluginId) || { id: pluginId, name: pluginId };
    const accs = await api('accounts', {
      product: pluginId,
      includeIdentity: true,
      includeBenefits: true,
      refreshInfo: true,
      refreshAccountId,
    });
    const entry = Array.isArray(accs) ? mapOverviewQuotaEntry(item, accs) : null;
    setOverviewQuotas((prev) => {
      const next = prev.filter((row) => row.pluginId !== pluginId);
      if (entry) next.push(entry);
      return next;
    });
    return entry;
  };
  const syncOverviewQuotaAccount = async (pluginId: string, account: AccountQuotaItem) => {
    try {
      if (account.profileId) {
        await api('syncProfile', { product: pluginId, id: account.profileId });
      } else if (account.mode === 'device-oauth' || overviewPluginById(pluginId)?.accountDriver === 'device-oauth') {
        await api('refreshModels', { product: pluginId, accountId: account.accountId });
      }
      const entry = await refreshOverviewPluginQuota(pluginId, account.accountId);
      const refreshed = entry?.accounts?.find((row) => row.accountId === account.accountId);
      if (refreshed && accountHasQuotaData(refreshed)) showToast('已同步账号额度');
      else showToast('已刷新，仍未同步到可核实额度');
    } catch (e) {
      const message = (e as Error)?.message || '同步失败';
      showToast(message);
      throw e;
    }
  };
  const openRegisteredPanel = (panelId: string, pluginId?: string): boolean => {
    const matched = registeredPanels.find(
      (item) =>
        (item.id === panelId || item.pluginId === panelId) &&
        (!pluginId || item.pluginId === pluginId || item.id === panelId),
    );
    if (!matched) return false;
    setActivePanelId(matched.id);
    D(false);
    Prod('');
    M('');
    E('');
    setCommandPaletteOpen(false);
    return true;
  };
  const dispatchPluginCommand = async (pluginId: string, command: CommandContribution) => {
    await executePluginCommand(pluginId, command, {
      navigateToPageKey: (pageKey) => navigateToPageKey(pageKey),
      isPageEnabled: (pageKey) => workbench.isPageEnabled(pageKey),
      openPluginDetail: (id) => navigateToPageKey('plugins', id, true),
      openPanel: (panelId, pid) => openRegisteredPanel(panelId, pid),
      invokePanelAction: (args) => api('panelAction', args),
      onPanelSchema: (pid, panelId, res) => {
        const schema = extractPanelSchema(res);
        if (!schema) return;
        const targetPanel = registeredPanels.find(
          (item) =>
            (panelId && item.id === panelId && item.pluginId === pid) || item.pluginId === pid,
        );
        if (!targetPanel) return;
        const key = panelStateKey(targetPanel.pluginId, targetPanel.id);
        const ctrl = panelControllerRef.current!;
        if (ctrl.getActiveKey() === key) {
          const token = ctrl.begin(key, { silent: true, dynamic: true, preserveSchema: true });
          ctrl.commit(token, { schema, dynamic: true, error: '', loading: false });
        }
      },
      showToast,
    });
  };
  const commandRegistry = buildCommandRegistry({
    products,
    installed: cat.installed,
    kernelCommands: cat.kernelContributions?.commands,
    actions: {
      navigate: (pageKey) => navigateToPageKey(pageKey),
      openDiagnostics: () => {
        settingsPageState.setSection('diag');
        navigateToPageKey('settings');
      },
      openAccessKeys: () => navigateToPageKey('keys'),
      refreshAllQuotas: async () => {
        if (workbench.isPageEnabled('overview')) {
          forceQuotaRefreshRef.current = true;
          showToast('正在强制刷新全部账号额度…');
          if (!activePanel && !details && pages[page][0] === 'overview') {
            refresh((n) => n + 1);
          } else {
            navigateToPageKey('overview');
          }
          return;
        }
        showToast('正在强制刷新全部账号额度…');
        await fetchOverviewQuotas(true);
        showToast('全部账号额度已刷新');
      },
      dispatchPluginCommand,
      isPageEnabled: (pageKey) => workbench.isPageEnabled(pageKey),
    },
  });
  const runPaletteCommand = async (command: RegisteredCommand) => {
    setCommandPaletteOpen(false);
    try {
      await command.run();
    } catch (e) {
      const message = (e as Error)?.message || '命令执行失败';
      E(message);
      showToast(message);
    }
  };
  useEffect(
    () =>
      window.gate.navigate((id) => {
        if (id === 'tasks') navigateToPageKey(workbench.isPageEnabled('tasks') ? 'tasks' : 'plugins');
        else if (products.some((item) => item.id === id)) navigateToPageKey('plugins', id, true);
      }),
    [products, workbench.enabledPageKeys],
  );
  useEffect(() => {
    if (activePanelId && catalogLoaded && !registeredPanels.some((item) => item.id === activePanelId)) {
      setActivePanelId('');
      navigateToPageKey('plugins');
    }
  }, [activePanelId, catalogLoaded, registeredPanels]);
  const loadPanelQuery = async (panel: RegisteredPanelItem, silent = false) => {
    const key = panelStateKey(panel.pluginId, panel.id);
    if (!panel.pluginId || !key) return;
    const ctrl = panelControllerRef.current!;
    const canQuery = Boolean(panel.dynamic || panel.refreshable || !panel.schema);
    if (!canQuery) {
      ctrl.setStatic(key, { dynamic: false, error: '' });
      return;
    }
    const token = ctrl.begin(key, {
      silent,
      dynamic: Boolean(panel.dynamic || panel.refreshable),
      preserveSchema: silent,
    });
    try {
      const res = await api('panelQuery', { pluginId: panel.pluginId });
      const schema = extractPanelSchema(res);
      if (schema) {
        ctrl.commit(token, {
          schema,
          dynamic: true,
          error: '',
          loading: false,
        });
      } else {
        ctrl.commit(token, {
          schema: null,
          dynamic: Boolean(panel.dynamic),
          error: panel.schema ? '' : '动态面板未返回可渲染内容',
          loading: false,
        });
      }
    } catch (e: any) {
      ctrl.commit(token, {
        schema: null,
        dynamic: Boolean(panel.dynamic || panel.refreshable),
        error: panel.schema ? '' : e?.message || '动态面板暂时无法加载',
        loading: false,
      });
    }
  };
  useEffect(() => {
    const ctrl = panelControllerRef.current!;
    ctrl.setActiveKey(activePanelKey);
    if (!activePanel?.pluginId || !activePanelKey) return;
    void loadPanelQuery(activePanel);
  }, [activePanelKey, seq]);
  useEffect(() => {
    if (!activePanel && !details && !workbench.isPageEnabled(pages[page][0])) {
      navigateToPageKey('plugins');
    }
  }, [activePanel, details, page, cat.corePlugins]);
  const reload = async () => {
    const c = await api('catalog');
    setCat(c);
    setCatalogLoaded(true);
    return c;
  };
  const syncMarketInBackground = async (kind: 'official' | 'community' | 'topic') => {
    if (isTestRuntime() || !online || !catalogLoaded || marketSyncingRef.current[kind]) return;
    const updatedAt =
      kind === 'official'
        ? cat.officialUpdatedAt
        : kind === 'community'
          ? cat.communityUpdatedAt
          : cat.topicUpdatedAt;
    const now = Date.now();
    if (typeof updatedAt === 'number' && Number.isFinite(updatedAt) && now - updatedAt < MARKET_SYNC_TTL_MS) {
      return;
    }
    if (now - marketSyncAttemptRef.current[kind] < MARKET_SYNC_RETRY_MS) {
      return;
    }
    marketSyncingRef.current[kind] = true;
    marketSyncAttemptRef.current[kind] = now;
    setMarketSyncing(true);
    try {
      await api('discover', { kind });
      await reload();
      if (kind === 'topic') {
        api('checkTopicUpdates')
          .then((res) => {
            if (res) setTopicUpdates(normalizeTopicUpdates(res));
          })
          .catch(() => {});
      }
    } catch {
      // 后台静默同步失败不打扰用户
    } finally {
      marketSyncingRef.current[kind] = false;
      setMarketSyncing(
        marketSyncingRef.current.official || marketSyncingRef.current.community || marketSyncingRef.current.topic,
      );
    }
  };
  const ensureMarketSynced = (kind: 'official' | 'community' | 'topic') => {
    void syncMarketInBackground(kind);
  };
  useEffect(() => window.gate.loginState((id, status) => {
    const name = products.find(item => item.id === id)?.name || id;
    refresh(x => x + 1);
    showToast(name + (status === 'success' ? ' 登录成功，账号已同步' :
      status === 'closed' ? ' 登录窗口已关闭，可从待登录账号继续' : ' 同步失败，请检查连接后重试'));
  }), [products]);
  useEffect(() => {
    reload()
      .then((c) => {
        if (c.settings?.theme) setThemeMode(normalizeThemeMode(c.settings.theme));
        const wb = resolveWorkbenchState(c.corePlugins);
        const startIdx = typeof c.settings?.start === 'number' ? c.settings.start : pluginsPageIndex;
        const startKey = resolvePageKeyByIndex(startIdx);
        const safeStart =
          startKey && wb.isPageEnabled(startKey) ? startIdx : resolveIndexByPageKey('plugins');
        setPage(safeStart);
      })
      .catch((e) => E(e.message));
  }, []);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      window.gate
        .call('appUpdateCheck', { force: false })
        .then((res) => {
          if (live && res?.data && !res.error) setAppUpdate(res.data);
        })
        .catch(() => {});
    }, 3000);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  useEffect(() => {
    if (appUpdate?.status !== 'downloading' && appUpdate?.status !== 'verifying') return;
    let live = true;
    const timer = setInterval(() => {
      window.gate
        .call('appUpdateStatus')
        .then((res) => {
          if (live && res?.data && !res.error) setAppUpdate(res.data);
        })
        .catch(() => {});
    }, 500);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [appUpdate?.status]);
  async function checkAppUpdate(force = true) {
    if (appUpdateChecking) return;
    setAppUpdateChecking(true);
    try {
      const res = await window.gate.call('appUpdateCheck', { force });
      if (res?.data) {
        setAppUpdate(res.data);
        if (force) {
          if (res.data.error) showToast(res.data.error);
          else if (res.data.hasUpdate) setAppUpdateOpen(true);
          else showToast(`当前已是最新版本 v${res.data.currentVersion}`);
        }
      } else if (res?.error && force) {
        showToast(res.error);
      }
    } catch {
      if (force) showToast('检查更新失败，请稍后重试');
    } finally {
      setAppUpdateChecking(false);
    }
  }
  async function startAppUpdateDownload() {
    try {
      const res = await window.gate.call('appUpdateDownload');
      if (res?.data) setAppUpdate(res.data);
      else if (res?.error) {
        setAppUpdate((prev) => (prev ? { ...prev, status: 'error', error: res.error } : prev));
      }
    } catch (e: any) {
      setAppUpdate((prev) => (prev ? { ...prev, status: 'error', error: e?.message || '更新下载失败' } : prev));
    }
  }
  async function applyAppUpdate() {
    try {
      const res = await window.gate.call('appUpdateApply');
      if (res?.error) {
        setAppUpdate((prev) => (prev ? { ...prev, status: 'error', error: res.error } : prev));
        return;
      }
      if (res?.data?.message) showToast(res.data.message);
    } catch (e: any) {
      setAppUpdate((prev) => (prev ? { ...prev, status: 'error', error: e?.message || '应用更新失败' } : prev));
    }
  }
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const s = await api('status');
        if (live) {
          O(true);
          S(s);
        }
      } catch {
        if (live) {
          O(false);
          S([]);
        }
      }
    };
    if (document.visibilityState !== 'hidden') void poll();
    const stop = startVisibleInterval(() => void poll(), cat.settings.refresh * 1000);
    return () => {
      live = false;
      stop();
    };
  }, [cat.settings.refresh, seq]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (commandPaletteOpen) {
          setCommandPaletteOpen(false);
          return;
        }
        M('');
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        M('');
        setCommandPaletteOpen((open) => !open);
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [commandPaletteOpen]);
  useEffect(() => {
    if (modal !== '登录进度' || !info?.sid || info.status !== 'pending' || loading || err) return;
    const timer = setTimeout(() => mutate('poll', { product: target.id, sid: info.sid }), 3000);
    return () => clearTimeout(timer);
  }, [modal, info, loading, err, target?.id]);
  const activePack = ext?.current || p;
  const providerConfigSchema = Array.isArray(activePack?.configSchema)
    ? activePack.configSchema
    : Array.isArray(target?.configSchema)
      ? target.configSchema
      : [];
  const hasProviderConfig = providerConfigSchema.length > 0;
  const hasProviderLogs = Boolean(activePack?.codePlugin || target?.codePlugin || target?.service);
  const providerTabDefs = [
    { key: 'accounts', label: '登录账号' },
    { key: 'models', label: '模型能力' },
    ...(hasProviderConfig ? [{ key: 'config', label: '独立配置' }] : []),
    ...(hasProviderLogs ? [{ key: 'logs', label: '运行日志' }] : []),
    { key: 'about', label: '使用说明' },
  ] as const;
  const safeTab = Math.min(tab, providerTabDefs.length - 1);
  const mode = details ? (providerTabDefs[safeTab]?.key || 'accounts') : pages[page][0];
  useEffect(() => {
    if (!online || !catalogLoaded || isTestRuntime()) return;
    ensureMarketSynced('official');
    if (mode === 'plugins' && pluginsTab === 'community') {
      ensureMarketSynced('topic');
    }
  }, [online, catalogLoaded, mode, pluginsTab, cat.officialUpdatedAt, cat.topicUpdatedAt]);
  useEffect(() => {
    let live = true;
    if (activePanel) {
      return () => {
        live = false;
      };
    }
    if (mode !== 'tasks') U(null);
    E('');
    if (!details && !workbench.isPageEnabled(mode)) {
      return () => {
        live = false;
      };
    }
    if (mode === 'plugins') {
      api('usage', { days: 30 })
        .then((u) => {
          if (!live || !u?.by_gateway) return;
          const map: Record<string, number> = {};
          for (const [k, v] of Object.entries<any>(u.by_gateway)) {
            const n = Number(v?.total || 0);
            if (n > 0) map[k] = n;
          }
          setUsageByProduct(map);
        })
        .catch(() => {});
      api('checkTopicUpdates')
        .then((res) => {
          if (live && res) setTopicUpdates(normalizeTopicUpdates(res));
        })
        .catch(() => {});
      return () => {
        live = false;
      };
    }
    if (mode === 'about') {
      if (state(target)?.guides?.some((g: any) => g.profileScoped))
        api('accounts', { product: target.id, includeIdentity: true })
          .then(list => { if (live) U(list); }).catch(e => { if (live) E(e.message); });
      return () => { live = false; };
    }
    if (mode === 'tasks') {
      U([]);
      setTaskPending(true);
      const query = Object.keys(labels).find((key) => labels[key] === q.trim()) || q.trim();
      let request = 0;
      const update = () => {
        const id = ++request;
        api(archive ? 'archiveRows' : 'tasks', { offset, query, withMeta: true, pageSize, modality, status: taskStatus })
          .then((result) => {
            if (!live || id !== request) return;
            U(result.items);
            setTaskTotal(result.total);
            if (result.offset !== offset) setCurrentPage(result.offset / pageSize + 1);
          })
          .catch((e) => {
            if (live && id === request) E(e.message);
          })
          .finally(() => {
            if (live && id === request) setTaskPending(false);
          });
      };
      const timer = setTimeout(update, q ? 180 : 0);
      const stop = archive ? null : startVisibleInterval(update, 10000);
      return () => {
        live = false;
        clearTimeout(timer);
        if (stop) stop();
      };
    }
    if (mode === 'route' || mode === 'playground') {
      api('options')
        .then((x) => {
          if (live) J(x);
        })
        .catch((e) => {
          if (live) E(e.message);
        });
      return () => {
        live = false;
      };
    }
    if (mode === 'overview') {
      api('usage', { days: 7 })
        .then((u) => {
          if (live && u) setOverviewStats(u);
        })
        .catch(() => {});
      const forceRefresh = forceQuotaRefreshRef.current;
      forceQuotaRefreshRef.current = false;
      void fetchOverviewQuotas(forceRefresh).then(() => {
        if (forceRefresh && live) showToast('全部账号额度已刷新');
      });
    }
    if (mode === 'mcp') {
      api('mcpConfig')
        .then((x) => {
          if (live) setMcpInfo(x);
        })
        .catch((e) => {
          if (live) E(e.message);
        });
      return () => {
        live = false;
      };
    }
    if (mode === 'settings') {
      Promise.all([
        api('logs', { service: logService }).catch(() => ({ text: '' })),
        api('backups').catch(() => ({ backups: [] })),
        api('cacheStats').catch(() => null),
        api('storageInspect').catch(() => null),
      ]).then(([lg, bk, cache, st]) => {
        if (!live) return;
        setLogText(lg?.text || '');
        setBackups(Array.isArray(bk?.backups) ? bk.backups : []);
        if (cache) setCacheStats(cache);
        if (st) setStorageReport(st);
      });
      return () => {
        live = false;
      };
    }
    if (
      (!target && ['accounts', 'models'].includes(mode)) ||
      !['accounts', 'models', 'tasks', 'usage', 'keys', 'overview'].includes(mode) ||
      (ext && !ext.enabled)
    )
      return;
    setProfiles([]);
    if (target?.adapter === 'node-stdio' && mode === 'accounts') {
      U([]);
      return;
    }
    if (mode === 'accounts' && canWebLogin) {
      api('profiles', { product: target.id })
        .then((list) => {
          if (live) setProfiles(list);
        })
        .catch(() => {
          if (live) E('无法读取网页会话');
        });
    }
    const load = () =>
      api(mode === 'overview' ? 'tasks' : mode === 'usage' && usageArchive ? 'archiveUsage' : mode, {
        product: target?.id,
        ...(mode === 'accounts' ? { includeIdentity: true, includeBenefits: true } : {}),
        days,
      })
        .then((x) => {
          if (live) {
            U(x);
            E('');
          }
        })
        .catch((e) => {
          if (live) E(e.message);
        });
    void load();
    const stop = mode === 'overview' ? startVisibleInterval(() => void load(), 10000) : null;
    return () => {
      live = false;
      if (stop) stop();
    };
  }, [
    mode,
    activePanel?.id,
    product,
    seq,
    ext?.enabled,
    target?.id,
    logService,
    canWebLogin,
    archive,
    usageArchive,
    offset,
    pageSize,
    modality,
    taskStatus,
    days,
    mode === 'tasks' ? q : null,
  ]);
  async function work(fn: () => Promise<void>, key = '') {
    if (busyRef.current || loading) return;
    busyRef.current = true;
    L(true);
    setBusyKey(key);
    E('');
    try {
      await fn();
    } catch (e) {
      E((e as Error).message);
    } finally {
      busyRef.current = false;
      L(false);
      setBusyKey('');
    }
  }
  function confirm(title: string, action: string, args: any) {
    I({ action, args });
    M(title);
  }
  const toastMap: Record<string, string> = {
    issueKey: '子密钥已创建并复制到剪贴板',
    revoke: '客户端授权已撤销',
    alias: '账号备注已保存',
    install: '插件已安装',
    uninstall: '插件已卸载',
    rollback: '插件已回滚',
    rollbackToVersion: '已回滚至目标版本，账号与登录态已保留',
    restoreBuiltin: '已回滚至随包基线版本，账号与登录态已保留',
    reloadDevPlugin: '本地开发插件已重新加载，最新代码与模型列表已生效',
    toggle: '插件状态已更新',
    power: '服务指令已发送',
    powerAll: '批量服务指令已发送',
    sync: '账号同步已完成',
    submitCode: '账号授权码已提交',
    toggleAccount: '账号状态已更新',
    removeAccount: '账号已移除',
    cancel: '已请求停止本地任务',
    deleteGroup: '路由组已删除',
    settings: '偏好设置已保存',
    createBackup: '已创建安全配置备份',
    restoreBackup: '已从安全备份恢复配置',
  };
  const pluginLifecycleActions = new Set([
    'install',
    'rollback',
    'rollbackToVersion',
    'uninstall',
    'restoreBuiltin',
    'reloadDevPlugin',
    'toggle',
    'removeProvider',
    'importProvider',
  ]);
  function mutate(action: string, args: any = {}, key = '') {
    work(async () => {
      if (action === 'sync') showToast('如果页面显示「登录」，请点击一次，PrismGate 会自动检查同步结果。');
      const d = await api(action, args);
      if (action === 'attachArchive' || action === 'detachArchive') {
        if (!d) return;
        setArchive(action === 'attachArchive');
        if (action === 'detachArchive') setUsageArchive(false);
        setArchivePage(1);
        setArchiveQuery('');
        showToast(action === 'attachArchive' ? '已只读连接旧版作品库' : '已断开，旧版数据保持原样');
      }
      if (action === 'importProvider' && d?.id) {
        const [, freshStatus, freshUpdates] = await Promise.all([
          reload(),
          api('status').catch(() => null),
          api('checkTopicUpdates').catch(() => null),
        ]);
        if (freshStatus) {
          O(true);
          S(freshStatus);
        }
        if (freshUpdates) setTopicUpdates(normalizeTopicUpdates(freshUpdates));
        navigateToPageKey('plugins', d.id, true);
        return;
      }
      let catalogData: any;
      if (pluginLifecycleActions.has(action)) {
        const [c, freshStatus, freshUpdates] = await Promise.all([
          reload(),
          api('status').catch(() => null),
          api('checkTopicUpdates').catch(() => null),
        ]);
        catalogData = c;
        if (freshStatus) {
          O(true);
          S(freshStatus);
        }
        if (freshUpdates) setTopicUpdates(normalizeTopicUpdates(freshUpdates));
      } else {
        catalogData = await reload();
      }
      if (action === 'restoreBackup' && catalogData?.settings?.theme) {
        setThemeMode(normalizeThemeMode(catalogData.settings.theme));
      }
      M('');
      if (
        action === 'install' ||
        action === 'uninstall' ||
        action === 'removeProvider' ||
        action === 'importProvider'
      ) {
        if (page === pluginsPageIndex && !details) refresh((x) => x + 1);
        else navigateToPageKey('plugins');
      } else {
        refresh((x) => x + 1);
      }
      if ((action === 'login' || action === 'poll') && !isHttpExt) {
        setSecretInput('');
        I({ ...d, id: args.id, sid: d.status === 'pending' ? d.sid || args.sid : undefined });
        M('登录进度');
      } else if (action === 'login' && isHttpExt) {
        showToast('API Key 账号已保存');
      } else if (d && toastMap[action]) {
        showToast(toastMap[action]);
      }
    }, key);
  }
  function preview(kind: string, value = '') {
    if (kind === 'folder') {
      work(async () => {
        const x = await api('folder');
        if (x) {
          I(x);
          M('确认安装');
        }
      });
      return;
    }
    if (kind === 'tgz') {
      work(async () => {
        const x = await api('tgz');
        if (!x) return;
        if (x.importedProvider) {
          const [, freshStatus, freshUpdates] = await Promise.all([
            reload(),
            api('status').catch(() => null),
            api('checkTopicUpdates').catch(() => null),
          ]);
          if (freshStatus) {
            O(true);
            S(freshStatus);
          }
          if (freshUpdates) setTopicUpdates(normalizeTopicUpdates(freshUpdates));
          M('');
          showToast('本地代码插件已导入，请进入插件详情核对摘要并授权');
          if (x.id) navigateToPageKey('plugins', x.id, true);
          else if (page === pluginsPageIndex && !details) refresh((n) => n + 1);
          else navigateToPageKey('plugins');
          return;
        }
        I(x);
        M('确认安装');
      });
      return;
    }
    const seq = ++previewSeqRef.current;
    E('');
    I({ loading: true, kind, spec: value });
    M('确认安装');
    api('preview', { kind, spec: value })
      .then((x) => {
        if (previewSeqRef.current !== seq) return;
        if (x) {
          I(x);
        } else {
          I({ error: '未能获取到插件预览信息，请稍后重试', kind, spec: value });
        }
      })
      .catch((e: any) => {
        if (previewSeqRef.current !== seq) return;
        I({ error: e?.message || '拉取插件信息失败，请检查网络连接后重试', kind, spec: value });
      });
  }
  function openVersionHistory(id: string) {
    const reqSeq = ++versionSeqRef.current;
    const foundName =
      products.find((x: any) => x.id === id)?.name ||
      cat.installed.find((x: any) => x.current?.id === id)?.current?.name ||
      id;
    E('');
    I({ loading: true, id, name: foundName });
    M('版本回滚');
    api('pluginVersions', { id })
      .then((res) => {
        if (versionSeqRef.current !== reqSeq) return;
        if (res) {
          I(res);
        } else {
          I({ error: '未能读取到版本历史记录，请稍后重试', id, name: foundName });
        }
      })
      .catch((e: any) => {
        if (versionSeqRef.current !== reqSeq) return;
        I({ error: e?.message || '读取版本历史失败', id, name: foundName });
      });
  }
  function install(kind = 0, s = '') {
    A(kind);
    V(s);
    M('安装插件');
  }
  function login(id = '', label = '') {
    if (isHttpExt || canDeviceOAuth) {
      const current = rows.find((r: any) => r.id === id);
      I({ id, meta: current?.meta && typeof current.meta === 'object' ? current.meta : {} });
      setEndpoint(current?.baseUrl || state(target)?.defaultUrl || target?.defaultUrl || '');
      V(label);
      setSecretInput('');
      M('配置 API Key 账号');
      return;
    }
    mutate('login', { product: target.id, id });
  }
  function mediaPreview(url: string, kind: 'image' | 'audio' | 'video', alt = '') {
    if (url.startsWith('data:' + kind + '/')) {
      if (kind === 'image') return <img src={url} alt={alt} />;
      if (kind === 'audio') return <audio src={url} controls className="w-full" />;
      return <video src={url} controls />;
    }
    try {
      const source = new URL(url);
      if (source.protocol === 'https:' && !source.username && !source.password) {
        return (
          <Button
            size="sm"
            onClick={() =>
              work(async () => {
                await api('openUrl', { url });
              })
            }
          >
            在浏览器打开 · {source.hostname}
          </Button>
        );
      }
    } catch {}
    return <small>此媒体无法直接预览</small>;
  }
  function openTaskDetail(id: string) {
    work(async () => {
      const detail = await api(archive ? 'archiveDetail' : 'taskDetail', { id });
      I(detail);
      M('任务与作品详情');
    });
  }
  function openModelTest(modelItem: any) {
    const meta: ModelTestInfo =
      typeof modelItem === 'string'
        ? { model: modelItem }
        : {
            model: String(modelItem?.id || modelItem?.model || ''),
            title: typeof modelItem?.title === 'string' ? modelItem.title : undefined,
            category: typeof modelItem?.category === 'string' ? modelItem.category : undefined,
            input: typeof modelItem?.input === 'string' ? modelItem.input : undefined,
            samplePrompt: typeof modelItem?.samplePrompt === 'string' ? modelItem.samplePrompt : undefined,
            testMediaHint: typeof modelItem?.testMediaHint === 'string' ? modelItem.testMediaHint : undefined,
          };
    I(meta);
    E('');
    setTestPrompt(defaultPromptForModel(meta));
    setTestResult(null);
    M('模型在线试运行');
  }
  const formatTaskStart = (ts?: number) => {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return { short: '—', full: '' };
    const ms = ts > 1e12 ? ts : ts * 1000;
    const d = new Date(ms);
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    const pad = (n: number) => String(n).padStart(2, '0');
    const timeStr = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    return {
      short: sameDay ? timeStr : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
      full: d.toLocaleString('zh-CN', { hour12: false }),
    };
  };
  const formatTaskElapsed = (row: any) => {
    const created = typeof row.created === 'number' && Number.isFinite(row.created) ? row.created : undefined;
    const updated = typeof row.updated === 'number' && Number.isFinite(row.updated) ? row.updated : undefined;
    const isActive = ['queued', 'processing', 'running', 'submitting'].includes(String(row.status || ''));
    const sec =
      typeof created === 'number'
        ? isActive
          ? Math.max(0, Date.now() / 1000 - (created > 1e12 ? created / 1000 : created))
          : typeof updated === 'number'
            ? Math.max(0, (updated > 1e12 ? updated / 1000 : updated) - (created > 1e12 ? created / 1000 : created))
            : undefined
        : undefined;
    if (sec === undefined || !Number.isFinite(sec)) return '—';
    const text =
      sec < 60
        ? `${sec < 10 ? sec.toFixed(1) : Math.round(sec)} 秒`
        : `${Math.floor(sec / 60)} 分 ${String(Math.round(sec % 60)).padStart(2, '0')} 秒`;
    return isActive ? `已耗时 ${text}` : `耗时 ${text}`;
  };
  const rows = Array.isArray(data) ? data : [];
  const jobs = rows.slice(0, page === resolveIndexByPageKey('overview') ? 8 : pageSize).map((x) => {
    const started = formatTaskStart(x.created);
    const elapsed = formatTaskElapsed(x);
    return (
      <Row key={x.id} onClick={() => openTaskDetail(x.id)}>
        <span className="logo-box text-soft">
          <Icon i={2} size={16} />
        </span>
        <span className="fill">
          <b className="font-medium text-ink">{x.model || tr(x.kind)}</b>
          <br />
          <small className="font-mono text-muted tabular-nums" title={started.full ? `发起于 ${started.full} · ${x.id}` : x.id}>
            {started.short} · {elapsed} · #{String(x.id || '').slice(0, 8)}
          </small>
          {x.uncertain && (
            <div role="status" className="text-warning">
              结果待确认，不要重新提交
            </div>
          )}
        </span>
        {!!x.pollable && ['queued', 'processing', 'running', 'unknown'].includes(x.status) && (
          <Button
            size="sm"
            disabled={loading}
            onClick={(e) => {
              e.stopPropagation();
              mutate('refreshTask', { id: x.id });
            }}
          >
            查询进度
          </Button>
        )}
        {x.archived && <Tag>历史只读</Tag>}
        <Badge value={tr(x.status)} good={x.status === 'succeeded'} />
        {!x.archived && ['running', 'queued', 'processing', 'unknown'].includes(x.status) && (
          <Button
            size="sm"
            variant="danger"
            onClick={(e) => {
              e.stopPropagation();
              confirm('停止本地任务，上游可能仍在执行', 'cancel', { id: x.id });
            }}
          >
            取消
          </Button>
        )}
      </Row>
    );
  });
  const pack = ext?.current || p;
  const endpointUrl = cat.apiPort ? 'http://127.0.0.1:' + cat.apiPort + '/v1' : '';
  function body() {
    if (activePanel && activePanelView) {
      const panelDynamic = Boolean(activePanelRuntime?.dynamic);
      const panelLoading = Boolean(activePanelRuntime?.loading);
      const panelError = activePanelRuntime?.error || '';
      const currentPanel = activePanel;
      const currentKey = activePanelKey;
      return (
        <DeclarativePanelView
          key={currentKey}
          panel={activePanelView}
          onCopy={copyText}
          dynamic={panelDynamic}
          loading={panelLoading}
          error={panelError || undefined}
          onRefresh={
            panelDynamic
              ? () => {
                  void loadPanelQuery(currentPanel);
                }
              : undefined
          }
          onAction={async (actionId, payload) => {
            const ctrl = panelControllerRef.current!;
            const token = ctrl.begin(currentKey, { silent: true, dynamic: true, preserveSchema: true });
            try {
              const res = await api('panelAction', {
                pluginId: currentPanel.pluginId,
                actionId,
                payload,
              });
              if (!ctrl.isCurrent(token)) return;
              const schema = extractPanelSchema(res);
              if (schema) {
                ctrl.commit(token, {
                  schema,
                  dynamic: true,
                  error: '',
                  loading: false,
                });
                return;
              }
              await loadPanelQuery(currentPanel, true);
            } catch (e: any) {
              ctrl.commit(token, {
                error: e?.message || '面板操作失败',
                loading: false,
              });
            }
          }}
        />
      );
    }
    if (details && nonProviderExt && ext?.current) {
      return (
        <NonProviderPluginDetail
          tab={extensionTab}
          setTab={setExtensionTab}
          key={product}
          ext={ext}
          pack={pack}
          logo={logo(pack?.icon ? pack : ext.current)}
          loading={loading}
          registeredPanels={registeredPanels}
          activeThemeId={activeThemeId}
          onToggle={() => mutate('toggle', { id: product })}
          onOpenVersions={() => openVersionHistory(product)}
          onRollback={() =>
            ext?.previous && confirm('回滚到 ' + ext.previous.version, 'rollback', { id: product })
          }
          onUninstall={() => confirm('卸载扩展将清除账号、配置和回滚记录。若仍有未完成任务，会拒绝卸载。', 'uninstall', { id: product })}
          onApplyTheme={(themeId) => selectThemeId(themeId)}
          onOpenPanel={(panelId) => {
            setActivePanelId(panelId);
            D(false);
            Prod('');
            M('');
            E('');
          }}
          onLoadConfig={() => api('pluginConfig', { id: product })}
          onSaveConfig={async (config, reset) => {
            const res = await api('savePluginConfig', { id: product, config, reset: Boolean(reset) });
            if (activeCustomTheme && (activeCustomTheme.pluginId === product || activeThemePack?.id === product)) {
              setActiveThemePluginConfig(res?.config && typeof res.config === 'object' ? res.config : {});
            }
            return res;
          }}
          onLoadLogs={() => api('pluginLogs', { id: product, limit: 80 })}
          onClearLogs={async () => {
            await api('clearPluginLogs', { id: product });
            showToast('已清空该插件诊断日志');
          }}
          onCatalogRefresh={() => reload()}
          onToast={showToast}
          onCopy={copyText}
          onOpenUrl={(url) =>
            work(async () => {
              await api('openUrl', { url });
            })
          }
        />
      );
    }
    if (details && !target) return <Empty>插件已移除</Empty>;
    if (ext && !ext.enabled && mode !== 'about') return <Empty>扩展已停用，请在使用说明中启用。</Empty>;
    switch (mode) {
      case 'overview': {
        const isOfficialExt = (entry: any) =>
          entry?.tier === 'official' ||
          entry?.current?.tier === 'official' ||
          /^@prismgate\/plugin-/.test(String(entry?.current?.packageName || ''));
        const enabledOfficialCount =
          products.length +
          enabledExtensions.filter((e: any) => isOfficialExt(e) && !products.some((p) => p.id === e?.current?.id))
            .length;
        const communityTotalCount = (cat.installed || []).filter((e: any) => !isOfficialExt(e)).length;
        const enabledCommunityCount = enabledExtensions.filter((e: any) => !isOfficialExt(e)).length;
        return (
          <OverviewPage
            expandedQuotas={expandedQuotas}
            toggleQuota={(id) => setExpandedQuotas((prev) => ({ ...prev, [id]: !prev[id] }))}
            online={online}
            runningCount={runningCount}
            totalActivePlugins={totalActivePlugins}
            productsCount={enabledOfficialCount}
            installedCount={communityTotalCount}
            enabledExtensionsCount={enabledCommunityCount}
            totalReadyAccounts={totalReadyAccounts}
            totalAccounts={totalAccounts}
            warnProductsCount={warnProductsCount}
            recentTasksCount={data?.length}
            endpointUrl={endpointUrl}
            jobs={jobs}
            onManageKeys={() => navigateToPageKey('keys')}
            onManageRoutes={() => navigateToPageKey('route')}
            onBrowseOfficial={() => {
              navigateToPageKey('plugins');
              setPluginsTab('official');
              ensureMarketSynced('official');
            }}
            onCopyEndpoint={() => copyText(endpointUrl, '接口地址已复制')}
            todaySummary={overviewStats?.summary?.today}
            dailySeries={overviewStats?.daily_series}
            accountQuotas={overviewQuotas}
            quotasLoading={overviewQuotasLoading}
            onSyncQuotaAccount={syncOverviewQuotaAccount}
            showRecentTasks={
              resolveCorePlugins(cat.corePlugins).find((item) => item.id === 'core.overview')?.config
                ?.showRecentTasks !== false
            }
            onOpenTasks={workbench.isPageEnabled('tasks') ? () => navigateToPageKey('tasks') : undefined}
            onOpenPlayground={workbench.isPageEnabled('playground') ? () => navigateToPageKey('playground') : undefined}
            onOpenDiagnostics={() => {
              settingsPageState.setSection('diag');
              navigateToPageKey('settings');
            }}
          />
        );
      }
      case 'plugins':
        return (
          <PluginsPage
            viewState={pluginsPageState}
            tab={Math.max(0, PLUGINS_TABS.indexOf(pluginsTab))}
            onTabChange={(n) => {
              const nextTab = PLUGINS_TABS[n] ?? 'installed';
              setPluginsTab(nextTab);
              if (nextTab === 'official') ensureMarketSynced('official');
              if (nextTab === 'community') ensureMarketSynced('topic');
            }}
            query={pluginQueries[pluginsTab] ?? ''}
            onQueryChange={(value) => setPluginQueries((prev) => ({ ...prev, [pluginsTab]: value }))}
            filterAttention={filter}
            onToggleFilterAttention={() => F(!filter)}
            capFilter={pluginCaps[pluginsTab] ?? ''}
            onCapFilterChange={(value) => setPluginCaps((prev) => ({ ...prev, [pluginsTab]: value }))}
            products={products}
            installed={cat.installed || []}
            official={cat.official || []}
            community={cat.community || []}
            topic={cat.topic || []}
            officialUpdatedAt={cat.officialUpdatedAt ?? null}
            communityUpdatedAt={cat.communityUpdatedAt ?? null}
            topicUpdatedAt={cat.topicUpdatedAt ?? null}
            marketSyncing={marketSyncing}
            topicUpdates={topicUpdates}
            services={services}
            online={online}
            loading={loading}
            busyKey={busyKey}
            usageByProduct={usageByProduct}
            corePlugins={cat.corePlugins}
            workspaceProfiles={cat.workspaceProfiles}
            missingDependencies={Array.isArray(cat.missingDependencies) ? cat.missingDependencies : []}
            tr={tr}
            renderLogo={(item, boxed = true) => logo(item, boxed)}
            onOpenPlugin={(id) => navigateToPageKey('plugins', id, true)}
            onOpenInstall={() => install()}
            onOpenPageKey={(pageKey) => {
              navigateToPageKey(pageKey);
            }}
            onPowerAll={(op) =>
              confirm(
                op === 'start' ? '启动所有未运行的内置产品网关' : '停止所有运行中的产品网关（可能中断进行中任务）',
                'powerAll',
                { op },
              )
            }
            onPreview={(kind, specValue) => preview(kind, specValue)}
            onAutoSync={(kind) => ensureMarketSynced(kind)}
            onOpenCoreConfig={(item) => setCoreConfigPlugin(item)}
            onToggleCorePlugin={(id, enabled) =>
              work(async () => {
                const res = await api('toggleCorePlugin', { id, enabled });
                if (Array.isArray(res?.corePlugins)) {
                  setCat((prev: any) => ({ ...prev, corePlugins: res.corePlugins }));
                }
                const fresh = await reload();
                const list = resolveCorePlugins(res?.corePlugins ?? fresh?.corePlugins);
                const item = list.find((entry) => entry.id === id);
                const actualEnabled = typeof res?.enabled === 'boolean' ? res.enabled : enabled;
                showToast(`已${actualEnabled ? '开启' : '关闭'}「${item?.name || id}」`);
              }, 'toggle-core-' + id)
            }
            onApplyWorkspaceProfile={(profileId) =>
              work(async () => {
                const res = await api('applyWorkspaceProfile', { profileId });
                if (Array.isArray(res?.corePlugins)) {
                  setCat((prev: any) => ({ ...prev, corePlugins: res.corePlugins }));
                }
                const fresh = await reload();
                const profiles = resolveWorkspaceProfiles(fresh?.workspaceProfiles ?? cat.workspaceProfiles);
                const profile = profiles.find((entry) => entry.id === profileId);
                showToast(profile ? `已切换工作区预设「${profile.name}」` : '已切换工作区预设');
              }, 'apply-profile-' + profileId)
            }
            onDiscover={(kind, silent) =>
              silent
                ? ensureMarketSynced(kind)
                : work(
                    async () => {
                      await api('discover', { kind });
                      await reload();
                      if (kind === 'topic') {
                        api('checkTopicUpdates')
                          .then((res) => {
                            if (res) setTopicUpdates(normalizeTopicUpdates(res));
                          })
                          .catch(() => {});
                      }
                      showToast(kind === 'official' ? '官方插件更新已检查' : '社区插件目录已同步');
                    },
                    kind === 'official' ? 'discover-official' : 'discover',
                  )
            }
            headerActions={
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    work(async () => {
                      await api('openUrl', {
                        url: 'https://github.com/prismgate-dev/PrismGate/blob/main/docs/plugin-development.md',
                      });
                      showToast('已在浏览器打开插件开发指南');
                    })
                  }
                >
                  开发指南 ↗
                </Button>
                <Button variant="primary" size="sm" onClick={() => install()}>
                  <Icon i={5} size={14} />
                  安装插件
                </Button>
              </>
            }
          />
        );
      case 'accounts':
        return (
          <PluginAccountsTab
            target={target}
            ext={ext}
            rows={rows}
            profiles={profiles}
            loaded={Boolean(data)}
            canWebLogin={canWebLogin}
            canDeviceOAuth={canDeviceOAuth}
            isHttpExt={isHttpExt}
            onOpenDeviceOAuth={() => setDeviceOAuthOpen(true)}
            loading={loading}
            busyKey={busyKey}
            seq={seq}
            tr={tr}
            work={work}
            mutate={mutate}
            confirm={confirm}
            reload={reload}
            refresh={() => refresh((n) => n + 1)}
            showToast={showToast}
            onUpdateApiKey={login}
            onEditAlias={(id, alias) => {
              I({ id });
              V(alias);
              M('账号备注');
            }}
          />
        );
      case 'models':
        return (
          <PluginModelsTab
            viewState={pluginModelsTabState}
            target={target}
            pack={pack}
            ext={ext}
            codeEnabled={codeEnabled}
            isHttpExt={isHttpExt}
            rows={rows}
            loaded={Boolean(data)}
            query={modelQuery}
            onQueryChange={setModelQuery}
            match={matches(modelQuery)}
            online={online}
            loading={loading}
            busyKey={busyKey}
            tr={tr}
            renderLogo={logo}
            onRefreshModels={() =>
              work(async () => {
                const fresh = await api('refreshModels', { product: target.id });
                U(fresh);
                showToast(`已按当前账号刷新 ${Array.isArray(fresh) ? fresh.length : 0} 个模型`);
              }, 'refreshModels')
            }
            onOpenDeployGuide={(url) => work(() => api('openUrl', { url }))}
            onOpenModelTest={openModelTest}
            onOpenRouteCheck={(fullModelId) => {
              R(fullModelId);
              navigateToPageKey('route');
            }}
            onProbeModels={async (modelIds) => {
              const res = await api('probeModels', { product: target.id, modelIds });
              if (Array.isArray(res)) return res;
              if (Array.isArray(res?.results)) return res.results;
              if (Array.isArray(res?.models)) return res.models;
              return [];
            }}
          />
        );
      case 'config':
        return (
          <div className="pad">
            <PluginConfigPanel
              pluginId={product}
              pluginVersion={pack?.version}
              initialSchema={providerConfigSchema}
              onLoadConfig={() => api('pluginConfig', { id: product })}
              onSaveConfig={async (config, reset) => {
                const res = await api('savePluginConfig', { id: product, config, reset: Boolean(reset) });
                showToast(reset ? '已恢复默认配置' : '插件配置已保存并生效');
                return res;
              }}
            />
          </div>
        );
      case 'logs':
        return (
          <div className="pad">
            <PluginLogsPanel
              pluginId={product}
              isDevMount={Boolean(pack?.devMount || target?.devMount)}
              onLoadLogs={() => api('pluginLogs', { id: product, limit: 80 })}
              onClearLogs={async () => {
                await api('clearPluginLogs', { id: product });
                showToast('已清空该插件诊断日志');
              }}
            />
          </div>
        );
      case 'about': {
        const officialCatalog = [
          ...(cat.official || []),
          ...(cat.community || []).filter(
            (item: any) =>
              item.tier === 'official' && !(cat.official || []).some((o: any) => o.id && o.id === item.id),
          ),
        ];
        const isOfficialTarget = Boolean(
          !ext ||
            ext?.tier === 'official' ||
            ext?.current?.tier === 'official' ||
            /^@prismgate\/plugin-/.test(String(ext?.current?.packageName || '')),
        );
        const extTopicUpdate = !isOfficialTarget && ext?.current?.id ? topicUpdates?.[ext.current.id] : undefined;
        const hasExtTopicUpdate = Boolean(extTopicUpdate && extTopicUpdate.latestCommit !== ext?.current?.commit);
        const availableUpdate = isOfficialTarget
          ? findOfficialUpdate(ext?.current || p, officialCatalog)
          : hasExtTopicUpdate
            ? { kind: 'git', spec: extTopicUpdate!.latestSpec }
            : findCommunityUpdate(ext.current, [...(cat.topic || []), ...(cat.community || [])]);
        return (
          <PluginAboutView
            key={[target.id, pack.version, pack.bundleSha256, pack.commit].join(':')}
            target={target}
            pack={pack}
            ext={ext}
            serviceState={state(p)}
            logo={logo(pack.icon ? pack : target)}
            tr={tr}
            rows={rows}
            loading={loading}
            availableUpdate={availableUpdate}
            onCheckPrerequisites={() => api('checkPrerequisites', { product: pack.id })}
            onRefreshModels={() => refresh((x) => x + 1)}
            renderProfileGuide={(g) => (
              <ProfileGuide key={target.id} product={target.id} guide={g} rows={rows} onError={showToast} />
            )}
            onOpenUrl={async (url) => {
              try {
                await api('openUrl', { url });
                showToast('已在浏览器打开链接');
              } catch (e: any) {
                E(e.message);
              }
            }}
            onRevealFile={async (filePath) => {
              try {
                await api('revealFile', { pluginId: product, path: filePath });
                showToast('已在资源管理器定位文件，路径已复制');
              } catch (e: any) {
                E(e.message);
              }
            }}
            onCopy={copyText}
            onAction={{
              toggle: () => mutate('toggle', { id: product }),
              upgrade: () => availableUpdate && preview(availableUpdate.kind, availableUpdate.spec),
              reload: () =>
                pack.kind === 'folder'
                  ? preview('folder')
                  : pack.kind === 'tgz'
                    ? preview('tgz')
                    : install(pack.kind === 'npm' ? 1 : 0, pack.source),
              reloadDev: () => mutate('reloadDevPlugin', { id: product }),
              versions: () => openVersionHistory(product),
              rollback: () =>
                ext?.previous && confirm('回滚到 ' + ext.previous.version, 'rollback', { id: product }),
              restoreBuiltin: () =>
                confirm('回滚至随包基线版本（保留当前账号与登录态）', 'restoreBuiltin', { id: product }),
              uninstall: () =>
                ext
                  ? confirm('卸载扩展将停止在途调用，并清除该插件的账号、配置和回滚记录。若仍有未完成任务，会拒绝卸载。', 'uninstall', { id: product })
                  : confirm(
                      '卸载该官方插件？后续可随时在「官方插件」标签页重新安装，已登录账号与会话数据将保留。',
                      'uninstall',
                      { id: product },
                    ),
              manageAuth: () => T(0),
              power: () =>
                confirm(state(p)?.running ? '停止服务可能中断任务' : '启动服务', 'power', {
                  product,
                  op: state(p)?.running ? 'stop' : 'start',
                }),
            }}
          />
        );
      }

      case 'route':
        return (
          <RoutesPage
            viewState={routesPageState}
            groups={cat.groups || []}
            options={options}
            model={model}
            onModelChange={R}
            loading={loading}
            busyKey={busyKey}
            tr={tr}
            work={work}
            confirm={confirm}
            reload={reload}
            showToast={showToast}
          />
        );
      case 'tasks':
        return (
          <TasksPage
            viewState={tasksPageState}
            q={q}
            archive={archive}
            hasArchive={Boolean(cat.hasArchive)}
            offset={offset}
            total={taskTotal}
            loading={loading || taskPending}
            jobs={jobs}
            rawRows={rows}
            onSelectTask={(row) => {
              if (row?.id) openTaskDetail(row.id);
            }}
            fetchMediaPreview={(args) => api('fetchMediaPreview', args)}
            tr={tr}
            onQuery={(value) => {
              (archive ? setArchiveQuery : setTaskQuery)(value);
              setCurrentPage(1);
            }}
            onToggleArchive={() => setArchive(!archive)}
            onAttachArchive={() => mutate('attachArchive')}
            onDetachArchive={() => mutate('detachArchive')}
            onPageChange={setCurrentPage}
          />
        );
      case 'usage':
        return (
          <StatsPage
            days={days}
            archive={usageArchive}
            hasArchive={Boolean(cat.hasArchive)}
            data={data}
            tr={tr}
            onDays={setDays}
            onToggleArchive={() => setUsageArchive(!usageArchive)}
          />
        );
      case 'keys':
        return (
          <AccessPage
            viewState={accessPageState}
            endpointUrl={endpointUrl}
            loaded={Boolean(data)}
            rows={rows}
            onCreateKey={() => {
              V('');
              M('创建子密钥');
            }}
            onCopyEndpoint={() => copyText(endpointUrl, '接口地址已复制')}
            onRevoke={(id) => confirm('撤销此客户端授权', 'revoke', { id })}
          />
        );
      case 'playground':
        return (
          <PlaygroundPage
            viewState={playgroundPageState}
            options={Array.isArray(options) ? options : []}
            products={products}
            installed={cat.installed || []}
            online={online}
            loading={loading}
            onRunTest={({ product: prodId, model, prompt }) =>
              api('testModel', { product: prodId, model, prompt })
            }
            onCopy={copyText}
            onOpenUrl={(url) =>
              work(async () => {
                await api('openUrl', { url });
              })
            }
            onBrowsePlugins={() => navigateToPageKey('plugins')}
            fetchMediaPreview={(args) => api('fetchMediaPreview', args)}
          />
        );
      case 'mcp':
        return (
          <McpPage
            clientTab={clientTab}
            setClientTab={setClientTab}
            apiPort={typeof cat.apiPort === 'number' ? cat.apiPort : 0}
            mcpInfo={mcpInfo}
            loading={loading}
            onRefresh={() =>
              work(async () => {
                const fresh = await api('mcpConfig');
                setMcpInfo(fresh);
                showToast('MCP & Skills 配置已刷新');
              }, 'refresh-mcp')
            }
            onCopy={copyText}
            onOpenConfig={() => {
              const mcpCore = resolveCorePlugins(cat.corePlugins).find((item) => item.id === 'core.mcp');
              if (mcpCore) setCoreConfigPlugin(mcpCore);
            }}
            onEnableMcp={() =>
              work(async () => {
                const res = await api('toggleCorePlugin', { id: 'core.mcp', enabled: true });
                if (Array.isArray(res?.corePlugins)) {
                  setCat((prev: any) => ({ ...prev, corePlugins: res.corePlugins }));
                }
                const fresh = await api('mcpConfig');
                setMcpInfo(fresh);
                showToast('已启用 MCP & Skills 服务');
              }, 'enable-mcp')
            }
            onLinkSkill={(targetId) =>
              work(async () => {
                const res = await api('linkAgentSkill', { targetId });
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                const extra = res?.backupDir ? '（原目录已备份）' : '';
                showToast(`已将 Skill 符号链接到 ${res?.label || targetId}${extra}`);
              }, `link-skill-${targetId}`)
            }
            onUnlinkSkill={(targetId) =>
              work(async () => {
                const res = await api('unlinkAgentSkill', { targetId });
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                showToast(`已取消 ${res?.label || targetId} 的 Skill 链接`);
              }, `unlink-skill-${targetId}`)
            }
            onLinkAllDetectedSkills={() =>
              work(async () => {
                const res = await api('linkAllDetectedSkills');
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                const count = Array.isArray(res?.linked) ? res.linked.length : 0;
                showToast(`已为 ${count} 个已检测 Agent 链接 PrismGate Skill`);
              }, 'link-all-skills')
            }
            onSyncAllDetectedMcp={() =>
              work(async () => {
                const res = await api('syncAllDetectedMcp');
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                const count = Array.isArray(res?.synced) ? res.synced.length : 0;
                const conflicts = Array.isArray(res?.conflicts) ? res.conflicts.length : 0;
                const extra = conflicts > 0 ? `（跳过 ${conflicts} 个手动配置）` : '';
                showToast(`已为 ${count} 个已检测 Agent 同步 PrismGate MCP${extra}`);
              }, 'sync-all-mcp')
            }
            onSyncMcp={(targetId) =>
              work(async () => {
                const res = await api('syncAgentMcp', { targetId });
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                showToast(`已将 PrismGate MCP 同步到 ${res?.label || targetId}`);
              }, `sync-mcp-${targetId}`)
            }
            onRemoveMcp={(targetId) =>
              work(async () => {
                const res = await api('removeAgentMcp', { targetId });
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                showToast(`已从 ${res?.label || targetId} 移除 PrismGate MCP`);
              }, `remove-mcp-${targetId}`)
            }
            onRotateAgentKey={() =>
              work(async () => {
                const res = await api('rotateAgentKey');
                if (res?.skill) {
                  setMcpInfo((prev: any) => (prev ? { ...prev, skill: res.skill } : prev));
                }
                showToast('已重新生成本机专用子密钥并更新托管库');
              }, 'rotate-agent-key')
            }
            onOpenSkillFolder={(dir) =>
              work(async () => {
                await api('openSkillFolder', { dir });
              }, 'open-skill-folder')
            }
          />
        );
      case 'settings':
        return (
          <SettingsPage
            viewState={settingsPageState}
            nav={nav}
            settings={cat.settings}
            themeMode={themeMode}
            registeredThemes={registeredThemes}
            activeThemeId={activeThemeId}
            onSelectThemeId={selectThemeId}
            backups={backups}
            products={products}
            logService={logService}
            logText={logText}
            diagnostics={diagnostics}
            diagLoading={diagLoading}
            loading={loading}
            cacheStats={cacheStats}
            cacheBusy={cacheBusy}
            showStorageSection={workbench.isCoreEnabled('core.storage')}
            showBackupSection={workbench.isCoreEnabled('core.backup')}
            appUpdate={appUpdate}
            appUpdateChecking={appUpdateChecking}
            apiAvailable={cat.apiAvailable}
            apiListenError={cat.apiListenError}
            onCheckAppUpdate={() => void checkAppUpdate(true)}
            onOpenAppUpdate={() => setAppUpdateOpen(true)}
            storage={{
              report: storageReport,
              busy: storageBusy,
              onInspect: () => {
                if (storageBusy) return;
                setStorageBusy('inspect');
                E('');
                api('storageInspect')
                  .then((res) => {
                    setStorageReport(res);
                    showToast('存储空间统计已更新');
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanCaches: () => {
                if (storageBusy) return;
                setStorageBusy('caches');
                E('');
                api('storageCleanCaches')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`安全缓存清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanOrphans: () => {
                if (storageBusy) return;
                setStorageBusy('orphans');
                E('');
                api('storageCleanOrphans')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`孤儿分区清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onCleanAssets: () => {
                if (storageBusy) return;
                setStorageBusy('assets');
                E('');
                api('storageCleanAssets')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`过期资产清理完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
              onMaintainDb: () => {
                if (storageBusy) return;
                setStorageBusy('db');
                E('');
                api('storageMaintainDb')
                  .then(async (res) => {
                    const freed = extractFreedBytes(res);
                    const fresh = await api('storageInspect').catch(() => null);
                    if (fresh) setStorageReport(fresh);
                    showToast(`数据库优化完成，释放 ${formatFreedMb(freed)}（已保留全部账号登录态与凭据）`);
                  })
                  .catch((e) => E((e as Error).message))
                  .finally(() => setStorageBusy(''));
              },
            }}
            onChangeTheme={changeTheme}
            onChangeSettings={(next) => mutate('settings', next)}
            onCreateBackup={() => mutate('createBackup')}
            onRestoreBackup={(id) =>
              confirm('恢复此安全备份（仅恢复偏好设置与路由组，不覆盖账号凭据与子密钥）', 'restoreBackup', {
                id,
              })
            }
            onRunDiagnostics={() => {
              if (diagLoading) return;
              setDiagLoading(true);
              E('');
              api('diagnostics')
                .then((res) => {
                  setDiagnostics(res);
                  showToast('系统诊断已完成');
                })
                .catch((e) => E((e as Error).message))
                .finally(() => setDiagLoading(false));
            }}
            onChangeLogService={setLogService}
            onRefreshLog={() => refresh((x) => x + 1)}
            onRefreshCache={() => {
              if (cacheBusy) return;
              setCacheBusy(true);
              api('cacheStats')
                .then((res) => setCacheStats(res))
                .catch((e) => E((e as Error).message))
                .finally(() => setCacheBusy(false));
            }}
            onClearCache={(includeLogs) => {
              if (cacheBusy) return;
              setCacheBusy(true);
              E('');
              api('clearCache', { includeLogs })
                .then((res) => {
                  setCacheStats(res);
                  const freed = Number(res?.freedBytes || 0);
                  showToast(freed > 0 ? `已清理缓存，释放 ${freed} 字节` : '缓存已清理');
                })
                .catch((e) => E((e as Error).message))
                .finally(() => setCacheBusy(false));
            }}
          />
        );
    }
  }
  const effectsVisible = Boolean(activeThemeEffects?.enabled && activeThemeEffects.preset);
  const subviews: Record<string, string | number> = {
    plugins: pluginsTab,
    tasks: [tasksPageState.view, archive, offset].join(':'),
    usage: [usageArchive, days].join(':'),
    settings: settingsPageState.section,
    keys: accessPageState.tab,
    mcp: clientTab,
  };
  const scrollView = activePanel ? 'panel:' + activePanel.id
    : details ? 'detail:' + product + ':' + (nonProviderExt ? extensionTab : tab)
    : 'page:' + mode + ':' + (subviews[mode] ?? '');
  const breadcrumbItems = activePanel
    ? [
        { label: panelGroupTitle(activePanel) },
        { label: activePanel.label },
      ]
    : details
      ? [
          { label: '工作区' },
          { label: '插件', onClick: () => navigateToPageKey('plugins') },
          { label: title || pack?.name || '插件详情' },
        ]
      : [
          { label: pageGroupLabel(page) },
          { label: nav[page] },
        ];
  return (
    <>
    <ThemeEffectsCanvas effects={activeThemeEffects} />
    <section
      className={'app relative z-[1]' + (sidebarCollapsed ? ' sidebar-collapsed' : '')}
      style={effectsVisible ? { background: 'transparent' } : undefined}
    >
      <div className="sidebar-wrap relative flex shrink-0">
      <aside>
        <div className="sidebar-top flex items-center shrink-0">
          <Button
            variant="brand"
            title="返回首页"
            aria-label="PrismGate"
            className="group/brand min-w-0 flex-1"
            onClick={() => navigateToPageKey(workbench.isPageEnabled('overview') ? 'overview' : 'plugins')}
          >
            <span className="inline-flex size-7 items-center justify-center rounded-[8px] bg-raised/90 border border-edge-strong/60 shadow-xs overflow-hidden shrink-0 transition-transform duration-150 group-hover/brand:scale-[1.03]">
              <img width="22" height="22" src="logo.svg" alt="PrismGate" className="size-[22px] object-contain" />
            </span>
            <span className="sidebar-label font-semibold tracking-tight text-[15px] text-ink truncate">PrismGate</span>
          </Button>
        </div>
        {(() => {
          const workspaceIndices = listCoreViewsByGroup('workspace')
            .map((view) => view.index)
            .filter((i) => workbench.isPageEnabled(pages[i][0]));
          const manageIndices = listCoreViewsByGroup('manage')
            .map((view) => view.index)
            .filter((i) => workbench.isPageEnabled(pages[i][0]));
          return (
            <>
              {workspaceIndices.length > 0 && <div className="caption">工作区</div>}
              {workspaceIndices.map((i) => (
                <NavItem
                  key={i}
                  active={!activePanel && page === i}
                  title={nav[i]}
                  aria-label={nav[i]}
                  onClick={() => setPage(i)}
                >
                  <Icon i={glyph[i]} />
                  <span>{nav[i]}</span>
                  {i === 1 && <span className="count">{products.length + cat.installed.length}</span>}
                </NavItem>
              ))}
              {workspacePanels.map((panelItem) => (
                <NavItem
                  key={panelItem.id}
                  active={activePanel?.id === panelItem.id}
                  title={panelItem.label}
                  aria-label={panelItem.label}
                  onClick={() => {
                    setActivePanelId(panelItem.id);
                    D(false);
                    Prod('');
                    M('');
                    E('');
                  }}
                >
                  <PanelNavIcon panel={panelItem} />
                  <span className="truncate">{panelItem.label}</span>
                </NavItem>
              ))}
              {extensionPanels.length > 0 && (
                <>
                  <div className="caption">扩展面板</div>
                  {extensionPanels.map((panelItem) => (
                    <NavItem
                      key={panelItem.id}
                      active={activePanel?.id === panelItem.id}
                      title={panelItem.label}
                      aria-label={panelItem.label}
                      onClick={() => {
                        setActivePanelId(panelItem.id);
                        D(false);
                        Prod('');
                        M('');
                        E('');
                      }}
                    >
                      <PanelNavIcon panel={panelItem} />
                      <span className="truncate">{panelItem.label}</span>
                    </NavItem>
                  ))}
                </>
              )}
              {(manageIndices.length > 0 || managePanels.length > 0) && (
                <>
                  <div className="fill" />
                  <div className="caption">管理</div>
                </>
              )}
              {manageIndices.map((i) => (
                <NavItem
                  key={i}
                  active={!activePanel && page === i}
                  title={nav[i]}
                  aria-label={nav[i]}
                  onClick={() => setPage(i)}
                >
                  <Icon i={glyph[i]} />
                  <span>{nav[i]}</span>
                </NavItem>
              ))}
              {managePanels.map((panelItem) => (
                <NavItem
                  key={panelItem.id}
                  active={activePanel?.id === panelItem.id}
                  title={panelItem.label}
                  aria-label={panelItem.label}
                  onClick={() => {
                    setActivePanelId(panelItem.id);
                    D(false);
                    Prod('');
                    M('');
                    E('');
                  }}
                >
                  <PanelNavIcon panel={panelItem} />
                  <span className="truncate">{panelItem.label}</span>
                </NavItem>
              ))}
            </>
          );
        })()}
        <div className="local !border-t-0 !px-0 !pt-2 mt-2">
          <button
            type="button"
            onClick={() => {
              settingsPageState.setSection('diag');
              navigateToPageKey('settings');
            }}
            title={
              online
                ? `网关在线 · ${runningCount}/${totalActivePlugins} 服务 · ${totalReadyAccounts} 可用账号（点击查看诊断）`
                : '网关离线 · 点击查看服务诊断与日志'
            }
            aria-label={online ? '网关在线，点击查看诊断' : '网关离线，点击查看诊断'}
            className="pulse-card w-full text-left rounded-[var(--prism-radius-panel)] border border-edge bg-surface/85 hover:bg-raised hover:border-edge-strong transition-colors duration-150 shadow-xs cursor-pointer group/pulse"
          >
            <div className="flex items-center justify-between gap-1.5 min-w-0 w-full">
              <span className="inline-flex items-center gap-2.5 min-w-0">
                <span
                  aria-hidden="true"
                  className={
                    'size-2 rounded-full shrink-0 ' +
                    (online
                      ? 'bg-positive animate-pulse shadow-[0_0_8px_var(--prism-success)]'
                      : 'bg-critical')
                  }
                />
                <span className="pulse-meta text-[12px] font-semibold text-ink truncate">
                  {online ? '网关在线' : '网关离线'}
                </span>
              </span>
              <span className="pulse-meta text-[11px] text-muted group-hover/pulse:text-accent-bright transition-colors shrink-0">
                诊断 ↗
              </span>
            </div>
            <div className="pulse-meta mt-1 text-[11px] leading-4 text-muted font-mono tabular-nums truncate">
              {online
                ? `${runningCount}/${totalActivePlugins} 服务 · ${totalReadyAccounts} 可用账号`
                : '等待后台服务连接'}
            </div>
          </button>
        </div>
      </aside>
      <button
        type="button"
        title={sidebarCollapsed ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)'}
        aria-label={sidebarCollapsed ? '展开侧边栏' : '收起侧边栏'}
        aria-expanded={!sidebarCollapsed}
        onClick={() => setSidebarCollapsed((v) => !v)}
        className="sidebar-rail-handle"
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={'transition-transform duration-200 ' + (sidebarCollapsed ? 'rotate-180' : '')}
        >
          <path d="M10 3.5L5.5 8 10 12.5" />
        </svg>
      </button>
      </div>
      <div className="main" style={effectsVisible ? { background: 'transparent' } : undefined}>
        <header>
          <Breadcrumb items={breadcrumbItems} />
          <h1 className="sr-only">{activePanel ? activePanel.label : details ? title : mode === 'plugins' ? '产品插件' : nav[page]}</h1>
          {appUpdate?.hasUpdate && (
            <button
              type="button"
              onClick={() => setAppUpdateOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-full border border-accent/40 bg-accent/15 px-2.5 py-1 text-xs font-medium text-accent-bright hover:bg-accent/25 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              title={`点击查看 PrismGate v${appUpdate.latestVersion} 更新详情`}
            >
              <span
                className={
                  'h-1.5 w-1.5 rounded-full ' +
                  (appUpdate.status === 'ready' && appUpdate.verified
                    ? 'bg-emerald-400'
                    : appUpdate.status === 'downloading' || appUpdate.status === 'verifying'
                      ? 'bg-amber-400 animate-pulse'
                      : 'bg-accent-bright')
                }
              />
              <span>
                {appUpdate.status === 'downloading'
                  ? `更新中 ${appUpdate.percent}%`
                  : appUpdate.status === 'verifying'
                    ? '校验中…'
                    : appUpdate.status === 'ready' && appUpdate.verified
                      ? '就绪 · 点击重启'
                      : `新版本 v${appUpdate.latestVersion}`}
              </span>
            </button>
          )}
          <ThemeToggle compact value={themeMode} onChange={changeTheme} />
          <button
            type="button"
            onClick={() => {
              M('');
              setCommandPaletteOpen(true);
            }}
            className="inline-flex items-center justify-between gap-2 h-8 px-2.5 sm:px-3 rounded-full border border-edge-strong/75 bg-base/85 hover:bg-raised hover:border-edge-strong text-xs text-muted hover:text-ink transition-colors duration-150 shrink-0 whitespace-nowrap min-w-[96px] sm:min-w-[144px] lg:min-w-[188px] cursor-pointer"
            title={`打开命令面板 (${detectShortcutLabel()})`}
            aria-label="打开命令面板"
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Icon i={6} size={13} />
              <span className="truncate">搜索命令</span>
            </span>
            <kbd className="kbd shrink-0">{detectShortcutLabel()}</kbd>
          </button>
        </header>
        <ViewScroll fixed={mode === 'tasks'} view={scrollView} detailId={details ? product : undefined}>
          <div className={'scroll-inner' + (mode === 'tasks' ? ' h-full min-h-0 flex flex-col' : '') + (!activePanel && !details ? ' pt-3.5' : '')}>
          {!activePanel && details && (
          <PageHeader>
            {!activePanel && details && (
              <Button variant="ghost" size="sm" onClick={() => navigateToPageKey('plugins')}>
                ← 返回
              </Button>
            )}
            {!activePanel && details && (target || (nonProviderExt && ext?.current)) && logo(target || ext.current)}
            <div className="fill">
              <div className="r gap-2">
                <h1>{!activePanel && mode === 'plugins' ? '产品插件' : title}</h1>
                {!activePanel && details && target && <Tag>模型服务</Tag>}
                {!activePanel && details && target && target.family && <Tag>{target.family}</Tag>}
                {!activePanel && details && nonProviderExt && ext?.current && (
                  <>
                    <Tag>{pluginKindLabel(pluginKindOf(ext))}</Tag>
                    {ext.current.version && (
                      <span className="text-[11px] font-mono text-muted">v{ext.current.version}</span>
                    )}
                    <Badge good={Boolean(ext.enabled)} value={ext.enabled ? '已启用' : '已停用'} />
                  </>
                )}
                {!activePanel && details && target && state(target)?.account && (
                  <Badge
                    good={accountBadgeTone(state(target).account).good}
                    value={accountBadgeTone(state(target).account).text}
                  />
                )}
              </div>
            </div>
            {!activePanel && mode === 'plugins' && (
              <div className="flex items-center flex-wrap gap-2 shrink-0">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() =>
                    work(async () => {
                      await api('openUrl', {
                        url: 'https://github.com/prismgate-dev/PrismGate/blob/main/docs/plugin-development.md',
                      });
                      showToast('已在浏览器打开插件开发指南');
                    })
                  }
                >
                  开发指南 ↗
                </Button>
                <Button variant="primary" onClick={() => install()}>
                  <Icon i={5} size={14} />
                  安装插件
                </Button>
              </div>
            )}
            {!activePanel && details && nonProviderExt && ext?.current && (() => {
              const npKind = pluginKindOf(ext);
              const npPack = pack || ext.current;
              const npThemeId = npPack?.theme?.id;
              const npPanelItem = registeredPanels.find(
                (item) => item.pluginId === npPack?.id || item.id === npPack?.id,
              );
              const npCanRollback = Boolean(
                ext?.previous || (Array.isArray(ext?.history) && ext.history.length > 0),
              );
              return (
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  {npKind === 'theme' && npThemeId && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={loading || !ext.enabled}
                      onClick={() => selectThemeId(activeThemeId === npThemeId ? '' : npThemeId)}
                    >
                      {activeThemeId === npThemeId ? '恢复默认主题' : '一键应用主题'}
                    </Button>
                  )}
                  {npKind === 'panel' && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={loading || !ext.enabled || !npPanelItem}
                      onClick={() => {
                        if (!npPanelItem) return;
                        setActivePanelId(npPanelItem.id);
                        D(false);
                        Prod('');
                        M('');
                        E('');
                      }}
                    >
                      一键打开面板
                    </Button>
                  )}
                  <Button size="sm" disabled={loading} onClick={() => mutate('toggle', { id: product })}>
                    {ext.enabled ? '停用' : '启用'}
                  </Button>
                  <Button size="sm" disabled={loading} onClick={() => openVersionHistory(product)}>
                    版本历史
                  </Button>
                  {npCanRollback && ext?.previous && (
                    <Button
                      size="sm"
                      disabled={loading}
                      onClick={() => confirm('回滚到 ' + ext.previous.version, 'rollback', { id: product })}
                    >
                      回滚至 v{ext.previous.version}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-critical/85 hover:text-critical hover:bg-critical/10"
                    disabled={loading}
                    onClick={() => confirm('卸载扩展将清除账号、配置和回滚记录。若仍有未完成任务，会拒绝卸载。', 'uninstall', { id: product })}
                  >
                    卸载
                  </Button>
                </div>
              );
            })()}
            {!activePanel && details && !nonProviderExt && (
              <div className="flex items-center flex-wrap gap-2 shrink-0">
                {(!ext || codeEnabled) && p && p.accountDriver !== 'none' && state(p) && (
                  <Button
                    size="sm"
                    variant={state(p)?.running ? 'ghost' : 'default'}
                    className={state(p)?.running ? 'border border-edge text-soft hover:text-ink' : undefined}
                    onClick={() =>
                      confirm(state(p)?.running ? '停止服务可能中断任务' : '启动服务', 'power', {
                        product: p.id,
                        op: state(p)?.running ? 'stop' : 'start',
                      })
                    }
                  >
                    {state(p)?.running ? '停止服务' : '启动服务'}
                  </Button>
                )}
                {mode === 'accounts' && canDeviceOAuth && (
                  <>
                    <Button
                      size="sm"
                      variant="default"
                      disabled={!online || (ext && !ext.enabled)}
                      onClick={() => login()}
                    >
                      导入凭证
                    </Button>
                    <Button
                      variant="primary"
                      disabled={!online || loading || (ext && !ext.enabled)}
                      onClick={() => setDeviceOAuthOpen(true)}
                    >
                      设备授权登录
                    </Button>
                  </>
                )}
                {mode === 'accounts' && isHttpExt && (
                  <Button
                    variant={canWebLogin ? 'default' : 'primary'}
                    disabled={!online || (ext && !ext.enabled)}
                    onClick={() => login()}
                  >
                    添加 API Key
                  </Button>
                )}
                {mode === 'accounts' && canWebLogin && (
                  <Button
                    variant="primary"
                    loading={busyKey === 'quickLogin'}
                    disabled={!online || loading}
                    onClick={() => {
                      if (target.accountPrompt) {
                        V('');
                        M('添加账号');
                        return;
                      }
                      work(async () => {
                        showToast('请在独立窗口完成登录，账号同步成功后窗口会自动关闭');
                        await api('quickAddProfile', { product: target.id });
                        refresh((n) => n + 1);
                      }, 'quickLogin');
                    }}
                  >
                    一键网页登录
                  </Button>
                )}
              </div>
            )}
          </PageHeader>
          )}
          {!activePanel && details && !nonProviderExt && (
            <Tabs
              items={providerTabDefs.map((t) => t.label)}
              index={safeTab}
              on={(i) => {
                if (i === safeTab) return;
                T(i);
                U(null);
              }}
            />
          )}
          {!modal && err && (
            <div className="pad">
              <Notice>
                <div className="r split">
                  <span>{err}</span>
                  <Button variant="ghost" size="sm" onClick={() => refresh((x) => x + 1)}>
                    刷新
                  </Button>
                </div>
              </Notice>
            </div>
          )}
          {!activePanel &&
          !nonProviderExt &&
          !data &&
          !err &&
          ['accounts', 'models', 'keys', 'usage', 'tasks'].includes(mode) &&
          (!ext || ext.enabled) ? (
            <LoadingState label="正在读取本机数据…" />
          ) : (
            body()
          )}
          </div>
        </ViewScroll>
        <footer>
          <span className="fill truncate">
            {(() => {
              const isOfficialExt = (entry: any) =>
                entry?.tier === 'official' ||
                entry?.current?.tier === 'official' ||
                /^@prismgate\/plugin-/.test(String(entry?.current?.packageName || ''));
              const officialCount =
                products.length +
                (cat.installed || []).filter((e: any) => isOfficialExt(e) && !products.some((p) => p.id === e?.current?.id))
                  .length;
              const communityCount = (cat.installed || []).filter((e: any) => !isOfficialExt(e)).length;
              return `${officialCount} 官方 · ${communityCount} 社区`;
            })()}
            {online && cat.apiPort ? ` · 127.0.0.1:${cat.apiPort}` : ''}
          </span>
          <span className="inline-flex items-center gap-1.5 shrink-0">
            {loading ? (
              <>
                <Spinner size={12} />
                <span>正在处理…</span>
              </>
            ) : (
              'PrismGate · 本机工作区'
            )}
          </span>
        </footer>
      </div>
      <Toast message={toast} />
      <CommandPaletteModal
        open={commandPaletteOpen}
        commands={commandRegistry}
        onClose={() => setCommandPaletteOpen(false)}
        onRun={(command) => {
          void runPaletteCommand(command);
        }}
      />
      <AppModals
        modal={modal}
        close={() => {
          previewSeqRef.current += 1;
          versionSeqRef.current += 1;
          M('');
        }}
        spec={spec}
        setSpec={V}
        src={src}
        setSrc={A}
        info={info}
        target={target}
        endpoint={endpoint}
        setEndpoint={setEndpoint}
        secretInput={secretInput}
        setSecretInput={setSecretInput}
        testPrompt={testPrompt}
        setTestPrompt={setTestPrompt}
        testResult={testResult}
        loading={loading}
        err={err}
        setErr={E}
        products={products}
        tr={tr}
        state={state}
        logo={logo}
        mediaPreview={mediaPreview}
        fetchMediaPreview={(args) => api('fetchMediaPreview', args)}
        onOpenUrl={(url) =>
          work(async () => {
            await api('openUrl', { url });
          })
        }
        mutate={mutate}
        preview={preview}
        openVersionHistory={openVersionHistory}
        copyText={copyText}
        runTestModel={() =>
          work(async () => {
            setTestResult(null);
            const res = await api('testModel', {
              product: target.id,
              model: info.model,
              prompt: testPrompt.trim(),
            });
            setTestResult(res);
          })
        }
      />
      <CorePluginConfigModal
        plugin={coreConfigPlugin}
        loading={loading}
        onClose={() => setCoreConfigPlugin(null)}
        onSave={(id, config) =>
          work(async () => {
            const res = await api('saveCorePluginConfig', { id, config });
            if (Array.isArray(res?.corePlugins)) {
              setCat((prev: any) => ({ ...prev, corePlugins: res.corePlugins }));
            }
            if (id === 'core.mcp') {
              const freshMcp = await api('mcpConfig').catch(() => null);
              if (freshMcp) setMcpInfo(freshMcp);
            }
            setCoreConfigPlugin(null);
            showToast('内置插件配置已保存');
          }, 'save-core-config-' + id)
        }
      />
      <DeviceOAuthModal
        open={deviceOAuthOpen && Boolean(target?.id)}
        product={target?.id || ''}
        title={target?.name || target?.id || ''}
        onClose={() => setDeviceOAuthOpen(false)}
        onStart={() => api('deviceAuthStart', { product: target?.id })}
        onPoll={(args) => api('deviceAuthPoll', { product: target?.id, ...args })}
        onOpenUrl={(url) => {
          void work(async () => {
            await api('openUrl', { url });
          });
        }}
        onCopy={copyText}
        onAuthorized={() => {
          void (async () => {
            if (target?.id) {
              await api('refreshModels', { product: target.id }).catch(() => null);
            }
            await reload();
            const freshStatus = await api('status').catch(() => null);
            if (freshStatus) {
              O(true);
              S(freshStatus);
            }
            refresh((n) => n + 1);
            showToast(`${target?.name || target?.id || '账号'}设备授权成功，账号信息与模型目录已同步`);
          })();
        }}
      />
      <AppUpdateModal
        open={appUpdateOpen}
        update={appUpdate}
        checking={appUpdateChecking}
        onClose={() => setAppUpdateOpen(false)}
        onCheck={() => void checkAppUpdate(true)}
        onDownload={() => void startAppUpdateDownload()}
        onApply={() => void applyAppUpdate()}
        onOpenUrl={(url) =>
          work(async () => {
            await api('openUrl', { url });
          })
        }
        onCopy={copyText}
      />
    </section>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
