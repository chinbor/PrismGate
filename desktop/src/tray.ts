import { app, BrowserWindow, clipboard, dialog, Menu, nativeImage, Tray } from 'electron';
import path from 'node:path';

export type TraySettings = {
  enableTray: boolean;
  closeToBackground: boolean;
};

export function installTray(
  main: BrowserWindow,
  call: (action: string, args?: unknown) => Promise<any>,
  initialOptions?: Partial<TraySettings>,
) {
  const icon = nativeImage.createFromPath(path.resolve(__dirname, '../../assets/logo.png'));
  let tray: Tray | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let quitting = false;
  let enableTray = initialOptions?.enableTray !== false;
  let closeToBackground = initialOptions?.closeToBackground !== false;
  let summary = 'PrismGate · 本机网关';
  let address = '';

  function open(page?: string) {
    if (main.isDestroyed()) return;
    if (main.isMinimized()) main.restore();
    main.show();
    main.focus();
    if (page) main.webContents.send('navigate', page);
  }

  async function refreshStatus() {
    if (!tray || quitting) return;
    try {
      const [{ data: catalog }, { data: status }] = await Promise.all([call('catalog'), call('status')]);
      if (quitting || !tray) return;
      address = catalog?.apiPort ? 'http://127.0.0.1:' + catalog.apiPort + '/v1' : '';
      const builtinCount = Array.isArray(catalog?.products) ? catalog.products.length : 0;
      const installedCount = Array.isArray(catalog?.installed)
        ? catalog.installed.filter((item: any) => item?.enabled !== false).length
        : 0;
      const total = builtinCount + installedCount;
      const online = Array.isArray(status) ? status.filter((s: any) => s.running).length : 0;
      summary = total ? `PrismGate · ${online}/${total} 个产品在线` : 'PrismGate · 本机网关';
      tray.setToolTip(summary);
    } catch {
      if (quitting || !tray) return;
      summary = 'PrismGate · 后台连接中';
      tray.setToolTip(summary);
    }
  }

  function destroyTray() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (tray) {
      tray.destroy();
      tray = null;
    }
  }

  function createTray() {
    if (tray || quitting) return;
    tray = new Tray(icon.resize({ width: 20, height: 20 }));
    tray.setToolTip(summary);
    tray.on('click', () => open());
    tray.on('double-click', () => open());
    tray.on('right-click', () => {
      void refreshStatus().finally(() => {
        if (quitting || !tray) return;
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
            {
              label: '完全退出（停止网关）',
              click: () => {
                void (async () => {
                  try {
                    const idle = await call('shutdown', { ifIdle: true });
                    const busy = Number(idle?.data?.busy);
                    if (idle?.data?.ok === false && Number.isInteger(busy) && busy > 0) {
                      const choice = await dialog.showMessageBox(main, {
                        type: 'warning',
                        buttons: ['取消', '仍要完全退出'],
                        defaultId: 0,
                        cancelId: 0,
                        message: `还有 ${busy} 个请求正在执行，确定完全退出并停止网关？`,
                      });
                      if (choice.response !== 1) return;
                      await call('shutdown').catch(() => {});
                    } else if (idle?.error) {
                      await call('shutdown').catch(() => {});
                    }
                  } catch {}
                  app.quit();
                })();
              },
            },
          ]),
        );
      });
    });
    timer = setInterval(() => void refreshStatus(), 15000);
    void refreshStatus();
  }

  function applySettings(opts: TraySettings) {
    enableTray = Boolean(opts.enableTray);
    closeToBackground = Boolean(opts.closeToBackground);
    if (enableTray) createTray();
    else destroyTray();
  }

  app.on('before-quit', () => {
    quitting = true;
    destroyTray();
  });

  main.on('close', (e) => {
    if (!quitting && closeToBackground) {
      e.preventDefault();
      main.hide();
    }
  });

  applySettings({ enableTray, closeToBackground });
  return { applySettings };
}
