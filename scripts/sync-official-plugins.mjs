#!/usr/bin/env node
// 从官方独立仓库同步开箱随包快照到主仓 plugins/<id>/。
// 用法：node scripts/sync-official-plugins.mjs [pluginId ...]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import preinstalled from '../config/preinstalled.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '..');
const ORG = 'prismgate-dev';
const ID_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SAFE_REL_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const MAX_BYTES = 1024 * 1024;

function headers(accept = 'application/vnd.github+json') {
  const h = {
    'user-agent': 'PrismGate-Sync-Official-Plugins',
    'cache-control': 'no-cache',
    pragma: 'no-cache',
  };
  if (accept) h.accept = accept;
  if (process.env.GITHUB_TOKEN) h.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return h;
}

async function fetchBuffer(url, accept = '') {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
    headers: headers(accept),
    cache: 'no-store',
  });
  if (!res.ok) throw Error(`${url} -> HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw Error(`${url} 超出大小限制 (${buf.byteLength} bytes)`);
  return buf;
}

async function fetchJson(url) {
  return JSON.parse((await fetchBuffer(url, 'application/vnd.github+json')).toString('utf8'));
}

function normalizeFiles(pkg) {
  const list = Array.isArray(pkg.files) && pkg.files.length
    ? pkg.files
    : ['prism-plugin.json', 'index.mjs', 'README.md', 'CHANGELOG.md', 'icon.svg'];
  const out = new Set(['package.json']);
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const clean = raw.replace(/^\.\//, '').replace(/\\/g, '/').trim();
    if (!clean || clean.includes('..') || !SAFE_REL_RE.test(clean)) {
      throw Error(`拒绝不安全的文件路径: ${raw}`);
    }
    out.add(clean);
  }
  return Array.from(out);
}

async function syncOne(id) {
  if (!ID_RE.test(id)) throw Error(`无效插件 ID: ${id}`);
  const repo = `${ORG}/prismgate-plugin-${id}`;
  const repoMeta = await fetchJson(`https://api.github.com/repos/${repo}`);
  const branch = typeof repoMeta?.default_branch === 'string' && repoMeta.default_branch.trim()
    ? repoMeta.default_branch.trim()
    : 'main';
  const commitMeta = await fetchJson(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`);
  const sha = typeof commitMeta?.sha === 'string' ? commitMeta.sha.trim() : '';
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error(`${repo} 无法解析默认分支提交 SHA`);

  const rawBase = `https://raw.githubusercontent.com/${repo}/${sha}/`;
  const pkgRaw = (await fetchBuffer(rawBase + 'package.json')).toString('utf8');
  const pkg = JSON.parse(pkgRaw);
  const files = normalizeFiles(pkg);

  const destDir = join(root, 'plugins', id);
  mkdirSync(destDir, { recursive: true });

  let count = 0;
  for (const rel of files) {
    const outPath = join(destDir, rel);
    mkdirSync(dirname(outPath), { recursive: true });
    if (rel === 'package.json') {
      pkg.name = `@prismgate/plugin-${id}`;
      writeFileSync(outPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
      count += 1;
      continue;
    }
    try {
      const content = await fetchBuffer(rawBase + rel);
      writeFileSync(outPath, content);
      count += 1;
    } catch (err) {
      if (rel === 'CHANGELOG.md' || rel === 'icon.svg') continue;
      throw err;
    }
  }
  console.log(`已同步 ${id} (${repo}@${sha.slice(0, 7)}) -> plugins/${id}/ (${count} 个文件, v${pkg.version || 'unknown'})`);
}

if (import.meta.main) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));
  const targets = args.length ? args : preinstalled.filter((id) => existsSync(join(root, 'plugins', id)) || ID_RE.test(id));
  if (!targets.length) throw Error('未指定可同步的官方插件 ID');
  for (const id of targets) {
    await syncOne(id);
  }
}
