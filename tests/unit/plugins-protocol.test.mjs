import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');

test('AI Studio 分帧图片、语音及异常结果', async () => {
  const { decodeStudio } = await import('../../plugins/aistudio/index.mjs');
  const frame = (parts) => [[[[parts]]]];
  const raw = (parts) => JSON.stringify([[frame(parts)]]);
  const image = decodeStudio(raw([[null, null, ['image/png', 'AQID']]]), 'image');
  assert.equal(image.body.data[0].url, 'data:image/png;base64,AQID');
  const speech = decodeStudio(
    raw([
      [null, null, ['audio/L16;rate=16000', 'AQI=']],
      [null, null, ['audio/L16;rate=16000', 'AwQ=']],
    ]),
    'speech',
  );
  const bytes = Buffer.from(speech.audio, 'base64');
  assert.equal(speech.content_type, 'audio/wav');
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.deepEqual([...bytes.subarray(44)], [1, 2, 3, 4]);
  assert.throws(() => decodeStudio(raw([[null, 'no image']]), 'image'));
  assert.throws(() => decodeStudio('<html>error</html>', 'chat'));
  assert.equal(decodeStudio(raw([[null, 'hello']]), 'chat').text, 'hello');
});

test('FlowMusic 音乐任务等待音轨可用，轮询不会再次提交', async (t) => {
  const { default: factory } = await import('../../plugins/flowmusic/index.mjs');
  const { buildCookieHeader } = await import('../../packages/plugin-sdk/web-provider.mjs');
  const provider = factory({ webProvider: (spec) => spec, buildCookieHeader });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requests.push(new URL(url).pathname);
    if (url.endsWith('/conversation')) return Response.json({ clip_ids: ['track'] });
    return Response.json({
      clips: requests.length < 3 ? [] : [{ id: 'track', audio_url: 'https://example.invalid/song' }],
    });
  });
  const args = {
    account: { session: { access_token: 'demo' } },
    kind: 'audio',
    model: 'lyria-4',
    body: { prompt: 'demo' },
  };
  const start = await provider.execute({}, args);
  assert.equal(start.state, 'processing');
  const poll = await provider.execute({}, { ...args, task: 'local', remote: start.remote, body: undefined });
  assert.equal(poll.state, 'succeeded');
  assert.deepEqual(poll.body.audios, ['https://example.invalid/song']);
  assert.deepEqual(requests, ['/__api/conversation', '/__api/clips', '/__api/clips']);
});

test('Vids 初始化解析、视频轮询与语音下载', async (t) => {
  const { default: factory } = await import('../../plugins/vids/index.mjs');
  const { buildCookieHeader, buildSapisidAuth } = await import('../../packages/plugin-sdk/web-provider.mjs');
  const provider = factory({ webProvider: (spec) => spec, buildCookieHeader, buildSapisidAuth });
  let saved = null;
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    const s = String(url);
    if (s.includes('docs.google.com/videos/d/demo')) {
      return new Response(
        '<script>_docs_flag_initialData = {"docs-api-keys":{"espresso_api_key":"k1"},"docs-est":"tok1"};</script>',
      );
    }
    if (s.includes('/v1/genai/generate')) {
      return Response.json(['operations/op-vids-1']);
    }
    if (s.includes('/v1/operations/op-vids-1')) {
      polls++;
      if (polls === 1) return Response.json(['op-vids-1', null, false]);
      return Response.json([
        'op-vids-1',
        null,
        true,
        [null, null, null, null, 'https://example.invalid/vids.mp4', 1280, 720],
      ]);
    }
    if (s === 'https://example.invalid/voice.wav') {
      return new Response(Buffer.from('RIFFdemo'));
    }
    throw Error('unexpected url: ' + s);
  });
  const baseArgs = {
    account: {
      session: {
        cookies: [{ name: 'SAPISID', value: 'sapi-demo' }],
        editorUrl: 'https://docs.google.com/videos/d/demo/edit',
      },
    },
    saveSession: (patch) => {
      saved = patch;
    },
  };
  const start = await provider.execute(
    {},
    { ...baseArgs, kind: 'video', model: 'vids-video', body: { prompt: 'hi' } },
  );
  assert.equal(saved?.apiKey, 'k1');
  assert.equal(start.state, 'processing');
  assert.equal(start.remote, 'op-vids-1');
  const mid = await provider.execute(
    {},
    {
      ...baseArgs,
      account: { session: { ...baseArgs.account.session, ...saved } },
      kind: 'video',
      model: 'vids-video',
      task: 'local',
      remote: start.remote,
    },
  );
  assert.equal(mid.state, 'processing');
  const done = await provider.execute(
    {},
    {
      ...baseArgs,
      account: { session: { ...baseArgs.account.session, ...saved } },
      kind: 'video',
      model: 'vids-video',
      task: 'local',
      remote: start.remote,
    },
  );
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(done.body.videos, ['https://example.invalid/vids.mp4']);
});

