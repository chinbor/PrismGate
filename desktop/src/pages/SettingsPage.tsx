import React, { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Panel,
  Select,
  Spinner,
  detectSystemPrefersDark,
  resolveTheme,
  type ThemeMode,
} from '../components.js';
import { formatAppVersion, type AppUpdateInfo } from '../modals/AppUpdateModal.js';

export type RegisteredThemeItem = {
  id: string;
  name: string;
  mode: 'dark' | 'light' | 'dual';
  builtin?: boolean;
  pluginId?: string;
  tokens?: Record<string, string>;
  variants?: {
    dark?: Record<string, string> | { tokens?: Record<string, string> };
    light?: Record<string, string> | { tokens?: Record<string, string> };
  };
  effects?: unknown;
  css?: string;
  themeCss?: string;
  config?: Record<string, unknown>;
};

export type DesktopSettings = {
  refresh: number;
  start: number;
  theme?: ThemeMode;
  themeId?: string;
  enableTray?: boolean;
  closeToBackground?: boolean;
  autoLaunch?: boolean;
};

export type CacheStats = {
  browserCacheBytes: number;
  logBytes: number;
  totalBytes: number;
  profileCount: number;
};

export type StorageInspectReport = {
  totalBytes: number;
  partitions: Array<{
    name: string;
    product: string;
    profileId: string;
    totalBytes: number;
    lastModified: number;
    cacheBytes: number;
    isOrphan: boolean;
    isActive: boolean;
  }>;
  globalCachesBytes: number;
  assets: { fileCount: number; totalBytes: number };
  databases: Array<{
    name: string;
    path: string;
    fileBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    pageCount: number | null;
    freelistCount: number | null;
    pageSize: number | null;
    reclaimableBytes: number | null;
  }>;
  externalProfiles?: Array<{
    path: string;
    name?: string;
    managed: boolean;
    isActive: boolean;
    totalBytes: number;
    cacheBytes: number;
  }>;
  warnings?: string[];
  reclaimableCacheBytes: number;
  reclaimableOrphanBytes: number;
};

export type StorageManagerControls = {
  report: StorageInspectReport | null;
  busy: string;
  onInspect: () => void;
  onCleanCaches: () => void;
  onCleanOrphans: () => void;
  onCleanAssets: () => void;
  onMaintainDb: () => void;
};

export type SettingsPageProps = {
  nav: readonly string[];
  settings: DesktopSettings;
  themeMode: ThemeMode;
  registeredThemes?: RegisteredThemeItem[];
  activeThemeId?: string;
  onSelectThemeId?: (id: string) => void;
  backups: any[];
  products: any[];
  logService: string;
  logText: string;
  diagnostics: any;
  diagLoading: boolean;
  loading: boolean;
  cacheStats: CacheStats | null;
  cacheBusy: boolean;
  showStorageSection?: boolean;
  showBackupSection?: boolean;
  sectionRequest?: { section: SectionId; seq: number } | null;
  storage?: StorageManagerControls;
  appUpdate?: AppUpdateInfo | null;
  appUpdateChecking?: boolean;
  onCheckAppUpdate?: () => void;
  onOpenAppUpdate?: () => void;
  onChangeTheme: (mode: ThemeMode) => void;
  onChangeSettings: (next: {
    refresh: number;
    start: number;
    theme: ThemeMode;
    enableTray: boolean;
    closeToBackground: boolean;
    autoLaunch: boolean;
  }) => void;
  onCreateBackup: () => void;
  onRestoreBackup: (id: string) => void;
  onRunDiagnostics: () => void;
  onChangeLogService: (service: string) => void;
  onRefreshLog: () => void;
  onRefreshCache: () => void;
  onClearCache: (includeLogs: boolean) => void;
};

