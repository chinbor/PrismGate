import { app, BrowserWindow, clipboard, Menu, nativeImage, Tray } from 'electron';
import path from 'node:path';

export function installTray(main: BrowserWindow, call: (action: string) => Promise<any>) {
  const icon = nativeImage.createFromPath(path.resolve(__dirname, '../../assets/logo.png'));
  const tray = new Tray(icon.resize({ width: 20, height: 20 }));
  let quitting = false;
  let summary = 'PrismGate · 本机网关';
  let address = '';

  tray.setToolTip(summary);

  function open(page?: string) {
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    if (page) main.webContents.send('navigate', page);
  }

  async function refreshStatus() {
    try {
      const [{ data: catalog }, { data: status }] = await Promise.all([call('catalog'), call('status')]);
      address = catalog?.apiPort ? 'http://127.0.0.1:' + catalog.apiPort + '/v1' : '';
      const total = Array.isArray(catalog?.products) ? catalog.products.length : 0;
      const online = Array.isArray(status) ? status.filter((s: any) => s.running).length : 0;
      summary = total ? `PrismGate · ${online}/${total} 个产品在线` : 'PrismGate · 本机网关';
      tray.setToolTip(summary);
    } catch {
      summary = 'PrismGate · 后台连接中';
      tray.setToolTip(summary);
    }
  }

  const timer = setInterval(() => void refreshStatus(), 15000);
  void refreshStatus();

  tray.on('click', () => open());
  tray.on('double-click', () => open());
  tray.on('right-click', () => {
    void refreshStatus().finally(() => {
      tray.popUpContextMenu(
        Menu.buildFromTemplate([
          { label: summary, enabled: false },
          { type: 'separator' },
          { label: '打开 PrismGate', click: () => open() },
          { label: '任务与作品', click: () => open('tasks') },
          {
            label: address ? '复制网关地址' : '网关接口未启动',
            enabled: Boolean(address),
            click: () => {
              if (address) clipboard.writeText(address);
            },
          },
          { type: 'separator' },
          { label: '退出桌面端（保留网关）', click: () => app.quit() },
        ]),
      );
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    clearInterval(timer);
    tray.destroy();
  });

  main.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      main.hide();
    }
  });
}