test('Grok NDJSON 对话、流式、生图与生视频解析', async () => {
  const { default: factory } = await import('../../plugins/grok/index.mjs');
  const provider = factory({ webProvider: (spec) => spec });
  const ndjson = [
    JSON.stringify({ result: { response: { token: 'hello ' } } }),
    JSON.stringify({
      result: {
        response: {
          modelResponse: { message: 'hello grok', generatedImageUrls: ['img/a.png'] },
          streamingVideoGenerationResponse: { videoUrl: 'vid/b.mp4' },
        },
      },
    }),
  ].join('\n');
  const ctx = {
    webFetch: async () => ({ ok: true, status: 200, text: () => ndjson }),
  };
  const base = { account: { profileId: 'p1' }, body: { prompt: 'demo' } };
  const chat = await provider.execute(ctx, { ...base, kind: 'chat', model: 'grok-chat-auto' });
  assert.equal(chat.body.choices[0].message.content, 'hello grok');
  const stream = await provider.execute(ctx, {
    ...base,
    kind: 'chat',
    model: 'grok-chat-auto',
    body: { prompt: 'demo', stream: true },
  });
  assert.ok(stream.chunks.some((c) => c.includes('hello grok')));
  const img = await provider.execute(ctx, { ...base, kind: 'image', model: 'grok-imagine-image' });
  assert.deepEqual(img.body.images, ['https://assets.grok.com/img/a.png']);
  const vid = await provider.execute(ctx, { ...base, kind: 'video', model: 'grok-imagine-video' });
  assert.deepEqual(vid.body.videos, ['https://assets.grok.com/vid/b.mp4']);
});

test('Muse 隔离页面文本、图片与视频结果处理', async () => {
  const { default: factory } = await import('../../plugins/muse/index.mjs');
  const provider = factory({ webProvider: (spec) => spec });
  const ctx = {
    webEval: async () => ({
      text: 'muse reply',
      images: ['https://example.invalid/muse.png'],
      videos: ['https://example.invalid/muse.mp4'],
    }),
  };
  const base = { account: { profileId: 'p1' }, body: { prompt: 'demo' } };
  const chat = await provider.execute(ctx, { ...base, kind: 'chat', model: 'muse-spark' });
  assert.equal(chat.body.choices[0].message.content, 'muse reply');
  const img = await provider.execute(ctx, { ...base, kind: 'image', model: 'muse-image' });
  assert.deepEqual(img.body.images, ['https://example.invalid/muse.png']);
  const vid = await provider.execute(ctx, { ...base, kind: 'video', model: 'muse-video' });
  assert.deepEqual(vid.body.videos, ['https://example.invalid/muse.mp4']);
});

