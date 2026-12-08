'use strict';
const { app, BrowserWindow, Menu, protocol, ipcMain, shell, safeStorage, session } = require('electron');
const path = require('path');
const fs = require('fs');

const SRC_DIR = path.join(__dirname, '..', 'src');
const SCHEME = 'yanai';
const START_URL = `${SCHEME}://app/index.html`;

// A real (standard, secure) origin gives the app working localStorage-like
// semantics, clipboard access, workers and a valid Origin header. Loading from
// file:// is what caused the "null origin" problems in the browser version.
protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }
]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.map': 'application/json'
};

/* ------------------------- Persistent storage ------------------------- */
// Chats, library and preferences: one JSON file in the user data folder (no 5 MB
// localStorage cap). API keys: separate file, encrypted with the OS keychain.
const SECRET_KEYS = ['yanai_or_key', 'yanai_groq_key'];
let storePath, keysPath;
let store = {};
let secrets = {};          // key name -> base64 ciphertext (or plain text if encryption is unavailable)
let writeTimer = null;
let dirty = { store: false, secrets: false };

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e && e.code !== 'ENOENT') {
      try { fs.copyFileSync(file, file + '.corrupt'); } catch (_) { /* ignore */ }
      console.error('Could not read', file, e.message);
    }
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function flushStore() {
  if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
  try {
    if (dirty.store) { writeJsonAtomic(storePath, store); dirty.store = false; }
    if (dirty.secrets) { writeJsonAtomic(keysPath, secrets); dirty.secrets = false; }
  } catch (e) {
    console.error('Failed to save app data:', e.message);
  }
}

function scheduleFlush() {
  if (writeTimer) return;
  writeTimer = setTimeout(flushStore, 400);
}

function encryptionAvailable() {
  try { return safeStorage.isEncryptionAvailable(); } catch (e) { return false; }
}

function decryptSecret(value) {
  if (!value) return '';
  if (typeof value === 'object' && value.enc) {
    try { return safeStorage.decryptString(Buffer.from(value.enc, 'base64')); } catch (e) { return ''; }
  }
  return typeof value === 'object' ? String(value.plain || '') : '';
}

function encryptSecret(text) {
  if (encryptionAvailable()) return { enc: safeStorage.encryptString(text).toString('base64') };
  return { plain: text };
}

/* ------------------------- CORS for provider APIs ------------------------- */
// The renderer's origin is yanai://app, so providers that do not whitelist it would
// fail CORS checks. For a fixed list of API hosts (plus the user's own search proxy)
// the response is marked as allowed, which removes the need for a CORS proxy.
const CORS_HOSTS = new Set([
  'openrouter.ai', 'api.groq.com', 'en.wikipedia.org', 'en.wikinews.org',
  'hn.algolia.com', 'api.stackexchange.com', 'api.crossref.org'
]);
let proxyHost = '';

function updateProxyHost() {
  proxyHost = '';
  const raw = store['yanai_search_proxy'];
  if (!raw) return;
  try { proxyHost = new URL(String(raw)).hostname; } catch (e) { proxyHost = ''; }
}

function installCorsHandler() {
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    let host = '';
    try { host = new URL(details.url).hostname; } catch (e) { return callback({}); }
    if (!CORS_HOSTS.has(host) && !(proxyHost && host === proxyHost)) return callback({});
    const headers = Object.assign({}, details.responseHeaders);
    Object.keys(headers).forEach(k => { if (k.toLowerCase() === 'access-control-allow-origin') delete headers[k]; });
    headers['Access-Control-Allow-Origin'] = ['*'];
    callback({ responseHeaders: headers });
  });
}

/* ------------------------- IPC ------------------------- */
function registerIpc() {
  ipcMain.on('store:snapshot', (event) => {
    const decrypted = {};
    SECRET_KEYS.forEach(k => { const v = decryptSecret(secrets[k]); if (v) decrypted[k] = v; });
    event.returnValue = { data: store, secrets: decrypted, secretKeys: SECRET_KEYS, encrypted: encryptionAvailable() };
  });

  ipcMain.on('store:set', (_e, key, value) => {
    if (typeof key !== 'string' || SECRET_KEYS.includes(key)) return;
    store[key] = String(value);
    dirty.store = true;
    if (key === 'yanai_search_proxy') updateProxyHost();
    scheduleFlush();
  });

  ipcMain.on('store:remove', (_e, key) => {
    if (typeof key !== 'string') return;
    delete store[key];
    dirty.store = true;
    if (key === 'yanai_search_proxy') updateProxyHost();
    scheduleFlush();
  });

  ipcMain.on('secret:set', (_e, key, value) => {
    if (!SECRET_KEYS.includes(key)) return;
    secrets[key] = encryptSecret(String(value));
    dirty.secrets = true;
    scheduleFlush();
  });

  ipcMain.on('secret:remove', (_e, key) => {
    if (!SECRET_KEYS.includes(key)) return;
    delete secrets[key];
    dirty.secrets = true;
    scheduleFlush();
  });
}

/* ------------------------- Window ------------------------- */
let mainWindow = null;

function isExternalUrl(url) {
  return /^https?:\/\//i.test(url);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 380,
    minHeight: 520,
    backgroundColor: '#0b0b0d',
    title: 'Yanai AI',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true
    }
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  // Links in chat answers open in the default browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`${SCHEME}://`)) {
      event.preventDefault();
      if (isExternalUrl(url)) shell.openExternal(url);
    }
  });

  mainWindow.on('close', flushStore);
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(START_URL);

  if (process.env.YANAI_DEV) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    { role: 'fileMenu' },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ------------------------- App lifecycle ------------------------- */
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    storePath = path.join(app.getPath('userData'), 'yanai-store.json');
    keysPath = path.join(app.getPath('userData'), 'yanai-keys.json');
    fs.mkdirSync(app.getPath('userData'), { recursive: true });
    store = readJson(storePath, {});
    secrets = readJson(keysPath, {});
    updateProxyHost();

    // Serve src/ over yanai://app/. Works inside app.asar and blocks path traversal.
    protocol.handle(SCHEME, async (request) => {
      try {
        const url = new URL(request.url);
        let rel = decodeURIComponent(url.pathname);
        if (rel === '/' || rel === '') rel = '/index.html';
        const file = path.normalize(path.join(SRC_DIR, rel));
        if (file !== SRC_DIR && !file.startsWith(SRC_DIR + path.sep)) {
          return new Response('Forbidden', { status: 403 });
        }
        const body = await fs.promises.readFile(file);
        const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
        return new Response(body, { headers: { 'content-type': type } });
      } catch (e) {
        return new Response('Not found', { status: 404 });
      }
    });

    session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    installCorsHandler();
    registerIpc();
    buildMenu();
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', flushStore);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
