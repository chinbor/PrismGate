import { contextBridge, ipcRenderer } from 'electron';
contextBridge.exposeInMainWorld('gate', {
  tray: (action: string, target?: string) => ipcRenderer.invoke('tray', action, target),
  navigate: (fn: (page: string) => void) => {
    const listener = (_event: unknown, page: string) => fn(page);
    ipcRenderer.on('navigate', listener);
    return () => ipcRenderer.removeListener('navigate', listener);
  },
  call: (action: string, args: unknown = {}) => ipcRenderer.invoke('gate', action, args),
});
