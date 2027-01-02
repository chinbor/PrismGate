import {
  type AppUpdateStatus,
  buildWindowsApplyScript,
  checkForAppUpdate,
  computeFileSha256,
  downloadAppUpdate,
  getAppVersion,
  listMcpClientsUsingRuntimeNode,
} from '../../packages/gateway/src/app-updater.js';
import { codeFiles, staticFiles } from '../../packages/gateway/src/code-bundle.js';
import { webProfiles } from './profiles.js';
import { installTray } from './tray.js';
import {
  isPidAlive,
  pingRuntime as pingRuntimeAt,
  stopVerifiedBackend,
} from './backend-control.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

function detectNodeStdioTgz(raw: Buffer): boolean {
  try {
    const buf = gunzipSync(raw, { maxOutputLength: 8388608 });
    let offset = 0;
    let pkgText = '';
    let manifestText = '';
    while (offset + 512 <= buf.length) {
      const header = buf.subarray(offset, offset + 512);
      if (header.every((b) => b === 0)) break;
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
      const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
      const fullPath = (prefix ? `${prefix}/${name}` : name).replace(/^\.\//, '');
      const sizeOctal = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim();
      const size = Number.parseInt(sizeOctal || '0', 8);
      if (!Number.isFinite(size) || size < 0) break;
      const typeFlag = header[156];
      const dataStart = offset + 512;
      const dataEnd = dataStart + size;
      if (dataEnd > buf.length) break;
      const isFile = typeFlag === 0 || typeFlag === 48; // '\0' or '0'
      if (isFile && size <= 262144) {
        if (fullPath === 'package/package.json') pkgText = buf.subarray(dataStart, dataEnd).toString('utf8');
        else if (fullPath === 'package/prism-plugin.json')
          manifestText = buf.subarray(dataStart, dataEnd).toString('utf8');
      }
      offset = dataStart + Math.ceil(size / 512) * 512;
    }
    if (manifestText) {
      const m = JSON.parse(manifestText);
      if (m?.protocol === 'node-stdio' || m?.adapter === 'node-stdio') return true;
    }
    if (pkgText) {
      const p = JSON.parse(pkgText);
      if (p?.prism?.runtime === 'node-stdio') return true;
    }
  } catch {}
  return false;
}
const portableRoot = path.resolve(__dirname, '../..');
if (app.isPackaged) {
  const profile = path.join(portableRoot, 'data', 'desktop');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
}
const home = process.env.PRISMGATE_NEXT_HOME || path.join(app.getPath('userData'), 'service');
const entry = pathToFileURL(path.join(__dirname, 'index.html')).href;
let win: BrowserWindow | undefined;
let trayCtrl: { applySettings: (opts: { enableTray: boolean; closeToBackground: boolean }) => void } | undefined;

const APP_UPDATE_CACHE_TTL_MS = 10 * 60 * 1000;
const portableExePath = path.join(portableRoot, 'PrismGate.exe');
const portableResourcesApp = path.join(portableRoot, 'resources', 'app');

function isPortablePackaged(): boolean {
  return (
    process.platform === 'win32' &&
    app.isPackaged &&
    fs.existsSync(portableExePath) &&
    fs.existsSync(portableResourcesApp)
  );
}

function getCurrentDesktopVersion(): string {
  const fromEnv = process.env.PRISMGATE_APP_VERSION?.trim();
  if (fromEnv) return getAppVersion({ currentVersion: fromEnv });
  const electronVer = typeof app.getVersion === 'function' ? app.getVersion() : '';
  if (electronVer) {
    try {
      return getAppVersion({ currentVersion: electronVer });
    } catch {}
  }
  return getAppVersion({ baseDir: portableRoot });
}

async function pingRuntime(): Promise<{ ok: boolean; version: string; pid: number }> {
  return pingRuntimeAt(home);
}

async function stopBackendService(opts?: { ifIdle?: boolean }): Promise<{ pid: number; busy: number }> {
  return stopVerifiedBackend(home, opts);
}

function updateResultPath(): string {
  return path.join(portableRoot, 'data', 'apply-update-result.json');
}

function consumeUpdateResult() {
  const candidates = [
    updateResultPath(),
    path.join(app.getPath('userData'), 'updates', 'apply-update-result.json'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.unlinkSync(file);
      if (parsed?.ok === false) {
        appUpdateState.lastApplyError = typeof parsed.message === 'string' ? parsed.message : '上次更新失败';
        appUpdateState.lastApplyLogPath = typeof parsed.logPath === 'string' ? parsed.logPath : '';
        appUpdateState.error = appUpdateState.lastApplyError;
        appUpdateState.status = 'error';
      }
      return;
    } catch {}
  }
}

type DesktopAppUpdateState = {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseName: string;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string;
  assetName: string;
  assetUrl: string;
  assetSize: number;
  sha256SumsUrl: string;
  checksumAvailable: boolean;
  verified: boolean;
  canAutoApply: boolean;
  status: AppUpdateStatus;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  downloadPath: string;
  downloadedSha256: string;
  checkedAt: number;
  error: string;
  lastApplyError: string;
  lastApplyLogPath: string;
};

const appUpdateState: DesktopAppUpdateState = {
  currentVersion: getCurrentDesktopVersion(),
  latestVersion: '',
  hasUpdate: false,
  releaseName: '',
  releaseUrl: '',
  releaseNotes: '',
  publishedAt: '',
  assetName: '',
  assetUrl: '',
  assetSize: 0,
  sha256SumsUrl: '',
  checksumAvailable: false,
  verified: false,
  canAutoApply: isPortablePackaged(),
  status: 'idle',
  percent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  downloadPath: '',
  downloadedSha256: '',
  checkedAt: 0,
  error: '',
  lastApplyError: '',
  lastApplyLogPath: '',
};

let appUpdateDownloadPromise: Promise<void> | null = null;

function getPublicAppUpdateState() {
  return {
    currentVersion: appUpdateState.currentVersion,
    latestVersion: appUpdateState.latestVersion,
    hasUpdate: appUpdateState.hasUpdate,
    releaseName: appUpdateState.releaseName,
    releaseUrl: appUpdateState.releaseUrl,
    releaseNotes: appUpdateState.releaseNotes,
    publishedAt: appUpdateState.publishedAt,
    assetName: appUpdateState.assetName,
    assetSize: appUpdateState.assetSize,
    checksumAvailable: appUpdateState.checksumAvailable,
    verified: appUpdateState.verified,
    canAutoApply: appUpdateState.canAutoApply,
    status: appUpdateState.status,
    percent: appUpdateState.percent,
    downloadedBytes: appUpdateState.downloadedBytes,
    totalBytes: appUpdateState.totalBytes,
    downloadPath: appUpdateState.downloadPath,
    error: appUpdateState.error,
    lastApplyError: appUpdateState.lastApplyError,
    lastApplyLogPath: appUpdateState.lastApplyLogPath,
  };
}

async function handleAppUpdateCheck(args?: { force?: boolean }) {
  const force = Boolean(args?.force);
  appUpdateState.currentVersion = getCurrentDesktopVersion();
  appUpdateState.canAutoApply = isPortablePackaged();

  if (appUpdateDownloadPromise) {
    return { data: getPublicAppUpdateState() };
  }

  if (
    !force &&
    appUpdateState.checkedAt > 0 &&
    Date.now() - appUpdateState.checkedAt < APP_UPDATE_CACHE_TTL_MS &&
    appUpdateState.status !== 'error'
  ) {
    return { data: getPublicAppUpdateState() };
  }

  if (process.env.NODE_ENV === 'test' && !process.env.PRISMGATE_RELEASE_API_URL) {
    appUpdateState.checkedAt = Date.now();
    appUpdateState.hasUpdate = false;
    appUpdateState.status = 'up-to-date';
    appUpdateState.error = '';
    return { data: getPublicAppUpdateState() };
  }

  appUpdateState.status = 'checking';
  appUpdateState.error = '';
  try {
    const res = await checkForAppUpdate({ currentVersion: appUpdateState.currentVersion });
    const sameDownloadedVersion =
      appUpdateState.latestVersion === res.latestVersion &&
      appUpdateState.downloadPath &&
      fs.existsSync(appUpdateState.downloadPath);

    appUpdateState.currentVersion = res.currentVersion;
    appUpdateState.latestVersion = res.latestVersion;
    appUpdateState.hasUpdate = res.hasUpdate;
    appUpdateState.releaseName = res.releaseName;
    appUpdateState.releaseUrl = res.releaseUrl;
    appUpdateState.releaseNotes = res.releaseNotes;
    appUpdateState.publishedAt = res.publishedAt;
    appUpdateState.assetName = res.assetName;
    appUpdateState.assetUrl = res.assetUrl;
    appUpdateState.assetSize = res.assetSize;
    appUpdateState.sha256SumsUrl = res.sha256SumsUrl;
    appUpdateState.checksumAvailable = Boolean(res.checksumAvailable && res.sha256SumsUrl);
    appUpdateState.canAutoApply =
      isPortablePackaged() && Boolean(res.assetName) && appUpdateState.checksumAvailable;
    appUpdateState.checkedAt = Date.now();
    appUpdateState.error = '';

    if (!sameDownloadedVersion) {
      appUpdateState.percent = 0;
      appUpdateState.downloadedBytes = 0;
      appUpdateState.totalBytes = res.assetSize;
      appUpdateState.downloadPath = '';
      appUpdateState.downloadedSha256 = '';
      appUpdateState.verified = false;
      appUpdateState.status = res.hasUpdate ? 'available' : 'up-to-date';
    } else {
      appUpdateState.status = res.hasUpdate && appUpdateState.verified ? 'ready' : res.hasUpdate ? 'available' : 'up-to-date';
    }
    return { data: getPublicAppUpdateState() };
  } catch (err) {
    appUpdateState.status = 'error';
    appUpdateState.error = err instanceof Error ? err.message : '检查更新失败';
    return { data: getPublicAppUpdateState() };
  }
}

function handleAppUpdateDownload() {
  if (appUpdateDownloadPromise) {
    return { data: getPublicAppUpdateState() };
  }
  if (!appUpdateState.hasUpdate || !appUpdateState.assetUrl || !appUpdateState.assetName) {
    return { error: '当前没有可下载的更新包' };
  }
  if (!appUpdateState.sha256SumsUrl) {
    return { error: '缺少 SHA256SUMS.txt，已禁止自动应用更新' };
  }

  appUpdateState.status = 'downloading';
  appUpdateState.percent = 0;
  appUpdateState.downloadedBytes = 0;
  appUpdateState.totalBytes = appUpdateState.assetSize;
  appUpdateState.downloadPath = '';
  appUpdateState.downloadedSha256 = '';
  appUpdateState.verified = false;
  appUpdateState.error = '';

  const updatesDir = path.join(app.getPath('userData'), 'updates');
  appUpdateDownloadPromise = downloadAppUpdate({
    version: appUpdateState.latestVersion,
    assetName: appUpdateState.assetName,
    assetUrl: appUpdateState.assetUrl,
    assetSize: appUpdateState.assetSize,
    sha256SumsUrl: appUpdateState.sha256SumsUrl || undefined,
    updatesDir,
    onProgress: (progress) => {
      appUpdateState.status = progress.state;
      appUpdateState.percent = progress.percent;
      appUpdateState.downloadedBytes = progress.downloadedBytes;
      appUpdateState.totalBytes = progress.totalBytes;
    },
  })
    .then((result) => {
      if (!result.verified) {
        throw new Error('更新包未通过 SHA-256 校验，已禁止自动应用');
      }
      appUpdateState.status = 'ready';
      appUpdateState.percent = 100;
      appUpdateState.downloadedBytes = result.bytes;
      appUpdateState.totalBytes = result.bytes;
      appUpdateState.downloadPath = result.filePath;
      appUpdateState.downloadedSha256 = result.sha256;
      appUpdateState.verified = true;
      appUpdateState.error = '';
    })
    .catch((err) => {
      appUpdateState.status = 'error';
      appUpdateState.downloadPath = '';
      appUpdateState.downloadedSha256 = '';
      appUpdateState.verified = false;
      appUpdateState.error = err instanceof Error ? err.message : '更新包下载失败';
    })
    .finally(() => {
      appUpdateDownloadPromise = null;
    });

  return { data: getPublicAppUpdateState() };
}

async function handleAppUpdateApply() {
  if (!appUpdateState.downloadPath || !fs.existsSync(appUpdateState.downloadPath)) {
    return { error: '未找到已下载的更新包，请先重新下载' };
  }

  if (!isPortablePackaged()) {
    shell.showItemInFolder(appUpdateState.downloadPath);
    return {
      data: {
        mode: 'source',
        downloadPath: appUpdateState.downloadPath,
        message: '当前为源码开发模式，已打开更新包目录；也可执行 git pull && npm run build 更新。',
      },
    };
  }

  if (!appUpdateState.verified || !appUpdateState.downloadedSha256 || !appUpdateState.sha256SumsUrl) {
    return { error: '缺少有效的 SHA-256 校验记录，已禁止自动应用更新' };
  }
  const actualSha = await computeFileSha256(appUpdateState.downloadPath);
  if (actualSha !== appUpdateState.downloadedSha256.toLowerCase()) {
    return { error: '更新包 SHA-256 校验不匹配，已中止更新，请重新下载' };
  }

  const mcpClients = listMcpClientsUsingRuntimeNode(portableRoot);
  if (mcpClients.length) {
    return { error: '检测到 MCP 客户端正在使用安装目录中的 runtime\\node.exe，请先关闭对应的 MCP 客户端后再更新' };
  }

  const stopped = await stopBackendService({ ifIdle: true });
  if (stopped.busy > 0) {
    return { error: `还有 ${stopped.busy} 个请求正在执行，请完成后再更新` };
  }
  const backendPid = stopped.pid;
  if (backendPid > 0 && isPidAlive(backendPid)) {
    await ready().catch(() => {});
    return { error: '后台服务未能退出，已中止更新' };
  }

  const scriptText = buildWindowsApplyScript({
    pid: process.pid,
    backendPid: backendPid || undefined,
    zipPath: appUpdateState.downloadPath,
    installDir: portableRoot,
    exePath: portableExePath,
    logPath: path.join(portableRoot, 'data', 'apply-update.log'),
  });
  const scriptPath = path.join(path.dirname(appUpdateState.downloadPath), 'apply-update.ps1');
  fs.writeFileSync(scriptPath, '\uFEFF' + scriptText, 'utf8');

  appUpdateState.status = 'applying';
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();

  setTimeout(() => app.quit(), 200);
  return {
    data: {
      mode: 'portable',
      scriptPath,
      message: '正在退出当前应用并安装更新…',
    },
  };
}

function applyAutoLaunch(openAtLogin: boolean) {
  if (process.env.NODE_ENV === 'test') return;
  app.setLoginItemSettings({ openAtLogin: Boolean(openAtLogin) });
}

function readDesktopSettings(raw: any) {
  return {
    enableTray: raw?.enableTray !== false,
    closeToBackground: raw?.closeToBackground !== false,
    autoLaunch: raw?.autoLaunch === true,
  };
}

async function applyDesktopSettings(raw?: any) {
  const settings = readDesktopSettings(raw ?? (await call('catalog').catch(() => null))?.data?.settings);
  trayCtrl?.applySettings({
    enableTray: settings.enableTray,
    closeToBackground: settings.closeToBackground,
  });
  applyAutoLaunch(settings.autoLaunch);
}

function readWebProfiles(): { id: string; product: string }[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'web-profiles.json'), 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p) => p && typeof p.id === 'string' && p.id && typeof p.product === 'string' && p.product,
    );
  } catch {
    return [];
  }
}

