import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, Empty, Icon, SearchBox, Select, Switch, Tabs, Tag, Toolbar } from '../components.js';
import {
  CORE_PLUGIN_CATEGORY_LABELS,
  resolveCorePlugins,
  resolveWorkbenchState,
  resolveWorkspaceProfiles,
  type CorePluginItem,
  type WorkspaceProfile,
} from '../workbench/kernel.js';

export type CatalogItem = {
  kind: 'npm' | 'git' | string;
  spec: string;
  id?: string;
  name?: string;
  fullName?: string;
  version?: string;
  commit?: string;
  summary?: string;
  author?: string;
  pluginKind?: 'provider' | 'theme' | 'panel' | 'middleware' | string;
  capabilities?: string[];
  tier?: 'official' | 'verified' | 'unverified' | string;
  repository?: string;
  icon?: string;
  avatarUrl?: string;
  stars?: number;
  updatedAt?: string;
  verifiedSignature?: boolean;
  security?: {
    level: 'pass' | 'warn' | 'block';
    findings?: Array<{ severity: string; code: string; file: string; message: string }>;
  };
};

export type TopicUpdateInfo = {
  latestCommit: string;
  latestSpec: string;
  compareUrl?: string;
};

export function usePluginsPageState() {
  const [discoverCap, setDiscoverCap] = useState('');
  const [discoverSort, setDiscoverSort] = useState<'default' | 'stars' | 'updated' | 'name'>('default');
  return { discoverCap, setDiscoverCap, discoverSort, setDiscoverSort };
}

export type PluginsPageProps = {
  viewState: ReturnType<typeof usePluginsPageState>;
  tab: number;
  onTabChange: (index: number) => void;
  query: string;
  onQueryChange: (value: string) => void;
  filterAttention: boolean;
  onToggleFilterAttention: () => void;
  capFilter: string;
  onCapFilterChange: (code: string) => void;
  products: any[];
  installed: any[];
  official?: CatalogItem[];
  community?: CatalogItem[];
  topic: CatalogItem[];
  officialUpdatedAt?: number | null;
  communityUpdatedAt?: number | null;
  topicUpdatedAt?: number | null;
  marketSyncing?: boolean;
  topicUpdates?: Record<string, TopicUpdateInfo>;
  services: any[];
  online: boolean;
  loading: boolean;
  busyKey: string;
  usageByProduct?: Record<string, number>;
  corePlugins?: CorePluginItem[];
  workspaceProfiles?: WorkspaceProfile[];
  missingDependencies?: string[];
  tr: (value: string) => string;
  renderLogo: (product?: any, boxed?: boolean) => React.ReactNode;
  onOpenPlugin: (id: string) => void;
  onOpenInstall?: () => void;
  onOpenPageKey?: (pageKey: string) => void;
  onOpenCoreConfig?: (item: CorePluginItem) => void;
  onPowerAll: (op: 'start' | 'stop') => void;
  onPreview: (kind: string, spec?: string) => void;
  onDiscover: (kind: 'official' | 'topic' | 'community', silent?: boolean) => void;
  onAutoSync?: (kind: 'official' | 'topic' | 'community') => void;
  onToggleCorePlugin?: (id: string, enabled: boolean) => void;
  onApplyWorkspaceProfile?: (profileId: string) => void;
  headerActions?: React.ReactNode;
};

const CAP_FILTERS = [
  ['', '全部能力'],
  ['text', '对话'],
  ['image', '图像'],
  ['video', '视频'],
  ['music', '音乐'],
  ['audio', '音频 / 语音'],
] as const;

function extensionSourceLabel(current: any): string {
  if (current?.kind === 'npm') return 'npm';
  if (current?.kind === 'git') return 'GitHub';
  if (current?.kind === 'tgz') return '压缩包';
  if (current?.kind === 'folder' || current?.source === '本地文件夹') return '本地';
  return '社区';
}

function pluginKindLabel(kind?: string): string {
  if (kind === 'theme') return '主题';
  if (kind === 'panel') return '扩展面板';
  if (kind === 'middleware') return '网关钩子';
  return '模型服务';
}

function normalizeGitBase(spec?: string): string {
  if (typeof spec !== 'string') return '';
  return spec
    .trim()
    .split('#')[0]
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function findInstalledRecord(item: CatalogItem, installed: any[]): any | null {
  const spec = (item.spec || '').trim();
  const specLower = spec.toLowerCase();
  const gitBase = item.kind === 'git' ? normalizeGitBase(spec) : normalizeGitBase(item.repository);

  for (const entry of installed) {
    const c = entry?.current;
    if (!c) continue;
    if (item.id && c.id) {
      if (c.id === item.id) return entry;
      continue;
    }
    if (specLower && typeof c.source === 'string' && c.source.trim().toLowerCase() === specLower) return entry;
    if (item.kind === 'npm' && typeof c.packageName === 'string' && c.packageName) {
      const pkgLower = c.packageName.toLowerCase();
      if (specLower === pkgLower || specLower.startsWith(pkgLower + '@')) return entry;
    }
    if (gitBase) {
      if (normalizeGitBase(c.source) === gitBase) return entry;
      if (normalizeGitBase(c.repository) === gitBase) return entry;
    }
  }
  return null;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/i;

export function compareSemver(a: string, b: string): number {
  const ma = typeof a === 'string' ? SEMVER_RE.exec(a.trim()) : null;
  const mb = typeof b === 'string' ? SEMVER_RE.exec(b.trim()) : null;
  if (!ma || !mb) {
    const sa = String(a ?? '').trim();
    const sb = String(b ?? '').trim();
    if (sa === sb) return 0;
    return sa.localeCompare(sb, 'en', { numeric: true });
  }
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na > nb ? 1 : -1;
  }
  const pa = ma[4] ? ma[4].split('.') : [];
  const pb = mb[4] ? mb[4].split('.') : [];
  if (!pa.length && !pb.length) return 0;
  if (!pa.length) return 1;
  if (!pb.length) return -1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.length) return -1;
    if (i >= pb.length) return 1;
    const aNum = /^\d+$/.test(pa[i]);
    const bNum = /^\d+$/.test(pb[i]);
    if (aNum && bNum) {
      const diff = Number(pa[i]) - Number(pb[i]);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (pa[i] !== pb[i]) {
      return pa[i] > pb[i] ? 1 : -1;
    }
  }
  return 0;
}

