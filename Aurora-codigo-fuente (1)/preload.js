const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('api', {
  send: (ch, ...a) => ipcRenderer.send(ch, ...a),
  onState: cb => ipcRenderer.on('state', (_e, s) => cb(s)),
  on: (ch, cb) => ipcRenderer.on(ch, (_e, ...a) => cb(...a))
});
