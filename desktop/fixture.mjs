import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function respond(manifest, action, plugin, ctx) {
  const { id, service } = manifest;
  const scenario = JSON.parse(process.env.PRISMGATE_TEST_PROVIDERS || '{}')[id];
  if (!scenario) return;
  const accounts = scenario.empty ? [] : [{ id: 'fixture', label: 'test', enabled: true, status: 'ok' }];
  if (action === 'accounts') return accounts;
  if (action === 'status')
    return {
      webUrl: plugin.webAuthConfig?.().webUrl || 'https://example.invalid/',
      id: service,
      running:
        scenario.running || (scenario.offlineSwitch && !existsSync(join(process.env.PRISMGATE_NEXT_HOME, 'offline'))),
      account: {
        total: accounts.length,
        ready: accounts.length,
        state: accounts.length ? 'ok' : 'missing',
        summary: accounts.length ? '1/1 可用' : '未登录',
      },
      guides: plugin.guides(),
    };
  if (action === 'testModel') return { ok: true, text: '测试响应', images: [], videos: [], audios: [] };
  if (action === 'models' && !manifest.prerequisites?.length) {
    if (ctx?.store && !ctx.store.read('ext-accounts/' + id)?.length) {
      ctx.store.save('ext-accounts/' + id, [{ id: 'fixture', label: 'test', enabled: true, status: 'ok' }]);
    }
    return [
      {
        id: scenario.model,
        category: 'video',
        accountId: 'fixture',
        accountIds: ['fixture'],
        accountOptions: [{ accountId: 'fixture', allowed: true }],
      },
    ];
  }
}
