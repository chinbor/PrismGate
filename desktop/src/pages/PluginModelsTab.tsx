import React, { useState } from 'react';
import { Badge, Button, Empty, Row, SearchBox, Tag, Toolbar } from '../components.js';

export type ModelProbeResult = {
  id: string;
  status: 'ok' | 'error' | 'skipped';
  elapsedMs?: number;
  detail?: string;
  reason?: string;
};

export function usePluginModelsTabState() {
  const [modalityFilter, setModalityFilter] = useState('');
  const [onlyAvailable, setOnlyAvailable] = useState(false);
  return { modalityFilter, setModalityFilter, onlyAvailable, setOnlyAvailable };
}

export type PluginModelsTabProps = {
  viewState: ReturnType<typeof usePluginModelsTabState>;
  target: any;
  pack: any;
  ext: any;
  codeEnabled: boolean;
  isHttpExt: boolean;
  rows: any[];
  loaded: boolean;
  query: string;
  onQueryChange: (v: string) => void;
  match: (s: string) => boolean;
  online: boolean;
  loading: boolean;
  busyKey: string;
  tr: (v: string) => string;
  renderLogo: (item: any, boxed?: boolean) => React.ReactNode;
  onRefreshModels: () => void;
  onOpenDeployGuide: () => void;
  onOpenModelTest: (model: any) => void;
  onOpenRouteCheck: (fullModelId: string) => void;
  onProbeModels?: (modelIds?: string[]) => Promise<ModelProbeResult[]>;
};

const MODALITY_BUCKETS = [
  { key: 'text', label: '对话' },
  { key: 'image', label: '图像' },
  { key: 'video', label: '视频' },
  { key: 'audio', label: '音频' },
  { key: 'music', label: '音乐' },
] as const;

function resolveModalityBucket(category?: unknown): string {
  if (typeof category !== 'string') return '';
  const key = category.trim().toLowerCase();
  if (key === 'speech' || key === 'audio') return 'audio';
  return key;
}

function modelTierMeta(raw?: unknown): { label: string; className: string } | null {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  switch (key) {
    case 'free':
      return { label: 'Free', className: 'bg-positive/10 text-positive border-positive/25' };
    case 'plus':
      return { label: 'Plus+', className: 'bg-accent/15 text-accent-bright border-accent/30' };
    case 'pro':
      return { label: 'Pro', className: 'bg-warning/15 text-warning border-warning/35' };
    case 'ultra':
      return { label: 'Ultra', className: 'bg-critical/15 text-critical border-critical/35' };
    case 't4':
      return { label: 'T4', className: 'bg-cyan/15 text-cyan border-cyan/30' };
    case 'paid':
      return { label: '付费', className: 'bg-warning/10 text-warning border-warning/25' };
    default:
      return { label: raw.trim(), className: 'bg-accent/10 text-accent-bright border-accent/25' };
  }
}

function isNotebookGuidedModel(model: any): boolean {
  return Boolean(model?.notebookUrl || model?.computePlan?.action === 'open_notebook');
}

const UNAVAILABLE_REASON_LABELS: Record<string, string> = {
  tier: '账号订阅档位不足',
  exhausted: '账号额度已用尽',
  offline: '模型当前离线',
  busy: '账号正在执行其他任务，请稍后重试',
  expired: '登录已过期，请重新登录',
  verification: '账号需要人工验证，请在产品页面完成验证',
  unknown: '尚未确认该账号的模型权限，请刷新模型目录',
  unauthorized: '当前账号无权访问该模型',
  disabled: '账号或模型已停用',
  error: '账号状态异常，请检查登录状态',
  refreshing: '正在刷新账号，请稍后重试',
  cooldown: '账号正在冷却，请稍后重试',
  backoff: '上游暂时不可用，请稍后重试',
  unavailable: '模型当前不可用',
};

