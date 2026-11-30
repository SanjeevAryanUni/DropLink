const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('dropLink', {
  getHostInfo: () => ipcRenderer.invoke('host:get-info'),
  chooseFiles: () => ipcRenderer.invoke('file:pick'),
  chooseFolder: () => ipcRenderer.invoke('folder:pick'),
  addDroppedFiles: (files) =>
    ipcRenderer.invoke(
      'file:add-paths',
      files.map((file) => webUtils.getPathForFile(file)).filter(Boolean)
    ),
  removeFile: (id) => ipcRenderer.invoke('file:remove', id),
  selectDevice: (id) => ipcRenderer.invoke('device:select', id),
  getPairingCode: () => ipcRenderer.invoke('pair:get-code'),
  rotatePairingCode: () => ipcRenderer.invoke('pair:rotate-code'),
  pairWithPeerPin: (target) => ipcRenderer.invoke('peers:pair-pin', target),
  sendItemToPeer: (payload) => ipcRenderer.invoke('peers:send-item', payload),
  onPeersDiscovered: (cb) => {
    const handler = (_event, peers) => cb(peers);
    ipcRenderer.on('peers:discovered', handler);
    return () => ipcRenderer.removeListener('peers:discovered', handler);
  },
  onPeerProgress: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('peer:progress', handler);
    return () => ipcRenderer.removeListener('peer:progress', handler);
  },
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
