import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, Empty, Group, Icon, SearchBox, Select, Tabs, Tag, Toolbar } from '../components.js';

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
  capabilities?: string[];
  tier?: 'official' | 'verified' | 'unverified' | string;
  repository?: string;
  icon?: string;
  avatarUrl?: string;
  stars?: number;
  updatedAt?: string;
};

export type TopicUpdateInfo = {
  latestCommit: string;
  latestSpec: string;
  compareUrl?: string;
};

export type PluginsPageProps = {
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
  community: CatalogItem[];
  topic: CatalogItem[];
  communityUpdatedAt?: number | null;
  topicUpdatedAt?: number | null;
  marketSyncing?: boolean;
  topicUpdates?: Record<string, TopicUpdateInfo>;
  services: any[];
  online: boolean;
  loading: boolean;
  busyKey: string;
  usageByProduct?: Record<string, number>;
  tr: (value: string) => string;
  renderLogo: (product?: any, boxed?: boolean) => React.ReactNode;
  onOpenPlugin: (id: string) => void;
  onPowerAll: (op: 'start' | 'stop') => void;
  onPreview: (kind: string, spec?: string) => void;
  onDiscover: (kind: 'community' | 'topic', silent?: boolean) => void;
  onAutoSync?: (kind: 'community' | 'topic') => void;
};

const CAP_FILTERS = [
  ['', '全部能力'],
  ['text', '对话'],
  ['image', '图像'],
  ['video', '视频'],
  ['music', '音乐'],
  ['audio', '音频 / 语音'],
  ['web', '网页'],
  ['build', '构建'],
] as const;

