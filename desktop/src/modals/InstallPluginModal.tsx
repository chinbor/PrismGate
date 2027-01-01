import { useEffect, useState, type ReactNode } from 'react';
import { Button, Field, Notice, Spinner, Tabs, Tag } from '../components.js';
import { MarkdownView } from '../pages/MarkdownView.js';
import {
  DeclaredPermissionList,
  FullLocalPermissionNotice,
  filesystemPermissionLabel,
  fullLocalPermissionReasons,
  hasDeclaredPermissions,
  isUndeclaredCodePlugin,
  normalizePermissionValues,
  runsWithFullLocalPermissions,
  upgradeLosesSandbox,
} from '../pages/PermissionTags.js';
import { compareSemver } from '../pages/PluginsPage.js';

export function isSamePluginVersion(info: any): boolean {
  const item = info?.item;
  if (!item) return false;
  if (typeof info?.sameVersion === 'boolean') return info.sameVersion;
  return Boolean(
    info?.before &&
      info.before.version === item.version &&
      (!item.commit || !info.before.commit || info.before.commit === item.commit) &&
      (!item.bundleSha256 || !info.before.bundleSha256 || info.before.bundleSha256 === item.bundleSha256),
  );
}

export type InstallPluginModalProps = {
  src: number;
  setSrc: (v: number) => void;
  spec: string;
  setSpec: (v: string) => void;
  setErr: (v: string) => void;
  loading: boolean;
  products?: any[];
  close: () => void;
  preview: (source: string, spec: string) => void;
  mutate?: (action: string, args?: any) => void;
};

export function InstallPluginModal({
  src,
  setSrc,
  spec,
  setSpec,
  setErr,
  loading,
  close,
  preview,
}: InstallPluginModalProps) {
  const activeTab = src >= 0 && src <= 3 ? src : 0;
  return (
    <>
      <Tabs
        items={['GitHub 仓库', 'npm 包', '本地目录', '.tgz 压缩包']}
        index={activeTab}
        on={(i) => {
          setSrc(i);
          setSpec('');
          setErr('');
        }}
      />
      {activeTab === 0 && (
        <>
          <Field
            label="GitHub 公开仓库地址"
            placeholder="https://github.com/owner/repo 或 ...#main"
            value={spec}
            onChange={(e) => {
              setSpec(e.target.value);
              setErr('');
            }}
          />
          <Notice>
            支持 GitHub 仓库地址、分支名或 40 位提交哈希。预览时仅拉取清单与声明的文件，不执行安装脚本。
          </Notice>
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              disabled={loading || !spec.trim()}
              variant="primary"
              onClick={() => {
                const trimmed = spec.trim();
                if (!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+/i.test(trimmed)) {
                  setErr('请输入有效的 https://github.com/owner/repo 仓库地址');
                  return;
                }
                preview('git', trimmed);
              }}
            >
              解析并预览
            </Button>
          </div>
        </>
      )}
      {activeTab === 1 && (
        <>
          <Field
            label="npm 包名或版本"
            placeholder="@scope/plugin 或 plugin-name@1.0.0"
            value={spec}
            onChange={(e) => {
              setSpec(e.target.value);
              setErr('');
            }}
          />
          <Notice>
            从 npm 官方源读取包清单与声明文件并校验归档完整性，不执行 postinstall 脚本。
          </Notice>
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              disabled={loading || !spec.trim()}
              variant="primary"
              onClick={() => preview('npm', spec.trim())}
            >
              解析并预览
            </Button>
          </div>
        </>
      )}
      {activeTab === 2 && (
        <>
          <div className="panel my-2.5 space-y-1.5">
            <b className="text-xs text-ink block">本地插件目录</b>
            <p className="m-0 text-xs text-soft leading-relaxed">
              选择包含 <code className="font-mono text-[11px]">package.json</code> 与{' '}
              <code className="font-mono text-[11px]">prism-plugin.json</code> 的本地插件文件夹，适合本地开发调试与即时验证。
            </p>
          </div>
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button variant="primary" disabled={loading} onClick={() => preview('folder', '')}>
              选择目录
            </Button>
          </div>
        </>
      )}
      {activeTab === 3 && (
        <>
          <div className="panel my-2.5 space-y-1.5">
            <b className="text-xs text-ink block">本地 .tgz 插件压缩包</b>
            <p className="m-0 text-xs text-soft leading-relaxed">
              选择 <code className="font-mono text-[11px]">npm pack</code> 生成的标准插件包或本机{' '}
              <code className="font-mono text-[11px]">node-stdio</code> 插件包（≤ 8 MiB），自动识别格式并先预览清单与权限后再安装。
            </p>
          </div>
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button variant="primary" disabled={loading} onClick={() => preview('tgz', '')}>
              选择压缩包
            </Button>
          </div>
        </>
      )}
    </>
  );
}

