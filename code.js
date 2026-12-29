// Yanai Code: an AI coding agent for the Yanai desktop app.
// The model works in a project folder through tools (files, shell, preview,
// PowerPoint, video and PDF export), similar to Claude Code. File system and
// process access live in the main process (coder-host.js) behind window.yanaiCoder.
(function () {
    'use strict';

    const NATIVE = window.yanaiNative || null;
    const CODER = window.yanaiCoder || null;
    const $ = (id) => document.getElementById(id);
    const CHAT_SITE = 'https://yanai-ai.github.io/YANAI/';

    // ======================================================================
    // Small helpers
    // ======================================================================
    function sget(key) {
        try { return NATIVE ? NATIVE.storageGet(key) : localStorage.getItem(key); } catch (e) { return null; }
    }
    function sset(key, value) {
        try { if (NATIVE) NATIVE.storageSet(key, value); else localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }
    function sjson(key, fallback) {
        try { const v = sget(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
    }
    function esc(v) {
        return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function cleanKey(raw) {
        return String(raw == null ? '' : raw).trim().replace(/^["'`]+|["'`]+$/g, '').replace(/^Bearer\s+/i, '').replace(/\s+/g, '');
    }
    function uid(prefix) { return (prefix || '') + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
    function sleep(ms, signal) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ms);
            if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
        });
    }
    function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
    function fmtBytes(n) {
        if (n == null) return '';
        if (n < 1024) return n + ' B';
        if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
        return (n / 1048576).toFixed(1) + ' MB';
    }
    function tokens(text) { return Math.ceil(String(text || '').length / 3.5); }
    function stripAnsi(s) { return String(s || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r(?!\n)/g, '\n'); }
    function tail(s, n) { s = String(s || ''); return s.length > n ? '…(earlier output trimmed)…\n' + s.slice(-n) : s; }
    function ext(p) { const m = /\.([a-z0-9]+)$/i.exec(String(p || '')); return m ? m[1].toLowerCase() : ''; }
    function baseName(p) { return String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || ''); }
    function isAbort(e) { return e && (e.name === 'AbortError' || /aborted/i.test(e.message || '')); }
    function toast(msg, type) {
        const el = document.createElement('div');
        el.className = 'toast' + (type ? ' ' + type : '');
        el.textContent = msg;
        $('toasts').appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, 3600);
    }
    async function host(name, ...args) {
        if (!CODER || !CODER[name]) throw new Error('This feature needs the Yanai desktop app.');
        const r = await CODER[name](...args);
        if (!r || !r.ok) throw new Error((r && r.error) || 'Request failed');
        return r.value;
    }
    function openExternal(url) { if (CODER) CODER.openExternal(url); else window.open(url, '_blank', 'noopener'); }

    // ======================================================================
    // Settings and providers
    // ======================================================================
    const DEFAULT_SETTINGS = {
        steps: 40, maxOut: 16384, ctx: 0, effort: 'medium', autoPreview: true, mode: 'edits',
        model: 'auto', v: 2
    };
    const settings = Object.assign({}, DEFAULT_SETTINGS, sjson('yanai_code_settings', {}));
    if (!(settings.v >= 2)) {
        // Older versions saved 8K output and no default model; reasoning models need more room, and Auto is the new default.
        if (Number(settings.maxOut) === 8192) settings.maxOut = 16384;
        if (!settings.model) settings.model = 'auto';
        settings.v = 2;
    }
    function saveSettings() { sset('yanai_code_settings', JSON.stringify(settings)); }

    const PROVIDERS = {
        groq: {
            label: 'Groq', keyName: 'yanai_groq_key', needsKey: true, ctxDefault: 6000,
            base: () => 'https://api.groq.com/openai/v1',
            defaults: [
                { id: 'openai/gpt-oss-120b', name: 'GPT-OSS 120B', tag: 'Fast' },
                { id: 'openai/gpt-oss-20b', name: 'GPT-OSS 20B', tag: 'Fastest' },
                { id: 'qwen/qwen3.8-27b', name: 'Qwen 3.8 27B', tag: 'Careful, slow output on free tier' }
            ]
        },
        openrouter: {
            label: 'OpenRouter', keyName: 'yanai_or_key', needsKey: true, ctxDefault: 48000,
            base: () => 'https://openrouter.ai/api/v1',
            defaults: [
                { id: 'nvidia/nemotron-3.5-super-vl:free', name: 'Nvidia Nemotron 3.5 Super VL', tag: 'Best for coding' },
                { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nvidia Nemotron 3 Ultra', tag: 'Strongest, slower' },
                { id: 'nvidia/nemotron-3.5-lightning:free', name: 'Nvidia Nemotron 3.5 Lightning', tag: 'Fast' }
            ]
        },
    };
    function providerKey(pid) { const p = PROVIDERS[pid]; return p && p.keyName ? cleanKey(sget(p.keyName)) : ''; }
    function providerReady(pid) { return !!PROVIDERS[pid] && !!providerKey(pid); }
    function anyProviderReady() { return Object.keys(PROVIDERS).some(providerReady); }

    const modelCache = sjson('yanai_code_models', {});
    function saveModelCache() { sset('yanai_code_models', JSON.stringify(modelCache)); }
    const learned = sjson('yanai_code_learned', {}); // per-model limits learned from errors/headers
    function saveLearned() { sset('yanai_code_learned', JSON.stringify(learned)); }

    async function fetchModels(pid) {
        const p = PROVIDERS[pid];
        const key = providerKey(pid);
        const headers = key ? { Authorization: 'Bearer ' + key } : {};
        const base = p.base();
        if (!base) throw new Error('No URL set.');
        const res = await fetch(base + '/models', { headers, signal: AbortSignal.timeout(15000) });
        if (!res.ok) {
            if (res.status === 401 || res.status === 403) throw new Error(`${p.label} rejected the API key.`);
            throw new Error(`${p.label} answered HTTP ${res.status}.`);
        }
        const json = await res.json();
        let list = (json.data || json.models || []).map((m) => ({
            id: m.id || m.name, name: m.name && m.name !== m.id ? m.name : (m.id || m.name),
            ctx: m.context_window || m.context_length || (m.top_provider && m.top_provider.context_length) || 0,
            tools: Array.isArray(m.supported_parameters) ? m.supported_parameters.includes('tools') : null,
            free: m.pricing ? (Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0) : null,
            active: m.active
        })).filter((m) => m.id);
        if (pid === 'groq') list = list.filter((m) => m.active !== false && !/whisper|tts|guard|playai|orpheus|compound|allam|safeguard/i.test(m.id));
        if (pid === 'openrouter') list = list.filter((m) => (m.free || /:free$/.test(m.id)) && m.tools !== false);
        list.sort((a, b) => a.name.localeCompare(b.name));
        modelCache[pid] = { at: Date.now(), list };
        saveModelCache();
        return list;
    }
    function modelsFor(pid) {
        const p = PROVIDERS[pid];
        const cached = modelCache[pid] && modelCache[pid].list;
        // Only the original Yanai models are offered; the provider's list just adds context sizes.
        return p.defaults.map((d) => Object.assign({}, (cached || []).find((m) => m.id === d.id), d));
    }
    // Auto tries the strongest free models first and moves on when one hits a limit.
    // In tests, OpenRouter's Nemotron models solved multi-file bug fixes most reliably;
    // Groq's models have separate daily allowances, so together they last much longer.
    const AUTO_ORDER = ['openrouter|nvidia/nemotron-3.5-super-vl:free', 'openrouter|nvidia/nemotron-3-ultra-550b-a55b:free',
        'groq|openai/gpt-oss-120b', 'groq|openai/gpt-oss-20b', 'groq|qwen/qwen3.8-27b', 'openrouter|nvidia/nemotron-3.5-lightning:free'];
    function coolKey(pid, id) { return pid + '|' + id; }
    function coolingUntil(pid, id) {
        const c = learned.cool || {};
        return Math.max(c[coolKey(pid, id)] || 0, pid === 'openrouter' ? (c['openrouter|*'] || 0) : 0);
    }
    function isCooling(pid, id) { return coolingUntil(pid, id) > Date.now(); }
    function coolModel(model, seconds, wholeProvider) {
        learned.cool = learned.cool || {};
        const now = Date.now();
        Object.keys(learned.cool).forEach((k) => { if (learned.cool[k] < now) delete learned.cool[k]; });
        learned.cool[wholeProvider ? model.pid + '|*' : coolKey(model.pid, model.id)] = now + Math.max(5, seconds) * 1000;
        saveLearned();
    }
    function modelInfo(pid, id) {
        const m = modelsFor(pid).find((x) => x.id === id);
        return { pid, id, name: (m && m.name) || id, ctx: (m && m.ctx) || 0 };
    }
    function autoCandidates() {
        return AUTO_ORDER.map((k) => { const [pid, ...r] = k.split('|'); return { pid, id: r.join('|') }; }).filter((c) => providerReady(c.pid));
    }
    function autoModel() {
        const list = autoCandidates();
        if (!list.length) return null;
        const free = list.find((c) => !isCooling(c.pid, c.id));
        if (free) return Object.assign(modelInfo(free.pid, free.id), { auto: true });
        const soonest = list.slice().sort((a, b) => coolingUntil(a.pid, a.id) - coolingUntil(b.pid, b.id))[0];
        return Object.assign(modelInfo(soonest.pid, soonest.id), { auto: true, allCooling: coolingUntil(soonest.pid, soonest.id) });
    }
    function currentModel() {
        if (String(settings.model || 'auto') === 'auto') return autoModel();
        let [pid, ...rest] = String(settings.model || '').split('|');
        let id = rest.join('|');
        if (!pid || !PROVIDERS[pid] || !id || !providerReady(pid)) {
            for (const p of ['groq', 'openrouter']) {
                if (providerReady(p)) { const l = modelsFor(p); if (l.length) { pid = p; id = l[0].id; break; } }
            }
            if (!pid || !id || !PROVIDERS[pid]) return null;
        }
        const m = modelsFor(pid).find((x) => x.id === id);
        return { pid, id, name: (m && m.name) || id, ctx: (m && m.ctx) || 0 };
    }
    function contextBudget(model) {
        if (settings.ctx > 0) return settings.ctx;
        const p = PROVIDERS[model.pid];
        let budget = p.ctxDefault;
        const l = learned[model.pid + '|' + model.id];
        if (model.pid === 'groq') {
            // Groq's free tier allows about 8K tokens a minute; leave room for the reply.
            const tpm = (l && l.tpm) || 8000;
            budget = Math.round(tpm * 0.72);
        }
        if (model.ctx) budget = Math.min(budget, Math.round(model.ctx * 0.7));
        if (l && l.budget) budget = Math.min(budget, l.budget);
        return Math.max(2500, budget);
    }
    function maxOutFor(model) {
        let out = Number(settings.maxOut) || 8192;
        const l = learned[model.pid + '|' + model.id];
        if (l && l.maxOut) out = Math.min(out, l.maxOut);
        if (/qwen/i.test(model.id)) out = Math.min(out, 16384);
        return out;
    }

    // ======================================================================
    // State
    // ======================================================================
    const S = {
        info: null,
        ws: null,              // { root, name }
        sessions: [],          // summaries
        session: null,         // full current session
        running: false,
        abort: null,
        queue: [],
        turn: -1,              // index of the user message driving the current run
        procBlocks: new Map(), // proc id -> { block element, output }
        term: new Map(),       // proc id -> terminal item
        preview: { target: null, kind: null, console: [], waiters: [], procId: null },
        files: { entries: [], expanded: new Set(), selected: null },
        lastCtx: 0
    };
    function newSession(root) {
        return { id: uid('s'), title: 'New session', root, created: Date.now(), updated: Date.now(), messages: [], meta: {}, todos: [], checkpoints: {}, allowCmds: [] };
    }
    const saveSessionSoon = debounce(() => saveSession(), 400);
    async function saveSession() {
        const s = S.session;
        if (!s || !s.messages.length) return;
        s.updated = Date.now();
        try { await host('sessionSave', s); } catch (e) { console.warn('save failed', e); }
        sset('yanai_code_last_session', s.id);
        refreshSessionList();
    }

    // ======================================================================
    // Workspace & sessions UI
    // ======================================================================
    function recentRoots() { return sjson('yanai_code_recent', []); }
    function pushRecent(root) {
        const list = recentRoots().filter((r) => r !== root);
        list.unshift(root);
        sset('yanai_code_recent', JSON.stringify(list.slice(0, 10)));
    }
    async function useWorkspace(ws, opts) {
        if (!ws) return;
        if (S.running) { toast('Stop the current task before switching projects.', 'error'); return; }
        S.ws = ws;
        pushRecent(ws.root);
        sset('yanai_code_last_root', ws.root);
        $('ws-name').textContent = ws.name;
        $('ws-path').textContent = ws.root;
        $('ws-path').title = ws.root;
        $('empty-ws').textContent = ws.name;
        $('files-root').textContent = ws.name;
        S.files.expanded = new Set();
        S.files.selected = null;
        resetPreview();
        if (!(opts && opts.keepSession)) {
            const last = S.sessions.find((x) => x.root === ws.root);
            if (opts && opts.sessionId) await loadSession(opts.sessionId, true);
            else if (last && opts && opts.resume) await loadSession(last.id, true);
            else startSession();
        }
        refreshFiles();
        renderShell();
    }
    async function pickFolder() {
        try { const ws = await host('pickFolder'); if (ws) await useWorkspace(ws, { resume: true }); }
        catch (e) { toast(e.message, 'error'); }
    }
    async function newProject() {
        const name = await promptDialog('New project', 'A folder with this name is created in Documents › Yanai Projects.', 'my-app');
        if (!name) return;
        try { await useWorkspace(await host('newProject', name)); } catch (e) { toast(e.message, 'error'); }
    }
    async function openRoot(root, sessionId) {
        try {
            if (!(await host('exists', root))) { toast('That folder no longer exists.', 'error'); return; }
            await useWorkspace(await host('setWorkspace', root), { sessionId, resume: !sessionId });
        } catch (e) { toast(e.message, 'error'); }
    }
    function startSession() {
        if (S.running) { toast('Stop the current task first.', 'error'); return; }
        if (!S.ws) { renderShell(); return; }
        S.session = newSession(S.ws.root);
        renderTranscript();
        renderShell();
        $('input').focus();
    }
    async function loadSession(id, skipWorkspace) {
        if (S.running) { toast('Stop the current task first.', 'error'); return; }
        try {
            const s = await host('sessionLoad', id);
            s.meta = s.meta || {}; s.todos = s.todos || []; s.checkpoints = s.checkpoints || {}; s.allowCmds = s.allowCmds || [];
            if (!skipWorkspace && (!S.ws || S.ws.root !== s.root)) {
                if (!(await host('exists', s.root))) { toast('The project folder for this session no longer exists.', 'error'); return; }
                await useWorkspace(await host('setWorkspace', s.root), { keepSession: true });
            }
            S.session = s;
            sset('yanai_code_last_session', s.id);
            renderTranscript();
            renderShell();
            scrollBottom(true);
        } catch (e) { toast('Could not open that session: ' + e.message, 'error'); }
    }
    async function deleteSession(id) {
        if (!window.confirm('Delete this session? Files in your project are not affected.')) return;
        try { await host('sessionDelete', id); } catch (e) { /* ignore */ }
        if (S.session && S.session.id === id) startSession();
        refreshSessionList();
    }
    async function refreshSessionList() {
        try { S.sessions = await host('sessionsList'); } catch (e) { S.sessions = []; }
        renderSessionList();
        renderRecent();
    }
    function renderSessionList() {
        const box = $('session-list');
        const cur = S.session && S.session.id;
        const root = S.ws && S.ws.root;
        const mine = S.sessions.filter((s) => s.root === root);
        const others = S.sessions.filter((s) => s.root !== root).slice(0, 40);
        const item = (s) => `<button class="session-item ${s.id === cur ? 'active' : ''}" data-session="${esc(s.id)}" data-root="${esc(s.root)}" title="${esc(s.title)}">
            <span class="s-title">${esc(s.title || 'Untitled')}</span><span class="s-del" data-del="${esc(s.id)}" title="Delete"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></span></button>`;
        let html = '';
        if (S.session && !S.session.messages.length && S.ws) html += `<button class="session-item active"><span class="s-title">New session</span></button>`;
        html += mine.map(item).join('');
        if (!mine.length && !html) html += `<div class="session-group">No sessions in this project yet</div>`;
        const byRoot = {};
        others.forEach((s) => { (byRoot[s.root] = byRoot[s.root] || []).push(s); });
        Object.keys(byRoot).forEach((r) => { html += `<div class="session-group" title="${esc(r)}">${esc(baseName(r))}</div>` + byRoot[r].map(item).join(''); });
        box.innerHTML = html;
    }
    function renderRecent() {
        const roots = recentRoots();
        $('ws-recent').innerHTML = roots.length
            ? roots.map((r) => `<button data-root="${esc(r)}">${esc(baseName(r))}<small>${esc(r)}</small></button>`).join('')
            : '<div class="pop-empty">No recent projects</div>';
        $('welcome-recent').innerHTML = roots.length
            ? '<h4>Recent projects</h4>' + roots.slice(0, 6).map((r) => `<button class="recent-item" data-root="${esc(r)}"><span>${esc(baseName(r))}</span><small>${esc(r)}</small></button>`).join('')
            : '';
    }

    const SUGGESTIONS = [
        ['M4 6h16M4 12h10M4 18h7', 'Build a playable Snake game in one HTML file with a high-score table'],
        ['M3 5h18v12H3zM8 21h8M12 17v4', 'Make a 6-slide PowerPoint pitch deck for a coffee subscription startup'],
        ['M5 3l14 9-14 9z', 'Create a 6-second animated logo intro and export it as an MP4 video'],
        ['M12 2l3 7h7l-5.5 4.5L18 21l-6-4-6 4 1.5-7.5L2 9h7z', 'Design a modern landing page for a fitness app, then export it as a PDF'],
        ['M16 18l6-6-6-6M8 6l-6 6 6 6', 'Scaffold a Vite + React todo app and start the dev server'],
        ['M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z', 'Explain how this project works and suggest improvements']
    ];
    function renderShell() {
        const hasWs = !!S.ws;
        const empty = hasWs && S.session && !S.session.messages.length;
        $('app').classList.toggle('no-ws', !hasWs);
        $('welcome').classList.toggle('hidden', hasWs);
        $('empty').classList.toggle('hidden', !empty);
        $('transcript').classList.toggle('hidden', !hasWs || empty);
        $('session-title').textContent = hasWs ? (S.session ? S.session.title : 'New session') : 'Yanai Code';
        $('composer').style.opacity = hasWs ? '' : '.55';
        $('input').disabled = !hasWs;
        $('input').placeholder = hasWs ? 'Ask Yanai to build, fix or explain something…' : 'Open a project folder to start';
        $('suggestions').innerHTML = SUGGESTIONS.map(([d, t]) => `<button class="suggestion" data-suggest="${esc(t)}"><svg viewBox="0 0 24 24"><path d="${d}"/></svg><span>${esc(t)}</span></button>`).join('');
        const keyNote = $('welcome-key');
        const ready = anyProviderReady();
        keyNote.classList.toggle('hidden', ready);
        keyNote.innerHTML = 'To start, add a free <a href="#" data-action="settings">Groq or OpenRouter key</a>.';
        $('key-dot').classList.toggle('missing', !ready);
        renderModelLabel();
        renderModeLabel();
        renderTodos();
        renderSessionList();
        updateButtons();
    }
    function updateButtons() {
        $('send-btn').classList.toggle('hidden', S.running && !$('input').value.trim());
        $('stop-btn').classList.toggle('hidden', !S.running);
        $('send-btn').disabled = !S.ws;
        $('run-status').classList.toggle('hidden', !S.running);
        const q = S.queue.length;
        $('queue-note').classList.toggle('hidden', !q);
        $('queue-note').textContent = q ? `${q} message${q > 1 ? 's' : ''} queued: Yanai reads ${q > 1 ? 'them' : 'it'} after the current step.` : '';
    }
    function setStatus(text) { S.statusText = text || 'Working…'; renderStatus(); }
    function renderStatus() {
        const el = $('run-status-text');
        if (!el) return;
        const secs = S.running && S.runStart ? Math.round((Date.now() - S.runStart) / 1000) : 0;
        el.textContent = (S.statusText || 'Working…') + (secs >= 3 ? ` · ${secs >= 60 ? Math.floor(secs / 60) + 'm ' : ''}${secs % 60}s` : '');
    }

    // ======================================================================
    // Transcript rendering
    // ======================================================================
    function md(text) {
        let html = '';
        try { html = window.marked ? window.marked.parse(String(text || ''), { gfm: true, breaks: false }) : esc(text); }
        catch (e) { html = esc(text); }
        return window.DOMPurify ? window.DOMPurify.sanitize(html, { ADD_ATTR: ['target'] }) : html;
    }
    function enhance(el) {
        el.querySelectorAll('pre code').forEach((c) => {
            if (window.hljs && !c.dataset.hl) { try { window.hljs.highlightElement(c); } catch (e) { /* ignore */ } c.dataset.hl = '1'; }
            const pre = c.parentElement;
            if (pre && !pre.querySelector('.copy-code')) {
                const b = document.createElement('button');
                b.className = 'copy-code'; b.textContent = 'Copy';
                b.onclick = () => { navigator.clipboard.writeText(c.innerText).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); }); };
                pre.appendChild(b);
            }
        });
        el.querySelectorAll(':not(pre) > code').forEach((c) => {
            const t = c.textContent.trim();
            if (/^[\w./\\-]+\.[a-z0-9]{1,6}$/i.test(t) && !/^https?:/i.test(t)) { c.classList.add('path-link'); c.style.cursor = 'pointer'; c.title = 'Open'; }
        });
    }
    function scrollBottom(force) {
        const sc = $('scroller');
        const near = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 160;
        if (force || near) sc.scrollTop = sc.scrollHeight;
    }

    const TOOL_LABELS = {
        list_files: 'List', read_file: 'Read', write_file: 'Write', edit_file: 'Edit', delete_file: 'Delete', search_files: 'Search',
        run_command: 'Run', process: 'Process', open_preview: 'Preview', create_presentation: 'Slides', render_video: 'Video',
        export_pdf: 'PDF', update_todos: 'Plan', fetch_url: 'Fetch', generate_image: 'Image', append_file: 'Append'
    };
    function parseArgs(call) {
        const raw = call && call.function ? call.function.arguments : '';
        if (raw && typeof raw === 'object') return raw;
        if (!raw) return {};
        try { return JSON.parse(raw); } catch (e) { /* try repair */ }
        try {
            let s = String(raw).trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
            s = s.replace(/,\s*([}\]])/g, '$1');
            return JSON.parse(s);
        } catch (e) { return { __invalid: String(raw).slice(0, 400) }; }
    }
    function toolName(call) { return String((call.function && call.function.name) || '').split(/[.:]/).pop().trim(); }
    function toolTarget(name, a) {
        switch (name) {
            case 'run_command': return a.command || '';
            case 'search_files': return (a.pattern || '') + (a.include ? `  (${a.include})` : '');
            case 'process': return `${a.action || ''} ${a.id || ''}`;
            case 'open_preview': return a.target || '';
            case 'render_video': return a.output || a.source || '';
            case 'export_pdf': return a.output || '';
            case 'update_todos': return '';
            case 'fetch_url': return a.url || '';
            default: return a.path || '.';
        }
    }
    function lineDiff(a, b) {
        const A = String(a || '').split('\n'), B = String(b || '').split('\n');
        let pre = 0; while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
        let suf = 0; while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
        const midA = A.slice(pre, A.length - suf), midB = B.slice(pre, B.length - suf);
        const out = [];
        A.slice(Math.max(0, pre - 2), pre).forEach((l) => out.push(['c', l]));
        if (midA.length * midB.length < 40000) {
            // LCS for a readable interleaved diff
            const n = midA.length, m = midB.length;
            const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
            for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
            let i = 0, j = 0;
            while (i < n || j < m) {
                if (i < n && j < m && midA[i] === midB[j]) { out.push(['c', midA[i]]); i++; j++; }
                else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push(['a', midB[j]]); j++; }
                else { out.push(['d', midA[i]]); i++; }
            }
        } else { midA.forEach((l) => out.push(['d', l])); midB.forEach((l) => out.push(['a', l])); }
        A.slice(A.length - suf, A.length - suf + 2).forEach((l) => out.push(['c', l]));
        return out;
    }
    function diffHtml(rows, max) {
        const lim = max || 400;
        let html = rows.slice(0, lim).map(([k, l]) => `<div class="${k}">${k === 'a' ? '+ ' : k === 'd' ? '- ' : '  '}${esc(l)}</div>`).join('');
        if (rows.length > lim) html += `<div class="gap">… ${rows.length - lim} more lines</div>`;
        return `<div class="diff">${html}</div>`;
    }
    function codeHtml(text, path, maxChars) {
        let t = String(text || '');
        const cut = t.length > (maxChars || 20000);
        if (cut) t = t.slice(0, maxChars || 20000);
        let inner = esc(t);
        const lang = langFor(path);
        if (window.hljs && lang && window.hljs.getLanguage(lang) && t.length < 60000) {
            try { inner = window.hljs.highlight(t, { language: lang, ignoreIllegals: true }).value; } catch (e) { /* plain */ }
        }
        return `<pre><code class="hljs">${inner}${cut ? '\n…' : ''}</code></pre>`;
    }
    function langFor(path) {
        const e = ext(path);
        return ({ js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby',
            rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', swift: 'swift',
            html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', css: 'css', scss: 'scss', less: 'less', json: 'json', md: 'markdown', yml: 'yaml',
            yaml: 'yaml', toml: 'ini', ini: 'ini', sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', sql: 'sql', lua: 'lua', dart: 'dart', r: 'r' })[e] || '';
    }

    function renderTranscript() {
        const box = $('transcript');
        box.innerHTML = '';
        S.procBlocks.clear();
        const s = S.session;
        if (!s) return;
        const results = {};
        s.messages.forEach((m) => { if (m.role === 'tool') results[m.tool_call_id] = m.content; });
        s.messages.forEach((m, i) => {
            if (m.role === 'user') box.appendChild(userNode(m, i));
            else if (m.role === 'assistant') box.appendChild(assistantNode(m, results));
            else if (m.role === 'ui') box.appendChild(uiNode(m));
        });
        renderTodos();
    }
    function userNode(m, index) {
        const wrap = document.createElement('div');
        wrap.className = 'msg-user-wrap';
        wrap.innerHTML = `<div class="msg-user"></div><div class="msg-user-actions">
            <button class="link-btn" data-copy-msg="${index}">Copy</button>
            <button class="link-btn" data-rewind="${index}" title="Undo the file changes made from this message on, and edit it">Rewind</button></div>`;
        wrap.querySelector('.msg-user').textContent = m.content;
        return wrap;
    }
    function assistantNode(m, results) {
        const frag = document.createElement('div');
        frag.style.display = 'contents';
        if (m.reasoning) frag.appendChild(thinkingNode(m.reasoning, false, m.thinkMs));
        if (m.content && String(m.content).trim()) {
            const d = document.createElement('div');
            d.className = 'msg-ai';
            d.innerHTML = md(m.content);
            enhance(d);
            frag.appendChild(d);
        }
        (m.tool_calls || []).forEach((call) => {
            const name = toolName(call);
            if (name === 'update_todos') return;
            frag.appendChild(toolBlock(call, (S.session.meta || {})[call.id] || {}, results[call.id]));
        });
        return frag;
    }
    function uiNode(m) {
        const d = document.createElement('div');
        if (m.kind === 'error') {
            d.className = 'err-card';
            d.innerHTML = `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg><div>${esc(m.text)}${m.settings ? '<div><button class="btn btn-sm" data-action="settings">Open settings</button></div>' : ''}</div>`;
        } else if (m.kind === 'changes') {
            const files = m.files || [];
            const time = m.secs ? ` · ${m.secs >= 60 ? Math.floor(m.secs / 60) + 'm ' : ''}${m.secs % 60}s` : '';
            const htmlFile = files.find((f) => /(^|\/)index\.html?$/i.test(f)) || files.find((f) => /\.html?$/i.test(f));
            d.className = 'changes-card';
            d.innerHTML = `<div class="changes-head"><svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg><span>${files.length} file${files.length === 1 ? '' : 's'} changed${time}</span>${htmlFile ? `<button class="btn btn-sm" data-open="${esc(htmlFile)}">Open preview</button>` : ''}</div>
                <div class="changes-list">${files.map((f) => `<button class="changes-file" data-open="${esc(f)}" title="Open ${esc(f)}">${esc(f)}</button>`).join('')}</div>`;
        } else { d.className = 'sys-note'; d.textContent = m.text; }
        return d;
    }
    function thinkingNode(text, open, ms) {
        const d = document.createElement('details');
        d.className = 'thinking';
        if (open) d.open = true;
        const label = open ? 'Thinking…' : ms ? `Thought for ${Math.max(1, Math.round(ms / 1000))}s` : 'Thought';
        d.innerHTML = `<summary><svg viewBox="0 0 24 24"><path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/></svg><span class="think-label">${label}</span></summary><div class="thinking-body"></div>`;
        d.querySelector('.thinking-body').textContent = text;
        return d;
    }

    function toolBlock(call, meta, result) {
        const name = toolName(call);
        const a = parseArgs(call);
        const el = document.createElement('div');
        el.className = 'tool ' + (meta.status || (result != null ? 'ok' : 'running'));
        el.dataset.call = call.id;
        const target = toolTarget(name, a);
        const clickable = ['read_file', 'write_file', 'append_file', 'edit_file', 'create_presentation', 'render_video', 'export_pdf', 'open_preview', 'generate_image'].includes(name);
        el.innerHTML = `<button class="tool-head"><span class="tool-dot"></span><span class="tool-name">${esc(TOOL_LABELS[name] || name || 'Tool')}</span>
            <span class="tool-target ${clickable ? 'clickable' : ''}" ${clickable ? `data-open="${esc(name === 'render_video' || name === 'export_pdf' ? (a.output || '') : name === 'open_preview' ? (a.target || '') : name === 'generate_image' && meta.image ? meta.image : (a.path || ''))}"` : ''}>${esc(target)}</span>
            <span class="tool-sum"></span><svg class="tool-toggle" viewBox="0 0 24 24"><path d="M8 10l4 4 4-4"/></svg></button>
            <div class="tool-body"></div>`;
        fillToolBlock(el, name, a, meta, result);
        return el;
    }
    function fillToolBlock(el, name, a, meta, result) {
        const sum = el.querySelector('.tool-sum');
        const body = el.querySelector('.tool-body');
        let s = meta.summary || '';
        let html = '';
        const res = result == null ? '' : String(result);
        switch (name) {
            case 'write_file': case 'append_file': {
                const content = typeof a.content === 'string' ? a.content : JSON.stringify(a.content, null, 2);
                const lines = String(content || '').split('\n').length;
                if (!s) s = `<span class="add">+${lines}</span> lines`;
                html = meta.before != null ? diffHtml(lineDiff(meta.before, content), 500) : codeHtml(content, a.path, 30000);
                break;
            }
            case 'edit_file': {
                const rows = lineDiff(a.old_string, a.new_string);
                const add = rows.filter((r) => r[0] === 'a').length, del = rows.filter((r) => r[0] === 'd').length;
                if (!s) s = `<span class="add">+${add}</span> <span class="del">−${del}</span>`;
                html = diffHtml(rows);
                break;
            }
            case 'run_command':
                html = `<pre class="proc-out">${esc(stripAnsi(meta.output || res))}</pre>`;
                break;
            case 'create_presentation':
                if (!s) s = `${(a.slides || []).length} slides`;
                html = `<div class="slides-mini">${slidesHtml(a, 6)}</div>`;
                break;
            case 'render_video':
                html = '<div class="tool-progress"><div></div></div>' + (res ? `<pre>${esc(res)}</pre>` : '');
                break;
            case 'generate_image':
                html = `<div class="gen-img">${meta.image ? `<img src="${esc(previewSrc(meta.image))}" alt="${esc(a.prompt || '')}">` : ''}<p>${esc(a.prompt || '')}</p>${meta.error ? `<pre>${esc(res)}</pre>` : ''}</div>`;
                break;
            case 'read_file': case 'list_files': case 'search_files': case 'fetch_url': case 'process': case 'open_preview': case 'export_pdf': case 'delete_file':
                html = res ? `<pre>${esc(res.length > 12000 ? res.slice(0, 12000) + '\n…' : res)}</pre>` : '';
                break;
            default:
                html = res ? `<pre>${esc(res.slice(0, 8000))}</pre>` : '';
        }
        if (a.__invalid) html = `<pre>Invalid arguments from the model:\n${esc(a.__invalid)}</pre>`;
        if (meta.error && name !== 'run_command') html = `<pre>${esc(res)}</pre>` + html;
        sum.innerHTML = s;
        body.innerHTML = html;
        if (name === 'render_video' && meta.progress != null) setProgress(el, meta.progress);
    }
    function setProgress(el, p) { const bar = el.querySelector('.tool-progress > div'); if (bar) bar.style.width = Math.round(p * 100) + '%'; }
    function blockFor(id) { return $('transcript').querySelector(`.tool[data-call="${CSS.escape(id)}"]`); }
    function setBlockStatus(id, status, summaryHtml) {
        const el = blockFor(id);
        const meta = S.session.meta[id] = Object.assign(S.session.meta[id] || {}, { status });
        if (summaryHtml != null) meta.summary = summaryHtml;
        if (!el) return;
        el.className = 'tool ' + status + (el.classList.contains('open') ? ' open' : '');
        if (summaryHtml != null) el.querySelector('.tool-sum').innerHTML = summaryHtml;
    }
    function refreshBlock(call, result) {
        const el = blockFor(call.id);
        if (!el) return;
        fillToolBlock(el, toolName(call), parseArgs(call), S.session.meta[call.id] || {}, result);
    }

    function renderTodos() {
        const box = $('todos');
        const list = (S.session && S.session.todos) || [];
        if (!list.length) { box.classList.add('hidden'); return; }
        const done = list.filter((t) => t.status === 'completed').length;
        box.classList.remove('hidden');
        box.innerHTML = `<div class="todos-head"><span>Plan</span><span>${done}/${list.length}</span></div>` +
            list.map((t) => `<div class="todo ${esc(t.status || 'pending')}"><span class="todo-box"></span><span>${esc(t.content || t.task || '')}</span></div>`).join('');
    }

    // ======================================================================
    // Agent: tools
    // ======================================================================
    const P = (type, description, extra) => Object.assign({ type, description }, extra || {});
    const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required: required || [] } } });
    const CORE_TOOLS = [
        fn('list_files', 'List files and folders in the project (tree). Heavy folders like node_modules are skipped.', { path: P('string', 'Folder, default "."'), depth: P('integer', 'Levels, default 2') }),
        fn('read_file', 'Read a text file. Returns lines prefixed with line numbers (the numbers are not part of the file).', { path: P('string', 'File path'), offset: P('integer', 'First line (1-based)'), limit: P('integer', 'Max lines, default 2000') }, ['path']),
        fn('write_file', 'Create a file, or replace a whole file, with the complete content. Folders are created as needed.', { path: P('string', 'File path'), content: P('string', 'The complete file content') }, ['path', 'content']),
        fn('append_file', 'Add text to the end of a file (creates it if missing). Use it to write a very large file in parts: write_file with the first part, then append_file for each next part.', { path: P('string', 'File path'), content: P('string', 'Text to add at the end') }, ['path', 'content']),
        fn('edit_file', 'Replace an exact snippet in a file. old_string must match the file exactly (whitespace included) and be unique unless replace_all is true. Read the file first.', { path: P('string', 'File path'), old_string: P('string', 'Exact text to replace'), new_string: P('string', 'Replacement text'), replace_all: P('boolean', 'Replace every occurrence') }, ['path', 'old_string', 'new_string']),
        fn('delete_file', 'Delete a file or folder in the project.', { path: P('string', 'Path to delete') }, ['path']),
        fn('search_files', 'Search file contents with a regular expression (case-insensitive). Use include to filter file names, e.g. "*.js". With pattern ".*" it lists matching files.', { pattern: P('string', 'Regex'), path: P('string', 'Folder, default "."'), include: P('string', 'Glob such as *.ts or src/**/*.css') }, ['pattern']),
        fn('run_command', 'Run a shell command in the project folder and return its output. Use background=true for servers and watchers (dev servers, npm start); localhost URLs they print open in the preview.', { command: P('string', 'Shell command'), background: P('boolean', 'Keep running in the background'), timeout_seconds: P('integer', 'Default 120, max 1800'), cwd: P('string', 'Subfolder to run in') }, ['command']),
        fn('process', 'Check or stop background processes started with run_command.', { action: P('string', 'output | stop | list', { enum: ['output', 'stop', 'list'] }), id: P('string', 'Process id') }, ['action']),
        fn('open_preview', 'Show a file (HTML, image, video, PDF, slides, markdown, code) or a URL in the preview pane. For web pages it waits for the page to load and returns console errors, so you can fix them.', { target: P('string', 'File path or http(s) URL') }, ['target']),
        fn('update_todos', 'Keep a short task list for multi-step work. Send the whole list each time; exactly one item should be in_progress.', {
            todos: P('array', 'Tasks', { items: { type: 'object', properties: { content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] } }, required: ['content', 'status'] } })
        }, ['todos'])
    ];
    const MEDIA_TOOLS = [
        fn('create_presentation', 'Create a real PowerPoint (.pptx) deck. Layouts: title, section, bullets, two-column (bullets + right), image (bullets + image path/URL), chart (bullets + chart), code. Keep 3-6 bullets per slide.', {
            path: P('string', 'Output path ending in .pptx'), title: P('string', 'Deck title'),
            theme: P('string', 'dark | light | ocean | sunset | forest | corporate', { enum: ['dark', 'light', 'ocean', 'sunset', 'forest', 'corporate'] }),
            accent: P('string', 'Optional accent hex color'),
            slides: P('array', 'Slides in order', { items: { type: 'object', properties: {
                layout: { type: 'string', enum: ['title', 'section', 'bullets', 'two-column', 'image', 'chart', 'code'] }, title: { type: 'string' }, subtitle: { type: 'string' },
                bullets: { type: 'array', items: { type: 'string' } }, right: { type: 'array', items: { type: 'string' } }, image: { type: 'string' }, code: { type: 'string' }, notes: { type: 'string' },
                chart: { type: 'object', properties: { type: { type: 'string', enum: ['bar', 'line', 'pie', 'doughnut'] }, labels: { type: 'array', items: { type: 'string' } }, values: { type: 'array', items: { type: 'number' } }, name: { type: 'string' } } }
            } } })
        }, ['path', 'slides']),
        fn('render_video', 'Record an HTML animation to a video file (.mp4 or .webm). Write the animation first as an HTML page sized to the video. Frame-exact capture works for CSS animations and for pages that define window.renderFrame(t) (draw the frame at t seconds); other pages are recorded in real time.', {
            source: P('string', 'HTML file to record'), output: P('string', 'Output path, e.g. out/intro.mp4'), duration: P('number', 'Seconds, default 5, max 120'),
            fps: P('integer', 'Frames per second, default 30'), width: P('integer', 'Default 1280'), height: P('integer', 'Default 720')
        }, ['source', 'output']),
        fn('export_pdf', 'Print an HTML file to PDF (documents, reports, resumes, posters).', { source: P('string', 'HTML file'), output: P('string', 'Output .pdf path'), landscape: P('boolean', 'Landscape pages') }, ['source', 'output'])
    ];
    const IMAGE_TOOLS = [
        fn('generate_image', 'Create a real image (photo, illustration, 3D render, texture, character or product art) from a text prompt and save it in the project as a .jpg. Use it for website heroes, product photos, backgrounds, game art and slide images instead of placeholders. The free service makes about one image per 45 seconds, so create only the images you need.', {
            prompt: P('string', 'Detailed description: subject, style, lighting, colors, composition'), path: P('string', 'Where to save, e.g. assets/hero.jpg'),
            width: P('integer', 'Pixels, default 1024 (max 1280)'), height: P('integer', 'Pixels, default 768 (max 1280)')
        }, ['prompt', 'path'])
    ];
    const WEB_TOOLS = [
        fn('fetch_url', 'Fetch a web page or API URL and return its text (docs, JSON, examples).', { url: P('string', 'http(s) URL') }, ['url'])
    ];
    function toolsForSession() {
        const text = (S.session.messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
        const used = new Set();
        S.session.messages.forEach((m) => (m.tool_calls || []).forEach((c) => used.add(toolName(c))));
        let tools = CORE_TOOLS.slice();
        if (/slide|deck|present|pptx|powerpoint|keynote|video|mp4|webm|movie|clip|anim|gif|pdf|document|report|resume|cv\b|brochure|poster|flyer|export/i.test(text) || ['create_presentation', 'render_video', 'export_pdf'].some((t) => used.has(t))) tools = tools.concat(MEDIA_TOOLS);
        if (/image|photo|picture|hero|landing|website|web ?site|home ?page|page|logo|illustrat|background|banner|avatar|artwork|game|sprite|thumbnail|slide|deck|poster|portfolio|store|shop|menu|restaurant|blog|product/i.test(text) || used.has('generate_image')) tools = tools.concat(IMAGE_TOOLS);
        if (/https?:\/\/|docs|documentation|api|fetch|website|url|download|latest|version/i.test(text) || used.has('fetch_url')) tools = tools.concat(WEB_TOOLS);
        return tools;
    }

    let projectSnapshot = { listing: '', instructions: '' };
    async function refreshProjectSnapshot() {
        projectSnapshot = { listing: '', instructions: '' };
        try {
            const t = await host('list', '.', 1, 60);
            projectSnapshot.listing = t.entries.map((e) => (e.depth ? '  ' : '') + e.path + (e.dir ? '/' : '')).join('\n') + (t.truncated ? '\n…' : '');
            for (const f of ['YANAI.md', 'AGENTS.md', 'CLAUDE.md']) {
                if (t.entries.some((e) => e.path === f)) {
                    const r = await host('readRaw', f);
                    if (r && r.text) { projectSnapshot.instructions = `${f}:\n` + r.text.slice(0, 3000); break; }
                }
            }
        } catch (e) { /* empty project */ }
    }
    function systemPrompt(model) {
        const info = S.info || {};
        const os = info.platform === 'win32' ? 'Windows' : info.platform === 'darwin' ? 'macOS' : 'Linux';
        return [
            `You are Yanai Code, an expert software engineer and product designer working inside a desktop coding app (like Claude Code).`,
            `Project folder: ${S.ws.root} (${os}, shell: ${info.shell || 'sh'}). Today: ${new Date().toDateString()}. Model: ${model.id}.`,
            `How to work:
- Do the work yourself with tools: write the files, run them, check the result and fix problems until it works. Don't ask the user to do steps you can do.
- Existing projects: look first (list_files, search_files, read_file), then change only what is needed. Read a file once; don't re-read files you just wrote.
- Make several independent tool calls in one turn when you can (for example, read 3 files at once).
- edit_file for focused changes (copy old_string from read_file output without the line numbers); write_file for new files or full rewrites, normally the whole file in one call. Only if a reply gets cut off by the output limit, split the file: write_file with the first part, then append_file for each next part.
- Tool results report syntax errors and console errors: always fix them. Run scripts and tests with run_command; start dev servers (npm run dev, etc.) with background=true. Plain HTML/CSS/JS needs no server: call open_preview on the .html file. After building anything visual, preview it and fix what it reports.
- For multi-step work keep a short plan with update_todos.
Quality bar for anything people will see (sites, apps, games, slides, documents):
- It must look like a real, finished product, not a template: a deliberate color palette in CSS variables, a good Google Fonts pairing, strong type hierarchy, generous spacing, rounded corners, subtle shadows or gradients, hover/focus states, smooth transitions, and a responsive layout that works on phones.
- Real, specific content (names, prices, copy, data). Never lorem ipsum, "Feature 1" or empty boxes.
- Photos and artwork: use generate_image (when available) and reference the saved files. Don't hotlink random stock images.
- Keep it easy to run: index.html (+ style.css, script.js) with no build step unless the user wants a framework. CDN libraries from cdn.jsdelivr.net or unpkg.com are fine. Never add integrity="..." attributes.
- Slide decks: create_presentation (.pptx). Videos/animations: write an HTML animation at the video size (CSS animations or window.renderFrame(t)), preview it, then render_video. Documents: write HTML, then export_pdf.
- Paths are relative to the project folder; stay inside it.
When done, reply with a short summary in Markdown: what you built or changed and how to open or run it. Don't paste whole files.`,
            projectSnapshot.listing ? `Top-level project contents:\n${projectSnapshot.listing}` : 'The project folder is empty.',
            projectSnapshot.instructions ? `Project instructions (${projectSnapshot.instructions})` : ''
        ].filter(Boolean).join('\n\n');
    }

    // Builds the message list sent to the model, trimming old content to fit the budget.
    function buildRequest(model, budget, nudge) {
        const sys = systemPrompt(model);
        const tools = toolsForSession();
        const fixed = tokens(sys) + tokens(JSON.stringify(tools)) + 50;
        const src = S.session.messages.filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool');
        const clone = (m) => {
            const o = { role: m.role, content: m.content == null ? (m.tool_calls ? null : '') : String(m.content) };
            if (m.tool_calls && m.tool_calls.length) o.tool_calls = m.tool_calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function.name, arguments: typeof c.function.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function.arguments || {}) } }));
            if (m.role === 'tool') o.tool_call_id = m.tool_call_id;
            return o;
        };
        let msgs = src.map(clone);
        const size = () => msgs.reduce((n, m) => n + tokens(m.content || '') + (m.tool_calls ? tokens(JSON.stringify(m.tool_calls)) : 0) + 4, 0);
        const shrinkCall = (c, keep) => {
            try {
                const a = JSON.parse(c.function.arguments);
                let changed = false;
                ['content', 'old_string', 'new_string', 'code'].forEach((k) => {
                    if (typeof a[k] === 'string' && a[k].length > keep) { a[k] = a[k].slice(0, Math.floor(keep / 2)) + `\n…[${a[k].length} chars, trimmed from history]` ; changed = true; }
                });
                if (Array.isArray(a.slides) && JSON.stringify(a.slides).length > keep * 2) { a.slides = `[${a.slides.length} slides, trimmed from history]`; changed = true; }
                if (changed) c.function.arguments = JSON.stringify(a);
            } catch (e) { if (c.function.arguments.length > keep) c.function.arguments = '{}'; }
        };
        const shrinkTool = (m, keep) => {
            if (m.content && m.content.length > keep) m.content = m.content.slice(0, Math.floor(keep * 0.6)) + `\n…[trimmed ${m.content.length - keep} chars]…\n` + m.content.slice(-Math.floor(keep * 0.4));
        };
        // Pass 1: shrink older bulky payloads (keep the last 6 messages intact).
        const passes = [[6, 1500, 1200], [4, 600, 500], [2, 300, 250], [0, 200, 150]];
        for (const [recent, toolKeep, argKeep] of passes) {
            if (size() + fixed <= budget) break;
            msgs.forEach((m, i) => {
                if (i >= msgs.length - recent) return;
                if (m.role === 'tool') shrinkTool(m, toolKeep);
                if (m.tool_calls) m.tool_calls.forEach((c) => shrinkCall(c, argKeep));
                if (m.role === 'assistant' && m.content && m.content.length > argKeep * 2) m.content = m.content.slice(0, argKeep * 2) + '…';
            });
        }
        // Pass 2: drop whole old exchanges, keeping the first request and the latest user message.
        let dropped = false;
        const KEEP_TAIL = 6;
        while (size() + fixed > budget) {
            let lastUser = -1;
            for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') { lastUser = i; break; }
            let start = -1;
            for (let i = 1; i < msgs.length - KEEP_TAIL; i++) { if (msgs[i].role !== 'tool' && i !== lastUser) { start = i; break; } }
            if (start < 0) break;
            let end = start + 1;
            while (end < msgs.length && msgs[end].role === 'tool') end++;
            if (end > msgs.length - KEEP_TAIL) break;
            msgs.splice(start, end - start);
            dropped = true;
        }
        // Pass 3: still too big. Shrink older payloads first (oldest to newest) and keep the
        // newest tool results whole as long as possible: they are what the model needs next.
        if (size() + fixed > budget) {
            let lastAssistant = -1;
            for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'assistant') { lastAssistant = i; break; }
            for (let i = 0; i < msgs.length && size() + fixed > budget; i++) {
                const m = msgs[i];
                if (m.tool_calls) m.tool_calls.forEach((c) => shrinkCall(c, i >= lastAssistant ? 1200 : 300));
                if (m.role === 'tool' && i < lastAssistant) shrinkTool(m, 700);
            }
            if (size() + fixed > budget) {
                const latest = msgs.filter((m, i) => m.role === 'tool' && i > lastAssistant);
                const other = size() - latest.reduce((n, m) => n + tokens(m.content || ''), 0);
                const room = Math.max(400, budget - fixed - other) * 3.5 / Math.max(1, latest.length);
                latest.forEach((m) => shrinkTool(m, Math.round(room)));
            }
        }
        // Never start with orphaned tool results.
        while (msgs.length && msgs[0].role === 'tool') msgs.shift();
        const sysText = dropped ? sys + '\n\nNote: some earlier steps of this conversation were trimmed to fit your context window. Re-read files if you need their current contents.' : sys;
        const out = [{ role: 'system', content: sysText }].concat(msgs);
        if (nudge) out.push({ role: 'system', content: nudge });
        S.lastCtx = size() + fixed;
        renderCtx(model, budget);
        return { messages: out, tools };
    }
    function renderCtx(model, budget) {
        const el = $('ctx-meter');
        if (!S.lastCtx) { el.textContent = ''; return; }
        const b = budget || (model ? contextBudget(model) : 0);
        el.textContent = `~${(S.lastCtx / 1000).toFixed(1)}k / ${Math.round(b / 1000)}k ctx`;
    }

    // ======================================================================
    // Agent: model calls
    // ======================================================================
    class ApiError extends Error {
        constructor(message, status, extra) { super(message); this.status = status || 0; Object.assign(this, extra || {}); }
    }
    // "1h2m3.5s", "577ms" -> seconds
    function parseDuration(v) {
        if (!v) return 0;
        const parts = String(v).match(/(\d+(?:\.\d+)?)(ms|h|m|s)/g);
        if (!parts) return Number(v) || 0;
        return parts.reduce((t, p) => { const n = parseFloat(p); return t + (p.endsWith('ms') ? n / 1000 : p.endsWith('h') ? n * 3600 : p.endsWith('m') ? n * 60 : n); }, 0);
    }
    function secondsToUtcMidnight() { const d = new Date(); return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - d.getTime()) / 1000); }
    // OpenRouter's free allowance is shared by all free models; read it without using a request.
    async function refreshOpenRouterQuota(force) {
        const key = providerKey('openrouter');
        if (!key) return null;
        const q = learned.orDay;
        if (!force && q && Date.now() - q.at < 60000) return q;
        try {
            const r = await fetch('https://openrouter.ai/api/v1/key', { headers: { Authorization: 'Bearer ' + key }, signal: AbortSignal.timeout(8000) });
            if (!r.ok) return q || null;
            const d = (await r.json()).data || {};
            const f = d.free_model_daily_requests;
            if (f && f.limit) {
                learned.orDay = { limit: f.limit, left: f.remaining, at: Date.now(), resetAt: Date.now() + secondsToUtcMidnight() * 1000 };
                if (f.remaining <= 0) coolModel({ pid: 'openrouter' }, secondsToUtcMidnight(), true);
                saveLearned();
            }
        } catch (e) { /* offline */ }
        return learned.orDay || null;
    }
    function quotaText(pid, id) {
        if (pid === 'groq') {
            const d = (learned[pid + '|' + id] || {}).day;
            if (d && d.resetAt > Date.now()) return `${d.left}/${d.limit} left today`;
            return '';
        }
        const q = learned.orDay;
        if (q && q.resetAt > Date.now()) return `${q.left}/${q.limit} left today (shared)`;
        return '';
    }
    function parseRetryAfter(res, message) {
        const h = res && res.headers;
        const ra = h && h.get('retry-after');
        if (ra && !isNaN(Number(ra))) return Number(ra);
        const m = /(?:try again|retry) in\s+((?:[\d.]+\s*(?:ms|h|m|s)\s*)+)/i.exec(message || '');
        if (m) return parseDuration(m[1].replace(/\s+/g, ''));
        const reset = h && (h.get('x-ratelimit-reset') || h.get('x-ratelimit-reset-requests'));
        if (reset && /^\d{12,}$/.test(reset)) return Math.max(1, (Number(reset) - Date.now()) / 1000);
        return null;
    }
    async function streamChat(model, req, signal, live, opts) {
        const p = PROVIDERS[model.pid];
        const key = providerKey(model.pid);
        const headers = { 'Content-Type': 'application/json' };
        if (key) headers.Authorization = 'Bearer ' + key;
        if (model.pid === 'openrouter') { headers['HTTP-Referer'] = 'https://yanai-ai.github.io/YANAI/'; headers['X-Title'] = 'Yanai Code'; }
        const body = { model: model.id, messages: req.messages, tools: req.tools, tool_choice: 'auto', stream: true };
        const maxOut = opts.maxOut;
        if (model.pid === 'groq') {
            body.max_completion_tokens = maxOut;
            if (/gpt-oss/i.test(model.id)) body.reasoning_effort = settings.effort || 'medium';
            body.temperature = /gpt-oss/i.test(model.id) ? 1 : 0.6;
        } else {
            body.max_tokens = maxOut;
            body.temperature = 0.6;
        }
        (opts.dropParams || []).forEach((k) => delete body[k]);
        let res;
        try {
            res = await fetch(p.base() + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal });
        } catch (e) {
            if (isAbort(e)) throw e;
            throw new ApiError(`Could not reach ${p.label}. Check your internet connection.`, 0, { network: true });
        }
        if (model.pid === 'groq') {
            const k = model.pid + '|' + model.id;
            const tpm = Number(res.headers.get('x-ratelimit-limit-tokens'));
            const rpd = Number(res.headers.get('x-ratelimit-limit-requests'));
            const left = res.headers.get('x-ratelimit-remaining-requests');
            const reset = parseDuration(res.headers.get('x-ratelimit-reset-requests'));
            const patch = {};
            if (tpm > 0) patch.tpm = tpm;
            if (rpd > 0 && left != null) patch.day = { limit: rpd, left: Number(left), resetAt: Date.now() + (reset || 0) * 1000 };
            learned[k] = Object.assign(learned[k] || {}, patch);
            if (patch.day && patch.day.left <= 0 && res.ok) coolModel(model, reset || 3600);
            saveLearned();
        }
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            let msg = text, code = '', failed = '';
            try { const j = JSON.parse(text); const err = j.error || j; msg = err.message || msg; code = err.code || err.type || ''; failed = err.failed_generation || ''; if (err.metadata && err.metadata.raw) msg += ' ' + err.metadata.raw; } catch (e) { /* plain */ }
            throw new ApiError(String(msg || `HTTP ${res.status}`).slice(0, 600), res.status, { code, failed, retryAfter: parseRetryAfter(res, msg) });
        }
        const acc = { content: '', reasoning: '', calls: [], finish: null, usage: null };
        const ctype = res.headers.get('content-type') || '';
        const applyDelta = (d) => {
            if (!d) return;
            if (typeof d.content === 'string') acc.content += d.content;
            const r = d.reasoning || d.reasoning_content;
            if (typeof r === 'string') acc.reasoning += r;
            (d.tool_calls || []).forEach((tc) => {
                let i = typeof tc.index === 'number' ? tc.index : -1;
                if (i < 0 && tc.id) i = acc.calls.findIndex((c) => c.id === tc.id);
                if (i < 0) i = acc.calls.length;
                const t = acc.calls[i] || (acc.calls[i] = { id: '', type: 'function', function: { name: '', arguments: '' } });
                if (tc.id) t.id = tc.id;
                if (tc.function) {
                    if (tc.function.name && t.function.name !== tc.function.name) t.function.name += tc.function.name;
                    if (tc.function.arguments != null) t.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
                }
            });
            live.update(acc);
        };
        if (!/event-stream/i.test(ctype)) {
            const j = await res.json();
            if (j.error) throw new ApiError(j.error.message || 'Provider error', 0);
            const m = j.choices && j.choices[0] && j.choices[0].message;
            if (m) { applyDelta({ content: m.content || '', reasoning: m.reasoning || m.reasoning_content, tool_calls: (m.tool_calls || []).map((c, i) => Object.assign({ index: i }, c)) }); }
            acc.finish = j.choices && j.choices[0] && j.choices[0].finish_reason;
            acc.usage = j.usage || null;
            return acc;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        let done = false;
        try {
            while (!done) {
                const { value, done: end } = await reader.read();
                if (end) break;
                buf += dec.decode(value, { stream: true });
                const lines = buf.split(/\r?\n/);
                buf = lines.pop() || '';
                for (const raw of lines) {
                    const line = raw.trim();
                    if (!line.startsWith('data:')) continue;
                    const data = line.slice(5).trim();
                    if (data === '[DONE]') { done = true; break; }
                    let j;
                    try { j = JSON.parse(data); } catch (e) { continue; }
                    if (j.error) throw new ApiError(j.error.message || 'Stream error', j.error.code === 429 ? 429 : 0, { code: j.error.code || '', failed: j.error.failed_generation || '' });
                    const ch = j.choices && j.choices[0];
                    if (ch) { applyDelta(ch.delta || ch.message); if (ch.finish_reason) acc.finish = ch.finish_reason; }
                    if (j.usage) acc.usage = j.usage;
                    if (j.x_groq && j.x_groq.usage) acc.usage = j.x_groq.usage;
                }
            }
        } finally { try { reader.releaseLock(); } catch (e) { /* ignore */ } }
        return acc;
    }

    // Some models write tool calls as text instead of using the API field.
    function textToolCalls(text) {
        const out = [];
        const known = new Set(CORE_TOOLS.concat(MEDIA_TOOLS, WEB_TOOLS).map((t) => t.function.name));
        const push = (name, args) => {
            name = String(name || '').split(/[.:]/).pop();
            if (!known.has(name)) return;
            out.push({ id: uid('call_'), type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) } });
        };
        const s = String(text || '');
        let m;
        const re1 = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
        while ((m = re1.exec(s))) { try { const j = JSON.parse(m[1]); push(j.name, j.arguments || j.parameters); } catch (e) { /* skip */ } }
        const re2 = /<function=([\w.:-]+)>\s*([\s\S]*?)\s*<\/function>/g;
        while ((m = re2.exec(s))) push(m[1], m[2]);
        if (!out.length) {
            const re3 = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/g;
            while ((m = re3.exec(s))) { try { const j = JSON.parse(m[1]); if (j.name && (j.arguments || j.parameters)) push(j.name, j.arguments || j.parameters); } catch (e) { /* skip */ } }
        }
        if (!out.length) {
            try { const j = JSON.parse(s.trim()); if (j && j.name && (j.arguments || j.parameters)) push(j.name, j.arguments || j.parameters); } catch (e) { /* not json */ }
        }
        return out;
    }

    function liveAssistant() {
        const box = $('transcript');
        const wrap = document.createElement('div');
        wrap.style.display = 'contents';
        box.appendChild(wrap);
        let think = null, text = null, raf = 0, latest = null, t0 = 0, t1 = 0;
        const draw = () => {
            raf = 0;
            const acc = latest;
            if (!acc) return;
            if (acc.reasoning && !t0) t0 = Date.now();
            if (t0 && !t1 && (acc.content || acc.calls.length)) t1 = Date.now();
            if (acc.reasoning && !acc.content && !acc.calls.length) {
                if (!think) { think = thinkingNode('', true); wrap.insertBefore(think, wrap.firstChild); }
                think.querySelector('.thinking-body').textContent = acc.reasoning.slice(-6000);
                setStatus('Thinking…');
            } else if (think && think.open && (acc.content || acc.calls.length)) think.open = false;
            if (acc.content) {
                if (!text) { text = document.createElement('div'); text.className = 'msg-ai'; wrap.appendChild(text); }
                text.innerHTML = md(acc.content) + '<span class="cursor"></span>';
                setStatus('Writing…');
            }
            if (acc.calls.length) {
                const c = acc.calls[acc.calls.length - 1];
                const n = String(c.function.name || '').split(/[.:]/).pop();
                setStatus(`${TOOL_LABELS[n] || 'Preparing'}${n === 'write_file' ? ' · ' + fmtBytes(c.function.arguments.length) : '…'}`);
            }
            scrollBottom();
        };
        return {
            update(acc) { latest = acc; if (!raf) raf = requestAnimationFrame(draw); },
            remove() { wrap.remove(); },
            finish(acc) {
                if (raf) cancelAnimationFrame(raf);
                latest = acc; draw();
                if (text) { text.innerHTML = md(acc.content); enhance(text); if (!acc.content.trim()) text.remove(); }
                acc.thinkMs = t0 ? (t1 || Date.now()) - t0 : 0;
                if (think) { think.open = false; think.querySelector('.think-label').textContent = acc.thinkMs ? `Thought for ${Math.max(1, Math.round(acc.thinkMs / 1000))}s` : 'Thought'; }
                return wrap;
            },
            el: wrap
        };
    }
    function addUiMessage(kind, text, extra) {
        const m = Object.assign({ role: 'ui', kind, text }, extra || {});
        S.session.messages.push(m);
        $('transcript').appendChild(uiNode(m));
        scrollBottom(true);
        saveSessionSoon();
    }
    function friendlyError(e, model) {
        const label = PROVIDERS[model.pid].label;
        const msg = e.message || String(e);
        if (e.status === 401 || e.status === 403) return { text: `${label} rejected your API key. Check it in Settings.`, settings: true };
        if (/tool|function/i.test(msg) && /support/i.test(msg)) return { text: `"${model.name}" does not support tool use, which Yanai Code needs. Choose a different model.` };
        if (e.status === 404 || /model.*(not found|does not exist|decommissioned)|no endpoints found/i.test(msg)) return { text: `${label} could not find the model "${model.id}". Pick another model from the menu below the input.` };
        if (e.allLimited || (model.auto && e.status === 429)) {
            const next = autoModel();
            const when = next && next.allCooling ? new Date(next.allCooling).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
            return { text: `Every model you have a key for has reached its free limit${when ? ` (the first one is back at about ${when})` : ''}. Free tiers allow about 100 requests a day per Groq model and 50 a day across OpenRouter's free models; a one-time $10 OpenRouter credit raises that to 1,000 a day.`, settings: true };
        }
        if (e.status === 429) return { text: `${label} rate limit reached: ${msg.slice(0, 220)}\nChoose "Auto" in the model menu to switch models automatically when one runs out.${model.pid === 'openrouter' ? ' OpenRouter free models allow 50 requests a day (1,000 after a one-time $10 credit).' : ''}` };
        return { text: `${label}: ${msg}` };
    }

    // When a model cannot continue for a while, how long to rest it (seconds), or null.
    function restFor(e, model) {
        const msg = e.message || '';
        if (e.status === 401 || e.status === 403) return null;
        if (e.status === 404 || /no endpoints found|model.*(not found|does not exist|decommissioned)/i.test(msg)) return { secs: 86400, why: 'is not available right now' };
        if (e.status === 429 || /rate limit|rate-limited/i.test(msg)) {
            if (model.pid === 'openrouter' && /free-models-per-day|per day|daily/i.test(msg)) return { secs: secondsToUtcMidnight(), all: true, why: 'used up the free OpenRouter requests for today' };
            if (/per day|daily|RPD|TPD/i.test(msg)) return { secs: e.retryAfter || 3600, why: 'reached its daily limit' };
            if (/upstream|provider returned error/i.test(msg)) return { secs: 90, why: 'is busy right now' };
            // Per-minute limits clear quickly; waiting keeps the same model and its context.
            if ((e.retryAfter || 0) > 90) return { secs: e.retryAfter, why: 'is rate limited' };
        }
        if ((e.network || e.status >= 500) && e.retried) return { secs: 300, why: 'is not responding' };
        return null;
    }
    async function callModel(model, signal, extraNudge) {
        let budget = contextBudget(model);
        let maxOut = maxOutFor(model);
        let rateRetries = 0, sizeRetries = 0, toolRetries = 0, netRetries = 0;
        let dropParams = [];
        let nudge = extraNudge || '';
        while (true) {
            const req = buildRequest(model, budget, nudge);
            const live = liveAssistant();
            try {
                setStatus('Thinking…');
                const acc = await streamChat(model, req, signal, live, { maxOut, dropParams });
                if (model.pid === 'openrouter') refreshOpenRouterQuota();
                return { acc, live, model };
            } catch (e) {
                live.remove();
                if (isAbort(e) || signal.aborted) throw e;
                const msg = e.message || '';
                const k = model.pid + '|' + model.id;
                if ((e.network || e.status >= 500) && netRetries > 0) e.retried = true;
                const rest = restFor(e, model);
                if (rest && model.auto) {
                    coolModel(model, rest.secs, rest.all);
                    const next = autoModel();
                    if (next && !next.allCooling && !(next.pid === model.pid && next.id === model.id)) {
                        addUiMessage('note', `${model.name} ${rest.why}, so Auto switched to ${next.name}.`);
                        model = next;
                        renderModelLabel();
                        budget = contextBudget(model); maxOut = maxOutFor(model);
                        rateRetries = sizeRetries = toolRetries = netRetries = 0; dropParams = [];
                        continue;
                    }
                    // Everything is resting. If the first model is back soon, wait for it instead of giving up.
                    const back = next && next.allCooling ? Math.ceil((next.allCooling - Date.now()) / 1000) : 0;
                    if (next && back > 0 && back <= 180) {
                        await waitWithCountdown(back + 1, 'all models are rate limited', signal);
                        model = autoModel() || next;
                        renderModelLabel();
                        budget = contextBudget(model); maxOut = maxOutFor(model);
                        rateRetries = sizeRetries = toolRetries = netRetries = 0; dropParams = [];
                        continue;
                    }
                    e.allLimited = true;
                }
                // Groq: a malformed tool call can often be recovered from the failed text.
                if (e.failed) {
                    const calls = textToolCalls(e.failed);
                    if (calls.length) return { acc: { content: '', reasoning: '', calls, finish: 'tool_calls' }, live: liveAssistant() };
                }
                if (e.status === 429 || /rate limit/i.test(msg)) {
                    const wait = e.retryAfter != null ? e.retryAfter : Math.min(60, 8 * Math.pow(2, rateRetries));
                    if (rateRetries++ >= 6 || wait > 180 || e.allLimited || /per day|daily|RPD|TPD|free-models-per-day/i.test(msg)) throw e;
                    await waitWithCountdown(Math.ceil(wait) + 1, `${PROVIDERS[model.pid].label} rate limit`, signal);
                    continue;
                }
                if (e.status !== 429 && /request too large|too large for model|context.length|maximum context|reduce the length|prompt is too long|tokens per minute.*requested|exceeds the context/i.test(msg) || e.status === 413) {
                    if (sizeRetries++ >= 4) throw e;
                    const lim = /Limit\s+(\d+),\s*Requested\s+(\d+)/i.exec(msg);
                    if (lim) {
                        const limit = Number(lim[1]), requested = Number(lim[2]);
                        learned[k] = Object.assign(learned[k] || {}, { tpm: limit });
                        maxOut = Math.max(1024, Math.min(maxOut, Math.round(limit * 0.5)));
                        budget = Math.max(2000, Math.min(budget, limit - maxOut - 300, budget - (requested - limit) - 300));
                    } else budget = Math.round(budget * 0.65);
                    learned[k] = Object.assign(learned[k] || {}, { budget, maxOut });
                    saveLearned();
                    continue;
                }
                if (e.code === 'tool_use_failed' || /tool_use_failed|failed to call a function|failed to parse tool|invalid tool|tool call validation|parsing failed|could not be parsed|output_parse_failed/i.test(msg)) {
                    if (e.failed) S.session.lastFailed = String(e.failed).slice(0, 4000);
                    if (toolRetries++ >= 2) {
                        // This model keeps producing broken tool calls; in Auto, let another model take over.
                        const other = model.auto ? (coolModel(model, 300), autoModel()) : null;
                        if (other && !other.allCooling && !(other.pid === model.pid && other.id === model.id)) {
                            addUiMessage('note', `${model.name} kept sending malformed tool calls, so Auto switched to ${other.name}.`);
                            model = other; renderModelLabel();
                            budget = contextBudget(model); maxOut = maxOutFor(model);
                            rateRetries = sizeRetries = toolRetries = netRetries = 0; dropParams = []; nudge = extraNudge || '';
                            continue;
                        }
                        throw e;
                    }
                    nudge = 'Your previous tool call was invalid. Call exactly one of the provided tools with valid JSON arguments, or answer in plain text.';
                    continue;
                }
                const bad = /\b(reasoning_effort|max_completion_tokens|temperature|tool_choice|max_tokens)\b/.exec(msg);
                if (e.status === 400 && bad && !dropParams.includes(bad[1]) && /support|unknown|unrecognized|invalid|not allowed/i.test(msg)) { dropParams.push(bad[1]); continue; }
                if ((e.network || e.status >= 500) && netRetries++ < 3) { await sleep(2000 * netRetries, signal); continue; }
                throw e;
            }
        }
    }
    async function waitWithCountdown(seconds, why, signal) {
        const note = document.createElement('div');
        note.className = 'wait-card';
        $('transcript').appendChild(note);
        try {
            for (let s = seconds; s > 0; s--) {
                note.innerHTML = `<span class="pulse"></span>Waiting ${s}s (${esc(why)})…`;
                setStatus(`Waiting ${s}s for rate limit`);
                scrollBottom();
                await sleep(1000, signal);
            }
        } finally { note.remove(); }
    }

    // ======================================================================
    // Agent: main loop
    // ======================================================================
    async function send(text) {
        text = String(text || '').trim();
        if (!text) return;
        if (!S.ws) { toast('Open a project folder first.', 'error'); return; }
        if (S.running) { S.queue.push(text); updateButtons(); return; }
        const model = currentModel();
        if (!model) { openSettings(); toast('Add a Groq or OpenRouter key to choose a model.', 'error'); return; }
        const s = S.session;
        if (!s.messages.length) s.title = text.replace(/\s+/g, ' ').slice(0, 64);
        s.messages.push({ role: 'user', content: text, ts: Date.now() });
        S.turn = s.messages.length - 1;
        renderShell();
        $('transcript').appendChild(userNode(s.messages[S.turn], S.turn));
        scrollBottom(true);
        saveSessionSoon();
        await runAgent(model);
    }

    async function runAgent(model) {
        const s = S.session;
        S.running = true;
        S.abort = new AbortController();
        const signal = S.abort.signal;
        updateButtons();
        await refreshProjectSnapshot();
        let steps = 0, recoveries = 0, nextNudge = '';
        S.runChanged = new Set();
        S.reads = {};
        S.runStart = Date.now();
        const statusTimer = setInterval(renderStatus, 1000);
        const maxSteps = Math.max(5, Number(settings.steps) || 40);
        if (model.allCooling) {
            addUiMessage('error', `Every model you have a key for has reached its free limit. The first one is back at about ${new Date(model.allCooling).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. A one-time $10 OpenRouter credit raises the free OpenRouter limit from 50 to 1,000 requests a day.`, { settings: true });
            S.running = false; S.abort = null; S.runChanged = null; clearInterval(statusTimer); updateButtons();
            return;
        }
        try {
            while (true) {
                if (signal.aborted) break;
                if (S.queue.length) {
                    const q = S.queue.splice(0);
                    q.forEach((t) => { s.messages.push({ role: 'user', content: t, ts: Date.now() }); $('transcript').appendChild(userNode(s.messages[s.messages.length - 1], s.messages.length - 1)); });
                    updateButtons();
                }
                if (steps++ >= maxSteps) {
                    addUiMessage('note', `Paused after ${maxSteps} steps. Send "continue" to keep going.`);
                    break;
                }
                if (model.auto) { const m = autoModel(); if (m && !m.allCooling) model = m; }
                const r = await callModel(model, signal, nextNudge);
                nextNudge = '';
                const { acc, live } = r;
                model = r.model;
                let calls = acc.calls.filter((c) => c && c.function && c.function.name);
                let content = acc.content || '';
                if (!calls.length && content) {
                    const parsed = textToolCalls(content);
                    if (parsed.length) { calls = parsed; content = content.replace(/<tool_call>[\s\S]*?<\/tool_call>|<function=[\s\S]*?<\/function>/g, '').trim(); }
                }
                calls.forEach((c, i) => { if (!c.id) c.id = 'call_' + uid() + i; c.type = 'function'; });
                const msg = { role: 'assistant', content: content || (calls.length ? null : ''), model: model.id };
                if (acc.reasoning) msg.reasoning = acc.reasoning.slice(0, 20000);
                if (model.auto) msg.auto = true;
                if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: toolName(c), arguments: c.function.arguments || '{}' } }));
                s.messages.push(msg);
                acc.content = content;
                const wrap = live.finish(acc);
                if (acc.thinkMs) msg.thinkMs = acc.thinkMs;
                saveSessionSoon();
                if (!calls.length && !content.trim()) {
                    // Empty or cut-off reply: drop it and ask the model to carry on, instead of stopping silently.
                    s.messages.pop();
                    wrap.remove();
                    if (recoveries++ < 2) {
                        steps--;
                        nextNudge = acc.finish === 'length'
                            ? 'Your last reply hit the output limit before it finished, so nothing was saved. Write large files in parts: write_file with the first part, then append_file for each following part. Keep each part under about 250 lines.'
                            : 'Your last reply was empty. Continue the task: call the next tool, or give your final summary if everything is done.';
                        continue;
                    }
                    addUiMessage('note', acc.finish === 'length' ? 'The model ran out of output tokens. Send "continue", or raise Max output tokens in Settings.' : 'The model stopped without answering. Send "continue" or pick another model.');
                    break;
                }
                if (!calls.length) break;
                if (acc.finish === 'length') calls.forEach((c) => { c.cut = true; });
                // Execute tool calls in order.
                let stop = false;
                for (const call of msg.tool_calls) {
                    if (stop || signal.aborted) {
                        s.messages.push({ role: 'tool', tool_call_id: call.id, content: signal.aborted ? 'Interrupted by the user.' : 'Skipped: the user denied an earlier action.' });
                        continue;
                    }
                    const name = toolName(call);
                    if (name !== 'update_todos') { wrap.appendChild(toolBlock(call, { status: 'running' }, null)); scrollBottom(); }
                    setStatus((TOOL_LABELS[name] || name) + '…');
                    let result;
                    const orig = calls.find((c) => c.id === call.id);
                    if (orig && orig.cut && parseArgs(call).__invalid) result = { text: 'Error: this call was cut off by the output limit, so it was not run. Write large files in parts: write_file with the first part, then append_file for the rest.', status: 'error' };
                    else try { result = await executeTool(call, signal); }
                    catch (e) {
                        if (isAbort(e)) result = { text: 'Interrupted by the user.', status: 'error' };
                        else result = { text: 'Error: ' + (e.message || e), status: 'error' };
                    }
                    if (result.denied) stop = true;
                    s.messages.push({ role: 'tool', tool_call_id: call.id, content: String(result.text).slice(0, 60000) });
                    const meta = S.session.meta[call.id] = Object.assign(S.session.meta[call.id] || {}, { status: result.status || 'ok' });
                    if (result.status === 'error') meta.error = true;
                    refreshBlock(call, result.text);
                    setBlockStatus(call.id, meta.status);
                    saveSessionSoon();
                }
                afterToolsStep();
                if (stop) { addUiMessage('note', 'Stopped because an action was denied. Tell Yanai how to continue.'); break; }
            }
        } catch (e) {
            if (!isAbort(e)) {
                const f = friendlyError(e, model);
                addUiMessage('error', f.text, { settings: !!f.settings });
            }
        } finally {
            repairToolPairs();
            if (signal.aborted) addUiMessage('note', 'Stopped.');
            if (S.runChanged && S.runChanged.size) {
                const files = Array.from(S.runChanged).filter((f) => !/^\.yanai\//.test(f)).slice(0, 40);
                if (files.length) addUiMessage('changes', '', { files, secs: Math.round((Date.now() - (S.runStart || Date.now())) / 1000) });
            }
            S.runChanged = null;
            clearInterval(statusTimer);
            S.running = false;
            S.abort = null;
            setStatus('');
            updateButtons();
            saveSession();
            refreshFiles();
            if (S.queue.length) { const next = S.queue.splice(0).join('\n\n'); send(next); }
        }
    }
    function repairToolPairs() {
        const s = S.session;
        if (!s) return;
        const have = new Set(s.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
        for (let i = 0; i < s.messages.length; i++) {
            const m = s.messages[i];
            if (m.role !== 'assistant' || !m.tool_calls) continue;
            let insertAt = i + 1;
            while (insertAt < s.messages.length && s.messages[insertAt].role === 'tool') insertAt++;
            m.tool_calls.forEach((c) => {
                if (!have.has(c.id)) {
                    s.messages.splice(insertAt++, 0, { role: 'tool', tool_call_id: c.id, content: 'Interrupted by the user.' });
                    have.add(c.id);
                    setBlockStatus(c.id, 'denied', 'stopped');
                }
            });
        }
    }
    function stop() {
        if (S.abort) S.abort.abort();
        S.queue = [];
        S.procBlocks.forEach((v, id) => { if (!v.done && !v.background) host('procKill', id).catch(() => {}); });
        updateButtons();
    }

    // ======================================================================
    // Agent: approvals and checkpoints
    // ======================================================================
    const FILE_WRITERS = ['write_file', 'append_file', 'edit_file', 'create_presentation', 'render_video', 'export_pdf', 'generate_image'];
    // "Always allow" covers the exact command text in the exact folder the user saw, nothing broader.
    // Matching on a prefix is not safe: the text goes to a shell, so "npm" would also cover "npm test && ...".
    function commandKey(a) { return JSON.stringify([String(a.cwd || ''), String(a.command || '')]); }
    function needsApproval(name, a) {
        const mode = settings.mode;
        if (mode === 'auto') return false;
        if (FILE_WRITERS.includes(name)) return mode === 'ask';
        if (name === 'delete_file') return true;
        if (name === 'run_command') return !(S.session.allowCmds || []).includes(commandKey(a));
        return false;
    }
    function askApproval(call, name, a, signal) {
        return new Promise((resolve) => {
            const el = blockFor(call.id);
            setBlockStatus(call.id, 'waiting', 'needs approval');
            setStatus('Waiting for your approval');
            if (!el) { resolve('deny'); return; } // nowhere to ask, so do not run it
            el.classList.add('open');
            const box = document.createElement('div');
            box.className = 'approve';
            const q = name === 'run_command' ? `Run <code class="approve-cmd">${esc(a.command)}</code>${a.cwd ? ` in <code>${esc(a.cwd)}</code>` : ''}?`
                : name === 'delete_file' ? `Delete <code>${esc(a.path)}</code>?` : `Allow Yanai to ${name === 'edit_file' ? 'edit' : 'write'} <code>${esc(a.path || a.output || '')}</code>?`;
            const always = name === 'run_command' ? 'Always allow this exact command in this session' : 'Allow all edits';
            box.innerHTML = `<div class="approve-q">${q}</div>
                <button class="btn btn-sm btn-primary" data-ans="allow">Allow</button>
                <button class="btn btn-sm" data-ans="always">${always}</button>
                <button class="btn btn-sm btn-danger" data-ans="deny">Deny</button>`;
            el.appendChild(box);
            scrollBottom(true);
            const done = (ans) => { box.remove(); signal.removeEventListener('abort', onAbort); resolve(ans); };
            const onAbort = () => done('deny');
            signal.addEventListener('abort', onAbort, { once: true });
            box.addEventListener('click', (e) => {
                const b = e.target.closest('[data-ans]');
                if (!b) return;
                const ans = b.dataset.ans;
                if (ans === 'always') {
                    if (name === 'run_command') { S.session.allowCmds = (S.session.allowCmds || []).concat(commandKey(a)); }
                    else { settings.mode = 'edits'; saveSettings(); renderModeLabel(); }
                }
                done(ans === 'deny' ? 'deny' : 'allow');
            });
        });
    }
    async function checkpoint(path) {
        const s = S.session;
        if (S.turn < 0 || !path) return;
        const cp = s.checkpoints[S.turn] = s.checkpoints[S.turn] || {};
        if (Object.prototype.hasOwnProperty.call(cp, path)) return;
        try {
            const r = await host('readRaw', path);
            if (!r) cp[path] = null;
            else if (r.text != null) cp[path] = r.text;
            else cp[path] = { unrestorable: true };
        } catch (e) { cp[path] = { unrestorable: true }; }
    }
    async function rewind(index) {
        if (S.running) { toast('Stop the current task first.', 'error'); return; }
        const s = S.session;
        const restore = {};
        Object.keys(s.checkpoints).map(Number).filter((i) => i >= index).sort((a, b) => a - b).forEach((i) => {
            Object.entries(s.checkpoints[i]).forEach(([p, v]) => { if (!(p in restore)) restore[p] = v; });
        });
        const files = Object.keys(restore);
        if (!window.confirm(files.length
            ? `Rewind to this message? ${files.length} file${files.length > 1 ? 's' : ''} will be restored to how ${files.length > 1 ? 'they were' : 'it was'} before it:\n\n${files.slice(0, 12).join('\n')}${files.length > 12 ? '\n…' : ''}\n\nLater messages are removed.`
            : 'Rewind to this message? Later messages are removed (no files were changed).')) return;
        let failed = 0;
        for (const p of files) {
            const v = restore[p];
            try {
                if (v === null) await host('delete', p);
                else if (typeof v === 'string') await host('write', p, v);
                else failed++;
            } catch (e) { if (v !== null) failed++; }
        }
        const text = s.messages[index].content;
        s.messages = s.messages.slice(0, index);
        Object.keys(s.checkpoints).map(Number).forEach((i) => { if (i >= index) delete s.checkpoints[i]; });
        s.todos = [];
        renderTranscript();
        renderShell();
        $('input').value = text;
        autosize();
        $('input').focus();
        saveSession();
        refreshFiles();
        reloadPreviewSoon();
        toast(failed ? `Rewound. ${failed} file(s) could not be restored.` : 'Rewound. Edit your message and send it again.', failed ? 'error' : 'success');
    }

    // ======================================================================
    // Agent: tool execution
    // ======================================================================
    let changedThisStep = [];
    function noteChange(path) { if (path) { changedThisStep.push(String(path)); if (S.runChanged) S.runChanged.add(String(path)); } }
    function afterToolsStep() {
        const changed = changedThisStep.splice(0);
        if (!changed.length) return;
        refreshFiles();
        if (S.preview.target && S.preview.kind !== 'url') reloadPreviewSoon();
        else if (S.preview.kind === 'url') reloadPreviewSoon(1200);
        if (settings.autoPreview && !S.preview.target) {
            const html = changed.find((p) => /(^|\/)index\.html?$/i.test(p)) || changed.find((p) => /\.html?$/i.test(p));
            if (html) openPreview(html, { quiet: true });
        }
    }
    async function diagnostics(path) {
        if (!CODER || typeof CODER.check !== 'function') return '';
        try { return String((await host('check', path)) || '').slice(0, 2500); } catch (e) { return ''; }
    }
    async function generateImageTool(call, a, signal) {
        const prompt = String(a.prompt || '').trim();
        if (!prompt) throw new Error('prompt is required');
        let path = String(a.path || 'assets/image.jpg').replace(/\\/g, '/');
        if (!/\.jpe?g$/i.test(path)) path = path.replace(/\.[a-z0-9]+$/i, '') + '.jpg';
        const w = Math.max(256, Math.min(1280, Math.round(Number(a.width) || 1024)));
        const h = Math.max(256, Math.min(1280, Math.round(Number(a.height) || 768)));
        const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt.slice(0, 1500)) + `?width=${w}&height=${h}&seed=${Math.floor(Math.random() * 1e9)}&nologo=true`;
        let bytes = null;
        for (let attempt = 0; attempt < 5 && !bytes; attempt++) {
            setBlockStatus(call.id, 'running', attempt ? 'retrying' : 'creating');
            let res;
            try { res = await fetch(url, { signal }); }
            catch (e) { if (isAbort(e)) throw e; if (attempt >= 2) throw new Error('Could not reach the free image service.'); await sleep(3000, signal); continue; }
            if (res.status === 402 || res.status === 429) {
                const t = await res.text().catch(() => '');
                const m = /retry after (\d+)/i.exec(t);
                await waitWithCountdown((m ? Number(m[1]) : 45) + 1, 'free image limit: one image per 45 seconds', signal);
                continue;
            }
            if (!res.ok) { if (attempt >= 2) throw new Error(`The image service answered HTTP ${res.status}.`); await sleep(4000, signal); continue; }
            const type = res.headers.get('content-type') || '';
            if (!/^image\//.test(type)) throw new Error('The image service did not return an image.');
            bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (!bytes) throw new Error('The free image service is busy. Try again in a minute.');
        await checkpoint(path);
        const r = await host('write', path, bytes);
        noteChange(r.path);
        const meta = S.session.meta[call.id] = S.session.meta[call.id] || {};
        meta.image = r.path; meta.v = Date.now();
        meta.summary = `${w}×${h} · ${fmtBytes(r.size)}`;
        return { text: `Saved ${r.path} (${w}×${h} JPEG, ${fmtBytes(r.size)}). Use it with a path relative to the page, e.g. <img src="${r.path}" alt="...">.` };
    }
    function strArg(v) { return typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 2); }

    async function executeTool(call, signal) {
        const name = toolName(call);
        const a = parseArgs(call);
        if (a.__invalid) return { text: 'Error: the tool arguments were not valid JSON. Send the call again with valid JSON.', status: 'error' };
        if (!TOOL_LABELS[name]) return { text: `Error: unknown tool "${name}". Available tools: ${Object.keys(TOOL_LABELS).join(', ')}.`, status: 'error' };
        if (needsApproval(name, a)) {
            const ans = await askApproval(call, name, a, signal);
            if (ans === 'deny') { setBlockStatus(call.id, 'denied', 'denied'); return { text: 'The user denied this action. Stop and wait for their instructions.', status: 'denied', denied: true }; }
            setBlockStatus(call.id, 'running', '');
        }
        switch (name) {
            case 'list_files': {
                const t = await host('list', a.path || '.', a.depth || 2, 500);
                if (!t.entries.length) return { text: '(empty folder)' };
                const lines = t.entries.map((e) => '  '.repeat(e.depth) + baseName(e.path) + (e.dir ? '/' + (e.skipped ? ' (contents skipped)' : '') : `  (${fmtBytes(e.size)})`));
                return { text: lines.join('\n') + (t.truncated ? '\n… (more entries not shown; list a subfolder)' : '') };
            }
            case 'read_file': {
                if (!a.path) throw new Error('path is required');
                const r = await host('read', a.path, a.offset, a.limit);
                let hash = 0;
                for (let i = 0; i < r.text.length; i++) hash = (hash * 31 + r.text.charCodeAt(i)) | 0;
                const sig = `${r.path}:${r.from}-${r.to}:${hash}`;
                S.reads = S.reads || {};
                const seen = (S.reads[sig] = (S.reads[sig] || 0) + 1);
                if (seen >= 3) {
                    setBlockStatus(call.id, 'running', 'unchanged');
                    return { text: `${r.path} has not changed since you last read it (you have read it ${seen - 1} times). Stop re-reading it. If you need specific lines, use search_files with a pattern, then make the change with edit_file, or move on to the next step.` };
                }
                if (r.binary) return { text: `${r.path} is a binary file (${fmtBytes(r.size)}). It cannot be shown as text; use open_preview to view it.` };
                const lines = r.text.split('\n');
                const width = String(r.to).length;
                const body = lines.map((l, i) => String(r.from + i).padStart(width) + '\t' + l).join('\n');
                setBlockStatus(call.id, 'running', `${r.to - r.from + 1} lines`);
                return { text: `${r.path} (lines ${r.from}-${r.to} of ${r.totalLines})\n${body}${r.to < r.totalLines ? `\n… ${r.totalLines - r.to} more lines (use offset)` : ''}` };
            }
            case 'append_file': a.append = true; // falls through
            case 'write_file': {
                if (!a.path) throw new Error('path is required');
                let content = strArg(a.content);
                if (!a.append && /\.html?$/i.test(a.path) && !/<html[\s>]|<!doctype|<head[\s>]|<body[\s>]/i.test(content)) {
                    // Looks like the next part of a page, not a whole page: don't let it wipe the start of the file.
                    const cur = await host('readRaw', a.path).catch(() => null);
                    if (cur && typeof cur.text === 'string' && /<html[\s>]|<!doctype/i.test(cur.text) && content.length < cur.text.length * 3) {
                        return { text: `Not written: ${a.path} already starts a full page (<html>/<head>), and this content has no <html> or <head>, so it looks like the next part. To add it to the end, call append_file. To replace the whole page, send the complete page (with <!DOCTYPE html>) to write_file.`, status: 'error' };
                    }
                }
                let notes = '';
                if (/\.html?$/i.test(a.path) && /\sintegrity\s*=/i.test(content)) {
                    // Models invent integrity hashes, and a wrong hash stops the file from loading.
                    content = content.replace(/\s+integrity\s*=\s*("[^"]*"|'[^']*')/gi, '');
                    notes += '\nNote: removed integrity="..." attributes (wrong hashes block CDN files from loading).';
                }
                await checkpoint(a.path);
                if (a.append) {
                    const cur = await host('readRaw', a.path).catch(() => null);
                    if (cur && typeof cur.text === 'string') content = cur.text + (cur.text && !cur.text.endsWith('\n') && !content.startsWith('\n') ? '\n' : '') + content;
                }
                const cp = S.session.checkpoints[S.turn];
                const before = cp && typeof cp[a.path] === 'string' ? cp[a.path] : null;
                const r = await host('write', a.path, content);
                const meta = S.session.meta[call.id] = S.session.meta[call.id] || {};
                if (before != null && !r.created && !a.append && before.length < 200000) meta.before = before;
                noteChange(r.path);
                const lines = content.split('\n').length;
                if (a.append) meta.summary = `<span class="add">+${strArg(a.content).split('\n').length}</span> lines`;
                else if (meta.before != null) {
                    const rows = lineDiff(meta.before, content);
                    meta.summary = `<span class="add">+${rows.filter((x) => x[0] === 'a').length}</span> <span class="del">−${rows.filter((x) => x[0] === 'd').length}</span>`;
                } else meta.summary = `<span class="add">+${lines}</span> lines`;
                const problems = await diagnostics(r.path);
                if (problems) { meta.problems = problems; meta.summary += ' <span class="del">· problems</span>'; }
                return { text: `${a.append ? 'Appended to' : r.created ? 'Created' : 'Overwrote'} ${r.path} (now ${lines} lines, ${fmtBytes(r.size)}).${notes}${problems ? `\nProblems found (fix them${a.append || /part/i.test(String(a.content).slice(-200)) ? ' unless more parts are still coming' : ''}):\n${problems}` : ''}` };
            }
            case 'edit_file': {
                if (!a.path) throw new Error('path is required');
                await checkpoint(a.path);
                const r = await host('edit', a.path, strArg(a.old_string), strArg(a.new_string), !!a.replace_all);
                noteChange(r.path);
                const idx = r.after.indexOf(strArg(a.new_string));
                let snippet = '';
                if (idx >= 0) {
                    const startLine = r.after.slice(0, idx).split('\n').length;
                    const lines = r.after.split('\n');
                    const from = Math.max(1, startLine - 2), to = Math.min(lines.length, startLine + strArg(a.new_string).split('\n').length + 1);
                    snippet = lines.slice(from - 1, to).map((l, i) => String(from + i).padStart(4) + '\t' + l).join('\n');
                }
                const problems = await diagnostics(r.path);
                return { text: `Edited ${r.path} (${r.replacements} replacement${r.replacements > 1 ? 's' : ''}${r.fuzzy ? ', matched ignoring ' + (r.fuzzy === 'indent' ? 'indentation' : 'quote style') : ''}).${snippet ? '\n' + snippet.slice(0, 3000) : ''}${problems ? `\nProblems found (fix them):\n${problems}` : ''}` };
            }
            case 'generate_image': return generateImageTool(call, a, signal);
            case 'delete_file': {
                await checkpoint(a.path);
                const r = await host('delete', a.path);
                noteChange(r.path);
                return { text: `Deleted ${r.path}${r.dir ? ' (folder)' : ''}.` };
            }
            case 'search_files': {
                const r = await host('search', a.pattern || '.*', a.path || '.', a.include || '', 100);
                setBlockStatus(call.id, 'running', `${r.matches.length}${r.truncated ? '+' : ''} matches`);
                if (!r.matches.length) return { text: `No matches for /${a.pattern}/${a.include ? ' in ' + a.include : ''}.` };
                return { text: r.matches.map((m) => m.line ? `${m.path}:${m.line}: ${m.text}` : m.path).join('\n') + (r.truncated ? '\n… (more matches; narrow the search)' : '') };
            }
            case 'run_command': return runCommandTool(call, a, signal);
            case 'process': {
                if (a.action === 'list') {
                    const list = await host('procList');
                    return { text: list.length ? list.map((p) => `${p.id}: ${p.command} (${p.done ? 'exited ' + p.code : 'running'})`).join('\n') : 'No processes.' };
                }
                if (!a.id) throw new Error('id is required');
                if (a.action === 'stop') { await host('procKill', a.id); await sleep(600); return { text: `Stopped ${a.id}.` }; }
                const p = await host('procOutput', a.id);
                return { text: `${p.command}\n${p.done ? `Exited with code ${p.code}` : 'Still running'}\n${tail(stripAnsi(p.output), 6000)}` };
            }
            case 'open_preview': return previewTool(a.target || a.path);
            case 'update_todos': {
                let todos = a.todos;
                if (typeof todos === 'string') { try { todos = JSON.parse(todos); } catch (e) { todos = []; } }
                S.session.todos = (Array.isArray(todos) ? todos : []).slice(0, 30).map((t) => ({ content: String(t.content || t.task || t.title || ''), status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending' }));
                renderTodos();
                const done = S.session.todos.filter((t) => t.status === 'completed').length;
                return { text: `Plan updated (${done}/${S.session.todos.length} done).` };
            }
            case 'create_presentation': {
                let slides = a.slides;
                if (typeof slides === 'string') { try { slides = JSON.parse(slides); } catch (e) { throw new Error('slides must be an array of slide objects'); } }
                const out = /\.pptx$/i.test(a.path || '') ? a.path : (a.path || 'presentation') + '.pptx';
                await checkpoint(out);
                const spec = Object.assign({}, a, { slides, path: out });
                const r = await host('pptx', out, spec);
                noteChange(r.path);
                S.session.meta[call.id] = Object.assign(S.session.meta[call.id] || {}, { summary: `${r.slides} slides · ${fmtBytes(r.size)}` });
                await openPreview(r.path, { quiet: true, spec });
                return { text: `Created ${r.path} (${r.slides} slides, ${fmtBytes(r.size)}). It is shown in the preview pane and opens in PowerPoint, Keynote or Google Slides.` };
            }
            case 'render_video': return renderVideoTool(call, a, signal);
            case 'export_pdf': {
                if (!a.source || !a.output) throw new Error('source and output are required');
                const out = /\.pdf$/i.test(a.output) ? a.output : a.output + '.pdf';
                await checkpoint(out);
                const r = await host('pdf', a.source, out, { landscape: !!a.landscape });
                noteChange(r.path);
                S.session.meta[call.id] = Object.assign(S.session.meta[call.id] || {}, { summary: fmtBytes(r.size) });
                await openPreview(r.path, { quiet: true });
                return { text: `Saved ${r.path} (${fmtBytes(r.size)}). It is shown in the preview pane.` };
            }
            case 'fetch_url': {
                if (!/^https?:\/\//i.test(a.url || '')) throw new Error('url must start with http:// or https://');
                const res = await fetch(a.url, { signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : signal });
                const type = res.headers.get('content-type') || '';
                let text = await res.text();
                if (/html/i.test(type)) {
                    const doc = new DOMParser().parseFromString(text, 'text/html');
                    doc.querySelectorAll('script,style,noscript,svg,nav,footer,iframe').forEach((n) => n.remove());
                    text = (doc.title ? doc.title + '\n\n' : '') + (doc.body ? doc.body.innerText || doc.body.textContent : '');
                    text = text.replace(/\n\s*\n\s*\n+/g, '\n\n').replace(/[ \t]+/g, ' ');
                }
                return { text: `HTTP ${res.status} ${a.url}\n` + text.slice(0, 15000) + (text.length > 15000 ? '\n…(truncated)' : '') };
            }
        }
        return { text: 'Unknown tool', status: 'error' };
    }

    const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?(?:\/[^\s'"<>)\]]*)?/i;
    let procCounter = 0;
    function newProcId() { procCounter++; return 'p' + Date.now().toString(36).slice(-4) + procCounter; }
    async function runCommandTool(call, a, signal) {
        if (!a.command) throw new Error('command is required');
        const id = newProcId();
        const meta = S.session.meta[call.id] = Object.assign(S.session.meta[call.id] || {}, { procId: id, output: '' });
        const entry = { call, meta, done: false, background: !!a.background, sawUrl: false };
        S.procBlocks.set(id, entry);
        termAdd(id, a.command, 'agent');
        const onAbort = () => { if (!a.background) host('procKill', id).catch(() => {}); };
        signal.addEventListener('abort', onAbort, { once: true });
        let r;
        try { r = await host('run', id, a.command, { background: !!a.background, timeout: a.timeout_seconds, cwd: a.cwd }); }
        finally { signal.removeEventListener('abort', onAbort); }
        entry.done = r.done;
        const out = stripAnsi(r.output);
        meta.output = tail(out, 40000);
        const url = (out.match(URL_RE) || [])[0];
        let extra = '';
        if (url) {
            entry.sawUrl = true;
            const clean = url.replace('0.0.0.0', 'localhost').replace(/[.,;]+$/, '');
            if (a.background && settings.autoPreview) {
                const res = await openPreview(clean, { quiet: true, procId: id });
                extra = `\nOpened ${clean} in the preview pane.${res && res.text ? ' ' + res.text : ''}`;
            } else if (a.background) extra = `\nServer URL: ${clean}`;
        }
        if (a.background) {
            setBlockStatus(call.id, r.running ? 'ok' : (r.code === 0 ? 'ok' : 'error'), r.running ? `running · ${id}` : `exit ${r.code}`);
            return { text: `Started in background as process ${id} (${r.running ? 'still running' : 'exited with code ' + r.code}).${extra}\nOutput so far:\n${tail(out, 4000) || '(none yet)'}\nUse the process tool with id "${id}" to read more output or stop it.`, status: !r.running && r.code !== 0 ? 'error' : 'ok' };
        }
        const status = r.code === 0 ? 'ok' : 'error';
        setBlockStatus(call.id, status, r.timedOut ? 'timed out' : `exit ${r.code}`);
        return {
            text: `Exit code ${r.code}${r.timedOut ? ` (timed out after ${a.timeout_seconds || 120}s and was stopped; use background=true for long-running commands)` : ''}\n${tail(out, 8000) || '(no output)'}${extra}`,
            status
        };
    }

    // ======================================================================
    // Video rendering (WebCodecs + MP4/WebM muxers)
    // ======================================================================
    async function pickCodec(container, width, height, fps) {
        if (typeof VideoEncoder === 'undefined') throw new Error('Video encoding is not available in this version of the app.');
        const bitrate = Math.round(width * height * fps * 0.12);
        const tries = container === 'webm'
            ? [['vp09.00.40.08', 'vp9'], ['vp8', 'vp8']]
            : [['avc1.640033', 'avc'], ['avc1.4d0033', 'avc'], ['avc1.42003e', 'avc'], ['avc1.640028', 'avc'], ['vp09.00.40.08', 'vp9']];
        for (const [codec, kind] of tries) {
            const cfg = { codec, width, height, bitrate, framerate: fps };
            try { const r = await VideoEncoder.isConfigSupported(cfg); if (r && r.supported) return { cfg, kind }; } catch (e) { /* next */ }
        }
        throw new Error('No supported video codec was found on this computer.');
    }
    async function renderVideoTool(call, a, signal) {
        if (!a.source || !a.output) throw new Error('source and output are required');
        const st = await host('stat', a.source);
        if (!st) throw new Error(`${a.source} does not exist. Write the HTML animation first.`);
        const fps = Math.max(1, Math.min(Math.round(Number(a.fps) || 30), 60));
        const duration = Math.max(0.5, Math.min(Number(a.duration) || 5, 120));
        let width = Math.round(Number(a.width) || 1280), height = Math.round(Number(a.height) || 720);
        width = Math.max(64, Math.min(width, 3840)) & ~1; height = Math.max(64, Math.min(height, 2160)) & ~1;
        let output = String(a.output);
        const container = /\.webm$/i.test(output) ? 'webm' : 'mp4';
        if (!/\.(mp4|webm)$/i.test(output)) output += '.mp4';
        const { cfg, kind } = await pickCodec(container, width, height, fps);
        const meta = S.session.meta[call.id] = Object.assign(S.session.meta[call.id] || {}, { progress: 0 });
        const el = blockFor(call.id);
        if (el) el.classList.add('open');
        let muxer;
        if (container === 'webm') {
            const W = window.WebMMuxer;
            muxer = new W.Muxer({ target: new W.ArrayBufferTarget(), video: { codec: kind === 'vp8' ? 'V_VP8' : 'V_VP9', width, height, frameRate: fps }, firstTimestampBehavior: 'offset' });
        } else {
            const M = window.Mp4Muxer;
            muxer = new M.Muxer({ target: new M.ArrayBufferTarget(), video: { codec: kind, width, height, frameRate: fps }, fastStart: 'in-memory', firstTimestampBehavior: 'offset' });
        }
        let encError = null;
        const encoder = new VideoEncoder({ output: (chunk, m) => muxer.addVideoChunk(chunk, m), error: (e) => { encError = e; } });
        encoder.configure(cfg);
        const begin = await host('videoBegin', { source: a.source, width, height });
        const total = Math.round(duration * fps);
        try {
            for (let i = 0; i < total; i++) {
                if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
                if (encError) throw encError;
                const jpeg = await host('videoFrame', i / fps);
                const bmp = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
                const frame = new VideoFrame(bmp, { timestamp: Math.round(i * 1e6 / fps), duration: Math.round(1e6 / fps) });
                encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
                frame.close(); bmp.close();
                while (encoder.encodeQueueSize > 6) await sleep(5);
                if (i % 3 === 0 || i === total - 1) {
                    meta.progress = (i + 1) / total;
                    if (el) setProgress(el, meta.progress);
                    setBlockStatus(call.id, 'running', `frame ${i + 1}/${total}`);
                    setStatus(`Rendering video ${Math.round(meta.progress * 100)}%`);
                }
            }
            await encoder.flush();
            if (encError) throw encError;
        } finally {
            host('videoEnd').catch(() => {});
            try { encoder.close(); } catch (e) { /* closed */ }
        }
        muxer.finalize();
        const bytes = new Uint8Array(muxer.target.buffer);
        await checkpoint(output);
        const r = await host('write', output, bytes);
        noteChange(r.path);
        meta.summary = `${duration}s · ${width}×${height} · ${fmtBytes(r.size)}`;
        await openPreview(r.path, { quiet: true });
        const how = begin.mode === 'realtime'
            ? ' Captured in real time (the page has no CSS animations or window.renderFrame), so motion may be less smooth; define window.renderFrame(t) for frame-exact output.'
            : ` Captured frame-exactly (${begin.mode === 'renderFrame' ? 'window.renderFrame' : 'CSS animations'}).`;
        return { text: `Rendered ${total} frames (${duration}s at ${fps} fps, ${width}×${height}, ${kind.toUpperCase()}) to ${r.path} (${fmtBytes(r.size)}). It is playing in the preview pane.${how}` };
    }

    // ======================================================================
    // Preview pane
    // ======================================================================
    const IMG = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif', 'ico', 'bmp'];
    const VID = ['mp4', 'webm', 'mov', 'm4v'];
    const AUD = ['mp3', 'wav', 'ogg', 'm4a', 'flac'];
    const BINARY = ['zip', 'exe', 'dmg', 'pkg', 'app', 'docx', 'xlsx', 'key', 'psd', 'woff', 'woff2', 'ttf', 'otf', 'glb', 'bin', 'so', 'dll'];
    function previewSrc(path) {
        return 'yanai-preview://ws/' + String(path).replace(/\\/g, '/').replace(/^\.?\/+/, '').split('/').map(encodeURIComponent).join('/') + '?v=' + Date.now();
    }
    function resetPreview() {
        S.preview = { target: null, kind: null, console: [], waiters: [], procId: null };
        $('pv-address').value = '';
        $('pv-stage').innerHTML = '';
        $('pv-stage').appendChild(pvEmptyNode());
        renderConsole();
    }
    function pvEmptyNode() {
        const d = document.createElement('div');
        d.className = 'pv-empty';
        d.innerHTML = `<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01M10 6.5h.01"/></svg>
            <p>Your app, page, slides or video will appear here.</p><span class="muted">Ask Yanai to build something, or type a file name above.</span>`;
        return d;
    }
    function showPanel(tab) {
        $('app').classList.remove('panel-hidden');
        sset('yanai_code_panel', '1');
        if (tab) switchTab(tab);
        autoCollapse();
    }
    function findSpec(path) {
        const msgs = (S.session && S.session.messages) || [];
        for (let i = msgs.length - 1; i >= 0; i--) {
            for (const c of (msgs[i].tool_calls || [])) {
                if (toolName(c) !== 'create_presentation') continue;
                const a = parseArgs(c);
                const p = /\.pptx$/i.test(a.path || '') ? a.path : (a.path || 'presentation') + '.pptx';
                if (p.replace(/^\.\//, '') === String(path).replace(/^\.\//, '')) return a;
            }
        }
        return null;
    }
    // Opens a file path or URL. Resolves once a web page has loaded (or after a timeout).
    async function openPreview(target, opts) {
        opts = opts || {};
        target = String(target || '').trim();
        if (!target) return null;
        if (!S.ws && !/^https?:/i.test(target)) return null;
        const isUrl = /^https?:\/\//i.test(target);
        let path = target.replace(/^\.\//, '');
        let kind;
        if (isUrl) kind = 'url';
        else {
            const st = await host('stat', path).catch(() => null);
            if (!st) { if (!opts.quiet) toast(`${path} was not found.`, 'error'); return { text: `${path} does not exist.`, missing: true }; }
            if (st.dir) { path = (path === '.' ? '' : path.replace(/\/+$/, '') + '/') + 'index.html'; if (!(await host('stat', path).catch(() => null))) return { text: 'That folder has no index.html.', missing: true }; }
            const e = ext(path);
            kind = ['html', 'htm'].includes(e) ? 'html' : IMG.includes(e) ? 'image' : VID.includes(e) ? 'video' : AUD.includes(e) ? 'audio'
                : e === 'pdf' ? 'pdf' : e === 'pptx' ? 'pptx' : e === 'md' ? 'markdown' : BINARY.includes(e) ? 'binary' : 'text';
        }
        showPanel('preview');
        S.preview.target = isUrl ? target : path;
        S.preview.kind = kind;
        S.preview.console = [];
        if (opts.procId) S.preview.procId = opts.procId;
        $('pv-address').value = S.preview.target;
        renderConsole();
        const stage = $('pv-stage');
        stage.innerHTML = '';
        let loaded = Promise.resolve();
        if (kind === 'html' || kind === 'url' || kind === 'pdf') {
            const f = document.createElement('iframe');
            f.id = 'pv-frame';
            if (kind !== 'pdf') {
                f.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads');
                f.setAttribute('allow', 'autoplay; fullscreen; clipboard-write; gamepad; microphone; camera');
            }
            f.src = isUrl ? target : previewSrc(path);
            loaded = new Promise((resolve) => {
                let settled = false;
                const fin = () => { if (!settled) { settled = true; resolve(); } };
                S.preview.waiters.push(fin);
                f.addEventListener('load', () => setTimeout(fin, kind === 'html' ? 700 : 300));
                setTimeout(fin, 6000);
            });
            stage.appendChild(f);
        } else if (kind === 'image') {
            stage.innerHTML = `<div class="pv-media"><img src="${esc(previewSrc(path))}" alt=""></div>`;
        } else if (kind === 'video') {
            stage.innerHTML = `<div class="pv-media"><video src="${esc(previewSrc(path))}" controls autoplay loop muted playsinline></video></div>`;
        } else if (kind === 'audio') {
            stage.innerHTML = `<div class="pv-card"><p class="mono">${esc(path)}</p><audio src="${esc(previewSrc(path))}" controls></audio></div>`;
        } else if (kind === 'pptx') {
            const spec = opts.spec || findSpec(path);
            if (spec) {
                stage.innerHTML = `<div class="slides">${slidesHtml(spec)}</div>`;
            } else {
                stage.innerHTML = `<div class="pv-card"><p><strong>${esc(baseName(path))}</strong></p><p class="muted">This PowerPoint file was not made in this session, so it can't be drawn here.</p><button class="btn" data-action="pv-open">Open in PowerPoint</button></div>`;
            }
        } else if (kind === 'markdown' || kind === 'text') {
            const r = await host('readRaw', path).catch(() => null);
            if (!r || r.text == null) stage.innerHTML = `<div class="pv-card"><p class="muted">${r && r.tooLarge ? 'This file is too large to show.' : 'This file cannot be shown as text.'}</p><button class="btn" data-action="pv-open">Open with default app</button></div>`;
            else if (kind === 'markdown') { stage.innerHTML = `<div class="pv-doc msg-ai">${md(r.text)}</div>`; enhance(stage); }
            else stage.innerHTML = `<div class="pv-doc">${codeHtml(r.text, path, 200000)}</div>`;
        } else {
            stage.innerHTML = `<div class="pv-card"><p><strong>${esc(baseName(path))}</strong></p><p class="muted">This file type can't be previewed here.</p><button class="btn" data-action="pv-open">Open with default app</button></div>`;
        }
        applyDevice();
        await loaded;
        if (kind === 'html') await sleep(600);
        const errs = S.preview.console.filter((m) => m.level === 'error');
        const warns = S.preview.console.filter((m) => m.level === 'warn');
        let text = `Opened ${S.preview.target} in the preview pane.`;
        if (kind === 'html') {
            text += errs.length ? `\nConsole errors (${errs.length}):\n` + errs.slice(0, 15).map((m) => '- ' + m.text).join('\n') : '\nNo console errors.';
            if (warns.length) text += `\n${warns.length} warning(s): ` + warns.slice(0, 5).map((m) => m.text.slice(0, 200)).join(' | ');
        } else if (kind === 'url') text += ' (console output of external URLs is not captured; check the server output with the process tool if something fails)';
        return { text, errors: errs.length };
    }
    async function previewTool(target) {
        const r = await openPreview(target, { quiet: true });
        if (!r) return { text: 'Nothing to preview.', status: 'error' };
        return { text: r.text, status: r.missing ? 'error' : (r.errors ? 'error' : 'ok') };
    }
    const reloadPreviewSoon = debounce(() => {
        if (!S.preview.target) return;
        const keepProc = S.preview.procId;
        if (S.preview.kind === 'url') {
            const f = $('pv-frame');
            if (f) { S.preview.console = []; renderConsole(); f.src = S.preview.target; }
            return;
        }
        openPreview(S.preview.target, { quiet: true, procId: keepProc });
    }, 450);
    function applyDevice() {
        const dev = (document.querySelector('#pv-device .on') || {}).dataset;
        const stage = $('pv-stage');
        stage.classList.remove('device-tablet', 'device-mobile');
        if (dev && dev.device && dev.device !== 'full') stage.classList.add('device-' + dev.device);
    }
    window.addEventListener('message', (e) => {
        const d = e.data;
        if (!d || !d.__yanaiPreview) return;
        const f = $('pv-frame');
        if (!f || e.source !== f.contentWindow) return;
        if (d.level === 'ready') { S.preview.waiters.splice(0).forEach((fn) => setTimeout(fn, 500)); return; }
        if (d.level === 'log' || d.level === 'info') { S.preview.console.push({ level: 'log', text: d.text }); }
        else S.preview.console.push({ level: d.level, text: d.text });
        if (S.preview.console.length > 300) S.preview.console.splice(0, 100);
        renderConsole();
    });
    function renderConsole() {
        const list = S.preview.console;
        const errs = list.filter((m) => m.level === 'error').length;
        const badge = $('pv-console-count');
        badge.classList.toggle('hidden', !list.length);
        badge.classList.toggle('err', errs > 0);
        badge.textContent = errs ? `${errs} error${errs > 1 ? 's' : ''}` : String(list.length);
        $('pv-fix').classList.toggle('hidden', !errs);
        $('pv-console-body').innerHTML = list.length
            ? list.slice(-150).map((m) => `<div class="${m.level}">${esc(m.text)}</div>`).join('')
            : '<div class="empty-line">No console output.</div>';
        if (errs && !$('pv-console').classList.contains('open') && !S.running) $('pv-console').classList.add('open');
    }

    // Slide rendering (mirrors the .pptx themes in coder-host.js)
    const SLIDE_THEMES = {
        dark: ['#0F1115', '#191C22', '#FFFFFF', '#D6D9E0', '#8B919D', '#8A90A0'], light: ['#FFFFFF', '#F3F4F6', '#111827', '#374151', '#4B5563', '#6B7280'],
        ocean: ['#0B1B2B', '#12283D', '#FFFFFF', '#CFE3F5', '#38BDF8', '#7FA6C4'], sunset: ['#1F1020', '#2C1730', '#FFF5EE', '#F5D6CF', '#FB7185', '#C39AA6'],
        forest: ['#0F1A14', '#17271D', '#F0FFF4', '#CDE8D5', '#4ADE80', '#86A890'], corporate: ['#FFFFFF', '#EEF2FF', '#1E1B4B', '#334155', '#4F46E5', '#64748B']
    };
    function hexc(v, fb) { const s = String(v || '').replace('#', ''); return /^[0-9a-f]{6}$/i.test(s) ? '#' + s : fb; }
    function slidesHtml(spec, limit) {
        let slides = spec.slides;
        if (typeof slides === 'string') { try { slides = JSON.parse(slides); } catch (e) { slides = []; } }
        if (!Array.isArray(slides)) return '';
        const [bg0, panel, title, text, accent0, muted] = SLIDE_THEMES[spec.theme] || SLIDE_THEMES.dark;
        const accentDeck = hexc(spec.accent, accent0);
        const bgDeck = hexc(spec.background, bg0);
        return slides.slice(0, limit || 200).map((s, i) => {
            s = s || {};
            const bg = hexc(s.background, bgDeck), accent = hexc(s.accent, accentDeck);
            const layout = s.layout || (i === 0 ? 'title' : (s.bullets && s.bullets.length ? 'bullets' : 'title'));
            const list = (arr) => `<ul>${(arr || []).map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`;
            let inner;
            if (layout === 'title' || layout === 'section') {
                inner = `<h1 style="color:${title}">${esc(s.title || '')}</h1><div class="bar" style="background:${accent}"></div><div class="sub" style="color:${muted}">${esc(s.subtitle || '')}</div>`;
            } else {
                let side = '';
                if (s.image) {
                    const src = /^(https?:|data:)/i.test(s.image) ? s.image : previewSrc(s.image);
                    side = `<div style="display:flex;align-items:center;justify-content:center"><img src="${esc(src)}" alt=""></div>`;
                } else if (s.chart && Array.isArray(s.chart.values)) {
                    const max = Math.max(1, ...s.chart.values.map(Number));
                    side = `<div class="chart">${s.chart.values.map((v, k) => `<div style="height:${Math.max(2, Number(v) / max * 85)}%;background:${k % 2 ? muted : accent}"><span style="color:${text}">${esc((s.chart.labels || [])[k] || '')}</span></div>`).join('')}</div>`;
                } else if (layout === 'two-column' && s.right) side = `<div style="color:${text}">${list(Array.isArray(s.right) ? s.right : [s.right])}</div>`;
                let main = '';
                if (s.bullets && s.bullets.length) main = list(s.bullets);
                else if (s.text) main = `<p style="font-size:2.1cqw;margin:0">${esc(s.text)}</p>`;
                if (s.code) main += `<pre style="background:${panel};color:${text}">${esc(s.code)}</pre>`;
                inner = `<h2 style="color:${title}">${esc(s.title || '')}</h2><div class="bar" style="background:${accent}"></div>
                    ${s.subtitle ? `<div style="font-size:1.8cqw;color:${muted};margin:-1cqw 0 1.5cqw">${esc(s.subtitle)}</div>` : ''}
                    <div class="cols" style="color:${text}"><div>${main}</div>${side}</div>`;
            }
            return `<div class="slide" style="background:${bg}"><div class="slide-in">${inner}</div><div class="num" style="color:${muted}">${i + 1}</div></div>`;
        }).join('');
    }

    // ======================================================================
    // Files tab
    // ======================================================================
    const refreshFiles = debounce(async () => {
        if (!S.ws) { $('files-tree').innerHTML = ''; return; }
        try {
            const t = await host('list', '.', 6, 2500);
            S.files.entries = t.entries;
        } catch (e) { S.files.entries = []; }
        renderTree();
    }, 250);
    function renderTree() {
        const box = $('files-tree');
        const entries = S.files.entries;
        if (!entries.length) { box.innerHTML = '<div class="pop-empty">This folder is empty.</div>'; return; }
        const exp = S.files.expanded;
        let html = '';
        let hideBelow = Infinity;
        for (const e of entries) {
            if (e.depth > hideBelow) continue;
            hideBelow = Infinity;
            const pad = 0.5 + e.depth * 0.85;
            if (e.dir) {
                const open = exp.has(e.path);
                html += `<button class="tree-row" data-dir="${esc(e.path)}" style="padding-left:${pad}rem"><svg viewBox="0 0 24 24"><path d="${open ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'}"/></svg><span class="${e.skipped ? 'skipped' : ''}">${esc(baseName(e.path))}</span></button>`;
                if (!open || e.skipped) hideBelow = e.depth;
            } else {
                html += `<button class="tree-row ${S.files.selected === e.path ? 'active' : ''}" data-file="${esc(e.path)}" style="padding-left:${pad + 1}rem" title="${esc(e.path)} · ${fmtBytes(e.size)}">${esc(baseName(e.path))}</button>`;
            }
        }
        box.innerHTML = html;
    }
    async function viewFile(path) {
        S.files.selected = path;
        renderTree();
        showPanel('files');
        $('file-view-name').textContent = path;
        $('file-view-preview').classList.remove('hidden');
        $('file-view-open').classList.remove('hidden');
        const view = $('file-view');
        const r = await host('readRaw', path).catch((e) => ({ error: e.message }));
        if (!r || r.error) { view.innerHTML = `<div class="pop-empty">${esc((r && r.error) || 'Could not read this file.')}</div>`; return; }
        if (r.text == null) { view.innerHTML = `<div class="pop-empty">${r.tooLarge ? 'Too large to show' : 'Binary file'} (${fmtBytes(r.size)}). Use Preview or Open.</div>`; return; }
        const lines = r.text.split('\n');
        let inner = esc(r.text);
        const lang = langFor(path);
        if (window.hljs && lang && window.hljs.getLanguage(lang) && r.text.length < 300000) { try { inner = window.hljs.highlight(r.text, { language: lang, ignoreIllegals: true }).value; } catch (e) { /* plain */ } }
        view.innerHTML = `<pre class="gutter">${lines.map((_, i) => i + 1).join('\n')}</pre><pre class="code"><code class="hljs">${inner}</code></pre>`;
    }

    // ======================================================================
    // Terminal tab
    // ======================================================================
    function termAdd(id, command, source) {
        const list = $('term-list');
        const empty = list.querySelector('.term-empty');
        if (empty) empty.remove();
        const item = document.createElement('div');
        item.className = 'term-item';
        item.innerHTML = `<div class="term-head"><span class="cmd"></span><span class="st run">running</span><button class="link-btn" data-kill="${esc(id)}">Stop</button></div><pre class="term-out"></pre>`;
        item.querySelector('.cmd').textContent = (source === 'user' ? '$ ' : '› ') + command;
        list.appendChild(item);
        while (list.children.length > 60) list.firstChild.remove();
        S.term.set(id, { item, out: item.querySelector('.term-out'), text: '' });
        list.scrollTop = list.scrollHeight;
        updateTermBadge();
    }
    function updateTermBadge() {
        const running = Array.from(S.term.values()).filter((t) => !t.done).length;
        const b = $('term-badge');
        b.classList.toggle('hidden', !running);
        b.textContent = String(running);
    }
    function onProcData(id, chunk) {
        const t = S.term.get(id);
        const clean = stripAnsi(chunk);
        if (t) {
            t.text = (t.text + clean).slice(-100000);
            t.out.textContent = t.text;
            const list = $('term-list');
            if (list.scrollHeight - list.scrollTop - list.clientHeight < 200) list.scrollTop = list.scrollHeight;
        }
        const pb = S.procBlocks.get(id);
        if (pb) {
            pb.meta.output = tail((pb.meta.output || '') + clean, 40000);
            const el = blockFor(pb.call.id);
            const pre = el && el.querySelector('.proc-out');
            if (pre) { pre.textContent = pb.meta.output; if (!el.classList.contains('open') && S.running) el.classList.add('open'); pre.parentElement.scrollTop = pre.parentElement.scrollHeight; }
            // A background server that prints its URL later still opens in the preview.
            if (pb.background && !pb.sawUrl && settings.autoPreview) {
                const m = clean.match(URL_RE);
                if (m) { pb.sawUrl = true; openPreview(m[0].replace('0.0.0.0', 'localhost').replace(/[.,;]+$/, ''), { quiet: true, procId: id }); }
            }
        }
    }
    function onProcExit(id, code) {
        const t = S.term.get(id);
        if (t) {
            t.done = true;
            const st = t.item.querySelector('.st');
            st.className = 'st ' + (code === 0 ? 'ok' : 'err');
            st.textContent = code === 0 ? 'done' : `exit ${code}`;
            const k = t.item.querySelector('[data-kill]');
            if (k) k.remove();
        }
        const pb = S.procBlocks.get(id);
        if (pb) {
            pb.done = true;
            if (pb.background) setBlockStatus(pb.call.id, code === 0 ? 'ok' : 'error', `exited ${code}`);
        }
        updateTermBadge();
    }
    async function runUserCommand(cmd) {
        if (!S.ws) { toast('Open a project folder first.', 'error'); return; }
        const id = newProcId();
        termAdd(id, cmd, 'user');
        try { await host('run', id, cmd, { background: true }); } catch (e) { onProcData(id, e.message + '\n'); onProcExit(id, -1); }
    }

    // ======================================================================
    // Menus, settings, dialogs
    // ======================================================================
    function renderModelLabel() {
        const m = currentModel();
        $('model-label').textContent = m ? (m.auto ? `Auto · ${m.name.replace(/^Nvidia /, '')}` : m.name) : 'Choose a model';
        $('model-btn').title = m ? `${m.auto ? 'Auto picks the best available model. Now: ' : ''}${PROVIDERS[m.pid].label} · ${m.id}` : 'Choose a model';
    }
    const MODES = {
        ask: ['Ask before edits', 'Approve every file change and command'],
        edits: ['Ask before commands', 'Edits apply automatically; approve shell commands and deletes'],
        auto: ['Full auto', 'No approvals. Only use in projects you trust']
    };
    function renderModeLabel() { $('mode-label').textContent = (MODES[settings.mode] || MODES.edits)[0]; }
    function closePopovers(except) {
        ['model-menu', 'mode-menu', 'ws-menu'].forEach((id) => { if (id !== except) $(id).classList.add('hidden'); });
        $('model-btn').setAttribute('aria-expanded', 'false');
        $('mode-btn').setAttribute('aria-expanded', 'false');
    }
    function renderModelMenu() {
        const cur = currentModel();
        const isAuto = String(settings.model || 'auto') === 'auto';
        let html = '';
        if (anyProviderReady()) {
            html += `<button class="pop-item pop-auto ${isAuto ? 'active' : ''}" data-model="auto"><span>Auto <em class="pop-tag good">Recommended</em></span>
                <small>Uses the best free model available and switches when one hits its limit${isAuto && cur ? `. Now: ${esc(cur.name)}` : ''}</small></button>`;
        }
        for (const pid of Object.keys(PROVIDERS)) {
            const p = PROVIDERS[pid];
            if (!providerReady(pid)) continue;
            html += `<div class="pop-group"><span>${esc(p.label)}</span></div>`;
            html += modelsFor(pid).map((m) => {
                const q = quotaText(pid, m.id);
                const resting = isCooling(pid, m.id);
                return `<button class="pop-item ${!isAuto && cur && cur.pid === pid && cur.id === m.id ? 'active' : ''}" data-model="${esc(pid + '|' + m.id)}">
                <span>${esc(m.name)}${m.tag ? ` <em class="pop-tag">${esc(m.tag)}</em>` : ''}</span><small>${resting ? '<b class="warn">Limit reached</b> · ' : ''}${q ? esc(q) + ' · ' : ''}${m.ctx ? `${Math.round(m.ctx / 1000)}K context` : esc(m.id)}</small></button>`;
            }).join('');
        }
        if (!html) html = '<div class="pop-empty">No model provider is set up yet.</div>';
        html += '<div class="pop-group"><span class="link-btn" data-action="settings">API keys…</span></div>';
        $('model-menu').innerHTML = html;
    }
    function selectModel(v) {
        settings.model = v; saveSettings();
        closePopovers();
        renderModelLabel();
        renderCtx(currentModel());
    }
    async function refreshModels(pid, quiet) {
        try { await fetchModels(pid); }
        catch (e) { if (!quiet) toast(e.message, 'error'); }
        if (!$('model-menu').classList.contains('hidden')) renderModelMenu();
        renderShell();
    }
    function renderModeMenu() {
        $('mode-menu').innerHTML = Object.entries(MODES).map(([k, [t, d]]) => `<button class="pop-item ${settings.mode === k ? 'active' : ''}" data-mode="${k}"><span>${esc(t)}</span><small>${esc(d)}</small></button>`).join('');
    }

    function openSettings() {
        closePopovers();
        $('set-groq').value = sget('yanai_groq_key') || '';
        $('set-openrouter').value = sget('yanai_or_key') || '';
        $('set-steps').value = settings.steps;
        $('set-maxout').value = settings.maxOut;
        $('set-ctx').value = settings.ctx;
        $('set-effort').value = settings.effort;
        $('set-autopreview').checked = !!settings.autoPreview;
        $('set-test-result').textContent = '';
        const mode = sget('yanai_color_mode') || 'dark';
        document.querySelectorAll('#set-theme button').forEach((b) => b.classList.toggle('on', b.dataset.theme === mode));
        $('set-version').textContent = S.info ? `Yanai ${S.info.version}` : '';
        $('settings').classList.remove('hidden');
        setTimeout(() => (sget('yanai_groq_key') || sget('yanai_or_key') ? $('set-steps') : $('set-groq')).focus(), 30);
    }
    function closeSettings() { $('settings').classList.add('hidden'); }
    function readSettingsForm() {
        const put = (k, v) => { const val = cleanKey(v); if (val) sset(k, val); else if (NATIVE) NATIVE.storageRemove(k); else localStorage.removeItem(k); };
        put('yanai_groq_key', $('set-groq').value);
        put('yanai_or_key', $('set-openrouter').value);
        settings.steps = Math.max(5, Math.min(Number($('set-steps').value) || 40, 200));
        settings.maxOut = Math.max(1024, Math.min(Number($('set-maxout').value) || 8192, 65536));
        settings.ctx = Math.max(0, Number($('set-ctx').value) || 0);
        settings.effort = $('set-effort').value;
        settings.autoPreview = $('set-autopreview').checked;
        saveSettings();
    }
    async function saveSettingsForm() {
        readSettingsForm();
        closeSettings();
        toast('Settings saved.', 'success');
        for (const pid of ['groq', 'openrouter']) if (providerReady(pid)) refreshModels(pid, true);
        renderShell();
    }
    async function testProvider(pid) {
        readSettingsForm();
        const out = $('set-test-result');
        out.textContent = `Testing ${PROVIDERS[pid].label}…`;
        try {
            const list = await fetchModels(pid);
            const have = PROVIDERS[pid].defaults.filter((d) => list.some((m) => m.id === d.id)).length;
            out.textContent = `${PROVIDERS[pid].label} key works (${have} of ${PROVIDERS[pid].defaults.length} Yanai models available).`;
        } catch (e) { out.textContent = `${PROVIDERS[pid].label}: ${e.message}`; }
        renderShell();
    }
    function applyTheme(mode) {
        const dark = mode === 'dark' || (mode === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
        document.documentElement.classList.toggle('dark', dark);
        $('hljs-theme').href = dark ? 'lib/hljs-dark.css' : 'lib/hljs-light.css';
    }
    function promptDialog(title, text, value) {
        return new Promise((resolve) => {
            $('prompt-title').textContent = title;
            $('prompt-text').textContent = text || '';
            const input = $('prompt-input');
            input.value = value || '';
            $('prompt-dialog').classList.remove('hidden');
            setTimeout(() => { input.focus(); input.select(); }, 20);
            const finish = (v) => { $('prompt-dialog').classList.add('hidden'); $('prompt-form').onsubmit = null; promptCancel = null; resolve(v); };
            $('prompt-form').onsubmit = (e) => { e.preventDefault(); finish(input.value.trim()); };
            promptCancel = () => finish('');
        });
    }
    let promptCancel = null;

    // ======================================================================
    // Layout: resizers, tabs, composer
    // ======================================================================
    function switchTab(tab) {
        document.querySelectorAll('.panel-tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
        ['preview', 'files', 'terminal'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== tab));
        if (tab === 'files') refreshFiles();
        if (tab === 'terminal') setTimeout(() => $('term-cmd').focus(), 20);
    }
    function togglePanel() {
        const hidden = $('app').classList.toggle('panel-hidden');
        sset('yanai_code_panel', hidden ? '0' : '1');
        autoCollapse();
    }
    function toggleSide() {
        const hidden = $('app').classList.toggle('side-hidden');
        sset('yanai_code_side', hidden ? '0' : '1');
    }
    // Hide the sidebar when the window is too narrow for sidebar + conversation + preview.
    function autoCollapse() {
        const app = $('app');
        if (app.classList.contains('panel-hidden') || app.classList.contains('side-hidden') || app.classList.contains('no-ws')) return;
        if (window.innerWidth < $('side').offsetWidth + 380 + $('panel').offsetWidth) app.classList.add('side-hidden');
    }
    function setupResizer(handle, onMove) {
        handle.addEventListener('mousedown', (e) => {
            e.preventDefault();
            handle.classList.add('dragging');
            document.body.style.userSelect = 'none';
            const frames = document.querySelectorAll('iframe');
            frames.forEach((f) => (f.style.pointerEvents = 'none'));
            const move = (ev) => onMove(ev.clientX);
            const up = () => {
                handle.classList.remove('dragging');
                document.body.style.userSelect = '';
                frames.forEach((f) => (f.style.pointerEvents = ''));
                window.removeEventListener('mousemove', move);
                window.removeEventListener('mouseup', up);
                sset('yanai_code_layout', JSON.stringify({ side: $('side').offsetWidth, panel: $('panel').offsetWidth }));
            };
            window.addEventListener('mousemove', move);
            window.addEventListener('mouseup', up);
        });
    }
    function autosize() {
        const t = $('input');
        t.style.height = 'auto';
        t.style.height = Math.min(t.scrollHeight, 224) + 'px';
        updateButtons();
    }

    // ======================================================================
    // Events
    // ======================================================================
    function bind() {
        document.addEventListener('click', async (e) => {
            const t = e.target;
            const extLink = t.closest('[data-ext]');
            if (extLink) { e.preventDefault(); openExternal(extLink.dataset.ext); return; }
            const act = t.closest('[data-action]');
            if (!t.closest('.pop-anchor') && !t.closest('.ws-card')) closePopovers();
            if (act) {
                const a = act.dataset.action;
                switch (a) {
                    case 'toggle-side': toggleSide(); break;
                    case 'toggle-panel': togglePanel(); break;
                    case 'new-session': startSession(); break;
                    case 'open-folder': closePopovers(); pickFolder(); break;
                    case 'new-project': closePopovers(); newProject(); break;
                    case 'reveal-root': closePopovers(); if (S.ws) host('reveal', '.').catch(() => {}); break;
                    case 'workspace-menu': { const m = $('ws-menu'); const open = m.classList.contains('hidden'); closePopovers('ws-menu'); m.classList.toggle('hidden', !open); renderRecent(); break; }
                    case 'settings': openSettings(); break;
                    case 'settings-close': closeSettings(); break;
                    case 'settings-save': saveSettingsForm(); break;
                    case 'test-provider': testProvider(act.dataset.provider); break;
                    case 'open-chat-site': openExternal(CHAT_SITE); break;
                    case 'send': { const v = $('input').value; $('input').value = ''; autosize(); send(v); break; }
                    case 'stop': stop(); break;
                    case 'model-menu': { const m = $('model-menu'); const open = m.classList.contains('hidden'); closePopovers('model-menu'); if (open) { renderModelMenu(); refreshOpenRouterQuota().then(() => { if (!$('model-menu').classList.contains('hidden')) renderModelMenu(); }); for (const pid of Object.keys(PROVIDERS)) { const c = modelCache[pid]; if (providerReady(pid) && (!c || Date.now() - c.at > 6 * 3600e3)) refreshModels(pid, true); } } m.classList.toggle('hidden', !open); $('model-btn').setAttribute('aria-expanded', String(open)); break; }
                    case 'mode-menu': { const m = $('mode-menu'); const open = m.classList.contains('hidden'); closePopovers('mode-menu'); if (open) renderModeMenu(); m.classList.toggle('hidden', !open); $('mode-btn').setAttribute('aria-expanded', String(open)); break; }
                    case 'pv-reload': if (S.preview.target) openPreview(S.preview.target); else if ($('pv-address').value.trim()) openPreview($('pv-address').value.trim()); break;
                    case 'pv-open': if (S.preview.target) { if (S.preview.kind === 'url') openExternal(S.preview.target); else host('openPath', S.preview.target).catch((er) => toast(er.message, 'error')); } break;
                    case 'pv-console-toggle': if (!t.closest('.link-btn')) $('pv-console').classList.toggle('open'); break;
                    case 'pv-console-clear': S.preview.console = []; renderConsole(); break;
                    case 'pv-fix': {
                        const errs = S.preview.console.filter((m) => m.level === 'error').slice(0, 10).map((m) => '- ' + m.text).join('\n');
                        if (errs) send(`The preview of ${S.preview.target} shows these console errors. Please fix them:\n${errs}`);
                        break;
                    }
                    case 'files-refresh': refreshFiles(); break;
                    case 'file-preview': if (S.files.selected) openPreview(S.files.selected); break;
                    case 'file-open': if (S.files.selected) host('openPath', S.files.selected).catch((er) => toast(er.message, 'error')); break;
                    case 'prompt-cancel': if (promptCancel) promptCancel(); break;
                }
                return;
            }
            const opener = t.closest('[data-open]');
            if (opener && opener.dataset.open && !t.closest('.tool-head')) { openTarget(opener.dataset.open); return; }
            const head = t.closest('.tool-head');
            if (head) {
                const open = t.closest('[data-open]');
                if (open && open.dataset.open) { e.stopPropagation(); openTarget(open.dataset.open); return; }
                head.parentElement.classList.toggle('open');
                return;
            }
            const sug = t.closest('[data-suggest]');
            if (sug) { send(sug.dataset.suggest); return; }
            const del = t.closest('[data-del]');
            if (del) { e.stopPropagation(); deleteSession(del.dataset.del); return; }
            const sess = t.closest('[data-session]');
            if (sess) { if (!S.session || sess.dataset.session !== S.session.id) loadSession(sess.dataset.session); return; }
            const root = t.closest('[data-root]');
            if (root) { closePopovers(); openRoot(root.dataset.root); return; }
            const model = t.closest('[data-model]');
            if (model) { selectModel(model.dataset.model); return; }
            const mode = t.closest('[data-mode]');
            if (mode) { settings.mode = mode.dataset.mode; saveSettings(); renderModeLabel(); closePopovers(); return; }
            const theme = t.closest('[data-theme]');
            if (theme) { sset('yanai_color_mode', theme.dataset.theme); applyTheme(theme.dataset.theme); document.querySelectorAll('#set-theme button').forEach((b) => b.classList.toggle('on', b === theme)); return; }
            const dev = t.closest('[data-device]');
            if (dev) { document.querySelectorAll('#pv-device button').forEach((b) => b.classList.toggle('on', b === dev)); applyDevice(); return; }
            const tab = t.closest('[data-tab]');
            if (tab) { switchTab(tab.dataset.tab); return; }
            const dir = t.closest('[data-dir]');
            if (dir) { const p = dir.dataset.dir; if (S.files.expanded.has(p)) S.files.expanded.delete(p); else S.files.expanded.add(p); renderTree(); return; }
            const file = t.closest('[data-file]');
            if (file) { viewFile(file.dataset.file); return; }
            const kill = t.closest('[data-kill]');
            if (kill) { host('procKill', kill.dataset.kill).catch(() => {}); return; }
            const rw = t.closest('[data-rewind]');
            if (rw) { rewind(Number(rw.dataset.rewind)); return; }
            const cp = t.closest('[data-copy-msg]');
            if (cp) { const m = S.session.messages[Number(cp.dataset.copyMsg)]; if (m) navigator.clipboard.writeText(m.content).then(() => toast('Copied.', 'success')); return; }
            const pathLink = t.closest('.path-link');
            if (pathLink) { openTarget(pathLink.textContent.trim()); return; }
            const link = t.closest('.msg-ai a[href], .pv-doc a[href]');
            if (link) {
                e.preventDefault();
                const href = link.getAttribute('href');
                if (/^https?:\/\/(localhost|127\.0\.0\.1)/i.test(href)) openPreview(href);
                else if (/^https?:/i.test(href)) openExternal(href);
                else if (href && !href.startsWith('#')) openTarget(href);
            }
        });
        $('input').addEventListener('input', autosize);
        $('input').addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                const v = $('input').value;
                if (!v.trim()) return;
                $('input').value = '';
                autosize();
                send(v);
            }
        });
        $('pv-address').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); openPreview($('pv-address').value.trim()); } });
        $('term-form').addEventListener('submit', (e) => { e.preventDefault(); const v = $('term-cmd').value.trim(); if (!v) return; $('term-cmd').value = ''; runUserCommand(v); });
        document.addEventListener('keydown', (e) => {
            const mod = e.ctrlKey || e.metaKey;
            if (e.key === 'Escape') {
                if (!$('settings').classList.contains('hidden')) { closeSettings(); return; }
                if (!$('prompt-dialog').classList.contains('hidden')) { if (promptCancel) promptCancel(); return; }
                closePopovers();
                if (S.running) stop();
            }
            if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); startSession(); }
            if (mod && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleSide(); }
            if (mod && e.key.toLowerCase() === 'j') { e.preventDefault(); togglePanel(); }
            if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); pickFolder(); }
            if (mod && e.key === ',') { e.preventDefault(); openSettings(); }
        });
        setupResizer($('side-resizer'), (x) => { $('side').style.width = Math.max(200, Math.min(x, 440)) + 'px'; });
        setupResizer($('panel-resizer'), (x) => { const w = window.innerWidth - x; $('panel').style.width = Math.max(320, Math.min(w, window.innerWidth - 420 - ($('app').classList.contains('side-hidden') ? 0 : $('side').offsetWidth))) + 'px'; });
        window.addEventListener('resize', debounce(autoCollapse, 150));
        window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if ((sget('yanai_color_mode') || 'dark') === 'system') applyTheme('system'); });
        if (CODER) { CODER.onProcData(onProcData); CODER.onProcExit(onProcExit); }
    }
    async function openTarget(p) {
        if (!p) return;
        if (/^https?:/i.test(p)) { openPreview(p); return; }
        const st = await host('stat', p).catch(() => null);
        if (!st) { toast(`${p} was not found in the project.`, 'error'); return; }
        const e = ext(p);
        if (st.dir || ['html', 'htm', 'pptx', 'pdf', 'md'].concat(IMG, VID, AUD).includes(e)) openPreview(p);
        else viewFile(p);
    }

    function setupUpdateBanner() {
        if (!NATIVE || !NATIVE.onUpdateStatus) return;
        const banner = $('update-banner'), text = $('update-banner-text'), action = $('update-banner-action');
        const show = (msg, label, fnc) => {
            text.textContent = msg;
            action.classList.toggle('hidden', !label);
            action.textContent = label || '';
            action.onclick = fnc || null;
            banner.classList.remove('hidden');
        };
        $('update-banner-dismiss').onclick = () => banner.classList.add('hidden');
        NATIVE.onUpdateStatus((st) => {
            if (st.state === 'downloading') show(typeof st.percent === 'number' ? `Downloading update… ${st.percent}%` : 'Downloading an update…');
            else if (st.state === 'ready') show(`Yanai ${st.version} is ready.`, 'Restart & update', () => NATIVE.installUpdateNow());
            else if (st.state === 'web-ready') show('A new version of Yanai Code is ready.', 'Reload now', () => { if (S.running) { toast('Finish or stop the current task first.', 'error'); return; } NATIVE.reloadApp(); });
            else if (st.state === 'manual') show(`Yanai ${st.version} is available.`, 'Download', () => NATIVE.openDownloadPage(st.url));
            else banner.classList.add('hidden');
        });
    }

    // ======================================================================
    // Startup
    // ======================================================================
    async function init() {
        applyTheme(sget('yanai_color_mode') || 'dark');
        if (!CODER) { $('web-only').classList.remove('hidden'); $('app').classList.add('hidden'); return; }
        bind();
        setupUpdateBanner();
        const layout = sjson('yanai_code_layout', null);
        if (layout) { if (layout.side) $('side').style.width = layout.side + 'px'; if (layout.panel) $('panel').style.width = layout.panel + 'px'; }
        if (sget('yanai_code_panel') === '0') $('app').classList.add('panel-hidden');
        if (sget('yanai_code_side') === '0') $('app').classList.add('side-hidden');
        $('term-list').innerHTML = '<div class="term-empty">Commands Yanai runs appear here.<br>You can also type your own below.</div>';
        try { S.info = await host('info'); } catch (e) { S.info = {}; }
        await refreshSessionList();
        const lastRoot = sget('yanai_code_last_root');
        if (lastRoot && await host('exists', lastRoot).catch(() => false)) {
            try {
                const ws = await host('setWorkspace', lastRoot);
                const lastId = sget('yanai_code_last_session');
                const s = S.sessions.find((x) => x.id === lastId && x.root === ws.root);
                await useWorkspace(ws, s ? { sessionId: s.id } : {});
            } catch (e) { renderShell(); }
        } else renderShell();
        refreshOpenRouterQuota().then(renderModelLabel);
        // Refresh stale model info (context sizes) quietly.
        for (const pid of ['groq', 'openrouter']) {
            const c = modelCache[pid];
            if (providerReady(pid) && (!c || Date.now() - c.at > 12 * 3600e3)) refreshModels(pid, true);
        }
        if (!anyProviderReady()) setTimeout(() => { if (!anyProviderReady()) openSettings(); }, 1500);
        $('input').focus();
    }
    init();
})();
