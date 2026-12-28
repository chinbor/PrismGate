import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { list } from 'tar';
import { gunzipSync } from 'node:zlib';

const root = path.resolve(__dirname, '..');
const pluginsRoot = path.resolve(root, '../plugins');
const preferredOrder = ['flow', 'flowmusic', 'aistudio', 'gemini', 'vids', 'colab', 'grok', 'muse'];
const allowedCapabilities = ['text', 'image', 'video', 'music', 'speech', 'audio', 'web', 'build'];

export function pair(dir: string) {
  const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
  return { package: read('package.json'), manifest: read('prism-plugin.json') };
}
const pkgPattern = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(latest|\d+\.\d+\.\d+))?$/;
const gitPattern = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:#([\w./-]+))?$/;
function check(ok: unknown, msg = '插件包格式错误'): asserts ok {
  if (!ok) throw Error(msg);
}

function discoverBuiltinIds(): string[] {
  const dir = pluginsRoot;
  const found = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith('_') &&
        fs.existsSync(path.join(dir, d.name, 'prism-plugin.json')),
    )
    .map((d) => d.name);
  return found.sort((a, b) => {
    const ia = preferredOrder.indexOf(a);
    const ib = preferredOrder.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

export const ids = discoverBuiltinIds();

function validateRuntime(runtime: any) {
  check(runtime && typeof runtime === 'object' && runtime.type === 'openai-http', '不支持的插件运行时类型');
  check(typeof runtime.baseUrl === 'string' && runtime.baseUrl.length <= 300, '运行时地址无效');
  let parsed: URL;
  try {
    parsed = new URL(runtime.baseUrl);
  } catch {
    throw Error('运行时地址格式错误');
  }
  check(['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password, '运行时地址不允许包含凭据');
  return {
    type: 'openai-http' as const,
    baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''),
  };
}

function parse(p: any, builtin = false) {
  check(
    typeof p.package === 'string' &&
      typeof p.manifest === 'string' &&
      Buffer.byteLength(p.package) <= 262144 &&
      Buffer.byteLength(p.manifest) <= 262144,
  );
  const meta = JSON.parse(p.package),
    m = JSON.parse(p.manifest);
  check(
    ['prism-plugin.json', './prism-plugin.json'].includes(meta.prismGate?.manifest) &&
      typeof meta.name === 'string' &&
      meta.name.match(pkgPattern)?.[1] === meta.name,
  );
  check(
    typeof m.version === 'string' &&
      /^\d+\.\d+\.\d+$/.test(m.version) &&
      m.version === meta.version &&
      m.protocolVersion === 1,
    '版本不匹配',
  );
  const allowedKeys = new Set([
    'id',
    'version',
    'protocolVersion',
    'name',
    'adapter',
    'capabilities',
    'family',
    'service',
    'accountDriver',
    'runtime',
    ...(builtin ? ['entry'] : []),
  ]);
  check(
    Object.keys(m).every((k) => allowedKeys.has(k)) &&
      typeof m.id === 'string' &&
      /^[a-z][a-z0-9-]{1,62}$/.test(m.id) &&
      typeof m.name === 'string' &&
      m.name.length > 0 &&
      m.name.length <= 48,
  );
  const isHttpRuntime = !builtin && m.adapter === 'openai-http';
  check(isHttpRuntime || ids.includes(m.adapter), '不支持的产品适配器');
  check(builtin ? m.id === m.adapter : !ids.includes(m.id), '内置产品不可覆盖');
  check(
    Array.isArray(m.capabilities) &&
      m.capabilities.length > 0 &&
      new Set(m.capabilities).size === m.capabilities.length,
  );
  if (isHttpRuntime) {
    check(
      m.capabilities.every((c: string) => allowedCapabilities.includes(c)),
      '包含不支持的能力类型',
    );
    m.runtime = validateRuntime(m.runtime);
  } else if (!builtin) {
    check(
      m.capabilities.every((c: string) => products.find((x) => x.id === m.adapter)?.capabilities.includes(c)),
      '不支持的产品能力',
    );
  }
  return {
    ...m,
    family: typeof m.family === 'string' && m.family.trim() ? m.family.trim() : isHttpRuntime ? '扩展平台' : 'Google',
    service: typeof m.service === 'string' && m.service.trim() ? m.service.trim() : m.id + '2api',
    accountDriver: typeof m.accountDriver === 'string' ? m.accountDriver : isHttpRuntime ? 'api-key' : 'google',
    packageName: meta.name,
    sha256: createHash('sha256').update(p.manifest).digest('hex'),
  };
}

export const products: any[] = ids.map((id) => {
  const m = parse(pair(path.join(pluginsRoot, id)), true);
  check(m.id === id);
  return m;
});

async function get(url: string, max = 262144) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!r.ok || !r.body) throw Error('来源暂不可用 HTTP ' + r.status);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of r.body as any) {
    size += chunk.length;
    check(size <= max, '来源文件过大');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}
const json = async (url: string) => JSON.parse((await get(url, 2097152)).toString());
export async function discover(kind: string) {
  if (kind === 'topic') {
    const d = await json(
      'https://api.github.com/search/repositories?q=topic:prismgate-plugin+archived:false&per_page=30',
    );
    return d.items.map((x: any) => ({ kind: 'git', spec: 'https://github.com/' + x.full_name }));
  }
  check(kind === 'community');
  const d = await json('https://raw.githubusercontent.com/chinbor/PrismGate/main/config/plugin-market.json');
  check(d.schemaVersion === 1 && Array.isArray(d.plugins) && d.plugins.length <= 200);
  return d.plugins.map(({ kind, spec }: any) => {
    check(
      typeof spec === 'string' &&
        (kind === 'npm'
          ? pkgPattern.test(spec) && /@\d+\.\d+\.\d+$/.test(spec)
          : kind === 'git' && gitPattern.test(spec) && /#[a-f0-9]{40}$/.test(spec)),
    );
    return { kind, spec };
  });
}
export async function preview(a: any) {
  const { kind, spec = '' } = a;
  check(typeof spec === 'string' && spec.length <= 300 && !spec.includes('..'));
  if (kind === 'example')
    return {
      ...parse(pair(path.resolve(root, '../config/plugin-examples/flow-video'))),
      kind,
      source: '随包示例',
    };
  if (kind === 'folder') return { ...parse(a), kind, source: '本地文件夹' };
  if (kind === 'git') {
    const m = spec.match(gitPattern);
    check(m, '需要公开 GitHub 仓库地址');
    const api = 'https://api.github.com/repos/' + m[1],
      ref = m[2] || (await json(api)).default_branch;
    const commit = (await json(api + '/commits/' + encodeURIComponent(ref))).sha;
    check(/^[a-f0-9]{40}$/.test(commit));
    const base = 'https://raw.githubusercontent.com/' + m[1] + '/' + commit + '/';
    return {
      ...parse({
        package: (await get(base + 'package.json')).toString(),
        manifest: (await get(base + 'prism-plugin.json')).toString(),
      }),
      kind,
      source: spec,
      commit,
    };
  }
  check(kind === 'npm');
  const m = spec.match(pkgPattern);
  check(m, 'npm 包名无效');
  const name = m[1],
    base = 'https://registry.npmjs.org/',
    meta = await json(base + name.replace('/', '%2f') + '/' + (m[2] || 'latest'));
  check(
    meta.name === name &&
      /^\d+\.\d+\.\d+$/.test(meta.version) &&
      (!m[2] || m[2] === 'latest' || m[2] === meta.version),
  );
  const url = base + name + '/-/' + name.split('/').pop() + '-' + meta.version + '.tgz';
  check(meta.dist.tarball === url);
  const raw = await get(url, 2097152);
  check(
    'sha512-' + createHash('sha512').update(raw).digest('base64') === meta.dist.integrity,
    '归档完整性错误',
  );
  const files = new Map<string, string>();
  const tar = list({
    sync: true,
    strict: true,
    onReadEntry(entry) {
      if (!['package/package.json', 'package/prism-plugin.json'].includes(entry.path)) return;
      check(entry.type === 'File' && entry.size <= 262144 && !files.has(entry.path));
      const key = entry.path;
      files.set(key, '');
      entry.setEncoding('utf8');
      entry.on('data', (chunk) => files.set(key, files.get(key) + String(chunk)));
    },
  });
  tar.end(gunzipSync(raw, { maxOutputLength: 8388608 }));
  const parsed = parse({
    package: files.get('package/package.json'),
    manifest: files.get('package/prism-plugin.json'),
  });
  check(parsed.packageName === name && parsed.version === meta.version);
  return { ...parsed, source: spec, kind, integrity: meta.dist.integrity };
}
