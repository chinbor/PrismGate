import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync, writeFileSync, mkdirSync, cpSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
const desktopDir = resolve(import.meta.dirname, '../../desktop');
const { _electron } = createRequire(resolve(desktopDir, 'package.json'))('playwright-core');
process.chdir(desktopDir);

function isolated(t) {
  const dir = mkdtempSync(join(tmpdir(), 'Prism 独立 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const desktop = join(dir, 'desktop');
  cpSync('dist', join(desktop, 'dist'), { recursive: true, filter: (p) => !p.endsWith('host-test.cjs') });
  writeFileSync(
    join(desktop, 'package.json'),
    JSON.stringify({ name: 'prism-isolated', main: 'dist/main.cjs' }),
  );
  return {
    dir,
    desktop,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: dir,
      npm_node_execpath: process.execPath,
    },
  };
}
test('空宿主无插件目录和 SDK 仍能打开市场、API 和设置', async (t) => {
  const { desktop, env, dir } = isolated(t);
  const app = await _electron.launch({
    args: [desktop, '--user-data-dir=' + join(dir, 'profile')],
    env,
    timeout: 20000,
  });
  try {
    const page = await app.firstWindow({ timeout: 15000 });
    page.setDefaultTimeout(6000);
    const catalog = await page.evaluate(async () => (await window.gate.call('catalog')).data);
    assert.deepEqual(catalog.products, []);
    assert.ok(catalog.apiPort);
    await page.getByText('尚未安装插件', { exact: true }).first().waitFor();
    await page.getByText('发现插件', { exact: true }).first().click();
    for (const label of ['API 接入', '设置']) {
      await page.locator('aside .menu').filter({ hasText: label }).first().click();
      await page.locator('h1').filter({ hasText: label }).waitFor();
    }
  } finally {
    const child = app.process();
    const exited = child.exitCode === null && !child.signalCode ? once(child, 'exit') : Promise.resolve();
    await app
      .evaluate(({ app }) => {
        setTimeout(() => app.quit(), 20);
      })
      .catch(() => {});
    await Promise.race([exited, wait(5000, undefined, { ref: false })]);
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    try {
      process.kill(JSON.parse(readFileSync(join(dir, 'runtime.json'))).pid);
    } catch {}
    await wait(250);
  }
});
test('独立 npm 包通过共享协议发现、报价、执行，拒绝不兼容能力', async (t) => {
  const { dir, desktop, env } = isolated(t);
  const target = join(dir, 'package');
  mkdirSync(target, { recursive: true });
  const tgz = process.env.PRISM_CONTRACT_TGZ;
  if (tgz) {
    const digest = createHash('sha256').update(readFileSync(tgz)).digest('hex');
    assert.equal(digest, process.env.PRISM_CONTRACT_SHA256);
    t.diagnostic('SHA256 ' + digest);
    execFileSync('tar', ['-xf', resolve(tgz), '-C', target, '--strip-components=1']);
  } else {
    const json = (file, x) => writeFileSync(join(target, file), JSON.stringify(x));
    json('package.json', {
      name: 'prism-contract-test',
      version: '1.0.0',
      type: 'module',
      main: './index.js',
      prism: { protocolVersion: 1, runtime: 'node-stdio', manifest: './prism-plugin.json' },
    });
    json('prism-plugin.json', {
      id: 'example.prism-text',
      name: '文本测试',
      version: '1.0.0',
      adapter: 'node-stdio',
      protocolVersion: 1,
      permissions: [],
      models: [{ id: 'prism-text-1', capabilities: ['text.generate'] }],
    });
    writeFileSync(
      join(target, 'index.js'),
      `import {createInterface} from 'node:readline';
 createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params}=JSON.parse(line);
 const result=method==='discoverModels'?{models:[{id:'prism-text-1',capabilities:['text.generate']}]}:
 method==='quote'?{costType:'free',worstCaseCents:0}:{text:'示例文本：'+params.prompt};
 console.log(JSON.stringify({id,jsonrpc:'2.0',result}));
 });`,
    );
  }
  const unsupported = join(dir, 'plugins', 'bad');
  mkdirSync(unsupported, { recursive: true });
  cpSync(join(target, 'package.json'), join(unsupported, 'package.json'));
  const bad = JSON.parse(readFileSync(join(target, 'prism-plugin.json')));
  bad.id = 'bad';
  bad.models[0].capabilities = ['canvas.edit'];
  writeFileSync(join(unsupported, 'prism-plugin.json'), JSON.stringify(bad));
  writeFileSync(
    join(unsupported, 'index.js'),
    "import {writeFileSync} from 'node:fs';writeFileSync('executed','1')",
  );
  const archive = tgz || join(dir, 'sample.tgz');
  if (!tgz)
    execFileSync('tar', [
      '-czf',
      archive,
      '-C',
      dir,
      'package/package.json',
      'package/prism-plugin.json',
      'package/index.js',
    ]);
  const start = () =>
    spawn(process.execPath, [join(desktop, 'dist/service.cjs')], { env, windowsHide: true });
  let proc = start();
  try {
    let runtime;
    for (let i = 0; i < 150 && !runtime; i++) {
      try {
        runtime = JSON.parse(readFileSync(join(dir, 'runtime.json')));
      } catch {
        await wait(100);
      }
    }
    assert.ok(runtime);
    const rpc = async (action, args = {}) =>
      (
        await (
          await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
            body: JSON.stringify({ action, args }),
          })
        ).json()
      ).data;
    assert.deepEqual((await rpc('catalog')).products, []);
    const installed = await rpc('importProvider', { path: archive });
    assert.equal(installed?.id, 'example.prism-text');
    if (tgz) assert.equal(installed.sha256, process.env.PRISM_CONTRACT_SHA256);
    let catalog = await rpc('catalog');
    assert.deepEqual(
      catalog.products.map((p) => p.id),
      ['example.prism-text'],
    );
    assert.throws(() => readFileSync(join(unsupported, 'executed')), { code: 'ENOENT' });
    const id = 'example.prism-text';
    assert.deepEqual(await rpc('options'), []);
    const digest = await rpc('providerDigest', { id });
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(await rpc('trustProvider', { id, digest: 'bad' }), undefined);
    assert.equal(await rpc('trustProvider', { id, digest }), true);
    assert.equal((await rpc('options'))[0].id, id + '/prism-text-1');
    const key = await rpc('issueKey', { name: 'test' });
    const restart = async () => {
      const ended = once(proc, 'close');
      proc.kill();
      await ended;
      proc = start();
      for (let i = 0; i < 120; i++) {
        await wait(70);
        const next = JSON.parse(readFileSync(join(dir, 'runtime.json')));
        if (next.pid === proc.pid) {
          runtime = next;
          catalog = await rpc('catalog');
          return;
        }
      }
      assert.fail('重启失败');
    };
    await restart();
    assert.equal((await rpc('options'))[0].id, id + '/prism-text-1');
    const execute = () =>
      fetch('http://127.0.0.1:' + catalog.apiPort + '/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'example.prism-text/prism-text-1',
          messages: [{ role: 'user', content: 'hello' }],
        }),
      });
    const res = await execute();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).choices[0].message.content, '示例文本：hello');
    if (tgz) {
      const headers = { Authorization: 'Bearer ' + key, 'content-type': 'application/json' };
      const api = 'http://127.0.0.1:' + catalog.apiPort + '/v1/';
      const pending = fetch(api + 'chat/completions', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: id + '/prism-text-1',
          messages: [{ role: 'user', content: 'delayed' }],
          params: { delayMs: 10000 },
        }),
      });
      let job;
      for (let i = 0; i < 60 && !job; i++) {
        await wait(50);
        job = (await rpc('tasks')).find((j) => j.status === 'running');
      }
      assert.ok(job);
      const cancelled = await (
        await fetch(api + 'tasks/' + job.id + '/cancel', { method: 'POST', headers, body: '{}' })
      ).json();
      assert.equal(cancelled.cancel_scope, 'plugin');
      assert.notEqual((await pending).status, 200);
    }
    assert.equal(await rpc('revokeProvider', { id }), true);
    assert.deepEqual(await rpc('options'), []);
    assert.equal((await execute()).status, 503);
    await restart();
    assert.equal((await execute()).status, 503);
    writeFileSync(join(dir, 'providers', id, 'modified'), 'changed');
    assert.equal(await rpc('trustProvider', { id, digest }), undefined);
    assert.equal(await rpc('removeProvider', { id }), true);
    assert.deepEqual((await rpc('catalog')).products, []);
  } finally {
    if (proc.exitCode === null) {
      const closed = once(proc, 'close');
      proc.kill();
      await closed;
    }
  }
});
