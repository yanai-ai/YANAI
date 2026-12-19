const { app, BrowserWindow, ipcMain, safeStorage, shell, protocol, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const RELEASES_URL = 'https://github.com/yanai-ai/YANAI/releases/latest';
// The website files are refreshed from GitHub Pages at launch, so most updates
// arrive instantly without reinstalling. Only changes to this shell need an installer.
const WEB_BASE = 'https://yanai-ai.github.io/YANAI/';
const WEB_FILES = ['index.html', 'app.js', 'early.js', 'images.js', 'styles.css', 'logo.svg', 'icon.svg', 'icon.png',
    'favicon-32.png', 'icon-180.png', 'manifest.webmanifest', 'code.html', 'code.js', 'code.css'];
// The desktop app is Yanai Code (coding agent); the website keeps the regular chat.
const START_PAGE = 'app://yanai/code.html';
const coderHost = require('./coder-host');
// Keys holding API secrets are encrypted with the OS keychain when available.
const SECRET_KEYS = new Set(['yanai_or_key', 'yanai_groq_key', 'yanai_code_custom_key']);

protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    // Serves the open project folder to the preview pane (and to video/PDF export).
    { scheme: coderHost.PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

let win = null;
let store = {};
let storeFile = '';
let writeTimer = null;

function loadStore() {
    storeFile = path.join(app.getPath('userData'), 'yanai-data.json');
    try { store = JSON.parse(fs.readFileSync(storeFile, 'utf8')) || {}; } catch (e) { store = {}; }
}
function saveStoreSoon() {
    clearTimeout(writeTimer);
    writeTimer = setTimeout(saveStoreNow, 150);
}
function saveStoreNow() {
    clearTimeout(writeTimer);
    try {
        const tmp = storeFile + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(store));
        fs.renameSync(tmp, storeFile);
    } catch (e) { console.error('Could not save data', e); }
}

function canEncrypt() {
    try { return safeStorage.isEncryptionAvailable(); } catch (e) { return false; }
}

ipcMain.on('yanai:encrypted', (e) => { e.returnValue = canEncrypt(); });
ipcMain.on('yanai:get', (e, key) => {
    try {
        let v = store[key];
        if (v == null) { e.returnValue = null; return; }
        if (SECRET_KEYS.has(key) && typeof v === 'object' && v.enc) {
            v = safeStorage.decryptString(Buffer.from(v.enc, 'base64'));
        }
        e.returnValue = v;
    } catch (err) { e.returnValue = null; }
});
ipcMain.on('yanai:set', (e, key, value) => {
    try {
        if (SECRET_KEYS.has(key) && canEncrypt() && value) {
            store[key] = { enc: safeStorage.encryptString(String(value)).toString('base64') };
        } else {
            store[key] = String(value);
        }
        saveStoreSoon();
        e.returnValue = true;
    } catch (err) { e.returnValue = false; }
});
ipcMain.on('yanai:remove', (e, key) => { delete store[key]; saveStoreSoon(); e.returnValue = true; });
ipcMain.on('yanai:open-external', (_e, url) => {
    if (/^https:\/\//i.test(String(url))) shell.openExternal(url);
});


let webDir = '';
function webCacheValid() {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(webDir, 'meta.json'), 'utf8'));
        return meta.shell === app.getVersion() && WEB_FILES.every((f) => fs.existsSync(path.join(webDir, f)));
    } catch (e) { return false; }
}
// Downloads every web file into a temp folder and swaps it in only if all succeeded.
// Resolves true when newer content was installed, false otherwise. Never throws.
async function syncWebContent(timeoutMs) {
    const tmp = webDir + '.tmp';
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        fs.rmSync(tmp, { recursive: true, force: true });
        fs.mkdirSync(tmp, { recursive: true });
        const changed = [];
        await Promise.all(WEB_FILES.map(async (f) => {
            const res = await fetch(WEB_BASE + f + '?t=' + Date.now(), { signal: ctrl.signal, cache: 'no-store' });
            if (!res.ok) throw new Error(f + ' ' + res.status);
            const buf = Buffer.from(await res.arrayBuffer());
            if (!buf.length) throw new Error(f + ' empty');
            fs.writeFileSync(path.join(tmp, f), buf);
            let old = null;
            try { old = fs.readFileSync(path.join(webCacheValid() ? webDir : path.join(app.getAppPath(), '.none'), f)); } catch (e) { /* none */ }
            if (!old || !old.equals(buf)) changed.push(f);
        }));
        clearTimeout(timer);
        if (!/<html/i.test(fs.readFileSync(path.join(tmp, 'index.html'), 'utf8'))) throw new Error('bad index');
        fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify({ shell: app.getVersion(), at: Date.now() }));
        fs.rmSync(webDir, { recursive: true, force: true });
        fs.renameSync(tmp, webDir);
        return changed.length > 0;
    } catch (e) {
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) { /* ignore */ }
        return false;
    }
}

