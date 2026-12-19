// Yanai Code: the desktop-only coding workspace.
// Gives the renderer (code.html) a project folder to work in: file tools, a shell,
// a live preview server, and exporters for PowerPoint, video and PDF.
// Everything the agent touches is confined to the chosen workspace folder.
const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const { spawn } = require('child_process');
const vm = require('vm');
const { pathToFileURL } = require('url');

const PREVIEW_SCHEME = 'yanai-preview';
const PREVIEW_HOST = 'ws';
const IGNORE_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', 'dist', 'build', '.next', '.nuxt', '.cache',
    '__pycache__', '.venv', 'venv', '.idea', '.vscode', 'target', 'coverage', '.parcel-cache', '.turbo', '.yanai']);
const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 200000;

let root = '';           // absolute path of the open workspace
let getWin = () => null; // set by register()
const procs = new Map(); // id -> { child, output, done, code, command, started }
let video = null;        // active video capture

// ---------------- helpers ----------------
function requireRoot() {
    if (!root) throw new Error('No project folder is open. Open or create a folder first.');
    return root;
}
// Resolve a workspace-relative (or absolute, if inside the workspace) path safely.
function resolveIn(rel) {
    const base = requireRoot();
    let p = String(rel == null ? '' : rel).trim();
    if (!p || p === '.' || p === '/' || p === './') return base;
    p = p.replace(/^\.\/+/, '');
    const full = path.isAbsolute(p) ? path.normalize(p) : path.normalize(path.join(base, p));
    const relCheck = path.relative(base, full);
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`"${rel}" is outside the project folder. Only files inside ${base} can be used.`);
    }
    return full;
}
function toRel(full) {
    return path.relative(requireRoot(), full).split(path.sep).join('/') || '.';
}
function isProbablyBinary(buf) {
    const n = Math.min(buf.length, 8000);
    for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
    return false;
}
function send(channel, ...args) {
    const w = getWin();
    if (w && !w.isDestroyed()) w.webContents.send(channel, ...args);
}
function mimeFor(file) {
    const ext = path.extname(file).toLowerCase();
    return ({
        '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8', '.jsx': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
        '.ico': 'image/x-icon', '.bmp': 'image/bmp', '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm',
        '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
        '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
        '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm',
        '.xml': 'application/xml', '.csv': 'text/plain; charset=utf-8', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json'
    })[ext] || 'application/octet-stream';
}

// Injected into previewed HTML so console errors reach the app (shown in the
// preview console and handed to the agent after open_preview).
const PREVIEW_BRIDGE = `<script>(function(){if(window.__yanaiBridge)return;window.__yanaiBridge=1;
function post(level,args){try{parent.postMessage({__yanaiPreview:1,level:level,text:Array.prototype.map.call(args,function(a){
if(a instanceof Error)return a.stack||a.message;if(typeof a==='object'){try{return JSON.stringify(a)}catch(e){return String(a)}}return String(a)}).join(' ').slice(0,2000),href:location.pathname},'*')}catch(e){}}
['error','warn','log','info'].forEach(function(l){var o=console[l];console[l]=function(){post(l,arguments);return o.apply(console,arguments)}});
window.addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&t.tagName){var u=t.src||t.href||'';if(u)post('error',['Failed to load '+t.tagName.toLowerCase()+': '+u+(t.integrity?' (its integrity hash does not match; remove the integrity attribute)':'')]);return}post('error',[(e.message||'Error')+(e.filename?' ('+e.filename.split('/').pop()+':'+e.lineno+')':'')])},true);
window.addEventListener('unhandledrejection',function(e){post('error',['Unhandled promise rejection: '+(e.reason&&(e.reason.stack||e.reason.message)||e.reason)])});
window.addEventListener('load',function(){post('ready',['loaded'])});})();</script>`;

