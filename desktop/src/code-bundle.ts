import { createHash } from 'node:crypto';

export const capabilities = ['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'];
export function isCodeManifest(m: any) {
  return typeof m.entry === 'string' && /^[a-zA-Z0-9_-]+\.m?js$/.test(m.entry) &&
    m.adapter === m.id && ['web', 'web+api-key'].includes(m.accountDriver);
}

export function safeFile(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z0-9_.-]+\.(?:mjs|json|md|svg)$/i.test(name) &&
    !name.includes('..') && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(name);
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

export function codeFiles(pkg: any, m: any): string[] {
  if (!isCodeManifest(m) || m.runtime !== undefined || !Array.isArray(pkg.files) ||
      !pkg.files.length || pkg.files.length > 20 || !pkg.files.every(safeFile) ||
      !['README.md', 'prism-plugin.json', m.entry].every(f => pkg.files.includes(f)) ||
      typeof m.id !== 'string' || !/^[a-z][a-z0-9-]{1,62}$/.test(m.id) ||
      /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(m.id) ||
      (m.service !== undefined && (typeof m.service !== 'string' || !/^[a-z][a-z0-9-]{0,70}$/.test(m.service))) ||
      !['./prism-plugin.json', 'prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
      m.protocolVersion !== 1 || !Array.isArray(m.capabilities) || !m.capabilities.length ||
      !m.capabilities.every((c: string) => capabilities.includes(c)) ||
      new Set(m.capabilities).size !== m.capabilities.length)
    throw Error('代码插件声明或文件列表无效');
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
      name === 'README.md' && input.readme !== undefined ? input.readme : await load(name);
    if (typeof data !== 'string') throw Error('缺少代码插件文件 ' + name);
    bundleFiles[name] = data;
  }));
  return { bundleFiles, bundleSha256: bundleDigest(fileList, bundleFiles), readme: bundleFiles['README.md'] };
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
