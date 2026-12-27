// ==UserScript==
// @name         Suno: download currently playing song
// @namespace    local.suno.dl
// @version      2.1.1
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/suno.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/suno.user.js
// @description  Downloads and decrypts the currently playing Suno song with embedded metadata, album art, and lyrics.
// @match        https://suno.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    "use strict";

    const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const API_BASE = "/a/api";
    const RIGHTS_TTL_MS = 60 * 60 * 1000;
    const RIGHTS_CACHE_MAX = 20;
    const BLOCK_SIZE = 16;

    const rightsCache = new Map();
    let downloading = false;

    // ---------- UI ----------

    const btn = document.createElement("button");
    btn.id = "suno-dl-btn";
    btn.type = "button";
    btn.textContent = "⬇ Download song";
    btn.title = "Download the currently playing song (Alt+D)";
    Object.assign(btn.style, {
        position: "fixed",
        right: "16px",
        bottom: "96px",
        zIndex: "2147483646",
        padding: "9px 14px",
        border: "0",
        borderRadius: "999px",
        background: "#111",
        color: "#fff",
        font: "600 13px/1.2 system-ui, -apple-system, sans-serif",
        boxShadow: "0 4px 14px rgba(0,0,0,.35)",
        cursor: "pointer",
        opacity: ".9",
    });
    btn.addEventListener("mouseenter", () => {
        if (!downloading) btn.style.opacity = "1";
    });
    btn.addEventListener("mouseleave", () => {
        if (!downloading) btn.style.opacity = ".9";
    });
    btn.addEventListener("click", () => {
        downloadCurrentSong();
    });

    const toast = document.createElement("div");
    toast.id = "suno-dl-toast";
    Object.assign(toast.style, {
        position: "fixed",
        right: "16px",
        bottom: "140px",
        zIndex: "2147483647",
        maxWidth: "340px",
        padding: "9px 12px",
        borderRadius: "10px",
        background: "rgba(17,17,17,.94)",
        color: "#fff",
        font: "500 12px/1.4 system-ui, -apple-system, sans-serif",
        boxShadow: "0 4px 18px rgba(0,0,0,.35)",
        display: "none",
        whiteSpace: "pre-wrap",
    });
    let toastTimer = 0;
    function showToast(message, ms = 5000) {
        toast.textContent = message;
        toast.style.display = "block";
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => {
            toast.style.display = "none";
        }, ms);
    }

    function setBusy(busy) {
        downloading = busy;
        btn.disabled = busy;
        btn.style.cursor = busy ? "default" : "pointer";
        btn.style.opacity = busy ? ".75" : ".9";
    }
    function setButtonLabel(label) {
        btn.textContent = label;
    }

    // ---------- Current song ----------

    function idFromHref(href) {
        const m = UUID_RE.exec(href || "");
        return m ? m[0].toLowerCase() : null;
    }

    // The playbar is the authoritative source for the currently playing clip:
    // its title link points at /song/<id>, and its artwork does not always use the song id
    // (some clips use an album/image UUID in the artwork filename).
    function playbarSongId() {
        for (const el of document.querySelectorAll('[aria-label^="Playbar: Title for"]')) {
            const a = el.closest('a[href*="/song/"]');
            const id = a ? idFromHref(a.getAttribute("href")) : null;
            if (id) return id;
        }
        for (const el of document.querySelectorAll('[aria-label^="Playbar"]')) {
            const a = el.matches("a") ? el : el.closest('a[href*="/song/"]');
            if (!a) continue;
            const id = idFromHref(a.getAttribute("href"));
            if (id) return id;
        }
        return null;
    }

    function normalized(s) {
        return String(s || "")
            .trim()
            .toLowerCase();
    }

    function clipMatchesMetadata(clip, meta) {
        if (!clip) return false;
        if (!meta.title && !meta.artist) return true;
        const clipTitle = normalized(clip.title);
        const clipArtist = normalized(clip.display_name || clip.artist || "");
        const metaTitle = normalized(meta.title);
        const metaArtist = normalized(meta.artist);
        const titleOk = !metaTitle || clipTitle === metaTitle || clipTitle.includes(metaTitle) || metaTitle.includes(clipTitle);
        const artistOk = !metaArtist || !clipArtist || clipArtist === metaArtist;
        return titleOk && artistOk;
    }

    function makeResolvedSong(id, clip, meta) {
        return {
            song: {
                id,
                title: meta.title || (clip && clip.title) || "",
                artist: meta.artist || (clip && clip.display_name) || "",
                album: meta.album || "",
            },
            clip: clip || null,
        };
    }

    async function resolveCurrentSong() {
        const md = navigator.mediaSession && navigator.mediaSession.metadata;
        const meta = {
            title: (md && md.title) || "",
            artist: (md && md.artist) || "",
            album: (md && md.album) || "",
        };

        // 1. Playbar title link — always identifies the actually playing clip, on any page.
        const playbarId = playbarSongId();
        if (playbarId) {
            try {
                return makeResolvedSong(playbarId, await getClip(playbarId), meta);
            } catch (err) {
                console.warn("[Suno DL] Playbar clip metadata unavailable, using playbar id:", err);
                return makeResolvedSong(playbarId, null, meta);
            }
        }

        // 2. Song page URL — use it only if its clip matches what is currently playing.
        const pathMatch = /^\/song\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(location.pathname);
        if (pathMatch) {
            const pathId = pathMatch[1].toLowerCase();
            try {
                const clip = await getClip(pathId);
                if (clipMatchesMetadata(clip, meta)) return makeResolvedSong(pathId, clip, meta);
            } catch (err) {
                console.warn("[Suno DL] Could not resolve song-page clip:", err);
            }
        }

        // 3. MediaSession artwork UUID — valid for older clips whose artwork filename is <song-uuid>_<hash>.jpeg.
        if (md) {
            for (const art of md.artwork || []) {
                const artworkId = idFromHref((art && art.src) || "");
                if (!artworkId) continue;
                try {
                    const clip = await getClip(artworkId);
                    if (clipMatchesMetadata(clip, meta)) return makeResolvedSong(artworkId, clip, meta);
                } catch {
                    // Not a song id (e.g. an album/image UUID); try the next candidate.
                }
            }
        }

        return null;
    }

    // ---------- Generic helpers ----------

    function readCookie(name) {
        try {
            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const m = document.cookie.match(new RegExp("(?:^|; )" + escaped + "=([^;]*)"));
            return m ? decodeURIComponent(m[1]) : "";
        } catch {
            return "";
        }
    }

    function base64ToBytes(s) {
        const bin = atob(s);
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    function sanitizeFilenamePart(s) {
        return String(s || "")
            .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 140);
    }

    function makeFilename(artist, title, ext) {
        const parts = [artist, title].map(sanitizeFilenamePart).filter(Boolean);
        return (parts.join(" - ") || "suno-song") + "." + ext;
    }

    function concatBytes(...arrs) {
        let len = 0;
        for (const a of arrs) len += a.length;
        const out = new Uint8Array(len);
        let off = 0;
        for (const a of arrs) {
            out.set(a, off);
            off += a.length;
        }
        return out;
    }

    function asciiBytes(s) {
        const b = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
        return b;
    }

    function u32Bytes(n) {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, n >>> 0);
        return b;
    }

    async function fetchJson(url, options) {
        const res = await fetch(url, { credentials: "include", ...options });
        if (!res.ok) throw new Error(`Request failed (${res.status}) for ${url}`);
        return res.json();
    }

    async function getClip(id) {
        return fetchJson(`${API_BASE}/clip/${encodeURIComponent(id)}`);
    }

    function pickMedia(clip) {
        const list = Array.isArray(clip && clip.media_urls) ? clip.media_urls : [];
        const valid = list.filter((m) => m && typeof m.url === "string" && m.url);
        const encrypted = valid.filter((m) => !!m.encoding);
        const plain = valid.filter((m) => !m.encoding && !/audiopipe/i.test(m.url));
        const preferredTypes = ["m4a-opus", "webm-opus", "mp3"];

        for (const contentType of preferredTypes) {
            const m = encrypted.find((x) => x.content_type === contentType);
            if (m) return { item: m, encrypted: true };
        }
        if (encrypted.length) return { item: encrypted[0], encrypted: true };

        for (const contentType of preferredTypes) {
            const m = plain.find((x) => x.content_type === contentType);
            if (m) return { item: m, encrypted: false };
        }
        if (plain.length) return { item: plain[0], encrypted: false };

        const audioUrl = clip && clip.audio_url;
        if (audioUrl && typeof audioUrl === "string" && !/\/api\/forbidden/.test(audioUrl) && !/audiopipe/i.test(audioUrl)) {
            return { item: { url: audioUrl, content_type: "mp3" }, encrypted: false };
        }
        return null;
    }

    // ---------- Rights / key unwrapping ----------

    async function requestRights(id, withAuth) {
        const headers = { "content-type": "application/json", accept: "application/json" };
        if (withAuth) {
            const token = readCookie("__session");
            if (token) headers.Authorization = "Bearer " + token;
        }
        const res = await fetch(`${API_BASE}/mango/rights`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({ content_params: { content_id: id, content_type: "clip" } }),
        });
        if (!res.ok) throw new Error(`Rights request failed (${res.status})`);
        const data = await res.json();
        if (!data || !data.key || !data.iv) throw new Error("Rights response is missing key/iv");
        return data;
    }

    async function getRights(id) {
        const hit = rightsCache.get(id);
        if (hit && Date.now() - hit.at < RIGHTS_TTL_MS) return hit.data;

        let data;
        try {
            data = await requestRights(id, false);
        } catch (err) {
            data = await requestRights(id, true);
        }

        rightsCache.set(id, { data, at: Date.now() });
        if (rightsCache.size > RIGHTS_CACHE_MAX) {
            rightsCache.delete(rightsCache.keys().next().value);
        }
        return data;
    }

    async function unwrapAesGcm(ciphertext, aad, wrappingKey) {
        const bytes = base64ToBytes(ciphertext);
        const plain = await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(aad) },
            wrappingKey,
            bytes.slice(12),
        );
        return new Uint8Array(plain);
    }

    async function unwrapRights(rights, id) {
        const secrets = [];
        if (rights.glt) secrets.push(rights.glt);
        const sessionToken = readCookie("__session");
        if (sessionToken) secrets.push(sessionToken);

        let lastError;
        for (const secret of secrets) {
            try {
                const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
                const wrappingKey = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["decrypt"]);
                const rawKey = await unwrapAesGcm(rights.key, id, wrappingKey);
                const rawIv = await unwrapAesGcm(rights.iv, id, wrappingKey);
                if (rawKey.byteLength !== 16 || rawIv.byteLength !== 16) {
                    throw new Error(`Unexpected key/iv length (${rawKey.byteLength}/${rawIv.byteLength})`);
                }
                const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-CTR" }, false, ["decrypt"]);
                return { key, iv: rawIv };
            } catch (err) {
                lastError = err;
            }
        }
        throw new Error("Could not unwrap the audio key" + (lastError ? `: ${lastError.message || lastError}` : ""));
    }

    // 128-bit big-endian counter block addition (matches Suno's player).
    function addCounter(iv, blocks) {
        const out = new Uint8Array(16);
        out.set(iv);
        if (!blocks) return out;
        let value = 0n;
        for (let i = 0; i < 16; i++) value = (value << 8n) | BigInt(out[i]);
        value = (value + BigInt(blocks)) & ((1n << 128n) - 1n);
        for (let i = 15; i >= 0; i--) {
            out[i] = Number(value & 0xffn);
            value >>= 8n;
        }
        return out;
    }

    // Streaming AES-CTR decryption, matching Suno's player (16-byte blocks, counter advances by block index).
    function makeDecryptStream(key, iv) {
        let leftover = new Uint8Array(0);
        let blockOffset = 0;
        return new TransformStream({
            async transform(chunk, controller) {
                const input = new Uint8Array(chunk);
                const merged = new Uint8Array(leftover.length + input.length);
                merged.set(leftover);
                merged.set(input, leftover.length);

                const fullLength = merged.length - (merged.length % BLOCK_SIZE);
                if (fullLength > 0) {
                    const counter = addCounter(iv, blockOffset);
                    const block = merged.slice(0, fullLength);
                    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CTR", counter, length: 128 }, key, block));
                    blockOffset += fullLength / BLOCK_SIZE;
                    if (plain.length) controller.enqueue(plain);
                }
                leftover = merged.slice(fullLength);
            },
            async flush(controller) {
                if (leftover.length > 0) {
                    const counter = addCounter(iv, blockOffset);
                    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CTR", counter, length: 128 }, key, leftover));
                    if (plain.length) controller.enqueue(plain);
                }
            },
        });
    }

    // ---------- Metadata collection (clip API + lyrics API + cover image) ----------

    function displayTagsOf(clip) {
        if (!clip) return "";
        if (Array.isArray(clip.display_tags)) return clip.display_tags.filter(Boolean).join(", ");
        return typeof clip.display_tags === "string" ? clip.display_tags : "";
    }

    function lrcTimestamp(seconds) {
        const totalCs = Math.max(0, Math.round(seconds * 100));
        const mm = Math.floor(totalCs / 6000);
        const ss = Math.floor(totalCs / 100) % 60;
        const cs = totalCs % 100;
        return `[${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(cs).padStart(2, "0")}]`;
    }

    async function fetchLyrics(id, clip) {
        const md = (clip && clip.metadata) || {};
        const fallback = (md.infill_lyrics || md.prompt || "").trim();
        let plain = fallback;
        let lrc = "";
        const token = readCookie("__session");
        if (!token) return { plain, lrc };

        try {
            const controller = typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : null;
            const res = await fetch(`${API_BASE}/gen/${encodeURIComponent(id)}/aligned_lyrics/v2`, {
                credentials: "include",
                headers: { Authorization: "Bearer " + token, accept: "application/json" },
                signal: controller || undefined,
            });
            if (!res.ok) return { plain, lrc };
            const data = await res.json();
            const lines = Array.isArray(data && data.aligned_lyrics) ? data.aligned_lyrics : null;
            if (!lines || !lines.length) return { plain, lrc };

            const plainOut = [];
            let lastSection = null;
            for (const line of lines) {
                if (!line || typeof line.text !== "string") continue;
                if (line.section && line.section !== lastSection) {
                    if (plainOut.length) plainOut.push("");
                    plainOut.push(`[${line.section}]`);
                    lastSection = line.section;
                }
                plainOut.push(line.text);
            }
            if (plainOut.length) plain = plainOut.join("\n");

            const title = (clip && clip.title) || "";
            const artist = (clip && clip.display_name) || "";
            const lrcOut = [];
            if (title) lrcOut.push(`[ti:${title}]`);
            if (artist) lrcOut.push(`[ar:${artist}]`);
            lrcOut.push("[by:Suno]");
            for (const line of lines) {
                if (line && typeof line.start_s === "number" && typeof line.text === "string") {
                    lrcOut.push(`${lrcTimestamp(line.start_s)}${line.text.replace(/\r?\n/g, " ")}`);
                }
            }
            if (lrcOut.length > 3) lrc = lrcOut.join("\n");
        } catch (err) {
            console.warn("[Suno DL] Aligned lyrics unavailable:", err);
        }
        return { plain, lrc };
    }

    function sniffImage(header, contentType) {
        if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) return "image/jpeg";
        if (header.length >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) return "image/png";
        const ct = (contentType || "").toLowerCase();
        if (ct.startsWith("image/jpeg") || ct.startsWith("image/jpg")) return "image/jpeg";
        if (ct.startsWith("image/png")) return "image/png";
        return "";
    }

    async function fetchCover(clip, song) {
        const urls = [];
        if (clip && clip.image_large_url) urls.push(clip.image_large_url);
        if (clip && clip.image_url) urls.push(clip.image_url);
        const md = navigator.mediaSession && navigator.mediaSession.metadata;
        if (md && Array.isArray(md.artwork)) {
            for (let i = md.artwork.length - 1; i >= 0; i--) {
                if (md.artwork[i] && md.artwork[i].src) urls.push(md.artwork[i].src);
            }
        }
        const seen = new Set();
        for (const url of urls) {
            if (!url || seen.has(url)) continue;
            seen.add(url);
            try {
                const res = await fetch(url, { credentials: "omit" });
                if (!res.ok) continue;
                const bytes = new Uint8Array(await res.arrayBuffer());
                const mime = sniffImage(bytes.slice(0, 12), res.headers.get("content-type"));
                if (mime && bytes.length > 100) return { bytes, mime };
            } catch (err) {
                console.warn("[Suno DL] Could not fetch cover image:", err);
            }
        }
        return null;
    }

    async function collectMetadata(song, clip) {
        const md = (clip && clip.metadata) || {};
        const displayTags = displayTagsOf(clip);
        let album = song.album || "";
        if (!album && clip && Array.isArray(clip.albums) && clip.albums[0]) {
            const first = clip.albums[0];
            album = typeof first === "string" ? first : first.name || first.title || "";
        }

        const [lyrics, cover] = await Promise.all([fetchLyrics(song.id, clip), fetchCover(clip, song)]);

        const title = (clip && clip.title) || song.title || "";
        const artist = (clip && clip.display_name) || song.artist || "";
        const model = [clip && clip.model_name, clip && clip.major_model_version].filter(Boolean).join(" / ");
        const comment = [
            md.tags ? `Style: ${md.tags}` : "",
            displayTags ? `Tags: ${displayTags}` : "",
            artist ? `Artist: ${artist}${clip && clip.handle ? ` (@${clip.handle})` : ""}` : "",
            model ? `Model: ${model}` : "",
            clip && clip.created_at ? `Created: ${clip.created_at}` : "",
            `Source: https://suno.com/song/${song.id}`,
            clip ? `Plays: ${clip.play_count ?? 0}, Likes: ${clip.upvote_count ?? 0}` : "",
        ]
            .filter(Boolean)
            .join("\n");

        return {
            id: song.id,
            title,
            artist,
            album,
            albumArtist: artist,
            date: (clip && clip.created_at) || "",
            genre: displayTags,
            comment,
            style: md.tags || "",
            lyrics: lyrics.plain,
            lrc: lyrics.lrc,
            cover,
            clipJson: clip ? JSON.stringify(clip) : "",
            model,
            handle: (clip && clip.handle) || "",
        };
    }

    // ---------- MP4 / M4A metadata embedding ----------

    const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "mvex"]);
    const MP4_ZERO4 = new Uint8Array(4);
    const MP4_HDLR = Uint8Array.from("0000002168646c7200000000000000006d6469726170706c000000000000000000".match(/../g).map((h) => parseInt(h, 16)));

    function mp4TypeKey(s) {
        if (s === "covr") return asciiBytes("covr");
        if (s.charCodeAt(0) === 0xa9) return concatBytes(new Uint8Array([0xa9]), asciiBytes(s.slice(1)));
        return asciiBytes(s);
    }

    function mp4Box(type, ...payloads) {
        const payload = concatBytes(...payloads.map((p) => (p instanceof Uint8Array ? p : asciiBytes(p))));
        return concatBytes(u32Bytes(8 + payload.length), typeof type === "string" ? asciiBytes(type) : type, payload);
    }

    function mp4DataBox(typeCode, bytes) {
        return mp4Box("data", u32Bytes(typeCode), MP4_ZERO4, bytes);
    }

    function mp4TextItem(keyName, value) {
        if (!value) return null;
        return mp4Box(mp4TypeKey(keyName), mp4DataBox(1, new TextEncoder().encode(String(value))));
    }

    function mp4FreeformItem(name, value) {
        if (!value) return null;
        return mp4Box(
            "----",
            mp4Box("mean", MP4_ZERO4, asciiBytes("com.apple.iTunes")),
            mp4Box("name", MP4_ZERO4, asciiBytes(name)),
            mp4DataBox(1, new TextEncoder().encode(String(value))),
        );
    }

    function mp4CoverItem(cover) {
        if (!cover || !cover.bytes || !cover.bytes.length) return null;
        const code = cover.mime === "image/png" ? 14 : 13;
        return mp4Box("covr", mp4DataBox(code, cover.bytes));
    }

    function mp4ReadHeader(buf, off) {
        const remaining = buf.length - off;
        if (remaining < 8) return null;
        const dv = new DataView(buf.buffer, buf.byteOffset + off, Math.min(16, remaining));
        const raw = dv.getUint32(0);
        let size = raw;
        let header = 8;
        if (raw === 1) {
            if (remaining < 16) return null;
            size = Number(dv.getBigUint64(8));
            header = 16;
        } else if (raw === 0) {
            size = remaining;
        }
        return { size, header };
    }

    function mp4TypeAt(buf, off) {
        return String.fromCharCode(buf[off + 4], buf[off + 5], buf[off + 6], buf[off + 7]);
    }

    function mp4Scan(buf, start, end) {
        const boxes = [];
        let off = start;
        while (off + 8 <= end) {
            const h = mp4ReadHeader(buf, off);
            if (!h || h.size < h.header || off + h.size > end) throw new Error(`Invalid MP4 box at ${off}`);
            boxes.push({
                type: mp4TypeAt(buf, off),
                start: off,
                size: h.size,
                header: h.header,
                end: off + h.size,
                contentStart: off + h.header,
            });
            off += h.size;
        }
        return boxes;
    }

    function mp4PatchChunkOffsets(out, start, end, threshold, delta) {
        if (!delta) return;
        let off = start;
        while (off + 8 <= end) {
            const h = mp4ReadHeader(out, off);
            if (!h || h.size < h.header || off + h.size > end) throw new Error(`Invalid MP4 box while patching at ${off}`);
            const type = mp4TypeAt(out, off);
            if (type === "stco") {
                const count = new DataView(out.buffer, out.byteOffset + off + 12, 4).getUint32(0);
                const dv = new DataView(out.buffer, out.byteOffset + off + 16, count * 4);
                for (let i = 0; i < count; i++) {
                    const val = dv.getUint32(i * 4);
                    if (val >= threshold) dv.setUint32(i * 4, val + delta);
                }
            } else if (type === "co64") {
                const count = new DataView(out.buffer, out.byteOffset + off + 12, 4).getUint32(0);
                const dv = new DataView(out.buffer, out.byteOffset + off + 16, count * 8);
                for (let i = 0; i < count; i++) {
                    const val = dv.getBigUint64(i * 8);
                    if (val >= BigInt(threshold)) dv.setBigUint64(i * 8, val + BigInt(delta));
                }
            } else if (MP4_CONTAINERS.has(type)) {
                mp4PatchChunkOffsets(out, off + h.header, off + h.size, threshold, delta);
            }
            off += h.size;
        }
    }

    function embedM4aMetadata(input, meta) {
        const enc = new TextEncoder();
        const items = [
            mp4TextItem("©nam", meta.title),
            mp4TextItem("©ART", meta.artist),
            mp4TextItem("aART", meta.albumArtist),
            mp4TextItem("©alb", meta.album),
            mp4TextItem("©day", meta.date ? String(meta.date).slice(0, 10) : ""),
            mp4TextItem("©gen", meta.genre),
            mp4TextItem("©cmt", meta.comment),
            mp4TextItem("ldes", meta.style),
            mp4TextItem("©lyr", meta.lyrics),
            mp4TextItem("©too", meta.model ? `Suno / ${meta.model}` : "Suno"),
            mp4CoverItem(meta.cover),
            mp4FreeformItem("SUNO_ID", meta.id),
            mp4FreeformItem("SUNO_URL", `https://suno.com/song/${meta.id}`),
            mp4FreeformItem("SUNO_MODEL", meta.model),
            mp4FreeformItem("SUNO_TAGS", meta.genre),
            mp4FreeformItem("SUNO_STYLE", meta.style),
            mp4FreeformItem("SUNO_CREATED", meta.date),
            mp4FreeformItem("SUNO_LRC", meta.lrc),
            mp4FreeformItem("SUNO_JSON", meta.clipJson),
        ].filter(Boolean);

        const ilst = mp4Box("ilst", ...items);
        const metaBox = mp4Box("meta", MP4_ZERO4, MP4_HDLR, ilst);
        const newUdta = mp4Box("udta", metaBox);

        const top = mp4Scan(input, 0, input.length);
        const ftyp = top.find((b) => b.type === "ftyp");
        const moov = top.find((b) => b.type === "moov");
        if (!ftyp || !moov) throw new Error("Decrypted audio is not an MP4/M4A file");

        const moovChildren = mp4Scan(input, moov.contentStart, moov.end);
        const oldUdta = moovChildren.find((b) => b.type === "udta");
        const replaceStart = oldUdta ? oldUdta.start : moov.end;
        const replaceEnd = oldUdta ? oldUdta.end : moov.end;
        const delta = newUdta.length - (replaceEnd - replaceStart);

        const out = new Uint8Array(input.length + delta);
        out.set(input.subarray(0, replaceStart), 0);
        out.set(newUdta, replaceStart);
        out.set(input.subarray(replaceEnd), replaceStart + newUdta.length);

        new DataView(out.buffer, out.byteOffset + moov.start, 4).setUint32(0, moov.size + delta);
        mp4PatchChunkOffsets(out, moov.contentStart, moov.start + moov.size + delta, replaceEnd, delta);
        return out;
    }

    // ---------- MP3 ID3v2.4 metadata embedding ----------

    function id3Syncsafe(n) {
        return new Uint8Array([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
    }

    function id3Frame(id, payload) {
        return concatBytes(asciiBytes(id), id3Syncsafe(payload.length), new Uint8Array([0, 0]), payload);
    }

    function id3Text(id, value) {
        if (!value) return null;
        return id3Frame(id, concatBytes(new Uint8Array([3]), new TextEncoder().encode(String(value))));
    }

    function id3Txxx(name, value) {
        if (!value) return null;
        return id3Frame(
            "TXXX",
            concatBytes(new Uint8Array([3]), new TextEncoder().encode(name), new Uint8Array([0]), new TextEncoder().encode(String(value))),
        );
    }

    function id3Comm(text) {
        if (!text) return null;
        return id3Frame("COMM", concatBytes(new Uint8Array([3]), asciiBytes("eng"), new Uint8Array([0]), new TextEncoder().encode(text)));
    }

    function id3Uslt(text) {
        if (!text) return null;
        return id3Frame("USLT", concatBytes(new Uint8Array([3]), asciiBytes("eng"), new Uint8Array([0]), new TextEncoder().encode(text)));
    }

    function id3Apic(cover) {
        if (!cover || !cover.bytes || !cover.bytes.length) return null;
        return id3Frame("APIC", concatBytes(new Uint8Array([0]), asciiBytes(cover.mime || "image/jpeg"), new Uint8Array([0, 3, 0]), cover.bytes));
    }

    function embedId3Metadata(input, meta) {
        const frames = [
            id3Text("TIT2", meta.title),
            id3Text("TPE1", meta.artist),
            id3Text("TPE2", meta.albumArtist),
            id3Text("TALB", meta.album),
            id3Text("TDRC", meta.date ? String(meta.date).slice(0, 10) : ""),
            id3Text("TCON", meta.genre),
            id3Text("TIT1", "Suno"),
            id3Comm(meta.comment),
            id3Uslt(meta.lyrics),
            id3Apic(meta.cover),
            id3Txxx("SUNO_ID", meta.id),
            id3Txxx("SUNO_URL", `https://suno.com/song/${meta.id}`),
            id3Txxx("SUNO_MODEL", meta.model),
            id3Txxx("SUNO_TAGS", meta.genre),
            id3Txxx("SUNO_STYLE", meta.style),
            id3Txxx("SUNO_CREATED", meta.date),
            id3Txxx("SUNO_LRC", meta.lrc),
            id3Txxx("SUNO_JSON", meta.clipJson),
        ].filter(Boolean);
        const body = concatBytes(...frames);
        const tag = concatBytes(asciiBytes("ID3"), new Uint8Array([4, 0, 0]), id3Syncsafe(body.length), body);
        return concatBytes(tag, input);
    }

    // ---------- Download ----------

    function sniffContainer(head) {
        if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
            return { ext: "webm", type: "audio/webm" };
        }
        if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) {
            return { ext: "m4a", type: "audio/mp4" };
        }
        return null;
    }

    function extensionForPlainItem(item) {
        const ct = (item.content_type || "").toLowerCase();
        if (ct === "webm-opus" || ct === "audio/webm") return { ext: "webm", type: "audio/webm" };
        if (ct === "mp3" || ct === "audio/mpeg") return { ext: "mp3", type: "audio/mpeg" };
        if (ct === "m4a-opus" || ct === "audio/mp4" || ct === "m4a") return { ext: "m4a", type: "audio/mp4" };
        try {
            const path = new URL(item.url, location.href).pathname.toLowerCase();
            if (path.endsWith(".webm")) return { ext: "webm", type: "audio/webm" };
            if (path.endsWith(".mp3")) return { ext: "mp3", type: "audio/mpeg" };
            if (path.endsWith(".m4a") || path.endsWith(".mp4")) return { ext: "m4a", type: "audio/mp4" };
        } catch {}
        return { ext: "mp3", type: "audio/mpeg" };
    }

    function applyMetadata(bytes, container, meta) {
        try {
            if (container.ext === "m4a") return embedM4aMetadata(bytes, meta);
            if (container.ext === "mp3") return embedId3Metadata(bytes, meta);
        } catch (err) {
            console.warn("[Suno DL] Could not embed metadata:", err);
        }
        return bytes;
    }

    function saveBlob(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    async function downloadEncrypted(song, item, clip) {
        const metaPromise = clip ? collectMetadata(song, clip) : Promise.resolve(null);

        setButtonLabel("⬇ Fetching key…");
        const rights = await getRights(song.id);
        const { key, iv } = await unwrapRights(rights, song.id);

        setButtonLabel("⬇ Downloading…");
        const res = await fetch(item.url, { credentials: "omit" });
        if (!res.ok || !res.body) throw new Error(`Audio download failed (${res.status})`);
        const total = Number(res.headers.get("content-length")) || 0;

        const reader = res.body.pipeThrough(makeDecryptStream(key, iv)).getReader();
        const chunks = [];
        let loaded = 0;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || !value.byteLength) continue;
            chunks.push(value);
            loaded += value.byteLength;
            if (total > 0) {
                setButtonLabel(`⬇ Decrypting… ${Math.min(99, Math.round((loaded / total) * 100))}%`);
            } else {
                setButtonLabel(`⬇ Decrypting… ${(loaded / 1048576).toFixed(1)} MB`);
            }
        }

        setButtonLabel("⬇ Tagging…");
        let bytes = new Uint8Array(loaded);
        {
            let off = 0;
            for (const c of chunks) {
                bytes.set(c, off);
                off += c.byteLength;
            }
        }
        const head = bytes.slice(0, 16);
        const container = sniffContainer(head) || {
            ext: item.content_type === "webm-opus" ? "webm" : "m4a",
            type: item.content_type === "webm-opus" ? "audio/webm" : "audio/mp4",
        };
        const meta = metaPromise ? await metaPromise : null;
        if (meta) bytes = applyMetadata(bytes, container, meta);

        const blob = new Blob([bytes], { type: container.type });
        const filename = makeFilename(meta ? meta.artist : song.artist, meta ? meta.title : song.title, container.ext);
        saveBlob(blob, filename);
        return { filename, bytes: blob.size };
    }

    async function downloadPlain(song, item, clip) {
        const metaPromise = clip ? collectMetadata(song, clip) : Promise.resolve(null);
        setButtonLabel("⬇ Downloading…");
        const res = await fetch(item.url, { credentials: "omit" });
        if (!res.ok) throw new Error(`Audio download failed (${res.status})`);
        const total = Number(res.headers.get("content-length")) || 0;
        let bytes;
        if (res.body && total > 2 * 1048576) {
            const reader = res.body.getReader();
            const chunks = [];
            let loaded = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || !value.byteLength) continue;
                chunks.push(value);
                loaded += value.byteLength;
                if (total > 0) setButtonLabel(`⬇ Downloading… ${Math.min(99, Math.round((loaded / total) * 100))}%`);
            }
            bytes = new Uint8Array(loaded);
            let off = 0;
            for (const c of chunks) {
                bytes.set(c, off);
                off += c.byteLength;
            }
        } else {
            bytes = new Uint8Array(await res.arrayBuffer());
        }

        setButtonLabel("⬇ Tagging…");
        const head = bytes.slice(0, 16);
        const container = sniffContainer(head) || extensionForPlainItem(item);
        const meta = metaPromise ? await metaPromise : null;
        if (meta) bytes = applyMetadata(bytes, container, meta);

        const blob = new Blob([bytes], { type: container.type });
        const filename = makeFilename(meta ? meta.artist : song.artist, meta ? meta.title : song.title, container.ext);
        saveBlob(blob, filename);
        return { filename, bytes: blob.size };
    }

    async function downloadCurrentSong() {
        if (downloading) return null;

        setBusy(true);
        setButtonLabel("⬇ Finding song…");
        try {
            const resolved = await resolveCurrentSong();
            if (!resolved) {
                setButtonLabel("⬇ Download song");
                showToast("No song found. Start playing a song first.", 6000);
                return null;
            }
            const { song, clip } = resolved;

            setButtonLabel("⬇ Fetching song…");
            let media = clip ? pickMedia(clip) : null;
            if (!media && !clip) {
                // Fallback to the known encrypted clip URL pattern if metadata API is unavailable.
                media = {
                    item: { url: `https://d2lwuy8qc234o3.cloudfront.net/1/clip/${song.id}.m4a`, content_type: "m4a-opus" },
                    encrypted: true,
                };
            }
            if (!media) throw new Error("No downloadable audio source found for this song.");

            const result = media.encrypted ? await downloadEncrypted(song, media.item, clip) : await downloadPlain(song, media.item, clip);

            setButtonLabel("⬇ Download song");
            showToast(`Downloaded ${result.filename}`, 4000);
            return result;
        } catch (err) {
            console.error("[Suno DL]", err);
            setButtonLabel("⬇ Download song");
            showToast("Download failed: " + (err && err.message ? err.message : String(err)), 9000);
            return null;
        } finally {
            setBusy(false);
        }
    }

    // ---------- Mount ----------

    function mount() {
        if (!document.getElementById("suno-dl-btn")) {
            document.body.appendChild(btn);
            document.body.appendChild(toast);
        }
        window.addEventListener("keydown", (e) => {
            if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.code === "KeyD" && !e.repeat) {
                e.preventDefault();
                downloadCurrentSong();
            }
        });
    }

    if (document.body) mount();
    else window.addEventListener("DOMContentLoaded", mount, { once: true });
})();