// ---------------- preview protocol ----------------
function registerPreviewProtocol() {
    protocol.handle(PREVIEW_SCHEME, async (request) => {
        try {
            const url = new URL(request.url);
            if (!root) return new Response('No project folder is open.', { status: 404 });
            let rel = decodeURIComponent(url.pathname);
            if (rel.endsWith('/')) rel += 'index.html';
            let full = resolveIn(rel.replace(/^\/+/, ''));
            let st = null;
            try { st = await fsp.stat(full); } catch (e) { /* missing */ }
            if (st && st.isDirectory()) { full = path.join(full, 'index.html'); st = await fsp.stat(full).catch(() => null); }
            if (!st) return new Response(`Not found: ${rel}`, { status: 404, headers: { 'content-type': 'text/plain' } });
            const type = mimeFor(full);
            const headers = { 'content-type': type, 'cache-control': 'no-store', 'access-control-allow-origin': '*' };
            if (/^text\/html/.test(type)) {
                let html = await fsp.readFile(full, 'utf8');
                if (/<head[^>]*>/i.test(html)) html = html.replace(/<head[^>]*>/i, (m) => m + PREVIEW_BRIDGE);
                else html = PREVIEW_BRIDGE + html;
                return new Response(html, { status: 200, headers });
            }
            // Large media: let the file protocol handle ranges.
            if (/^(video|audio)\//.test(type)) {
                const res = await net.fetch(pathToFileURL(full).toString(), { headers: request.headers });
                const h = new Headers(res.headers);
                h.set('content-type', type);
                h.set('cache-control', 'no-store');
                return new Response(res.body, { status: res.status, headers: h });
            }
            const data = await fsp.readFile(full);
            return new Response(data, { status: 200, headers });
        } catch (e) {
            return new Response(String(e && e.message || e), { status: 500, headers: { 'content-type': 'text/plain' } });
        }
    });
}
function previewUrl(rel) {
    const clean = String(rel || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
    return `${PREVIEW_SCHEME}://${PREVIEW_HOST}/` + clean.split('/').map(encodeURIComponent).join('/');
}

// ---------------- workspace ----------------
function projectsHome() {
    return path.join(app.getPath('documents'), 'Yanai Projects');
}
async function setWorkspace(dir) {
    const full = path.resolve(String(dir || ''));
    const st = await fsp.stat(full).catch(() => null);
    if (!st || !st.isDirectory()) throw new Error('That folder does not exist.');
    if (full === path.parse(full).root || full === os.homedir()) {
        throw new Error('Pick a project folder, not your whole drive or home folder.');
    }
    root = full;
    return { root, name: path.basename(full), previewBase: previewUrl('') };
}
function safeName(name) {
    return String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// ---------------- file tools ----------------
async function listTree(rel, depth, limit) {
    const start = resolveIn(rel);
    const maxDepth = Math.max(1, Math.min(Number(depth) || 3, 8));
    const max = Math.max(20, Math.min(Number(limit) || 400, 2000));
    const out = [];
    let truncated = false;
    async function walk(dir, d) {
        if (out.length >= max) { truncated = true; return; }
        let entries = [];
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        entries.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
        for (const ent of entries) {
            if (out.length >= max) { truncated = true; return; }
            if (ent.name === '.DS_Store') continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                const skipped = IGNORE_DIRS.has(ent.name);
                out.push({ path: toRel(full), dir: true, depth: d, skipped });
                if (!skipped && d < maxDepth) await walk(full, d + 1);
            } else {
                let size = 0;
                try { size = (await fsp.stat(full)).size; } catch (e) { /* ignore */ }
                out.push({ path: toRel(full), dir: false, depth: d, size });
            }
        }
    }
    const st = await fsp.stat(start).catch(() => null);
    if (!st) throw new Error(`Not found: ${rel}`);
    if (!st.isDirectory()) throw new Error(`${rel} is a file, not a folder.`);
    await walk(start, 0);
    return { entries: out, truncated };
}

async function readText(rel, offset, limit) {
    const full = resolveIn(rel);
    const st = await fsp.stat(full).catch(() => null);
    if (!st) throw new Error(`File not found: ${rel}`);
    if (st.isDirectory()) throw new Error(`${rel} is a folder. Use list_files.`);
    if (st.size > MAX_READ_BYTES * 4) throw new Error(`${rel} is too large to read (${Math.round(st.size / 1048576)} MB).`);
    const buf = await fsp.readFile(full);
    if (isProbablyBinary(buf)) return { binary: true, size: st.size, path: toRel(full) };
    const text = buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    const from = Math.max(1, Number(offset) || 1);
    const count = Math.max(1, Math.min(Number(limit) || 2000, 5000));
    return {
        path: toRel(full), totalLines: lines.length, from, to: Math.min(lines.length, from + count - 1),
        text: lines.slice(from - 1, from - 1 + count).join('\n'), size: st.size
    };
}

async function readRaw(rel) {
    const full = resolveIn(rel);
    const st = await fsp.stat(full).catch(() => null);
    if (!st || st.isDirectory()) return null;
    if (st.size > MAX_READ_BYTES) return { tooLarge: true, size: st.size };
    const buf = await fsp.readFile(full);
    if (isProbablyBinary(buf)) return { binary: true, size: st.size };
    return { text: buf.toString('utf8'), size: st.size };
}

async function writeFile(rel, content, encoding) {
    const full = resolveIn(rel);
    if (full === requireRoot()) throw new Error('A file path is required.');
    await fsp.mkdir(path.dirname(full), { recursive: true });
    let existed = false;
    try { existed = (await fsp.stat(full)).isFile(); } catch (e) { /* new */ }
    if (encoding === 'base64') await fsp.writeFile(full, Buffer.from(String(content || ''), 'base64'));
    else if (content instanceof Uint8Array || content instanceof ArrayBuffer) await fsp.writeFile(full, Buffer.from(content));
    else await fsp.writeFile(full, String(content == null ? '' : content), 'utf8');
    const st = await fsp.stat(full);
    return { path: toRel(full), created: !existed, size: st.size };
}

// Typographic quotes, dashes and odd spaces that models often "fix" when copying text.
function normalizeChars(v) {
    return v.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E\u201F]/g, '"')
        .replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}
