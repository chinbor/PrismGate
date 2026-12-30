import { DatabaseSync } from 'node:sqlite';
import { dirname, join, resolve } from 'node:path';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';

const mimePattern = /^(image\/(png|jpeg|webp|gif)|audio\/(mpeg|mp3|wav|ogg|flac)|video\/(mp4|webm))$/;
const localAsset =
  /^(?:https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?)?\/(?:v1|api\/v1-gateway)\/assets\/([a-f0-9]{32})$/i;

export function archivePath(folder: string) {
  const root = realpathSync(folder);
  for (const rel of ['data/databases/v1-tasks.db', 'databases/v1-tasks.db', 'v1-tasks.db']) {
    const file = resolve(root, rel);
    if (existsSync(file) && realpathSync(file) === file && lstatSync(file).isFile()) return file;
  }
  throw Error('未找到 v1-tasks.db，请选择旧版程序或 data 目录');
}

export function withArchive<T>(file: string, fn: (db: DatabaseSync) => T) {
  if (!file || !existsSync(file) || realpathSync(file) !== file) throw Error('旧版目录不可用，请重新选择');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON;');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v1_tasks'").get())
      throw Error('旧库缺少任务表');
    return fn(db);
  } finally {
    db.close();
  }
}

export function archiveRows(db: DatabaseSync, offset = 0, query = '') {
  return db
    .prepare(
      "SELECT id,kind,model,status,created_at AS created, instr(coalesce(error,''),'结果未知')>0 AS uncertain FROM v1_tasks " +
        "WHERE ?='' OR instr(lower(id||' '||coalesce(model,'')||' '||status),lower(?))>0 " +
        'ORDER BY created_at DESC,id DESC LIMIT 51 OFFSET ?',
    )
    .all(query, query, offset)
    .map((row) => ({ ...row, archived: true, uncertain: !!row.uncertain || row.status === 'unknown' }));
}

export function archiveDetail(db: DatabaseSync, file: string, id: string) {
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(v1_tasks)')
      .all()
      .map((r) => r.name),
  );
  const media = columns.has('media_json') ? 'media_json' : columns.has('media') ? 'media' : 'NULL';
  const row = db
    .prepare(
      'SELECT id,kind,status,model,created_at AS created,prompt,' +
        (columns.has('text') ? 'text' : 'NULL') +
        ' AS text,' +
        media +
        ' AS media FROM v1_tasks WHERE id=?',
    )
    .get(id);
  if (!row) throw Error('找不到历史任务');
  const { media: json, ...detail } = row;
  let parsed: any = {};
  try {
    parsed = JSON.parse(String(json || '{}'));
  } catch {}
  const dir = dirname(file);
  const roots = [join(dir, 'assets'), join(dir, 'data', 'assets')];
  if (dir.endsWith('databases')) roots.push(join(dirname(dir), 'assets'));
  const indexed = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='generated_assets'")
    .get();
  let remaining = 32 * 1024 * 1024;
  let missing = 0;
  function preview(kind: string) {
    const result: string[] = [];
    for (const value of Array.isArray(parsed?.[kind]) ? parsed[kind].slice(0, 64) : []) {
      if (typeof value !== 'string') continue;
      const assetId = localAsset.exec(value)?.[1];
      const inline = /^data:([^;]+);base64,[a-zA-Z0-9+/=]+$/.exec(value);
      if (inline && mimePattern.test(inline[1]) && value.length <= remaining) {
        result.push(value);
        remaining -= value.length;
        continue;
      }
      missing++;
      if (!indexed || !assetId) continue;
      const asset = db
        .prepare('SELECT file_name,mime_type FROM generated_assets WHERE id=? AND task_id=?')
        .get(assetId, id);
      if (
        !asset ||
        !mimePattern.test(String(asset.mime_type)) ||
        !new RegExp('^' + assetId + '[.](png|jpg|jpeg|webp|gif|mp4|webm|mp3|wav|ogg|flac)$').test(
          String(asset.file_name),
        )
      )
        continue;
      for (const root of roots) {
        const path = join(root, String(asset.file_name));
        try {
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.size > remaining || realpathSync(path) !== path) continue;
          result.push('data:' + asset.mime_type + ';base64,' + readFileSync(path).toString('base64'));
          remaining -= stat.size;
          missing--;
          break;
        } catch {}
      }
    }
    return result;
  }
  const images = preview('images'),
    videos = preview('videos'),
    audios = preview('audios');
  return { ...detail, archived: true, images, videos, audios, missing };
}
