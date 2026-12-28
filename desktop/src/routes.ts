import { createReadStream } from 'node:fs';
import Fastify from 'fastify';
import { createHash } from 'node:crypto';
import { products } from './packages.js';
import type { executor } from './executor.js';

type Group = { name: string; policy: 'priority' | 'manual' | 'session'; targets: string[] };
type Run = ReturnType<typeof executor>;
export function router(run: Run, read: (id: string) => any, save: (id: string, v: any) => void) {
  const groups = (): Group[] => read('groups') || [];
  function httpPlugins() {
    const installed = read('plugins') || {};
    return Object.values(installed).filter(
      (x: any) => x?.enabled && x?.current?.runtime?.type === 'openai-http',
    ) as any[];
  }
  async function models(targets?: string[]) {
    const status = await run('status');
    const lists = await Promise.all(
      products
        .filter((p) => !targets || targets.some((id) => id.startsWith(p.id + '/')))
        .filter((p) => status.some((x: any) => x.id === p.service && x.running))
        .map(async (p) => {
          const list = await run('models', { product: p.id }).catch(() => []);
          return list.map((m: any) => ({
            id: p.id + '/' + m.id,
            model: p.service + '/' + m.id,
            category: m.category,
          }));
        }),
    );
    const httpLists = await Promise.all(
      httpPlugins()
        .filter((x) => !targets || targets.some((id) => id.startsWith(x.current.id + '/')))
        .map(async (x) => {
          const accs: any[] = read('ext-accounts/' + x.current.id) || [];
          const active = accs.find((a) => a.enabled !== false);
          if (!active) return [];
          const r = await fetch(x.current.runtime.baseUrl + '/models', {
            headers: active.apiKey ? { Authorization: 'Bearer ' + active.apiKey } : {},
            signal: AbortSignal.timeout(5000),
          }).catch(() => null);
          if (!r?.ok) return [];
          const body = (await r.json().catch(() => ({}))) as any;
          const items = Array.isArray(body?.data) ? body.data : [];
          const defaultCap = x.current.capabilities[0] || 'text';
          return items
            .filter((m: any) => typeof m?.id === 'string')
            .map((m: any) => ({
              id: x.current.id + '/' + m.id,
              model: m.id,
              category: typeof m.category === 'string' ? m.category : defaultCap,
              runtime: {
                baseUrl: x.current.runtime.baseUrl,
                apiKey: active.apiKey,
              },
            }));
        }),
    );
    return [...lists.flat(), ...httpLists.flat()] as {
      id: string;
      model: string;
      category: string;
      runtime?: { baseUrl: string; apiKey: string };
    }[];
  }
  async function select(ref: string, session: string) {
    if (typeof ref !== 'string' || ref.length > 512) throw Error('模型名称无效');
    const group = groups().find((g) => 'group/' + g.name === ref);
    const targets = group?.targets || [ref];
    const list = await models(targets);
    const ordered = group?.policy === 'manual' ? targets.slice(0, 1) : targets;
    const available = ordered.flatMap((id) => list.filter((m) => m.id === id));
    if (!available.length) throw Error('没有在线的候选模型');
    const index =
      group?.policy === 'session'
        ? createHash('sha256').update(session).digest().readUInt32BE() % available.length
        : 0;
    return available[index];
  }
  async function edit(action: string, a: any) {
    if (action === 'route') return (await select(a.model, String(a.session || 'default'))).id;
    if (action === 'options') return models();
    if (typeof a.name !== 'string' || !/^[-a-z0-9_]{1,40}$/.test(a.name))
      throw Error('组名可用小写字母、数字、短横线和下划线');
    if (action === 'saveGroup') {
      if (
        !['manual', 'priority', 'session'].includes(a.policy) ||
        !Array.isArray(a.targets) ||
        !a.targets.length ||
        a.targets.length > 32 ||
        new Set(a.targets).size !== a.targets.length
      )
        throw Error('请选择不重复的候选模型');
      const list = await models();
      const kinds = new Set(a.targets.map((id: string) => list.find((m) => m.id === id)?.category));
      if (kinds.size !== 1 || kinds.has(undefined)) throw Error('请选择相同类型的在线模型');
    }
    const next = groups().filter((g) => g.name !== a.name);
    if (action === 'saveGroup') next.push({ name: a.name, policy: a.policy, targets: a.targets });
    save('groups', next);
    return true;
  }
  async function listen() {
    const app = Fastify({ logger: false, bodyLimit: 32 * 1024 * 1024 });
    app.addHook('onRequest', async (req, reply) => {
      const auth = req.headers.authorization;
      if (req.headers.origin || !auth?.startsWith('Bearer ') || auth.length > 300)
        return reply.code(401).send({ error: '需要本机子密钥' });
      const principal = await run('verify', { token: auth.slice(7) });
      if (!principal) return reply.code(401).send({ error: '授权无效' });
      Object.assign(req, { principal });
    });
    app.get('/v1/assets/:id', async (req: any, reply) => {
      const found = await run('asset', { id: req.params.id, principal: req.principal });
      if (!found) return reply.code(404).send({ error: '找不到资产' });
      return reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'private, no-store')
        .type(found[1])
        .send(createReadStream(found[0]));
    });
    app.post('/v1/tasks/:task/cancel', async (req: any, reply) => {
      const result = await run('clientCancel', { principal: req.principal, task: req.params.task });
      return reply.code(result.status).send(result.body);
    });
    app.get('/api/v1-gateway/analytics', async (req: any, reply) => {
      const days = Number(req.query.days ?? 30);
      if (!Number.isInteger(days) || days < 1 || days > 365)
        return reply.code(400).send({ error: '统计窗口无效' });
      return run('clientUsage', { principal: req.principal, days });
    });
    app.get('/api/v1-gateway/route-preview', async (req: any, reply) => {
      const model = req.query.model;
      const choice = await select(model, req.headers['x-session-id'] || 'default').catch(() => null);
      if (!choice) return reply.code(404).send({ error: '没有在线的候选模型' });
      return { model, selected: choice.id, category: choice.category };
    });
    app.get('/v1/models', async () => {
      const online = await models();
      return {
        object: 'list',
        data: [
          ...online.map(({ id, category }) => ({ object: 'model', id, category })),
          ...groups().map((g) => ({
            object: 'model',
            id: 'group/' + g.name,
            category: online.find((m) => g.targets.includes(m.id))?.category,
          })),
        ],
      };
    });
    for (const [url, kind] of Object.entries({
      'chat/completions': 'chat',
      'images/generations': 'generate',
      'images/tasks': 'image',
      videos: 'video',
      'audio/tasks': 'audio',
      'audio/speech': 'speech',
      'audio/transcriptions': 'transcribe',
    })) {
      const endpoint = '/v1/' + url;
      if (['audio', 'video', 'image'].includes(kind))
        app.get(endpoint + '/:task', async (req: any, reply) => {
          const result = await run('execute', {
            port: req.raw.socket.localPort,
            kind,
            task: req.params.task,
            principal: req.principal,
          });
          return reply.code(result.status).send(result.body);
        });
      app.post(endpoint, async (req: any, reply) => {
        const body = req.body;
        if (typeof body?.model !== 'string') return reply.code(400).send({ error: '请指定模型' });
        const requestId = req.headers['idempotency-key'] || '';
        let ref = body.model;
        if (kind === 'transcribe' && ref === 'gemini-transcribe-1') {
          const available = await models();
          ref = available.find((m) => m.id.endsWith('/' + ref))?.id ?? ref;
        }
        const choice = await select(ref, req.headers['x-session-id'] || 'default').catch(() => null);
        if (!choice) return reply.code(503).send({ error: '没有在线的候选模型' });
        if (choice.runtime) {
          try {
            const upstream = await fetch(choice.runtime.baseUrl + '/' + url, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                ...(choice.runtime.apiKey ? { Authorization: 'Bearer ' + choice.runtime.apiKey } : {}),
              },
              body: JSON.stringify({ ...body, model: choice.model }),
              signal: AbortSignal.timeout(120000),
            });
            const ct = upstream.headers.get('content-type') || 'application/json';
            if (ct.includes('text/event-stream') && upstream.body) {
              reply.hijack();
              reply.raw.writeHead(upstream.status, { 'content-type': ct, 'cache-control': 'no-store' });
              for await (const chunk of upstream.body as any) reply.raw.write(chunk);
              reply.raw.end();
              return;
            }
            const raw = Buffer.from(await upstream.arrayBuffer());
            return reply.code(upstream.status).type(ct).send(raw);
          } catch {
            if (reply.sent) {
              reply.raw.destroy();
              return;
            }
            return reply.code(502).send({ error: '外部插件请求失败' });
          }
        }
        try {
          const result = await run(
            'execute',
            {
              port: req.raw.socket.localPort,
              kind,
              principal: req.principal,
              requestId,
              body: { ...body, model: choice.model },
            },
            (data) => {
              if (!reply.sent) {
                reply.hijack();
                reply.raw.writeHead(200, {
                  'content-type': 'text/event-stream',
                  'cache-control': 'no-store',
                });
              }
              reply.raw.write(data);
            },
          );
          if (reply.sent) {
            reply.raw.end();
            return;
          }
          if (result.audio) return reply.type(result.content_type).send(Buffer.from(result.audio, 'base64'));
          return reply.code(result.status || 200).send(result.body);
        } catch {
          if (reply.sent) {
            reply.raw.destroy();
            return;
          }
          return reply.code(502).send({ error: '执行失败，请先确认任务状态' });
        }
      });
    }
    return Number(
      new URL(
        await app.listen({
          host: '127.0.0.1',
          port: process.env.NODE_ENV === 'test' ? 0 : Number(process.env.PRISMGATE_API_PORT ?? 18998),
        }),
      ).port,
    );
  }
  return { groups, edit, listen };
}
