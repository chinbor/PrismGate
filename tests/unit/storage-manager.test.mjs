import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStorageManager } from '../../packages/gateway/src/storage-manager.ts';

const DAY = 86_400_000;
const now = Date.parse('2026-12-30T00:00:00Z');

function fixture(t, options = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'prismgate-storage-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const userDataDir = path.join(base, 'desktop');
  const serviceDir = path.join(userDataDir, 'service');
  const partitions = path.join(userDataDir, 'Partitions');
  const assets = path.join(serviceDir, 'assets');
  const registry = path.join(serviceDir, 'web-profiles.json');
  fs.mkdirSync(partitions, { recursive: true });
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(registry, '[]');
  const manager = createStorageManager({ userDataDir, now: () => now, ...options });
  return { base, userDataDir, serviceDir, partitions, assets, registry, manager };
}

function file(dir, name, bytes) {
  const target = path.join(dir, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, Buffer.alloc(bytes, 1));
  return target;
}

function age(target, days) {
  const stamp = new Date(now - days * DAY);
  if (fs.statSync(target).isDirectory()) {
    for (const name of fs.readdirSync(target)) age(path.join(target, name), days);
  }
  fs.utimesSync(target, stamp, stamp);
}

function link(target, alias) {
  fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
}

test('分析磁盘占用，按白名单清理选定的非活跃分区及全局缓存', (t) => {
  const account = 'pg-vids-alpha';
  const active = 'pg-vids-live';
  const { manager, userDataDir, partitions, registry, assets } = fixture(t, {
    isPartitionActive: (name) => name === active,
  });
  fs.writeFileSync(registry, JSON.stringify([
    { product: 'vids', id: 'alpha' },
    { product: 'vids', id: 'live' },
  ]));
  const dir = path.join(partitions, account);
  const cacheNames = [
    'Cache', 'Code Cache', 'GPUCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'ShaderCache',
    'GrShaderCache', 'Service Worker/CacheStorage', 'Service Worker/ScriptCache', 'blob_storage',
  ];
  const preserved = [
    'Network/DBSC', 'Cookies', 'Cookies-journal', 'Local Storage/leveldb/data', 'Session Storage/data',
    'IndexedDB/data', 'Preferences', 'Local State', 'DIPS', 'Shared Dictionary/data', 'OAuth',
    'Service Worker/Database/data',
  ];
  for (const name of cacheNames) file(dir, name + '/cache.bin', 10);
  const keep = preserved.map((name) => file(dir, name, 1));
  const liveCache = file(partitions, active + '/Cache/entry', 40);
  const orphanCache = file(partitions, 'pg-vids-old/Cache/entry', 20);
  const global = file(userDataDir, 'GPUCache/entry', 7);
  file(assets, 'an-asset', 3);
  age(dir, 2);

  const report = manager.inspect();
  assert.equal(report.totalBytes, 182 + fs.statSync(registry).size);
  assert.deepEqual(report.assets, { fileCount: 1, totalBytes: 3 });
  assert.equal(report.globalCachesBytes, 7);
  assert.equal(report.reclaimableCacheBytes, 127);
  assert.equal(report.reclaimableOrphanBytes, 20);
  assert.deepEqual(report.partitions.find((p) => p.name === account), {
    name: account, product: 'vids', profileId: 'alpha',
    totalBytes: 112, cacheBytes: 100, isOrphan: false, isActive: false, lastModified: now - 2 * DAY,
  });

  const result = manager.cleanSafeCaches({ partitionNames: [account, active, '../outside'] });
  assert.equal(result.freedBytes, 107);
  assert.equal(result.removedCount, 22);
  assert.deepEqual(result.errors, []);
  assert.ok(result.skipped.some((skip) => path.basename(skip.path) === active));
  for (const target of [...keep, liveCache, orphanCache]) assert.ok(fs.existsSync(target), target);
  for (const name of cacheNames) assert.equal(fs.existsSync(path.join(dir, name)), false);
  assert.equal(fs.existsSync(global), false);
});

