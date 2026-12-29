// App start-up: API keys saved on disk, and the web files downloaded at every launch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { REPO, tempDir, fakeElectron, loadFresh } = require('./helpers/electron');

const SECRETS = ['yanai_or_key', 'yanai_groq_key', 'yanai_code_custom_key'];
const page = (version) => (name) => (name.endsWith('.html') ? `<html>${version}</html>` : `${name} ${version}`);

// Starts the app with a pretend website. site(name) returns a file's text, or null for a 404.
async function launch(t, base, site) {
    t.mock.method(global, 'setInterval', () => 0); // no background update checks
    const requested = [];
    t.mock.method(global, 'fetch', async (url) => {
        const name = new URL(url).pathname.replace('/YANAI/', '');
        requested.push(name);
        const text = site(name);
        return text == null ? new Response('missing', { status: 404 }) : new Response(text);
    });
    fs.mkdirSync(path.join(base, 'userData'), { recursive: true });
    const fake = fakeElectron(base);
    loadFresh('main.js', fake);
    await fake.start();
    // The file the app window would receive for app://yanai/<name>, or the error status.
    const served = async (name) => {
        const res = await fake.protocols.app({ url: 'app://yanai/' + name });
        return res.status === 200 ? fileURLToPath(await res.text()) : res.status;
    };
    return { ...fake, requested, served };
}

test('API keys are encrypted on disk and still readable after a restart', async (t) => {
    const base = tempDir(t);
    let app = await launch(t, base, page('v1'));
    for (const key of SECRETS) app.sendSync('yanai:set', key, 'sk-' + key);
    app.sendSync('yanai:set', 'yanai_font_size', 'large');
    app.quit();
    const saved = fs.readFileSync(path.join(base, 'userData', 'yanai-data.json'), 'utf8');
    assert.ok(!saved.includes('sk-'), 'an API key was saved as plain text');
    app = await launch(t, base, page('v1'));
    for (const key of SECRETS) assert.equal(app.sendSync('yanai:get', key), 'sk-' + key);
    assert.equal(app.sendSync('yanai:get', 'yanai_font_size'), 'large');
});

test('a damaged settings file does not stop the app from starting', async (t) => {
    const base = tempDir(t);
    fs.mkdirSync(path.join(base, 'userData'));
    fs.writeFileSync(path.join(base, 'userData', 'yanai-data.json'), '{"half":');
    const app = await launch(t, base, page('v1'));
    assert.equal(app.sendSync('yanai:get', 'half'), null);
    assert.equal(app.sendSync('yanai:set', 'a', 'b'), true);
    app.quit();
});

test('new web files are used only when the whole download worked', async (t) => {
    const base = tempDir(t);
    const web = path.join(base, 'userData', 'web');
    const code = () => fs.readFileSync(path.join(web, 'code.js'), 'utf8');

    // Nothing downloaded yet and the site is down: use the files from the installer.
    let app = await launch(t, base, () => null);
    assert.equal(await app.served('code.js'), path.join(REPO, 'code.js'));

    app = await launch(t, base, page('v1'));
    assert.equal(await app.served('code.js'), path.join(web, 'code.js'));
    assert.equal(code(), 'code.js v1');

    // One file missing, one file empty, or a wrong index page: keep the previous version.
    const broken = {
        missing: (name) => (name === 'code.css' ? null : page('v2')(name)),
        empty: (name) => (name === 'code.css' ? '' : page('v2')(name)),
        'wrong index': (name) => (name === 'index.html' ? 'Sign in to this Wi-Fi' : page('v2')(name))
    };
    for (const [why, site] of Object.entries(broken)) {
        app = await launch(t, base, site);
        assert.equal(code(), 'code.js v1', why);
        assert.equal(await app.served('code.js'), path.join(web, 'code.js'), why);
    }

    await launch(t, base, page('v2'));
    assert.equal(code(), 'code.js v2');
});

test('the app window cannot load files outside the app', async (t) => {
    const app = await launch(t, tempDir(t), () => null);
    assert.equal(await app.served('..%2f..%2fsecret.txt'), 403);
});

test('every web file the app downloads is also in the installer', async (t) => {
    const app = await launch(t, tempDir(t), page('v1'));
    const { files } = require('../package.json').build;
    assert.ok(app.requested.includes('code.html'));
    assert.deepEqual(app.requested.filter((f) => !files.includes(f)), []);
});
