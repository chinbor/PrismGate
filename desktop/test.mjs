import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { _electron } from 'playwright-core';
import { setTimeout as wait } from 'node:timers/promises';
test('桌面隔离、交互、关窗重连与持久化', async () => {
  const home = mkdtempSync(join(tmpdir(), 'Prism 测试 '));
  const env = {
    ...process.env,
    NODE_ENV: 'test',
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
    assert.equal((await call('catalog')).data.products.length, 8);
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
        '路由策略',
        '任务与作品',
        '用量统计',
        'API 接入',
        '设置',
      ]) {
        await page.locator('aside .menu').filter({ hasText: t }).first().click();
        await page.waitForFunction(() => !document.body.textContent.includes('正在读取本机数据'));
        assert.equal(await page.locator('h1').innerText(), t === '插件' ? '产品插件' : t);
        assert.equal(await page.locator('aside [aria-current="page"]').count(), 1);
        if (t === '任务与作品') {
          await page.getByText('结果待确认，不要重新提交').waitFor();
          assert.equal(await page.getByText('重新提交', { exact: true }).count(), 0);
        }
        if (t === '插件') {
          const search = page.getByPlaceholder('搜索插件');
          await search.fill('no-such-product');
          await page.getByText('没有匹配的插件').waitFor();
          await search.clear();
          await click('Flow');
          await page.getByText('尚未添加账号').waitFor();
          await click('模型能力');
          await page.getByText('fixture'.repeat(30)).waitFor();
          await click('← 返回');
        }
        assert.ok(
          await page.locator('.scroll').evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
          t + ' 出现横向溢出',
        );
      }
    }
    const rpc = async (action, args = {}) =>
      (
        await (
          await fetch('http://127.0.0.1:' + r.port + '/rpc', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + r.token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, args }),
          })
        ).json()
      ).data;
    await rpc('alias', { product: 'muse', id: 'fixture', label: '工作账号' });
    assert.equal((await rpc('accounts', { product: 'muse' }))[0].alias, '工作账号');
    assert.equal((await rpc('accounts', { product: 'grok' }))[0].alias, '');
    const port = (await rpc('catalog')).apiPort;
    const base = 'http://127.0.0.1:' + port + '/v1/';
    assert.equal((await fetch(base + 'models')).status, 401);
    const key = await rpc('issueKey', { name: 'test' });
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    const target = 'flow/' + 'fixture'.repeat(30);
    assert.equal((await rpc('options')).length, 2);
    assert.equal(
      await rpc('saveGroup', { name: 'demo', policy: 'priority', targets: ['vids/vid', target] }),
      true,
    );
    assert.equal(await rpc('route', { model: 'group/demo' }), 'vids/vid');
    assert.ok((await call('execute', {})).error);
    assert.ok(
      (await call('saveGroup', { name: 'demo', policy: 'manual', targets: ['unknown/model'] })).error,
    );
    const invoke = async () =>
      await (
        await fetch(base + 'chat/completions', {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: 'group/demo' }),
        })
      ).json();
    assert.equal((await invoke()).model, 'vids2api/vid');
    await rpc('saveGroup', { name: 'pinned', policy: 'manual', targets: ['vids/vid', target] });
    writeFileSync(join(home, 'offline'), '');
    assert.equal((await invoke()).model, 'flow2api/' + 'fixture'.repeat(30));
    assert.ok((await call('route', { model: 'group/pinned' })).error);
    rmSync(join(home, 'offline'));
    const stream = await fetch(base + 'chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'group/demo', stream: true }),
    });
    assert.match(await stream.text(), /DONE/);
    assert.equal(
      await rpc('saveGroup', { name: 'demo', policy: 'session', targets: ['vids/vid', target] }),
      true,
    );
    assert.equal((await invoke()).model, (await invoke()).model);
    assert.ok(
      (await (await fetch(base + 'models', { headers })).json()).data.some((x) => x.id === 'group/demo'),
    );
    assert.equal(await rpc('revoke', { id: (await rpc('keys'))[0].id }), true);
    assert.equal((await fetch(base + 'models', { headers })).status, 401);
    assert.equal(await rpc('deleteGroup', { name: 'demo' }), true);
    assert.ok((await call('route', { model: 'group/demo' })).error);
    await page.locator('aside .menu').filter({ hasText: '插件' }).first().click();
    await click('安装插件');
    await page.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await click('插件市场');
    await click('Flow 视频 · 离线示例');
    await page.locator('button').filter({ hasText: '确认安装' }).click();
    await page.getByText('Flow 视频 · 1.0.0').waitFor();
    const item = (await call('preview', { kind: 'example' })).data;
    assert.equal((await call('install', { ticket: item.ticket })).data, true);
    assert.ok((await call('install', { ticket: item.ticket })).error);
    assert.equal((await call('rollback', { id: 'flow-video' })).data, true);
    assert.ok((await call('preview', { kind: 'folder', package: '{}', manifest: '{}' })).error);
    assert.deepEqual(errors, []);
    // 验证产品列表直接展示账号状态摘要
    await page.locator('aside .menu').filter({ hasText: '插件' }).first().click();
    await page.getByText('未登录').first().waitFor();
    await page.getByText('1/1 可用').first().waitFor();
    // 验证 Colab 插件内建 A100 网页打开 / 本地导入 Notebook 指引
    await click('Google Colab');
    await page.getByText('在 Colab 网页打开 A100 Notebook').waitFor();
    await page.getByText('定位本地 .ipynb 文件').waitFor();
    await click('模型能力');
    await page.getByRole('button', { name: '网页打开 Notebook' }).first().waitFor();
    await click('← 返回');
    // 验证模型在线试运行
    await click('Flow');
    await click('模型能力');
    await page.getByRole('button', { name: '试运行' }).first().click();
    await page.getByRole('button', { name: '开始试运行' }).click();
    await page.getByText('测试成功').waitFor();
    await page.keyboard.press('Escape');
    await click('← 返回');
    // 验证外部 OpenAI HTTP 运行时插件：安装 -> 添加 API Key 账号 -> 拉取模型 -> v1 转发
    const mockUpstream = createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'ext-chat-1', category: 'text' }] }));
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-ext',
            model: 'ext-chat-1',
            auth: req.headers.authorization || '',
            choices: [{ message: { role: 'assistant', content: 'from-ext-runtime' } }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
    try {
      const extPort = mockUpstream.address().port;
      const extPreview = await rpc('preview', {
        kind: 'folder',
        package: JSON.stringify({
          name: '@prismgate/plugin-mock-http',
          version: '1.0.0',
          prismGate: { manifest: 'prism-plugin.json' },
        }),
        manifest: JSON.stringify({
          id: 'mock-http',
          version: '1.0.0',
          protocolVersion: 1,
          name: 'Mock HTTP',
          adapter: 'openai-http',
          capabilities: ['text'],
          runtime: { type: 'openai-http', baseUrl: `http://127.0.0.1:${extPort}/v1` },
        }),
      });
      assert.equal(await rpc('install', { ticket: extPreview.ticket }), true);
      await rpc('login', { product: 'mock-http', label: '测试 Key', apiKey: 'sk-mock-secret' });
      const extAccounts = await rpc('accounts', { product: 'mock-http' });
      assert.equal(extAccounts.length, 1);
      assert.equal(extAccounts[0].apiKey, undefined);
      const extModels = await rpc('models', { product: 'mock-http' });
      assert.equal(extModels[0].id, 'ext-chat-1');
      const k2 = await rpc('issueKey', { name: 'ext-client' });
      const extResp = await (
        await fetch(base + 'chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + k2, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'mock-http/ext-chat-1', messages: [{ role: 'user', content: 'hi' }] }),
        })
      ).json();
      assert.equal(extResp.model, 'ext-chat-1');
      assert.equal(extResp.auth, 'Bearer sk-mock-secret');
      assert.equal(await rpc('uninstall', { id: 'mock-http' }), true);
    } finally {
      mockUpstream.close();
    }
    // 验证关闭主窗口隐藏到托盘，二次启动直接唤醒主窗口
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    assert.equal(
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.isVisible())),
      false,
    );
    await app.evaluate(({ app }) => app.emit('second-instance', {}, [], '.'));
    await page.waitForFunction(() => !document.hidden);
    await app.evaluate(({ app }) => {
      setTimeout(() => app.quit(), 30);
    });
    console.log('窗口已关闭');
    await wait(1200);
    app = undefined;
    process.kill(pid, 0);
    app = await launch();
    const second = await app.firstWindow({ timeout: 15000 });
    await second.getByText('Flow 视频 · 1.0.0').waitFor({ timeout: 5000 });
    assert.equal(runtime().pid, pid);
  } finally {
    await app
      ?.evaluate(({ app }) => {
        setTimeout(() => app.quit(), 30);
      })
      .catch(() => {});

    if (pid)
      try {
        process.kill(pid);
      } catch {}
    await wait(300);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
});
