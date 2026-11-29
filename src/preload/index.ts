import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('almostafa', {
  call: (method: string, arg?: unknown) => ipcRenderer.invoke('api', method, arg)
})
