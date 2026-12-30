import { createOpenAIHttpPlugin } from './index.mjs';

function normalize(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw Error('请填写服务地址');
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
    )
  )
    throw Error('只支持 HTTPS 或本机 HTTP 地址，不允许包含凭据和参数');
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export function provider({ id, webUrl, defaultUrl = '', guides = () => [] }) {
  const key = 'ext-accounts/' + id;
  const list = (ctx) => ctx.store.read(key) || [];
  function endpoint(ctx, { accountId } = {}) {
    const account = list(ctx).find((a) => a.enabled && (!accountId || a.id === accountId));
    if (!account || ctx.store.read('stopped')) throw Error('该插件尚未启用账号');
    return { apiKey: account.apiKey, accountId: account.id, baseUrl: normalize(account.baseUrl) };
  }
  const sdk = (ctx, baseUrl) =>
    createOpenAIHttpPlugin({ id, baseUrl, capabilities: ctx.manifest.capabilities, guides });
  return {
    id,
    endpoint,
    guides,
    async isRunning(ctx) {
      return !ctx.store.read('stopped') && list(ctx).some((a) => a.enabled);
    },
    async status(ctx) {
      const state = await sdk(ctx, defaultUrl).status(ctx);
      return { ...state, webUrl, id: ctx.manifest.service, defaultUrl, running: await this.isRunning(ctx) };
    },
    async power(ctx, op) {
      if (!['start', 'stop'].includes(op)) throw Error('无效操作');
      ctx.store.save('stopped', op === 'stop');
      return true;
    },
    async accounts(ctx, op, args) {
      const baseUrl = op === 'login' ? normalize(args.baseUrl || defaultUrl) : defaultUrl;
      const adapter = sdk(ctx, baseUrl);
      const result = await adapter.accounts(ctx, op, { ...args, baseUrl });
      if (op === 'accounts') {
        const items = list(ctx);
        return result.map((a) => ({ ...a, baseUrl: items.find((item) => item.id === a.id)?.baseUrl }));
      }
      return result;
    },
    async models(ctx) {
      if (!(await this.isRunning(ctx))) return [];
      return sdk(ctx, endpoint(ctx).baseUrl).models(ctx);
    },
    async testModel(ctx, args) {
      return sdk(ctx, endpoint(ctx).baseUrl).testModel(ctx, args);
    },
  };
}
