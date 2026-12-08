'use strict';
const { contextBridge, ipcRenderer } = require('electron');

// Load everything once, synchronously, so the page's existing synchronous
// storage helpers keep working unchanged. Writes are sent to the main process
// asynchronously and saved to disk there (debounced, atomic).
const snapshot = ipcRenderer.sendSync('store:snapshot');
const data = new Map(Object.entries(snapshot.data || {}));
const secrets = new Map(Object.entries(snapshot.secrets || {}));
const secretKeys = new Set(snapshot.secretKeys || []);

contextBridge.exposeInMainWorld('yanaiNative', {
  platform: process.platform,
  encrypted: !!snapshot.encrypted,

  storageGet(key) {
    const map = secretKeys.has(key) ? secrets : data;
    return map.has(key) ? map.get(key) : null;
  },

  storageSet(key, value) {
    const text = String(value);
    if (secretKeys.has(key)) {
      secrets.set(key, text);
      ipcRenderer.send('secret:set', key, text);
    } else {
      data.set(key, text);
      ipcRenderer.send('store:set', key, text);
    }
    return true;
  },

  storageRemove(key) {
    if (secretKeys.has(key)) {
      secrets.delete(key);
      ipcRenderer.send('secret:remove', key);
    } else {
      data.delete(key);
      ipcRenderer.send('store:remove', key);
    }
  }
});
