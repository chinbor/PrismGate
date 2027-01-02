import React, { useEffect, useState } from 'react';
import { Badge, Button, Empty, Icon, Panel, Row, Select, Spinner, Tag } from '../components.js';
import { creditsDisplayFor, formatCompactNumber, formatCreditsAmount, normalizeMetrics, tierMeta } from '../format.js';

async function callGate(action: string, args: any = {}) {
  const r = await (window as any).gate.call(action, args);
  if (r.error) throw Error(r.error);
  return r.data;
}

export function AccountIdentity({
  account,
  product,
  onError,
}: {
  account: any;
  product: string;
  onError: (msg: string) => void;
}) {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const request = React.useRef(0);
  const hide = () => {
    request.current++;
    setEmail('');
    setBusy(false);
  };
  useEffect(() => {
    window.addEventListener('blur', hide);
    return () => {
      request.current++;
      window.removeEventListener('blur', hide);
    };
  }, []);
  useEffect(() => {
    if (!email) return;
    const timer = setTimeout(hide, 15000);
    return () => clearTimeout(timer);
  }, [email]);
  async function toggle() {
    if (email || busy) return hide();
    const serial = ++request.current;
    setBusy(true);
    try {
      const value = await callGate('revealIdentity', {
        product,
        id: account.id,
        profileId: account.profileId,
        masked: account.identity,
      });
      if (serial === request.current && typeof value === 'string') setEmail(value);
    } catch {
      if (serial === request.current) onError('未能确认当前账号，请刷新账号后重试');
    } finally {
      if (serial === request.current) setBusy(false);
    }
  }
  const hint = email ? '隐藏邮箱' : busy ? '取消显示' : '显示完整邮箱';
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className="break-all">{email || account.identity}</span>
      <button
        type="button"
        className="inline-flex shrink-0 items-center justify-center rounded p-1 text-muted hover:text-ink"
        aria-label={hint}
        title={hint}
        aria-pressed={!!email}
        aria-busy={busy}
        onClick={toggle}
      >
        {busy ? (
          <Spinner size={14} />
        ) : (
          <Icon
            size={15}
            path={
              email
                ? 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12A3 3 0 1 1 9 12A3 3 0 1 1 15 12'
                : 'M3 3L21 21M9 5Q17 3 22 12L19 16M6 6Q3 9 2 12Q8 22 17 18M9 9Q7 15 15 15'
            }
          />
        )}
      </button>
    </span>
  );
}

export function AccountBenefits({
  info,
  omitTier = false,
  plugin,
}: {
  info: any;
  omitTier?: boolean;
  plugin?: any;
}) {
  const amount = (n: number) => formatCompactNumber(n) ?? String(n);
  const creditsDisplay = creditsDisplayFor(info, plugin?.creditsDisplay);
  const declaredMetrics = normalizeMetrics(info.metrics);
  const facts = [
    !omitTier && info.tier && '订阅 ' + info.tier,
    ...declaredMetrics.map(
      (metric) => `${metric.label} ${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`,
    ),
    info.computeUnits != null && '剩余 ' + amount(info.computeUnits) + ' 计算单元',
    info.unitsPerHour != null && '消耗 ' + amount(info.unitsPerHour) + ' 单元/小时',
    info.credits != null &&
      '剩余 ' + formatCreditsAmount(info.credits, creditsDisplay, (n) => (n == null ? null : amount(n))) + ' ' + creditsDisplay.label,
    info.tokens != null && '剩余 ' + amount(info.tokens) + ' tokens',
    info.expiresAt && '到期 ' + new Date(info.expiresAt).toLocaleDateString(),
    info.refreshAt && '额度刷新 ' + new Date(info.refreshAt).toLocaleDateString(),
    ...(info.quotas || []).map((q: any) =>
      q.unit === '%'
        ? q.label + ' 剩余 ' + amount(Number(q.remaining)) + '%'
        : q.label + ' 剩余 ' + amount(Number(q.remaining)) + '/' + amount(Number(q.total)),
    ),
    info.modelCount && '可见模型 ' + info.modelCount + ' 个',
  ].filter(Boolean);
  const resources = [
    info.runtimeCount != null && '已分配 ' + info.runtimeCount + ' 台',
    info.eligibleGpus?.length && '可申请规格 ' + info.eligibleGpus.join(' / '),
  ].filter(Boolean);
  return (
    <div className="mt-1.5 space-y-0.5 text-[11.5px] leading-4">
      {(facts.length > 0 || !resources.length) && (
        <div className="text-soft">
          {facts.join(' · ') || '暂未查询到可核实的权益'}
        </div>
      )}
      {resources.length > 0 && <div className="text-soft">{resources.join(' · ')}</div>}
      <div className="text-[11px] text-muted font-mono">
        {info.source && info.source + ' · '}更新于 {new Date(info.checkedAt).toLocaleString()}
      </div>
    </div>
  );
}