test('缓存中的锁定文件与目录链接不会阻断其他白名单文件的清理', (t) => {
  const { manager, base, partitions } = fixture(t);
  const dir = path.join(partitions, 'pg-vids-profile');
  const locked = file(dir, 'Cache/locked', 8);
  const healthy = file(dir, 'Cache/healthy', 5);
  const outside = file(base, 'external/CacheStorage/keep', 12);
  link(path.join(base, 'external'), path.join(dir, 'Service Worker'));
  link(path.join(base, 'external'), path.join(dir, 'Cache', 'alias'));
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (target) => {
    if (target === locked) throw Object.assign(new Error('fixture file is locked'), { code: 'EBUSY' });
    return unlink(target);
  });
  const result = manager.cleanSafeCaches({ includeGlobal: false });
  assert.equal(result.freedBytes, 5);
  assert.equal(result.removedCount, 1);
  assert.ok(result.errors.some((error) => error.path === locked));
  assert.ok(result.skipped.some((skip) => skip.path.endsWith('alias')));
  assert.ok(result.skipped.some((skip) => skip.path.endsWith('CacheStorage')));
  assert.equal(fs.existsSync(healthy), false);
  assert.ok(fs.existsSync(outside));
  assert.ok(fs.existsSync(locked));
});

test('仅回收超过保留期限的已知孤儿，拒绝越界分区并支持预览', (t) => {
  const live = 'pg-vids-active';
  const { manager, base, partitions, registry } = fixture(t, { isPartitionActive: (name) => name === live });
  const canonical = 'pg-custom-product-12345678-abcd-4321-abcd-123456789012';
  fs.writeFileSync(registry, JSON.stringify([{ product: 'custom-product', id: canonical.slice(-36) }]));
  for (const name of [canonical, live, 'pg-vids-old', 'pg-vids-new', 'other-storage']) {
    file(partitions, name + '/Cookies', 11);
    age(path.join(partitions, name), name.endsWith('-new') ? 1 : 14);
  }
  const outside = file(base, 'external/Cache/keep', 12);
  link(path.join(base, 'external'), path.join(partitions, 'pg-vids-link'));
  const before = manager.cleanOrphanPartitions({ dryRun: true });
  assert.deepEqual(before.candidates, [{ name: 'pg-vids-old', bytes: 11 }]);
  assert.equal(before.reclaimableBytes, 11);
  assert.equal(before.freedBytes, 0);
  assert.ok(fs.existsSync(path.join(partitions, 'pg-vids-old')));
  assert.ok(before.skipped.some((item) => item.path.endsWith('pg-vids-link')));

  const result = manager.cleanOrphanPartitions();
  assert.equal(result.freedBytes, 11);
  assert.equal(fs.existsSync(path.join(partitions, 'pg-vids-old')), false);
  for (const name of [canonical, live, 'pg-vids-new', 'other-storage', 'pg-vids-link']) {
    assert.ok(fs.existsSync(path.join(partitions, name)), name);
  }
  assert.ok(fs.existsSync(outside));
});

test('账号清单缺失、损坏或含畸形记录时熔断孤儿回收', (t) => {
  const { manager, partitions, registry } = fixture(t);
  const cookie = file(partitions, 'pg-vids-existing/Cookies', 21);
  age(path.join(partitions, 'pg-vids-existing'), 20);

  for (const invalid of [null, '{', '{}', '[{"product":"vids","id":"existing"},null]', '[{"product":"../vids","id":"1"}]']) {
    if (invalid === null) fs.unlinkSync(registry);
    else fs.writeFileSync(registry, invalid);
    const result = manager.cleanOrphanPartitions({ minAgeMs: 0 });
    assert.equal(result.warnings.length, 1);
    assert.equal(result.removedCount, 0);
    assert.deepEqual(result.candidates, []);
    assert.equal(manager.inspect().partitions[0].isOrphan, false);
    assert.ok(fs.existsSync(cookie));
  }
});