function sendUpdate(status) {
    if (win && !win.isDestroyed()) win.webContents.send('yanai:update', status);
}

function setupWebUpdates() {
    ipcMain.on('yanai:reload', () => { if (win && !win.isDestroyed()) win.loadURL(START_PAGE); });
    const check = async () => {
        if (await syncWebContent(15000)) sendUpdate({ state: 'web-ready' });
    };
    setInterval(check, 4 * 60 * 60 * 1000);
}

function setupUpdates() {
    if (!app.isPackaged) return;
    // Unsigned Mac builds cannot self-install: point to the download page instead.
    const { autoUpdater } = require('electron-updater');
    if (process.platform === 'darwin') {
        autoUpdater.autoDownload = false;
        autoUpdater.on('update-available', (info) => sendUpdate({ state: 'manual', version: info.version, url: RELEASES_URL }));
    } else {
        autoUpdater.autoDownload = true;
        autoUpdater.on('download-progress', (p) => sendUpdate({ state: 'downloading', percent: Math.round(p.percent) }));
        autoUpdater.on('update-downloaded', (info) => sendUpdate({ state: 'ready', version: info.version }));
    }
    autoUpdater.on('error', () => sendUpdate({ state: 'error' }));
    ipcMain.on('yanai:install-update', () => autoUpdater.quitAndInstall());
    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    win.webContents.once('did-finish-load', () => setTimeout(check, 4000));
    setInterval(check, 6 * 60 * 60 * 1000);
}

function createWindow() {
    win = new BrowserWindow({
        width: 1280,
        height: 860,
        minWidth: 720,
        minHeight: 520,
        backgroundColor: '#0b0b0d',
        title: 'Yanai Code',
        icon: path.join(__dirname, 'icon.png'),
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: false,
            plugins: true // built-in PDF viewer for previews
        }
    });
    win.loadURL(START_PAGE);
    // External links open in the default browser, never inside the app window.
    win.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith('app://')) {
            e.preventDefault();
            if (/^https?:\/\//i.test(url)) shell.openExternal(url);
        }
    });
    setupUpdates();
}

app.whenReady().then(async () => {
    loadStore();

    // Serve the bundled site from a real origin (app://yanai) instead of file://,
    // so provider APIs see a valid origin and the "file://" warning never shows.
    const root = app.getAppPath();
    protocol.handle('app', (request) => {
        const { pathname } = new URL(request.url);
        let rel = decodeURIComponent(pathname);
        if (rel === '/' || rel === '') rel = '/index.html';
        let full = path.normalize(path.join(root, rel));
        if (!full.startsWith(root)) return new Response('Forbidden', { status: 403 });
        const name = rel.replace(/^\//, '');
        if (WEB_FILES.includes(name) && webCacheValid()) full = path.join(webDir, name);
        return net.fetch(pathToFileURL(full).toString());
    });

    // Let the page call the AI/search APIs it uses regardless of their CORS headers.
    session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
        const headers = details.responseHeaders || {};
        if (details.url.startsWith(coderHost.PREVIEW_SCHEME + ':')) { cb({ responseHeaders: headers }); return; }
        // Local dev servers (npm run dev, etc.) must be embeddable in the preview pane.
        if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:|\/)/i.test(details.url)) {
            for (const k of Object.keys(headers)) {
                if (/^x-frame-options$/i.test(k)) delete headers[k];
                if (/^content-security-policy$/i.test(k)) headers[k] = headers[k].map((v) => v.replace(/frame-ancestors[^;]*;?/gi, ''));
            }
        }
        if (!details.url.startsWith('app://')) {
            for (const k of Object.keys(headers)) {
                if (/^access-control-allow-(origin|headers|methods)$/i.test(k)) delete headers[k];
            }
            headers['Access-Control-Allow-Origin'] = ['*'];
            headers['Access-Control-Allow-Headers'] = ['Authorization, Content-Type, Accept, HTTP-Referer, X-Title, X-Api-Key'];
            headers['Access-Control-Expose-Headers'] = ['*'];
            headers['Access-Control-Allow-Methods'] = ['GET, POST, PUT, DELETE, OPTIONS'];
        }
        cb({ responseHeaders: headers });
    });

    coderHost.register({ getWin: () => win });

    webDir = path.join(app.getPath('userData'), 'web');
    if (app.isPackaged) await syncWebContent(3500);
    createWindow();
    setupWebUpdates();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('before-quit', saveStoreNow);
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
