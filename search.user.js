// ==UserScript==
// @name         Roblox Charts Search
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      1.3
// @description  Adds a search bar to filter games on the Roblox Top Earning charts page
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/*
// @grant        none
// @noframes
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/search.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/search.user.js
// ==/UserScript==

(function() {
    'use strict';

    const CHARTS_PATH_RE = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?charts(?:\/|$)/i;

    // ===========================
    // 1. Inject Custom CSS for Search Bar
    // ===========================

    const CSS = `
    .roblox-top-earning-search-container {
        margin: 10px 0;
        padding-left: 10px;
        text-align: left;
        width: 100%;
        box-sizing: border-box;
    }
    .roblox-top-earning-search-input {
        width: 300px;
        max-width: 80%;
        padding: 8px 12px;
        font-size: 16px;
        border: 2px solid #ccc;
        border-radius: 4px;
        outline: none;
        transition: border-color 0.3s;
    }
    .roblox-top-earning-search-input:focus {
        border-color: white;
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
            title: (tile) => {
                const el = tile.querySelector('.game-card-name.game-name-title');
                return el ? el.textContent : null;
            },
            insertSearchBar: (searchContainer) => {
                const heading = document.querySelector('h1');
                if (!heading || !heading.parentNode) return false;
                heading.parentNode.insertBefore(searchContainer, heading.nextSibling);
                return true;
            },
        },
        {
            name: 'sdui',
            grid: () => {
                const item = document.querySelector('.charts-sdui-page [data-testid="collection-grid-item"]');
                return item ? item.parentElement : null;
            },
            tiles: (grid) => directTilesByTestId(grid, 'collection-grid-item'),
            title: (tile) => {
                const link = tile.querySelector('a.sdui-game-tile-primary');
                return link ? (link.getAttribute('aria-label') || link.textContent) : null;
            },
            insertSearchBar: (searchContainer, grid) => {
                if (!grid.parentNode) return false;
                const revenueBar = grid.parentNode.querySelector(':scope > .revenue-control-bar');
                grid.parentNode.insertBefore(searchContainer, revenueBar || grid);
                return true;
            },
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
    // 3. Instant Zero-Debounce Filtering
    // ===========================

    let activeLayout = null;
    let activeGrid = null;
    let activeContainer = null;
    let activeInput = null;
    let currentQuery = '';

    let gridObserver = null;
    let gridSubtreeMode = false;
    let pageObserver = null;
    let attachRaf = 0;
    let filterRaf = 0;

    function setGridObserverMode(subtree) {
        if (!gridObserver || !activeGrid || gridSubtreeMode === subtree) return;
        gridObserver.disconnect();
        gridSubtreeMode = subtree;
        gridObserver.observe(activeGrid, { childList: true, subtree });
    }

    function applyFilterToCard(card, layout, query) {
        if (!query) {
            if (card.style.display === 'none') card.style.display = '';
            return true;
        }
        const raw = layout.title(card);
        if (!raw) return false; // skeleton/unhydrated tile
        const shouldHide = raw.toLowerCase().indexOf(query) === -1;
        const isHidden = card.style.display === 'none';
        if (shouldHide !== isHidden) {
            card.style.display = shouldHide ? 'none' : '';
        }
        return true;
    }

    function filterAllCards(query) {
        if (!activeGrid || !activeLayout || !activeGrid.isConnected) return;
        const tiles = activeLayout.tiles(activeGrid);
        let anyMissingTitle = false;
        for (let i = 0; i < tiles.length; i++) {
            if (!applyFilterToCard(tiles[i], activeLayout, query)) {
                anyMissingTitle = true;
            }
        }
        // Only watch subtree while actively filtering AND waiting for skeleton titles to hydrate.
        setGridObserverMode(!!query && anyMissingTitle);
    }

    function scheduleFilter() {
        if (filterRaf) return;
        filterRaf = requestAnimationFrame(() => {
            filterRaf = 0;
            if (currentQuery) filterAllCards(currentQuery);
        });
    }

    function onInput() {
        const nextQuery = activeInput ? activeInput.value.trim().toLowerCase() : '';
        if (nextQuery === currentQuery) return;
        currentQuery = nextQuery;
        filterAllCards(currentQuery);
    }

    function onKeyDown(e) {
        if (e.key === 'Escape' && activeInput && activeInput.value) {
            activeInput.value = '';
            onInput();
        }
    }

    function bindInput(input) {
        activeInput = input;
        if (input && !input.hasAttribute('data-search-bound')) {
            input.setAttribute('data-search-bound', 'true');
            input.addEventListener('input', onInput);
            input.addEventListener('keydown', onKeyDown);
        }
    }

    function ensureSearchBar(chart) {
        const existing = document.querySelector('.roblox-top-earning-search-container');
        if (existing && existing.isConnected) {
            activeContainer = existing;
            bindInput(existing.querySelector('.roblox-top-earning-search-input'));
            return true;
        }

        const searchContainer = document.createElement('div');
        searchContainer.className = 'roblox-top-earning-search-container';

        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search games...';
        searchInput.className = 'roblox-top-earning-search-input';
        searchContainer.appendChild(searchInput);

        if (!chart.layout.insertSearchBar(searchContainer, chart.grid)) {
            return false;
        }

        activeContainer = searchContainer;
        bindInput(searchInput);
        return true;
    }

    // ===========================
    // 4. Lifecycle & SPA Routing
    // ===========================

    function disconnectGrid() {
        if (filterRaf) {
            cancelAnimationFrame(filterRaf);
            filterRaf = 0;
        }
        if (gridObserver) {
            gridObserver.disconnect();
            gridObserver = null;
        }
        gridSubtreeMode = false;
        activeGrid = null;
        activeLayout = null;
        activeContainer = null;
        activeInput = null;
        currentQuery = '';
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

    function tryAttach() {
        if (!isChartsPage()) {
            disconnectAll();
            return false;
        }
        if (activeGrid && activeGrid.isConnected && activeContainer && activeContainer.isConnected) {
            return true;
        }

        const chart = findChart();
        if (!chart) {
            if (activeGrid && !activeGrid.isConnected) disconnectGrid();
            return false;
        }

        ensureCss();

        // If the grid is still connected and only the search bar was removed, re-insert the bar.
        if (activeGrid === chart.grid && activeGrid.isConnected) {
            if (!ensureSearchBar(chart)) return false;
            const nextQuery = activeInput ? activeInput.value.trim().toLowerCase() : '';
            currentQuery = nextQuery;
            if (currentQuery) filterAllCards(currentQuery);
            return true;
        }

        disconnectGrid();
        if (!ensureSearchBar(chart)) return false;

        activeLayout = chart.layout;
        activeGrid = chart.grid;

        gridObserver = new MutationObserver(() => {
            // Fast path: when search box is empty, infinite scroll does zero work.
            if (!currentQuery) return;
            scheduleFilter();
        });
        gridSubtreeMode = false;
        gridObserver.observe(activeGrid, { childList: true, subtree: false });

        // Re-apply any query still present in a reused search input.
        const initialQuery = activeInput ? activeInput.value.trim().toLowerCase() : '';
        if (initialQuery) {
            currentQuery = initialQuery;
            filterAllCards(currentQuery);
        }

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

        // Only active on /charts; O(1) early-return while grid & search bar are connected.
        pageObserver = new MutationObserver(() => {
            if (activeGrid && activeGrid.isConnected && activeContainer && activeContainer.isConnected) return;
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
