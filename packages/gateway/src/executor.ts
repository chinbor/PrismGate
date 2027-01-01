// @ts-expect-error 与离线 SDK 共用的 ESM 协议判定没有独立类型声明
import { submissionEvidence } from '../../plugin-sdk/context.mjs';
import { redactDiagnostics, redactText } from './redaction.js';
import { analytics } from './analytics.js';
import { archiveDetail, taskPage } from './archive.js';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { createWriteStream, lstatSync, mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { assetPattern, detectMime, downloadMedia, mediaLimit, mediaMime, sessionCookies,
  type MediaKind, type PreviewDependencies } from './media-preview.js';
import type { PluginHost } from './plugin-host.js';
import { verificationRequired } from './account-scheduler.js';
import { executionDenial, formatUnavailableReason } from './entitlements.js';
import { parseRetryAfterMs, HealthTracker } from './health.js';
import {
  clearTaskCheckpoint,
  ensureTaskCheckpointTable,
  getTaskCheckpoint,
  reconcileTaskCheckpoints,
  listActiveCheckpoints as listActiveCheckpointsFromHome,
  pureProviderModel,
  recoverProviderModel,
  saveTaskCheckpoint,
  trustedRemoteFromRejection,
} from './task-checkpoint.js';

export type RestorableBackupData = {
  settings?: {
    refresh: number;
    start: number;
    theme: 'dark' | 'light' | 'system';
    enableTray?: boolean;
    closeToBackground?: boolean;
    autoLaunch?: boolean;
  };
  groups?: Array<{ name: string; policy: 'priority' | 'manual' | 'session'; targets: string[] }>;
};

/**
 * 校验备份编号并解析为安全的 backups 目录内文件路径，防止路径穿越。
 */
export function resolveBackupPath(backupsDir: string, id: unknown): string {
  if (typeof id !== 'string' || !/^\d+-[a-f0-9]{1,64}$/.test(id)) {
    throw Error('备份编号无效');
  }
  const base = resolve(backupsDir);
  const target = resolve(base, id + '.json');
  if (dirname(target) !== base || basename(target) !== id + '.json') {
    throw Error('备份路径无效');
  }
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    throw Error('找不到该备份文件');
  }
  if (!stat.isFile()) {
    throw Error('备份文件无效');
  }
  return target;
}

/**
 * 校验并提取安全备份中的非敏感配置（仅 settings 与 groups）。
 */
export function parseBackupPayload(rawText: string): RestorableBackupData {
  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw Error('备份文件格式无效');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error('备份数据结构无效');
  }
  if (!('settings' in parsed) && !('groups' in parsed)) {
    throw Error('备份缺少可恢复的配置项');
  }
  const result: RestorableBackupData = {};
  if (parsed.settings !== undefined && parsed.settings !== null) {
    const s = parsed.settings;
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      throw Error('备份中的偏好设置结构无效');
    }
    const refresh = Number(s.refresh);
    const rawStart = Number(s.start);
    const start = rawStart === 2 ? 1 : rawStart;
    const theme = s.theme ?? 'dark';
    if (
      ![5, 10, 30, 60].includes(refresh) ||
      ![0, 1].includes(start) ||
      !['dark', 'light', 'system'].includes(theme)
    ) {
      throw Error('备份中的偏好设置参数无效');
    }
    const next: NonNullable<RestorableBackupData['settings']> = { refresh, start, theme };
    for (const key of ['enableTray', 'closeToBackground', 'autoLaunch'] as const) {
      if (s[key] === undefined) continue;
      if (typeof s[key] !== 'boolean') throw Error('备份中的偏好设置参数无效');
      next[key] = s[key];
    }
    result.settings = next;
  }
  if (parsed.groups !== undefined && parsed.groups !== null) {
    if (!Array.isArray(parsed.groups)) {
      throw Error('备份中的路由组结构无效');
    }
    result.groups = parsed.groups.map((g: any) => {
      if (
        !g ||
        typeof g !== 'object' ||
        Array.isArray(g) ||
        typeof g.name !== 'string' ||
        !/^[-a-z0-9_]{1,40}$/.test(g.name) ||
        !['manual', 'priority', 'session'].includes(g.policy) ||
        !Array.isArray(g.targets) ||
        g.targets.length === 0 ||
        g.targets.length > 32 ||
        new Set(g.targets).size !== g.targets.length ||
        !g.targets.every((t: unknown) => typeof t === 'string' && t.length > 0 && t.length <= 512)
      ) {
        throw Error('备份中的路由组配置无效');
      }
      return { name: g.name, policy: g.policy, targets: [...g.targets] };
    });
  }
  return result;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const now = () => Math.floor(Date.now() / 1000);
const paths: Record<string, string> = {
  chat: 'chat/completions',
  generate: 'images/generations',
  image: 'images/tasks',
  video: 'videos',
  audio: 'audio/tasks',
  speech: 'audio/speech',
  transcribe: 'audio/transcriptions',
};
const missing = { status: 404, body: { error: '找不到任务' } };

