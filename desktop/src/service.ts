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
const gateway = executor(home);
const routes = router(gateway, read, save);
let apiPort = 0;
const pending = new Map<string, { until: number; item: any; before: any }>();
async function run(action: string, a: any) {
  const installed = read('plugins') || {};
  const settings = read('settings') || { refresh: 10, start: 1 };
  if (settings.start === 2) settings.start = 1;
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
    case 'alias': {
      if (!products.some((p) => p.id === a.product) || typeof a.label !== 'string' || a.label.length > 48)
        throw Error('备注最多 48 个字符');
      const id = 'alias/' + a.product + '/' + String(a.id);
      save(id, a.label.trim());
      return true;
    }
    case 'accounts': {
      const list = await gateway(action, a);
      return list.map((item: any) => ({
        ...item,
        alias: read('alias/' + a.product + '/' + String(item.id)) || '',
      }));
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
    case 'status':
    case 'tasks':
    case 'cancel':
    case 'usage':
    case 'keys':
    case 'revoke':
    case 'issueKey':
    case 'models':
    case 'power':
    case 'sync':
    case 'login':
    case 'poll':
    case 'toggleAccount':
    case 'removeAccount':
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