const SECTIONS = [
  { id: 'general', label: '常规设置', hint: '启动页、刷新间隔与更新' },
  { id: 'runtime', label: '后台与启动', hint: '托盘、关闭行为与开机自启' },
  { id: 'cache', label: '存储与缓存', hint: '存储空间管理与本地缓存' },
  { id: 'backup', label: '备份与迁移', hint: '安全配置备份与恢复' },
  { id: 'diag', label: '诊断与日志', hint: '健康检查与服务日志' },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

function formatBytes(value: number) {
  const n = Number.isFinite(value) && value > 0 ? value : 0;
  if (n < 1024) return n + ' B';
  const units = ['KB', 'MB', 'GB'];
  let size = n / 1024;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return (size >= 10 ? size.toFixed(1) : size.toFixed(2)) + ' ' + units[unit];
}

function SwitchRow({
  title,
  hint,
  checked,
  disabled,
  onToggle,
}: {
  title: string;
  hint: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 first:pt-2 last:pb-0 border-b last:border-b-0 border-edge">
      <div className="min-w-0">
        <div className="text-[13px] leading-5 font-medium text-ink">{title}</div>
        <small className="block mt-0.5 leading-5 text-muted">{hint}</small>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className={
          'relative h-6 w-11 shrink-0 rounded-full border transition-[background-color,border-color] duration-150 ' +
          (checked ? 'bg-accent border-accent' : 'bg-base border-edge-strong')
        }
      >
        <span
          className={
            'absolute top-1/2 -translate-y-1/2 left-0 h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-transform duration-150 ' +
            (checked ? 'translate-x-[22px]' : 'translate-x-0.5 border border-edge-strong/70')
          }
        />
      </button>
    </div>
  );
}

const SAFE_SWATCH_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\([^;{}()]+\)|hsla?\([^;{}()]+\))$/;

function tokensFromThemeVariant(variant: unknown): Record<string, string> | undefined {
  if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return undefined;
  const rec = variant as { tokens?: Record<string, string> };
  if (rec.tokens && typeof rec.tokens === 'object' && !Array.isArray(rec.tokens)) {
    return rec.tokens;
  }
  return rec as Record<string, string>;
}

function resolveThemeTokens(item: RegisteredThemeItem, resolved: 'dark' | 'light'): Record<string, string> | undefined {
  const fromVariant = tokensFromThemeVariant(item.variants?.[resolved]);
  if (fromVariant) return fromVariant;
  return item.tokens;
}

function resolveThemeSwatch(item: RegisteredThemeItem, resolved: 'dark' | 'light'): string {
  const tokens = resolveThemeTokens(item, resolved);
  const accent = tokens?.['--prism-accent'];
  if (typeof accent === 'string' && SAFE_SWATCH_COLOR_RE.test(accent.trim())) {
    return accent.trim();
  }
  return resolved === 'light' || item.mode === 'light' ? '#4f5ef0' : '#7c8cff';
}

function themeModeLabel(item: RegisteredThemeItem): string {
  if (item.mode === 'dual' || Boolean(item.variants?.dark || item.variants?.light)) return '双模式';
  return item.mode === 'light' ? '浅色' : '深色';
}

function themeHasEffects(item: RegisteredThemeItem): boolean {
  if (!item.effects) return false;
  if (typeof item.effects === 'string') return item.effects.length > 0 && item.effects !== 'off' && item.effects !== 'none';
  if (typeof item.effects === 'object') {
    const preset = (item.effects as any).preset ?? (item.effects as any).effectPreset;
    return typeof preset === 'string' && preset.length > 0 && preset !== 'none' && preset !== 'off';
  }
  return false;
}

function themeHasCss(item: RegisteredThemeItem): boolean {
  return Boolean(
    (typeof item.css === 'string' && item.css.trim()) ||
      (typeof item.themeCss === 'string' && item.themeCss.trim()),
  );
}

