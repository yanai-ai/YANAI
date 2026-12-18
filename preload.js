const { contextBridge, ipcRenderer } = require('electron');

// Storage is synchronous in app.js, so use sendSync. Values are small JSON strings.
contextBridge.exposeInMainWorld('yanaiNative', {
    encrypted: ipcRenderer.sendSync('yanai:encrypted'),
    storageGet: (key) => ipcRenderer.sendSync('yanai:get', key),
    storageSet: (key, value) => ipcRenderer.sendSync('yanai:set', key, value),
    storageRemove: (key) => { ipcRenderer.sendSync('yanai:remove', key); },
    onUpdateStatus: (cb) => ipcRenderer.on('yanai:update', (_e, status) => cb(status)),
    reloadApp: () => ipcRenderer.send('yanai:reload'),
    installUpdateNow: () => ipcRenderer.send('yanai:install-update'),
    openDownloadPage: (url) => ipcRenderer.send('yanai:open-external', url)
});
