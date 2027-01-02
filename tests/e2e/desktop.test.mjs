import { useProviders } from '../protocol-fixtures.mjs';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const desktopDir = resolve(import.meta.dirname, '../../desktop');
const { _electron } = createRequire(resolve(desktopDir, 'package.json'))('playwright-core');
process.chdir(desktopDir);
import { setTimeout as wait } from 'node:timers/promises';
const providers = {
  studio: {
    name: 'Demo Studio', driver: 'web+api-key',
    spec: `
      cookieDomains: ['example.invalid'], requiredCookies: ['sid'],
      pageIdentity: (_origin, _mask, reveal) => (reveal ? 'dexmo@example.invalid' : 'de•••mo@example.invalid'),
      readAccountInfo: () => ({ tier: 'Demo Plus', modelCount: 1 }),
      discoverModels: () => [{ id: 'chat', category: 'text' }],
    `,
  },
  flow: { name: 'Flow', capabilities: ['video'] },
  vids: { name: 'Video', capabilities: ['video'] },
  muse: {},
  grok: {},
};
useProviders(providers);

async function launchDesktop(t) {
  const home = mkdtempSync(join(tmpdir(), 'Gate login '));
  const app = await _electron.launch({
    args: ['.', '--user-data-dir=' + join(home, 'profile')],
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_API_PORT: '0' },
  });
  t.after(async () => {
    const exited = app.waitForEvent('close', { timeout: 5000 }).catch(() => {});
    await app.evaluate(({ app }) => { setTimeout(() => app.quit(), 30); }).catch(() => {});
    try { process.kill(JSON.parse(readFileSync(join(home, 'runtime.json'))).pid); } catch {}
    await exited;
    await wait(400);
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(8000);
  await page.getByText('Demo Studio', { exact: true }).first().waitFor();
  return { app, page };
}

test('协议插件登录后自动关窗、刷新账号，已登录打开网页时保留窗口', async t => {
  const { app, page } = await launchDesktop(t);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('navigate', 'studio'));
  const popup = app.waitForEvent('window', { timeout: 8000 });
  await page.getByText('一键网页登录', { exact: true }).click();
  const initial = await popup;
  await page.getByText('查看窗口', { exact: true }).first().waitFor();
  await initial.close();
  const retry = app.waitForEvent('window', { timeout: 8000 });
  await page.getByText('继续登录', { exact: true }).click();
  const login = await retry;
  await page.getByText('待登录', { exact: true }).first().waitFor();
  // 使用 about:blank 和内存替身，不加载产品页面、不连接外部网站。
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'about:blank').webContents;
    wc.session.cookies.get = async () => [{ name: 'sid', domain: '.example.invalid', value: 'offline' }];
    wc.getURL = () => 'https://accounts.example.invalid/signin';
    wc.emit('did-finish-load');
  });
  await wait(300);
  assert.equal(login.isClosed(), false);
  const closed = login.waitForEvent('close', { timeout: 8000 });
  await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('https://accounts.')).webContents;
    wc.getURL = () => 'https://example.invalid/chat';
    const execute = wc.executeJavaScript.bind(wc);
    wc.executeJavaScript = (code, ...args) => code.includes('dexmo@example.invalid')
      ? Promise.resolve(code.endsWith(',true)') ? 'dexmo@example.invalid' : 'de•••mo@example.invalid') : execute(code, ...args);
    wc.emit('did-finish-load');
    wc.emit('did-finish-load');
  });
  await closed;
  await page.getByText('de•••mo@example.invalid', { exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => {
    const create = BrowserWindow.prototype.loadURL;
    BrowserWindow.prototype.loadURL = function(url, ...args) {
      if (url.startsWith('https://example.invalid/')) {
        const wc = this.webContents;
        wc.getURL = () => url;
        wc.executeJavaScript = async code => code.endsWith(',true)') ? 'dexmo@example.invalid' : 'de•••mo@example.invalid';
        return Promise.resolve();
      }
      return create.call(this, url, ...args);
    };
  });
  const full = page.getByText('dexmo@example.invalid', { exact: true });
  const eye = page.getByRole('button', { name: '显示完整邮箱' });
  assert.equal(await full.count(), 0);
  await eye.click();
  await full.waitFor();
  await page.getByRole('button', { name: '隐藏邮箱' }).click();
  await full.waitFor({ state: 'detached' });
  await eye.click();
  await full.waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await full.waitFor({ state: 'detached' });
  await page.getByText('订阅 Demo Plus · 可见模型 1 个', { exact: true }).waitFor();
  assert.equal(await page.getByText('刷新账号', { exact: true }).count(), 1);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.isVisible()).setContentSize(820, 600));
  await page.getByText('添加 API Key', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('.scroll').scrollWidth <= document.querySelector('.scroll').clientWidth + 1);
  const reopened = app.waitForEvent('window', { timeout: 8000 });
  await page.getByText('打开网页', { exact: true }).first().click();
  const web = await reopened;
  await wait(300);
  assert.equal(web.isClosed(), false);
  await web.close();
});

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
    assert.equal((await call('catalog')).data.products.length, Object.keys(providers).length);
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
      for (const t of ['插件', '概览', '路由策略', '任务与作品', '用量统计', 'API 接入', '设置']) {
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
          assert.equal(await page.getByText('添加 API Key', { exact: true }).count(), 0);
          await page.getByText('一键网页登录', { exact: true }).waitFor();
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
    const oldRoot = join(home, '旧版');
    const file = join(oldRoot, 'data/databases/v1-tasks.db');
    mkdirSync(join(oldRoot, 'data/databases'), { recursive: true });
    mkdirSync(join(oldRoot, 'data/assets'));
    const archive = new DatabaseSync(file);
    const asset = 'a'.repeat(32);
    try {
      archive.exec(
        'CREATE TABLE v1_tasks(id TEXT PRIMARY KEY, kind TEXT, status TEXT, model TEXT, created_at REAL, prompt TEXT, error TEXT, text TEXT, media_json TEXT, request_json TEXT); CREATE TABLE generated_assets(id TEXT, task_id TEXT, file_name TEXT, mime_type TEXT)',
      );
      const insert = archive.prepare(
        "INSERT INTO v1_tasks VALUES(?, 'image', 'succeeded', ?, ?, '历史提示词', '', '历史文本', ?, 'must-stay-private')",
      );
      for (let i = 0; i < 52; i++)
        insert.run(
          'archive-' + i,
          'old-' + i,
          i,
          JSON.stringify({
            images: ['/api/v1-gateway/assets/' + asset, 'https://example.invalid/outside'],
          }),
        );
      archive
        .prepare('INSERT INTO generated_assets VALUES(?,?,?,?)')
        .run(asset, 'archive-0', asset + '.png', 'image/png');
    } finally {
      archive.close();
    }
    const pixel =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    writeFileSync(join(oldRoot, 'data/assets', asset + '.png'), Buffer.from(pixel, 'base64'));
    const before = readFileSync(file);
    await app.evaluate(({ dialog }, root) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths: [root] };
      };
    }, oldRoot);
    await page.locator('aside .menu').filter({ hasText: '任务与作品' }).click();
    await click('只读打开旧库');
    await page.getByText('old-51', { exact: true }).waitFor();
    const pager=page.getByRole('navigation',{name:'旧版作品库 · 只读分页'});
    const viewport = page.locator('.scroll-inner .overflow-y-auto').first();
    for (const width of [1680, 1280, 820]) {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 600), width);
      await page.waitForFunction(w => window.innerWidth === w, width);
      assert.ok(await pager.evaluate(n => n.scrollWidth <= n.clientWidth + 1));
      assert.ok(await page.locator('.scroll').evaluate(n => n.scrollHeight <= n.clientHeight + 1));
    }
    await viewport.evaluate(n => { n.scrollTop = 180; });
    await page.waitForFunction(() => document.querySelector('.scroll-inner .overflow-y-auto').scrollTop === 180);
    await page.locator('aside .menu').filter({ hasText: '概览' }).click();
    await page.locator('aside .menu').filter({ hasText: '任务与作品' }).click();
    await page.waitForFunction(() => document.querySelector('.scroll-inner .overflow-y-auto')?.scrollTop === 0);
    await pager.getByRole('button',{name:'下一页'}).click();
    await page.getByText('old-31',{exact:true}).waitFor();
    assert.equal(await viewport.evaluate(n => n.scrollTop), 0);
    await pager.getByRole('button',{name:'末页'}).click();
    await page.getByText('old-0', { exact: true }).waitFor();
    await page.getByPlaceholder('搜索旧版模型、任务 ID 或原始状态').fill('archive-0');
    await pager.getByText(/1 \/ 1 页/).waitFor();
    await click('old-0');
    await page.getByText('历史文本', { exact: true }).waitFor();
    assert.equal(await page.getByAltText('任务图片').getAttribute('src'), 'data:image/png;base64,' + pixel);
    const foreign = await rpc('archiveDetail', { id: 'archive-1' });
    assert.deepEqual(foreign.images, []);
    assert.equal(foreign.request_json, undefined);
    await click('完成');
    await page.locator('aside .menu').filter({ hasText: '用量统计' }).click();
    await click('查看旧版统计');
    await click('近 7 天');
    await page.getByText('近 7 天任务', { exact: true }).waitFor();
    await page.getByText('旧版作品库 · 只读', { exact: true }).waitFor();
    await page.locator('aside .menu').filter({ hasText: '任务与作品' }).click();
    assert.equal(await page.getByPlaceholder('搜索旧版模型、任务 ID 或原始状态').inputValue(), 'archive-0');
    await page.getByText('old-0', { exact: true }).waitFor();
    await click('断开旧库');
    await page.getByText('只读打开旧库').waitFor();
    assert.equal((await rpc('catalog')).hasArchive, false);
    assert.deepEqual(readFileSync(file), before);
    const profileA = (await call('addProfile', { product: 'flow', label: '工作' })).data;
    const profileB = (await call('addProfile', { product: 'flow', label: '个人' })).data;
    assert.equal((await call('profiles', { product: 'grok' })).data.length, 0);
    assert.ok((await call('openProfile', { product: 'grok', id: profileA.id })).error);
    for (const profile of [profileA, profileB]) assert.equal((await call('openProfile', profile)).data, true);
    assert.equal(
      await app.evaluate(
        ({ BrowserWindow }) => new Set(BrowserWindow.getAllWindows().map((w) => w.webContents.session)).size,
      ),
      3,
    );
    for (const profile of [profileA, profileB])
      assert.equal((await call('removeProfile', profile)).data, true);
    assert.equal((await call('profiles', { product: 'flow' })).data.length, 0);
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
    const localPluginDir = join(home, 'local-demo-plugin');
    mkdirSync(localPluginDir, { recursive: true });
    const localPkg = JSON.stringify({
      name: '@local/demo-video',
      version: '1.0.0',
      files: ['prism-plugin.json', 'palette.json'],
      prismGate: { manifest: './prism-plugin.json' },
    });
    const localManifest = JSON.stringify({
      id: 'local-demo-video',
      name: '本地演示插件',
      version: '1.0.0',
      protocolVersion: 1,
      adapter: 'openai-http',
      runtime: { type: 'openai-http', baseUrl: 'https://example.invalid/v1' },
      capabilities: ['video'],
    });
    writeFileSync(join(localPluginDir, 'package.json'), localPkg);
    writeFileSync(join(localPluginDir, 'palette.json'), '{}');
    writeFileSync(join(localPluginDir, 'prism-plugin.json'), localManifest);
    await app.evaluate(({ dialog }, dir) => {
      const original = dialog.showOpenDialog;
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original;
        return { canceled: false, filePaths: [dir] };
      };
    }, localPluginDir);
    await page.locator('aside .menu').filter({ hasText: '插件' }).first().click();
    await click('安装插件');
    await page.locator('dialog[open]').waitFor();
    await click('本地目录');
    await click('选择目录');
    await page.locator('button').filter({ hasText: '立即安装' }).click();
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
    await page.getByRole('button', { name: /本地演示插件/ }).waitFor();
    const installedDir = join(home, 'installed-plugins', 'local-demo-video');
    assert.equal(readFileSync(join(installedDir, 'palette.json'), 'utf8'), '{}');
    assert.ok((await call('preview', { kind: 'example' })).error);
    const localManifestV2 = JSON.stringify({
      id: 'local-demo-video',
      name: '本地演示插件',
      version: '1.0.1',
      protocolVersion: 1,
      adapter: 'openai-http',
      runtime: { type: 'openai-http', baseUrl: 'https://example.invalid/v1' },
      capabilities: ['video'],
    });
    const localPkgV2 = JSON.stringify({
      name: '@local/demo-video',
      version: '1.0.1',
      prismGate: { manifest: './prism-plugin.json' },
    });
    const item = (
      await call('preview', { kind: 'folder', package: localPkgV2, manifest: localManifestV2 })
    ).data;
    assert.equal((await call('install', { ticket: item.ticket })).data, true);
    assert.ok((await call('install', { ticket: item.ticket })).error);
    assert.equal((await call('rollback', { id: 'local-demo-video' })).data, true);
    assert.ok((await call('preview', { kind: 'folder', package: '{}', manifest: '{}' })).error);
    assert.deepEqual(errors, []);
    // 验证产品列表直接展示账号状态摘要
    await page.locator('aside .menu').filter({ hasText: '插件' }).first().click();
    await page.getByText('未登录').first().waitFor();
    await page.getByText('1/1 可用').first().waitFor();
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
      const providerDir = join(home, 'mock-http');
      execFileSync(process.execPath, [
        '../packages/plugin-sdk/cli.mjs',
        'new',
        'mock-http',
        '--dir',
        providerDir,
        '--baseUrl',
        `http://127.0.0.1:${extPort}/v1`,
      ]);
      const extPreview = await rpc('preview', {
        kind: 'folder',
        package: readFileSync(join(providerDir, 'package.json'), 'utf8'),
        manifest: readFileSync(join(providerDir, 'prism-plugin.json'), 'utf8'),
      });
      assert.equal(await rpc('install', { ticket: extPreview.ticket }), true);
      await rpc('login', { product: 'mock-http', label: '测试 Key', apiKey: 'sk-mock-secret' });
      const extAccounts = await rpc('accounts', { product: 'mock-http' });
      assert.equal(extAccounts.length, 1);
      assert.equal(extAccounts[0].apiKey, undefined);
      const extModels = await rpc('models', { product: 'mock-http' });
      assert.equal(extModels[0].id, 'ext-chat-1');
      const options = await rpc('options');
      const option = options.find((m) => m.id === 'mock-http/ext-chat-1');
      assert.ok(option);
      assert.equal(option.runtime, undefined);
      assert.equal(JSON.stringify(options).includes('sk-mock-secret'), false);
      const k2 = await rpc('issueKey', { name: 'ext-client' });
      const extResp = await (
        await fetch(base + 'chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + k2, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'mock-http/ext-chat-1',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        })
      ).json();
      assert.equal(extResp.model, 'ext-chat-1');
      assert.equal(extResp.auth, 'Bearer sk-mock-secret');
      assert.equal(await rpc('uninstall', { id: 'mock-http' }), true);
    } finally {
      mockUpstream.close();
    }
    // 验证双主题切换（暗夜深色 <-> 极简浅色）与跨重启持久化
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');
    await page.locator('header [aria-label="界面主题切换"] button', { hasText: '浅色' }).click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
    assert.equal(
      await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
      'light',
    );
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
    await second.getByText('本地演示插件', { exact: true }).waitFor({ timeout: 5000 });
    await second.waitForFunction(() => document.documentElement.dataset.theme === 'light');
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
    await wait(1200);
    rmSync(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 });
  }
});

