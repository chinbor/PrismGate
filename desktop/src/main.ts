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
    if ((await call('ping')).data === 'prismgate-service-v2') return;
  } catch {}
  const child = spawn(
    app.isPackaged ? path.join(portableRoot, 'runtime/node.exe') : process.env.npm_node_execpath || 'node',
    [path.join(__dirname, 'service.cjs')],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PRISMGATE_NEXT_HOME: home },
    },
  );
  child.on('error', () => {});
  child.unref();
  for (let i = 0; i < 80; i++) {
    await sleep(125);
    try {
      if ((await call('ping')).data === 'prismgate-service-v2') return;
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
      installTray(win, call);
      ipcMain.handle('gate', async (event, action, args) => {
        if (event.senderFrame !== win?.webContents.mainFrame || event.senderFrame?.url !== entry)
          return { error: '来源无效' };
        try {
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
            if (parsed.protocol !== 'https:') return { error: '仅允许打开 HTTPS 链接' };
            await shell.openExternal(parsed.toString());
            return { data: true };
          }
          if (action === 'revealFile') {
            const rel = String(args?.path || '').trim().replace(/\\/g, '/');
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
            const read = (name: string) => {
              const f = path.join(result.filePaths[0], name),
                s = fs.lstatSync(f);
              if (!s.isFile() || s.size > 262144) throw Error();
              return fs.readFileSync(f, 'utf8');
            };
            return await call('preview', {
              kind: 'folder',
              package: read('package.json'),
              manifest: read('prism-plugin.json'),
            });
          }
          return await call(action, args);
        } catch {
          return { error: '无法读取插件文件或连接本机服务' };
        }
      });
      await win.loadURL(entry);
      win.show();
      win.focus();
    })
    .catch(() => {
      dialog.showErrorBox('PrismGate', '无法启动本机工作区');
      app.quit();
    });
  app.on('window-all-closed', () => app.quit());
}