test('Gemini 网页对话、生图与 TTS 朗读解析', async () => {
  const { default: factory } = await import('../../plugins/gemini/index.mjs');
  const provider = factory({ webProvider: (spec) => spec });
  const bootHtml = '"SNlM0e":"at-1","cfb2h":"bl-1","FdrFJe":"fsid-1","TuX5cc":"zh-CN"';
  const ctx = {
    webFetch: async (_pid, url) => {
      if (url === 'https://gemini.google.com/app') {
        return { ok: true, status: 200, text: () => bootHtml };
      }
      if (url.includes('rpcids=XqA3Ic')) {
        const inner = JSON.stringify([Buffer.from('mp3-bytes').toString('base64')]);
        return { ok: true, status: 200, text: () => ")]}'\n" + JSON.stringify([['wrb.fr', 'XqA3Ic', inner]]) };
      }
      const inner = JSON.stringify([
        null,
        null,
        null,
        null,
        [[null, ['gemini answer', 'https://lh3.googleusercontent.com/gg-dl/demo-img']]],
      ]);
      return { ok: true, status: 200, text: () => ")]}'\n" + JSON.stringify([['wrb.fr', null, inner]]) };
    },
  };
  const base = { account: { profileId: 'p1' }, body: { prompt: 'demo' } };
  const chat = await provider.execute(ctx, { ...base, kind: 'chat', model: 'gemini-2.5-pro' });
  assert.equal(chat.body.choices[0].message.content, 'gemini answer');
  const img = await provider.execute(ctx, { ...base, kind: 'image', model: 'gemini-3.1-flash-image' });
  assert.deepEqual(img.body.images, ['https://lh3.googleusercontent.com/gg-dl/demo-img']);
  const tts = await provider.execute(ctx, {
    ...base,
    kind: 'speech',
    model: 'gemini-tts',
    body: { input: '你好' },
  });
  assert.equal(tts.content_type, 'audio/mpeg');
  assert.equal(Buffer.from(tts.audio, 'base64').toString(), 'mp3-bytes');
});

test('MCP text_to_speech 调用语音接口并落盘', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-tts-'));
  const savePath = join(dir, 'out.mp3');
  const srv = createServer((req, res) => {
    if (req.url === '/v1/audio/speech' && req.headers.authorization === 'Bearer k-tts') {
      return res.writeHead(200, { 'content-type': 'audio/mpeg' }).end(Buffer.from('ID3-audio'));
    }
    res.writeHead(404).end();
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  t.after(() => {
    srv.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const mcp = spawn(process.execPath, [join(desktopDir, 'mcp.mjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: { ...process.env, GM_BASE_URL: `http://127.0.0.1:${srv.address().port}`, GM_API_KEY: 'k-tts' },
  });
  let out = '';
  mcp.stdout.on('data', (d) => (out += d));
  const done = once(mcp, 'close');
  mcp.stdin.end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'text_to_speech', arguments: { prompt: 'hello', save_path: savePath } },
    }) + '\n',
  );
  await done;
  const payload = JSON.parse(JSON.parse(out.trim()).result.content[0].text);
  assert.equal(payload.status, 'succeeded');
  assert.deepEqual(payload.local_files, [savePath]);
  assert.equal(readFileSync(savePath, 'utf8'), 'ID3-audio');
});

