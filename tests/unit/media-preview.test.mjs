import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fetchMediaPreview } from '../../desktop/src/media-preview.ts';

const url = 'https://media.example/sample.png';
const denied = { error: '媒体地址不可访问或下载失败' };
const publicIP = { address: '93.184.216.34', family: 4 };

// 模拟 HTTPS 客户端实际调用的 socket lookup，每一跳都必须先通过地址校验。
function offline(responses = [], addresses = () => [publicIP]) {
  const requests = [], resolved = [], streams = [];
  const dependencies = {
    lookup(name, options, done) {
      assert.deepEqual(options, { all: true });
      done(null, addresses(name));
    },
    get(target, options, respond) {
      const request = new EventEmitter();
      requests.push(target.href);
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
    requests, resolved, streams,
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
