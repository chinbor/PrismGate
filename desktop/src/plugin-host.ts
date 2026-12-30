import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createHash, randomUUID } from 'node:crypto';
import { bundleDigest, safeFile, isCodeManifest } from './code-bundle.js';
import { products, providerDirs, inspectProvider } from './packages.js';
import type { AccountScheduler } from './account-scheduler.js';

type Options = {
  pluginsRoot: string;
  home?: string;
  read: (key: string) => any;
  save: (key: string, value: any) => void;
  onReload?: (id: string) => void;
};
type Job = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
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
  private child: ChildProcessWithoutNullStreams;
  private draining = false;
  private stopped = false;
  private idle?: NodeJS.Timeout;
  power = false;
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  constructor(
    readonly id: string,
    readonly service: string,
    dir: string,
    manifest: any,
    opts: Options,
    onClose: () => void,
  ) {
    this.shared = manifest.adapter === 'node-stdio';
    const entryPath = path.join(dir, manifest.entry);
    const passEnv: Record<string, string | undefined> = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      GM_PROXY_URL: process.env.GM_PROXY_URL,
      ...(manifest.permissions ? { PRISMGATE_PLUGIN_PERMISSIONS: JSON.stringify(manifest.permissions) } : {}),
    };
    if (process.env.NODE_ENV === 'test') {
      passEnv.NODE_ENV = 'test';
      passEnv.PRISMGATE_NEXT_HOME = process.env.PRISMGATE_NEXT_HOME;
    }
    this.child = spawn(
      process.execPath,
      this.shared
        ? ['--permission', '--allow-fs-read=' + dir, entryPath]
        : [path.resolve(__dirname, '../plugin-process.mjs')],
      { cwd: dir, env: this.shared ? {} : passEnv, windowsHide: true, stdio: 'pipe' },
    );
    this.exited = new Promise((resolve) => this.child.once('close', () => resolve()));
    this.child.stderr.resume();
    this.child.stdin.on('error', () => this.close());
    this.child.once('error', () => this.close());
    this.child.once('close', () => {
      this.close();
      onClose();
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
          if (typeof key !== 'string' || !['read', 'save'].includes(op)) throw Error();
          const scoped = key === 'ext-accounts/' + id ? key : 'plugin/' + id + '/' + key;
          const result = op === 'read' ? opts.read(scoped) : opts.save(scoped, value);
          this.send({ id: msg.id, result: result ?? null });
          return;
        }
        const job = this.jobs.get(msg.id);
        // 已超时的请求可能迟到。其他未知 ID 仍按协议错误处理。
        if (!job && this.timedOut.delete(msg.id)) return;
        if (!job) throw Error();
        this.consecutiveTimeouts = 0;
        clearTimeout(job.timer);
        this.jobs.delete(msg.id);
        if (msg.error) job.reject(Error(msg.error.message || '插件调用失败'));
        else job.resolve(msg.result);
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
    this.ready = this.request('initialize', { entryPath, dir, manifest, home: opts.home || '' }).then(
      (info) => {
        if (info?.protocolVersion !== 1) {
          this.close();
          throw Error('插件协议版本不兼容');
        }
        this.power = !!info.power;
      },
    );
  }
  private onSettled() {
    if (this.jobs.size) return;
    if (this.draining) this.close();
    else this.idle = setTimeout(() => this.close(), 120000).unref();
  }
  private send(frame: object) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }
  async invoke(action: string, args: Record<string, unknown> = {}): Promise<any> {
    if (!this.shared) return this.request(action, args);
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
      const timer = setTimeout(
        () => {
          if (!this.jobs.delete(id)) return;
          this.timedOut.add(id);
          reject(Error('插件响应超时，请先确认任务状态'));
          if (++this.consecutiveTimeouts >= 3) this.close();
          else this.onSettled();
        },
        action === 'discoverModels' ||
          action === 'initialize' ||
          action === 'status' ||
          action === 'isRunning'
          ? 10000
          : 175000,
      );
      this.jobs.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method: action, params: args });
      } catch (e) {
        clearTimeout(timer);
        this.jobs.delete(id);
        reject(e);
      }
    });
  }
  get alive() {
    return !this.stopped;
  }
  drain() {
    this.draining = true;
    if (!this.jobs.size) this.close();
  }
  close() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.idle);
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(Error('插件进程已退出，请先确认任务状态'));
    }
    this.jobs.clear();
    this.child.kill('SIGKILL');
  }
}

