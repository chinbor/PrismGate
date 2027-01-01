// @ts-expect-error SDK 上下文模块没有独立的 .d.mts 声明
import { readConfig, updateAccount } from '../../plugin-sdk/context.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { redactDiagnostics, redactText } from './redaction.js';
import { createInterface } from 'node:readline';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { assertHostVersion } from './code-install.js';
import { bundleDigest, safeFile, isCodeManifest } from './code-bundle.js';
import { products, providerDirs, inspectProvider } from './packages.js';
import {
  canaryStatusPlan,
  createPluginRegistry,
  isPluginEffectivelyAvailable,
} from './plugin-registry.js';
import type { AccountScheduler } from './account-scheduler.js';
import type { HookStage } from './core-plugins.js';
import type { ContributionSummary, PluginEvent } from '../../plugin-sdk/index.js';

export type PluginLogEntry = {
  ts: number;
  level: 'info' | 'warn' | 'error';
  source: 'stderr' | 'rpc' | 'lifecycle' | 'dev-watch';
  message: string;
  method?: string;
  durationMs?: number;
};

const MAX_PLUGIN_LOGS = 100;
const MAX_LOG_MESSAGE_LEN = 500;

/**
 * 脱敏插件诊断日志中的凭据与隐私信息，并将单条日志限制在 500 字符以内。
 */
export function redactLogText(raw: string): string {
  const input = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!input) return '';
  const redacted = String(redactDiagnostics(input) ?? '');
  if (redacted.length <= MAX_LOG_MESSAGE_LEN) return redacted;
  return redacted.slice(0, MAX_LOG_MESSAGE_LEN - 3) + '...';
}

type LogCallback = (entry: Omit<PluginLogEntry, 'ts'>) => void;

// 单个请求自身最长 175 秒。注销前最多等 90 秒，给桌面端 180 秒的调用上限留出余量。
const DRAIN_TIMEOUT_MS = 90_000;
/** 无在途 RPC 时的默认空闲回收时间。keepAlive 不得把它缩短。 */
export const PLUGIN_IDLE_MS = 120_000;
/** 插件申请的空闲延迟上限。 */
export const PLUGIN_KEEP_ALIVE_MAX_MS = 15 * 60_000;
/** 保活期内拒绝会替换进程的更新/热重载，避免误报成功。 */
export const PLUGIN_KEEP_ALIVE_BUSY =
  '插件仍有保活中的异步任务，请等待完成后再更新或重载';

/** 轮询已有任务时宿主会带上 task 或 remote，这类 execute 不得授予或续租 keepAlive。 */
export function isExecuteKeepAlivePoll(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false;
  const value = args as Record<string, unknown>;
  if (value.task != null && value.task !== '') return true;
  return typeof value.remote === 'string' ? value.remote.trim() !== '' : value.remote != null && value.remote !== '';
}

/**
 * 仅当 execute 返回 status=202、state=processing、remote 非空且顶层 keepAliveMs 为正有限数字时，
 * 才承认这次空闲延迟申请。返回值已按上限截断。
 */
export function readExecuteKeepAlive(result: unknown): number | null {
  if (!result || typeof result !== 'object') return null;
  const value = result as Record<string, unknown>;
  if (value.status !== 202 || value.state !== 'processing') return null;
  if (typeof value.remote !== 'string' || value.remote.trim() === '') return null;
  if (typeof value.keepAliveMs !== 'number' || !Number.isFinite(value.keepAliveMs) || value.keepAliveMs <= 0) {
    return null;
  }
  return Math.min(value.keepAliveMs, PLUGIN_KEEP_ALIVE_MAX_MS);
}

/** 空闲关闭延迟取默认 120 秒与仍有效的绝对截止时间中的较大剩余值。 */
export function pluginIdleCloseDelayMs(
  now: number,
  keepAliveDeadline = 0,
  idleMs = PLUGIN_IDLE_MS,
): number {
  const deadline = Number.isFinite(keepAliveDeadline) ? keepAliveDeadline : 0;
  return Math.max(0, Math.max(now + idleMs, deadline) - now);
}

/**
 * 只保留当前最长的绝对截止时间。初次 execute 可把截止推到更晚；
 * 轮询和无关 RPC 既不续租也不缩短。
 */
export class PluginKeepAliveLeases {
  private deadline = 0;

  noteRpc(method: string, args: unknown, result: unknown, now: number): void {
    if (method !== 'execute' || isExecuteKeepAlivePoll(args)) return;
    const keepAliveMs = readExecuteKeepAlive(result);
    if (keepAliveMs == null) return;
    const next = now + keepAliveMs;
    if (next > this.deadline) this.deadline = next;
  }

  idleDelayMs(now: number): number {
    if (this.deadline <= now) this.deadline = 0;
    return pluginIdleCloseDelayMs(now, this.deadline);
  }

  remainingMs(now: number): number {
    if (this.deadline <= now) {
      this.deadline = 0;
      return 0;
    }
    return this.deadline - now;
  }
}

type Options = {
  drainTimeoutMs?: number;
  pluginsRoot: string;
  home?: string;
  read: (key: string) => any;
  save: (key: string, value: any, source?: string) => void;
  onReload?: (id: string) => void;
  contributions?: () => ContributionSummary;
  onMiddleware?: (id: string, declaration?: { hooks: HookStage[]; order: number }) => void;
};
type Job = {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
  args: Record<string, unknown>;
  startedAt: number;
};
type StreamListener = {
  onChunk: (data: any) => void;
  onEnd?: (status?: string, error?: string) => void;
};

function deriveBridgeToken(masterToken: string, pluginId: string) {
  const mac = createHmac('sha256', masterToken)
    .update('prismgate-bridge-v1:' + pluginId)
    .digest('hex');
  return `pgp1.${pluginId}.${mac}`;
}

