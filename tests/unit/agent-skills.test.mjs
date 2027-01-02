import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  AGENT_TARGETS,
  PRISM_SKILL_NAME,
  PRISM_SKILL_VERSION,
  buildSkillBundleInfo,
  ensureAgentLibrary,
  inspectAgentIntegrations,
  linkAgentSkill,
  linkAllDetectedSkills,
  normalizeLocalBaseUrl,
  removeAgentMcp,
  renderSkillMarkdown,
  syncAgentMcp,
  syncAllDetectedMcp,
  unlinkAgentSkill,
} from '../../packages/gateway/src/agent-skills.ts';

const execFileAsync = promisify(execFile);

test('normalizeLocalBaseUrl 仅允许本机 127.0.0.1 HTTP 网关地址', () => {
  assert.equal(normalizeLocalBaseUrl('http://127.0.0.1:18998'), 'http://127.0.0.1:18998');
  assert.equal(normalizeLocalBaseUrl('http://127.0.0.1:29001/'), 'http://127.0.0.1:29001');
  assert.throws(() => normalizeLocalBaseUrl('https://127.0.0.1:18998'), /127\.0\.0\.1/);
  assert.throws(() => normalizeLocalBaseUrl('http://example.com:18998'), /127\.0\.0\.1/);
  assert.throws(() => normalizeLocalBaseUrl('http://user:pass@127.0.0.1:18998'), /127\.0\.0\.1/);
});

test('renderSkillMarkdown 输出标准 YAML frontmatter 并遵循本机权限开关', () => {
  const md = renderSkillMarkdown({
    baseUrl: 'http://127.0.0.1:19001',
    enabled: true,
    config: { exposeImage: true, exposeVideo: false, exposeAudio: false },
  });
  assert.match(md, /^---\nname: prismgate\n/);
  assert.match(md, new RegExp(`version: "${PRISM_SKILL_VERSION}"`));
  assert.match(md, /http:\/\/127\.0\.0\.1:19001/);
  assert.match(md, /图片生成.*已启用/);
  assert.match(md, /视频生成.*当前已被本机策略禁用/);
  assert.match(md, /音乐.*当前已被本机策略禁用/);
  assert.match(md, /PRISMGATE_API_KEY_FILE/);
  assert.doesNotMatch(md, /pg-live-|sk-[a-zA-Z0-9]{16,}/);
});