test('API Key 与设备授权账号页均主动请求并展示权益', async t => {
  const { app, page } = await launchDesktop(t);
  const catalog = await page.evaluate(async () => (await window.gate.call('catalog')).data);
  await app.evaluate(({ ipcMain }, catalog) => {
    const drivers = { studio: 'api-key', flow: 'device-oauth' };
    for (const item of catalog.products) if (drivers[item.id]) item.accountDriver = drivers[item.id];
    ipcMain.removeHandler('gate');
    ipcMain.handle('gate', (_, action, args) => {
      if (action === 'catalog') return { data: catalog };
      if (action !== 'accounts' || !drivers[args.product]) return { data: [] };
      const credits = args.product === 'studio' ? 37 : 58;
      return { data: [{ id: 'a', label: '演示账号', mode: drivers[args.product], enabled: true, status: 'ok',
        ...(args.includeBenefits === true && { accountInfo: { credits } }) }] };
    });
  }, catalog);
  await page.reload();
  await page.getByText('Demo Studio', { exact: true }).first().waitFor();
  for (const [id, credits] of [['studio', 37], ['flow', 58]]) {
    await app.evaluate(({ BrowserWindow }, product) => BrowserWindow.getAllWindows()[0].webContents.send('navigate', product), id);
    await page.getByText('剩余 ' + credits + ' 额度', { exact: true }).waitFor();
    assert.equal(await page.getByText('一键网页登录', { exact: true }).count(), 0);
  }
});

