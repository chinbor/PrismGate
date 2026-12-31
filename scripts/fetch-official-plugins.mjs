#!/usr/bin/env node
/**
 * 构建期官方插件签名拉取器（零外部依赖，Node 24+）
 *
 * 用法：
 *   node scripts/fetch-official-plugins.mjs [outputDir] [pluginId] [--dry-run] [--help]
 *
 * 默认输出目录：.cache/official-plugins
 * 环境变量：
 *   PRISMGATE_REGISTRY_URL        自定义签名注册表 JSON 地址（逗号分隔多个镜像）
 *   PRISMGATE_REGISTRY_PUBLIC_KEY 自定义 Ed25519 公钥 PEM
 */

import { createHash, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const OFFICIAL_REGISTRY_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMiJSbW4xIyN5SabMZ8L+ezDYU2RBI50VQyBMQwpzdcY=\n-----END PUBLIC KEY-----';

export const DEFAULT_REGISTRY_URLS = [
  'https://prismgate-dev.github.io/plugin-registry/registry.json',
  'https://cdn.jsdelivr.net/gh/prismgate-dev/plugin-registry@gh-pages/registry.json',
];

const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const MAX_SIG_BYTES = 32 * 1024;
const MAX_FILE_BYTES = 262144;
const MAX_TOTAL_BYTES = 2097152;
const FETCH_TIMEOUT_MS = 15000;

const RESERVED_SEG = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;
const GIT_SPEC_RE = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?(?:#([\w./-]+))?$/;
const GIT_SUBDIR_RE =
  /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/tree\/([\w.-]+)\/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,2})$/;

export function safeFile(name) {
  if (typeof name !== 'string' || !name || name.length > 160) return false;
  if (name.includes('\\') || name.includes('..') || name.startsWith('/') || name.endsWith('/')) return false;
  const parts = name.split('/');
  if (parts.length > 3) return false;
  const file = parts[parts.length - 1];
  if (!/^[a-z0-9][a-z0-9_.-]*\.(?:mjs|json|md|svg)$/i.test(file) || RESERVED_SEG.test(file)) return false;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(seg) || seg.toLowerCase() === 'node_modules' || RESERVED_SEG.test(seg)) {
      return false;
    }
  }
  return true;
}

export function bundleDigest(names, files) {
  const hash = createHash('sha256');
  let total = 0;
  for (const name of [...names].sort()) {
    const data = files[name];
    if (!safeFile(name) || typeof data !== 'string' || /[\0\uFFFD]/.test(data) || Buffer.from(data).toString() !== data) {
      throw new Error(`插件文件缺失或编码无效：${name}`);
    }
    const size = Buffer.byteLength(data);
    if (size > MAX_FILE_BYTES || (total += size) > MAX_TOTAL_BYTES) {
      throw new Error(`插件文件体积超限：${name}`);
    }
    hash.update(name).update('\0').update(data).update('\0');
  }
  return hash.digest('hex');
}

export function verifyRegistrySignature(rawPayload, sigObj, publicKeyPem = OFFICIAL_REGISTRY_PUBLIC_KEY) {
  try {
    if (!publicKeyPem || typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) return false;
    if (!sigObj || typeof sigObj !== 'object' || Array.isArray(sigObj)) return false;
    if (typeof sigObj.signature !== 'string' || !sigObj.signature.trim()) return false;
    if (sigObj.algorithm !== undefined && sigObj.algorithm !== 'ed25519' && sigObj.algorithm !== 'Ed25519') {
      return false;
    }
    const payloadBuf = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(rawPayload, 'utf8');
    if (sigObj.sha256 !== undefined) {
      if (typeof sigObj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sigObj.sha256.trim())) {
        return false;
      }
      const actualSha256 = createHash('sha256').update(payloadBuf).digest('hex');
      if (actualSha256 !== sigObj.sha256.trim().toLowerCase()) {
        return false;
      }
    }
    const sigBuf = Buffer.from(sigObj.signature.trim(), 'base64');
    if (sigBuf.byteLength === 0) return false;
    return verify(null, payloadBuf, publicKeyPem.trim(), sigBuf);
  } catch {
    return false;
  }
}

function resolveSigUrl(registryUrl) {
  const u = new URL(registryUrl);
  u.pathname = u.pathname.endsWith('.json') ? u.pathname.slice(0, -5) + '.sig' : u.pathname + '.sig';
  return u.toString();
}

