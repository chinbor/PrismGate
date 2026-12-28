import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { _electron } from 'playwright-core';
import { setTimeout as wait } from 'node:timers/promises';
test('桌面隔离、交互、关窗重连与持久化', async () => {
  const home = mkdtempSync(join(tmpdir(), 'Prism 测试 '));
  const mock = createServer((req, res) => {
    if (req.url === '/desktop/session') {
      res.setHeader('Set-Cookie', 'mock=local; HttpOnly');
      res.end();
      return;
    }
    if (req.headers.cookie !== 'mock=local' || req.headers.origin !== 'http://' + req.headers.host) {
      res.writeHead(403);
      res.end('{}');
      return;
    }
    const data = {
      status: { services: [{ id: 'flow2api', running: true, account: { total: 2, state: 'ok' } }] },
      'account-sync': { state: { accounts: [] } },
      models: { models: [{ id: 'fixture'.repeat(30), category: 'video' }] },
      'v1-gateway/keys': { keys: [] },
      'v1-gateway/tasks': { tasks: [] },
      'v1-gateway/analytics': { analytics: { summary: { last_30d: { total: 0 } }, by_kind: {} } },
    };
    res.end(JSON.stringify(data[req.url.slice(5).split('?')[0]] || { ok: true }));
  }).listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    TEST_GATEWAY_PORT: String(mock.address().port),
    PRISMGATE_NEXT_HOME: home,
  };
  const launch = () =>
    _electron.launch({ args: ['.', '--user-data-dir=' + join(home, 'profile')], env, timeout: 20000 });
  const runtime = () => JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
  let app, pid;
  try {
    app = await launch();
    const page = await app.firstWindow({ timeout: 15000 });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.getByText('Flow', { exact: true }).waitFor();
    const r = runtime();
    pid = r.pid;
    assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
    assert.equal(
      (
        await fetch('http://127.0.0.1:' + r.port + '/rpc', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
    const call = (action, args = {}) => page.evaluate(([a, b]) => window.gate.call(a, b), [action, args]);
    assert.equal((await call('catalog')).data.products.length, 7);
    const click = (t) => page.getByText(t, { exact: true }).first().click();
    await page.screenshot({ path: join(tmpdir(), 'prismgate-next-check.png') });
    for (const [width, height] of [
      [1100, 660],
      [820, 600],
    ]) {
      await app.evaluate(
        ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
        [width, height],
      );
      for (const t of [
        '插件',
        '概览',
        '账号',
        '模型',
        '路由策略',
        '任务与作品',
        '用量统计',
        'API 接入',
        '设置',
        '插件市场',
      ]) {
        await page.locator('aside .menu').filter({ hasText: t }).first().click();
        await page.waitForFunction(() => !document.body.textContent.includes('正在读取本机数据'));
        assert.equal(await page.locator('h1').innerText(), t === '插件' ? '产品插件' : t);
        assert.equal(await page.locator('aside [aria-current="page"]').count(), 1);
        if (t === '账号') await page.getByText('尚未添加账号').waitFor();
        if (t === '模型') await page.getByText('fixture'.repeat(30)).waitFor();
        if (t === '插件') {
          const search = page.getByPlaceholder('搜索插件');
          await search.fill('no-such-product');
          await page.getByText('没有匹配的插件').waitFor();
          await search.clear();
        }
        assert.ok(
          await page.locator('.scroll').evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
          t + ' 出现横向溢出',
        );
      }
    }
    await click('安装插件');
    await page.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await click('Flow 视频 · 离线示例');
    await page.locator('button').filter({ hasText: '确认安装' }).click();
    await page.getByText('Flow 视频 · 1.0.0').waitFor();
    const item = (await call('preview', { kind: 'example' })).data;
    assert.equal((await call('install', { ticket: item.ticket })).data, true);
    assert.ok((await call('install', { ticket: item.ticket })).error);
    assert.equal((await call('rollback', { id: 'flow-video' })).data, true);
    assert.ok((await call('preview', { kind: 'folder', package: '{}', manifest: '{}' })).error);
    assert.deepEqual(errors, []);
    await page.close();
    console.log('窗口已关闭');
    await wait(1200);
    app = undefined;
    process.kill(pid, 0);
    app = await launch();
    const second = await app.firstWindow({ timeout: 15000 });
    await second.getByText('Flow 视频 · 1.0.0').waitFor({ timeout: 5000 });
    assert.equal(runtime().pid, pid);
  } finally {
    await app?.windows()[0]?.close();
    mock.close();
    if (pid)
      try {
        process.kill(pid);
      } catch {}
    await wait(300);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
