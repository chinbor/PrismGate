import { createHash } from 'node:crypto';

export const capabilities = ['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'];

const RESERVED_SEG = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;
const HOST_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const CLI_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const VERSION_ARG_PATTERN = /^[A-Za-z0-9._:/-]{1,40}$/;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const INSTALL_MANAGERS = new Set(['pip', 'npm', 'uv']);
const REGISTRY_TYPES = new Set(['pypi', 'npm']);

export const UNSAFE_SVG_RE =
  /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/i;

export function isCodeManifest(m) {
  return (
    typeof m?.entry === 'string' &&
    /^[a-zA-Z0-9_-]+\.m?js$/.test(m.entry) &&
    m.adapter === m.id &&
    ['web', 'web+api-key'].includes(m.accountDriver)
  );
}

export function safeFile(name) {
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

export function validateSvgIcon(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) throw Error('icon.svg 不能为空且须小于 16 KiB');
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) throw Error('icon.svg 必须是有效的纯 SVG 矢量文件');
  if (UNSAFE_SVG_RE.test(trimmed)) throw Error('icon.svg 包含不允许的脚本、事件或外链属性');
  return true;
}

export function safeSvgDataUrl(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) return undefined;
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) return undefined;
  if (UNSAFE_SVG_RE.test(trimmed)) return undefined;
  return 'data:image/svg+xml;base64,' + Buffer.from(trimmed, 'utf8').toString('base64');
}