test('插件详情返回和面包屑均恢复官方、社区各自的搜索、筛选、排序与滚动位置', async t => {
  const { app, page } = await launchDesktop(t);
  const catalog = await page.evaluate(async () => (await window.gate.call('catalog')).data);
  // 使用离线长目录，官方条目进入 Provider，社区条目进入非 Provider。
  await app.evaluate(({ ipcMain }, catalog) => {
    const items = Array.from({ length: 40 }, (_, i) => ({
      id: 'fixture-' + i, name: 'Fixture ' + String(i).padStart(2, '0'), kind: 'npm',
      spec: 'fixture-' + i, capabilities: ['video'], version: '1.0.0',
    }));
    catalog.topic = items;
    catalog.official = items.map((item, i) => i === 24 ? { ...item, id: 'flow' } : item);
    catalog.installed = [{ enabled: true, current: { ...items[24], pluginKind: 'panel' } }];
    ipcMain.removeHandler('gate');
    ipcMain.handle('gate', (_, action) => ({ data: action === 'catalog' ? catalog : [] }));
  }, catalog);
  await page.reload();
  const scroll = page.locator('.scroll');
  const originalContainer = await scroll.elementHandle();
  // 详情也可滚动，确保归零不是因为短内容自动截断。
  await page.addStyleTag({ content: '.scroll-inner { min-height: 2200px }' });
  const position = () => scroll.evaluate(async node => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return node.scrollTop;
  });
  for (const tab of ['社区插件', '官方插件']) {
    await scroll.getByRole('button', { name: tab, exact: true }).click();
    const search = scroll.getByPlaceholder('搜索' + tab, { exact: false });
    const cap = scroll.getByLabel(tab + '按能力筛选');
    const sort = scroll.getByLabel('社区插件排序');
    const query = tab === '社区插件' ? 'Fixture' : 'Fixt';
    await search.fill(query);
    await cap.click();
    await page.getByRole('option', { name: '视频' }).click();
    if (tab === '社区插件') {
      await sort.click();
      await page.getByRole('option', { name: '按名称' }).click();
    }
    for (const back of ['返回', '面包屑']) {
      const row = scroll.getByText('Fixture 24', { exact: true });
      await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
      const before = await position();
      assert.ok(before > 100);
      await row.click();
      const button = scroll.getByText('← 返回', { exact: true });
      await button.waitFor();
      assert.equal(await originalContainer.evaluate(node => node.isConnected), true);
      assert.equal(await position(), 0);
      await scroll.evaluate(node => { node.scrollTop = 240; });
      assert.equal(await position(), 240);
      if (back === '返回') await button.click();
      else await page.locator('header').getByText('插件', { exact: true }).click();
      assert.equal(await search.inputValue(), query);
      assert.match(await cap.innerText(), /视频/);
      if (tab === '社区插件') assert.match(await sort.innerText(), /按名称/);
      assert.equal(await position(), before);
      await page.keyboard.press('Control+k');
      const palette = page.getByPlaceholder('搜索命令、页面或插件动作');
      await palette.waitFor();
      await palette.fill('other');
      await page.keyboard.press('Escape');
      await palette.waitFor({ state: 'hidden' });
      assert.equal(await search.inputValue(), query);
      assert.equal(await position(), before);
    }
  }
});

