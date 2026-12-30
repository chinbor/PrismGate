import { watch } from 'node:fs';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { inspect } from './check.mjs';

function start(manifest, accounts) {
  const worker = new Worker(new URL('./worker.mjs', import.meta.url), {
    env: {},
    workerData: { manifest, accounts },
  });
  let seq = 0;
  let stopped = false;
  const pending = new Map();
  function stop() {
    if (stopped) return;
    stopped = true;
    for (const cb of pending.values()) cb({ failed: true });
    pending.clear();
    void worker.terminate();
  }
  worker
    .on('error', stop)
    .on('exit', stop)
    .on('message', (msg) => pending.get(msg.seq)?.(msg));
  function call(action, body) {
    return new Promise((resolve, reject) => {
      if (stopped || pending.size >= 32) return reject(Error('插件不可用'));
      const ticket = ++seq;
      const timer = setTimeout(() => finish({ failed: true }), 35000);
      function finish({ failed, result }) {
        clearTimeout(timer);
        pending.delete(ticket);
        if (failed) reject(Error('插件请求失败'));
        else resolve(result);
      }
      pending.set(ticket, finish);
      worker.postMessage({ seq: ticket, action, body });
    });
  }
  function configure(body) {
    if (stopped) throw Error('插件已停止');
    worker.postMessage({ action: 'configure', body });
  }
  return { call, stop, configure };
}

export async function serve(dirs, { key, accounts, port = 0, hot = false }) {
  if (typeof key !== 'string' || !/^[!-~]{16,256}$/.test(key))
    throw Error('请设置独立客户端密钥 PRISMGATE_CLIENT_KEY');
  const plugins = new Map();
  const cleanups = [];
  function close() {
    for (const cleanup of cleanups) cleanup();
    for (const p of plugins.values()) p.stop();
  }
  const server = createServer(async (req, res) => {
    function send(code, value) {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    }
    if (req.headers.authorization !== 'Bearer ' + key) return send(401, { error: '未授权' });
    try {
      if (req.method === 'GET' && req.url === '/v1/models') {
        const lists = await Promise.all(
          Array.from(plugins, async ([id, plugin]) => {
            const items = await plugin.call('models').catch(() => []);
            return items.map((m) => ({ object: 'model', id: id + '/' + m.id, category: m.category }));
          }),
        );
        return send(200, { object: 'list', data: lists.flat() });
      }
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions')
        return send(404, { error: '未知路径' });
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1048576) return send(413, { error: '请求过大' });
        chunks.push(chunk);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {}
      if (typeof body?.model !== 'string' || !Array.isArray(body.messages))
        return send(400, { error: '请求格式无效' });
      if (body.stream) return send(501, { error: '尚未支持流式响应' });
      const [id, ...parts] = body.model.split('/');
      const model = parts.join('/');
      if (!plugins.has(id) || !model) return send(404, { error: '请指定插件及模型' });
      const result = await plugins.get(id).call('execute', { ...body, model });
      return send(result.status, result.status >= 400 ? { error: '上游请求失败' } : result.body);
    } catch {
      return send(502, { error: '插件不可用' });
    }
  });
  server.once('close', close);
  try {
    for (const dir of dirs) {
      const manifest = inspect(dir);
      const { id } = manifest;
      if (plugins.has(id)) throw Error('重复插件 ID ' + id);
      function select(next) {
        if (next.id !== id) throw Error('更换插件 ID 需要重启');
        const list = accounts?.[id];
        const active = Array.isArray(list)
          ? list.filter(
              (a) =>
                a?.enabled !== false &&
                a?.baseUrl === next.runtime.baseUrl &&
                typeof a.apiKey === 'string' &&
                a.apiKey.trim(),
            )
          : [];
        if (!active.length) throw Error('请在 PRISMGATE_ACCOUNTS 中为该地址配置可用账号 ' + id);
        return active.map(({ apiKey }) => ({ apiKey }));
      }
      const plugin = start(manifest, select(manifest));
      plugins.set(id, plugin);
      if (hot) {
        let timer;
        const watcher = watch(dir, (_, file) => {
          if (file && !['package.json', 'prism-plugin.json'].includes(file)) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            try {
              const next = inspect(dir);
              plugin.configure({ manifest: next, accounts: select(next) });
              server.emit('reloaded', id);
            } catch {
              server.emit('invalid', id);
            }
          }, 120);
        });
        watcher.on('error', () => server.emit('invalid', id));
        cleanups.push(() => {
          clearTimeout(timer);
          watcher.close();
        });
      }
    }
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server;
  } catch (error) {
    close();
    throw error;
  }
}