export function SettingsPage({
  nav,
  settings,
  themeMode,
  registeredThemes = [],
  activeThemeId = '',
  onSelectThemeId,
  backups,
  products,
  logService,
  logText,
  diagnostics,
  diagLoading,
  loading,
  cacheStats,
  cacheBusy,
  showStorageSection = true,
  showBackupSection = true,
  sectionRequest,
  storage,
  appUpdate,
  appUpdateChecking,
  onCheckAppUpdate,
  onOpenAppUpdate,
  onChangeTheme,
  onChangeSettings,
  onCreateBackup,
  onRestoreBackup,
  onRunDiagnostics,
  onChangeLogService,
  onRefreshLog,
  onRefreshCache,
  onClearCache,
}: SettingsPageProps) {
  const [section, setSection] = useState<SectionId>('general');
  const [includeLogs, setIncludeLogs] = useState(false);
  const visibleSections = SECTIONS.filter((item) => {
    if (item.id === 'cache' && !showStorageSection) return false;
    if (item.id === 'backup' && !showBackupSection) return false;
    return true;
  });

  useEffect(() => {
    if ((!showStorageSection && section === 'cache') || (!showBackupSection && section === 'backup')) {
      setSection('general');
    }
  }, [showStorageSection, showBackupSection, section]);

  useEffect(() => {
    if (!sectionRequest?.section) return;
    if (
      (!showStorageSection && sectionRequest.section === 'cache') ||
      (!showBackupSection && sectionRequest.section === 'backup')
    ) {
      setSection('general');
      return;
    }
    setSection(sectionRequest.section);
  }, [sectionRequest?.seq, sectionRequest?.section, showStorageSection, showBackupSection]);

  const activeSection: SectionId =
    (!showStorageSection && section === 'cache') || (!showBackupSection && section === 'backup')
      ? 'general'
      : section;
  const externalThemes = registeredThemes.filter((item) => item && !item.builtin);
  const resolvedAppearance = resolveTheme(themeMode, detectSystemPrefersDark());
  const enableTray = settings.enableTray !== false;
  const closeToBackground = settings.closeToBackground !== false;
  const autoLaunch = settings.autoLaunch === true;

  const patch = (next: Partial<DesktopSettings>) =>
    onChangeSettings({
      refresh: next.refresh ?? settings.refresh,
      start: next.start ?? settings.start,
      theme: (next.theme as ThemeMode) ?? themeMode,
      enableTray: next.enableTray ?? enableTray,
      closeToBackground: next.closeToBackground ?? closeToBackground,
      autoLaunch: next.autoLaunch ?? autoLaunch,
    });

  return (
    <div className="pad min-w-0">
      <div className="grid grid-cols-1 lg:grid-cols-[224px_minmax(0,1fr)] xl:grid-cols-[248px_minmax(0,1fr)] gap-4 lg:gap-5 items-start">
        <Panel className="mb-0 shadow-sm lg:sticky lg:top-4">
          <div className="panel-title mb-2.5">设置分类</div>
          <nav className="grid grid-cols-2 lg:grid-cols-1 gap-1" aria-label="设置分组">
            {visibleSections.map((item) => {
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setSection(item.id)}
                  className={
                    'w-full text-left rounded-control px-3 py-2 border transition-colors duration-150 ' +
                    (active
                      ? 'bg-picked border-accent/30 text-ink'
                      : 'bg-transparent border-transparent text-soft hover:bg-hover hover:text-ink')
                  }
                >
                  <div className="text-[13px] leading-5 font-medium">{item.label}</div>
                  <small className="block mt-0.5 text-[11px] leading-4 text-muted">{item.hint}</small>
                </button>
              );
            })}
          </nav>
        </Panel>
        <div className="min-w-0 w-full flex flex-col gap-4 lg:gap-5">
          {activeSection === 'general' && (
            <Panel className="mb-0 shadow-sm [&>.field-group:last-child]:mb-0">
              <div className="panel-title mb-1">常规设置</div>
              <small className="block mb-4 leading-5">调整启动默认页面和网关状态刷新间隔，界面主题可在顶部栏随时切换。</small>
              {externalThemes.length > 0 && (
                <div className="field-group">
                  <div className="flex items-center justify-between gap-2 mb-1.5">
                    <span className="field-label !mb-0">已安装扩展主题</span>
                    {activeThemeId && onSelectThemeId && (
                      <Button size="sm" variant="ghost" disabled={loading} onClick={() => onSelectThemeId('')}>
                        恢复默认
                      </Button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {externalThemes.map((item) => {
                      const active = activeThemeId === item.id;
                      const modeLabel = themeModeLabel(item);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={loading || !onSelectThemeId}
                          aria-pressed={active}
                          onClick={() => onSelectThemeId?.(active ? '' : item.id)}
                          className={
                            'text-left rounded-control border px-3 py-2.5 transition-colors duration-150 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ' +
                            (active
                              ? 'border-accent bg-accent/10 text-ink'
                              : 'border-edge bg-base/60 text-soft hover:border-edge-strong hover:bg-hover/60 hover:text-ink')
                          }
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="flex items-center gap-2 min-w-0">
                              <span
                                aria-hidden="true"
                                className="size-3.5 rounded-full border border-edge-strong shrink-0"
                                style={{ backgroundColor: resolveThemeSwatch(item, resolvedAppearance) }}
                              />
                              <span className="text-[13px] font-medium text-ink truncate">{item.name}</span>
                            </span>
                            <span className="text-[10.5px] text-muted shrink-0">
                              {active ? `当前使用 · ${modeLabel}` : modeLabel}
                            </span>
                          </div>
                          {item.pluginId && (
                            <div className="text-[11px] font-mono text-muted truncate mt-1">
                              {item.pluginId}
                            </div>
                          )}
                          {(themeHasEffects(item) || themeHasCss(item)) && (
                            <div className="flex items-center flex-wrap gap-1 mt-1.5">
                              {themeHasEffects(item) && (
                                <Badge value="含特效" tone="neutral" className="h-5 px-1.5 text-[10.5px] leading-none" />
                              )}
                              {themeHasCss(item) && (
                                <Badge value="动态样式" tone="neutral" className="h-5 px-1.5 text-[10.5px] leading-none" />
                              )}
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <Select
                  label="启动默认页面"
                  aria-label="启动页面"
                  value={settings.start}
                  onChange={(e) => patch({ start: +e.target.value })}
                >
                  {nav.slice(0, 2).map((n, i) => (
                    <option key={n} value={i}>
                      {n}
                    </option>
                  ))}
                </Select>
                <Select
                  label="网关状态刷新间隔"
                  aria-label="网关状态刷新间隔"
                  value={settings.refresh}
                  onChange={(e) => patch({ refresh: +e.target.value })}
                >
                  {[5, 10, 30, 60].map((i) => (
                    <option key={i} value={i}>
                      {i} 秒
                    </option>
                  ))}
                </Select>
              </div>
            </Panel>
          )}
          {activeSection === 'general' && (onCheckAppUpdate || appUpdate) && (() => {
            const isChecking = Boolean(appUpdateChecking) || appUpdate?.status === 'checking';
            const isDownloading = appUpdate?.status === 'downloading' || appUpdate?.status === 'verifying';
            const isReady = appUpdate?.status === 'ready';
            const hasUpdate = Boolean(appUpdate?.hasUpdate);
            const badgeTone: 'success' | 'warn' | 'danger' | 'neutral' =
              appUpdate?.status === 'error'
                ? 'danger'
                : isReady
                  ? 'success'
                  : hasUpdate || isDownloading
                    ? 'warn'
                    : appUpdate?.status === 'up-to-date'
                      ? 'success'
                      : 'neutral';
            const badgeText =
              appUpdate?.status === 'error'
                ? '检查失败'
                : isReady
                  ? '已就绪'
                  : appUpdate?.status === 'downloading'
                    ? `下载中 ${appUpdate.percent}%`
                    : appUpdate?.status === 'verifying'
                      ? '校验中'
                      : hasUpdate
                        ? `发现新版本 ${formatAppVersion(appUpdate?.latestVersion)}`
                        : appUpdate?.status === 'up-to-date'
                          ? '已是最新'
                          : isChecking
                            ? '检查中'
                            : '未检查';
            const currentVer = formatAppVersion(appUpdate?.currentVersion) || 'v0.1.0';
            const latestVer = formatAppVersion(appUpdate?.latestVersion);
            return (
              <Panel className="mb-0 shadow-sm">
                <div className="r split wrap items-start sm:items-center gap-3">
                  <div className="min-w-0">
                    <div className="r wrap gap-2 mb-1.5">
                      <div className="panel-title mb-0">应用版本与更新</div>
                      <Badge tone={badgeTone} value={badgeText} />
                    </div>
                    <small className="block break-words leading-5">
                      当前客户端版本：<code className="font-mono text-ink">{currentVer}</code>
                      {latestVer && hasUpdate && (
                        <>
                          {' '}· 最新版本：<code className="font-mono text-accent-bright">{latestVer}</code>
                        </>
                      )}
                      {appUpdate?.error && (
                        <span className="block text-critical mt-1">{appUpdate.error}</span>
                      )}
                    </small>
                  </div>
                  <div className="r wrap gap-2 shrink-0">
                    {onCheckAppUpdate && (
                      <Button
                        size="sm"
                        loading={isChecking}
                        disabled={loading || isChecking || isDownloading}
                        onClick={onCheckAppUpdate}
                      >
                        检查更新
                      </Button>
                    )}
                    {hasUpdate && onOpenAppUpdate && (
                      <Button size="sm" variant="primary" onClick={onOpenAppUpdate}>
                        {isReady ? '查看并重启更新' : '查看并更新'}
                      </Button>
                    )}
                  </div>
                </div>
              </Panel>
            );
          })()}
          {activeSection === 'runtime' && (
            <Panel className="mb-0 shadow-sm">
              <div className="panel-title mb-1">后台与启动</div>
              <small className="block mb-2 leading-5">
                独立 Node 服务与已启动的产品网关会继续在后台运行。关闭主窗口后，可从托盘或再次启动桌面端回到主窗口。
              </small>
              <SwitchRow
                title="显示系统托盘图标"
                hint="在系统托盘显示 PrismGate，便于快速打开主窗口、查看任务或退出桌面端。"
                checked={enableTray}
                disabled={loading}
                onToggle={(next) => patch({ enableTray: next })}
              />
              <SwitchRow
                title="关闭主窗口后保留后台运行"
                hint="开启后关闭窗口仅隐藏到后台；关闭后将退出桌面端，独立网关服务仍可继续运行。"
                checked={closeToBackground}
                disabled={loading}
                onToggle={(next) => patch({ closeToBackground: next })}
              />
              <SwitchRow
                title="开机自动启动"
                hint="登录系统后自动启动 PrismGate 桌面端。测试环境不会改写系统启动项。"
                checked={autoLaunch}
                disabled={loading}
                onToggle={(next) => patch({ autoLaunch: next })}
              />
            </Panel>
          )}
          {activeSection === 'cache' && showStorageSection && (
            <>
              {storage && (() => {
                const rep = storage.report;
                const partitions = rep?.partitions || [];
                const partitionCacheBytes =
                  (rep?.globalCachesBytes || 0) +
                  partitions.reduce((sum, p) => sum + (p.cacheBytes || 0), 0);
                const orphanPartitions = partitions.filter((p) => p.isOrphan);
                const orphanBytes = orphanPartitions.reduce((sum, p) => sum + (p.totalBytes || 0), 0);
                const assetsBytes = rep?.assets?.totalBytes || 0;
                const assetsCount = rep?.assets?.fileCount || 0;
                const databases = rep?.databases || [];
                const dbTotalBytes = databases.reduce((sum, d) => sum + (d.totalBytes || 0), 0);
                const dbReclaimableBytes = databases.reduce((sum, d) => sum + (d.reclaimableBytes || 0), 0);
                const safeReclaimableBytes =
                  (rep?.reclaimableCacheBytes || 0) +
                  (rep?.reclaimableOrphanBytes || 0) +
                  dbReclaimableBytes;
                const isBusy = Boolean(storage.busy);
                return (
                  <Panel className="mb-0 shadow-sm">
                    <div className="r split wrap items-start sm:items-center gap-3 mb-3">
                      <div className="min-w-0">
                        <div className="panel-title mb-0.5">存储空间管理</div>
                        <small className="block leading-5">
                          查看账号分区缓存、孤儿分区、生成资产与数据库占用，所有安全清理均保留全部账号登录态与凭据。
                        </small>
                      </div>
                      <Button
                        size="sm"
                        className="shrink-0"
                        loading={storage.busy === 'inspect'}
                        disabled={loading || isBusy}
                        onClick={storage.onInspect}
                      >
                        刷新统计
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-3">
                      <div className="stat-card">
                        <small className="text-xs leading-4 text-soft">总占用体积</small>
                        <b className="tabular-nums">{rep ? formatBytes(rep.totalBytes) : '—'}</b>
                        <span className="text-[11px] leading-4 text-muted mt-auto inline-flex items-center gap-1">
                          {rep ? (
                            `${partitions.length} 个分区 · ${databases.length} 个数据库`
                          ) : (
                            <>
                              <Spinner size={11} /> 点击「刷新统计」或等待加载
                            </>
                          )}
                        </span>
                      </div>
                      <div className="stat-card">
                        <small className="text-xs leading-4 text-soft">预计可安全释放</small>
                        <b className="tabular-nums text-accent-bright">
                          {rep ? formatBytes(safeReclaimableBytes) : '—'}
                        </b>
                        <span className="text-[11px] leading-4 text-muted mt-auto">
                          含可清理缓存、已停用孤儿分区与数据库空闲页
                        </span>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 xl:grid-cols-4 gap-2.5 mb-3">
                      <div className="min-w-0 flex flex-col gap-0.5 rounded-control border border-edge bg-base/60 p-2.5">
                        <small className="block text-[11px] leading-4 text-muted">账号分区缓存</small>
                        <div className="text-sm leading-5 font-semibold tabular-nums text-ink">
                          {rep ? formatBytes(partitionCacheBytes) : '—'}
                        </div>
                        <small className="text-[11px] leading-4 text-muted mt-auto">
                          {rep ? `可释放 ${formatBytes(rep.reclaimableCacheBytes)}` : '—'}
                        </small>
                      </div>
                      <div className="min-w-0 flex flex-col gap-0.5 rounded-control border border-edge bg-base/60 p-2.5">
                        <small className="block text-[11px] leading-4 text-muted">孤儿分区</small>
                        <div className="text-sm leading-5 font-semibold tabular-nums text-ink">
                          {rep ? formatBytes(orphanBytes) : '—'}
                        </div>
                        <small className="text-[11px] leading-4 text-muted mt-auto">
                          {rep ? `${orphanPartitions.length} 个未登记分区` : '—'}
                        </small>
                      </div>
                      <div className="min-w-0 flex flex-col gap-0.5 rounded-control border border-edge bg-base/60 p-2.5">
                        <small className="block text-[11px] leading-4 text-muted">生成资产</small>
                        <div className="text-sm leading-5 font-semibold tabular-nums text-ink">
                          {rep ? formatBytes(assetsBytes) : '—'}
                        </div>
                        <small className="text-[11px] leading-4 text-muted mt-auto">
                          {rep ? `${assetsCount} 个本地文件` : '—'}
                        </small>
                      </div>
                      <div className="min-w-0 flex flex-col gap-0.5 rounded-control border border-edge bg-base/60 p-2.5">
                        <small className="block text-[11px] leading-4 text-muted">数据库</small>
                        <div className="text-sm leading-5 font-semibold tabular-nums text-ink">
                          {rep ? formatBytes(dbTotalBytes) : '—'}
                        </div>
                        <small className="text-[11px] leading-4 text-muted mt-auto">
                          {rep ? `可压缩 ${formatBytes(dbReclaimableBytes)}` : '—'}
                        </small>
                      </div>
                    </div>
                    {Array.isArray(rep?.warnings) && rep.warnings.length > 0 && (
                      <div className="mb-3 rounded-control border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                        {rep.warnings.join('；')}
                      </div>
                    )}
                    <div className="r wrap gap-2 pt-3 border-t border-edge">
                      <Button
                        size="sm"
                        variant="primary"
                        loading={storage.busy === 'caches'}
                        disabled={loading || isBusy}
                        onClick={storage.onCleanCaches}
                      >
                        一键安全清缓存（保留登录态）
                      </Button>
                      <Button
                        size="sm"
                        loading={storage.busy === 'orphans'}
                        disabled={loading || isBusy}
                        onClick={storage.onCleanOrphans}
                      >
                        清理孤儿分区
                      </Button>
                      <Button
                        size="sm"
                        loading={storage.busy === 'assets'}
                        disabled={loading || isBusy}
                        onClick={storage.onCleanAssets}
                      >
                        清理过期资产
                      </Button>
                      <Button
                        size="sm"
                        loading={storage.busy === 'db'}
                        disabled={loading || isBusy}
                        onClick={storage.onMaintainDb}
                      >
                        优化数据库
                      </Button>
                    </div>
                  </Panel>
                );
              })()}
              <Panel className="mb-0 shadow-sm">
                <div className="r split wrap items-start sm:items-center gap-3 mb-3">
                  <div className="min-w-0">
                    <div className="panel-title mb-0.5">本地缓存</div>
                    <small className="block leading-5">仅清理浏览器 HTTP / 资源缓存和可选日志，不会清除已登录账号、Cookie、登录态或本地作品。</small>
                  </div>
                  <div className="r gap-2 shrink-0">
                    <Button size="sm" loading={cacheBusy && !cacheStats} disabled={loading || cacheBusy} onClick={onRefreshCache}>
                      刷新占用
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      loading={cacheBusy && Boolean(cacheStats)}
                      disabled={loading || cacheBusy}
                      onClick={() => onClearCache(includeLogs)}
                    >
                      {cacheBusy ? '清理中…' : '一键清理'}
                    </Button>
                  </div>
                </div>
                <div className="stats mb-2.5">
                  <div className="stat-card">
                    <small className="text-xs leading-4 text-soft">浏览器缓存</small>
                    <b className="tabular-nums">{cacheStats ? formatBytes(cacheStats.browserCacheBytes) : '—'}</b>
                    <span className="text-[11px] leading-4 text-muted mt-auto inline-flex items-center gap-1">
                      {cacheStats ? `${cacheStats.profileCount} 个网页会话分区` : <><Spinner size={11} /> 正在统计</>}
                    </span>
                  </div>
                  <div className="stat-card">
                    <small className="text-xs leading-4 text-soft">日志文件</small>
                    <b className="tabular-nums">{cacheStats ? formatBytes(cacheStats.logBytes) : '—'}</b>
                    <span className="text-[11px] leading-4 text-muted mt-auto">home/logs 下的 .log 文件</span>
                  </div>
                  <div className="stat-card">
                    <small className="text-xs leading-4 text-soft">合计占用</small>
                    <b className="tabular-nums">{cacheStats ? formatBytes(cacheStats.totalBytes) : '—'}</b>
                    <span className="text-[11px] leading-4 text-muted mt-auto">缓存与日志合计</span>
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 text-xs text-soft cursor-pointer select-none">
                  <input
                    type="checkbox"
                    className="accent-accent"
                    checked={includeLogs}
                    disabled={loading || cacheBusy}
                    onChange={(e) => setIncludeLogs(e.target.checked)}
                  />
                  同时清理日志文件
                </label>
              </Panel>
            </>
          )}
          {activeSection === 'backup' && showBackupSection && (
              <Panel className="mb-0 shadow-sm">
                <div className="r split wrap items-start sm:items-center gap-3 mb-2">
                  <div className="min-w-0">
                    <div className="panel-title mb-0.5">配置安全备份</div>
                    <small className="block leading-5">仅备份非敏感配置，不含账号凭据与密钥</small>
                  </div>
                  <Button size="sm" variant="primary" className="shrink-0" disabled={loading} onClick={onCreateBackup}>
                    创建备份
                  </Button>
                </div>
                {backups.length ? (
                  <div className="mt-2 rounded-control border border-edge bg-base/60 overflow-hidden">
                    {backups.slice(0, 5).map((b: any) => {
                      const backupId = b.id || b.backup_id || '';
                      return (
                        <div
                          key={backupId}
                          className="flex items-center justify-between gap-2.5 min-h-[44px] px-3 py-2 border-b last:border-b-0 border-edge text-xs transition-colors duration-150 hover:bg-[var(--prism-tint-subtle)]"
                        >
                          <code className="shrink-0 font-mono tabular-nums text-ink">{backupId.slice(0, 12)}</code>
                          <small className="fill min-w-0 truncate text-right font-mono tabular-nums text-soft">
                            {b.created_at || b.timestamp || '已归档'}
                          </small>
                          <Button
                            size="sm"
                            className="shrink-0"
                            disabled={loading || !backupId}
                            onClick={() => onRestoreBackup(backupId)}
                          >
                            恢复
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="muted text-xs mt-2 mb-0">暂无安全备份记录。</p>
                )}
              </Panel>
          )}
          {activeSection === 'diag' && (
            <>
              <Panel className="mb-0 shadow-sm">
                <div className="r split wrap items-start sm:items-center gap-3 mb-3">
                  <div className="min-w-0">
                    <div className="panel-title mb-0.5">系统一键诊断</div>
                    <small className="block leading-5">检查网关端口、代理脱敏配置、插件子进程、网页桥接、账号健康与熔断冷却状态</small>
                  </div>
                  <Button size="sm" variant="primary" className="shrink-0" loading={diagLoading} disabled={loading || diagLoading} onClick={onRunDiagnostics}>
                    {diagLoading ? '诊断中…' : '运行诊断'}
                  </Button>
                </div>
                {diagnostics ? (
                  <>
                    <div className="rounded-control border border-edge bg-base/60 overflow-hidden">
                      {(diagnostics.checks || []).map((item: any) => {
                        const tone = item.status === 'ok' ? 'success' : item.status === 'err' ? 'danger' : 'warn';
                        const statusLabel = item.status === 'ok' ? '正常' : item.status === 'err' ? '异常' : '注意';
                        return (
                          <div
                            key={item.id}
                            className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2.5 min-h-[48px] px-3 py-2 border-b last:border-b-0 border-edge text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-ink font-medium">{item.label}</div>
                              <div className="text-muted break-words" title={item.detail}>
                                {item.detail}
                              </div>
                            </div>
                            <div className="r shrink-0 gap-2.5">
                              <span className="font-mono tabular-nums text-soft">{item.summary}</span>
                              <Badge tone={tone} value={statusLabel} className="min-w-[54px] justify-center" />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {Array.isArray(diagnostics.cooling) && diagnostics.cooling.length > 0 && (
                      <div className="mt-2 rounded-control border border-edge bg-base/60 overflow-hidden">
                        {diagnostics.cooling.map((c: any) => (
                          <div
                            key={c.key}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b last:border-b-0 border-edge text-xs"
                          >
                            <code className="min-w-0 break-all text-ink">
                              {c.modelId}
                              {c.accountId ? ` · ${c.accountId}` : ''}
                            </code>
                            <span className="shrink-0 font-mono tabular-nums text-soft">
                              失败 {c.failures} 次 · 剩余 {Math.ceil((c.cooldownRemainingMs || 0) / 1000)}s
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                    <small className="block mt-2">最近诊断：{diagnostics.checkedAt}</small>
                  </>
                ) : (
                  <p className="muted text-xs mb-0">点击「运行诊断」一键检查本机网关、桥接进程与模型健康状态。</p>
                )}
              </Panel>
              <Panel className="mb-0 shadow-sm">
                <div className="r split wrap items-start sm:items-center gap-3 mb-3">
                  <div className="min-w-0">
                    <div className="panel-title mb-0.5">服务日志</div>
                    <small className="block leading-5">自动脱敏展示近期事件与网关日志</small>
                  </div>
                  <div className="r gap-2 shrink-0">
                    <Select
                      compact
                      aria-label="选择日志来源"
                      value={logService}
                      onChange={(e) => onChangeLogService(e.target.value)}
                    >
                      <option value="manager">管家事件</option>
                      {products.map((pr) => (
                        <option key={pr.service} value={pr.service}>
                          {pr.name}
                        </option>
                      ))}
                    </Select>
                    <Button onClick={onRefreshLog}>
                      刷新日志
                    </Button>
                  </div>
                </div>
                <pre className="log-box">{logText || '暂无日志内容。'}</pre>
              </Panel>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