test('配置下拉框、命令面板强制刷新额度与插件命令提示、动态面板交错响应隔离', async t => {
  const { app, page } = await launchDesktop(t);
  const catalog = await page.evaluate(async () => (await window.gate.call('catalog')).data);
  await app.evaluate(({ ipcMain }, catalog) => {
    const state = {
      savedConfigs: [],
      accountCalls: [],
      panelActionCalls: [],
      panelAResolve: null,
    };
    globalThis.__pgBetaE2e = state;
    const demoProvider = catalog.products.find((p) => p.id === 'studio');
    if (demoProvider) {
      demoProvider.configSchema = [
        {
          key: 'mode',
          label: '生成模式',
          type: 'select',
          default: 'fast',
          options: [
            { value: 'fast', label: '极速模式' },
            { value: 'quality', label: '高质量模式' },
          ],
        },
        { key: 'accent', label: '强调色', type: 'color', default: '#f05110' },
        { key: 'retries', label: '重试次数', type: 'number', default: 3, min: 0, max: 10 },
      ];
      demoProvider.contributes = {
        commands: [
          { id: 'cmd-ok', title: '触发成功动作', actionId: 'ok-action' },
          { id: 'cmd-fail', title: '触发失败动作', actionId: 'fail-action' },
        ],
      };
    }
    catalog.registeredPanels = [
      { id: 'panel-a', pluginId: 'plugin-a', name: '面板甲', label: '面板甲', group: 'workspace', dynamic: true, refreshable: true },
      { id: 'panel-b', pluginId: 'plugin-b', name: '面板乙', label: '面板乙', group: 'workspace', dynamic: true, refreshable: true },
    ];
    catalog.missingDependencies = ['插件「demo」缺少依赖「base-helper」，请安装或启用对应插件'];
    ipcMain.removeHandler('gate');
    ipcMain.handle('gate', async (_, action, args = {}) => {
      if (action === 'catalog') return { data: catalog };
      if (action === 'status') return { data: [] };
      if (action === 'tasks' || action === 'usage' || action === 'options' || action === 'keys') return { data: [] };
      if (action === 'pluginConfig') {
        return {
          data: {
            id: args.id,
            configSchema: demoProvider.configSchema,
            defaults: { mode: 'fast', accent: '#f05110', retries: 3 },
            config: { mode: 'fast', accent: '#f05110', retries: 3 },
          },
        };
      }
      if (action === 'savePluginConfig') {
        state.savedConfigs.push(args.config);
        return { data: { id: args.id, config: args.config } };
      }
      if (action === 'accounts') {
        state.accountCalls.push(args);
        return { data: [{ id: 'a1', label: '测试号', enabled: true, status: 'ok', accountInfo: { credits: 42 } }] };
      }
      if (action === 'panelAction') {
        state.panelActionCalls.push(args);
        if (args.actionId === 'fail-action') return { error: '动态面板未启用或不存在' };
        return { data: { message: '已成功执行面板巡检' } };
      }
      if (action === 'panelQuery') {
        if (args.pluginId === 'plugin-a') {
          return await new Promise((resolve) => {
            state.panelAResolve = () =>
              resolve({ data: { blocks: [{ type: 'notice', text: '迟到的面板甲内容' }] } });
          });
        }
        if (args.pluginId === 'plugin-b') {
          return { data: { blocks: [{ type: 'notice', text: '正确的面板乙内容' }] } };
        }
      }
      return { data: [] };
    });
  }, catalog);
  await page.reload();
  await page.getByText('缺少依赖「base-helper」').waitFor();

  // 1. 验证 PluginConfigPanel 下拉框选择并保存字符串值而非对象
  await page.getByText('Demo Studio', { exact: true }).first().click();
  await page.getByRole('button', { name: '独立配置', exact: true }).click();
  await page.getByRole('combobox', { name: '生成模式' }).click();
  await page.getByRole('option', { name: '高质量模式' }).click();
  await page.getByRole('button', { name: '保存配置' }).click();
  await page.getByText('配置已保存并生效', { exact: true }).waitFor();
  const savedConfigs = await app.evaluate(() => globalThis.__pgBetaE2e.savedConfigs);
  assert.equal(savedConfigs.length, 1);
  assert.equal(savedConfigs[0].mode, 'quality');
  assert.equal(typeof savedConfigs[0].mode, 'string');

  // 2. 命令面板：搜索并跳转「用量统计」
  await page.keyboard.press('Control+k');
  const palette = page.getByPlaceholder('搜索命令、页面或插件动作');
  await palette.waitFor();
  await palette.fill('用量统计');
  await page.keyboard.press('Enter');
  await palette.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('h1').innerText(), '用量统计');

  // 3. 命令面板：执行「刷新全部账号额度」必须携带 refreshInfo: true 绕过缓存
  await page.keyboard.press('Control+k');
  await palette.waitFor();
  await palette.fill('刷新全部账号额度');
  await page.keyboard.press('Enter');
  await palette.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === '概览');
  await page.waitForTimeout(300);
  const forcedCalls = await app.evaluate(() =>
    globalThis.__pgBetaE2e.accountCalls.filter((c) => c.refreshInfo === true),
  );
  assert.ok(forcedCalls.length > 0, '刷新全部账号额度必须传 refreshInfo: true');

  // 4. 命令面板：插件命令成功展示返回消息、失败展示失败原因不吞错
  await page.keyboard.press('Control+k');
  await palette.waitFor();
  await palette.fill('触发成功动作');
  await page.keyboard.press('Enter');
  await page.getByText('已成功执行面板巡检').waitFor();

  await page.keyboard.press('Control+k');
  await palette.waitFor();
  await palette.fill('触发失败动作');
  await page.keyboard.press('Enter');
  await page.getByText(/执行「触发失败动作」失败：动态面板未启用或不存在/).waitFor();

  // 5. 动态面板切换竞态：先开甲（挂起）再切乙（先返回），释放甲迟到响应不得覆盖乙，且有来源标识
  await page.locator('aside .menu').filter({ hasText: '面板甲' }).click();
  await page.waitForTimeout(100);
  await page.locator('aside .menu').filter({ hasText: '面板乙' }).click();
  await page.getByText('正确的面板乙内容').waitFor();
  await page.getByText('由 面板乙 提供').waitFor();
  await app.evaluate(() => globalThis.__pgBetaE2e.panelAResolve?.());
  await page.waitForTimeout(200);
  assert.equal(await page.getByText('正确的面板乙内容').count(), 1);
  assert.equal(await page.getByText('迟到的面板甲内容').count(), 0);
});