// Finds old_string in text: exact, then ignoring quote/space style, then line by line ignoring
// indentation and trailing spaces. Returns match ranges in the original text.
function findMatches(text, find) {
    const exact = [];
    for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) exact.push([i, i + find.length]);
    if (exact.length) return { ranges: exact, how: 'exact' };
    const nt = normalizeChars(text), nf = normalizeChars(find);
    const uni = [];
    for (let i = nt.indexOf(nf); i !== -1; i = nt.indexOf(nf, i + nf.length)) uni.push([i, i + nf.length]);
    if (uni.length) return { ranges: uni, how: 'quotes' };
    const want = find.replace(/\n+$/, '').split('\n').map((l) => normalizeChars(l).trim());
    while (want.length && !want[0]) want.shift();
    while (want.length && !want[want.length - 1]) want.pop();
    if (!want.length) return { ranges: [], how: '' };
    const lines = [];
    let pos = 0;
    for (const l of text.split('\n')) { lines.push({ start: pos, end: pos + l.length, key: normalizeChars(l).trim() }); pos += l.length + 1; }
    const loose = [];
    for (let i = 0; i + want.length <= lines.length; i++) {
        let ok = true;
        for (let j = 0; j < want.length && ok; j++) ok = lines[i + j].key === want[j];
        if (ok) { loose.push([lines[i].start, lines[i + want.length - 1].end]); i += want.length - 1; }
    }
    return { ranges: loose, how: loose.length ? 'indent' : '' };
}
// Re-indents replacement lines when the match ignored indentation.
function reindent(original, find, repl) {
    const indentOf = (l) => (/^[ \t]*/.exec(l) || [''])[0];
    const firstOrig = original.split('\n').find((l) => l.trim()) || '';
    const firstFind = find.split('\n').find((l) => l.trim()) || '';
    const have = indentOf(firstOrig), had = indentOf(firstFind);
    if (have === had) return repl;
    return repl.split('\n').map((l) => (l.startsWith(had) ? have + l.slice(had.length) : (l.trim() ? have + l.trimStart() : l))).join('\n');
}
// The lines most like old_string, numbered, so the next attempt can succeed without re-reading.
function missHint(text, find, repl) {
    const key = (l) => normalizeChars(l).replace(/\s+/g, ' ').trim();
    if (repl && repl.trim().length >= 20 && key(text).includes(key(repl))) return 'new_string is already in the file, so this edit may already be applied.';
    const lines = text.split('\n');
    const want = find.split('\n').map(key).filter((l) => /[A-Za-z0-9]/.test(l));
    if (!want.length) return '';
    let best = -1, bestScore = 0;
    for (let i = 0; i < lines.length; i++) {
        let score = 0;
        for (let j = 0; j < want.length && i + j < lines.length; j++) if (key(lines[i + j]) === want[j]) score++;
        if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) {
        // No identical line: use the line that shares the most words with old_string's first line.
        const words = (v) => new Set(v.toLowerCase().match(/[a-z0-9_$]+/g) || []);
        const w0 = words(want[0]);
        let top = 0;
        lines.forEach((l, i) => {
            const w = words(l);
            let shared = 0;
            w.forEach((x) => { if (w0.has(x)) shared++; });
            const sim = shared / Math.max(1, Math.max(w.size, w0.size));
            if (sim > top) { top = sim; best = i; }
        });
        if (best < 0 || top < 0.34) return '';
    }
    const from = Math.max(0, best - 2), to = Math.min(lines.length, best + Math.max(want.length, 3) + 3);
    return 'Closest lines in the file now:\n' + lines.slice(from, to).map((l, i) => `${String(from + i + 1).padStart(5)}\t${l.slice(0, 200)}`).join('\n');
}
async function editFile(rel, oldStr, newStr, replaceAll) {
    const full = resolveIn(rel);
    const buf = await fsp.readFile(full).catch(() => null);
    if (!buf) throw new Error(`File not found: ${rel}. Use write_file to create it.`);
    const raw = buf.toString('utf8');
    const crlf = /\r\n/.test(raw);
    const text = crlf ? raw.replace(/\r\n/g, '\n') : raw;
    const find = String(oldStr == null ? '' : oldStr).replace(/\r\n/g, '\n');
    const repl = String(newStr == null ? '' : newStr).replace(/\r\n/g, '\n');
    if (!find) throw new Error('old_string is empty. Use write_file to replace the whole file.');
    if (find === repl) throw new Error('old_string and new_string are identical, so there is nothing to change.');
    const { ranges, how } = findMatches(text, find);
    if (!ranges.length) {
        const hint = missHint(text, find, repl);
        throw new Error(`old_string was not found in ${rel}.` + (hint ? '\n' + hint : ' Read the file again and copy the exact text.'));
    }
    if (ranges.length > 1 && !replaceAll) throw new Error(`old_string appears ${ranges.length} times in ${rel}. Include more surrounding lines so it is unique, or set replace_all.`);
    let after = '';
    let last = 0;
    for (const [s0, e0] of (replaceAll ? ranges : ranges.slice(0, 1))) {
        const piece = text.slice(s0, e0);
        after += text.slice(last, s0) + (how === 'indent' ? reindent(piece, find, repl) : repl);
        last = e0;
    }
    after += text.slice(last);
    await fsp.writeFile(full, crlf ? after.replace(/\n/g, '\r\n') : after, 'utf8');
    return { path: toRel(full), replacements: replaceAll ? ranges.length : 1, before: text, after, fuzzy: how !== 'exact' ? how : '' };
}

