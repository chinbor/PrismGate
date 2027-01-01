import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { webProvider } from '../../packages/plugin-sdk/web-provider.mjs';
import { inspect } from '../../packages/plugin-sdk/check.mjs';
import {
  createMockPluginContext,
  createMockStore,
  createMockWebFetch,
} from '../../packages/plugin-sdk/testing.mjs';

const root = resolve(import.meta.dirname, '../..');
const desktopDir = resolve(root, 'desktop');
const desktopPkgUrl = pathToFileURL(resolve(desktopDir, 'package.json')).href;
const desktopRequire = createRequire(resolve(desktopDir, 'package.json'));
const { build } = desktopRequire('esbuild');

async function loadTsModule(relPath) {
  const out = await build({
    entryPoints: [resolve(root, relPath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    nodePaths: [resolve(desktopDir, 'node_modules')],
    banner: {
      js: `import { createRequire as __pgCreateRequire } from 'node:module'; const require = __pgCreateRequire(${JSON.stringify(desktopPkgUrl)}); const __dirname = ${JSON.stringify(resolve(desktopDir, 'dist'))};`,
    },
  });
  const url = 'data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64');
  return import(url);
}

const pluginHostMod = await loadTsModule('packages/gateway/src/plugin-host.ts');
const devPluginsMod = await loadTsModule('packages/gateway/src/dev-plugins.ts');
const { redactLogText } = pluginHostMod;
const { createDevPluginWatcher } = devPluginsMod;

function writeDevCodePlugin(dir, opts) {
  const {
    id,
    name = `Plugin ${id}`,
    version = '1.0.0',
    packageName = `prismgate-plugin-${id}`,
    models = [`${id}-model-v1`],
    extraExecuteCode = '',
  } = opts;
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: packageName,
        version,
        type: 'module',
        description: `Dev plugin ${id}`,
        files: ['README.md', 'prism-plugin.json', 'index.mjs'],
        prismGate: { manifest: './prism-plugin.json' },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, 'prism-plugin.json'),
    JSON.stringify(
      {
        id,
        name,
        adapter: id,
        version,
        protocolVersion: 1,
        accountDriver: 'web',
        capabilities: ['text'],
        entry: 'index.mjs',
        summary: `Dev summary for ${id}`,
      },
      null,
      2,
    ),
  );
  writeFileSync(join(dir, 'README.md'), `# ${name} v${version}\n`);
  writeFileSync(
    join(dir, 'index.mjs'),
    `export default ({ webProvider }) => webProvider({
      id: ${JSON.stringify(id)},
      webUrl: 'https://example.invalid',
      execute: (ctx, req) => {
        ${extraExecuteCode}
        return { status: 200, body: { text: ${JSON.stringify(`${id}-${version}`)} } };
      },
      discoverModels: () => ${JSON.stringify(models.map((m) => ({ id: m, category: 'text' })))},
    });\n`,
  );
}

