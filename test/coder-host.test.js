// The coding agent's file tools: they must stay inside the project folder and never garble a file.
// Delete calls in this file only ever name paths inside a throwaway temp folder, so a broken guard is harmless.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { tempDir, fakeElectron, loadFresh } = require('./helpers/electron');

async function openProject(t) {
    const base = tempDir(t);
    const root = path.join(base, 'project');
    fs.mkdirSync(root);
    const fake = fakeElectron(base);
    loadFresh('coder-host.js', fake).register({ getWin: () => null });
    await fake.call('set-workspace', root);
    return {
        base, root, call: fake.call, preview: fake.protocols['yanai-preview'],
        put: (name, text) => fs.writeFileSync(path.join(root, name), text),
        get: (name) => fs.readFileSync(path.join(root, name), 'utf8')
    };
}

test('file tools refuse every path outside the project folder', async (t) => {
    const p = await openProject(t);
    fs.mkdirSync(path.join(p.base, 'project-other'));
    const outside = [path.join(p.base, 'secret.txt'), path.join(p.base, 'project-other', 'secret.txt')];
    outside.forEach((f) => fs.writeFileSync(f, 'secret'));
    const refused = /outside the project folder/;
    for (const bad of ['../secret.txt', 'src/../../secret.txt', '../project-other/secret.txt', ...outside]) {
        await assert.rejects(p.call('read', bad), refused, `read ${bad}`);
        await assert.rejects(p.call('read-raw', bad), refused, `read-raw ${bad}`);
        await assert.rejects(p.call('write', bad, 'changed'), refused, `write ${bad}`);
        await assert.rejects(p.call('edit', bad, 'secret', 'changed'), refused, `edit ${bad}`);
        await assert.rejects(p.call('delete', bad), refused, `delete ${bad}`);
    }
    await assert.rejects(p.call('run', 'x', 'node --version', { cwd: '..' }), refused);
    outside.forEach((f) => assert.equal(fs.readFileSync(f, 'utf8'), 'secret'));
});

test('the preview server does not serve files outside the project folder', async (t) => {
    const p = await openProject(t);
    fs.writeFileSync(path.join(p.base, 'secret.txt'), 'secret');
    p.put('index.html', '<html><head></head><body>hello</body></html>');
    const ok = await p.preview(new Request('yanai-preview://ws/index.html'));
    assert.equal(ok.status, 200);
    assert.match(await ok.text(), /hello/);
    const bad = await p.preview(new Request('yanai-preview://ws/..%2fsecret.txt'));
    assert.notEqual(bad.status, 200);
    assert.match(await bad.text(), /outside the project folder/);
});

test('the project folder itself cannot be deleted', async (t) => {
    const p = await openProject(t);
    p.put('keep.txt', 'keep');
    for (const target of ['.', p.root, 'src/..']) {
        await assert.rejects(p.call('delete', target), /Refusing to delete/, `delete "${target}"`);
    }
    assert.equal(p.get('keep.txt'), 'keep');
});

test('a home folder or whole drive cannot be opened as a project', async (t) => {
    const p = await openProject(t);
    await assert.rejects(p.call('set-workspace', os.homedir()), /Pick a project folder/);
    await assert.rejects(p.call('set-workspace', path.parse(p.root).root), /Pick a project folder/);
});

test('files can be written, read and deleted inside the project', async (t) => {
    const p = await openProject(t);
    assert.equal((await p.call('write', 'src/a.txt', 'one\ntwo\nthree')).created, true);
    assert.equal((await p.call('write', 'src/a.txt', 'one\ntwo\nthree')).created, false);
    const r = await p.call('read', 'src/a.txt', 2, 1);
    assert.deepEqual([r.path, r.text, r.totalLines], ['src/a.txt', 'two', 3]);
    await p.call('delete', 'src/a.txt');
    assert.equal(await p.call('read-raw', 'src/a.txt'), null);
});

