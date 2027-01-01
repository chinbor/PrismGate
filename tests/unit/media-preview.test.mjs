import { useProviders } from '../protocol-fixtures.mjs';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchMediaPreview, sessionCookies } from '../../packages/gateway/src/media-preview.ts';

const providers = useProviders({ demo: { capabilities: ['video'] } });
const manifestFile = join(providers, 'demo', 'prism-plugin.json');
writeFileSync(manifestFile, JSON.stringify({
  ...JSON.parse(readFileSync(manifestFile, 'utf8')),
  mediaHosts: ['media.example'],
}));

const url = 'https://media.example/sample.png';
const denied = { error: '媒体地址不可访问或下载失败' };
const publicIP = { address: '93.184.216.34', family: 4 };

// 模拟 HTTPS 客户端实际调用的 socket lookup，每一跳都必须先通过地址校验。
function offline(responses = [], addresses = () => [publicIP]) {
  const requests = [], resolved = [], streams = [], headers = [];
  const dependencies = {
    proxyUrl: '',
    lookup(name, options, done) {
      assert.deepEqual(options, { all: true });
      done(null, addresses(name));
    },
    get(target, options, respond) {
      const request = new EventEmitter();
      requests.push(target.href);
      headers.push(options.headers);
      queueMicrotask(() => {
        options.lookup(target.hostname, { all: true }, (error, entries) => {
          if (error) return request.emit('error', error);
          resolved.push(entries);
          const { status = 200, headers = {}, chunks = [] } = responses[streams.length];
          const stream = Object.assign(Readable.from(chunks), { statusCode: status, headers });
          streams.push(stream);
          respond(stream);
        });
      });
      return request;
    },
  };
  return {
    requests, resolved, streams, headers, dependencies,
    preview: (target = url, kind = 'image') => fetchMediaPreview({ url: target, kind }, dependencies),
  };
}

test('拒绝非 HTTPS、含凭据地址及本地域名，发起请求前即终止', async () => {
  const client = offline();
  for (const target of ['http://media.example', 'file:///tmp/sample', 'ftp://media.example']) {
    assert.deepEqual(await client.preview(target), { error: '媒体地址或类型无效' }, target);
  }
  for (const host of ['user@media.example', 'user:pass@media.example', 'localhost', 'a.localhost.', 'printer.local']) {
    assert.deepEqual(await client.preview('https://' + host), denied, host);
  }
  assert.deepEqual(client.requests, []);
});

test('拒绝 IPv4 和 IPv6 的内网、回环、链路本地及保留地址', async () => {
  const client = offline();
  for (const host of [
    '0.0.0.0', '10.1.2.3', '100.127.255.255', '127.0.0.1', '169.254.169.254',
    '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.1.1', '224.0.0.1',
    '[::]', '[::1]', '[::ffff:127.0.0.1]', '[fc00::1]', '[fe80::1]', '[2001:db8::1]', '[2002::1]',
  ]) {
    assert.deepEqual(await client.preview('https://' + host), denied, host);
  }
  assert.deepEqual(client.requests, []);
});

test('DNS 无结果或公网和内网地址混合时拒绝连接', async () => {
  for (const entries of [[], [publicIP, { address: '10.0.0.1', family: 4 }],
    [publicIP, { address: 'fd00::1', family: 6 }]]) {
    const client = offline([], () => entries);
    assert.deepEqual(await client.preview(), denied);
    assert.deepEqual(client.requests, [url]);
    assert.deepEqual(client.resolved, []);
  }
});

test('逐跳校验重定向地址和 DNS，关闭上一跳响应', async () => {
  for (const location of ['https://192.168.0.1/', 'https://internal.example/']) {
    const client = offline([{ status: 302, headers: { location } }], name =>
      name === 'internal.example' ? [{ address: '::1', family: 6 }] : [publicIP]);
    assert.deepEqual(await client.preview(), denied);
    assert.deepEqual(client.requests, location.includes('internal') ? [url, location] : [url]);
    assert.deepEqual(client.resolved, [[publicIP]]);
    assert.equal(client.streams[0].destroyed, true);
  }
});