test('redactLogText 脱敏凭据/邮箱/Cookie 与 500 字符截断', () => {
  const raw =
    'Auth failed: Authorization: Bearer sk-secret-123456, Cookie: sid=abc; token=xyz, user=alice.bob@example.com, backup=sk-prod_99999';
  const masked = redactLogText(raw);
  assert.equal(masked.includes('sk-secret-123456'), false);
  assert.equal(masked.includes('sk-prod_99999'), false);
  assert.equal(masked.includes('alice.bob@example.com'), false);
  assert.equal(masked.includes('sid=abc'), false);
  assert.match(masked, /Authorization:\s*\*\*\*/i);

  const bearerOnly = redactLogText('Header Bearer sk-secret-123 failed for user@example.com');
  assert.equal(bearerOnly.includes('sk-secret-123'), false);
  assert.equal(bearerOnly.includes('user@example.com'), false);
  assert.ok(bearerOnly.includes('Bearer ***'));
  assert.ok(bearerOnly.includes('***@***'));

  const extra = redactLogText('oauth_token=fake-oauth access_key=fake-access Cookie=sid=fake-1; session=fake-2');
  assert.equal(extra.includes('fake-oauth'), false);
  assert.equal(extra.includes('fake-access'), false);
  assert.equal(extra.includes('fake-1'), false);
  assert.equal(extra.includes('fake-2'), false);

  const nested = redactLogText(JSON.stringify({
    body: JSON.stringify({
      oauth_token: 'FAKE_OAUTH',
      access_key: 'FAKE_ACCESS',
      Cookie: 'sid=FAKE_FIRST; second=FAKE_SECOND',
    }),
  }));
  assert.equal(nested.includes('FAKE_OAUTH'), false);
  assert.equal(nested.includes('FAKE_ACCESS'), false);
  assert.equal(nested.includes('FAKE_FIRST'), false);
  assert.equal(nested.includes('FAKE_SECOND'), false);

  const mixed = redactLogText('password="demo\' FAKE_PASSWORD" Upstream: {"Cookie":"sid=a\'b; second=FAKE_SECOND"}');
  assert.equal(mixed.includes('FAKE_PASSWORD'), false);
  assert.equal(mixed.includes('FAKE_SECOND'), false);
  const escaped = redactLogText('password="demo\\" FAKE_PASSWORD"');
  assert.equal(escaped.includes('FAKE_PASSWORD'), false);
  const prefixed = redactLogText('Upstream: ' + JSON.stringify(JSON.stringify('password="demo\\" FAKE_PASSWORD"')));
  assert.equal(prefixed.includes('FAKE_PASSWORD'), false);

  const longText = 'A'.repeat(650);
  const truncated = redactLogText(longText);
  assert.equal(truncated.length, 500);
  assert.ok(truncated.endsWith('...'));
});

test('createDevPluginWatcher 防抖与忽略规则（忽略 .git / node_modules / 非源码）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-watch-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, 'node_modules'), { recursive: true });

  const events = [];
  const mounts = new Map([
    [
      'demo-watch',
      { id: 'demo-watch', dir, item: {}, isOfficialMatch: false, loadedAt: Date.now() },
    ],
  ]);
  const watcher = createDevPluginWatcher(
    mounts,
    (id, filename) => {
      events.push({ id, filename });
    },
    { debounceMs: 60 },
  );
  t.after(() => watcher.close());

  assert.deepEqual(watcher.watchedIds(), ['demo-watch']);

  // 被忽略的目录与扩展名不应触发
  writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(dir, 'node_modules', 'ignored.js'), 'export {};\n');
  writeFileSync(join(dir, 'notes.txt'), 'ignored text\n');
  await wait(160);
  assert.equal(events.length, 0);

  // 短时间连续修改多次源码，防抖后仅触发一次
  writeFileSync(join(dir, 'index.mjs'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'index.mjs'), 'export const a = 2;\n');
  for (let i = 0; i < 30 && events.length === 0; i++) {
    await wait(50);
  }
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 'demo-watch');
  assert.equal(events[0].filename, 'index.mjs');
});

