import { contextBridge, ipcRenderer } from 'electron'

contextBridge.exposeInMainWorld('almostafa', {
  call: (method: string, arg?: unknown) => ipcRenderer.invoke('api', method, arg),
  onSyncDataChanged: (fn: () => void) => {
    const h = () => fn()
    ipcRenderer.on('sync:data-changed', h)
    return () => ipcRenderer.removeListener('sync:data-changed', h)
  }
})