test('声明长度或累计流量超过 24 MiB 时拒绝并关闭响应', async () => {
  const limit = 24 * 1024 * 1024;
  const block = Buffer.alloc(1024 * 1024);
  for (const response of [
    { headers: { 'content-type': 'image/png', 'content-length': String(limit + 1) } },
    { headers: { 'content-type': 'image/png' }, chunks: [...Array(24).fill(block), Buffer.of(1)] },
  ]) {
    const client = offline([response]);
    assert.deepEqual(await client.preview(), { error: '媒体文件超过 24 MB，请点击在浏览器打开' });
    assert.equal(client.streams[0].destroyed, true);
  }
});

test('拒绝非媒体 MIME 和不匹配的媒体类型', async () => {
  for (const mime of ['text/html', 'application/json', 'audio/mpeg']) {
    const client = offline([{ headers: { 'content-type': mime }, chunks: [Buffer.of(1)] }]);
    assert.deepEqual(await client.preview(), { error: '媒体格式与预期类型不符' });
  }
});

test('合并图片分块并规范化 MIME，生成 dataUrl', async () => {
  const client = offline([{ headers: { 'content-type': 'Image/PNG; charset=binary' },
    chunks: [Buffer.of(137, 80), Buffer.of(78, 71)] }]);
  assert.deepEqual(await client.preview(), { dataUrl: 'data:image/png;base64,iVBORw==', mime: 'image/png', bytes: 4 });
  assert.deepEqual(client.resolved, [[publicIP]]);
});

test('相对重定向后的音频按最终扩展名识别，生成 dataUrl', async () => {
  const client = offline([
    { status: 307, headers: { location: '/music.mp3' } },
    { headers: { 'content-type': 'application/octet-stream' }, chunks: [Buffer.from('ID3')] },
  ]);
  assert.deepEqual(await client.preview(url, 'audio'), { dataUrl: 'data:audio/mpeg;base64,SUQz', mime: 'audio/mpeg', bytes: 3 });
  assert.deepEqual(client.requests, [url, 'https://media.example/music.mp3']);
  assert.ok(client.streams.every(stream => stream.destroyed));
});

test('401/403 后仅按域名、有效期和目录携带会话，重定向不转发凭据', async () => {
  const client = offline([
    { status: 403 },
    { status: 302, headers: { location: 'https://elsewhere.example/track' } },
    { headers: { 'content-type': 'application/octet-stream' }, chunks: [Buffer.from('ID'), Buffer.from('3audio')] },
  ]);
  const cookies = [
    { name: 'sid', value: 'fixture', domain: '.media.example', path: '/sample' },
    { name: 'wrong', value: 'other', domain: 'other.example' },
    { name: 'old', value: 'expired', domain: 'media.example', expirationDate: 1 },
    { name: 'path', value: 'unrelated', domain: 'media.example', path: '/sam' },
  ];
  client.dependencies.bridge = () => ({ manifest: { mediaHosts: ['media.example'] } });
  client.dependencies.cookies = target => sessionCookies(target, cookies);
  const result = await client.preview('https://media.example/sample/track', 'audio');
  assert.equal(result.mime, 'audio/mpeg');
  assert.deepEqual(client.headers, [{}, { Cookie: 'sid=fixture' }, {}]);
  assert.equal(sessionCookies(new URL('https://notmedia.example/sample'), cookies), undefined);
  assert.equal(sessionCookies(new URL('https://media.example:99/sample'), cookies), undefined);
  assert.ok(client.streams.every(s => s.destroyed));
});

