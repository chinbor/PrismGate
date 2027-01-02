import { writeProvider } from '../../tests/protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';

test('仓库外打包、离线安装、独立线程和 HTTP 路由', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'Gate 插件 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  function run(cwd, ...args) {
    return execFileSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
  }
  function npm(cwd, ...args) {
    return run(cwd, process.env.npm_execpath, '--offline', '--no-audit', '--no-fund', ...args);
  }
  writeFileSync(join(dir, 'package.json'), '{"private":true}');
  npm(dir, 'pack', import.meta.dirname, '--silent');
  npm(dir, 'install', '--ignore-scripts', './prismgate-plugin-sdk-1.0.0.tgz');
  const sdk = join(dir, 'node_modules/@prismgate/plugin-sdk');
  const { instantiate } = await import(pathToFileURL(join(sdk, 'instantiate.mjs')));
  const google = await import(pathToFileURL(join(sdk, 'google-web.mjs')));
  assert.equal(instantiate(tools => tools.buildSapisidAuth), undefined);
  assert.equal(typeof google.buildSapisidAuth, 'function');
  const sdkExports = await import(pathToFileURL(join(sdk, 'index.mjs')));
  const declarations = readFileSync(join(sdk, 'index.d.ts'), 'utf8');
  for (const [, name] of declarations.matchAll(/^export function (\w+)/gm)) {
    assert.equal(typeof sdkExports[name], 'function', name);
  }
  run(dir, join(sdk, 'cli.mjs'), 'new', 'web-sample', '--template', 'web');
  run(join(dir, 'web-sample'), '--test', 'index.test.mjs');
  const seen = [];
  const upstream = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    seen.push([
      req.headers.authorization,
      req.url,
      parts.length ? JSON.parse(Buffer.concat(parts)).model : null,
    ]);
    res.end(
      JSON.stringify(
        req.url === '/v1/models'
          ? { data: [{ id: 'vendor/model' }] }
          : { choices: [{ message: { content: 'ok' } }] },
      ),
    );
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  run(dir, join(sdk, 'cli.mjs'), 'new', 'sample', '--baseUrl', baseUrl);
  const project = join(dir, 'sample');
  npm(project, 'test');
  npm(project, 'pack', '--silent', '--pack-destination', dir);
  npm(dir, 'install', '--ignore-scripts', './prismgate-plugin-sample-1.0.0.tgz');
  const pkg = join(dir, 'node_modules/prismgate-plugin-sample');
  const { serve } = await import(pathToFileURL(join(sdk, 'host.mjs')));
  const key = 'local-client-for-test';
  const accounts = {
    sample: [
      { enabled: false, apiKey: 'disabled', baseUrl },
      { apiKey: 'mock', baseUrl },
    ],
  };
  await assert.rejects(
    serve([pkg], { key, accounts: { sample: [{ apiKey: 'mock', baseUrl: 'https://example.invalid' }] } }),
    /可用账号/,
  );
  const server = await serve([pkg], { key, accounts, hot: true });
  t.after(() => new Promise((r) => server.close(r)));
  const api = 'http://127.0.0.1:' + server.address().port + '/v1/';
  const headers = { authorization: 'Bearer ' + key };
  assert.equal((await fetch(api + 'models')).status, 401);
  const models = await (await fetch(api + 'models', { headers })).json();
  assert.equal(models.data[0].id, 'sample/vendor/model');
  const post = (data) =>
    fetch(api + 'chat/completions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: [], ...data }),
    });
  assert.equal((await post({ model: 'other/model' })).status, 404);
  assert.equal((await post({ model: 'sample/model', stream: true })).status, 501);
  assert.equal((await (await post({ model: models.data[0].id })).json()).choices[0].message.content, 'ok');
  assert.deepEqual(seen, [
    ['Bearer mock', '/v1/models', null],
    ['Bearer mock', '/v1/chat/completions', 'vendor/model'],
  ]);
  const hotFile = join(pkg, 'prism-plugin.json');
  const data = JSON.parse(readFileSync(hotFile));
  const event = (name) => once(server, name, { signal: AbortSignal.timeout(3000) });
  const invalid = event('invalid');
  writeFileSync(hotFile, '{');
  await invalid;
  const category = async () => (await (await fetch(api + 'models', { headers })).json()).data[0].category;
  assert.equal(await category(), 'text');
  const changed = event('reloaded');
  writeFileSync(hotFile, JSON.stringify({ ...data, capabilities: ['image'] }));
  await changed;
  assert.equal(await category(), 'image');
  const mf = join(project, 'prism-plugin.json');
  writeFileSync(mf, JSON.stringify({ ...JSON.parse(readFileSync(mf)), entry: 'index.mjs' }));
  assert.throws(() => run(project, 'check.mjs'));
});

