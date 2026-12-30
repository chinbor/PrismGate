import React, { useEffect, useRef, useState } from 'react';
import { Badge, Button, Empty, Group, Icon, SearchBox, Select, Tabs, Tag, Toolbar } from '../components.js';

export type CatalogItem = {
  kind: 'npm' | 'git' | string;
  spec: string;
  id?: string;
  name?: string;
  fullName?: string;
  version?: string;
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

function isCatalogItemInstalled(item: CatalogItem, installed: any[], products: any[]): boolean {
  if (item.id && products.some((p) => p.id === item.id)) return true;
  const spec = (item.spec || '').trim();
  if (!spec) return false;
  const specLower = spec.toLowerCase();
  const gitBase = item.kind === 'git' ? normalizeGitBase(spec) : '';

  return installed.some((entry: any) => {
    const c = entry?.current;
    if (!c) return false;
    if (item.id && c.id === item.id) return true;
    if (typeof c.source === 'string' && c.source.trim().toLowerCase() === specLower) return true;
    if (item.kind === 'npm' && typeof c.packageName === 'string' && c.packageName) {
      const pkgLower = c.packageName.toLowerCase();
      if (specLower === pkgLower || specLower.startsWith(pkgLower + '@')) return true;
    }
    if (item.kind === 'git' && gitBase) {
      if (normalizeGitBase(c.source) === gitBase) return true;
      if (normalizeGitBase(c.repository) === gitBase) return true;
    }
    return false;
  });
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
}: PluginsPageProps) {
  const [discoverSource, setDiscoverSource] = useState<'community' | 'topic'>('community');
  const autoFetched = useRef<{ community: boolean; topic: boolean }>({ community: false, topic: false });

  // 首次切入「发现插件」或切换发现源时静默拉取一次，告别空白页手动点同步；同时确保社区精选已加载以便对 GitHub 开源去重
  useEffect(() => {
    if (tab !== 1 || !online || loading) return;
    if (!community.length && !autoFetched.current.community) {
      autoFetched.current.community = true;
      onDiscover('community', true);
    }
    if (discoverSource === 'topic' && !topic.length && !autoFetched.current.topic) {
      autoFetched.current.topic = true;
      onDiscover('topic', true);
    }
  }, [tab, discoverSource, online, loading, community.length, topic.length]);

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
    // 在社区精选里隐藏本地已经内置的官方插件，避免和「已安装」重复刷屏；未来在线新发布的官方扩展仍会展示
    const items = rawItems
      .filter((x) => !(x.tier === 'official' && x.id && products.some((p) => p.id === x.id)))
      .filter((x) =>
        match(
          [x.name || '', x.fullName || '', x.spec || '', x.summary || '', x.author || '', ...(x.capabilities || []).map(tr)].join(
            ' ',
          ),
        ),
      );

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
              onClick={() => setDiscoverSource('community')}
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
          <span className="fill" />
          <Button
            loading={busyKey === 'discover'}
            disabled={loading}
            onClick={() => onDiscover(discoverSource, false)}
          >
            同步目录
          </Button>
        </Toolbar>

        <div className="px-gutter pb-2.5 text-[11px] text-muted">
          {discoverSource === 'community'
            ? '社区精选条目均通过 GitHub Actions 协议与安全校验并锁定版本/提交。'
            : '来自 GitHub 公开主题 topic:prismgate-plugin（自动过滤已入驻「社区精选」的仓库），安装前请在预览窗口核对清单与说明。'}
        </div>

        {items.length === 0 ? (
          <Empty>
            {busyKey === 'discover'
              ? '正在同步插件目录…'
              : discoverSource === 'community'
                ? '社区精选暂未收录新插件，可切换「GitHub 开源」或点击右上角「安装插件」手动导入'
                : '当前没有未收录的新 GitHub 插件仓库，已审核插件请查看「社区精选」'}
          </Empty>
        ) : (
          items.map((x) => {
            const installedFlag = isCatalogItemInstalled(x, installed, products);
            const title = x.name || (x.kind === 'git' ? parseRepoName(x.spec) : x.spec);
            const metaParts = [
              x.author ? `@${x.author}` : '',
              x.version ? `v${x.version}` : '',
              typeof x.stars === 'number' && x.stars > 0 ? `★ ${x.stars}` : '',
            ].filter(Boolean);

            return (
              <div
                key={x.spec}
                role="button"
                tabIndex={0}
                className="line cursor-pointer hover:bg-hover/40"
                onClick={() => onPreview(x.kind, x.spec)}
                onKeyDown={(e) => handleRowKeyDown(e, () => onPreview(x.kind, x.spec))}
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
                      <span className="text-[11px] text-muted truncate">{metaParts.join(' · ')}</span>
                    )}
                  </div>
                  <div className="text-xs text-soft truncate mt-0.5" title={x.summary || x.spec}>
                    {x.summary || x.spec}
                  </div>
                </div>
                {renderCapabilities(x.capabilities || [])}
                <div className="shrink-0 flex items-center gap-2">
                  {installedFlag ? (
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