test('代理 CONNECT 固定已校验公网 IP，内网 DNS 不接触代理，隧道内执行 TLS', async t => {
  const proxy = createServer();
  const seen = [];
  proxy.on('connect', (req, socket) => {
    seen.push(req.url);
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    socket.once('data', data => {
      seen.push(data[0]);
      socket.destroy();
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  const request = address => fetchMediaPreview({ url, kind: 'image' }, {
    proxyUrl, lookup: (_host, _opts, done) => done(null, [address]),
  });
  assert.deepEqual(await request({ address: '10.0.0.1', family: 4 }), denied);
  assert.deepEqual(seen, []);
  assert.deepEqual(await request(publicIP), denied);
  assert.deepEqual(seen, [publicIP.address + ':443', 22]);
  // Clash / Mihomo TUN fake-ip（198.18.0.0/15）针对公网域名回退为代理域名解析，绝不放行真实内网。
  assert.deepEqual(await request({ address: '198.18.0.130', family: 4 }), denied);
  assert.deepEqual(seen, [publicIP.address + ':443', 22, 'media.example:443', 22]);
});

test('隔离会话桥仅请求受信媒体域，逐段核对偏移，对其他来源禁用', async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-media-bridge-'));
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts));
    assert.equal(req.url, '/web-fetch');
    assert.equal(req.headers.authorization, 'Bearer local-fixture');
    assert.equal(body.mediaPreview, true);
    assert.equal(body.redirect, 'error');
    assert.equal(body.profileId, 'isolated');
    const start = Number(body.headers.Range.match(/\d+/)[0]);
    assert.equal(start, seen.length * 3);
    seen.push(start);
    res.end(JSON.stringify({
      url: body.url, status: 206,
      headers: { 'content-type': 'audio/mpeg', 'content-range': 'bytes ' + start + '-' + (start + 2) + '/6' },
      bodyBase64: Buffer.from(start === 0 ? 'ID3' : 'abc').toString('base64'),
    }));
  });
  const seen = [];
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, 'web-bridge.json'), JSON.stringify({ port: server.address().port, token: 'local-fixture' }));
  const track = 'https://media.example/track';
  const session = { home, product: 'demo', profileId: 'isolated' };
  for (const manifest of [undefined, {}, { mediaHosts: [], permissions: { network: ['media.example'] } },
    { mediaHosts: ['other.example'], permissions: { network: ['media.example'] } }]) {
    const deniedClient = offline([{ status: 403 }]);
    deniedClient.dependencies.bridge = () => ({ ...session, manifest });
    deniedClient.dependencies.cookies = () => 'sid=fixture';
    assert.deepEqual(await deniedClient.preview(track, 'audio'), { error: '媒体需要授权，请在浏览器打开' });
    assert.deepEqual(deniedClient.headers, [{}]);
    assert.deepEqual(seen, []);
  }
  const client = offline([{ status: 403 }, { status: 302, headers: { location: 'https://login.example/signin' } }]);
  client.dependencies.bridge = () => ({ ...session, manifest: { mediaHosts: ['media.example'] } });
  const result = await client.preview(track, 'audio');
  assert.deepEqual(seen, [0, 3]);
  assert.equal(result.dataUrl, 'data:audio/mpeg;base64,SUQzYWJj');
  // 跳转到登录页时只对原始媒体地址重试，不向登录页转发会话。
  seen.length = 0;
  const redirected = await client.preview(track, 'audio');
  assert.deepEqual(client.requests, [track, track]);
  assert.deepEqual(seen, [0, 3]);
  assert.equal(redirected.dataUrl, result.dataUrl);

  for (const manifest of [{ mediaHosts: ['*.example.com'] }, { permissions: { network: ['cdn.example.com'] } }]) {
    seen.length = 0;
    const scoped = offline([{ status: 403 }, { status: 403 }]);
    scoped.dependencies.bridge = () => ({ ...session, manifest });
    assert.ok((await scoped.preview('https://cdn.example.com.attacker.com/track', 'audio')).error);
    assert.deepEqual(seen, []);
    assert.equal((await scoped.preview('https://cdn.example.com/track', 'audio')).dataUrl, result.dataUrl);
    assert.deepEqual(seen, [0, 3]);
    const local = offline([], () => [{ address: '127.0.0.1', family: 4 }]);
    local.dependencies.bridge = scoped.dependencies.bridge;
    assert.deepEqual(await local.preview('https://cdn.example.com/track', 'audio'), denied);
    assert.deepEqual(seen, [0, 3]);
  }
});

