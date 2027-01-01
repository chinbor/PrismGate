import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export type TaskCheckpoint = {
  job_id: string;
  product: string;
  account_id: string;
  provider_model: string;
  remote: string;
  origin: string;
  state_json: string;
  updated_at: number;
};

export type TaskCheckpointInput = {
  jobId: string;
  product: string;
  accountId?: string;
  providerModel?: string;
  remote?: string;
  origin?: string;
  state?: unknown;
};

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled', 'canceled']);
const ACTIVE_CHECKPOINT_STATUSES = "'submitting','queued','running','processing','unknown'";
const REMOTE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/;
const BODY_REMOTE_KEYS = ['remote', 'remoteId', 'remote_id', 'remoteTaskId', 'task_id', 'taskId',
  'upstreamTaskId', 'upstream_task_id', 'jobId', 'job_id'] as const;
const ERROR_REMOTE_KEYS = ['upstreamTaskId', 'upstream_task_id', 'remote', 'task_id', 'taskId'] as const;
const HEADER_REMOTE_KEYS = ['x-task-id', 'x-job-id', 'x-remote-id'] as const;

export function isTerminalTaskStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_STATUSES.has(status);
}

/** 仅接受白名单字符的结构化编号；不做 trim、反转义或 URL/路径猜测。 */
export function persistableRemoteId(value: unknown): string | undefined {
  return typeof value === 'string' && REMOTE_ID.test(value) ? value : undefined;
}

function collectPath(value: unknown, found: Set<string>): boolean {
  if (value == null || value === '') return true;
  const id = persistableRemoteId(value);
  if (!id) return false;
  found.add(id);
  return true;
}

function collectKeys(node: unknown, keys: readonly string[], found: Set<string>): boolean {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return true;
  for (const key of keys) {
    if (!Object.hasOwn(node, key)) continue;
    if (!collectPath((node as Record<string, unknown>)[key], found)) return false;
  }
  return true;
}

/**
 * 只从明确路径提取 429 可查询编号：顶层/body/error 的结构化字段，以及 X-Task-Id 类响应头。
 * Location、合成 remote、metadata、请求回显、损坏响应都不会进入持久化。
 */
export function trustedRemoteFromRejection(source: unknown): string | undefined {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const input = source as Record<string, unknown>;
  if (input.damaged === true) return undefined;
  const found = new Set<string>();
  const body = input.body && typeof input.body === 'object' && !Array.isArray(input.body)
    ? input.body as Record<string, unknown> : undefined;
  if (!collectKeys(input, BODY_REMOTE_KEYS, found)) return undefined;
  if (!collectKeys(body, BODY_REMOTE_KEYS, found)) return undefined;
  if (!collectKeys(input.error, ERROR_REMOTE_KEYS, found) || !collectKeys(body?.error, ERROR_REMOTE_KEYS, found))
    return undefined;
  if (input.headers && typeof input.headers === 'object') {
    for (const [key, value] of Object.entries(input.headers)) {
      if (!HEADER_REMOTE_KEYS.some(name => name === key.toLowerCase())) continue;
      const id = Array.isArray(value) && value.length === 1 ? value[0] : value;
      if (!collectPath(id, found)) return undefined;
    }
  }
  return found.size === 1 ? [...found][0] : undefined;
}

export function ensureTaskCheckpointTable(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_checkpoints(
    job_id TEXT PRIMARY KEY,
    product TEXT,
    account_id TEXT,
    provider_model TEXT,
    remote TEXT,
    origin TEXT,
    state_json TEXT,
    updated_at REAL
  );
  CREATE INDEX IF NOT EXISTS task_checkpoints_product ON task_checkpoints(product);`);
}

export function reconcileTaskCheckpoints(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      DELETE FROM task_checkpoints WHERE NOT EXISTS (
        SELECT 1 FROM jobs j WHERE j.id=job_id AND j.status IN (${ACTIVE_CHECKPOINT_STATUSES})
          AND j.product=task_checkpoints.product AND coalesce(j.account,'')=account_id
          AND j.origin=task_checkpoints.origin AND length(task_checkpoints.remote)>0
          AND (coalesce(j.remote,'')='' OR j.remote=task_checkpoints.remote)
      );
      UPDATE jobs SET remote=(SELECT remote FROM task_checkpoints WHERE job_id=jobs.id)
        WHERE coalesce(remote,'')='' AND id IN (SELECT job_id FROM task_checkpoints);
      UPDATE jobs SET status=CASE WHEN coalesce(remote,'')='' THEN 'unknown' ELSE 'processing' END
        WHERE status='submitting' OR (status='running' AND coalesce(remote,'')='');
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function saveTaskCheckpoint(db: DatabaseSync, input: TaskCheckpointInput) {
  if (!input.jobId || !input.product) return;
  ensureTaskCheckpointTable(db);
  db.prepare(
    `INSERT INTO task_checkpoints(job_id,product,account_id,provider_model,remote,origin,state_json,updated_at)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(job_id) DO UPDATE SET
       product=excluded.product,
       account_id=excluded.account_id,
       provider_model=excluded.provider_model,
       remote=excluded.remote,
       origin=excluded.origin,
       state_json=excluded.state_json,
       updated_at=excluded.updated_at`,
  ).run(
    input.jobId,
    input.product,
    input.accountId ?? '',
    input.providerModel ?? '',
    input.remote ?? '',
    input.origin ?? '',
    JSON.stringify(input.state ?? {}),
    Date.now() / 1000,
  );
}

export function clearTaskCheckpoint(db: DatabaseSync, jobId: string) {
  if (!jobId) return;
  ensureTaskCheckpointTable(db);
  db.prepare('DELETE FROM task_checkpoints WHERE job_id=?').run(jobId);
}

export function getTaskCheckpoint(db: DatabaseSync, jobId: string): TaskCheckpoint | null {
  if (!jobId) return null;
  ensureTaskCheckpointTable(db);
  const row = db.prepare('SELECT * FROM task_checkpoints WHERE job_id=?').get(jobId) as TaskCheckpoint | undefined;
  return row ?? null;
}

export function listActiveCheckpoints(product: string, home: string): TaskCheckpoint[] {
  if (!product || !home) return [];
  const file = join(home, 'tasks.db');
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file);
  try {
    ensureTaskCheckpointTable(db);
    return db
      .prepare('SELECT * FROM task_checkpoints WHERE product=? ORDER BY updated_at DESC, job_id DESC')
      .all(product) as TaskCheckpoint[];
  } finally {
    db.close();
  }
}

export function pureProviderModel(product: string | undefined, rawModel: unknown): string | undefined {
  if (typeof rawModel !== 'string' || !rawModel) return undefined;
  if (product && rawModel.startsWith(product + '/')) return rawModel.slice(product.length + 1);
  return rawModel;
}

export function recoverProviderModel(
  product: string | undefined,
  rawModel: unknown,
  checkpoint?: TaskCheckpoint | null,
  service?: string,
): string | undefined {
  if (checkpoint?.provider_model) return checkpoint.provider_model;
  if (typeof rawModel !== 'string' || !rawModel) return undefined;
  if (product && rawModel.startsWith(product + '/')) return rawModel.slice(product.length + 1);
  // 仅剥离已知服务前缀，组织/模型也是合法的上游标识。
  if ((service && rawModel.startsWith(service + '/')) || rawModel.startsWith('legacy2api/') || (product &&
      (rawModel.startsWith(product + '2api/') || rawModel.startsWith('extension-' + product + '/'))))
    return rawModel.slice(rawModel.indexOf('/') + 1);
  return rawModel;
}
