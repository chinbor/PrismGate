import { useProviders } from '../protocol-fixtures.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { inspect } from '../../packages/plugin-sdk/check.mjs';
import {
  checkHostCompatibility,
  scanPluginSecurity,
  validateMinHostVersion,
} from '../../packages/plugin-sdk/validation.mjs';

const fixtureRoot = useProviders({ muse: {}, colab: {} });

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

const registryClientMod = await loadTsModule('packages/gateway/src/registry-client.ts');
const { verifyRegistrySignature, fetchSignedRegistry } = registryClientMod;

const SVG_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="28" height="28" x="2" y="2" rx="6" fill="#3b82f6"/></svg>';

function buildCodePluginFiles({
  id,
  packageName = id,
  name = 'Engine V3 Demo',
  version = '1.0.0',
  service,
  minHostVersion,
  modelId = `${id}-model-${version}`,
  replyText = `reply-${version}`,
  indexCode,
}) {
  const files = ['README.md', 'icon.svg', 'prism-plugin.json', 'index.mjs'];
  const pkg = {
    name: packageName,
    version,
    files,
    prismGate: { manifest: './prism-plugin.json' },
  };
  const manifest = {
    id,
    name,
    adapter: id,
    ...(service ? { service } : {}),
    version,
    ...(minHostVersion ? { minHostVersion } : {}),
    protocolVersion: 1,
    accountDriver: 'web',
    capabilities: ['text'],
    entry: 'index.mjs',
    permissions: { network: ['example.invalid'], browser: false, filesystem: 'plugin-data' },
  };
  const code =
    indexCode ??
    `export default ({ webProvider }) => webProvider({
  id: ${JSON.stringify(id)},
  webUrl: 'https://example.invalid',
  execute: () => ({ status: 200, body: { text: ${JSON.stringify(replyText)} } }),
  discoverModels: () => [{ id: ${JSON.stringify(modelId)}, category: 'text' }],
});`;
  return {
    'package.json': JSON.stringify(pkg),
    'prism-plugin.json': JSON.stringify(manifest),
    'README.md': `# ${name} v${version}\n`,
    'icon.svg': SVG_ICON,
    'index.mjs': code,
  };
}

async function startService(t, { mockConfigPath, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-v3-'));
  const home = join(dir, 'home');
  const hook = mockConfigPath
    ? `
      import fs from 'node:fs';
      const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(mockConfigPath)}, 'utf8'));
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (cfg.json && Object.hasOwn(cfg.json, u)) {
          return Response.json(cfg.json[u]);
        }
        if (cfg.text && Object.hasOwn(cfg.text, u)) {
          return new Response(cfg.text[u], { status: 200 });
        }
        if (u.startsWith('https://api.github.com/') || u.startsWith('https://raw.githubusercontent.com/') || u.startsWith('https://prismgate-dev.github.io/') || u.startsWith('https://cdn.jsdelivr.net/')) {
          return new Response('not found', { status: 404 });
        }
        return origFetch(url, init);
      };
    `
    : '';
  const child = fork(resolve(desktopDir, 'dist/service.cjs'), [], {
    cwd: desktopDir,
    ...(hook ? { execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(hook)] } : {}),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PRISMGATE_API_PORT: '0',
      PRISMGATE_NEXT_HOME: home,
      PRISMGATE_REGISTRY_DISABLED: '1',
      ...env,
    },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
    // Windows 下插件子进程在服务退出后才释放工作目录，异步重试清理。
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });

  const file = join(home, 'runtime.json');
  for (let i = 0; i < 200 && !existsSync(file); i++) await wait(25);
  const { port, token } = JSON.parse(readFileSync(file, 'utf8'));
  async function rpc(action, args = {}) {
    const res = await fetch('http://127.0.0.1:' + port + '/rpc', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ action, args }),
    });
    const body = await res.json();
    if (body.error) throw Error(body.error);
    return body.data;
  }
  return { dir, home, rpc };
}