test('真实网关与预览 RPC 均按 Range 读取大文件，隔离任务、子密钥与预览令牌', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'pg-media-rpc-'));
  // 模拟上游：只有所属账号的 Cookie 可以取得媒体，测试不访问外网。
  const hook = [
    "import https from 'node:https'; import { Readable } from 'node:stream'; import { EventEmitter } from 'node:events';",
    "https.get = (url, options, respond) => {",
    "  const ok = url.hostname === 'media.example' && options.headers.Cookie === 'sid=right';",
    "  queueMicrotask(() => respond(Object.assign(Readable.from(ok ? [Buffer.from('sample-video')] : []),",
    "    {statusCode: ok ? 200 : 403, headers: {'content-type': 'video/mp4'}})));",
    "  return new EventEmitter();",
    "};",
  ].join('\n');
  const child = fork(resolve(import.meta.dirname, '../../desktop/dist/service.cjs'), [], {
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)],
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, GM_PROXY_URL: '', HTTPS_PROXY: '',
      HTTP_PROXY: '', https_proxy: '', http_proxy: '' },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });
  const file = join(home, 'runtime.json');
  for (let i = 0; i < 300 && !existsSync(file); i++) await wait(25);
  const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
  async function rpc(action, args) {
    const response = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await response.json();
    assert.equal(result.error, undefined);
    return result.data;
  }
  const key = await rpc('issueKey', { name: 'first' });
  const other = await rpc('issueKey', { name: 'second' });
  const config = new DatabaseSync(join(home, 'gate.sqlite'));
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    config.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run('ext-accounts/demo', JSON.stringify(
      ['wrong','right'].map(id => ({ id, profileId: id, enabled: true, session: {
        cookies: [{ domain: 'media.example', name: 'sid', value: id }],
      } }))));
    const owner = 'key:' + db.prepare("SELECT id FROM api_keys WHERE name='first'").get().id;
    const original = 'https://media.example/generation';
    const request = { taskId: 'video', url: original, kind: 'video' };
    const insert = db.prepare("INSERT INTO jobs(id,owner,product,account,status,kind,result) VALUES(?,?,'demo','right','succeeded','video',?)");
    insert.run('video', owner, JSON.stringify({ videos: [original], data: [{ url: original }] }));
    insert.run('other', owner, '{}');
    assert.ok((await rpc('fetchMediaPreview', { ...request, taskId: 'other' })).error);
    const cached = await rpc('fetchMediaPreview', request);
    assert.equal(cached.local, true);
    assert.equal(cached.bytes, 12);
    const detail = await rpc('taskDetail', { id: 'video' });
    const local = detail.videos[0];
    assert.match(local, /^http:\/\/127\.0\.0\.1:\d+\/v1\/assets\//);
    const id = local.split('/').pop();
    const saved = JSON.parse(db.prepare("SELECT result FROM jobs WHERE id='video'").get().result);
    assert.equal(saved.originalUrls[id], original);
    assert.equal(saved.data[0].url, local);
    assert.equal(detail.originalUrls, undefined);
    assert.ok((await rpc('fetchMediaPreview', { ...request, url: local, taskId: 'other' })).error);
    const size = 25 * 1024 * 1024;
    truncateSync(join(home, 'assets', id), size);
    const preview = await rpc('fetchMediaPreview', { ...request, url: local });
    assert.equal(preview.bytes, size);
    assert.equal(preview.dataUrl, undefined);
    const { streamUrl } = preview;
    assert.equal((await fetch(streamUrl + 'x')).status, 403);
    assert.equal((await fetch(streamUrl, { headers: { Origin: 'https://other.example' } })).status, 403);
    assert.equal((await fetch(local)).status, 401);
    assert.equal((await fetch(local, { headers: { authorization: 'Bearer ' + other } })).status, 404);
    for (const target of [local, streamUrl]) {
      const headers = target === local ? { authorization: 'Bearer ' + key } : {};
      const head = await fetch(target, { method: 'HEAD', headers });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), String(size));
      const range = value => fetch(target, { headers: { ...headers, Range: 'bytes=' + value } });
      const sample = await range('2-5');
      assert.equal(sample.status, 206);
      assert.equal(sample.headers.get('accept-ranges'), 'bytes');
      assert.equal(sample.headers.get('content-range'), 'bytes 2-5/' + size);
      assert.equal(await sample.text(), 'mple');
      for (const value of ['-3', (size - 3) + '-']) {
        const tail = await range(value);
        assert.equal(tail.status, 206);
        assert.equal((await tail.arrayBuffer()).byteLength, 3);
      }
      for (const invalid of ['-0', '4-1', size + '-', '0-2,4-6']) {
        const resp = await range(invalid);
        assert.equal(resp.status, 416);
        assert.equal(resp.headers.get('content-range'), 'bytes */' + size);
      }
    }
  } finally {
    db.close();
    config.close();
  }
});
