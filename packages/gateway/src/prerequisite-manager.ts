import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareSemver } from './changelog.js';
import { validatePrerequisites } from './code-bundle.js';

export type PrerequisiteInstallManager = 'pip' | 'npm' | 'uv';
export type PrerequisiteRegistryType = 'pypi' | 'npm';

export type PrerequisiteInstallSpec = {
  manager: PrerequisiteInstallManager;
  package: string;
};

export type PrerequisiteRegistrySpec = {
  type: PrerequisiteRegistryType;
  package: string;
};

export type PrerequisiteDecl = {
  kind: 'cli' | 'env';
  name: string;
  label?: string;
  hint?: string;
  command?: string;
  optional?: boolean;
  versionArgs?: string[];
  install?: PrerequisiteInstallSpec;
  registry?: PrerequisiteRegistrySpec;
  postInstallHint?: string;
};

export type ProbedPrerequisite = {
  kind: 'cli' | 'env';
  name: string;
  label: string;
  hint: string;
  command: string;
  optional: boolean;
  ok: boolean;
  executablePath: string | null;
  installedVersion: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  canInstall: boolean;
  installManager: PrerequisiteInstallManager | null;
  installPackage: string | null;
  postInstallHint: string;
};

export type InstallPrerequisiteResult = {
  ok: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  hasUpdate: boolean;
  output: string;
  error: string;
  item: ProbedPrerequisite;
};

export type ExecFileCallback = (
  error: Error | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
) => void;

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    shell?: boolean;
    windowsHide?: boolean;
    windowsVerbatimArguments?: boolean;
    timeout?: number;
    maxBuffer?: number;
    env?: NodeJS.ProcessEnv;
  },
  callback: ExecFileCallback,
) => unknown;

const CLI_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const VERSION_ARG_RE = /^[A-Za-z0-9._:/-]{1,40}$/;
const SAFE_WIN_CMD_ARG_RE = /^[A-Za-z0-9._:/@+-]{1,180}$/;
const WIN_CMD_UNSAFE_PATH_RE = /["%&|<>^!\r\n]/;
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const SEMVER_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;
const MAX_OUTPUT_CHARS = 4000;
const REGISTRY_TIMEOUT_MS = 6000;
const VERSION_TIMEOUT_MS = 3000;
const INSTALL_TIMEOUT_MS = 180_000;
const INSTALL_MAX_BUFFER = 4 * 1024 * 1024;

function isSafeFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function isWindowsStoreStub(filePath: string): boolean {
  return process.platform === 'win32' && /\\Microsoft\\WindowsApps\\/i.test(filePath);
}

function listSubdirs(parent: string, pattern: RegExp): string[] {
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && pattern.test(entry.name))
      .map((entry) => path.join(parent, entry.name))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function defaultExtraSearchDirs(): string[] {
  const dirs: string[] = [];
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || (home ? path.join(home, 'AppData', 'Roaming') : '');
    const localAppData = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '');
    const userProfile = process.env.USERPROFILE || home;
    if (appData) {
      dirs.push(path.join(appData, 'npm'));
      for (const pyDir of listSubdirs(path.join(appData, 'Python'), /^Python\d+/i)) {
        dirs.push(path.join(pyDir, 'Scripts'));
      }
    }
    if (localAppData) {
      for (const pyDir of listSubdirs(path.join(localAppData, 'Programs', 'Python'), /^Python\d+/i)) {
        dirs.push(path.join(pyDir, 'Scripts'));
        dirs.push(pyDir);
      }
      for (const storeDir of listSubdirs(
        path.join(localAppData, 'Packages'),
        /^PythonSoftwareFoundation\.Python\./i,
      )) {
        const localPkgs = path.join(storeDir, 'LocalCache', 'local-packages');
        for (const pyDir of listSubdirs(localPkgs, /^Python\d+/i)) {
          dirs.push(path.join(pyDir, 'Scripts'));
        }
      }
    }
    if (userProfile) {
      dirs.push(path.join(userProfile, '.local', 'bin'));
      dirs.push(path.join(userProfile, '.cargo', 'bin'));
    }
  } else {
    if (home) {
      dirs.push(path.join(home, '.local', 'bin'));
      dirs.push(path.join(home, '.cargo', 'bin'));
    }
    dirs.push('/usr/local/bin', '/opt/homebrew/bin');
  }
  return Array.from(new Set(dirs.filter(Boolean)));
}

function resolveCandidateInDir(dir: string, name: string): string | null {
  const candidates =
    process.platform === 'win32'
      ? path.extname(name)
        ? [name]
        : [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name];
  for (const filename of candidates) {
    const fullPath = path.join(dir, filename);
    if (isSafeFile(fullPath) && !isWindowsStoreStub(fullPath)) return fullPath;
  }
  return null;
}

