import { contextBridge, ipcRenderer } from 'electron';
contextBridge.exposeInMainWorld('gate', {
  loginState: (fn: (product: string, state: string) => void) => {
    const listener = (_event: unknown, product: string, state: string) => fn(product, state);
    ipcRenderer.on('login-state', listener);
    return () => ipcRenderer.removeListener('login-state', listener);
  },
  navigate: (fn: (page: string) => void) => {
    const listener = (_event: unknown, page: string) => fn(page);
    ipcRenderer.on('navigate', listener);
    return () => ipcRenderer.removeListener('navigate', listener);
  },
  call: (action: string, args?: unknown) => ipcRenderer.invoke('gate', action, args),
});
