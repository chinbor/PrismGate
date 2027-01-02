import { mergeAccountModels } from './entitlement.mjs';
import { createOpenAIHttpPlugin } from './index.mjs';
import { mergeAccountMeta, publicAccountMeta, validateAccountMeta } from './validation.mjs';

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
      const loginArgs = op === 'login' && args?.meta !== undefined
        ? { ...args, meta: validateAccountMeta(args.meta) }
        : args;
      const baseUrl = op === 'login' ? normalize(loginArgs.baseUrl || defaultUrl) : defaultUrl;
      const adapter = sdk(ctx, baseUrl);
      const result = await adapter.accounts(ctx, op, { ...loginArgs, baseUrl });
      if (op === 'login' && loginArgs?.meta !== undefined) {
        const items = list(ctx);
        const label = String(loginArgs.label || '').trim();
        const account = loginArgs.id
          ? items.find((item) => item.id === loginArgs.id)
          : [...items].reverse().find((item) => item.label === label) || items.at(-1);
        if (account) {
          const meta = mergeAccountMeta(account.meta, loginArgs.meta);
          if (meta) account.meta = meta;
          else delete account.meta;
          if (account.meta && Object.hasOwn(account.meta, 'apiKey')) delete account.meta.apiKey;
          ctx.store.save(key, items);
        }
      }
      if (op === 'accounts') {
        const items = list(ctx);
        return result.map((a) => {
          const stored = items.find((item) => item.id === a.id);
          const meta = publicAccountMeta(stored?.meta || a.meta);
          return {
            ...a,
            baseUrl: stored?.baseUrl,
            ...(meta ? { meta } : {}),
          };
        });
      }
      return result;
    },
    async models(ctx, args = {}) {
      if (!(await this.isRunning(ctx))) return [];
      const accounts = list(ctx).filter(a => a.enabled && (!args.accountId || a.id === args.accountId) &&
        !args.pausedAccountIds?.includes(a.id));
      const lists = await Promise.all(accounts.map(async account => {
        const { baseUrl } = endpoint(ctx, { accountId: account.id });
        return sdk(ctx, baseUrl).models(ctx, { accountId: account.id }).catch(() => []);
      }));
      const current = list(ctx);
      return mergeAccountModels(lists, accounts.map(previous => current.find(a => a.enabled && a.id === previous.id &&
        a.baseUrl === previous.baseUrl && a.apiKey === previous.apiKey && a.revision === previous.revision)));
    },
    async testModel(ctx, args) {
      const candidate = (await this.models(ctx, args)).find(m => m.id === args.model);
      if (!candidate?.accountId) throw Error(candidate?.unavailableReason || '模型当前不可用');
      return sdk(ctx, endpoint(ctx, candidate).baseUrl).testModel(ctx, { ...args, accountId: candidate.accountId });
    },
  };
}