function readBridgeEnv(home: string | undefined, pluginId: string): Record<string, string> {
  if (!home) return {};
  const bridgePath = path.join(home, 'web-bridge.json');
  if (!fs.existsSync(bridgePath)) return {};
  try {
    const info = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
    if (!info?.port || typeof info?.token !== 'string') return {};
    return {
      PRISMGATE_BRIDGE_URL: `http://127.0.0.1:${info.port}`,
      PRISMGATE_BRIDGE_TOKEN: deriveBridgeToken(info.token, pluginId),
    };
  } catch {
    return {};
  }
}
const allowed = new Set([
  'status',
  'models',
  'refreshModels',
  'endpoint',
  'execute',
  'cancel',
  'syncWebAccount',
  'webAuthConfig',
  'externalLogin',
  'externalKeepalive',
  'accounts',
  'revealIdentity',
  'login',
  'deviceAuthStart',
  'deviceAuthPoll',
  'sync',
  'poll',
  'submitCode',
  'toggleAccount',
  'removeAccount',
  'testModel',
  'power',
]);

class PluginProcess {
  private shared: boolean;
  private models: string[] = [];
  private serial = 0;
  private consecutiveTimeouts = 0;
  private timedOut = new Set<number>();
  private jobs = new Map<number, Job>();
  private submissions = new Set<Promise<unknown>>();
  private streamListeners = new Map<string, StreamListener>();
  private child: ChildProcessWithoutNullStreams;
  private draining = false;
  private stopped = false;
  private idle?: NodeJS.Timeout;
  private keepAlive = new PluginKeepAliveLeases();
  private drainDeadline?: NodeJS.Timeout;
  private exitDeadline?: NodeJS.Timeout;
  private finishExit!: () => void;
  protocolVersion = 1;
  capabilities = { streaming: false, cancel: false };
  power = false;
  private onLog?: LogCallback;
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  constructor(
    readonly id: string,
    readonly service: string,
    dir: string,
    manifest: any,
    opts: Options,
    onClose: () => void,
    isExternal = false,
    onLog?: LogCallback,
    eventOnly = false,
  ) {
    this.onLog = onLog;
    this.shared = manifest.adapter === 'node-stdio';
    const entryPath = path.join(dir, manifest.entry);
    const extension = manifest.pluginKind === 'middleware' || manifest.pluginKind === 'panel';
    const useSandbox = extension ||
      !this.shared &&
      isExternal &&
      Boolean(manifest.permissions) &&
      manifest.permissions.filesystem !== 'host' &&
      !manifest.permissions.cli?.length;
    let pluginDataDir: string | undefined;
    if (useSandbox && !extension && opts.home) {
      pluginDataDir = path.join(opts.home, 'plugin-data', id);
      fs.mkdirSync(pluginDataDir, { recursive: true });
      pluginDataDir = fs.realpathSync(pluginDataDir);
    }
    const passEnv: Record<string, string | undefined> = extension ? {} : {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      GM_PROXY_URL: process.env.GM_PROXY_URL,
      ...(manifest.permissions ? { PRISMGATE_PLUGIN_PERMISSIONS: JSON.stringify(manifest.permissions) } : {}),
      ...(isExternal ? readBridgeEnv(opts.home, id) : {}),
      ...(pluginDataDir ? { PRISMGATE_PLUGIN_DATA_DIR: pluginDataDir } : {}),
    };
    if (!extension && process.env.NODE_ENV === 'test') {
      passEnv.NODE_ENV = 'test';
      if (process.env.PRISMGATE_TEST_PROVIDERS) passEnv.PRISMGATE_TEST_PROVIDERS = process.env.PRISMGATE_TEST_PROVIDERS;
      passEnv.PRISMGATE_NEXT_HOME = process.env.PRISMGATE_NEXT_HOME;
    }
    const processDir = path.resolve(__dirname, '..');
    const sdkDir = path.resolve(processDir, '../packages/plugin-sdk');
    const processScript = eventOnly ? path.join(sdkDir, 'context.mjs') : path.join(processDir, 'plugin-process.mjs');
    let spawnArgs: string[];
    if (this.shared) {
      spawnArgs = ['--permission', '--allow-fs-read=' + dir, entryPath];
    } else if (useSandbox) {
      const readPaths = new Set<string>(extension
        ? [dir, processScript, path.resolve(processDir, 'plugin-thread.mjs')]
        : [dir, processDir]);
      if (fs.existsSync(sdkDir)) readPaths.add(sdkDir);
      for (const nm of extension ? [] : [
        path.resolve(processDir, 'node_modules'),
        path.resolve(processDir, '../node_modules'),
      ]) {
        if (fs.existsSync(nm)) readPaths.add(nm);
      }
      if (pluginDataDir && manifest.permissions.filesystem === 'plugin-data') {
        readPaths.add(pluginDataDir);
      }
      spawnArgs = ['--permission', '--allow-worker'];
      for (const p of readPaths) {
        spawnArgs.push('--allow-fs-read=' + (fs.existsSync(p) ? fs.realpathSync(p) : p));
      }
      if (pluginDataDir && manifest.permissions.filesystem === 'plugin-data') {
        const realData = fs.existsSync(pluginDataDir) ? fs.realpathSync(pluginDataDir) : pluginDataDir;
        spawnArgs.push('--allow-fs-write=' + realData);
      }
      spawnArgs.push(processScript);
    } else {
      spawnArgs = [processScript];
    }
    this.child = spawn(process.execPath, spawnArgs, {
      cwd: dir,
      env: this.shared ? {} : passEnv,
      windowsHide: true,
      stdio: 'pipe',
    });
    // 后代可能继承 stdout/stderr。宿主只等待当前进程退出，绝不等待所有管道关闭。
    this.exited = new Promise(resolve => {
      let done = false;
      this.finishExit = () => {
        if (done) return;
        done = true;
        clearTimeout(this.exitDeadline);
        this.child.stdin.destroy();
        this.child.stdout.destroy();
        this.child.stderr.destroy();
        onClose();
        resolve();
      };
    });
    const save = (key: string, value: unknown) => opts.save(key, value, eventOnly ? id : undefined);
    createInterface({ input: this.child.stderr }).on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const isErr = /\b(?:error|exception|fatal|uncaught)\b|报错|异常/i.test(trimmed);
      this.onLog?.({
        level: isErr ? 'error' : 'warn',
        source: 'stderr',
        message: trimmed,
      });
    });
    this.child.stdin.on('error', () => this.close());
    this.child.once('error', (err) => {
      this.onLog?.({
        level: 'error',
        source: 'lifecycle',
        message: `插件进程错误：${err?.message || String(err)}`,
      });
      this.close();
    });
    this.child.once('exit', (code, signal) => {
      const unexpected = !this.stopped && !this.draining;
      if (unexpected) {
        this.onLog?.({
          level: 'error',
          source: 'lifecycle',
          message: `插件进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'none'})`,
        });
      }
      this.close();
      this.finishExit();
    });
    const limit = this.shared ? 256 * 1024 : 64 * 1024 * 1024;
    let pendingBytes = 0;
    this.child.stdout.on('data', (data: Buffer) => {
      let offset = 0;
      for (;;) {
        const end = data.indexOf(10, offset);
        pendingBytes += (end < 0 ? data.length : end) - offset;
        if (pendingBytes > limit) {
          this.child.stdout.destroy();
          this.close();
          return;
        }
        if (end < 0) return;
        pendingBytes = 0;
        offset = end + 1;
      }
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      if (this.stopped) return;
      try {
        const msg = JSON.parse(line);
        if (msg.jsonrpc !== '2.0') throw Error();
        if (!this.shared && msg.method === 'storage') {
          const { key, op, value } = msg.params;
          if (op === 'account-update') {
            const ok = !extension && key === 'ext-accounts/' + id && updateAccount({ read: opts.read, save }, key, value);
            this.send({ id: msg.id, result: ok });
            return;
          }
          if (typeof key !== 'string' || !['read', 'save'].includes(op)) throw Error();
          if (op === 'read' && key === 'host/contributions' && opts.contributions) {
            this.send({ id: msg.id, result: opts.contributions() });
            return;
          }
          if (op === 'read' && (key === 'plugin-config/' + id || key === 'ext-config/' + id)) {
            const resolved = readConfig(manifest, opts);
            this.send({ id: msg.id, result: resolved ?? null });
            return;
          }
          const scoped = !extension && key === 'ext-accounts/' + id ? key : 'plugin/' + id + '/' + key;
          const result = op === 'read' ? opts.read(scoped) : save(scoped, value);
          this.send({ id: msg.id, result: result ?? null });
          return;
        }
        if (msg.method === 'stream/chunk' && msg.id === undefined) {
          const { runId, data } = msg.params || {};
          if (typeof runId === 'string') {
            this.streamListeners.get(runId)?.onChunk(data);
          }
          return;
        }
        if (msg.method === 'stream/end' && msg.id === undefined) {
          const { runId, status, error } = msg.params || {};
          if (typeof runId === 'string') {
            this.streamListeners.get(runId)?.onEnd?.(status, error && redactText(error));
          }
          return;
        }
        const job = this.jobs.get(msg.id);
        // 已超时的请求可能迟到。其他未知 ID 仍按协议错误处理。
        if (!job && this.timedOut.delete(msg.id)) return;
        if (!job) throw Error();
        this.consecutiveTimeouts = 0;
        clearTimeout(job.timer);
        this.jobs.delete(msg.id);
        const durationMs = Math.max(0, Date.now() - job.startedAt);
        if (msg.error) {
          const errMsg = redactLogText(msg.error.message || '插件调用失败');
          this.onLog?.({
            level: 'error',
            source: 'rpc',
            method: job.method,
            durationMs,
            message: `RPC ${job.method} 失败 (${durationMs}ms)：${errMsg}`,
          });
          job.reject(Error(errMsg));
        } else {
          this.onLog?.({
            level: 'info',
            source: 'rpc',
            method: job.method,
            durationMs,
            message: `RPC ${job.method} 完成 (${durationMs}ms)`,
          });
          job.resolve(msg.result);
          this.keepAlive.noteRpc(job.method, job.args, msg.result, Date.now());
        }
        this.onSettled();
      } catch {
        this.close();
      }
    });
    if (this.shared) {
      this.ready = this.request('discoverModels', {}).then((result) => {
        const valid =
          Array.isArray(result?.models) &&
          result.models.length > 0 &&
          result.models.every(
            (m: any) =>
              manifest.models.some((x: any) => x.id === m.id) &&
              m.capabilities?.length === 1 &&
              m.capabilities[0] === 'text.generate',
          );
        if (!valid) {
          this.close();
          throw Error('模型与声明不符');
        }
        this.models = result.models.map((m: any) => m.id);
      });
      return;
    }
    this.ready = this.request('initialize', {
      entryPath,
      dir,
      manifest,
      home: extension ? '' : opts.home || '',
      supportedVersions: [1, 2],
    }).then((info) => {
      if (info?.protocolVersion !== 1 && info?.protocolVersion !== 2) {
        this.close();
        throw Error('插件协议版本不兼容');
      }
      this.protocolVersion = info.protocolVersion;
      this.power = !!info.power;
      this.capabilities = {
        streaming: Boolean(info.capabilities?.streaming),
        cancel: Boolean(info.capabilities?.cancel),
      };
    });
  }
  get streaming() {
    return this.capabilities.streaming;
  }
  get cancellable() {
    return this.capabilities.cancel;
  }
  notify(method: string, params: Record<string, unknown> = {}) {
    if (this.stopped || this.draining) return false;
    try {
      this.send({ method, params });
      return true;
    } catch {
      return false;
    }
  }
  sendCancel(runId: string) {
    return this.notify('cancel', { runId });
  }
  async invokeStream(
    action: string,
    args: Record<string, unknown>,
    onChunk: (data: any) => void,
    onEnd?: (status?: string, error?: string) => void,
  ): Promise<any> {
    const runId = typeof args.runId === 'string' && args.runId ? args.runId : randomUUID();
    this.streamListeners.set(runId, { onChunk, onEnd });
    try {
      return await this.invoke(action, { ...args, runId, stream: true });
    } finally {
      this.streamListeners.delete(runId);
    }
  }
  private onSettled() {
    if (this.jobs.size) return;
    if (this.draining) this.close();
    else {
      clearTimeout(this.idle);
      this.idle = setTimeout(() => this.close(), this.keepAlive.idleDelayMs(Date.now())).unref();
    }
  }
  private send(frame: object) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }
  async invoke(action: string, args: Record<string, unknown> = {}): Promise<any> {
    if (!this.shared) {
      const pending = this.request(action, args);
      if (action !== 'execute' || isExecuteKeepAlivePoll(args)) return pending;
      this.submissions.add(pending);
      try { return await pending; }
      finally { this.submissions.delete(pending); }
    }
    switch (action) {
      case 'status':
        return {
          id: this.service,
          running: true,
          account: { state: 'ok', summary: '无需账号', total: 0, ready: 0 },
        };
      case 'models':
        return this.models.map((id) => ({ id, category: 'text' }));
      case 'accounts':
        return [];
      case 'cancel':
        return this.request('cancel', { runId: args.runId });
      case 'endpoint':
        return { mode: 'stdio', accountId: 'local', baseUrl: 'stdio:' + this.id };
      case 'execute':
      case 'testModel': {
        const body = args.body as any;
        if (action === 'execute' && (args.kind !== 'chat' || body?.stream))
          return { status: 400, body: { error: '该插件仅接受非流式文本请求' } };
        const modelId = String(args.model);
        const prompt = args.prompt ?? body?.prompt ?? body?.messages?.at(-1)?.content;
        if (!this.models.includes(modelId) || typeof prompt !== 'string' || !prompt.trim())
          throw Error('无效文本请求');
        const input = { modelId, prompt, params: body?.params ?? {} };
        const quote = await this.request('quote', input);
        if (quote?.costType !== 'free' || quote.worstCaseCents !== 0) throw Error('该插件尚未获付费授权');
        const runId = args.runId || randomUUID();
        const result = await this.request('execute', { ...input, runId });
        if (typeof result?.text !== 'string') throw Error('插件返回格式无效');
        if (action === 'testModel')
          return { ok: true, text: result.text, images: [], videos: [], audios: [] };
        return {
          status: 200,
          body: {
            id: runId,
            object: 'chat.completion',
            model: modelId,
            choices: [
              { index: 0, message: { role: 'assistant', content: result.text }, finish_reason: 'stop' },
            ],
          },
        };
      }
      default:
        throw Error('该插件不支持此操作');
    }
  }
  private request(action: string, args: Record<string, unknown> = {}): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.draining || this.stopped || this.jobs.size >= 32) throw Error('插件不可用或繁忙');
      clearTimeout(this.idle);
      const id = ++this.serial;
      const startedAt = Date.now();
      const timer = setTimeout(
        () => {
          if (!this.jobs.delete(id)) return;
          this.timedOut.add(id);
          const durationMs = Math.max(0, Date.now() - startedAt);
          this.onLog?.({
            level: 'error',
            source: 'rpc',
            method: action,
            durationMs,
            message: `RPC ${action} 超时 (${durationMs}ms)`,
          });
          reject(Error('插件响应超时，请先确认任务状态'));
          if (++this.consecutiveTimeouts >= 3) this.close();
          else this.onSettled();
        },
        action === 'panel/query' ||
          action === 'panel/action' ||
          action === 'discoverModels' ||
          action === 'initialize' ||
          action === 'status' ||
          action === 'isRunning'
          ? 10000
          : 175000,
      );
      this.jobs.set(id, { resolve, reject, timer, method: action, args, startedAt });
      try {
        this.send({ id, method: action, params: args });
      } catch (e) {
        clearTimeout(timer);
        this.jobs.delete(id);
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.onLog?.({
          level: 'error',
          source: 'rpc',
          method: action,
          durationMs,
          message: `RPC ${action} 发送失败 (${durationMs}ms)：${(e as Error)?.message || String(e)}`,
        });
        reject(Error(redactLogText((e as Error)?.message || '插件调用失败')));
      }
    });
  }
  get alive() {
    return !this.stopped;
  }
  keepAliveRemainingMs(now = Date.now()) {
    if (this.stopped) return 0;
    return this.keepAlive.remainingMs(now);
  }
  get submitting() { return this.submissions.size > 0; }
  async settleSubmissions(timeoutMs: number) {
    if (!this.submitting) return;
    // 尚未收到 202 时还没有保活截止时间。等首个响应后再决定能否替换。
    const timeout = setTimeout(() => {
      if (this.keepAliveRemainingMs() || !this.submitting) return;
      this.onLog?.({ level: 'warn', source: 'lifecycle', message: '插件排空超时，请核对任务状态' });
      this.close();
    }, timeoutMs);
    try { await Promise.allSettled([...this.submissions]); }
    finally { clearTimeout(timeout); }
  }
  // 不传时限时由各请求自身的超时兜底，热重载期间新请求已转到新进程。
  drain(timeoutMs?: number) {
    if (this.stopped || this.draining) return;
    this.draining = true;
    clearTimeout(this.idle);
    if (!this.jobs.size) return this.close();
    if (timeoutMs === undefined) return;
    this.drainDeadline = setTimeout(() => {
      this.onLog?.({ level: 'warn', source: 'lifecycle',
        message: `插件排空超时，仍有 ${this.jobs.size} 个请求未确认，请核对任务状态` });
      this.close();
    }, timeoutMs);
  }
  close() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.drainDeadline);
    clearTimeout(this.idle);
    this.keepAlive = new PluginKeepAliveLeases();
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(Error('插件进程已退出，请先确认任务状态'));
    }
    this.jobs.clear();
    const child = this.child;
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return this.finishExit();
    this.exitDeadline = setTimeout(() => {
      this.onLog?.({ level: 'error', source: 'lifecycle', message: '插件进程退出等待超时' });
      child.unref();
      this.finishExit();
    }, 2500);
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    if (process.platform !== 'win32') return kill();
    // 先结束进程树，不能先杀父进程再尝试查找后代。
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 1500 }, error => {
      if (error) kill();
    });
  }
}

