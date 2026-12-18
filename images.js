// Image Studio (free and open source only).
//  - Real images (photos, paintings, 3D, anime...) from the free Pollinations service.
//  - GPT-OSS (the Groq key you already added) rewrites your idea into a rich image prompt first,
//    which is what makes the pictures come out sharper. GPT-OSS is a text model, so the pixels
//    themselves are drawn by Pollinations; without a Groq key your prompt is sent as written.
// Relies on helpers from app.js (KEYS, PROVIDERS, GROQ_ENDPOINT, showToast, escapeHtml,
// safeStorageGet/Set, sanitizeApiKey, openSettingsTab). Images are stored in IndexedDB.
(function () {
    'use strict';

    const NOTE = 'Real images from the free, open Pollinations service. No image key is needed, but it is a shared third-party service: your prompt is sent to it, results are public by link, images are small (up to 768 px), it allows roughly one image per 45 seconds, and it can be slow or busy.';

    // GPT-OSS models on Groq, best first. Used only to rewrite the prompt.
    const BOOST_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'];

    const BOOST_SYSTEM = 'You write prompts for an AI image generator. Turn the user\'s idea into ONE vivid, concrete image prompt of 40 to 80 words: ' +
        'the main subject, setting, lighting, composition, camera or art medium, colours and mood. Keep the user\'s subject, and any words they want written in the image, exactly. ' +
        'Do not add people, brands or text the user did not ask for. Reply with only the prompt: no quotes, no markdown, no explanation.';

    const STYLES = [
        { id: 'none', label: 'None', suffix: '' },
        { id: 'photo', label: 'Photo', suffix: 'photorealistic photograph, natural lighting, sharp focus, high detail' },
        { id: 'cinematic', label: 'Cinematic', suffix: 'cinematic still, dramatic lighting, shallow depth of field' },
        { id: 'illustration', label: 'Illustration', suffix: 'detailed digital illustration, rich colors' },
        { id: '3d', label: '3D render', suffix: 'high quality 3D render, soft studio lighting' },
        { id: 'anime', label: 'Anime', suffix: 'anime style, vibrant colors, detailed background' },
        { id: 'watercolor', label: 'Watercolor', suffix: 'delicate watercolor painting, soft washes, paper texture' }
    ];

    const RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16'];

    const state = {
        ready: false,
        style: 'none',
        ratio: '1:1',
        boost: true,           // let GPT-OSS rewrite the prompt first
        gallery: [],           // saved records, newest first
        pending: [],           // in-flight placeholder cards
        thumbUrls: new Map(),  // id -> object URL
        viewerId: null,
        abort: null,
        busy: false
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
    function hasGroqKey() {
        try { return !!KEYS.groq; } catch (e) { return false; }
    }
    function currentStyle() {
        return STYLES.find((s) => s.id === state.style) || STYLES[0];
    }
    function pixelSize(ratio, longSide) {
        const [w, h] = ratio.split(':').map(Number);
        const k = longSide / Math.max(w, h);
        return [Math.max(256, Math.round(w * k / 16) * 16), Math.max(256, Math.round(h * k / 16) * 16)];
    }
    function boostModels() {
        try {
            const list = (PROVIDERS.groq && PROVIDERS.groq.models) || [];
            return BOOST_MODELS.map((id) => list.find((m) => m.id === id)).filter(Boolean);
        } catch (e) { return []; }
    }

    // ---------- UI ----------
    function renderChips() {
        if (!STYLES.some((s) => s.id === state.style)) state.style = 'none';
        $('img-styles').innerHTML = STYLES.map((s) =>
            `<button type="button" class="img-chip" data-style="${s.id}" aria-pressed="${s.id === state.style}">${escapeHtml(s.label)}</button>`).join('');
        $('img-ratios').innerHTML = RATIOS.map((r) =>
            `<button type="button" class="img-chip" data-ratio="${r}" aria-pressed="${r === state.ratio}">${r}</button>`).join('');
        const on = state.boost && hasGroqKey();
        $('img-boost').innerHTML =
            `<button type="button" data-boost="1" aria-pressed="${on}"><strong>GPT-OSS boost</strong></button>` +
            `<button type="button" data-boost="0" aria-pressed="${!on}"><strong>Off</strong></button>`;
    }
    function updateKeyNote() {
        const note = $('img-key-note');
        const boostNote = $('img-boost-note');
        note.innerHTML = '';
        if (hasGroqKey()) {
            boostNote.textContent = state.boost
                ? 'GPT-OSS rewrites your idea into a detailed image prompt first (uses one Groq request per image). If Groq is busy, your prompt is sent as written.'
                : 'Your prompt is sent to the image service exactly as written.';
        } else {
            boostNote.textContent = 'Images work without a key. Add a free Groq key and GPT-OSS will sharpen your prompts first.';
            note.innerHTML = 'Optional: <a href="#" id="img-key-link">add your Groq key</a> for better results.';
            const l = $('img-key-link');
            if (l) l.onclick = (e) => { e.preventDefault(); openSettingsTab('api-keys'); };
        }
    }
    function render() {
        $('img-mode-note').textContent = NOTE;
        $('img-prompt').placeholder = 'A golden retriever puppy in a sunny meadow, shallow depth of field';
        renderChips();
        updateKeyNote();
    }

    // ---------- GPT-OSS prompt boost (text only; the picture is drawn by Pollinations) ----------
    function cleanPrompt(text) {
        let t = String(text || '').replace(/```[a-z]*/gi, '').replace(/\s+/g, ' ').trim();
        t = t.replace(/^(prompt|image prompt)\s*:\s*/i, '').replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').trim();
        if (t.length > 700) t = t.slice(0, 700).replace(/\s+\S*$/, '');
        return t;
    }
    async function boostPrompt(raw, signal) {
        if (!state.boost || !hasGroqKey()) return null;
        for (const model of boostModels()) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            try {
                const body = {
                    model: model.id,
                    messages: [{ role: 'system', content: BOOST_SYSTEM }, { role: 'user', content: raw }],
                    stream: false,
                    temperature: 0.8,
                    max_completion_tokens: 900,
                    reasoning_effort: 'low'
                };
                const res = await fetch(GROQ_ENDPOINT, {
                    method: 'POST', signal,
                    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + sanitizeApiKey(KEYS.groq) },
                    body: JSON.stringify(body)
                });
                if (!res.ok) continue;
                const json = await res.json();
                const text = cleanPrompt(json && json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content);
                if (text.length >= 12) return { text, model: model.name };
            } catch (e) {
                if (signal.aborted) throw e;
                // try the next GPT-OSS model, then fall back to the original prompt
            }
        }
        return null;
    }

    // ---------- real images from free Pollinations ----------
    function loadRemoteImage(url, signal) {
        return new Promise((resolve, reject) => {
            const img = new Image();
            const timer = setTimeout(() => { img.src = ''; reject(new Error('The free image service took too long. Try again in a minute.')); }, 120000);
            const onAbort = () => { clearTimeout(timer); img.src = ''; reject(new DOMException('Aborted', 'AbortError')); };
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            img.onload = () => { clearTimeout(timer); resolve(); };
            img.onerror = () => { clearTimeout(timer); reject(new Error('The free image service is busy or limiting you (about one image per 45 seconds). Wait a minute and try again.')); };
            img.src = url;
        });
    }
    async function requestImage(prompt, signal) {
        const [w, h] = pixelSize(state.ratio, 768);
        const seed = Math.floor(Math.random() * 1e9);
        const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) +
            `?width=${w}&height=${h}&seed=${seed}&nologo=true`;
        try {
            const res = await fetch(url, { signal });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const blob = await res.blob();
            if (!/^image\//.test(blob.type)) throw new Error('not an image');
            return { blob, type: blob.type };
        } catch (e) {
            if (signal && signal.aborted) throw e;
            // Some browsers block reading the response; show the image straight from the service instead.
            await loadRemoteImage(url, signal);
            return { remoteUrl: url, type: 'image/jpeg' };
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
                html += `<div class="img-card pending" data-pending="${p.id}"><div class="img-spinner"></div><span>${escapeHtml(p.stage || 'Working…')}</span></div>`;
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

        const controller = new AbortController();
        state.abort = controller;
        setBusy(true);

        const job = { id: uid(), stage: (state.boost && hasGroqKey()) ? 'GPT-OSS is improving your prompt…' : 'Waiting for the free image service…' };
        state.pending.unshift(job);
        renderGrid();

        let made = false;
        try {
            const boosted = await boostPrompt(raw, controller.signal);
            const base = boosted ? boosted.text : raw;
            const suffix = currentStyle().suffix;
            const finalPrompt = suffix ? `${base}. Style: ${suffix}` : base;
            job.stage = 'Waiting for the free image service…';
            renderGrid();

            const out = await requestImage(finalPrompt, controller.signal);
            const rec = {
                id: uid(), prompt: raw, enhanced: boosted ? boosted.text : null, mode: 'image',
                model: boosted ? `Pollinations + ${boosted.model}` : 'Pollinations',
                ratio: state.ratio, ts: Date.now(),
                type: out.type, blob: out.blob || null, remoteUrl: out.remoteUrl || null
            };
            try { await dbPut(rec); } catch (e) { showToast('Could not save this image on the device, but it is shown below.', 'error'); }
            state.gallery.unshift(rec);
            state.pending = state.pending.filter((p) => p !== job);
            made = true;
            if (state.boost && hasGroqKey() && !boosted) showToast('GPT-OSS was unavailable, so your prompt was used as written.', 'info');
        } catch (e) {
            if (controller.signal.aborted) state.pending = state.pending.filter((p) => p !== job);
            else job.error = (e && e.message) || 'Image failed.';
        }
        renderGrid();

        state.abort = null;
        setBusy(false);
        if (made) showToast('Image ready.', 'success');
    }

    // ---------- viewer ----------
    function viewerRec() { return state.gallery.find((r) => r.id === state.viewerId) || null; }
    function openViewer(id) {
        const rec = state.gallery.find((r) => r.id === id);
        if (!rec) return;
        state.viewerId = id;
        $('img-viewer-img').src = srcFor(rec);
        $('img-viewer-prompt').textContent = rec.prompt;
        const kind = rec.mode === 'svg' ? 'Vector art (older)' : 'Image';
        $('img-viewer-meta').textContent = `${kind} · ${rec.model || ''} · ${rec.ratio} · ${new Date(rec.ts).toLocaleString()}`;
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
        const text = rec.enhanced || rec.prompt;
        try { await navigator.clipboard.writeText(text); showToast(rec.enhanced ? 'Improved prompt copied.' : 'Prompt copied.', 'success'); }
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
        state.style = pref('style_photo', 'none');
        state.ratio = pref('ratio', '1:1');
        if (!RATIOS.includes(state.ratio)) state.ratio = '1:1';
        state.boost = pref('boost', '1') !== '0';
        render();

        $('img-styles').addEventListener('click', (e) => {
            const b = e.target.closest('[data-style]'); if (!b) return;
            state.style = b.dataset.style; setPref('style_photo', state.style); renderChips();
        });
        $('img-ratios').addEventListener('click', (e) => {
            const b = e.target.closest('[data-ratio]'); if (!b) return;
            state.ratio = b.dataset.ratio; setPref('ratio', state.ratio); renderChips();
        });
        $('img-boost').addEventListener('click', (e) => {
            const b = e.target.closest('[data-boost]'); if (!b) return;
            state.boost = b.dataset.boost === '1'; setPref('boost', state.boost ? '1' : '0');
            renderChips(); updateKeyNote();
        });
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
        renderChips();
        updateKeyNote();
        renderGrid();
    }
    function closeImageStudio() {
        closeImageViewer();
        $('image-studio').classList.add('hidden');
    }

    Object.assign(window, {
        openImageStudio, closeImageStudio, generateImages, cancelImageGeneration,
        clearImageGallery, closeImageViewer, downloadViewerImage,
        viewerReusePrompt, viewerCopyPrompt, viewerDelete
    });
})();