export function findCliExecutable(name: string, extraPaths: string[] = []): string | null {
  if (typeof name !== 'string' || !CLI_NAME_RE.test(name)) return null;
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const stdout = execFileSync(finder, [name], {
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    });
    const lines = String(stdout || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const validLines = lines.filter((line) => isSafeFile(line) && !isWindowsStoreStub(line));
    if (validLines.length > 0) {
      if (process.platform === 'win32') {
        const preferred =
          validLines.find((line) => /\.exe$/i.test(line)) ||
          validLines.find((line) => /\.(?:cmd|bat)$/i.test(line)) ||
          validLines[0];
        return preferred;
      }
      return validLines[0];
    }
  } catch {
    // PATH 中未命中时回退至常见用户目录扫描
  }

  const dirs = [...extraPaths.filter((p) => typeof p === 'string' && p.trim()), ...defaultExtraSearchDirs()];
  for (const dir of dirs) {
    const found = resolveCandidateInDir(dir, name);
    if (found) return found;
  }
  return null;
}

function sanitizeVersionArgs(versionArgs?: string[]): string[] {
  if (!Array.isArray(versionArgs) || !versionArgs.length) return ['--version'];
  if (
    versionArgs.length > 4 ||
    !versionArgs.every((arg) => typeof arg === 'string' && VERSION_ARG_RE.test(arg))
  ) {
    return ['--version'];
  }
  return [...versionArgs];
}

function wrapWinCmd(
  executable: string,
  args: string[],
): { file: string; args: string[]; windowsVerbatimArguments: true } {
  if (WIN_CMD_UNSAFE_PATH_RE.test(executable)) {
    throw Error('可执行文件路径包含不安全字符');
  }
  if (!args.every((arg) => SAFE_WIN_CMD_ARG_RE.test(arg))) {
    throw Error('命令参数包含不安全字符');
  }
  // cmd.exe /d /s /c 会剥离最外层一对引号，需用 ""path" arg1 arg2" 才能兼容带空格或括号的路径。
  const commandLine = `""${executable}"${args.length ? ` ${args.join(' ')}` : ''}"`;
  return {
    file: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', commandLine],
    windowsVerbatimArguments: true,
  };
}

export function detectCliVersion(executable: string, versionArgs?: string[]): string | null {
  if (typeof executable !== 'string' || !executable.trim()) return null;
  const args = sanitizeVersionArgs(versionArgs);
  const isWinCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executable);
  try {
    const wrapped = isWinCmd ? wrapWinCmd(executable, args) : null;
    const raw = execFileSync(wrapped ? wrapped.file : executable, wrapped ? wrapped.args : args, {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: VERSION_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      ...(wrapped ? { windowsVerbatimArguments: wrapped.windowsVerbatimArguments } : {}),
    });
    const match = SEMVER_EXTRACT_RE.exec(String(raw || ''));
    return match ? match[1] : null;
  } catch (err: any) {
    const combined = `${String(err?.stdout || '')}\n${String(err?.stderr || '')}`;
    const match = SEMVER_EXTRACT_RE.exec(combined);
    return match ? match[1] : null;
  }
}