function extensionSourceLabel(current: any): string {
  if (current?.kind === 'example' || current?.source === '随包示例') return '示例';
  if (current?.kind === 'npm') return 'npm';
  if (current?.kind === 'git') return 'GitHub';
  if (current?.kind === 'folder' || current?.source === '本地文件夹') return '本地';
  return '社区';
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

export function resolveDiscoverVersionDisplay(
  localVersion?: string,
  remoteVersion?: string,
): { text: string; title?: string; relation: 'upgrade' | 'local-newer' | 'same' | 'remote-only' | 'local-only' | 'none' } {
  const vLocal = typeof localVersion === 'string' ? localVersion.trim() : '';
  const vRemote = typeof remoteVersion === 'string' ? remoteVersion.trim() : '';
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

function handleRowKeyDown(e: React.KeyboardEvent, action: () => void) {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    action();
  }
}

export function PluginsPage({
  tab,
  onTabChange,
  query,
  onQueryChange,
  filterAttention,
  onToggleFilterAttention,
  capFilter,
  onCapFilterChange,
  products,
  installed,
  community,
  topic,
  communityUpdatedAt,
  topicUpdatedAt,
  marketSyncing,
  topicUpdates,
  services,
  online,
  loading,
  busyKey,
  usageByProduct,
  tr,
  renderLogo,
  onOpenPlugin,
  onPowerAll,
  onPreview,
  onDiscover,
  onAutoSync,
}: PluginsPageProps) {
  const [discoverSource, setDiscoverSource] = useState<'community' | 'topic'>('community');
  const [discoverCap, setDiscoverCap] = useState('');
  const [discoverSort, setDiscoverSort] = useState<'default' | 'stars' | 'updated' | 'name'>('default');
  const [nowTick, setNowTick] = useState(() => Date.now());
  const autoFetched = useRef<{ community: boolean; topic: boolean }>({ community: false, topic: false });

  useEffect(() => {
    if (tab !== 1) return;
    setNowTick(Date.now());
    const timer = setInterval(() => setNowTick(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [tab]);

  // 切入「发现插件」或切换发现源时：优先走 5 分钟过期自动静默同步，兼容无 onAutoSync 时首次空目录自动拉取
  useEffect(() => {
    if (tab !== 1 || !online) return;
    if (onAutoSync) {
      onAutoSync('community');
      if (discoverSource === 'topic') onAutoSync('topic');
      return;
    }
    if (loading) return;
    if (!community.length && !autoFetched.current.community) {
      autoFetched.current.community = true;
      onDiscover('community', true);
    }
    if (discoverSource === 'topic' && !topic.length && !autoFetched.current.topic) {
      autoFetched.current.topic = true;
      onDiscover('topic', true);
    }
  }, [tab, discoverSource, online, loading, community.length, topic.length, onAutoSync]);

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
      x.summary || '',
      x.usage?.summary || '',
      x.officialOverride ? '已热更新 热覆盖' : '',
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
      extensionSourceLabel(c),
      ...(c.capabilities || []).map(tr),
    ].join(' ');
    return (
      match(haystack) &&
      matchesCapability(c.capabilities || []) &&
      (!filterAttention || !entry.enabled || accNeedAttention)
    );
  };

  const visibleOfficial = products.filter(matchesOfficial);
  const visibleExtensions = installed.filter(matchesExtension);
  const isFiltering = Boolean(qLower || capFilter || filterAttention);

  const renderCapabilities = (caps: string[] = []) =>
    caps.length > 0 && (
      <span className="hidden sm:flex items-center gap-1 shrink-0" title={caps.map(tr).join(' · ')}>
        {caps.slice(0, 3).map((cap) => (
          <Tag key={cap}>{tr(cap)}</Tag>
        ))}
        {caps.length > 3 && <Tag>+{caps.length - 3}</Tag>}
      </span>
    );

  const renderInstalledTab = () => {
    const hasAnyMatch = visibleOfficial.length > 0 || visibleExtensions.length > 0;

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

        {visibleOfficial.length > 0 && (
          <section>
            <Group className="split">
              <span className="r gap-2">
                <span className="text-ink">官方插件</span>
                <span className="text-muted font-mono">{visibleOfficial.length}</span>
              </span>
            </Group>

            {visibleOfficial.map((x) => {
              const status = unifiedStatus(getServiceState(x));
              const summary = x.summary || x.usage?.summary || '';
              const usageCount = usageByProduct?.[x.id] || 0;
              const officialUpdate = findOfficialUpdate(x, community);
              return (
                <div
                  key={x.id}
                  role="button"
                  tabIndex={0}
                  className="line cursor-pointer hover:bg-hover/40"
                  onClick={() => onOpenPlugin(x.id)}
                  onKeyDown={(e) => handleRowKeyDown(e, () => onOpenPlugin(x.id))}
                >
                  {renderLogo(x)}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate">{x.name}</b>
                      {x.officialOverride && (
                        <span
                          className="shrink-0"
                          title={
                            x.builtinVersion
                              ? `当前运行官方热更新版本 v${x.version}（随包内置版 v${x.builtinVersion}）`
                              : `当前运行官方热更新版本 v${x.version}`
                          }
                        >
                          <Tag accent>已热更新 v{x.version}</Tag>
                        </span>
                      )}
                      {officialUpdate?.version && (
                        <button
                          type="button"
                          className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium text-accent-bright bg-accent/15 border border-accent/35 hover:bg-accent/25 transition-colors shrink-0"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPreview(officialUpdate.kind, officialUpdate.spec);
                          }}
                          title={`官方已发布新版本 v${officialUpdate.version}（当前 v${x.version}），点击预览热更新`}
                        >
                          有更新 v{officialUpdate.version}
                        </button>
                      )}
                      {usageCount > 0 && (
                        <span className="text-[11px] font-mono text-muted shrink-0">
                          {usageCount.toLocaleString()} 次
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
                  <Badge good={status.good} value={status.text} className="shrink-0" />
                  <span className="text-muted shrink-0">
                    <Icon i={7} size={14} />
                  </span>
                </div>
              );
            })}
          </section>
        )}

        {visibleExtensions.length > 0 && (
          <section className={visibleOfficial.length > 0 ? 'mt-2' : undefined}>
            <Group className="split">
              <span className="r gap-2">
                <span className="text-ink">社区与扩展</span>
                <span className="text-muted font-mono">{visibleExtensions.length}</span>
              </span>
            </Group>

            {visibleExtensions.map(({ current: c, enabled }: any) => {
              const s = getServiceState(c);
              const adapterProduct = products.find((x) => x.id === c.adapter);
              const summary = c.summary || c.usage?.summary || c.packageName || '';
              const sourceLabel = extensionSourceLabel(c);
              const availableUpdate = findCommunityUpdate(c, community);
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
                  className="line cursor-pointer hover:bg-hover/40"
                  onClick={() => onOpenPlugin(c.id)}
                  onKeyDown={(e) => handleRowKeyDown(e, () => onOpenPlugin(c.id))}
                >
                  {renderLogo(c.icon ? c : adapterProduct || c)}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <b className="text-[13.5px] font-semibold text-ink tracking-tight truncate">
                        {c.name} · {c.version}
                      </b>
                      <Tag className="shrink-0">{sourceLabel}</Tag>
                      {availableUpdate ? (
                        <button
                          type="button"
                          className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium text-accent-bright bg-accent/15 border border-accent/35 hover:bg-accent/25 transition-colors shrink-0"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPreview(availableUpdate.kind, availableUpdate.spec);
                          }}
                          title={`发现新版本${availableUpdate.version ? ' v' + availableUpdate.version : ''}，点击预览升级`}
                        >
                          可更新
                        </button>
                      ) : topicUpdate ? (
                        <button
                          type="button"
                          className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium text-accent-bright bg-accent/15 border border-accent/35 hover:bg-accent/25 transition-colors shrink-0"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPreview('git', topicUpdate.latestSpec);
                          }}
                          title={`GitHub 仓库有新提交 (${topicUpdate.latestCommit.slice(0, 7)})，点击预览更新`}
                        >
                          预览更新
                        </button>
                      ) : null}
                    </div>
                    {summary && (
                      <div className="text-xs text-soft truncate mt-0.5" title={summary}>
                        {summary}
                      </div>
                    )}
                  </div>
                  {renderCapabilities(c.capabilities || [])}
                  <Badge good={status.good} value={status.text} className="shrink-0" />
                  <span className="text-muted shrink-0">
                    <Icon i={7} size={14} />
                  </span>
                </div>
              );
            })}
          </section>
        )}

        {!isFiltering && installed.length === 0 && visibleOfficial.length > 0 && (
          <div className="px-gutter py-3 text-xs text-muted flex items-center justify-between gap-2">
            <span>尚未安装社区扩展</span>
            <button
              type="button"
              className="text-accent-bright hover:underline font-medium"
              onClick={() => onTabChange(1)}
            >
              发现社区插件 →
            </button>
          </div>
        )}

        {!hasAnyMatch && (
          <Empty>
            {!products.length && !installed.length
              ? '尚未安装插件'
              : filterAttention
                ? '没有需要处理的插件'
                : '没有匹配的插件'}
          </Empty>
        )}
      </>
    );
  };

  const renderDiscoverTab = () => {
    const curatedRepos = new Set<string>();
    for (const c of community) {
      const fromRepo = normalizeGitBase(c.repository);
      const fromSpec = c.kind === 'git' ? normalizeGitBase(c.spec) : '';
      if (fromRepo) curatedRepos.add(fromRepo);
      if (fromSpec) curatedRepos.add(fromSpec);
    }
    const rawItems =
      discoverSource === 'community'
        ? community
        : topic.filter((x) => {
            const base = normalizeGitBase(x.spec);
            return !base || !curatedRepos.has(base);
          });
    const matchesDiscoverCap = (caps: string[] = []) => {
      if (!discoverCap || discoverSource !== 'community') return true;
      if (discoverCap === 'audio') return caps.includes('audio') || caps.includes('speech');
      return caps.includes(discoverCap);
    };
    // 在社区精选里隐藏本地已经内置的官方插件，避免和「已安装」重复刷屏；未来在线新发布的官方扩展仍会展示
    const items = rawItems
      .filter((x) => !(x.tier === 'official' && x.id && products.some((p) => p.id === x.id)))
      .filter((x) => matchesDiscoverCap(x.capabilities || []))
      .filter((x) =>
        match(
          [x.name || '', x.fullName || '', x.spec || '', x.summary || '', x.author || '', ...(x.capabilities || []).map(tr)].join(
            ' ',
          ),
        ),
      )
      .slice()
      .sort((a, b) => {
        if (discoverSort === 'stars') return Number(b.stars || 0) - Number(a.stars || 0);
        if (discoverSort === 'updated') return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
        if (discoverSort === 'name') return String(a.name || a.spec).localeCompare(String(b.name || b.spec));
        return 0;
      });

    return (
      <>
        <Toolbar>
          <div className="r gap-1 p-0.5 rounded-control bg-base border border-edge shrink-0">
            <button
              type="button"
              className={
                'px-2.5 py-1 rounded text-xs font-medium transition-colors ' +
                (discoverSource === 'community' ? 'bg-raised text-ink' : 'text-soft hover:text-ink')
              }
              onClick={() => { setDiscoverSource('community'); if (discoverSort !== 'name') setDiscoverSort('default'); }}
            >
              社区精选
            </button>
            <button
              type="button"
              className={
                'px-2.5 py-1 rounded text-xs font-medium transition-colors ' +
                (discoverSource === 'topic' ? 'bg-raised text-ink' : 'text-soft hover:text-ink')
              }
              onClick={() => setDiscoverSource('topic')}
            >
              GitHub 开源
            </button>
          </div>
          <SearchBox value={query} placeholder="搜索插件、作者或仓库" onChange={onQueryChange} />
          {discoverSource === 'community' && (
            <Select
              compact
              aria-label="发现页按能力筛选"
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
          )}
          <Select
            compact
            aria-label="发现页排序"
            value={discoverSort}
            onChange={(e) => setDiscoverSort(e.target.value as any)}
            className="min-w-[100px]"
          >
            <option value="default">默认排序</option>
            {discoverSource === 'topic' && <option value="stars">星标最多</option>}
            {discoverSource === 'topic' && <option value="updated">最近更新</option>}
            <option value="name">按名称</option>
          </Select>
          <span className="fill" />
          <Button
            loading={busyKey === 'discover'}
            disabled={loading}
            onClick={() => onDiscover(discoverSource, false)}
          >
            同步目录
          </Button>
        </Toolbar>

        {(() => {
          const activeUpdatedAt = discoverSource === 'community' ? communityUpdatedAt : topicUpdatedAt;
          const syncText =
            busyKey === 'discover' || marketSyncing ? '正在同步…' : formatSyncTime(activeUpdatedAt, nowTick);
          const syncTitle =
            typeof activeUpdatedAt === 'number' && Number.isFinite(activeUpdatedAt) && activeUpdatedAt > 0
              ? `上次同步时间：${new Date(activeUpdatedAt).toLocaleString()}`
              : '尚未从远端同步目录';
          return discoverSource === 'community' ? (
            <div className="px-gutter pb-2.5 text-[11px] text-muted flex items-center justify-between gap-2 flex-wrap">
              <span>社区精选条目均通过 GitHub Actions 协议与安全校验并锁定版本/提交。</span>
              <span className="shrink-0 font-mono" title={syncTitle}>
                {syncText}
              </span>
            </div>
          ) : (
            <>
              <div className="px-gutter pb-2 text-[11px] text-muted flex items-center justify-between gap-2 flex-wrap">
                <span>自动发现 GitHub 公开主题插件仓库，已过滤入驻「社区精选」的条目。</span>
                <span className="shrink-0 font-mono" title={syncTitle}>
                  {syncText}
                </span>
              </div>
              <div className="mx-gutter mb-3 rounded-control border border-warning/35 bg-warning/10 px-3 py-2 text-[11.5px] leading-relaxed text-ink">
                <b className="text-warning">安全风险提示：</b>
                以下插件来自 GitHub 公开主题 <code className="font-mono text-[11px]">topic:prismgate-plugin</code>
                （已自动过滤入驻「社区精选」的仓库），
                <b>尚未经过 PrismGate 官方代码审核</b>。安装与运行第三方开源代码可能存在账号凭据泄露、恶意行为或异常计费风险，使用前请务必在预览弹窗中核对仓库作者、源码链接与申请权限（网络 / 文件 / CLI）后再谨慎决定。
              </div>
            </>
          );
        })()}

        {items.length === 0 ? (
          <Empty>
            {busyKey === 'discover' || marketSyncing
              ? '正在同步插件目录…'
              : discoverSource === 'community'
                ? '社区精选暂未收录新插件，可切换「GitHub 开源」或点击右上角「安装插件」手动导入'
                : '当前没有未收录的新 GitHub 插件仓库，已审核插件请查看「社区精选」'}
          </Empty>
        ) : (
          items.map((x) => {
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
                className="line cursor-pointer hover:bg-hover/40"
                onClick={handleActivate}
                onKeyDown={(e) => handleRowKeyDown(e, handleActivate)}
              >
                {renderLogo(x)}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <b className="text-[13.5px] font-semibold text-ink truncate" title={title}>
                      {title}
                    </b>
                    {x.tier === 'official' ? (
                      <Tag accent className="shrink-0">
                        官方
                      </Tag>
                    ) : x.tier === 'verified' ? (
                      <Tag accent className="shrink-0">
                        已审核
                      </Tag>
                    ) : (
                      <span className="inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium text-warning bg-warning/10 border border-warning/25 shrink-0">
                        未审核
                      </span>
                    )}
                    {metaParts.length > 0 && (
                      <span
                        className={
                          'text-[11px] truncate ' +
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
                <div className="shrink-0 flex items-center gap-2">
                  {hasUpdate ? (
                    <span className="text-xs text-accent-bright font-medium whitespace-nowrap">预览更新</span>
                  ) : installedFlag ? (
                    <Badge good value="已安装" />
                  ) : (
                    <span className="text-xs text-accent-bright font-medium whitespace-nowrap">预览安装</span>
                  )}
                  <span className="text-muted shrink-0">
                    <Icon i={7} size={14} />
                  </span>
                </div>
              </div>
            );
          })
        )}
      </>
    );
  };

  return (
    <>
      <Tabs
        items={['已安装', '发现插件']}
        index={tab}
        on={(n) => {
          onTabChange(n);
        }}
      />
      {tab === 0 ? renderInstalledTab() : renderDiscoverTab()}
    </>
  );
}
