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

export function isTerminalTaskStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_STATUSES.has(status);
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
): string | undefined {
  if (checkpoint?.provider_model) return checkpoint.provider_model;
  if (typeof rawModel !== 'string' || !rawModel) return undefined;
  if (product && rawModel.startsWith(product + '/')) return rawModel.slice(product.length + 1);
  const slash = rawModel.indexOf('/');
  // 历史任务可能把旧服务前缀写进 jobs.model，例如 legacy2api/clip。轮询时剥掉非产品前缀。
  if (slash > 0 && product && rawModel.slice(0, slash) !== product) return rawModel.slice(slash + 1);
  return rawModel;
}