function formatUnavailableReason(raw?: unknown, model?: any): string {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text) return '';
  const key = text.toLowerCase();
  if (key === 'tier') {
    const tier = model?.requiredTier ?? model?.tier ?? model?.computeTier;
    if (typeof tier === 'string' && tier.trim()) {
      return `账号订阅档位不足，需要 ${tier.trim()} 或更高档位`;
    }
    return UNAVAILABLE_REASON_LABELS.tier;
  }
  if (Object.hasOwn(UNAVAILABLE_REASON_LABELS, key)) return UNAVAILABLE_REASON_LABELS[key];
  if (/\p{Script=Han}/u.test(text)) return text;
  return UNAVAILABLE_REASON_LABELS.unavailable;
}

function probeReasonText(result?: ModelProbeResult | null): string {
  if (!result) return '';
  return formatUnavailableReason(result.reason, undefined) || result.detail || result.reason || '';
}

function offlineReasonMeta(model: any): { label: string; detail: string } {
  const plan = model?.computePlan;
  if (isNotebookGuidedModel(model)) {
    return {
      label: 'Notebook 引导',
      detail: '该算力规格暂不支持 CLI 自动申请，请查看部署说明并在网页端打开 Notebook 手动执行',
    };
  }
  if (typeof model?.unavailableReason === 'string' && model.unavailableReason.trim()) {
    const text = formatUnavailableReason(model.unavailableReason, model);
    if (plan?.cliBinaryFound === false) return { label: '需安装 CLI', detail: text };
    if (plan?.cliBinaryFound === true) return { label: '需绑定账号', detail: text };
    return { label: '前置未就绪', detail: text };
  }
  if (plan) {
    if (plan.cliBinaryFound === false) {
      return {
        label: '需安装 CLI',
        detail: '尚未检测到所需 CLI 可执行文件，请在「使用说明」页完成一键安装',
      };
    }
    if (plan.cliBinaryFound === true && !plan.bound) {
      return {
        label: '需绑定账号',
        detail: '已检测到 CLI，但尚未绑定或登录账号；可点击试运行查看引导提示',
      };
    }
    return {
      label: '前置未就绪',
      detail: '部分运行前置条件尚未完成，请检查插件「使用说明」页依赖自检',
    };
  }
  return {
    label: '未连接',
    detail: '当前模型尚未连接可用服务或账号',
  };
}