test('service RPC 端到端：fs.watch 自动热重载 + pluginLogs 诊断日志与脱敏 + clearPluginLogs', { timeout: 30000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'prism-dx-e2e-home-'));
  const devRoot = mkdtempSync(join(tmpdir(), 'prism-dx-e2e-repos-'));
  const pluginDir = join(devRoot, 'auto-reload-plugin');

  writeDevCodePlugin(pluginDir, {
    id: 'dx-watch',
    name: 'DX Watch',
    version: '1.0.0',
    models: ['dx-model-v1'],
    extraExecuteCode: `
      if (req?.body?.triggerSecretError) {
        process.stderr.write('stderr leak: Bearer sk-secret-123 for user@example.com\\n');
        throw new Error('Upstream rejected Bearer sk-secret-123 for user@example.com');
      }
    `,
  });

  let proc;
  t.after(async () => {
    if (proc && proc.exitCode === null && !proc.signalCode) {
      const exit = once(proc, 'exit');
      proc.kill();
      await exit;
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
    // Windows 下网关退出后，插件子进程可能仍短暂占用作为工作目录的挂载点。
    await rm(devRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  proc = spawn(process.execPath, [join(desktopDir, 'dist/service.cjs')], {
    cwd: desktopDir,
    windowsHide: true,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_DEV_PLUGINS: pluginDir,
    },
  });

  let runtime;
  for (let i = 0; i < 200; i++) {
    try {
      runtime = JSON.parse(readFileSync(join(home, 'runtime.json'), 'utf8'));
    } catch {}
    if (runtime?.pid === proc.pid) break;
    await wait(50);
  }
  assert.equal(runtime?.pid, proc.pid);

  async function rpc(action, args = {}) {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + runtime.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const payload = await response.json();
    if (payload.error) throw Error(payload.error);
    return payload.data;
  }

  // 1. 验证 devPluginsStatus.watching === true
  const statusList = await rpc('devPluginsStatus');
  assert.equal(statusList.length, 1);
  assert.equal(statusList[0].id, 'dx-watch');
  assert.equal(statusList[0].watching, true);

  // 2. 同步账号并验证初始模型
  await rpc('syncWebAccount', { product: 'dx-watch', profileId: 'prof-dx-1', label: 'DX Tester' });
  const modelsBefore = await rpc('models', { product: 'dx-watch' });
  assert.deepEqual(
    modelsBefore.map((m) => m.id),
    ['dx-model-v1'],
  );

  // 3. 触发含敏感信息的 RPC 错误与 stderr，验证 pluginLogs 记录耗时、错误且敏感信息脱敏
  await assert.rejects(
    rpc('execute', {
      product: 'dx-watch',
      model: 'dx-model-v1',
      body: { triggerSecretError: true },
    }),
  );
  await wait(120);

  const logsAfterErr = await rpc('pluginLogs', { id: 'dx-watch' });
  assert.equal(logsAfterErr.id, 'dx-watch');
  assert.equal(logsAfterErr.watching, true);
  assert.ok(Array.isArray(logsAfterErr.logs) && logsAfterErr.logs.length > 0);

  const rpcLogs = logsAfterErr.logs.filter((l) => l.source === 'rpc');
  assert.ok(rpcLogs.some((l) => l.method === 'models' && typeof l.durationMs === 'number'));
  const failedRpc = rpcLogs.find((l) => l.method === 'execute' && l.level === 'error');
  assert.ok(failedRpc, '应记录 execute 失败日志');
  assert.equal(typeof failedRpc.durationMs, 'number');

  for (const entry of logsAfterErr.logs) {
    assert.equal(entry.message.includes('sk-secret-123'), false, '日志不得包含明文密钥');
    assert.equal(entry.message.includes('user@example.com'), false, '日志不得包含明文邮箱');
  }

  // 验证 clearPluginLogs 生效
  const cleared = await rpc('clearPluginLogs', { id: 'dx-watch' });
  assert.equal(cleared, true);
  const logsAfterClear = await rpc('pluginLogs', { id: 'dx-watch' });
  assert.deepEqual(logsAfterClear.logs, []);

  // 4. 直接修改 prism-plugin.json（升级版本至 1.2.0）与 index.mjs（新增模型），不手动调 reloadDevPlugin
  writeDevCodePlugin(pluginDir, {
    id: 'dx-watch',
    name: 'DX Watch Auto',
    version: '1.2.0',
    models: ['dx-model-v1', 'dx-model-v2-auto'],
  });

  let updatedCatVersion = '';
  for (let i = 0; i < 60; i++) {
    await wait(150);
    const cat = await rpc('catalog');
    const rec = cat.installed.find((x) => x.current.id === 'dx-watch');
    if (rec?.current?.version === '1.2.0') {
      updatedCatVersion = rec.current.version;
      break;
    }
  }
  assert.equal(updatedCatVersion, '1.2.0', '应通过 fs.watch 自动热重载更新 catalog 版本号');

  const modelsAfter = await rpc('models', { product: 'dx-watch' });
  assert.deepEqual(
    modelsAfter.map((m) => m.id),
    ['dx-model-v1', 'dx-model-v2-auto'],
  );

  const logsAfterWatch = await rpc('pluginLogs', { id: 'dx-watch' });
  const watchLog = logsAfterWatch.logs.find((l) => l.source === 'dev-watch' && l.level === 'info');
  assert.ok(watchLog, '自动热重载后应写入 dev-watch 诊断日志');
  assert.ok(watchLog.message.includes('v1.2.0'));
});

test('@prismgate/plugin-sdk/testing 离线夹具：完整测试 webProvider 的 models、benefits 与 execute', async () => {
  const store = createMockStore({ 'custom/flag': true });
  assert.equal(store.read('custom/flag'), true);

  const webFetch = createMockWebFetch({
    'https://mock.example.com/api/models': {
      status: 200,
      json: {
        data: [
          { id: 'mock-text-1', category: 'text', title: 'Mock Text 1' },
          { id: 'mock-vision-1', category: 'image', title: 'Mock Vision 1' },
        ],
      },
    },
    'https://mock.example.com/api/benefits': {
      status: 200,
      json: { tier: 'Pro', credits: 420 },
    },
    '/^https:\\/\\/mock\\.example\\.com\\/api\\/chat/': (_url, init) => {
      const payload = JSON.parse(String(init.body || '{}'));
      return {
        status: 200,
        headers: { 'x-mock': '1' },
        json: {
          choices: [{ message: { role: 'assistant', content: `Reply to ${payload.prompt}` } }],
        },
      };
    },
  });

  const ctx = createMockPluginContext({
    id: 'offline-demo',
    store,
    webFetch,
    accounts: [
      {
        id: 'acc-offline-1',
        profileId: 'prof-offline-1',
        label: 'Offline User',
        session: { cookies: [{ name: 'sid', value: 'mock-cookie' }] },
      },
    ],
  });

  const plugin = webProvider({
    id: 'offline-demo',
    webUrl: 'https://mock.example.com/',
    async readAccountInfo(context, { profileId }) {
      const res = await context.webFetch(profileId, 'https://mock.example.com/api/benefits');
      const data = res.json();
      return { tier: data.tier, credits: data.credits, quotaState: 'ok' };
    },
    async discoverModels(context, account) {
      const res = await context.webFetch(account.profileId, 'https://mock.example.com/api/models');
      return res.json().data;
    },
    async execute(context, req) {
      const prompt = req.body?.messages?.at(-1)?.content || '';
      const res = await context.webFetch(
        req.account.profileId,
        'https://mock.example.com/api/chat?v=1',
        { method: 'POST', body: JSON.stringify({ model: req.model, prompt }) },
      );
      return { status: res.status, body: res.json() };
    },
  });

  const models = await plugin.models(ctx);
  assert.deepEqual(
    models.map((m) => m.id),
    ['mock-text-1', 'mock-vision-1'],
  );

  const accounts = await plugin.accounts(ctx, 'accounts', { includeBenefits: true });
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].accountInfo?.tier, 'Pro');
  assert.equal(accounts[0].accountInfo?.credits, 420);

  const execRes = await plugin.execute(ctx, {
    model: 'mock-text-1',
    accountId: 'acc-offline-1',
    body: { messages: [{ role: 'user', content: 'ping' }] },
  });
  assert.equal(execRes.status, 200);
  assert.equal(execRes.body.choices[0].message.content, 'Reply to ping');

  assert.equal(webFetch.calls.length, 3);
  assert.equal(webFetch.calls[0].url, 'https://mock.example.com/api/models');
  assert.equal(webFetch.calls[1].url, 'https://mock.example.com/api/benefits');
  assert.equal(webFetch.calls[2].url, 'https://mock.example.com/api/chat?v=1');
  assert.ok(store.snapshot()['ext-accounts/offline-demo']);
});