export function safeIconDataUrl(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('data:image/svg+xml;base64,') || raw.length > 24576) return undefined;
  try {
    return safeSvgDataUrl(Buffer.from(raw.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

export function validatePermissions(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('插件权限声明格式无效');
  const allowed = new Set(['network', 'cli', 'browser', 'filesystem']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw Error('插件权限声明包含未知字段');
  const out = {};
  if (raw.network !== undefined) {
    if (
      !Array.isArray(raw.network) ||
      raw.network.length > 16 ||
      !raw.network.every((h) => typeof h === 'string' && h.length <= 128 && HOST_PATTERN.test(h.trim()))
    )
      throw Error('插件网络域名权限声明无效');
    out.network = Array.from(new Set(raw.network.map((h) => h.trim().toLowerCase())));
  }
  if (raw.cli !== undefined) {
    if (
      !Array.isArray(raw.cli) ||
      raw.cli.length > 8 ||
      !raw.cli.every((c) => typeof c === 'string' && CLI_PATTERN.test(c.trim()))
    )
      throw Error('插件 CLI 权限声明无效');
    out.cli = Array.from(new Set(raw.cli.map((c) => c.trim())));
  }
  if (raw.browser !== undefined) {
    if (typeof raw.browser !== 'boolean') throw Error('插件浏览器权限声明无效');
    out.browser = raw.browser;
  }
  if (raw.filesystem !== undefined) {
    if (raw.filesystem !== 'none' && raw.filesystem !== 'plugin-data' && raw.filesystem !== 'host')
      throw Error('插件文件系统权限声明无效');
    out.filesystem = raw.filesystem;
  }
  return Object.keys(out).length ? out : undefined;
}

function isSafePackageName(raw) {
  return typeof raw === 'string' && !raw.includes('..') && PACKAGE_NAME_PATTERN.test(raw);
}

export function validatePrerequisites(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) throw Error('插件环境依赖声明格式无效');
  const allowed = new Set([
    'kind',
    'name',
    'label',
    'hint',
    'command',
    'optional',
    'versionArgs',
    'install',
    'registry',
    'postInstallHint',
  ]);
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('插件环境依赖条目无效');
    if (Object.keys(item).some((k) => !allowed.has(k))) throw Error('插件环境依赖包含未知字段');
    const kind = item.kind;
    if (kind !== 'cli' && kind !== 'env') throw Error('插件环境依赖类型仅支持 cli 或 env');
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (kind === 'cli' ? !CLI_PATTERN.test(name) : !ENV_PATTERN.test(name))
      throw Error('插件环境依赖名称无效: ' + name);
    const entry = { kind, name };
    for (const key of ['label', 'hint', 'command']) {
      if (item[key] !== undefined) {
        if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 200)
          throw Error('插件环境依赖说明字段无效');
        entry[key] = item[key].trim();
      }
    }
    if (item.optional !== undefined) {
      if (typeof item.optional !== 'boolean') throw Error('插件环境依赖 optional 字段无效');
      entry.optional = item.optional;
    }
    if (kind !== 'cli') {
      for (const cliOnly of ['versionArgs', 'install', 'registry', 'postInstallHint']) {
        if (item[cliOnly] !== undefined) throw Error(`插件环境依赖 ${cliOnly} 仅支持 cli 类型`);
      }
      out.push(entry);
      continue;
    }
    if (item.versionArgs !== undefined) {
      if (
        !Array.isArray(item.versionArgs) ||
        item.versionArgs.length > 4 ||
        !item.versionArgs.every((arg) => typeof arg === 'string' && VERSION_ARG_PATTERN.test(arg))
      ) {
        throw Error('插件环境依赖 versionArgs 参数无效');
      }
      entry.versionArgs = [...item.versionArgs];
    }
    if (item.install !== undefined) {
      if (!item.install || typeof item.install !== 'object' || Array.isArray(item.install)) {
        throw Error('插件环境依赖 install 声明格式无效');
      }
      const installKeys = Object.keys(item.install);
      if (installKeys.some((k) => k !== 'manager' && k !== 'package')) {
        throw Error('插件环境依赖 install 包含未知字段');
      }
      const { manager, package: pkg } = item.install;
      if (typeof manager !== 'string' || !INSTALL_MANAGERS.has(manager)) {
        throw Error('插件环境依赖 install.manager 仅支持 pip、npm 或 uv');
      }
      if (!isSafePackageName(pkg)) {
        throw Error('插件环境依赖 install.package 包名不安全或格式无效');
      }
      entry.install = { manager, package: pkg };
    }
    if (item.registry !== undefined) {
      if (!item.registry || typeof item.registry !== 'object' || Array.isArray(item.registry)) {
        throw Error('插件环境依赖 registry 声明格式无效');
      }
      const regKeys = Object.keys(item.registry);
      if (regKeys.some((k) => k !== 'type' && k !== 'package')) {
        throw Error('插件环境依赖 registry 包含未知字段');
      }
      const { type, package: pkg } = item.registry;
      if (typeof type !== 'string' || !REGISTRY_TYPES.has(type)) {
        throw Error('插件环境依赖 registry.type 仅支持 pypi 或 npm');
      }
      if (!isSafePackageName(pkg)) {
        throw Error('插件环境依赖 registry.package 包名不安全或格式无效');
      }
      entry.registry = { type, package: pkg };
    }
    if (item.postInstallHint !== undefined) {
      if (
        typeof item.postInstallHint !== 'string' ||
        !item.postInstallHint.trim() ||
        item.postInstallHint.length > 240
      ) {
        throw Error('插件环境依赖 postInstallHint 字段无效');
      }
      entry.postInstallHint = item.postInstallHint.trim();
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}

export function codeFiles(pkg, m) {
  if (
    !isCodeManifest(m) ||
    m.runtime !== undefined ||
    !Array.isArray(pkg.files) ||
    !pkg.files.length ||
    pkg.files.length > 40 ||
    !pkg.files.every(safeFile) ||
    !['README.md', 'prism-plugin.json', m.entry].every((f) => pkg.files.includes(f)) ||
    typeof m.id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(m.id) ||
    /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(m.id) ||
    (m.service !== undefined && (typeof m.service !== 'string' || !/^[a-z][a-z0-9-]{0,70}$/.test(m.service))) ||
    !['./prism-plugin.json', 'prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
    m.protocolVersion !== 1 ||
    !Array.isArray(m.capabilities) ||
    !m.capabilities.length ||
    !m.capabilities.every((c) => capabilities.includes(c)) ||
    new Set(m.capabilities).size !== m.capabilities.length
  )
    throw Error('代码插件声明或文件列表无效');
  validatePermissions(m.permissions);
  validatePrerequisites(m.prerequisites);
  const names = [...pkg.files];
  if (!names.includes('package.json')) names.push('package.json');
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw Error('代码插件文件名重复');
  return names.sort();
}

export function bundleDigest(names, files) {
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
