// The installer's contents: a missing or broken file here means an app that does not open.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { REPO, tempDir, fakeElectron, loadFresh } = require('./helpers/electron');

const read = (f) => fs.readFileSync(path.join(REPO, f), 'utf8');
const { files } = require('../package.json').build;
const plain = files.filter((f) => !f.includes('*'));
const folders = files.filter((f) => f.endsWith('/**/*')).map((f) => f.slice(0, -4));
const shipped = (f) => plain.includes(f) || folders.some((d) => f.startsWith(d));

test('every file listed for the installer exists', () => {
    assert.deepEqual(plain.filter((f) => !fs.existsSync(path.join(REPO, f))), []);
});

test('every local file the app loads is in the installer', () => {
    const needed = [];
    for (const html of ['code.html', 'index.html']) {
        for (const m of read(html).matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)) {
            if (!/^https?:/.test(m[1])) needed.push(m[1].split('?')[0]);
        }
    }
    for (const js of ['main.js', 'coder-host.js', 'preload.js']) {
        for (const m of read(js).matchAll(/require\('\.\/([^']+)'\)/g)) needed.push(m[1].replace(/(\.js)?$/, '.js'));
    }
    assert.ok(needed.includes('code.js') && needed.includes('coder-host.js'));
    assert.deepEqual(needed.filter((f) => !shipped(f) || !fs.existsSync(path.join(REPO, f))), []);
});

test('every app script parses', () => {
    for (const f of plain.filter((x) => x.endsWith('.js'))) {
        assert.doesNotThrow(() => new vm.Script(`(function (require, module, exports) {${read(f)}\n})`, { filename: f }), f);
    }
});

test('every call the window can make is answered by the app', (t) => {
    const fake = fakeElectron(tempDir(t));
    loadFresh('coder-host.js', fake).register({ getWin: () => null });
    const exposed = {};
    const invoked = [];
    fake.electron.contextBridge = { exposeInMainWorld: (name, api) => { exposed[name] = api; } };
    // Only records the channel name; nothing is run.
    fake.electron.ipcRenderer = { sendSync() {}, send() {}, on() {}, invoke: (name) => { invoked.push(name); } };
    loadFresh('preload.js', fake);
    for (const [name, fn] of Object.entries(exposed.yanaiCoder)) {
        if (typeof fn === 'function' && !['invoke', 'onProcData', 'onProcExit'].includes(name)) fn();
    }
    assert.ok(invoked.length > 20);
    assert.deepEqual(invoked.filter((n) => !fake.invokeNames().includes(n)), []);
});
