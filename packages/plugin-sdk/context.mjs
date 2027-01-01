import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolvePluginConfig } from './validation.mjs';

// 宿主与 SDK 共用同一条拒单判定。无法完整检查的响应保守处理，禁止重提。
export function submissionEvidence(response) {
  let budget = 512;
  let blocked = false;
  const marker = /unknown|uncertain|accepted|submitted|pending|queued|running|processing|in[_ -]?progress|completed|succeeded|^(?:success|done|finished)$|已受理|结果未知/i;
  const taskRef = /(?:task|job|operation|remote)(?:[_-]?|\s*)id\b(?:["'\\]+)?\s*(?:[:=\uFF1A]\s*|\s+)(?:["'\\]+)?\S+/i;
  function extractJson(text, start) {
    const open = text[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === open) depth++;
      else if (ch === close && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
  }
  function inspectText(value, parent, depth, unescape = 0) {
    if (typeof value !== 'string') return false;
    if (value.length > 16384) return true;
    if (taskRef.test(value)) return true;
    const trimmed = value.trim();
    if (/^[{\[]/.test(trimmed)) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === 'string' && inspectText(parsed, parent, depth + 1, unescape)) return true;
        if (parsed && typeof parsed === 'object' && visit(parsed, parent, depth + 1)) return true;
      } catch { /* 非完整 JSON 继续扫描内嵌片段。 */ }
    }
    for (let i = 0; i < value.length; i++) {
      if (value[i] !== '{' && value[i] !== '[') continue;
      const chunk = extractJson(value, i);
      if (!chunk) continue;
      try {
        const parsed = JSON.parse(chunk);
        if (parsed && typeof parsed === 'object' && visit(parsed, parent, depth + 1)) return true;
        i += chunk.length - 1;
      } catch { /* 片段不是完整 JSON，继续向内扫描。 */ }
    }
    if (unescape < 3 && /\\["\\]/.test(value)) {
      const next = value.replace(/\\(["\\/bfnrt])/g, (_, ch) => ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[ch]));
      if (next !== value && inspectText(next, parent, depth, unescape + 1)) return true;
    }
    return false;
  }
  function visit(node, parent, depth) {
    if (depth > 12) return true;
    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      if (--budget < 0 || key.length > 256) return true;
      const field = key.toLowerCase().replace(/[_-]/g, '');
      const value = node[key];
      if ((field === 'retryable' && value === false) || (field === 'marksessionfailure' && value) ||
          (field === 'verification' && value === true)) blocked = true;
      if (value == null || value === false || value === '' || (Array.isArray(value) && !value.length)) continue;
      if (/^(accepted|submitted|remote|remoteid|remotetaskid|taskid|jobid|operationid|xtaskid|xjobid|xremoteid|location|streamstarted|unknown|uncertain)$/.test(field)
          || /(?:task|job|operation|remote)id$/.test(field))
        return true;
      // 裸 id 仅在任务/响应信封内有意义。request.id、trace.id 以及请求头不表示已建单。
      if (field === 'id' && /^(root|body|data|result|task|job|operation|response)$/.test(parent)) return true;
      if (/^(chunks|choices|outputs?|outputtext|images?|videos?|audios?|media|b64json|(?:image|video|audio|media|output)urls?)$/.test(field))
        return true;
      if (/^(data|result|body|root)$/.test(parent) && /^(url|text|transcript|transcription)$/.test(field)) return true;
      if (Array.isArray(node) && parent === 'data' && typeof value === 'string') return true;
      if (typeof value === 'string') {
        if (inspectText(value, field, depth + 1)) return true;
        if (/^(state|status|submissionstate|submission|code|message|error|body)$/.test(field) && marker.test(value))
          return true;
        continue;
      }
      if (typeof value === 'object' && visit(value, Array.isArray(node) ? parent : field, depth + 1)) return true;
    }
    return false;
  }
  const uncertain = response != null && typeof response === 'object' ? visit(response, 'root', 0)
    : typeof response === 'string' && (response.length > 16384 || marker.test(response) || inspectText(response, 'root', 0));
  return { uncertain, blocked };
}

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
  if (isDeepStrictEqual(rows[index], { ...rows[index], ...patch })) return true;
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
      let frame;
      try { frame = JSON.parse(line); }
      catch { return send({ id: null, error: { code: -32700, message: 'JSON 解析失败' } }); }
      if (frame?.jsonrpc !== '2.0' || (frame.method === 'initialize' && !frame.params?.manifest))
        return send({ id: null, error: { code: -32600, message: '无效请求' } });
      const { id, method, params, result } = frame;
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
      } else if (method === 'onEvent' && worker) worker.postMessage({ id, ...params });
      else if (id !== undefined) send({ id, error: { code: -32601, message: '不支持该操作' } });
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
