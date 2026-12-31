// 已校验插件的协议适配器，内部 Worker 兼容同步存储 API。
import { Worker } from 'node:worker_threads';
import { createInterface } from 'node:readline';
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
let worker, methods;
let seq = 0;
const waiting = new Map();
const stop = () => process.exit(1);
process.stdin.on('end', stop);
process.stdout.on('error', stop);
createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.jsonrpc !== '2.0') return stop();
  const { id, method, params } = frame;
  if (method === 'initialize' && !worker) {
    if (params.manifest.protocolVersion !== 1 && params.manifest.protocolVersion !== 2) return stop();
    if (params.manifest.pluginKind === 'middleware') methods = new Set(['middleware/invoke', 'status']);
    if (params.manifest.pluginKind === 'panel') methods = new Set(['panel/query', 'panel/action', 'status']);
    worker = new Worker(new URL('./plugin-thread.mjs', import.meta.url), {
      workerData: params,
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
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
  } else stop();
});
