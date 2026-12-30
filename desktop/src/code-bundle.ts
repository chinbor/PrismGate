import { createHash } from 'node:crypto';

export const capabilities = ['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'];
export function isCodeManifest(m: any) {
  return typeof m.entry === 'string' && /^[a-zA-Z0-9_-]+\.m?js$/.test(m.entry) &&
    m.adapter === m.id && ['web', 'web+api-key'].includes(m.accountDriver);
}

const RESERVED_SEG = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;

export function safeFile(name: unknown): name is string {
  if (typeof name !== 'string' || !name || name.length > 160) return false;
  if (name.includes('\\') || name.includes('..') || name.startsWith('/') || name.endsWith('/')) return false;
  const parts = name.split('/');
  if (parts.length > 3) return false;
  const file = parts[parts.length - 1];
  if (!/^[a-z0-9][a-z0-9_.-]*\.(?:mjs|json|md|svg)$/i.test(file) || RESERVED_SEG.test(file)) return false;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(seg) || seg.toLowerCase() === 'node_modules' || RESERVED_SEG.test(seg)) {
      return false;
    }
  }
  return true;
}

const UNSAFE_SVG_RE = /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/i;

export function safeSvgDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) return undefined;
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) return undefined;
  if (UNSAFE_SVG_RE.test(trimmed)) return undefined;
  return 'data:image/svg+xml;base64,' + Buffer.from(trimmed, 'utf8').toString('base64');
}

