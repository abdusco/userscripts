// ==UserScript==
// @name         Storagebox enhancements
// @namespace    http://tampermonkey.net/
// @version      0.10
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/storagebox.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/storagebox.user.js
// @description  try to take over the world!
// @author       You
// @match        https://*.your-storagebox.de/*
// @icon         https://www.google.com/s2/favicons?sz=64&domain=your-storagebox.de
// @grant        none
// ==/UserScript==

(function () {
    "use strict";

    const store = {
        /** @returns {string} The saved filter for the current path. */
        get input() {
            return localStorage.getItem(`${location.pathname}:input`) ?? "";
        },
        /** @param {string} v Filter to save for the current path. */
        set input(v) {
            localStorage.setItem(`${location.pathname}:input`, v);
        },
    };

    /**
     * Delay a function call until calls have stopped for the given interval.
     * @param {Function} fn Function to call.
     * @param {number} delay Delay in milliseconds.
     * @returns {Function} Debounced function.
     */
    function debounce(fn, delay) {
        let timeoutId;
        return function (...args) {
            clearTimeout(timeoutId);
            timeoutId = setTimeout(() => fn.apply(this, args), delay);
        };
    }

    /** Add the filter and playback styles to the page. */
    function setupStyles() {
        const style = document.createElement("style");
        style.textContent = `
td {
  text-wrap: nowrap;
  padding-right: 1rem;
}
#storagebox-filter {
  position: fixed;
  top: 8px;
  right: 8px;
  z-index: 100;
  box-sizing: border-box;
  width: min(calc(100vw - 16px), 400px);
  margin: 0;
  padding: 8px 10px;
  border: 1px solid #414a55;
  border-radius: 12px;
  background: #1d232b;
  color: #eef2f6;
  box-shadow: 0 8px 24px #0005;
  font: 14px/1.4 system-ui, sans-serif;
}
#storagebox-filter .filter-heading {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  margin-bottom: 5px;
}
#storagebox-filter label { font-weight: 650; }
#storagebox-filter .filter-status { color: #aebac7; font-size: 12px; }
#storagebox-filter .filter-controls { display: flex; gap: 8px; }
#storagebox-filter input {
  position: static;
  box-sizing: border-box;
  min-width: 0;
  flex: 1;
  padding: 5px 8px;
  border: 1px solid #596675;
  border-radius: 7px;
  background: #11161c;
  color: #fff;
  font: inherit;
}
#storagebox-filter input:focus { outline: 2px solid #71aaff; outline-offset: 1px; }
#storagebox-filter input[aria-invalid="true"] { border-color: #ff8585; }
#storagebox-filter button {
  padding: 5px 8px;
  border: 1px solid #596675;
  border-radius: 7px;
  background: #303b48;
  color: #fff;
  font: inherit;
  cursor: pointer;
}
#storagebox-filter button:hover { background: #405064; }
#storagebox-filter button:focus-visible { outline: 2px solid #71aaff; outline-offset: 2px; }
#storagebox-filter .play-sample { margin-top: 5px; }
#storagebox-filter .filter-hint { margin-top: 4px; color: #aebac7; font-size: 12px; }
#storagebox-filter .filter-hint.error { color: #ffaaaa; }
#storagebox-filter details { margin-top: 5px; color: #aebac7; font-size: 12px; }
#storagebox-filter summary { cursor: pointer; }
#storagebox-filter .play-credentials { display: flex; gap: 8px; margin-top: 8px; }
tbody a.play[href^="alfred://"],
tbody a.storagebox-play { display: none; }
body.storagebox-play-mode tbody td:nth-child(2) a.storagebox-video {
  color: #a9e7b6;
  text-decoration: none;
  border-bottom: 1px dashed currentColor;
}
body.storagebox-play-mode tbody td:nth-child(2) a.storagebox-video::before { content: "▶ "; font-size: .75em; }
.storagebox-filter-hidden {
  display: none;
}
`;
        document.head.appendChild(style);
    }

    /**
     * Create the filter and playback controls.
     * @param {{username: string, password: string}} [playCredentials] URL-encoded playback credentials.
     * @returns {{panel: HTMLElement, input: HTMLInputElement, status: HTMLElement, hint: HTMLElement, username: HTMLInputElement, password: HTMLInputElement}} Panel controls.
     */
    function setupPanel(playCredentials) {
        const panel = document.createElement("section");
        panel.id = "storagebox-filter";
        panel.setAttribute("aria-label", "Filter directory");
        panel.innerHTML = `
            <div class="filter-heading">
                <label for="link-filter">Filter directory</label>
                <span class="filter-status" aria-live="polite"></span>
            </div>
            <div class="filter-controls">
                <input id="link-filter" name="link-filter" type="text" placeholder="Search entries" autocomplete="off" spellcheck="false" aria-describedby="filter-hint">
                <button type="button">Clear</button>
            </div>
            <div id="filter-hint" class="filter-hint">Case-insensitive · Regular expressions supported</div>
            <div class="filter-hint play-mode-status" aria-live="polite">Tap Alt / Option to enable play mode</div>
            <button class="play-sample" type="button">Play 100 random files in mpv</button>
            <details>
                <summary>Playback credentials</summary>
                <div class="play-credentials">
                    <input class="play-username" type="text" placeholder="Username" aria-label="Playback username" autocomplete="username">
                    <input class="play-password" type="password" placeholder="Password" aria-label="Playback password" autocomplete="current-password">
                </div>
                <div class="filter-hint">Used for mpv links during this page session.</div>
            </details>
        `;
        const input = panel.querySelector("input");
        const status = panel.querySelector(".filter-status");
        const hint = panel.querySelector(".filter-hint");
        const username = panel.querySelector(".play-username");
        const password = panel.querySelector(".play-password");
        if (playCredentials) {
            username.value = decodeURIComponent(playCredentials.username);
            password.value = decodeURIComponent(playCredentials.password);
        }
        const table = document.querySelector("table");
        if (table) table.before(panel);
        else document.body.appendChild(panel);
        return { panel, input, status, hint, username, password };
    }

    /**
     * Set up video playback links and random playlist controls.
     * @param {Array<{element: HTMLTableRowElement, text: string}>} rows Directory rows.
     * @param {{panel: HTMLElement, hint: HTMLElement, username: HTMLInputElement, password: HTMLInputElement}} controls Panel controls.
     * @param {function(string): boolean} filter Apply the current filter.
     * @param {HTMLInputElement} input Filter input.
     */
    function setupPlayback(rows, { panel, hint, username, password }, filter, input) {
        const videos = [];
        for (const row of rows) {
            const icon = row.element.querySelector('img[alt="[VID]"]');
            const file = row.element.querySelector("td:nth-child(2) a");
            if (!icon || !file) continue;
            videos.push({ row: row.element, file, href: file.getAttribute("href"), url: file.href });
            file.classList.add("storagebox-video");
        }

        let playMode = false;
        let altPressed = false;
        /** Update video links and the panel to reflect the current play mode. */
        function updatePlayLinks() {
            for (const video of videos) {
                if (!playMode) {
                    video.file.setAttribute("href", video.href);
                    continue;
                }
                const target = new URL(video.url);
                target.username = username.value;
                target.password = password.value;
                video.file.href = `alfred://runtrigger/dev.abdus.alfred.media/mpv/?argument=${encodeURIComponent(target.href)}`;
            }
            document.body.classList.toggle("storagebox-play-mode", playMode);
            panel.querySelector(".play-mode-status").textContent = playMode
                ? "Play mode on · Tap Alt / Option to return to file links"
                : "Tap Alt / Option to enable play mode";
        }
        document.addEventListener("keydown", (event) => {
            if (event.key === "Alt" && !event.repeat && !event.ctrlKey && !event.metaKey && !event.shiftKey) altPressed = true;
            else if (event.key !== "Alt") altPressed = false;
        });
        document.addEventListener("keyup", (event) => {
            if (event.key === "Alt" && altPressed) {
                playMode = !playMode;
                updatePlayLinks();
            }
            if (event.key === "Alt") altPressed = false;
        });
        window.addEventListener("blur", () => {
            altPressed = false;
        });
        username.addEventListener("input", () => {
            if (playMode) updatePlayLinks();
        });
        password.addEventListener("input", () => {
            if (playMode) updatePlayLinks();
        });

        panel.querySelector(".play-sample").addEventListener("click", () => {
            if (!filter(input.value)) return;
            const candidates = videos.filter(({ row }) => !row.classList.contains("storagebox-filter-hidden"));
            if (!candidates.length) {
                hint.textContent = "No matching videos to play";
                hint.classList.add("error");
                return;
            }
            const playlist = makePlaylist(candidates, username.value, password.value);
            const link = document.createElement("a");
            link.href = `alfred://runtrigger/dev.abdus.alfred.media/mpv/?argument=${encodeURIComponent(playlist)}`;
            link.click();
        });
    }

    /**
     * Build a playlist of up to 100 randomly selected videos.
     * @param {Array<{url: string}>} candidates Available videos.
     * @param {string} username Playback username.
     * @param {string} password Playback password.
     * @returns {string} Newline-separated URLs with credentials.
     */
    function makePlaylist(candidates, username, password) {
        const shuffled = [...candidates];
        for (let i = shuffled.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
        }
        return shuffled
            .slice(0, 100)
            .map(({ url: fileUrl }) => {
                const url = new URL(fileUrl);
                url.username = username;
                url.password = password;
                return url.href;
            })
            .join("\n");
    }

    /**
     * Set up directory filtering and restore the saved filter.
     * @param {Array<{element: HTMLTableRowElement, text: string}>} rows Directory rows.
     * @param {{panel: HTMLElement, input: HTMLInputElement, status: HTMLElement, hint: HTMLElement}} controls Panel controls.
     * @returns {function(string): boolean} Function that applies a filter and reports whether it is valid.
     */
    function setupFilter(rows, { panel, input, status, hint }) {
        /**
         * Show rows matching a case-insensitive regular expression.
         * @param {string} text Regular expression to apply.
         * @returns {boolean} Whether the expression is valid.
         */
        function filter(text) {
            let regex;
            try {
                regex = new RegExp(text, "i");
                input.setCustomValidity("");
                input.removeAttribute("aria-invalid");
                hint.textContent = "Case-insensitive · Regular expressions supported";
                hint.classList.remove("error");
            } catch (error) {
                input.setCustomValidity("Invalid regular expression");
                input.setAttribute("aria-invalid", "true");
                hint.textContent = "Invalid regular expression";
                hint.classList.add("error");
                return false;
            }

            let matches = 0;
            for (const row of rows) {
                const matched = regex.test(row.text);
                row.element.classList.toggle("storagebox-filter-hidden", !matched);
                if (matched) matches++;
            }
            status.textContent = `${matches.toLocaleString()} of ${rows.length.toLocaleString()} entries`;
            return true;
        }

        const filterFn = debounce(filter, 150);

        input.value = store.input;
        input.addEventListener("input", () => {
            filterFn(input.value);
            store.input = input.value;
        });
        panel.querySelector("button").addEventListener("click", () => {
            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.focus();
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Escape") panel.querySelector("button").click();
        });
        filter(input.value);
        return filter;
    }

    /** Initialize the page enhancements. */
    function init() {
        setupStyles();
        // Read text once without forcing layout after each visibility change.
        const rows = Array.from(document.querySelectorAll("tbody tr"))
            .filter((row) => row.querySelector("td"))
            .map((row) => ({ element: row, text: row.textContent }));
        const controls = setupPanel();
        const filter = setupFilter(rows, controls);
        setupPlayback(rows, controls, filter, controls.input);
    }

    init();
})();