test('资产按 TTL 和 LRU 清理至八成水位，保留固定、活跃及归档文件', (t) => {
  const { manager, assets, serviceDir } = fixture(t);
  const entries = [
    ['pinned', 7, 90], ['active.mp4', 7, 90], ['expired', 20, 41],
    ['lru', 25, 20], ['new', 20, 10], ['latest', 20, 5],
  ];
  for (const [name, bytes, days] of entries) age(file(assets, name, bytes), days);
  const archive = file(serviceDir, 'databases/assets/legacy.png', 9);
  const options = { maxBytes: 70, maxAgeMs: 30 * DAY, keepPinnedIds: ['pinned'], activeAssetIds: new Set(['active']) };

  const preview = manager.cleanAssets({ ...options, dryRun: true });
  assert.equal(preview.freedBytes, 0);
  assert.equal(preview.reclaimableBytes, 45);
  assert.deepEqual(preview.candidates.map((asset) => asset.name), ['expired', 'lru']);
  assert.equal(manager.inspect().assets.totalBytes, 99);

  const result = manager.cleanAssets(options);
  assert.deepEqual(result.candidates, preview.candidates);
  assert.equal(result.freedBytes, 45);
  assert.deepEqual(fs.readdirSync(assets).sort(), ['active.mp4', 'latest', 'new', 'pinned']);
  assert.ok(fs.existsSync(archive));
  assert.equal(manager.inspect().assets.totalBytes, 54);
  assert.equal(manager.cleanAssets(options).removedCount, 0);
});

test('只清理确认为 PrismGate 托管且闲置的 Chrome 缓存', (t) => {
  const { base, serviceDir, manager } = fixture(t, {
    isManagedChromeActive: (dir) => path.basename(dir) === 'live',
  });
  const managedRoot = path.join(serviceDir, 'aistudio-profiles');
  const idle = file(managedRoot, 'idle/Default/Cache/entry', 10);
  const login = file(managedRoot, 'idle/Default/Network/Cookies', 7);
  const live = file(managedRoot, 'live/Default/Code Cache/entry', 9);
  const externalDir = path.join(base, 'user-chrome');
  const external = file(externalDir, 'Default/Cache/entry', 14);
  const defaultOverride = file(managedRoot, 'overridden/Default/Cache/entry', 13);
  link(externalDir, path.join(managedRoot, 'external-link'));
  const db = new DatabaseSync(path.join(serviceDir, 'gate.sqlite'));
  try {
    db.exec('CREATE TABLE config(id TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO config VALUES (?, ?)').run('plugin/aistudio/chrome-config', JSON.stringify({
      defaultProfileDir: path.join(managedRoot, 'overridden', 'Default'),
      profiles: { external: externalDir },
    }));
  } finally {
    db.close();
  }
  const report = manager.inspect();
  assert.equal(report.externalProfiles.find((p) => p.name === 'idle').managed, true);
  assert.equal(report.externalProfiles.find((p) => p.name === 'user-chrome').managed, false);
  assert.equal(report.externalProfiles.find((p) => p.name === 'overridden').managed, false);
  assert.equal(report.externalProfiles.find((p) => p.name === 'live').isActive, true);
  assert.equal(report.reclaimableCacheBytes, 10);
  assert.equal(manager.cleanSafeCaches().freedBytes, 0);
  assert.equal(manager.cleanSafeCaches({ includeManagedChrome: true }).freedBytes, 10);
  assert.equal(fs.existsSync(idle), false);
  for (const target of [login, live, external, defaultOverride]) assert.ok(fs.existsSync(target));
});