export function safeIconDataUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.startsWith('data:image/svg+xml;base64,') || raw.length > 24576) return undefined;
  try {
    return safeSvgDataUrl(Buffer.from(raw.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

export type PluginPermissions = {
  network?: string[];
  cli?: string[];
  browser?: boolean;
  filesystem?: 'none' | 'plugin-data' | 'host';
};

const HOST_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const CLI_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

export function validatePermissions(raw: unknown): PluginPermissions | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('插件权限声明格式无效');
  const obj = raw as Record<string, unknown>;
  const allowed = new Set(['network', 'cli', 'browser', 'filesystem']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) throw Error('插件权限声明包含未知字段');
  const out: PluginPermissions = {};
  if (obj.network !== undefined) {
    if (
      !Array.isArray(obj.network) ||
      obj.network.length > 16 ||
      !obj.network.every((h) => typeof h === 'string' && h.length <= 128 && HOST_PATTERN.test(h.trim()))
    )
      throw Error('插件网络域名权限声明无效');
    out.network = Array.from(new Set(obj.network.map((h) => (h as string).trim().toLowerCase())));
  }
  if (obj.cli !== undefined) {
    if (
      !Array.isArray(obj.cli) ||
      obj.cli.length > 8 ||
      !obj.cli.every((c) => typeof c === 'string' && CLI_PATTERN.test(c.trim()))
    )
      throw Error('插件 CLI 权限声明无效');
    out.cli = Array.from(new Set(obj.cli.map((c) => (c as string).trim())));
  }
  if (obj.browser !== undefined) {
    if (typeof obj.browser !== 'boolean') throw Error('插件浏览器权限声明无效');
    out.browser = obj.browser;
  }
  if (obj.filesystem !== undefined) {
    if (obj.filesystem !== 'none' && obj.filesystem !== 'plugin-data' && obj.filesystem !== 'host')
      throw Error('插件文件系统权限声明无效');
    out.filesystem = obj.filesystem;
  }
  return Object.keys(out).length ? out : undefined;
}

export type PluginPrerequisite = {
  kind: 'cli' | 'env';
  name: string;
  label?: string;
  hint?: string;
  command?: string;
  optional?: boolean;
};

export function validatePrerequisites(raw: unknown): PluginPrerequisite[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) throw Error('插件环境依赖声明格式无效');
  const allowed = new Set(['kind', 'name', 'label', 'hint', 'command', 'optional']);
  const out: PluginPrerequisite[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('插件环境依赖条目无效');
    const obj = item as Record<string, unknown>;
    if (Object.keys(obj).some((k) => !allowed.has(k))) throw Error('插件环境依赖包含未知字段');
    const kind = obj.kind;
    if (kind !== 'cli' && kind !== 'env') throw Error('插件环境依赖类型仅支持 cli 或 env');
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (kind === 'cli' ? !CLI_PATTERN.test(name) : !ENV_PATTERN.test(name))
      throw Error('插件环境依赖名称无效: ' + name);
    const entry: PluginPrerequisite = { kind, name };
    for (const key of ['label', 'hint', 'command'] as const) {
      if (obj[key] !== undefined) {
        if (typeof obj[key] !== 'string' || !obj[key].trim() || obj[key].length > 200)
          throw Error('插件环境依赖说明字段无效');
        entry[key] = obj[key].trim();
      }
    }
    if (obj.optional !== undefined) {
      if (typeof obj.optional !== 'boolean') throw Error('插件环境依赖 optional 字段无效');
      entry.optional = obj.optional;
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}

export function codeFiles(pkg: any, m: any): string[] {
  if (!isCodeManifest(m) || m.runtime !== undefined || !Array.isArray(pkg.files) ||
      !pkg.files.length || pkg.files.length > 40 || !pkg.files.every(safeFile) ||
      !['README.md', 'prism-plugin.json', m.entry].every(f => pkg.files.includes(f)) ||
      typeof m.id !== 'string' || !/^[a-z][a-z0-9-]{1,62}$/.test(m.id) ||
      /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(m.id) ||
      (m.service !== undefined && (typeof m.service !== 'string' || !/^[a-z][a-z0-9-]{0,70}$/.test(m.service))) ||
      !['./prism-plugin.json', 'prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
      m.protocolVersion !== 1 || !Array.isArray(m.capabilities) || !m.capabilities.length ||
      !m.capabilities.every((c: string) => capabilities.includes(c)) ||
      new Set(m.capabilities).size !== m.capabilities.length)
    throw Error('代码插件声明或文件列表无效');
  validatePermissions(m.permissions);
  validatePrerequisites(m.prerequisites);
  const names: string[] = [...pkg.files];
  if (!names.includes('package.json')) names.push('package.json');
  if (new Set(names.map(n => n.toLowerCase())).size !== names.length) throw Error('代码插件文件名重复');
  return names.sort();
}

export async function readBundle(pkg: any, m: any, input: any, load: (name: string) => Promise<string | undefined>) {
  const fileList = codeFiles(pkg, m);
  const bundleFiles: Record<string, string> = {};
  await Promise.all(fileList.map(async name => {
    const data = name === 'package.json' ? input.package : name === 'prism-plugin.json' ? input.manifest :
      name === 'README.md' && input.readme !== undefined ? input.readme :
      name === 'icon.svg' && input.icon !== undefined ? input.icon : await load(name);
    if (typeof data !== 'string') throw Error('缺少代码插件文件 ' + name);
    bundleFiles[name] = data;
  }));
  const icon = safeSvgDataUrl(bundleFiles['icon.svg'] ?? input.icon);
  return {
    bundleFiles,
    bundleSha256: bundleDigest(fileList, bundleFiles),
    readme: bundleFiles['README.md'],
    ...(icon ? { icon } : {}),
  };
}

export function bundleDigest(names: string[], files: Record<string, string>) {
  const hash = createHash('sha256');
  let total = 0;
  for (const name of [...names].sort()) {
    const data = files[name];
    if (!safeFile(name) || typeof data !== 'string' || /[\0\uFFFD]/.test(data) || Buffer.from(data).toString() !== data)
      throw Error('代码插件文件缺失或编码无效');
    const size = Buffer.byteLength(data);
    if (size > 262144 || (total += size) > 2097152) throw Error('代码插件文件过大');
    hash.update(name).update('\0').update(data).update('\0');
  }
  return hash.digest('hex');
}
