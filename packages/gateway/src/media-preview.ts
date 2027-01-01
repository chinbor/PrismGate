import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { get as httpsGet, request as httpsRequest } from 'node:https';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { connect as tlsConnect } from 'node:tls';
import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

export type MediaKind = 'image' | 'audio' | 'video';
type MediaRequest = { url: string; kind: MediaKind; taskId?: string };
export type PreviewDependencies = {
  proxyUrl?: string;
  cookies?: (target: URL) => string | undefined;
  bridge?: () => { home: string; product: string; profileId: string; origin: string;
    manifest?: { mediaHosts?: string[]; permissions?: { network?: string[] } } } | undefined;
  lookup?: typeof dnsLookup;
  get?: typeof httpsGet;
};

const blocked = new BlockList();
for (const cidr of [
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3',
]) {
  const [ip, bits] = cidr.split('/');
  blocked.addSubnet(ip, Number(bits));
}
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
function publicAddress(ip: string) {
  return isIP(ip) === 4 ? !blocked.check(ip)
    : isIP(ip) === 6 && /^[23]/i.test(ip) && !blocked.check(ip, 'ipv6');
}

const MiB = 1024 * 1024;
export const mediaLimit = (kind: MediaKind) => (kind === 'video' ? 128 : 32) * MiB;
export const assetPattern = /^http:\/\/127\.0\.0\.1:\d+\/v1\/assets\/([a-f0-9-]{36})$/;
const types: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', bmp: 'image/bmp', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  m4v: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  flac: 'audio/flac', aac: 'audio/aac', m4a: 'audio/mp4', opus: 'audio/opus', ogv: 'video/ogg',
};
const supported = new Set([...Object.values(types), 'audio/webm', 'audio/x-wav', 'audio/mp3',
  'audio/x-m4a', 'audio/x-flac', 'audio/aiff', 'audio/wave', 'video/x-m4v']);
export function mediaMime(mime: string, kind: MediaKind) {
  return mime.startsWith(kind + '/') && supported.has(mime);
}

export function detectMime(head: Buffer, kind: MediaKind) {
  const tag = head.toString('latin1', 0, 12);
  if (tag.startsWith('\x89PNG')) return types.png;
  if (tag.startsWith('\xff\xd8\xff')) return types.jpg;
  if (tag.startsWith('GIF8')) return types.gif;
  if (tag.startsWith('RIFF') && tag.endsWith('WEBP')) return types.webp;
  if (tag.startsWith('RIFF') && tag.endsWith('WAVE')) return types.wav;
  if (tag.slice(4, 8) === 'ftyp') return tag.endsWith('avif') ? types.avif : kind === 'audio' ? types.m4a : types.mp4;
  if (tag.startsWith('\x1a\x45\xdf\xa3')) return kind === 'audio' ? 'audio/webm' : types.webm;
  if (tag.startsWith('OggS')) return kind === 'video' ? types.ogv : types.ogg;
  if (tag.startsWith('fLaC')) return types.flac;
  if (tag.startsWith('ID3') || (head[0] === 255 && (head[1] & 224) === 224)) return types.mp3;
  return '';
}

// 只使用该任务账号从隔离分区同步的 Cookie。按每条 Cookie 的域、路径和有效期重新筛选。
export function sessionCookies(target: URL, cookies: any[]) {
  if (target.protocol !== 'https:' || target.port || !Array.isArray(cookies)) return;
  const values: string[] = [];
  for (const c of cookies) {
    const domain = String(c?.domain || '').toLowerCase();
    const dir = String(c?.path || '/');
    if (!domain || !domain.includes('.') || (c.expirationDate && c.expirationDate <= Date.now() / 1000)) continue;
    if (target.hostname !== domain.replace(/^\./, '') &&
        !(domain.startsWith('.') && !c.hostOnly && target.hostname.endsWith(domain))) continue;
    if (target.pathname !== dir && !target.pathname.startsWith(dir.endsWith('/') ? dir : dir + '/')) continue;
    if (typeof c.name === 'string' && typeof c.value === 'string' && !/[\s;=]/.test(c.name) &&
        !/[\r\n;]/.test(c.value)) values.push(c.name + '=' + c.value);
  }
  return values.join('; ') || undefined;
}

function resolvePublic(name: string, lookup: typeof dnsLookup) {
  return new Promise<import('node:dns').LookupAddress[]>((resolve, reject) => {
    lookup(name, { all: true }, (err, entries) => {
      if (err || !entries?.length || entries.some(x => !publicAddress(x.address)))
        return reject(Error('媒体地址不可访问'));
      resolve(entries);
    });
  });
}

