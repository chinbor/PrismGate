import { contextBridge, ipcRenderer } from 'electron';
contextBridge.exposeInMainWorld('gate', {
  call: (action: string, args: unknown = {}) => ipcRenderer.invoke('gate', action, args),
});