export function requestDigest(kind: string, body: unknown) {
  const sorted = JSON.stringify([kind, body], (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return 'v2:' + hash(sorted);
}

// 两个文件分别保留最后一次占用键的随机检查点。单独恢复任务库、克隆到新目录
// 或跨文件提交中断时，保留任务和封存记录，但使所有旧客户端范围失效。
function initializeContinuity(db: DatabaseSync, home: string) {
  const witness = join(home, 'tasks-continuity.db');
  db.prepare('ATTACH DATABASE ? AS continuity').run(witness);
  const location = hash([join(home, 'tasks.db'), witness].map(file => {
    const stat = lstatSync(file, { bigint: true });
    return [resolve(file), stat.dev, stat.ino].join('|');
  }).join('\n'));
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS main.request_epoch(
      id INTEGER PRIMARY KEY CHECK(id=1), epoch TEXT NOT NULL, checkpoint TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS continuity.witness(
      id INTEGER PRIMARY KEY CHECK(id=1), location TEXT NOT NULL, checkpoint TEXT NOT NULL);`);
  try {
    if (process.env.PRISMGATE_RESET_SCOPE === '1' ||
        !db.prepare(`SELECT 1 FROM request_epoch JOIN continuity.witness USING(checkpoint)
        WHERE location=?`).get(location)) {
      db.exec('INSERT OR REPLACE INTO request_epoch VALUES(1,hex(randomblob(32)),hex(randomblob(32)))');
      db.prepare('INSERT OR REPLACE INTO continuity.witness SELECT 1,?,checkpoint FROM request_epoch').run(location);
    }
    db.exec(`CREATE TEMP TRIGGER advance_checkpoint AFTER INSERT ON main.request_claims BEGIN
        UPDATE request_epoch SET checkpoint=hex(randomblob(32));
        UPDATE witness SET checkpoint=(SELECT checkpoint FROM request_epoch);
      END;
      COMMIT;`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const active = db.prepare(`SELECT epoch,key_hash FROM request_epoch JOIN continuity.witness USING(checkpoint)
    CROSS JOIN api_keys k WHERE location=? AND k.id=? AND k.revoked=0`);
  return (id: string) => {
    const row = active.get(location, id);
    return row ? 'pgs1.' + hash(JSON.stringify([row.epoch, id, row.key_hash])) : null;
  };
}

const textLimit = 64000;
export function resultText(result: any): string {
  const choice = result?.choices?.[0];
  const content = choice?.message?.content ?? choice?.text ?? result?.content;
  const parts = [result?.text, result?.transcript, result?.transcription, result?.output_text,
    ...(Array.isArray(content) ? content.map(p => p?.text) : [content]),
    result?.lyrics, result?.description];
  if (Array.isArray(result?.clips))
    for (const clip of result.clips.slice(0, 32)) parts.push(clip?.lyrics, clip?.description);
  const values = parts.filter((p): p is string => typeof p === 'string' && !!p.trim());
  return redactText([...new Set(values)].join('\n\n').slice(0, textLimit)).slice(0, textLimit);
}

function streamHistory(send: (data: Buffer) => void) {
  const decoder = new TextDecoder();
  let line = '', text = '';
  return {
    push(data: Buffer) {
      send(data);
      if (text.length >= textLimit) return;
      const lines = (line + decoder.decode(data, { stream: true })).split('\n');
      line = lines.pop()!.slice(0, textLimit * 2);
      for (const item of lines) {
        if (!item.startsWith('data:')) continue;
        try {
          const choice = JSON.parse(item.slice(5)).choices?.[0];
          const value = choice?.delta?.content ?? choice?.text;
          if (typeof value === 'string') text += value.slice(0, textLimit - text.length);
        } catch { /* SSE completion markers and non-JSON events */ }
      }
    },
    result: () => ({ text: resultText({ text }) }),
  };
}

// 只在上游明确拒绝本次提交时换号。任意受理、输出或不确定信号优先于 HTTP 状态。
function safeRejection(status: number, result: any, retry: number) {
  const body = result?.body ?? result;
  const explicitRetryable = result?.retryable === true || body?.retryable === true || body?.error?.retryable === true;
  if ((status === 429 || status === 403) && explicitRetryable &&
      result?.verification !== true && body?.verification !== true) {
    return true;
  }
  if (verificationRequired(result) || verificationRequired(body)) return false;
  const reason = [result?.code, body?.code, body?.error?.code, body?.error?.type, body?.error?.message,
    body?.message, typeof body?.error === 'string' ? body.error : '', typeof body === 'string' ? body : ''].join(' ').trim();
  if (/insufficient_quota|quota_exhausted|quota_exceeded|billing|余额不足|额度已用尽/i.test(reason)) return false;
  if (status === 429) return !reason || retry > 0 ||
    /rate[ _-]?limit|too.many.requests|throttl|限流|请求过于频繁/i.test(reason);
  return status === 403 && /unauthorized|forbidden|access.denied|permission|account.(?:restricted|blocked)|model.(?:denied|not.allowed)|无权|权限|账号受限/i.test(reason);
}

function headerRemote(headers: unknown) {
  if (!headers || typeof headers !== 'object') return;
  const lower: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) lower[key.toLowerCase()] = value;
  return ['x-task-id', 'x-job-id', 'x-remote-id', 'location']
    .map(name => {
      const value = lower[name];
      return Array.isArray(value) ? String(value[0] ?? '').trim() : String(value ?? '').trim();
    })
    .find(value => value);
}

function pluginRejectionDetail(result: any) {
  const remote = headerRemote(result?.headers);
  return remote ? { ...result, remote, uncertain: true } : result;
}

// 错误体也可能含已受理的任务号。读不全、格式损坏或超限时保守地禁止重发。
async function rejectionDetail(response: Response) {
  const headers = Object.fromEntries(response.headers.entries());
  const headerRemoteValue = headerRemote(headers);
  const reader = response.body?.getReader();
  const intact = (detail: any, body: unknown) => ({ detail, persist: { headers, body } });
  if (!reader) {
    return intact(headerRemoteValue ? { remote: headerRemoteValue, uncertain: true } : {}, null);
  }
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((bytes += value.length) > 16_384) return { detail: { uncertain: true }, persist: null };
      chunks.push(value);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    const headerEvidence = headerRemoteValue ? { remote: headerRemoteValue, uncertain: true } : {};
    if (!text) return intact(headerEvidence, null);
    if (/^[{\[]/.test(text) || response.headers.get('content-type')?.includes('json')) {
      const parsed = JSON.parse(text);
      const detail = headerRemoteValue
        ? { ...(parsed && typeof parsed === 'object' ? parsed : { message: parsed }), ...headerEvidence }
        : parsed;
      return intact(detail, parsed && typeof parsed === 'object' ? parsed : null);
    }
    return intact({
      message: text,
      uncertain: Boolean(headerRemoteValue) || /unknown|accepted|task[_ ]?id|data:|已受理|结果未知/i.test(text),
      ...headerEvidence,
    }, null);
  } catch {
    return { detail: { uncertain: true }, persist: null };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type TaskReporter = (id: string, event: 'task.started' | 'task.finished' | 'task.failed') => void;

export function executor(home: string, host: PluginHost, read: (id: string) => any, health = new HealthTracker()) {
  const scheduler = health.scheduler;
  host.scheduler = scheduler;
  const db = new DatabaseSync(join(home, 'tasks.db'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY,name TEXT NOT NULL,client_id TEXT DEFAULT '',key_prefix TEXT NOT NULL,key_hash TEXT NOT NULL UNIQUE,revoked INTEGER DEFAULT 0,created_at REAL NOT NULL,last_used_at REAL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, owner TEXT, kind TEXT, product TEXT, model TEXT,
      account TEXT, origin TEXT, remote TEXT, status TEXT, created INTEGER, request TEXT, digest TEXT, result TEXT, prompt TEXT, UNIQUE(owner,request));
    CREATE TABLE IF NOT EXISTS request_claims(
      owner TEXT NOT NULL, request TEXT NOT NULL, kind TEXT NOT NULL, task TEXT,
      PRIMARY KEY(owner,request)) WITHOUT ROWID;
    INSERT OR IGNORE INTO request_claims(owner,request,kind,task)
      SELECT owner,request,kind,id FROM jobs WHERE request IS NOT NULL;
    -- 与建单同一条 SQLite 写语句竞争。task 为空代表永久封存，清理 jobs 不得清除此表。
    CREATE TRIGGER IF NOT EXISTS claim_job BEFORE INSERT ON jobs WHEN NEW.request IS NOT NULL
    BEGIN
      SELECT RAISE(IGNORE) WHERE EXISTS(
        SELECT 1 FROM request_claims WHERE owner=NEW.owner AND request=NEW.request);
    END;
    CREATE TRIGGER IF NOT EXISTS record_job AFTER INSERT ON jobs WHEN NEW.request IS NOT NULL
    BEGIN
      INSERT INTO request_claims(owner,request,kind,task) VALUES(NEW.owner,NEW.request,NEW.kind,NEW.id);
    END;`);
  ensureTaskCheckpointTable(db);
  reconcileTaskCheckpoints(db);
  const activeScope = initializeContinuity(db, home);
  const columns = new Set(
    db
      .prepare('PRAGMA table_info(jobs)')
      .all()
      .map((r) => r.name),
  );
  if (!columns.has('updated')) db.exec('ALTER TABLE jobs ADD COLUMN updated REAL');
  if (!columns.has('failure')) db.exec('ALTER TABLE jobs ADD COLUMN failure TEXT');
  db.exec(
    'CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created DESC); CREATE INDEX IF NOT EXISTS jobs_owner_created ON jobs(owner,created DESC)',
  );
  const assets = join(home, 'assets');
  mkdirSync(assets, { recursive: true, mode: 0o700 });
  db.exec(
    'CREATE TABLE IF NOT EXISTS node_assets(id TEXT PRIMARY KEY,owner TEXT NOT NULL,mime TEXT NOT NULL)',
  );
  type JobMedia = { owner: string; product: string; account?: string; kind: string };
  function transport(job: JobMedia): PreviewDependencies {
    function account() {
      if (!job.account || !job.product || !host.has?.(job.product)) return;
      return read('ext-accounts/' + job.product)?.find((x: any) =>
        x.id === job.account && x.profileId && x.enabled !== false && !['verification', 'expired'].includes(x.status));
    }
    return {
      proxyUrl: read('settings')?.proxyUrl || undefined,
      cookies: target => sessionCookies(target, account()?.session?.cookies),
      bridge() {
        const profileId = account()?.profileId;
        if (profileId) return { home, product: job.product, profileId,
          manifest: host.manifestFor?.(job.product) };
      },
    };
  }
  async function persist(chunks: AsyncIterable<Buffer> | Buffer[], mime: string, owner: string, port: number) {
    const id = randomUUID(), file = join(assets, id);
    const out = createWriteStream(file, { mode: 0o600, flags: 'wx' });
    try {
      await pipeline(chunks, out);
      db.prepare('INSERT INTO node_assets VALUES(?,?,?)').run(id, owner, mime);
      return 'http://127.0.0.1:' + port + '/v1/assets/' + id;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        await unlink(file).catch(() => {});
      throw error;
    }
  }
  const kinds = ['image', 'video', 'audio'] as const;
  const dataKind = (kind: string): MediaKind =>
    kind === 'video' ? 'video' : kind === 'audio' || kind === 'speech' ? 'audio' : 'image';
  const itemUrl = (item: any) => typeof item === 'string' ? item : item?.url;
  const urls = (body: any, job: JobMedia, kind: MediaKind): string[] => {
    const primary = body[kind + 's'];
    const items = Array.isArray(primary) && primary.length ? primary :
      dataKind(job.kind) === kind && Array.isArray(body.data) ? body.data : [];
    return items.map(itemUrl).filter((url: unknown) => typeof url === 'string');
  };
  function localize(item: any, url: string) {
    if (typeof item === 'string') return url;
    const { b64_json, ...rest } = item;
    return { ...rest, url };
  }
  async function cacheRemote(url: string, kind: MediaKind, job: JobMedia, port: number) {
    return downloadMedia({ url, kind }, transport(job), (mime, chunks) => persist(chunks, mime, job.owner, port));
  }
  async function materialize(result: any, job: JobMedia, port: number) {
    if (!result || typeof result !== 'object') return;
    // 诊断数据仅留在任务库，禁止将上游提供的映射当作可信的会话请求目标。
    delete result.originalUrls;
    const saved = new Map<string, string | undefined>();
    const fallback = dataKind(job.kind);
    if (typeof result.b64_json === 'string' && !result.data) {
      result.data = [{ b64_json: result.b64_json, mime: result.mime || result.content_type }];
      delete result.b64_json;
    }
    for (const key of ['images', 'videos', 'audios', 'data']) {
      if (!Array.isArray(result[key])) continue;
      const kind = key === 'data' ? fallback : key.slice(0, -1) as MediaKind;
      for (const [index, item] of result[key].entries()) {
        const value = itemUrl(item);
        const remote = typeof value === 'string' && /^https:\/\//i.test(value);
        const data = typeof value === 'string' && /^data:/i.test(value)
          ? /^data:([^;,]+)(?:;[^,]*)?;base64,/i.exec(value) : null;
        const encoded = data ? value.slice(data[0].length) : item?.b64_json;
        if (!remote && typeof encoded !== 'string') continue;
        try {
          let mime = '', payload = '';
          if (!remote) {
            const max = mediaLimit(kind);
            if (encoded.length > Math.ceil(max / 3) * 4 + 1024) continue;
            payload = encoded.replace(/\s/g, '');
            if (!payload || payload.length % 4 === 1 || /[^a-z0-9+/=_-]/i.test(payload)) continue;
            const declared = String(data?.[1] || item.mime || item.mime_type || item.content_type || '').split(';')[0];
            mime = detectMime(Buffer.from(payload.slice(0, 32), 'base64'), kind) || declared.toLowerCase() ||
              { image: 'image/png', audio: 'audio/mpeg', video: 'video/mp4' }[kind];
            if (!mediaMime(mime, kind)) continue;
          }
          const fingerprint = kind + ':' + (remote ? value : mime + ':' + hash(payload));
          if (!saved.has(fingerprint)) {
            if (remote) {
              const local = await cacheRemote(value, kind, job, port);
              saved.set(fingerprint, typeof local === 'string' ? local : undefined);
              if (typeof local === 'string') (result.originalUrls ??= {})[assetPattern.exec(local)![1]] = value;
            } else {
              const bytes = Buffer.from(payload, 'base64');
              if (!bytes.length || bytes.length > mediaLimit(kind)) continue;
              saved.set(fingerprint, await persist([bytes], mime, job.owner, port));
            }
          }
          const url = saved.get(fingerprint);
          if (url) result[key][index] = localize(item, url);
        } catch { /* 单项缓存失败保留上游结果，不能改变任务状态。 */ }
      }
    }
    if (!result[fallback + 's']?.length && Array.isArray(result.data)) {
      const found = urls(result, job, fallback);
      if (found.length) result[fallback + 's'] = found;
    }
  }
  function publicResult(result: any) {
    const { originalUrls, ...body } = result;
    return body.error ? redactDiagnostics(body) : body;
  }
  function asset(id: string, owner: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) return null;
    const row = db.prepare('SELECT mime FROM node_assets WHERE id=? AND owner=?').get(id, owner);
    return row ? [join(assets, id), String(row.mime)] as const : null;
  }

  // 仅请求确实属于该任务的结果地址才可使用账号会话。归档库没有账号绑定。
  async function previewAsset({ taskId, url, kind, port }: { taskId?: string; url: string; kind: MediaKind; port: number }) {
    if (typeof url !== 'string' || !kinds.includes(kind)) return { error: '媒体地址或类型无效' };
    const id = assetPattern.exec(url)?.[1];
    const job: any = typeof taskId === 'string'
      ? db.prepare('SELECT owner,product,account,kind,origin,result,status FROM jobs WHERE id=?').get(taskId) : null;
    if (!job) return id ? (taskId ? null : asset(id, 'desktop')) : null;
    const body = JSON.parse(job.result || '{}');
    const links = urls(body, job, kind);
    if (id) {
      if (!links.some(link => assetPattern.exec(link)?.[1] === id)) return { error: '找不到任务资产' };
      return asset(id, job.owner);
    }
    if (!links.includes(url)) {
      const cached = links.map(link => assetPattern.exec(link)?.[1]).find(key => key && body.originalUrls?.[key] === url);
      return cached ? asset(cached, job.owner) : null;
    }
    if (job.status !== 'succeeded') return null;
    const local = await cacheRemote(url, kind, job, port);
    if (typeof local !== 'string') return local;
    const assetId = assetPattern.exec(local)![1];
    // 下载期间其他条目也可能回填。重读后同步合并，避免覆盖并发写入。
    const row = db.prepare("SELECT result FROM jobs WHERE id=? AND owner=? AND status='succeeded'").get(taskId!, job.owner);
    if (row) {
      const latest = JSON.parse(String(row.result));
      for (const key of [kind + 's', ...(dataKind(job.kind) === kind ? ['data'] : [])]) {
        if (Array.isArray(latest[key]))
          latest[key] = latest[key].map((item: any) => itemUrl(item) === url ? localize(item, local) : item);
      }
      latest.originalUrls = { ...latest.originalUrls, [assetId]: url };
      db.prepare('UPDATE jobs SET result=? WHERE id=? AND result=?').run(JSON.stringify(latest), taskId!, row.result);
    }
    return asset(assetId, job.owner);
  }
  const backups = join(home, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const legacy = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='v1_tasks'").get();
  function storedResult(row: any, port: number) {
    const parsed = JSON.parse(row.result || '{}');
    const body = ['failed', 'unknown', 'cancelled'].includes(row.status) || parsed.error ? redactDiagnostics(parsed) : parsed;
    for (const key of ['images', 'videos', 'audios', 'data']) {
      if (!Array.isArray(body[key])) continue;
      body[key] = body[key].map((item: any) => {
        const url = typeof item === 'string' ? item : item?.url;
        const id = typeof url === 'string' && assetPattern.exec(url)?.[1];
        if (!id || !db.prepare('SELECT 1 FROM node_assets WHERE id=? AND owner=?').get(id, row.owner))
          return item;
        const current = 'http://127.0.0.1:' + port + '/v1/assets/' + id;
        return typeof item === 'string' ? current : { ...item, url: current };
      });
    }
    return { ...publicResult(body), id: row.id, status: row.status };
  }
  function history(page?: any) {
    const query = String(page?.query || '')
      .trim()
      .slice(0, 256);
    const offset = Number.isSafeInteger(page?.offset) && page.offset >= 0 ? page.offset : 0;
    const entries = [
      'SELECT id,kind,model,status,created,updated,remote IS NOT NULL AS pollable,0 AS archived,0 AS uncertain FROM jobs',
    ];
    if (legacy)
      entries.push(
        "SELECT id,kind,model,status,created_at,NULL,0,1,instr(coalesce(error,''),'结果未知')>0 FROM v1_tasks",
      );
    if (process.env.NODE_ENV === 'test')
      entries.push("SELECT 'interrupted','video','offline','unknown',123,123,0,0,1");
    const normalize = (r: Record<string, unknown>) => ({
      ...r,
      id: r.id,
      created: r.created,
      updated: r.updated,
      kind: r.kind,
      status: r.status,
      archived: !!r.archived,
      uncertain: !!r.uncertain || r.status === 'unknown',
    });
    if (page?.withMeta === true) {
      const result = taskPage(db, entries.join(' UNION ALL '), page, offset, query);
      return { ...result, items: result.items.map(normalize) };
    }
    const rows = db
      .prepare(
        'SELECT * FROM (' +
          entries.join(' UNION ALL ') +
          ") WHERE ?='' OR instr(lower(id||' '||coalesce(model,'')||' '||status),lower(?))>0 " +
          'ORDER BY created DESC,id DESC LIMIT ? OFFSET ?',
      )
      .all(query, query, page?.paged ? 51 : 50, offset);
    return rows.map(normalize);
  }
  async function endpoint(id: string, accountId?: string) {
    if (host.has?.(id)) {
      const ep = await host.callPlugin(id, 'endpoint', { accountId });
      const execution = ep.execution ?? (ep.mode === 'web' || ep.mode === 'stdio' ? 'plugin' : 'openai-http');
      if (execution === 'plugin') return { ...ep, execution, baseUrl: ep.baseUrl || 'plugin:' + id };
      if (execution !== 'openai-http' || !ep.baseUrl || !ep.apiKey) throw Error('插件执行端点无效');
      return { ...ep, execution };
    }
    const item = read('plugins')?.[id];
    const account = (read('ext-accounts/' + id) || []).find(
      (a: any) => a.enabled && (!accountId || a.id === accountId),
    );
    if (
      !item?.enabled ||
      !item.current.runtime ||
      !account ||
      (account.baseUrl && account.baseUrl !== item.current.runtime.baseUrl)
    )
      throw Error('插件地址或账号已变更');
    return { execution: 'openai-http', baseUrl: item.current.runtime.baseUrl, apiKey: account.apiKey, accountId: account.id, revision: account.revision };
  }
  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function stillSubmitting(id: string) {
    const row = db.prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status?: string } | undefined;
    return !!row && ['submitting', 'queued', 'running', 'processing'].includes(String(row.status));
  }
  function finish(id: string, status: string, result: any, report?: TaskReporter, failure?: number,
    checkpoint?: { product: string; accountId: string; providerModel?: string; origin: string; kind: string; remote?: string }) {
    const remote = checkpoint?.remote;
    const previous = (db.prepare('SELECT status FROM jobs WHERE id=?').get(id) as { status?: string } | undefined)?.status;
    const changed = transaction(() => {
      const { changes } = db.prepare(`UPDATE jobs SET status=?,result=?,updated=?,failure=?,remote=coalesce(?,remote)
        WHERE id=? AND status IN ('submitting','queued','running','processing','unknown')`)
        .run(status, JSON.stringify(result), Date.now() / 1000, failure ? 'HTTP ' + failure : null, remote ?? null, id);
      if (!changes) return false;
      if ((status === 'processing' || status === 'unknown') && remote && checkpoint) {
        saveTaskCheckpoint(db, { jobId: id, ...checkpoint, remote, state: { status, kind: checkpoint.kind, remote } });
      } else clearTaskCheckpoint(db, id);
      return true;
    });
    if (changed && status === 'succeeded') report?.(id, 'task.finished');
    else if (changed && status !== 'processing' && !(status === 'unknown' && previous === 'unknown'))
      report?.(id, 'task.failed');
  }
  const claim = db.prepare('SELECT kind,task FROM request_claims WHERE owner=? AND request=?');
  async function notifyCancel(job: any, id: string) {
    if (/^(stdio|plugin):/.test(String(job?.origin))) {
      const result = await host.callPlugin(String(job.product), 'cancel', { runId: id }).catch(() => null);
      if (result?.cancelled) return 'plugin';
    }
    return 'local';
  }
  async function byKey(a: any, action: string, report?: TaskReporter) {
    const { principal, requestId, kind, scopeId } = a;
    const bound = action === 'cancelBoundTask';
    // 范围校验和读写占用记录共享一个 SQLite 快照，禁止在中间等待。
    db.exec(action === 'lookupRequest' ? 'BEGIN' : 'BEGIN IMMEDIATE');
    let row, cancelled;
    try {
      const current = activeScope(principal.slice(4));
      if (!current || current !== scopeId) {
        db.exec('ROLLBACK');
        return { status: 409, body: { code: 'SCOPE_MISMATCH' } };
      }
      if (action === 'sealRequest') db.prepare('INSERT OR IGNORE INTO request_claims(owner,request,kind) VALUES(?,?,?)')
        .run(principal, requestId, kind);
      row = claim.get(principal, requestId);
      if (bound) {
        if (!row || !row.task || row.task !== a.task || row.kind !== kind) {
          db.exec('ROLLBACK');
          return { status: 409, body: { code: 'TASK_BINDING_MISMATCH' } };
        }
        cancelled = db.prepare(`UPDATE jobs SET status='cancelled'
          WHERE id=? AND owner=? AND kind=? AND request=? AND status IN ('queued','running','processing','unknown')
          RETURNING product,origin`).get(a.task, principal, kind, requestId);
        if (cancelled) clearTaskCheckpoint(db, a.task);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    const identity = { scopeId, idempotencyKey: requestId, endpoint: '/v1/' + paths[kind] };
    if (bound) {
      if (!cancelled) return { status: 409, body: { code: 'TASK_NOT_CANCELLABLE' } };
      report?.(a.task, 'task.failed');
      const cancel_scope = await notifyCancel(cancelled, a.task);
      return { status: 200, body: { ...identity, taskId: a.task, ok: true, cancel_scope } };
    }
    if (row && row.kind !== kind) return { status: 409, body: { code: 'ENDPOINT_CONFLICT' } };
    if (!row) return { status: 200, body: { ...identity, status: 'unknown', sealed: false } };
    return { status: 200, body: row.task === null
      ? { ...identity, status: 'rejected', sealed: true }
      : { ...identity, status: 'accepted', sealed: false, taskId: row.task } };
  }
  function replay(a: any, legacyDigest?: string) {
    const request = String(a.requestId);
    if (request.length > 256) return { status: 400, body: { error: '幂等键过长' } };
    const old: any = db.prepare('SELECT * FROM jobs WHERE owner=? AND request=?').get(a.principal, request);
    if (!old) {
      const row = claim.get(a.principal, request);
      if (!row) return null;
      const code = row.kind !== a.kind ? 'ENDPOINT_CONFLICT'
        : row.task === null ? 'CANCELLED_BEFORE_DISPATCH' : 'TASK_ARCHIVED';
      return { status: 409, body: { code } };
    }
    const digest = old.digest?.startsWith('v2:')
      ? requestDigest(a.kind, a.originalBody ?? a.body)
      : legacyDigest;
    if (!digest) return null;
    return old.digest === digest
      ? { status: 200, body: storedResult(old, a.port) }
      : { status: 409, body: { error: '幂等键已用于其他请求' } };
  }
  async function execute(a: any, chunk?: (data: Buffer) => void, report?: TaskReporter) {
    const { principal, kind, body, task } = a;
    const path = paths[kind];
    if (!path) return missing;
    const prior: any = task
      ? db.prepare('SELECT * FROM jobs WHERE id=? AND owner=? AND kind=?').get(task, principal, kind)
      : null;
    if (task && !prior) return missing;
    if (prior && !['queued', 'running', 'processing'].includes(prior.status) &&
        !(prior.status === 'unknown' && prior.remote))
      return { status: 200, body: storedResult(prior, a.port) };
    if (!task && process.env.NODE_ENV === 'test' && !a.external) {
      if (body.stream) chunk?.(Buffer.from('data: [DONE]\n\n'));
      return {
        status: 200,
        body: {
          model: body.model,
          ...(principal === 'desktop' ? { choices: [{ message: { content: '测试响应' } }] } : {}),
        },
      };
    }
    const product = prior?.product || a.product;
    const asynchronous = ['image', 'video', 'audio', 'transcribe'].includes(kind);
    const request = !task && asynchronous && a.requestId ? String(a.requestId) : null;
    const previous = request && replay(a, hash(JSON.stringify([kind, product, body])));
    if (previous) return previous;
    const ids: string[] = Array.isArray(a.accountIds)
      ? [...new Set<string>(a.accountIds.filter((id: unknown) => typeof id === 'string' && id))]
      : a.accountId ? [a.accountId] : [];
    if (!task && a.quote && (a.quote.accountId !== a.accountId || ids[0] !== a.accountId))
      return { status: 409, body: { code: 'QUOTE_STALE', error: '报价或账号已变化' } };
    if (!task && a.accountId && ids[0] !== a.accountId)
      return { status: 403, body: { code: 'ACCOUNT_MISMATCH', error: '候选账号与已选账号不一致' } };
    const candidates = task ? [prior.account] : ids.length ? ids.slice(0, a.quote ? 1 : 3) : [undefined];
    const attempt = { id: task || randomUUID(), inserted: false, retry: false };
    let result;
    for (const selected of candidates) {
      attempt.retry = false;
      try {
        result = await dispatch(a, selected, prior, attempt, chunk, report);
      } catch (error) {
        // 切换账号时若端点已失效，结束前一次明确拒绝的建单。提交异常已由 dispatch 标为未知。
        if (attempt.inserted && stillSubmitting(attempt.id)) finish(attempt.id, 'failed', {}, report);
        throw error;
      }
      if (!attempt.retry) break;
    }
    if (attempt.inserted && result.status >= 400 && stillSubmitting(attempt.id))
      finish(attempt.id, 'failed', {}, report, result.status);
    return result;
  }

  async function dispatch(a: any, selected: string | undefined, prior: any,
    attempt: { id: string; inserted: boolean; retry: boolean }, chunk?: (data: Buffer) => void, report?: TaskReporter): Promise<any> {
    const { principal, kind, body, task } = a;
    const { id } = attempt;
    const path = paths[kind];
    const product = prior?.product || a.product;
    const asynchronous = ['image', 'video', 'audio', 'transcribe'].includes(kind);
    const request = !task && asynchronous && a.requestId ? String(a.requestId) : null;
    const digest = request ? requestDigest(kind, a.originalBody ?? body) : null;
    const ep = await endpoint(product, selected);
    const stdio = ep.execution === 'plugin' && ep.mode === 'stdio';
    // endpoint 可能经过异步 RPC。复查后到获取租约、建单之间不能再等待。
    const concurrent = request && !attempt.inserted && replay(a);
    if (concurrent) return concurrent;
    if (a.quote && (a.quote.expiresAt <= Date.now() || ep.baseUrl !== a.quote.baseUrl ||
        ep.accountId !== a.quote.accountId || ep.revision !== a.quote.revision ||
        !ep.apiKey || hash(ep.apiKey) !== a.quote.keyHash))
      return { status: 409, body: { code: 'QUOTE_STALE', error: '报价或账号已变化' } };
    if (selected ? ep.accountId !== selected : !stdio || ep.accountId !== 'local')
      return { status: 403, body: { code: 'ACCOUNT_MISMATCH', error: '实际执行账号与已选账号不一致' } };
    if (prior && (prior.origin !== ep.baseUrl || !prior.remote)) return missing;
    const checkpoint = prior ? getTaskCheckpoint(db, prior.id) : null;
    const providerModel = task
      ? recoverProviderModel(product, prior.model, checkpoint, host.manifestFor?.(product)?.service)
      : pureProviderModel(product, a.model ?? body.model);
    const modelId = product && providerModel ? product + '/' + providerModel : undefined;
    const healthTarget = modelId
      ? { modelId, accountId: ep.accountId }
      : null;
    const accountId = ep.accountId;
    const job = { owner: principal, product, account: accountId, kind, origin: ep.baseUrl };
    async function complete(result: any) {
      await materialize(result, job, a.port);
      const text = resultText(result);
      const history = kind === 'generate' ? result : Object.fromEntries(
        ['images', 'audios', 'videos', 'originalUrls'].filter(k => result[k]).map(k => [k, result[k]]));
      finish(id, 'succeeded', { ...history, text }, report);
      success();
    }
    async function completeTask(status: number, result: any, plugin?: any) {
      const remoteId = plugin?.remote || prior?.remote || result.remote || result.task_id || result.taskId || result.id;
      const remote = typeof remoteId === 'string' && remoteId && remoteId !== '.' && remoteId !== '..' ? remoteId : undefined;
      const syncText = kind === 'transcribe' && status === 200 && typeof result.text === 'string';
      const fallback = status !== 202 && (plugin || syncText) ? 'succeeded' : 'processing';
      const state = String(plugin?.state || result.status || result.state || fallback).toLowerCase();
      const normalized = state === 'unknown' ? 'unknown' : ['succeeded', 'completed', 'success'].includes(state)
        ? 'succeeded' : ['failed', 'error'].includes(state)
          ? 'failed' : ['cancelled', 'canceled'].includes(state) ? 'cancelled' : 'processing';
      if (normalized === 'processing' && !remote) throw Error('上游未返回有效任务编号');
      if (normalized === 'succeeded') await materialize(result, job, a.port);
      const response = { ...result, id, status: normalized };
      delete response.remote;
      if (result.task_id) response.task_id = id;
      if (result.taskId) response.taskId = id;
      const safe = result.error || ['failed', 'cancelled', 'unknown'].includes(normalized) ? redactDiagnostics(response) : response;
      finish(id, normalized, safe, report, undefined, { product, accountId, providerModel, origin: ep.baseUrl, kind, remote });
      success();
      const current = db.prepare('SELECT id,owner,status,result FROM jobs WHERE id=?').get(id);
      return { status, localId: id, body: storedResult(current, a.port) };
    }
    async function completeAudio(audio: string, contentType: string) {
      const mime = contentType.split(';')[0].toLowerCase();
      await complete({ audios: ['data:' + (mediaMime(mime, 'audio') ? mime : 'audio/mpeg') + ';base64,' + audio] });
    }
    // 轮询已有远端任务不会再次提交生成，不与新请求争用生成租约。
    if (!task && accountId) {
      const state = scheduler.snapshot(product, accountId);
      const reason = state.state === 'verification' || state.state === 'expired' ? state.state
        : stdio ? null
        : executionDenial(product, a.model, accountId, read('ext-accounts/' + product), a.accountOptions,
          host.manifestFor?.(product)?.tiers ?? read('plugins')?.[product]?.current?.tiers);
      if (reason) {
        const exhausted = reason === 'exhausted';
        const code = exhausted ? 'QUOTA_EXHAUSTED' : ['expired', 'verification'].includes(reason)
          ? 'ACCOUNT_BLOCKED' : 'ACCOUNT_MODEL_UNAUTHORIZED';
        return { status: exhausted ? 429 : 403, body: { code, unavailableReason: reason,
          error: formatUnavailableReason(reason) } };
      }
      const retryAfterMs = Math.max(state.retryAfterMs, healthTarget ? health.remainingMs(healthTarget) : 0,
        modelId ? health.remainingMs(modelId) : 0);
      if (retryAfterMs) return { status: 429, body: { code: 'ACCOUNT_COOLDOWN', retryAfterMs, error: '账号正在冷却' } };
    }
    const lease = !task && accountId ? scheduler.acquireAccountLease(product, accountId) : null;
    if (!task && accountId && !lease) {
      attempt.retry = !a.quote;
      return { status: 429, body: { code: 'ACCOUNT_BUSY', retryAfterMs: 1000, error: '账号正在执行其他任务' } };
    }

    function failure(status: number, detail: any = {}, retry?: number) {
      const explicitRetryable = detail?.retryable === true || detail?.body?.retryable === true;
      const verification = detail?.markSessionFailure === 'verification' || detail?.verification === true ||
        (!explicitRetryable && status === 403 && (verificationRequired(detail) || verificationRequired(detail?.body)));
      const expired = status === 401 || detail?.markSessionFailure === 'expired';
      const denied = status === 403 && !verification && !expired;
      const scope = detail?.cooldownScope ?? detail?.scope;
      if (accountId) {
        if (verification || expired) scheduler.block(product, accountId, verification ? 'verification' : 'expired');
        else if ((status === 429 || denied) && scope === 'account') scheduler.block(product, accountId, 'cooldown', retry);
        else if (status >= 500) scheduler.block(product, accountId, 'backoff');
      }
      const retryAfterMs = denied ? (retry ?? 300_000) : status === 429 ? retry : undefined;
      if (healthTarget && (denied || status === 429 || status >= 500)) {
        health.recordFailure(healthTarget, { status, retryAfterMs, reason: denied ? 'ACCOUNT_MODEL_UNAUTHORIZED' : undefined });
      }
      return Math.max(retryAfterMs ?? 0, accountId ? scheduler.snapshot(product, accountId).retryAfterMs : 0,
        healthTarget ? health.remainingMs(healthTarget) : 0) || undefined;
    }
    function rejected(status: number, detail: any, retry: number, persistSource?: unknown) {
      const evidence = submissionEvidence(detail);
      const uncertain = status >= 500 || status === 408 || evidence.uncertain;
      attempt.retry = !task && !a.quote && !uncertain && !evidence.blocked && safeRejection(status, detail, retry);
      if (!task && !attempt.retry) {
        let remote: string | undefined;
        if (asynchronous && status === 429 && persistSource) {
          const existing = (db.prepare('SELECT remote FROM jobs WHERE id=?').get(id) as { remote?: string } | undefined)?.remote;
          remote = typeof existing === 'string' && existing ? existing : trustedRemoteFromRejection(persistSource);
        }
        finish(id, uncertain ? 'unknown' : 'failed', {}, report, status, remote
          ? { product, accountId, providerModel, origin: ep.baseUrl, kind, remote }
          : undefined);
      }
      return failure(status, detail, Number.isFinite(retry) && retry > 0 ? retry : undefined);
    }
    function rejectionResult(status: number, body: any) {
      if (status !== 429 || !asynchronous || !attempt.inserted || !body || typeof body !== 'object' || Array.isArray(body))
        return { status, body };
      return { status, localId: id, body: { ...body, id } };
    }
    function success() {
      if (!task && healthTarget) health.recordSuccess(healthTarget);
      if (!task && accountId) scheduler.recordSuccess(product, accountId);
    }
    let timeout: NodeJS.Timeout | undefined;
    try {
      if (attempt.inserted) {
        // 沿用同一任务与幂等占用，只有前一次明确未受理且任务仍在提交中才允许切换。
        const updated = db.prepare("UPDATE jobs SET account=?,origin=? WHERE id=? AND status='submitting' AND remote IS NULL")
          .run(accountId, ep.baseUrl, id);
        if (!updated.changes) return { status: 409, body: { error: '任务状态已变化' } };
      } else if (!task) {
        const changes = db
          .prepare(
            "INSERT OR IGNORE INTO jobs(id,owner,kind,product,model,account,origin,status,created,request,digest,prompt) VALUES(?,?,?,?,?,?,?,'submitting',?,?,?,?)",
          )
          .run(
            id,
            principal,
            kind,
            product,
            body.model,
            ep.accountId,
            ep.baseUrl,
            Date.now() / 1000,
            request,
            digest,
            String(body.prompt || '').slice(0, 16000),
          ).changes;
        if (!changes) return (request && replay(a)) || { status: 409, body: { error: '任务已提交' } };
        attempt.inserted = true;
        report?.(id, 'task.started');
      }
      if (ep.execution === 'plugin') {
        // 保持 status='submitting' 直到插件明确受理或返回结果，避免 stdio 插件拒单换号时 409 或遗留 running 僵尸任务。
        const nativeRes = await host.callPlugin(product, 'execute', {
          kind,
          model: task ? providerModel : a.model || providerModel,
          runId: id,
          body: task ? undefined : { ...body, model: a.model || providerModel },
          accountId: ep.accountId,
          profileId: ep.profileId,
          revision: ep.revision,
          webRevision: ep.mode === 'web' ? ep.revision : undefined,
          task,
          remote: prior?.remote,
          port: a.port,
        });
        const status = Number(nativeRes?.status || 200);
        if (status >= 400) {
          const headers = nativeRes?.headers;
          const retry = parseRetryAfterMs(headers?.['retry-after'] ?? headers?.['Retry-After']) ??
            Number(nativeRes?.retryAfterMs ?? nativeRes?.body?.retryAfterMs ?? headers?.['retry-after-ms']);
          const retryAfterMs = rejected(status, pluginRejectionDetail(nativeRes), retry,
            status === 429 ? nativeRes : undefined);
          const errorBody = redactDiagnostics(nativeRes?.body || { error: '上游返回 HTTP ' + status });
          return rejectionResult(status, retryAfterMs ? { ...errorBody, retryAfterMs } : errorBody);
        }
        if (Array.isArray(nativeRes?.chunks) && chunk) {
          const history = streamHistory(chunk);
          for (const part of nativeRes.chunks) {
            history.push(typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part));
          }
          finish(id, 'succeeded', history.result(), report);
          success();
          return { status };
        }
        if (nativeRes?.audio) {
          const mime = String(nativeRes.content_type || 'audio/mpeg').split(';')[0];
          await completeAudio(nativeRes.audio, mime);
          return {
            status,
            localId: id,
            audio: nativeRes.audio,
            content_type: nativeRes.content_type || 'audio/mpeg',
          };
        }
        const result: any = nativeRes?.body || {};
        if (!asynchronous && nativeRes?.state === 'failed') {
          finish(id, 'failed', {}, report);
          failure(502);
          return { status: 502, body: { error: '插件未返回可用结果' } };
        }
        if (!asynchronous) {
          await complete(result);
          return { status, localId: id, body: publicResult(result) };
        }
        return await completeTask(status, result, nativeRes);
      }
      const payload = task ? undefined : { ...body, model: a.model };
      const url = ep.baseUrl + '/' + path + (task ? '/' + encodeURIComponent(prior.remote) : '');
      const controller = new AbortController();
      function armTimeout(message: string) {
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(Error(message)), 120_000);
      }
      armTimeout('上游首包超时');
      const response = await fetch(url, {
        method: task ? 'GET' : 'POST',
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + ep.apiKey,
          'Content-Type': 'application/json',
          ...(request ? { 'Idempotency-Key': request } : {}),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      // 响应头到达后改为空闲计时，SSE、JSON 和音频均按实际到达的字节续期。
      armTimeout('上游响应空闲超时');
      const upstream = response.body ? new Response(response.body.pipeThrough(new TransformStream({
        transform(bytes, stream) {
          if (bytes.byteLength) armTimeout('上游响应空闲超时');
          stream.enqueue(bytes);
        },
        flush() { clearTimeout(timeout); },
      })), response) : response;
      const ct = upstream.headers.get('content-type') || 'application/json';
      const status = upstream.status;
      if (!upstream.ok) {
        const retry = parseRetryAfterMs(upstream.headers.get('retry-after')) ??
          Number(upstream.headers.get('retry-after-ms'));
        const rejection = status === 403 || status === 429 ? await rejectionDetail(upstream) : undefined;
        if (rejection === undefined) await upstream.body?.cancel().catch(() => {});
        const retryAfterMs = rejected(status, rejection?.detail, retry,
          status === 429 ? rejection?.persist : undefined);
        return rejectionResult(status, { error: '上游返回 HTTP ' + status, retryAfterMs });
      }
      if (ct.includes('text/event-stream') && upstream.body && chunk) {
        const history = streamHistory(chunk);
        for await (const part of upstream.body as any) history.push(Buffer.from(part));
        finish(id, 'succeeded', history.result(), report);
        success();
        return { status };
      }
      if (kind === 'speech' && !ct.includes('json')) {
        const audio = Buffer.from(await upstream.arrayBuffer()).toString('base64');
        await completeAudio(audio, ct);
        return { status, localId: id, audio, content_type: ct };
      }
      const result: any = await upstream.json();
      if (!asynchronous) {
        await complete(result);
        return { status, localId: id, body: publicResult(result) };
      }
      return await completeTask(status, result);
    } catch (e) {
      if (!task) finish(id, 'unknown', {}, report);
      failure(502, e);
      throw e;
    } finally {
      clearTimeout(timeout);
      if (lease) scheduler.releaseAccountLease(lease);
    }
  }
  function refreshRequest(id: string, port: number) {
    const job = db.prepare(`SELECT id,owner,kind,product,model FROM jobs
      WHERE id=? AND remote IS NOT NULL AND status IN ('queued','running','processing','unknown')`).get(id);
    if (!job) throw Error('任务没有可查询的远端记录');
    return { principal: job.owner, task: job.id, kind: job.kind, product: job.product, model: job.model, port };
  }
  async function run(action: string, a: any = {}, chunk?: (data: Buffer) => void, report?: TaskReporter): Promise<any> {
    switch (action) {
      case 'status':
        return host.statusAll();
      case 'models':
        return host.callPlugin(a.product, action, a);
      case 'lookupRequest':
      case 'sealRequest':
      case 'cancelBoundTask':
        return byKey(a, action, report);
      case 'replay':
        return replay(a);
      case 'execute':
        return execute(a, chunk, report);
      case 'issueKey': {
        const name = String(a.name || '').trim();
        if (!name || name.length > 64) throw Error('请输入客户端名称，最多 64 个字符');
        const token = 'pgk-' + randomBytes(24).toString('base64url');
        db.prepare('INSERT INTO api_keys(id,name,key_prefix,key_hash,created_at) VALUES(?,?,?,?,?)').run(
          randomBytes(8).toString('hex'),
          name,
          token.slice(0, 10) + '...',
          hash(token),
          now(),
        );
        return token;
      }
      case 'keys':
        return db
          .prepare(
            'SELECT id,name,key_prefix AS prefix,revoked FROM api_keys ORDER BY created_at DESC,rowid DESC',
          )
          .all();
      case 'verify': {
        const keyHash = hash(a.token);
        const row = a.readOnly
          ? db.prepare('SELECT id FROM api_keys WHERE key_hash=? AND revoked=0').get(keyHash)
          : db
          .prepare('UPDATE api_keys SET last_used_at=? WHERE key_hash=? AND revoked=0 RETURNING id')
          .get(now(), keyHash);
        if (!row) return null;
        const scopeId = activeScope(String(row.id));
        return scopeId ? { principal: 'key:' + row.id, scopeId } : null;
      }
      case 'revoke':
        return !!db.prepare('UPDATE api_keys SET revoked=1 WHERE id=? AND revoked=0').run(a.id).changes;
      case 'tasks':
        return history(a);
      case 'refreshTask': {
        const result = await execute(refreshRequest(a.id, a.port), undefined, report);
        if (result.status >= 400) throw Error('暂未获取到上游状态，请稍后重试');
        return true;
      }
      case 'taskDetail': {
        const r: any = db
          .prepare('SELECT id,kind,model,status,created,prompt,result,owner FROM jobs WHERE id=?')
          .get(a.id);
        if (!r && legacy) {
          return archiveDetail(db, join(home, 'tasks.db'), a.id);
        }
        if (!r) throw Error('找不到任务');
        const { result, owner, ...detail } = r,
          media = JSON.parse(result || '{}');
        return {
          ...detail,
          text: resultText(media),
          images: urls(media, r, 'image'),
          videos: urls(media, r, 'video'),
          audios: urls(media, r, 'audio'),
        };
      }
      case 'clientCancel':
      case 'cancel': {
        const id = a.task || a.id,
          owner = action === 'cancel' ? null : a.principal;
        if (!db.prepare('SELECT 1 FROM jobs WHERE id=? AND (? IS NULL OR owner=?)').get(id, owner, owner))
          return missing;
        const job = transaction(() => {
          const row = db.prepare(`UPDATE jobs SET status='cancelled' WHERE id=? AND (? IS NULL OR owner=?)
            AND status IN ('queued','running','processing','unknown') RETURNING product,origin`).get(id, owner, owner);
          if (row) clearTaskCheckpoint(db, id);
          return row;
        });
        const ok = !!job;
        if (ok) report?.(id, 'task.failed');
        const cancel_scope = ok ? await notifyCancel(job, id) : 'local';
        if (action === 'cancel') {
          if (!ok) throw Error('任务无法取消');
          return true;
        }
        return { status: ok ? 200 : 409, body: { ok, cancel_scope } };
      }
      case 'usage':
        return analytics(db, [1, 7, 30, 90, 365].includes(a.days) ? a.days : 30);
      case 'clientUsage':
        return analytics(db, a.days, a.principal);
      case 'asset':
        return asset(a.id, a.principal);
      case 'previewAsset':
        return previewAsset(a);
      case 'logs':
        return {
          ok: true,
          text: (history() as Record<string, unknown>[])
            .map((t) => [t.created, t.kind, t.status, t.id].join(' '))
            .join('\n'),
        };
      case 'backups':
        return {
          ok: true,
          backups: readdirSync(backups)
            .filter((n) => /^\d+-[a-f0-9]+\.json$/.test(n))
            .sort()
            .reverse()
            .map((n) => ({
              id: n.slice(0, -5),
              created_at: new Date(Number(n.split('-')[0])).toISOString(),
            })),
        };
      case 'createBackup': {
        const id = Date.now() + '-' + randomBytes(4).toString('hex');
        writeFileSync(
          join(backups, id + '.json'),
          JSON.stringify({ settings: read('settings'), groups: read('groups'), plugins: read('plugins') }),
          { flag: 'wx', mode: 0o600 },
        );
        return { ok: true, backup_id: id };
      }
      default:
        throw Error('未知操作');
    }
  }
  return Object.assign(run, {
    scheduler,
    refreshRequest,
    close: () => db.close(),
    listActiveCheckpoints: (product: string) => listActiveCheckpointsFromHome(product, home),
  });
}

export function listActiveCheckpoints(product: string, home: string) {
  return listActiveCheckpointsFromHome(product, home);
}
