import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

test('存储 RPC 保护活动资产、按任务状态维护数据库，重复退出信号只关闭一次', { timeout: 15000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'prism-storage-'));
  const home = join(root, 'backend');
  const userData = join(root, 'electron');
  mkdirSync(join(userData, 'Cache'), { recursive: true });
  writeFileSync(join(userData, 'Cache', 'entry'), 'cache');
  // Windows 的 child.kill() 会直接终止进程，通过 IPC 在子进程内触发信号处理器。
  const hook = 'process.on("message", () => { process.emit("SIGINT"); process.emit("SIGTERM"); })';
  const child = fork(resolve(import.meta.dirname, '../../desktop/dist/service.cjs'), [], {
    execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)],
    env: { ...process.env, NODE_ENV: 'test', PRISMGATE_NEXT_HOME: home, PRISMGATE_USER_DATA_DIR: userData },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const file = join(home, 'runtime.json');
  for (let i = 0; i < 200 && !existsSync(file); i++) await wait(25);
  const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await response.json();
    assert.equal(result.error, undefined);
    return result.data;
  }
  assert.equal((await rpc('storageInspect')).globalCachesBytes, 5);
  assert.equal((await rpc('storageCleanCaches')).freedBytes, 5);
  assert.equal((await rpc('storageCleanOrphans', { dryRun: true })).dryRun, true);
  assert.deepEqual(await rpc('checkTopicUpdates'), []);
  const folderPlugin = {
    kind: 'folder',
    package: JSON.stringify({
      name: '@test/storage-demo',
      version: '1.0.0',
      prismGate: { manifest: './prism-plugin.json' },
    }),
    manifest: JSON.stringify({
      id: 'storage-demo',
      name: 'Storage Demo',
      version: '1.0.0',
      protocolVersion: 1,
      adapter: 'openai-http',
      capabilities: ['text'],
      runtime: { type: 'openai-http', baseUrl: 'https://example.invalid/v1' },
    }),
  };
  const first = await rpc('preview', folderPlugin);
  assert.equal(first.sameVersion, false);
  await rpc('install', { ticket: first.ticket });
  for (const beforeId of [undefined, first.item.id]) {
    const next = await rpc('preview', { ...folderPlugin, beforeId });
    assert.equal(next.before.id, first.item.id);
    assert.equal(next.sameVersion, true);
  }
  for (const id of ['active', 'old']) writeFileSync(join(home, 'assets', id), id);
  const tasks = new DatabaseSync(join(home, 'tasks.db'));
  try {
    tasks.prepare('INSERT INTO jobs(id,status,result) VALUES(?,?,?)')
      .run('job', 'processing', JSON.stringify({ url: 'http://127.0.0.1:1234/v1/assets/active' }));
    const clean = await rpc('storageCleanAssets', { maxBytes: 0, activeAssetIds: [] });
    assert.equal(clean.removedCount, 1);
    assert.ok(existsSync(join(home, 'assets', 'active')));
    const busy = await rpc('storageMaintainDb');
    assert.deepEqual(busy.map(entry => entry.name), ['tasks.db', 'gate.sqlite']);
    assert.ok(busy.every(entry => !entry.checkpointed && entry.skipped[0].reason === '有活跃任务'));
    tasks.exec("UPDATE jobs SET status='succeeded'");
  } finally {
    tasks.close();
  }
  assert.ok((await rpc('storageMaintainDb')).every(entry => entry.checkpointed));
  child.send('shutdown');
  assert.deepEqual(await exited, [0, null]);
});
