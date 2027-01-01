// 已校验插件的协议适配器，内部 Worker 兼容同步存储 API。
import { isMainThread, MessageChannel, parentPort, receiveMessageOnPort, Worker, workerData } from 'node:worker_threads';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { contextCapabilities, instantiate } from '../packages/plugin-sdk/instantiate.mjs';

// 扩展仅暴露私有存储和本次请求的配置快照，避免并发请求共享可变上下文。
async function runExtension() {
  const { entryPath, manifest } = workerData;
  const mod = await import(pathToFileURL(entryPath).href);
  const plugin = instantiate(mod.default ?? mod);
  if (plugin?.id !== undefined && plugin.id !== manifest.id) throw Error('扩展标识不匹配');
  if (manifest.pluginKind === 'middleware' ? typeof plugin?.middleware !== 'function'
    : typeof plugin?.panelQuery !== 'function' && typeof plugin?.panelAction !== 'function')
    throw Error('扩展入口无效');

  function storage(op, key, value) {
    const { port1, port2 } = new MessageChannel();
    const signal = new Int32Array(new SharedArrayBuffer(4));
    try {
      parentPort.postMessage({ type: 'store', op, key, value, signal, reply: port2 }, [port2]);
      if (Atomics.wait(signal, 0, 0, 5000) === 'timed-out') throw Error('插件存储超时');
      const result = receiveMessageOnPort(port1)?.message;
      if (!result?.ok) throw Error('插件存储不可用');
      return result.value;
    } finally {
      port1.close();
    }
  }
  const store = { read: key => storage('read', key), save: (key, value) => storage('save', key, value) };
  function invoke(action, { config = {}, args = {}, hook, payload } = {}) {
    const ctx = { manifest, store, ...contextCapabilities(manifest, store, undefined, config) };
    if (action === 'status') return { id: manifest.id, running: true };
    if (action === 'middleware/invoke' && manifest.middleware?.hooks.includes(hook))
      return plugin.middleware(ctx, hook, payload);
    if (action === 'panel/query') {
      if (!plugin.panelQuery && manifest.panel?.schema) return manifest.panel.schema;
      return plugin.panelQuery(ctx, args);
    }
    if (action === 'panel/action' && plugin.panelAction) return plugin.panelAction(ctx, args);
    throw Error('扩展不支持该操作');
  }
  parentPort.on('message', async ({ id, action, args, notification }) => {
    try {
      const value = await invoke(action, args);
      if (!notification) parentPort.postMessage({ type: 'result', id, value });
    } catch (error) {
      if (!notification) parentPort.postMessage({ type: 'result', id, error: error?.message || '插件执行失败' });
    }
  });
  parentPort.postMessage({ type: 'ready', protocolVersion: manifest.protocolVersion, power: false });
}

if (!isMainThread) await runExtension();
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let worker, methods;
let seq = 0;
const waiting = new Map();
const stop = () => process.exit(1);
if (isMainThread) process.stdin.on('end', stop);
if (isMainThread) process.stdout.on('error', stop);
if (isMainThread) createInterface({ input: process.stdin }).on('line', (line) => {
  let frame;
  try { frame = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: 'JSON 解析失败' } }); }
  if (frame?.jsonrpc !== '2.0') return send({ id: null, error: { code: -32600, message: '无效请求' } });
  const { id, method, params } = frame;
  if (method === 'initialize' && !worker) {
    if (params.manifest.protocolVersion !== 1 && params.manifest.protocolVersion !== 2) return stop();
    if (params.manifest.pluginKind === 'middleware') methods = new Set(['middleware/invoke', 'status']);
    if (params.manifest.pluginKind === 'panel') methods = new Set(['panel/query', 'panel/action', 'status']);
    worker = new Worker(new URL(methods ? './plugin-process.mjs' : './plugin-thread.mjs', import.meta.url), {
      workerData: params,
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.pipe(process.stderr, { end: false });
    worker.once('error', stop).once('exit', stop);
    worker.on('message', (msg) => {
      if (msg.type === 'ready') {
        return send({
          id,
          result: {
            protocolVersion: msg.protocolVersion ?? params.manifest.protocolVersion,
            power: msg.power,
            capabilities: msg.capabilities ?? { streaming: false, cancel: false },
          },
        });
      }
      if (msg.type === 'stream/chunk') {
        return send({
          method: 'stream/chunk',
          params: { runId: msg.runId, data: msg.data },
        });
      }
      if (msg.type === 'stream/end') {
        return send({
          method: 'stream/end',
          params: {
            runId: msg.runId,
            status: msg.status,
            ...(msg.error ? { error: msg.error } : {}),
          },
        });
      }
      if (msg.type === 'store') {
        const ticket = 'store-' + ++seq;
        waiting.set(ticket, msg);
        return send({
          id: ticket,
          method: 'storage',
          params: { op: msg.op, key: msg.key, value: msg.value },
        });
      }
      if (msg.notification) return;
      send(
        msg.error
          ? { id: msg.id, error: { code: -32000, message: msg.error } }
          : { id: msg.id, result: msg.value ?? null },
      );
    });
  } else if (method && worker) {
    if (methods && !methods.has(method)) {
      if (id !== undefined) send({ id, error: { code: -32601, message: '扩展不支持该操作' } });
      return;
    }
    if (id === undefined) {
      worker.postMessage({ notification: true, action: method, args: params });
    } else {
      worker.postMessage({ id, action: method, args: params });
    }
  } else if (waiting.has(id)) {
    const msg = waiting.get(id);
    waiting.delete(id);
    msg.reply.postMessage({ ok: !frame.error, value: frame.result });
    Atomics.store(msg.signal, 0, 1);
    Atomics.notify(msg.signal, 0);
    msg.reply.close();
  } else if (id !== undefined) send({ id, error: { code: -32601, message: '插件不支持该操作' } });
});