test('AI Studio 旧账号按隔离页面识别，拒绝异源、歧义和明文身份', async () => {
  const { runInNewContext } = await import('node:vm');
  const { instantiate } = await import('../../packages/plugin-sdk/instantiate.mjs');
  const studio = instantiate((await import('../../plugins/aistudio/index.mjs')).default);
  const ids = ['one', 'two', 'wrong', 'ambiguous', 'raw', 'disabled'];
  const visits = [];
  const ctx = {
    store: { read: () => ids.map(id => ({ id, profileId: id, mode: 'web', label: '网页账号 ' + id, enabled: id !== 'disabled' })) },
    webEval: async (id, url, script, options) => {
      visits.push(id);
      if (id === 'raw') return 'private@example.invalid';
      const source = id === 'wrong' ? 'https://accounts.google.com' : new URL(url).origin;
      const label = id === 'one' ? 'alice@example.invalid' : 'bravo@example.invalid';
      return runInNewContext(script, {
        location: { origin: source },
        window: { WIZ_global_data: { oPEP7c: id === 'ambiguous' ? 'other@example.invalid' : undefined } },
        document: { querySelectorAll: () => [{
          getClientRects: () => [1], closest: () => null,
          getAttribute: attr => attr === 'aria-label' ? 'Google Account: Demo (' + label + ')' : null,
        }] },
      });
    },
  };
  await studio.accounts(ctx, 'accounts');
  assert.equal(visits.length, 0);
  const rows = await studio.accounts(ctx, 'accounts', { includeIdentity: true });
  assert.deepEqual(rows.map(r => r.identity), ['al•••ce@example.invalid','br•••vo@example.invalid',null,null,null,undefined]);
  assert.doesNotMatch(JSON.stringify(rows), /alice|bravo|other@|private@/);
  assert.deepEqual(visits, ids.slice(0, 5));
  const args = { id: 'one', profileId: 'one', masked: rows[0].identity };
  assert.equal(await studio.accounts(ctx, 'revealIdentity', args), 'alice@example.invalid');
  await assert.rejects(studio.accounts(ctx, 'revealIdentity', { ...args, profileId: 'two' }));
  await assert.rejects(studio.accounts(ctx, 'revealIdentity', { ...args, masked: rows[1].identity }));
  assert.equal((await studio.accounts(ctx, 'accounts', {includeIdentity:true}))[0].identity, args.masked);
});

test('Flow 派发前核对同一账号、隔离窗口和会话版本，失配不得执行或切换账号', async () => {
  const { instantiate } = await import('../../packages/plugin-sdk/instantiate.mjs');
  const flow = instantiate((await import('../../plugins/flow/index.mjs')).default);
  const db = new Map();
  let calls = 0;
  const ctx = { store: { read: k => db.get(k), save: (k,v) => db.set(k,v) },
    webEval: async () => { calls++; throw Error('unexpected web call'); } };
  const login = profileId => flow.syncWebAccount(ctx, { profileId, cookies: [{ name: 'SAPISID', value: 'offline' }] });
  await login('first');
  await login('second');
  const [a,b] = await flow.accounts(ctx, 'accounts');
  const ep = flow.endpoint(ctx, { accountId: a.id });
  assert.ok(ep.revision);
  assert.equal(a.sessionRevision, undefined);
  const req = { kind: 'image', model: 'nano-banana-2.1', body: { prompt: 'offline' },
    accountId: a.id, profileId: ep.profileId, webRevision: ep.revision };
  for (const change of [{ accountId:b.id }, { profileId:b.profileId }, { webRevision:'stale' }])
    assert.equal((await flow.execute(ctx, {...req, ...change})).body.code, 'WEB_SESSION_CHANGED');
  await login('first');
  assert.notEqual(flow.endpoint(ctx, { accountId:a.id }).revision, ep.revision);
  assert.equal((await flow.execute(ctx, req)).body.code, 'WEB_SESSION_CHANGED');
  assert.equal(calls, 0);
});

