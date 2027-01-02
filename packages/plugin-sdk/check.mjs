import { existsSync, lstatSync, realpathSync, readFileSync, watch } from 'node:fs';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  capabilities as CAPABILITIES,
  PLUGIN_KINDS,
  safeFile,
  isCodeManifest,
  validatePluginKind,
  validateConfigSchema,
  validateThemeTokens,
  validateThemeContribution,
  validatePanelSchema,
  validatePanelContribution,
  validateMiddlewareContribution,
  validatePermissions,
  validatePrerequisites,
  validateSvgIcon,
  validateMinHostVersion,
  checkHostCompatibility,
  scanPluginSecurity,
  bundleDigest,
  PROVIDER_DECLARATIVE_FIELDS,
  validateDeclarativeManifestFields,
  validateHttpRuntimeUrl,
  COMMON_MANIFEST_FIELDS,
  isDynamicPanelManifest,
} from './validation.mjs';

export {
  PLUGIN_KINDS,
  safeFile,
  isCodeManifest,
  validatePluginKind,
  validateConfigSchema,
  validateThemeTokens,
  validateThemeContribution,
  validatePanelSchema,
  validatePanelContribution,
  validatePermissions,
  validatePrerequisites,
  validateSvgIcon,
  validateMinHostVersion,
  checkHostCompatibility,
  scanPluginSecurity,
  validateHttpRuntimeUrl,
};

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
  if (manifest.mediaHosts !== undefined) validatePermissions({ network: manifest.mediaHosts });
  validateDeclarativeManifestFields(manifest);
  validatePermissions(manifest.permissions);
  validatePrerequisites(manifest.prerequisites);
  validateMinHostVersion(manifest.minHostVersion);
  if (manifest.configSchema !== undefined) validateConfigSchema(manifest.configSchema);
}

function readPluginFiles(dir, names, localFile) {
  const files = {};
  for (const file of names) {
    const full = resolve(dir, file);
    if (!existsSync(full) || !lstatSync(full).isFile()) throw Error('缺少代码插件文件 ' + file);
    files[file] = readFileSync(localFile(file), 'utf8');
  }
  return files;
}

function scanCodePlugin(dir, pkg, manifest, localFile) {
  const names = Array.from(new Set([...pkg.files, 'package.json'])).sort();
  const files = readPluginFiles(dir, names, localFile);
  return {
    files,
    names,
    security: scanPluginSecurity(files, manifest),
    bundleSha256: bundleDigest(names, files),
  };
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
  const pluginKind = validatePluginKind(manifest.pluginKind);
  if (pluginKind === 'theme') {
    const checked = validateThemePlugin(pkg, manifest);
    const minHostVersion = validateMinHostVersion(checked.minHostVersion);
    return {
      ...checked,
      ...(minHostVersion ? { minHostVersion } : {}),
      security: { level: 'pass', findings: [] },
    };
  }
  if (pluginKind === 'middleware') {
    const checked = validateMiddlewarePlugin(pkg, manifest);
    const minHostVersion = validateMinHostVersion(checked.minHostVersion);
    const scanned = scanCodePlugin(dir, pkg, manifest, localFile);
    if (marketStrict && manifest.permissions === undefined) {
      throw Error('严格校验要求代码插件声明 permissions');
    }
    return {
      ...checked,
      ...validateDeclarativeManifestFields(manifest),
      ...(minHostVersion ? { minHostVersion } : {}),
      codePlugin: true,
      bundleSha256: scanned.bundleSha256,
      fileList: scanned.names,
      security: scanned.security,
    };
  }
  if (pluginKind === 'panel') {
    const checked = validatePanelPlugin(pkg, manifest);
    const minHostVersion = validateMinHostVersion(checked.minHostVersion);
    if (isDynamicPanelManifest(manifest)) {
      const scanned = scanCodePlugin(dir, pkg, manifest, localFile);
      if (marketStrict && manifest.permissions === undefined) {
        throw Error('严格校验要求代码插件声明 permissions');
      }
      return {
        ...checked,
        ...validateDeclarativeManifestFields(manifest),
        ...(minHostVersion ? { minHostVersion } : {}),
        codePlugin: true,
        bundleSha256: scanned.bundleSha256,
        fileList: scanned.names,
        security: scanned.security,
      };
    }
    return {
      ...checked,
      ...(minHostVersion ? { minHostVersion } : {}),
      security: { level: 'pass', findings: [] },
    };
  }
  if (isCodeManifest(manifest)) {
    validateCodePlugin(pkg, manifest);
    const scanned = scanCodePlugin(dir, pkg, manifest, localFile);
    if (marketStrict && manifest.permissions === undefined) {
      throw Error('严格校验要求代码插件声明 permissions');
    }
    const minHostVersion = validateMinHostVersion(manifest.minHostVersion);
    return {
      ...manifest,
      ...validateDeclarativeManifestFields(manifest),
      ...(minHostVersion ? { minHostVersion } : {}),
      codePlugin: true,
      bundleSha256: scanned.bundleSha256,
      fileList: scanned.names,
      security: scanned.security,
    };
  }
  const checked = validate(pkg, manifest);
  if (marketStrict && new URL(checked.runtime.baseUrl).protocol !== 'https:') {
    throw Error('入驻市场的 openai-http 插件必须使用 HTTPS 服务地址');
  }
  const minHostVersion = validateMinHostVersion(checked.minHostVersion);
  return {
    ...checked,
    ...validateDeclarativeManifestFields(checked),
    ...(minHostVersion ? { minHostVersion } : {}),
    security: { level: 'pass', findings: [] },
  };
}

