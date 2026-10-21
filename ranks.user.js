// ==UserScript==
// @name         Roblox Chart Ranks
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      1.5
// @description  Adds rank overlays on Roblox Top Earning page
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/*
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/ranks.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/ranks.user.js
// ==/UserScript==

(function() {
    'use strict';

    console.log("Ranks started.");

    // ===========================
    // 1. Inject Custom CSS
    // ===========================

    const style = document.createElement('style');
    style.innerHTML = `
    /* Ensure thumbnail container is positioned relative */
    .game-card-thumb-container {
        position: relative !important;
    }

    /* Rank Overlay Style */
    .rank-overlay {
        position: absolute;
        top: 5px;
        right: 5px;
        background-color: rgba(0, 0, 0, 0.75); /* Gold color with slight transparency */
        color: white;
        font-weight: bold;
        padding: 2px 6px;
        border-radius: 4px;
        z-index: 10;
        font-size: 14px;
        box-shadow: 0 0 2px rgba(0,0,0,0.5);
        pointer-events: none; /* Allow clicks to pass through */
    }
    `;
    document.head.appendChild(style);
    console.log("Custom CSS injected.");

    // ===========================
    // 2. Chart Layouts
    // ===========================

    // Roblox is A/B testing a server-driven UI (SDUI) charts page, so support
    // it alongside the classic layout. Each layout knows how to find its grid,
    // the tiles in it, and each tile's universe ID and thumbnail container.
    const LAYOUTS = [
        {
            name: 'classic',
            grid: () => document.querySelector('div[data-testid="game-grid"]'),
            tiles: (grid) => grid.querySelectorAll('div[data-testid="game-tile"]'),
            universeId: (tile) => {
                const gameLink = tile.querySelector('a.game-card-link');
                return gameLink ? gameLink.id : null; // <a> id is the universeId
            },
            thumb: (tile) => tile.querySelector('.game-card-thumb-container'),
        },
        {
            name: 'sdui',
            grid: () => {
                const item = document.querySelector('.charts-sdui-page [data-testid="collection-grid-item"]');
                return item ? item.parentElement : null;
            },
            tiles: (grid) => grid.querySelectorAll(':scope > [data-testid="collection-grid-item"]'),
            universeId: (tile) => {
                const gameLink = tile.querySelector('a.sdui-game-tile-primary[href]');
                if (!gameLink) return null;
                try { return new URL(gameLink.href).searchParams.get('universeId'); }
                catch (e) { return null; }
            },
            thumb: (tile) => tile.querySelector('[data-testid="sdui-tile-image-container"]'),
        },
    ];

    function findChart() {
        for (const layout of LAYOUTS) {
            const grid = layout.grid();
            if (grid) return { layout, grid };
        }
        return null;
    }

    // ===========================
    // 3. Function to Add/Update Ranks
    // ===========================

    function updateRankOverlays() {
        console.log("Updating rank overlays.");
        const chart = findChart();
        if (!chart) {
            console.log("Game grid not found.");
            return;
        }

        const { layout, grid } = chart;
        const gameCards = layout.tiles(grid);

        console.log(`Found ${gameCards.length} game cards (${layout.name} layout).`);

        // Update the rank overlays and values if data changed

        gameCards.forEach((card, index) => {
            const gameId = layout.universeId(card);
            const thumbContainer = layout.thumb(card);

            console.log(gameId);

            if (thumbContainer && gameId) {
                // Check if a rank overlay already exists
                let rankElem = thumbContainer.querySelector('.rank-overlay');

                if (!rankElem) {
                    // Create a new rank overlay if it doesn't exist
                    rankElem = document.createElement('div');
                    rankElem.className = 'rank-overlay';
                    thumbContainer.appendChild(rankElem);
                    console.log(`Added rank overlay to card ${index + 1}.`);
                }

                // Update the rank number
                rankElem.textContent = "#" + (index + 1).toString();

            } else {
                console.log(`Thumbnail container or game ID not found for card ${index + 1}.`);
            }
        });

        console.log("Rank overlays updated.");
    }

    // ===========================
    // 4. Main Logic
    // ===========================

    function observeGameGrid(gameGrid) {
        console.log("Setting up MutationObserver on game grid.");
        const observer = new MutationObserver((mutations) => {
            let shouldUpdate = false;
            for (const mutation of mutations) {
                if (mutation.type === 'childList') {
                    shouldUpdate = true;
                    break;
                }
            }
            if (shouldUpdate) {
                console.log("Detected changes in game grid. Updating ranks.");
                updateRankOverlays();
            }
        });
        observer.observe(gameGrid, { childList: true, subtree: false });
    }

    function initialize() {
        console.log("Initializing Ranks script...");
        const observer = new MutationObserver(() => {
            if (window.location.href.includes('/charts')) {
                const chart = findChart();
                const gameGrid = chart && chart.grid;
                if (gameGrid && !gameGrid.hasAttribute('data-ranks-observed')) {
                    gameGrid.setAttribute('data-ranks-observed', 'true');
                    console.log("Game grid found and observed.");
                    updateRankOverlays();
                    observeGameGrid(gameGrid);
                }
            }
        });

        observer.observe(document.body, { childList: true, subtree: true });

        // Trigger once immediately
        if (window.location.href.includes('/charts')) {
             const chart = findChart();
             const gameGrid = chart && chart.grid;
             if (gameGrid && !gameGrid.hasAttribute('data-ranks-observed')) {
                 gameGrid.setAttribute('data-ranks-observed', 'true');
                 console.log("Game grid found immediately.");
                 updateRankOverlays();
                 observeGameGrid(gameGrid);
             }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize);
    } else {
        initialize();
    }

})();