test('an edit replaces exactly the requested text, taking "$" literally', async (t) => {
    const p = await openProject(t);
    p.put('a.js', 'let a = 1;\nlet b = 2;\n');
    await p.call('edit', 'a.js', 'let b = 2;', "let b = '$& $1 $$';");
    assert.equal(p.get('a.js'), "let a = 1;\nlet b = '$& $1 $$';\n");
});

test('an unclear edit is refused and leaves the file alone', async (t) => {
    const p = await openProject(t);
    p.put('a.js', 'x = 1;\nx = 1;\n');
    await assert.rejects(p.call('edit', 'a.js', 'x = 1;', 'x = 2;'), /appears 2 times/);
    await assert.rejects(p.call('edit', 'a.js', 'y = 1;', 'y = 2;'), /was not found/);
    await assert.rejects(p.call('edit', 'a.js', '', 'y = 2;'), /old_string is empty/);
    assert.equal(p.get('a.js'), 'x = 1;\nx = 1;\n');
    assert.equal((await p.call('edit', 'a.js', 'x = 1;', 'x = 2;', true)).replacements, 2);
    assert.equal(p.get('a.js'), 'x = 2;\nx = 2;\n');
});

test('an edit keeps Windows line endings', async (t) => {
    const p = await openProject(t);
    p.put('a.txt', 'one\r\ntwo\r\nthree\r\n');
    await p.call('edit', 'a.txt', 'one\ntwo', 'one\n2');
    assert.equal(p.get('a.txt'), 'one\r\n2\r\nthree\r\n');
});

test('an edit still lands when the model changes indentation or quote style', async (t) => {
    const p = await openProject(t);
    p.put('a.js', 'function f() {\n    if (a) {\n        go();\n    }\n}\n');
    await p.call('edit', 'a.js', 'if (a) {\n    go();\n}', 'if (b) {\n    stop();\n}');
    assert.equal(p.get('a.js'), 'function f() {\n    if (b) {\n        stop();\n    }\n}\n');
    p.put('b.js', "say('hi');\nkeep('\u2019');\n");
    await p.call('edit', 'b.js', 'say(\u2018hi\u2019);', "say('bye');");
    assert.equal(p.get('b.js'), "say('bye');\nkeep('\u2019');\n");
});

test('the syntax check reports broken code and accepts valid code', async (t) => {
    const p = await openProject(t);
    p.put('good.js', 'const a = 1;\n');
    p.put('bad.js', 'const a = ;\n');
    p.put('bad.json', '{"a": }');
    assert.equal(await p.call('check', 'good.js'), '');
    assert.match(await p.call('check', 'bad.js'), /SyntaxError/);
    assert.match(await p.call('check', 'bad.json'), /invalid JSON/);
});

test('commands run in the project folder and report their exit code', async (t) => {
    const p = await openProject(t);
    p.put('ok.js', "require('fs').writeFileSync('made.txt', 'yes'); console.log('done');");
    p.put('fail.js', 'process.exit(3);');
    const ok = await p.call('run', 'p1', 'node ok.js');
    assert.equal(ok.code, 0, ok.output);
    assert.match(ok.output, /done/);
    assert.equal(p.get('made.txt'), 'yes');
    assert.equal((await p.call('run', 'p2', 'node fail.js')).code, 3);
});

test('a chat session survives a save and load, and its id cannot point elsewhere', async (t) => {
    const p = await openProject(t);
    const session = { id: '../../s1', title: 'Hello', root: p.root, updated: 1, messages: [{ role: 'user', content: 'hi' }] };
    await p.call('session-save', session);
    assert.deepEqual(fs.readdirSync(path.join(p.base, 'userData', 'coder-sessions')), ['s1.json']);
    assert.deepEqual(await p.call('session-load', 's1'), session);
    assert.equal((await p.call('sessions-list'))[0].title, 'Hello');
});