test('插件登录仅接受产品回跳，权益按账号隔离，刷新失败不沿用旧余额或启用禁用账号', async () => {
  const { instantiate } = await import('../../packages/plugin-sdk/instantiate.mjs');
  const flow = instantiate((await import('../../plugins/flow/index.mjs')).default);
  const data = new Map();
  let broken = false;
  const ctx = {
    store: { read: k => data.get(k), save: (k, v) => data.set(k, v) },
    webEval: async id => ({
      status: 200,
      text: JSON.stringify([['wrb.fr', 'nzlxg', JSON.stringify(broken ? [999, 10] : [id === 'first' ? 0 : 45])]]),
    }),
  };
  const sync = (profileId, currentUrl = 'https://flow.google.com/projects') =>
    flow.syncWebAccount(ctx, { profileId, currentUrl, interactive: true, label: profileId,
      cookies: [{ name: 'SAPISID', value: 'offline-session' }] });
  await assert.rejects(sync('first', 'https://accounts.google.com/'), /返回产品/);
  assert.equal(data.size, 0);
  assert.equal((await sync('first')).closeLogin, true);
  await sync('second');
  const list = () => flow.accounts(ctx, 'accounts');
  const before = await list();
  assert.deepEqual(before.map(a => a.accountInfo.credits), [0, 45]);
  assert.doesNotMatch(JSON.stringify(before), /offline-session/);
  await flow.accounts(ctx, 'toggleAccount', { id: before[1].id, enabled: false });
  broken = true;
  await sync('second');
  const after = await list();
  assert.equal(after[1].enabled, false);
  assert.deepEqual(after.map(a => a.accountInfo.credits), [0, null]);
});

test('Flow Music 仅同步订阅档位，不将登录会话过期时间当成会员期限', async t => {
  const { instantiate } = await import('../../packages/plugin-sdk/instantiate.mjs');
  const plugin = instantiate((await import('../../plugins/flowmusic/index.mjs')).default);
  const db = new Map();
  const ctx = { store: { read: k => db.get(k), save: (k, v) => db.set(k, v) } };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: { subscription_tier: 'pro' } }));
  await plugin.syncWebAccount(ctx, { profileId: 'music', currentUrl: plugin.webAuthConfig().webUrl,
    interactive: true, cookies: [{ name: 'sb-demo-auth-token',
      value: JSON.stringify({ access_token: 'offline', expires_at: 1900000000 }) }] });
  assert.equal(fetch.mock.callCount(), 2);
  const [account] = await plugin.accounts(ctx, 'accounts');
  assert.equal(account.accountInfo.tier, 'pro');
  assert.equal(account.accountInfo.expiresAt, null);
  assert.equal(account.accountInfo.credits, null);
  fetch.mock.mockImplementation(async url => url.endsWith('/models')
    ? Response.json({ models: [{ id: 'premium-only', paid_tiers_only: true }] })
    : new Response(null, { status: 503 }));
  const unavailable = await plugin.models(ctx);
  assert.ok(unavailable.every(m => m.offline));
  fetch.mock.mockImplementation(async () => Response.json({ data: {
    subscription_tier: 'pro', subscription_expires_at: '2027-02-01T00:00:00Z',
  } }));
  await plugin.syncWebAccount(ctx, { profileId: 'music', refreshInfo: true,
    cookies: [{ name: 'sb-demo-auth-token', value: JSON.stringify({ access_token: 'offline' }) }] });
  assert.equal((await plugin.accounts(ctx, 'accounts'))[0].accountInfo.expiresAt, Date.UTC(2027, 1, 1));
});

test('webProvider 按账号动态发现模型、缓存且失败不回退写死清单', async () => {
  const { webProvider } = await import('../../packages/plugin-sdk/web-provider.mjs');
  const db = new Map();
  let calls = 0;
  const plugin = webProvider({
    id: 'demo-tier',
    webUrl: 'https://example.invalid/',
    requiredCookies: [],
    async discoverModels(_ctx, acc) {
      calls++;
      if (acc.label === 'pro') return [{ id: 'model-ultra', category: 'text' }];
      throw Error('upstream unavailable');
    },
    async models() {
      return [{ id: 'model-free-fallback', category: 'text' }];
    },
    async execute() {
      return { status: 200, body: {} };
    },
  });
  const ctx = {
    manifest: { id: 'demo-tier', service: 'demo-tier', capabilities: ['text'] },
    store: {
      read: (k) => db.get(k),
      save: (k, v) => db.set(k, v),
    },
  };
  await plugin.syncWebAccount(ctx, { profileId: 'p-pro', label: 'pro', cookies: [] });
  await plugin.syncWebAccount(ctx, { profileId: 'p-free', label: 'free', cookies: [] });

  const first = await plugin.models(ctx);
  assert.equal(calls, 2);
  assert.ok(first.some((m) => m.id === 'model-ultra' && m.source === 'live'));
  assert.ok(!first.some((m) => m.id === 'model-free-fallback'));

  // 缓存期内 pro 账号不再重复请求上游，失败账号不缓存并再次尝试
  const cached = await plugin.models(ctx);
  assert.equal(calls, 3);
  assert.ok(cached.some((m) => m.id === 'model-ultra' && m.source === 'cached'));

  // 强制刷新会重新请求所有账号
  await plugin.refreshModels(ctx);
  assert.equal(calls, 5);
});

