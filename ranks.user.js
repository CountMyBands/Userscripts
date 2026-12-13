// ==UserScript==
// @name         Roblox Chart Ranks
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      1.6
// @description  Adds rank overlays on Roblox Top Earning page
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/*
// @grant        none
// @noframes
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/ranks.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/ranks.user.js
// ==/UserScript==

(function() {
    'use strict';

    const CHARTS_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?charts(?:\/|$)/i;
    const UNIVERSE_ID_RE = /[?&]universeId=(\d+)/;
    const NUMERIC_ID_RE = /^\d+$/;

    // ===========================
    // 1. Inject Custom CSS
    // ===========================

    const CSS = `
    .game-card-thumb-container {
        position: relative !important;
    }
    .rank-overlay {
        position: absolute;
        top: 5px;
        right: 5px;
        background-color: rgba(0, 0, 0, 0.75);
        color: white;
        font-weight: bold;
        padding: 2px 6px;
        border-radius: 4px;
        z-index: 10;
        font-size: 14px;
        box-shadow: 0 0 2px rgba(0,0,0,0.5);
        pointer-events: none;
        contain: layout style;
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
    // 2. Chart Layouts
    // ===========================

    function directTilesByTestId(grid, testId) {
        const children = grid.children;
        const out = [];
        for (let i = 0; i < children.length; i++) {
            const c = children[i];
            if (c.getAttribute('data-testid') === testId) out.push(c);
        }
        return out;
    }

    const LAYOUTS = [
        {
            name: 'classic',
            grid: () => document.querySelector('div[data-testid="game-grid"]'),
            tiles: (grid) => grid.querySelectorAll('div[data-testid="game-tile"]'),
            hasUniverseId: (tile) => {
                const a = tile.querySelector('a.game-card-link');
                return !!(a && NUMERIC_ID_RE.test(a.id));
            },
            thumb: (tile) => tile.querySelector('.game-card-thumb-container'),
        },
        {
            name: 'sdui',
            grid: () => {
                const item = document.querySelector('.charts-sdui-page [data-testid="collection-grid-item"]');
                return item ? item.parentElement : null;
            },
            tiles: (grid) => directTilesByTestId(grid, 'collection-grid-item'),
            hasUniverseId: (tile) => {
                const a = tile.querySelector('a.sdui-game-tile-primary[href]');
                return !!(a && UNIVERSE_ID_RE.test(a.href));
            },
            thumb: (tile) => tile.querySelector('[data-testid="sdui-tile-image-container"]'),
        },
    ];

    function isChartsPage() {
        return CHARTS_PATH_RE.test(window.location.pathname);
    }

    function findChart() {
        for (let i = 0; i < LAYOUTS.length; i++) {
            const layout = LAYOUTS[i];
            const grid = layout.grid();
            if (grid) return { layout, grid };
        }
        return null;
    }

    // ===========================
    // 3. Add/Update Rank Overlays
    // ===========================

    let activeLayout = null;
    let activeGrid = null;
    let lastIndexedRank = 0;
    let lastIndexedTile = null;
    let gridObserver = null;
    let gridSubtreeMode = false;
    let pageObserver = null;
    let attachRaf = 0;
    let updateRaf = 0;
    let pendingAppendOnly = true;

    function findRankOverlay(thumb) {
        const children = thumb.children;
        for (let i = children.length - 1; i >= 0; i--) {
            if (children[i].classList.contains('rank-overlay')) return children[i];
        }
        return null;
    }

    function setGridObserverMode(subtree) {
        if (!gridObserver || !activeGrid || gridSubtreeMode === subtree) return;
        gridObserver.disconnect();
        gridSubtreeMode = subtree;
        gridObserver.observe(activeGrid, { childList: true, subtree });
    }

    function updateRankOverlays(appendOnly) {
        if (!activeGrid || !activeLayout || !activeGrid.isConnected) return;

        const tiles = activeLayout.tiles(activeGrid);
        const len = tiles.length;

        // Fast incremental path: when new cards are appended via infinite scroll,
        // skip all already-ranked cards with O(1) verification and zero retained maps.
        let start = 0;
        if (appendOnly && lastIndexedRank > 0 && lastIndexedRank <= len &&
            tiles[lastIndexedRank - 1] === lastIndexedTile) {
            start = lastIndexedRank;
        }

        let allReady = true;
        for (let i = start; i < len; i++) {
            const card = tiles[i];
            const thumb = activeLayout.thumb(card);
            if (!thumb) { allReady = false; continue; }

            let rankElem = findRankOverlay(thumb);
            const rankText = '#' + (i + 1);

            if (rankElem) {
                if (rankElem.textContent !== rankText) {
                    rankElem.textContent = rankText;
                }
            } else if (activeLayout.hasUniverseId(card)) {
                rankElem = document.createElement('div');
                rankElem.className = 'rank-overlay';
                rankElem.textContent = rankText;
                thumb.appendChild(rankElem);
            } else {
                allReady = false;
            }
        }

        if (allReady && len > 0) {
            lastIndexedRank = len;
            lastIndexedTile = tiles[len - 1];
            // Switch back to cheap shallow observation once all skeletons hydrate.
            setGridObserverMode(false);
        } else {
            lastIndexedRank = 0;
            lastIndexedTile = null;
            // Temporarily watch subtree so in-place skeleton hydration gets ranked.
            if (len > 0) setGridObserverMode(true);
        }
    }

    function scheduleUpdate(appendOnly) {
        if (!appendOnly) pendingAppendOnly = false;
        if (updateRaf) return;
        updateRaf = requestAnimationFrame(() => {
            updateRaf = 0;
            const useAppendOnly = pendingAppendOnly;
            pendingAppendOnly = true;
            updateRankOverlays(useAppendOnly);
        });
    }

    // ===========================
    // 4. Lifecycle & SPA Routing
    // ===========================

    function disconnectGrid() {
        if (updateRaf) {
            cancelAnimationFrame(updateRaf);
            updateRaf = 0;
        }
        pendingAppendOnly = true;
        if (gridObserver) {
            gridObserver.disconnect();
            gridObserver = null;
        }
        gridSubtreeMode = false;
        activeGrid = null;
        activeLayout = null;
        lastIndexedRank = 0;
        lastIndexedTile = null;
    }

    function disconnectAll() {
        if (attachRaf) {
            cancelAnimationFrame(attachRaf);
            attachRaf = 0;
        }
        if (pageObserver) {
            pageObserver.disconnect();
            pageObserver = null;
        }
        disconnectGrid();
    }

    function isOnlySelfRankInsertion(mutation) {
        if (mutation.removedNodes.length > 0) return false;
        const added = mutation.addedNodes;
        if (!added.length) return true;
        for (let i = 0; i < added.length; i++) {
            const n = added[i];
            if (n.nodeType !== 1 || !n.classList.contains('rank-overlay')) return false;
        }
        return true;
    }

    function tryAttach() {
        if (!isChartsPage()) {
            disconnectAll();
            return false;
        }
        if (activeGrid && activeGrid.isConnected) {
            return true;
        }
        disconnectGrid();

        const chart = findChart();
        if (!chart) return false;

        ensureCss();
        activeLayout = chart.layout;
        activeGrid = chart.grid;

        gridObserver = new MutationObserver((mutations) => {
            let appendOnly = !gridSubtreeMode;
            let changed = false;
            for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m.type !== 'childList') continue;
                if (gridSubtreeMode && isOnlySelfRankInsertion(m)) continue;
                changed = true;
                if (m.target !== activeGrid || m.removedNodes.length > 0 || m.nextSibling) {
                    appendOnly = false;
                }
            }
            if (changed) scheduleUpdate(appendOnly);
        });
        gridSubtreeMode = false;
        gridObserver.observe(activeGrid, { childList: true, subtree: false });

        updateRankOverlays(false);
        return true;
    }

    function scheduleAttachCheck() {
        if (attachRaf) return;
        attachRaf = requestAnimationFrame(() => {
            attachRaf = 0;
            tryAttach();
        });
    }

    function startPageObserver() {
        if (!isChartsPage()) {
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

        // Only active on /charts; O(1) early-return while grid is connected,
        // catches any ancestor unmount or grid swap with zero steady-state queries.
        pageObserver = new MutationObserver(() => {
            if (activeGrid && activeGrid.isConnected) return;
            scheduleAttachCheck();
        });
        pageObserver.observe(root, { childList: true, subtree: true });
    }

    function onRouteChange() {
        if (!isChartsPage()) {
            disconnectAll();
            return;
        }
        startPageObserver();
        // Re-check next frame after React commits any chart swap.
        scheduleAttachCheck();
    }

    if (typeof window.navigation !== 'undefined' && window.navigation && window.navigation.addEventListener) {
        window.navigation.addEventListener('currententrychange', onRouteChange);
    } else {
        const origPush = history.pushState;
        const origReplace = history.replaceState;
        history.pushState = function() {
            const ret = origPush.apply(this, arguments);
            onRouteChange();
            return ret;
        };
        history.replaceState = function() {
            const ret = origReplace.apply(this, arguments);
            onRouteChange();
            return ret;
        };
        window.addEventListener('popstate', onRouteChange);
        window.addEventListener('hashchange', onRouteChange);
    }

    if (isChartsPage()) {
        startPageObserver();
    }
})();
