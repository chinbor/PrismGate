import { readFileSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function inspect(dir) {
  function read(name) {
    const bytes = readFileSync(resolve(dir, name));
    if (bytes.length > 262144) throw Error('清单超过 256 KiB');
    return JSON.parse(bytes.toString());
  }
  const pkg = read('package.json');
  const manifest = read('prism-plugin.json');
  return validate(pkg, manifest);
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
    capabilities.some(
      (c) => !['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'].includes(c),
    )
  )
    throw Error('仅支持有效的声明式 HTTP 插件');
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
    if (!text(u?.summary) || !Array.isArray(u.steps) || !u.steps.length || u.steps.length > 8 ||
        !u.steps.every((s) => text(s)) || (u.note !== undefined && !text(u.note))) throw Error('插件使用说明格式无效');
  }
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
  function check() {
    try {
      const m = inspect(process.cwd());
      console.log(m.id + '@' + m.version + ' 校验通过');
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
      if (!file || ['package.json', 'prism-plugin.json'].includes(file)) {
        clearTimeout(timer);
        timer = setTimeout(check, 120);
      }
    });
  }
}
