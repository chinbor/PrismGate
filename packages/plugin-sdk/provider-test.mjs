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

test('内置官方 npm 包可在仓库外离线加载，独立管理并移除账号', async (t) => {
  const root = join(import.meta.dirname, '../..');
  const ids = JSON.parse(readFileSync(join(root, 'config/preinstalled.json'), 'utf8'));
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
    npm('pack', '--json', import.meta.dirname, ...ids.map((id) => join(root, 'plugins', id))),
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
    for (const id of process.argv.slice(2)) {
      const name = '@prismgate/plugin-' + id;
      const plugin = instantiate((await import(name)).default);
      assert.equal(plugin.id, id);
      const manifest = JSON.parse(readFileSync('node_modules/' + name + '/prism-plugin.json'));
      const readme = readFileSync('node_modules/' + name + '/README.md', 'utf8');
      assert.ok(readme.trim().length > 20, id + ' 缺少随包 README.md');
      assert.ok(manifest.summary || manifest.usage?.summary, id + ' 缺少插件简介');
      const ctx = {manifest, store: {read: k => store.get(id + '/' + k), save: (k,v) => store.set(id + '/' + k,v)}};
      assert.equal((await plugin.status(ctx)).running, false);
      const login = () => plugin.accounts(ctx, 'login', {label:'one', apiKey:'demo', baseUrl:'https://example.invalid/v1'});
      if (manifest.accountDriver === 'web') {
        await assert.rejects(login, /仅支持网页登录/);
        const cookies = ['SAPISID', '__Secure-1PSID', 'sso', 'hatch_sess'].map(name => ({name,value:'offline'}));
        cookies.push({name:'sb-demo-auth-token',value:JSON.stringify({access_token:'offline'})});
        await plugin.syncWebAccount(ctx, {profileId:'one', cookies});
      } else await login();
      const [one] = await plugin.accounts(ctx, 'accounts');
      assert.equal(one.apiKey, undefined);
      assert.equal((await plugin.status(ctx)).running, true);
      await plugin.accounts(ctx, 'removeAccount', {id:one.id});
      assert.equal((await plugin.status(ctx)).running, false);
    }
  `,
  );
  execFileSync(process.execPath, ['verify.mjs', ...ids], { cwd: dir, windowsHide: true, stdio: 'pipe' });
});
