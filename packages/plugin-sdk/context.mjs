import { createHash, randomUUID } from 'node:crypto';
import { resolvePluginConfig } from './validation.mjs';

// 没有 revision 的历史记录也能参与条件更新，读取时不改写数据库。
function revision(row) {
  return row.revision ?? row.sessionRevision ?? createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

// 必须在持有存储的宿主内同步完成比较与写入，不能拆成两次 Worker RPC。
export function updateAccount(store, key, { accountId, expectedRevision, patch } = {}) {
  if (typeof accountId !== 'string' || !accountId || !patch || typeof patch !== 'object' || Array.isArray(patch) ||
      ['id', 'revision', '__proto__', 'constructor', 'prototype'].some(k => Object.hasOwn(patch, k))) return false;
  const rows = store.read(key);
  if (!Array.isArray(rows)) return false;
  const index = rows.findIndex(row => row?.id === accountId);
  if (index < 0 || revision(rows[index]) !== expectedRevision) return false;
  const next = rows.slice();
  next[index] = { ...rows[index], ...patch, revision: randomUUID() };
  store.save(key, next);
  return true;
}

export function readConfig(manifest, store) {
  const saved = store.read('plugin-config/' + manifest.id) ?? store.read('ext-config/' + manifest.id);
  return resolvePluginConfig(manifest, saved).config;
}

export function contextCapabilities(manifest, store, update, snapshot) {
  const id = manifest.id;
  const key = 'ext-accounts/' + id;
  const provider = !manifest.pluginKind || manifest.pluginKind === 'provider';
  // 面板和中间件保留旧的可枚举配置快照，不把方法传入 JSON 响应。
  const config = { ...snapshot };
  Object.defineProperty(config, 'get', { value: () => readConfig({ ...manifest, id }, store) });
  return {
    config,
    contributions: {
      list: () => store.read('host/contributions') ?? { contributions: [], missingDependencies: [] },
    },
    accounts: {
      list() {
        const rows = provider && store.read(key);
        return Array.isArray(rows) ? rows.filter(row => row?.id).map(row => ({ ...row, revision: revision(row) })) : [];
      },
      update(accountId, expectedRevision, patch) {
        if (!provider) return false;
        const request = { accountId, expectedRevision, patch };
        return update ? update(key, request) : updateAccount(store, key, request);
      },
    },
    lifecycle: { isRunning: () => !store.read('stopped') },
  };
}

// 事件使用独立进程，沿用宿主的 initialize / storage 协议和目录权限。
// 即使钩子同步死循环，宿主也可以仅终止事件进程，不影响该插件正在执行的任务。
async function runEventProcess() {
  const { isMainThread, Worker, workerData, parentPort, MessageChannel, receiveMessageOnPort } =
    await import('node:worker_threads');
  if (isMainThread) {
    const { createInterface } = await import('node:readline');
    const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    const pending = new Map();
    let worker;
    process.stdin.on('end', () => process.exit(0));
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params, result } = JSON.parse(line);
      if (method === 'initialize' && !worker) {
        worker = new Worker(process.argv[1], { workerData: params, stdout: true });
        worker.stdout.resume();
        worker.once('exit', () => process.exit(1));
        worker.on('message', message => {
          if (message.ready) return send({ id, result: { protocolVersion: params.manifest.protocolVersion } });
          if (!message.reply) return send(message);
          const ticket = randomUUID();
          pending.set(ticket, message);
          send({ id: ticket, method: 'storage', params: message.params });
        });
      } else if (pending.has(id)) {
        const { signal, reply } = pending.get(id);
        pending.delete(id);
        reply.postMessage(result);
        reply.close();
        Atomics.store(signal, 0, 1);
        Atomics.notify(signal, 0);
      } else if (method === 'onEvent') worker.postMessage({ id, ...params });
    });
    return;
  }

  const { dir, entryPath, manifest } = workerData;
  const { pathToFileURL } = await import('node:url');
  const { instantiate } = await import('./instantiate.mjs');
  const mod = await import(pathToFileURL(entryPath).href);
  const plugin = instantiate(mod.default ?? mod);
  if (plugin?.id !== undefined && plugin.id !== manifest.id) throw Error('插件标识不匹配');
  function storage(op, key, value) {
    const { port1, port2 } = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(4));
    try {
      parentPort.postMessage({ signal, reply: port2, params: { op, key, value } }, [port2]);
      if (Atomics.wait(signal, 0, 0, 5000) === 'timed-out') throw Error('事件存储超时');
      return receiveMessageOnPort(port1)?.message;
    } finally {
      port1.close();
    }
  }
  const store = { read: key => storage('read', key), save: (key, value) => storage('save', key, value) };
  parentPort.on('message', async ({ id, event, config }) => {
    try {
      const ctx = { pluginDir: dir, manifest, store,
        ...contextCapabilities(manifest, store, (key, value) => storage('account-update', key, value), config) };
      await plugin.onEvent?.(ctx, event);
      parentPort.postMessage({ id, result: null });
    } catch {
      parentPort.postMessage({ id, error: { code: -32000, message: '事件处理失败' } });
    }
  });
  parentPort.postMessage({ ready: true });
}

if (import.meta.main) void runEventProcess();