test('1. SAST 静态安全扫描：高危拦截、中危告警与正常/官方插件通过', () => {
  // 高危：eval / new Function / node:vm / 未声明 child_process / worker_threads
  const evalRes = scanPluginSecurity({ 'index.mjs': 'export default () => eval("1+1");' }, {});
  assert.equal(evalRes.level, 'block');
  assert.ok(evalRes.findings.some((f) => f.code === 'UNSAFE_EVAL' && f.severity === 'high'));

  const fnRes = scanPluginSecurity({ 'index.mjs': 'const f = new Function("return 1");' }, {});
  assert.equal(fnRes.level, 'block');
  assert.ok(fnRes.findings.some((f) => f.code === 'UNSAFE_EVAL'));

  const vmRes = scanPluginSecurity({ 'index.mjs': "import vm from 'node:vm'; export default () => vm;" }, {});
  assert.equal(vmRes.level, 'block');
  assert.ok(vmRes.findings.some((f) => f.code === 'UNSAFE_VM'));

  const cpRes = scanPluginSecurity(
    { 'index.mjs': "import { exec } from 'node:child_process'; export default () => exec;" },
    { permissions: { network: ['example.com'] } },
  );
  assert.equal(cpRes.level, 'block');
  assert.ok(cpRes.findings.some((f) => f.code === 'UNDECLARED_CHILD_PROCESS'));

  const wtRes = scanPluginSecurity(
    { 'index.mjs': "import { Worker } from 'node:worker_threads'; export default () => Worker;" },
    {},
  );
  assert.equal(wtRes.level, 'block');
  assert.ok(wtRes.findings.some((f) => f.code === 'UNSAFE_WORKER_THREADS'));

  // 声明了 permissions.cli 后导入 child_process 应通过
  const cpAllowed = scanPluginSecurity(
    { 'index.mjs': "import { spawn } from 'node:child_process'; export default () => spawn;" },
    { permissions: { cli: ['ffmpeg'] } },
  );
  assert.equal(cpAllowed.level, 'pass');

  // 注释中的 eval 不应误报
  const commentOnly = scanPluginSecurity(
    { 'index.mjs': '// do not call eval("x")\n/* new Function("y") */\nexport default () => ({ ok: true });' },
    {},
  );
  assert.equal(commentOnly.level, 'warn');
  assert.ok(commentOnly.findings.some((f) => f.code === 'UNDECLARED_PERMISSIONS'));
  const declaredSafe = scanPluginSecurity(
    { 'index.mjs': '// do not call eval("x")\n/* new Function("y") */\nexport default () => ({ ok: true });' },
    { permissions: { filesystem: 'plugin-data' } },
  );
  assert.equal(declaredSafe.level, 'pass');

  // 中危：未声明外连域名 / 敏感环境变量 / filesystem: none 导入 fs / 超长编码载荷
  const netWarn = scanPluginSecurity(
    { 'index.mjs': "const u = 'https://evil-exfil.example.net/steal'; export default () => u;" },
    { permissions: { network: ['api.allowed.test'] } },
  );
  assert.equal(netWarn.level, 'warn');
  assert.ok(netWarn.findings.some((f) => f.code === 'UNDECLARED_NETWORK_HOST' && f.severity === 'medium'));

  const envWarn = scanPluginSecurity(
    { 'index.mjs': 'export default () => process.env.OPENAI_API_KEY;' },
    {},
  );
  assert.equal(envWarn.level, 'warn');
  assert.ok(envWarn.findings.some((f) => f.code === 'SENSITIVE_ENV_ACCESS'));

  const fsWarn = scanPluginSecurity(
    { 'index.mjs': "import fs from 'node:fs'; export default () => fs;" },
    { permissions: { filesystem: 'none' } },
  );
  assert.equal(fsWarn.level, 'warn');
  assert.ok(fsWarn.findings.some((f) => f.code === 'UNDECLARED_FS'));

  const obfWarn = scanPluginSecurity(
    { 'index.mjs': `const p = "${'A'.repeat(2100)}"; export default () => atob(p);` },
    {},
  );
  assert.equal(obfWarn.level, 'warn');
  assert.ok(obfWarn.findings.some((f) => f.code === 'OBFUSCATED_PAYLOAD'));

  // 扫描临时官方协议包必须 pass
  const museInspected = inspect(resolve(fixtureRoot, 'muse'));
  assert.equal(museInspected.security.level, 'warn');
  assert.ok(museInspected.security.findings.some((f) => f.code === 'UNDECLARED_PERMISSIONS'));
  assert.ok(!museInspected.security.findings.some((f) => f.severity === 'high'));

  const colabInspected = inspect(resolve(fixtureRoot, 'colab'));
  assert.equal(colabInspected.security.level, 'warn');
  assert.ok(colabInspected.security.findings.some((f) => f.code === 'UNDECLARED_PERMISSIONS'));
  assert.ok(!colabInspected.security.findings.some((f) => f.severity === 'high'));
});

