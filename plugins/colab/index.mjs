import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { resolveColabCli, resolveAccountConfigPath, executeColabRecipe } from './runner.mjs';

/**
 * Google Colab 独立 Node 插件（声明式配方清单 + 零硬编码隔离 CLI 执行器）。
 * 支持隔离网页登录 https://colab.research.google.com/、声明式 recipes.json CPU/T4 配方、
 * 按账号独立配置绑定与自动租约释放。
 */
const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url));
const COLAB_MODELS = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'recipes.json'), 'utf8'));

// 纯预检，绝不在浏览模型、报价或刷新账号时申请机器。
export function planCompute(modelId, state = {}) {
  const model = COLAB_MODELS.find((m) => m.id === modelId);
  if (!model) return { action: 'unsupported' };
  const { computeTier: accelerator, timeoutSeconds } = model;
  const plan = { accelerator, timeoutSeconds };
  const fallback = model.notebookUrl
    ? { action: 'open_notebook', notebookUrl: model.notebookUrl, alternative: 'talking-sonic' }
    : { action: 'wait_capacity' };
  if (!state.accountId) return { ...plan, action: 'select_account' };
  if (state.cliAccountId !== state.accountId) return { ...plan, action: 'bind_cli' };
  if (state.submissionUnknown) return { ...plan, action: 'reconcile' };
  const runtime = state.runtime;
  if (runtime?.id && runtime.accountId === state.accountId && runtime.accelerator === accelerator && runtime.connected) {
    if (runtime.busy !== false || (!runtime.managed && !runtime.approved)) return { ...plan, action: 'confirm_runtime' };
    const ready = Array.isArray(runtime.readyModels) && runtime.readyModels.includes(modelId);
    return { ...plan, runtimeId: runtime.id, action: ready ? 'reuse' : 'prepare', release: false };
  }
  if (state.allocationFailed || state.eligible === false || model.notebookUrl) return { ...plan, ...fallback };
  return { ...plan, action: 'confirm_allocation', release: true };
}

const guides = () => [];

function offlineResponse(modelId) {
  const model = COLAB_MODELS.find((m) => m.id === modelId);
  if (!model) return { status: 400, body: { error: '未知算力模型' } };
  return {
    status: 501,
    body: {
      code: model.notebookUrl ? 'NOTEBOOK_REQUIRED' : 'CLI_RUNTIME_UNBOUND',
      error: model.notebookUrl
        ? '请在同一账号连接 A100 并完成 Notebook 初始化。'
        : model.title + ' 需要 ' + model.computeTier + ' 运行时，尚未绑定 CLI，未申请机器。',
      ...(model.notebookUrl && { notebookUrl: model.notebookUrl, alternative: 'talking-sonic' }),
    },
  };
}

// Colab 页面配置中的 UserInfo.subscription，只读取状态和套餐枚举。
function currentSubscription() {
  if (
    location.origin !== 'https://colab.research.google.com' ||
    !['0', null].includes(new URL(location.href).searchParams.get('authuser'))
  )
    return null;
  const config = typeof window.colabConfig === 'string' ? JSON.parse(window.colabConfig) : window.colabConfig;
  const subscription = config?.[0]?.[1];
  if (!Array.isArray(subscription) || ![2, 3, 5].includes(subscription[0])) return null;
  return subscription[4] === 1 ? 'Colab Pro' : subscription[4] === 2 ? 'Colab Pro+' : null;
}

export default ({ webProvider }) => {
  const base = webProvider({
    id: 'colab',
    webUrl: 'https://colab.research.google.com/',
    googleIdentity: true,
    async readAccountInfo(ctx, { profileId }) {
      const [tier, balance] = await Promise.all([
        Promise.resolve()
          .then(() =>
            ctx.webEval(profileId, 'https://colab.research.google.com/', '(' + currentSubscription.toString() + ')()', {
              passive: true,
            }),
          )
          .catch(() => null),
        ctx
          .webFetch(profileId, 'https://colab.research.google.com/tun/m/ccu-info?authuser=0', {
            headers: { Accept: 'application/json' },
          })
          .then((res) => (res.ok ? JSON.parse(res.text().replace(/^\)\]\}'\s*/, '')) : null))
          .catch(() => null),
      ]);
      return {
        tier,
        computeUnits: balance?.currentBalance,
        unitsPerHour: balance?.consumptionRateHourly,
        runtimeCount: balance?.assignmentsCount,
        eligibleGpus: balance?.eligibleGpus,
      };
    },
    cookieDomains: ['.google.com', 'colab.research.google.com'],
    requiredCookies: [['__Secure-1PSID'], ['SAPISID']],
    guides,
    async extractSession(_ctx, { cookies, label }) {
      return {
        label: label || 'Google Colab 账号',
        session: { cookies },
      };
    },
  });

  return {
    ...base,
    async models(ctx) {
      const allAccounts = await this.accounts(ctx, 'accounts');
      const enabledAccounts = allAccounts.filter((a) => a.enabled !== false);
      const webAccounts = enabledAccounts.filter((a) => a.profileId);
      const accountId =
        webAccounts.length === 1
          ? webAccounts[0].id
          : enabledAccounts.length === 1
            ? enabledAccounts[0].id
            : undefined;
      const cliBin = resolveColabCli(ctx);
      const boundAcc = enabledAccounts.find((a) => Boolean(resolveAccountConfigPath(ctx, a.id)));
      const defaultConfigPath = resolveAccountConfigPath(ctx);
      const cliAccountId = boundAcc?.id;
      const hasEnabledOrBound = Boolean(enabledAccounts.length > 0 || cliAccountId || defaultConfigPath);
      return COLAB_MODELS.map((model) => {
        const canRunCli = Boolean(cliBin && !model.notebookUrl && hasEnabledOrBound);
        const activeAccountId = cliAccountId || enabledAccounts[0]?.id;
        return {
          ...model,
          offline: !canRunCli,
          ...(canRunCli && activeAccountId ? { accountId: activeAccountId, accountIds: [activeAccountId] } : {}),
          computePlan: {
            ...planCompute(model.id, { accountId: activeAccountId || accountId, cliAccountId }),
            cliBinaryFound: Boolean(cliBin),
            cliConfigBound: Boolean(cliAccountId || defaultConfigPath),
          },
        };
      });
    },
    async execute(ctx, req = {}) {
      const modelId = req.model || req.body?.model;
      const model = COLAB_MODELS.find((m) => m.id === modelId);
      if (!model || model.notebookUrl) return offlineResponse(modelId);
      const result = await executeColabRecipe(ctx, {
        accountId: req.accountId,
        model,
        body: req.body || {},
      });
      return result || offlineResponse(modelId);
    },
  };
};
