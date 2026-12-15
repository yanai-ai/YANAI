// Image Studio: text-to-image and image-to-image through the OpenRouter Images API.
// Relies on helpers from app.js (KEYS, showToast, escapeHtml, safeStorageGet/Set,
// openRouterReferer, openSettingsTab). Generated images are stored in IndexedDB.
(function () {
    'use strict';

    const IMAGES_ENDPOINT = 'https://openrouter.ai/api/v1/images';
    const IMAGE_MODELS_ENDPOINT = 'https://openrouter.ai/api/v1/images/models';
    const MAX_REFS = 4;
    const MAX_JOBS = 4;

    // Presets point at the current leaders; the first slug that exists on OpenRouter is used,
    // so the picks keep working when a model is renamed or retired.
    const PRESETS = [
        {
            id: 'value', label: 'Best value (recommended)',
            note: 'Nano Banana 3: near the top of the Artificial Analysis image ranking at roughly a sixth of the price of the leader. Great text and edits.',
            slugs: ['google/gemini-nano-banana-3', 'google/gemini-3.1-flash-image', 'google/gemini-nano-banana-2.1']
        },
        {
            id: 'quality', label: 'Maximum quality',
            note: 'GPT Image 2.6: ranked first on Artificial Analysis for text-to-image. The most expensive option (about $0.20 per image).',
            slugs: ['openai/gpt-image-2.6-sunburst', 'openai/gpt-image-2.5-sunburst', 'openai/gpt-image-2']
        },
        {
            id: 'fast', label: 'Fast and cheap',
            note: 'Low cost for quick drafts and lots of tries.',
            slugs: ['recraft/recraft-v4.1-flash-v2', 'black-forest-labs/flux.2-klein-4b', 'openai/gpt-image-1-mini']
        },
        {
            id: 'vector', label: 'Vector / SVG (logos, icons)',
            note: 'Recraft V4.1 Vector returns editable SVG artwork.',
            slugs: ['recraft/recraft-v4.1-vector']
        }
    ];

    const STYLES = [
        { id: 'none', label: 'None', suffix: '' },
        { id: 'photo', label: 'Photo', suffix: 'photorealistic photograph, natural lighting, sharp focus, high detail' },
        { id: 'cinematic', label: 'Cinematic', suffix: 'cinematic still, dramatic lighting, shallow depth of field, film grain' },
        { id: 'illustration', label: 'Illustration', suffix: 'detailed digital illustration, clean lines, rich colors' },
        { id: '3d', label: '3D render', suffix: 'high quality 3D render, soft studio lighting, subtle reflections' },
        { id: 'anime', label: 'Anime', suffix: 'anime style, vibrant colors, expressive, detailed background' },
        { id: 'logo', label: 'Logo', suffix: 'minimal modern logo design, flat vector style, centered, clean background' },
        { id: 'watercolor', label: 'Watercolor', suffix: 'delicate watercolor painting, soft washes, paper texture' }
    ];

    const RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9'];

    const state = {
        ready: false,
        models: null,          // array of {id, name} once loaded, or null
        modelsLoading: false,
        style: 'none',
        ratio: '1:1',
        count: 1,
        refs: [],              // data URLs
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
            const store = tx.objectStore('images');
            const result = fn(store);
            tx.oncomplete = () => resolve(result && 'result' in result ? result.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    }
    const dbAll = () => dbTx('readonly', (s) => s.getAll());
    const dbPut = (rec) => dbTx('readwrite', (s) => s.put(rec));
    const dbDelete = (id) => dbTx('readwrite', (s) => s.delete(id));
    const dbClear = () => dbTx('readwrite', (s) => s.clear());

    // ---------- small helpers ----------
    function getKey() {
        try { return (typeof KEYS !== 'undefined' && KEYS.openrouter) ? KEYS.openrouter : ''; } catch (e) { return ''; }
    }
    function pref(key, fallback) {
        try { const v = safeStorageGet('yanai_img_' + key); return v == null ? fallback : v; } catch (e) { return fallback; }
    }
    function setPref(key, value) {
        try { safeStorageSet('yanai_img_' + key, String(value)); } catch (e) { /* ignore */ }
    }
    function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function extFor(type) {
        if (/svg/.test(type)) return 'svg';
        if (/jpe?g/.test(type)) return 'jpg';
        if (/webp/.test(type)) return 'webp';
        if (/gif/.test(type)) return 'gif';
        return 'png';
    }
    function b64ToBlob(b64, type) {
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new Blob([bytes], { type: type || 'image/png' });
    }
    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = () => reject(r.error);
            r.readAsDataURL(blob);
        });
    }
    function thumbUrl(rec) {
        let url = state.thumbUrls.get(rec.id);
        if (!url) { url = URL.createObjectURL(rec.blob); state.thumbUrls.set(rec.id, url); }
        return url;
    }
    function releaseThumb(id) {
        const url = state.thumbUrls.get(id);
        if (url) { URL.revokeObjectURL(url); state.thumbUrls.delete(id); }
    }
    function currentStyle() { return STYLES.find((s) => s.id === state.style) || STYLES[0]; }

    // ---------- model list ----------
    function resolvePreset(preset) {
        if (!state.models) return preset.slugs[0];
        const have = new Set(state.models.map((m) => m.id));
        return preset.slugs.find((s) => have.has(s)) || null;
    }
    function selectedModel() {
        const val = $('img-model').value || '';
        if (val.startsWith('preset:')) {
            const preset = PRESETS.find((p) => p.id === val.slice(7));
            return preset ? resolvePreset(preset) : null;
        }
        return val.startsWith('model:') ? val.slice(6) : null;
    }
    function renderModelSelect() {
        const sel = $('img-model');
        const saved = pref('model', 'preset:value');
        let html = '<optgroup label="Recommended">';
        PRESETS.forEach((p) => { html += `<option value="preset:${p.id}">${escapeHtml(p.label)}</option>`; });
        html += '</optgroup>';
        if (state.models && state.models.length) {
            html += '<optgroup label="All image models on OpenRouter">';
            state.models.slice().sort((a, b) => a.name.localeCompare(b.name)).forEach((m) => {
                html += `<option value="model:${escapeHtml(m.id)}">${escapeHtml(m.name)}</option>`;
            });
            html += '</optgroup>';
        }
        sel.innerHTML = html;
        sel.value = saved;
        if (sel.value !== saved) sel.value = 'preset:value';
        updateModelNote();
    }
    function updateModelNote() {
        const note = $('img-model-note');
        const val = $('img-model').value || '';
        if (val.startsWith('preset:')) {
            const preset = PRESETS.find((p) => p.id === val.slice(7));
            const slug = preset ? resolvePreset(preset) : null;
            note.textContent = preset
                ? (slug ? `${preset.note} (${slug})` : `${preset.note} This model is not currently listed on OpenRouter; pick another.`)
                : '';
        } else {
            note.textContent = val.startsWith('model:') ? val.slice(6) : '';
        }
    }
    async function loadModels() {
        if (state.modelsLoading || state.models) return;
        state.modelsLoading = true;
        try {
            const headers = {};
            const key = getKey();
            if (key) headers['Authorization'] = 'Bearer ' + key;
            const res = await fetch(IMAGE_MODELS_ENDPOINT, { headers });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const json = await res.json();
            const list = (json && json.data || [])
                .filter((m) => m && m.id)
                .map((m) => ({ id: String(m.id), name: String(m.name || m.id) }));
            if (list.length) {
                state.models = list;
                renderModelSelect();
            }
        } catch (e) {
            // Keep the built-in presets if the list cannot be loaded.
        } finally {
            state.modelsLoading = false;
        }
    }

    // ---------- UI construction ----------
    function renderChips() {
        $('img-styles').innerHTML = STYLES.map((s) =>
            `<button type="button" class="img-chip" data-style="${s.id}" aria-pressed="${s.id === state.style}">${escapeHtml(s.label)}</button>`).join('');
        $('img-ratios').innerHTML = RATIOS.map((r) =>
            `<button type="button" class="img-chip" data-ratio="${r}" aria-pressed="${r === state.ratio}">${r}</button>`).join('');
        $('img-count').innerHTML = [1, 2, 3, 4].map((n) =>
            `<button type="button" data-count="${n}" aria-pressed="${n === state.count}">${n}</button>`).join('');
    }
    function renderRefs() {
        const box = $('img-refs');
        let html = state.refs.map((src, i) =>
            `<div class="img-ref"><img src="${src}" alt="Reference ${i + 1}"><button type="button" data-ref="${i}" aria-label="Remove reference ${i + 1}">&times;</button></div>`).join('');
        if (state.refs.length < MAX_REFS) html += '<button type="button" class="img-ref-add" id="img-ref-add" aria-label="Add reference image">+</button>';
        box.innerHTML = html;
    }
    function updateKeyNote() {
        const note = $('img-key-note');
        if (getKey()) {
            note.innerHTML = 'Images are billed by OpenRouter from your credits. <a href="https://openrouter.ai/credits" target="_blank" rel="noopener">Add credits</a>';
        } else {
            note.innerHTML = 'An OpenRouter API key with credits is needed to create images. <a href="#" id="img-key-link">Add your key</a>';
            const link = $('img-key-link');
            if (link) link.onclick = (e) => { e.preventDefault(); openSettingsTab('api-keys'); };
        }
    }

    function cardHtml(rec) {
        return `<button type="button" class="img-card" data-id="${rec.id}" aria-label="Open image: ${escapeHtml(rec.prompt.slice(0, 80))}">
            <img src="${thumbUrl(rec)}" alt="${escapeHtml(rec.prompt.slice(0, 120))}" loading="lazy">
            <span class="img-card-cap">${escapeHtml(rec.prompt)}</span></button>`;
    }
    function renderGrid() {
        const grid = $('img-grid');
        let html = '';
        state.pending.forEach((p) => {
            if (p.error) {
                html += `<div class="img-card failed" data-pending="${p.id}"><span>${escapeHtml(p.error)}</span><button type="button" class="btn-secondary btn-sm" data-dismiss="${p.id}">Dismiss</button></div>`;
            } else {
                html += `<div class="img-card pending" data-pending="${p.id}"><div class="img-spinner"></div><span>Creating image…</span></div>`;
            }
        });
        html += state.gallery.map(cardHtml).join('');
        grid.innerHTML = html;
        const total = state.gallery.length;
        $('img-total').textContent = String(total);
        $('img-empty').classList.toggle('hidden', total > 0 || state.pending.length > 0);
        $('img-clear').classList.toggle('hidden', total === 0);
    }

    // ---------- generation ----------
    function errorMessage(status, body) {
        let detail = '';
        try {
            const j = JSON.parse(body);
            detail = (j.error && (j.error.message || j.error)) || j.message || '';
            if (typeof detail !== 'string') detail = JSON.stringify(detail);
        } catch (e) { detail = (body || '').slice(0, 200); }
        if (status === 401 || status === 403) return 'OpenRouter rejected your API key. Check it in Settings > API Keys.';
        if (status === 402) return 'Not enough OpenRouter credits for this image. Add credits at openrouter.ai/credits.';
        if (status === 429) return 'Rate limited by OpenRouter. Wait a moment and try again.';
        if (status === 502 || status === 503) return 'The image provider failed to finish this image. You were not charged. Try again or pick another model.';
        return detail ? `${detail}` : `Image request failed (HTTP ${status}).`;
    }

    function buildBody(model, prompt, level, refs) {
        const body = { model, prompt };
        if (level < 2 && state.ratio) body.aspect_ratio = state.ratio;
        const res = $('img-res').value;
        if (level < 1 && res) body.resolution = res;
        if (refs.length) {
            body.input_references = refs.map((url) => ({ type: 'image_url', image_url: { url } }));
        }
        return body;
    }

    async function requestImage(model, prompt, refs, signal) {
        const headers = {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + getKey(),
            'HTTP-Referer': openRouterReferer(),
            'X-Title': 'Yanai AI'
        };
        let lastError = null;
        // Level 0 sends every option; later levels drop options a model may not support.
        for (let level = 0; level < 3; level++) {
            let promptText = prompt;
            if (level === 2 && state.ratio !== '1:1') promptText += `. Aspect ratio ${state.ratio}.`;
            const res = await fetch(IMAGES_ENDPOINT, {
                method: 'POST', headers, signal,
                body: JSON.stringify(buildBody(model, promptText, level, refs))
            });
            const text = await res.text();
            if (res.ok) {
                const json = JSON.parse(text);
                const item = json && json.data && json.data[0];
                if (!item) throw new Error('The model returned no image. Try again or pick another model.');
                if (item.b64_json) {
                    const type = item.media_type || 'image/png';
                    return { blob: b64ToBlob(item.b64_json, type), type };
                }
                if (item.url) {
                    const img = await fetch(item.url, { signal });
                    const blob = await img.blob();
                    return { blob, type: blob.type || 'image/png' };
                }
                throw new Error('The model returned an unreadable image.');
            }
            lastError = errorMessage(res.status, text);
            // Only unsupported-parameter style failures are worth retrying with fewer options.
            if (res.status !== 400 && res.status !== 422) break;
        }
        throw new Error(lastError || 'Image request failed.');
    }

    async function generateImages() {
        if (state.busy) return;
        const raw = $('img-prompt').value.trim();
        if (!raw) { showToast('Describe the image you want first.', 'error'); $('img-prompt').focus(); return; }
        if (!getKey()) {
            showToast('Add your OpenRouter API key to create images.', 'error');
            openSettingsTab('api-keys');
            return;
        }
        const model = selectedModel();
        if (!model) { showToast('That preset is not available right now. Pick another model.', 'error'); return; }

        const suffix = currentStyle().suffix;
        const fullPrompt = suffix ? `${raw}. ${suffix}` : raw;
        const refs = state.refs.slice();
        const count = Math.min(Math.max(state.count, 1), MAX_JOBS);
        const controller = new AbortController();
        state.abort = controller;
        setBusy(true);

        const jobs = [];
        for (let i = 0; i < count; i++) {
            const job = { id: uid() + i };
            state.pending.unshift(job);
            jobs.push(job);
        }
        renderGrid();

        let made = 0;
        await Promise.all(jobs.map(async (job) => {
            try {
                const out = await requestImage(model, fullPrompt, refs, controller.signal);
                const rec = {
                    id: uid(), prompt: raw, fullPrompt, model, ratio: state.ratio,
                    resolution: $('img-res').value, ts: Date.now(), blob: out.blob, type: out.type
                };
                try { await dbPut(rec); } catch (e) { showToast('Could not save this image on the device, but it is shown below.', 'error'); }
                state.gallery.unshift(rec);
                state.pending = state.pending.filter((p) => p !== job);
                made++;
            } catch (e) {
                if (controller.signal.aborted) {
                    state.pending = state.pending.filter((p) => p !== job);
                } else {
                    job.error = (e && e.message) || 'Image failed.';
                }
            }
            renderGrid();
        }));

        state.abort = null;
        setBusy(false);
        if (made) showToast(made === 1 ? 'Image ready.' : `${made} images ready.`, 'success');
    }

    function cancelImageGeneration() {
        if (state.abort) state.abort.abort();
    }

    function setBusy(busy) {
        state.busy = busy;
        $('img-generate').disabled = busy;
        $('img-generate-label').textContent = busy ? 'Generating…' : 'Generate';
        $('img-cancel').classList.toggle('hidden', !busy);
    }

    // ---------- references ----------
    async function addReferenceFiles(files) {
        for (const file of files) {
            if (state.refs.length >= MAX_REFS) { showToast(`Up to ${MAX_REFS} reference images.`, 'error'); break; }
            if (!/^image\//.test(file.type)) continue;
            try { state.refs.push(await prepareReference(file)); } catch (e) { showToast('Could not read that image.', 'error'); }
        }
        renderRefs();
    }
    function prepareReference(file) {
        // Keep small images as they are; shrink big ones so requests stay a sane size.
        if (file.size < 3 * 1024 * 1024 && /^image\/(png|jpeg|webp)$/.test(file.type)) return blobToDataUrl(file);
        return new Promise((resolve, reject) => {
            const url = URL.createObjectURL(file);
            const img = new Image();
            img.onload = () => {
                const max = 2048;
                const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
                canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
                const ctx = canvas.getContext('2d');
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                URL.revokeObjectURL(url);
                resolve(canvas.toDataURL('image/jpeg', 0.92));
            };
            img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
            img.src = url;
        });
    }

    // ---------- viewer ----------
    function viewerRec() { return state.gallery.find((r) => r.id === state.viewerId) || null; }
    function openViewer(id) {
        const rec = state.gallery.find((r) => r.id === id);
        if (!rec) return;
        state.viewerId = id;
        $('img-viewer-img').src = thumbUrl(rec);
        $('img-viewer-prompt').textContent = rec.prompt;
        const when = new Date(rec.ts).toLocaleString();
        $('img-viewer-meta').textContent = `${rec.model} · ${rec.ratio}${rec.resolution ? ' · ' + rec.resolution : ''} · ${when}`;
        $('img-viewer').classList.remove('hidden');
    }
    function closeImageViewer() {
        state.viewerId = null;
        $('img-viewer').classList.add('hidden');
    }
    function downloadViewerImage() {
        const rec = viewerRec();
        if (!rec) return;
        const slug = rec.prompt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';
        const a = document.createElement('a');
        a.href = thumbUrl(rec);
        a.download = `yanai-${slug}-${rec.id.slice(-4)}.${extFor(rec.type || rec.blob.type)}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
    }
    async function viewerUseAsReference() {
        const rec = viewerRec();
        if (!rec) return;
        if (/svg/.test(rec.type || '')) { showToast('SVG images cannot be used as references.', 'error'); return; }
        if (state.refs.length >= MAX_REFS) { showToast(`Up to ${MAX_REFS} reference images.`, 'error'); return; }
        state.refs.push(await blobToDataUrl(rec.blob));
        renderRefs();
        closeImageViewer();
        $('img-prompt').value = '';
        $('img-prompt').placeholder = 'Describe the change, e.g. "make it night time, add neon signs"';
        $('img-prompt').focus();
        showToast('Added as a reference. Describe what to change.', 'success');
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
        state.style = pref('style', 'none');
        if (!STYLES.some((s) => s.id === state.style)) state.style = 'none';
        state.ratio = pref('ratio', '1:1');
        if (!RATIOS.includes(state.ratio)) state.ratio = '1:1';
        state.count = Math.min(Math.max(parseInt(pref('count', '1'), 10) || 1, 1), MAX_JOBS);
        $('img-res').value = pref('res', '1K');
        if (!$('img-res').value) $('img-res').value = '1K';
        renderChips();
        renderRefs();
        renderModelSelect();

        $('img-styles').addEventListener('click', (e) => {
            const b = e.target.closest('[data-style]'); if (!b) return;
            state.style = b.dataset.style; setPref('style', state.style); renderChips();
        });
        $('img-ratios').addEventListener('click', (e) => {
            const b = e.target.closest('[data-ratio]'); if (!b) return;
            state.ratio = b.dataset.ratio; setPref('ratio', state.ratio); renderChips();
        });
        $('img-count').addEventListener('click', (e) => {
            const b = e.target.closest('[data-count]'); if (!b) return;
            state.count = parseInt(b.dataset.count, 10); setPref('count', state.count); renderChips();
        });
        $('img-model').addEventListener('change', () => { setPref('model', $('img-model').value); updateModelNote(); });
        $('img-res').addEventListener('change', () => setPref('res', $('img-res').value));
        $('img-refs').addEventListener('click', (e) => {
            if (e.target.closest('#img-ref-add')) { $('img-ref-input').click(); return; }
            const rm = e.target.closest('[data-ref]');
            if (rm) { state.refs.splice(parseInt(rm.dataset.ref, 10), 1); renderRefs(); }
        });
        $('img-ref-input').addEventListener('change', async (e) => {
            await addReferenceFiles(Array.from(e.target.files || []));
            e.target.value = '';
        });
        $('img-prompt').addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); generateImages(); }
        });
        $('img-prompt').addEventListener('paste', async (e) => {
            const files = Array.from((e.clipboardData && e.clipboardData.files) || []).filter((f) => /^image\//.test(f.type));
            if (files.length) { e.preventDefault(); await addReferenceFiles(files); }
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
        updateKeyNote();
        renderGrid();
        loadModels();
    }
    function closeImageStudio() {
        closeImageViewer();
        $('image-studio').classList.add('hidden');
    }

    Object.assign(window, {
        openImageStudio, closeImageStudio, generateImages, cancelImageGeneration,
        clearImageGallery, closeImageViewer, downloadViewerImage, viewerUseAsReference,
        viewerReusePrompt, viewerCopyPrompt, viewerDelete
    });
})();