function isUpdateAvailable(installedCurrent: any, latest: CatalogItem): boolean {
  if (!installedCurrent || !latest) return false;
  if (latest.version && installedCurrent.version && latest.version !== installedCurrent.version) {
    return compareSemver(latest.version, installedCurrent.version) > 0;
  }
  return Boolean(latest.commit && installedCurrent.commit && latest.commit !== installedCurrent.commit);
}

export function findOfficialUpdate(product: any, community: CatalogItem[]): CatalogItem | null {
  if (!product?.id || !product?.version) return null;
  return (
    community.find(
      (item) =>
        item.tier === 'official' &&
        item.id === product.id &&
        typeof item.version === 'string' &&
        compareSemver(item.version, product.version) > 0,
    ) ?? null
  );
}

export function findCommunityUpdate(installedCurrent: any, community: CatalogItem[]): CatalogItem | null {
  if (!installedCurrent) return null;
  return community.find(item => findInstalledRecord(item, [{ current: installedCurrent }]) &&
    isUpdateAvailable(installedCurrent, item)) ?? null;
}

function isCatalogItemInstalled(item: CatalogItem, installed: any[], products: any[]): boolean {
  if (item.id && products.some((p) => p.id === item.id)) return true;
  return Boolean(findInstalledRecord(item, installed));
}

function parseRepoName(spec: string): string {
  const clean = spec.split('#')[0].replace(/\.git$/i, '');
  const m = clean.match(/^https:\/\/github\.com\/([^/]+\/[^/]+)/i);
  return m ? m[1] : spec;
}

function unifiedStatus(serviceState: any): { text: string; good: boolean } {
  if (!serviceState) return { text: '未连接', good: false };
  if (serviceState.pending) return { text: '处理中', good: false };
  const acc = serviceState.account;
  if (acc?.state === 'missing') return { text: '未登录', good: false };
  const ok = Boolean(serviceState.running && !['warn', 'err'].includes(serviceState.state));
  if (ok) {
    if (acc?.state === 'ok' && acc?.summary) return { text: acc.summary, good: true };
    return { text: '运行中', good: true };
  }
  if (acc?.state === 'warn' || ['warn', 'err'].includes(serviceState.state)) {
    return { text: acc?.summary || '需处理', good: false };
  }
  return { text: '已停止', good: false };
}

export function formatSyncTime(ts?: number | null, now = Date.now()): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '尚未同步';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚同步';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前同步`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前同步`;
  return `${Math.floor(diff / 86_400_000)} 天前同步`;
}

export function formatPluginVersion(raw?: string): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  return /^v/i.test(s) ? s : `v${s}`;
}

export function resolveDiscoverVersionDisplay(
  localVersion?: string,
  remoteVersion?: string,
): { text: string; title?: string; relation: 'upgrade' | 'local-newer' | 'same' | 'remote-only' | 'local-only' | 'none' } {
  const vLocal = typeof localVersion === 'string' ? localVersion.trim().replace(/^v/i, '') : '';
  const vRemote = typeof remoteVersion === 'string' ? remoteVersion.trim().replace(/^v/i, '') : '';
  if (vLocal && vRemote) {
    const cmp = compareSemver(vRemote, vLocal);
    if (cmp > 0) {
      return {
        text: `v${vLocal} → v${vRemote}`,
        title: `本地已装 v${vLocal}，目录最新版本 v${vRemote}`,
        relation: 'upgrade',
      };
    }
    if (cmp < 0) {
      return {
        text: `已装 v${vLocal}`,
        title: `当前已安装 v${vLocal}（远端目录版本 v${vRemote}）`,
        relation: 'local-newer',
      };
    }
    return { text: `v${vRemote}`, relation: 'same' };
  }
  if (vLocal) return { text: `已装 v${vLocal}`, relation: 'local-only' };
  if (vRemote) return { text: `v${vRemote}`, relation: 'remote-only' };
  return { text: '', relation: 'none' };
}

function formatSecurityWarnTitle(security?: CatalogItem['security']): string {
  const findings = Array.isArray(security?.findings) ? security.findings : [];
  if (!findings.length) return '静态安全扫描发现提醒，点击预览查看详情';
  const summary = findings
    .slice(0, 5)
    .map((f) => (f.file ? `${f.file}: ${f.message}` : f.message))
    .filter(Boolean)
    .join('；');
  const suffix = findings.length > 5 ? `（共 ${findings.length} 项）` : '';
  return `${summary}${suffix}` || '静态安全扫描发现提醒，点击预览查看详情';
}

function handleRowKeyDown(e: React.KeyboardEvent, action: () => void) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    action();
  }
}