const fakeIpRange = new BlockList();
fakeIpRange.addSubnet('198.18.0.0', 15);
function isFakeIp(ip: string) {
  return isIP(ip) === 4 && fakeIpRange.check(ip);
}

let cachedSystemProxy: { at: number; value: string } | null = null;
function detectSystemProxy(): string {
  if (process.env.NODE_ENV === 'test' || process.platform !== 'win32') return '';
  const now = Date.now();
  if (cachedSystemProxy && now - cachedSystemProxy.at < 60_000) return cachedSystemProxy.value;
  let value = '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 1500 },
    );
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out);
    const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (enabled && serverMatch) {
      let raw = serverMatch[1].trim();
      if (raw.includes('=')) {
        const parts = Object.fromEntries(
          raw.split(';').map((seg) => {
            const idx = seg.indexOf('=');
            return idx > 0 ? [seg.slice(0, idx).trim().toLowerCase(), seg.slice(idx + 1).trim()] : ['', ''];
          }),
        );
        raw = parts.https || parts.http || '';
      }
      if (raw && !raw.includes(' ')) {
        const candidate = /^https?:\/\//i.test(raw) ? raw : 'http://' + raw;
        const parsed = new URL(candidate);
        if (['http:', 'https:'].includes(parsed.protocol) && parsed.hostname) {
          value = parsed.href.replace(/\/$/, '');
        }
      }
    }
  } catch {
    value = '';
  }
  cachedSystemProxy = { at: now, value };
  return value;
}

function resolveForTunnel(name: string, lookup: typeof dnsLookup) {
  return new Promise<{ authorityHost: string }>((resolve, reject) => {
    lookup(name, { all: true }, (err, entries) => {
      if (err || !entries?.length) return reject(Error('媒体地址不可访问'));
      if (entries.every((x) => publicAddress(x.address))) {
        const ip = entries.find((e) => e.family === 4) ?? entries[0];
        return resolve({ authorityHost: ip.family === 6 ? '[' + ip.address + ']' : ip.address });
      }
      // 仅当系统 DNS 为公网域名返回 TUN fake-ip（198.18.0.0/15，如 Clash Verge TUN）时，
      // 交由本地代理按原始域名解析，绝不放行真实内网/回环地址。
      if (entries.every((x) => isFakeIp(x.address))) {
        return resolve({ authorityHost: name });
      }
      reject(Error('媒体地址不可访问'));
    });
  });
}

// CONNECT 使用已核验的 IP，避免代理再次解析目标域名；TUN fake-ip 场景由本地代理按公网域名解析。
async function tunnel(proxyUrl: string, host: string, port: string, lookup: typeof dnsLookup, signal: AbortSignal) {
  const proxy = new URL(proxyUrl);
  if (!['http:', 'https:'].includes(proxy.protocol)) throw Error('代理类型不支持');
  const authorityHost = isIP(host)
    ? (isIP(host) === 6 ? '[' + host + ']' : host)
    : (await resolveForTunnel(host, lookup)).authorityHost;
  const authority = authorityHost + ':' + (port || 443);
  const headers: Record<string, string> = { Host: authority };
  if (proxy.username || proxy.password) {
    const login = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password);
    headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(login).toString('base64');
  }
  return new Promise<import('node:net').Socket>((resolve, reject) => {
    const send = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send({ hostname: proxy.hostname.replace(/^\[|\]$/g, ''), port: proxy.port || undefined,
      method: 'CONNECT', path: authority, headers, agent: false, signal });
    req.once('connect', (res, socket, head) => {
      if (res.statusCode !== 200 || head.length || signal.aborted) {
        socket.destroy();
        reject(Error('代理连接失败'));
      } else resolve(socket);
    });
    req.once('error', reject);
    req.end();
  });
}

