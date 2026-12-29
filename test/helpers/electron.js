// Loads main-process files under plain Node, with a small stand-in for Electron.
// Everything that touches disk uses a throwaway folder.
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO = path.join(__dirname, '..', '..');

function tempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yanai-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
}

function fakeElectron(base) {
    const on = {}, invoke = {}, protocols = {}, appEvents = {};
    let ready;
    const electron = {
        app: {
            isPackaged: true,
            getPath: (name) => path.join(base, name),
            getAppPath: () => REPO,
            getVersion: () => '1.0.0',
            whenReady: () => ({ then: (fn) => { ready = fn; } }),
            on: (name, fn) => { (appEvents[name] = appEvents[name] || []).push(fn); },
            quit() {}
        },
        BrowserWindow: class {
            constructor() {
                this.webContents = { on() {}, once() {}, send() {}, setWindowOpenHandler() {} };
            }
            static getAllWindows() { return []; }
            loadURL() {}
            isDestroyed() { return false; }
        },
        ipcMain: { on: (name, fn) => { on[name] = fn; }, handle: (name, fn) => { invoke[name] = fn; } },
        protocol: { registerSchemesAsPrivileged() {}, handle: (scheme, fn) => { protocols[scheme] = fn; } },
        // Answers with the file:// address that would have been served.
        net: { fetch: async (url) => new Response(url) },
        session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
        safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: (s) => Buffer.from(s, 'utf8').map((b) => b ^ 0x5a),
            decryptString: (b) => Buffer.from(b).map((x) => x ^ 0x5a).toString('utf8')
        },
        shell: {},
        dialog: {}
    };
    return {
        electron, protocols,
        quit: () => appEvents['before-quit'].forEach((fn) => fn()),
        start: () => ready(),
        // Same as ipcRenderer.sendSync in preload.js.
        sendSync(name, ...args) { const e = {}; on[name](e, ...args); return e.returnValue; },
        invokeNames: () => Object.keys(invoke),
        // Same as host() in code.js: returns the value or throws the error message.
        async call(name, ...args) {
            const r = await invoke['coder:' + name]({}, ...args);
            if (!r.ok) throw new Error(r.error);
            return r.value;
        }
    };
}

// Loads a fresh copy of an app file so tests cannot affect each other.
const originalLoad = Module._load;
function loadFresh(file, fake) {
    // Left in place afterwards: main.js requires electron-updater later, while starting.
    Module._load = function (request, ...rest) {
        if (request === 'electron') return fake.electron;
        if (request === 'electron-updater') return { autoUpdater: { on() {}, checkForUpdates: async () => {}, quitAndInstall() {} } };
        return originalLoad.call(this, request, ...rest);
    };
    for (const f of ['main.js', 'coder-host.js', 'preload.js']) delete require.cache[path.join(REPO, f)];
    return require(path.join(REPO, file));
}

module.exports = { REPO, tempDir, fakeElectron, loadFresh };