export async function fetchLatestPackageVersion(
  registry: PrerequisiteRegistrySpec,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<string | null> {
  if (!registry || typeof registry !== 'object') return null;
  const { type, package: pkg } = registry;
  if (type !== 'pypi' && type !== 'npm') return null;
  if (typeof pkg !== 'string' || pkg.includes('..') || !PACKAGE_NAME_RE.test(pkg)) return null;

  const url =
    type === 'pypi'
      ? `https://pypi.org/pypi/${pkg}/json`
      : `https://registry.npmjs.org/${pkg}/latest`;

  try {
    const res = await fetchImpl(url, {
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
      headers: {
        accept: 'application/json',
        'user-agent': 'PrismGate',
      },
    });
    if (!res.ok) return null;
    const data: any = await res.json();
    const version = type === 'pypi' ? data?.info?.version : data?.version;
    if (typeof version !== 'string') return null;
    const trimmed = version.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

export type ProbePrerequisitesOptions = {
  checkLatest?: boolean;
  fetchImpl?: typeof fetch;
  extraPaths?: string[];
  findExecutableImpl?: (name: string, extraPaths?: string[]) => string | null;
  detectVersionImpl?: (executable: string, versionArgs?: string[]) => string | null;
};

function detectPackageManagerVersion(
  install: PrerequisiteInstallSpec | undefined,
  findExe: (name: string, extraPaths?: string[]) => string | null,
  extraPaths?: string[],
): string | null {
  if (!install || typeof install.package !== 'string' || !PACKAGE_NAME_RE.test(install.package)) return null;
  const pkg = install.package;
  try {
    if (install.manager === 'pip') {
      const py = findExe('python', extraPaths) || findExe('python3', extraPaths) || findExe('py', extraPaths);
      const pipBin = !py ? findExe('pip', extraPaths) || findExe('pip3', extraPaths) : null;
      if (!py && !pipBin) return null;
      const file = py || pipBin!;
      const args = py ? ['-m', 'pip', 'show', pkg] : ['show', pkg];
      const out = execFileSync(file, args, {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: VERSION_TIMEOUT_MS,
      });
      const match = /^Version:\s*([^\r\n]+)/im.exec(String(out || ''));
      return match ? match[1].trim() : null;
    }
    if (install.manager === 'npm') {
      const npmCli = findNpmCliJs();
      if (npmCli) {
        const out = execFileSync(process.execPath, [npmCli, 'list', '-g', pkg, '--depth=0', '--json'], {
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: VERSION_TIMEOUT_MS,
        });
        const parsed = JSON.parse(String(out || '{}'));
        const ver = parsed?.dependencies?.[pkg]?.version;
        return typeof ver === 'string' && ver.trim() ? ver.trim() : null;
      }
    }
    if (install.manager === 'uv') {
      const uv = findExe('uv', extraPaths);
      if (!uv) return null;
      const out = execFileSync(uv, ['tool', 'list'], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: VERSION_TIMEOUT_MS,
      });
      const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`^${escaped}\\s+v?([0-9]+\\.[0-9]+[^\\s]*)`, 'im').exec(String(out || ''));
      return match ? match[1].trim() : null;
    }
  } catch {
    return null;
  }
  return null;
}

export async function probePrerequisites(
  list: PrerequisiteDecl[],
  opts: ProbePrerequisitesOptions = {},
): Promise<ProbedPrerequisite[]> {
  if (!Array.isArray(list) || !list.length) return [];
  const findExe = opts.findExecutableImpl || findCliExecutable;
  const detectVer = opts.detectVersionImpl || detectCliVersion;
  const shouldCheckLatest = Boolean(opts.checkLatest);

  return Promise.all(
    list.map(async (item): Promise<ProbedPrerequisite> => {
      let ok = false;
      let executablePath: string | null = null;
      let installedVersion: string | null = null;

      if (item.kind === 'cli' && typeof item.name === 'string') {
        executablePath = findExe(item.name, opts.extraPaths);
        ok = Boolean(executablePath);
        if (executablePath) {
          installedVersion = detectVer(executablePath, item.versionArgs);
          if (!installedVersion && !opts.detectVersionImpl && item.install) {
            installedVersion = detectPackageManagerVersion(item.install, findExe, opts.extraPaths);
          }
        }
      } else if (item.kind === 'env' && typeof item.name === 'string') {
        ok = Boolean(process.env[item.name]?.trim());
      }

      const latestVersion =
        shouldCheckLatest && item.kind === 'cli' && item.registry
          ? await fetchLatestPackageVersion(item.registry, opts.fetchImpl)
          : null;

      const hasUpdate = Boolean(
        installedVersion && latestVersion && compareSemver(latestVersion, installedVersion) > 0,
      );

      return {
        kind: item.kind,
        name: item.name,
        label: item.label || item.name,
        hint: item.hint || '',
        command: item.command || '',
        optional: Boolean(item.optional),
        ok,
        executablePath,
        installedVersion,
        latestVersion,
        hasUpdate,
        canInstall: Boolean(item.install),
        installManager: item.install?.manager ?? null,
        installPackage: item.install?.package ?? null,
        postInstallHint: item.postInstallHint || '',
      };
    }),
  );
}

function truncateTail(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

function findNpmCliJs(): string | null {
  const execDir = path.dirname(process.execPath);
  const candidates = [
    path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (isSafeFile(candidate)) return candidate;
  }
  return null;
}

type ResolvedInstallCommand = {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
};

function resolveInstallCommand(
  install: PrerequisiteInstallSpec,
  upgrade: boolean,
  extraPaths: string[],
  customExecFile: boolean,
): ResolvedInstallCommand {
  const pkg = install.package;
  switch (install.manager) {
    case 'pip': {
      const pyCandidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
      for (const pyName of pyCandidates) {
        const exe = findCliExecutable(pyName, extraPaths);
        if (exe) {
          return {
            file: exe,
            args: ['-m', 'pip', 'install', ...(upgrade ? ['--upgrade'] : []), pkg],
          };
        }
      }
      const pipCandidates = process.platform === 'win32' ? ['pip', 'pip3'] : ['pip3', 'pip'];
      for (const pipName of pipCandidates) {
        const exe = findCliExecutable(pipName, extraPaths);
        if (exe) {
          return {
            file: exe,
            args: ['install', ...(upgrade ? ['--upgrade'] : []), pkg],
          };
        }
      }
      return {
        file: process.platform === 'win32' ? 'python' : 'python3',
        args: ['-m', 'pip', 'install', ...(upgrade ? ['--upgrade'] : []), pkg],
      };
    }
    case 'npm': {
      const spec = upgrade ? `${pkg}@latest` : pkg;
      const npmCliJs = findNpmCliJs();
      if (npmCliJs && !customExecFile) {
        return {
          file: process.execPath,
          args: [npmCliJs, 'install', '-g', spec],
          env: {
            ...process.env,
            ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          },
        };
      }
      const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const npmExe = findCliExecutable(npmName, extraPaths) || findCliExecutable('npm', extraPaths) || npmName;
      if (!customExecFile && process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(npmExe)) {
        return wrapWinCmd(npmExe, ['install', '-g', spec]);
      }
      return {
        file: npmExe,
        args: ['install', '-g', spec],
      };
    }
    case 'uv': {
      const uvExe = findCliExecutable('uv', extraPaths) || 'uv';
      return {
        file: uvExe,
        args: ['tool', upgrade ? 'upgrade' : 'install', pkg],
      };
    }
    default:
      throw Error('不支持的包管理器');
  }
}

export type InstallPrerequisiteOptions = {
  upgrade?: boolean;
  execFileImpl?: ExecFileFn;
  fetchImpl?: typeof fetch;
  checkLatest?: boolean;
  extraPaths?: string[];
  findExecutableImpl?: (name: string, extraPaths?: string[]) => string | null;
  detectVersionImpl?: (executable: string, versionArgs?: string[]) => string | null;
};

export async function installPrerequisite(
  rawItem: PrerequisiteDecl,
  opts: InstallPrerequisiteOptions = {},
): Promise<InstallPrerequisiteResult> {
  const validated = validatePrerequisites([rawItem]) as PrerequisiteDecl[] | undefined;
  const item = validated?.[0];
  if (!item || item.kind !== 'cli' || !item.install) {
    throw Error('该依赖未声明有效的自动安装方式');
  }

  const upgrade = Boolean(opts.upgrade);
  const customExecFile = typeof opts.execFileImpl === 'function';
  const execFn: ExecFileFn = opts.execFileImpl || (execFile as unknown as ExecFileFn);
  const cmd = resolveInstallCommand(item.install, upgrade, opts.extraPaths || [], customExecFile);

  const execOutcome = await new Promise<{ output: string; error: string }>((resolve) => {
    try {
      execFn(
        cmd.file,
        cmd.args,
        {
          shell: false,
          windowsHide: true,
          timeout: INSTALL_TIMEOUT_MS,
          maxBuffer: INSTALL_MAX_BUFFER,
          ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
          ...(cmd.env ? { env: cmd.env } : {}),
        },
        (err, stdout, stderr) => {
          const combined = [String(stdout || ''), String(stderr || '')]
            .filter((part) => part.trim())
            .join('\n')
            .trim();
          if (err) {
            const detail = err.message ? err.message.split(/\r?\n/)[0].slice(0, 240) : '';
            resolve({
              output: truncateTail(combined),
              error: detail ? `执行安装命令失败：${detail}` : '执行安装命令失败',
            });
            return;
          }
          resolve({
            output: truncateTail(combined),
            error: '',
          });
        },
      );
    } catch (err: any) {
      const detail = err?.message ? String(err.message).split(/\r?\n/)[0].slice(0, 240) : '';
      resolve({
        output: '',
        error: detail ? `无法启动包管理器：${detail}` : '无法启动包管理器',
      });
    }
  });

  const [probed] = await probePrerequisites([item], {
    checkLatest: Boolean(opts.checkLatest),
    fetchImpl: opts.fetchImpl,
    extraPaths: opts.extraPaths,
    findExecutableImpl: opts.findExecutableImpl,
    detectVersionImpl: opts.detectVersionImpl,
  });

  const ok = !execOutcome.error && probed.ok;
  const error =
    execOutcome.error ||
    (probed.ok ? '' : `安装命令已执行，但未检测到 ${item.name} 可执行文件，请检查 PATH 或重启应用后重试`);

  return {
    ok,
    installedVersion: probed.installedVersion,
    latestVersion: probed.latestVersion,
    hasUpdate: probed.hasUpdate,
    output: execOutcome.output,
    error,
    item: probed,
  };
}