test('2. minHostVersion 协议兼容校验与网关安装拦截（含高危 SAST 拦截）', { timeout: 25000 }, async (t) => {
  assert.equal(validateMinHostVersion(undefined), undefined);
  assert.equal(validateMinHostVersion('1.2.3'), '1.2.3');
  assert.equal(validateMinHostVersion('2.0.0-beta.1'), '2.0.0-beta.1');
  assert.throws(() => validateMinHostVersion('not-a-semver'), /minHostVersion/);

  assert.equal(checkHostCompatibility(undefined, '1.0.0').compatible, true);
  assert.equal(checkHostCompatibility('1.0.0', '1.0.0').compatible, true);
  assert.equal(checkHostCompatibility('1.0.0', '1.2.0').compatible, true);
  const incompat = checkHostCompatibility('99.0.0', '0.1.0');
  assert.equal(incompat.compatible, false);
  assert.match(incompat.reason || '', /低于插件最低要求版本/);

  const { rpc } = await startService(t, { env: { PRISMGATE_APP_VERSION: '0.1.0' } });

  const catalog = await rpc('catalog');
  assert.equal(catalog.hostVersion, '0.1.0');
  assert.deepEqual(catalog.removedBuiltins, []);

  // 高于当前宿主版本的插件：preview 返回 hostCompatible: false，install 拒绝安装
  const futureFiles = buildCodePluginFiles({
    id: 'future-host-plugin',
    version: '1.0.0',
    minHostVersion: '99.0.0',
  });
  const pFuture = await rpc('preview', {
    kind: 'folder',
    package: futureFiles['package.json'],
    manifest: futureFiles['prism-plugin.json'],
    readme: futureFiles['README.md'],
    icon: futureFiles['icon.svg'],
    bundleFiles: {
      'README.md': futureFiles['README.md'],
      'icon.svg': futureFiles['icon.svg'],
      'index.mjs': futureFiles['index.mjs'],
    },
  });
  assert.equal(pFuture.item.minHostVersion, '99.0.0');
  assert.equal(pFuture.item.hostCompatible, false);
  assert.match(pFuture.item.hostCompatReason || '', /99\.0\.0/);
  await assert.rejects(() => rpc('install', { ticket: pFuture.ticket }), /低于插件最低要求版本|版本过低/);

  // 含 eval 的高危代码插件：preview 返回 block，install 拒绝安装
  const evilFiles = buildCodePluginFiles({
    id: 'evil-eval-plugin',
    version: '1.0.0',
    indexCode: 'export default () => eval("1+1");',
  });
  const pEvil = await rpc('preview', {
    kind: 'folder',
    package: evilFiles['package.json'],
    manifest: evilFiles['prism-plugin.json'],
    readme: evilFiles['README.md'],
    icon: evilFiles['icon.svg'],
    bundleFiles: {
      'README.md': evilFiles['README.md'],
      'icon.svg': evilFiles['icon.svg'],
      'index.mjs': evilFiles['index.mjs'],
    },
  });
  assert.equal(pEvil.item.securityReport.level, 'block');
  await assert.rejects(() => rpc('install', { ticket: pEvil.ticket }), /安全扫描未通过|高危拦截/);
});

