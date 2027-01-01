import type { ReactNode } from 'react';
import { Tag } from '../components.js';

export function normalizePermissionValues(values: unknown): string[] {
  if (!Array.isArray(values) || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const text = String(value).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function hasDeclaredPermissions(perms: unknown): boolean {
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return false;
  const record = perms as Record<string, unknown>;
  return Boolean(
    (Array.isArray(record.network) && record.network.length > 0) ||
      (Array.isArray(record.cli) && record.cli.length > 0) ||
      typeof record.browser === 'boolean' ||
      (typeof record.filesystem === 'string' && record.filesystem.trim().length > 0),
  );
}

type PluginLike = {
  pluginKind?: unknown;
  adapter?: unknown;
  runtime?: { type?: unknown };
  codePlugin?: unknown;
  entry?: unknown;
  permissions?: unknown;
} | null | undefined;

export type FullLocalPermissionReason = 'undeclared' | 'host' | 'cli';

function pluginFields(pack?: PluginLike, ext?: { current?: PluginLike } | null) {
  const current = ext?.current;
  return {
    pluginKind: pack?.pluginKind ?? current?.pluginKind,
    adapter: pack?.adapter ?? current?.adapter,
    runtimeType: pack?.runtime?.type ?? current?.runtime?.type,
    codePlugin: pack?.codePlugin ?? current?.codePlugin,
    entry: pack?.entry ?? current?.entry,
    permissions: pack?.permissions ?? current?.permissions,
  };
}

/** 与 plugin-host 一致：主题、HTTP、面板、中间件、node-stdio 不走「完整本机权限」分支。 */
export function usesRestrictedPluginRuntime(pack?: PluginLike, ext?: { current?: PluginLike } | null): boolean {
  const fields = pluginFields(pack, ext);
  if (fields.adapter === 'node-stdio') return true;
  if (fields.adapter === 'openai-http' || fields.runtimeType === 'openai-http') return true;
  return fields.pluginKind === 'theme' || fields.pluginKind === 'panel' || fields.pluginKind === 'middleware';
}

function isExternalCodeProvider(pack?: PluginLike, ext?: { current?: PluginLike } | null): boolean {
  if (usesRestrictedPluginRuntime(pack, ext)) return false;
  const fields = pluginFields(pack, ext);
  return Boolean(fields.codePlugin || fields.entry);
}

function permissionRecord(perms: unknown): Record<string, unknown> | null {
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return null;
  return perms as Record<string, unknown>;
}

/**
 * 对照 plugin-host.ts：外部代码提供方在未声明 permissions、
 * filesystem 为 host、或声明了 CLI 时，不会启用 --permission。
 */
export function fullLocalPermissionReasons(
  pack?: PluginLike,
  ext?: { current?: PluginLike } | null,
): FullLocalPermissionReason[] {
  if (!isExternalCodeProvider(pack, ext)) return [];
  const perms = permissionRecord(pluginFields(pack, ext).permissions);
  if (!perms) return ['undeclared'];
  const reasons: FullLocalPermissionReason[] = [];
  if (perms.filesystem === 'host') reasons.push('host');
  if (normalizePermissionValues(perms.cli).length > 0) reasons.push('cli');
  return reasons;
}

export function runsWithFullLocalPermissions(pack?: PluginLike, ext?: { current?: PluginLike } | null): boolean {
  return fullLocalPermissionReasons(pack, ext).length > 0;
}

export function isUndeclaredCodePlugin(pack: any, ext?: any): boolean {
  return fullLocalPermissionReasons(pack, ext).includes('undeclared');
}

export function upgradeLosesSandbox(before?: PluginLike, after?: PluginLike): boolean {
  return Boolean(before) && runsWithFullLocalPermissions(after) && !runsWithFullLocalPermissions(before);
}

export function fullLocalPermissionTitle(reasons: FullLocalPermissionReason[]): string {
  if (reasons.includes('undeclared')) return '未声明权限，将以完整本机权限运行';
  if (reasons.includes('host') && reasons.includes('cli')) {
    return '已声明本机文件与外部 CLI，将以完整本机权限运行';
  }
  if (reasons.includes('host')) return '可访问本机文件，将以完整本机权限运行';
  if (reasons.includes('cli')) return '已声明外部 CLI，将以完整本机权限运行';
  return '';
}

export function fullLocalPermissionDetail(reasons: FullLocalPermissionReason[]): string {
  if (reasons.includes('undeclared')) {
    return '该代码插件未提供 permissions 声明，无法启用受限权限。请务必先核对来源与源码后再决定是否安装。';
  }
  if (reasons.includes('host') && reasons.includes('cli')) {
    return '声明了本机文件读写和外部 CLI 后，不会启用权限限制，插件可以当前用户权限访问本机文件并调用命令。';
  }
  if (reasons.includes('host')) {
    return '声明 filesystem: host 后不会启用权限限制，插件可读写当前用户能访问的文件。';
  }
  if (reasons.includes('cli')) {
    return '声明 CLI 后不会启用权限限制，插件可调用本机命令并以当前用户权限运行。';
  }
  return '';
}

export function FullLocalPermissionNotice({
  pack,
  ext,
  className = 'my-2.5 rounded-panel border border-warning/50 bg-warning/10 p-3 space-y-1 text-xs',
}: {
  pack?: PluginLike;
  ext?: { current?: PluginLike } | null;
  className?: string;
}) {
  const reasons = fullLocalPermissionReasons(pack, ext);
  if (!reasons.length) return null;
  const title = fullLocalPermissionTitle(reasons);
  const detail = fullLocalPermissionDetail(reasons);
  return (
    <div className={className}>
      <div className="font-semibold text-warning">{title}</div>
      {detail && <p className="m-0 text-ink/90 leading-relaxed">{detail}</p>}
    </div>
  );
}

export function filesystemPermissionLabel(
  scope?: string,
  variant: 'short' | 'install' = 'short',
): string {
  if (scope === 'none') return variant === 'install' ? '无需本地文件' : '无';
  if (scope === 'plugin-data') return variant === 'install' ? '仅插件数据目录' : '插件数据目录';
  if (scope === 'host') return variant === 'install' ? '本机文件读写' : '本机文件';
  return typeof scope === 'string' ? scope : '';
}

export function DeclaredPermissionList({
  permissions,
  title = '声明权限',
  networkLabel = '外网',
  cliLabel = 'CLI',
  browserLabel = '浏览器',
  filesystemLabel = '文件',
  filesystemVariant = 'short',
  wrap = false,
}: {
  permissions?: {
    network?: unknown;
    cli?: unknown;
    browser?: unknown;
    filesystem?: unknown;
  } | null;
  title?: string;
  networkLabel?: string;
  cliLabel?: string;
  browserLabel?: string;
  filesystemLabel?: string;
  filesystemVariant?: 'short' | 'install';
  wrap?: boolean;
}) {
  const network = normalizePermissionValues(permissions?.network);
  const cli = normalizePermissionValues(permissions?.cli);
  const browser = typeof permissions?.browser === 'boolean' ? permissions.browser : null;
  const filesystem =
    typeof permissions?.filesystem === 'string' ? filesystemPermissionLabel(permissions.filesystem, filesystemVariant) : '';
  if (!network.length && !cli.length && browser === null && !filesystem) return null;

  const row = (label: string, body: ReactNode) => (
    <div className="grid grid-cols-[72px_minmax(0,1fr)] items-start gap-x-3 px-3 py-2">
      <div className="pt-0.5 text-[11px] leading-5 text-muted">{label}</div>
      <div className="min-w-0">{body}</div>
    </div>
  );

  return (
    <div className="min-w-0 space-y-2">
      {title ? <div className="text-[11px] font-medium text-soft">{title}</div> : null}
      <div className="overflow-hidden rounded-control border border-edge/80 bg-base/45 divide-y divide-edge/70">
        {network.length > 0 &&
          row(
            networkLabel,
            <div className="flex flex-wrap gap-1.5 min-w-0">
              <PermissionValueTags values={network} wrap={wrap} />
            </div>,
          )}
        {cli.length > 0 &&
          row(
            cliLabel,
            <div className="flex flex-wrap gap-1.5 min-w-0">
              <PermissionValueTags values={cli} wrap={wrap} />
            </div>,
          )}
        {browser !== null &&
          row(browserLabel, <span className="text-[12px] leading-5 text-ink">{browser ? '需要' : '不需要'}</span>)}
        {filesystem ? row(filesystemLabel, <span className="text-[12px] leading-5 text-ink">{filesystem}</span>) : null}
      </div>
      {network.length > 0 && (
        <p className="text-[11px] leading-5 text-muted">域名限制适用于网页桥的请求入口，无法限制插件进程的全部网络访问。</p>
      )}
    </div>
  );
}

export function PermissionValueTags({
  values,
  className = 'h-6 leading-none',
  wrap = false,
}: {
  values?: unknown;
  className?: string;
  wrap?: boolean;
}) {
  const items = normalizePermissionValues(values);
  if (!items.length) return null;
  return (
    <>
      {items.map((text, index) => (
        <span key={`${text}-${index}`} title={text} className="inline-flex max-w-full min-w-0">
          <Tag
            className={
              wrap
                ? `${className} max-w-full min-w-0 shrink whitespace-normal h-auto min-h-[24px] py-1 leading-snug`
                : `${className} max-w-full min-w-0 shrink overflow-hidden`
            }
          >
            <span className={wrap ? 'block min-w-0 max-w-full break-all' : 'block min-w-0 max-w-full truncate'}>
              {text}
            </span>
          </Tag>
        </span>
      ))}
    </>
  );
}