test('SQLite 实盘体积统计、WAL 截断、阈值 VACUUM 和归档保护', (t) => {
  const { manager, serviceDir } = fixture(t, { vacuumMinBytes: 32 * 1024 });
  const dbPath = path.join(serviceDir, 'tasks.db');
  using db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE items(id INTEGER PRIMARY KEY, data BLOB)');
  db.exec('WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<100) INSERT INTO items SELECT x, zeroblob(4096) FROM n');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE); DELETE FROM items WHERE id > 2');

  const pre = manager.inspect().databases.find((entry) => entry.name === 'tasks.db');
  assert.ok(pre.walBytes > 0);
  assert.ok(pre.pageCount > pre.freelistCount);
  assert.ok(pre.freelistCount / pre.pageCount > 0.25);
  assert.equal(pre.reclaimableBytes, pre.freelistCount * pre.pageSize);
  assert.equal(manager.maintainDatabase(dbPath, { hasActiveTasks: true }).checkpointed, false);
  assert.equal(fs.statSync(dbPath + '-wal').size, pre.walBytes);

  const result = manager.maintainDatabase(dbPath, { hasActiveTasks: () => false });
  assert.deepEqual(result.errors, []);
  assert.equal(result.checkpointed, true);
  assert.equal(result.vacuumed, true);
  assert.equal(result.beforeBytes, pre.totalBytes);
  assert.ok(result.afterBytes < result.beforeBytes);
  assert.equal(result.freedBytes, result.beforeBytes - result.afterBytes);
  assert.equal(fs.statSync(dbPath + '-wal').size, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM items').get().n, 2);
  assert.equal(manager.maintainDatabase(dbPath).vacuumed, false);

  const archive = path.join(serviceDir, 'renamed-archive.sqlite');
  const old = new DatabaseSync(archive);
  old.exec('PRAGMA journal_mode=WAL; CREATE TABLE v1_tasks(id TEXT)');
  old.close();
  const entriesOnDisk = fs.readdirSync(serviceDir);
  assert.ok(manager.inspect().databases.some((entry) => entry.path === archive && entry.pageCount > 0));
  assert.equal(manager.maintainDatabase(archive).checkpointed, false);
  assert.deepEqual(fs.readdirSync(serviceDir), entriesOnDisk);
});

test('SQLite 有读取事务时跳过繁忙检查点，低于默认阈值时只截断 WAL', (t) => {
  const { manager, serviceDir } = fixture(t);
  const dbPath = path.join(serviceDir, 'gate.sqlite');
  using writer = new DatabaseSync(dbPath);
  using reader = new DatabaseSync(dbPath);
  writer.exec('PRAGMA journal_mode=WAL; CREATE TABLE items(data BLOB); INSERT INTO items VALUES(zeroblob(65536))');
  reader.exec('BEGIN');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM items').get().n, 1);
  writer.exec('DELETE FROM items');
  const busy = manager.maintainDatabase(dbPath);
  assert.equal(busy.checkpointed, false);
  assert.equal(busy.vacuumed, false);
  assert.ok(busy.skipped.some((entry) => entry.reason.includes('繁忙')));
  reader.exec('COMMIT');
  const result = manager.maintainDatabase(dbPath);
  assert.deepEqual(result.errors, []);
  assert.equal(result.checkpointed, true);
  assert.equal(result.vacuumed, false);
  assert.equal(fs.statSync(dbPath + '-wal').size, 0);
});

test('自动预算先按最旧闲置分区释放总预算，再处理各分区软上限', (t) => {
  const { manager, partitions, userDataDir } = fixture(t, {
    partitionCacheMaxBytes: 32,
    totalPartitionCacheMaxBytes: 90,
    isPartitionActive: (name) => name === 'pg-vids-active',
  });
  for (const [name, bytes, days] of [['active', 26, 9], ['old', 15, 8], ['newer', 10, 7], ['large', 40, 6]]) {
    const dir = path.join(partitions, 'pg-vids-' + name);
    file(dir, 'Cache/entry', bytes);
    file(dir, 'Cookies', 1);
    age(dir, days);
  }
  const global = file(userDataDir, 'Cache/global', 3);
  const result = manager.runAutoMaintenance();

  assert.deepEqual(result.cleanedPartitions, ['pg-vids-old', 'pg-vids-large']);
  assert.equal(result.remainingCacheBytes, 36);
  assert.equal(result.freedBytes, 55);
  assert.ok(result.skipped.some((item) => item.path.endsWith('pg-vids-active')));
  assert.ok(fs.existsSync(global));
  assert.ok(fs.existsSync(path.join(partitions, 'pg-vids-large', 'Cookies')));
  assert.equal(manager.runAutoMaintenance().removedCount, 0);
});
