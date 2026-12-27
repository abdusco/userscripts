// ==UserScript==
// @name         YT Summary
// @namespace    https://github.com/abdus/ytsummary
// @version      1.2.5
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_summary.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/youtube_summary.user.js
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

        const track = PRIORITY_LANGUAGES.map((lang) => tracks.find((t) => t.languageCode === lang)).find(Boolean) || tracks[0];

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
            Summarize in the original language if it's in English, Turkish or German, default to English if it's in any other language. Use proper Markdown, only inline formatting + headings + lists (no tables etc). Do not repeat the video title at the top; start directly with the overview.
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
    @keyframes ytsum-spin {
      to { transform: rotate(360deg); }
    }

    #ytsum-toggle {
      position: fixed;
      right: 22px;
      bottom: 22px;
      width: 50px;
      height: 50px;
      border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.16);
      background: linear-gradient(135deg, #ff3b30, #d9261c);
      color: #fff;
      box-shadow: 0 10px 28px rgba(217, 38, 28, 0.42), 0 2px 8px rgba(0,0,0,0.35);
      cursor: pointer;
      z-index: 2147483000;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.14s ease, box-shadow 0.14s ease, filter 0.14s ease;
    }
    #ytsum-toggle:hover {
      filter: brightness(1.06);
      transform: translateY(-1px) scale(1.03);
      box-shadow: 0 14px 32px rgba(217, 38, 28, 0.5), 0 4px 12px rgba(0,0,0,0.4);
    }
    #ytsum-toggle:active { transform: scale(0.95); }
    #ytsum-toggle svg { width: 22px; height: 22px; }
    #ytsum-toggle[hidden] { display: none; }

    #ytsum-panel {
      position: fixed;
      right: 22px;
      bottom: 84px;
      width: 440px;
      max-width: calc(100vw - 44px);
      max-height: min(76vh, 720px);
      display: flex;
      flex-direction: column;
      background: rgba(20, 21, 26, 0.96);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      color: #e6e8ee;
      border: 1px solid rgba(255,255,255,0.09);
      border-radius: 16px;
      box-shadow: 0 24px 64px rgba(0,0,0,0.65), 0 0 0 1px rgba(255,255,255,0.03) inset;
      z-index: 2147483000;
      font: 13.5px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      overflow: hidden;
    }
    #ytsum-panel[hidden] { display: none; }

    #ytsum-panel .ytsum-header {
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 13px 14px 12px 18px;
      border-bottom: 1px solid rgba(255,255,255,0.07);
      background: rgba(255,255,255,0.02);
    }
    #ytsum-panel .ytsum-brand {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: #f4f5f7;
    }
    #ytsum-panel .ytsum-brand-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: #ff3b30;
      box-shadow: 0 0 10px rgba(255, 59, 48, 0.65);
    }
    #ytsum-panel .ytsum-header-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
    }
    #ytsum-panel .ytsum-icon-btn {
      background: transparent;
      border: none;
      color: #8f95a3;
      cursor: pointer;
      width: 28px;
      height: 28px;
      padding: 0;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: color 0.12s ease, background 0.12s ease;
    }
    #ytsum-panel .ytsum-icon-btn:hover {
      color: #f4f5f7;
      background: rgba(255,255,255,0.08);
    }
    #ytsum-panel .ytsum-icon-btn.ytsum-copied { color: #4ade80; }

    #ytsum-panel .ytsum-body {
      flex: 1 1 auto;
      overflow-y: auto;
      padding: 16px 18px 18px;
      scrollbar-width: thin;
      scrollbar-color: rgba(255,255,255,0.16) transparent;
    }
    #ytsum-panel .ytsum-body::-webkit-scrollbar { width: 6px; }
    #ytsum-panel .ytsum-body::-webkit-scrollbar-track { background: transparent; }
    #ytsum-panel .ytsum-body::-webkit-scrollbar-thumb {
      background: rgba(255,255,255,0.16);
      border-radius: 999px;
    }
    #ytsum-panel .ytsum-body::-webkit-scrollbar-thumb:hover {
      background: rgba(255,255,255,0.28);
    }

    #ytsum-panel .ytsum-title {
      font-size: 14px;
      font-weight: 600;
      line-height: 1.4;
      color: #f5f6f8;
      margin: 0 0 12px;
    }
    #ytsum-panel button.ytsum-primary {
      background: linear-gradient(135deg, #ff3b30, #d9261c);
      color: #fff;
      border: none;
      border-radius: 10px;
      padding: 10px 16px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      width: 100%;
      box-shadow: 0 4px 14px rgba(217, 38, 28, 0.3);
      transition: filter 0.14s ease, transform 0.12s ease;
    }
    #ytsum-panel button.ytsum-primary:hover { filter: brightness(1.07); }
    #ytsum-panel button.ytsum-primary:active { transform: scale(0.99); }

    #ytsum-panel .ytsum-status {
      display: flex;
      align-items: center;
      gap: 9px;
      color: #9ba1ae;
      font-size: 12.5px;
      margin: 2px 0 12px;
    }
    #ytsum-panel .ytsum-spinner {
      width: 14px;
      height: 14px;
      border-radius: 999px;
      border: 2px solid rgba(255,255,255,0.14);
      border-top-color: #ff453a;
      animation: ytsum-spin 0.75s linear infinite;
      flex: 0 0 auto;
    }

    #ytsum-panel .ytsum-error {
      background: rgba(255, 59, 48, 0.11);
      border: 1px solid rgba(255, 59, 48, 0.28);
      color: #ffa39e;
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 12.5px;
      line-height: 1.45;
      margin: 0 0 12px;
    }

    #ytsum-panel .ytsum-summary {
      color: #d6dae3;
      font-size: 13.5px;
      line-height: 1.62;
      padding-top: 12px;
      border-top: 1px solid rgba(255,255,255,0.07);
    }
    #ytsum-panel .ytsum-summary > :first-child { margin-top: 0; }
    #ytsum-panel .ytsum-summary > :last-child { margin-bottom: 0; }
    #ytsum-panel .ytsum-summary h3 {
      font-size: 13.5px;
      font-weight: 600;
      color: #f5f6f8;
      margin: 16px 0 8px;
      letter-spacing: 0.01em;
    }
    #ytsum-panel .ytsum-summary p { margin: 0 0 10px; }
    #ytsum-panel .ytsum-summary ul,
    #ytsum-panel .ytsum-summary ol {
      margin: 0 0 10px;
      padding-left: 18px;
    }
    #ytsum-panel .ytsum-summary li { margin-bottom: 6px; }
    #ytsum-panel .ytsum-summary li::marker { color: #ff453a; }
    #ytsum-panel .ytsum-summary strong { color: #f4f5f7; font-weight: 600; }
    #ytsum-panel .ytsum-summary code {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      background: rgba(255,255,255,0.08);
      padding: 1px 5px;
      border-radius: 5px;
      color: #f2f4f8;
    }
    #ytsum-panel .ytsum-summary hr {
      border: none;
      border-top: 1px solid rgba(255,255,255,0.09);
      margin: 14px 0;
    }

    #ytsum-panel .ytsum-field { margin-bottom: 12px; }
    #ytsum-panel .ytsum-field label {
      display: block;
      color: #9ba1ae;
      font-size: 11.5px;
      font-weight: 500;
      margin-bottom: 5px;
    }
    #ytsum-panel input[type="text"],
    #ytsum-panel input[type="password"] {
      width: 100%;
      box-sizing: border-box;
      padding: 9px 11px;
      border-radius: 9px;
      border: 1px solid rgba(255,255,255,0.1);
      background: rgba(255,255,255,0.04);
      color: #f2f3f5;
      font-size: 13px;
      transition: border-color 0.14s ease, box-shadow 0.14s ease;
    }
    #ytsum-panel input[type="text"]:focus,
    #ytsum-panel input[type="password"]:focus {
      outline: none;
      border-color: rgba(255, 59, 48, 0.7);
      box-shadow: 0 0 0 3px rgba(255, 59, 48, 0.16);
    }
    #ytsum-panel .ytsum-hint {
      color: #848a98;
      font-size: 11.5px;
      line-height: 1.45;
      margin: 4px 0 14px;
    }

    /* Sticky Alt mode reveals summarize buttons over thumbnails (and the single-video button). */
    .ytsum-thumb-host { position: relative !important; }
    .ytsum-thumb-btn {
      display: none;
      position: absolute;
      top: 8px;
      right: 8px;
      width: 32px;
      height: 32px;
      border-radius: 999px;
      border: 1px solid rgba(255,255,255,0.24);
      background: rgba(15, 16, 20, 0.82);
      backdrop-filter: blur(8px);
      -webkit-backdrop-filter: blur(8px);
      color: #fff;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      z-index: 50;
      pointer-events: none;
      box-shadow: 0 4px 12px rgba(0,0,0,0.4);
      transition: background 0.14s ease, border-color 0.14s ease, transform 0.12s ease;
    }
    .ytsum-thumb-btn svg { width: 16px; height: 16px; }
    html.ytsum-alt-active .ytsum-thumb-btn {
      display: flex;
      pointer-events: auto;
    }
    html.ytsum-alt-active .ytsum-thumb-btn:hover {
      background: #e6392e;
      border-color: rgba(255,255,255,0.4);
      transform: scale(1.08);
    }
  `);

    const ICON_GEAR =
        '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M19.14 12.94c.04-.3.06-.61.06-.94c0-.32-.02-.64-.07-.94l2.03-1.58a.49.49 0 0 0 .12-.61l-1.92-3.32a.49.49 0 0 0-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94l-.36-2.54a.484.484 0 0 0-.48-.41h-3.84c-.24 0-.43.17-.47.41l-.36 2.54c-.59.24-1.13.57-1.62.94l-2.39-.96c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58c-.05.3-.09.63-.09.94s.02.64.07.94l-2.03 1.58a.49.49 0 0 0-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6s3.6 1.62 3.6 3.6s-1.62 3.6-3.6 3.6"/></svg>';
    const ICON_PLAY =
        '<svg viewBox="0 0 24 24"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M12 5c9 0 9 0 9 7c0 7 0 7 -9 7c-9 0 -9 0 -9 -7c0 -7 0 -7 9 -7Z"/><path fill="currentColor" d="M10 8.5l6 3.5l-6 3.5Z"/></svg>';
    const ICON_CLOSE =
        '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>';
    const ICON_BACK =
        '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M15 6l-6 6l6 6"/></svg>';
    const ICON_COPY =
        '<svg viewBox="0 0 24 24" width="15" height="15"><rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
    const ICON_CHECK =
        '<svg viewBox="0 0 24 24" width="15" height="15"><path fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/></svg>';

    let settings = loadSettings();
    let showingSettings = false;
    let currentVideoId = extractVideoId(location.href);
    let altActive = false;
    let altSolo = false;
    let activeController = null;
    let copiedTimer = null;
    const state = { status: "idle", progress: "", error: "", summary: "", title: "", videoId: "", copied: false };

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
     * Format inline Markdown (code, bold, italic) on an already HTML-escaped string.
     * @param {string} escapedText
     * @returns {string}
     */
    function formatInlineMarkdown(escapedText) {
        return escapedText
            .replace(/`([^`]+)`/g, "<code>$1</code>")
            .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
            .replace(/\*([^*]+)\*/g, "<em>$1</em>");
    }

    /**
     * Normalize text for loose heading/title comparison.
     * @param {string} str
     * @returns {string}
     */
    function normalizeHeading(str) {
        return str
            .toLowerCase()
            .replace(/[`*_#"'“”‘’]/g, "")
            .replace(/\s+/g, " ")
            .trim();
    }

    /**
     * Convert basic Markdown (headings, rules, paragraphs, lists, inline emphasis)
     * to safe HTML, stripping a leading heading if it duplicates the video title.
     * @param {string} markdown
     * @param {string} [title]
     * @returns {string}
     */
    function renderMarkdown(markdown, title = "") {
        const lines = markdown.split(/\r?\n/);
        const normalizedTitle = title ? normalizeHeading(title) : "";
        const out = [];
        let listTag = null;
        let seenContent = false;

        const closeList = () => {
            if (listTag) {
                out.push(`</${listTag}>`);
                listTag = null;
            }
        };

        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) {
                closeList();
                continue;
            }

            if (/^([-*_])(?:\s*\1){2,}$/.test(line)) {
                closeList();
                if (seenContent) out.push("<hr/>");
                continue;
            }

            const heading = line.match(/^#{1,6}\s+(.+)$/);
            if (heading) {
                if (!seenContent && normalizedTitle && normalizeHeading(heading[1]) === normalizedTitle) {
                    continue;
                }
                closeList();
                seenContent = true;
                out.push(`<h3>${formatInlineMarkdown(escapeHtml(heading[1]))}</h3>`);
                continue;
            }

            if (!seenContent && normalizedTitle) {
                const boldTitle = line.match(/^\*\*(.+)\*\*$/);
                if (boldTitle && normalizeHeading(boldTitle[1]) === normalizedTitle) {
                    continue;
                }
            }

            const unordered = line.match(/^[-*•]\s+(.+)$/);
            if (unordered) {
                if (listTag !== "ul") {
                    closeList();
                    listTag = "ul";
                    out.push("<ul>");
                }
                seenContent = true;
                out.push(`<li>${formatInlineMarkdown(escapeHtml(unordered[1]))}</li>`);
                continue;
            }

            const ordered = line.match(/^\d+\.\s+(.+)$/);
            if (ordered) {
                if (listTag !== "ol") {
                    closeList();
                    listTag = "ol";
                    out.push("<ol>");
                }
                seenContent = true;
                out.push(`<li>${formatInlineMarkdown(escapeHtml(ordered[1]))}</li>`);
                continue;
            }

            closeList();
            seenContent = true;
            out.push(`<p>${formatInlineMarkdown(escapeHtml(line))}</p>`);
        }

        closeList();
        return out.join("");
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
     * Render the OpenRouter settings view markup.
     * @returns {string}
     */
    function renderSettingsView() {
        return `
      <div class="ytsum-header">
        <span class="ytsum-brand"><span class="ytsum-brand-dot"></span>Settings</span>
        <span class="ytsum-header-actions">
          <button type="button" class="ytsum-icon-btn" data-action="close-settings" title="Back">${ICON_BACK}</button>
          <button type="button" class="ytsum-icon-btn" data-action="close-panel" title="Close">${ICON_CLOSE}</button>
        </span>
      </div>
      <div class="ytsum-body">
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
      </div>
    `;
    }

    /**
     * Render the main summary view markup.
     * @returns {string}
     */
    function renderMainView() {
        const showSummarizeBtn = state.status === "idle" || state.status === "error";
        const displayTitle = state.title || (extractVideoId(location.href) ? document.title.replace(/ - YouTube$/, "") : "");

        return `
      <div class="ytsum-header">
        <span class="ytsum-brand"><span class="ytsum-brand-dot"></span>YT Summary</span>
        <span class="ytsum-header-actions">
          ${
              state.status === "done" && state.summary
                  ? `<button type="button" class="ytsum-icon-btn${state.copied ? " ytsum-copied" : ""}" data-action="copy-summary" title="${state.copied ? "Copied" : "Copy summary"}">${state.copied ? ICON_CHECK : ICON_COPY}</button>`
                  : ""
          }
          <button type="button" class="ytsum-icon-btn" data-action="open-settings" title="Settings">${ICON_GEAR}</button>
          <button type="button" class="ytsum-icon-btn" data-action="close-panel" title="Close">${ICON_CLOSE}</button>
        </span>
      </div>
      <div class="ytsum-body">
        ${displayTitle ? `<div class="ytsum-title">${escapeHtml(displayTitle)}</div>` : ""}
        ${state.status === "loading" ? `<div class="ytsum-status"><span class="ytsum-spinner"></span><span class="ytsum-status-text">${escapeHtml(state.progress)}</span></div>` : ""}
        ${state.status === "error" ? `<div class="ytsum-error">${escapeHtml(state.error)}</div>` : ""}
        ${
            showSummarizeBtn
                ? `<button type="button" class="ytsum-primary" data-action="summarize">${state.status === "error" ? "Try again" : "Summarize this video"}</button>`
                : ""
        }
        ${state.summary ? `<div class="ytsum-summary">${renderMarkdown(state.summary, displayTitle)}</div>` : ""}
      </div>
    `;
    }

    /**
     * Re-render the popup panel while preserving scroll position inside the body.
     */
    function render() {
        const prevScroll = panel.querySelector(".ytsum-body")?.scrollTop || 0;
        const html = showingSettings ? renderSettingsView() : renderMainView();
        panel.replaceChildren(...parseFragment(html).childNodes);
        const body = panel.querySelector(".ytsum-body");
        if (body && prevScroll) body.scrollTop = prevScroll;
    }

    let renderScheduled = false;

    /**
     * Update only the streaming summary container in place so the loading spinner
     * animation and scroll state are never reset between tokens.
     */
    function updateSummaryInPlace() {
        if (panel.hidden || showingSettings) return;
        const body = panel.querySelector(".ytsum-body");
        if (!body) return;
        let summaryEl = body.querySelector(".ytsum-summary");
        if (!summaryEl) {
            summaryEl = document.createElement("div");
            summaryEl.className = "ytsum-summary";
            body.appendChild(summaryEl);
        }
        const displayTitle =
            state.title || (extractVideoId(location.href) ? document.title.replace(/ - YouTube$/, "") : "");
        summaryEl.replaceChildren(...parseFragment(renderMarkdown(state.summary, displayTitle)).childNodes);
    }

    /**
     * Update title and loading status text in place without recreating the spinner.
     */
    function updateLoadingInPlace() {
        if (panel.hidden || showingSettings) return;
        const body = panel.querySelector(".ytsum-body");
        const statusText = body?.querySelector(".ytsum-status-text");
        if (!body || !statusText) {
            render();
            return;
        }
        statusText.textContent = state.progress;
        if (state.title) {
            let titleEl = body.querySelector(".ytsum-title");
            if (!titleEl) {
                titleEl = document.createElement("div");
                titleEl.className = "ytsum-title";
                body.prepend(titleEl);
            }
            titleEl.textContent = state.title;
        }
    }

    /**
     * Coalesce rapid streaming updates into a single DOM update per animation frame.
     */
    function scheduleRender() {
        if (renderScheduled || panel.hidden) return;
        renderScheduled = true;
        requestAnimationFrame(() => {
            renderScheduled = false;
            updateSummaryInPlace();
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
     * Toggle sticky Alt mode to show or hide trigger buttons without closing the popup.
     * @param {boolean} active
     */
    function setAltActive(active) {
        altActive = active;
        document.documentElement.classList.toggle("ytsum-alt-active", active);
        updateToggleVisibility();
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
        Object.assign(state, {
            videoId,
            status: "loading",
            error: "",
            summary: "",
            title: "",
            progress: "Fetching transcript…",
            copied: false,
        });
        render();

        try {
            const { title, text } = await fetchTranscript(videoId, controller.signal);
            state.title = title;
            state.progress = "Summarizing…";
            updateLoadingInPlace();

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
     * Copy the current summary markdown to the clipboard and flash confirmation.
     */
    async function handleCopySummary() {
        if (!state.summary) return;
        try {
            await navigator.clipboard.writeText(state.summary);
            state.copied = true;
            render();
            clearTimeout(copiedTimer);
            copiedTimer = setTimeout(() => {
                state.copied = false;
                if (!panel.hidden && !showingSettings) render();
            }, 1500);
        } catch (err) {
            console.error("[YT Summary] Clipboard copy failed:", err);
        }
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
        } else if (action === "copy-summary") {
            handleCopySummary();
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
            Object.assign(state, { status: "idle", progress: "", error: "", summary: "", title: "", videoId: "", copied: false });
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

            const host = anchor.querySelector(".thumbnail-container") || anchor;
            host.classList.add("ytsum-thumb-host");
            const btn = el(`<button type="button" class="ytsum-thumb-btn" title="Summarize this video">${ICON_PLAY}</button>`);
            btn.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const videoId = extractVideoId(anchor.getAttribute("href"));
                if (videoId) handleSummarize(videoId);
            });
            host.appendChild(btn);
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