export class PluginHost {
  scheduler?: AccountScheduler;
  private retiring = new Set<string>();
  private loaded = new Map<string, PluginProcess>();
  private eventProcesses = new Map<string, PluginProcess>();
  private processes = new Set<PluginProcess>();
  private loading = new Map<string, Promise<PluginProcess>>();
  private watchers: fs.FSWatcher[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private pluginLogs = new Map<string, PluginLogEntry[]>();
  private closed = false;
  constructor(private opts: Options) {}
  appendLog(id: string, entry: Omit<PluginLogEntry, 'ts'>): void {
    const key = String(id || '').trim();
    if (!key) return;
    const message = redactLogText(entry.message);
    if (!message) return;
    const record: PluginLogEntry = {
      ts: Date.now(),
      level: entry.level,
      source: entry.source,
      message,
      ...(entry.method !== undefined ? { method: entry.method } : {}),
      ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
    };
    let list = this.pluginLogs.get(key);
    if (!list) {
      list = [];
      this.pluginLogs.set(key, list);
    }
    list.push(record);
    if (list.length > MAX_PLUGIN_LOGS) {
      list.splice(0, list.length - MAX_PLUGIN_LOGS);
    }
  }
  getLogs(id: string, limit?: number): PluginLogEntry[] {
    const list = this.pluginLogs.get(String(id || '').trim());
    if (!list || list.length === 0) return [];
    if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
      return list.slice(-Math.floor(limit));
    }
    return list.slice();
  }
  clearLogs(id: string): void {
    this.pluginLogs.delete(String(id || '').trim());
  }
  private external = new Map<string, { manifest: any; dir: string; override?: boolean; dev?: boolean }>();
  private readRemovedBuiltins(): string[] {
    const raw = this.opts.read('removed-builtins');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  }
  private effectiveRegistry() {
    return createPluginRegistry({
      builtins: products,
      installed: this.opts.read('plugins') || {},
      overrides: this.opts.read('overrides') || {},
      removedBuiltins: this.readRemovedBuiltins(),
    });
  }
  private providers() {
    const map = new Map<string, any>();
    const registry = this.effectiveRegistry();
    for (const p of products) {
      if (isPluginEffectivelyAvailable(registry, p.id) || this.external.has(p.id)) {
        map.set(p.id, this.external.get(p.id)?.manifest ?? p);
      }
    }
    for (const [id, x] of this.external) map.set(id, x.manifest);
    return [...map.values()].filter(p => !p.pluginKind || p.pluginKind === 'provider');
  }
  has(id: string) {
    if (this.external.has(id)) return true;
    if (this.readRemovedBuiltins().includes(id)) return false;
    const installed = this.opts.read('plugins');
    if (installed && typeof installed === 'object' && installed[id]?.enabled === false) return false;
    if (products.some((p) => p.id === id)) {
      return isPluginEffectivelyAvailable(this.effectiveRegistry(), id);
    }
    return false;
  }
  manifestFor(id: string) {
    return this.external.get(id)?.manifest ?? products.find(p => p.id === id);
  }
  eventSubscribers() {
    if (this.closed) return [];
    // 只查已注册的代码，避免每次派发都从 SQLite 读取含文档和历史版本的完整目录。
    const subscribers = products
      .filter(p => !this.external.has(p.id) && p.contributes?.events?.length && this.has(p.id))
      .map(manifest => ({ id: manifest.id, manifest, enabled: true, layer: 'builtin' as const }));
    return [...subscribers, ...Array.from(this.external, ([id, { manifest }]) =>
      ({ id, manifest, enabled: true, layer: 'installed' as const }))];
  }
  keepAliveRemainingMs(id: string, now = Date.now()): number {
    let remaining = 0;
    for (const proc of this.processes) {
      if (proc.id !== id || !proc.alive) continue;
      remaining = Math.max(remaining, proc.keepAliveRemainingMs(now));
    }
    return remaining;
  }
  assertCanReplace(id: string): void {
    if (this.keepAliveRemainingMs(id) > 0) throw Error(PLUGIN_KEEP_ALIVE_BUSY);
  }
  hasProtectedWork(): boolean {
    for (const proc of this.processes) {
      if (proc.alive && (proc.submitting || proc.keepAliveRemainingMs() > 0)) return true;
    }
    return false;
  }
  private assertSettled(id: string) {
    this.assertCanReplace(id);
    for (const proc of this.processes)
      if (proc.id === id && proc.submitting) throw Error('插件正在提交任务，请稍后再替换');
  }
  registerExternal(manifest: any, dir: string) {
    const { id } = manifest || {};
    const isDev = Boolean(manifest?.devMount && manifest?.kind === 'dev');
    if (isDev) {
      if (
        !manifest.codePlugin ||
        !isCodeManifest(manifest) ||
        !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
        products.some((p) => p.id === id) ||
        !path.isAbsolute(dir)
      ) {
        throw Error('社区插件标识或目录无效');
      }
      this.assertCanReplace(id);
      this.eventProcesses.get(id)?.close();
      this.external.set(id, { manifest, dir, dev: true });
      this.opts.onMiddleware?.(id, manifest.middleware);
      providerDirs.set(id, dir);
      return;
    }
    const expectedDir = this.opts.home
      ? path.resolve(
          fs.existsSync(this.opts.home) ? fs.realpathSync(this.opts.home) : this.opts.home,
          'installed-plugins',
          id,
        )
      : '';
    const actualDir = fs.existsSync(dir) ? fs.realpathSync(dir) : path.resolve(dir);
    if (!manifest.codePlugin || !isCodeManifest(manifest) || !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
        products.some((p) => p.id === id) || this.has(id) || !this.opts.home ||
        actualDir !== expectedDir)
      throw Error('社区插件标识或目录无效');
    this.external.set(id, { manifest, dir });
    this.opts.onMiddleware?.(id, manifest.middleware);
    providerDirs.set(id, dir);
  }
  async registerOverride(manifest: any, dir: string) {
    const { id } = manifest || {};
    if (
      typeof id !== 'string' ||
      !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
      typeof manifest?.entry !== 'string' ||
      !path.isAbsolute(dir)
    )
      throw Error('热覆盖插件标识或目录无效');
    this.assertSettled(id);
    const isDev = Boolean(manifest?.devMount && manifest?.kind === 'dev');
    const previous = [...this.processes].filter((t) => t.id === id);
    this.eventProcesses.get(id)?.close();
    this.external.set(id, {
      manifest: { ...manifest, codePlugin: true },
      dir,
      override: true,
      ...(isDev ? { dev: true } : {}),
    });
    providerDirs.set(id, dir);
    this.loaded.delete(id);
    for (const t of previous) t.drain();
    await Promise.all(previous.map((t) => t.exited));
    await this.loading.get(id)?.catch(() => {});
  }
  async unregisterExternal(id: string, options?: { drain?: boolean; force?: boolean }) {
    if (!options?.force) this.assertCanReplace(id);
    this.retiring.add(id);
    try {
      const threads = [...this.processes].filter(t => t.id === id);
      if (!options?.force) {
        await Promise.all(threads.map(t => t.settleSubmissions(this.opts.drainTimeoutMs ?? DRAIN_TIMEOUT_MS)));
        this.assertSettled(id);
      }
      for (const t of threads) {
        if (options?.drain) t.drain(this.opts.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
        else t.close();
      }
      await Promise.all(threads.map(t => t.exited));
      await this.loading.get(id)?.catch(() => {});
      if (this.external.delete(id)) {
        this.opts.onMiddleware?.(id);
        providerDirs.delete(id);
      }
      this.loaded.delete(id);
    } finally {
      this.retiring.delete(id);
    }
  }
  fingerprint(id: string) {
    if (!products.some((p) => p.id === id && p.adapter === 'node-stdio')) throw Error('未知共享插件');
    const hash = createHash('sha256');
    let total = 0,
      count = 0;
    const visit = (dir: string, prefix: string) => {
      if (!fs.lstatSync(dir).isDirectory()) throw Error('插件目录无效');
      for (const name of fs.readdirSync(dir).sort()) {
        const file = path.join(dir, name),
          stat = fs.lstatSync(file);
        if (++count > 4096 || (total += stat.size) > 64 * 1024 * 1024) throw Error('插件过大');
        if (stat.isDirectory()) visit(file, prefix + name + '/');
        else if (stat.isFile() && stat.nlink === 1)
          hash.update(JSON.stringify([prefix + name, stat.size])).update(fs.readFileSync(file));
        else throw Error('不允许链接文件');
      }
    };
    visit(providerDirs.get(id) ?? path.join(this.opts.pluginsRoot, id), '');
    return hash.digest('hex');
  }
  async authorize(id: string, digest: string | null) {
    if (!products.some((p) => p.id === id && p.adapter === 'node-stdio')) throw Error('未知共享插件');
    if (digest !== null && (!digest || this.fingerprint(id) !== digest)) throw Error('插件文件已变更');
    this.assertCanReplace(id);
    this.opts.save('trust/' + id, digest);
    const previous = [...this.processes].filter((p) => p.id === id);
    for (const p of previous) p.close();
    this.loaded.delete(id);
    await Promise.all(previous.map((p) => p.exited));
    if (digest !== null) {
      try {
        await this.loadOne(id, true);
      } catch (e) {
        this.opts.save('trust/' + id, null);
        throw e;
      }
    }
    return true;
  }
  private async start(id: string, eventType?: PluginEvent['type']) {
    if (this.retiring.has(id)) throw Error('插件正在排空');
    const external = this.external.get(id);
    const product = external?.manifest ?? (this.has(id) ? products.find((p) => p.id === id) : undefined);
    if (this.closed || !product) throw Error('未知或已停用的插件');
    let dir: string;
    if (external?.dev) {
      dir = fs.realpathSync(external.dir);
      if (!fs.lstatSync(dir).isDirectory()) throw Error('插件路径无效');
    } else {
      const root = fs.realpathSync(
        providerDirs.has(id) ? path.dirname(providerDirs.get(id)!) : this.opts.pluginsRoot,
      );
      dir = fs.realpathSync(path.join(root, id));
      if (path.dirname(dir) !== root || path.basename(dir) !== id) throw Error('插件路径无效');
      if (external) {
        if (
          !external.override &&
          root !== path.join(fs.realpathSync(this.opts.home!), 'installed-plugins')
        )
          throw Error('社区插件目录无效');
        if (fs.realpathSync(external.dir) !== dir) throw Error('社区插件目录无效');
      }
    }
    if (external) {
      if (Array.isArray(product.fileList) && typeof product.bundleSha256 === 'string') {
        if (!product.fileList.includes(product.entry)) throw Error('社区插件目录无效');
        const files: Record<string, string> = {};
        const dirPrefix = (process.platform === 'win32' ? dir.toLowerCase() : dir) + path.sep;
        for (const name of product.fileList) {
          if (!safeFile(name)) throw Error('插件文件名无效');
          const file = path.join(dir, name), stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.size > 262144) throw Error('插件文件无效');
          const real = fs.realpathSync(file);
          const realNorm = process.platform === 'win32' ? real.toLowerCase() : real;
          if (!realNorm.startsWith(dirPrefix)) throw Error('插件文件路径越界');
          files[name] = fs.readFileSync(real, 'utf8');
        }
        if (bundleDigest(product.fileList, files) !== product.bundleSha256) throw Error('插件文件已变更');
      }
    }
    const shared = product.adapter === 'node-stdio';
    if (shared && this.opts.read('trust/' + id) !== this.fingerprint(id))
      throw Error('插件尚未授权或文件已变更');
    const metadata = shared ? inspectProvider(dir) : product;
    if (metadata.adapter !== product.adapter || metadata.id !== id || metadata.entry !== product.entry)
      throw Error('插件入口已更改');
    for (const file of [product.entry, 'prism-plugin.json']) {
      if (!fs.lstatSync(path.join(dir, file)).isFile()) throw Error('插件文件无效');
    }
    const manifest = shared
      ? metadata
      : JSON.parse(fs.readFileSync(path.join(dir, 'prism-plugin.json'), 'utf8'));
    if (
      manifest.id !== id ||
      manifest.entry !== product.entry ||
      (manifest.protocolVersion !== 1 && manifest.protocolVersion !== 2) ||
      (manifest.service && manifest.service !== product.service)
    )
      throw Error('插件清单无效');
    if (external && !external.override) {
      if (!isCodeManifest(manifest) || (manifest.pluginKind || 'provider') !== (product.pluginKind || 'provider') ||
          (manifest.pluginKind !== 'panel' && manifest.pluginKind !== 'middleware' &&
            (manifest.accountDriver ?? 'web') !== product.accountDriver))
        throw Error('社区插件清单无效');
    }
    assertHostVersion(manifest);
    manifest.service = product.service;
    manifest.accountDriver ??= product.accountDriver;
    if (eventType && (shared || !Array.isArray(manifest.contributes?.events) ||
        !manifest.contributes.events.includes(eventType))) throw Error('插件未声明该事件');
    const thread = new PluginProcess(
      id,
      product.service,
      dir,
      manifest,
      this.opts,
      () => {
        this.processes.delete(thread);
        if (this.loaded.get(id) === thread) this.loaded.delete(id);
        if (this.eventProcesses.get(id) === thread) this.eventProcesses.delete(id);
      },
      Boolean(external),
      (entry) => this.appendLog(id, entry),
      Boolean(eventType),
    );
    this.processes.add(thread);
    if (eventType) this.eventProcesses.set(id, thread);
    try {
      await thread.ready;
    } catch (err) {
      this.appendLog(id, {
        level: 'error',
        source: 'lifecycle',
        message: `插件启动失败：${(err as Error)?.message || String(err)}`,
      });
      thread.close();
      throw err;
    }
    if (this.closed || !thread.alive) throw Error('插件宿主已关闭');
    if (eventType) return thread;
    const old = this.loaded.get(id);
    if (old) {
      try {
        if (old.submitting) await old.settleSubmissions(this.opts.drainTimeoutMs ?? DRAIN_TIMEOUT_MS);
        if (this.closed || this.retiring.has(id) || !thread.alive) throw Error('插件正在排空');
        this.assertSettled(id);
      } catch (error) {
        thread.close();
        throw error;
      }
    }
    this.loaded.set(id, thread);
    this.appendLog(id, {
      level: 'info',
      source: 'lifecycle',
      message: old
        ? `插件进程已重载 (${product.version || 'dev'})`
        : `插件进程已启动 (${product.version || 'dev'})`,
    });
    old?.drain();
    return thread;
  }
  loadOne(id: string, reload = false): Promise<PluginProcess> {
    if (this.retiring.has(id)) return Promise.reject(Error('插件正在排空'));
    if (reload) {
      try {
        this.assertCanReplace(id);
      } catch (error) {
        return Promise.reject(error);
      }
      this.eventProcesses.get(id)?.close();
    }
    const active = this.loaded.get(id);
    if (active?.alive && !reload) return Promise.resolve(active);
    const pending = this.loading.get(id);
    if (pending) return pending;
    const start = this.start(id).finally(() => this.loading.delete(id));
    this.loading.set(id, start);
    return start;
  }
  async loadAll() {
    for (const p of this.providers()) this.assertCanReplace(p.id);
    await Promise.allSettled(this.providers().map((p) => this.loadOne(p.id, true)));
  }
  list() {
    return [...this.loaded.values()];
  }
  watch() {
    if (this.watchers.length) return;
    for (const { id } of products) {
      const dir = path.join(this.opts.pluginsRoot, id);
      if (!fs.existsSync(dir)) continue;
      const watcher = fs.watch(dir, (_, file) => {
        if (!file || !(/\.m?js$/.test(file) || ['package.json', 'prism-plugin.json'].includes(file))) return;
        clearTimeout(this.timers.get(id));
        const reloadWhenIdle = () => {
          this.timers.delete(id);
          if (this.closed) return;
          const remaining = this.keepAliveRemainingMs(id);
          if (remaining > 0) {
            this.timers.set(id, setTimeout(reloadWhenIdle, remaining));
            return;
          }
          this.loadOne(id, true)
            .then(() => this.opts.onReload?.(id))
            .catch(() => process.stderr.write('插件重载失败 ' + id + '\n'));
        };
        this.timers.set(id, setTimeout(reloadWhenIdle, 150));
      });
      this.watchers.push(watcher);
    }
  }
  async close() {
    this.closed = true;
    for (const w of this.watchers) w.close();
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const t of this.processes) t.close();
    this.loaded.clear();
    await Promise.all([...this.processes].map((p) => p.exited));
  }
  async statusAll() {
    return Promise.all(
      this.providers().map(async (p) => {
        if (p.adapter === 'node-stdio' && !this.opts.read('trust/' + p.id))
          return { id: p.id, running: false, account: { state: 'missing', summary: '待授权' } };
        try {
          const status = await (await this.loadOne(p.id)).invoke('status');
          return p.codePlugin ? { ...status, id: p.service } : status;
        } catch {
          return { id: p.service, running: false, account: { state: 'unknown', summary: '插件不可用' } };
        }
      }),
    );
  }
  async probeLoadedPlugin(id: string) {
    if (!this.has(id)) throw Error('未知或已停用的插件');
    const plan = canaryStatusPlan(this.effectiveRegistry(), id) ?? { id, handshake: true as const, method: 'status' as const };
    this.assertCanReplace(plan.id);
    const proc = await this.loadOne(plan.id, true);
    const status = await proc.invoke(plan.method);
    return { ok: true, id: plan.id, handshake: true, status };
  }
  async invokeEvent(id: string, event: PluginEvent, signal: AbortSignal) {
    const manifest = this.manifestFor(id);
    if (signal.aborted || this.closed || !this.has(id) || !manifest ||
        !Array.isArray(manifest.contributes?.events) || !manifest.contributes.events.includes(event.type)) return;
    // start 在首次 await 前登记进程，并发事件共用握手。超时只关闭捕获到的事件实例。
    const active = this.eventProcesses.get(id);
    const starting = active?.alive ? active.ready.then(() => active) : this.start(id, event.type);
    const proc = this.eventProcesses.get(id);
    const abort = () => proc?.close();
    signal.addEventListener('abort', abort, { once: true });
    try {
      const ready = await starting;
      if (!signal.aborted && ready === this.eventProcesses.get(id) && manifest === this.manifestFor(id))
        await ready.invoke('onEvent', { event, config: readConfig(manifest, this.opts) });
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }
  async invokeMiddleware(id: string, hook: HookStage, payload: unknown) {
    const extension = this.external.get(id);
    if (extension?.manifest.pluginKind !== 'middleware' || !extension.manifest.middleware.hooks.includes(hook))
      throw Error('中间件未启用或未声明该钩子');
    // 启动也计入时限。超时时终止本次实例，避免失控的 Worker 继续运行或写入存储。
    const timeoutMs = Math.min(5000, extension.manifest.middleware.timeoutMs ?? 1500);
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Error('中间件响应超时'));
          if (this.external.get(id) !== extension) return;
          for (const proc of this.processes) if (proc.id === id) proc.close();
        }, timeoutMs);
      });
      const invoke = this.loadOne(id).then(proc => proc.invoke('middleware/invoke', {
        hook, payload, config: readConfig(extension.manifest, this.opts),
      }));
      return await Promise.race([invoke, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
  async callPanel(id: string, method: 'panel/query' | 'panel/action', args: Record<string, unknown>) {
    const manifest = this.external.get(id)?.manifest;
    if (manifest?.pluginKind !== 'panel') throw Error('动态面板未启用');
    return (await this.loadOne(id)).invoke(method, {
      args, config: readConfig(manifest, this.opts),
    });
  }
  async callPlugin(id: string, action: string, args: Record<string, unknown> = {}) {
    if (!allowed.has(action)) throw Error('无效插件操作');
    if (!this.has(id)) throw Error('未知或已停用的插件');
    const invoke = async () => (await this.loadOne(id)).invoke(action, args);
    if (this.scheduler && ['accounts', 'models', 'refreshModels'].includes(action)) {
      const scheduler = this.scheduler;
      const paused = (this.opts.read('ext-accounts/' + id) ?? []).flatMap((a: any) => {
        const state = scheduler.snapshot(id, a.id);
        return state.state === 'active' && !state.busy ? [] : [a.id];
      });
      const result = await (await this.loadOne(id)).invoke(action, { ...args, pausedAccountIds: paused });
      if (action !== 'accounts' || !Array.isArray(result)) return result;
      return result.map(account => {
        const { state, busy, retryAfterMs } = scheduler.snapshot(id, account.id);
        return { ...account, runtimeState: state, busy, retryAfterMs };
      });
    }
    if (!this.scheduler || !args.profileId ||
        !['externalLogin', 'externalKeepalive', 'syncWebAccount', 'sync'].includes(action)) return invoke();
    const account = () => this.opts.read('ext-accounts/' + id)?.find((a: any) => a.profileId === args.profileId);
    const old = account();
    const scheduler = this.scheduler;
    if (action === 'sync') {
      if (old && (args.failure === 'verification' || args.failure === 'expired'))
        scheduler.block(id, old.id, args.failure);
      return invoke();
    }
    const manual = action === 'externalLogin' || !!args.interactive || !!args.manual;
    return scheduler.singleFlight(id, old?.id ?? String(args.profileId), async () => {
      const result = await invoke();
      const current = account();
      if (current && manual && result?.ok) scheduler.recover(id, current.id);
      if (current && (result?.failure === 'verification' || result?.failure === 'expired'))
        scheduler.block(id, current.id, result.failure);
      return result;
    }, manual);
  }
  async callPluginStream(
    id: string,
    action: string,
    args: Record<string, unknown> = {},
    onChunk?: (data: any) => void,
    onEnd?: (status?: string, error?: string) => void,
  ) {
    if (!allowed.has(action)) throw Error('无效插件操作');
    if (!this.has(id)) throw Error('未知或已停用的插件');
    const proc = await this.loadOne(id);
    if (proc.streaming && onChunk) {
      return proc.invokeStream(action, args, onChunk, onEnd);
    }
    const result = await this.callPlugin(id, action, args);
    if (onChunk && result !== undefined) onChunk(result);
    onEnd?.('ok');
    return result;
  }
  cancelRun(id: string, runId: string) {
    const proc = this.loaded.get(id);
    if (!proc?.alive) return false;
    return proc.sendCancel(runId);
  }
  async powerAll(op: 'start' | 'stop') {
    for (const { id, adapter } of this.providers()) {
      if (id !== adapter) continue;
      try {
        const t = await this.loadOne(id);
        if (!t.power) continue;
        if (Boolean(await t.invoke('isRunning')) === (op === 'stop')) await t.invoke('power', { op });
      } catch {}
    }
    return true;
  }
}

export async function probeLoadedPlugin(host: PluginHost, id: string) {
  return host.probeLoadedPlugin(id);
}
