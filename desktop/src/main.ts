import { codeFiles } from '../../packages/gateway/src/code-bundle.js';
import { webProfiles } from './profiles.js';
import { installTray } from './tray.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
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
    signal: AbortSignal.timeout(action === 'ping' ? 1500 : 180000),
  });
  return (await r.json()) as any;
}
async function ready() {
  try {
    if ((await call('ping')).data === 'prismgate-service-ipc-v4') return;
  } catch {}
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
      },
    },
  );
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 80; i++) {
    await sleep(125);
    try {
      if ((await call('ping')).data === 'prismgate-service-ipc-v4') return;
    } catch {}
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
      if (process.argv.includes('--no-window')) return;
      session.defaultSession.setPermissionRequestHandler((_w, _p, cb) => cb(false));
      win = new BrowserWindow({
        show: false,
        width: 1220,
        height: 810,
        minWidth: 760,
        minHeight: 580,
        autoHideMenuBar: true,
        backgroundColor: '#0e1016',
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
          if (action === 'attachArchive') {
            const result = await dialog.showOpenDialog(win!, {
              title: '选择旧版 PrismGate 程序目录或 data 目录（只读）', properties: ['openDirectory'],
            });
            if (result.canceled) return { cancelled: true };
            return call(action, { folder: result.filePaths[0] });
          }
          if (action === 'importProvider') {
            const selection = await dialog.showOpenDialog(win!, {
              properties: ['openFile'],
              filters: [{ name: 'Prism npm 插件', extensions: ['tgz'] }],
            });
            if (selection.canceled) return { cancelled: true };
            return call(action, { path: selection.filePaths[0] });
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
          if (action === 'revealFile') {
            const rel = String(args?.path || '')
              .trim()
              .replace(/\\/g, '/');
            if (!rel || rel.includes('..') || !rel.startsWith('notebooks/') || !rel.endsWith('.ipynb')) {
              return { error: '仅允许定位 notebooks 目录下的 .ipynb 文件' };
            }
            const full = path.resolve(portableRoot, rel);
            if (!full.startsWith(path.resolve(portableRoot, 'notebooks')) || !fs.existsSync(full)) {
              return { error: '未找到本地 Notebook 文件' };
            }
            shell.showItemInFolder(full);
            clipboard.writeText(full);
            return { data: full };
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
            const bundleFiles = m.entry ? Object.fromEntries(codeFiles(JSON.parse(pkg), m)
              .filter(name => !['package.json', 'prism-plugin.json'].includes(name))
              .map(name => [name, read(name)])) : undefined;
            const readme = bundleFiles?.['README.md'] ?? readOptional(['README.md', 'readme.md']);
            const changelog = readOptional(['CHANGELOG.md', 'changelog.md']);
            const icon = bundleFiles?.['icon.svg'] ?? readOptional(['icon.svg'], 16384);
            return await call('preview', { kind: 'folder', package: pkg, manifest, readme, changelog, icon, bundleFiles });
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
