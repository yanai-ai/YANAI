// Image Studio (free and open source only).
//  - Vector art: a chat model from the keys you already added (Groq, OpenRouter free) writes SVG.
//  - Photo: the free, keyless Pollinations service.
// Relies on helpers from app.js (KEYS, PROVIDERS, showToast, escapeHtml, safeStorageGet/Set,
// sanitizeApiKey, openRouterReferer, openSettingsTab). Images are stored in IndexedDB.
(function () {
    'use strict';

    const MAX_JOBS = 3;

    const MODES = [
        {
            id: 'photo', title: 'Real image', sub: 'Free, no key',
            note: 'Real AI images (photos, art, renders) from the free Pollinations service. No key needed. It is a shared third-party service: your prompt is sent to it, it allows about one image every 45 seconds (Yanai waits and retries for you), and it can be slow when busy.'
        },
        {
            id: 'svg', title: 'Vector art', sub: 'Uses your keys',
            note: 'A chat model from your Groq or OpenRouter key writes the artwork as SVG code. Best for logos, icons and simple illustrations you can keep editing, not photos.'
        }
    ];

    const STYLES = {
        svg: [
            { id: 'none', label: 'None', suffix: '' },
            { id: 'gradient', label: 'Gradient', suffix: 'smooth modern gradients, soft glow, polished' },
            { id: 'flat', label: 'Flat', suffix: 'flat design, bold shapes, limited palette' },
            { id: 'neon', label: 'Neon', suffix: 'dark background, neon glow, futuristic, cyberpunk' },
            { id: 'minimal', label: 'Minimal', suffix: 'minimal, geometric, lots of negative space' },
            { id: 'isometric', label: 'Isometric', suffix: 'isometric illustration, clean angles, soft shadows' },
            { id: 'cartoon', label: 'Cartoon', suffix: 'friendly cartoon illustration, thick outlines, bright colors' },
            { id: 'logo', label: 'Logo', suffix: 'professional logo mark, centered, simple, scalable' }
        ],
        photo: [
            { id: 'none', label: 'None', suffix: '' },
            { id: 'photo', label: 'Photo', suffix: 'photorealistic photograph, natural lighting, sharp focus, high detail' },
            { id: 'cinematic', label: 'Cinematic', suffix: 'cinematic still, dramatic lighting, shallow depth of field' },
            { id: 'illustration', label: 'Illustration', suffix: 'detailed digital illustration, rich colors' },
            { id: '3d', label: '3D render', suffix: 'high quality 3D render, soft studio lighting' },
            { id: 'anime', label: 'Anime', suffix: 'anime style, vibrant colors, detailed background' },
            { id: 'watercolor', label: 'Watercolor', suffix: 'delicate watercolor painting, soft washes, paper texture' }
        ]
    };

    const RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16'];

    const state = {
        ready: false,
        mode: 'photo',
        style: 'none',
        ratio: '1:1',
        count: 1,
        gallery: [],           // saved records, newest first
        pending: [],           // in-flight placeholder cards
        thumbUrls: new Map(),  // id -> object URL
        viewerId: null,
        abort: null,
        busy: false,
        svgBase: null          // SVG markup being edited
    };

    const $ = (id) => document.getElementById(id);

    // ---------- storage (IndexedDB) ----------
    let dbPromise = null;
    function openDb() {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            if (!window.indexedDB) { reject(new Error('IndexedDB unavailable')); return; }
            const req = indexedDB.open('yanai-images', 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('images')) db.createObjectStore('images', { keyPath: 'id' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return dbPromise;
    }
    async function dbTx(mode, fn) {
        const db = await openDb();
        return new Promise((resolve, reject) => {
            const tx = db.transaction('images', mode);
            const result = fn(tx.objectStore('images'));
            tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }
    const dbAll = () => dbTx('readonly', (s) => s.getAll());
    const dbPut = (rec) => dbTx('readwrite', (s) => s.put(rec));
    const dbDelete = (id) => dbTx('readwrite', (s) => s.delete(id));
    const dbClear = () => dbTx('readwrite', (s) => s.clear());

    // ---------- helpers ----------
    function pref(key, fallback) {
        try { const v = safeStorageGet('yanai_img_' + key); return v == null ? fallback : v; } catch (e) { return fallback; }
    }
    function setPref(key, value) {
        try { safeStorageSet('yanai_img_' + key, String(value)); } catch (e) { /* ignore */ }
    }
    function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function extFor(type) {
        if (/svg/.test(type)) return 'svg';
        if (/png/.test(type)) return 'png';
        if (/webp/.test(type)) return 'webp';
        return 'jpg';
    }
    function srcFor(rec) {
        if (rec.remoteUrl) return rec.remoteUrl;
        let url = state.thumbUrls.get(rec.id);
        if (!url) { url = URL.createObjectURL(rec.blob); state.thumbUrls.set(rec.id, url); }
        return url;
    }
    function releaseThumb(id) {
        const url = state.thumbUrls.get(id);
        if (url) { URL.revokeObjectURL(url); state.thumbUrls.delete(id); }
    }
    function hasTextKey() {
        try { return !!(KEYS.openrouter || KEYS.groq); } catch (e) { return false; }
    }
    function currentStyle() {
        return (STYLES[state.mode] || []).find((s) => s.id === state.style) || STYLES[state.mode][0];
    }
    function pixelSize(ratio, longSide) {
        const [w, h] = ratio.split(':').map(Number);
        const k = longSide / Math.max(w, h);
        return [Math.max(256, Math.round(w * k / 16) * 16), Math.max(256, Math.round(h * k / 16) * 16)];
    }
    function viewBoxFor(ratio) {
        const [w, h] = ratio.split(':').map(Number);
        const k = 1000 / Math.max(w, h);
        return [Math.round(w * k), Math.round(h * k)];
    }

    // ---------- UI ----------
    function renderChips() {
        if (!(STYLES[state.mode] || []).some((s) => s.id === state.style)) state.style = 'none';
        $('img-styles').innerHTML = STYLES[state.mode].map((s) =>
            `<button type="button" class="img-chip" data-style="${s.id}" aria-pressed="${s.id === state.style}">${escapeHtml(s.label)}</button>`).join('');
        $('img-ratios').innerHTML = RATIOS.map((r) =>
            `<button type="button" class="img-chip" data-ratio="${r}" aria-pressed="${r === state.ratio}">${r}</button>`).join('');
        $('img-count').innerHTML = [1, 2, 3].map((n) =>
            `<button type="button" data-count="${n}" aria-pressed="${n === state.count}">${n}</button>`).join('');
    }
    function updateKeyNote() {
        const note = $('img-key-note');
        note.innerHTML = '';
        if (state.mode === 'svg' && !hasTextKey()) {
            note.innerHTML = 'Add a free Groq or OpenRouter key to draw. <a href="#" id="img-key-link">Add your key</a>';
            const l = $('img-key-link');
            if (l) l.onclick = (e) => { e.preventDefault(); openSettingsTab('api-keys'); };
        }
    }
    function renderModes() {
        $('img-mode').innerHTML = MODES.map((m) =>
            `<button type="button" data-mode="${m.id}" aria-pressed="${m.id === state.mode}"><strong>${escapeHtml(m.title)}</strong><br><span style="font-weight:500;opacity:.75;">${escapeHtml(m.sub)}</span></button>`).join('');
        const mode = MODES.find((m) => m.id === state.mode);
        $('img-mode-note').textContent = mode ? mode.note : '';
        document.querySelectorAll('#image-studio [data-modes]').forEach((el) => {
            el.classList.toggle('mode-off', !el.dataset.modes.split(' ').includes(state.mode));
        });
        $('img-svg-base').classList.toggle('hidden', !(state.mode === 'svg' && state.svgBase));
        $('img-prompt').placeholder = state.mode === 'svg' && state.svgBase
            ? 'Describe the change, e.g. "make the background a night sky"'
            : (state.mode === 'photo'
                ? 'A golden retriever puppy in a sunny meadow, shallow depth of field'
                : 'A sleek elephant head logo, glowing blue gradient, minimal and futuristic');
        renderChips();
        renderSvgModels();
        updateKeyNote();
    }
    function setMode(id) {
        if (!MODES.some((m) => m.id === id)) return;
        state.mode = id;
        setPref('mode', id);
        renderModes();
    }
    function clearSvgBase() { state.svgBase = null; renderModes(); }

    // ---------- vector art: a chat model writes SVG ----------
    function svgModelChoices() {
        const out = [];
        try {
            Object.keys(PROVIDERS).forEach((pid) => {
                if (!KEYS[pid]) return;
                PROVIDERS[pid].models.forEach((m) => out.push({ providerId: pid, model: m, value: pid + '|' + m.id, label: `${m.name} (${PROVIDERS[pid].label})` }));
            });
        } catch (e) { /* ignore */ }
        // Larger reasoning models draw best; list them first.
        const rank = (c) => /gpt-oss-120b/.test(c.model.id) ? 0 : /gpt-oss-20b/.test(c.model.id) ? 1 : /qwen/.test(c.model.id) ? 2 : 3;
        return out.sort((a, b) => rank(a) - rank(b));
    }
    function renderSvgModels() {
        const sel = $('img-svg-model');
        const list = svgModelChoices();
        const saved = pref('svgmodel', '');
        sel.innerHTML = list.length
            ? list.map((c) => `<option value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</option>`).join('')
            : '<option value="">Add an API key first</option>';
        if (list.some((c) => c.value === saved)) sel.value = saved;
        $('img-svg-model-note').textContent = list.length
            ? 'GPT-OSS 120B usually draws the most detailed art.'
            : 'No chat model is available until you add a Groq or OpenRouter key.';
    }
    function selectedSvgModel() {
        const v = $('img-svg-model').value;
        return svgModelChoices().find((c) => c.value === v) || null;
    }

    const SVG_SYSTEM = 'You are a world-class SVG illustrator. Reply with ONE complete, valid <svg> element and nothing else: no markdown fences, no explanation. ' +
        'Rules: include xmlns="http://www.w3.org/2000/svg" and a viewBox of the exact size given by the user. Use only inline shapes, paths, gradients (linearGradient/radialGradient), filters, clipPaths and masks. ' +
        'Never use <script>, <image>, <foreignObject>, external URLs or fonts. Use <text> only if the user asks for words. Build a rich, polished, professional composition: ' +
        'a strong focal subject, layered depth, considered colour palette, smooth gradients and soft lighting, clean geometry, and a fully painted background that fills the canvas edge to edge. Keep it under about 9000 characters.';

    function sanitizeSvg(markup) {
        let text = String(markup || '');
        text = text.replace(/```(?:svg|xml|html)?/gi, '');
        const start = text.search(/<svg[\s>]/i);
        const end = text.toLowerCase().lastIndexOf('</svg>');
        if (start === -1 || end === -1 || end < start) throw new Error('The model did not finish a complete SVG (it may have run out of room). Try again or use a shorter prompt.');
        text = text.slice(start, end + 6);
        const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
        if (doc.querySelector('parsererror')) throw new Error('The model returned broken SVG. Try again.');
        const root = doc.documentElement;
        root.querySelectorAll('script, foreignObject, image, iframe, audio, video, set, animate, animateTransform, animateMotion').forEach((n) => n.remove());
        [root].concat(Array.from(root.querySelectorAll('*'))).forEach((el) => {
            Array.from(el.attributes).forEach((attr) => {
                const name = attr.name.toLowerCase();
                const val = attr.value.trim();
                if (name.startsWith('on')) el.removeAttribute(attr.name);
                else if ((name === 'href' || name === 'xlink:href') && !val.startsWith('#')) el.removeAttribute(attr.name);
                else if (/url\(\s*['"]?\s*(https?:|data:|\/\/)/i.test(val)) el.removeAttribute(attr.name);
            });
        });
        root.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        if (!root.getAttribute('viewBox')) {
            const w = parseFloat(root.getAttribute('width')) || 1000;
            const h = parseFloat(root.getAttribute('height')) || 1000;
            root.setAttribute('viewBox', `0 0 ${w} ${h}`);
        }
        root.removeAttribute('width');
        root.removeAttribute('height');
        return new XMLSerializer().serializeToString(root);
    }

    function errorMessage(label, status, body) {
        let detail = '';
        try {
            const j = JSON.parse(body);
            detail = (j.error && (j.error.message || j.error)) || j.message || '';
            if (typeof detail !== 'string') detail = JSON.stringify(detail);
        } catch (e) { detail = (body || '').slice(0, 200); }
        if (status === 401 || status === 403) return `${label} rejected your API key. Check it in Settings > API Keys.`;
        if (status === 429) return `${label} is rate limiting free requests. Wait a minute and try again, or pick another drawing model.`;
        return detail || `${label} request failed (HTTP ${status}).`;
    }

    async function requestSvg(choice, prompt, signal) {
        const [w, h] = viewBoxFor(state.ratio);
        const isGroq = choice.providerId === 'groq';
        const label = PROVIDERS[choice.providerId].label;
        const userText = state.svgBase
            ? `Here is the current SVG artwork:\n${state.svgBase}\n\nChange it as follows and return the complete updated SVG (viewBox "0 0 ${w} ${h}"): ${prompt}`
            : `Draw this as an SVG with viewBox="0 0 ${w} ${h}": ${prompt}`;
        const headers = { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + sanitizeApiKey(KEYS[choice.providerId]) };
        if (!isGroq) { headers['HTTP-Referer'] = openRouterReferer(); headers['X-Title'] = 'Yanai AI'; }
        const body = {
            model: choice.model.id,
            messages: [{ role: 'system', content: SVG_SYSTEM }, { role: 'user', content: userText }],
            stream: false,
            temperature: 0.9
        };
        if (isGroq) {
            body.max_completion_tokens = 6000;
            if (/gpt-oss/.test(choice.model.id)) body.reasoning_effort = 'low';
        } else {
            body.max_tokens = 7000;
        }
        const res = await fetch(isGroq ? GROQ_ENDPOINT : OPENROUTER_ENDPOINT, { method: 'POST', headers, signal, body: JSON.stringify(body) });
        const text = await res.text();
        if (!res.ok) throw new Error(errorMessage(label, res.status, text));
        let content = '';
        let json = null;
        try { json = JSON.parse(text); } catch (e) { throw new Error('Unreadable response from the model.'); }
        if (json.error) throw new Error(json.error.message || 'The provider returned an error.');
        content = (json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '';
        const svg = sanitizeSvg(content);
        return { blob: new Blob([svg], { type: 'image/svg+xml' }), type: 'image/svg+xml', svg, model: choice.model.name };
    }

    // ---------- photo: free keyless Pollinations ----------
    function loadRemoteImage(url, signal) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            const timer = setTimeout(() => { img.src = ''; reject(new Error('The free photo service took too long. Try again in a minute.')); }, 120000);
            const onAbort = () => { clearTimeout(timer); img.src = ''; reject(new DOMException('Aborted', 'AbortError')); };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            img.onload = () => { clearTimeout(timer); resolve(); };
            img.onerror = () => { clearTimeout(timer); reject(new Error('The free image service is busy right now. Wait a minute and try again.')); };
            img.src = url;
        });
    }
    function waitSeconds(seconds, signal, onTick) {
        return new Promise((resolve, reject) => {
            let left = Math.max(1, Math.ceil(seconds));
            const tick = () => {
                if (signal && signal.aborted) { clearInterval(timer); reject(new DOMException('Aborted', 'AbortError')); return; }
                if (onTick) onTick(left);
                if (left-- <= 0) { clearInterval(timer); resolve(); }
            };
            const timer = setInterval(tick, 1000);
            tick();
        });
    }
    async function requestPhoto(prompt, signal, onWait) {
        const [w, h] = pixelSize(state.ratio, 1024);
        const seed = Math.floor(Math.random() * 1e9);
        const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) +
            `?width=${w}&height=${h}&seed=${seed}&nologo=true`;
        try {
            for (let attempt = 0; ; attempt++) {
                const res = await fetch(url, { signal });
                if (res.status === 402 || res.status === 429) {
                    // Free limit: about one image every 45 seconds per network. Wait and retry.
                    const body = await res.text().catch(() => '');
                    const m = /retry after (\d+)/i.exec(body);
                    if (attempt >= 3) throw new Error('The free image service is busy. Try again in a minute.');
                    await waitSeconds(m ? Number(m[1]) + 1 : 46, signal, onWait);
                    if (onWait) onWait(0);
                    continue;
                }
                if (!res.ok) {
                    // A clear answer from the service: don't fall back to loading the URL directly,
                    // which would save its "limit reached" picture as if it were the result.
                    const err = new Error(res.status === 403
                        ? 'The free image service refused this request. Try again in a minute.'
                        : `The free image service is having trouble (HTTP ${res.status}). Try again in a minute.`);
                    err.final = true;
                    throw err;
                }
                const blob = await res.blob();
                if (!/^image\//.test(blob.type)) { const err = new Error('The free image service did not return an image. Try again.'); err.final = true; throw err; }
                return { blob, type: blob.type, model: 'Pollinations' };
            }
        } catch (e) {
            if (signal && signal.aborted) throw e;
            if (e.final || /busy/.test(e.message || '')) throw e;
            // Some browsers block reading the response; show the image straight from the service instead.
            await loadRemoteImage(url, signal);
            return { remoteUrl: url, type: 'image/jpeg', model: 'Pollinations' };
        }
    }

    // ---------- results grid ----------
    function cardHtml(rec) {
        return `<button type="button" class="img-card" data-id="${rec.id}" aria-label="Open image: ${escapeHtml(rec.prompt.slice(0, 80))}">
            <img src="${escapeHtml(srcFor(rec))}" alt="${escapeHtml(rec.prompt.slice(0, 120))}" loading="lazy">
            <span class="img-card-cap">${escapeHtml(rec.prompt)}</span></button>`;
    }
    function renderGrid() {
        let html = '';
        state.pending.forEach((p) => {
            if (p.error) {
                html += `<div class="img-card failed" data-pending="${p.id}"><span>${escapeHtml(p.error)}</span><button type="button" class="btn-secondary btn-sm" data-dismiss="${p.id}">Dismiss</button></div>`;
            } else {
                const msg = p.wait ? `Free limit: starting in ${p.wait}s…` : (p.mode === 'photo' ? 'Creating your image…' : 'Drawing…');
                html += `<div class="img-card pending" data-pending="${p.id}"><div class="img-spinner"></div><span data-wait="${p.id}">${msg}</span></div>`;
            }
        });
        html += state.gallery.map(cardHtml).join('');
        $('img-grid').innerHTML = html;
        const total = state.gallery.length;
        $('img-total').textContent = String(total);
        $('img-empty').classList.toggle('hidden', total > 0 || state.pending.length > 0);
        $('img-clear').classList.toggle('hidden', total === 0);
    }

    // ---------- generate ----------
    function setBusy(busy) {
        state.busy = busy;
        $('img-generate').disabled = busy;
        $('img-generate-label').textContent = busy ? 'Generating…' : 'Generate';
        $('img-cancel').classList.toggle('hidden', !busy);
    }
    function cancelImageGeneration() { if (state.abort) state.abort.abort(); }

    async function generateImages() {
        if (state.busy) return;
        const raw = $('img-prompt').value.trim();
        if (!raw) { showToast('Describe the image you want first.', 'error'); $('img-prompt').focus(); return; }

        const mode = state.mode;
        let choice = null;
        if (mode === 'svg') {
            choice = selectedSvgModel();
            if (!choice) {
                showToast('Add a free Groq or OpenRouter key to draw.', 'error');
                openSettingsTab('api-keys');
                return;
            }
            setPref('svgmodel', choice.value);
        }

        const suffix = currentStyle().suffix;
        const fullPrompt = suffix ? `${raw}. Style: ${suffix}` : raw;
        const base = state.svgBase;
        const count = mode === 'photo' ? 1 : Math.min(Math.max(state.count, 1), MAX_JOBS);
        const controller = new AbortController();
        state.abort = controller;
        setBusy(true);

        const jobs = [];
        for (let i = 0; i < count; i++) {
            const job = { id: uid() + i, mode };
            state.pending.unshift(job);
            jobs.push(job);
        }
        renderGrid();

        let made = 0;
        await Promise.all(jobs.map(async (job) => {
            try {
                const out = mode === 'photo'
                    ? await requestPhoto(fullPrompt, controller.signal, (left) => {
                        job.wait = left;
                        const el = document.querySelector(`[data-wait="${job.id}"]`);
                        if (el) el.textContent = left ? `Free limit: starting in ${left}s…` : 'Creating your image…';
                    })
                    : await requestSvg(choice, fullPrompt, controller.signal);
                const rec = {
                    id: uid(), prompt: raw, mode, model: out.model, ratio: state.ratio, ts: Date.now(),
                    type: out.type, blob: out.blob || null, remoteUrl: out.remoteUrl || null,
                    svg: out.svg || null, edited: !!base
                };
                try { await dbPut(rec); } catch (e) { showToast('Could not save this image on the device, but it is shown below.', 'error'); }
                state.gallery.unshift(rec);
                state.pending = state.pending.filter((p) => p !== job);
                made++;
            } catch (e) {
                if (controller.signal.aborted) state.pending = state.pending.filter((p) => p !== job);
                else job.error = (e && e.message) || 'Image failed.';
            }
            renderGrid();
        }));

        state.abort = null;
        setBusy(false);
        if (made) showToast(made === 1 ? 'Image ready.' : `${made} images ready.`, 'success');
    }

    // ---------- viewer ----------
    function viewerRec() { return state.gallery.find((r) => r.id === state.viewerId) || null; }
    function openViewer(id) {
        const rec = state.gallery.find((r) => r.id === id);
        if (!rec) return;
        state.viewerId = id;
        $('img-viewer-img').src = srcFor(rec);
        $('img-viewer-prompt').textContent = rec.prompt;
        $('img-viewer-meta').textContent = `${rec.mode === 'photo' ? 'Real image' : 'Vector art'} · ${rec.model || ''} · ${rec.ratio} · ${new Date(rec.ts).toLocaleString()}`;
        $('img-viewer-edit').classList.toggle('hidden', !rec.svg);
        $('img-viewer').classList.remove('hidden');
    }
    function closeImageViewer() {
        state.viewerId = null;
        $('img-viewer').classList.add('hidden');
    }
    function downloadViewerImage() {
        const rec = viewerRec();
        if (!rec) return;
        if (rec.remoteUrl) { window.open(rec.remoteUrl, '_blank', 'noopener'); return; }
        const slug = rec.prompt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';
        const a = document.createElement('a');
        a.href = srcFor(rec);
        a.download = `yanai-${slug}-${rec.id.slice(-4)}.${extFor(rec.type || rec.blob.type)}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
    }
    function viewerUseAsReference() {
        const rec = viewerRec();
        if (!rec || !rec.svg) return;
        state.svgBase = rec.svg;
        state.mode = 'svg';
        state.ratio = rec.ratio || state.ratio;
        closeImageViewer();
        $('img-prompt').value = '';
        renderModes();
        $('img-prompt').focus();
        showToast('Describe what to change, then press Generate.', 'success');
    }
    function viewerReusePrompt() {
        const rec = viewerRec();
        if (!rec) return;
        $('img-prompt').value = rec.prompt;
        closeImageViewer();
        $('img-prompt').focus();
    }
    async function viewerCopyPrompt() {
        const rec = viewerRec();
        if (!rec) return;
        try { await navigator.clipboard.writeText(rec.prompt); showToast('Prompt copied.', 'success'); }
        catch (e) { showToast('Could not copy the prompt.', 'error'); }
    }
    async function viewerDelete() {
        const rec = viewerRec();
        if (!rec) return;
        try { await dbDelete(rec.id); } catch (e) { /* ignore */ }
        releaseThumb(rec.id);
        state.gallery = state.gallery.filter((r) => r.id !== rec.id);
        closeImageViewer();
        renderGrid();
    }
    async function clearImageGallery() {
        if (!state.gallery.length) return;
        if (!window.confirm(`Delete all ${state.gallery.length} saved images from this device? This cannot be undone.`)) return;
        try { await dbClear(); } catch (e) { /* ignore */ }
        state.gallery.forEach((r) => releaseThumb(r.id));
        state.gallery = [];
        renderGrid();
    }

    // ---------- open / close ----------
    function initOnce() {
        if (state.ready) return;
        state.ready = true;
        const savedMode = pref('mode', 'photo');
        state.mode = MODES.some((m) => m.id === savedMode) ? savedMode : 'photo';
        state.style = pref('style_' + state.mode, 'none');
        state.ratio = pref('ratio', '1:1');
        if (!RATIOS.includes(state.ratio)) state.ratio = '1:1';
        state.count = Math.min(Math.max(parseInt(pref('count', '1'), 10) || 1, 1), MAX_JOBS);
        renderModes();

        $('img-mode').addEventListener('click', (e) => {
            const b = e.target.closest('[data-mode]'); if (!b) return;
            setPref('style_' + state.mode, state.style);
            setMode(b.dataset.mode);
            state.style = pref('style_' + state.mode, 'none');
            renderChips();
        });
        $('img-styles').addEventListener('click', (e) => {
            const b = e.target.closest('[data-style]'); if (!b) return;
            state.style = b.dataset.style; setPref('style_' + state.mode, state.style); renderChips();
        });
        $('img-ratios').addEventListener('click', (e) => {
            const b = e.target.closest('[data-ratio]'); if (!b) return;
            state.ratio = b.dataset.ratio; setPref('ratio', state.ratio); renderChips();
        });
        $('img-count').addEventListener('click', (e) => {
            const b = e.target.closest('[data-count]'); if (!b) return;
            state.count = parseInt(b.dataset.count, 10); setPref('count', state.count); renderChips();
        });
        $('img-svg-model').addEventListener('change', () => setPref('svgmodel', $('img-svg-model').value));
        $('img-prompt').addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); generateImages(); }
        });
        $('img-grid').addEventListener('click', (e) => {
            const dismiss = e.target.closest('[data-dismiss]');
            if (dismiss) {
                state.pending = state.pending.filter((p) => p.id !== dismiss.dataset.dismiss);
                renderGrid();
                return;
            }
            const card = e.target.closest('.img-card[data-id]');
            if (card) openViewer(card.dataset.id);
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && state.viewerId) closeImageViewer();
        });

        dbAll().then((all) => {
            state.gallery = (all || []).sort((a, b) => b.ts - a.ts);
            renderGrid();
        }).catch(() => {
            showToast('Saved images are unavailable in this browser. New images can still be downloaded.', 'error');
        });
    }

    function openImageStudio() {
        initOnce();
        $('image-studio').classList.remove('hidden');
        renderSvgModels();
        updateKeyNote();
        renderGrid();
    }
    function closeImageStudio() {
        closeImageViewer();
        $('image-studio').classList.add('hidden');
    }

    Object.assign(window, {
        openImageStudio, closeImageStudio, generateImages, cancelImageGeneration, clearSvgBase,
        clearImageGallery, closeImageViewer, downloadViewerImage, viewerUseAsReference,
        viewerReusePrompt, viewerCopyPrompt, viewerDelete
    });
})();
