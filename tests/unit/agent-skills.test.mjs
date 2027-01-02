import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  AGENT_SKILL_TARGETS,
  PRISM_SKILL_NAME,
  PRISM_SKILL_VERSION,
  buildSkillBundleInfo,
  inspectAgentSkillTargets,
  installAgentSkill,
  normalizeLocalBaseUrl,
  renderSkillMarkdown,
  uninstallAgentSkill,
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

test('Agent Skill 在隔离临时 home 目录完成探测、安装、更新检测与安全卸载', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-skill-home-'));
  try {
    // 模拟本机已存在 .claude 目录
    fs.mkdirSync(path.join(tempHome, '.claude'), { recursive: true });

    const before = inspectAgentSkillTargets({
      homeDir: tempHome,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(before.length, AGENT_SKILL_TARGETS.length);
    const claudeBefore = before.find((item) => item.id === 'claude');
    assert.ok(claudeBefore);
    assert.equal(claudeBefore.detected, true);
    assert.equal(claudeBefore.installed, false);

    // 一键安装到 Claude Code
    const installed = installAgentSkill({
      targetId: 'claude',
      homeDir: tempHome,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(installed.installDir, path.join(tempHome, '.claude', 'skills', PRISM_SKILL_NAME));
    assert.ok(fs.existsSync(installed.skillFilePath));
    assert.ok(fs.existsSync(installed.scriptFilePath));

    // 安装后应标记 installed & upToDate
    const afterInstall = inspectAgentSkillTargets({
      homeDir: tempHome,
      baseUrl: 'http://127.0.0.1:18998',
    });
    const claudeAfter = afterInstall.find((item) => item.id === 'claude');
    assert.equal(claudeAfter?.installed, true);
    assert.equal(claudeAfter?.upToDate, true);
    assert.equal(claudeAfter?.installedVersion, PRISM_SKILL_VERSION);

    // 若网关端口变化，应检测为有更新（upToDate=false）
    const afterPortChange = inspectAgentSkillTargets({
      homeDir: tempHome,
      baseUrl: 'http://127.0.0.1:19999',
    });
    const claudeOutdated = afterPortChange.find((item) => item.id === 'claude');
    assert.equal(claudeOutdated?.installed, true);
    assert.equal(claudeOutdated?.upToDate, false);

    // 用户在该目录下额外放了自定义笔记，卸载不应误删
    const userNote = path.join(installed.installDir, 'notes.txt');
    fs.writeFileSync(userNote, 'keep-me', 'utf8');
    const uninstalled = uninstallAgentSkill({ targetId: 'claude', homeDir: tempHome });
    assert.equal(uninstalled.removed, true);
    assert.equal(fs.existsSync(installed.skillFilePath), false);
    assert.equal(fs.existsSync(installed.scriptFilePath), false);
    assert.equal(fs.existsSync(userNote), true);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('自定义目录安装支持自动去重 prismgate 并拒绝不安全路径', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prismgate-skill-custom-'));
  try {
    const customSkills = path.join(tempRoot, 'my-agent-skills');
    const res1 = installAgentSkill({
      targetId: 'custom',
      customDir: customSkills,
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(res1.installDir, path.join(customSkills, 'prismgate'));

    // 传入已包含 prismgate 尾段的路径不应拼成 prismgate/prismgate
    const res2 = installAgentSkill({
      targetId: 'custom',
      customDir: path.join(customSkills, 'prismgate'),
      baseUrl: 'http://127.0.0.1:18998',
    });
    assert.equal(res2.installDir, path.join(customSkills, 'prismgate'));

    assert.throws(
      () => installAgentSkill({ targetId: 'custom', customDir: 'relative/path' }),
      /绝对路径/,
    );
    assert.throws(
      () => installAgentSkill({ targetId: 'custom', customDir: `${tempRoot}${path.sep}..${path.sep}escape` }),
      /路径穿越/,
    );
    const rootPath = path.parse(tempRoot).root;
    assert.throws(
      () => installAgentSkill({ targetId: 'custom', customDir: rootPath }),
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

  let policy = { enabled: true, exposeImage: true, exposeVideo: false, exposeAudio: true };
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
    const bundle = buildSkillBundleInfo({ baseUrl, homeDir: tempDir });
    const scriptPath = path.join(tempDir, 'prismgate.mjs');
    fs.writeFileSync(scriptPath, bundle.scriptSource, 'utf8');

    const env = {
      ...process.env,
      PRISMGATE_API_BASE: baseUrl,
      PRISMGATE_API_KEY_FILE: keyFile,
    };

    // 1. models 查询
    const { stdout: modelsOut } = await execFileAsync(process.execPath, [scriptPath, 'models', '--category', 'image'], {
      env,
    });
    const models = JSON.parse(modelsOut);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'auto/image-best');

    // 2. image 生成 + 自动轮询 + 落盘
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

    // 3. 策略拦截（exposeVideo: false）
    await assert.rejects(
      execFileAsync(process.execPath, [scriptPath, 'video', '--prompt', 'ocean wave'], { env }),
      (err) => err?.stderr?.includes('生视频工具已被本机策略禁用'),
    );

    // 4. 拒绝非本机网关地址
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