export function ProfileGuide({
  product,
  guide,
  rows,
  onError,
}: {
  product: string;
  guide: any;
  rows: any[];
  onError: (msg: string) => void;
}) {
  const [selected, select] = useState('');
  const [busy, setBusy] = useState(false);
  const accounts = rows.filter((a) => a.enabled && a.mode === 'web' && a.profileId);
  const id = selected || (accounts.length === 1 ? accounts[0].profileId : '');
  const valid = accounts.some((a) => a.profileId === id);
  return (
    <>
      <Select aria-label="运行账号" value={valid ? id : ''} onChange={(e) => select(e.target.value)}>
        <option value="">{accounts.length ? '选择运行账号' : '请先网页登录'}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.profileId}>
            {a.alias || a.identity || a.label}
          </option>
        ))}
      </Select>
      <Button
        size="sm"
        variant="primary"
        disabled={busy || !valid}
        onClick={async () => {
          setBusy(true);
          try {
            await callGate('openProfileGuide', { product, id, guideId: guide.id });
          } catch (e: any) {
            onError(/未知操作|不支持的操作|未知指令/.test(e.message) ? '请重启桌面端以启用独立账号窗口' : e.message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {guide.urlLabel}
      </Button>
    </>
  );
}

export type PluginAccountsTabProps = {
  target: any;
  ext: any;
  rows: any[];
  profiles: any[];
  loaded: boolean;
  canWebLogin: boolean;
  canDeviceOAuth?: boolean;
  isHttpExt: boolean;
  onOpenDeviceOAuth?: () => void;
  loading: boolean;
  busyKey: string;
  seq: number;
  tr: (v: string) => string;
  work: (fn: () => Promise<void>, key?: string) => void;
  mutate: (action: string, args?: any, key?: string) => void;
  confirm: (title: string, action: string, args: any) => void;
  reload: () => Promise<any>;
  refresh: () => void;
  showToast: (msg: string) => void;
  onUpdateApiKey: (id: string, label: string) => void;
  onEditAlias: (id: string, alias: string) => void;
};

export function PluginAccountsTab({
  target,
  ext,
  rows,
  profiles,
  loaded,
  canWebLogin,
  canDeviceOAuth = false,
  isHttpExt,
  onOpenDeviceOAuth,
  loading,
  busyKey,
  seq,
  tr,
  work,
  mutate,
  confirm,
  reload,
  refresh,
  showToast,
  onUpdateApiKey,
  onEditAlias,
}: PluginAccountsTabProps) {
  if (target.adapter === 'node-stdio') {
    return (
      <Panel>
        <div className="pad">
          <p>
            本机代码插件 ·{' '}
            {target.trusted ? '已授权，使用本地模型，无需账号' : '尚未授权。请核实来源后再运行。'}
          </p>
          <Button
            disabled={loading}
            onClick={() =>
              mutate(target.trusted ? 'revokeProvider' : 'trustProvider', { id: target.id })
            }
          >
            {target.trusted ? '撤销信任' : '核对并授权'}
          </Button>
          {target.local && (
            <Button
              variant="danger"
              disabled={loading}
              onClick={() => confirm('卸载本地插件并撤销授权', 'removeProvider', { id: target.id })}
            >
              卸载
            </Button>
          )}
        </div>
      </Panel>
    );
  }

  return (
    <div className="min-w-0">
      <div className="px-[var(--spacing-gutter)] mb-2 flex items-center justify-between gap-2 flex-wrap">
        <span className="inline-flex items-center gap-2">
          <span className="text-xs font-semibold tracking-wide text-soft">
            {target.name} · {canDeviceOAuth ? '设备授权账号池' : canWebLogin ? '登录账号' : isHttpExt ? 'API Key 账号池' : '自定义账号驱动'}
          </span>
          <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
            {rows.length}
          </span>
        </span>
      </div>

      {rows.length > 0 && (
        <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
          {rows.map((x) => {
            const linkedProfile = x.profileId ? profiles.find((pr) => pr.id === x.profileId) : null;
            const isWebAcc = x.mode === 'web' || Boolean(x.profileId);
            const displayName = x.alias || x.identity || x.label;
            const tier = tierMeta(x.accountInfo?.tier ?? x.tier, x.accountInfo?.tiers ?? target.tiers);
            const identity =
              x.identity && !x.identity.includes('@')
                ? x.identity
                : x.identity && (
                    <AccountIdentity
                      key={[target.id, x.id, x.profileId, x.identity, seq].join(':')}
                      product={target.id}
                      account={x}
                      onError={showToast}
                    />
                  );
            return (
              <Row key={x.id} className="flex-wrap items-center gap-x-4 gap-y-2.5 py-3.5 hover:bg-hover/30">
                <div className="flex items-start gap-3 flex-1 min-w-[220px]">
                  <span className="avatar mt-0.5">{String(displayName || '?')[0].toUpperCase()}</span>
                  <span className="fill min-w-0">
                    <span className="flex items-center flex-wrap gap-1.5">
                      <b className="min-w-0 font-semibold text-[13.5px] text-ink tracking-tight">
                        {x.alias || identity || x.label}
                      </b>
                      {tier && (
                        <span
                          className={
                            'inline-flex items-center h-5 rounded px-1.5 text-[10.5px] font-semibold border leading-none shrink-0 ' +
                            tier.className
                          }
                        >
                          {tier.label}
                        </span>
                      )}
                      <Tag className="h-5 px-1.5 text-[10.5px] leading-none shrink-0">
                        {isWebAcc ? '网页会话' : canDeviceOAuth ? '设备授权' : isHttpExt ? 'API Key' : '自定义账号驱动'}
                      </Tag>
                    </span>
                    {x.alias && <small className="block mt-0.5 text-soft">{identity || x.label}</small>}
                    {Array.isArray(target?.accountPrompt?.extraFields) && x.meta && (
                      <span className="mt-1 flex flex-wrap gap-1">
                        {target.accountPrompt.extraFields.map((field: any) => {
                          const value = typeof x.meta?.[field.key] === 'string' ? x.meta[field.key].trim() : '';
                          if (!field?.key || !field?.label || !value) return null;
                          const matchedOption =
                            field.type === 'select' && Array.isArray(field.options)
                              ? field.options.find((opt: any) => opt?.value === value)
                              : null;
                          const displayValue =
                            field.type === 'password'
                              ? '已配置'
                              : field.type === 'boolean'
                                ? value === 'true'
                                  ? '是'
                                  : '否'
                                : matchedOption?.label || (value.length > 48 ? value.slice(0, 48) + '…' : value);
                          return (
                            <Tag key={field.key} className="h-5 px-1.5 text-[10.5px] leading-none">
                              {field.label}: {displayValue}
                            </Tag>
                          );
                        })}
                      </span>
                    )}
                    {x.identity === null && isWebAcc && x.enabled !== false && (
                      <small className="block mt-0.5 text-muted">
                        {x.accountInfo?.identityMissingHint || target.identityMissingHint || '未识别当前账号，请打开产品网页确认账号后刷新'}
                      </small>
                    )}
                    {x.enabled !== false && x.statusReason && x.status !== 'ok' && (
                      <small className="block mt-1 text-warning">异常原因：{x.statusReason}</small>
                    )}
                    {x.accountInfo && (
                      <AccountBenefits info={x.accountInfo} plugin={target} />
                    )}
                    {!x.accountInfo && linkedProfile?.lastKeepaliveAt && (
                      <small className="block mt-1 text-[11px] font-mono text-muted">
                        上次续登：{new Date(linkedProfile.lastKeepaliveAt).toLocaleTimeString()}
                      </small>
                    )}
                  </span>
                </div>
                <div className="flex items-center justify-end flex-wrap gap-1.5 shrink-0 ml-auto max-w-full">
                  <Badge
                    value={x.enabled === false ? '已停用' : tr(x.status)}
                    tone={
                      x.enabled === false
                        ? 'neutral'
                        : ['ok', 'active', 'ready', 'valid', 'healthy'].includes(x.status)
                          ? 'success'
                          : x.status === 'verification'
                            ? 'warn'
                            : 'danger'
                    }
                    className="min-w-[68px] h-6 justify-center shrink-0"
                  />
                  <div className="inline-flex items-center flex-wrap gap-1.5">
                    {isWebAcc && x.profileId && (
                      <Button
                        size="sm"
                        loading={busyKey === 'sync:' + x.profileId}
                        disabled={loading}
                        onClick={() =>
                          work(async () => {
                            await callGate('syncProfile', { product: target.id, id: x.profileId });
                            refresh();
                            showToast('已刷新账号信息');
                          }, 'sync:' + x.profileId)
                        }
                      >
                        刷新账号
                      </Button>
                    )}
                    {canDeviceOAuth && !isWebAcc && (
                      <Button
                        size="sm"
                        loading={busyKey === 'refreshOAuth:' + x.id}
                        disabled={loading}
                        onClick={() =>
                          work(async () => {
                            await callGate('refreshModels', { product: target.id, accountId: x.id });
                            await reload();
                            refresh();
                            showToast('已刷新账号信息与模型目录');
                          }, 'refreshOAuth:' + x.id)
                        }
                      >
                        刷新账号
                      </Button>
                    )}
                    {isWebAcc && x.profileId ? (
                      <Button
                        size="sm"
                        loading={busyKey === 'openProfile:' + x.profileId}
                        disabled={loading}
                        onClick={() =>
                          work(async () => {
                            await callGate('openProfile', { product: target.id, id: x.profileId });
                          }, 'openProfile:' + x.profileId)
                        }
                      >
                        打开网页
                      </Button>
                    ) : (
                      isHttpExt && (
                        <Button size="sm" disabled={loading} onClick={() => onUpdateApiKey(x.id, x.label)}>
                          更新密钥
                        </Button>
                      )
                    )}
                  </div>
                  <span aria-hidden="true" className="hidden sm:inline-block h-4 w-px bg-edge mx-0.5 shrink-0" />
                  <div className="inline-flex items-center flex-wrap gap-0.5">
                    {isWebAcc && x.profileId && (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={busyKey === 'keepalive:' + x.profileId}
                        disabled={loading}
                        onClick={() =>
                          work(async () => {
                            const r = await callGate('keepaliveNow', { product: target.id, profileId: x.profileId });
                            await reload();
                            refresh();
                            const first = r?.results?.[0];
                            showToast(
                              first?.ok
                                ? '该账号续登成功'
                                : `续登异常：${first?.error || '请打开网页核对登录状态'}`,
                            );
                          }, 'keepalive:' + x.profileId)
                        }
                      >
                        续登
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={loading} onClick={() => onEditAlias(x.id, x.alias)}>
                      备注
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      loading={busyKey === 'toggleAccount:' + x.id}
                      disabled={loading}
                      onClick={() =>
                        mutate(
                          'toggleAccount',
                          { product: target.id, id: x.id, enabled: x.enabled === false },
                          'toggleAccount:' + x.id,
                        )
                      }
                    >
                      {x.enabled === false ? '启用' : '停用'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-critical/85 hover:text-critical hover:bg-critical/10"
                      disabled={loading}
                      onClick={() =>
                        isWebAcc && x.profileId
                          ? confirm('移除该网页账号并清除其独立浏览器登录数据', 'removeProfile', {
                              product: target.id,
                              id: x.profileId,
                            })
                          : confirm('从当前插件移除该账号', 'removeAccount', {
                              product: target.id,
                              id: x.id,
                            })
                      }
                    >
                      移除
                    </Button>
                  </div>
                </div>
              </Row>
            );
          })}
        </div>
      )}

      {loaded && rows.length === 0 && (ext || !profiles.length) && (
        canDeviceOAuth ? (
          <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface px-5 py-7 text-center shadow-sm">
            <div className="text-sm font-semibold text-ink">尚未授权账号</div>
            <p className="mt-1.5 text-xs text-soft max-w-md mx-auto leading-relaxed">
              点击下方按钮通过标准设备授权码（OAuth Device Flow）在浏览器完成安全登录，PrismGate 将自动托管刷新令牌并支持多账号池轮转。
            </p>
            {onOpenDeviceOAuth && (
              <div className="mt-4 flex items-center justify-center gap-2">
                <Button variant="primary" size="sm" disabled={loading} onClick={onOpenDeviceOAuth}>
                  设备授权登录
                </Button>
              </div>
            )}
          </div>
        ) : (
          <Empty>尚未添加账号</Empty>
        )
      )}
      {canWebLogin &&
        (() => {
          const syncedIds = new Set(rows.map((r) => r.profileId).filter(Boolean));
          const pendingProfiles = profiles.filter((pr) => !syncedIds.has(pr.id));
          return (
            <>
              {profiles.some((pr) => syncedIds.has(pr.id)) && (
                <div className="mx-[var(--spacing-gutter)] mb-5 rounded-control border border-edge bg-base/45 px-3.5 py-2 flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11.5px] text-soft">网页账号使用独立会话，每 20 分钟自动检查并续登</span>
                  <Button
                    size="sm"
                    loading={busyKey === 'keepaliveAll'}
                    disabled={loading}
                    className="!min-h-6 !h-6 !px-2.5 !py-0 text-[11px]"
                    onClick={() =>
                      work(async () => {
                        const r = await callGate('keepaliveNow', { product: target.id });
                        await reload();
                        refresh();
                        showToast(`全部续登完成：${r.ok}/${r.total} 个会话正常`);
                      }, 'keepaliveAll')
                    }
                  >
                    全部续登
                  </Button>
                </div>
              )}
              {pendingProfiles.length > 0 && (
                <section>
                  <div className="px-[var(--spacing-gutter)] mb-2 flex items-center gap-2">
                    <span className="text-xs font-semibold tracking-wide text-soft">待完成登录会话</span>
                    <span className="inline-flex items-center justify-center min-w-[20px] h-[18px] px-1.5 rounded-full bg-hover/90 border border-edge text-[10.5px] font-mono font-medium text-soft tabular-nums">
                      {pendingProfiles.length}
                    </span>
                  </div>
                  <div className="mx-[var(--spacing-gutter)] mb-5 rounded-[var(--prism-radius-panel)] border border-edge bg-surface overflow-hidden shadow-sm [&>.line]:px-4 [&>.line:last-child]:border-b-0">
                    {pendingProfiles.map((x) => (
                      <Row key={x.id} className="flex-wrap items-center gap-x-3 gap-y-2 py-3 hover:bg-hover/30">
                        <span className="fill min-w-[200px]">
                          <b className="font-medium text-[13px] text-ink">{x.label}</b>
                          <small className="block mt-0.5">
                            {x.windowOpen
                              ? '完成登录并返回产品页面后自动同步，成功后关闭登录窗口'
                              : '登录尚未完成，可继续使用原来的独立窗口'}
                          </small>
                        </span>
                        <div className="flex items-center justify-end flex-wrap gap-1.5 shrink-0 ml-auto">
                          <Badge
                            good={false}
                            value={x.windowOpen ? '待登录' : '未完成'}
                            className="min-w-[68px] h-6 justify-center shrink-0"
                          />
                          <Button
                            size="sm"
                            loading={busyKey === 'openProfile:' + x.id}
                            disabled={loading}
                            onClick={() =>
                              work(async () => {
                                await callGate('openProfile', { product: target.id, id: x.id });
                                refresh();
                              }, 'openProfile:' + x.id)
                            }
                          >
                            {x.windowOpen ? '查看窗口' : '继续登录'}
                          </Button>
                          {x.windowOpen && (
                            <Button
                              size="sm"
                              variant="primary"
                              loading={busyKey === 'syncProfile:' + x.id}
                              disabled={loading}
                              onClick={() =>
                                work(async () => {
                                  await callGate('syncProfile', { product: target.id, id: x.id });
                                  await reload();
                                  refresh();
                                  showToast('网页登录态已同步，模型可用性需单独验证');
                                }, 'syncProfile:' + x.id)
                              }
                            >
                              {target.accountPrompt?.syncLabel?.replaceAll('{name}', () => target.name) || '同步登录态'}
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="ghost"
                            className="text-critical/85 hover:text-critical hover:bg-critical/10"
                            disabled={loading}
                            onClick={() =>
                              confirm('清除此待登录网页会话数据', 'removeProfile', {
                                product: target.id,
                                id: x.id,
                              })
                            }
                          >
                            移除
                          </Button>
                        </div>
                      </Row>
                    ))}
                  </div>
                </section>
              )}
            </>
          );
        })()}
    </div>
  );
}
