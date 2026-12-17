const { contextBridge, ipcRenderer } = require('electron');
if (location.protocol === 'file:' && location.pathname.endsWith('/pages.html')) {
  contextBridge.exposeInMainWorld('aurora', {
    get: () => ipcRenderer.invoke('data:get'),
    act: (a, p) => ipcRenderer.invoke('data:act', a, p),
    go: u => ipcRenderer.send('go', u)
  });
}
