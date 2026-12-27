// ==UserScript==
// @name         YouTube: Backspace for Not interested
// @namespace    local.youtube-not-interested
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_not_interested.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_not_interested.user.js
// @version      1.1.0
// @description  Press Backspace on a hovered or focused Home recommendation to mark it Not interested.
// @match        https://www.youtube.com/*
// @grant        none
// @run-at       document-idle
// @noframes
// ==/UserScript==

(() => {
    "use strict";

    /** @typedef {HTMLElement & { data?: Record<string, any> }} VideoCard */
    /** @typedef {{ feedbackToken: string, contentId: string, clickTrackingParams?: string }} FeedbackAction */
    /** @typedef {{ get(key: string): any }} YouTubeConfig */

    const cardSelector = "ytd-rich-grid-renderer ytd-rich-item-renderer";
    const editableSelector = 'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])';
    const feedbackPath = "/youtubei/v1/feedback";
    /** @type {WeakSet<VideoCard>} */
    const pending = new WeakSet();
    /** @type {[number, number] | undefined} */
    let pointer;

    window.addEventListener(
        "pointermove",
        (event) => {
            if (event.pointerType === "mouse" || event.pointerType === "pen") {
                pointer = [event.clientX, event.clientY];
            }
        },
        { passive: true },
    );
    document.documentElement.addEventListener("pointerleave", () => {
        pointer = undefined;
    });
    window.addEventListener("blur", () => {
        pointer = undefined;
    });

    /**
     * @param {VideoCard | null | undefined} card
     * @returns {FeedbackAction | null}
     */
    function getAction(card) {
        const lockup = card?.data?.content?.lockupViewModel;
        const sheet = lockup?.metadata?.lockupMetadataViewModel?.menuButton?.buttonViewModel?.onTap?.innertubeCommand?.showSheetCommand;
        const items = sheet?.panelLoadingStrategy?.inlineContent?.sheetViewModel?.content?.listViewModel?.listItems;
        const item = items?.find(({ listItemViewModel: row }) =>
            row?.leadingImage?.sources?.some(({ clientResource }) => clientResource?.imageName === "HIDE"),
        );
        const command = item?.listItemViewModel?.rendererContext?.commandContext?.onTap?.innertubeCommand;
        const { feedbackToken, contentId } = command?.feedbackEndpoint ?? {};
        if (!feedbackToken || !contentId || contentId !== lockup.contentId || command.commandMetadata?.webCommandMetadata?.apiUrl !== feedbackPath)
            return null;
        return { feedbackToken, contentId, clickTrackingParams: command.clickTrackingParams };
    }

    /**
     * @param {YouTubeConfig} cfg
     * @returns {Promise<string>}
     */
    async function authorization(cfg) {
        const cookies = new Map(
            document.cookie.split(/;\s*/).map((entry) => {
                const split = entry.indexOf("=");
                return [entry.slice(0, split), entry.slice(split + 1)];
            }),
        );
        const timestamp = Math.floor(Date.now() / 1000);
        const user = cfg.get("USER_SESSION_ID");
        const encoder = new TextEncoder();
        return (
            await Promise.all(
                [
                    ["SAPISIDHASH", cookies.get("SAPISID") || cookies.get("__Secure-3PAPISID")],
                    ["SAPISID1PHASH", cookies.get("__Secure-1PAPISID")],
                    ["SAPISID3PHASH", cookies.get("__Secure-3PAPISID")],
                ]
                    .filter(([, cookie]) => cookie)
                    .map(async ([scheme, cookie]) => {
                        const input = `${user ? `${user} ` : ""}${timestamp} ${cookie} ${location.origin}`;
                        const hash = await crypto.subtle.digest("SHA-1", encoder.encode(input));
                        const hex = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
                        return `${scheme} ${timestamp}_${hex}${user ? "_u" : ""}`;
                    }),
            )
        ).join(" ");
    }

    /**
     * @param {VideoCard | null | undefined} card
     * @returns {string | null}
     */
    function videoId(card) {
        const href = card?.querySelector('a[href^="/watch?"]')?.getAttribute("href");
        return href ? new URL(href, location.origin).searchParams.get("v") : null;
    }

    /**
     * @param {VideoCard | null | undefined} card
     * @returns {HTMLButtonElement | null | undefined}
     */
    function menuButton(card) {
        return /** @type {HTMLButtonElement | null | undefined} */ (
            card?.querySelector('button[aria-label="More actions"], ytd-menu-renderer button')
        );
    }

    /** @returns {Element[]} */
    function visibleMenus() {
        return Array.from(document.querySelectorAll('ytd-popup-container [role="menu"]')).filter(
            (menu) => menu.getClientRects().length && !menu.closest('[aria-hidden="true"]') && getComputedStyle(menu).visibility === "visible",
        );
    }

    /**
     * @param {VideoCard} card
     * @param {string} id
     * @returns {Promise<boolean>} Whether the menu item was clicked.
     */
    async function dismissViaMenu(card, id) {
        if (location.pathname !== "/" || !card.isConnected || videoId(card) !== id) return false;
        const button = menuButton(card);
        // Do not touch a menu that was already open for another card.
        if (!button || visibleMenus().length) return false;
        button.click();
        for (let attempt = 0; attempt < 20; attempt++) {
            if (location.pathname !== "/" || !card.isConnected || videoId(card) !== id) return false;
            const menus = visibleMenus();
            if (menus.length > 1) return false;
            const item = Array.from(menus[0]?.querySelectorAll('[role="menuitem"]') ?? []).find(
                (row) =>
                    row.textContent?.trim() === "Not interested" && row.getClientRects().length && !row.matches(':disabled, [aria-disabled="true"]'),
            );
            if (item instanceof HTMLElement) {
                item.click();
                return true;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
    }

    /**
     * @param {VideoCard} card
     * @param {FeedbackAction} action
     * @returns {Promise<void>}
     */
    async function dismissViaApi(card, action) {
        const cfg = window.ytcfg;
        const base = cfg?.get("INNERTUBE_CONTEXT");
        if (!base || !cfg.get("LOGGED_IN")) throw new Error("YouTube session unavailable");
        const auth = await authorization(cfg);
        if (!auth) throw new Error("YouTube session authentication unavailable");
        if (location.pathname !== "/" || !card.isConnected || getAction(card)?.feedbackToken !== action.feedbackToken) return;

        const context = { ...base, clickTracking: { clickTrackingParams: action.clickTrackingParams } };
        const headers = {
            "Content-Type": "application/json",
            Authorization: auth,
            "X-Origin": location.origin,
            "X-Goog-AuthUser": String(cfg.get("SESSION_INDEX") ?? 0),
            "X-YouTube-Bootstrap-Logged-In": "true",
            "X-YouTube-Client-Name": String(cfg.get("INNERTUBE_CONTEXT_CLIENT_NAME") ?? 1),
            "X-YouTube-Client-Version": base.client.clientVersion,
        };
        const visitor = cfg.get("VISITOR_DATA");
        const pageId = cfg.get("DELEGATED_SESSION_ID");
        if (visitor) headers["X-Goog-Visitor-Id"] = visitor;
        if (pageId) headers["X-Goog-PageId"] = pageId;

        const response = await fetch(`${feedbackPath}?prettyPrint=false`, {
            method: "POST",
            credentials: "same-origin",
            signal: AbortSignal.timeout(5000),
            headers,
            body: JSON.stringify({ context, feedbackTokens: [action.feedbackToken] }),
        });
        if (!response.ok) throw new Error(`YouTube feedback failed (HTTP ${response.status})`);
        const result = await response.json();
        if (result.feedbackResponses?.[0]?.isProcessed !== true) throw new Error("YouTube did not confirm feedback");
        if (location.pathname === "/" && card.isConnected && getAction(card)?.feedbackToken === action.feedbackToken) card.remove();
    }

    /**
     * @param {VideoCard} card
     * @param {string} id
     * @returns {Promise<void>}
     */
    async function dismiss(card, id) {
        pending.add(card);
        try {
            const action = getAction(card);
            if (action) {
                try {
                    await dismissViaApi(card, action);
                    return;
                } catch (error) {
                    console.debug("[YouTube Not interested] Trying the video menu:", error.message);
                }
            }
            if (!(await dismissViaMenu(card, id))) {
                console.warn("[YouTube Not interested] Could not select Not interested from the video menu.");
            }
        } finally {
            pending.delete(card);
        }
    }

    window.addEventListener(
        "keydown",
        (event) => {
            if (
                location.pathname !== "/" ||
                event.key !== "Backspace" ||
                event.defaultPrevented ||
                event.isComposing ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.shiftKey ||
                event.composedPath().some((node) => node instanceof Element && node.matches(editableSelector)) ||
                document.activeElement?.closest(editableSelector)
            )
                return;

            const hovered = pointer && document.elementFromPoint(...pointer);
            const card = /** @type {VideoCard | null | undefined} */ (
                hovered?.closest(cardSelector) || document.activeElement?.closest(cardSelector)
            );
            if (!card) return;
            const id = videoId(card);
            if (!id || (!getAction(card) && !menuButton(card))) return;

            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat && !pending.has(card)) void dismiss(card, id);
        },
        true,
    );
})();
