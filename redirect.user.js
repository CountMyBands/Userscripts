// ==UserScript==
// @name         Roblox Charts Redirect
// @namespace    https://github.com/CountMyBands/Userscripts
// @version      1.3
// @description  Opens the charts page in the all-device, all-country view
// @author       CountMyBands
// @homepageURL  https://github.com/CountMyBands/Userscripts
// @icon         https://www.roblox.com/favicon.ico
// @match        https://www.roblox.com/*
// @grant        none
// @noframes
// @run-at       document-start
// @downloadURL  https://raw.githubusercontent.com/CountMyBands/Userscripts/main/redirect.user.js
// @updateURL    https://raw.githubusercontent.com/CountMyBands/Userscripts/main/redirect.user.js
// ==/UserScript==

(function() {
    'use strict';

    const TARGET = '/charts/?device=all&country=all';
    const SELECTOR = 'a[href="/charts"],a[href="/charts/"],a[href="https://www.roblox.com/charts"],a[href="https://www.roblox.com/charts/"]';

    // Typed URLs, bookmarks and reloads never click a link, so fix the address on load.
    // Only when neither filter is set, so a filter picked on purpose is kept.
    if (/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?charts\/?$/i.test(location.pathname)) {
        const url = new URL(location.href);
        if (!url.searchParams.has('device') && !url.searchParams.has('country')) {
            url.searchParams.set('device', 'all');
            url.searchParams.set('country', 'all');
            location.replace(url.href);
            return;
        }
    }

    function isChartsHref(href) {
        return href === '/charts' ||
            href === '/charts/' ||
            href === 'https://www.roblox.com/charts' ||
            href === 'https://www.roblox.com/charts/';
    }

    function rewriteEventTarget(event) {
        const t = event.target;
        const el = t && (t.nodeType === 1 ? t : t.parentElement);
        if (!el) return;
        const link = el.closest('a');
        if (link && isChartsHref(link.getAttribute('href'))) {
            link.setAttribute('href', TARGET);
        }
    }

    function rewriteExisting() {
        const links = document.querySelectorAll(SELECTOR);
        for (let i = 0; i < links.length; i++) {
            links[i].setAttribute('href', TARGET);
        }
    }

    // Event delegation catches dynamically added links with zero MutationObserver overhead.
    const opts = { capture: true, passive: true };
    document.addEventListener('mouseover', rewriteEventTarget, opts);
    document.addEventListener('pointerdown', rewriteEventTarget, opts);
    document.addEventListener('mousedown', rewriteEventTarget, opts);
    document.addEventListener('click', rewriteEventTarget, opts);
    document.addEventListener('focusin', rewriteEventTarget, opts);
    document.addEventListener('contextmenu', rewriteEventTarget, opts);

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', rewriteExisting, { once: true });
    } else {
        rewriteExisting();
    }
})();
