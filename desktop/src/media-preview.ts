import path from 'node:path';
import { get as httpsGet } from 'node:https';
import { lookup as dnsLookup } from 'node:dns';
import { BlockList, isIP } from 'node:net';

type PreviewDependencies = {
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

// Validate the actual socket lookup on each hop, avoiding a second DNS resolution.
function requestPreview(url: URL, signal: AbortSignal, { lookup = dnsLookup, get = httpsGet }: PreviewDependencies) {
  return new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:' || url.username || url.password ||
        (isIP(host) && !publicAddress(host)) || /(^|\.)(localhost|local)\.?$/i.test(host))
      return reject(Error('媒体地址不可访问'));
    get(url, {
      agent: false, signal,
      lookup(name, options, done) {
        lookup(name, { all: true }, (err, entries) => {
          const address = entries?.find(x => x.family === 4) || entries?.[0];
          if (err || !address || entries.some(x => !publicAddress(x.address)))
            return done(err || Error('媒体地址不可访问'), '', 4);
          if (options.all) done(null, entries);
          else done(null, address.address, address.family);
        });
      },
    }, resolve).on('error', reject);
  });
}

export async function fetchMediaPreview(
  { url, kind }: { url: string; kind: 'image' | 'audio' | 'video'; taskId?: string },
  dependencies: PreviewDependencies = {},
) {
  const limit = 24 * 1024 * 1024;
  const tooLarge = { error: '媒体文件超过 24 MB，请点击在浏览器打开' };
  const signal = AbortSignal.timeout(15000);
  if (typeof url !== 'string' || !/^https:\/\//i.test(url) || !['image', 'audio', 'video'].includes(kind))
    return { error: '媒体地址或类型无效' };
  try {
    let target = new URL(url);
    for (let hop = 0; hop <= 5; hop++) {
      const res = await requestPreview(target, signal, dependencies);
      try {
        const status = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          target = new URL(res.headers.location, target);
          continue;
        }
        if (status === 401 || status === 403) return { error: '媒体需要授权，请在浏览器打开' };
        if (status !== 200) return { error: '媒体加载失败（HTTP ' + status + '）' };
        if (Number(res.headers['content-length']) > limit) return tooLarge;
        let mime = res.headers['content-type']?.split(';')[0].trim().toLowerCase() || '';
        if (mime === 'application/octet-stream') {
          const types: Record<string, string> = {
            png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
            mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
          };
          mime = types[path.extname(target.pathname).slice(1).toLowerCase()] || '';
        }
        if (typeof mime !== 'string' || !mime.startsWith(kind + '/') || !/^[a-z]+\/[a-z0-9.+-]+$/.test(mime))
          return { error: '媒体格式与预期类型不符' };
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of res) {
          bytes += chunk.length;
          if (bytes > limit) return tooLarge;
          chunks.push(chunk);
        }
        if (!bytes) return { error: '媒体文件为空' };
        return { dataUrl: 'data:' + mime + ';base64,' + Buffer.concat(chunks).toString('base64'), mime, bytes };
      } finally {
        res.destroy();
      }
    }
    return { error: '媒体链接重定向次数过多' };
  } catch {
    return { error: signal.aborted ? '媒体加载超时' : '媒体地址不可访问或下载失败' };
  }
}