export class PluginHost {
  scheduler?: AccountScheduler;
  private loaded = new Map<string, PluginProcess>();
  private processes = new Set<PluginProcess>();
  private loading = new Map<string, Promise<PluginProcess>>();
  private watchers: fs.FSWatcher[] = [];
  private timers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  constructor(private opts: Options) {}
  private external = new Map<string, { manifest: any; dir: string }>();
  private providers() {
    return [...products, ...Array.from(this.external.values(), x => x.manifest)];
  }
  has(id: string) {
    return products.some(p => p.id === id) || this.external.has(id);
  }
  registerExternal(manifest: any, dir: string) {
    const { id } = manifest;
    if (!manifest.codePlugin || !isCodeManifest(manifest) || !/^[a-z][a-z0-9-]{1,62}$/.test(id) ||
        this.has(id) || !this.opts.home || path.resolve(dir) !== path.resolve(this.opts.home, 'installed-plugins', id))
      throw Error('社区插件标识或目录无效');
    this.external.set(id, { manifest, dir });
    providerDirs.set(id, dir);
  }
  async unregisterExternal(id: string) {
    if (!this.external.delete(id)) return;
    providerDirs.delete(id);
    this.loaded.delete(id);
    const threads = [...this.processes].filter(t => t.id === id);
    for (const t of threads) t.close();
    await Promise.all(threads.map(t => t.exited));
    await this.loading.get(id)?.catch(() => {});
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
  private async start(id: string) {
    const external = this.external.get(id);
    const product = external?.manifest ?? products.find((p) => p.id === id);
    if (this.closed || !product) throw Error('未知或已停用的插件');
    const root = fs.realpathSync(
      providerDirs.has(id) ? path.dirname(providerDirs.get(id)!) : this.opts.pluginsRoot,
    );
    const dir = fs.realpathSync(path.join(root, id));
    if (path.dirname(dir) !== root || path.basename(dir) !== id) throw Error('插件路径无效');
    if (external) {
      if (root !== path.join(fs.realpathSync(this.opts.home!), 'installed-plugins') ||
          fs.realpathSync(external.dir) !== dir || !product.fileList.includes(product.entry))
        throw Error('社区插件目录无效');
      const files: Record<string, string> = {};
      for (const name of product.fileList) {
        if (!safeFile(name)) throw Error('插件文件名无效');
        const file = path.join(dir, name), stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 262144) throw Error('插件文件无效');
        const real = fs.realpathSync(file);
        if (!real.startsWith(dir + path.sep)) throw Error('插件文件路径越界');
        files[name] = fs.readFileSync(real, 'utf8');
      }
      if (bundleDigest(product.fileList, files) !== product.bundleSha256) throw Error('插件文件已变更');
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
      manifest.protocolVersion !== 1 ||
      (manifest.service && manifest.service !== product.service)
    )
      throw Error('插件清单无效');
    if (external) {
      if (!isCodeManifest(manifest) || manifest.accountDriver !== product.accountDriver)
        throw Error('社区插件清单无效');
      manifest.service = product.service;
    }
    const thread = new PluginProcess(id, product.service, dir, manifest, this.opts, () => {
      this.processes.delete(thread);
      if (this.loaded.get(id) === thread) this.loaded.delete(id);
    });
    this.processes.add(thread);
    try {
      await thread.ready;
    } catch (err) {
      thread.close();
      throw err;
    }
    if (this.closed || !thread.alive) throw Error('插件宿主已关闭');
    const old = this.loaded.get(id);
    this.loaded.set(id, thread);
    old?.drain();
    return thread;
  }
  loadOne(id: string, reload = false): Promise<PluginProcess> {
    const active = this.loaded.get(id);
    if (active?.alive && !reload) return Promise.resolve(active);
    const pending = this.loading.get(id);
    if (pending) return pending;
    const start = this.start(id).finally(() => this.loading.delete(id));
    this.loading.set(id, start);
    return start;
  }
  async loadAll() {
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
        this.timers.set(
          id,
          setTimeout(() => {
            this.timers.delete(id);
            this.loadOne(id, true)
              .then(() => this.opts.onReload?.(id))
              .catch(() => process.stderr.write('插件重载失败 ' + id + '\n'));
          }, 150),
        );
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
  async callPlugin(id: string, action: string, args: Record<string, unknown> = {}) {
    if (!allowed.has(action)) throw Error('无效插件操作');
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
