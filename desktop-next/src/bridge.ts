// 旧进程只提供现有产品运行能力。渲染端没有通用 HTTP 或密钥接口。
import { products } from './packages.js';
const sessions = new Map<string, string>();
let session: Promise<string> | undefined;
async function connect(origin: string) {
  // 管理会话只保存在服务进程中。
  const r = await fetch(origin + '/desktop/session', {
    redirect: 'error',
    signal: AbortSignal.timeout(4000),
  });
  const cookie = r.headers.get('set-cookie')?.split(';')[0];
  if (!r.ok || !cookie) throw Error('本机控制会话不可用');
  return cookie;
}
async function request(url: string, data?: unknown, family = '', retry = true): Promise<any> {
  const headers: Record<string, string> = {};
  if (data) headers['Content-Type'] = 'application/json';
  const port = process.env.NODE_ENV === 'test' ? Number(process.env.TEST_GATEWAY_PORT) : 18999;
  const origin = 'http://127.0.0.1:' + port;
  headers.Origin = origin;
  session ??= connect(origin).catch((e) => {
    session = undefined;
    throw e;
  });
  headers.Cookie = [await session, sessions.get(family)].filter(Boolean).join('; ');
  const res = await fetch(origin + '/api/' + url, {
    method: data ? 'POST' : 'GET',
    headers,
    body: data ? JSON.stringify(data) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(16000),
  });
  if (family && res.headers.get('set-cookie'))
    sessions.set(family, res.headers.get('set-cookie')!.split(';')[0]);
  const d: any = await res.json();
  if (res.status === 401) {
    session = undefined;
    sessions.delete(family);
    if (retry && !data) return request(url, data, family, false);
  }
  if (!res.ok || d.ok === false) throw Error('网关请求失败，请检查登录态与服务状态 (' + res.status + ')');
  return d;
}
export async function gateway(action: string, a: any) {
  const p = products.find((x) => x.id === a.product);
  const api = 'v1-gateway/';
  switch (action) {
    case 'status':
      return (await request('status')).services.map((s: any) => ({
        id: s.id,
        running: s.running,
        total: s.account?.total,
        state: s.account?.state,
        pending: s.pending,
      }));
    case 'tasks':
      return (await request(api + 'tasks?summary=1')).tasks.map((t: any) => ({
        id: t.id,
        kind: t.kind,
        status: t.status,
        model: t.model,
        created: t.created_at,
      }));
    case 'cancel':
      await request(api + 'tasks/cancel', { id: a.id });
      return true;
    case 'usage': {
      const x = (await request(api + 'analytics?days=30')).analytics;
      return { summary: x.summary?.last_30d, kinds: x.by_kind };
    }
    case 'keys':
      return (await request(api + 'keys')).keys.map((k: any) => ({
        id: k.id,
        name: k.name,
        prefix: k.key_prefix,
        revoked: k.revoked,
      }));
    case 'revoke':
      await request(api + 'keys/revoke', { id: a.id });
      return true;
    case 'issueKey': {
      const name = String(a.name || '').trim();
      if (!name || name.length > 64) throw Error('请输入客户端名称，最多 64 个字符');
      return (await request(api + 'keys', { name })).key.api_key;
    }
    case 'route':
      return (
        (
          await request(
            api +
              'route-preview?model=' +
              encodeURIComponent(a.model) +
              '&strategy=' +
              encodeURIComponent(a.strategy),
          )
        ).route?.reason || '无可选路由'
      );
  }
  if (!p) throw Error('不支持的产品');
  if (action === 'models')
    return (await request('models?id=' + p.service)).models
      .filter((m: any) => !/^console\//i.test(m.id))
      .map((m: any) => ({ id: m.id, category: m.category }));
  if (action === 'power' && ['start', 'stop'].includes(a.op)) {
    await request('action', { id: p.service, action: a.op });
    return true;
  }
  if (p.family === 'Google') {
    if (action === 'accounts')
      return (await request('account-sync')).state.accounts.map((x: any) => ({
        id: x.email,
        label: x.email,
        status: x.gateways?.[p.service]?.state || x.last_status,
        enabled: x.gateways?.[p.service]?.enabled,
      }));
    if (action === 'login') {
      if (a.add) {
        const email = String(a.id).trim().toLowerCase();
        if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw Error('请填写有效邮箱');
        const known = (await request('account-sync')).state.accounts.some((x: any) => x.email === email);
        const fields = known
          ? {}
          : Object.fromEntries(
              products.filter((x) => x.family === 'Google').map((x) => ['sync_' + x.service, false]),
            );
        await request('account-sync/save', { email, ...fields, ['sync_' + p.service]: true });
      }
      await request('account-sync/login', { email: a.id });
      return { status: '请在独立浏览器中登录，完成后同步账号' };
    }
    if (action === 'sync') {
      await request('account-sync/sync', { email: a.id });
      return true;
    }
  } else {
    const run = (op: string, data: unknown) => request(p.id + '-accounts/' + op, data, p.id);
    if (action === 'accounts')
      return (await run('list', { auto_login: true })).accounts.map((x: any) => ({
        id: x.id,
        label: x.label || x.email || String(x.id),
        status: x.status,
        enabled: x.enabled,
      }));
    if (action === 'login' || action === 'poll') {
      const d =
        action === 'poll'
          ? await run('web-login-poll', { session_id: a.sid })
          : await run('web-login-start', a.id ? { id: a.id } : {});
      return { status: d.status || 'pending', sid: d.session_id };
    }
  }
  throw Error('操作不存在');
}
