import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, readFileSync, watch } from 'node:fs';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const CAPABILITIES = ['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'];
const RESERVED_SEG = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;
const HOST_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const CLI_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const UNSAFE_SVG_RE =
  /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/i;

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

export function isCodeManifest(m) {
  return (
    typeof m?.entry === 'string' &&
    /^[a-zA-Z0-9_-]+\.m?js$/.test(m.entry) &&
    m.adapter === m.id &&
    ['web', 'web+api-key'].includes(m.accountDriver)
  );
}

export function validatePermissions(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('插件权限声明格式无效');
  const allowed = new Set(['network', 'cli', 'browser', 'filesystem']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw Error('插件权限声明包含未知字段');
  if (
    raw.network !== undefined &&
    (!Array.isArray(raw.network) ||
      raw.network.length > 16 ||
      !raw.network.every((h) => typeof h === 'string' && h.length <= 128 && HOST_PATTERN.test(h.trim())))
  )
    throw Error('插件网络域名权限声明无效');
  if (
    raw.cli !== undefined &&
    (!Array.isArray(raw.cli) ||
      raw.cli.length > 8 ||
      !raw.cli.every((c) => typeof c === 'string' && CLI_PATTERN.test(c.trim())))
  )
    throw Error('插件 CLI 权限声明无效');
  if (raw.browser !== undefined && typeof raw.browser !== 'boolean') throw Error('插件浏览器权限声明无效');
  if (raw.filesystem !== undefined && !['none', 'plugin-data', 'host'].includes(raw.filesystem))
    throw Error('插件文件系统权限声明无效');
  return raw;
}

export function validatePrerequisites(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) throw Error('插件环境依赖声明格式无效');
  const allowed = new Set(['kind', 'name', 'label', 'hint', 'command', 'optional']);
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('插件环境依赖条目无效');
    if (Object.keys(item).some((k) => !allowed.has(k))) throw Error('插件环境依赖包含未知字段');
    if (item.kind !== 'cli' && item.kind !== 'env') throw Error('插件环境依赖类型仅支持 cli 或 env');
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (item.kind === 'cli' ? !CLI_PATTERN.test(name) : !ENV_PATTERN.test(name))
      throw Error('插件环境依赖名称无效: ' + name);
    for (const key of ['label', 'hint', 'command']) {
      if (item[key] !== undefined && (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 200))
        throw Error('插件环境依赖说明字段无效');
    }
    if (item.optional !== undefined && typeof item.optional !== 'boolean')
      throw Error('插件环境依赖 optional 字段无效');
  }
  return raw;
}

export function validateSvgIcon(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) throw Error('icon.svg 不能为空且须小于 16 KiB');
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) throw Error('icon.svg 必须是有效的纯 SVG 矢量文件');
  if (UNSAFE_SVG_RE.test(trimmed)) throw Error('icon.svg 包含不允许的脚本、事件或外链属性');
  return true;
}

function validateCommonDocs(manifest) {
  const text = (s, max = 400) => typeof s === 'string' && s.trim().length > 0 && s.length <= max;
  if (manifest.summary !== undefined && !text(manifest.summary, 400)) throw Error('插件简介格式无效');
  if (manifest.riskNote !== undefined && !text(manifest.riskNote, 48)) throw Error('插件风险提示格式无效');
  if (
    manifest.notices !== undefined &&
    (!Array.isArray(manifest.notices) || manifest.notices.length > 20 || !manifest.notices.every((n) => text(n, 400)))
  )
    throw Error('插件注意事项格式无效');
  if (manifest.usage !== undefined) {
    const u = manifest.usage;
    if (
      !text(u?.summary) ||
      !Array.isArray(u.steps) ||
      !u.steps.length ||
      u.steps.length > 8 ||
      !u.steps.every((s) => text(s)) ||
      (u.note !== undefined && !text(u.note))
    )
      throw Error('插件使用说明格式无效');
  }
  validatePermissions(manifest.permissions);
  validatePrerequisites(manifest.prerequisites);
}

