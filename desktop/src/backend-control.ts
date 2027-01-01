import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type RuntimeInfo = { port: number; token: string; pid: number };

export function readRuntimeInfo(home: string): RuntimeInfo {
  const parsed = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  return {
    port: Number(parsed?.port),
    token: String(parsed?.token || ''),
    pid: Number(parsed?.pid),
  };
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

export function readPingPayload(data: unknown): { ok: boolean; version: string; pid: number } {
  if (data === 'prismgate-service-ipc-v4') return { ok: true, version: '', pid: 0 };
  if (data && typeof data === 'object') {
    const payload = data as { protocol?: unknown; version?: unknown; pid?: unknown };
    if (payload.protocol === 'prismgate-service-ipc-v4') {
      return {
        ok: true,
        version: typeof payload.version === 'string' ? payload.version.trim() : '',
        pid: Number.isInteger(payload.pid) ? Number(payload.pid) : 0,
      };
    }
  }
  return { ok: false, version: '', pid: 0 };
}

export async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) await sleep(200);
  return !isPidAlive(pid);
}

export async function pingRuntime(home: string): Promise<{ ok: boolean; version: string; pid: number }> {
  let runtime: RuntimeInfo;
  try {
    runtime = readRuntimeInfo(home);
  } catch {
    return { ok: false, version: '', pid: 0 };
  }
  if (!Number.isInteger(runtime.port) || runtime.port < 1 || runtime.port > 65535 || !runtime.token) {
    return { ok: false, version: '', pid: 0 };
  }
  try {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'ping', args: {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    const payload = (await response.json()) as any;
    const ping = readPingPayload(payload?.data);
    if (!ping.ok) return { ok: false, version: '', pid: 0 };
    return { ok: true, version: ping.version, pid: ping.pid || runtime.pid };
  } catch {
    return { ok: false, version: '', pid: 0 };
  }
}

export async function stopVerifiedBackend(
  home: string,
  opts?: { ifIdle?: boolean },
): Promise<{ pid: number; busy: number }> {
  const ping = await pingRuntime(home);
  if (!ping.ok) return { pid: 0, busy: opts?.ifIdle ? 1 : 0 };

  let runtime: RuntimeInfo;
  try {
    runtime = readRuntimeInfo(home);
  } catch {
    return { pid: 0, busy: opts?.ifIdle ? 1 : 0 };
  }

  let shutdownResult: any = null;
  try {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'shutdown', args: opts?.ifIdle ? { ifIdle: true } : {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
    shutdownResult = await response.json();
  } catch {
    shutdownResult = { error: 'shutdown failed' };
  }
  const busy = Number(shutdownResult?.data?.busy);
  if (opts?.ifIdle && Number.isInteger(busy) && busy > 0) {
    return { pid: ping.pid, busy };
  }

  const unknownShutdown = Boolean(shutdownResult?.error) || shutdownResult?.data?.ok !== true;
  if (ping.pid > 0) {
    const exited = await waitForPidExit(ping.pid, unknownShutdown ? 1500 : 15000);
    // 要求空闲才停止时，没有明确答复就可能仍在生成。保留进程，由调用方按 PID 存活中止更新。
    if (!exited && !(opts?.ifIdle && unknownShutdown)) {
      try {
        process.kill(ping.pid);
      } catch {}
      await waitForPidExit(ping.pid, 5000);
    }
  }
  return { pid: ping.pid, busy: 0 };
}