test('cli.mjs new 多形态模板（theme / panel / web）均通过 inspect 校验且生成完整脚手架', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'prism-cli-templates-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const cliPath = resolve(root, 'packages/plugin-sdk/cli.mjs');

  const runCli = (...args) =>
    execFileSync(process.execPath, [cliPath, ...args], {
      cwd: dir,
      encoding: 'utf8',
      windowsHide: true,
      stdio: 'pipe',
    });

  // 1. theme 模板
  runCli('new', 'neon-theme', '--template', 'theme', '--name', 'Neon Theme');
  const themeDir = join(dir, 'neon-theme');
  assert.equal(existsSync(join(themeDir, 'CHANGELOG.md')), true);
  assert.equal(existsSync(join(themeDir, 'README.md')), true);
  assert.equal(existsSync(join(themeDir, 'icon.svg')), true);
  const inspectedTheme = inspect(themeDir, { marketStrict: true });
  assert.equal(inspectedTheme.pluginKind, 'theme');
  assert.equal(inspectedTheme.theme.id, 'neon-theme');

  // 2. panel 模板
  runCli('new', 'ops-panel', '--template', 'panel', '--name', 'Ops Panel');
  const panelDir = join(dir, 'ops-panel');
  assert.equal(existsSync(join(panelDir, 'CHANGELOG.md')), true);
  assert.equal(existsSync(join(panelDir, 'README.md')), true);
  assert.equal(existsSync(join(panelDir, 'icon.svg')), true);
  const inspectedPanel = inspect(panelDir, { marketStrict: true });
  assert.equal(inspectedPanel.pluginKind, 'panel');
  assert.equal(inspectedPanel.panel.label, 'Ops Panel');

  // 3. web 模板（含 index.test.mjs 与 .github/workflows/plugin-ci.yml）
  runCli('new', 'demo-web', '--template', 'web', '--name', 'Demo Web');
  const webDir = join(dir, 'demo-web');
  assert.equal(existsSync(join(webDir, 'index.test.mjs')), true);
  assert.equal(existsSync(join(webDir, '.github', 'workflows', 'plugin-ci.yml')), true);
  const testContent = readFileSync(join(webDir, 'index.test.mjs'), 'utf8');
  assert.ok(testContent.includes('webProvider'));
  assert.equal(existsSync(join(webDir, 'validation.mjs')), true);
  assert.equal(existsSync(join(webDir, 'plugin.test.mjs')), true);
  assert.ok(!testContent.includes('@prismgate/plugin-sdk'));
  const ciContent = readFileSync(join(webDir, '.github', 'workflows', 'plugin-ci.yml'), 'utf8');
  assert.ok(ciContent.includes('plugin-ci') || ciContent.includes('PrismGate Plugin CI'));
  const inspectedWeb = inspect(webDir, { marketStrict: true });
  assert.equal(inspectedWeb.codePlugin, true);
  assert.equal(inspectedWeb.security.level, 'pass');
});