export function createValidationError(code, fieldPath, message, { allowed, fix, doc } = {}) {
  const err = new Error(message);
  err.code = code;
  err.fieldPath = fieldPath;
  if (allowed !== undefined) err.allowed = allowed;
  if (fix !== undefined) err.fix = fix;
  if (doc !== undefined) err.doc = doc;
  return err;
}

export function formatValidationError(err) {
  if (!err || typeof err !== 'object') {
    return { code: 'PG_VALIDATION_ERROR', path: null, message: String(err) };
  }
  return {
    code: err.code || (err instanceof SyntaxError ? 'PG_INVALID_JSON' : 'PG_VALIDATION_ERROR'),
    path: err.fieldPath || null,
    message: err instanceof SyntaxError ? '无效的 JSON' : err.message,
    ...(err.allowed !== undefined ? { allowed: err.allowed } : {}),
    ...(err.fix !== undefined ? { fix: err.fix } : {}),
    ...(err.doc !== undefined ? { doc: err.doc } : {}),
  };
}

function validatePackageHeader(pkg, manifest) {
  const { version, protocolVersion } = manifest;
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(pkg.name || '')) {
    throw createValidationError('PG_PACKAGE_HEADER_INVALID', 'package.json.name', '包名、版本或清单路径无效：package.json.name 格式非法', {
      fix: '使用全小写 npm 包名，例如 prismgate-plugin-my-service',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (!['prism-plugin.json', './prism-plugin.json'].includes(pkg.prismGate?.manifest)) {
    throw createValidationError('PG_PACKAGE_HEADER_INVALID', 'package.json.prismGate.manifest', '包名、版本或清单路径无效：prismGate.manifest 必须指向 ./prism-plugin.json', {
      allowed: ['prism-plugin.json', './prism-plugin.json'],
      fix: '在 package.json 中设置 "prismGate": { "manifest": "./prism-plugin.json" }',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (pkg.version !== version || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw createValidationError('PG_PACKAGE_HEADER_INVALID', 'prism-plugin.json.version', '包名、版本或清单路径无效：package.json 与 prism-plugin.json 的 version 必须一致且为 x.y.z', {
      fix: '将两份文件的 version 同步为相同三段版本号，如 1.0.0',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (protocolVersion !== 1) {
    throw createValidationError('PG_PACKAGE_HEADER_INVALID', 'prism-plugin.json.protocolVersion', '包名、版本或清单路径无效：protocolVersion 必须为数字 1', {
      allowed: [1],
      fix: '在 prism-plugin.json 中设置 "protocolVersion": 1',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
}

function validateIdentity(manifest) {
  const { id, name } = manifest;
  if (
    typeof id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
    /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(id)
  ) {
    throw createValidationError('PG_MANIFEST_IDENTITY_INVALID', 'prism-plugin.json.id', '插件标识或名称无效：id 须为 2-63 位小写字母开头（含数字/短横线）且不能为保留字', {
      fix: '将 id 改为小写字母开头的非保留标识，例如 my-provider',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (!name || typeof name !== 'string' || name.length > 48) {
    throw createValidationError('PG_MANIFEST_IDENTITY_INVALID', 'prism-plugin.json.name', '插件标识或名称无效：name 须为 1-48 字符的非空字符串', {
      fix: '在 prism-plugin.json 中提供 1-48 字符的显示名称 name',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
}

function assertAllowedManifestKeys(manifest, allowed, label) {
  const unknown = Object.keys(manifest).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) {
    throw createValidationError(
      'PG_MANIFEST_UNKNOWN_FIELD',
      `prism-plugin.json.${unknown[0]}`,
      `${label}（包含未知顶层字段：${unknown.join(', ')}）`,
      {
        allowed,
        fix: `移除未知字段 ${unknown.join(', ')}，或改用已公开的 protocolVersion: 1 字段`,
        doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
      },
    );
  }
}

function validateDeclarativeBase(pkg, manifest, kind) {
  validatePackageHeader(pkg, manifest);
  const allowed = [
    ...COMMON_MANIFEST_FIELDS,
    kind,
    ...(kind === 'panel' && manifest.entry !== undefined ? ['entry'] : []),
  ];
  validateIdentity(manifest);
  assertAllowedManifestKeys(manifest, allowed, `${kind === 'theme' ? '主题' : '面板'}插件清单格式无效`);
  validateCommonDocs(manifest);
}

export function validateThemePlugin(pkg, manifest) {
  validateDeclarativeBase(pkg, manifest, 'theme');
  const theme = validateThemeContribution(manifest.theme);
  return { ...manifest, pluginKind: 'theme', theme };
}

export function validatePanelPlugin(pkg, manifest) {
  validateDeclarativeBase(pkg, manifest, 'panel');
  const dynamic = isDynamicPanelManifest(manifest);
  if (manifest.entry !== undefined && !dynamic)
    throw Error('动态面板入口必须是 index.mjs');
  if (dynamic) {
    if (
      !Array.isArray(pkg.files) ||
      !pkg.files.length ||
      pkg.files.length > 40 ||
      !pkg.files.every(safeFile) ||
      !['prism-plugin.json', manifest.entry].every((f) => pkg.files.includes(f))
    )
      throw Error('动态面板 package.json files 列表无效（须包含 prism-plugin.json 与入口文件，最多 40 个文件）');
  }
  const panel = validatePanelContribution(manifest.panel, dynamic);
  return { ...manifest, pluginKind: 'panel', panel };
}

export function validateMiddlewarePlugin(pkg, manifest) {
  validatePackageHeader(pkg, manifest);
  const allowed = [...COMMON_MANIFEST_FIELDS, 'middleware', 'entry'];
  validateIdentity(manifest);
  assertAllowedManifestKeys(manifest, allowed, '中间件插件清单格式无效');
  if (!isCodeManifest(manifest) || manifest.entry !== 'index.mjs')
    throw Error('中间件插件必须声明 entry 为 index.mjs');
  if (
    !Array.isArray(pkg.files) ||
    !pkg.files.length ||
    pkg.files.length > 40 ||
    !pkg.files.every(safeFile) ||
    !['prism-plugin.json', manifest.entry].every((f) => pkg.files.includes(f))
  )
    throw Error('中间件 package.json files 列表无效（须包含 prism-plugin.json 与入口文件，最多 40 个文件）');
  validateCommonDocs(manifest);
  const middleware = validateMiddlewareContribution(manifest.middleware);
  return { ...manifest, pluginKind: 'middleware', middleware };
}

export function validateCodePlugin(pkg, manifest) {
  const { capabilities, entry } = manifest;
  const allowed = [
    ...COMMON_MANIFEST_FIELDS,
    'adapter',
    'entry',
    'capabilities',
    'service',
    'accountDriver',
    'mediaHosts',
    ...PROVIDER_DECLARATIVE_FIELDS,
  ];
  validatePackageHeader(pkg, manifest);
  validateIdentity(manifest);
  assertAllowedManifestKeys(manifest, allowed, '代码插件清单格式无效');
  if (!isCodeManifest(manifest) || manifest.runtime !== undefined) {
    throw createValidationError('PG_CODE_MANIFEST_INVALID', 'prism-plugin.json.entry', '代码插件清单格式无效（须声明 entry 且不得同时声明 runtime）', {
      fix: '为代码提供方声明 "entry": "index.mjs" 并移除 runtime 字段',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (
    !Array.isArray(capabilities) ||
    !capabilities.length ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((c) => !CAPABILITIES.includes(c))
  ) {
    throw createValidationError('PG_MANIFEST_CAPABILITIES_INVALID', 'prism-plugin.json.capabilities', '代码插件清单格式无效：capabilities 必须为非空、不重复的有效能力数组', {
      allowed: CAPABILITIES,
      fix: '在 capabilities 中声明至少一项允许的能力，如 ["text"]',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (
    !Array.isArray(pkg.files) ||
    !pkg.files.length ||
    pkg.files.length > 40 ||
    !pkg.files.every(safeFile) ||
    !['README.md', 'prism-plugin.json', entry].every((f) => pkg.files.includes(f))
  ) {
    throw createValidationError(
      'PG_MANIFEST_FILES_INVALID',
      'package.json.files',
      '代码插件 package.json files 列表无效（须包含 README.md、prism-plugin.json 与入口文件，最多 40 个文件）',
      {
        fix: `确保 package.json.files 包含 ["README.md", "prism-plugin.json", ${JSON.stringify(entry)}]`,
        doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
      },
    );
  }
  validateCommonDocs(manifest);
  return manifest;
}

export function validate(pkg, manifest) {
  const { adapter, capabilities, runtime } = manifest;
  validatePackageHeader(pkg, manifest);
  const allowed = [
    ...COMMON_MANIFEST_FIELDS,
    'adapter',
    'capabilities',
    'runtime',
    'service',
    'accountDriver',
    'mediaHosts',
    ...PROVIDER_DECLARATIVE_FIELDS,
  ];
  validateIdentity(manifest);
  assertAllowedManifestKeys(manifest, allowed, '仅支持有效的声明式 HTTP 插件');
  if (adapter !== 'openai-http' || runtime?.type !== adapter) {
    throw createValidationError('PG_HTTP_MANIFEST_INVALID', 'prism-plugin.json.runtime', '仅支持有效的声明式 HTTP 插件（adapter 与 runtime.type 均须为 openai-http）', {
      allowed: ['openai-http'],
      fix: '设置 "adapter": "openai-http" 及 "runtime": { "type": "openai-http", "baseUrl": "https://..." }',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  if (
    !Array.isArray(capabilities) ||
    !capabilities.length ||
    new Set(capabilities).size !== capabilities.length ||
    capabilities.some((c) => !CAPABILITIES.includes(c))
  ) {
    throw createValidationError('PG_MANIFEST_CAPABILITIES_INVALID', 'prism-plugin.json.capabilities', '仅支持有效的声明式 HTTP 插件：capabilities 必须为非空、不重复的有效能力数组', {
      allowed: CAPABILITIES,
      fix: '在 capabilities 中声明至少一项允许的能力，如 ["text"]',
      doc: 'CONTRACT.md#1-清单prism-pluginjson与分发包packagejson',
    });
  }
  validateCommonDocs(manifest);
  runtime.baseUrl = validateHttpRuntimeUrl(runtime.baseUrl);
  return manifest;
}

export function evaluateCheckResult(manifest, { strict = false, security = false } = {}) {
  const report = manifest?.security || { level: 'pass', findings: [] };
  const block = report.level === 'block';
  if ((strict || security) && block) {
    const high = Array.isArray(report.findings) ? report.findings.find((f) => f.severity === 'high') : null;
    throw Error('静态安全扫描未通过（高危拦截）：' + (high?.message || high?.code || '检测到禁止的高危代码模式'));
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const strict = process.argv.includes('--strict');
  const checkSecurity = process.argv.includes('--security');
  function check() {
    try {
      const m = inspect(process.cwd(), { marketStrict: strict });
      const extra = m.bundleSha256 ? ` (codePlugin, ${m.fileList.length} files, sha256=${m.bundleSha256.slice(0, 12)}...)` : '';
      console.log(m.id + '@' + m.version + ' 校验通过' + extra);
      const report = m.security || { level: 'pass', findings: [] };
      if (checkSecurity || strict || report.level !== 'pass') {
        if (report.level === 'block') {
          console.error('静态安全扫描未通过（高危拦截）：');
          for (const f of report.findings) {
            console.error(`  [${f.severity.toUpperCase()}] ${f.code} (${f.file}): ${f.message}`);
          }
          process.exitCode = 1;
          return;
        }
        if (report.level === 'warn') {
          console.warn('静态安全扫描存在警告：');
          for (const f of report.findings) {
            console.warn(`  [${f.severity.toUpperCase()}] ${f.code} (${f.file}): ${f.message}`);
          }
        } else if (checkSecurity) {
          console.log('静态安全扫描通过（pass）');
        }
      }
      if (strict && report.level === 'block') {
        process.exitCode = 1;
        return;
      }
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
      if (!file || ['package.json', 'prism-plugin.json', 'README.md', 'icon.svg'].includes(file) || /\.(?:mjs|js|cjs)$/i.test(file)) {
        clearTimeout(timer);
        timer = setTimeout(check, 120);
      }
    });
  }
}
