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

// Yanai Code (desktop coding workspace). Every call resolves to { ok, value } or { ok: false, error }.
const CODER_CALLS = ['info', 'pick-folder', 'new-project', 'set-workspace', 'workspace', 'exists', 'list', 'read', 'read-raw',
    'write', 'edit', 'check', 'delete', 'search', 'stat', 'preview-url', 'run', 'proc-output', 'proc-kill', 'proc-list', 'open-path',
    'reveal', 'open-external', 'pptx', 'video-begin', 'video-frame', 'video-end', 'pdf', 'sessions-list', 'session-load',
    'session-save', 'session-delete'];
const coder = { apiVersion: 2 };
CODER_CALLS.forEach((name) => {
    coder[name.replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = (...args) => ipcRenderer.invoke('coder:' + name, ...args);
});
// Generic call for channels added later, so a newer code.js can use them without a new preload.
coder.invoke = (name, ...args) => ipcRenderer.invoke('coder:' + String(name), ...args);
coder.onProcData = (cb) => ipcRenderer.on('coder:proc-data', (_e, id, chunk) => cb(id, chunk));
coder.onProcExit = (cb) => ipcRenderer.on('coder:proc-exit', (_e, id, code) => cb(id, code));
contextBridge.exposeInMainWorld('yanaiCoder', coder);