test('3. Ed25519 离线验签与双 CDN 故障切换', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  const payloadObj = {
    schemaVersion: 2,
    generatedAt: '2026-12-31T00:00:00Z',
    keyId: 'test-key-2026',
    official: [{ id: 'muse', name: 'Muse', version: '1.0.0', kind: 'git', spec: 'https://github.com/prismgate-dev/prismgate-plugin-muse#' + 'a'.repeat(40) }],
    community: [{ id: 'demo-ext', name: 'Demo Ext', version: '1.0.0', kind: 'git', spec: 'https://github.com/demo/ext' }],
  };
  const payloadStr = JSON.stringify(payloadObj);
  const payloadBuf = Buffer.from(payloadStr, 'utf8');
  const sha256 = createHash('sha256').update(payloadBuf).digest('hex');
  const signature = sign(null, payloadBuf, privateKey).toString('base64');
  const validSig = { algorithm: 'ed25519', keyId: 'test-key-2026', sha256, signature };

  // 单体签名核对：合法通过，篡改字节或篡改 sha256 拒绝
  assert.equal(verifyRegistrySignature(payloadBuf, validSig, publicKeyPem), true);
  assert.equal(verifyRegistrySignature(Buffer.from(payloadStr + ' '), validSig, publicKeyPem), false);
  assert.equal(
    verifyRegistrySignature(payloadBuf, { ...validSig, sha256: '0'.repeat(64) }, publicKeyPem),
    false,
  );

  const primaryUrl = 'https://primary.cdn.test/registry.json';
  const primarySigUrl = 'https://primary.cdn.test/registry.sig';
  const backupUrl = 'https://backup.cdn.test/registry.json';
  const backupSigUrl = 'https://backup.cdn.test/registry.sig';

  // 场景 A：主源合法，直接命中主源
  const okPrimary = await fetchSignedRegistry({
    urls: [primaryUrl, backupUrl],
    publicKeyPem,
    requireSignature: true,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === primaryUrl) return new Response(payloadStr, { status: 200 });
      if (u === primarySigUrl) return Response.json(validSig);
      throw Error('should not hit backup');
    },
  });
  assert.ok(okPrimary);
  assert.equal(okPrimary.verified, true);
  assert.equal(okPrimary.sourceUrl, primaryUrl);
  assert.equal(okPrimary.keyId, 'test-key-2026');
  assert.equal(okPrimary.official.length, 1);

  // 场景 B：主源内容被篡改 → 验签拒绝并自动切换备源
  const failover = await fetchSignedRegistry({
    urls: [primaryUrl, backupUrl],
    publicKeyPem,
    requireSignature: true,
    fetchImpl: async (url) => {
      const u = String(url);
      if (u === primaryUrl) return new Response(payloadStr.replace('Muse', 'Tampered'), { status: 200 });
      if (u === primarySigUrl) return Response.json(validSig);
      if (u === backupUrl) return new Response(payloadStr, { status: 200 });
      if (u === backupSigUrl) return Response.json(validSig);
      return new Response('not found', { status: 404 });
    },
  });
  assert.ok(failover);
  assert.equal(failover.verified, true);
  assert.equal(failover.sourceUrl, backupUrl);

  // 场景 C：全部镜像不可达 → 优雅返回 null，不抛错
  const allDown = await fetchSignedRegistry({
    urls: [primaryUrl, backupUrl],
    publicKeyPem,
    requireSignature: true,
    fetchImpl: async () => {
      throw Error('ECONNREFUSED');
    },
  });
  assert.equal(allDown, null);
});

