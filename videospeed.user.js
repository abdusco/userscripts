// ==UserScript==
// @name         Hover Video Speed Controls
// @namespace    https://github.com/
// @version      1.1.1
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/videospeed.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/videospeed.user.js
// @description  Change the playback speed of the video under your cursor with < and >.
// @match        *://*/*
// @exclude      *://youtube.com/*
// @exclude      *://*.youtube.com/*
// @grant        none
// ==/UserScript==

(() => {
    "use strict";

    const STEP = 0.25;
    const MIN_SPEED = 0.25;
    const MAX_SPEED = 16;
    let x = -1;
    let y = -1;

    const isEditable = (el) =>
        el instanceof Element && el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null;

    const videoAtPoint = () => {
        let best = null;
        let bestArea = Infinity;
        for (const v of document.querySelectorAll("video")) {
            const r = v.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
            const area = r.width * r.height;
            if (area < bestArea) {
                best = v;
                bestArea = area;
            }
        }
        return best;
    };

    document.addEventListener(
        "pointermove",
        (e) => {
            x = e.clientX;
            y = e.clientY;
        },
        { passive: true, capture: true },
    );

    document.addEventListener(
        "keydown",
        (event) => {
            if (event.ctrlKey || event.metaKey || event.altKey || isEditable(event.target)) return;
            if (event.key !== "<" && event.key !== ">") return;

            const video = videoAtPoint();
            if (!video) return;

            const dir = event.key === ">" ? 1 : -1;
            const next = Math.min(MAX_SPEED, Math.max(MIN_SPEED, video.playbackRate + dir * STEP));
            video.playbackRate = Number(next.toFixed(2));
            event.preventDefault();
            event.stopPropagation();
        },
        true,
    );
})();