test('AI Studio 动态提取 WIu0Nc API Key 并透传到目录与生成请求，按权益过滤模型且不回退写死清单', async () => {
  const { default: factory, extractStudioApiKey, studioModels } = await import('../../plugins/aistudio/index.mjs');
  const { buildSapisidAuth } = await import('../../packages/plugin-sdk/web-provider.mjs');
  const keyA = 'AIzaSyDemoKeyAlpha123456789012345678901';
  const keyB = 'AIzaSyDemoKeyBravo123456789012345678902';
  assert.equal(extractStudioApiKey(`{"PeqOqb":"AIzaSyWrongKey123456789012345678901234","WIu0Nc":"${keyA}"}`), keyA);
  assert.equal(extractStudioApiKey('<html>no key</html>'), '');

  const row = (name, methods, modes, flag95) => {
    const r = [];
    r[0] = name;
    r[7] = methods;
    if (modes !== undefined) r[82] = modes;
    if (flag95 !== undefined) r[95] = flag95;
    return r;
  };
  const payload = [[
    row('models/gemini-helium', ['generateContent']),
    row('models/gemini-3.1-flash-lite-image', ['generateContent'], null),
    row('models/gemini-3.8-flash-tts', ['generateContent'], null),
    row('models/gemma-4-31b-it', ['generateContent']),
    row('models/gemini-3.1-pro-preview', ['generateContent'], [1, 3]),
    row('models/gemini-4-neon', ['generateContent'], [1, 3], 1),
    row('models/lyria-4', ['generateContent'], [1, 3], 1),
    row('models/gemini-4-carbon', ['generateContent'], [1, 4], 1),
    row('models/gemini-4-live', ['bidiGenerateContent'], [1]),
  ]];
  // Free / Plus(tier=3) 仅返回无付费门槛模型
  assert.deepEqual(
    studioModels(payload, [null, null, 0]).map((m) => [m.id, m.category]),
    [
      ['gemini-helium', 'text'],
      ['gemini-3.1-flash-lite-image', 'image'],
      ['gemini-3.8-flash-tts', 'speech'],
      ['gemma-4-31b-it', 'text'],
    ],
  );
  assert.equal(studioModels(payload, [3, null, 1]).length, 4);
  // Pro(tier=1, active=1) 解锁 m=3 及 flag95 模型（不含 Ultra 专属 m=4）
  const proIds = studioModels(payload, [1, null, 1]).map((m) => m.id);
  assert.ok(proIds.includes('gemini-3.1-pro-preview'));
  assert.ok(proIds.includes('gemini-4-neon'));
  assert.ok(proIds.includes('lyria-4'));
  assert.ok(!proIds.includes('gemini-4-carbon'));
  // Ultra(tier=2, active=1) 解锁全部符合 generateContent 的模型
  const ultraIds = studioModels(payload, [2, null, 1]).map((m) => m.id);
  assert.ok(ultraIds.includes('gemini-4-carbon'));
  assert.ok(!ultraIds.includes('gemini-4-live'));

  // 模拟首次 key 失效 403 -> 自动刷新 keyB 重试成功
  const provider = factory({ webProvider: (spec) => spec, buildSapisidAuth });
  let homeHits = 0;
  const seenKeys = [];
  const ctx = {
    webFetch: async (_pid, url, init = {}) => {
      if (url === 'https://aistudio.google.com/') {
        homeHits++;
        const k = homeHits === 1 ? keyA : keyB;
        return { ok: true, status: 200, text: () => `{"WIu0Nc":"${k}"}` };
      }
      const sentKey = init.headers?.['x-goog-api-key'] || '';
      seenKeys.push([url.split('/').pop(), sentKey]);
      if (sentKey !== keyB) return { ok: false, status: 403, text: () => '[7,"blocked"]' };
      if (url.endsWith('/GetAiStudioBenefitTier')) return { ok: true, status: 200, text: () => '[null,null,0]' };
      if (url.endsWith('/ListModels')) return { ok: true, status: 200, text: () => ")]}'\n" + JSON.stringify(payload) };
      return { ok: false, status: 404, text: () => '' };
    },
  };
  const account = { profileId: 'p-as', session: { cookies: [{ name: 'SAPISID', value: 'demo' }] } };
  const discovered = await provider.discoverModels(ctx, account);
  assert.equal(discovered.length, 4);
  assert.ok(seenKeys.some(([m, k]) => m === 'ListModels' && k === keyB));
});

