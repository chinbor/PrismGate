import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';

const root = resolve(import.meta.dirname, '../..');
const require = createRequire(join(root, 'desktop/package.json'));
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: root,
    contents:
      "export * from './packages/gateway/src/executor.ts';export * from './packages/gateway/src/archive.ts';export * from './packages/ui/src/pagination.tsx'",
  },
  write: false,
  platform: 'node',
  format: 'cjs',
  bundle: true,
  packages: 'external',
});
const mod = { exports: {} };
new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(require, mod, join(root, 'desktop/dist'));
const { executor, archiveRows, clampPage, pageNumbers, jumpPage, resizedPage, Pagination } = mod.exports;

test('当前任务和旧库先在全库匹配，再按稳定顺序分页，兼容旧数组', async () => {
  const home = mkdtempSync(join(tmpdir(), 'prism-pages-'));
  const run = executor(home, {}, () => null);
  const db = new DatabaseSync(join(home, 'tasks.db'));
  try {
    db.exec('CREATE TABLE v1_tasks AS SELECT id,kind,model,status,created AS created_at,NULL AS error FROM jobs');
    const insert = db.prepare('INSERT INTO jobs(id,kind,model,status,created) VALUES(?,?,?,?,?)');
    for (let i = 0; i < 120; i++)
      insert.run('row-' + i, i % 2 ? 'IMG/png' : 'tts', i % 5 ? 'Alpha' : 'beta', i % 3 ? 'Completed' : 'timeout', i);
    db.exec('INSERT INTO v1_tasks SELECT id,kind,model,status,created,NULL FROM jobs');
    assert.equal((await run('tasks')).length, 50);
    assert.equal((await run('tasks', { paged: true })).length, 51);
    assert.equal(archiveRows(db).length, 51);
    for (const load of [(p) => run('tasks', p), (p) => archiveRows(db, p.offset, p.query, p)]) {
      const options = { withMeta: true, query: 'ALPHA', modality: 'image', status: 'done', pageSize: 10 };
      const expected = Array.from({ length: 120 }, (_, i) => 119 - i)
        .filter((i) => i % 2 && i % 3 && i % 5)
        .map((i) => 'row-' + i);
      const result = await load({ ...options, offset: 10 });
      assert.equal(result.total, expected.length);
      assert.deepEqual(
        result.items.map((row) => row.id),
        expected.slice(10, 20),
      );
      const end = await load({ ...options, offset: 999 });
      assert.equal(end.offset, 30);
      assert.deepEqual(
        end.items.map((row) => row.id),
        expected.slice(30),
      );
      assert.equal((await load({ ...options, pageSize: 1 })).pageSize, 10);
      assert.equal((await load({ ...options, pageSize: 101 })).pageSize, 100);
      assert.deepEqual(await load({ withMeta: true, query: 'absent', offset: 20 }), {
        items: [],
        total: 0,
        offset: 0,
        pageSize: 20,
      });
    }
  } finally {
    db.close();
    run.close();
    rmSync(home, { recursive: true, force: true });
  }
});
test('页码折叠、首末页、快进快退、跳页和每页条数切换', () => {
  assert.deepEqual(pageNumbers(6, 20), [1, 'back', 4, 5, 6, 7, 8, 'forward', 20]);
  assert.deepEqual(pageNumbers(1, 20), [1, 2, 3, 4, 5, 6, 7, 'forward', 20]);
  assert.deepEqual(pageNumbers(20, 20), [1, 'back', 14, 15, 16, 17, 18, 19, 20]);
  assert.deepEqual(pageNumbers(0, 0), []);
  assert.equal(jumpPage(6, 'forward', 20), 11);
  assert.equal(jumpPage(2, 'back', 20), 1);
  assert.equal(jumpPage(18, 'forward', 20), 20);
  assert.equal(clampPage(-4, 6), 1);
  assert.equal(clampPage(12, 6), 6);
  assert.equal(clampPage(1, 0), 0);
  assert.equal(resizedPage(3, 20, 50), 1);
  assert.equal(resizedPage(3, 20, 10), 5);
});
test('空结果保留分页栏并禁用全部控件', () => {
  const html = require('react-dom/server').renderToStaticMarkup(
    require('react').createElement(Pagination, {
      page: 1,
      total: 0,
      pageSize: 20,
      onPageChange() {},
      onPageSizeChange() {},
    }),
  );
  assert.match(html, /0 \/ 0 页/);
  assert.equal(html.match(/disabled=""/g)?.length, 6);
});
