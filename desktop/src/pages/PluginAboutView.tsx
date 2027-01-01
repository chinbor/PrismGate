import React, { useEffect, useState } from 'react';
import { Badge, Button, Panel, Select, Switch, Tag } from '../components.js';
import { MarkdownView } from './MarkdownView.js';

const driverLabel = (driver?: string) => {
  switch (driver) {
    case 'web':
      return '网页登录';
    case 'web+api-key':
      return '网页订阅 + API Key';
    case 'api-key':
      return 'API Key';
    case 'none':
      return '无需账号';
    default:
      return driver || '内置驱动';
  }
};

const formatLogTime = (ts?: number) => {
  if (typeof ts !== 'number' || !Number.isFinite(ts)) return '--:--:--';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const logSourceLabel = (source?: string) => {
  switch (source) {
    case 'rpc':
      return 'RPC';
    case 'dev-watch':
      return '热重载';
    case 'lifecycle':
      return '生命周期';
    case 'stderr':
      return 'stderr';
    default:
      return source || '日志';
  }
};

const logLevelDotClass = (level?: string) => {
  switch (level) {
    case 'error':
      return 'bg-critical';
    case 'warn':
      return 'bg-warning';
    default:
      return 'bg-soft/80';
  }
};

export function PluginAboutView({
  target,
  pack,
  ext,
  serviceState,
  logo,
  tr,
  rows,
  loading = false,
  availableUpdate,
  onCheckPrerequisites,
  onRefreshModels,
  onLoadConfig,
  onSaveConfig,
  onLoadLogs,
  onClearLogs,
  renderProfileGuide,
  onOpenUrl,
  onRevealFile,
  onCopy,
  onAction,
}: {
  target: any;
  pack: any;
  ext: any;
  serviceState: any;
  logo: React.ReactNode;
  tr: (key: string) => string;
  rows: any[];
  loading?: boolean;
  availableUpdate?: any;
  onCheckPrerequisites?: () => Promise<any[]>;
  onRefreshModels?: () => void | Promise<void>;
  onLoadConfig?: () => Promise<{ configSchema?: any[]; defaults?: Record<string, any>; config?: Record<string, any> } | null>;
  onSaveConfig?: (config: Record<string, any>, reset?: boolean) => Promise<any>;
  onLoadLogs?: () => Promise<{ watching?: boolean; logs: any[] } | null>;
  onClearLogs?: () => Promise<void>;
  renderProfileGuide: (guide: any) => React.ReactNode;
  onOpenUrl: (url: string) => void;
  onRevealFile: (filePath: string) => void;
  onCopy: (text: string, label?: string) => void;
  onAction: {
    toggle?: () => void;
    reload?: () => void;
    reloadDev?: () => void;
    upgrade?: () => void;
    versions?: () => void;
    rollback?: () => void;
    uninstall?: () => void;
    restoreBuiltin?: () => void | Promise<void>;
    power?: () => void;
    manageAuth?: () => void;
  };
}) {
  const [noticesOpen, setNoticesOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [digestOpen, setDigestOpen] = useState(false);
  const [prereqs, setPrereqs] = useState<any[]>([]);
  const [checkingPrereqs, setCheckingPrereqs] = useState(false);
  const [installingPrereq, setInstallingPrereq] = useState('');
  const [prereqResults, setPrereqResults] = useState<
    Record<string, { ok: boolean; output: string; error: string; postInstallHint: string }>
  >({});
  const [openLogKeys, setOpenLogKeys] = useState<Record<string, boolean>>({});
  const [restoringBuiltin, setRestoringBuiltin] = useState(false);
  const [restoreError, setRestoreError] = useState('');
  const isDevMount = Boolean(pack.devMount || target?.devMount);
  const devDir = String(pack.devDir || target?.devDir || '');
  const [diagLogsOpen, setDiagLogsOpen] = useState(isDevMount);
  const [diagLogs, setDiagLogs] = useState<any[]>([]);
  const [diagLogsLoading, setDiagLogsLoading] = useState(false);
  const [diagLogsError, setDiagLogsError] = useState('');
  const rawSchema = Array.isArray(pack?.configSchema)
    ? pack.configSchema
    : Array.isArray(ext?.configSchema)
      ? ext.configSchema
      : Array.isArray(target?.configSchema)
        ? target.configSchema
        : [];
  const [configFields, setConfigFields] = useState<any[]>(rawSchema);
  const [configDraft, setConfigDraft] = useState<Record<string, any>>({});
  const [configLoading, setConfigLoading] = useState(false);
  const [configSaving, setConfigSaving] = useState(false);
  const [configMsg, setConfigMsg] = useState('');

  useEffect(() => {
    if (!onLoadConfig || !rawSchema.length) return;
    let cancelled = false;
    setConfigLoading(true);
    onLoadConfig()
      .then((res) => {
        if (cancelled || !res) return;
        const fields = Array.isArray(res.configSchema) && res.configSchema.length ? res.configSchema : rawSchema;
        setConfigFields(fields);
        setConfigDraft({ ...(res.defaults || {}), ...(res.config || {}) });
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setConfigLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pack?.id, pack?.version]);
  const [diagClearing, setDiagClearing] = useState(false);

  const formatVersion = (raw?: string | null) => {
    if (!raw) return '';
    return raw.startsWith('v') || raw.startsWith('V') ? raw : `v${raw}`;
  };

  const handleRestoreBuiltin = async () => {
    if (restoringBuiltin) return;
    setRestoreError('');
    setRestoringBuiltin(true);
    try {
      if (onAction.restoreBuiltin) {
        await onAction.restoreBuiltin();
        return;
      }
      const gate = typeof window !== 'undefined' ? (window as any).gate : null;
      if (!gate?.call) throw Error('当前环境不支持版本回滚');
      const res = await gate.call('restoreBuiltin', { id: pack.id });
      if (res?.error) throw Error(res.error);
      window.location.reload();
    } catch (e: any) {
      setRestoreError(e?.message || '回滚至随包基线失败');
    } finally {
      setRestoringBuiltin(false);
    }
  };

  const hasPrereqs = Array.isArray(pack.prerequisites) && pack.prerequisites.length > 0;
  const runPrereqCheck = async () => {
    if (!hasPrereqs || !onCheckPrerequisites) return;
    setCheckingPrereqs(true);
    try {
      const list = await onCheckPrerequisites();
      setPrereqs(Array.isArray(list) ? list : []);
    } catch {
      setPrereqs([]);
    } finally {
      setCheckingPrereqs(false);
    }
  };

  const handleInstallPrereq = async (item: any, upgrade: boolean) => {
    const key = `${item.kind}-${item.name}`;
    if (installingPrereq) return;
    setInstallingPrereq(key);
    try {
      const gate = typeof window !== 'undefined' ? (window as any).gate : null;
      if (!gate?.call) throw Error('当前环境不支持一键安装');
      const res = await gate.call('installPrerequisite', {
        product: pack.id,
        name: item.name,
        upgrade,
      });
      if (res?.error) {
        setPrereqResults((prev) => ({
          ...prev,
          [key]: { ok: false, output: '', error: String(res.error), postInstallHint: '' },
        }));
        setOpenLogKeys((prev) => ({ ...prev, [key]: true }));
        return;
      }
      const data = res?.data ?? res;
      const resultOk = Boolean(data?.ok);
      const output = typeof data?.output === 'string' ? data.output : '';
      const error = typeof data?.error === 'string' ? data.error : '';
      const postInstallHint =
        typeof data?.item?.postInstallHint === 'string'
          ? data.item.postInstallHint
          : typeof item.postInstallHint === 'string'
            ? item.postInstallHint
            : '';
      setPrereqResults((prev) => ({
        ...prev,
        [key]: { ok: resultOk, output, error, postInstallHint },
      }));
      if (!resultOk && (output || error)) {
        setOpenLogKeys((prev) => ({ ...prev, [key]: true }));
      }
      await runPrereqCheck();
      if (resultOk) {
        if (onRefreshModels) await onRefreshModels();
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('prismgate:prerequisites-updated', {
              detail: { product: pack.id, name: item.name, upgrade },
            }),
          );
        }
      }
    } catch (e: any) {
      setPrereqResults((prev) => ({
        ...prev,
        [key]: { ok: false, output: '', error: e?.message || '操作失败', postInstallHint: '' },
      }));
      setOpenLogKeys((prev) => ({ ...prev, [key]: true }));
    } finally {
      setInstallingPrereq('');
    }
  };

  useEffect(() => {
    setPrereqs([]);
    setPrereqResults({});
    setOpenLogKeys({});
    setInstallingPrereq('');
    if (hasPrereqs && onCheckPrerequisites) runPrereqCheck();
  }, [target?.id, hasPrereqs]);

  const loadDiagLogs = async () => {
    if (!onLoadLogs) return;
    setDiagLogsLoading(true);
    setDiagLogsError('');
    try {
      const res = await onLoadLogs();
      setDiagLogs(Array.isArray(res?.logs) ? res.logs : []);
    } catch (e: any) {
      setDiagLogsError(e?.message || '读取诊断日志失败');
    } finally {
      setDiagLogsLoading(false);
    }
  };

  const handleToggleDiagLogs = () => {
    setDiagLogsOpen((prev) => {
      const next = !prev;
      if (next && onLoadLogs) void loadDiagLogs();
      return next;
    });
  };

  const handleClearDiagLogs = async () => {
    if (!onClearLogs || diagClearing) return;
    setDiagClearing(true);
    setDiagLogsError('');
    try {
      await onClearLogs();
      setDiagLogs([]);
    } catch (e: any) {
      setDiagLogsError(e?.message || '清空诊断日志失败');
    } finally {
      setDiagClearing(false);
    }
  };

  useEffect(() => {
    setDiagLogsOpen(isDevMount);
    setDiagLogs([]);
    setDiagLogsError('');
    if (isDevMount && onLoadLogs) {
      void loadDiagLogs();
    }
  }, [target?.id, isDevMount]);

  const summary = pack.summary || pack.usage?.summary || serviceState?.usage?.summary || '';
  const notices: string[] = Array.isArray(pack.notices) && pack.notices.length
    ? pack.notices
    : pack.usage?.note
      ? [pack.usage.note]
      : serviceState?.usage?.note
        ? [serviceState.usage.note]
        : [];
  const legacySteps: string[] =
    !pack.readme && Array.isArray(pack.usage?.steps)
      ? pack.usage.steps
      : !pack.readme && Array.isArray(serviceState?.usage?.steps)
        ? serviceState.usage.steps
        : [];
  const guides: any[] = Array.isArray(serviceState?.guides) ? serviceState.guides : [];

  const npmUrl =
    pack.kind === 'npm' && pack.packageName
      ? `https://www.npmjs.com/package/${pack.packageName}`
      : undefined;
  const sourceUrl =
    (pack.kind === 'git' && typeof pack.source === 'string' && pack.source.startsWith('https://')
      ? pack.source.split('#')[0].replace(/\.git$/i, '') + (pack.commit ? '/tree/' + pack.commit : '')
      : undefined) ||
    pack.repository ||
    pack.homepage;

  const accountReady = Number(serviceState?.account?.ready || 0);
  const statusGood = ext ? Boolean(ext.enabled) : Boolean(serviceState?.running);
  const statusText = ext
    ? ext.enabled
      ? '已启用'
      : '已停用'
    : !serviceState
      ? '未连接'
      : serviceState.running
        ? accountReady > 0
          ? '已登录'
          : '运行中'
        : '未登录';

  return (
    <div className="pad min-w-0 flex flex-col gap-4 lg:gap-5">
      <Panel>
        {/* 顶部标题区（参考 Magpie 插件详情头部） */}
        <div className="flex items-start justify-between flex-wrap gap-3">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            {logo}
            <div className="min-w-0">
              <div className="flex items-center flex-wrap gap-2">
                <b className="text-[15px] font-semibold text-ink tracking-tight">{pack.name || target.name}</b>
                {pack.version && (
                  <span className="text-[11px] font-mono text-muted">v{pack.version}</span>
                )}
                {isDevMount ? (
                  <>
                    <span
                      className="inline-flex items-center h-5 px-1.5 rounded border border-accent/40 bg-accent/10 text-[10.5px] font-medium text-accent leading-none"
                      title={devDir ? `本地开发热挂载：${devDir}` : '本地开发热挂载'}
                    >
                      本地开发
                    </span>
                    <span
                      className="inline-flex items-center gap-1 h-5 px-1.5 rounded border border-positive/30 bg-positive/10 text-[10.5px] font-medium text-positive leading-none"
                      title="改完保存自动刷新，仍可点击「重载代码」手动触发"
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-positive" />
                      自动热重载已开启
                    </span>
                  </>
                ) : (
                  pack.officialOverride && (
                    <span
                      title={
                        pack.builtinVersion
                          ? `已更新至 v${pack.version}（随包基线 v${pack.builtinVersion}）`
                          : `已更新至 v${pack.version}`
                      }
                    >
                      <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none">
                        已更新
                      </Tag>
                    </span>
                  )
                )}
                {pack.riskNote && (
                  <span className="inline-flex items-center gap-1.5 h-5 rounded-full px-2 text-[11px] font-medium text-warning bg-warning/10 border border-warning/25">
                    <span className="w-1.5 h-1.5 rounded-full bg-warning" />
                    {pack.riskNote}
                  </span>
                )}
              </div>
              <small className="block truncate mt-0.5 text-muted">
                {pack.family || 'PrismGate'} · {pack.packageName}
              </small>
            </div>
          </div>
          <Badge good={statusGood} value={statusText} className="min-w-[80px] h-6 justify-center shrink-0" />
        </div>

        {/* 简介摘要 */}
        {summary && (
          <p className="mt-3.5 text-[13px] font-medium text-ink/95 leading-relaxed">{summary}</p>
        )}

        {/* 值得留意折叠区 */}
        {notices.length > 0 && (
          <div className="mt-3">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 text-xs text-soft hover:text-ink transition-colors"
              onClick={() => setNoticesOpen((v) => !v)}
            >
              <span>值得留意（{notices.length}）</span>
              <span className="text-[10px]">{noticesOpen ? '▲' : '▼'}</span>
            </button>
            {noticesOpen && (
              <ul className="mt-2 pl-5 list-disc space-y-1.5 rounded-control border border-edge bg-base/60 p-3 text-xs text-soft leading-relaxed">
                {notices.map((n, idx) => (
                  <li key={idx}>{n}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* 元信息网格（版本 / 许可证 / 来源 / 登录方式 / 支持能力） */}
        <div className="mt-4 rounded-panel border border-edge bg-base/45 p-3.5 grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-3">
          <div className="min-w-0">
            <small className="block text-[11px] text-muted">版本</small>
            <span className="text-xs font-mono text-ink mt-1 block">
              v{pack.version}
              {pack.officialOverride && pack.builtinVersion && (
                <span className="text-[11px] text-muted ml-1.5">(基线 v{pack.builtinVersion})</span>
              )}
            </span>
          </div>
          <div className="min-w-0">
            <small className="block text-[11px] text-muted">许可证</small>
            <span className="text-xs text-ink mt-1 block">{pack.license || 'MIT'}</span>
          </div>
          <div className="min-w-0">
            <small className="block text-[11px] text-muted">安装来源</small>
            <span className="text-xs text-ink mt-1 block truncate" title={devDir || pack.source || undefined}>
              {isDevMount
                ? '本地开发热挂载'
                : pack.local
                  ? '本地压缩包'
                  : pack.source || (pack.officialOverride ? '官方仓库' : '内置核心插件')}
            </span>
          </div>
          <div className="min-w-0">
            <small className="block text-[11px] text-muted">登录方式</small>
            <span className="text-xs text-ink mt-1 block">{driverLabel(pack.accountDriver)}</span>
          </div>
          {isDevMount && devDir && (
            <div className="col-span-2 sm:col-span-4 pt-2.5 border-t border-edge/70">
              <small className="block text-[11px] text-muted">挂载目录</small>
              <div className="code-bar mt-1">
                <code className="fill truncate" title={devDir}>
                  {devDir}
                </code>
                <Button size="sm" variant="ghost" onClick={() => onCopy(devDir, '挂载目录已复制')}>
                  复制路径
                </Button>
              </div>
            </div>
          )}
          <div className="col-span-2 sm:col-span-4 pt-2.5 border-t border-edge/70 flex items-center justify-between flex-wrap gap-2">
            <div className="flex items-center flex-wrap gap-1.5">
              <small className="text-[11px] text-muted mr-1">支持能力</small>
              {(pack.capabilities || []).map((c: string) => (
                <Tag key={c} className="h-6 leading-none">
                  {tr(c)}
                </Tag>
              ))}
            </div>
            <button
              type="button"
              className="text-[11px] text-muted hover:text-ink transition-colors"
              onClick={() => setDigestOpen((v) => !v)}
            >
              {digestOpen ? '收起清单校验 ▲' : '查看清单校验 ▼'}
            </button>
          </div>
          {pack.permissions && (
            <div className="col-span-2 sm:col-span-4 pt-2.5 border-t border-edge/70 flex items-center flex-wrap gap-1.5">
              <small className="text-[11px] text-muted mr-1">声明权限</small>
              {pack.permissions.network?.length > 0 && (
                <Tag className="h-6 leading-none">外网：{pack.permissions.network.join(', ')}</Tag>
              )}
              {pack.permissions.cli?.length > 0 && (
                <Tag className="h-6 leading-none">CLI：{pack.permissions.cli.join(', ')}</Tag>
              )}
              {typeof pack.permissions.browser === 'boolean' && (
                <Tag className="h-6 leading-none">浏览器：{pack.permissions.browser ? '需要' : '不需要'}</Tag>
              )}
              {pack.permissions.filesystem && (
                <Tag className="h-6 leading-none">
                  文件：
                  {pack.permissions.filesystem === 'none'
                    ? '无'
                    : pack.permissions.filesystem === 'plugin-data'
                      ? '插件数据目录'
                      : '宿主目录'}
                </Tag>
              )}
            </div>
          )}
          {digestOpen && (
            <div className="col-span-2 sm:col-span-4 pt-2 border-t border-edge/70 space-y-2">
              {pack.runtime?.baseUrl && (
                <div>
                  <small className="block text-[11px] text-muted">上游运行时地址</small>
                  <div className="code-bar mt-1">
                    <code className="fill">{pack.runtime.baseUrl}</code>
                  </div>
                </div>
              )}
              <div>
                <small className="block text-[11px] text-muted">清单摘要（SHA-256）</small>
                <div className="code-bar mt-1">
                  <code className="fill">{pack.sha256}</code>
                  <Button size="sm" variant="ghost" onClick={() => onCopy(pack.sha256, '摘要已复制')}>
                    复制
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* 快捷链接与扩展管理操作栏（内置插件的启停已固定在页头，此处不再重复） */}
        {(() => {
          const canOpenVersions = Boolean(
            onAction.versions &&
              (!ext ||
                ext.previous ||
                (Array.isArray(ext.history) && ext.history.length > 0) ||
                pack.kind === 'git'),
          );
          if (
            !(
              npmUrl ||
              sourceUrl ||
              ext ||
              isDevMount ||
              availableUpdate ||
              canOpenVersions ||
              pack.officialOverride ||
              pack.accountDriver === 'none' ||
              (!isDevMount && Boolean(onAction.uninstall))
            )
          ) {
            return null;
          }
          return (
            <div className="flex items-center flex-wrap gap-2 mt-4 pt-3 border-t border-edge/70">
              {npmUrl && (
                <Button size="sm" onClick={() => onOpenUrl(npmUrl)}>
                  npm ↗
                </Button>
              )}
              {sourceUrl && (
                <Button size="sm" onClick={() => onOpenUrl(sourceUrl)}>
                  源码 ↗
                </Button>
              )}
              {ext ? (
                <>
                  {availableUpdate && onAction.upgrade && (
                    <Button size="sm" variant="primary" disabled={loading} onClick={onAction.upgrade}>
                      {availableUpdate.version ? `更新至 v${availableUpdate.version}` : '有新版本 · 更新'}
                    </Button>
                  )}
                  <Button size="sm" disabled={loading} onClick={onAction.toggle}>
                    {ext.enabled ? '停用' : '启用'}
                  </Button>
                  {isDevMount && onAction.reloadDev ? (
                    <Button
                      size="sm"
                      variant={availableUpdate ? 'default' : 'primary'}
                      disabled={loading}
                      onClick={onAction.reloadDev}
                    >
                      重载代码
                    </Button>
                  ) : (
                    <Button size="sm" disabled={loading} onClick={onAction.reload}>
                      重新加载
                    </Button>
                  )}
                  {canOpenVersions ? (
                    <Button size="sm" disabled={loading} onClick={onAction.versions}>
                      版本回滚
                    </Button>
                  ) : (
                    ext.previous && (
                      <Button size="sm" disabled={loading} onClick={onAction.rollback}>
                        回滚至 v{ext.previous.version}
                      </Button>
                    )
                  )}
                  <span className="fill" />
                  {isDevMount ? (
                    <span className="text-[11px] text-muted">
                      通过本地开发模式挂载，移除配置后自动恢复
                    </span>
                  ) : (
                    <Button size="sm" variant="danger" disabled={loading} onClick={onAction.uninstall}>
                      卸载
                    </Button>
                  )}
                </>
              ) : (
                <>
                  {availableUpdate && onAction.upgrade && (
                    <Button size="sm" variant="primary" disabled={loading} onClick={onAction.upgrade}>
                      {availableUpdate.version ? `更新至 v${availableUpdate.version}` : '有新版本 · 更新'}
                    </Button>
                  )}
                  {isDevMount && onAction.reloadDev && (
                    <Button
                      size="sm"
                      variant={availableUpdate ? 'default' : 'primary'}
                      disabled={loading}
                      onClick={onAction.reloadDev}
                    >
                      重载代码
                    </Button>
                  )}
                  {pack.accountDriver === 'none' && (
                    <Button size="sm" disabled={loading} onClick={onAction.manageAuth}>
                      管理授权
                    </Button>
                  )}
                  <span className="fill" />
                  {isDevMount ? (
                    <span className="text-[11px] text-muted">
                      通过本地开发模式挂载，移除配置后自动恢复
                    </span>
                  ) : (
                    <>
                      {canOpenVersions ? (
                        <Button size="sm" disabled={loading} onClick={onAction.versions}>
                          版本回滚
                        </Button>
                      ) : (
                        pack.officialOverride && (
                          <Button
                            size="sm"
                            variant="danger"
                            loading={restoringBuiltin}
                            disabled={loading}
                            onClick={handleRestoreBuiltin}
                          >
                            {pack.builtinVersion ? `回滚至 v${pack.builtinVersion}` : '版本回滚'}
                          </Button>
                        )
                      )}
                      {onAction.uninstall && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="text-critical/85 hover:text-critical hover:bg-critical/10"
                          disabled={loading}
                          onClick={onAction.uninstall}
                        >
                          卸载
                        </Button>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          );
        })()}
        {restoreError && <div className="mt-2 text-xs text-critical">{restoreError}</div>}

        {/* 可折叠更新日志（当插件附带 CHANGELOG.md 时展示） */}
        {pack.changelog && (
          <div className="mt-4 pt-3 border-t border-edge">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-soft hover:text-ink transition-colors"
              onClick={() => setChangelogOpen((v) => !v)}
            >
              <span>更新日志</span>
              <span className="text-[10px]">{changelogOpen ? '▲' : '▼'}</span>
            </button>
            {changelogOpen && (
              <div className="mt-2 max-h-60 overflow-y-auto rounded-control border border-edge bg-base/55 p-3">
                <MarkdownView content={pack.changelog} onOpenUrl={onOpenUrl} onCopy={onCopy} />
              </div>
            )}
          </div>
        )}
      </Panel>

      {/* 运行前置依赖自检面板 */}
      {hasPrereqs && (
        <Panel>
          <div className="r split gap-2 mb-2">
            <div className="text-sm font-medium text-ink">本机环境依赖自检</div>
            <Button size="sm" variant="ghost" loading={checkingPrereqs} onClick={runPrereqCheck}>
              重新检测
            </Button>
          </div>
          <div className="space-y-2">
            {(prereqs.length ? prereqs : pack.prerequisites).map((item: any, idx: number) => {
              const itemKey = `${item.kind}-${item.name}`;
              const probed = 'ok' in item;
              const isBusy = installingPrereq === itemKey;
              const otherBusy = Boolean(installingPrereq) && !isBusy;
              const actionResult = prereqResults[itemKey];
              const canInstall = Boolean(item.canInstall ?? item.install);
              const installedVersion = formatVersion(item.installedVersion);
              const latestVersion = formatVersion(item.latestVersion);
              const showUpdate = Boolean(probed && item.ok && item.hasUpdate && latestVersion);
              const logOpen = Boolean(openLogKeys[itemKey]);
              const hintAfterInstall = actionResult?.postInstallHint || '';
              return (
                <div
                  key={`${itemKey}-${idx}`}
                  className="rounded-control border border-edge bg-base/45 px-3.5 py-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between flex-wrap gap-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center flex-wrap gap-1.5">
                        <b className="text-xs font-semibold text-ink">{item.label || item.name}</b>
                        <Tag className="h-5 px-1.5 text-[10.5px] leading-none">
                          {item.kind === 'cli' ? 'CLI' : '环境变量'}
                        </Tag>
                        {item.optional && (
                          <Tag className="h-5 px-1.5 text-[10.5px] leading-none">可选</Tag>
                        )}
                        {probed && item.ok && installedVersion && (
                          <Tag accent className="h-5 px-1.5 text-[10.5px] leading-none">
                            {installedVersion}
                          </Tag>
                        )}
                        {probed && item.ok && latestVersion && !item.hasUpdate && (
                          <Tag className="h-5 px-1.5 text-[10.5px] leading-none">
                            已是最新{installedVersion ? '' : ` (${latestVersion})`}
                          </Tag>
                        )}
                      </div>
                      {item.hint && <div className="text-[11px] text-soft mt-1">{item.hint}</div>}
                      {probed && item.ok && item.executablePath && (
                        <div
                          className="text-[11px] text-muted mt-0.5 truncate"
                          title={`安装路径：${item.executablePath}`}
                        >
                          安装路径：{item.executablePath}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center flex-wrap gap-2 shrink-0 ml-auto">
                      {probed && !item.ok && canInstall && (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={isBusy}
                          disabled={otherBusy}
                          onClick={() => handleInstallPrereq(item, false)}
                        >
                          一键安装
                        </Button>
                      )}
                      {showUpdate && canInstall && (
                        <Button
                          size="sm"
                          variant="primary"
                          loading={isBusy}
                          disabled={otherBusy}
                          onClick={() => handleInstallPrereq(item, true)}
                        >
                          更新至 {latestVersion}
                        </Button>
                      )}
                      {item.command && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={isBusy}
                          onClick={() => onCopy(item.command, '安装命令已复制')}
                        >
                          复制命令
                        </Button>
                      )}
                      {probed ? (
                        <Badge
                          tone={item.ok ? 'success' : item.optional ? 'neutral' : 'warn'}
                          value={item.ok ? '已就绪' : item.optional ? '未配置' : '缺失'}
                          className="min-w-[68px] h-6 justify-center shrink-0"
                        />
                      ) : (
                        <Tag className="h-6 leading-none">{checkingPrereqs ? '检测中' : '检测失败'}</Tag>
                      )}
                    </div>
                  </div>
                  {hintAfterInstall && (
                    <div className="rounded border border-positive/25 bg-positive/10 px-2.5 py-1.5 text-[11px] text-ink/90">
                      {hintAfterInstall}
                    </div>
                  )}
                  {actionResult && (actionResult.output || actionResult.error) && (
                    <div className="space-y-1">
                      <div className="r gap-2">
                        <span
                          className={
                            actionResult.ok ? 'text-[11px] text-positive' : 'text-[11px] text-critical'
                          }
                        >
                          {actionResult.ok ? '操作已完成' : actionResult.error || '操作未成功'}
                        </span>
                        <button
                          type="button"
                          className="text-[11px] text-muted hover:text-ink transition-colors"
                          onClick={() =>
                            setOpenLogKeys((prev) => ({ ...prev, [itemKey]: !prev[itemKey] }))
                          }
                        >
                          {logOpen ? '收起日志 ▲' : '查看日志摘要 ▼'}
                        </button>
                      </div>
                      {logOpen && (
                        <pre className="max-h-48 overflow-auto rounded border border-edge bg-base/80 p-2 text-[11px] font-mono text-soft whitespace-pre-wrap break-all">
                          {actionResult.output || actionResult.error}
                        </pre>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {/* 插件动态交互指引（如云端计算 Notebook / 本地脚本定位） */}
      {guides.map((g: any) => (
        <Panel key={g.id}>
          <div className="text-sm font-medium text-ink">{g.title}</div>
          <p className="mt-1 text-xs text-soft leading-relaxed">{g.description}</p>
          <div className="r gap-2 mt-2.5 wrap">
            {g.profileScoped ? (
              renderProfileGuide(g)
            ) : (
              g.url && (
                <Button size="sm" variant="primary" onClick={() => onOpenUrl(g.url)}>
                  {g.urlLabel || '在网页中打开'}
                </Button>
              )
            )}
            {g.localFile && (
              <Button size="sm" onClick={() => onRevealFile(g.localFile)}>
                {g.localLabel || '定位本地文件'}
              </Button>
            )}
          </div>
        </Panel>
      ))}

      {/* README.md 正文（旧插件无 README 时自动兼容展示 usage.steps） */}
      {pack.readme ? (
        <Panel>
          <MarkdownView content={pack.readme} onOpenUrl={onOpenUrl} onCopy={onCopy} />
        </Panel>
      ) : legacySteps.length > 0 ? (
        <Panel>
          <div className="text-xs font-semibold text-ink mb-2">使用步骤</div>
          <ol className="pl-5 list-decimal space-y-1.5 text-xs text-soft leading-relaxed">
            {legacySteps.map((step, i) => (
              <li key={i}>{step}</li>
            ))}
          </ol>
        </Panel>
      ) : null}

      {/* 运行与开发日志（可折叠诊断面板） */}
      {onLoadLogs && (
        <Panel>
          <div className="flex items-center justify-between flex-wrap gap-2">
            <button
              type="button"
              className="inline-flex items-center gap-2 text-xs font-medium text-ink hover:text-accent-bright transition-colors"
              onClick={handleToggleDiagLogs}
            >
              <span>运行与开发日志</span>
              <span className="text-[11px] font-mono tabular-nums text-muted">
                {diagLogs.length} 条
              </span>
              <span className="text-[10px] text-muted">{diagLogsOpen ? '▲' : '▼'}</span>
            </button>
            <div className="flex items-center gap-1.5">
              <Button
                size="sm"
                variant="ghost"
                loading={diagLogsLoading}
                onClick={() => {
                  if (!diagLogsOpen) setDiagLogsOpen(true);
                  void loadDiagLogs();
                }}
              >
                刷新日志
              </Button>
              {onClearLogs && (
                <Button
                  size="sm"
                  variant="ghost"
                  loading={diagClearing}
                  disabled={diagLogsLoading || diagLogs.length === 0}
                  onClick={() => void handleClearDiagLogs()}
                >
                  清空
                </Button>
              )}
            </div>
          </div>
          {diagLogsOpen && (
            <div className="mt-2.5">
              {diagLogsError && (
                <div className="mb-2 text-[11px] text-critical">{diagLogsError}</div>
              )}
              {diagLogs.length === 0 ? (
                <div className="rounded-control border border-edge bg-base/45 px-3 py-2.5 text-[11.5px] text-muted">
                  暂无运行日志，触发模型调用、权限自检或热重载后会在此记录（凭据已自动脱敏）。
                </div>
              ) : (
                <div className="max-h-60 overflow-y-auto tabular-nums rounded-control border border-edge bg-base/70 p-2 font-mono text-[11px] leading-relaxed space-y-1">
                  {diagLogs.map((entry: any, idx: number) => (
                    <div
                      key={`${entry.ts ?? 0}-${entry.source ?? 'log'}-${idx}`}
                      className="flex items-start gap-2 rounded px-1.5 py-0.5 hover:bg-hover/60"
                    >
                      <span
                        className={`mt-1.5 w-1.5 h-1.5 rounded-full shrink-0 ${logLevelDotClass(entry.level)}`}
                        aria-hidden="true"
                      />
                      <span className="text-muted shrink-0">{formatLogTime(entry.ts)}</span>
                      <span className="text-soft shrink-0 min-w-[48px]">
                        [{logSourceLabel(entry.source)}]
                      </span>
                      {entry.method && (
                        <span className="text-accent-bright shrink-0">{entry.method}</span>
                      )}
                      {typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) && (
                        <span className="text-muted shrink-0">{Math.round(entry.durationMs)}ms</span>
                      )}
                      <span
                        className={`min-w-0 flex-1 break-all whitespace-pre-wrap ${
                          entry.level === 'error'
                            ? 'text-critical'
                            : entry.level === 'warn'
                              ? 'text-warning'
                              : 'text-ink/90'
                        }`}
                      >
                        {String(entry.message ?? '')}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </Panel>
      )}

      {/* 插件独立配置（声明了 configSchema 的模型服务插件） */}
      {configFields.length > 0 && onSaveConfig && (
        <Panel className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-edge">
            <div>
              <div className="text-[13px] font-semibold text-ink">插件独立配置</div>
              <div className="text-[11.5px] text-muted mt-0.5">
                修改后立即对当前插件生效，无需重启应用或手动编辑本地数据库。
              </div>
            </div>
            <div className="flex items-center gap-2">
              {configMsg && <span className="text-[11.5px] text-soft">{configMsg}</span>}
              <Button
                size="sm"
                disabled={configSaving || configLoading}
                onClick={async () => {
                  setConfigSaving(true);
                  setConfigMsg('');
                  try {
                    const res = await onSaveConfig({}, true);
                    if (res?.config) setConfigDraft(res.config);
                    setConfigMsg('已恢复默认配置');
                  } catch (err: any) {
                    setConfigMsg(err?.message || '恢复默认失败');
                  } finally {
                    setConfigSaving(false);
                  }
                }}
              >
                恢复默认
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={configSaving || configLoading}
                onClick={async () => {
                  setConfigSaving(true);
                  setConfigMsg('');
                  try {
                    const res = await onSaveConfig(configDraft, false);
                    if (res?.config) setConfigDraft(res.config);
                    setConfigMsg('配置已保存并生效');
                  } catch (err: any) {
                    setConfigMsg(err?.message || '保存失败');
                  } finally {
                    setConfigSaving(false);
                  }
                }}
              >
                {configSaving ? '保存中…' : '保存配置'}
              </Button>
            </div>
          </div>
          <div className="mt-3 divide-y divide-edge/60">
            {configFields.map((field: any) => {
              const val = configDraft[field.key] ?? field.default ?? (field.type === 'boolean' ? false : '');
              return (
                <div key={field.key} className="py-2.5 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[12.5px] font-medium text-ink">{field.label}</div>
                    {field.description && (
                      <div className="text-[11.5px] text-muted mt-0.5 leading-relaxed">{field.description}</div>
                    )}
                  </div>
                  <div className="shrink-0">
                    {field.type === 'boolean' ? (
                      <Switch
                        checked={Boolean(val)}
                        onChange={(checked) => setConfigDraft((prev) => ({ ...prev, [field.key]: checked }))}
                      />
                    ) : field.type === 'select' ? (
                      <Select
                        compact
                        className="min-w-[180px]"
                        value={String(val ?? '')}
                        options={(field.options || []).map((o: any) => ({ value: o.value, label: o.label }))}
                        onChange={(next) => setConfigDraft((prev) => ({ ...prev, [field.key]: next }))}
                      />
                    ) : field.type === 'number' ? (
                      <input
                        type="number"
                        className="field w-[140px] tabular-nums text-right"
                        min={field.min}
                        max={field.max}
                        step={field.step ?? 'any'}
                        placeholder={field.placeholder || ''}
                        value={val === '' || val === undefined || val === null ? '' : String(val)}
                        onChange={(e) => {
                          const n = e.target.value === '' ? '' : Number(e.target.value);
                          setConfigDraft((prev) => ({ ...prev, [field.key]: n }));
                        }}
                      />
                    ) : (
                      <input
                        type="text"
                        className="field w-[240px]"
                        placeholder={field.placeholder || ''}
                        value={String(val ?? '')}
                        onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.value }))}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </Panel>
      )}

      {/* 第三方扩展底部安全提示 */}
      {ext && (
        <div className="px-1 text-[11px] text-muted">
          插件是第三方代码：由它执行请求或接入外部服务，请仅安装来自可信来源的扩展。
        </div>
      )}
    </div>
  );
}