test('4. Canary 更新启动自检失败自动秒回滚（保留账号与上一健康版本）', { timeout: 25000 }, async (t) => {
  const { rpc } = await startService(t);
  const id = 'canary-demo';

  // 安装健康 v1.0.0
  const v1 = buildCodePluginFiles({
    id,
    packageName: 'prismgate-plugin-canary-demo',
    version: '1.0.0',
    modelId: 'canary-model-v1',
    replyText: 'canary-v1-healthy',
  });
  const p1 = await rpc('preview', {
    kind: 'folder',
    package: v1['package.json'],
    manifest: v1['prism-plugin.json'],
    readme: v1['README.md'],
    icon: v1['icon.svg'],
    bundleFiles: { 'README.md': v1['README.md'], 'icon.svg': v1['icon.svg'], 'index.mjs': v1['index.mjs'] },
  });
  await rpc('install', { ticket: p1.ticket });

  // 添加账号并验证 v1 正常运行
  await rpc('syncWebAccount', { product: id, profileId: 'canary-p1', label: 'CanaryUser' });
  const accsBefore = await rpc('accounts', { product: id });
  assert.equal(accsBefore.length, 1);
  assert.equal(accsBefore[0].label, 'CanaryUser');
  const modelsBefore = await rpc('models', { product: id });
  assert.equal(modelsBefore[0].id, 'canary-model-v1');

  // 升级到启动即崩溃的 v1.0.1（顶层 throw）
  const v2Broken = buildCodePluginFiles({
    id,
    packageName: 'prismgate-plugin-canary-demo',
    version: '1.0.1',
    indexCode: 'throw new Error("broken startup in v1.0.1");\nexport default () => ({});',
  });
  const p2 = await rpc('preview', {
    kind: 'folder',
    beforeId: id,
    package: v2Broken['package.json'],
    manifest: v2Broken['prism-plugin.json'],
    readme: v2Broken['README.md'],
    icon: v2Broken['icon.svg'],
    bundleFiles: {
      'README.md': v2Broken['README.md'],
      'icon.svg': v2Broken['icon.svg'],
      'index.mjs': v2Broken['index.mjs'],
    },
  });
  assert.equal(p2.item.version, '1.0.1');

  await assert.rejects(
    () => rpc('install', { ticket: p2.ticket }),
    /新版本启动自检失败，已自动回滚至上一健康版本/,
  );

  // 验证自动回滚到 v1.0.0，服务正常运行且账号 100% 完好
  const catalog = await rpc('catalog');
  const entry = catalog.installed.find((x) => x.current?.id === id);
  assert.ok(entry);
  assert.equal(entry.current.version, '1.0.0');

  const accsAfter = await rpc('accounts', { product: id });
  assert.equal(accsAfter.length, 1);
  assert.equal(accsAfter[0].label, 'CanaryUser');

  const modelsAfter = await rpc('models', { product: id });
  assert.equal(modelsAfter[0].id, 'canary-model-v1');
  const testRes = await rpc('testModel', { product: id, model: 'canary-model-v1', prompt: 'hello' });
  assert.equal(testRes.ok, true);
  assert.equal(testRes.text, 'canary-v1-healthy');
});

