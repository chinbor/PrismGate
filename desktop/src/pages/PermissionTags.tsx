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

export function isUndeclaredCodePlugin(pack: any, ext?: any): boolean {
  const isCode = Boolean(
    pack?.codePlugin || ext?.current?.codePlugin || pack?.entry || ext?.current?.entry,
  );
  if (!isCode) return false;
  const perms = pack?.permissions ?? ext?.current?.permissions;
  return !hasDeclaredPermissions(perms);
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
