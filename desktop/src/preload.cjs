const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('dropLink', {
  getHostInfo: () => ipcRenderer.invoke('host:get-info'),
  chooseFiles: () => ipcRenderer.invoke('file:pick'),
  addDroppedFiles: (files) =>
    ipcRenderer.invoke(
      'file:add-paths',
      files.map((file) => webUtils.getPathForFile(file)).filter(Boolean)
    ),
  removeFile: (id) => ipcRenderer.invoke('file:remove', id),
  selectDevice: (id) => ipcRenderer.invoke('device:select', id),
  setClipboardSync: (enabled) => ipcRenderer.invoke('clipboard:set-enabled', enabled),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (value) => ipcRenderer.invoke('clipboard:write', value),
  setGraphicsMode: (mode) => ipcRenderer.invoke('settings:set-graphics', mode),
  onGraphicsDegraded: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('graphics:degraded', handler);
    return () => ipcRenderer.removeListener('graphics:degraded', handler);
  },
  allowPhoneConnection: () => ipcRenderer.invoke('network:allow')
});
