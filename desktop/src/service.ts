import Fastify from 'fastify';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { products, preview, discover } from './packages.js';
import { executor } from './executor.js';
import { router } from './routes.js';

const home = process.env.PRISMGATE_NEXT_HOME || path.resolve(__dirname, '../.runtime');
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
const db = new DatabaseSync(path.join(home, 'gate.sqlite'));
db.exec('PRAGMA journal_mode=WAL;CREATE TABLE IF NOT EXISTS config(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
const read = (id: string) =>
  JSON.parse(String(db.prepare('SELECT value FROM config WHERE id=?').get(id)?.value || 'null'));
function save(id: string, value: any) {
  db.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run(id, JSON.stringify(value));
}

function getHttpPlugin(installed: Record<string, any>, id: string) {
  const entry = installed[id];
  if (entry?.current?.runtime?.type === 'openai-http') return entry;
  return null;
}

function httpAccounts(pluginId: string): { id: string; label: string; apiKey: string; enabled: boolean }[] {
  return read('ext-accounts/' + pluginId) || [];
}

function saveHttpAccounts(pluginId: string, list: any[]) {
  save('ext-accounts/' + pluginId, list);
}

function summarizeHttpAccounts(list: any[]) {
  const total = list.length;
  if (!total) return { total: 0, ready: 0, warn: 0, disabled: 0, state: 'missing', summary: '未登录' };
  const ready = list.filter((x) => x.enabled !== false).length;
  const disabled = total - ready;
  return {
    total,
    ready,
    warn: 0,
    disabled,
    state: ready > 0 ? 'ok' : 'warn',
    summary: `${ready}/${total} 可用`,
  };
}

async function fetchHttpModels(plugin: any, accountsList: any[]) {
  const active = accountsList.find((x) => x.enabled !== false);
  const headers: Record<string, string> = {};
  if (active?.apiKey) headers.Authorization = 'Bearer ' + active.apiKey;
  const r = await fetch(plugin.runtime.baseUrl + '/models', {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw Error('无法拉取插件模型列表 HTTP ' + r.status);
  const body = (await r.json()) as any;
  const items = Array.isArray(body?.data) ? body.data : [];
  const defaultCap = plugin.capabilities[0] || 'text';
  return items
    .filter((m: any) => typeof m?.id === 'string')
    .map((m: any) => ({
      id: m.id,
      category: typeof m.category === 'string' ? m.category : defaultCap,
    }));
}

const gateway = executor(home);
const routes = router(gateway, read, save);
let apiPort = 0;
const pending = new Map<string, { until: number; item: any; before: any }>();

async function run(action: string, a: any) {
  const installed = read('plugins') || {};
  const settings = read('settings') || { refresh: 10, start: 1 };
  if (settings.start === 2) settings.start = 1;
  const httpExt = a?.product ? getHttpPlugin(installed, a.product) : null;

  switch (action) {
    case 'ping':
      return 'prismgate-service-v2';
    case 'catalog':
      return {
        products,
        groups: routes.groups(),
        apiPort,
        installed: Object.values(installed),
        settings,
        topic: read('topic') || [],
        community: read('community') || [],
      };
    case 'status': {
      const baseStatus = await gateway('status', a);
      const httpStatuses = Object.values(installed)
        .filter((x: any) => x?.current?.runtime?.type === 'openai-http')
        .map((x: any) => {
          const list = httpAccounts(x.current.id);
          return {
            id: x.current.service,
            running: Boolean(x.enabled && list.some((acc) => acc.enabled !== false)),
            account: summarizeHttpAccounts(list),
          };
        });
      return [...baseStatus, ...httpStatuses];
    }
    case 'alias': {
      const validTarget =
        products.some((p) => p.id === a.product) || Boolean(getHttpPlugin(installed, a.product));
      if (!validTarget || typeof a.label !== 'string' || a.label.length > 48)
        throw Error('备注最多 48 个字符');
      const id = 'alias/' + a.product + '/' + String(a.id);
      save(id, a.label.trim());
      return true;
    }
    case 'accounts': {
      if (httpExt) {
        return httpAccounts(httpExt.current.id).map((item) => ({
          id: item.id,
          label: item.label,
          enabled: item.enabled !== false,
          status: item.enabled !== false ? 'ok' : 'disabled',
          alias: read('alias/' + a.product + '/' + String(item.id)) || '',
        }));
      }
      const list = await gateway(action, a);
      return list.map((item: any) => ({
        ...item,
        alias: read('alias/' + a.product + '/' + String(item.id)) || '',
      }));
    }
    case 'login': {
      if (httpExt) {
        const label = String(a.label || '').trim();
        const apiKey = String(a.apiKey || '').trim();
        if (!label || label.length > 48) throw Error('请输入账号名称，最多 48 个字符');
        if (!apiKey || apiKey.length > 256) throw Error('请输入有效的 API Key');
        const list = httpAccounts(httpExt.current.id);
        const existing = a.id ? list.find((x) => x.id === a.id) : null;
        if (existing) {
          existing.label = label;
          existing.apiKey = apiKey;
          existing.enabled = true;
        } else {
          list.push({ id: randomUUID().slice(0, 8), label, apiKey, enabled: true });
        }
        saveHttpAccounts(httpExt.current.id, list);
        return { status: 'success' };
      }
      return gateway(action, a);
    }
    case 'toggleAccount': {
      if (httpExt) {
        const list = httpAccounts(httpExt.current.id);
        const item = list.find((x) => x.id === a.id);
        if (!item) throw Error('找不到该账号');
        item.enabled = Boolean(a.enabled);
        saveHttpAccounts(httpExt.current.id, list);
        return true;
      }
      return gateway(action, a);
    }
    case 'removeAccount': {
      if (httpExt) {
        const list = httpAccounts(httpExt.current.id).filter((x) => x.id !== a.id);
        saveHttpAccounts(httpExt.current.id, list);
        return true;
      }
      return gateway(action, a);
    }
    case 'models': {
      if (httpExt) {
        if (!httpExt.enabled) return [];
        return fetchHttpModels(httpExt.current, httpAccounts(httpExt.current.id));
      }
      return gateway(action, a);
    }
    case 'testModel': {
      if (httpExt) {
        const t0 = Date.now();
        const active = httpAccounts(httpExt.current.id).find((x) => x.enabled !== false);
        if (!active) throw Error('请先为该插件添加并启用 API Key 账号');
        const r = await fetch(httpExt.current.runtime.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + active.apiKey,
          },
          body: JSON.stringify({
            model: a.model,
            messages: [{ role: 'user', content: String(a.prompt || '') }],
          }),
          signal: AbortSignal.timeout(30000),
        });
        const body = (await r.json().catch(() => ({}))) as any;
        const text = body?.choices?.[0]?.message?.content || '';
        return {
          ok: r.ok,
          text: typeof text === 'string' ? text : JSON.stringify(text),
          images: [],
          videos: [],
          audios: [],
          error: r.ok ? '' : body?.error?.message || body?.error || 'HTTP ' + r.status,
          elapsed_ms: Date.now() - t0,
        };
      }
      return gateway(action, a);
    }
    case 'settings':
      if (![5, 10, 30, 60].includes(a.refresh) || ![0, 1].includes(a.start)) throw Error('设置无效');
      save('settings', { refresh: a.refresh, start: a.start });
      return true;
    case 'discover': {
      const entries = await discover(a.kind);
      save(a.kind, entries);
      return entries;
    }
    case 'preview': {
      const item = await preview(a),
        ticket = randomUUID(),
        before = installed[item.id]?.current || null;
      if (pending.size >= 32) pending.delete(pending.keys().next().value!);
      pending.set(ticket, { until: Date.now() + 600000, item, before });
      return { ticket, item, before };
    }
    case 'install': {
      const t = pending.get(a.ticket);
      pending.delete(a.ticket);
      if (!t || t.until < Date.now()) throw Error('请重新预览');
      const { item, before } = t,
        old = installed[item.id];
      if (
        JSON.stringify(old?.current || null) !== JSON.stringify(before) ||
        (before && (before.adapter !== item.adapter || before.packageName !== item.packageName))
      )
        throw Error('安装冲突，请重新核对');
      installed[item.id] = { current: item, previous: before, enabled: old?.enabled ?? true };
      save('plugins', installed);
      return true;
    }
    case 'toggle':
    case 'uninstall':
    case 'rollback': {
      if (!Object.hasOwn(installed, a.id)) throw Error('插件不存在');
      const old = installed[a.id];
      if (action === 'toggle') old.enabled = !old.enabled;
      if (action === 'uninstall') delete installed[a.id];
      if (action === 'rollback') {
        if (!old.previous) throw Error('没有旧版本');
        old.current = old.previous;
        old.previous = null;
      }
      save('plugins', installed);
      return true;
    }
    case 'route':
    case 'options':
    case 'saveGroup':
    case 'deleteGroup':
      return routes.edit(action, a);
    case 'tasks':
    case 'taskDetail':
    case 'cancel':
    case 'usage':
    case 'keys':
    case 'revoke':
    case 'issueKey':
    case 'power':
    case 'powerAll':
    case 'sync':
    case 'poll':
    case 'submitCode':
    case 'logs':
    case 'backups':
    case 'createBackup':
      return gateway(action, a);
    default:
      throw Error('未知操作');
  }
}

async function start() {
  apiPort = await routes.listen().catch(() => 0);
  const app = Fastify({ logger: false, bodyLimit: 2097152 });
  const token = randomBytes(32).toString('hex');
  const file = path.join(home, 'runtime.json');
  app.post('/rpc', async (req, reply) => {
    if (req.headers.origin || req.headers.authorization !== 'Bearer ' + token)
      return reply.code(403).send({ error: '无权限' });
    const { action, args } = req.body as any;
    try {
      return { data: await run(action, args || {}) };
    } catch (e) {
      return {
        error:
          e instanceof Error && /^[\u4e00-\u9fff]/.test(e.message)
            ? e.message
            : '无法访问来源或网关，请检查服务和包格式',
      };
    }
  });
  const port = Number(new URL(await app.listen({ host: '127.0.0.1', port: 0 })).port);
  fs.writeFileSync(file + '.tmp', JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  process.on('SIGTERM', async () => {
    await app.close();
    db.close();
    process.exit();
  });
}
start().catch(() => process.exit(1));
