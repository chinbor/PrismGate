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
  onOpenModelTest: (modelId: string) => void;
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
      match(x.id) &&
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
        const disabledReason =
          x.unavailableReason ||
          (isExhausted ? '当前无可用账号或额度已耗尽' : '当前无可用账号或额度已耗尽');
        return (
          <Row key={x.id}>
            {renderLogo(target)}
            <span className="fill min-w-0 text-xs text-ink">
              <span className="inline-flex items-center gap-1.5 flex-wrap">
                <span>{x.title || x.id}</span>
                {tierInfo && (
                  <span
                    className={
                      'inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium border ' +
                      tierInfo.className
                    }
                  >
                    {tierInfo.label}
                  </span>
                )}
              </span>
              {x.input && (
                <small className="block text-muted">
                  {x.id} · 输入{x.input} · 超时 {x.timeoutSeconds} 秒
                </small>
              )}
            </span>
            {x.source === 'live' && <Tag accent>实时发现</Tag>}
            {x.offline && (
              <Tag>{x.computePlan ? (x.notebookUrl ? '需初始化' : 'CLI 未绑定') : '未连接'}</Tag>
            )}
            {x.computeTier && <Tag>{x.computeTier}</Tag>}
            {isExhausted ? (
              <Badge tone="danger" value="额度耗尽" />
            ) : isLowQuota ? (
              <Badge tone="warn" value="额度紧张" />
            ) : null}
            {hasEligibleCount && (
              <Badge
                tone={noEligibleAccount ? 'danger' : 'neutral'}
                value={
                  hasTotalCount
                    ? `${x.eligibleAccountCount}/${x.totalAccountCount} 账号可用`
                    : `${x.eligibleAccountCount} 账号可用`
                }
              />
            )}
            <Tag>{tr(x.category)}</Tag>
            {x.notebookUrl && x.offline ? (
              <Button size="sm" variant="primary" onClick={onOpenDeployGuide}>
                查看部署说明
              </Button>
            ) : (
              !x.offline && (
                <Button
                  size="sm"
                  disabled={isUnavailable}
                  title={isUnavailable ? disabledReason : undefined}
                  className={isUnavailable ? 'opacity-50 cursor-not-allowed' : undefined}
                  onClick={() => onOpenModelTest(x.id)}
                >
                  试运行
                </Button>
              )
            )}
            {!x.offline && (
              <Button size="sm" onClick={() => onOpenRouteCheck(target.id + '/' + x.id)}>
                路由预检
              </Button>
            )}
          </Row>
        );
      })}
    </>
  );
}
