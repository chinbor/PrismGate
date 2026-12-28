import { app, BrowserWindow, clipboard, ipcMain, Menu, nativeImage, screen, Tray } from 'electron';
import path from 'node:path';

export function installTray(main: BrowserWindow, entry: string, call: (action: string) => Promise<any>) {
  const icon = nativeImage.createFromPath(path.resolve(__dirname, '../../assets/logo.png'));
  const tray = new Tray(icon.resize({ width: 20, height: 20 }));
  const url = entry + '?tray';
  let panel: BrowserWindow | undefined;
  let quitting = false;
  tray.setToolTip('PrismGate · 本机网关');
  function open(page?: string) {
    panel?.hide();
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    if (page) main.webContents.send('navigate', page);
  }
  async function show() {
    if (panel?.isVisible()) {
      panel.hide();
      return;
    }
    if (!panel || panel.isDestroyed()) {
      const window = new BrowserWindow({
        width: 336,
        height: 474,
        show: false,
        frame: false,
        resizable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        backgroundColor: '#111318',
        autoHideMenuBar: true,
        webPreferences: {
          preload: path.join(__dirname, 'preload.cjs'),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      panel = window;
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', (e) => e.preventDefault());
      window.webContents.on('before-input-event', (_e, key) => {
        if (key.key === 'Escape') window.hide();
      });
      window.on('blur', () => window.hide());
      window.on('closed', () => {
        panel = undefined;
      });
      await window.loadURL(url);
    }
    const bounds = tray.getBounds();
    const point = bounds.width
      ? { x: bounds.x + Math.round(bounds.width / 2), y: bounds.y }
      : screen.getCursorScreenPoint();
    const area = screen.getDisplayNearestPoint(point).workArea;
    const { width, height } = panel.getBounds();
    const x = Math.max(
      area.x + 6,
      Math.min(point.x - Math.round(width / 2), area.x + area.width - width - 6),
    );
    const y =
      point.y - height - 8 >= area.y
        ? Math.min(point.y - height - 8, area.y + area.height - height - 6)
        : area.y + 6;
    panel.setPosition(x, y);
    panel.show();
    panel.focus();
  }
  tray.on('click', () => void show().catch(() => open()));
  tray.on('double-click', () => open());
  tray.on('right-click', () =>
    tray.popUpContextMenu(
      Menu.buildFromTemplate([
        { label: '打开 PrismGate', click: () => open() },
        { label: '任务与作品', click: () => open('tasks') },
        { type: 'separator' },
        { label: '退出桌面端（保留网关）', click: () => app.quit() },
      ]),
    ),
  );
  ipcMain.handle('tray', async (event, action, target) => {
    if (event.senderFrame !== panel?.webContents.mainFrame || event.senderFrame?.url !== url)
      throw Error('来源无效');
    if (action === 'open') {
      open(target);
      return;
    }
    if (action === 'hide') {
      panel?.hide();
      return;
    }
    if (action === 'quit') {
      app.quit();
      return;
    }
    if (action !== 'snapshot' && action !== 'copy') throw Error('操作无效');
    const { data } = await call('catalog');
    const address = data.apiPort ? 'http://127.0.0.1:' + data.apiPort + '/v1' : '';
    if (action === 'copy') {
      if (address) clipboard.writeText(address);
      return Boolean(address);
    }
    const status = (await call('status')).data;
    const products = data.products.map((p: any) => ({
      id: p.id,
      name: p.name,
      running: status.some((s: any) => s.id === p.service && s.running),
    }));
    const count = products.filter((p: any) => p.running).length;
    tray.setToolTip('PrismGate · ' + count + '/' + products.length + ' 个产品在线');
    return { address, products, count };
  });
  app.on('before-quit', () => {
    quitting = true;
    tray.destroy();
  });
  main.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      main.hide();
    }
  });
  return show;
}
