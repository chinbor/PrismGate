import React from 'react';
import { Badge, Button, Empty, Row, SearchBox, Tag, Toolbar } from '../components.js';

export type PluginModelsTabProps = {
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
};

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
      return { label: 'Pro 专属', className: 'bg-warning/15 text-warning border-warning/35' };
    case 'ultra':
      return { label: 'Ultra 专属', className: 'bg-critical/15 text-critical border-critical/35' };
    case 'paid':
      return { label: '付费', className: 'bg-warning/10 text-warning border-warning/25' };
    default:
      return { label: raw.trim(), className: 'bg-accent/10 text-accent-bright border-accent/25' };
  }
}

function isNotebookGuidedModel(model: any): boolean {
  return Boolean(model?.notebookUrl || model?.computePlan?.action === 'open_notebook');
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
    const text = model.unavailableReason.trim();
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
}: PluginModelsTabProps) {
  const visibleModels = rows.filter(
    (x) =>
      match([x.id || '', x.title || ''].join(' ')) &&
      (!ext ||
        codeEnabled ||
        isHttpExt ||
        pack.capabilities.includes(
          pack.capabilities.includes('web')
            ? x.id.split('/')[0].toLowerCase()
            : x.category === 'audio'
              ? 'speech'
              : x.category,
        )),
  );

  return (
    <>
      <Toolbar>
        <SearchBox value={query} placeholder="搜索模型" onChange={onQueryChange} />
        <span className="fill" />
        <Button
          size="sm"
          loading={busyKey === 'refreshModels'}
          disabled={loading || !online}
          onClick={onRefreshModels}
        >
          刷新模型
        </Button>
      </Toolbar>
      {loaded && !visibleModels.length && <Empty>没有匹配的模型</Empty>}
      {visibleModels.map((x) => {
        const tierInfo = modelTierMeta(x.requiredTier ?? x.tier);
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
          (typeof x.unavailableReason === 'string' && x.unavailableReason.trim()) ||
          '当前无可用账号或额度已耗尽';
        return (
          <Row key={x.id} className="items-center flex-wrap md:flex-nowrap gap-x-3 gap-y-2">
            <div className="flex items-center gap-3 flex-1 min-w-[200px]">
              {renderLogo(target)}
              <span className="fill min-w-0 text-xs text-ink" title={offlineMeta?.detail}>
                <span className="inline-flex items-center gap-2 flex-wrap">
                  <span className="text-[13px] font-medium text-ink">{x.title || x.id}</span>
                  {tierInfo && (
                    <span
                      className={
                        'inline-flex items-center h-5 rounded px-1.5 text-[10px] font-medium border shrink-0 ' +
                        tierInfo.className
                      }
                    >
                      {tierInfo.label}
                    </span>
                  )}
                </span>
                {x.input && (
                  <small className="block text-muted mt-0.5">
                    {x.id} · 输入{x.input} · 超时 {x.timeoutSeconds} 秒
                  </small>
                )}
                {offlineMeta && (
                  <small className="block text-warning/90 mt-0.5">{offlineMeta.detail}</small>
                )}
              </span>
            </div>
            <div className="flex items-center justify-end flex-wrap gap-1.5 shrink-0 ml-auto">
              {x.source === 'live' && (
                <Tag accent className="h-6 leading-none">
                  实时发现
                </Tag>
              )}
              {offlineMeta && (
                <span title={offlineMeta.detail} className="inline-flex items-center">
                  <Tag className="h-6 leading-none">{offlineMeta.label}</Tag>
                </span>
              )}
              {x.computeTier && <Tag className="h-6 leading-none">{x.computeTier}</Tag>}
              {isExhausted ? (
                <Badge tone="danger" value="额度耗尽" className="min-w-[84px] h-6 justify-center shrink-0" />
              ) : isLowQuota ? (
                <Badge tone="warn" value="额度紧张" className="min-w-[84px] h-6 justify-center shrink-0" />
              ) : null}
              {hasEligibleCount && (
                <Badge
                  tone={noEligibleAccount ? 'danger' : 'neutral'}
                  value={
                    hasTotalCount
                      ? `${x.eligibleAccountCount}/${x.totalAccountCount} 账号可用`
                      : `${x.eligibleAccountCount} 账号可用`
                  }
                  className="min-w-[96px] h-6 justify-center tabular-nums shrink-0"
                />
              )}
              <Tag className="h-6 leading-none">{tr(x.category)}</Tag>
              <span className="inline-flex items-center gap-1.5 shrink-0 ml-1">
                {x.notebookUrl && x.offline && !allowOfflineTest ? (
                  <Button size="sm" variant="primary" onClick={onOpenDeployGuide}>
                    查看部署说明
                  </Button>
                ) : !x.offline || allowOfflineTest ? (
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
                  <Button size="sm" onClick={() => onOpenRouteCheck(target.id + '/' + x.id)}>
                    路由预检
                  </Button>
                )}
              </span>
            </div>
          </Row>
        );
      })}
    </>
  );
}
