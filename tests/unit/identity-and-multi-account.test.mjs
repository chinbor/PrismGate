import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';

function makeStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    read: (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    save: (k, v) => map.set(k, structuredClone(v)),
    raw: map,
  };
}

test('webProvider 持久化已脱敏 cachedIdentity，重启冷启动 webEval 返回 null 时不丢失身份且不落盘明文邮箱', async () => {
  let evalValue = 'ch•••or@example.com';
  const store = makeStore();
  const sdk = webProvider({
    id: 'demo-google',
    webUrl: 'https://demo.example.invalid/',
    pageIdentity: () => null,
    requiredCookies: ['sid'],
    models: () => [],
  });
  const ctx = {
    manifest: { id: 'demo-google', name: 'Demo Google', accountDriver: 'web', capabilities: ['text'] },
    store,
    webEval: async () => evalValue,
  };

  // 1. 首次交互式登录：解析并缓存脱敏身份
  await sdk.syncWebAccount(ctx, {
    profileId: 'prof-1',
    label: '网页账号 1',
    interactive: true,
    cookies: [{ name: 'sid', value: 'ok' }],
    currentUrl: 'https://demo.example.invalid/',
  });

  const stored = store.read('ext-accounts/demo-google');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].cachedIdentity, 'ch•••or@example.com');
  assert.equal(JSON.stringify(stored).includes('chinbor@example.com'), false);

  // 2. 模拟重启后冷启动（webEval passive 模式未打开窗口返回 null）
  evalValue = null;
  const accounts = await sdk.accounts(ctx, 'accounts', { includeIdentity: true });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].identity, 'ch•••or@example.com');
});

test('webProvider 多账号列表返回各自独立的脱敏身份与权益，供概览全量汇总', async () => {
  const store = makeStore({
    'ext-accounts/demo-multi': [
      {
        id: 'acc-1',
        profileId: 'p1',
        label: '网页账号 1',
        cachedIdentity: 'aa•••11@example.com',
        mode: 'web',
        enabled: true,
        status: 'ok',
        session: { token: 't1' },
      },
      {
        id: 'acc-2',
        profileId: 'p2',
        label: '网页账号 2',
        cachedIdentity: 'bb•••22@example.com',
        mode: 'web',
        enabled: true,
        status: 'ok',
        session: { token: 't2' },
      },
    ],
  });
  const sdk = webProvider({
    id: 'demo-multi',
    webUrl: 'https://multi.example.invalid/',
    pageIdentity: () => null,
    readAccountInfo: async (_ctx, { profileId }) =>
      profileId === 'p1'
        ? { tier: 'Pro', metrics: [{ key: 'balance', label: '余额', value: 144.0685, unit: 'CU' }] }
        : { tier: 'Free', metrics: [{ key: 'balance', label: '余额', value: 12.5, unit: 'CU' }] },
    models: () => [],
  });
  const ctx = {
    manifest: { id: 'demo-multi', name: 'Demo Multi', accountDriver: 'web', capabilities: ['text'] },
    store,
    webEval: async () => null,
  };

  const rows = await sdk.accounts(ctx, 'accounts', { includeIdentity: true, includeBenefits: true });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].identity, 'aa•••11@example.com');
  assert.equal(rows[1].identity, 'bb•••22@example.com');
  assert.equal(rows[0].accountInfo?.tier, 'Pro');
  assert.equal(rows[1].accountInfo?.tier, 'Free');
  assert.equal(rows[0].accountInfo?.metrics?.[0]?.value, 144.0685);
  assert.equal(rows[1].accountInfo?.metrics?.[0]?.value, 12.5);
});
