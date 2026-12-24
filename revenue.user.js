// ==UserScript==
// @name         Roblox Charts Revenue
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      2.6
// @description  Adds estimated revenue to game thumbnails on the Roblox charts page and game pages
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/charts*
// @match        https://www.roblox.com/discover*
// @match        https://www.roblox.com/games/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      *
// @noframes
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/revenue.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/revenue.user.js
// ==/UserScript==

(function() {
    'use strict';

    const API_PROVIDER_STORAGE_KEY = 'revenueProviderUrl';
    const API_KEY_STORAGE_KEY = 'revenueApiKey';
    const LS_CACHE_PREFIX = 'cmb_rev_cache_v2:';
    const CACHE_FRESH_MS = 30 * 60 * 1000;       // 30 minutes fresh (0 network)
    const CACHE_STALE_MS = 24 * 60 * 60 * 1000;  // 24 hours stale-while-revalidate
    const CACHE_MAX_STORAGE_ENTRIES = 1000;      // localStorage cap (in-memory stays uncapped for active page)
    const MAX_CONCURRENT = 4;                    // parallel chunk requests
    const CHUNK = 100;                           // universe IDs per request; Worker default max is 100
    const ERROR_COOLDOWN_MS = 15000;             // cooldown after auth or repeated failures
    const RETRY_DELAY_MS = 400;                  // single retry backoff on transient errors

    const GAME_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?games\/\d+/i;
    const CHARTS_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?charts(?:\/|$)/i;
    const UNIVERSE_ID_RE = /[?&]universeId=(\d+)/;
    const NUMERIC_ID_RE = /^\d+$/;

    // ===========================
    // 1. Settings (Atomic Save & Single-Prompt Guard)
    // ===========================

    function storageGet(key, fallback = '') {
        if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
        try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; }
    }

    function storageSet(key, value) {
        if (typeof GM_setValue === 'function') { GM_setValue(key, value); return; }
        try { localStorage.setItem(key, value); } catch (e) { /* ignore */ }
    }

    function normalizeApiKey(value) {
        return typeof value === 'string' ? value.trim() : '';
    }

    function normalizeProviderUrl(value) {
        const raw = typeof value === 'string' ? value.trim() : '';
        if (!raw) return '';

        const withProtocol = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
        try {
            const url = new URL(withProtocol);
            if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
            if (!url.pathname || url.pathname === '/') url.pathname = '/metrics/revenue';
            url.search = '';
            url.hash = '';
            return url.toString();
        } catch (e) {
            return '';
        }
    }

    // Collect and validate BOTH URL and API key before persisting either so a
    // cancelled second prompt can never pair a new URL with the previous key.
    function promptCredentials(existingProvider = '', existingKey = '') {
        const rawProvider = prompt('Enter revenue API provider URL:', existingProvider);
        const providerUrl = normalizeProviderUrl(rawProvider);
        if (!providerUrl) return null;

        const rawKey = prompt('Enter revenue API key:', existingKey);
        const apiKey = normalizeApiKey(rawKey);
        if (!apiKey) return null;

        storageSet(API_PROVIDER_STORAGE_KEY, providerUrl);
        storageSet(API_KEY_STORAGE_KEY, apiKey);
        return { providerUrl, apiKey };
    }

    let cachedSettings = null;
    let promptDismissed = false;

    function readSavedSettings() {
        if (cachedSettings) return cachedSettings;
        const providerUrl = normalizeProviderUrl(storageGet(API_PROVIDER_STORAGE_KEY, ''));
        const apiKey = normalizeApiKey(storageGet(API_KEY_STORAGE_KEY, ''));
        if (providerUrl && apiKey) {
            cachedSettings = { providerUrl, apiKey };
            return cachedSettings;
        }
        return null;
    }

    function getProviderSettings(allowPrompt) {
        const saved = readSavedSettings();
        if (saved) return saved;
        if (!allowPrompt || promptDismissed) return null;

        const existingProvider = normalizeProviderUrl(storageGet(API_PROVIDER_STORAGE_KEY, ''));
        const existingKey = normalizeApiKey(storageGet(API_KEY_STORAGE_KEY, ''));
        const creds = promptCredentials(existingProvider, existingKey);
        if (!creds) {
            promptDismissed = true;
            return null;
        }
        cachedSettings = creds;
        return cachedSettings;
    }

    function registerSettingsMenu() {
        const registerMenu = typeof GM_registerMenuCommand === 'function'
            ? GM_registerMenuCommand
            : (typeof GM !== 'undefined' && GM && typeof GM.registerMenuCommand === 'function')
                ? GM.registerMenuCommand.bind(GM)
                : null;

        if (!registerMenu) return;

        registerMenu('Set Revenue Provider and API Key', () => {
            const currentProvider = normalizeProviderUrl(storageGet(API_PROVIDER_STORAGE_KEY, ''));
            const currentKey = normalizeApiKey(storageGet(API_KEY_STORAGE_KEY, ''));
            const creds = promptCredentials(currentProvider, currentKey);
            if (!creds) return;

            cachedSettings = creds;
            promptDismissed = false;
            fetchGen++;
            clearAllCache();
            pending.clear();
            consecutiveErrors = 0;
            lastFetchErrorAt = 0;

            const overlays = document.querySelectorAll('.revenue-overlay');
            for (let i = 0; i < overlays.length; i++) overlays[i].textContent = '--';
            updateRevenueOverlays();
        });
    }

    function buildApiRequest(universeIds, settings) {
        // normalizeProviderUrl strips search/hash; universeIds are strictly numeric.
        return {
            url: settings.providerUrl + '?universeIds=' + universeIds.join(','),
            apiKey: settings.apiKey,
        };
    }

    /*
     * Provider contract:
     *
     * Request:
     *   GET <provider-url>?universeIds=123,456
     *   with header: x-api-key: <key>
     *
     * Response:
     *   {
     *     "ok": true,
     *     "metric": "revenue",
     *     "lastUpdated": "2026-07-02T13:00:00.000Z",
     *     "sourceDate": "2026-07-02",
     *     "count": 1,
     *     "data": [
     *       { "universeId": "123", "revenue": 12345.67 }
     *     ],
     *     "missingUniverseIds": ["456"]
     *   }
     *
     * Only ok, data[].universeId, data[].revenue, and optional
     * missingUniverseIds are required by this script.
     */

    // ===========================
    // 2. Inject Custom CSS
    // ===========================

    const CSS = `
    .game-card-thumb-container {
        position: relative !important;
    }
    .revenue-overlay {
        position: absolute;
        bottom: 5px;
        left: 5px;
        background-color: rgba(0, 0, 0, 0.75);
        color: #00e08a;
        font-weight: bold;
        padding: 2px 6px;
        border-radius: 4px;
        z-index: 10;
        font-size: 14px;
        box-shadow: 0 0 2px rgba(0,0,0,0.5);
        pointer-events: none;
        white-space: nowrap;
        contain: layout style;
    }
    #game-details-carousel-container > .revenue-overlay {
        top: auto;
        right: auto;
        bottom: 5px;
        left: 5px;
    }
    .revenue-control-bar {
        margin: 10px 0;
        padding-left: 10px;
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        box-sizing: border-box;
    }
    .revenue-refresh-button {
        padding: 7px 12px;
        border: 1px solid #777;
        border-radius: 4px;
        background: #191b1f;
        color: #f2f4f5;
        font-size: 14px;
        font-weight: 600;
        line-height: 1.2;
        cursor: pointer;
    }
    .revenue-refresh-button:hover:not(:disabled) {
        background: #24272d;
        border-color: #999;
    }
    .revenue-refresh-button:disabled {
        cursor: default;
        opacity: 0.65;
    }`;

    let styleEl = null;
    function ensureCss() {
        const root = document.head || document.documentElement;
        if (!root) return;
        if (styleEl && styleEl.isConnected) {
            if (document.head && styleEl.parentNode !== document.head) {
                document.head.appendChild(styleEl);
            }
            return;
        }
        styleEl = document.createElement('style');
        styleEl.textContent = CSS;
        root.appendChild(styleEl);
    }

    // ===========================
    // 3. Networking (GM_xmlhttpRequest + parallel pool + transient retry)
    // ===========================

    const GM_REQUEST = (typeof GM_xmlhttpRequest !== 'undefined') ? GM_xmlhttpRequest
        : (typeof GM !== 'undefined' && GM && GM.xmlHttpRequest) ? GM.xmlHttpRequest
        : null;

    let warnedNoGM = false;
    function warnNoGM() {
        if (warnedNoGM) return;
        warnedNoGM = true;
        console.warn(
            '[Revenue] GM_xmlhttpRequest is unavailable, so requests to the configured revenue provider are ' +
            'blocked by Roblox\'s Content Security Policy. Install this file as a Tampermonkey/' +
            'Violentmonkey userscript (keep the ==UserScript== header with `@grant GM_xmlhttpRequest` ' +
            'and `@connect *`) - it cannot work when injected into the page context.'
        );
    }

    function gmGet(request) {
        return new Promise((resolve, reject) => {
            GM_REQUEST({
                method: 'GET',
                url: request.url,
                headers: {
                    'Accept': 'application/json',
                    'x-api-key': request.apiKey,
                },
                timeout: 20000,
                onload: (res) => {
                    if (res.status < 200 || res.status >= 300) {
                        const err = new Error('HTTP ' + res.status + ': ' + res.responseText);
                        err.isHttpError = true;
                        err.status = res.status;
                        reject(err);
                        return;
                    }
                    try { resolve(JSON.parse(res.responseText)); }
                    catch (e) { reject(e); }
                },
                onerror: reject,
                ontimeout: () => reject(new Error('timeout')),
                onabort: () => reject(new Error('abort')),
            });
        });
    }

    async function fetchGet(request) {
        const res = await fetch(request.url, {
            method: 'GET',
            headers: { 'Accept': 'application/json', 'x-api-key': request.apiKey },
            credentials: 'omit',
        });
        if (!res.ok) {
            const err = new Error('HTTP ' + res.status + ': ' + await res.text());
            err.isHttpError = true;
            err.status = res.status;
            throw err;
        }
        return res.json();
    }

    async function apiGet(request) {
        let gmError = null;
        if (GM_REQUEST) {
            try {
                return await gmGet(request);
            } catch (err) {
                if (err && err.isHttpError) throw err;
                gmError = err;
                console.warn('[Revenue] GM request failed, trying fetch fallback:', err);
            }
        } else {
            warnNoGM();
        }

        try {
            return await fetchGet(request);
        } catch (fetchError) {
            if (gmError) {
                throw new Error('Tampermonkey @connect permission needs refresh for the configured revenue provider');
            }
            throw fetchError;
        }
    }

    function isRetryableError(err) {
        if (!err) return false;
        if (err.isHttpError) {
            return err.status >= 500 || err.status === 429;
        }
        return true;
    }

    let activeRequests = 0;
    const requestQueue = [];
    function pump() {
        while (activeRequests < MAX_CONCURRENT && requestQueue.length) {
            const job = requestQueue.shift();
            activeRequests++;
            Promise.resolve().then(job.taskFn).then(job.resolve, job.reject)
                .finally(() => { activeRequests--; pump(); });
        }
    }
    function limited(taskFn) {
        return new Promise((resolve, reject) => {
            requestQueue.push({ taskFn, resolve, reject });
            pump();
        });
    }

    // ===========================
    // 4. Provider-Namespaced Shared Cache (primitive Maps + bounded localStorage)
    // ===========================

    // Separate primitive Maps avoid per-entry wrapper objects in RAM; kept uncapped
    // for the active page session so large charts (>600 tiles) never evict visible games.
    const revDisplay = new Map(); // universeId -> string (e.g. "$1.2M USD" or "")
    const revTime = new Map();    // universeId -> timestamp ms
    const pending = new Map();    // universeId -> in-flight chunk Promise
    let fetchGen = 0;
    let lastFetchErrorAt = 0;
    let consecutiveErrors = 0;

    function getCacheKey() {
        const s = readSavedSettings();
        return LS_CACHE_PREFIX + (s ? s.providerUrl : 'default');
    }

    function formatDisplay(v) {
        if (typeof v !== 'number' || !isFinite(v)) return '';
        const abs = Math.abs(v);
        let s;
        if (abs >= 999950000)  s = (v / 1e9).toFixed(1) + 'B';
        else if (abs >= 999950) s = (v / 1e6).toFixed(1) + 'M';
        else if (abs >= 999.5)  s = (v / 1e3).toFixed(1) + 'K';
        else                    s = Math.round(v).toString();
        return '$' + s + ' USD';
    }

    function setMemEntry(id, numOrNull, ts) {
        revDisplay.delete(id);
        revTime.delete(id);
        revDisplay.set(id, formatDisplay(numOrNull));
        revTime.set(id, ts);
    }

    function mergeCacheJson(raw) {
        if (!raw) return false;
        let obj;
        try { obj = JSON.parse(raw); } catch (e) { return false; }
        if (!obj || typeof obj !== 'object') return false;
        const now = Date.now();
        let changed = false;
        for (const id in obj) {
            const entry = obj[id];
            if (!Array.isArray(entry) || entry.length < 2) continue;
            const ts = entry[1];
            if (typeof ts !== 'number' || !isFinite(ts) || (now - ts) > CACHE_STALE_MS) continue;
            const prevTs = revTime.get(id);
            if (prevTs === undefined || ts > prevTs) {
                setMemEntry(id, entry[0], ts);
                changed = true;
            }
        }
        return changed;
    }

    function loadCache() {
        try {
            mergeCacheJson(localStorage.getItem(getCacheKey()));
        } catch (e) { /* storage blocked */ }
    }

    function flushBatchToStorage(updates, deletions, cacheKey) {
        const key = cacheKey || getCacheKey();
        try {
            let store = {};
            const raw = localStorage.getItem(key);
            if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === 'object') store = parsed;
                } catch (e) { /* reset corrupt cache */ }
            }

            const now = Date.now();
            if (deletions) {
                for (let i = 0; i < deletions.length; i++) {
                    delete store[deletions[i]];
                }
            }
            if (updates) {
                for (let i = 0; i < updates.length; i += 3) {
                    store[updates[i]] = [updates[i + 1], updates[i + 2]];
                }
            }

            // Prune expired and enforce localStorage max entry cap (oldest first)
            const keys = [];
            for (const id in store) {
                const entry = store[id];
                if (!Array.isArray(entry) || typeof entry[1] !== 'number' || (now - entry[1]) > CACHE_STALE_MS) {
                    delete store[id];
                } else {
                    keys.push(id);
                }
            }
            if (keys.length > CACHE_MAX_STORAGE_ENTRIES) {
                keys.sort((a, b) => store[a][1] - store[b][1]);
                const excess = keys.length - CACHE_MAX_STORAGE_ENTRIES;
                for (let i = 0; i < excess; i++) delete store[keys[i]];
            }

            localStorage.setItem(key, JSON.stringify(store));
        } catch (e) { /* quota / blocked - ignore */ }
    }

    function clearAllCache() {
        revDisplay.clear();
        revTime.clear();
        try { localStorage.removeItem(getCacheKey()); } catch (e) { /* ignore */ }
    }

    function revenueOf(entry) {
        return (entry && typeof entry.revenue === 'number' && isFinite(entry.revenue)) ? entry.revenue : null;
    }

    // Resolve one chunk with generation guard, cooldown check inside limiter, and 1 transient retry.
    async function resolveStatsRange(uniqueIds, settings, gen, cacheKey) {
        if (!uniqueIds.length) return;

        const data = await limited(async () => {
            if (gen !== fetchGen) return null;
            if (Date.now() - lastFetchErrorAt < ERROR_COOLDOWN_MS) {
                throw new Error('recent fetch failure');
            }
            const req = buildApiRequest(uniqueIds, settings);
            try {
                const res = await apiGet(req);
                consecutiveErrors = 0;
                lastFetchErrorAt = 0;
                return res;
            } catch (err) {
                if (gen === fetchGen && isRetryableError(err)) {
                    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
                    if (gen !== fetchGen) return null;
                    if (Date.now() - lastFetchErrorAt < ERROR_COOLDOWN_MS) throw err;
                    try {
                        const retryRes = await apiGet(req);
                        consecutiveErrors = 0;
                        lastFetchErrorAt = 0;
                        return retryRes;
                    } catch (retryErr) {
                        err = retryErr;
                    }
                }
                consecutiveErrors++;
                const isAuthError = !!(err && err.isHttpError && (err.status === 401 || err.status === 403));
                if (isAuthError || consecutiveErrors >= 2) {
                    lastFetchErrorAt = Date.now();
                }
                throw err;
            }
        });

        // Stale response after refresh or provider change: discard without mutating cache.
        if (gen !== fetchGen || data === null) return;

        if (!data || data.ok !== true || !Array.isArray(data.data)) {
            throw new Error('bad stats response');
        }

        const now = Date.now();
        const unresolved = new Set(uniqueIds);
        const batchWrites = []; // flat stride-3 [id, val, ts, ...]

        const rows = data.data;
        for (let i = 0; i < rows.length; i++) {
            const entry = rows[i];
            const id = entry && String(entry.universeId || '');
            if (!unresolved.has(id)) continue;
            const val = revenueOf(entry);
            setMemEntry(id, val, now);
            batchWrites.push(id, val, now);
            unresolved.delete(id);
        }

        if (Array.isArray(data.missingUniverseIds)) {
            const missing = data.missingUniverseIds;
            for (let i = 0; i < missing.length; i++) {
                const id = String(missing[i] || '');
                if (!unresolved.has(id)) continue;
                setMemEntry(id, null, now);
                batchWrites.push(id, null, now);
                unresolved.delete(id);
            }
        }

        unresolved.forEach((id) => {
            setMemEntry(id, null, now);
            batchWrites.push(id, null, now);
        });

        flushBatchToStorage(batchWrites, null, cacheKey);
    }

    function markChunkError(chunkIds) {
        const idSet = new Set(chunkIds);
        const overlays = document.querySelectorAll('.revenue-overlay');
        for (let i = 0; i < overlays.length; i++) {
            const el = overlays[i];
            const id = el.dataset.universeId;
            if (id && idSet.has(id) && !revDisplay.has(id)) {
                setBadge(el, 'error', false);
            }
        }
    }

    // Fetch all missing or stale IDs in parallel chunks. Per-chunk settlement guarantees
    // one failed chunk never breaks or falsely errors sibling in-flight chunks.
    function ensureRevenue(idList, allowPrompt) {
        if (!GM_REQUEST) warnNoGM();

        const now = Date.now();
        const need = [];
        const seen = new Set();
        const inFlight = new Set();

        for (let i = 0; i < idList.length; i++) {
            const id = idList[i];
            if (seen.has(id)) continue;
            seen.add(id);

            const inflightPromise = pending.get(id);
            if (inflightPromise) {
                inFlight.add(inflightPromise);
                continue;
            }

            const ts = revTime.get(id);
            if (ts !== undefined && (now - ts) <= CACHE_FRESH_MS) {
                continue;
            }
            need.push(id);
        }

        if (!need.length) {
            return inFlight.size ? Promise.allSettled(Array.from(inFlight)).then(() => false) : Promise.resolve(false);
        }

        if (Date.now() - lastFetchErrorAt < ERROR_COOLDOWN_MS) {
            markChunkError(need);
            return inFlight.size ? Promise.allSettled(Array.from(inFlight)).then(() => false) : Promise.resolve(false);
        }

        // Resolve credentials ONCE before queuing chunks (prevents multi-chunk prompt storm).
        const settings = getProviderSettings(allowPrompt);
        if (!settings) {
            markChunkError(need);
            return inFlight.size ? Promise.allSettled(Array.from(inFlight)).then(() => false) : Promise.resolve(false);
        }

        const gen = fetchGen;
        const cacheKey = LS_CACHE_PREFIX + settings.providerUrl;
        const promises = Array.from(inFlight);

        for (let i = 0; i < need.length; i += CHUNK) {
            const chunk = need.slice(i, i + CHUNK);
            const p = resolveStatsRange(chunk, settings, gen, cacheKey)
                .then(() => {
                    for (let j = 0; j < chunk.length; j++) {
                        if (pending.get(chunk[j]) === p) pending.delete(chunk[j]);
                    }
                    if (gen === fetchGen) schedulePaintOnly();
                })
                .catch((e) => {
                    for (let j = 0; j < chunk.length; j++) {
                        if (pending.get(chunk[j]) === p) pending.delete(chunk[j]);
                    }
                    console.error('[Revenue] fetch failed:', e);
                    if (gen === fetchGen) markChunkError(chunk);
                });

            for (let j = 0; j < chunk.length; j++) pending.set(chunk[j], p);
            promises.push(p);
        }

        return Promise.allSettled(promises).then(() => true);
    }

    // ===========================
    // 5. DOM: Fast Diff-Only Badge Rendering
    // ===========================

    function setBadge(revElem, text, hidden) {
        if (revElem.textContent !== text) revElem.textContent = text;
        const targetDisplay = hidden ? 'none' : '';
        if (revElem.style.display !== targetDisplay) revElem.style.display = targetDisplay;
    }

    function isGamePage() {
        return GAME_PATH_RE.test(window.location.pathname);
    }

    function isChartsPage() {
        return CHARTS_PATH_RE.test(window.location.pathname);
    }

    function directTilesByTestId(grid, testId) {
        const children = grid.children;
        const out = [];
        for (let i = 0; i < children.length; i++) {
            const c = children[i];
            if (c.getAttribute('data-testid') === testId) out.push(c);
        }
        return out;
    }

    function classicUniverseId(tile) {
        const a = tile.querySelector('a.game-card-link');
        return (a && NUMERIC_ID_RE.test(a.id)) ? a.id : null;
    }

    function sduiUniverseId(tile) {
        const a = tile.querySelector('a.sdui-game-tile-primary[href]');
        const m = a ? UNIVERSE_ID_RE.exec(a.href) : null;
        return m ? m[1] : null;
    }

    function insertControlsBeforeGrid(bar, grid) {
        if (!grid || !grid.parentNode) return false;
        grid.parentNode.insertBefore(bar, grid);
        return true;
    }

    function insertControlsAfterHeading(bar, grid) {
        const heading = document.querySelector('h1');
        if (!heading || !heading.parentNode) return insertControlsBeforeGrid(bar, grid);
        heading.parentNode.insertBefore(bar, heading.nextSibling);
        return true;
    }

    const LAYOUTS = [
        {
            name: 'classic',
            grid: () => document.querySelector('div[data-testid="game-grid"]'),
            tiles: (grid) => grid.querySelectorAll('div[data-testid="game-tile"]'),
            universeId: classicUniverseId,
            thumb: (tile) => tile.querySelector('.game-card-thumb-container'),
            insertControls: insertControlsAfterHeading,
        },
        {
            name: 'sdui',
            grid: () => {
                const item = document.querySelector('.charts-sdui-page [data-testid="collection-grid-item"]');
                return item ? item.parentElement : null;
            },
            tiles: (grid) => directTilesByTestId(grid, 'collection-grid-item'),
            universeId: sduiUniverseId,
            thumb: (tile) => tile.querySelector('[data-testid="sdui-tile-image-container"]'),
            insertControls: insertControlsBeforeGrid,
        },
        // Charts front page: rows of carousels instead of one grid. These come last so a
        // single-chart page always matches its own grid first.
        {
            name: 'classic-front',
            grid: () => {
                const row = document.querySelector('div[data-testid="game-carousel"]');
                const list = row && row.closest('.games-list-container');
                return list ? list.parentElement : null;
            },
            tiles: (grid) => grid.querySelectorAll('div[data-testid="game-tile"]'),
            universeId: classicUniverseId,
            thumb: (tile) => tile.querySelector('.game-card-thumb-container'),
            insertControls: insertControlsAfterHeading,
        },
        {
            name: 'sdui-front',
            grid: () => {
                const link = document.querySelector('.charts-sdui-page [data-testid="collection-carousel-item"] a.sdui-game-tile-primary');
                return link ? link.closest('.charts-sdui-page') : null;
            },
            tiles: (grid) => grid.querySelectorAll('[data-testid="collection-carousel-item"]'),
            universeId: sduiUniverseId,
            thumb: (tile) => tile.querySelector('[data-testid="sdui-tile-image-container"]'),
            insertControls: insertControlsBeforeGrid,
        },
    ];

    let activeLayout = null;
    let activeGrid = null;
    let activeControlBar = null;
    let activeCarousel = null;
    let gridObserver = null;
    let carouselObserver = null;
    let pageObserver = null;
    let attachRaf = 0;
    let updateRaf = 0;
    let paintRaf = 0;
    let prefetchedGameId = null;

    function findChart() {
        if (isGamePage() || !isChartsPage()) return null;
        if (activeGrid && activeLayout && activeGrid.isConnected) {
            return { layout: activeLayout, grid: activeGrid };
        }
        for (let i = 0; i < LAYOUTS.length; i++) {
            const layout = LAYOUTS[i];
            const grid = layout.grid();
            if (grid) return { layout, grid };
        }
        return null;
    }

    function gamePageTarget() {
        if (!isGamePage()) return null;
        const meta = document.getElementById('game-detail-meta-data');
        const universeId = meta && NUMERIC_ID_RE.test(meta.dataset.universeId || '') ? meta.dataset.universeId : null;
        const container = document.getElementById('game-details-carousel-container');
        if (!universeId || !container) return null;
        return { universeId, container };
    }

    function findRevenueOverlay(container) {
        const children = container.children;
        for (let i = children.length - 1; i >= 0; i--) {
            if (children[i].classList.contains('revenue-overlay')) return children[i];
        }
        return null;
    }

    function ensureOverlay(container, universeId) {
        let revElem = findRevenueOverlay(container);
        if (!revElem) {
            revElem = document.createElement('div');
            revElem.className = 'revenue-overlay';
            container.appendChild(revElem);
        }

        if (revElem.dataset.universeId !== universeId) {
            revElem.dataset.universeId = universeId;
            if (!revDisplay.has(universeId)) {
                setBadge(revElem, '--', false);
            }
        }
        return revElem;
    }

    function paintOne(revElem, id) {
        if (revElem.dataset.universeId !== id) return;
        const formatted = revDisplay.get(id);
        if (formatted === undefined) return;
        if (formatted) {
            setBadge(revElem, formatted, false);
        } else {
            setBadge(revElem, '', true);
        }
    }

    // Single rAF-coalesced repaint pass after chunks finish — avoids stacking
    // per-scan closure arrays holding DOM references while requests are in flight.
    function paintVisibleFromCache() {
        const chart = findChart();
        if (chart) {
            const tiles = chart.layout.tiles(chart.grid);
            for (let i = 0; i < tiles.length; i++) {
                const tile = tiles[i];
                const id = chart.layout.universeId(tile);
                if (!id || !revDisplay.has(id)) continue;
                const thumb = chart.layout.thumb(tile);
                if (!thumb) continue;
                const revElem = findRevenueOverlay(thumb);
                if (revElem) paintOne(revElem, id);
            }
        }

        const game = gamePageTarget();
        if (game && revDisplay.has(game.universeId)) {
            const revElem = findRevenueOverlay(game.container);
            if (revElem) paintOne(revElem, game.universeId);
        }
    }

    function schedulePaintOnly() {
        if (paintRaf) return;
        paintRaf = requestAnimationFrame(() => {
            paintRaf = 0;
            paintVisibleFromCache();
        });
    }

    function updateRevenueOverlays() {
        const now = Date.now();
        let needIds = null;

        function processTarget(container, id) {
            const revElem = ensureOverlay(container, id);
            if (revDisplay.has(id)) {
                paintOne(revElem, id);
                const ts = revTime.get(id);
                if (ts !== undefined && (now - ts) <= CACHE_FRESH_MS) return; // fresh hit
            } else {
                setBadge(revElem, '...', false);
            }
            if (!needIds) needIds = [];
            needIds.push(id);
        }

        const game = gamePageTarget();
        if (game) {
            processTarget(game.container, game.universeId);
        } else {
            const chart = findChart();
            if (chart) {
                const tiles = chart.layout.tiles(chart.grid);
                for (let i = 0; i < tiles.length; i++) {
                    const tile = tiles[i];
                    const id = chart.layout.universeId(tile);
                    if (!id) continue;
                    const thumb = chart.layout.thumb(tile);
                    if (!thumb) continue;
                    processTarget(thumb, id);
                }
            }
        }

        if (!needIds) return Promise.resolve(false);

        const allowPrompt = document.readyState !== 'loading';
        if (!allowPrompt && !readSavedSettings()) {
            document.addEventListener('DOMContentLoaded', () => { scheduleUpdateRevenueOverlays(); }, { once: true });
            return Promise.resolve(false);
        }

        return ensureRevenue(needIds, allowPrompt);
    }

    function scheduleUpdateRevenueOverlays() {
        if (updateRaf) return;
        updateRaf = requestAnimationFrame(() => {
            updateRaf = 0;
            updateRevenueOverlays();
        });
    }

    function visibleUniverseIds() {
        const chart = findChart();
        if (!chart) return [];
        const tiles = chart.layout.tiles(chart.grid);
        const set = new Set();
        for (let i = 0; i < tiles.length; i++) {
            const id = chart.layout.universeId(tiles[i]);
            if (id) set.add(id);
        }
        return Array.from(set);
    }

    async function refreshVisibleRevenue(button) {
        if (button.dataset.refreshing === 'true') return;

        button.dataset.refreshing = 'true';
        button.disabled = true;
        button.textContent = 'Refreshing...';

        const ids = visibleUniverseIds();
        const idSet = new Set(ids);
        fetchGen++;
        promptDismissed = false;
        consecutiveErrors = 0;
        lastFetchErrorAt = 0;
        pending.clear();

        for (let i = 0; i < ids.length; i++) {
            revDisplay.delete(ids[i]);
            revTime.delete(ids[i]);
        }
        flushBatchToStorage(null, ids, getCacheKey());

        const overlays = document.querySelectorAll('.revenue-overlay');
        for (let i = 0; i < overlays.length; i++) {
            const el = overlays[i];
            if (!el.dataset.universeId || idSet.has(el.dataset.universeId)) {
                setBadge(el, '...', false);
            }
        }

        try {
            await updateRevenueOverlays();
        } finally {
            button.disabled = false;
            button.textContent = 'Refresh revenue';
            delete button.dataset.refreshing;
        }
    }

    function ensureControlBar(chart) {
        const existing = document.querySelector('.revenue-control-bar');
        if (existing && existing.isConnected) {
            activeControlBar = existing;
            return true;
        }

        const bar = document.createElement('div');
        bar.className = 'revenue-control-bar';

        const refreshButton = document.createElement('button');
        refreshButton.type = 'button';
        refreshButton.className = 'revenue-refresh-button';
        refreshButton.textContent = 'Refresh revenue';
        refreshButton.addEventListener('click', () => refreshVisibleRevenue(refreshButton));
        bar.appendChild(refreshButton);

        const searchBar = document.querySelector('.roblox-top-earning-search-container');
        if (searchBar && searchBar.parentNode) {
            searchBar.parentNode.insertBefore(bar, searchBar.nextSibling);
            activeControlBar = bar;
            return true;
        }

        if (chart.layout.insertControls(bar, chart.grid)) {
            activeControlBar = bar;
            return true;
        }
        return false;
    }

    // ===========================
    // 6. Zero-Allocation Mutation Filtering & Lifecycle
    // ===========================

    function isIgnoredAddedNode(node) {
        if (!node || node.nodeType !== 1) return true;
        const tag = node.tagName ? node.tagName.toUpperCase() : '';
        if (tag === 'IMG' || tag === 'SVG') return true;
        const cl = node.classList;
        return !!(cl && (cl.contains('revenue-overlay') || cl.contains('rank-overlay')));
    }

    function isIgnoredRemovedNode(node) {
        if (!node || node.nodeType !== 1) return true;
        const tag = node.tagName ? node.tagName.toUpperCase() : '';
        if (tag === 'IMG' || tag === 'SVG') return true;
        const cl = node.classList;
        // Do NOT ignore removed .revenue-overlay so external badge removal triggers self-repair.
        return !!(cl && cl.contains('rank-overlay'));
    }

    function isRelevantMutation(mutation) {
        if (mutation.type === 'attributes') return true;
        if (mutation.type !== 'childList') return false;

        const target = mutation.target;
        if (target && target.nodeType === 1) {
            const cl = target.classList;
            if (cl && (cl.contains('revenue-overlay') || cl.contains('rank-overlay'))) return false;
        }

        const added = mutation.addedNodes;
        for (let i = 0; i < added.length; i++) {
            if (!isIgnoredAddedNode(added[i])) return true;
        }
        const removed = mutation.removedNodes;
        for (let i = 0; i < removed.length; i++) {
            if (!isIgnoredRemovedNode(removed[i])) return true;
        }
        return false;
    }

    function disconnectActive() {
        if (updateRaf) { cancelAnimationFrame(updateRaf); updateRaf = 0; }
        if (paintRaf) { cancelAnimationFrame(paintRaf); paintRaf = 0; }
        if (gridObserver) { gridObserver.disconnect(); gridObserver = null; }
        if (carouselObserver) { carouselObserver.disconnect(); carouselObserver = null; }
        activeGrid = null;
        activeLayout = null;
        activeControlBar = null;
        activeCarousel = null;
    }

    function disconnectAll() {
        if (attachRaf) { cancelAnimationFrame(attachRaf); attachRaf = 0; }
        if (pageObserver) { pageObserver.disconnect(); pageObserver = null; }
        disconnectActive();
    }

    function observeGameGrid(gameGrid) {
        gridObserver = new MutationObserver((mutations) => {
            for (let i = 0; i < mutations.length; i++) {
                if (isRelevantMutation(mutations[i])) {
                    scheduleUpdateRevenueOverlays();
                    break;
                }
            }
        });
        gridObserver.observe(gameGrid, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['href', 'id'],
        });
    }

    function observeGameCarousel(container) {
        carouselObserver = new MutationObserver((mutations) => {
            if (!findRevenueOverlay(container)) {
                scheduleUpdateRevenueOverlays();
                return;
            }
            for (let i = 0; i < mutations.length; i++) {
                if (isRelevantMutation(mutations[i])) {
                    scheduleUpdateRevenueOverlays();
                    break;
                }
            }
        });
        carouselObserver.observe(container, { childList: true, subtree: true });
    }

    function tryPrefetchGamePage() {
        if (!isGamePage()) return;
        const meta = document.getElementById('game-detail-meta-data');
        const universeId = meta && NUMERIC_ID_RE.test(meta.dataset.universeId || '') ? meta.dataset.universeId : null;
        if (!universeId || prefetchedGameId === universeId) return;

        prefetchedGameId = universeId;
        const ts = revTime.get(universeId);
        if (ts !== undefined && (Date.now() - ts) <= CACHE_FRESH_MS) return;

        // Prefetch only when credentials are already saved (never prompt during HTML parse).
        if (readSavedSettings()) {
            ensureRevenue([universeId], false);
        }
    }

    function isTargetConnected() {
        if (isGamePage()) {
            return !!(activeCarousel && activeCarousel.isConnected);
        }
        if (isChartsPage()) {
            return !!(activeGrid && activeGrid.isConnected && activeControlBar && activeControlBar.isConnected);
        }
        return false;
    }

    function tryAttach() {
        // Check game page FIRST so slugs like /games/123/charts-tycoon never route to charts.
        if (isGamePage()) {
            if (activeGrid) disconnectActive();
            if (activeCarousel && activeCarousel.isConnected) return true;
            disconnectActive();
            tryPrefetchGamePage();
            const game = gamePageTarget();
            if (game) {
                ensureCss();
                activeCarousel = game.container;
                updateRevenueOverlays();
                observeGameCarousel(activeCarousel);
                return true;
            }
            return false;
        }

        if (isChartsPage()) {
            if (activeCarousel) disconnectActive();
            if (activeGrid && activeGrid.isConnected) {
                if (!activeControlBar || !activeControlBar.isConnected) {
                    ensureControlBar({ layout: activeLayout, grid: activeGrid });
                }
                return true;
            }
            disconnectActive();
            const chart = findChart();
            if (chart && chart.grid) {
                ensureCss();
                activeLayout = chart.layout;
                activeGrid = chart.grid;
                ensureControlBar(chart);
                updateRevenueOverlays();
                observeGameGrid(activeGrid);
                return true;
            }
            return false;
        }

        disconnectAll();
        return false;
    }

    function scheduleAttachCheck() {
        if (attachRaf) return;
        attachRaf = requestAnimationFrame(() => {
            attachRaf = 0;
            tryAttach();
        });
    }

    function startPageObserver() {
        if (!isGamePage() && !isChartsPage()) {
            disconnectAll();
            return;
        }
        ensureCss();
        tryAttach();
        if (pageObserver) return;

        const root = document.documentElement || document.body;
        if (!root) {
            document.addEventListener('DOMContentLoaded', startPageObserver, { once: true });
            return;
        }

        // O(1) early-return while active target is connected; catches any ancestor unmount,
        // carousel replacement, or control-bar removal with zero steady-state queries.
        pageObserver = new MutationObserver(() => {
            if (isTargetConnected()) return;
            scheduleAttachCheck();
        });
        pageObserver.observe(root, { childList: true, subtree: true });
    }

    function onRouteChange() {
        prefetchedGameId = null;
        if (!isGamePage() && !isChartsPage()) {
            disconnectAll();
            return;
        }
        startPageObserver();
        // Re-check next frame after React commits any grid/carousel swap.
        scheduleAttachCheck();
    }

    // Cross-tab instant cache sync (provider-namespaced)
    window.addEventListener('storage', (e) => {
        if (!e || e.key !== getCacheKey()) return;
        if (e.newValue === null) {
            revDisplay.clear();
            revTime.clear();
            scheduleUpdateRevenueOverlays();
        } else if (mergeCacheJson(e.newValue)) {
            schedulePaintOnly();
        }
    });

    if (typeof window.navigation !== 'undefined' && window.navigation && window.navigation.addEventListener) {
        window.navigation.addEventListener('currententrychange', onRouteChange);
    } else {
        window.addEventListener('popstate', onRouteChange);
        window.addEventListener('hashchange', onRouteChange);
    }

    // Hydrate shared localStorage cache once at document-start for instant 0ms hits
    loadCache();
    registerSettingsMenu();
    startPageObserver();
})();