export type ConfirmInstallModalProps = {
  info: any;
  loading: boolean;
  tr: (value: string) => string;
  logo: (p: any) => ReactNode;
  onOpenUrl?: (url: string) => void;
  copyText: (text: string, msg: string) => void;
  close: () => void;
  mutate: (action: string, args?: any) => void;
  preview: (source: string, spec: string) => void;
};

export function ConfirmInstallModal({
  info,
  loading,
  tr,
  logo,
  onOpenUrl,
  copyText,
  close,
  mutate,
  preview,
}: ConfirmInstallModalProps) {
  const [showFullDocs, setShowFullDocs] = useState(false);
  const [showSecurityFindings, setShowSecurityFindings] = useState(false);
  useEffect(() => {
    setShowFullDocs(false);
    setShowSecurityFindings(false);
  }, [info?.ticket]);

  if (info?.loading) {
    return (
      <div className="space-y-3" role="status" aria-live="polite">
        <div className="rounded-panel border border-edge bg-base/70 p-3.5 space-y-2.5">
          <div className="flex items-center gap-2.5 text-sm font-medium text-ink">
            <Spinner size={16} />
            <span>正在拉取插件清单、更新日志与完整性校验信息…</span>
          </div>
          {info.spec && (
            <div className="text-xs font-mono text-muted truncate" title={info.spec}>
              来源：{info.spec}
            </div>
          )}
          <div className="text-xs text-soft">
            正在连接远端仓库解析提交版本、对比权限变更并计算整包 SHA-256 摘要，请稍候。
          </div>
        </div>
        <div className="rounded-panel border border-edge bg-base/45 p-3.5 space-y-2.5 animate-pulse">
          <div className="h-4 w-1/3 rounded bg-hover/80" />
          <div className="h-3 w-full rounded bg-hover/60" />
          <div className="h-3 w-5/6 rounded bg-hover/60" />
          <div className="h-3 w-2/3 rounded bg-hover/60" />
        </div>
        <div className="grid grid-cols-2 gap-2 animate-pulse">
          <div className="h-12 rounded-control border border-edge bg-base/45" />
          <div className="h-12 rounded-control border border-edge bg-base/45" />
        </div>
        <div className="dialog-footer">
          <Button variant="ghost" onClick={close}>
            取消
          </Button>
        </div>
      </div>
    );
  }

  if (info?.error || !info?.item) {
    return (
      <div className="space-y-3">
        <Notice>{info?.error || '未能获取到插件预览信息，请稍后重试'}</Notice>
        {info?.spec && (
          <div className="rounded-control border border-edge bg-base/60 px-3 py-2 text-xs font-mono text-muted truncate" title={info.spec}>
            来源：{info.spec}
          </div>
        )}
        <div className="dialog-footer">
          <Button variant="ghost" onClick={close}>
            关闭
          </Button>
          {info?.kind && (
            <Button variant="primary" onClick={() => preview(info.kind, info.spec || '')}>
              重试拉取
            </Button>
          )}
        </div>
      </div>
    );
  }

  const item = info.item;
  const sourceConflict = info?.sourceConflict || info?.item?.sourceConflict;
  const hostIncompatible = item.hostCompatible === false;
  const hostCompatMessage =
    item.hostCompatReason ||
    (item.minHostVersion
      ? `此插件需要 PrismGate v${item.minHostVersion} 或更高版本，请先升级客户端`
      : '当前客户端版本不满足此插件的最低宿主版本要求，请先升级客户端');
  const securityReport = item.securityReport;
  const securityLevel: 'pass' | 'warn' | 'block' | undefined = securityReport?.level;
  const securityFindings: Array<{
    severity: 'high' | 'medium' | 'low';
    code: string;
    file: string;
    message: string;
  }> = Array.isArray(securityReport?.findings) ? securityReport.findings : [];
  const securityBlocked = securityLevel === 'block';
  const highFindings = securityFindings.filter((f) => f.severity === 'high');
  const blockFindings = highFindings.length > 0 ? highFindings : securityFindings;
  const installBlocked = hostIncompatible || securityBlocked;
  const hostCompatCard = hostIncompatible && (
    <div className="my-2.5 rounded-panel border border-warning/55 bg-warning/10 p-3.5 space-y-1.5 text-xs">
      <div className="font-semibold text-warning">宿主版本过低 · 无法安装</div>
      <p className="m-0 text-ink leading-relaxed">{hostCompatMessage}</p>
    </div>
  );
  const securityReportCard =
    securityLevel === 'block' ? (
      <div className="my-2.5 rounded-panel border border-critical/50 bg-critical/10 p-3.5 space-y-2 text-xs">
        <div className="font-semibold text-critical">安全扫描拦截 · 发现高危代码特征</div>
        <p className="m-0 text-ink/90 leading-relaxed">
          静态安全扫描检测到高危代码特征，已禁止安装、更新或覆盖重装此插件。
        </p>
        {blockFindings.length > 0 && (
          <ul className="pl-4 list-disc space-y-1.5 text-ink/90 leading-relaxed">
            {blockFindings.map((f, idx) => (
              <li key={`${f.code || 'finding'}-${f.file || idx}-${idx}`}>
                {f.file && <span className="font-mono text-[11px] text-critical mr-1.5">{f.file}</span>}
                <span>{f.message}</span>
                {f.code && <span className="font-mono text-[10.5px] text-muted ml-1.5">({f.code})</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    ) : securityLevel === 'warn' ? (
      <div className="my-2.5 rounded-panel border border-warning/35 bg-warning/[0.08] px-3.5 py-2.5 text-xs">
        <button
          type="button"
          className="w-full flex items-center justify-between gap-2 text-left"
          aria-expanded={showSecurityFindings}
          onClick={() => setShowSecurityFindings((v) => !v)}
        >
          <span className="font-medium text-warning">
            安全扫描发现 {securityFindings.length} 项提醒
          </span>
          <span className="text-[11px] text-soft shrink-0">
            {showSecurityFindings ? '收起明细 ▲' : '展开核对 ▼'}
          </span>
        </button>
        {showSecurityFindings && (
          <div className="mt-2 pt-2 border-t border-warning/20 space-y-1.5">
            {securityFindings.length > 0 ? (
              <ul className="pl-4 list-disc space-y-1 text-ink/90 leading-relaxed">
                {securityFindings.map((f, idx) => (
                  <li key={`${f.code || 'warn'}-${f.file || idx}-${idx}`}>
                    {f.file && <span className="font-mono text-[11px] text-soft mr-1.5">{f.file}</span>}
                    <span>{f.message}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="m-0 text-soft">存在需留意的静态代码特征，请在确认信任来源后继续安装。</p>
            )}
          </div>
        )}
      </div>
    ) : null;
  const transferred = info?.item?.repoTransferred || info?.repoTransferred;
  const transferredNotice = transferred?.from && transferred?.to && (
    <div className="my-2.5 rounded-panel border border-cyan/35 bg-cyan/10 px-3.5 py-2.5 text-xs text-ink leading-relaxed">
      检测到原仓库已由 <span className="font-mono font-medium">{transferred.from}</span> 迁移至{' '}
      <span className="font-mono font-medium">{transferred.to}</span>，本次更新将自动同步为新地址。
    </div>
  );
  const isSameVersion = isSamePluginVersion(info);
  const isUpgrade = Boolean(info.before && !isSameVersion);
  const isDowngrade = Boolean(
    isUpgrade &&
      info.before?.version &&
      item.version &&
      compareSemver(item.version, info.before.version) < 0,
  );
  const isUnverifiedGit = Boolean(item.kind === 'git' && !item.officialOverride && !item.verifiedInMarket);
  const unverifiedGitWarning = isUnverifiedGit && (
    <div className="my-2.5 rounded-panel border border-critical/45 bg-critical/10 p-3 space-y-1.5 text-xs">
      <div className="font-semibold text-critical">高风险警示：未审核的第三方 GitHub 开源插件</div>
      <ul className="pl-4 list-disc space-y-1 text-ink/90 leading-relaxed">
        <li>
          <b>代码执行风险：</b>该仓库尚未经过 PrismGate 官方代码审核，安装后将在本机独立进程中执行第三方代码。
        </li>
        <li>
          <b>账号凭据风险：</b>插件可访问其声明权限范围内的本地文件、外网接口以及你在该插件中登录的账号凭据。
        </li>
        <li>
          <b>费用与配额风险：</b>调用外部服务或云端算力可能产生异常计费或额度消耗，请务必核对源码与权限后再谨慎决定。
        </li>
      </ul>
    </div>
  );
  const repoBase =
    item.kind === 'git' && typeof item.source === 'string' && item.source.startsWith('https://github.com/')
      ? item.source.split('#')[0].replace(/\.git$/i, '')
      : typeof item.repository === 'string' && item.repository.startsWith('https://')
        ? item.repository.replace(/\.git$/i, '').replace(/\/+$/, '')
        : '';
  const compareSourceUrl =
    isUpgrade &&
    repoBase &&
    repoBase.startsWith('https://github.com/') &&
    info.before?.commit &&
    item.commit &&
    info.before.commit !== item.commit
      ? `${repoBase}/compare/${info.before.commit}...${item.commit}`
      : '';
  const inspectSourceUrl =
    compareSourceUrl ||
    (repoBase && item.commit && repoBase.startsWith('https://github.com/')
      ? `${repoBase}/tree/${item.commit}`
      : repoBase ||
        (item.kind === 'npm' && item.packageName
          ? `https://www.npmjs.com/package/${item.packageName}`
          : ''));
  const perms = item.permissions;
  const hasPerms = hasDeclaredPermissions(perms);
  const undeclaredCodePermissions = isUndeclaredCodePlugin(item);
  const expandedToFull = upgradeLosesSandbox(info.before, item);
  const fullLocalReasons = fullLocalPermissionReasons(item);
  const fullLocalPermissions = fullLocalReasons.length > 0;
  const permDiff = item.permissionDiff;
  const prereqs: any[] = Array.isArray(item.prerequisites) ? item.prerequisites : [];
  const fsLabel = filesystemPermissionLabel(perms?.filesystem, 'install');
  const fullPermissionSummary = (() => {
    if (!hasPerms) return '';
    const lines: string[] = [];
    const net = normalizePermissionValues(perms?.network);
    const cli = normalizePermissionValues(perms?.cli);
    if (net.length > 0) lines.push(`外网域名: ${net.join(', ')}`);
    if (cli.length > 0) lines.push(`外部 CLI: ${cli.join(', ')}`);
    if (typeof perms?.browser === 'boolean') lines.push(`浏览器控制: ${perms.browser ? '需要' : '不需要'}`);
    if (fsLabel) lines.push(`文件范围: ${fsLabel}`);
    return lines.join('\n');
  })();
  const fullLocalPermissionWarning = (
    <FullLocalPermissionNotice pack={item} />
  );
  const changelogContent =
    (typeof item.changelogRange === 'string' && item.changelogRange.trim()) ||
    (typeof item.changelog === 'string' && item.changelog.trim()) ||
    '';
  const compareCommits: Array<{ sha: string; message: string; author?: string; date?: string }> =
    Array.isArray(item.compareCommits) ? item.compareCommits : [];

  const pluginHeader = (compact = false) => (
    <div className="flex items-start gap-3 mb-3">
      {logo(item)}
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="min-w-0">
            <div className="text-[15px] font-semibold text-ink truncate">{item.name}</div>
            <small className="font-mono text-muted">
              {item.packageName}@{item.version}
            </small>
          </div>
          <div className="r wrap gap-1 shrink-0">
            {securityLevel === 'pass' && !fullLocalPermissions && (
              <span className="inline-flex items-center h-5 px-1.5 rounded-md border border-positive/30 bg-positive/10 text-[10.5px] font-medium text-positive whitespace-nowrap">
                安全扫描通过
              </span>
            )}
            {undeclaredCodePermissions && (
              <span className="inline-flex items-center h-5 px-1.5 rounded-md border border-warning/40 bg-warning/10 text-[10.5px] font-medium text-warning whitespace-nowrap">
                未声明权限
              </span>
            )}
            {fullLocalPermissions && !undeclaredCodePermissions && (
              <span className="inline-flex items-center h-5 px-1.5 rounded-md border border-warning/40 bg-warning/10 text-[10.5px] font-medium text-warning whitespace-nowrap">
                完整本机权限
              </span>
            )}
            {(item.capabilities || []).map((c: string) => (
              <Tag key={c}>{tr(c)}</Tag>
            ))}
          </div>
        </div>
        {!compact && item.summary && (
          <p className="text-xs text-ink/90 mt-1.5 leading-relaxed">{item.summary}</p>
        )}
      </div>
    </div>
  );

  // 状态 0：来源冲突防劫持拦截
  if (sourceConflict) {
    return (
      <>
        {pluginHeader(true)}
        <div className="my-2.5 rounded-panel border border-critical/50 bg-critical/10 p-3.5 space-y-2 text-xs">
          <div className="font-semibold text-critical">来源冲突 · 已阻止安装</div>
          <p className="m-0 text-ink leading-relaxed">{String(sourceConflict)}</p>
          <p className="m-0 text-soft leading-relaxed">
            请先在已安装列表中卸载原插件后再重新安装。
          </p>
        </div>
        <div className="dialog-footer">
          <Button variant="primary" onClick={close}>
            关闭
          </Button>
        </div>
      </>
    );
  }

  // 状态 0.5：SAST 静态安全扫描高危拦截（禁止安装 / 更新 / 重装）
  if (securityBlocked) {
    return (
      <>
        {pluginHeader(true)}
        {transferredNotice}
        {hostCompatCard}
        {securityReportCard}
        <div className="dialog-footer">
          <Button variant="primary" onClick={close}>
            关闭
          </Button>
        </div>
      </>
    );
  }

  // 状态 A：同版本
  if (isSameVersion) {
    return (
      <>
        {pluginHeader(true)}
        {transferredNotice}
        {hostCompatCard}
        {securityReportCard}
        {fullLocalPermissionWarning}
        <Notice>
          <strong className="text-ink">当前已是最新版本 v{item.version}，无需升级。</strong>
          {item.commit && (
            <span className="block mt-1 font-mono text-[11px] text-soft">
              当前提交：{item.commit.slice(0, 7)}
            </span>
          )}
        </Notice>
        <div className="dialog-footer">
          {inspectSourceUrl && onOpenUrl && (
            <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
              查看源码 ↗
            </Button>
          )}
          <span className="fill" />
          <Button
            variant="ghost"
            disabled={loading || installBlocked}
            onClick={() => mutate('install', { ticket: info.ticket })}
          >
            强制覆盖重装
          </Button>
          <Button variant="primary" onClick={close}>
            关闭
          </Button>
        </div>
      </>
    );
  }

  // 状态 B：版本升级 / 降级覆盖（聚焦本次变更）
  if (isUpgrade) {
    const sourceBadgeLabel = item.officialOverride
      ? '官方独立仓'
      : item.kind === 'git'
        ? '社区开源'
        : item.kind === 'npm'
          ? 'npm 社区包'
          : item.kind === 'tgz'
            ? '本地压缩包'
            : '本地目录';
    const hasSha256 = Boolean(item.bundleSha256 || item.sha256);
    const safetyHint = isDowngrade
      ? '目标版本低于当前已装版本；回滚将自动保留当前版本快照，随时可切换其他版本且不丢失账号'
      : item.officialOverride
        ? '更新将独立部署并保留随包基线版本，随时可在「版本回滚」中切换且不丢失账号'
        : '更新将自动保留上一版本快照，随时可在「版本回滚」中切换且不丢失账号';

    return (
      <>
        {pluginHeader(true)}
        {transferredNotice}
        {hostCompatCard}
        {securityReportCard}
        {fullLocalPermissionWarning}
        {unverifiedGitWarning}
        <div
          className={
            'my-2.5 rounded-panel border px-3.5 py-3 space-y-2 ' +
            (isDowngrade ? 'border-warning/40 bg-warning/[0.08]' : 'border-accent/35 bg-accent/[0.08]')
          }
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex items-center gap-2 flex-wrap text-xs">
              <span className="inline-flex items-center gap-1 rounded-control border border-edge bg-base/80 px-2 py-0.5 font-mono text-soft">
                <span>当前 v{info.before.version}</span>
                {info.before.commit && (
                  <span className="text-[10.5px] text-muted">({info.before.commit.slice(0, 7)})</span>
                )}
              </span>
              <span className="text-muted font-medium" aria-hidden="true">
                →
              </span>
              <span
                className={
                  'inline-flex items-center gap-1 rounded-control border px-2 py-0.5 font-mono font-semibold ' +
                  (isDowngrade
                    ? 'border-warning/40 bg-warning/15 text-warning'
                    : 'border-accent/40 bg-accent/15 text-accent-bright')
                }
              >
                <span>{isDowngrade ? '目标版本' : '新版本'} v{item.version}</span>
                {item.commit && (
                  <span className="text-[10.5px] opacity-80">({item.commit.slice(0, 7)})</span>
                )}
              </span>
            </div>
            <div className="inline-flex items-center gap-1.5 flex-wrap shrink-0">
              <Tag accent={Boolean(item.officialOverride)} className="h-5 px-1.5 text-[10.5px] leading-none">
                {sourceBadgeLabel}
              </Tag>
              {hasSha256 && (
                <span
                  className="inline-flex items-center h-5 px-1.5 rounded-md border border-positive/30 bg-positive/10 text-[10.5px] font-medium text-positive whitespace-nowrap"
                  title={`SHA-256: ${item.bundleSha256 || item.sha256}`}
                >
                  SHA-256 已校验
                </span>
              )}
            </div>
          </div>
          <div className={'text-[11.5px] leading-relaxed ' + (isDowngrade ? 'text-warning' : 'text-soft')}>
            {safetyHint}
          </div>
        </div>

        {(permDiff?.expanded || expandedToFull) && (
          <div className="my-2.5 rounded-panel border border-critical/40 bg-critical/10 p-3 space-y-1.5 text-xs">
            <div className="font-semibold text-critical">
              {expandedToFull ? '注意：新版本权限扩大，将以完整本机权限运行' : '注意：新版本申请了更多权限'}
            </div>
            <ul className="pl-4 list-disc space-y-1 text-ink/90">
              {expandedToFull && (
                <li>
                  当前：受限权限 → 更新后：完整本机权限
                  {fullLocalReasons.includes('undeclared')
                    ? '（未声明权限）'
                    : fullLocalReasons.includes('host') && fullLocalReasons.includes('cli')
                      ? '（本机文件读写与外部 CLI）'
                      : fullLocalReasons.includes('host')
                        ? '（本机文件读写）'
                        : fullLocalReasons.includes('cli')
                          ? '（外部 CLI）'
                          : ''}
                </li>
              )}
              {Array.isArray(permDiff?.addedNetwork) && permDiff.addedNetwork.length > 0 && (
                <li>
                  新增外网域名：
                  <span className="font-mono">{permDiff.addedNetwork.join(', ')}</span>
                </li>
              )}
              {Array.isArray(permDiff?.addedCli) && permDiff.addedCli.length > 0 && (
                <li>
                  新增外部 CLI：
                  <span className="font-mono">{permDiff.addedCli.join(', ')}</span>
                </li>
              )}
              {permDiff?.browserExpanded && <li>浏览器权限扩大：新增浏览器控制权限</li>}
              {permDiff?.filesystemExpanded && (
                <li>
                  文件范围扩大：{filesystemPermissionLabel(permDiff.filesystemExpanded.from, 'install')} →{' '}
                  {filesystemPermissionLabel(permDiff.filesystemExpanded.to, 'install')}
                </li>
              )}
            </ul>
          </div>
        )}

        <div className="my-2.5 rounded-panel border border-edge bg-base/55 p-3.5">
          <div className="text-xs font-semibold text-ink mb-2">本次更新内容（Changelog）</div>
          {changelogContent ? (
            <div className="max-h-[42vh] overflow-y-auto pr-1">
              <MarkdownView
                content={changelogContent}
                onOpenUrl={onOpenUrl}
                onCopy={(text, label) => copyText(text, label || '代码已复制')}
              />
            </div>
          ) : compareCommits.length > 0 ? (
            <div className="max-h-[38vh] overflow-y-auto rounded-control border border-edge bg-raised/50 divide-y divide-edge/70">
              {compareCommits.map((c) => (
                <div key={c.sha} className="px-3 py-2 text-xs flex items-start gap-2.5">
                  <span className="font-mono text-[11px] text-accent-bright shrink-0 mt-0.5">
                    {c.sha.slice(0, 7)}
                  </span>
                  <span className="fill text-ink leading-relaxed break-words">
                    {c.message || '(无提交说明)'}
                  </span>
                  {c.author && (
                    <span className="text-[11px] text-muted shrink-0 whitespace-nowrap">
                      {c.author}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted m-0">
              该版本未提供更新日志，可点击左下角查看源码对比。
            </p>
          )}
        </div>

        {(item.readme || (Array.isArray(item.notices) && item.notices.length > 0)) && (
          <div className="my-2.5">
            <button
              type="button"
              className="inline-flex items-center gap-1.5 text-xs text-soft hover:text-ink transition-colors"
              onClick={() => setShowFullDocs((v) => !v)}
            >
              <span>{showFullDocs ? '收起完整插件说明 ▲' : '查看完整插件说明 ▼'}</span>
            </button>
            {showFullDocs && (
              <div className="mt-2 space-y-2.5">
                {Array.isArray(item.notices) && item.notices.length > 0 && (
                  <Notice>{item.notices.join('；')}</Notice>
                )}
                {item.readme && (
                  <div className="max-h-[36vh] overflow-y-auto rounded-panel border border-edge bg-base/55 p-4">
                    <MarkdownView
                      content={item.readme}
                      onOpenUrl={onOpenUrl}
                      onCopy={(text, label) => copyText(text, label || '代码已复制')}
                    />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <div className="dialog-footer">
          {inspectSourceUrl && onOpenUrl && (
            <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
              查看源码 ↗
            </Button>
          )}
          <span className="fill" />
          <Button variant="ghost" onClick={close}>
            取消
          </Button>
          <Button
            variant="primary"
            disabled={loading || installBlocked}
            onClick={() => mutate('install', { ticket: info.ticket })}
          >
            {isDowngrade ? '立即回滚' : '立即更新'}
          </Button>
        </div>
      </>
    );
  }

  // 状态 C：首次安装
  return (
    <>
      {pluginHeader(false)}
      {transferredNotice}
      {hostCompatCard}
      {securityReportCard}
      {fullLocalPermissionWarning}
      {unverifiedGitWarning}
      {item.codePlugin && (
        <Notice>
          {item.tier === 'official' || /^@prismgate\/plugin-/.test(String(item.packageName || '')) ? (
            <strong className="text-ink">官方独立进程插件，来源已校验。</strong>
          ) : (
            <strong className="text-warning">此社区插件含可执行代码，仅在信任来源时确认安装。</strong>
          )}
          <p className="mt-0.5">
            {runsWithFullLocalPermissions(item)
              ? '插件在独立进程中运行，仍可访问本机文件和网络'
              : '插件在受限独立进程中运行'}
            {' · 安装文件（'}{(item.fileList || []).length} 个）：
            <span className="font-mono text-[11px]">{(item.fileList || []).join(', ')}</span>
          </p>
        </Notice>
      )}
      {hasPerms && (
        <div className="my-2.5 rounded-panel border border-edge bg-base/45 p-3 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-ink">声明权限清单</div>
            {fullPermissionSummary && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => copyText(fullPermissionSummary, '权限清单已复制')}
              >
                复制完整清单
              </Button>
            )}
          </div>
          <DeclaredPermissionList
            permissions={perms}
            title=""
            networkLabel="外网域名"
            cliLabel="外部 CLI"
            browserLabel="浏览器控制"
            filesystemLabel="文件范围"
            filesystemVariant="install"
            wrap
          />
        </div>
      )}
      {prereqs.length > 0 && (
        <div className="my-2 rounded-panel border border-edge bg-base/45 px-3 py-2 text-xs text-soft">
          <span className="text-ink font-medium mr-2">运行前置依赖：</span>
          {prereqs
            .map(
              (p) =>
                `${p.label || p.name} (${p.kind === 'cli' ? 'CLI' : '环境变量'}${p.optional ? '，可选' : ''})`,
            )
            .join(' · ')}
        </div>
      )}
      {Array.isArray(item.notices) && item.notices.length > 0 && <Notice>{item.notices.join('；')}</Notice>}
      <div className="kv-grid my-2.5">
        <div className="kv-item">
          <small>安装来源</small>
          <span className="text-xs text-ink truncate block" title={item.source}>
            {item.source}
          </span>
        </div>
        <div className="kv-item">
          <small>运行时</small>
          <span className="text-xs text-ink">
            {item.runtime?.type === 'openai-http'
              ? 'OpenAI HTTP 独立运行时'
              : item.codePlugin
                ? `独立进程代码插件 (${item.adapter})`
                : item.adapter}
          </span>
        </div>
        <div className="kv-item">
          <small>版本快照</small>
          <span
            className="text-xs font-mono text-ink truncate block"
            title={item.commit || item.integrity || '本地快照'}
          >
            {item.commit || item.integrity || '本地快照'}
          </span>
        </div>
        <div className="kv-item">
          <small>{item.bundleSha256 ? '整包 SHA-256' : '清单 SHA-256'}</small>
          <span
            className="text-xs font-mono text-ink truncate block"
            title={item.bundleSha256 || item.sha256}
          >
            {item.bundleSha256 || item.sha256}
          </span>
        </div>
      </div>
      {item.runtime?.baseUrl && (
        <small className="block mb-2 font-mono">上游地址：{item.runtime.baseUrl}</small>
      )}
      {item.readme && (
        <div className="my-2.5 max-h-[46vh] min-h-[180px] overflow-y-auto rounded-panel border border-edge bg-base/55 p-4">
          <MarkdownView
            content={item.readme}
            onOpenUrl={onOpenUrl}
            onCopy={(text, label) => copyText(text, label || '代码已复制')}
          />
        </div>
      )}
      <div className="dialog-footer">
        {inspectSourceUrl && onOpenUrl && (
          <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
            查看源码 ↗
          </Button>
        )}
        <span className="fill" />
        <Button variant="ghost" onClick={close}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={loading || installBlocked}
          onClick={() => mutate('install', { ticket: info.ticket })}
        >
          立即安装
        </Button>
      </div>
    </>
  );
}