function resolveCandidateUrls() {
  const envUrl = process.env.PRISMGATE_REGISTRY_URL?.trim();
  if (envUrl) {
    return envUrl
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [...DEFAULT_REGISTRY_URLS];
}

async function fetchBuffer(url, maxBytes, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    cache: 'no-store',
    headers: {
      'cache-control': 'no-cache',
      pragma: 'no-cache',
      'user-agent': 'PrismGate-Official-Fetcher',
    },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} (${url})`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
    throw new Error(`响应体积无效：${buf.byteLength} bytes (${url})`);
  }
  return buf;
}

export async function fetchVerifiedRegistry({
  urls = resolveCandidateUrls(),
  publicKeyPem = (process.env.PRISMGATE_REGISTRY_PUBLIC_KEY || OFFICIAL_REGISTRY_PUBLIC_KEY).trim(),
  fetchImpl = globalThis.fetch,
} = {}) {
  const errors = [];
  for (const url of urls) {
    try {
      const rawBuf = await fetchBuffer(url, MAX_REGISTRY_BYTES, fetchImpl);
      const parsed = JSON.parse(rawBuf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.official)) {
        throw new Error('registry.json 格式无效：缺少 official 数组');
      }
      const sigUrl = resolveSigUrl(url);
      const sigBuf = await fetchBuffer(sigUrl, MAX_SIG_BYTES, fetchImpl);
      const sigObj = JSON.parse(sigBuf.toString('utf8'));
      if (!verifyRegistrySignature(rawBuf, sigObj, publicKeyPem)) {
        throw new Error('Ed25519 签名或 SHA-256 校验未通过');
      }
      return {
        sourceUrl: url,
        keyId: sigObj.keyId || parsed.keyId || 'unknown',
        generatedAt: parsed.generatedAt || '',
        official: parsed.official,
      };
    } catch (err) {
      errors.push(`${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  throw new Error(`无法拉取或验签官方插件注册表：\n  - ${errors.join('\n  - ')}`);
}

function parseOfficialSource(entry) {
  const spec = typeof entry?.spec === 'string' ? entry.spec.trim() : '';
  const commit = typeof entry?.commit === 'string' ? entry.commit.trim() : '';
  const sub = GIT_SUBDIR_RE.exec(spec);
  if (sub) {
    return {
      repo: sub[1],
      ref: /^[a-f0-9]{40}$/.test(commit) ? commit : sub[2],
      subdir: sub[3],
    };
  }
  const m = GIT_SPEC_RE.exec(spec);
  if (m) {
    return {
      repo: m[1],
      ref: /^[a-f0-9]{40}$/.test(commit) ? commit : m[2] || 'main',
      subdir: '',
    };
  }
  const repoUrl = typeof entry?.repository === 'string' ? entry.repository.trim() : '';
  const rm = GIT_SPEC_RE.exec(repoUrl);
  if (rm) {
    return {
      repo: rm[1],
      ref: /^[a-f0-9]{40}$/.test(commit) ? commit : 'main',
      subdir: '',
    };
  }
  throw new Error(`官方插件 ${entry?.id || 'unknown'} 缺少有效的 GitHub 仓库地址`);
}

async function fetchPluginFile(source, relFile, fetchImpl = globalThis.fetch) {
  const prefix = source.subdir ? `${source.subdir}/` : '';
  const candidates = [
    `https://raw.githubusercontent.com/${source.repo}/${encodeURIComponent(source.ref)}/${prefix}${relFile}`,
    `https://cdn.jsdelivr.net/gh/${source.repo}@${encodeURIComponent(source.ref)}/${prefix}${relFile}`,
  ];
  let lastErr;
  for (const url of candidates) {
    try {
      const buf = await fetchBuffer(url, MAX_FILE_BYTES, fetchImpl);
      return buf.toString('utf8');
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`下载文件 ${relFile} 失败：${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

async function fetchOneOfficialPlugin(entry, { outputDir, dryRun, fetchImpl = globalThis.fetch }) {
  const id = typeof entry?.id === 'string' ? entry.id.trim() : '';
  if (!id || !/^[a-z][a-z0-9-]{1,62}$/.test(id)) {
    throw new Error(`跳过非法插件 ID：${String(entry?.id)}`);
  }
  const source = parseOfficialSource(entry);
  const files = {};
  files['package.json'] = await fetchPluginFile(source, 'package.json', fetchImpl);
  files['prism-plugin.json'] = await fetchPluginFile(source, 'prism-plugin.json', fetchImpl);

  const pkg = JSON.parse(files['package.json']);
  const manifest = JSON.parse(files['prism-plugin.json']);
  if (manifest.id !== id) {
    throw new Error(`插件 ${id} 清单 id (${manifest.id}) 与注册表不一致`);
  }

  const declared = Array.isArray(entry.fileList) && entry.fileList.length
    ? entry.fileList
    : Array.isArray(pkg.files) && pkg.files.length
      ? pkg.files
      : ['prism-plugin.json'];

  const names = Array.from(new Set([...declared, 'package.json', 'prism-plugin.json'])).sort();
  if (names.length > 40 || !names.every(safeFile)) {
    throw new Error(`插件 ${id} 文件列表包含非法路径或超出数量上限`);
  }

  for (const name of names) {
    if (Object.hasOwn(files, name)) continue;
    files[name] = await fetchPluginFile(source, name, fetchImpl);
  }

  const actualSha = bundleDigest(names, files);
  const expectedSha = typeof entry.bundleSha256 === 'string' ? entry.bundleSha256.trim().toLowerCase() : '';
  if (expectedSha) {
    if (!/^[a-f0-9]{64}$/.test(expectedSha) || actualSha !== expectedSha) {
      throw new Error(
        `插件 ${id} bundleSha256 校验失败：期望 ${expectedSha || '无'}，实际 ${actualSha}`,
      );
    }
  }

  const targetDir = path.resolve(outputDir, id);
  if (!dryRun) {
    fs.mkdirSync(outputDir, { recursive: true });
    const stageDir = path.resolve(outputDir, `.tmp-${id}-${process.pid}-${Date.now()}`);
    fs.rmSync(stageDir, { recursive: true, force: true });
    try {
      for (const name of names) {
        const dest = path.resolve(stageDir, name);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, files[name], 'utf8');
      }
      fs.rmSync(targetDir, { recursive: true, force: true });
      fs.renameSync(stageDir, targetDir);
    } catch (err) {
      fs.rmSync(stageDir, { recursive: true, force: true });
      throw err;
    }
  }

  return {
    id,
    version: manifest.version || entry.version || '',
    fileCount: names.length,
    bundleSha256: actualSha,
    verifiedBundleSha: Boolean(expectedSha),
    targetDir,
  };
}

function printHelp() {
  console.log(`PrismGate 官方插件签名拉取器（Ed25519 + SHA-256）

用法：
  node scripts/fetch-official-plugins.mjs [outputDir] [pluginId] [--dry-run] [--help]

参数：
  outputDir   目标输出目录，默认 .cache/official-plugins
  pluginId    可选，仅拉取指定的官方插件 ID
  --dry-run   仅验证签名与哈希，不写入磁盘
  --help, -h  显示本帮助信息

环境变量：
  PRISMGATE_REGISTRY_URL         自定义注册表 JSON 地址（支持逗号分隔）
  PRISMGATE_REGISTRY_PUBLIC_KEY  自定义 Ed25519 公钥（PEM）`);
}

function parseCliArgs(argv) {
  let dryRun = false;
  let help = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg.startsWith('-')) throw new Error(`未知选项：${arg}`);
    else positional.push(arg);
  }
  return {
    help,
    dryRun,
    outputDir: path.resolve(positional[0] || '.cache/official-plugins'),
    pluginId: positional[1] ? positional[1].trim() : '',
  };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  const reg = await fetchVerifiedRegistry();
  console.log(
    `[fetch-official-plugins] 已验签官方注册表：${reg.sourceUrl} (keyId=${reg.keyId}, count=${reg.official.length})`,
  );

  const targets = opts.pluginId
    ? reg.official.filter((item) => item?.id === opts.pluginId)
    : reg.official;
  if (opts.pluginId && targets.length === 0) {
    throw new Error(`注册表中未找到官方插件：${opts.pluginId}`);
  }

  for (const entry of targets) {
    const res = await fetchOneOfficialPlugin(entry, {
      outputDir: opts.outputDir,
      dryRun: opts.dryRun,
    });
    const modeTag = opts.dryRun ? '[dry-run]' : '[written]';
    const shaTag = res.verifiedBundleSha ? 'sha256-verified' : 'sha256-computed';
    console.log(
      `${modeTag} ${res.id}@${res.version} (${res.fileCount} files, ${shaTag}=${res.bundleSha256.slice(0, 12)}...) -> ${res.targetDir}`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[fetch-official-plugins] 失败：', err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