test('概览待同步账号可就地同步并刷新额度状态', async t => {
  const { app, page } = await launchDesktop(t);
  const catalog = await page.evaluate(async () => (await window.gate.call('catalog')).data);
  await app.evaluate(({ ipcMain }, catalog) => {
    const state = {
      calls: [],
      synced: {},
      failNextSync: false,
      keepPending: false,
    };
    globalThis.__pgQuotaSyncE2e = state;
    catalog.products = [
      { id: 'web-demo', name: '网页演示', accountDriver: 'web' },
      { id: 'key-demo', name: '密钥演示', accountDriver: 'api-key' },
      { id: 'oauth-demo', name: '授权演示', accountDriver: 'device-oauth' },
      { id: 'mixed-demo', name: '混合演示', accountDriver: 'web' },
      { id: 'ready-demo', name: '已同步演示', accountDriver: 'web' },
    ];
    const accountsFor = (product) => {
      if (product === 'web-demo') {
        return [{
          id: 'web-1', label: '网页待同步号', mode: 'web', profileId: 'prof-web', enabled: true, status: 'ok',
          accountInfo: state.synced['web-demo'] && !state.keepPending ? { credits: 18 } : {},
        }];
      }
      if (product === 'key-demo') {
        return [{
          id: 'key-1', label: '密钥待同步号', mode: 'api-key', enabled: true, status: 'ok',
          accountInfo: state.synced['key-demo'] ? { tokens: 1200 } : {},
        }];
      }
      if (product === 'oauth-demo') {
        return [{
          id: 'oauth-1', label: '授权待同步号', mode: 'device-oauth', enabled: true, status: 'ok',
          accountInfo: state.synced['oauth-demo'] ? { tier: 'Pro' } : {},
        }];
      }
      if (product === 'mixed-demo') {
        return [
          { id: 'mix-ready', label: '混合已同步号', mode: 'web', profileId: 'prof-mix-ready', enabled: true, status: 'ok', accountInfo: { credits: 7 } },
          {
            id: 'mix-pending', label: '混合待同步号', mode: 'web', profileId: 'prof-mix-pending', enabled: true, status: 'ok',
            accountInfo: state.synced['mixed-demo'] ? { credits: 3 } : {},
          },
        ];
      }
      if (product === 'ready-demo') {
        return [{
          id: 'ready-1', label: '已同步号', mode: 'web', profileId: 'prof-ready', enabled: true, status: 'ok',
          accountInfo: { metrics: [{ key: 'quota', label: '余额', value: 9, unit: '点' }] },
        }];
      }
      return [];
    };
    ipcMain.removeHandler('gate');
    ipcMain.handle('gate', async (_, action, args = {}) => {
      state.calls.push({ action, args });
      if (action === 'catalog') return { data: catalog };
      if (action === 'status') return { data: catalog.products.map((p) => ({ id: p.id, running: true, account: { ready: 1, total: 1 }, accountDriver: p.accountDriver })) };
      if (action === 'tasks' || action === 'usage' || action === 'options' || action === 'keys') return { data: [] };
      if (action === 'accounts') {
        if (args.refreshInfo && args.product === 'key-demo' && !state.keepPending) state.synced['key-demo'] = true;
        return { data: accountsFor(args.product) };
      }
      if (action === 'syncProfile') {
        if (state.failNextSync) {
          state.failNextSync = false;
          return { error: '会话已过期，请点击重新登录完成续登' };
        }
        if (args.product === 'web-demo' || args.product === 'mixed-demo') state.synced[args.product] = true;
        return { data: { ok: true } };
      }
      if (action === 'refreshModels') {
        if (args.product === 'oauth-demo') state.synced['oauth-demo'] = true;
        return { data: { ok: true } };
      }
      return { data: [] };
    });
  }, catalog);
  await page.reload();
  await page.locator('aside .menu').filter({ hasText: '概览' }).click();
  await page.getByRole('heading', { name: '实时额度与算力' }).waitFor();
  await page.getByText('网页待同步号', { exact: true }).waitFor();
  await page.getByText('密钥待同步号', { exact: true }).waitFor();
  await page.getByText('授权待同步号', { exact: true }).waitFor();
  await page.getByText('混合待同步号', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '同步 已同步号' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: '同步 混合已同步号' }).count(), 0);
  await page.getByText('待同步 4').waitFor();

  await page.getByRole('button', { name: '同步 网页待同步号' }).click();
  await page.getByText('已同步账号额度', { exact: true }).waitFor();
  await page.getByText('网页待同步号', { exact: true }).waitFor({ state: 'detached' });
  const webCalls = await app.evaluate(() => globalThis.__pgQuotaSyncE2e.calls);
  assert.ok(webCalls.some((c) => c.action === 'syncProfile' && c.args.product === 'web-demo' && c.args.id === 'prof-web'));
  assert.ok(webCalls.some((c) => c.action === 'accounts' && c.args.product === 'web-demo' && c.args.refreshInfo === true));

  await page.getByRole('button', { name: '同步 密钥待同步号' }).click();
  await page.getByText('密钥待同步号', { exact: true }).waitFor({ state: 'detached' });
  const keyCalls = await app.evaluate(() => globalThis.__pgQuotaSyncE2e.calls);
  assert.equal(keyCalls.filter((c) => c.action === 'syncProfile' && c.args.product === 'key-demo').length, 0);
  assert.ok(keyCalls.some((c) => c.action === 'accounts' && c.args.product === 'key-demo' && c.args.refreshInfo === true));

  await page.getByRole('button', { name: '同步 授权待同步号' }).click();
  await page.getByText('授权待同步号', { exact: true }).waitFor({ state: 'detached' });
  const oauthCalls = await app.evaluate(() => globalThis.__pgQuotaSyncE2e.calls);
  assert.ok(oauthCalls.some((c) => c.action === 'refreshModels' && c.args.product === 'oauth-demo' && c.args.accountId === 'oauth-1'));

  await page.getByRole('button', { name: '同步 混合待同步号' }).click();
  await page.getByText('混合待同步号', { exact: true }).waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: '同步 混合待同步号' }).count(), 0);
  assert.equal(await page.getByText('待同步 4').count(), 0);

  await app.evaluate(() => {
    globalThis.__pgQuotaSyncE2e.synced['web-demo'] = false;
    globalThis.__pgQuotaSyncE2e.failNextSync = true;
  });
  await page.keyboard.press('Control+k');
  const palette = page.getByPlaceholder('搜索命令、页面或插件动作');
  await palette.fill('刷新全部账号额度');
  await page.keyboard.press('Enter');
  await page.getByText('网页待同步号', { exact: true }).waitFor();
  await page.getByRole('button', { name: '同步 网页待同步号' }).click();
  await page.getByText('会话已过期，请点击重新登录完成续登', { exact: true }).waitFor();
  await page.getByRole('button', { name: '同步 网页待同步号' }).waitFor();

  await app.evaluate(() => {
    globalThis.__pgQuotaSyncE2e.keepPending = true;
    globalThis.__pgQuotaSyncE2e.synced['web-demo'] = true;
  });
  await page.getByRole('button', { name: '同步 网页待同步号' }).click();
  await page.getByText('已刷新，仍未同步到可核实额度', { exact: true }).waitFor();
  await page.getByRole('button', { name: '同步 网页待同步号' }).waitFor();
});