async function requestPreview(url: URL, signal: AbortSignal, deps: PreviewDependencies, cookie?: string) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.username || url.password ||
      (isIP(host) && !publicAddress(host)) || /(^|\.)(localhost|local|internal|invalid)\.?$/i.test(host))
    throw Error('媒体地址不可访问');
  const { lookup = dnsLookup, get = httpsGet } = deps;
  const proxy = deps.proxyUrl ?? (process.env.GM_PROXY_URL || process.env.HTTPS_PROXY ||
    process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || detectSystemProxy());
  const socket = proxy ? await tunnel(proxy, host, url.port, lookup, signal) : undefined;
  return new Promise<IncomingMessage>((resolve, reject) => {
    get(url, {
      ...(socket ? { createConnection: () => tlsConnect({ socket, host, servername: isIP(host) ? undefined : host }) }
        : { agent: false as const }),
      signal,
      headers: cookie ? { Cookie: cookie } : {},
      lookup(name, options, done) {
        resolvePublic(name, lookup).then(entries => {
          const address = entries.find(x => x.family === 4) || entries[0];
          if (options.all) done(null, entries);
          else done(null, address.address, address.family);
        }, error => done(error, '', 4));
      },
    }, resolve).on('error', reject);
  }).catch(error => { socket?.destroy(); throw error; });
}

class MediaError extends Error {}

// 仅兼容早期没有声明媒体域的 Google / Flow 插件。
const LEGACY_MEDIA_HOSTS = {
  origin: /^https:\/\/(?:(?:[\w-]+\.)*google\.com|(?:[\w-]+\.)*labs\.google)(?:\/|$)/i,
  hosts: ['flow-content.google', 'storage.googleapis.com', 'contribution-rt.usercontent.google.com', '*.googleusercontent.com'],
};

function matchesHost(host: string, patterns: string[]) {
  return patterns.some(pattern => pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern);
}

// 桥只接收与任务账号绑定且已声明的媒体域，不转交重定向。
async function isolatedMedia(target: URL, deps: PreviewDependencies, signal: AbortSignal, limit: number) {
  if (target.protocol !== 'https:' || target.username || target.password || target.port ||
      isIP(target.hostname) || /(^|\.)(localhost|local|internal|invalid)\.?$/i.test(target.hostname)) return;
  const session = deps.bridge?.();
  if (!session) return;
  const network = session.manifest?.permissions?.network;
  const declared = session.manifest?.mediaHosts ?? (network?.length ? network : undefined);
  if (declared !== undefined) {
    if (!matchesHost(target.hostname, declared)) return;
    await resolvePublic(target.hostname, deps.lookup ?? dnsLookup);
  } else if (!LEGACY_MEDIA_HOSTS.origin.test(session.origin) || !matchesHost(target.hostname, LEGACY_MEDIA_HOSTS.hosts)) {
    return;
  }
  const { port, token } = JSON.parse(await readFile(path.join(session.home, 'web-bridge.json'), 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token) return;
  const page = async (start: number) => {
    const end = Math.min(start + 2 * MiB, limit) - 1;
    const body = JSON.stringify({ product: session.product, profileId: session.profileId, url: target.href,
      method: 'GET', redirect: 'error', headers: { Range: 'bytes=' + start + '-' + end } });
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: '/web-fetch', method: 'POST', agent: false,
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const parts: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > Math.ceil(limit / 3) * 4 + 65536) throw new MediaError('媒体文件超过大小限制');
      parts.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(parts).toString());
    if (value.url && value.url !== target.href) throw new MediaError('会话媒体地址不匹配');
    const headers = value.headers || {};
    const bytes = Buffer.from(value.bodyBase64 || '', 'base64');
    if (value.status === 200 && !start) return { bytes, total: bytes.length, headers };
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers['content-range']);
    if (value.status !== 206 || !range || Number(range[1]) !== start || !bytes.length ||
        Number(range[2]) !== start + bytes.length - 1 || Number(range[2]) > end || Number(range[3]) <= Number(range[2]))
      throw new MediaError('媒体需要授权，请在浏览器打开');
    return { bytes, total: Number(range[3]), headers };
  };
  const first = await page(0);
  async function* chunks() {
    yield first.bytes;
    let offset = first.bytes.length;
    while (offset < first.total) {
      const next = await page(offset);
      if (next.total !== first.total || next.headers.etag !== first.headers.etag) throw new MediaError('媒体已变化，请重试');
      yield next.bytes;
      offset += next.bytes.length;
    }
  }
  return Object.assign(Readable.from(chunks()), { statusCode: 200,
    headers: { ...first.headers, 'content-length': String(first.total) } });
}

function isAuthRedirect(status: number | undefined, location: string | undefined, base: URL) {
  if (![301, 302, 303, 307, 308].includes(status || 0) || !location) return false;
  try {
    const next = new URL(location, base);
    return (
      /(?:^|\.)(?:accounts|login|signin)\./i.test(next.hostname) ||
      /\/(?:ServiceLogin|v3\/signin|signin|login)(?:\/|$|\?)/i.test(next.pathname)
    );
  } catch {
    return false;
  }
}

