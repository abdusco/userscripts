// ==UserScript==
// @name         Civitai Masonry Feed - Ultra Edition v4.26
// @namespace    http://tampermonkey.net/
// @version      4.27
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/civit.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/civit.js
// @description  Restored Cursor Persistence + Scoped UI + Persistent Filter
// @author       Assistant
// @match        https://civitai.com/*
// @match        https://civitai.red/*
// @match        https://civitai.green/*
// @grant        GM_listValues
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function () {
    "use strict";

    if (window.top !== window.self) return;

    // Re-init guard / cleanup for SPA or duplicate injections
    const existingRoots = document.querySelectorAll(".zzzp-civit-ui");
    if (existingRoots.length) {
        existingRoots.forEach((el) => el.remove());
    }
    const existingStyle = document.getElementById("zzzp-civit-style");
    if (existingStyle) existingStyle.remove();
    const existingHeaderToggle = document.getElementById("zzzp-header-toggle-btn");
    if (existingHeaderToggle) existingHeaderToggle.remove();
    if (window.__zzzpHeaderInterval) {
        try {
            clearInterval(window.__zzzpHeaderInterval);
        } catch (_) {}
        window.__zzzpHeaderInterval = null;
    }

    const CONFIG = { columnWidth: 320, gap: 16, thumbWidth: 450, thumbQuality: 70, zoomFormat: "webp" };

    let isEnabled = false;
    let isFetching = false;
    let filterActive = localStorage.getItem("zzzp_filter") !== "false";
    let followedOnly = localStorage.getItem("zzzp_followed_only") === "true";
    let sortOrder = localStorage.getItem("zzzp_sort_order") || "Newest";
    let hiddenTagIds = [];
    let currentCursor = null;
    let activeCursor = null;
    let cursorStack = [];
    let itemsData = [];
    let currentIndex = -1;
    let zoomActive = false;
    let timelineTotalCount = null;
    let timelineMaxPage = null;
    let timelineCurrentPage = 0;
    let timelineKey = null;

    class Spinner {
        /**
         * @param {*} options
         * @returns {function Object() {
    [native code]
}}
         */
        constructor({ el, onMessage } = {}) {
            this.el = el;
            this.onMessage = onMessage;
            this.pending = 0;
        }

        /**
         * @param {*} options
         * @returns {Promise<*>}
         */
        async spin(taskOrPromise, { message } = {}) {
            this.pending += 1;
            this.el.classList.remove("zzzp-hidden");
            if (message && this.onMessage) this.onMessage(message);

            try {
                if (typeof taskOrPromise === "function") {
                    return await taskOrPromise();
                }
                return await taskOrPromise;
            } finally {
                this.pending = Math.max(0, this.pending - 1);
                if (this.pending === 0) this.el.classList.add("zzzp-hidden");
            }
        }
    }

    // --- 1. ROUTE + PERSISTENCE ENGINE ---
    /**
     * @returns {object}
     */
    function getPageContext() {
        const path = window.location.pathname;
        const search = new URLSearchParams(window.location.search);

        /**
         * @returns {number[]}
         */
        const parseTagIds = () => {
            const values = [...search.getAll("tag"), ...search.getAll("tags")]
                .flatMap((v) => String(v).split(","))
                .map((v) => v.trim())
                .filter(Boolean)
                .map((v) => Number(v))
                .filter(Number.isInteger);
            return [...new Set(values)];
        };

        const modelVersionId = Number(search.get("modelVersionId")) || undefined;
        const tagIds = parseTagIds();

        if (/^\/user\/[^/]+(?:\/|$)/.test(path)) {
            const username = path.split("/")[2];
            return {
                supported: true,
                pageType: "user-images",
                input: { username, userId: undefined },
                queryTagIds: tagIds,
                modelVersionId,
            };
        }

        if (/^\/images\/?$/.test(path)) {
            return {
                supported: true,
                pageType: "images",
                input: {},
                queryTagIds: tagIds,
                modelVersionId,
            };
        }

        if (/^\/models\/\d+/.test(path)) {
            const modelId = Number(path.split("/")[2]) || undefined;
            return {
                supported: true,
                pageType: "model",
                input: { modelId },
                queryTagIds: tagIds,
                modelVersionId,
            };
        }

        return {
            supported: false,
            pageType: "unsupported",
            input: {},
            queryTagIds: tagIds,
            modelVersionId,
        };
    }

    /**
     * @returns {string}
     */
    const getStorageKey = () => {
        const ctx = getPageContext();
        return `zzzp_state_${window.location.pathname}${window.location.search}|${ctx.pageType}`;
    };

    /**
     * @returns {void}
     */
    const saveState = () => {
        localStorage.setItem(
            getStorageKey(),
            JSON.stringify({
                activeCursor,
                cursorStack,
            }),
        );
    };

    /**
     * @returns {boolean}
     */
    const loadState = () => {
        const saved = localStorage.getItem(getStorageKey());
        if (saved) {
            const parsed = JSON.parse(saved);
            currentCursor = parsed.activeCursor;
            cursorStack = parsed.cursorStack || [];
            return true;
        }
        return false;
    };

    // --- 2. TAG & MASONRY ENGINE ---
    let devalueParsePromise = null;
    /**
     * @returns {Promise<Function>}
     */
    const getDevalueParse = () => {
        if (!devalueParsePromise) {
            devalueParsePromise = import("https://esm.sh/devalue").then((mod) => mod.parse);
        }
        return devalueParsePromise;
    };

    // civitai's tRPC responses come back either as the usual superjson
    // `{ json: ... }` envelope, or (e.g. image.getInfinite) as a devalue-flattened
    // string with backreferences, to dedupe repeated values across large lists.
    /**
     * @param {*} node
     * @returns {Promise<*>}
     */
    const parseTrpcNode = async (node) => {
        const raw = node?.result?.data;
        if (raw && typeof raw === "object") return raw.json;
        if (typeof raw === "string") {
            try {
                const parse = await getDevalueParse();
                return parse(raw);
            } catch (e) {
                console.error("devalue parse failed", e);
                return null;
            }
        }
        return undefined;
    };

    /**
     * @returns {Promise<void>}
     */
    async function updateHiddenTags() {
        /**
         * @param {string} proc
         * @returns {Promise<*>}
         */
        const fetchTrpc = async (proc) => {
            const input = encodeURIComponent(JSON.stringify({ json: { authed: true } }));
            const r = await fetch(`/api/trpc/${proc}?input=${input}`, { credentials: "include" });
            const body = await r.json();
            const node = Array.isArray(body) ? body[0] : body;
            return await parseTrpcNode(node);
        };
        try {
            const [settings, pref, addons] = await Promise.all([
                fetch("/api/user/settings", { credentials: "include" }).then((r) => r.json()),
                fetchTrpc("hiddenPreferences.getHidden"),
                fetchTrpc("system.getBrowsingSettingAddons"),
            ]);
            const bLevel = settings?.settings?.browsingLevel || 1;
            const isMod = !!settings?.session?.user?.isModerator;
            const disableHidden = (document.cookie.match(/(?:^|; )disableHidden=([^;]*)/) || [])[1] === "true";
            const userH = (pref?.hiddenTags || []).filter((t) => t.hidden).map((t) => t.id);
            const sysH = isMod
                ? []
                : (addons || [])
                      .filter((rule) => {
                          const mask = (rule.nsfwLevels || []).reduce((a, b) => a | b, 0);
                          if (rule.type === "some") return (bLevel & mask) !== 0;
                          if (rule.type === "all") return (bLevel & mask) === mask;
                          return (bLevel & mask) === 0;
                      })
                      .flatMap((r) => r.excludedTagIds || []);
            hiddenTagIds = [...new Set([...(disableHidden ? [] : userH), ...sysH])];
        } catch (e) {
            console.error("Filter failed", e);
        }
    }

    /**
     * @returns {void}
     */
    function layoutMasonry() {
        if (!isEnabled || !grid.offsetWidth) return;
        const colCount = Math.max(1, Math.floor(grid.offsetWidth / (CONFIG.columnWidth + CONFIG.gap)));
        const colHeights = new Array(colCount).fill(0);
        const colW = (grid.offsetWidth - CONFIG.gap * (colCount - 1)) / colCount;

        itemsData.forEach((card) => {
            const shortest = colHeights.indexOf(Math.min(...colHeights));
            card.style.width = `${colW}px`;
            card.style.transform = `translate3d(${shortest * (colW + CONFIG.gap)}px, ${colHeights[shortest]}px, 0)`;
            colHeights[shortest] += card.offsetHeight + CONFIG.gap;
        });
        grid.style.height = `${Math.max(...colHeights)}px`;
    }

    // --- 3. UI CONSTRUCTION ---
    const wrapper = document.createElement("div");
    wrapper.className = "zzzp-civit-ui zzzp-hidden";

    const overlay = document.createElement("div");
    overlay.className = "zzzp-overlay";

    const navBar = document.createElement("div");
    navBar.className = "zzzp-nav";

    const leftGroup = document.createElement("div");
    leftGroup.className = "zzzp-nav-group";
    const rightGroup = document.createElement("div");
    rightGroup.className = "zzzp-nav-group";

    const startBtn = document.createElement("button");
    startBtn.innerText = "START (Alt+H)";
    startBtn.className = "zzzp-btn";
    const prevBtn = document.createElement("button");
    prevBtn.innerText = "PREV (Alt+K)";
    prevBtn.className = "zzzp-btn";
    const nextBtn = document.createElement("button");
    nextBtn.innerText = "NEXT (Alt+J)";
    nextBtn.className = "zzzp-btn";
    const loadingSpinner = document.createElement("span");
    loadingSpinner.className = "zzzp-spinner zzzp-hidden";
    const stats = document.createElement("span");
    stats.className = "zzzp-stats";

    const filterToggle = document.createElement("button");
    filterToggle.className = "zzzp-btn zzzp-filter-toggle";
    const followedToggle = document.createElement("button");
    followedToggle.className = "zzzp-btn zzzp-followed-toggle";
    const sortSelect = document.createElement("select");
    sortSelect.className = "zzzp-sort-select";
    const sortOptions = [
        { value: "Newest", label: "Newest" },
        { value: "Oldest", label: "Oldest" },
        { value: "Most Reactions", label: "Most Reacted" },
    ];
    for (const option of sortOptions) {
        const el = document.createElement("option");
        el.value = option.value;
        el.textContent = option.label;
        sortSelect.appendChild(el);
    }
    if (!sortOptions.some((x) => x.value === sortOrder)) sortOrder = "Newest";
    sortSelect.value = sortOrder;
    /**
     * @returns {void}
     */
    const updateFilterUI = () => {
        filterToggle.innerText = `FILTER: ${filterActive ? "ON" : "OFF"}`;
        filterToggle.classList.toggle("is-on", filterActive);
    };
    /**
     * @returns {void}
     */
    const updateFollowedUI = () => {
        const ctx = getPageContext();
        if (ctx.pageType !== "images") {
            followedToggle.classList.add("zzzp-hidden");
            return;
        }
        followedToggle.classList.remove("zzzp-hidden");
        followedToggle.innerText = `FOLLOWED: ${followedOnly ? "ON" : "OFF"}`;
        followedToggle.classList.toggle("is-on", followedOnly);
    };
    updateFilterUI();
    updateFollowedUI();

    const timelineWrap = document.createElement("div");
    timelineWrap.className = "zzzp-timeline";
    const timelineSlider = document.createElement("input");
    timelineSlider.className = "zzzp-timeline-slider";
    timelineSlider.type = "range";
    timelineSlider.min = "0";
    timelineSlider.max = "1000";
    timelineSlider.step = "1";
    timelineSlider.value = "1000";
    timelineSlider.disabled = true;
    const timelineLabel = document.createElement("span");
    timelineLabel.className = "zzzp-timeline-label";
    timelineLabel.textContent = "Timeline: --";
    timelineWrap.append(timelineSlider, timelineLabel);

    leftGroup.append(startBtn, prevBtn, nextBtn, loadingSpinner, stats);
    rightGroup.append(timelineWrap, sortSelect, followedToggle, filterToggle);
    navBar.append(leftGroup, rightGroup);

    const zoomDialog = document.createElement("dialog");
    zoomDialog.className = "zzzp-zoom-dialog";
    const zoomImg = document.createElement("img");
    zoomImg.className = "zzzp-zoom-image";
    zoomDialog.appendChild(zoomImg);

    const grid = document.createElement("div");
    grid.className = "zzzp-grid";

    const bottomPager = document.createElement("div");
    bottomPager.className = "zzzp-bottom-pager";
    const nextPageBottomBtn = document.createElement("button");
    nextPageBottomBtn.className = "zzzp-btn zzzp-next-page-bottom";
    nextPageBottomBtn.innerText = "NEXT PAGE (Alt+J)";
    const nextTenPagesBottomBtn = document.createElement("button");
    nextTenPagesBottomBtn.className = "zzzp-btn zzzp-next-page-plus-ten";
    nextTenPagesBottomBtn.innerText = "+10";
    nextTenPagesBottomBtn.title = "Jump forward 10 pages";
    bottomPager.append(nextPageBottomBtn, nextTenPagesBottomBtn);

    const topPager = document.createElement("div");
    topPager.className = "zzzp-top-pager";
    const prevTenPagesTopBtn = document.createElement("button");
    prevTenPagesTopBtn.className = "zzzp-btn zzzp-prev-page-minus-ten";
    prevTenPagesTopBtn.innerText = "-10";
    prevTenPagesTopBtn.title = "Jump back 10 pages";
    const prevPageTopBtn = document.createElement("button");
    prevPageTopBtn.className = "zzzp-btn zzzp-prev-page-top";
    prevPageTopBtn.innerText = "PREV PAGE (Alt+K)";
    topPager.append(prevTenPagesTopBtn, prevPageTopBtn);

    const PAGE_LIMIT = 100;

    /**
     * @returns {void}
     */
    const updatePagingUI = () => {
        const canLoadNext = !!currentCursor && !isFetching;
        const currentOffset = normalizeOffset(cursorToOffset(activeCursor) ?? 0);
        const canLoadPrevByOffset = currentOffset > 0;
        const canLoadPrev = !isFetching && (cursorStack.length > 0 || canLoadPrevByOffset);
        prevPageTopBtn.disabled = !canLoadPrev;
        prevPageTopBtn.classList.toggle("is-disabled", !canLoadPrev);
        prevTenPagesTopBtn.disabled = isFetching || currentOffset === 0;
        topPager.classList.toggle("is-disabled", !canLoadPrev);
        nextPageBottomBtn.disabled = !canLoadNext;
        nextPageBottomBtn.classList.toggle("is-disabled", !canLoadNext);
        const maxOffset = Number.isFinite(timelineMaxPage) ? normalizeOffset(timelineMaxPage * PAGE_LIMIT) : null;
        const canLoadNextTen = !isFetching && (maxOffset === null ? !!currentCursor : currentOffset < maxOffset);
        nextTenPagesBottomBtn.disabled = !canLoadNextTen;
        nextTenPagesBottomBtn.classList.toggle("is-disabled", !canLoadNextTen);
        bottomPager.classList.toggle("is-disabled", !canLoadNext);
    };

    /**
     * @param {string|null} cursor
     * @returns {number|null}
     */
    const cursorToOffset = (cursor) => {
        if (!cursor || typeof cursor !== "string") return null;
        const offset = Number(cursor.split("|")[0]);
        return Number.isFinite(offset) ? offset : null;
    };

    /**
     * @param {number} offset
     * @returns {number}
     */
    const normalizeOffset = (offset) => {
        if (!Number.isFinite(offset) || offset < 0) return 0;
        return Math.floor(offset / PAGE_LIMIT) * PAGE_LIMIT;
    };

    /**
     * @returns {number[]}
     */
    const getExcludedTagIds = () => (filterActive ? [...new Set(hiddenTagIds)] : []);

    /**
     * @param {*} options
     * @returns {object}
     */
    const buildImageInput = ({ ctx, cursor = null, sort = sortOrder, limit = PAGE_LIMIT }) => {
        const includeTags = [...new Set(ctx.queryTagIds || [])];
        const excludedTagIds = getExcludedTagIds();
        const input = {
            json: {
                limit,
                period: "AllTime",
                periodMode: "published",
                sort,
                types: ["image"],
                withMeta: false,
                browsingLevel: 31,
                fromPlatform: false,
                hideAutoResources: false,
                hideManualResources: false,
                notPublished: false,
                scheduled: false,
                hidden: false,
                followed: ctx.pageType === "images" ? followedOnly : false,
                remixesOnly: false,
                nonRemixesOnly: false,
                requiringMeta: false,
                poiOnly: false,
                minorOnly: false,
                disablePoi: true,
                disableMinor: true,
                include: ["cosmetics"],
                useIndex: true,
                authed: true,
                excludedTagIds,
                ...ctx.input,
            },
        };
        if (includeTags.length) input.json.tags = includeTags;
        if (ctx.modelVersionId) input.json.modelVersionId = ctx.modelVersionId;
        input.json.cursor = cursor || null;
        return cursor ? input : { ...input, meta: { values: { cursor: ["undefined"] } } };
    };

    /**
     * @param {*} options
     * @returns {Promise<*>}
     */
    const fetchImagePage = async ({ ctx, cursor = null, sort = sortOrder, limit = PAGE_LIMIT }) => {
        const trpcInput = buildImageInput({ ctx, cursor, sort, limit });
        const r = await fetch(`/api/trpc/image.getInfinite?input=${encodeURIComponent(JSON.stringify(trpcInput))}`, { credentials: "include" });
        const data = await r.json();
        const node = Array.isArray(data) ? data[0] : data;
        return (await parseTrpcNode(node)) || null;
    };

    /**
     * @param {*} ctx
     * @returns {Promise<number|null>}
     */
    const fetchUserImageCount = async (ctx) => {
        const username = ctx?.input?.username;
        if (!username) return null;
        const input = { json: { username, authed: true } };
        const r = await fetch(`/api/trpc/userProfile.overview?input=${encodeURIComponent(JSON.stringify(input))}`, { credentials: "include" });
        const data = await r.json();
        const node = Array.isArray(data) ? data[0] : data;
        const json = await parseTrpcNode(node);
        const count = json?.imageCount;
        return Number.isFinite(count) ? count : null;
    };

    /**
     * @param {*} ctx
     * @returns {string}
     */
    const getTimelineStorageKey = (ctx) => {
        const excluded = getExcludedTagIds().join(",");
        const includeTags = (ctx.queryTagIds || []).join(",");
        const followed = ctx.pageType === "images" ? (followedOnly ? "1" : "0") : "0";
        return `zzzp_timeline_${ctx.pageType}|${window.location.pathname}${window.location.search}|f:${filterActive ? 1 : 0}|fo:${followed}|tags:${includeTags}|mv:${ctx.modelVersionId || ""}|ex:${excluded}`;
    };

    /**
     * @returns {void}
     */
    const setTimelineLabel = () => {
        if (!Number.isFinite(timelineTotalCount) || !Number.isFinite(timelineMaxPage)) {
            timelineLabel.textContent = "Timeline: --";
            return;
        }
        timelineLabel.textContent = `Timeline: page ${timelineCurrentPage + 1}/${timelineMaxPage + 1} (${timelineTotalCount.toLocaleString()} images)`;
    };

    /**
     * @param {*} value
     * @returns {number}
     */
    const sliderValueToPage = (value) => {
        const raw = Number(value);
        if (!Number.isFinite(raw)) return 0;
        return Math.max(0, Math.min(Number.isFinite(timelineMaxPage) ? timelineMaxPage : 0, Math.floor(raw)));
    };

    /**
     * @param {*} ctx
     * @returns {Promise<void>}
     */
    const ensureTimelineBounds = async (ctx) => {
        if (ctx.pageType !== "user-images") {
            timelineSlider.disabled = true;
            timelineLabel.textContent = "Timeline: user pages only";
            timelineTotalCount = null;
            timelineMaxPage = null;
            timelineCurrentPage = 0;
            return;
        }

        const key = getTimelineStorageKey(ctx);
        if (timelineKey === key && Number.isFinite(timelineTotalCount) && Number.isFinite(timelineMaxPage)) {
            timelineSlider.disabled = false;
            return;
        }

        timelineSlider.disabled = true;
        timelineKey = key;
        timelineTotalCount = null;
        timelineMaxPage = null;
        timelineCurrentPage = Math.floor(normalizeOffset(cursorToOffset(activeCursor) ?? 0) / PAGE_LIMIT);
        setTimelineLabel();

        try {
            const cached = localStorage.getItem(key);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (Number.isFinite(parsed.totalCount) && parsed.totalCount >= 0) {
                    timelineTotalCount = parsed.totalCount;
                    timelineMaxPage = Math.max(0, Math.ceil(timelineTotalCount / PAGE_LIMIT) - 1);
                    timelineSlider.min = "0";
                    timelineSlider.max = String(timelineMaxPage);
                    timelineSlider.step = "1";
                    timelineSlider.value = String(Math.min(timelineCurrentPage, timelineMaxPage));
                    timelineSlider.disabled = false;
                    setTimelineLabel();
                    return;
                }
            }
        } catch (_) {}

        const total = await fetchUserImageCount(ctx);
        if (!Number.isFinite(total) || total < 0) return;

        timelineTotalCount = total;
        timelineMaxPage = Math.max(0, Math.ceil(timelineTotalCount / PAGE_LIMIT) - 1);
        timelineSlider.min = "0";
        timelineSlider.max = String(timelineMaxPage);
        timelineSlider.step = "1";
        timelineSlider.value = String(Math.min(timelineCurrentPage, timelineMaxPage));
        timelineSlider.disabled = false;
        setTimelineLabel();
        try {
            localStorage.setItem(key, JSON.stringify({ totalCount: timelineTotalCount }));
        } catch (_) {}
    };

    /**
     * @param {*} result
     * @returns {void}
     */
    const updateTimelineFromPage = (result) => {
        const offset = normalizeOffset(cursorToOffset(activeCursor) ?? 0);
        timelineCurrentPage = Math.floor(offset / PAGE_LIMIT);
        if (Number.isFinite(timelineMaxPage)) {
            timelineSlider.value = String(Math.max(0, Math.min(timelineMaxPage, timelineCurrentPage)));
        }
        setTimelineLabel();
    };

    /**
     * @param {number} targetPage
     * @returns {Promise<void>}
     */
    const jumpToPage = async (targetPage) => {
        if (!Number.isFinite(targetPage) || isFetching) return;
        const page = Math.max(0, Number.isFinite(timelineMaxPage) ? Math.min(timelineMaxPage, targetPage) : targetPage);
        const offset = normalizeOffset(page * PAGE_LIMIT);
        const targetCursor = offset === 0 ? null : `${offset}|0`;
        const previousCursor = activeCursor;
        if (previousCursor === targetCursor) return;
        cursorStack.push(previousCursor);
        currentCursor = targetCursor;
        activeCursor = null;
        await fetchImages(false);
    };

    /**
     * @returns {void}
     */
    const goToNextPage = () => {
        if (!currentCursor || isFetching) return;
        cursorStack.push(activeCursor);
        fetchImages();
    };

    /**
     * @returns {void}
     */
    const goToNextTenPages = () => {
        if (isFetching) return;
        const currentOffset = normalizeOffset(cursorToOffset(activeCursor) ?? 0);
        jumpToPage(currentOffset / PAGE_LIMIT + 10);
    };

    /**
     * @returns {void}
     */
    const goToPrevPage = () => {
        if (isFetching) return;
        if (cursorStack.length > 0) {
            currentCursor = cursorStack.pop();
            fetchImages();
            return;
        }

        const currentOffset = normalizeOffset(cursorToOffset(activeCursor) ?? 0);
        if (currentOffset <= 0) return;
        const prevOffset = normalizeOffset(currentOffset - PAGE_LIMIT);
        currentCursor = prevOffset === 0 ? null : `${prevOffset}|0`;
        activeCursor = null;
        fetchImages(false);
    };

    const spinner = new Spinner({
        el: loadingSpinner,
        onMessage: (message) => {
            stats.innerText = message;
        },
    });

    overlay.append(topPager, grid, bottomPager);
    wrapper.append(overlay, navBar, zoomDialog);
    document.body.append(wrapper);
    const imageDownloadIndicator = document.createElement("div");
    imageDownloadIndicator.className = "zzzp-civit-ui zzzp-image-download zzzp-hidden";
    imageDownloadIndicator.setAttribute("role", "status");
    imageDownloadIndicator.innerHTML = '<span class="zzzp-spinner"></span> Downloading';
    document.body.append(imageDownloadIndicator);
    const imageDownloadSpinner = new Spinner({ el: imageDownloadIndicator });

    // --- 4. DATA HANDLING ---
    /**
     * @param {boolean} reset
     * @returns {Promise<void>}
     */
    const fetchImages = async (reset = false) => {
        if (isFetching) return;
        const ctx = getPageContext();
        if (!ctx.supported) {
            stats.innerText = "Unsupported page";
            toast("Open this on /images, /user/:name, or /models/:id");
            return;
        }
        if (reset) {
            currentCursor = null;
            cursorStack = [];
            activeCursor = null;
        }
        isFetching = true;
        updatePagingUI();

        try {
            await spinner.spin(
                async () => {
                    await updateHiddenTags();
                    await ensureTimelineBounds(ctx);
                    const reqCursor = currentCursor;
                    const result = await fetchImagePage({ ctx, cursor: reqCursor, sort: sortOrder, limit: PAGE_LIMIT });

                    if (result?.items) {
                        activeCursor = reqCursor;
                        const items = filterActive
                            ? result.items.filter((item) => !(item.tagIds || []).some((id) => hiddenTagIds.includes(id)))
                            : result.items;

                        grid.innerHTML = "";
                        itemsData = [];
                        currentIndex = -1;
                        items.forEach((item) => {
                            const card = document.createElement("div");
                            card.className = "m-card";
                            card.dataset.id = String(item.id);
                            card.dataset.user = item.user?.username || "unknown";
                            card.dataset.date = (item.createdAt || "").split("T")[0];
                            card.dataset.hash = item.url;
                            const ratio = item.width > 0 && item.height > 0 ? `${item.width} / ${item.height}` : "1 / 1";
                            card.innerHTML = `<div class="m-card-inner" style="aspect-ratio:${ratio}"><a class="m-card-link" href="/images/${item.id}" target="_blank" rel="noopener noreferrer"><img src="https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${item.url}/anim=false,width=${CONFIG.thumbWidth},optimized=true/${item.id}.jpeg" loading="lazy" onload="this.parentElement.parentElement.classList.add('loaded'); this.dispatchEvent(new CustomEvent('re-layout', {bubbles: true}))"></a></div><button type="button" class="m-download-btn">Download</button>`;
                            grid.appendChild(card);
                            itemsData.push(card);
                        });
                        currentCursor = result.nextCursor;
                        saveState();
                        stats.innerText = `${ctx.pageType.toUpperCase()} | PAGE: ${Math.floor(normalizeOffset(cursorToOffset(activeCursor) ?? 0) / PAGE_LIMIT) + 1} (${items.length} items)`;
                        overlay.scrollTo({ top: 0, behavior: "auto" });
                        layoutMasonry();
                        updatePagingUI();
                        updateTimelineFromPage(result);
                    }
                },
                { message: "FETCHING..." },
            );
        } catch (e) {
            stats.innerText = "API ERROR";
        } finally {
            isFetching = false;
            updatePagingUI();
        }
    };

    // --- 5. UTILS & DOWNLOAD ---
    /**
     * @param {string} t
     * @returns {void}
     */
    const toast = (t) => {
        const el = document.createElement("div");
        el.textContent = t;
        el.className = "zzzp-toast";
        document.body.append(el);
        setTimeout(() => el.remove(), 3000);
    };

    const tagSearchDialog = document.createElement("dialog");
    tagSearchDialog.className = "zzzp-civit-ui zzzp-tag-search";
    tagSearchDialog.setAttribute("aria-label", "Search saved tags and models");
    const tagSearchInput = document.createElement("input");
    tagSearchInput.type = "search";
    tagSearchInput.placeholder = "Search saved tags and models";
    tagSearchInput.setAttribute("aria-label", "Search saved tags and models");
    const tagSearchResults = document.createElement("div");
    tagSearchResults.className = "zzzp-tag-search-results";
    tagSearchDialog.append(tagSearchInput, tagSearchResults);
    document.body.append(tagSearchDialog);
    tagSearchDialog.addEventListener("click", (e) => {
        const rect = tagSearchDialog.getBoundingClientRect();
        if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) {
            tagSearchDialog.close();
        }
    });
    /**
     * @returns {object}
     */
    const getSavedSearchItems = () => {
        const tags = {};
        const models = {};
        /**
         * @param {string} key
         * @param {*} value
         * @returns {void}
         */
        const addStoredValue = (key, value) => {
            if (typeof value === "string") {
                try {
                    value = JSON.parse(value);
                } catch (_) {
                    return;
                }
            }
            if (!value || typeof value !== "object") return;
            const knownTags = key === "knownTags" ? value : value.knownTags;
            if (knownTags && typeof knownTags === "object" && !Array.isArray(knownTags)) Object.assign(tags, knownTags);
            const knownModels = key === "knownModels" ? value : value.knownModels;
            if (knownModels && typeof knownModels === "object") Object.assign(models, knownModels);
        };
        for (const key of GM_listValues()) addStoredValue(key, GM_getValue(key));
        for (const key of Object.keys(localStorage)) {
            if (key === "knownTags" || key === "knownModels") addStoredValue(key, localStorage.getItem(key));
        }
        return { tags, models };
    };
    /**
     * @param {string} key
     * @param {unknown} value
     * @returns {string}
     */
    const modelVersionKey = (key, value) => String(
        value && typeof value === "object" ? (value.modelVersionId ?? value.versionId ?? value.id ?? key) : key,
    );

    /**
     * Remove matching entries from every storage shape read by getSavedSearchItems.
     * @param {string} versionId
     * @returns {void}
     */
    const removeSavedModel = (versionId) => {
        /**
         * @param {string} key
         * @param {unknown} raw
         * @param {(value: any) => void} save
         * @returns {void}
         */
        const removeFrom = (key, raw, save) => {
            const wasString = typeof raw === "string";
            let value = raw;
            if (wasString) {
                try { value = JSON.parse(raw); } catch (_) { return; }
            }
            if (!value || typeof value !== "object") return;
            const models = key === "knownModels" ? value : value.knownModels;
            if (!models || typeof models !== "object") return;
            let changed = false;
            for (const [entryKey, entry] of Object.entries(models)) {
                if (modelVersionKey(entryKey, entry) === versionId) {
                    delete models[entryKey];
                    changed = true;
                }
            }
            if (changed) save(wasString ? JSON.stringify(value) : value);
        };
        for (const key of GM_listValues()) removeFrom(key, GM_getValue(key), (value) => GM_setValue(key, value));
        for (const key of ["knownModels"]) {
            removeFrom(key, localStorage.getItem(key), (value) => localStorage.setItem(key, value));
        }
    };

    /** @returns {void} */
    const ensureModelFavoriteButton = () => {
        const ctx = getPageContext();
        const versionId = String(ctx.modelVersionId || "");
        const title = ctx.pageType === "model" && /^\d+$/.test(versionId) ? document.querySelector("h1") : null;
        let btn = document.getElementById("zzzp-model-favorite");
        if (!title) {
            btn?.remove();
            return;
        }
        if (!btn) {
            btn = document.createElement("button");
            btn.id = "zzzp-model-favorite";
            btn.type = "button";
            btn.addEventListener("click", () => {
                const current = getPageContext();
                const id = String(current.modelVersionId || "");
                const heading = document.querySelector("h1");
                if (current.pageType !== "model" || !/^\d+$/.test(id) || !heading) return;
                const saved = Object.entries(getSavedSearchItems().models).some(([key, value]) => modelVersionKey(key, value) === id);
                if (saved) removeSavedModel(id);
                else {
                    let models = GM_getValue("knownModels", {});
                    if (typeof models === "string") {
                        try { models = JSON.parse(models); } catch (_) { models = {}; }
                    }
                    if (!models || typeof models !== "object" || Array.isArray(models)) models = {};
                    models[id] = heading.textContent.trim();
                    GM_setValue("knownModels", models);
                }
                ensureModelFavoriteButton();
            });
        }
        if (title.nextElementSibling !== btn) title.after(btn);
        const saved = Object.entries(getSavedSearchItems().models).some(([key, value]) => modelVersionKey(key, value) === versionId);
        btn.textContent = saved ? "★ Favorited" : "☆ Favorite";
        btn.title = saved ? "Remove this version from saved models" : "Add this version to saved models";
        btn.setAttribute("aria-pressed", String(saved));
    };
    /**
     * @returns {void}
     */
    const renderSavedTags = () => {
        const query = tagSearchInput.value.trim().toLocaleLowerCase();
        const saved = getSavedSearchItems();
        const tags = Object.entries(saved.tags)
            .filter(([id, name]) => /^\d+$/.test(id) && typeof name === "string" && name.toLocaleLowerCase().includes(query))
            .sort((a, b) => a[1].localeCompare(b[1]));
        const tagLinks = tags.map(([id, name]) => {
                const link = document.createElement("a");
                const url = new URL(location.href);
                if (/^\/images\/\d+/.test(url.pathname)) url.pathname = "/images";
                url.searchParams.delete("tag");
                url.searchParams.set("tags", id);
                url.searchParams.delete("cursor");
                url.searchParams.delete("page");
                url.hash = name;
                link.href = url.href;
                link.textContent = name;
                return link;
            });
        const modelLinks = Object.entries(saved.models).flatMap(([key, value]) => {
            const model = typeof value === "string" ? { id: key, name: value } : value;
            if (!model || typeof model !== "object") return [];
            const versionId = model.modelVersionId ?? model.versionId ?? model.id ?? key;
            const name = model.name ?? model.title;
            if (!/^\d+$/.test(String(versionId)) || typeof name !== "string" || !name.toLocaleLowerCase().includes(query)) return [];
            const url = new URL(location.href);
            url.pathname = "/images";
            url.searchParams.set("modelVersionId", versionId);
            url.searchParams.delete("cursor");
            url.searchParams.delete("page");
            const link = document.createElement("a");
            link.href = url.href;
            link.textContent = name;
            return [link];
        });
        modelLinks.sort((a, b) => a.textContent.localeCompare(b.textContent));
        /**
         * @param {string} title
         * @param {HTMLAnchorElement[]} links
         * @returns {HTMLElement}
         */
        const makeSection = (title, links) => {
            const section = document.createElement("section");
            const heading = document.createElement("h2");
            heading.textContent = title;
            const pills = document.createElement("div");
            pills.className = "zzzp-search-pills";
            if (links.length) {
                pills.append(...links);
            } else {
                const empty = document.createElement("p");
                empty.textContent = query ? "No matches" : `No saved ${title.toLowerCase()}`;
                pills.append(empty);
            }
            section.append(heading, pills);
            return section;
        };
        tagSearchResults.replaceChildren(makeSection("Tags", tagLinks), makeSection("Models", modelLinks));
    };
    tagSearchInput.addEventListener("input", renderSavedTags);
    tagSearchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && tagSearchResults.querySelector("a")) {
            e.preventDefault();
            tagSearchResults.querySelector("a").click();
        } else if (e.key === "ArrowDown" && tagSearchResults.querySelector("a")) {
            e.preventDefault();
            tagSearchResults.querySelector("a").focus();
        }
    });

    /**
     * @param {number} size
     * @param {string} filename
     * @returns {Promise<boolean>}
     */
    const confirmLargeDownload = (size, filename) =>
        new Promise((resolve) => {
            const dialog = document.createElement("dialog");
            dialog.className = "zzzp-download-dialog";
            dialog.setAttribute("aria-label", "Download large image?");
            const message = document.createElement("p");
            message.textContent = `This image is ${(size / 1_000_000).toFixed(2)} MB (larger than 3 MB). Download ${filename}?`;
            const form = document.createElement("form");
            form.method = "dialog";
            const cancel = document.createElement("button");
            cancel.className = "zzzp-btn";
            cancel.value = "cancel";
            cancel.textContent = "Cancel";
            cancel.autofocus = true;
            const download = document.createElement("button");
            download.className = "zzzp-btn";
            download.value = "download";
            download.textContent = "Download";
            form.append(cancel, download);
            dialog.append(message, form);
            dialog.addEventListener(
                "close",
                () => {
                    resolve(dialog.returnValue === "download");
                    dialog.remove();
                },
                { once: true },
            );
            document.body.appendChild(dialog);
            dialog.showModal();
        });

    /**
     * @param {HTMLElement} cardOverride
     * @returns {Promise<void>}
     */
    const triggerDownload = async (cardOverride) => {
        const card = cardOverride || (isEnabled ? getActiveCard() : getImageViewCard());
        if (!card) return;
        const id = card.dataset.id.split(".")[0];
        await (isEnabled ? spinner : imageDownloadSpinner).spin(async () => {
            let user = card.dataset.user;
            let date = card.dataset.date;
            if (!user || user === "unknown" || !date || date === "unknown") {
                try {
                    const input = encodeURIComponent(JSON.stringify({ json: { id: Number(id) } }));
                    const response = await fetch(`/api/trpc/image.get?input=${input}`, { credentials: "include" });
                    if (!response.ok) throw new Error(`Image metadata failed: ${response.status}`);
                    const metadata = (await response.json())?.result?.data?.json;
                    user = metadata?.user?.username || user || "unknown";
                    date = metadata?.createdAt?.slice(0, 10) || date || "unknown";
                } catch (error) {
                    console.warn("Could not load image metadata", error);
                }
            }
            const res = await fetch(
                `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${card.dataset.hash}/format=jpeg,quality=90,optimized=true/${id}.jpeg`,
            );
            if (!res.ok) throw new Error(`Download failed: ${res.status}`);
            const blob = await res.blob();
            const extension =
                {
                    "image/jpeg": "jpeg",
                    "image/webp": "webp",
                    "image/png": "png",
                    "image/gif": "gif",
                    "image/avif": "avif",
                }[blob.type.split(";")[0].trim().toLowerCase()] || "jpeg";
            const fname = `AI -- @civitai -- by ${user || "unknown"} -- ${date || "unknown"}__${id}.${extension}`;
            if (blob.size > 3_000_000 && !(await confirmLargeDownload(blob.size, fname))) return;
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = fname;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
            toast(`Downloaded ${fname}`);
        });
    };

    /**
     * @returns {HTMLElement|null}
     */
    const getImageViewCard = () => {
        const id = location.pathname.match(/^\/images\/(\d+)/)?.[1];
        if (!id) return null;
        const scope = document.querySelector('[data-modal-content][role="dialog"]') || document.querySelector("main");
        if (!scope) return null;
        const img = [...scope.querySelectorAll('img[src*="image.civitai.com/"]')]
            .filter((el) => el.currentSrc.includes("/original=true/"))
            .map((el) => ({ el, rect: el.getBoundingClientRect() }))
            .filter(
                ({ rect }) =>
                    rect.width > 150 && rect.height > 150 && rect.left < innerWidth && rect.right > 0 && rect.top < innerHeight && rect.bottom > 0,
            )
            .sort((a, b) => {
                /**
                 * @param {DOMRect} rect
                 * @returns {number}
                 */
                const visibleArea = (rect) =>
                    Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0)) *
                    Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
                return visibleArea(b.rect) - visibleArea(a.rect);
            })[0]?.el;
        const hash = img?.currentSrc.match(/image\.civitai\.com\/[^/]+\/([^/]+)\//)?.[1];
        if (!hash) return null;
        const userLink = scope.querySelector('a[href*="/user/"]');
        const user = userLink?.getAttribute("href")?.match(/\/user\/([^/]+)/)?.[1] || "unknown";
        const date = scope.querySelector("time[datetime]")?.getAttribute("datetime")?.slice(0, 10) || "unknown";
        return { dataset: { id, hash, user, date } };
    };

    /**
     * @returns {HTMLElement|null}
     */
    const getHoveredFeedCard = () => {
        const item = document.querySelector("[data-masonry-item]:hover");
        const link = item?.querySelector('a[href^="/images/"]');
        const id = link?.getAttribute("href")?.match(/^\/images\/(\d+)/)?.[1];
        const img = link?.querySelector('img[src*="image.civitai.com/"]');
        const hash = (img?.currentSrc || img?.src)?.match(/image\.civitai\.com\/[^/]+\/([^/]+)\//)?.[1];
        if (!id || !hash) return null;
        const userLink = item.querySelector('a[href*="/user/"]');
        const user = userLink?.getAttribute("href")?.match(/\/user\/([^/]+)/)?.[1] || "unknown";
        const date = item.querySelector("time[datetime]")?.getAttribute("datetime")?.slice(0, 10) || "unknown";
        return { dataset: { id, hash, user, date } };
    };

    let altTapPending = false;
    const originalTagLinks = new WeakMap();
    /**
     * @returns {void}
     */
    const updateTagLinks = () => {
        const active = document.documentElement.classList.contains("zzzp-alt-tags") && /^\/images\/\d+/.test(location.pathname);
        for (const tag of document.querySelectorAll('a[data-activity="tag-click:image"]')) {
            if (!active) {
                if (originalTagLinks.has(tag)) {
                    tag.setAttribute("href", originalTagLinks.get(tag));
                    originalTagLinks.delete(tag);
                }
                continue;
            }
            const scope = tag.closest('[data-modal-content][role="dialog"]') || tag.closest("main") || document;
            const userLink = scope.querySelector('a[href*="/user/"][href*="/images"]') || scope.querySelector('a[href*="/user/"]');
            const username = userLink && new URL(userLink.href, location.href).pathname.match(/^\/user\/([^/]+)/)?.[1];
            const originalHref = originalTagLinks.get(tag) || tag.getAttribute("href");
            const tagParams = new URL(originalHref, location.href).searchParams;
            const tagId = tagParams.get("tags") || tagParams.get("tag");
            if (!username || !tagId) continue;
            const url = new URL(`/user/${username}/images`, location.href);
            url.searchParams.set("tags", tagId);
            if (!originalTagLinks.has(tag)) originalTagLinks.set(tag, originalHref);
            const href = url.pathname + url.search;
            if (tag.getAttribute("href") !== href) tag.setAttribute("href", href);
        }
    };
    new MutationObserver(updateTagLinks).observe(document.body, { childList: true, subtree: true });
    window.addEventListener("keyup", (e) => {
        if (e.key !== "Alt") return;
        if (altTapPending && /^\/images\/\d+/.test(location.pathname)) {
            document.documentElement.classList.toggle("zzzp-alt-tags");
            updateTagLinks();
        }
        altTapPending = false;
    });
    window.addEventListener("blur", () => {
        altTapPending = false;
    });
    document.addEventListener(
        "click",
        (e) => {
            altTapPending = false;
            if (!(e.target instanceof Element)) return;
            const tag = e.target.closest('a[data-activity="tag-click:image"]');
            if (tag && originalTagLinks.has(tag)) e.stopPropagation();
        },
        true,
    );

    /**
     * @param {string} hash
     * @param {string} id
     * @param {string} format
     * @returns {string}
     */
    const getOptimizedFullResUrl = (hash, id, format = CONFIG.zoomFormat) => {
        const ext = format === "webp" ? "webp" : "jpeg";
        return `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${hash}/format=${format},quality=90,optimized=true/${id}.${ext}`;
    };

    /**
     * @returns {void}
     */
    const closeZoom = () => {
        if (!zoomDialog.open) return;
        zoomDialog.close();
    };

    /**
     * @param {boolean} enabled
     * @returns {void}
     */
    const setOverlayEnabled = (enabled) => {
        isEnabled = !!enabled;
        wrapper.classList.toggle("zzzp-hidden", !isEnabled);
        if (!isEnabled) closeZoom();
        updateFollowedUI();
        updatePagingUI();
        ensureHeaderToggleButton();
        if (isEnabled && itemsData.length === 0) {
            loadState();
            fetchImages();
        }
    };

    /**
     * @returns {void}
     */
    const ensureHeaderToggleButton = () => {
        const logoEl = [...document.querySelectorAll('[class*="Logo"], header a[href="/"], [role="banner"] a[href="/"]')].find(
            (el) => el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0,
        );
        const pro = [...document.querySelectorAll('header a[href="/purchase/buzz"]')].find((el) => el.getBoundingClientRect().width > 0);
        const parent = pro?.parentElement || (logoEl?.closest("a") || logoEl)?.parentElement || document.body;

        let btn = document.getElementById("zzzp-header-toggle-btn");
        if (!btn) {
            btn = document.createElement("button");
            btn.id = "zzzp-header-toggle-btn";
            btn.type = "button";
            btn.className = "zzzp-header-toggle";
            btn.addEventListener("click", () => setOverlayEnabled(!isEnabled));
        }

        if (pro && pro.nextElementSibling !== btn) pro.after(btn);
        else if (!pro && btn.parentElement !== parent) parent.appendChild(btn);
        btn.textContent = isEnabled ? "Masonry ON" : "Masonry";
        btn.classList.toggle("is-on", isEnabled);
        btn.classList.toggle("zzzp-header-toggle-floating", parent === document.body);
    };

    /**
     * @returns {HTMLElement|null}
     */
    const getActiveCard = () => {
        const hovered = grid.querySelector(".m-card:hover");
        if (hovered) return hovered;
        if (itemsData[currentIndex]) return itemsData[currentIndex];
        return null;
    };

    /**
     * @returns {void}
     */
    const openActiveCardUserPage = () => {
        const card = getActiveCard();
        if (!card) return;
        const username = card.dataset.user;
        if (!username || username === "unknown") return;
        window.open(`/user/${encodeURIComponent(username)}/images`, "_blank", "noopener");
    };

    zoomDialog.addEventListener("close", () => {
        zoomActive = false;
    });

    zoomDialog.addEventListener("cancel", () => {
        zoomActive = false;
    });

    zoomDialog.addEventListener("click", (e) => {
        if (e.target === zoomDialog) closeZoom();
    });

    // --- 6. CONTROLS ---
    filterToggle.onclick = () => {
        filterActive = !filterActive;
        localStorage.setItem("zzzp_filter", filterActive);
        updateFilterUI();
        timelineKey = null;
        fetchImages(true);
    };

    followedToggle.onclick = () => {
        const ctx = getPageContext();
        if (ctx.pageType !== "images") return;
        followedOnly = !followedOnly;
        localStorage.setItem("zzzp_followed_only", followedOnly);
        updateFollowedUI();
        timelineKey = null;
        fetchImages(true);
    };

    sortSelect.onchange = () => {
        sortOrder = sortSelect.value;
        localStorage.setItem("zzzp_sort_order", sortOrder);
        timelineKey = null;
        fetchImages(true);
    };

    timelineSlider.oninput = () => {
        timelineCurrentPage = sliderValueToPage(timelineSlider.value);
        setTimelineLabel();
    };

    timelineSlider.onchange = () => {
        const page = sliderValueToPage(timelineSlider.value);
        jumpToPage(page);
    };

    startBtn.onclick = () => {
        fetchImages(true);
    };

    prevTenPagesTopBtn.onclick = (e) => {
        e.stopPropagation();
        jumpToPage(Math.floor(normalizeOffset(cursorToOffset(activeCursor) ?? 0) / PAGE_LIMIT) - 10);
    };
    topPager.onclick = (e) => {
        if (!e.target.closest(".zzzp-prev-page-minus-ten")) goToPrevPage();
    };
    nextTenPagesBottomBtn.onclick = (e) => {
        e.stopPropagation();
        goToNextTenPages();
    };
    bottomPager.onclick = (e) => {
        const target = e.target instanceof Element ? e.target : null;
        if (target && target.closest(".zzzp-next-page-plus-ten")) return;
        goToNextPage();
    };

    ensureHeaderToggleButton();
    ensureModelFavoriteButton();
    window.__zzzpHeaderInterval = setInterval(() => {
        ensureHeaderToggleButton();
        ensureModelFavoriteButton();
    }, 2000);

    window.addEventListener(
        "keydown",
        (e) => {
            if (e.key === "Alt" && !e.repeat) {
                altTapPending =
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.shiftKey &&
                    !(e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]'));
            } else if (e.key !== "Alt") {
                altTapPending = false;
            }
            if (document.querySelector(".zzzp-download-dialog[open]")) return;
            if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
            if (tagSearchDialog.open) return;
            if (e.code === "Slash" && e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                e.stopImmediatePropagation();
                tagSearchDialog.showModal();
                renderSavedTags();
                tagSearchInput.focus();
                return;
            }
            if (e.code === "Period" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                if (zoomDialog.open) {
                    e.preventDefault();
                    closeZoom();
                    return;
                }
                const imageDialog = /^\/images\/\d+/.test(location.pathname) && document.querySelector('[data-modal-content][role="dialog"]');
                const closeButton = imageDialog && imageDialog.querySelector("button.mantine-CloseButton-root");
                if (closeButton) {
                    e.preventDefault();
                    closeButton.click();
                    return;
                }
            }
            if (e.altKey && e.code === "KeyV") {
                setOverlayEnabled(!isEnabled);
                return;
            }
            if (!isEnabled) {
                const card = e.code === "Comma" && (getImageViewCard() || getHoveredFeedCard());
                if (card) {
                    e.preventDefault();
                    triggerDownload(card).catch((error) => {
                        console.error(error);
                        toast("Download failed");
                    });
                }
                return;
            }
            if (e.code === "KeyJ") {
                if (e.altKey) {
                    goToNextPage();
                } else if (currentIndex < itemsData.length - 1) {
                    currentIndex++;
                    updateFocus();
                }
            } else if (e.code === "KeyK") {
                if (e.altKey) {
                    goToPrevPage();
                } else if (currentIndex > 0) {
                    currentIndex--;
                    updateFocus();
                }
            } else if (e.code === "KeyH" && e.altKey) {
                fetchImages(true);
            } else if (e.code === "KeyU" && e.altKey) {
                openActiveCardUserPage();
            } else if (e.code === "Comma" || (e.altKey && e.code === "KeyD"))
                triggerDownload().catch((error) => {
                    console.error(error);
                    toast("Download failed");
                });
            else if (e.code === "KeyZ") {
                if (zoomDialog.open) closeZoom();
                else {
                    const card = getActiveCard();
                    if (!card) return;
                    const id = card.dataset.id && card.dataset.id.split(".")[0];
                    const hash = card.dataset.hash;
                    if (!id || !hash) return;
                    const preferredUrl = getOptimizedFullResUrl(hash, id, CONFIG.zoomFormat);
                    const fallbackUrl = getOptimizedFullResUrl(hash, id, "jpeg");
                    zoomImg.onerror = () => {
                        if (zoomImg.src !== fallbackUrl) zoomImg.src = fallbackUrl;
                    };
                    zoomImg.src = preferredUrl;
                    zoomDialog.showModal();
                    zoomActive = true;
                }
            }
        },
        true,
    );

    const updateFocus = () => {
        itemsData.forEach((el) => el.classList.remove("active"));
        if (itemsData[currentIndex]) {
            itemsData[currentIndex].classList.add("active");
            itemsData[currentIndex].scrollIntoView({ behavior: "auto", block: "center" });
        }
    };

    grid.addEventListener("click", (e) => {
        const btn = e.target.closest(".m-download-btn");
        if (!btn) return;
        const card = btn.closest(".m-card");
        if (!card) return;
        e.preventDefault();
        e.stopPropagation();
        triggerDownload(card);
    });

    grid.addEventListener("re-layout", layoutMasonry);
    window.addEventListener("resize", layoutMasonry);

    const style = document.createElement("style");
    style.id = "zzzp-civit-style";
    style.innerHTML = `
        .zzzp-hidden { display: none !important; }
        #zzzp-model-favorite { border: 1px solid #777; border-radius: 6px; padding: 4px 9px; background: transparent; color: inherit; cursor: pointer; white-space: nowrap; font-size: 13px; }
        #zzzp-model-favorite[aria-pressed="true"] { color: #ffd166; border-color: #ffd166; }
        .zzzp-tag-search { width: min(440px, 90vw); padding: 16px; border: 1px solid #373a40; border-radius: 8px; background: #1a1b1e; color: #fff; }
        .zzzp-tag-search::backdrop { background: rgba(0,0,0,0.7); }
        .zzzp-tag-search input { box-sizing: border-box; width: 100%; padding: 10px; border: 1px solid #495057; border-radius: 4px; background: #25262b; color: #fff; }
        .zzzp-tag-search-results { max-height: 50vh; overflow-y: auto; }
        .zzzp-tag-search-results h2 { margin: 16px 0 8px; font: 600 13px sans-serif; color: #c1c2c5; }
        .zzzp-search-pills { display: flex; flex-wrap: wrap; gap: 6px; }
        .zzzp-search-pills p { margin: 0; color: #909296; font: 13px sans-serif; }
        .zzzp-search-pills a { max-width: 100%; padding: 6px 10px; border: 1px solid #495057; border-radius: 999px; background: #25262b; color: #fff; font: 13px/1.3 sans-serif; overflow-wrap: anywhere; text-decoration: none; }
        .zzzp-search-pills a:hover, .zzzp-search-pills a:focus { background: #373a40; }
        .zzzp-alt-tags a[data-activity="tag-click:image"] { color: #fa5252 !important; cursor: pointer; }
        .zzzp-civit-ui .zzzp-overlay { position: fixed; top: 60px; left: 0; width: 100vw; height: calc(100vh - 60px); background: #101113; z-index: 100; overflow-y: auto; overflow-x: hidden; -webkit-overflow-scrolling: touch; }
        .zzzp-civit-ui .zzzp-nav { position: fixed; top: 60px; left: 0; width: 100%; height: 60px; background: #1a1b1e; border-bottom: 1px solid #373a40; display: flex; align-items: center; justify-content: space-between; padding: 0 20px; z-index: 101; }
        .zzzp-civit-ui .zzzp-nav-group { display: flex; align-items: center; }
        .zzzp-civit-ui .zzzp-btn { padding: 6px 12px; background: #2c2e33; color: #fff; border: 1px solid #373a40; border-radius: 4px; cursor: pointer; font-weight: 700; font-family: sans-serif; font-size: 12px; margin-right: 8px; }
        .zzzp-civit-ui .zzzp-filter-toggle { margin-right: 0; background: #c92a2a; }
        .zzzp-civit-ui .zzzp-filter-toggle.is-on { background: #2b8a3e; }
        .zzzp-civit-ui .zzzp-followed-toggle { background: #2c2e33; }
        .zzzp-civit-ui .zzzp-followed-toggle.is-on { background: #1971c2; }
        .zzzp-civit-ui .zzzp-timeline { display: flex; align-items: center; gap: 8px; margin-right: 10px; }
        .zzzp-civit-ui .zzzp-timeline-slider { width: 180px; accent-color: #4dabf7; }
        .zzzp-civit-ui .zzzp-timeline-label { color: #adb5bd; font-size: 11px; font-family: monospace; white-space: nowrap; }
        .zzzp-civit-ui .zzzp-sort-select { height: 32px; min-width: 128px; padding: 4px 8px; margin-right: 8px; border: 1px solid #373a40; border-radius: 4px; background: #2c2e33; color: #fff; font-size: 12px; appearance: auto; }
        .zzzp-civit-ui .zzzp-stats { color: #aaa; font-size: 11px; font-family: monospace; }
        .zzzp-civit-ui .zzzp-spinner { width: 14px; height: 14px; border: 2px solid #495057; border-top-color: #4dabf7; border-radius: 50%; margin-right: 8px; animation: zzzp-spin 0.7s linear infinite; z-index: 9999; }
        .zzzp-image-download { position: fixed; left: 20px; bottom: 20px; z-index: 10000; display: flex; align-items: center; padding: 12px 16px; border-radius: 8px; background: #1a1b1e; color: #fff; font: 14px sans-serif; }
        .zzzp-civit-ui .zzzp-top-pager { display: flex; gap: 10px; width: 100%; min-height: 6rem; margin: 80px auto 12px auto; padding: 0 2.5%; cursor: pointer; }
        .zzzp-civit-ui .zzzp-top-pager.is-disabled { cursor: not-allowed; }
        .zzzp-civit-ui .zzzp-prev-page-top { display: block; width: 100%; min-height: 6rem; margin: 0; }
        .zzzp-civit-ui .zzzp-prev-page-minus-ten { flex: 0 0 88px; min-height: 6rem; margin: 0; font-size: 13px; }
        .zzzp-civit-ui .zzzp-prev-page-top.is-disabled { opacity: 0.5; cursor: not-allowed; }
        .zzzp-civit-ui .zzzp-grid { position: relative; width: 95%; max-width: 2400px; margin: 0 auto 20px auto; min-height: 100vh; }
        .zzzp-civit-ui .zzzp-bottom-pager { display: flex; align-items: stretch; gap: 10px; width: 100%; min-height: 6rem; margin: 0 auto 40px auto; padding: 0 2.5%; cursor: pointer; }
        .zzzp-civit-ui .zzzp-bottom-pager.is-disabled { cursor: not-allowed; }
        .zzzp-civit-ui .zzzp-next-page-bottom { display: block; width: 100%; min-height: 6rem; margin: 0; }
        .zzzp-civit-ui .zzzp-next-page-bottom.is-disabled { opacity: 0.5; cursor: not-allowed; }
        .zzzp-civit-ui .zzzp-next-page-plus-ten { flex: 0 0 88px; min-height: 6rem; margin: 0; font-size: 13px; }
        .zzzp-civit-ui .zzzp-next-page-plus-ten.is-disabled { opacity: 0.5; cursor: not-allowed; }
        .zzzp-civit-ui .zzzp-zoom-dialog { border: 0; padding: 0; width: 100vw; max-width: 100vw; height: 100vh; max-height: 100vh; background: transparent; cursor: zoom-out; }
        .zzzp-civit-ui .zzzp-zoom-dialog::backdrop { background: rgba(0,0,0,0.95); }
        .zzzp-civit-ui .zzzp-zoom-image { max-width: 98vw; max-height: 98vh; object-fit: contain; display: block; margin: 1vh auto; cursor: auto; }
        .zzzp-download-dialog { width: min(420px, 90vw); box-sizing: border-box; padding: 24px; border: 1px solid #373a40; border-radius: 8px; background: #1a1b1e; color: #fff; font: 14px/1.5 sans-serif; overflow-wrap: anywhere; }
        .zzzp-download-dialog::backdrop { background: rgba(0,0,0,0.75); }
        .zzzp-download-dialog p { margin: 0 0 20px; }
        .zzzp-download-dialog form { display: flex; justify-content: flex-end; gap: 8px; }
        .zzzp-download-dialog .zzzp-btn { margin: 0; padding: 6px 12px; background: #2c2e33; color: #fff; border: 1px solid #373a40; border-radius: 4px; cursor: pointer; }
        .zzzp-toast { position: fixed; bottom: 20px; left: 20px; padding: 10px 20px; background: #228be6; color: #fff; border-radius: 5px; z-index: 1000; font-size: 12px; }
        .zzzp-civit-ui .m-card { position: absolute; transition: transform 0.3s ease-out; border-radius: 8px; overflow: hidden; border: 3px solid transparent; background: #25262b; }
        .zzzp-civit-ui .m-card-inner { position: relative; width: 100%; aspect-ratio: 1 / 1; background: #1a1b1e; }
        .zzzp-civit-ui .m-card-link { display: block; color: inherit; text-decoration: none; }
        .zzzp-civit-ui .m-card-inner.loaded { aspect-ratio: auto; }
        .zzzp-civit-ui .m-card img { position: absolute; top: 0; left: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
        .zzzp-civit-ui .m-card-inner.loaded img { position: static; height: auto; }
        .zzzp-civit-ui .m-download-btn { position: absolute; left: 0; right: 0; bottom: 0; z-index: 2; display: block; width: 100%; min-height: 4rem; margin: 0; border: 0; border-top: 1px solid rgba(255,255,255,0.2); background: linear-gradient(to top, rgba(18,20,23,0.95), rgba(18,20,23,0.8)); color: #fff; font-size: 12px; font-weight: 700; cursor: pointer; opacity: 0; pointer-events: none; transition: opacity 0.15s ease; }
        .zzzp-civit-ui .m-card:hover .m-download-btn,
        .zzzp-civit-ui .m-card.active .m-download-btn { opacity: 1; pointer-events: auto; }
        .zzzp-civit-ui .m-card.active { border-color: #228be6; z-index: 10; }
        #zzzp-header-toggle-btn.zzzp-header-toggle { margin-left: 8px; padding: 4px 10px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.22); background: rgba(255,255,255,0.08); color: #fff; font-size: 12px; line-height: 1; cursor: pointer; }
        #zzzp-header-toggle-btn.zzzp-header-toggle.is-on { background: rgba(34,139,230,0.28); border-color: rgba(77,171,247,0.85); }
        #zzzp-header-toggle-btn.zzzp-header-toggle-floating { position: fixed; top: 12px; right: 16px; z-index: 102; margin: 0; padding: 8px 12px; background: #1a1b1e; }
        @keyframes zzzp-spin { to { transform: rotate(360deg); } }
    `;
    document.head.appendChild(style);
})();
