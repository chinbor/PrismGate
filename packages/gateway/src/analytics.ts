import type { DatabaseSync } from 'node:sqlite';

function bucket() {
  return { total: 0, succeeded: 0, failed: 0, cancelled: 0, other: 0 };
}
type Bucket = ReturnType<typeof bucket>;
function record(b: Bucket, state: string) {
  b.total++;
  if (state === 'succeeded' || state === 'failed' || state === 'cancelled') b[state]++;
  else b.other++;
}
function stats(b: Bucket) {
  const completed = b.succeeded + b.failed;
  return { ...b, success_rate: completed ? Math.round((1000 * b.succeeded) / completed) / 10 : null };
}

function localDate(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function average(seconds: number, samples: number) {
  return samples ? Math.round((seconds * 100) / samples) / 100 : null;
}

export function analytics(db: DatabaseSync, days: number, owner?: string, archive = false) {
  const now = Date.now() / 1000;
  const today = new Date(now * 1000).setHours(0, 0, 0, 0) / 1000;
  // 日图按本地自然日展示，汇总仍沿用滚动时间窗。
  const daily = new Map<string, Bucket>();
  for (let offset = Math.min(days, 90) - 1; offset >= 0; offset--) {
    const date = new Date(today * 1000);
    date.setDate(date.getDate() - offset);
    daily.set(localDate(date), bucket());
  }
  const durations: number[] = [];
  let totalSeconds = 0;
  const cut = now - days * 86400;
  const windows = { today: bucket(), last_7d: bucket(), last_30d: bucket(), window: bucket() };
  const gateways = new Map<string, { counts: Bucket; seconds: number; samples: number }>();
  const models = new Map<
    string,
    { service: string; model: string; counts: Bucket; seconds: number; samples: number }
  >();
  const kinds: Record<string, number> = Object.create(null);
  const errors = new Map<string, number>();
  let failover = 0;
  const since = Math.min(cut, now - 30 * 86400);
  // 历史库仅供桌面查看，公开 API 始终按调用方过滤新任务库。
  const columns = archive
    ? new Set(
        db
          .prepare('PRAGMA table_info(v1_tasks)')
          .all()
          .map((r) => r.name),
      )
    : null;
  const col = (name: string) => (columns?.has(name) ? name : 'NULL');
  const rows = archive
    ? db
        .prepare(
          'SELECT kind,status,model,created_at AS created,' +
            col('updated_at') +
            ' AS updated,' +
            col('service') +
            ' AS product,' +
            col('failover') +
            ' AS failover FROM v1_tasks WHERE created_at>=?',
        )
        .iterate(since)
    : db
        .prepare(
          'SELECT kind,status,model,created,updated,product,failure FROM jobs WHERE created>=? AND (? IS NULL OR owner=?)',
        )
        .iterate(since, owner ?? null, owner ?? null);
  for (const row of rows) {
    const created = Number(row.created),
      status = String(row.status),
      service = String(row.product || 'unknown');
    if (created >= today) record(windows.today, status);
    if (created >= now - 7 * 86400) record(windows.last_7d, status);
    if (created >= now - 30 * 86400) record(windows.last_30d, status);
    if (created < cut) continue;
    record(windows.window, status);
    const kind = String(row.kind || 'unknown');
    kinds[kind] = (kinds[kind] || 0) + 1;
    const day = daily.get(localDate(new Date(created * 1000)));
    if (day) record(day, status);
    if (!gateways.has(service)) gateways.set(service, { counts: bucket(), seconds: 0, samples: 0 });
    const gateway = gateways.get(service)!;
    record(gateway.counts, status);
    const model = String(row.model || 'unknown');
    const key = JSON.stringify([service, model]);
    if (!models.has(key)) models.set(key, { service, model, counts: bucket(), seconds: 0, samples: 0 });
    const item = models.get(key)!;
    record(item.counts, status);
    const duration = Number(row.updated) - created;
    if ((status === 'succeeded' || status === 'failed') && Number.isFinite(duration) && duration >= 0) {
      durations.push(duration);
      totalSeconds += duration;
      gateway.seconds += duration;
      gateway.samples++;
      item.seconds += duration;
      item.samples++;
    }
    if (status === 'succeeded' && row.failover) failover++;
    if (status === 'failed') {
      const label = /^HTTP [45][0-9]{2}$/.test(String(row.failure)) ? String(row.failure) : '任务失败';
      errors.set(label, (errors.get(label) || 0) + 1);
    }
  }
  durations.sort((a, b) => a - b);
  const samples = durations.length;
  // 最近秩法，分位数取自实际观测值。
  const percentile = (p: number) =>
    samples ? Math.round(durations[Math.ceil(samples * p) - 1] * 100) / 100 : null;
  return {
    window_days: days,
    daily_series: [...daily].map(([date, { total, succeeded, failed, cancelled, other }]) => ({
      date, total, succeeded, failed, other: other + cancelled,
    })),
    latency: {
      avg_sec: average(totalSeconds, samples),
      p50_sec: percentile(0.5),
      p95_sec: percentile(0.95),
      samples,
    },
    kinds,
    by_kind: kinds,
    summary: {
      ...stats(windows.window),
      today: stats(windows.today),
      last_7d: stats(windows.last_7d),
      last_30d: stats(windows.last_30d),
      window: stats(windows.window),
    },
    by_gateway: Object.fromEntries(
      [...gateways].map(([name, { counts, seconds, samples }]) => [
        name,
        { ...stats(counts), avg_duration_sec: average(seconds, samples) },
      ]),
    ),
    top_models: [...models.values()]
      .sort((a, b) => b.counts.total - a.counts.total)
      .slice(0, 15)
      .map(({ service, model, counts, seconds, samples }) => ({
        service,
        model,
        ...stats(counts),
        avg_duration_sec: average(seconds, samples),
      })),
    top_errors: [...errors]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([error, count]) => ({ error, count })),
    failover_succeeded: failover,
    cost_status: 'unknown',
    cost_note: '未接入上游账单，未估算费用。',
  };
}
