import { useProviders } from '../protocol-fixtures.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

useProviders({ flow: {}, grok: {}, muse: {} });

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');

test('多产品多账号登录态严格隔离、零明文凭据泄露与独立移除', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'Prism 隔离 '));
  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
  });

  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
    },
  });

  let runtime;
  for (let i = 0; i < 150; i++) {
    try {
      runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
    } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid);

  async function rpc(action, args = {}) {
    const response = await fetch(`http://127.0.0.1:${runtime.port}/rpc`, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    assert.ok(!payload.error, `${action} failed: ${payload.error}`);
    return payload.data;
  }

  const p1 = '10000000-0000-4000-8000-000000000001';
  const p2 = '20000000-0000-4000-8000-000000000002';
  const p3 = '30000000-0000-4000-8000-000000000003';

  // 1. 同一产品（Flow）同步两个完全独立的网页账号，验证互不覆盖且不泄露 Cookie
  await rpc('syncWebAccount', {
    product: 'flow',
    profileId: p1,
    label: 'Flow 账号 A',
    cookies: [{ name: '__Secure-1PSID', value: 'secret-flow-a' }],
  });
  await rpc('syncWebAccount', {
    product: 'flow',
    profileId: p2,
    label: 'Flow 账号 B',
    cookies: [{ name: '__Secure-1PSID', value: 'secret-flow-b' }],
  });
  // 2. 另一产品（Grok）同步独立账号，验证跨产品存储完全隔离
  await rpc('syncWebAccount', {
    product: 'grok',
    profileId: p3,
    label: 'Grok 账号 C',
    cookies: [{ name: 'sso', value: 'secret-grok-c' }],
  });

  const flowAccs = await rpc('accounts', { product: 'flow' });
  const grokAccs = await rpc('accounts', { product: 'grok' });
  const museAccs = await rpc('accounts', { product: 'muse' });

  assert.equal(flowAccs.length, 2);
  assert.equal(grokAccs.length, 1);
  assert.equal(museAccs.length, 0);
  assert.equal(JSON.stringify(flowAccs).includes('secret-flow'), false, 'Flow 账号列表泄露了明文凭据');
  assert.equal(JSON.stringify(grokAccs).includes('secret-grok'), false, 'Grok 账号列表泄露了明文凭据');

  // 3. 停用 Flow 账号 A 不影响账号 B 或 Grok 账号 C
  await rpc('toggleAccount', { product: 'flow', id: flowAccs[0].id, enabled: false });
  const afterToggle = await rpc('accounts', { product: 'flow' });
  assert.equal(afterToggle.find((a) => a.profileId === p1)?.enabled, false);
  assert.equal(afterToggle.find((a) => a.profileId === p2)?.enabled, true);
  assert.equal((await rpc('accounts', { product: 'grok' }))[0].enabled, true);

  // 4. 移除 Flow 账号 A 不影响 Flow 账号 B，也不影响 Grok 账号 C
  await rpc('removeAccount', { product: 'flow', profileId: p1 });
  const remainingFlow = await rpc('accounts', { product: 'flow' });
  assert.equal(remainingFlow.length, 1);
  assert.equal(remainingFlow[0].profileId, p2);
  assert.equal((await rpc('accounts', { product: 'grok' })).length, 1);
});
