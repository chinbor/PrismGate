import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { instantiate } from '../../packages/plugin-sdk/instantiate.mjs';
import { parseFlowReply } from '../../plugins/flow/index.mjs';

async function setup(id, hooks, ids = ['a']) {
  const plugin = instantiate((await import('../../plugins/' + id + '/index.mjs')).default);
  const accounts = ids.map(profileId => ({
    id: profileId, mode: 'web', profileId, enabled: profileId !== 'disabled',
    session: { cookies: [{ name: 'SAPISID', value: 'offline' }] },
  }));
  const ctx = { ...hooks, store: { read: key => key === 'ext-accounts/' + id ? accounts : undefined } };
  return {
    accounts,
    list: async () => (await plugin.accounts(ctx, 'accounts', { includeBenefits: true })).map(r => r.accountInfo),
  };
}

test('AI Studio 按账号读取等级，忽略促销、脚本、冲突和异源页面', async () => {
  const { list } = await setup('aistudio', {
    webFetch: async (id, url) => {
      if (url.endsWith('ListModels')) throw Error('offline');
      if (url.endsWith('GetAiStudioBenefitTier')) return { ok: true, text: () => id === 'direct' ? '[3]' : '[]' };
      const marker = '<div>当前方案</div><span>Google AI</span><span>Plus</span>';
      return { ok: true, url: id === 'other' ? 'https://example.invalid/' : url,
        text: () => id === 'ad' ? '<script>' + marker + '</script>升级到 Google AI Ultra' : id === 'conflict' ? marker.repeat(2) : marker };
    },
  }, ['direct', 'plan', 'ad', 'conflict', 'other']);
  assert.deepEqual((await list()).map(r => r.tier), ['Google AI Plus', 'Google AI Plus', null, null, null]);
});

test('Flow 独立解析余额、档位和下次刷新，不把新档位推断成免费', () => {
  const read = data => parseFlowReply(JSON.stringify([['wrb.fr', 'nzlxg', JSON.stringify(data)]]), 'nzlxg', '');
  const unknown = read([100, 5, 0, 1, null, 0, [1900000000]]);
  assert.equal(unknown.credits, 100);
  assert.equal(unknown.tier, undefined);
  assert.equal(unknown.refreshAt, 1900000000000);
  assert.equal(read([null, 8]).credits, null);
  assert.equal(read(['0', 8]).tier, undefined);
});

test('Grok 对话模式额度分开，未知不记零，非法上限丢弃', async () => {
  const { list } = await setup('grok', {
    webFetch: async (_, url, init) => {
      if (url.endsWith('/models')) return { ok: false };
      const auto = JSON.parse(init.body).modelName === 'auto';
      return { ok: true, json: () => ({ totalQueries: 10, remainingQueries: auto ? 0 : 12 }) };
    },
  });
  assert.deepEqual((await list())[0].quotas, [{ label: '对话 auto', total: 10, remaining: 0 }]);
});

test('Vids 没有编辑上下文不建文档，已有上下文只读四项额度', async () => {
  const calls = [];
  const { list, accounts } = await setup('vids', {
    webFetch: async (_, url, init) => {
      calls.push(url.split('?')[0]);
      const feature = JSON.parse(init.body)[3];
      return { ok: true, json: () => [[null, [10, null, feature === 205 ? 0 : 8], 2]] };
    },
  });
  await list();
  assert.equal(calls.length, 0);
  Object.assign(accounts[0].session, { apiKey: 'offline', serverToken: 'fixture' });
  const [info] = await list();
  assert.equal(calls.length, 4);
  assert.ok(calls.every(url => url.endsWith('/quotaSummary')));
  assert.equal(info.quotas[0].remaining, 0);
});

test('Muse 仅从已展示的设置用量区读取，不猜测额外额度', async () => {
  const { list } = await setup('muse', {
    webEval: async (_, url, script, opts) => {
      assert.equal(opts.passive, true);
      return vm.runInNewContext(script, { document: { querySelector: () => ({ innerText: '用量\nPro 方案\n已使用 25%\n额外令牌\n已使用 75%' }) } });
    },
  });
  const [info] = await list();
  assert.equal(info.tier, 'Pro 方案');
  assert.equal(info.quotas[0].remaining, 75);
});

test('Gemini 不从功能标记推断套餐或计入本地补充模型，Flow Music 余额和到期日独立', async t => {
  const session = Array(18).fill(null);
  session[17] = [115];
  session[1] = ['gemini-2.5-flash'];
  const gemini = await setup('gemini', {
    webFetch: async (_, url) => ({ ok: true, text: () => url.endsWith('/app') ? '{"SNlM0e":"offline"}'
      : JSON.stringify([['wrb.fr', 'otAQ7b', JSON.stringify(session)]]) }),
  });
  const [info] = await gemini.list();
  assert.equal(info.tier, null);
  assert.equal(info.modelCount, 1);
  t.mock.method(globalThis, 'fetch', async url => url.endsWith('/credits')
    ? Response.json({data:{credits_remaining:0.5, tokens_remaining:0}}) : new Response(null, {status:503}));
  const [music] = await (await setup('flowmusic', {})).list();
  assert.equal(music.credits, 0.5);
  assert.equal(music.tokens, 0);
  assert.equal(music.tier, null);
});

test('Gemini 只承认当前页面唯一可见的套餐徽标，页面无标识不回填', async () => {
  const { list } = await setup('gemini', {
    webFetch: async () => ({ ok: false }),
    webEval: async (id, url, script) => vm.runInNewContext(script, {
      location: new URL(url), document: {
        querySelectorAll: () => (id === 'both' ? ['Pro', 'Ultra'] : ['Plus']).map(innerText =>
          ({ innerText, getClientRects: () => id === 'hidden' ? [] : [{}] })),
      },
    }),
  }, ['current', 'hidden', 'both']);
  assert.deepEqual((await list()).map(info => info.tier), ['Google AI Plus', null, null]);
});

test('切换会话时丢弃在途权益结果，查询失败不回填持久化套餐', async () => {
  const pending = Promise.withResolvers();
  const { accounts, list } = await setup('aistudio', { webFetch: async (_, url) =>
    url.endsWith('GetAiStudioBenefitTier') ? pending.promise : {ok:false} });
  accounts[0].accountInfo = {tier:'旧版套餐', credits:999};
  const original = list();
  accounts[0].sessionRevision = 'new';
  pending.resolve({ok: true, text: () => '[1]'});
  assert.equal((await original)[0], undefined);
  const second = await setup('aistudio', {webFetch: async () => { throw Error('offline'); }});
  second.accounts[0].accountInfo = {tier:'旧版套餐', credits:999};
  const [info] = await second.list();
  assert.equal(info.tier, null);
  assert.equal(info.credits, null);
});