export function inspect(dir, { marketStrict = false } = {}) {
  const root = realpathSync(dir);
  function localFile(name) {
    const file = resolve(root, name);
    const stat = lstatSync(file);
    const real = realpathSync(file);
    if (!stat.isFile() || !real.startsWith(root.endsWith(sep) ? root : root + sep) || stat.size > 262144) throw Error("插件文件无效或越界 " + name);
    return real;
  }
  function readJson(name) {
    const bytes = readFileSync(localFile(name));
    if (bytes.length > 262144) throw Error(name + ' 超过 256 KiB');
    const raw = bytes.toString('utf8');
    if (raw.charCodeAt(0) === 0xfeff) throw Error(name + ' 包含 UTF-8 BOM，请改用无 BOM UTF-8 编码保存');
    return JSON.parse(raw);
  }
  const pkg = readJson('package.json');
  const manifest = readJson('prism-plugin.json');
  if (existsSync(resolve(dir, 'icon.svg'))) {
    validateSvgIcon(readFileSync(localFile('icon.svg'), 'utf8'));
  }
  if (marketStrict) {
    const readmePath = resolve(dir, 'README.md');
    if (!existsSync(readmePath) || !readFileSync(localFile('README.md'), 'utf8').trim()) {
      throw Error('入驻市场必须提供非空的 README.md');
    }
    if (pkg.name?.startsWith('@prismgate/')) {
      throw Error('社区插件包名不得使用 @prismgate/ 官方作用域');
    }
  }
  if (isCodeManifest(manifest)) {
    validateCodePlugin(pkg, manifest);
    const names = Array.from(new Set([...pkg.files, 'package.json'])).sort();
    const hash = createHash('sha256');
    let total = 0;
    for (const file of names) {
      const full = resolve(dir, file);
      if (!existsSync(full) || !lstatSync(full).isFile()) throw Error('缺少代码插件文件 ' + file);
      const data = readFileSync(localFile(file), 'utf8');
      if (/[\0\uFFFD]/.test(data)) throw Error('代码插件文件编码无效 ' + file);
      const size = Buffer.byteLength(data);
      if (size > 262144 || (total += size) > 2097152) throw Error('代码插件文件超过大小限制 ' + file);
      hash.update(file).update('\0').update(data).update('\0');
    }
    return { ...manifest, codePlugin: true, bundleSha256: hash.digest('hex'), fileList: names };
  }
  const checked = validate(pkg, manifest);
  if (marketStrict && new URL(checked.runtime.baseUrl).protocol !== 'https:') {
    throw Error('入驻市场的 openai-http 插件必须使用 HTTPS 服务地址');
  }
  return checked;
}

export function validateCodePlugin(pkg, manifest) {
  const { id, name, version, protocolVersion, capabilities, entry } = manifest;
  const allowed = [
    'id',
    'name',
    'family',
    'version',
    'protocolVersion',
    'adapter',
    'entry',
    'capabilities',
    'service',
    'accountDriver',
    'summary',
    'notices',
    'riskNote',
    'usage',
    'permissions',
    'prerequisites',
  ];
  if (
    !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name || '') ||
    !['prism-plugin.json', './prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
    pkg.version !== version ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    protocolVersion !== 1
  )
    throw Error('包名、版本或清单路径无效');
  if (
    !isCodeManifest(manifest) ||
    manifest.runtime !== undefined ||
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
    /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(id) ||
    !name ||
    typeof name !== 'string' ||
    name.length > 48 ||
    Object.keys(manifest).some((k) => !allowed.includes(k)) ||
    !Array.isArray(capabilities) ||
    !capabilities.length ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((c) => !CAPABILITIES.includes(c))
  )
    throw Error('代码插件清单格式无效');
  if (
    !Array.isArray(pkg.files) ||
    !pkg.files.length ||
    pkg.files.length > 40 ||
    !pkg.files.every(safeFile) ||
    !['README.md', 'prism-plugin.json', entry].every((f) => pkg.files.includes(f))
  )
    throw Error('代码插件 package.json files 列表无效（须包含 README.md、prism-plugin.json 与入口文件，最多 40 个文件）');
  validateCommonDocs(manifest);
  return manifest;
}

export function validate(pkg, manifest) {
  const { id, name, version, adapter, protocolVersion, capabilities, runtime } = manifest;
  if (
    !/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name || '') ||
    !['prism-plugin.json', './prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
    pkg.version !== version ||
    !/^\d+\.\d+\.\d+$/.test(version) ||
    protocolVersion !== 1
  )
    throw Error('包名、版本或清单路径无效');
  const allowed = [
    'id',
    'name',
    'family',
    'version',
    'protocolVersion',
    'adapter',
    'capabilities',
    'runtime',
    'service',
    'accountDriver',
    'summary',
    'notices',
    'riskNote',
    'usage',
    'permissions',
    'prerequisites',
  ];
  if (
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
    !name ||
    typeof name !== 'string' ||
    name.length > 48 ||
    Object.keys(manifest).some((k) => !allowed.includes(k)) ||
    adapter !== 'openai-http' ||
    runtime?.type !== adapter ||
    !Array.isArray(capabilities) ||
    !capabilities.length ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((c) => !CAPABILITIES.includes(c))
  )
    throw Error('仅支持有效的声明式 HTTP 插件');
  validateCommonDocs(manifest);
  let url;
  try {
    url = new URL(runtime.baseUrl);
  } catch {
    throw Error('无效的服务地址');
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    runtime.baseUrl.length > 300 ||
    (url.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
  )
    throw Error('请使用不含凭据和参数的 HTTPS 地址，本机调试可用 HTTP');
  runtime.baseUrl = url.origin + url.pathname.replace(/\/+$/, '');
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const strict = process.argv.includes('--strict');
  function check() {
    try {
      const m = inspect(process.cwd(), { marketStrict: strict });
      const extra = m.bundleSha256 ? ` (codePlugin, ${m.fileList.length} files, sha256=${m.bundleSha256.slice(0, 12)}...)` : '';
      console.log(m.id + '@' + m.version + ' 校验通过' + extra);
      process.exitCode = 0;
    } catch (e) {
      console.error(e instanceof SyntaxError ? '无效的 JSON' : e.message);
      process.exitCode = 1;
    }
  }
  check();
  if (process.argv.includes('--watch')) {
    let timer;
    watch('.', (_, file) => {
      if (!file || ['package.json', 'prism-plugin.json', 'README.md', 'icon.svg'].includes(file)) {
        clearTimeout(timer);
        timer = setTimeout(check, 120);
      }
    });
  }
}