export function PluginModelsTab({
  viewState,
  target,
  pack,
  ext,
  codeEnabled,
  isHttpExt,
  rows,
  loaded,
  query,
  onQueryChange,
  match,
  online,
  loading,
  busyKey,
  tr,
  renderLogo,
  onRefreshModels,
  onOpenDeployGuide,
  onOpenModelTest,
  onOpenRouteCheck,
  onProbeModels,
}: PluginModelsTabProps) {
  const { modalityFilter, setModalityFilter, onlyAvailable, setOnlyAvailable } = viewState;
  const [probing, setProbing] = useState(false);
  const [probeBusyId, setProbeBusyId] = useState('');
  const [probeDone, setProbeDone] = useState(0);
  const [probeTotal, setProbeTotal] = useState(0);
  const [probeError, setProbeError] = useState('');
  const [probeResults, setProbeResults] = useState<Record<string, ModelProbeResult>>({});

  const baseModels = rows.filter(
    (x) =>
      !ext ||
      codeEnabled ||
      isHttpExt ||
      pack.capabilities.includes(
        pack.capabilities.includes('web')
          ? x.id.split('/')[0].toLowerCase()
          : x.category === 'audio'
            ? 'speech'
            : x.category,
      ),
  );

  const presentModalitySet = new Set(baseModels.map((x) => resolveModalityBucket(x.category)).filter(Boolean));
  const presentModalities = MODALITY_BUCKETS.filter((item) => presentModalitySet.has(item.key));
  const activeModality = modalityFilter && presentModalitySet.has(modalityFilter) ? modalityFilter : '';

  const isModelAvailable = (x: any): boolean => {
    const notebookGuided = isNotebookGuidedModel(x);
    const allowOfflineTest = Boolean(
      x.offline &&
        !notebookGuided &&
        (x.canTestWhenOffline === true || x.computePlan?.cliBinaryFound === true),
    );
    if (x.offline && !allowOfflineTest) return false;
    if (x.quotaState === 'exhausted') return false;
    if (typeof x.eligibleAccountCount === 'number' && x.eligibleAccountCount === 0) return false;
    return true;
  };

  const visibleModels = baseModels.filter((x) => {
    if (!match([x.id || '', x.title || ''].join(' '))) return false;
    if (activeModality && resolveModalityBucket(x.category) !== activeModality) return false;
    if (onlyAvailable && !isModelAvailable(x)) return false;
    return true;
  });

  const applyProbeResults = (list: ModelProbeResult[] | undefined, fallbackIds: string[]) => {
    const next: Record<string, ModelProbeResult> = {};
    const rows = Array.isArray(list) ? list : [];
    for (const item of rows) {
      if (!item?.id) continue;
      const status = item.status === 'ok' || item.status === 'skipped' || item.status === 'error' ? item.status : 'error';
      next[item.id] = { ...item, status };
    }
    for (const id of fallbackIds) {
      if (!next[id]) next[id] = { id, status: 'error', detail: '体检未返回该模型结果' };
    }
    setProbeResults((prev) => ({ ...prev, ...next }));
    setProbeDone(fallbackIds.length);
  };

  const runProbe = async (modelIds?: string[]) => {
    if (!onProbeModels || probing) return;
    const ids = (modelIds && modelIds.length > 0 ? modelIds : visibleModels.map((item) => String(item.id))).filter(
      Boolean,
    );
    if (!ids.length) return;
    setProbing(true);
    setProbeBusyId(ids.length === 1 ? ids[0] : '');
    setProbeDone(0);
    setProbeTotal(ids.length);
    setProbeError('');
    try {
      const list = await onProbeModels(ids);
      applyProbeResults(list, ids);
    } catch (e: any) {
      setProbeError(e?.message || '模型可达性体检失败');
    } finally {
      setProbing(false);
      setProbeBusyId('');
    }
  };

  const copyProbeReport = () => {
    const lines = ['模型可达性体检报告'];
    for (const item of visibleModels) {
      const result = probeResults[item.id];
      if (!result) {
        lines.push(`- ${item.title || item.id}（${item.id}）：尚未体检`);
        continue;
      }
      if (result.status === 'ok') {
        const elapsed = typeof result.elapsedMs === 'number' ? ` ${Math.round(result.elapsedMs)} ms` : '';
        lines.push(`- ${item.title || item.id}（${item.id}）：可达${elapsed}`);
      } else if (result.status === 'skipped') {
        lines.push(`- ${item.title || item.id}（${item.id}）：跳过 ${probeReasonText(result) || '暂不可测'}`);
      } else {
        lines.push(`- ${item.title || item.id}（${item.id}）：失败 ${result.detail || probeReasonText(result) || '未知错误'}`);
      }
    }
    const text = lines.join('\n');
    navigator.clipboard?.writeText(text).catch(() => {});
  };

  const hasProbeResults = Object.keys(probeResults).length > 0;

  return (
    <div className="min-w-0">
      <Toolbar className="gap-y-2">
        <SearchBox value={query} placeholder="搜索模型" onChange={onQueryChange} />
        {presentModalities.length >= 2 && (
          <div
            role="group"
            aria-label="按模态筛选模型"
            className="inline-flex items-center flex-wrap gap-1 p-0.5 rounded-control border border-edge bg-base/80"
          >
            <button
              type="button"
              aria-pressed={activeModality === ''}
              onClick={() => setModalityFilter('')}
              className={
                'h-7 px-2.5 rounded-[5px] text-[11px] font-medium transition-colors duration-150 cursor-pointer ' +
                (activeModality === ''
                  ? 'bg-raised text-ink shadow-xs'
                  : 'text-soft hover:text-ink')
              }
            >
              全部
            </button>
            {presentModalities.map((item) => {
              const active = activeModality === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setModalityFilter(active ? '' : item.key)}
                  className={
                    'h-7 px-2.5 rounded-[5px] text-[11px] font-medium transition-colors duration-150 cursor-pointer ' +
                    (active
                      ? 'bg-raised text-ink shadow-xs'
                      : 'text-soft hover:text-ink')
                  }
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={onlyAvailable}
          onClick={() => setOnlyAvailable((v) => !v)}
          className={
            'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-control border text-xs font-medium transition-colors duration-150 cursor-pointer shrink-0 ' +
            (onlyAvailable
              ? 'border-accent/45 bg-accent/12 text-accent-bright'
              : 'border-edge bg-raised/80 text-soft hover:text-ink hover:border-edge-strong')
          }
        >
          <span
            aria-hidden="true"
            className={
              'size-1.5 rounded-full transition-colors ' +
              (onlyAvailable ? 'bg-accent-bright' : 'bg-muted')
            }
          />
          <span>仅看可用</span>
        </button>
        <span className="fill" />
        {onProbeModels && (
          <Button
            size="sm"
            loading={probing && !probeBusyId}
            disabled={loading || !online || probing || visibleModels.length === 0}
            onClick={() => void runProbe()}
          >
            {probing && !probeBusyId ? `体检中 ${probeDone}/${probeTotal || visibleModels.length}` : '一键体检'}
          </Button>
        )}
        {hasProbeResults && (
          <Button size="sm" variant="ghost" disabled={probing} onClick={copyProbeReport}>
            复制体检报告
          </Button>
        )}
        <Button
          size="sm"
          loading={busyKey === 'refreshModels'}
          disabled={loading || !online}
          onClick={onRefreshModels}
        >
          刷新模型
        </Button>
      </Toolbar>
      {probeError && <div className="mx-[var(--spacing-gutter)] mb-3 text-xs text-critical">{probeError}</div>}
      {loaded && !visibleModels.length && <Empty>没有匹配的模型</Empty>}
      {visibleModels.length > 0 && (
        <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
          {visibleModels.map((x) => {
            const tierInfo = modelTierMeta(x.requiredTier ?? x.tier ?? x.computeTier);
            const showSeparateComputeTier = Boolean(x.computeTier && (x.requiredTier || x.tier));
            const isExhausted = x.quotaState === 'exhausted';
            const isLowQuota = x.quotaState === 'low';
            const hasEligibleCount = typeof x.eligibleAccountCount === 'number';
            const hasTotalCount = typeof x.totalAccountCount === 'number';
            const noEligibleAccount = hasEligibleCount && x.eligibleAccountCount === 0;
            const isUnavailable = isExhausted || noEligibleAccount;
            const notebookGuided = isNotebookGuidedModel(x);
            const offlineMeta = x.offline ? offlineReasonMeta(x) : null;
            const allowOfflineTest = Boolean(
              x.offline &&
                !notebookGuided &&
                (x.canTestWhenOffline === true || x.computePlan?.cliBinaryFound === true),
            );
            const disabledReason =
              formatUnavailableReason(x.unavailableReason, x) || '当前无可用账号或额度已耗尽';
            const probe = probeResults[x.id];
            return (
              <Row key={x.id} className="items-center flex-wrap md:flex-nowrap gap-x-3 gap-y-2 py-3 hover:bg-hover/30">
                <div className="flex items-center gap-3 flex-1 min-w-[200px]">
                  {renderLogo(target)}
                  <span className="fill min-w-0 text-xs text-ink" title={offlineMeta?.detail}>
                    <span className="inline-flex items-center gap-2 flex-wrap">
                      <span className="text-[13.5px] font-semibold text-ink tracking-tight">{x.title || x.id}</span>
                      {x.source === 'live' && (
                        <Tag accent className="h-5 px-1.5 text-[10px] leading-none">
                          实时发现
                        </Tag>
                      )}
                    </span>
                    {x.input && (
                      <small className="block text-muted mt-0.5 truncate">
                        {x.id} · 输入{x.input} · 超时 {x.timeoutSeconds} 秒
                      </small>
                    )}
                    {offlineMeta && (
                      <small className="block text-warning/90 mt-0.5">{offlineMeta.detail}</small>
                    )}
                    {!offlineMeta && typeof x.unavailableReason === 'string' && x.unavailableReason.trim() && (
                      <small className="block text-warning/90 mt-0.5">
                        {formatUnavailableReason(x.unavailableReason, x)}
                      </small>
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-end flex-wrap gap-1.5 shrink-0 ml-auto">
                  {tierInfo && (
                    <span
                      className={
                        'inline-flex items-center h-6 rounded-md px-2 text-[10.5px] font-semibold border shrink-0 ' +
                        tierInfo.className
                      }
                    >
                      {tierInfo.label}
                    </span>
                  )}
                  {showSeparateComputeTier && <Tag className="h-6 leading-none">{x.computeTier}</Tag>}
                  <Tag className="h-6 leading-none">{tr(x.category)}</Tag>
                  {offlineMeta ? (
                    <span title={offlineMeta.detail} className="inline-flex items-center">
                      <Tag className="h-6 leading-none">{offlineMeta.label}</Tag>
                    </span>
                  ) : notebookGuided ? (
                    <span
                      title="支持通过 CLI 复用或申请算力；若暂无法自动申请，可点击「Notebook」在网页端打开内置 Notebook 手动运行"
                      className="inline-flex items-center"
                    >
                      <Tag accent className="h-6 leading-none">支持 Notebook</Tag>
                    </span>
                  ) : null}
                  {isExhausted ? (
                    <Badge tone="danger" value="额度耗尽" className="min-w-[80px] h-6 justify-center shrink-0" />
                  ) : isLowQuota ? (
                    <Badge tone="warn" value="额度紧张" className="min-w-[80px] h-6 justify-center shrink-0" />
                  ) : null}
                  {hasEligibleCount && (
                    <Badge
                      tone={noEligibleAccount ? 'danger' : 'neutral'}
                      value={
                        hasTotalCount
                          ? `${x.eligibleAccountCount}/${x.totalAccountCount} 可用`
                          : `${x.eligibleAccountCount} 可用`
                      }
                      className="min-w-[78px] h-6 justify-center tabular-nums shrink-0"
                    />
                  )}
                  {probe?.status === 'ok' ? (
                    <Badge
                      tone="success"
                      value={
                        typeof probe.elapsedMs === 'number' ? `可达 ${Math.round(probe.elapsedMs)} ms` : '可达'
                      }
                      className="h-6 justify-center shrink-0"
                    />
                  ) : probe?.status === 'skipped' ? (
                    <Badge
                      tone="warn"
                      value={`跳过 ${probeReasonText(probe) || '暂不可测'}`}
                      className="h-6 justify-center shrink-0"
                    />
                  ) : probe?.status === 'error' ? (
                    <Badge
                      tone="danger"
                      value={`失败 ${probe.detail || probeReasonText(probe) || '未知错误'}`}
                      className="h-6 justify-center shrink-0"
                    />
                  ) : null}
                  <span className="inline-flex items-center gap-1 shrink-0 ml-1">
                    {onProbeModels && (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={probing && probeBusyId === x.id}
                        disabled={loading || !online || probing}
                        onClick={() => void runProbe([String(x.id)])}
                      >
                        重测
                      </Button>
                    )}
                    {x.notebookUrl && (
                      <Button
                        size="sm"
                        variant={x.offline && !allowOfflineTest ? 'primary' : 'ghost'}
                        title="在网页端打开或定位内置 Notebook 手动部署运行"
                        onClick={onOpenDeployGuide}
                      >
                        {x.offline && !allowOfflineTest ? '查看部署说明' : 'Notebook ↗'}
                      </Button>
                    )}
                    {!x.offline || allowOfflineTest ? (
                      <Button
                        size="sm"
                        disabled={loading || (!allowOfflineTest && isUnavailable)}
                        title={
                          allowOfflineTest
                            ? offlineMeta?.detail
                            : isUnavailable
                              ? disabledReason
                              : undefined
                        }
                        className={!allowOfflineTest && isUnavailable ? 'opacity-50 cursor-not-allowed' : undefined}
                        onClick={() => onOpenModelTest(x)}
                      >
                        试运行
                      </Button>
                    ) : null}
                    {!x.offline && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => onOpenRouteCheck(target.id + '/' + x.id)}
                      >
                        路由预检
                      </Button>
                    )}
                  </span>
                </div>
              </Row>
            );
          })}
        </div>
      )}
    </div>
  );
}
