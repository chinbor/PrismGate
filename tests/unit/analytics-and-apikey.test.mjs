import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { analytics } from '../../packages/gateway/src/analytics.ts';
import { isCodeManifest } from '../../packages/plugin-sdk/validation.mjs';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 0, 2, 12) });
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE jobs(kind, status, model, created, updated, product, failure, owner)');
  return db;
}

test('按本地日期跨年补零，按调用方和滚动窗口统计实际耗时及脱敏错误', (t) => {
  const db = fixture(t);
  const insert = db.prepare("INSERT INTO jobs VALUES ('image', ?, 'm', ?, ?, ?, ?, ?)");
  function add(day, status, seconds, service, failure = null, owner = 'mine') {
    const created = new Date(2026, 0, day, 8).getTime() / 1000;
    insert.run(status, created, created + seconds, service, failure, owner);
  }
  add(0, 'succeeded', 9.125, 'a');
  add(0, 'cancelled', 50, 'b');
  add(2, 'failed', 2, 'a', 'HTTP 429');
  add(2, 'failed', 1, 'b', 'HTTP 429');
  add(2, 'failed', -1, 'c', 'private details');
  add(2, 'running', 100, 'c');
  add(2, 'failed', 100, 'a', 'HTTP 500', 'other');
  add(-2, 'succeeded', 100, 'a');

  const result = analytics(db, 3, 'mine');
  assert.deepEqual(result.daily_series, [
    { date: '2025-12-31', total: 2, succeeded: 1, failed: 0, other: 1 },
    { date: '2026-01-01', total: 0, succeeded: 0, failed: 0, other: 0 },
    { date: '2026-01-02', total: 4, succeeded: 0, failed: 3, other: 1 },
  ]);
  assert.equal(result.summary.cancelled, 1);
  assert.deepEqual(result.latency, { avg_sec: 4.04, p50_sec: 2, p95_sec: 9.13, samples: 3 });
  assert.equal(result.by_gateway.a.avg_duration_sec, 5.56);
  assert.equal(result.by_gateway.b.avg_duration_sec, 1);
  assert.equal(result.by_gateway.c.avg_duration_sec, null);
  assert.deepEqual(result.top_errors, [
    { error: 'HTTP 429', count: 2 },
    { error: '任务失败', count: 1 },
  ]);
});

test('空库仅返回零计数与空耗时，长窗口日图最多 90 天', (t) => {
  const db = fixture(t);
  const result = analytics(db, 365);
  assert.equal(result.daily_series.length, 90);
  assert.equal(result.daily_series.at(-1).date, '2026-01-02');
  assert.ok(result.daily_series.every((day) => day.total === 0));
  assert.deepEqual(result.latency, { avg_sec: null, p50_sec: null, p95_sec: null, samples: 0 });
  assert.deepEqual(result.by_gateway, {});
  assert.deepEqual(result.top_errors, []);
  assert.equal(result.summary.total, 0);
});

test('历史任务支持缺失更新时间和零秒耗时，P95 排除最高的一个离群值', (t) => {
  const db = fixture(t);
  db.exec('CREATE TABLE v1_tasks(kind, status, model, created_at, service, failover)');
  const now = Date.now() / 1000;
  db.prepare("INSERT INTO v1_tasks VALUES ('text','succeeded','m',?,'a',1)").run(now);
  assert.equal(analytics(db, 1, undefined, true).latency.samples, 0);
  db.exec('ALTER TABLE v1_tasks ADD COLUMN updated_at');
  const insert = db.prepare("INSERT INTO v1_tasks VALUES ('text','succeeded','m',?,'a',0,?)");
  for (let i = 0; i < 20; i++) insert.run(now - 100, now - 100 + i);
  const result = analytics(db, 1, undefined, true);
  assert.equal(result.failover_succeeded, 1);
  assert.equal(result.daily_series[0].total, 21);
  assert.deepEqual(result.latency, { avg_sec: 9.5, p50_sec: 9, p95_sec: 18, samples: 20 });
});

for (const accountDriver of ['api-key', 'web+api-key', 'web']) {
  test(accountDriver + ' 代码插件按声明开放登录方式', async () => {
    const id = 'demo';
    const manifest = { id, adapter: id, entry: 'index.mjs', service: id, accountDriver, capabilities: ['text'] };
    assert.equal(isCodeManifest(manifest), true);
    assert.equal(isCodeManifest({ ...manifest, entry: '../index.mjs' }), false);
    const data = new Map();
    const ctx = { manifest, store: { read: (key) => data.get(key), save: (key, value) => data.set(key, value) } };
    const provider = webProvider({ id, defaultUrl: 'https://example.invalid/v1' });
    assert.equal((await provider.status(ctx)).supportsWebAuth, accountDriver !== 'api-key');
    const login = () => provider.accounts(ctx, 'login', { label: 'test', apiKey: 'fake-key' });
    if (accountDriver === 'web') {
      await assert.rejects(login, /仅支持网页登录/);
      return;
    }
    assert.equal((await login()).status, 'success');
    const [keyAccount] = await provider.accounts(ctx, 'accounts', { includeBenefits: true });
    assert.equal(keyAccount.quotaSyncSupported, false);
    assert.equal(data.get('ext-accounts/demo')[0].apiKey, 'fake-key');
    const status = await provider.status(ctx);
    assert.equal(status.running, true);
    assert.ok(!JSON.stringify(status).includes('fake-key'));
  });
}