// Quick syntax check after a write, so mistakes are caught before the code is run.
function syntaxError(code, filename, lineOffset) {
    try { new vm.Script(code, { filename, lineOffset: lineOffset || 0 }); return ''; }
    catch (e) {
        if (!(e instanceof SyntaxError)) return '';
        const where = String(e.stack || '').split('\n').slice(0, 3).join('\n');
        return `${where}\nSyntaxError: ${e.message}`;
    }
}
function checkSource(rel, text) {
    const ext = path.extname(rel).toLowerCase();
    const issues = [];
    if (ext === '.json') {
        try { JSON.parse(text); } catch (e) { issues.push(`${rel}: invalid JSON: ${e.message}`); }
    } else if (ext === '.js' || ext === '.cjs') {
        const isModule = /^\s*(import\s[\s\S]*?from\s|import\s*['"{*]|export\s)/m.test(text);
        if (!isModule) {
            const body = text.replace(/^#!.*/, '');
            const err = syntaxError(`(async function (exports, require, module, __filename, __dirname) {${body}\n})`, rel);
            if (err) issues.push(err);
        }
    } else if (ext === '.html' || ext === '.htm') {
        const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let m;
        while ((m = re.exec(text))) {
            const attrs = m[1];
            if (/\bsrc\s*=/i.test(attrs)) continue;
            const type = (/\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs) || [])[1] || '';
            if (type && !/^(text|application)\/(javascript|ecmascript)$/i.test(type)) continue;
            const line = text.slice(0, m.index + m[0].indexOf('>') + 1).split('\n').length - 1;
            const err = syntaxError(m[2], rel, line);
            if (err) issues.push(err);
        }
        if (/<html[\s>]/i.test(text) && !/<meta[^>]+charset/i.test(text)) issues.push(`${rel}: add <meta charset="utf-8"> inside <head>, or emoji and accented text can show as garbage.`);
        if (/<(link|script)\b[^>]*\bintegrity\s*=/i.test(text)) issues.push(`${rel}: a <link> or <script> has an integrity="..." attribute. A wrong hash blocks the file from loading; remove integrity attributes.`);
    }
    return issues.join('\n\n');
}
async function checkFile(rel) {
    const full = resolveIn(rel);
    const st = await fsp.stat(full).catch(() => null);
    if (!st || !st.isFile() || st.size > MAX_READ_BYTES) return '';
    return checkSource(toRel(full), await fsp.readFile(full, 'utf8'));
}

async function deletePath(rel) {
    const full = resolveIn(rel);
    if (full === requireRoot()) throw new Error('Refusing to delete the whole project folder.');
    const st = await fsp.stat(full).catch(() => null);
    if (!st) throw new Error(`Not found: ${rel}`);
    await fsp.rm(full, { recursive: true, force: true });
    return { path: toRel(full), dir: st.isDirectory() };
}

function globToRegex(glob) {
    let g = String(glob || '').trim();
    if (!g) return null;
    if (!g.includes('/')) g = '**/' + g;
    let re = '';
    for (let i = 0; i < g.length; i++) {
        const c = g[i];
        if (c === '*') {
            if (g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; }
            else re += '[^/]*';
        } else if (c === '?') re += '[^/]';
        else if (c === '{') { const end = g.indexOf('}', i); if (end > i) { re += '(' + g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')'; i = end; } else re += '\\{'; }
        else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
    }
    return new RegExp('^' + re + '$', 'i');
}

async function searchFiles(pattern, rel, include, maxResults) {
    const start = resolveIn(rel);
    let re;
    try { re = new RegExp(String(pattern), 'i'); } catch (e) { re = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
    const inc = globToRegex(include);
    const max = Math.max(1, Math.min(Number(maxResults) || 80, 400));
    const matches = [];
    let filesScanned = 0;
    async function walk(dir) {
        if (matches.length >= max) return;
        let entries = [];
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const ent of entries) {
            if (matches.length >= max) return;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) { if (!IGNORE_DIRS.has(ent.name)) await walk(full); continue; }
            const relPath = toRel(full);
            if (inc && !inc.test(relPath)) continue;
            // An empty-ish pattern with include acts like a file finder.
            if (!pattern || pattern === '.*') { matches.push({ path: relPath }); continue; }
            let st;
            try { st = await fsp.stat(full); } catch (e) { continue; }
            if (st.size > 1024 * 1024) continue;
            let buf;
            try { buf = await fsp.readFile(full); } catch (e) { continue; }
            if (isProbablyBinary(buf)) continue;
            filesScanned++;
            const lines = buf.toString('utf8').split(/\r?\n/);
            for (let i = 0; i < lines.length && matches.length < max; i++) {
                if (re.test(lines[i])) matches.push({ path: relPath, line: i + 1, text: lines[i].trim().slice(0, 240) });
            }
        }
    }
    const st = await fsp.stat(start).catch(() => null);
    if (!st) throw new Error(`Not found: ${rel}`);
    if (st.isDirectory()) await walk(start);
    else {
        const lines = (await fsp.readFile(start, 'utf8')).split(/\r?\n/);
        lines.forEach((l, i) => { if (matches.length < max && re.test(l)) matches.push({ path: toRel(start), line: i + 1, text: l.trim().slice(0, 240) }); });
    }
    return { matches, truncated: matches.length >= max, filesScanned };
}

// ---------------- shell ----------------
let shimDir = '';
function ensureNodeShim() {
    // If the user has no Node.js installed, "node" still works: it runs Electron's
    // own runtime. A real Node.js earlier on PATH always wins.
    try {
        shimDir = path.join(app.getPath('userData'), 'bin');
        fs.mkdirSync(shimDir, { recursive: true });
        const exe = process.execPath;
        if (process.platform === 'win32') {
            fs.writeFileSync(path.join(shimDir, 'node.cmd'), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${exe}" %*\r\n`);
        } else {
            const f = path.join(shimDir, 'node');
            fs.writeFileSync(f, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${exe}" "$@"\n`);
            fs.chmodSync(f, 0o755);
        }
    } catch (e) { shimDir = ''; }
}
function shellEnv() {
    const env = Object.assign({}, process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    env.FORCE_COLOR = '0';
    env.NO_COLOR = '1';
    env.CI = env.CI || '1';
    env.BROWSER = 'none';
    const sep = process.platform === 'win32' ? ';' : ':';
    const extra = process.platform === 'win32' ? [] : ['/usr/local/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin', path.join(os.homedir(), '.local/bin')];
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
    const parts = String(env[key] || '').split(sep).filter(Boolean);
    extra.forEach((p) => { if (!parts.includes(p)) parts.push(p); });
    if (shimDir) parts.push(shimDir);
    env[key] = parts.join(sep);
    return env;
}
function spawnShell(command, cwd) {
    if (process.platform === 'win32') {
        return spawn(command, { cwd, env: shellEnv(), shell: true, windowsHide: true });
    }
    const sh = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : (fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash');
    // A login shell picks up the user's PATH (nvm, pyenv, Homebrew...) even when the app was launched from the dock.
    return spawn(sh, ['-lc', command], { cwd, env: shellEnv(), detached: true });
}
function killProc(p) {
    if (!p || p.done) return;
    try {
        if (process.platform === 'win32') spawn('taskkill', ['/pid', String(p.child.pid), '/T', '/F'], { windowsHide: true });
        else process.kill(-p.child.pid, 'SIGTERM');
    } catch (e) {
        try { p.child.kill('SIGTERM'); } catch (e2) { /* ignore */ }
    }
    setTimeout(() => { if (!p.done) { try { process.platform === 'win32' ? p.child.kill() : process.kill(-p.child.pid, 'SIGKILL'); } catch (e) { /* ignore */ } } }, 2500);
}
function runCommand(id, command, opts) {
    const cwdRel = opts && opts.cwd;
    const cwd = cwdRel ? resolveIn(cwdRel) : requireRoot();
    const background = !!(opts && opts.background);
    const timeoutMs = Math.max(5, Math.min(Number(opts && opts.timeout) || 120, 1800)) * 1000;
    return new Promise((resolve) => {
        let child;
        try { child = spawnShell(String(command), cwd); }
        catch (e) { resolve({ id, code: -1, output: 'Could not start the shell: ' + e.message, done: true }); return; }
        const p = { id, child, command: String(command), output: '', done: false, code: null, started: Date.now(), background };
        procs.set(id, p);
        const onData = (chunk) => {
            const s = chunk.toString('utf8');
            p.output += s;
            if (p.output.length > MAX_OUTPUT_CHARS) p.output = '…(earlier output trimmed)…\n' + p.output.slice(-MAX_OUTPUT_CHARS * 0.8);
            send('coder:proc-data', id, s);
        };
        child.stdout.on('data', onData);
        child.stderr.on('data', onData);
        let timer = null;
        let settled = false;
        const finish = (extra) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(Object.assign({ id, code: p.code, output: p.output, done: p.done, background }, extra || {}));
        };
        child.on('error', (err) => { p.output += '\n' + err.message; });
        child.on('close', (code, signal) => {
            p.done = true;
            p.code = code == null ? (signal ? 130 : -1) : code;
            send('coder:proc-exit', id, p.code);
            finish();
        });
        if (background) {
            // Give servers a moment to print their URL, then hand control back.
            let quiet = null;
            const check = () => {
                clearTimeout(quiet);
                quiet = setTimeout(() => finish({ running: !p.done }), 1500);
            };
            child.stdout.on('data', check);
            child.stderr.on('data', check);
            timer = setTimeout(() => finish({ running: !p.done }), 8000);
            check();
        } else {
            timer = setTimeout(() => { killProc(p); finish({ timedOut: true }); }, timeoutMs);
        }
    });
}

// ---------------- PowerPoint ----------------
const PPT_THEMES = {
    dark: { bg: '0F1115', panel: '191C22', title: 'FFFFFF', text: 'D6D9E0', accent: '8B919D', muted: '8A90A0' },
    light: { bg: 'FFFFFF', panel: 'F3F4F6', title: '111827', text: '374151', accent: '4B5563', muted: '6B7280' },
    ocean: { bg: '0B1B2B', panel: '12283D', title: 'FFFFFF', text: 'CFE3F5', accent: '38BDF8', muted: '7FA6C4' },
    sunset: { bg: '1F1020', panel: '2C1730', title: 'FFF5EE', text: 'F5D6CF', accent: 'FB7185', muted: 'C39AA6' },
    forest: { bg: '0F1A14', panel: '17271D', title: 'F0FFF4', text: 'CDE8D5', accent: '4ADE80', muted: '86A890' },
    corporate: { bg: 'FFFFFF', panel: 'EEF2FF', title: '1E1B4B', text: '334155', accent: '4F46E5', muted: '64748B' }
};
function hex(c, fallback) {
    const v = String(c || '').replace('#', '').trim();
    return /^[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : fallback;
}
async function buildPresentation(rel, spec) {
    const PptxGenJS = require('pptxgenjs');
    const full = resolveIn(rel.endsWith('.pptx') ? rel : rel + '.pptx');
    const theme = Object.assign({}, PPT_THEMES[spec.theme] || PPT_THEMES.dark);
    if (spec.accent) theme.accent = hex(spec.accent, theme.accent);
    if (spec.background) theme.bg = hex(spec.background, theme.bg);
    const pptx = new PptxGenJS();
    pptx.layout = 'LAYOUT_WIDE'; // 13.33 x 7.5 in
    pptx.title = spec.title || 'Presentation';
    pptx.author = 'Yanai Code';
    const W = 13.333, H = 7.5;
    const font = spec.font || 'Calibri';
    const slides = Array.isArray(spec.slides) ? spec.slides : [];
    if (!slides.length) throw new Error('slides is empty: give at least one slide.');
    for (let i = 0; i < slides.length; i++) {
        const s = slides[i] || {};
        const slide = pptx.addSlide();
        slide.background = { color: hex(s.background, theme.bg) };
        const layout = s.layout || (i === 0 ? 'title' : (s.bullets && s.bullets.length ? 'bullets' : 'title'));
        const accent = hex(s.accent, theme.accent);
        if (layout === 'title' || layout === 'section') {
            slide.addShape(pptx.ShapeType.rect, { x: 0.8, y: 3.05, w: 1.2, h: 0.08, fill: { color: accent }, line: { color: accent } });
            slide.addText(String(s.title || ''), { x: 0.8, y: 1.4, w: W - 1.6, h: 1.6, fontFace: font, fontSize: layout === 'title' ? 44 : 36, bold: true, color: theme.title, valign: 'bottom' });
            if (s.subtitle) slide.addText(String(s.subtitle), { x: 0.8, y: 3.3, w: W - 1.6, h: 1.2, fontFace: font, fontSize: 20, color: theme.muted, valign: 'top' });
        } else {
            slide.addText(String(s.title || ''), { x: 0.6, y: 0.35, w: W - 1.2, h: 0.9, fontFace: font, fontSize: 30, bold: true, color: theme.title, valign: 'middle' });
            slide.addShape(pptx.ShapeType.rect, { x: 0.6, y: 1.25, w: 0.9, h: 0.06, fill: { color: accent }, line: { color: accent } });
            const hasSide = !!(s.image || s.chart || (layout === 'two-column' && s.right));
            const bodyW = hasSide ? (W - 1.2) * 0.52 : W - 1.2;
            if (s.subtitle) slide.addText(String(s.subtitle), { x: 0.6, y: 1.4, w: bodyW, h: 0.6, fontFace: font, fontSize: 16, color: theme.muted });
            const top = s.subtitle ? 2.05 : 1.6;
            if (Array.isArray(s.bullets) && s.bullets.length) {
                slide.addText(s.bullets.map((b) => ({ text: String(b), options: { bullet: { code: '25CF' }, paraSpaceAfter: 10 } })),
                    { x: 0.6, y: top, w: bodyW, h: H - top - 0.6, fontFace: font, fontSize: s.bullets.length > 6 ? 16 : 20, color: theme.text, valign: 'top' });
            } else if (s.text) {
                slide.addText(String(s.text), { x: 0.6, y: top, w: bodyW, h: H - top - 0.6, fontFace: font, fontSize: 18, color: theme.text, valign: 'top' });
            }
            if (s.code) {
                slide.addShape(pptx.ShapeType.roundRect, { x: hasSide ? 0.6 : 0.6, y: top + 0.1, w: bodyW, h: H - top - 0.8, fill: { color: theme.panel }, line: { color: theme.panel }, rectRadius: 0.08 });
                slide.addText(String(s.code), { x: 0.8, y: top + 0.25, w: bodyW - 0.4, h: H - top - 1.1, fontFace: 'Consolas', fontSize: 13, color: theme.text, valign: 'top' });
            }
            const sx = 0.6 + bodyW + 0.4, sw = W - sx - 0.6;
            if (s.image) {
                let img = String(s.image);
                const opts = { x: sx, y: 1.6, w: sw, h: H - 2.3, sizing: { type: 'contain', w: sw, h: H - 2.3 } };
                if (/^https?:\/\//i.test(img)) opts.path = img;
                else if (/^data:/i.test(img)) opts.data = img;
                else {
                    try {
                        const ip = resolveIn(img);
                        const b64 = (await fsp.readFile(ip)).toString('base64');
                        opts.data = `data:${mimeFor(ip).split(';')[0]};base64,${b64}`;
                    } catch (e) { opts.path = null; }
                }
                if (opts.path || opts.data) slide.addImage(opts);
            } else if (s.chart && Array.isArray(s.chart.labels) && Array.isArray(s.chart.values)) {
                const type = ({ bar: pptx.ChartType.bar, line: pptx.ChartType.line, pie: pptx.ChartType.pie, doughnut: pptx.ChartType.doughnut })[s.chart.type] || pptx.ChartType.bar;
                slide.addChart(type, [{ name: s.chart.name || 'Series', labels: s.chart.labels.map(String), values: s.chart.values.map(Number) }],
                    { x: sx, y: 1.6, w: sw, h: H - 2.3, chartColors: [accent, theme.muted, theme.text], catAxisLabelColor: theme.text, valAxisLabelColor: theme.text,
                        dataLabelColor: theme.text, legendColor: theme.text, showLegend: type === pptx.ChartType.pie || type === pptx.ChartType.doughnut, showValue: true });
            } else if (layout === 'two-column' && s.right) {
                const right = Array.isArray(s.right) ? s.right : [s.right];
                slide.addText(right.map((b) => ({ text: String(b), options: { bullet: { code: '25CF' }, paraSpaceAfter: 10 } })),
                    { x: sx, y: top, w: sw, h: H - top - 0.6, fontFace: font, fontSize: 20, color: theme.text, valign: 'top' });
            }
        }
        slide.addText(String(i + 1), { x: W - 1.1, y: H - 0.55, w: 0.6, h: 0.35, fontFace: font, fontSize: 11, color: theme.muted, align: 'right' });
        if (s.notes) slide.addNotes(String(s.notes));
    }
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const data = await pptx.write({ outputType: 'nodebuffer' });
    await fsp.writeFile(full, data);
    return { path: toRel(full), slides: slides.length, size: data.length, theme };
}

// ---------------- offscreen rendering (video frames, PDF) ----------------
function offscreenWindow(width, height) {
    return new BrowserWindow({
        show: false, width, height, useContentSize: true, frame: false,
        webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true }
    });
}
async function loadAndSettle(win, url, waitMs) {
    await win.loadURL(url);
    await new Promise((r) => setTimeout(r, waitMs));
}
async function videoBegin(opts) {
    await videoEnd();
    const width = Math.max(64, Math.min(Math.round(Number(opts.width) || 1280), 3840));
    const height = Math.max(64, Math.min(Math.round(Number(opts.height) || 720), 2160));
    const win = offscreenWindow(width, height);
    win.webContents.setFrameRate(60);
    video = { win, width, height, waiters: [], last: null };
    // Offscreen windows deliver every rendered frame through 'paint'.
    win.webContents.on('paint', (_e, _dirty, image) => {
        if (!video || video.win !== win) return;
        video.last = image;
        video.waiters.splice(0).forEach((fn) => fn(image));
    });
    const target = /^https?:\/\//i.test(opts.source) ? opts.source : previewUrl(opts.source);
    await loadAndSettle(win, target, 600);
    // Pause every CSS/Web animation so we can seek them frame by frame.
    const mode = await win.webContents.executeJavaScript(`(function(){
        window.__yanaiVideo = true;
        document.getAnimations().forEach(function(a){ try{ a.pause(); }catch(e){} });
        if (typeof window.renderFrame === 'function') return 'renderFrame';
        if (document.getAnimations().length) return 'animations';
        return 'realtime';
    })()`, true);
    video.mode = mode;
    video.t0 = Date.now();
    return { width, height, mode };
}
async function videoFrame(t) {
    if (!video) throw new Error('No video capture in progress.');
    const { win } = video;
    const ms = Math.max(0, Number(t) || 0) * 1000;
    if (video.mode === 'realtime') {
        const wait = video.t0 + ms - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    } else {
        await win.webContents.executeJavaScript(`(async function(){
            var t=${ms};
            document.getAnimations().forEach(function(a){ try{ a.pause(); a.currentTime=t; }catch(e){} });
            if (typeof window.renderFrame === 'function') { var r = window.renderFrame(t/1000); if (r && r.then) await r; }
            await new Promise(function(res){ requestAnimationFrame(function(){ requestAnimationFrame(res); }); });
            return true;
        })()`, true);
    }
    // Wait for a frame painted after the seek (fall back to the last frame).
    const painted = new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), 700);
        video.waiters.push((im) => { clearTimeout(timer); resolve(im); });
    });
    win.webContents.invalidate();
    let img = await painted;
    if (!img || img.isEmpty()) img = video.last && !video.last.isEmpty() ? video.last : await win.webContents.capturePage();
    const size = img.getSize();
    const out = (size.width !== video.width || size.height !== video.height) ? img.resize({ width: video.width, height: video.height }) : img;
    return out.toJPEG(92);
}
async function videoEnd() {
    if (video && video.win && !video.win.isDestroyed()) video.win.destroy();
    video = null;
    return true;
}
async function exportPdf(sourceRel, outRel, opts) {
    const win = offscreenWindow(1280, 900);
    try {
        await loadAndSettle(win, previewUrl(sourceRel), 900);
        const data = await win.webContents.printToPDF({
            printBackground: true,
            landscape: !!(opts && opts.landscape),
            pageSize: (opts && opts.pageSize) || 'A4',
            margins: { marginType: 'default' }
        });
        const res = await writeFile(outRel, data);
        return res;
    } finally {
        if (!win.isDestroyed()) win.destroy();
    }
}

// ---------------- sessions (chat history per project) ----------------
function sessionsDir() {
    const d = path.join(app.getPath('userData'), 'coder-sessions');
    fs.mkdirSync(d, { recursive: true });
    return d;
}
function sessionFile(id) {
    const clean = String(id || '').replace(/[^a-z0-9_-]/gi, '');
    if (!clean) throw new Error('bad session id');
    return path.join(sessionsDir(), clean + '.json');
}

// ---------------- registration ----------------
function handle(channel, fn) {
    ipcMain.handle(channel, async (_e, ...args) => {
        try { return { ok: true, value: await fn(...args) }; }
        catch (err) { return { ok: false, error: (err && err.message) || String(err) }; }
    });
}

function register(opts) {
    getWin = opts.getWin;
    ensureNodeShim();
    registerPreviewProtocol();

    handle('coder:info', () => ({
        platform: process.platform, arch: process.arch, home: os.homedir(), projectsHome: projectsHome(),
        shell: process.platform === 'win32' ? 'cmd.exe' : (process.env.SHELL || '/bin/zsh'), version: app.getVersion(),
        previewScheme: PREVIEW_SCHEME
    }));
    handle('coder:pick-folder', async () => {
        const res = await dialog.showOpenDialog(getWin(), { title: 'Open a project folder', properties: ['openDirectory', 'createDirectory'] });
        if (res.canceled || !res.filePaths[0]) return null;
        return setWorkspace(res.filePaths[0]);
    });
    handle('coder:new-project', async (name) => {
        const base = projectsHome();
        let n = safeName(name) || 'New project';
        let dir = path.join(base, n);
        let k = 2;
        while (fs.existsSync(dir)) { dir = path.join(base, `${n} ${k++}`); }
        await fsp.mkdir(dir, { recursive: true });
        return setWorkspace(dir);
    });
    handle('coder:set-workspace', (dir) => setWorkspace(dir));
    handle('coder:workspace', () => root ? { root, name: path.basename(root), previewBase: previewUrl('') } : null);
    handle('coder:exists', async (dir) => { const st = await fsp.stat(String(dir)).catch(() => null); return !!(st && st.isDirectory()); });

    handle('coder:list', (rel, depth, limit) => listTree(rel, depth, limit));
    handle('coder:read', (rel, offset, limit) => readText(rel, offset, limit));
    handle('coder:read-raw', (rel) => readRaw(rel));
    handle('coder:write', (rel, content, encoding) => writeFile(rel, content, encoding));
    handle('coder:edit', (rel, o, n, all) => editFile(rel, o, n, all));
    handle('coder:check', (rel) => checkFile(rel));
    handle('coder:delete', (rel) => deletePath(rel));
    handle('coder:search', (pattern, rel, include, max) => searchFiles(pattern, rel, include, max));
    handle('coder:stat', async (rel) => {
        const full = resolveIn(rel);
        const st = await fsp.stat(full).catch(() => null);
        return st ? { path: toRel(full), dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs } : null;
    });
    handle('coder:preview-url', (rel) => previewUrl(rel));

    handle('coder:run', (id, command, o) => runCommand(id, command, o));
    handle('coder:proc-output', (id) => {
        const p = procs.get(id);
        if (!p) throw new Error(`No process with id ${id}.`);
        return { id, command: p.command, output: p.output, done: p.done, code: p.code };
    });
    handle('coder:proc-kill', (id) => { const p = procs.get(id); if (p) killProc(p); return !!p; });
    handle('coder:proc-list', () => Array.from(procs.values()).map((p) => ({ id: p.id, command: p.command, done: p.done, code: p.code, background: p.background, started: p.started })));

    handle('coder:open-path', async (rel) => { const err = await shell.openPath(resolveIn(rel)); if (err) throw new Error(err); return true; });
    handle('coder:reveal', (rel) => { shell.showItemInFolder(resolveIn(rel)); return true; });
    handle('coder:open-external', (url) => { if (/^https?:\/\//i.test(String(url))) shell.openExternal(String(url)); return true; });

    handle('coder:pptx', (rel, spec) => buildPresentation(rel, spec || {}));
    handle('coder:video-begin', (o) => videoBegin(o || {}));
    handle('coder:video-frame', (t) => videoFrame(t));
    handle('coder:video-end', () => videoEnd());
    handle('coder:pdf', (src, out, o) => exportPdf(src, out, o));

    handle('coder:sessions-list', async () => {
        const dir = sessionsDir();
        const files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.json'));
        const out = [];
        for (const f of files) {
            try {
                const j = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8'));
                out.push({ id: j.id, title: j.title, root: j.root, updated: j.updated, created: j.created });
            } catch (e) { /* skip broken */ }
        }
        return out.sort((a, b) => (b.updated || 0) - (a.updated || 0));
    });
    handle('coder:session-load', async (id) => JSON.parse(await fsp.readFile(sessionFile(id), 'utf8')));
    handle('coder:session-save', async (session) => {
        const f = sessionFile(session && session.id);
        const tmp = f + '.tmp';
        await fsp.writeFile(tmp, JSON.stringify(session));
        await fsp.rename(tmp, f);
        return true;
    });
    handle('coder:session-delete', async (id) => { await fsp.rm(sessionFile(id), { force: true }); return true; });

    app.on('before-quit', () => { procs.forEach((p) => killProc(p)); });
}

module.exports = { register, PREVIEW_SCHEME };