export function PluginsPage({
  viewState,
  tab,
  onTabChange,
  headerActions,
  query,
  onQueryChange,
  filterAttention,
  onToggleFilterAttention,
  capFilter,
  onCapFilterChange,
  products,
  installed,
  official = [],
  community = [],
  topic,
  officialUpdatedAt,
  topicUpdatedAt,
  marketSyncing,
  topicUpdates,
  services,
  online,
  loading,
  busyKey,
  usageByProduct,
  corePlugins,
  workspaceProfiles,
  missingDependencies,
  tr,
  renderLogo,
  onOpenPlugin,
  onOpenInstall,
  onOpenPageKey,
  onOpenCoreConfig,
  onPowerAll,
  onPreview,
  onDiscover,
  onAutoSync,
  onToggleCorePlugin,
  onApplyWorkspaceProfile,
}: PluginsPageProps) {
  const { discoverCap, setDiscoverCap, discoverSort, setDiscoverSort } = viewState;
  const [nowTick, setNowTick] = useState(() => Date.now());
  const autoFetched = useRef<{ official: boolean; topic: boolean }>({ official: false, topic: false });

  const officialCatalog: CatalogItem[] = [
    ...official,
    ...community.filter((item) => item.tier === 'official' && !official.some((o) => o.id && o.id === item.id)),
  ];

  useEffect(() => {
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [tab]);

  // 切入插件页时：优先走 5 分钟过期自动静默同步，兼容无 onAutoSync 时首次空目录自动拉取
  useEffect(() => {
    if (!online) return;
    if (onAutoSync) {
      if (tab === 0 || tab === 1) onAutoSync('official');
      if (tab === 2) onAutoSync('topic');
      return;
    }
    if (loading) return;
    if ((tab === 0 || tab === 1) && !officialCatalog.length && !autoFetched.current.official) {
      autoFetched.current.official = true;
      onDiscover('official', true);
    }
    if (tab === 2 && !topic.length && !autoFetched.current.topic) {
      autoFetched.current.topic = true;
      onDiscover('topic', true);
    }
  }, [tab, online, loading, officialCatalog.length, topic.length, onAutoSync, onDiscover]);

  const getServiceState = (x: any) => services.find((s) => s.id === x?.service);
  const qLower = query.trim().toLowerCase();
  const match = (text: string) => !qLower || text.toLowerCase().includes(qLower);

  const matchesCapability = (caps: string[] = []) => {
    if (!capFilter) return true;
    if (capFilter === 'audio') return caps.includes('audio') || caps.includes('speech');
    return caps.includes(capFilter);
  };

  const matchesOfficial = (x: any) => {
    const s = getServiceState(x);
    const accNeedAttention = ['warn', 'missing'].includes(s?.account?.state);
    const haystack = [
      x.name || '',
      x.id || '',
      x.family || '',
      pluginKindLabel(x.pluginKind),
      x.summary || '',
      x.usage?.summary || '',
      x.devMount ? '本地开发 dev' : '',
      x.officialOverride ? '已更新 官方更新' : '',
      ...(x.capabilities || []).map(tr),
    ].join(' ');
    return (
      match(haystack) &&
      matchesCapability(x.capabilities || []) &&
      (!filterAttention || !s?.running || accNeedAttention || ['warn', 'err'].includes(s?.state))
    );
  };

  const matchesExtension = (entry: any) => {
    const c = entry?.current;
    if (!c) return false;
    const s = getServiceState(c);
    const accNeedAttention = ['warn', 'missing'].includes(s?.account?.state);
    const haystack = [
      c.name || '',
      c.id || '',
      c.version || '',
      c.packageName || '',
      c.summary || '',
      pluginKindLabel(c.pluginKind),
      c.devMount ? '本地开发 dev' : '',
      extensionSourceLabel(c),
      ...(c.capabilities || []).map(tr),
    ].join(' ');
    return (
      match(haystack) &&
      matchesCapability(c.capabilities || []) &&
      (!filterAttention || !entry.enabled || accNeedAttention)
    );
  };

  const isOfficialInstalled = (entry: any) =>
    entry?.tier === 'official' ||
    entry?.current?.tier === 'official' ||
    /^@prismgate\/plugin-/.test(String(entry?.current?.packageName || ''));

  const officialFromInstalled = installed
    .filter(isOfficialInstalled)
    .map((entry: any) => entry.current)
    .filter((c: any) => c && !products.some((p) => p.id === c.id));
  const communityInstalled = installed.filter((entry: any) => !isOfficialInstalled(entry));

  const visibleOfficial = [...products, ...officialFromInstalled].filter(matchesOfficial);
  const visibleExtensions = communityInstalled.filter(matchesExtension);
  const isFiltering = Boolean(qLower || capFilter || filterAttention);

  const renderCapabilities = (caps: string[] = []) =>
    caps.length > 0 && (
      <span className="hidden sm:flex items-center justify-end gap-1.5 shrink-0" title={caps.map(tr).join(' · ')}>
        {caps.slice(0, 3).map((cap) => (
          <Tag key={cap} className="h-6 leading-none">
            {tr(cap)}
          </Tag>
        ))}
        {caps.length > 3 && <Tag className="h-6 leading-none">+{caps.length - 3}</Tag>}
      </span>
    );

  const renderUpdateButton = (label: string, title: string, onClick: () => void) => (
    <button
      type="button"
      className="inline-flex items-center justify-center gap-1 h-7 px-2.5 rounded-control text-[11px] font-medium text-on-accent bg-accent hover:bg-accent-bright shadow-xs transition-colors whitespace-nowrap shrink-0"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title}
    >
      {label}
    </button>
  );

  const renderInstalledTab = () => {
    const hasAnyMatch = visibleOfficial.length > 0 || visibleExtensions.length > 0;
    const missingDeps = Array.isArray(missingDependencies)
      ? missingDependencies.map((item) => String(item || '').trim()).filter(Boolean)
      : [];

    return (
      <>
        <Toolbar>
          <SearchBox value={query} placeholder="搜索插件" onChange={onQueryChange} />
          <Select
            compact
            aria-label="按能力筛选"
            value={capFilter}
            onChange={(e) => onCapFilterChange(e.target.value)}
            className="min-w-[104px]"
          >
            {CAP_FILTERS.map(([code, label]) => (
              <option key={code || 'all'} value={code}>
                {label}
              </option>
            ))}
          </Select>
          <Button variant={filterAttention ? 'primary' : 'default'} onClick={onToggleFilterAttention}>
            <Icon i={8} size={13} />
            {filterAttention ? '显示全部' : '待处理'}
          </Button>
          <span className="fill" />
          <Select
            compact
            aria-label="批量操作"
            value=""
            disabled={!online || loading}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'start' || v === 'stop') onPowerAll(v);
            }}
            className="min-w-[104px]"
          >
            <option value="">批量操作</option>
            <option value="start">全部启动</option>
            <option value="stop">全部停止</option>
          </Select>
        </Toolbar>

        {missingDeps.length > 0 && (
          <div
            role="status"
            className="mx-[var(--spacing-gutter)] mb-4 rounded-[var(--prism-radius-panel)] border border-warning/40 bg-warning/[0.08] px-3.5 py-2.5 text-xs space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="font-semibold text-warning">
                插件依赖提示（缺失 {missingDeps.length} 项，不影响其他插件正常使用）
              </span>
              <Button size="sm" variant="ghost" onClick={() => onTabChange(1)}>
                浏览插件市场 →
              </Button>
            </div>
            <ul className="m-0 pl-4 list-disc space-y-1 text-ink/90 leading-relaxed">
              {missingDeps.map((item, idx) => (
                <li key={`${item}-${idx}`}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        {visibleOfficial.length > 0 && (
          <section className="mt-1">
            <div className="px-[var(--spacing-gutter)] mb-2 flex items-center justify-between gap-2 flex-wrap">
              <span className="inline-flex items-center gap-2">
                <span className="text-xs font-semibold tracking-wide text-soft">官方插件</span>
                <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                  {visibleOfficial.length}
                </span>
              </span>
              <span className="inline-flex items-center gap-2.5">
                <span
                  className="text-[11px] font-mono text-muted"
                  title={
                    typeof officialUpdatedAt === 'number' && Number.isFinite(officialUpdatedAt) && officialUpdatedAt > 0
                      ? `官方仓库上次检查时间：${new Date(officialUpdatedAt).toLocaleString()}`
                      : '尚未检查官方独立仓库更新'
                  }
                >
                  {busyKey === 'discover-official' ? '正在检查更新…' : formatSyncTime(officialUpdatedAt, nowTick)}
                </span>
                <Button
                  size="sm"
                  loading={busyKey === 'discover-official'}
                  disabled={!online || loading}
                  className="!min-h-6 !h-6 !px-2.5 !py-0 text-[11px] font-medium bg-raised/85 border-edge-strong/70 text-soft hover:text-ink hover:bg-hover"
                  onClick={() => onDiscover('official', false)}
                >
                  {busyKey !== 'discover-official' && (
                    <Icon size={12} path="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
                  )}
                  检查更新
                </Button>
              </span>
            </div>

            <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
              {visibleOfficial.map((x) => {
                const status = unifiedStatus(getServiceState(x));
                const summary = x.summary || x.usage?.summary || '';
                const usageCount = usageByProduct?.[x.id] || 0;
                const officialUpdate = findOfficialUpdate(x, officialCatalog);
                return (
                  <div
                    key={x.id}
                    role="button"
                    tabIndex={0}
                    className="line group/row cursor-pointer hover:bg-hover/40"
                    onClick={() => onOpenPlugin(x.id)}
                    onKeyDown={(e) => handleRowKeyDown(e, () => onOpenPlugin(x.id))}
                  >
                    {renderLogo(x)}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate">{x.name}</b>
                        {x.version && (
                          <span className="text-[11px] font-mono text-muted shrink-0">
                            {formatPluginVersion(x.version)}
                          </span>
                        )}
                        {x.devMount ? (
                          <span
                            className="inline-flex items-center h-5 px-1.5 rounded border border-accent/40 bg-accent/10 text-[10.5px] font-medium text-accent leading-none shrink-0"
                            title={x.devDir ? `本地开发热挂载：${x.devDir}` : '本地开发热挂载'}
                          >
                            本地开发
                          </span>
                        ) : (
                          x.officialOverride && (
                            <span
                              className="shrink-0"
                              title={
                                x.builtinVersion
                                  ? `已更新至 v${x.version}（随包基线 v${x.builtinVersion}）`
                                  : `已更新至 v${x.version}`
                              }
                            >
                              <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none">
                                已更新
                              </Tag>
                            </span>
                          )
                        )}
                        {usageCount > 0 && (
                          <span className="hidden md:inline-flex items-center gap-1 text-[11px] text-muted shrink-0 tabular-nums">
                            <span aria-hidden="true" className="opacity-50">
                              ·
                            </span>
                            <span>近 30 天 {usageCount.toLocaleString()} 次</span>
                          </span>
                        )}
                      </div>
                      {summary && (
                        <div className="text-xs text-soft truncate mt-0.5" title={summary}>
                          {summary}
                        </div>
                      )}
                    </div>
                    {renderCapabilities(x.capabilities || [])}
                    {officialUpdate &&
                      renderUpdateButton(
                        officialUpdate.version ? `更新至 v${officialUpdate.version}` : '有新版本 · 更新',
                        officialUpdate.version
                          ? `当前 v${x.version} → 最新 v${officialUpdate.version}，点击查看变更并更新`
                          : `官方仓库有新版本，点击查看变更并更新`,
                        () => onPreview(officialUpdate.kind, officialUpdate.spec),
                      )}
                    <Badge
                      good={status.good}
                      value={status.text}
                      className="min-w-[88px] h-6 justify-center tabular-nums shrink-0"
                    />
                    <span className="w-4 inline-flex items-center justify-end text-muted group-hover/row:text-ink transition-colors shrink-0">
                      <Icon i={7} size={14} />
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {visibleExtensions.length > 0 && (
          <section className={visibleOfficial.length > 0 ? 'mt-1' : 'mt-1'}>
            <div className="px-[var(--spacing-gutter)] mb-2 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2">
                <span className="text-xs font-semibold tracking-wide text-soft">社区插件</span>
                <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                  {visibleExtensions.length}
                </span>
              </span>
            </div>

            <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
              {visibleExtensions.map(({ current: c, enabled }: any) => {
                const s = getServiceState(c);
                const adapterProduct = products.find((x) => x.id === c.adapter);
                const summary = c.summary || c.usage?.summary || c.packageName || '';
                const sourceLabel = extensionSourceLabel(c);
                const availableUpdate = findCommunityUpdate(c, topic);
                const rawTopicUpdate = c.id ? topicUpdates?.[c.id] : undefined;
                const topicUpdate =
                  rawTopicUpdate && rawTopicUpdate.latestCommit !== c.commit ? rawTopicUpdate : undefined;
                const status = !enabled
                  ? { text: '已停用', good: false }
                  : s?.account
                    ? unifiedStatus(s)
                    : { text: '已启用', good: true };
                return (
                  <div
                    key={c.id}
                    role="button"
                    tabIndex={0}
                    className="line group/row cursor-pointer hover:bg-hover/40"
                    onClick={() => onOpenPlugin(c.id)}
                    onKeyDown={(e) => handleRowKeyDown(e, () => onOpenPlugin(c.id))}
                  >
                    {renderLogo(c.icon ? c : adapterProduct || c)}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate">{c.name}</b>
                        {c.version && (
                          <span className="text-[11px] font-mono text-muted shrink-0">
                            {formatPluginVersion(c.version)}
                          </span>
                        )}
                        {c.devMount && (
                          <span
                            className="inline-flex items-center h-5 px-1.5 rounded border border-accent/40 bg-accent/10 text-[10.5px] font-medium text-accent leading-none shrink-0"
                            title={c.devDir ? `本地开发热挂载：${c.devDir}` : '本地开发热挂载'}
                          >
                            本地开发
                          </span>
                        )}
                        <Tag className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">{sourceLabel}</Tag>
                      </div>
                      {summary && (
                        <div className="text-xs text-soft truncate mt-0.5" title={summary}>
                          {summary}
                        </div>
                      )}
                    </div>
                    {renderCapabilities(c.capabilities || [])}
                    {availableUpdate
                      ? renderUpdateButton(
                          availableUpdate.version ? `更新至 v${availableUpdate.version}` : '有新版本 · 更新',
                          availableUpdate.version
                            ? `当前 v${c.version} → 最新 v${availableUpdate.version}，点击查看变更并更新`
                            : '发现新版本，点击查看变更并更新',
                          () => onPreview(availableUpdate.kind, availableUpdate.spec),
                        )
                      : topicUpdate
                        ? renderUpdateButton(
                            '有新版本 · 更新',
                            `GitHub 仓库有新提交 (${topicUpdate.latestCommit.slice(0, 7)})，点击查看变更并更新`,
                            () => onPreview('git', topicUpdate.latestSpec),
                          )
                        : null}
                    <Badge
                      good={status.good}
                      value={status.text}
                      className="min-w-[88px] h-6 justify-center tabular-nums shrink-0"
                    />
                    <span className="w-4 inline-flex items-center justify-end text-muted group-hover/row:text-ink transition-colors shrink-0">
                      <Icon i={7} size={14} />
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {!isFiltering && communityInstalled.length === 0 && visibleOfficial.length > 0 && (
          <div className="px-gutter py-3 text-xs text-muted flex items-center justify-between gap-2">
            <span>尚未安装社区插件</span>
            <button
              type="button"
              className="text-accent-bright hover:underline font-medium"
              onClick={() => onTabChange(2)}
            >
              浏览社区插件 →
            </button>
          </div>
        )}

        {!hasAnyMatch &&
          (!products.length && !installed.length && !qLower ? (
            <div className="mx-gutter my-6 rounded-panel border border-edge bg-base/55 p-8 text-center space-y-4">
              <div className="space-y-1.5 max-w-md mx-auto">
                <div className="text-[15px] font-semibold text-ink">尚未安装插件</div>
                <p className="m-0 text-xs text-soft leading-relaxed">
                  你可以按需自由选择官方或社区插件，或通过本地目录、压缩包与远端链接自主安装扩展。
                </p>
              </div>
              <div className="flex items-center justify-center flex-wrap gap-2.5">
                <Button variant="primary" onClick={() => onTabChange(1)}>
                  浏览官方插件
                </Button>
                <Button onClick={() => onOpenInstall?.()}>从本地 / 链接安装</Button>
              </div>
            </div>
          ) : (
            <Empty>
              {!products.length && !installed.length
                ? '尚未安装插件'
                : filterAttention
                  ? '没有需要处理的插件'
                  : '没有匹配的插件'}
            </Empty>
          ))}
      </>
    );
  };

  const renderCommunityTab = () => {
    const matchesDiscoverCap = (caps: string[] = []) => {
      if (!discoverCap) return true;
      if (discoverCap === 'audio') return caps.includes('audio') || caps.includes('speech');
      return caps.includes(discoverCap);
    };
    const items = topic
      .filter((x) => !(x.id && products.some((p) => p.id === x.id)))
      .filter((x) => matchesDiscoverCap(x.capabilities || []))
      .filter((x) =>
        match(
          [
            x.name || '',
            x.fullName || '',
            x.spec || '',
            x.summary || '',
            x.author || '',
            pluginKindLabel(x.pluginKind),
            ...(x.capabilities || []).map(tr),
          ].join(' '),
        ),
      )
      .slice()
      .sort((a, b) => {
        if (discoverSort === 'stars') return Number(b.stars || 0) - Number(a.stars || 0);
        if (discoverSort === 'updated') return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
        if (discoverSort === 'name') return String(a.name || a.spec).localeCompare(String(b.name || b.spec));
        return 0;
      });

    const syncText =
      busyKey === 'discover' || marketSyncing ? '正在同步…' : formatSyncTime(topicUpdatedAt, nowTick);
    const syncTitle =
      typeof topicUpdatedAt === 'number' && Number.isFinite(topicUpdatedAt) && topicUpdatedAt > 0
        ? `上次同步时间：${new Date(topicUpdatedAt).toLocaleString()}`
        : '尚未从远端同步社区目录';

    return (
      <>
        <Toolbar>
          <SearchBox value={query} placeholder="搜索社区插件、作者或仓库" onChange={onQueryChange} />
          <Select
            compact
            aria-label="社区插件按能力筛选"
            value={discoverCap}
            onChange={(e) => setDiscoverCap(e.target.value)}
            className="min-w-[100px]"
          >
            {CAP_FILTERS.map(([code, label]) => (
              <option key={code || 'all'} value={code}>
                {label}
              </option>
            ))}
          </Select>
          <Select
            compact
            aria-label="社区插件排序"
            value={discoverSort}
            onChange={(e) => setDiscoverSort(e.target.value as any)}
            className="min-w-[100px]"
          >
            <option value="default">默认排序</option>
            <option value="stars">星标最多</option>
            <option value="updated">最近更新</option>
            <option value="name">按名称</option>
          </Select>
          <span className="fill" />
          <Button
            loading={busyKey === 'discover'}
            disabled={loading}
            onClick={() => onDiscover('topic', false)}
          >
            同步目录
          </Button>
        </Toolbar>

        <div className="px-gutter pb-2.5 text-[11px] text-muted flex items-center justify-between gap-2 flex-wrap">
          <span>
            自动发现 GitHub 公开主题 <code className="font-mono text-[11px]">topic:prismgate-plugin</code> 社区插件仓库，安装前可在预览中核对源码与权限。
          </span>
          <span className="shrink-0 font-mono" title={syncTitle}>
            {syncText}
          </span>
        </div>

        {items.length === 0 ? (
          <Empty>
            {busyKey === 'discover' || marketSyncing
              ? '正在同步社区插件目录…'
              : '暂未发现符合条件的社区插件仓库，可点击右上角「安装插件」手动通过 GitHub 或 npm 安装'}
          </Empty>
        ) : (
          <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
            {items.map((x) => {
              const installedEntry = findInstalledRecord(x, installed);
              const builtinMatch = x.id ? products.find((p) => p.id === x.id) : undefined;
              const installedFlag = isCatalogItemInstalled(x, installed, products);
              const installedId = installedEntry?.current?.id || builtinMatch?.id;
              const localVersion = installedEntry?.current?.version || builtinMatch?.version;
              const rawTopicUpdate = installedId ? topicUpdates?.[installedId] : undefined;
              const topicUpdate =
                rawTopicUpdate && rawTopicUpdate.latestCommit !== installedEntry?.current?.commit
                  ? rawTopicUpdate
                  : undefined;
              const hasUpdate =
                Boolean(installedEntry?.current && isUpdateAvailable(installedEntry.current, x)) ||
                Boolean(topicUpdate);
              const targetId = installedId || x.id;
              const handleActivate = () => {
                if (topicUpdate) {
                  onPreview('git', topicUpdate.latestSpec);
                } else if (installedFlag && !hasUpdate && targetId) {
                  onOpenPlugin(targetId);
                } else {
                  onPreview(x.kind, x.spec);
                }
              };
              const title = x.name || (x.kind === 'git' ? parseRepoName(x.spec) : x.spec);
              const versionDisplay = resolveDiscoverVersionDisplay(installedFlag ? localVersion : undefined, x.version);
              const metaParts = [
                x.author ? `@${x.author}` : '',
                versionDisplay.text,
                typeof x.stars === 'number' && x.stars > 0 ? `★ ${x.stars}` : '',
              ].filter(Boolean);

              return (
                <div
                  key={x.spec}
                  role="button"
                  tabIndex={0}
                  className="line group/row cursor-pointer hover:bg-hover/40"
                  onClick={handleActivate}
                  onKeyDown={(e) => handleRowKeyDown(e, handleActivate)}
                >
                  {renderLogo(x)}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate min-w-0" title={title}>
                        {title}
                      </b>
                      <Tag className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">社区开源</Tag>
                      <span className="inline-flex items-center h-5 rounded px-1.5 text-[10px] font-medium text-warning bg-warning/10 border border-warning/25 shrink-0">
                        未审核
                      </span>
                      {x.security?.level === 'pass' && (
                        <span className="inline-flex items-center h-5 rounded px-1.5 text-[10px] font-medium text-positive bg-positive/10 border border-positive/25 shrink-0">
                          安全体检通过
                        </span>
                      )}
                      {x.security?.level === 'warn' && (
                        <span
                          className="inline-flex items-center h-5 rounded px-1.5 text-[10px] font-medium text-warning bg-warning/10 border border-warning/25 shrink-0"
                          title={formatSecurityWarnTitle(x.security)}
                        >
                          含安全提醒
                        </span>
                      )}
                      {metaParts.length > 0 && (
                        <span
                          className={
                            'text-[11px] font-mono truncate min-w-0 ' +
                            (versionDisplay.relation === 'upgrade' ? 'text-accent-bright font-medium' : 'text-muted')
                          }
                          title={versionDisplay.title}
                        >
                          {metaParts.join(' · ')}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-soft truncate mt-0.5" title={x.summary || x.spec}>
                      {x.summary || x.spec}
                    </div>
                  </div>
                  {renderCapabilities(x.capabilities || [])}
                  <div className="shrink-0 flex items-center gap-2.5">
                    {hasUpdate ? (
                      renderUpdateButton(
                        x.version && localVersion && compareSemver(x.version, localVersion) > 0
                          ? `更新至 v${x.version}`
                          : '有新版本 · 更新',
                        x.version && localVersion
                          ? `当前 v${localVersion} → 最新 v${x.version}，点击查看变更并更新`
                          : topicUpdate
                            ? `GitHub 仓库有新提交 (${topicUpdate.latestCommit.slice(0, 7)})，点击查看变更并更新`
                            : '点击查看变更并更新',
                        handleActivate,
                      )
                    ) : installedFlag ? (
                      <Badge good value="已安装" className="min-w-[88px] h-6 justify-center shrink-0" />
                    ) : (
                      <button
                        type="button"
                        className="inline-flex items-center justify-center min-w-[88px] h-7 px-3 rounded-control text-[11px] font-medium text-accent-bright bg-accent/12 border border-accent/30 hover:bg-accent/20 hover:border-accent/45 transition-colors whitespace-nowrap shrink-0"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleActivate();
                        }}
                      >
                        安装
                      </button>
                    )}
                    <span className="w-4 inline-flex items-center justify-end text-muted group-hover/row:text-ink transition-colors shrink-0">
                      <Icon i={7} size={14} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  };

  const renderOfficialTab = () => {
    const items = officialCatalog
      .filter((x) => matchesCapability(x.capabilities || []))
      .filter((x) =>
        match(
          [
            x.name || '',
            x.id || '',
            x.fullName || '',
            x.spec || '',
            x.summary || '',
            x.author || '',
            ...(x.capabilities || []).map(tr),
          ].join(' '),
        ),
      );

    const hasVerifiedSignature = officialCatalog.some((x) => Boolean(x.verifiedSignature));
    const isSyncingOfficial = busyKey === 'discover-official' || marketSyncing;
    const syncText = isSyncingOfficial ? '正在检查更新…' : formatSyncTime(officialUpdatedAt, nowTick);
    const syncTitle =
      typeof officialUpdatedAt === 'number' && Number.isFinite(officialUpdatedAt) && officialUpdatedAt > 0
        ? `官方仓库上次检查时间：${new Date(officialUpdatedAt).toLocaleString()}`
        : '尚未检查官方独立仓库更新';

    return (
      <>
        <Toolbar>
          <SearchBox value={query} placeholder="搜索官方插件" onChange={onQueryChange} />
          <Select
            compact
            aria-label="官方插件按能力筛选"
            value={capFilter}
            onChange={(e) => onCapFilterChange(e.target.value)}
            className="min-w-[104px]"
          >
            {CAP_FILTERS.map(([code, label]) => (
              <option key={code || 'all'} value={code}>
                {label}
              </option>
            ))}
          </Select>
          <span className="fill" />
          <Button
            loading={busyKey === 'discover-official'}
            disabled={!online || loading}
            onClick={() => onDiscover('official', false)}
          >
            {busyKey !== 'discover-official' && (
              <Icon size={13} path="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6" />
            )}
            刷新目录
          </Button>
        </Toolbar>

        <div className="px-gutter pb-2.5 text-[11.5px] text-muted flex items-center justify-between gap-2 flex-wrap">
          <span className="inline-flex items-center gap-2 flex-wrap">
            <span>来自官方组织 prismgate-dev 的独立插件仓库，支持独立更新与版本回滚</span>
            {hasVerifiedSignature && (
              <span className="inline-flex items-center h-5 px-1.5 rounded-md border border-positive/30 bg-positive/10 text-[10.5px] font-medium text-positive whitespace-nowrap shrink-0">
                官方签名已校验
              </span>
            )}
          </span>
          <span className="shrink-0 font-mono text-[11px]" title={syncTitle}>
            {syncText}
          </span>
        </div>

        {items.length === 0 ? (
          <Empty>
            <div className="flex flex-col items-center gap-3">
              <span>
                {isSyncingOfficial
                  ? '正在同步官方插件目录…'
                  : officialCatalog.length > 0
                    ? '没有匹配的官方插件'
                    : '尚未加载到官方插件目录'}
              </span>
              {!isSyncingOfficial && officialCatalog.length === 0 && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!online || loading}
                  onClick={() => onDiscover('official', false)}
                >
                  立即刷新
                </Button>
              )}
            </div>
          </Empty>
        ) : (
          <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
            {items.map((x) => {
              const installedEntry = findInstalledRecord(x, installed);
              const builtinMatch = x.id ? products.find((p) => p.id === x.id) : undefined;
              const installedFlag = isCatalogItemInstalled(x, installed, products);
              const installedRecord = installedEntry?.current || builtinMatch;
              const installedId = installedRecord?.id || x.id;
              const localVersion = installedRecord?.version;
              const hasUpdate = Boolean(installedRecord && isUpdateAvailable(installedRecord, x));
              const title = x.name || (x.kind === 'git' ? parseRepoName(x.spec) : x.spec);
              const versionDisplay = resolveDiscoverVersionDisplay(
                installedFlag ? localVersion : undefined,
                x.version,
              );
              const handleActivate = () => {
                if (installedFlag && !hasUpdate && installedId) {
                  onOpenPlugin(installedId);
                } else {
                  onPreview(x.kind, x.spec);
                }
              };

              return (
                <div
                  key={x.id || x.spec}
                  role="button"
                  tabIndex={0}
                  className="line group/row cursor-pointer hover:bg-hover/40"
                  onClick={handleActivate}
                  onKeyDown={(e) => handleRowKeyDown(e, handleActivate)}
                >
                  {renderLogo(x.icon ? x : builtinMatch || x)}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate" title={title}>
                        {title}
                      </b>
                      <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">
                        官方
                      </Tag>
                      {versionDisplay.text && (
                        <span
                          className={
                            'text-[11px] font-mono shrink-0 ' +
                            (versionDisplay.relation === 'upgrade' ? 'text-accent-bright font-medium' : 'text-muted')
                          }
                          title={versionDisplay.title}
                        >
                          {versionDisplay.text}
                        </span>
                      )}
                    </div>
                    <div className="text-xs text-soft truncate mt-0.5" title={x.summary || x.spec}>
                      {x.summary || x.spec}
                    </div>
                  </div>
                  {renderCapabilities(x.capabilities || [])}
                  <div className="shrink-0 flex items-center gap-2.5">
                    {hasUpdate ? (
                      renderUpdateButton(
                        x.version ? `更新至 v${x.version}` : '有新版本 · 更新',
                        x.version && localVersion
                          ? `当前 v${localVersion} → 最新 v${x.version}，点击查看变更并更新`
                          : '官方仓库有新版本，点击查看变更并更新',
                        () => onPreview(x.kind, x.spec),
                      )
                    ) : installedFlag ? (
                      <Badge good value="已安装" className="min-w-[88px] h-6 justify-center shrink-0" />
                    ) : (
                      <button
                        type="button"
                        className="inline-flex items-center justify-center min-w-[88px] h-7 px-3 rounded-control text-[11px] font-medium text-accent-bright bg-accent/12 border border-accent/30 hover:bg-accent/20 hover:border-accent/45 transition-colors whitespace-nowrap shrink-0"
                        onClick={(e) => {
                          e.stopPropagation();
                          onPreview(x.kind, x.spec);
                        }}
                      >
                        安装
                      </button>
                    )}
                    <span className="w-4 inline-flex items-center justify-end text-muted group-hover/row:text-ink transition-colors shrink-0">
                      <Icon i={7} size={14} />
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  };

  const renderCoreIcon = (item: CorePluginItem) => {
    const iconIndex: Record<string, number> = {
      'core.overview': 16,
      'core.routes': 21,
      'core.tasks': 2,
      'core.analytics': 14,
      'core.access': 15,
      'core.storage': 3,
      'core.playground': 20,
      'core.mcp': 22,
    };
    if (item.id === 'core.backup') {
      return (
        <span className="logo-box text-soft">
          <Icon size={17} path="M21 8v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8M3 4h18v4H3zM10 12h4" />
        </span>
      );
    }
    return (
      <span className="logo-box text-soft">
        <Icon i={iconIndex[item.id] ?? 0} size={17} />
      </span>
    );
  };

  const renderCoreTab = () => {
    const coreList = resolveCorePlugins(corePlugins);
    const profiles = resolveWorkspaceProfiles(workspaceProfiles);
    const wb = resolveWorkbenchState(coreList);
    const currentProfileId = wb.activeProfileId(profiles);
    const disabledToggle = loading || !onToggleCorePlugin;
    const disabledProfile = loading || !onApplyWorkspaceProfile;

    const workspaceItems = coreList.filter((item) => item.category === 'workspace');
    const manageProtocolItems = coreList.filter(
      (item) => item.category === 'manage' || item.category === 'protocol',
    );
    const systemItems = coreList.filter(
      (item) =>
        item.category !== 'workspace' && item.category !== 'manage' && item.category !== 'protocol',
    );

    const renderCoreSection = (sectionTitle: string, items: CorePluginItem[]) => {
      if (items.length === 0) return null;
      const enabledCount = items.filter((item) => item.enabled !== false).length;
      return (
        <section>
          <div className="px-[var(--spacing-gutter)] mb-2 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2">
              <span className="text-xs font-semibold tracking-wide text-soft">{sectionTitle}</span>
              <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                {enabledCount}/{items.length}
              </span>
            </span>
          </div>
          <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
            {items.map((item) => {
              const enabled = item.enabled !== false;
              const catLabel = CORE_PLUGIN_CATEGORY_LABELS[item.category] || '系统能力';
              const hasConfig = Array.isArray(item.configSchema) && item.configSchema.length > 0;
              return (
                <div key={item.id} className="line hover:bg-hover/30">
                  {renderCoreIcon(item)}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate">
                        {item.name}
                      </b>
                      <Tag className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">{catLabel}</Tag>
                    </div>
                    <div className="text-xs text-soft truncate mt-0.5" title={item.description}>
                      {item.description}
                    </div>
                    {item.disableImpact && (
                      <div
                        className="text-[11px] text-muted truncate mt-0.5"
                        title={item.disableImpact}
                      >
                        {item.disableImpact}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {item.pageKey && enabled && onOpenPageKey && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-soft hover:text-accent-bright"
                        onClick={() => onOpenPageKey(item.pageKey!)}
                      >
                        打开 ↗
                      </Button>
                    )}
                    {hasConfig && onOpenCoreConfig && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-soft hover:text-ink"
                        onClick={() => onOpenCoreConfig(item)}
                      >
                        配置 ⚙
                      </Button>
                    )}
                    <Switch
                      size="md"
                      checked={enabled}
                      aria-label={item.name}
                      disabled={disabledToggle}
                      onChange={(next) => onToggleCorePlugin?.(item.id, next)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      );
    };

    return (
      <>
        <div className="px-[var(--spacing-gutter)] pt-1 pb-5">
          <div className="flex items-center justify-between gap-2 mb-2.5">
            <span className="text-xs font-semibold tracking-wide text-soft">工作区预设</span>
            <span className="text-[11px] text-muted">
              {currentProfileId
                ? `当前匹配：${profiles.find((p) => p.id === currentProfileId)?.name || currentProfileId}`
                : '当前为自定义组合'}
            </span>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
            {profiles.map((profile) => {
              const active = currentProfileId === profile.id;
              return (
                <button
                  key={profile.id}
                  type="button"
                  disabled={disabledProfile}
                  aria-pressed={active}
                  onClick={() => onApplyWorkspaceProfile?.(profile.id)}
                  className={
                    'text-left rounded-[var(--prism-radius-panel)] border px-3.5 py-3 transition-colors duration-150 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shadow-xs ' +
                    (active
                      ? 'border-accent/60 bg-accent/10 text-ink'
                      : 'border-edge bg-surface text-soft hover:border-edge-strong hover:bg-raised/80 hover:text-ink')
                  }
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-ink truncate">{profile.name}</span>
                    {active && (
                      <span
                        aria-hidden="true"
                        className="size-2 rounded-full bg-accent shadow-[0_0_6px_var(--prism-accent)] shrink-0"
                        title="当前生效"
                      />
                    )}
                  </div>
                  <div className="text-[11px] leading-4 text-muted mt-1 line-clamp-2">
                    {profile.description}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {renderCoreSection('核心工作台', workspaceItems)}
        {renderCoreSection('管理与协议', manageProtocolItems)}
        {renderCoreSection('系统维护', systemItems)}

        <div className="mx-[var(--spacing-gutter)] mb-6 rounded-control border border-edge bg-base/45 px-3.5 py-2.5 text-[11.5px] leading-relaxed text-muted">
          「插件中心」与「设置」为微内核常驻基石不可关闭；关闭任何内置功能仅隐藏其入口并暂停对应面板轮询，不会删除你的历史数据、任务或已登录账号。
        </div>
      </>
    );
  };

  return (
    <>
      <div className="mx-gutter mb-3.5 border-b border-edge flex items-center justify-between gap-3 flex-wrap">
        <Tabs
          className="!mx-0 !mb-0 !border-b-0"
          items={['已安装', '官方插件', '社区插件', '内置功能']}
          index={tab}
          on={(n) => {
            onTabChange(n);
          }}
        />
        {headerActions && <div className="flex items-center flex-wrap gap-2 pb-2 shrink-0">{headerActions}</div>}
      </div>
      {tab === 0
        ? renderInstalledTab()
        : tab === 1
          ? renderOfficialTab()
          : tab === 2
            ? renderCommunityTab()
            : renderCoreTab()}
    </>
  );
}
