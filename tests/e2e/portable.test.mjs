import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createRequire } from 'node:module';
const desktopDir = resolve(import.meta.dirname, '../../desktop');
const { _electron } = createRequire(resolve(desktopDir, 'package.json'))('playwright-core');
import { setTimeout as wait } from 'node:timers/promises';

// 仅在一次性解压目录执行，禁止改动现有用户配置。
const root = resolve(process.argv[2]);
assert(!existsSync(join(root, 'data')), '请选择无运行数据的全新解压目录');
const files = readdirSync(root, { recursive: true });
assert.ok(
  !files.some((f) => /\.(py|pyc|go)$|(^|[\\/])(python[^\\/]*|go|.*2api)\.exe$/i.test(f)),
  '不能携带旧运行时',
);
assert.ok(files.includes(join('desktop', 'mcp.mjs')));
assert.ok(files.includes(join('assets', 'logo.png')));
const packagedVersion = JSON.parse(readFileSync(join(root, 'resources/app/package.json'), 'utf8')).version;
assert.ok(readFileSync(join(root, 'README.md'), 'utf8').includes('PrismGate-Desktop-v' + packagedVersion + '-windows-amd64.zip'),
  '压缩包内 README 下载版本与应用不符');
assert.deepEqual(readdirSync(join(root, 'plugins')).filter(name => !name.startsWith('core-')), [], '不能预装产品插件');
assert.ok(!files.includes(join('desktop', 'fixture.mjs')), '不能携带桌面测试夹具');
const env = { ...process.env, PRISMGATE_API_PORT: '0' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'PRISMGATE_NEXT_HOME', 'NODE_ENV', 'NODE_PATH']) delete env[key];
const app = await _electron.launch({
  executablePath: join(root, 'PrismGate.exe'),
  args: [],
  cwd: root,
  env,
  timeout: 30000,
});
let pid;
try {
  const page = await app.firstWindow({ timeout: 25000 });
  await page.getByText('网关在线', { exact: true }).first().waitFor({ timeout: 15000 });
  assert(await app.evaluate(({ app }) => app.isPackaged));
  const runtime = JSON.parse(readFileSync(join(root, 'data/desktop/service/runtime.json'), 'utf8'));
  pid = runtime.pid;
  const rpc = async (action, args = {}) => {
    const response = await fetch('http://127.0.0.1:' + runtime.port + '/rpc', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const result = await response.json();
    assert(!result.error, action + ' 未成功');
    return result.data;
  };
  const catalog = await rpc('catalog');
  assert.equal(catalog.hostVersion, packagedVersion);
  assert.notEqual(packagedVersion, '0.1.0');
  const ping = await rpc('ping');
  assert.equal(ping.protocol, 'prismgate-service-ipc-v4');
  assert.equal(ping.version, packagedVersion);
  assert.equal(catalog.products.length, 0);
  assert.equal(catalog.corePlugins.length, 9);
  assert.ok(Array.isArray(await rpc('status')));
  assert.deepEqual(await rpc('tasks'), []);
  assert(catalog.apiPort);
  const url = 'http://127.0.0.1:' + catalog.apiPort + '/v1/models';
  const key = await rpc('issueKey', { name: 'portable-test' });
  const headers = { Authorization: 'Bearer ' + key };
  assert.equal((await fetch(url)).status, 401);
  const models = await fetch(url, { headers });
  assert.equal(models.status, 200);
  assert(Array.isArray((await models.json()).data));
  await rpc('revoke', { id: (await rpc('keys'))[0].id });
  assert.equal((await fetch(url, { headers })).status, 401);
  console.log('便携版窗口、独立执行器、九项内置插件、零预装校验、模型列表和密钥撤销通过');
} finally {
  await app
    .evaluate(({ app }) => {
      setTimeout(() => app.quit(), 30);
    })
    .catch(() => {});
  await wait(500);
  if (pid) {
    try {
      process.kill(pid);
    } catch {}
  }
}
