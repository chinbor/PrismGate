// 基于 git ls-files 与受控目录白名单生成独立源码树，自动包含新增受控源码并排除运行数据、账号与构建产物。
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALLOWED_ROOT_FILES = new Set([
  'package.json',
  'README.md',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'AGENTS.md',
  'PRODUCT.md',
  'ARCHITECTURE-PRINCIPLES.md',
  'ACCEPTANCE.md',
  'ROADMAP.md',
  'VERIFICATION.md',
  'CONTRIBUTING.md',
  'CHANGELOG.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'biome.json',
]);

const ALLOWED_DIR_PREFIXES = [
  'assets/',
  'config/',
  'desktop/',
  'docs/',
  'packages/gateway/',
  'packages/plugin-sdk/',
  'packages/ui/',
  'plugins/',
  'scripts/',
  'tests/',
];

const FORBIDDEN_DIR_SEGMENTS = new Set([
  'node_modules',
  'dist',
  'release',
  'build',
  'out',
  'runtime',
  'data',
  'coverage',
  'tmp',
  'temp',
  'cache',
  'profiles',
  'accounts',
  'backups',
  'logs',
  'plugin-data',
]);

const FORBIDDEN_EXTENSIONS = /\.(?:sqlite|sqlite3|db|db-wal|db-shm|log|key|pem|p12|pfx|crt|zip|tar|tgz|gz|exe|msi|dmg|asar|node|dll|so|dylib|env)$/i;
const FORBIDDEN_BASENAMES = /^(?:runtime\.json|accounts\.json|credentials\.json|cookies\.json|secrets\.json)$/i;

export function isAllowedSourcePath(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const rel = rawPath.replaceAll('\\', '/').trim();
  if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.includes('..')) return false;
  const segments = rel.split('/');
  if (segments.some((seg) => !seg || seg.startsWith('.'))) return false;
  const base = segments[segments.length - 1];
  if (FORBIDDEN_BASENAMES.test(base) || FORBIDDEN_EXTENSIONS.test(base)) return false;
  if (segments.length === 1) {
    return ALLOWED_ROOT_FILES.has(base);
  }
  const dirSegments = segments.slice(0, -1);
  if (dirSegments.some((seg) => FORBIDDEN_DIR_SEGMENTS.has(seg.toLowerCase()))) return false;
  return ALLOWED_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

export function listStageableFiles(root) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return output
    .split('\0')
    .filter(Boolean)
    .filter(isAllowedSourcePath)
    .sort();
}

export function stageSource(destDir, rootDir = resolve(import.meta.dirname, '..')) {
  if (!destDir) throw Error('请提供尚不存在的源码输出目录');
  const root = realpathSync(rootDir);
  const dest = resolve(destDir);
  mkdirSync(dest);
  const files = listStageableFiles(root);
  if (files.length === 0) throw Error('未发现可导出的受控源码文件');
  for (const rel of files) {
    const file = join(root, rel);
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) {
      throw Error('无效源文件 ' + rel);
    }
    const out = join(dest, rel);
    mkdirSync(dirname(out), { recursive: true });
    copyFileSync(file, out);
  }
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  stageSource(process.argv[2]);
}