test('Gemini otAQ7b 解析结构化模型目录并动态传递模型选择头，失败返回空数组', async () => {
  const { default: factory, parseGeminiModels } = await import('../../plugins/gemini/index.mjs');
  const parsed = Array(25).fill(null);
  parsed[15] = [
    ['8c46e95b1a07cecc', 'Auto', 'Adapts to your needs', [1], 2, null, [], false, '', 1, 'Auto'],
    ['56fdd199312815e2', 'Helium', 'Helium', [1], 2, null, [], true, 'Helium4p0', 20, 'Helium'],
  ];
  const { models, headers } = parseGeminiModels(parsed);
  assert.deepEqual(models, [
    { id: 'gemini-auto', title: 'Auto', category: 'text' },
    { id: 'gemini-helium-4.0', title: 'Helium', category: 'text' },
  ]);
  assert.equal(headers.get('gemini-auto'), '[1,null,null,null,"8c46e95b1a07cecc",null,null,0,[4]]');
  assert.equal(headers.get('gemini-helium-4.0'), '[1,null,null,null,"56fdd199312815e2",null,null,0,[4]]');

  const provider = factory({ webProvider: (spec) => spec });
  let capturedModelHeader = '';
  const ctx = {
    webFetch: async (_pid, url, init = {}) => {
      if (url === 'https://gemini.google.com/app') {
        return { ok: true, status: 200, text: () => '"SNlM0e":"at-1","cfb2h":"bl-1","FdrFJe":"fsid-1","TuX5cc":"zh-CN"' };
      }
      if (url.includes('rpcids=otAQ7b')) {
        assert.ok(url.includes('hl=en'));
        return { ok: true, status: 200, text: () => ")]}'\n" + JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(parsed)]]) };
      }
      capturedModelHeader = init.headers?.['x-goog-ext-525001261-jspb'] || '';
      const inner = JSON.stringify([null, null, null, null, [[null, ['helium reply']]]]);
      return { ok: true, status: 200, text: () => ")]}'\n" + JSON.stringify([['wrb.fr', null, inner]]) };
    },
  };
  const account = { profileId: 'p-gem' };
  const discovered = await provider.discoverModels(ctx, account);
  assert.deepEqual(discovered.map((m) => m.id), ['gemini-auto', 'gemini-helium-4.0']);

  const chat = await provider.execute(ctx, { account, kind: 'chat', model: 'gemini-helium-4.0', body: { prompt: 'hi' } });
  assert.equal(chat.body.choices[0].message.content, 'helium reply');
  assert.equal(capturedModelHeader, '[1,null,null,null,"56fdd199312815e2",null,null,0,[4]]');

  // 上游无模型时诚实返回空数组，不写死默认列表
  assert.deepEqual(parseGeminiModels([1, [false], false]).models, []);
});