function logDirBytes() {
  const dir = path.join(home, 'logs');
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.log')) continue;
    try {
      const stat = fs.lstatSync(path.join(dir, name));
      if (stat.isFile()) total += stat.size;
    } catch {}
  }
  return total;
}

async function collectCacheStats() {
  const profiles = readWebProfiles();
  let browserCacheBytes = await session.defaultSession.getCacheSize();
  for (const profile of profiles) {
    browserCacheBytes += await session.fromPartition('persist:pg-' + profile.product + '-' + profile.id).getCacheSize();
  }
  const logBytes = logDirBytes();
  return {
    browserCacheBytes,
    logBytes,
    totalBytes: browserCacheBytes + logBytes,
    profileCount: profiles.length,
  };
}

async function clearLocalCache(args?: { includeLogs?: boolean }) {
  const before = await collectCacheStats();
  await session.defaultSession.clearCache();
  for (const profile of readWebProfiles()) {
    await session.fromPartition('persist:pg-' + profile.product + '-' + profile.id).clearCache();
  }
  if (args?.includeLogs) {
    const dir = path.join(home, 'logs');
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.log')) continue;
        const full = path.join(dir, name);
        try {
          if (fs.lstatSync(full).isFile()) fs.unlinkSync(full);
        } catch {}
      }
    }
  }
  const stats = await collectCacheStats();
  return {
    ...stats,
    freedBytes: Math.max(0, before.totalBytes - stats.totalBytes),
  };
}