test('自动发现主流 25 款 Agent，并支持托管库符号链接分发、一处更新全员同步与安全取消链接', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-magpie-'));
  const tempHome = path.join(tempRoot, 'home');
  const libraryRoot = path.join(tempRoot, 'agent-library');
  fs.mkdirSync(tempHome, { recursive: true });

  try {
    // 确认涵盖 Magpie 同款主流 Agent 列表
    const ids = AGENT_TARGETS.map((a) => a.id);
    assert.equal(ids.length, 25);
    for (const required of [
      'claude-code',
      'claude-desktop',
      'codex',
      'antigravity',
      'gemini-cli',
      'opencode',
      'pi',
      'cursor',
      'copilot',
      'deepseek-harness',
      'droid',
      'qoder',
      'qoder-cn',
      'grok-cli',
      'zcode',
      'workbuddy',
      'workbuddy-ai',
      'openmausbot',
      'trae-cn',
    ]) {
      assert.ok(ids.includes(required), `应包含 ${required}`);
    }
    for (const def of AGENT_TARGETS) {
      assert.ok(def.skillDir, `${def.id} 必须支持 Skill 符号链接`);
    }

    const isolatedEnv = {
      APPDATA: path.join(tempHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(tempHome, 'AppData', 'Local'),
    };
    // 模拟本机安装了 Claude Code、Pi、DeepSeek Harness、Qoder CN、WorkBuddy、TRAE CN
    fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, '.pi'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, '.dsh'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, '.qoder-cn'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, '.workbuddy'), { recursive: true });
    fs.mkdirSync(path.join(tempHome, '.trae-cn'), { recursive: true });

    // 一键链接全部已检测 Agent
    const batch = linkAllDetectedSkills({
      homeDir: tempHome,
      env: isolatedEnv,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.deepEqual(
      batch.linked.map((x) => x.targetId),
      ['claude-code', 'pi', 'deepseek-harness', 'qoder-cn', 'workbuddy', 'trae-cn'],
    );

    // 验证全部是符号链接且指向托管库
    const inspected = inspectAgentIntegrations({
      homeDir: tempHome,
      env: isolatedEnv,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    for (const id of ['claude-code', 'pi', 'deepseek-harness']) {
      const item = inspected.find((a) => a.id === id);
      assert.equal(item?.detected, true);
      assert.equal(item?.skill.status, 'linked');
      assert.ok(item?.skill.installDir);
      assert.equal(fs.lstatSync(item.skill.installDir).isSymbolicLink(), true);
      assert.match(fs.readFileSync(path.join(item.skill.installDir, 'SKILL.md'), 'utf8'), /18998/);
    }

    // 托管库端口更新后，所有符号链接读取到的内容自动同步，无需重复制
    ensureAgentLibrary({ libraryRoot, baseUrl: 'http://127.0.0.1:28888' });
    const piSkillMd = path.join(tempHome, '.pi', 'agent', 'skills', PRISM_SKILL_NAME, 'SKILL.md');
    assert.match(fs.readFileSync(piSkillMd, 'utf8'), /28888/);

    // 取消链接仅移除符号链接本身，托管库文件完好无损
    const unlinked = unlinkAgentSkill({ targetId: 'pi', homeDir: tempHome });
    assert.equal(unlinked.removed, true);
    assert.equal(fs.existsSync(path.join(tempHome, '.pi', 'agent', 'skills', PRISM_SKILL_NAME)), false);
    assert.equal(fs.existsSync(path.join(libraryRoot, 'skills', PRISM_SKILL_NAME, 'SKILL.md')), true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('目标位置已存在含用户自定义文件的实体目录时先备份再创建符号链接', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-skill-backup-'));
  const tempHome = path.join(tempRoot, 'home');
  const libraryRoot = path.join(tempRoot, 'agent-library');
  const cursorSkillDir = path.join(tempHome, '.cursor', 'skills', PRISM_SKILL_NAME);
  fs.mkdirSync(cursorSkillDir, { recursive: true });
  fs.writeFileSync(path.join(cursorSkillDir, 'my-notes.md'), 'user custom note', 'utf8');

  try {
    const res = linkAgentSkill({
      targetId: 'cursor',
      homeDir: tempHome,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.ok(res.backupDir);
    assert.equal(fs.readFileSync(path.join(res.backupDir, 'my-notes.md'), 'utf8'), 'user custom note');
    assert.equal(fs.lstatSync(cursorSkillDir).isSymbolicLink(), true);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP 配置增量同步与安全移除：覆盖 JSON（Claude/Cursor/OpenCode）与 Codex TOML 托管块', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-mcp-sync-'));
  const tempHome = path.join(tempRoot, 'home');
  const libraryRoot = path.join(tempRoot, 'agent-library');
  fs.mkdirSync(path.join(tempHome, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.config', 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.codex'), { recursive: true });

  try {
    // 1. Cursor JSON：保留用户已有其他 MCP 服务
    const cursorMcp = path.join(tempHome, '.cursor', 'mcp.json');
    fs.writeFileSync(
      cursorMcp,
      JSON.stringify({ mcpServers: { existing: { command: 'echo', args: ['hi'] } } }, null, 2),
      'utf8',
    );
    syncAgentMcp({
      targetId: 'cursor',
      homeDir: tempHome,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
      nodePath: 'node',
      entryPath: '/app/mcp.mjs',
    });
    const cursorParsed = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
    assert.deepEqual(cursorParsed.mcpServers.existing, { command: 'echo', args: ['hi'] });
    assert.equal(cursorParsed.mcpServers.prismgate.env.PRISMGATE_API_BASE, 'http://127.0.0.1:18998');

    removeAgentMcp({ targetId: 'cursor', homeDir: tempHome });
    const cursorAfterRemove = JSON.parse(fs.readFileSync(cursorMcp, 'utf8'));
    assert.ok(cursorAfterRemove.mcpServers.existing);
    assert.equal(cursorAfterRemove.mcpServers.prismgate, undefined);

    // 2. OpenCode JSON：使用 mcp.prismgate 本地结构
    syncAgentMcp({
      targetId: 'opencode',
      homeDir: tempHome,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
      nodePath: 'node',
      entryPath: '/app/mcp.mjs',
    });
    const ocParsed = JSON.parse(
      fs.readFileSync(path.join(tempHome, '.config', 'opencode', 'opencode.json'), 'utf8'),
    );
    assert.equal(ocParsed.mcp.prismgate.type, 'local');
    assert.deepEqual(ocParsed.mcp.prismgate.command, ['node', '/app/mcp.mjs']);
    assert.equal(ocParsed.mcp.prismgate.environment.PRISMGATE_API_BASE, 'http://127.0.0.1:18998');

    // 3. Codex TOML：托管注释块追加、更新、移除，不破坏原有配置
    const codexToml = path.join(tempHome, '.codex', 'config.toml');
    fs.writeFileSync(codexToml, 'model = "gpt-5"\n', 'utf8');
    syncAgentMcp({
      targetId: 'codex',
      homeDir: tempHome,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
      nodePath: 'node',
      entryPath: '/app/mcp.mjs',
    });
    const tomlAfter = fs.readFileSync(codexToml, 'utf8');
    assert.match(tomlAfter, /model = "gpt-5"/);
    assert.match(tomlAfter, /\[mcp_servers\.prismgate\]/);
    assert.match(tomlAfter, /PRISMGATE_API_BASE = "http:\/\/127\.0\.0\.1:18998"/);

    removeAgentMcp({ targetId: 'codex', homeDir: tempHome });
    const tomlRemoved = fs.readFileSync(codexToml, 'utf8');
    assert.match(tomlRemoved, /model = "gpt-5"/);
    assert.doesNotMatch(tomlRemoved, /mcp_servers\.prismgate/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('syncAllDetectedMcp 一键批量同步已检测 Agent（含 ZCode mcp.servers 与跳过手动冲突）', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-mcp-batch-'));
  const tempHome = path.join(tempRoot, 'home');
  const libraryRoot = path.join(tempRoot, 'agent-library');
  const isolatedEnv = {
    APPDATA: path.join(tempHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(tempHome, 'AppData', 'Local'),
  };
  fs.mkdirSync(path.join(tempHome, '.cursor'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.zcode'), { recursive: true });
  fs.mkdirSync(path.join(tempHome, '.codex'), { recursive: true });
  // 模拟 Codex 已有用户手动配置的 prismgate，不能被一键同步覆盖
  fs.writeFileSync(path.join(tempHome, '.codex', 'config.toml'), '[mcp_servers.prismgate]\ncommand = "custom"\n', 'utf8');

  try {
    const res = syncAllDetectedMcp({
      homeDir: tempHome,
      env: isolatedEnv,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
      nodePath: 'node',
      entryPath: '/app/mcp.mjs',
    });
    assert.deepEqual(
      res.synced.map((x) => x.targetId),
      ['cursor', 'zcode'],
    );
    assert.deepEqual(
      res.conflicts.map((x) => x.targetId),
      ['codex'],
    );

    const zcodeCfg = JSON.parse(fs.readFileSync(path.join(tempHome, '.zcode', 'cli', 'config.json'), 'utf8'));
    assert.equal(zcodeCfg.mcp.servers.prismgate.env.PRISMGATE_API_BASE, 'http://127.0.0.1:18998');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Windows MSIX 版 Claude Desktop 可被自动检测并写入真实 LocalCache 配置目录', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-claude-msix-'));
  const tempHome = path.join(tempRoot, 'home');
  const libraryRoot = path.join(tempRoot, 'agent-library');
  const appData = path.join(tempHome, 'AppData', 'Roaming');
  const localAppData = path.join(tempHome, 'AppData', 'Local');
  const msixClaudeDir = path.join(localAppData, 'Packages', 'Claude_testpkg123', 'LocalCache', 'Roaming', 'Claude');
  fs.mkdirSync(msixClaudeDir, { recursive: true });

  try {
    const mockEnv = { APPDATA: appData, LOCALAPPDATA: localAppData };
    const inspected = inspectAgentIntegrations({
      homeDir: tempHome,
      env: mockEnv,
      platform: 'win32',
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    const desktop = inspected.find((a) => a.id === 'claude-desktop');
    assert.equal(desktop?.detected, true);
    assert.equal(desktop?.mcp.configPath, path.join(msixClaudeDir, 'claude_desktop_config.json'));

    const synced = syncAgentMcp({
      targetId: 'claude-desktop',
      homeDir: tempHome,
      env: mockEnv,
      platform: 'win32',
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
      nodePath: 'node',
      entryPath: '/app/mcp.mjs',
      apiKeyFile: path.join(tempRoot, '.agent-mcp-key'),
    });
    assert.equal(synced.configPath, path.join(msixClaudeDir, 'claude_desktop_config.json'));
    const written = JSON.parse(fs.readFileSync(synced.configPath, 'utf8'));
    assert.equal(written.mcpServers.prismgate.env.PRISMGATE_API_KEY_FILE, path.join(tempRoot, '.agent-mcp-key'));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('自定义目录符号链接支持自动去重 prismgate 并拒绝不安全路径', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-skill-custom-'));
  const libraryRoot = path.join(tempRoot, 'agent-library');
  try {
    const customSkills = path.join(tempRoot, 'my-agent-skills');
    const res1 = linkAgentSkill({
      targetId: 'custom',
      customDir: customSkills,
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(res1.installDir, path.join(customSkills, 'prismgate'));
    assert.equal(fs.lstatSync(res1.installDir).isSymbolicLink(), true);

    const res2 = linkAgentSkill({
      targetId: 'custom',
      customDir: path.join(customSkills, 'prismgate'),
      libraryRoot,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(res2.installDir, path.join(customSkills, 'prismgate'));

    assert.throws(
      () => linkAgentSkill({ targetId: 'custom', customDir: 'relative/path', libraryRoot }),
      /绝对路径/,
    );
    assert.throws(
      () => linkAgentSkill({ targetId: 'custom', customDir: `${tempRoot}${path.sep}..${path.sep}escape`, libraryRoot }),
      /路径穿越/,
    );
    const rootPath = path.parse(tempRoot).root;
    assert.throws(
      () => linkAgentSkill({ targetId: 'custom', customDir: rootPath, libraryRoot }),
      /根目录/,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('生成的 scripts/prismgate.mjs 可真实对接本机网关完成模型查询、生图落盘与策略拦截', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-skill-cli-'));
  const keyFile = path.join(tempDir, 'subkey.txt');
  fs.writeFileSync(keyFile, 'test-subkey-local-only', 'utf8');

  const policy = { enabled: true, exposeImage: true, exposeVideo: false, exposeAudio: true };
  let polls = 0;

  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer test-subkey-local-only') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.url === '/api/v1-gateway/mcp-policy') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(policy));
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'auto/image-best', category: 'image', recommended: true },
            { id: 'auto/video-best', category: 'video', recommended: true },
          ],
        }),
      );
      return;
    }
    if (req.url === '/v1/images/tasks' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'task_img_1', status: 'queued' }));
      return;
    }
    if (req.url === '/v1/images/tasks/task_img_1' && req.method === 'GET') {
      polls += 1;
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'task_img_1',
          status: 'succeeded',
          images: [`http://127.0.0.1:${port}/v1/assets/img-demo-1`],
        }),
      );
      return;
    }
    if (req.url === '/v1/assets/img-demo-1') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from('PNG_FAKE_BYTES'));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    const bundle = buildSkillBundleInfo({
      baseUrl,
      homeDir: tempDir,
      libraryRoot: path.join(tempDir, 'agent-library'),
    });
    const scriptPath = bundle.library.scriptFilePath;

    const env = {
      ...process.env,
      PRISMGATE_API_BASE: baseUrl,
      PRISMGATE_API_KEY_FILE: keyFile,
    };

    const { stdout: modelsOut } = await execFileAsync(process.execPath, [scriptPath, 'models', '--category', 'image'], {
      env,
    });
    const models = JSON.parse(modelsOut);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'auto/image-best');

    const savePath = path.join(tempDir, 'out', 'demo.png');
    const { stdout: imgOut } = await execFileAsync(
      process.execPath,
      [scriptPath, 'image', '--prompt', 'glass prism', '--save', savePath],
      { env },
    );
    const imgResult = JSON.parse(imgOut);
    assert.equal(imgResult.status, 'succeeded');
    assert.deepEqual(imgResult.local_files, [savePath]);
    assert.equal(fs.readFileSync(savePath, 'utf8'), 'PNG_FAKE_BYTES');
    assert.ok(polls >= 1);

    await assert.rejects(
      execFileAsync(process.execPath, [scriptPath, 'video', '--prompt', 'ocean wave'], { env }),
      (err) => err?.stderr?.includes('生视频工具已被本机策略禁用'),
    );

    await assert.rejects(
      execFileAsync(process.execPath, [scriptPath, 'models'], {
        env: { ...env, PRISMGATE_API_BASE: 'http://example.com:18998' },
      }),
      (err) => err?.stderr?.includes('127.0.0.1'),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