function isAuthChallenge(res: Pick<IncomingMessage, 'headers' | 'statusCode'>, target: URL) {
  const status = res.statusCode || 0;
  if (status === 401 || status === 403) return true;
  if (isAuthRedirect(status, res.headers.location, target)) return true;
  const ct = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  return status === 200 && ct === 'text/html';
}

export async function downloadMedia<T>(
  { url, kind }: MediaRequest, dependencies: PreviewDependencies,
  consume: (mime: string, chunks: AsyncIterable<Buffer>) => Promise<T>,
  limit = mediaLimit(kind),
): Promise<T | { error: string }> {
  const tooLarge = '媒体文件超过 ' + limit / MiB + ' MB，请点击在浏览器打开';
  const signal = AbortSignal.timeout(limit === 24 * MiB ? 15000 : 90000);
  if (typeof url !== 'string' || !/^https:\/\//i.test(url) || !['image', 'audio', 'video'].includes(kind))
    return { error: '媒体地址或类型无效' };
  try {
    let target = new URL(url);
    for (let hop = 0; hop <= 5; hop++) {
      let res: Readable & Pick<IncomingMessage, 'headers' | 'statusCode'>;
      try {
        res = await requestPreview(target, signal, dependencies);
      } catch (err) {
        const bridged = await isolatedMedia(target, dependencies, signal, limit).catch(() => undefined);
        if (!bridged) throw err;
        res = bridged;
      }
      try {
        if (isAuthChallenge(res, target)) {
          const cookie = dependencies.cookies?.(target);
          if (cookie) {
            res.destroy();
            res = await requestPreview(target, signal, dependencies, cookie);
          }
          if (isAuthChallenge(res, target)) {
            const bridged = await isolatedMedia(target, dependencies, signal, limit).catch(() => undefined);
            if (bridged) {
              res.destroy();
              res = bridged;
            }
          }
        }
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          target = new URL(res.headers.location, target);
          continue;
        }
        if (status === 401 || status === 403) return { error: '媒体需要授权，请在浏览器打开' };
        if (status !== 200) return { error: '媒体加载失败（HTTP ' + status + '）' };
        const declared = Number(res.headers['content-length']);
        if (declared > limit) return { error: tooLarge };
        let mime = res.headers['content-type']?.split(';')[0].trim().toLowerCase() || '';
        const generic = !mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream';
        if (!generic && !mediaMime(mime, kind)) return { error: '媒体格式与预期类型不符' };
        const iterator = res.iterator({ destroyOnReturn: false });
        const first: Buffer[] = [];
        let bytes = 0;
        while (bytes < 12) {
          const part = await iterator.next();
          if (part.done) break;
          bytes += part.value.length;
          if (bytes > limit) return { error: tooLarge };
          first.push(part.value);
        }
        if (!bytes) return { error: '媒体文件为空' };
        if (generic) mime = detectMime(Buffer.concat(first, Math.min(12, bytes)), kind) ||
          types[path.extname(target.pathname).slice(1).toLowerCase()] || '';
        if (!mediaMime(mime, kind)) return { error: '媒体格式与预期类型不符' };
        async function* bounded() {
          yield* first;
          for await (const chunk of iterator) {
            bytes += chunk.length;
            if (bytes > limit) throw new MediaError(tooLarge);
            yield chunk as Buffer;
          }
          if (Number.isFinite(declared) && bytes !== declared) throw new MediaError('媒体文件不完整');
        }
        return await consume(mime, bounded());
      } finally {
        res.destroy();
      }
    }
    return { error: '媒体链接重定向次数过多' };
  } catch (error) {
    return { error: error instanceof MediaError ? error.message :
      signal.aborted ? '媒体加载超时' : '媒体地址不可访问或下载失败' };
  }
}

// 未绑定任务的旧调用保留小文件内嵌预览，任务资产通过本地文件流提供。
export function fetchMediaPreview(request: MediaRequest, dependencies: PreviewDependencies = {}) {
  return downloadMedia(request, dependencies, async (mime, chunks) => {
    const data: Buffer[] = [];
    for await (const part of chunks) data.push(part);
    const body = Buffer.concat(data);
    return { dataUrl: 'data:' + mime + ';base64,' + body.toString('base64'), mime, bytes: body.length };
  }, 24 * MiB);
}
