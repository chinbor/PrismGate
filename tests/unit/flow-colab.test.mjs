import test from 'node:test';
import assert from 'node:assert/strict';

function makeFlowWrbResponse(rpcId, payload) {
  return ")]}'\n" + JSON.stringify([['wrb.fr', rpcId, JSON.stringify(payload)]]);
}

function makeUuid(n) {
  const hex = n.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

test('Flow 按 account.id + projectId + sha256 严格隔离参考图 L1 缓存', async () => {
  const { default: factory, parseFlowReply } = await import('../../plugins/flow/index.mjs');
  const provider = factory({ webProvider: (spec) => spec });

  const projectId = makeUuid(999);
  const imgA = 'data:image/png;base64,' + Buffer.from('same-image-bytes').toString('base64');

  let uploadCalls = 0;
  let lastGenScript = '';
  const evalLog = [];

  const ctx = {
    async webEval(profileId, _url, script) {
      evalLog.push({ profileId, script });
      if (script.includes('"maseQ"')) {
        uploadCalls += 1;
        return {
          status: 200,
          text: makeFlowWrbResponse('maseQ', [makeUuid(uploadCalls)]),
        };
      }
      if (script.includes('"ogiZ0b"')) {
        lastGenScript = script;
        return {
          status: 200,
          text: makeFlowWrbResponse('ogiZ0b', ['https://flow-content.google/image/out.png']),
        };
      }
      throw Error('unexpected script');
    },
  };

  // 同账号 acc-1 第一次上传 imgA：触发 maseQ
  const res1 = await provider.execute(ctx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: { id: 'acc-1', profileId: 'prof-1', session: { projectId } },
    body: { prompt: 'draw cat', images: [imgA] },
  });
  assert.equal(res1.status, 200);
  assert.equal(uploadCalls, 1);
  assert.ok(lastGenScript.includes(makeUuid(1)));

  // 同账号 acc-1 同项目同图第二次调用：命中缓存，不重复上传
  const res2 = await provider.execute(ctx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: { id: 'acc-1', profileId: 'prof-1', session: { projectId } },
    body: { prompt: 'draw dog', images: [imgA] },
  });
  assert.equal(res2.status, 200);
  assert.equal(uploadCalls, 1);
  assert.ok(lastGenScript.includes(makeUuid(1)));

  // 不同账号 acc-2 同图同项目：绝不共享 acc-1 的 mediaId，必须重新上传
  const res3 = await provider.execute(ctx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: { id: 'acc-2', profileId: 'prof-1', session: { projectId } },
    body: { prompt: 'draw bird', images: [imgA] },
  });
  assert.equal(res3.status, 200);
  assert.equal(uploadCalls, 2);
  assert.ok(lastGenScript.includes(makeUuid(2)));
  assert.ok(!lastGenScript.includes(makeUuid(1)));

  // parseFlowReply 导出签名与行为保持兼容
  const parsed = parseFlowReply(makeFlowWrbResponse('nzlxg', [120]), 'nzlxg', '');
  assert.equal(parsed.credits, 120);
});

test('Flow 支持并行上传多张参考图并保持 L1 缓存 64 条 FIFO 淘汰', async () => {
  const { default: factory } = await import('../../plugins/flow/index.mjs');
  const provider = factory({ webProvider: (spec) => spec });
  const projectId = makeUuid(888);

  // 1) 验证多图并行上传 (Promise.all)：3 张图同时进入 maseQ 才统一放行
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers = [];
  let seq = 0;
  let lastGenScript = '';

  const parallelCtx = {
    async webEval(_pid, _url, script) {
      if (script.includes('"maseQ"')) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const mediaId = makeUuid(++seq);
        await new Promise((resolve) => resolvers.push(resolve));
        inFlight -= 1;
        return { status: 200, text: makeFlowWrbResponse('maseQ', [mediaId]) };
      }
      lastGenScript = script;
      return {
        status: 200,
        text: makeFlowWrbResponse('ogiZ0b', ['https://flow-content.google/image/multi.png']),
      };
    },
  };

  const imgs = [1, 2, 3].map((i) => 'data:image/png;base64,' + Buffer.from(`img-${i}`).toString('base64'));
  const pending = provider.execute(parallelCtx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: { id: 'acc-p', profileId: 'prof-p', session: { projectId } },
    body: { prompt: 'combine 3', images: imgs },
  });

  // 等待 3 个 maseQ 上传全部并发发起
  for (let i = 0; i < 20 && resolvers.length < 3; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(maxInFlight, 3);
  while (resolvers.length) resolvers.shift()();
  const multiRes = await pending;
  assert.equal(multiRes.status, 200);
  assert.ok(lastGenScript.includes(makeUuid(1)));
  assert.ok(lastGenScript.includes(makeUuid(2)));
  assert.ok(lastGenScript.includes(makeUuid(3)));

  // 2) 验证 64 条 FIFO 淘汰
  const providerFifo = factory({ webProvider: (spec) => spec });
  let fifoUploads = 0;
  const fifoCtx = {
    async webEval(_pid, _url, script) {
      if (script.includes('"maseQ"')) {
        fifoUploads += 1;
        return { status: 200, text: makeFlowWrbResponse('maseQ', [makeUuid(1000 + fifoUploads)]) };
      }
      return {
        status: 200,
        text: makeFlowWrbResponse('ogiZ0b', ['https://flow-content.google/image/fifo.png']),
      };
    },
  };

  const acc = { id: 'acc-fifo', profileId: 'prof-fifo', session: { projectId } };
  const makeImg = (idx) => 'data:image/png;base64,' + Buffer.from(`fifo-${idx}`).toString('base64');

  // 填满 64 条（按 4 张/批共 16 批）
  for (let batch = 0; batch < 16; batch++) {
    await providerFifo.execute(fifoCtx, {
      kind: 'image',
      model: 'gemini-3.1-flash-image',
      account: acc,
      body: {
        prompt: 'fill',
        images: [0, 1, 2, 3].map((offset) => makeImg(batch * 4 + offset)),
      },
    });
  }
  assert.equal(fifoUploads, 64);

  // 再次读取第 0 条：仍在缓存中（且 FIFO 不会刷新其顺序）
  await providerFifo.execute(fifoCtx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: acc,
    body: { prompt: 'hit-0', images: [makeImg(0)] },
  });
  assert.equal(fifoUploads, 64);

  // 插入第 65 条（idx=64），触发 FIFO 淘汰最先插入的 idx=0
  await providerFifo.execute(fifoCtx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: acc,
    body: { prompt: 'evict-0', images: [makeImg(64)] },
  });
  assert.equal(fifoUploads, 65);

  // 验证 idx=1 仍命中缓存，idx=0 已被淘汰需要重新上传
  await providerFifo.execute(fifoCtx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: acc,
    body: { prompt: 'hit-1', images: [makeImg(1)] },
  });
  assert.equal(fifoUploads, 65);

  await providerFifo.execute(fifoCtx, {
    kind: 'image',
    model: 'gemini-3.1-flash-image',
    account: acc,
    body: { prompt: 'miss-0', images: [makeImg(0)] },
  });
  assert.equal(fifoUploads, 66);
});