test('SDK failoverError 与 assertFailoverContract 校验标准故障转移契约', async () => {
  const { failoverError } = await import('../../packages/plugin-sdk/index.mjs');
  const { assertFailoverContract } = await import('../../packages/plugin-sdk/testing.mjs');

  const modelErr = failoverError({ scope: 'model', retryAfterMs: 180_000, error: '当前账号限流，将切换账号' });
  assertFailoverContract(modelErr, { status: 429, scope: 'model' });
  assert.equal(modelErr.body.code, 'RATE_LIMITED');

  const authErr = failoverError({ status: 403, scope: 'account', retryAfterMs: 300_000, error: '当前账号无权访问' });
  assertFailoverContract(authErr, { status: 403, scope: 'account' });
  assert.equal(authErr.body.code, 'ACCOUNT_MODEL_UNAUTHORIZED');

  const cooldownErr = failoverError({
    status: 429,
    cooldownScope: 'account',
    retryAfterMs: 120_000,
    code: 'AUTODL_LOW_BALANCE',
    error: '余额不足，将切换至其他可用账号',
  });
  assertFailoverContract(cooldownErr, { status: 429, cooldownScope: 'account' });
  assert.throws(
    () => failoverError({ scope: 'model', cooldownScope: 'account' }),
    /参数冲突/,
  );
  assert.throws(() => assertFailoverContract({ status: 429, body: { error: 'no retryable' } }), /retryable: true/);
});
