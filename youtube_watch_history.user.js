// ==UserScript==
// @name         YouTube Watch History: Remove via Backspace or Button
// @namespace    https://example.com
// @version      2.0.0
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_watch_history.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_watch_history.user.js
// @description  Hover a watch history item and press Backspace, or click an inline button, to remove it from your history
// @author       you
// @match        https://www.youtube.com/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    "use strict";

    // YouTube's newer history/search UI renders each row as this element.
    // Fall back to the older renderer tag in case YouTube A/B tests it back in.
    const ITEM_SELECTOR = "yt-lockup-view-model, ytd-video-renderer";
    const MENU_BUTTON_SELECTOR = 'button[aria-label="More actions"]';
    const MENU_BUTTON_CONTAINER_SELECTOR = ".ytLockupMetadataViewModelMenuButton";
    const MENU_ITEM_SELECTOR = '[role="menuitem"]';
    const REMOVE_LABEL = "Remove from watch history";
    const REMOVE_BUTTON_CLASS = "ytbs-remove-btn";

    function isHistoryPage() {
        return location.pathname === "/feed/history";
    }

    // ---------------------------------------------------------------------------
    // Feedback token index
    //
    // Removing an item is a POST to /youtubei/v1/feedback carrying an opaque
    // per-row `feedbackToken`. The tokens are not stored on the row elements —
    // they live in YouTube's data model — so we harvest them out of the JSON:
    // ytInitialData for the first screenful, and the /youtubei/v1/browse
    // continuation responses for everything infinite scroll appends later.
    //
    // A video watched on two different days has two rows and two distinct
    // tokens. We can't tell from the DOM which token belongs to which row, so
    // videoIds with more than one token are deliberately left out of the API
    // path and handled by clicking instead — removing the wrong day's entry
    // would be worse than being a little slower.
    // ---------------------------------------------------------------------------

    const tokensByVideoId = new Map();
    const seenTokens = new Set();

    function indexFeedbackTokens(root) {
        (function walk(node) {
            if (!node || typeof node !== "object") return;
            if (Array.isArray(node)) {
                for (const v of node) walk(v);
                return;
            }
            const { feedbackToken, contentId, actions } = node;
            if (typeof feedbackToken === "string" && typeof contentId === "string" && Array.isArray(actions)) {
                // Only "Remove from watch history" actions. This filter matters: the
                // first feedbackToken in ytInitialData belongs to "Clear watch
                // history", which wipes everything.
                const isRemove = actions.some(
                    (a) => a?.localWatchHistoryCommand?.localWatchHistoryCommandType === "LOCAL_WATCH_HISTORY_COMMAND_TYPE_REMOVE",
                );
                if (isRemove && !seenTokens.has(feedbackToken)) {
                    seenTokens.add(feedbackToken);
                    const clickTrackingParams = actions.map((a) => a?.clickTrackingParams).find(Boolean);
                    const list = tokensByVideoId.get(contentId) || [];
                    list.push({ token: feedbackToken, clickTrackingParams });
                    tokensByVideoId.set(contentId, list);
                }
            }
            for (const k of Object.keys(node)) walk(node[k]);
        })(root);
    }

    // Must be installed before YouTube's bundle runs: its minified code grabs a
    // reference to the native fetch on load, so a later patch never sees the
    // continuation requests. Hence @run-at document-start.
    const nativeFetch = window.fetch;
    window.fetch = function (input, init) {
        const promise = nativeFetch.apply(this, arguments);
        try {
            const url = input instanceof Request ? input.url : String(input);
            if (url.includes("/youtubei/v1/browse")) {
                promise
                    .then((res) => {
                        res.clone()
                            .json()
                            .then(indexFeedbackTokens)
                            .catch(() => {});
                    })
                    .catch(() => {});
            }
        } catch (e) {
            /* never let indexing break a page request */
        }
        return promise;
    };

    function indexInitialData() {
        if (window.ytInitialData) indexFeedbackTokens(window.ytInitialData);
    }
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", indexInitialData);
    } else {
        // Script started late (userscript managers vary); ytInitialData is already there.
        indexInitialData();
    }
    // SPA navigations swap in a fresh ytInitialData without a page load.
    window.addEventListener("yt-navigate-finish", indexInitialData);

    // ---------------------------------------------------------------------------
    // Innertube request plumbing
    // ---------------------------------------------------------------------------

    function cfg(key) {
        return window.ytcfg && window.ytcfg.get(key);
    }

    function readCookie(name) {
        const escaped = name.replace(/([.*+?^=!:${}()|[\]/\\])/g, "\\$1");
        const m = document.cookie.match(new RegExp("(?:^|; )" + escaped + "=([^;]*)"));
        return m && m[1];
    }

    async function sha1Hex(str) {
        const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
        return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }

    // Google's SAPISIDHASH scheme, as implemented in YouTube's base.js. When
    // extra params are present (here: USER_SESSION_ID under the key "u") their
    // values are prepended to the hash input and their keys are appended to the
    // result as a suffix. Getting this wrong is silent: the endpoint answers
    // 400 INVALID_ARGUMENT rather than 401.
    async function buildAuthHeader() {
        const ts = Math.floor(Date.now() / 1000);
        const origin = location.origin;
        const userSessionId = cfg("USER_SESSION_ID");
        const out = [];
        for (const [label, cookieName] of [
            ["SAPISIDHASH", "SAPISID"],
            ["SAPISID1PHASH", "__Secure-1PAPISID"],
            ["SAPISID3PHASH", "__Secure-3PAPISID"],
        ]) {
            const cookie = readCookie(cookieName);
            if (!cookie) continue;
            const input = userSessionId ? `${userSessionId} ${ts} ${cookie} ${origin}` : `${ts} ${cookie} ${origin}`;
            out.push(`${label} ${ts}_${await sha1Hex(input)}${userSessionId ? "_u" : ""}`);
        }
        return out.length ? out.join(" ") : null;
    }

    function buildContext(clickTrackingParams) {
        const base = cfg("INNERTUBE_CONTEXT");
        if (!base) return null;
        const ctx = structuredClone(base);
        const client = ctx.client || (ctx.client = {});

        // ytcfg's INNERTUBE_CONTEXT is missing the config blobs the endpoint
        // expects; they sit at the top level of ytcfg under different names.
        // (SERIALIZED_CLIENT_CONFIG_DATA is appInstallData, *not* coldConfigData.)
        client.configInfo = Object.assign({}, client.configInfo, {
            coldConfigData: (cfg("RAW_COLD_CONFIG_GROUP") || {}).configData,
            coldHashData: cfg("SERIALIZED_COLD_HASH_DATA"),
            hotHashData: cfg("SERIALIZED_HOT_HASH_DATA"),
        });

        // int64 in the proto, so it has to go over the wire as a string.
        if (client.memoryTotalKbytes != null) {
            client.memoryTotalKbytes = String(client.memoryTotalKbytes);
        }
        client.screenWidthPoints = window.innerWidth;
        client.screenHeightPoints = window.innerHeight;
        client.utcOffsetMinutes = -new Date().getTimezoneOffset();
        client.applicationState = "ACTIVE";
        client.mainAppWebInfo = {
            graftUrl: location.href,
            webDisplayMode: "WEB_DISPLAY_MODE_BROWSER",
            isWebNativeShareAvailable: true,
        };

        ctx.request = { useSsl: true, internalExperimentFlags: [], consistencyTokenJars: [] };

        const nonceStore = cfg("client-screen-nonce-store") || {};
        ctx.clientScreenNonce = nonceStore["0"] || Object.values(nonceStore)[0];

        // Must be the clickTrackingParams belonging to this specific menu action,
        // not the generic one on INNERTUBE_CONTEXT.
        ctx.clickTracking = { clickTrackingParams };
        return ctx;
    }

    async function sendFeedback({ token, clickTrackingParams }) {
        const authorization = await buildAuthHeader();
        const context = buildContext(clickTrackingParams);
        if (!authorization || !context) return false;

        const headers = {
            authorization,
            "content-type": "application/json",
            "x-origin": location.origin,
            "x-goog-authuser": String(cfg("SESSION_INDEX") || 0),
            "x-goog-visitor-id": cfg("VISITOR_DATA"),
            "x-youtube-client-name": String(cfg("INNERTUBE_CONTEXT_CLIENT_NAME")),
            "x-youtube-client-version": cfg("INNERTUBE_CONTEXT_CLIENT_VERSION"),
            "x-youtube-bootstrap-logged-in": String(cfg("LOGGED_IN")),
        };
        const pageId = cfg("DELEGATED_SESSION_ID");
        if (pageId) headers["x-goog-pageid"] = pageId;

        const res = await nativeFetch("/youtubei/v1/feedback?prettyPrint=false", {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({
                context,
                feedbackTokens: [token],
                isFeedbackTokenUnencrypted: false,
                shouldMerge: false,
            }),
        });
        if (!res.ok) return false;

        // isProcessed is a real signal, and it is the one that matters: a stale or
        // malformed token still comes back HTTP 200, just with isProcessed false.
        const json = await res.json().catch(() => null);
        return json?.feedbackResponses?.[0]?.isProcessed === true;
    }

    function getVideoId(item) {
        const link = item.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
        if (!link) return null;
        try {
            const url = new URL(link.href, location.origin);
            return url.searchParams.get("v") || url.pathname.split("/shorts/")[1] || null;
        } catch (e) {
            return null;
        }
    }

    async function removeViaApi(item) {
        const videoId = getVideoId(item);
        if (!videoId) return false;
        const entries = tokensByVideoId.get(videoId);
        // Unknown, or ambiguous (same video watched more than once) — let the
        // click path handle it so the right row is the one that goes away.
        if (!entries || entries.length !== 1) return false;

        let ok = false;
        try {
            ok = await sendFeedback(entries[0]);
        } catch (e) {
            ok = false;
        }
        if (ok) tokensByVideoId.delete(videoId);
        return ok;
    }

    // ---------------------------------------------------------------------------
    // Click-simulation fallback
    // ---------------------------------------------------------------------------

    // YouTube reuses a single dropdown element for every row's "More actions"
    // menu, and keeps it in the DOM (just hidden) when closed. So checking for
    // the menu item's mere presence isn't enough — it's always "present". We
    // have to wait until it's actually visible, or we risk clicking it before
    // the menu has finished opening for the row we just clicked, which leaves
    // the menu stuck open with nothing happening.
    function isVisible(el) {
        return !!el && el.offsetParent !== null;
    }

    function waitFor(predicate, timeout = 2000, interval = 40) {
        return new Promise((resolve, reject) => {
            const start = Date.now();
            (function tick() {
                const result = predicate();
                if (result) return resolve(result);
                if (Date.now() - start > timeout) return reject(new Error("timeout waiting for menu"));
                setTimeout(tick, interval);
            })();
        });
    }

    function findVisibleRemoveOption() {
        for (const mi of document.querySelectorAll(MENU_ITEM_SELECTOR)) {
            if (isVisible(mi) && (mi.textContent || "").trim().includes(REMOVE_LABEL)) return mi;
        }
        return null;
    }

    async function removeViaClick(item) {
        const menuButton = item.querySelector(MENU_BUTTON_SELECTOR);
        if (!menuButton) return false;

        // If a menu is already open (e.g. from a stray click), close it first
        // so we don't race against it while opening this row's menu.
        const openMenuItem = document.querySelector(MENU_ITEM_SELECTOR);
        if (openMenuItem && isVisible(openMenuItem)) {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            await waitFor(() => !isVisible(document.querySelector(MENU_ITEM_SELECTOR)), 500).catch(() => {});
        }

        menuButton.click();

        try {
            const removeOption = await waitFor(findVisibleRemoveOption);
            removeOption.click();
            return true;
        } catch (err) {
            // No "remove" option for this item (e.g. a mix/playlist card) — close the menu.
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            return false;
        }
    }

    let hoveredItem = null;
    let removing = false;

    // API first — it's a single request with a definitive success signal and no
    // menu flicker. The click path stays as a fallback because it only depends
    // on YouTube's visible UI, so it survives changes to ytcfg keys, the auth
    // scheme, or the request shape.
    async function removeItem(item) {
        removing = true;
        try {
            if (await removeViaApi(item)) return true;
            return await removeViaClick(item);
        } finally {
            if (hoveredItem === item) hoveredItem = null;
            removing = false;
        }
    }

    // ---------------------------------------------------------------------------
    // UI
    // ---------------------------------------------------------------------------

    const style = document.createElement("style");
    style.textContent = `
    /* After a video is removed, YouTube swaps the row's content for a
       "All views of this video removed from history" placeholder bar (a
       different height than the original card) instead of just deleting the
       row. That causes a layout shift. Hide it outright so removed rows
       collapse to zero height immediately, in one shift instead of two. */
    .ytDismissibleItemReplacedContent { display: none !important; }

    .${REMOVE_BUTTON_CLASS} {
      all: unset;
      box-sizing: border-box;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 36px;
      height: 36px;
      border-radius: 50%;
      cursor: pointer;
      color: var(--yt-spec-text-secondary, #aaa);
      margin-right: 4px;
      font-size: 18px;
      line-height: 1;
    }
    .${REMOVE_BUTTON_CLASS}:hover {
      background: rgba(255, 255, 255, 0.1);
      color: #fff;
    }
    .${REMOVE_BUTTON_CLASS}[disabled] {
      opacity: 0.4;
      cursor: default;
      pointer-events: none;
    }
  `;
    // At document-start <head> may not exist yet; documentElement always does.
    (document.head || document.documentElement).appendChild(style);

    document.addEventListener(
        "mouseover",
        (e) => {
            if (!isHistoryPage()) return;
            const item = e.target.closest && e.target.closest(ITEM_SELECTOR);
            if (item) hoveredItem = item;
        },
        true,
    );

    document.addEventListener(
        "mouseout",
        (e) => {
            if (!isHistoryPage()) return;
            const item = e.target.closest && e.target.closest(ITEM_SELECTOR);
            if (item && item === hoveredItem) {
                if (!e.relatedTarget || !item.contains(e.relatedTarget)) {
                    hoveredItem = null;
                }
            }
        },
        true,
    );

    function isTypingTarget(el) {
        if (!el) return false;
        const tag = el.tagName;
        return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
    }

    document.addEventListener(
        "keydown",
        (e) => {
            if (!isHistoryPage()) return;
            if (e.key !== "Backspace") return;
            if (isTypingTarget(document.activeElement)) return;
            if (!hoveredItem || removing) return;

            e.preventDefault();
            e.stopPropagation();
            const item = hoveredItem;
            removeItem(item).then((success) => {
                if (success) item.remove();
            });
        },
        true,
    );

    function createRemoveButton(item) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = REMOVE_BUTTON_CLASS;
        btn.textContent = "✕";
        btn.title = "Remove from watch history";
        btn.addEventListener("click", async (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (removing || btn.disabled) return;

            btn.disabled = true;
            const success = await removeItem(item);
            if (success) {
                item.remove();
            } else {
                btn.disabled = false;
            }
        });
        return btn;
    }

    const buttonedItems = new WeakSet();

    function injectRemoveButtons(root) {
        if (!isHistoryPage()) return;
        for (const item of root.querySelectorAll(ITEM_SELECTOR)) {
            if (buttonedItems.has(item)) continue;
            const container = item.querySelector(MENU_BUTTON_CONTAINER_SELECTOR);
            if (!container) continue;
            buttonedItems.add(item);
            container.insertBefore(createRemoveButton(item), container.firstChild);
        }
    }

    let scanScheduled = false;
    function scheduleScan() {
        if (scanScheduled) return;
        scanScheduled = true;
        requestAnimationFrame(() => {
            scanScheduled = false;
            injectRemoveButtons(document);
        });
    }

    new MutationObserver(scheduleScan).observe(document.documentElement, {
        childList: true,
        subtree: true,
    });

    scheduleScan();
})();