test('SDK 协议包在仓库外离线加载并隔离账号', async (t) => {
  const ids = ['alpha', 'beta'];
  const dir = mkdtempSync(join(tmpdir(), 'Gate 独立包 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const npm = (...args) =>
    execFileSync(
      process.execPath,
      [process.env.npm_execpath, '--offline', '--ignore-scripts', '--no-audit', '--no-fund', ...args],
      { cwd: dir, windowsHide: true, encoding: 'utf8', stdio: 'pipe' },
    );
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}');
  const packed = JSON.parse(
    npm('pack', '--json', import.meta.dirname, ...ids.map((id) => writeProvider(dir, id, { driver: 'web+api-key' }))),
  );
  assert.equal(packed.length, ids.length + 1);
  for (const pkg of packed) {
    if (pkg.name === '@prismgate/plugin-sdk') continue;
    const files = pkg.files.map((item) => item.path).sort();
    for (const required of ['icon.svg', 'index.mjs', 'package.json', 'prism-plugin.json', 'README.md']) {
      assert.ok(files.includes(required), `${pkg.name} 缺少必需文件 ${required}`);
    }
    for (const file of files) {
      assert.match(file, /^(?:[a-z0-9_-]+\/){0,2}[a-z0-9_.-]+\.(?:mjs|json|md|svg)$/i, `${pkg.name} 包含非预期的打包文件 ${file}`);
    }
  }
  npm('install', ...packed.map((pkg) => './' + pkg.filename));
  writeFileSync(
    join(dir, 'verify.mjs'),
    `
    import { instantiate } from '@prismgate/plugin-sdk/instantiate';
    import { readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const store = new Map();
    const active = [];
    for (const id of process.argv.slice(2)) {
      const name = '@prismgate/plugin-' + id;
      const plugin = instantiate((await import(name)).default);
      assert.equal(plugin.id, id);
      const manifest = JSON.parse(readFileSync('node_modules/' + name + '/prism-plugin.json'));
      const readme = readFileSync('node_modules/' + name + '/README.md', 'utf8');
      assert.ok(readme.trim().length > 20, id + ' 缺少随包 README.md');
      assert.ok(manifest.summary || manifest.usage?.summary, id + ' 缺少插件简介');
      const ctx = {manifest, store: {read: k => store.get(k), save: (k,v) => store.set(k,v)}};
      assert.equal((await plugin.status(ctx)).running, false);
      const login = () => plugin.accounts(ctx, 'login', {label:id, apiKey:'demo', baseUrl:'https://example.invalid/v1'});
      await login();
      const accounts = await plugin.accounts(ctx, 'accounts');
      assert.equal(accounts.length, 1);
      assert.equal(accounts[0].label, id);
      assert.equal(accounts[0].apiKey, undefined);
      assert.equal((await plugin.status(ctx)).running, true);
      active.push({ plugin, ctx, account: accounts[0] });
    }
    for (const { plugin, ctx, account } of active) {
      assert.equal((await plugin.accounts(ctx, 'accounts'))[0].id, account.id);
      await plugin.accounts(ctx, 'removeAccount', {id:account.id});
      assert.equal((await plugin.status(ctx)).running, false);
    }
  `,
  );
  execFileSync(process.execPath, ['verify.mjs', ...ids], { cwd: dir, windowsHide: true, stdio: 'pipe' });
});

test('SDK 上下文隔离、默认配置、条件更新与工厂工具', async () => {
  const { createMockPluginContext, createMockStore } = await import('./testing.mjs');
  const { instantiate } = await import('./instantiate.mjs');
  const store = createMockStore({ 'plugin-config/demo': { count: 4 }, 'ext-accounts/other': [{ id: 'z' }] });
  const ctx = createMockPluginContext({ id: 'demo', store, manifest: { configSchema: [
    { key: 'count', label: '次数', type: 'number', default: 1 },
    { key: 'name', label: '名称', type: 'string', default: 'Demo' },
  ] }, accounts: [{ id: 'a', revision: 'v1' }, { id: 'b' }] });
  assert.deepEqual(ctx.config.get(), { count: 4, name: 'Demo' });
  const [a, b] = ctx.accounts.list();
  assert.equal(ctx.accounts.update('a', 'v1', { label: 'new' }), true);
  assert.equal(ctx.accounts.update('a', 'v1', { label: 'old' }), false);
  assert.equal(ctx.accounts.update('z', 'v1', {}), false);
  assert.equal(ctx.accounts.list()[0].label, 'new');
  assert.deepEqual(ctx.accounts.list()[1], b);
  assert.deepEqual(store.read('ext-accounts/other'), [{ id: 'z' }]);
  assert.equal(a.label, 'Mock Account 1');
  assert.equal(ctx.lifecycle.isRunning(), true);
  store.save('stopped', true);
  assert.equal(ctx.lifecycle.isRunning(), false);
  assert.equal(instantiate(({ failoverError }) => failoverError({ scope: 'account' })).cooldownScope, 'account');
});

test('已脱敏邮箱仅可展示，分项配额保留两位小数和硬限制作用域', async () => {
  const { createMockPluginContext, webProvider } = await import('@prismgate/plugin-sdk');
  const names = ['a•••b@x.com', 'ab•••@x.com', 'abc•••@x.com', '<a•••@x.com>'];
  const ctx = createMockPluginContext({ id: 'demo', accounts: names.map((_, i) => ({ id: String(i) })) });
  const sdk = webProvider({ id: 'demo', webUrl: 'https://demo.invalid/',
    externalIdentity: (_, { account }) => names[account.id],
    readAccountInfo: () => ({ quotas: [
      { label: '周额度', remaining: 72.25, total: 100, unit: '%' },
      { label: '时长', remaining: 1.237, total: 2.456 },
      { label: '图片', remaining: 0, total: 20, enforcement: 'hard', category: 'image' },
      ...[NaN, Infinity, -1].map(remaining => ({ label: '无效', remaining, total: 10 })),
    ] }),
  });
  const rows = await sdk.accounts(ctx, 'accounts', { includeIdentity: true, includeBenefits: true });
  assert.deepEqual(rows.map(row => row.identity), [names[0], names[1], undefined, undefined]);
  assert.deepEqual(rows[0].accountInfo.quotas, [
    { label: '周额度', remaining: 72.25, total: 100, unit: '%' },
    { label: '时长', remaining: 1.24, total: 2.46 },
    { label: '图片', remaining: 0, total: 20, enforcement: 'hard', category: 'image' },
  ]);
  await assert.rejects(sdk.accounts(ctx, 'revealIdentity', {
    id: rows[0].id, profileId: rows[0].profileId, masked: names[0],
  }), /无法确认/);
});

test('通用指标与配额标点保留，控制字符、HTML 和过长字段被过滤', async () => {
  const { createMockPluginContext } = await import('./testing.mjs');
  const webMod = await import('./web-provider.mjs');
  const { webProvider } = webMod;
  assert.equal('buildSapisidAuth' in webMod, false);
  assert.equal('currentGoogleIdentity' in webMod, false);
  const ctx = createMockPluginContext({ id: 'demo', accounts: [{ id: 'a' }] });
  const labels = ['推理 · 图像/天 (Pro)', '配额（每小时）'];
  const bad = ['<tag>', 'bad\nname', 'x'.repeat(65)];
  const sdk = webProvider({ id: 'demo', webUrl: 'https://demo.invalid/', readAccountInfo: () => ({
    metrics: [...labels, ...bad].map((label, idx) => ({ key: `m${idx}`, label, value: idx + 1, unit: '次' })),
    quotas: [...labels, ...bad].map(label => ({ label, remaining: 1, total: 2 })),
  }) });
  const [row] = await sdk.accounts(ctx, 'accounts', { includeBenefits: true });
  assert.deepEqual(row.accountInfo.metrics.map(m => m.label), labels);
  assert.deepEqual(row.accountInfo.quotas.map(q => q.label), labels);
});