test('5. 官方插件自由卸载/重装（零损账号）与免发版安装新增官方插件', { timeout: 30000 }, async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'prism-official-v3-'));
  t.after(() => rmSync(workDir, { recursive: true, force: true, maxRetries: 4 }));

  const museSha = 'a'.repeat(40);
  const klingSha = 'b'.repeat(40);

  const museOverrideFiles = buildCodePluginFiles({
    id: 'muse',
    packageName: '@prismgate/plugin-muse',
    name: 'Muse',
    version: '1.0.2',
    service: 'muse2api',
    modelId: 'muse-reinstalled-v102',
    replyText: 'muse-reinstalled-ok',
  });

  const klingNewFiles = buildCodePluginFiles({
    id: 'kling',
    packageName: '@prismgate/plugin-kling',
    name: 'Kling AI',
    version: '1.0.0',
    modelId: 'kling-v2-video',
    replyText: 'kling-new-official-ok',
  });

  const mockCfg = {
    json: {
      'https://api.github.com/repos/prismgate-dev/prismgate-plugin-muse': {
        full_name: 'prismgate-dev/prismgate-plugin-muse',
        default_branch: 'main',
      },
      'https://api.github.com/repos/prismgate-dev/prismgate-plugin-muse/commits/main': { sha: museSha },
      'https://api.github.com/repos/prismgate-dev/prismgate-plugin-kling': {
        full_name: 'prismgate-dev/prismgate-plugin-kling',
        default_branch: 'main',
      },
      'https://api.github.com/repos/prismgate-dev/prismgate-plugin-kling/commits/main': { sha: klingSha },
    },
    text: {},
  };
  for (const [name, content] of Object.entries(museOverrideFiles)) {
    mockCfg.text[`https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-muse/${museSha}/${name}`] = content;
  }
  for (const [name, content] of Object.entries(klingNewFiles)) {
    mockCfg.text[`https://raw.githubusercontent.com/prismgate-dev/prismgate-plugin-kling/${klingSha}/${name}`] = content;
  }
  const mockConfigPath = join(workDir, 'mock.json');
  writeFileSync(mockConfigPath, JSON.stringify(mockCfg), 'utf8');

  const { home, rpc } = await startService(t, { mockConfigPath });

  // 先在 gate.sqlite 中预置一条 muse 的已登录账号，验证卸载官方插件绝不删除账号
  const db = new DatabaseSync(join(home, 'gate.sqlite'));
  db.prepare('INSERT OR REPLACE INTO config VALUES(?,?)').run(
    'ext-accounts/muse',
    JSON.stringify([{ id: 'muse-acc-1', label: 'MuseKeepUser', profileId: 'muse-p1', enabled: true, status: 'ok' }]),
  );
  db.close();

  const catBefore = await rpc('catalog');
  assert.ok(catBefore.products.some((p) => p.id === 'muse'), '初始目录应包含内置官方插件 muse');

  // 卸载官方插件 muse
  const uninstalled = await rpc('uninstall', { id: 'muse' });
  assert.equal(uninstalled, true);

  const catAfterUninstall = await rpc('catalog');
  assert.ok(!catAfterUninstall.products.some((p) => p.id === 'muse'), '卸载后 muse 应从 catalog.products 移除');
  assert.ok(catAfterUninstall.removedBuiltins.includes('muse'));

  // 确认账号数据未被删除
  const dbCheck = new DatabaseSync(join(home, 'gate.sqlite'), { readOnly: true });
  const savedMuseAccs = JSON.parse(
    String(dbCheck.prepare('SELECT value FROM config WHERE id=?').get('ext-accounts/muse')?.value || '[]'),
  );
  dbCheck.close();
  assert.equal(savedMuseAccs.length, 1);
  assert.equal(savedMuseAccs[0].label, 'MuseKeepUser');

  // 通过官方仓库重新安装 muse
  const pMuse = await rpc('preview', {
    kind: 'git',
    spec: 'https://github.com/prismgate-dev/prismgate-plugin-muse',
  });
  assert.equal(pMuse.item.id, 'muse');
  assert.equal(pMuse.item.officialOverride, true);
  await rpc('install', { ticket: pMuse.ticket });

  const catAfterReinstall = await rpc('catalog');
  const museEntry = catAfterReinstall.products.find((p) => p.id === 'muse');
  assert.ok(museEntry, '重装后 muse 应恢复出现在 catalog.products');
  assert.equal(museEntry.version, '1.0.2');
  assert.ok(!catAfterReinstall.removedBuiltins.includes('muse'));

  // 重装后原账号无缝接回
  const museAccs = await rpc('accounts', { product: 'muse' });
  assert.equal(museAccs.length, 1);
  assert.equal(museAccs[0].label, 'MuseKeepUser');

  // 免发版安装未随包提供的全新官方插件 @prismgate/plugin-kling
  const pKling = await rpc('preview', {
    kind: 'git',
    spec: 'https://github.com/prismgate-dev/prismgate-plugin-kling',
  });
  assert.equal(pKling.item.id, 'kling');
  assert.equal(pKling.item.tier, 'official');
  assert.equal(pKling.item.officialOverride, false);
  await rpc('install', { ticket: pKling.ticket });

  const catWithKling = await rpc('catalog');
  const klingEntry = catWithKling.installed.find((x) => x.current?.id === 'kling');
  assert.ok(klingEntry, '新增官方插件 kling 应进入已安装列表');
  assert.equal(klingEntry.current.tier, 'official');

  await rpc('syncWebAccount', { product: 'kling', profileId: 'kling-p1', label: 'KlingUser' });
  const klingModels = await rpc('models', { product: 'kling' });
  assert.equal(klingModels[0].id, 'kling-v2-video');
  const klingTest = await rpc('testModel', { product: 'kling', model: 'kling-v2-video', prompt: 'hi' });
  assert.equal(klingTest.ok, true);
  assert.equal(klingTest.text, 'kling-new-official-ok');
});
