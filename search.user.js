// ==UserScript==
// @name         Roblox Charts Search
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      1.2
// @description  Adds a search bar to filter games on the Roblox Top Earning charts page
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/*
// @grant        none
// @run-at       document-idle
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/search.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/search.user.js
// ==/UserScript==

(function() {
    'use strict';

    console.log("Search started.");

    // ===========================
    // 1. Inject Custom CSS for Search Bar
    // ===========================

    const style = document.createElement('style');
    style.innerHTML = `
    .roblox-top-earning-search-container {
        margin: 10px 0; /* Space above and below the search bar */
        padding-left: 10px;
        text-align: left; /* Align contents to the left */
        width: 100%; /* Ensure the container spans the full width */
        box-sizing: border-box; /* Include padding in the element's total width */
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
        border-color: white; /* Highlight border on focus */
    }
    `;
    document.head.appendChild(style);

    // ===========================
    // 2. Chart Layouts
    // ===========================

    // Roblox is A/B testing a server-driven UI (SDUI) charts page, so support
    // it alongside the classic layout. Each layout knows how to find its grid,
    // the tiles in it, each tile's title, and where the search bar goes.
    const LAYOUTS = [
        {
            name: 'classic',
            grid: () => document.querySelector('div[data-testid="game-grid"]'),
            tiles: (grid) => grid.querySelectorAll('div[data-testid="game-tile"]'),
            title: (tile) => {
                const gameTitleElem = tile.querySelector('.game-card-name.game-name-title');
                return gameTitleElem ? gameTitleElem.textContent : null;
            },
            // Insert the search container below the <h1>Top Earning</h1>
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
            tiles: (grid) => grid.querySelectorAll(':scope > [data-testid="collection-grid-item"]'),
            // aria-label holds the plain name; the visible text can contain emoji <img>s
            title: (tile) => {
                const gameLink = tile.querySelector('a.sdui-game-tile-primary');
                return gameLink ? (gameLink.getAttribute('aria-label') || gameLink.textContent) : null;
            },
            // No heading here, so go above the grid (and above the Revenue
            // control bar if it got there first, matching the classic order).
            insertSearchBar: (searchContainer, grid) => {
                const revenueBar = grid.parentNode.querySelector(':scope > .revenue-control-bar');
                grid.parentNode.insertBefore(searchContainer, revenueBar || grid);
                return true;
            },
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
    // 3. Create and Insert Search Bar
    // ===========================

    function createSearchBar(chart) {
        // Check if search bar already exists
        if (document.querySelector('.roblox-top-earning-search-container')) {
            console.log("Search bar already exists. Skipping creation.");
            return;
        }

        // Create container
        const searchContainer = document.createElement('div');
        searchContainer.className = 'roblox-top-earning-search-container';

        // Create input
        const searchInput = document.createElement('input');
        searchInput.type = 'text';
        searchInput.placeholder = 'Search games...';
        searchInput.className = 'roblox-top-earning-search-input';

        // Append input to container
        searchContainer.appendChild(searchInput);

        if (chart.layout.insertSearchBar(searchContainer, chart.grid)) {
            console.log(`Search bar inserted successfully (${chart.layout.name} layout).`);
        } else {
            console.log("Heading not found. Retrying to insert search bar.");
            setTimeout(() => { const next = findChart(); if (next) createSearchBar(next); }, 1000); // Retry after a short delay if the heading isn't found yet
            return;
        }

        // Add event listener for search input with debouncing
        let debounceTimeout;

        searchInput.addEventListener('input', function() {
            clearTimeout(debounceTimeout);
            debounceTimeout = setTimeout(() => {
                const query = this.value.trim().toLowerCase();
                filterGameCards(query);
            }, 300); // 300ms delay
        });
    }

    // ===========================
    // 4. Function to Filter Game Cards
    // ===========================

    function filterGameCards(query) {
        const chart = findChart();
        if (!chart) {
            console.log("Game grid not found for filtering.");
            return;
        }

        const gameCards = chart.layout.tiles(chart.grid);

        gameCards.forEach(card => {
            const gameTitle = chart.layout.title(card);
            if (gameTitle) {
                const title = gameTitle.toLowerCase();
                if (title.includes(query)) {
                    card.style.display = ''; // Show the card
                } else {
                    card.style.display = 'none'; // Hide the card
                }
            }
        });
    }

    // ===========================
    // 5. Observe Game Grid for Dynamic Changes
    // ===========================

    function observeGameGrid(gameGrid) {
        const observer = new MutationObserver(() => {
            console.log("Detected changes in the game grid. Reapplying filters.");
            const searchInput = document.querySelector('.roblox-top-earning-search-input');
            if (searchInput) {
                const query = searchInput.value.trim().toLowerCase();
                filterGameCards(query);
            }
        });

        observer.observe(gameGrid, { childList: true, subtree: false });
        console.log("MutationObserver set up on game grid.");
    }

    // ===========================
    // 6. Initialize Search Bar
    // ===========================

    function initialize() {
        console.log("Initializing Search script...");
        const observer = new MutationObserver(() => {
            if (window.location.href.includes('/charts')) {
                const chart = findChart();

                // Check if search bar is already there
                const existingSearchBar = document.querySelector('.roblox-top-earning-search-container');

                if (chart && !existingSearchBar) {
                    console.log("Required elements found. Inserting search bar.");
                    createSearchBar(chart);
                    observeGameGrid(chart.grid);
                }
            }
        });

        observer.observe(document.body, { childList: true, subtree: true });

        // Initial check
        if (window.location.href.includes('/charts')) {
            const chart = findChart();
            const existingSearchBar = document.querySelector('.roblox-top-earning-search-container');

            if (chart && !existingSearchBar) {
                console.log("Required elements found immediately.");
                createSearchBar(chart);
                observeGameGrid(chart.grid);
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initialize);
    } else {
        initialize();
    }
})();