async function call(action: string, args: unknown = {}) {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('服务端口无效');
  const r = await fetch('http://127.0.0.1:' + port + '/rpc', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args }),
    redirect: 'error',
    signal: AbortSignal.timeout(action === 'ping' ? 1500 : action === 'shutdown' ? 20000 : 180000),
  });
  return (await r.json()) as any;
}
async function pingBackend(): Promise<{ ok: boolean; version: string; pid: number }> {
  return pingRuntime();
}

async function ready() {
  const expectedVersion = getCurrentDesktopVersion();
  const existing = await pingBackend();
  if (existing.ok && existing.version === expectedVersion) return;
  if (existing.ok) await stopBackendService();

  const child = spawn(
    app.isPackaged ? path.join(portableRoot, 'runtime/node.exe') : process.env.npm_node_execpath || 'node',
    [path.join(__dirname, 'service.cjs')],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        NODE_ENV: app.isPackaged ? 'production' : process.env.NODE_ENV,
        PRISMGATE_NEXT_HOME: home,
        PRISMGATE_USER_DATA_DIR: app.getPath('userData'),
        PRISMGATE_APP_VERSION: expectedVersion,
      },
    },
  );
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 96; i++) {
    await sleep(125);
    const ping = await pingBackend();
    if (ping.ok && ping.version === expectedVersion) return;
  }
  throw Error('未能连接独立后台');
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  });
  app
    .whenReady()
    .then(async () => {
      await ready();
      consumeUpdateResult();
      if (process.argv.includes('--no-window')) return;
      session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
      win = new BrowserWindow({
        show: false,
        width: 1220,
        height: 810,
        minWidth: 760,
        minHeight: 580,
        autoHideMenuBar: true,
        titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
        ...(process.platform !== 'darwin'
          ? {
              titleBarOverlay: {
                color: '#00000000',
                symbolColor: '#a1a1aa',
                height: 46,
              },
            }
          : {}),
        backgroundColor: '#09090b',
        icon: path.join(__dirname, '../../assets/logo.png'),
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      let initialLoadComplete = false;
      if (process.env.PRISMGATE_DEV === '1') {
        let reloadTimer: NodeJS.Timeout | undefined;
        try {
          fs.watch(__dirname, (_evt, filename) => {
            if (!initialLoadComplete || !filename || !['view.js', 'view.css', 'index.html'].includes(String(filename))) return;
            if (reloadTimer) clearTimeout(reloadTimer);
            reloadTimer = setTimeout(() => {
              if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
            }, 120);
          });
        } catch {}
      }
      const initialCatalog = await call('catalog').catch(() => null);
      const initialSettings = readDesktopSettings(initialCatalog?.data?.settings);
      trayCtrl = installTray(win, call, initialSettings);
      applyAutoLaunch(initialSettings.autoLaunch);
      const profiles = webProfiles(home, call, (product, state) => {
        if (win && !win.isDestroyed()) win.webContents.send('login-state', product, state);
      });
      ipcMain.handle('gate', async (event, action, args) => {
        if (event.senderFrame !== win?.webContents.mainFrame || event.senderFrame?.url !== entry)
          return { error: '来源无效' };
        try {
          if (
            [
              'profiles',
              'addProfile',
              'quickAddProfile',
              'openProfile',
              'openProfileGuide',
              'syncProfile',
              'removeProfile',
              'keepaliveNow',
            ].includes(action)
          )
            return await profiles(action, args);
          if (action === 'cacheStats') return { data: await collectCacheStats() };
          if (action === 'clearCache') return { data: await clearLocalCache(args) };
          if (action === 'appUpdateCheck') return await handleAppUpdateCheck(args);
          if (action === 'appUpdateStatus') return { data: getPublicAppUpdateState() };
          if (action === 'appUpdateDownload') return handleAppUpdateDownload();
          if (action === 'appUpdateApply') return await handleAppUpdateApply();
          if (action === 'attachArchive') {
            const result = await dialog.showOpenDialog(win!, {
              title: '选择旧版 PrismGate 程序目录或 data 目录（只读）', properties: ['openDirectory'],
            });
            if (result.canceled) return { cancelled: true };
            return call(action, { folder: result.filePaths[0] });
          }
          if (action === 'copyText') {
            const text = typeof args?.text === 'string' ? args.text : '';
            if (text.length > 1024 * 1024) return { error: '复制内容过大' };
            clipboard.writeText(text);
            return { data: true };
          }
          if (action === 'openSkillFolder') {
            const raw = typeof args?.dir === 'string' ? args.dir.trim() : '';
            if (!raw || !path.isAbsolute(raw)) return { error: '无效的 Skill 目录路径' };
            const resolved = path.resolve(raw);
            const skillMd = path.join(resolved, 'SKILL.md');
            const isLibraryRoot =
              path.basename(resolved).toLowerCase() === 'agent-library' &&
              resolved.startsWith(path.resolve(home));
            if (isLibraryRoot && fs.existsSync(resolved)) {
              await shell.openPath(resolved);
              return { data: resolved };
            }
            if (path.basename(resolved).toLowerCase() !== 'prismgate' || !fs.existsSync(skillMd)) {
              return { error: '未找到已链接的 PrismGate Skill 文件' };
            }
            shell.showItemInFolder(skillMd);
            return { data: skillMd };
          }
          if (action === 'importProvider') {
            const selection = await dialog.showOpenDialog(win!, {
              properties: ['openFile'],
              filters: [{ name: 'Prism npm 插件', extensions: ['tgz'] }],
            });
            if (selection.canceled) return { cancelled: true };
            return call(action, { path: selection.filePaths[0] });
          }
          if (action === 'tgz') {
            const selection = await dialog.showOpenDialog(win!, {
              properties: ['openFile'],
              filters: [{ name: 'PrismGate 插件压缩包', extensions: ['tgz', 'gz'] }],
            });
            if (selection.canceled || !selection.filePaths[0]) return { cancelled: true };
            const filePath = selection.filePaths[0];
            const stat = fs.lstatSync(filePath);
            if (!stat.isFile()) return { error: '请选择有效的 .tgz 压缩包文件' };
            if (stat.size > 8 * 1024 * 1024) return { error: '请选择 8 MiB 以内的 .tgz 压缩包' };
            const raw = fs.readFileSync(filePath);
            if (detectNodeStdioTgz(raw)) {
              const res = await call('importProvider', { path: filePath });
              if (res?.error) return res;
              return {
                data: {
                  importedProvider: true,
                  ...(res?.data && typeof res.data === 'object' ? res.data : {}),
                },
              };
            }
            return await call('preview', {
              kind: 'tgz',
              fileName: path.basename(filePath),
              archiveBase64: raw.toString('base64'),
            });
          }
          if (action === 'trustProvider') {
            const { data: digest } = await call('providerDigest', { id: args.id });
            if (!digest) return { error: '插件文件不可用' };
            const choice = await dialog.showMessageBox(win!, {
              type: 'warning',
              buttons: ['取消', '信任并运行'],
              defaultId: 0,
              cancelId: 0,
              message: '允许本机代码插件 ' + args.id + ' 运行？',
              detail: '该进程可访问本机文件和网络。只信任已核验的代码。文件树 SHA-256 ' + digest,
            });
            if (choice.response !== 1) return { cancelled: true };
            return call('trustProvider', { id: args.id, digest });
          }
          if (action === 'issueKey') {
            const choice = await dialog.showMessageBox(win!, {
              type: 'question',
              buttons: ['取消', '创建并复制'],
              cancelId: 0,
              defaultId: 0,
              message: '创建可调用网关的子密钥？',
              detail: '新密钥仅复制到系统剪贴板一次。请勿分享给无关应用。',
            });
            if (choice.response !== 1) return { cancelled: true };
            const result = await call('issueKey', { name: args.name });
            if (result.error || !result.data) return { error: '密钥创建失败，请检查客户端名称和服务状态' };
            clipboard.writeText(result.data);
            return { data: true };
          }
          if (action === 'openUrl') {
            const raw = String(args?.url || '').trim();
            let parsed: URL;
            try {
              parsed = new URL(raw);
            } catch {
              return { error: '链接格式无效' };
            }
            const localMedia = /^http:\/\/127\.0\.0\.1:(\d+)\/media\/[a-f0-9]{64}(?:\?download=1)?$/.exec(raw);
            let allowLocalMedia = false;
            if (localMedia) {
              try {
                const { port } = JSON.parse(fs.readFileSync(path.join(home, 'runtime.json'), 'utf8'));
                allowLocalMedia = Number(localMedia[1]) === Number(port);
              } catch {}
            }
            if (parsed.protocol !== 'https:' && !allowLocalMedia) return { error: '仅允许打开 HTTPS 链接' };
            await shell.openExternal(parsed.toString());
            return { data: true };
          }
          if (action === 'setWindowTheme') {
            const isLight = args?.theme === 'light';
            if (win && !win.isDestroyed()) {
              try {
                win.setBackgroundColor(isLight ? '#f6f7f9' : '#09090b');
              } catch {}
              if (process.platform !== 'darwin' && typeof win.setTitleBarOverlay === 'function') {
                try {
                  win.setTitleBarOverlay({
                    color: '#00000000',
                    symbolColor: isLight ? '#3f4451' : '#a1a1aa',
                    height: 46,
                  });
                } catch {}
              }
            }
            return { data: true };
          }
          if (action === 'revealFile') {
            const pluginId = String(args?.pluginId || '').trim();
            const rel = String(args?.path || '')
              .trim()
              .replace(/\\/g, '/')
              .replace(/^\.\//, '');
            if (!/^[a-z][a-z0-9-]{1,62}$/.test(pluginId)) {
              return { error: '插件标识无效' };
            }
            if (
              !rel ||
              rel.length > 160 ||
              rel.includes('\0') ||
              rel.startsWith('/') ||
              path.isAbsolute(rel) ||
              /^[a-zA-Z]:/.test(rel) ||
              rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')
            ) {
              return { error: '文件路径无效' };
            }
            const candidateRoots = [
              path.join(home, 'installed-plugins', pluginId),
              path.join(portableRoot, 'plugins', pluginId),
            ];
            for (const rootDir of candidateRoots) {
              if (!fs.existsSync(rootDir)) continue;
              let realRoot: string;
              try {
                realRoot = fs.realpathSync(rootDir);
              } catch {
                continue;
              }
              const target = path.resolve(realRoot, rel);
              if (!fs.existsSync(target)) continue;
              let real: string;
              try {
                real = fs.realpathSync(target);
                const stat = fs.lstatSync(real);
                const relFromRoot = path.relative(realRoot, real);
                if (
                  !stat.isFile() ||
                  !relFromRoot ||
                  relFromRoot === '..' ||
                  relFromRoot.startsWith('..' + path.sep) ||
                  path.isAbsolute(relFromRoot)
                ) {
                  return { error: '目标文件超出插件目录范围' };
                }
              } catch {
                continue;
              }
              shell.showItemInFolder(real);
              clipboard.writeText(real);
              return { data: real };
            }
            return { error: '未找到插件本地文件' };
          }
          if (action === 'folder') {
            const result = await dialog.showOpenDialog(win!, { properties: ['openDirectory'] });
            if (result.canceled) return { cancelled: true };
            const root = fs.realpathSync(result.filePaths[0]);
            const read = (name: string) => {
              const f = path.join(result.filePaths[0], name),
                s = fs.lstatSync(f);
              if (!s.isFile() || s.size > 262144) throw Error();
              const real = fs.realpathSync(f);
              if (!real.startsWith(path.join(root, path.sep))) throw Error('插件文件路径越界');
              return fs.readFileSync(real, 'utf8');
            };
            const readOptional = (names: string[], max = 262144) => {
              for (const n of names) {
                try {
                  const f = path.join(result.filePaths[0], n);
                  const s = fs.lstatSync(f);
                  if (s.isFile() && s.size <= max) return fs.readFileSync(f, 'utf8');
                } catch {}
              }
              return undefined;
            };
            const pkg = read('package.json'), manifest = read('prism-plugin.json');
            const m = JSON.parse(manifest);
            const names = m.entry ? codeFiles(JSON.parse(pkg), m) : staticFiles(JSON.parse(pkg));
            const bundleFiles = Object.fromEntries(names
              .filter(name => !['package.json', 'prism-plugin.json'].includes(name))
              .map(name => [name, read(name)]));
            const readme = bundleFiles?.['README.md'] ?? readOptional(['README.md', 'readme.md']);
            const changelog = readOptional(['CHANGELOG.md', 'changelog.md']);
            const icon = bundleFiles?.['icon.svg'] ?? readOptional(['icon.svg'], 16384);
            return await call('preview', { kind: 'folder', package: pkg, manifest, readme, changelog, icon,
              panelNavIcon: bundleFiles['panel-icon.svg'] ?? readOptional(['panel-icon.svg'], 16384), bundleFiles });
          }
          const result = await call(action, args);
          if (!result?.error && (action === 'settings' || action === 'restoreBackup')) {
            await applyDesktopSettings();
          }
          return result;
        } catch {
          return { error: '无法读取插件文件或连接本机服务' };
        }
      });
      await win.loadURL(entry);
      initialLoadComplete = true;
      win.show();
      win.focus();
    })
    .catch(() => {
      dialog.showErrorBox('PrismGate', '无法启动本机工作区');
      app.quit();
    });
  app.on('window-all-closed', () => app.quit());
}
