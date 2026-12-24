// ==UserScript==
// @name         YT Summary
// @namespace    https://github.com/abdus/ytsummary
// @version      1.1.0
// @description  Summarize YouTube video transcripts with your own OpenRouter API key.
// @author       you
// @match        https://www.youtube.com/*
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
    "use strict";

    const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
    const DEFAULT_MODEL = "google/gemini-3.5-lite";
    const PRIORITY_LANGUAGES = ["en", "de", "tr"];
    const SETTINGS_KEY = "ytsum_settings";
    // Public WEB-embedded innertube key used to fetch player metadata same-origin.
    const INNERTUBE_API_KEY = "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8";

    /**
     * Load persisted OpenRouter settings from userscript storage.
     * @returns {{ apiKey: string, model: string }}
     */
    function loadSettings() {
        const stored = GM_getValue(SETTINGS_KEY, null);
        return {
            apiKey: typeof stored?.apiKey === "string" ? stored.apiKey : "",
            model: typeof stored?.model === "string" ? stored.model : "",
        };
    }

    /**
     * Extract a YouTube video ID from a watch, shorts, or live URL.
     * @param {string} href
     * @returns {string | null}
     */
    function extractVideoId(href) {
        const url = new URL(href, location.origin);
        if (url.pathname === "/watch") return url.searchParams.get("v");
        const match = url.pathname.match(/^\/(shorts|live)\/([\w-]{11})/);
        return match ? match[2] : null;
    }

    /**
     * Fetch the title and plain-text transcript for a YouTube video via the
     * ANDROID innertube client (whose caption URLs work same-origin without a PO token).
     * @param {string} videoId
     * @param {AbortSignal} [signal]
     * @returns {Promise<{ title: string, text: string }>}
     */
    async function fetchTranscript(videoId, signal) {
        const playerRes = await fetch(`https://www.youtube.com/youtubei/v1/player?key=${INNERTUBE_API_KEY}`, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                context: { client: { clientName: "ANDROID", clientVersion: "20.10.38" } },
                videoId,
            }),
            signal,
        });
        if (!playerRes.ok) throw new Error(`Failed to load video data (${playerRes.status})`);

        const player = await playerRes.json();
        const status = player.playabilityStatus?.status;
        if (status && status !== "OK") {
            throw new Error(`Video unavailable: ${player.playabilityStatus?.reason || status}`);
        }

        const tracks = player.captions?.playerCaptionsTracklistRenderer?.captionTracks;
        if (!tracks?.length) throw new Error("No transcripts available for this video");

        const track =
            PRIORITY_LANGUAGES.map((lang) => tracks.find((t) => t.languageCode === lang)).find(Boolean) || tracks[0];

        const captionUrl = new URL(track.baseUrl);
        captionUrl.searchParams.set("fmt", "json3");
        const captionRes = await fetch(captionUrl.toString(), { credentials: "same-origin", signal });
        if (!captionRes.ok) throw new Error(`Failed to fetch transcript (${captionRes.status})`);

        const data = await captionRes.json();
        const text = (data.events || [])
            .flatMap((event) =>
                event.segs
                    ? [
                          event.segs
                              .map((s) => s.utf8)
                              .join("")
                              .replace(/\n/g, " ")
                              .trim(),
                      ]
                    : [],
            )
            .filter(Boolean)
            .join(" ");

        const fallbackTitle = videoId === extractVideoId(location.href) ? document.title.replace(/ - YouTube$/, "") : "";
        return { title: player.videoDetails?.title || fallbackTitle, text };
    }

    /**
     * Build the summarization prompt for a transcript.
     * @param {string} transcriptText
     * @param {string} title
     * @returns {string}
     */
    function buildPrompt(transcriptText, title) {
        return [
            `
            Write a detailed summary of the following YouTube video transcript${title ? ` titled "${title}"` : ""}.
            Summarize in the original language if it's in English, Turkish or German, default to English if it's in any other language. Use proper Markdown, only inline formatting + headings + lists (no tables etc):
            Start with an overview covering the main narrative, argument, or content in detail. Use paragraphs. Do not give me a wall of text.
            Then, under the heading 'Key points', give me a list of 6-10 important points (more if the video is long or covers a lot of ground).
            `,
            "Transcript:",
            transcriptText.slice(0, 100000),
        ].join("\n");
    }

    /**
     * Stream a summary from OpenRouter and emit accumulated text via onDelta.
     * @param {{ apiKey: string, model: string }} config
     * @param {string} transcriptText
     * @param {string} title
     * @param {(fullText: string) => void} onDelta
     * @param {AbortSignal} [signal]
     * @returns {Promise<string>}
     */
    async function streamSummary({ apiKey, model }, transcriptText, title, onDelta, signal) {
        if (!apiKey) throw new Error("No OpenRouter API key configured. Click the gear icon to add one.");

        const res = await fetch(OPENROUTER_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                model: model.trim() || DEFAULT_MODEL,
                messages: [{ role: "user", content: buildPrompt(transcriptText, title) }],
                temperature: 0.3,
                stream: true,
            }),
            signal,
        });

        if (!res.ok || !res.body) {
            let message = `OpenRouter request failed (${res.status})`;
            try {
                message = (await res.json()).error?.message || message;
            } catch {
                // Keep generic message.
            }
            throw new Error(message);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let full = "";

        for (;;) {
            const { done, value } = await reader.read();
            if (done) return full;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop();

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed.startsWith("data:")) continue;
                const payload = trimmed.slice(5).trim();
                if (!payload || payload === "[DONE]") continue;
                try {
                    const delta = JSON.parse(payload).choices?.[0]?.delta?.content || "";
                    if (delta) {
                        full += delta;
                        onDelta(full);
                    }
                } catch {
                    // Ignore partial or non-JSON SSE events.
                }
            }
        }
    }

    // --- UI ---------------------------------------------------------------

    GM_addStyle(`
    #ytsum-toggle {
      position: fixed;
      right: 20px;
      bottom: 20px;
      width: 52px;
      height: 52px;
      border-radius: 999px;
      border: none;
      background: #e6392e;
      color: #fff;
      box-shadow: 0 8px 24px rgba(0,0,0,0.35);
      cursor: pointer;
      z-index: 2147483000;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.12s ease;
    }
    #ytsum-toggle:hover { background: #cf2f26; }
    #ytsum-toggle:active { transform: scale(0.94); }
    #ytsum-toggle svg { width: 24px; height: 24px; }
    #ytsum-toggle[hidden] { display: none; }

    #ytsum-panel {
      position: fixed;
      right: 20px;
      bottom: 84px;
      width: 360px;
      max-width: calc(100vw - 40px);
      max-height: 70vh;
      overflow-y: auto;
      background: #17181d;
      color: #f2f3f5;
      border: 1px solid #2a2d34;
      border-radius: 16px;
      box-shadow: 0 20px 60px rgba(0,0,0,0.5);
      z-index: 2147483000;
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      padding: 18px;
    }
    #ytsum-panel[hidden] { display: none; }
    #ytsum-panel h2 {
      font-size: 14px;
      margin: 0 0 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    #ytsum-panel .ytsum-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    #ytsum-panel .ytsum-icon-btn {
      background: none;
      border: none;
      color: #9398a3;
      cursor: pointer;
      width: 26px;
      height: 26px;
      padding: 0;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 18px;
      line-height: 1;
    }
    #ytsum-panel .ytsum-icon-btn:hover { color: #f2f3f5; background: rgba(255,255,255,0.08); }
    #ytsum-panel button.ytsum-primary {
      background: #e6392e;
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      width: 100%;
    }
    #ytsum-panel button.ytsum-primary:disabled { opacity: 0.5; cursor: not-allowed; }
    #ytsum-panel .ytsum-field { margin-bottom: 10px; }
    #ytsum-panel .ytsum-field label { display: block; color: #9398a3; font-size: 11px; margin-bottom: 4px; }
    #ytsum-panel input[type="text"],
    #ytsum-panel input[type="password"] {
      width: 100%;
      box-sizing: border-box;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid #2a2d34;
      background: #1e2027;
      color: #f2f3f5;
      font-size: 13px;
    }
    #ytsum-panel .ytsum-hint { color: #9398a3; font-size: 11px; margin: 6px 0 12px; }
    #ytsum-panel .ytsum-error { color: #ff7a7a; font-size: 12px; }
    #ytsum-panel .ytsum-progress { color: #9398a3; font-size: 12px; }
    #ytsum-panel .ytsum-summary { white-space: pre-wrap; font-size: 12.5px; margin-top: 10px; }
    #ytsum-panel .ytsum-meta { font-size: 12px; color: #9398a3; margin-bottom: 8px; }
    #ytsum-panel hr { border: none; border-top: 1px solid #2a2d34; margin: 12px 0; }

    /* Sticky Alt mode reveals summarize buttons over thumbnails (and the single-video button). */
    .ytsum-thumb-host { position: relative !important; }
    .ytsum-thumb-btn {
      display: none;
      position: absolute;
      top: 6px;
      right: 6px;
      width: 30px;
      height: 30px;
      border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.25);
      background: rgba(15,15,17,0.88);
      color: #fff;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      z-index: 2147483000;
      pointer-events: none;
    }
    .ytsum-thumb-btn svg { width: 16px; height: 16px; }
    html.ytsum-alt-active .ytsum-thumb-btn {
      display: flex;
      pointer-events: auto;
    }
    html.ytsum-alt-active .ytsum-thumb-btn:hover { background: #e6392e; }
  `);

    const ICON_GEAR =
        '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19.14 12.94c.04-.3.06-.61.06-.94c0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6s3.6 1.62 3.6 3.6s-1.62 3.6-3.6 3.6"/></svg>';
    const ICON_PLAY =
        '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M12 5c9 0 9 0 9 7c0 7 0 7 -9 7c-9 0 -9 0 -9 -7c0 -7 0 -7 9 -7Z"/><path fill="currentColor" d="M10 8.5l6 3.5l-6 3.5Z"/></svg>';

    let settings = loadSettings();
    let showingSettings = false;
    let currentVideoId = extractVideoId(location.href);
    let altActive = false;
    let altSolo = false;
    let activeController = null;
    const state = { status: "idle", progress: "", error: "", summary: "", title: "", videoId: "" };

    // YouTube enforces Trusted Types CSP, so wrap HTML strings in a named policy.
    const trustedHtmlPolicy = window.trustedTypes?.createPolicy
        ? trustedTypes.createPolicy("ytsum", { createHTML: (s) => s })
        : { createHTML: (s) => s };

    /**
     * Escape special HTML characters in dynamic strings.
     * @param {string} str
     * @returns {string}
     */
    function escapeHtml(str) {
        return str.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    }

    /**
     * Parse an HTML string into a detached container using the Trusted Types policy.
     * @param {string} html
     * @returns {HTMLElement}
     */
    function parseFragment(html) {
        const container = document.createElement("body");
        container.innerHTML = trustedHtmlPolicy.createHTML(html);
        return container;
    }

    /**
     * Create a single DOM element from an HTML string.
     * @param {string} html
     * @returns {Element}
     */
    function el(html) {
        return parseFragment(html).firstElementChild;
    }

    /**
     * Render the OpenRouter settings form markup.
     * @returns {string}
     */
    function renderSettingsView() {
        return `
      <h2>
        <span>Settings</span>
        <span class="ytsum-header-actions">
          <button type="button" class="ytsum-icon-btn" data-action="close-settings" title="Back">&larr;</button>
          <button type="button" class="ytsum-icon-btn" data-action="close-panel" title="Close">&times;</button>
        </span>
      </h2>
      <div class="ytsum-field">
        <label for="ytsum-apikey">OpenRouter API key</label>
        <input type="password" id="ytsum-apikey" value="${escapeHtml(settings.apiKey)}" placeholder="sk-or-..." autocomplete="off" spellcheck="false" />
      </div>
      <div class="ytsum-field">
        <label for="ytsum-model">Model (optional override)</label>
        <input type="text" id="ytsum-model" value="${escapeHtml(settings.model)}" placeholder="${escapeHtml(DEFAULT_MODEL)}" autocomplete="off" spellcheck="false" />
      </div>
      <p class="ytsum-hint">Stored locally by your userscript manager. Sent only to OpenRouter.</p>
      <button type="button" class="ytsum-primary" data-action="save-settings">Save</button>
    `;
    }

    /**
     * Render the main summary view markup.
     * @returns {string}
     */
    function renderMainView() {
        return `
      <h2>
        <span>YT Summary</span>
        <span class="ytsum-header-actions">
          <button type="button" class="ytsum-icon-btn" data-action="open-settings" title="Settings">${ICON_GEAR}</button>
          <button type="button" class="ytsum-icon-btn" data-action="close-panel" title="Close">&times;</button>
        </span>
      </h2>
      ${state.title ? `<div class="ytsum-meta">${escapeHtml(state.title)}</div>` : ""}
      <button type="button" class="ytsum-primary" data-action="summarize" ${state.status === "loading" ? "disabled" : ""}>
        ${state.status === "loading" ? "Working…" : "Summarize this video"}
      </button>
      ${state.status === "loading" ? `<p class="ytsum-progress">${escapeHtml(state.progress)}</p>` : ""}
      ${state.status === "error" ? `<p class="ytsum-error">${escapeHtml(state.error)}</p>` : ""}
      ${state.summary ? `<hr/><div class="ytsum-summary">${escapeHtml(state.summary)}</div>` : ""}
    `;
    }

    /**
     * Re-render the popup panel from current state.
     */
    function render() {
        const html = showingSettings ? renderSettingsView() : renderMainView();
        panel.replaceChildren(...parseFragment(html).childNodes);
    }

    let renderScheduled = false;

    /**
     * Coalesce rapid streaming updates into a single render per animation frame.
     */
    function scheduleRender() {
        if (renderScheduled || panel.hidden) return;
        renderScheduled = true;
        requestAnimationFrame(() => {
            renderScheduled = false;
            if (!panel.hidden) render();
        });
    }

    /**
     * Close the popup panel and reset the settings subview flag.
     */
    function closePanel() {
        panel.hidden = true;
        showingSettings = false;
    }

    /**
     * Show the single-video floating button only when Alt mode is active on a video page.
     */
    function updateToggleVisibility() {
        toggle.hidden = !(altActive && extractVideoId(location.href));
    }

    /**
     * Set sticky Alt mode, showing buttons when active and hiding everything when inactive.
     * @param {boolean} active
     */
    function setAltActive(active) {
        altActive = active;
        document.documentElement.classList.toggle("ytsum-alt-active", active);
        updateToggleVisibility();
        if (!active) closePanel();
    }

    /**
     * Fetch transcript and stream an OpenRouter summary for the given or current video.
     * @param {string} [explicitVideoId]
     */
    async function handleSummarize(explicitVideoId) {
        const videoId = explicitVideoId || state.videoId || extractVideoId(location.href);
        if (!videoId) {
            state.status = "error";
            state.error = "Open a YouTube video first.";
            render();
            return;
        }

        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;

        showingSettings = false;
        panel.hidden = false;
        state.videoId = videoId;
        state.status = "loading";
        state.error = "";
        state.summary = "";
        state.title = "";
        state.progress = "Fetching transcript…";
        render();

        try {
            const { title, text } = await fetchTranscript(videoId, controller.signal);
            state.title = title;
            state.progress = "Summarizing…";
            render();

            await streamSummary(
                settings,
                text,
                title,
                (partial) => {
                    state.summary = partial;
                    scheduleRender();
                },
                controller.signal,
            );
            state.status = "done";
        } catch (err) {
            if (err?.name === "AbortError") return;
            console.error("[YT Summary]", err);
            state.status = "error";
            state.error = err.message || String(err);
        } finally {
            if (activeController === controller) activeController = null;
        }
        render();
    }

    /**
     * Handle delegated button clicks inside the popup panel.
     * @param {MouseEvent} e
     */
    function handlePanelClick(e) {
        const action = e.target.closest("[data-action]")?.dataset.action;
        if (!action) return;

        if (action === "open-settings") {
            showingSettings = true;
            render();
        } else if (action === "close-settings") {
            showingSettings = false;
            render();
        } else if (action === "close-panel") {
            closePanel();
        } else if (action === "save-settings") {
            settings = {
                apiKey: panel.querySelector("#ytsum-apikey").value.trim(),
                model: panel.querySelector("#ytsum-model").value.trim(),
            };
            GM_setValue(SETTINGS_KEY, settings);
            showingSettings = false;
            render();
        } else if (action === "summarize") {
            handleSummarize();
        }
    }

    const toggle = el(`<button type="button" id="ytsum-toggle" title="YT Summary" hidden>${ICON_PLAY}</button>`);
    const panel = el(`<div id="ytsum-panel" hidden></div>`);
    panel.addEventListener("click", handlePanelClick);
    toggle.addEventListener("click", () => {
        panel.hidden = !panel.hidden;
        if (!panel.hidden) {
            showingSettings = false;
            render();
        }
    });

    document.body.appendChild(toggle);
    document.body.appendChild(panel);
    render();
    updateToggleVisibility();

    document.addEventListener("yt-navigate-finish", () => {
        const videoId = extractVideoId(location.href);
        updateToggleVisibility();
        if (videoId !== currentVideoId) {
            currentVideoId = videoId;
            activeController?.abort();
            Object.assign(state, { status: "idle", progress: "", error: "", summary: "", title: "", videoId: "" });
            if (!videoId) closePanel();
            else if (!panel.hidden) render();
        }
    });

    GM_registerMenuCommand("YT Summary settings", () => {
        panel.hidden = false;
        showingSettings = true;
        render();
    });

    // --- Thumbnail overlay buttons ----------------------------------------

    const decoratedThumbs = new WeakSet();

    /**
     * Attach summarize overlay buttons to undecorated video thumbnail links.
     */
    function decorateThumbnails() {
        const anchors = document.querySelectorAll('a[href^="/watch?v="], a[href^="/shorts/"]');
        for (const anchor of anchors) {
            if (decoratedThumbs.has(anchor) || !anchor.querySelector("img")) continue;
            decoratedThumbs.add(anchor);

            anchor.classList.add("ytsum-thumb-host");
            const btn = el(`<button type="button" class="ytsum-thumb-btn" title="Summarize this video">${ICON_PLAY}</button>`);
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const videoId = extractVideoId(anchor.getAttribute("href"));
                if (videoId) handleSummarize(videoId);
            });
            anchor.appendChild(btn);
        }
    }

    let decorateScheduled = false;

    /**
     * Debounce thumbnail decoration across rapid DOM mutations.
     */
    function scheduleDecorate() {
        if (decorateScheduled) return;
        decorateScheduled = true;
        setTimeout(() => {
            decorateScheduled = false;
            decorateThumbnails();
        }, 250);
    }

    new MutationObserver(scheduleDecorate).observe(document.body, { childList: true, subtree: true });
    decorateThumbnails();

    // --- Sticky Alt toggle & Escape ---------------------------------------

    window.addEventListener(
        "keydown",
        (e) => {
            if (e.key === "Alt") {
                if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                    altSolo = true;
                }
                return;
            }
            altSolo = false;
            if (e.key === "Escape" && !panel.hidden) {
                if (showingSettings) {
                    showingSettings = false;
                    render();
                } else {
                    closePanel();
                }
            }
        },
        true,
    );

    window.addEventListener(
        "keyup",
        (e) => {
            if (e.key === "Alt" && altSolo) {
                altSolo = false;
                setAltActive(!altActive);
            }
        },
        true,
    );

    window.addEventListener("pointerdown", () => {
        altSolo = false;
    });

    window.addEventListener("blur", () => {
        altSolo = false;
    });
})();
