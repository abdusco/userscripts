// ==UserScript==
// @name         Gemini Photoshoot Studio
// @namespace    https://gemini.google.com/
// @version      1.0.8
// @updateURL    https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/gemini-photoshoot-studio.user.js
// @downloadURL  https://raw.githubusercontent.com/abdusco/userscripts/refs/heads/master/gemini-photoshoot-studio.user.js
// @description  Photoshoot grid prompt builder, multi-reference uploader, interactive tile picker (parallel batch & crop-upload), upscale queue, and parallel full-size batch downloader for Gemini. Toggle via Alt/Option.
// @author       Abdus
// @match        https://gemini.google.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_download
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(() => {
  'use strict';

  // Prevent double-injection when live-testing or reloading
  if (window.__GPS_CLEANUP__) {
    try { window.__GPS_CLEANUP__(); } catch (_) {}
  }

  const STORAGE_KEY = 'gemini_photoshoot_studio_v1';

  const DEFAULT_MAIN_PROMPT =
    'Generate a photo set out of the 1st reference image. Others are for visual and anatomical reference. ' +
    'Make a {grid} grid of tiles in {aspect} aspect ratio. Include various asymmetric, dynamic poses and expressions. ' +
    'Use different framings, closeup and medium shots in the same attire and setting.';

  const DEFAULT_TILE_TEXT_PROMPT =
    'Generate tile {tile} as a separate image. Same framing, same zoom.';

  const DEFAULT_TILE_BATCH_PROMPT =
    'Generate tiles {tiles} as individual images. Same framing, same zoom.';

  const DEFAULT_TILE_CROP_PROMPT =
    'Generate this cropped tile as a single high-resolution standalone photograph. ' +
    'Same framing, same zoom, preserving exact subject, outfit, pose, and lighting.';

  const DEFAULT_REGEN_PROMPT =
    'Regenerate the {grid} grid with fresh, varied poses and expressions.';

  const DEFAULT_PRESETS = [
    {
      id: 'default-3x3',
      name: '3×3 Editorial Set (Default)',
      rows: 3,
      cols: 3,
      aspect: '3:4',
      mainPrompt: DEFAULT_MAIN_PROMPT,
      tileTextPrompt: DEFAULT_TILE_TEXT_PROMPT,
      tileBatchPrompt: DEFAULT_TILE_BATCH_PROMPT,
      tileCropPrompt: DEFAULT_TILE_CROP_PROMPT,
    },
    {
      id: 'portrait-2x2',
      name: '2×2 High-Detail Portraits',
      rows: 2,
      cols: 2,
      aspect: '3:4',
      mainPrompt:
        'Generate a photo set out of the 1st reference image. Others are for visual and anatomical reference. ' +
        'Make a {grid} grid of tiles in {aspect} aspect ratio with clean thin borders. ' +
        'Showcase 4 distinct flattering poses, natural candid expressions, and varied medium to close-up framings in the exact same outfit and environment.',
      tileTextPrompt: DEFAULT_TILE_TEXT_PROMPT,
      tileBatchPrompt: DEFAULT_TILE_BATCH_PROMPT,
      tileCropPrompt: DEFAULT_TILE_CROP_PROMPT,
    },
  ];

  // ---------------------------------------------------------------------------
  // Storage abstraction (GM_* with localStorage fallback)
  // ---------------------------------------------------------------------------
  function loadState() {
    try {
      const raw =
        typeof GM_getValue === 'function'
          ? GM_getValue(STORAGE_KEY, null)
          : localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return mergeDefaultState(parsed);
      }
    } catch (_) {}
    return mergeDefaultState({});
  }

  function mergeDefaultState(s) {
    return {
      rows: Number(s.rows) || 3,
      cols: Number(s.cols) || 3,
      aspect: s.aspect || '3:4',
      cropTrimPct: typeof s.cropTrimPct === 'number' ? s.cropTrimPct : 1.5,
      upscaleMode: s.upscaleMode === 'crop' ? 'crop' : 'text',
      tileBatchSize: typeof s.tileBatchSize === 'number' && s.tileBatchSize >= 0 ? s.tileBatchSize : 4,
      cooldownMs: typeof s.cooldownMs === 'number' ? s.cooldownMs : 1500,
      mainPrompt: typeof s.mainPrompt === 'string' ? s.mainPrompt : DEFAULT_MAIN_PROMPT,
      tileTextPrompt: typeof s.tileTextPrompt === 'string' ? s.tileTextPrompt : DEFAULT_TILE_TEXT_PROMPT,
      tileBatchPrompt: typeof s.tileBatchPrompt === 'string' ? s.tileBatchPrompt : DEFAULT_TILE_BATCH_PROMPT,
      tileCropPrompt: typeof s.tileCropPrompt === 'string' ? s.tileCropPrompt : DEFAULT_TILE_CROP_PROMPT,
      regenPrompt: typeof s.regenPrompt === 'string' ? s.regenPrompt : DEFAULT_REGEN_PROMPT,
      presets: Array.isArray(s.presets) && s.presets.length ? s.presets : DEFAULT_PRESETS.slice(),
      activePresetId: s.activePresetId || DEFAULT_PRESETS[0].id,
      activeTab: ['shoot', 'tiles', 'export'].includes(s.activeTab) ? s.activeTab : 'shoot',
      widePanel: !!s.widePanel,
    };
  }

  function saveState(state) {
    try {
      const serialized = JSON.stringify(state);
      if (typeof GM_setValue === 'function') {
        GM_setValue(STORAGE_KEY, serialized);
      } else {
        localStorage.setItem(STORAGE_KEY, serialized);
      }
    } catch (_) {}
  }

  // ---------------------------------------------------------------------------
  // Trusted-Types-safe DOM helpers (ZERO innerHTML!)
  // ---------------------------------------------------------------------------
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k === 'dataset' && typeof v === 'object') Object.assign(el.dataset, v);
        else if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k in el && k !== 'list' && k !== 'type' && k !== 'role') {
          el[k] = v;
        } else {
          el.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false) continue;
      if (child instanceof Node) el.appendChild(child);
      else el.appendChild(document.createTextNode(String(child)));
    }
    return el;
  }

  function svgIcon(paths, size = 16) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    for (const d of Array.isArray(paths) ? paths : [paths]) {
      const p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  const ICONS = {
    sparkle: () => svgIcon(['M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z'], 15),
    grid: () => svgIcon(['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'], 15),
    download: () => svgIcon(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'], 15),
    upload: () => svgIcon(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'], 15),
    send: () => svgIcon(['M22 2L11 13', 'M22 2l-7 20-4-9-9-4 20-7z'], 14),
    close: () => svgIcon(['M18 6L6 18', 'M6 6l12 12'], 15),
    refresh: () => svgIcon(['M23 4v6h-6', 'M1 20v-6h6', 'M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15'], 14),
    expand: () => svgIcon(['M15 3h6v6', 'M9 21H3v-6', 'M21 3l-7 7', 'M3 21l7-7'], 14),
    play: () => svgIcon(['M5 3l14 9-14 9V3z'], 14),
    pause: () => svgIcon(['M6 4h4v16H6z', 'M14 4h4v16h-4z'], 14),
    stop: () => svgIcon(['M6 6h12v12H6z'], 14),
    star: () => svgIcon(['M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z'], 12),
    trash: () => svgIcon(['M3 6h18', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'], 13),
    save: () => svgIcon(['M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z', 'M17 21v-8H7v8', 'M7 3v5h8'], 13),
    plus: () => svgIcon(['M12 5v14', 'M5 12h14'], 14),
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

  function sanitizeFilenamePrefix(str) {
    return String(str ?? '')
      .replace(INVISIBLE_UNICODE_RE, '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '');
  }

  function buildExportFilename(prefix, index1Based, ext = '.jpg') {
    const num = String(index1Based).padStart(3, '0');
    const cleanPrefix = sanitizeFilenamePrefix(prefix);
    if (!cleanPrefix) return `${num}${ext}`;
    const sep = /[\s._-]$/.test(cleanPrefix) ? '' : '_';
    return `${cleanPrefix}${sep}${num}${ext}`;
  }

  function prefixStorageKey() {
    return `gps_export_prefix:${location.pathname}`;
  }

  function loadSavedExportPrefix() {
    try {
      const saved = sessionStorage.getItem(prefixStorageKey());
      return saved === null ? null : saved;
    } catch (_) {
      return null;
    }
  }

  function saveExportPrefix(val) {
    try {
      sessionStorage.setItem(prefixStorageKey(), String(val ?? ''));
    } catch (_) {}
  }

  function tilePositionLabel(tileNum, rows, cols) {
    const idx = tileNum - 1;
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const vPos =
      rows === 1 ? '' : r === 0 ? 'top' : r === rows - 1 ? 'bottom' : rows === 3 && r === 1 ? 'middle' : `row ${r + 1}`;
    const hPos =
      cols === 1 ? '' : c === 0 ? 'left' : c === cols - 1 ? 'right' : cols === 3 && c === 1 ? 'middle' : `col ${c + 1}`;
    if (vPos && hPos) {
      if (vPos === 'middle' && hPos === 'middle') return 'center';
      if (!vPos.startsWith('row') && !hPos.startsWith('col')) return `${vPos}-${hPos}`;
      return `${vPos}, ${hPos}`;
    }
    return vPos || hPos || `tile ${tileNum}`;
  }

  function renderMainTemplate(template, rows, cols, aspect) {
    return String(template || '')
      .replace(/\{grid\}/gi, `${rows}x${cols}`)
      .replace(/\{rows\}/gi, String(rows))
      .replace(/\{cols\}/gi, String(cols))
      .replace(/\{count\}/gi, String(rows * cols))
      .replace(/\{aspect\}/gi, String(aspect));
  }

  /**
   * Renders a single-tile prompt template with tile number, coordinates, position, and grid size.
   *
   * @param {string} template - Prompt template string.
   * @param {number} tileNum - 1-based tile number.
   * @param {number} rows - Grid row count.
   * @param {number} cols - Grid column count.
   * @returns {string} Rendered prompt string.
   */
  function renderTileTemplate(template, tileNum, rows, cols) {
    const r = Math.floor((tileNum - 1) / cols) + 1;
    const c = ((tileNum - 1) % cols) + 1;
    const pos = tilePositionLabel(tileNum, rows, cols);
    return String(template || '')
      .replace(/\{tile\}/gi, String(tileNum))
      .replace(/\{tiles\}/gi, String(tileNum))
      .replace(/\{count\}/gi, '1')
      .replace(/\{row\}/gi, String(r))
      .replace(/\{col\}/gi, String(c))
      .replace(/\{pos\}/gi, pos)
      .replace(/\{positions\}/gi, pos)
      .replace(/\{grid\}/gi, `${rows}x${cols}`);
  }

  /**
   * Renders a parallel multi-tile prompt template for generating several tiles in one turn.
   *
   * @param {string} template - Batch prompt template string.
   * @param {number[]} tileNums - Ordered 1-based tile numbers in this batch.
   * @param {number} rows - Grid row count.
   * @param {number} cols - Grid column count.
   * @returns {string} Rendered batch prompt string.
   */
  function renderTileBatchTemplate(template, tileNums, rows, cols) {
    const list = tileNums.join(', ');
    const positions = tileNums.map((t) => tilePositionLabel(t, rows, cols)).join(', ');
    return String(template || '')
      .replace(/\{tiles\}/gi, list)
      .replace(/\{tile\}/gi, list)
      .replace(/\{count\}/gi, String(tileNums.length))
      .replace(/\{positions\}/gi, positions)
      .replace(/\{pos\}/gi, positions)
      .replace(/\{grid\}/gi, `${rows}x${cols}`);
  }

  /**
   * Splits an ordered list of tile numbers into chunks for parallel generation.
   * A batchSize of 0 means all tiles in a single batch.
   *
   * @param {number[]} tileNums - Selected tile numbers.
   * @param {number} batchSize - Maximum tiles per turn (0 = all in one batch).
   * @returns {number[][]} Array of tile-number batches.
   */
  function chunkTiles(tileNums, batchSize) {
    if (!tileNums.length) return [];
    if (!batchSize || batchSize <= 0) return [tileNums.slice()];
    const size = Math.max(1, Math.floor(batchSize));
    const chunks = [];
    for (let i = 0; i < tileNums.length; i += size) {
      chunks.push(tileNums.slice(i, i + size));
    }
    return chunks;
  }

  /**
   * Formats a compact human-readable label for a tile job (single or parallel batch).
   *
   * @param {number[]} tiles - Tile numbers in the job.
   * @returns {string} Label such as "Tile 3" or "Tiles 1, 3, 6, 7".
   */
  function formatTilesLabel(tiles) {
    return tiles.length === 1 ? `Tile ${tiles[0]}` : `Tiles ${tiles.join(', ')}`;
  }

  /**
   * Builds the prompt text for a single-tile or parallel-batch job based on current state.
   *
   * @param {number[]} tiles - Tile numbers in the job.
   * @param {'text'|'crop'} mode - Upscale mode.
   * @returns {string} Rendered prompt text.
   */
  function buildTileJobPrompt(tiles, mode) {
    if (mode === 'crop') {
      return renderTileTemplate(state.tileCropPrompt, tiles[0], state.rows, state.cols);
    }
    if (tiles.length > 1) {
      return renderTileBatchTemplate(state.tileBatchPrompt, tiles, state.rows, state.cols);
    }
    return renderTileTemplate(state.tileTextPrompt, tiles[0], state.rows, state.cols);
  }

  // ---------------------------------------------------------------------------
  // Gemini DOM Interface
  // ---------------------------------------------------------------------------
  const GeminiDOM = {
    getEditor() {
      return (
        document.querySelector('rich-textarea .ql-editor[contenteditable="true"]') ||
        document.querySelector('.ql-editor[contenteditable="true"]') ||
        document.querySelector('[contenteditable="true"][aria-label*="Gemini" i]') ||
        document.querySelector('[contenteditable="true"][role="textbox"]')
      );
    },

    getSendButton() {
      const candidates = [
        'button[aria-label="Send message"]',
        'button[aria-label*="Send message" i]',
        'button.send-button',
        'input-area-v2 button[aria-label*="Send" i]',
      ];
      for (const sel of candidates) {
        const btn = document.querySelector(sel);
        if (btn && btn.offsetParent !== null) return btn;
      }
      // Fallback: look for arrow_upward icon button inside input area
      const inputArea = document.querySelector('input-area-v2, .input-area-container');
      if (inputArea) {
        for (const btn of inputArea.querySelectorAll('button')) {
          if (btn.offsetParent === null) continue;
          const icon = btn.querySelector('mat-icon');
          const iconName = icon?.getAttribute('fonticon') || icon?.textContent?.trim();
          if (iconName === 'arrow_upward' || iconName === 'send') return btn;
        }
      }
      return null;
    },

    getStopButton() {
      const selectors = [
        'button[aria-label*="Stop" i]',
        'button[mattooltip*="Stop" i]',
        'button.stop-button',
      ];
      for (const sel of selectors) {
        const btn = document.querySelector(sel);
        if (btn && btn.offsetParent !== null) return btn;
      }
      return null;
    },

    isGenerating() {
      if (this.getStopButton()) return true;
      const lastResp = this.getLastModelResponse();
      if (lastResp) {
        const loading = lastResp.querySelector(
          'generated-image .loader:not(:empty), mat-progress-bar, .response-streaming, processing-state'
        );
        if (loading && loading.offsetParent !== null) return true;
      }
      return false;
    },

    getLastModelResponse() {
      const all = document.querySelectorAll('model-response');
      return all.length ? all[all.length - 1] : null;
    },

    getChatTitle() {
      const title = document.title
        .replace(INVISIBLE_UNICODE_RE, '')
        .replace(/\s*[-–|]\s*Google Gemini\s*$/i, '')
        .replace(/^Google Gemini$/i, '')
        .trim();
      return title || '';
    },

    getGeneratedImages() {
      const results = [];
      const containers = Array.from(document.querySelectorAll('.conversation-container'));

      if (containers.length) {
        containers.forEach((container, turnIdx) => {
          const q = container.querySelector('user-query');
          const r = container.querySelector('model-response');
          if (!r) return;
          const queryText =
            Array.from(q?.querySelectorAll('.query-text-line, p') || [])
              .map((el) => el.textContent?.trim())
              .filter(Boolean)
              .join(' ') ||
            q?.textContent?.replace(/^You said\s*/i, '').trim() ||
            '';

          const rawRespId =
            container.id ||
            r.querySelector('[id*="message-content-id-r_"]')?.id?.match(/(r_[a-f0-9]+)/i)?.[1] ||
            '';
          const responseId = rawRespId ? (rawRespId.startsWith('r_') ? rawRespId : `r_${rawRespId}`) : null;

          const imgs = Array.from(r.querySelectorAll('generated-image img.image'));
          imgs.forEach((img, imgIdx) => {
            if (!img.src || img.naturalWidth === 0) return;
            const kind = classifyGeneratedImage(queryText, img.alt || '', turnIdx, imgIdx, imgs.length);
            results.push({
              id: `${turnIdx}-${imgIdx}-${img.src.slice(-12)}`,
              turnIdx: turnIdx + 1,
              imgIdx,
              responseId,
              imgEl: img,
              generatedEl: img.closest('generated-image') || img.closest('single-image'),
              src: img.src,
              alt: img.alt || '',
              naturalWidth: img.naturalWidth,
              naturalHeight: img.naturalHeight,
              queryText,
              isGrid: kind.isGrid,
              tileNum: kind.tileNum,
              label: kind.label,
            });
          });
        });
      } else {
        // Fallback if container class changes
        Array.from(document.querySelectorAll('generated-image img.image')).forEach((img, idx) => {
          if (!img.src || img.naturalWidth === 0) return;
          const kind = classifyGeneratedImage('', img.alt || '', idx);
          results.push({
            id: `img-${idx}-${img.src.slice(-12)}`,
            turnIdx: idx + 1,
            imgIdx: 0,
            imgEl: img,
            generatedEl: img.closest('generated-image') || img.closest('single-image'),
            src: img.src,
            alt: img.alt || '',
            naturalWidth: img.naturalWidth,
            naturalHeight: img.naturalHeight,
            queryText: '',
            isGrid: kind.isGrid,
            tileNum: kind.tileNum,
            label: kind.label,
          });
        });
      }

      return results;
    },

    async setPromptText(text) {
      const editor = this.getEditor();
      if (!editor) throw new Error('Could not find Gemini prompt input box.');

      editor.focus();
      await sleep(40);

      // Select all existing text and replace via execCommand (triggers Angular Quill bindings cleanly)
      try {
        document.execCommand('selectAll', false, null);
        document.execCommand('delete', false, null);
      } catch (_) {
        editor.replaceChildren();
      }

      let inserted = false;
      try {
        inserted = document.execCommand('insertText', false, text);
      } catch (_) {
        inserted = false;
      }

      if (!inserted || editor.textContent.trim() !== text.trim()) {
        editor.replaceChildren();
        const lines = String(text).split('\n');
        for (const line of lines) {
          const p = document.createElement('p');
          if (line.length) p.textContent = line;
          else p.appendChild(document.createElement('br'));
          editor.appendChild(p);
        }
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      await sleep(80);
    },

    async attachFiles(files, onProgress) {
      if (!files || !files.length) return;
      const editor = this.getEditor();
      if (!editor) throw new Error('Could not find Gemini prompt input box.');

      const initialCount = document.querySelectorAll('uploader-file-preview').length;

      // Attach one-by-one in exact order so #1 remains the 1st reference image
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        onProgress?.(`Attaching image ${i + 1}/${files.length} (${file.name})...`);
        editor.focus();
        const before = document.querySelectorAll('uploader-file-preview').length;

        const dt = new DataTransfer();
        dt.items.add(file);
        editor.dispatchEvent(
          new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          })
        );

        await sleep(220);

        // Fallback to hidden <input type="file"> if paste didn't add preview
        if (document.querySelectorAll('uploader-file-preview').length === before) {
          const fileInput =
            document.querySelector('uploader input[type="file"][accept*="image"]') ||
            document.querySelector('input[type="file"][accept*="image"]') ||
            document.querySelector('input[type="file"]');
          if (fileInput) {
            const dt2 = new DataTransfer();
            dt2.items.add(file);
            fileInput.files = dt2.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            await sleep(300);
          }
        }
      }

      // Wait for all upload spinners to finish
      const expected = initialCount + files.length;
      const deadline = Date.now() + 45000;
      onProgress?.(`Waiting for ${files.length} upload(s) to complete...`);
      while (Date.now() < deadline) {
        const previews = document.querySelectorAll('uploader-file-preview');
        const spinners = document.querySelectorAll(
          'uploader-file-preview mat-spinner, uploader-file-preview mat-progress-spinner, uploader-file-preview [role="progressbar"]'
        );
        if (previews.length >= expected && spinners.length === 0) {
          await sleep(250);
          return;
        }
        await sleep(250);
      }
    },

    async clickSend() {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const btn = this.getSendButton();
        if (btn && !btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
          btn.click();
          return;
        }
        await sleep(120);
      }
      throw new Error('Send button did not become enabled.');
    },

    /**
     * Sends a prompt (and optional files) to Gemini and waits until all expected generated
     * images in the new model response have finished rendering.
     *
     * @param {{ prompt: string, files?: File[], expectedImageCount?: number, onProgress?: (msg: string) => void, shouldAbort?: () => boolean }} opts
     * @returns {Promise<{ aborted: boolean, hasImage?: boolean, imageCount?: number }>}
     */
    async sendAndWaitForCompletion({ prompt, files = [], expectedImageCount = 1, onProgress, shouldAbort }) {
      const prevRespCount = document.querySelectorAll('model-response').length;
      const prevSrcs = new Set(
        Array.from(document.querySelectorAll('generated-image img.image')).map((i) => i.src)
      );

      if (files.length) {
        await this.attachFiles(files, onProgress);
      }
      if (shouldAbort?.()) return { aborted: true };

      onProgress?.('Filling prompt...');
      await this.setPromptText(prompt);
      if (shouldAbort?.()) return { aborted: true };

      onProgress?.('Sending...');
      await this.clickSend();

      // Phase 1: wait for generation to start (new model-response or stop button)
      onProgress?.('Waiting for Gemini to start...');
      const startDeadline = Date.now() + 20000;
      while (Date.now() < startDeadline) {
        if (shouldAbort?.()) return { aborted: true };
        const curCount = document.querySelectorAll('model-response').length;
        if (curCount > prevRespCount || this.getStopButton()) break;
        await sleep(300);
      }

      // Phase 2: wait for generation to finish cleanly (handles parallel multi-image responses)
      const isParallel = expectedImageCount > 1;
      onProgress?.(isParallel ? `Generating ${expectedImageCount} images in parallel...` : 'Generating image...');
      const finishDeadline = Date.now() + (isParallel ? 360000 : 240000);
      const settleMs = isParallel ? 1500 : 1200;
      let stableSince = 0;

      while (Date.now() < finishDeadline) {
        if (shouldAbort?.()) return { aborted: true };

        const responses = document.querySelectorAll('model-response');
        const hasNewResponse = responses.length > prevRespCount;
        const latest = hasNewResponse ? responses[responses.length - 1] : null;
        const stopVisible = !!this.getStopButton();

        if (latest) {
          const genEls = Array.from(latest.querySelectorAll('generated-image'));
          const imgs = Array.from(latest.querySelectorAll('generated-image img.image'));
          const loadedNewImgs = imgs.filter(
            (i) => i.src && !prevSrcs.has(i.src) && i.naturalWidth > 0 && i.classList.contains('loaded')
          );

          if (isParallel && loadedNewImgs.length > 0 && (stopVisible || loadedNewImgs.length < expectedImageCount)) {
            onProgress?.(`Generating images (${loadedNewImgs.length}/${expectedImageCount} loaded)...`);
          }

          const activeLoader = latest.querySelector(
            'generated-image .loader:not(:empty), mat-progress-bar, .response-streaming, processing-state'
          );
          const hasActiveLoader = !!(activeLoader && activeLoader.offsetParent !== null);
          const hasActions = !!latest.querySelector(
            'button[aria-label="Good response"], button[aria-label="Redo"], button[aria-label="Bad response"]'
          );
          const allRenderedLoaded = genEls.length === 0 || loadedNewImgs.length >= genEls.length;

          const ready =
            !stopVisible &&
            !hasActiveLoader &&
            allRenderedLoaded &&
            (loadedNewImgs.length >= expectedImageCount || hasActions);

          if (ready) {
            if (!stableSince) stableSince = Date.now();
            if (Date.now() - stableSince >= settleMs) {
              return { aborted: false, hasImage: loadedNewImgs.length > 0, imageCount: loadedNewImgs.length };
            }
          } else {
            stableSince = 0;
          }
        } else {
          stableSince = 0;
        }

        await sleep(500);
      }

      throw new Error('Timed out waiting for Gemini to finish generating.');
    },
  };

  /**
   * Extracts an ordered list of tile numbers referenced in a prompt or alt text
   * (e.g. "tile 1 3 6 7" or "tiles 1, 2, 3 and 4").
   *
   * @param {string} text - User prompt or image alt text.
   * @returns {number[]} Ordered list of parsed tile numbers.
   */
  function extractTileNumbers(text) {
    const match = String(text || '').match(
      /\btiles?\s*#?\s*(\d+(?:\s*(?:,|&|\band\b|\s)\s*#?\d+)*)/i
    );
    if (!match) return [];
    return (match[1].match(/\d+/g) || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  }

  /**
   * Classifies a generated image as a photoshoot grid or an individual tile/single image,
   * mapping each image in a parallel multi-image response to its corresponding tile number.
   *
   * @param {string} queryText - User prompt text for this turn.
   * @param {string} altText - Image alt attribute text.
   * @param {number} turnIdx - 0-based turn index.
   * @param {number} [imgIdx=0] - 0-based image index within the turn.
   * @param {number} [totalImgsInTurn=1] - Total generated images in this turn.
   * @returns {{ isGrid: boolean, tileNum: number|null, label: string }}
   */
  function classifyGeneratedImage(queryText, altText, turnIdx, imgIdx = 0, totalImgsInTurn = 1) {
    const q = (queryText || '').toLowerCase();
    const a = (altText || '').toLowerCase();

    const queryTiles = extractTileNumbers(q);
    const altTiles = extractTileNumbers(a);
    const tileNums = queryTiles.length ? queryTiles : altTiles;

    const isSinglePrompt =
      /\b(separate images?|individual images?|standalone|upscale|single image|crop|isolating and reproducing tile)\b/i.test(q) ||
      /\bisolating and reproducing tile\b/i.test(a);
    const isGridPrompt =
      /\b(\d+\s*[x×]\s*\d+|grid|photo\s*set|contact\s*sheet|regenerate the grid)\b/i.test(q) ||
      /\b(photo grid collage|\d+x\d+ photo grid)\b/i.test(a);

    if (totalImgsInTurn > 1 || isSinglePrompt || (tileNums.length > 0 && !isGridPrompt)) {
      const tileNum =
        tileNums.length > 1
          ? tileNums[imgIdx] ?? null
          : tileNums.length === 1 && totalImgsInTurn === 1
          ? tileNums[0]
          : null;
      return {
        isGrid: false,
        tileNum,
        label: tileNum
          ? `Tile ${tileNum}`
          : totalImgsInTurn > 1
          ? `Single ${turnIdx + 1}.${imgIdx + 1}`
          : `Single #${turnIdx + 1}`,
      };
    }
    if (isGridPrompt || turnIdx === 0) {
      return { isGrid: true, tileNum: null, label: `Grid #${turnIdx + 1}` };
    }
    return { isGrid: false, tileNum: null, label: `Image #${turnIdx + 1}` };
  }

  // ---------------------------------------------------------------------------
  // Image Cropping & Downloading (CSP-safe: uses <canvas> + <a download>)
  // ---------------------------------------------------------------------------
  async function cropTileToFile(imgEl, tileNum, rows, cols, trimPct = 1.5) {
    if (!imgEl || !imgEl.naturalWidth || !imgEl.naturalHeight) {
      throw new Error('Source image is not loaded.');
    }
    const idx = tileNum - 1;
    const r = Math.floor(idx / cols);
    const c = idx % cols;

    const cellW = imgEl.naturalWidth / cols;
    const cellH = imgEl.naturalHeight / rows;
    const insetX = cellW * (Math.max(0, Math.min(15, trimPct)) / 100);
    const insetY = cellH * (Math.max(0, Math.min(15, trimPct)) / 100);

    const sx = Math.round(c * cellW + insetX);
    const sy = Math.round(r * cellH + insetY);
    const sw = Math.max(16, Math.round(cellW - insetX * 2));
    const sh = Math.max(16, Math.round(cellH - insetY * 2));

    const canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(imgEl, sx, sy, sw, sh, 0, 0, sw, sh);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Canvas export failed.'))), 'image/png');
    });

    return new File([blob], `tile-${tileNum}-r${r + 1}c${c + 1}.png`, { type: 'image/png' });
  }

  const MIME_TO_EXT = {
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/avif': '.avif',
    'image/gif': '.gif',
  };

  function getPageWindow() {
    try {
      if (typeof unsafeWindow !== 'undefined' && unsafeWindow) return unsafeWindow;
    } catch (_) {}
    return window;
  }

  function normalizeFilenameForMime(filename, mimeType) {
    const cleanMime = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
    const ext = MIME_TO_EXT[cleanMime];
    if (!ext) return filename;
    if (/\.(?:jpe?g|png|webp|avif|gif|bmp)$/i.test(filename)) {
      return filename.replace(/\.(?:jpe?g|png|webp|avif|gif|bmp)$/i, ext);
    }
    return `${filename}${ext}`;
  }

  function readGeminiSnackbarText() {
    const els = document.querySelectorAll(
      'mat-snack-bar-container .mdc-snackbar__label, mat-snack-bar-container, [role="status"] .mdc-snackbar__label'
    );
    for (let i = els.length - 1; i >= 0; i--) {
      const txt = els[i].textContent?.trim();
      if (txt) return txt;
    }
    return '';
  }

  function closeOpenCdkMenu() {
    const backdrop = document.querySelector('.cdk-overlay-container .cdk-overlay-backdrop');
    if (backdrop) {
      backdrop.click();
      return;
    }
    const panel = document.querySelector('.cdk-overlay-container .mat-mdc-menu-panel');
    if (panel) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
  }

  function findDirectDownloadButton(genEl) {
    if (!genEl) return null;
    const selectors = [
      'download-generated-image-button button',
      'button[data-test-id="download-generated-image-button"]',
      'button[aria-label*="Download full size" i]',
      'button[aria-label*="Download image" i]',
    ];
    for (const sel of selectors) {
      const btn = genEl.querySelector(sel);
      if (btn) return btn;
    }
    return null;
  }

  function findOverflowMenuButton(genEl) {
    if (!genEl) return null;
    const selectors = [
      'generated-image-overflow-menu button[aria-haspopup="menu"]',
      'generated-image-overflow-menu button[aria-label*="More" i]',
      'generated-image-overflow-menu button',
      'button.mat-mdc-menu-trigger[aria-label*="More" i]',
    ];
    for (const sel of selectors) {
      const btn = genEl.querySelector(sel);
      if (btn) return btn;
    }
    for (const btn of genEl.querySelectorAll('button')) {
      const icon = btn.querySelector('mat-icon');
      const name = icon?.getAttribute('fonticon') || icon?.getAttribute('data-mat-icon-name') || icon?.textContent?.trim();
      if (name === 'more_horiz' || name === 'more_vert') return btn;
    }
    return null;
  }

  function findOpenMenuDownloadItem() {
    const panels = document.querySelectorAll('.cdk-overlay-container .mat-mdc-menu-panel');
    for (let i = panels.length - 1; i >= 0; i--) {
      const items = panels[i].querySelectorAll('button[role="menuitem"], [role="menuitem"]');
      for (const el of items) {
        const icon = el.querySelector('mat-icon');
        const iconName =
          icon?.getAttribute('fonticon') ||
          icon?.getAttribute('data-mat-icon-name') ||
          icon?.textContent?.trim();
        if (iconName === 'download') return el;
        const txt = el.textContent?.trim().toLowerCase() || '';
        if (txt === 'download' || txt === 'download full size') return el;
      }
    }
    return null;
  }

  async function waitUntilEnabled(btn, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!btn.isConnected) return false;
      if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') return true;
      await sleep(60);
    }
    return !btn.disabled && btn.getAttribute('aria-disabled') !== 'true';
  }

  async function triggerNativeDownloadClick(genEl) {
    // 1. Direct download button (legacy / non-overflow layout)
    const directBtn = findDirectDownloadButton(genEl);
    if (directBtn) {
      const ready = await waitUntilEnabled(directBtn, 8000);
      if (!ready) throw new Error('Gemini download button is busy.');
      directBtn.click();
      return true;
    }

    // 2. Overflow ("More options") menu -> "Download" item (current luminous layout)
    const moreBtn = findOverflowMenuButton(genEl);
    if (!moreBtn) return false;

    if (document.querySelector('.cdk-overlay-container .mat-mdc-menu-panel')) {
      closeOpenCdkMenu();
      await sleep(120);
    }

    moreBtn.click();

    let dlItem = null;
    const menuDeadline = Date.now() + 2500;
    while (Date.now() < menuDeadline) {
      dlItem = findOpenMenuDownloadItem();
      if (dlItem) break;
      await sleep(40);
    }
    if (!dlItem) {
      closeOpenCdkMenu();
      throw new Error('Could not find Download item in Gemini image menu.');
    }

    const ready = await waitUntilEnabled(dlItem, 8000);
    if (!ready) {
      closeOpenCdkMenu();
      throw new Error('Gemini Download menu item stayed disabled.');
    }

    dlItem.click();
    return true;
  }

  // Serialize native full-size downloads because Gemini's internal downloader
  // ignores concurrent download requests while one is in-flight.
  let nativeDownloadChain = Promise.resolve();

  function enqueueNativeDownload(taskFn) {
    const run = nativeDownloadChain.then(taskFn, taskFn);
    nativeDownloadChain = run.catch(() => {});
    return run;
  }

  function isBlobLike(val) {
    return !!val && typeof val === 'object' && typeof val.size === 'number' && typeof val.slice === 'function';
  }

  async function measureBlobDimensions(blob) {
    if (!isBlobLike(blob)) return null;
    try {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(blob);
        const dims = { width: bmp.width, height: bmp.height };
        bmp.close();
        return dims;
      }
    } catch (_) {}
    return null;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error || new Error('Failed reading image blob.'));
      reader.readAsDataURL(blob);
    });
  }

  function gmDownloadPromise(url, name) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => done(new Error('GM_download timed out')), 15000);
      try {
        GM_download({
          url,
          name,
          saveAs: false,
          onload: () => done(),
          onerror: (e) => done(new Error(e?.details || e?.error || 'GM_download failed')),
          ontimeout: () => done(new Error('GM_download timed out')),
        });
      } catch (err) {
        done(err);
      }
    });
  }

  async function saveBlobToDisk(blob, filename, mimeType) {
    const cleanBlob = isBlobLike(blob) ? blob : new Blob([blob], { type: mimeType || 'image/jpeg' });
    const blobUrl = URL.createObjectURL(cleanBlob);
    // Keep blob URL alive long enough for the browser download manager to finish reading it
    setTimeout(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch (_) {}
    }, 60000);

    // 1. Prefer GM_download (extension chrome.downloads API): never blocked by
    //    Chrome's per-origin / opaque-iframe multi-download limiter and always
    //    honors the exact filename.
    if (typeof GM_download === 'function') {
      try {
        await gmDownloadPromise(blobUrl, filename);
        return;
      } catch (_) {
        // Some MV3 extension workers cannot fetch a page-origin blob: URL;
        // retry GM_download with a self-contained data: URL.
        try {
          const dataUrl = await blobToDataUrl(cleanBlob);
          await gmDownloadPromise(dataUrl, filename);
          return;
        } catch (_) {
          // Fall through to main-document <a download>
        }
      }
    }

    // 2. Fallback: same-origin main-document <a download> (real gemini.google.com
    //    origin, NOT Gemini's opaque-origin data: sandboxed iframe which Chrome
    //    blocks after the 1st download).
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function downloadFullSizeViaNative(item, filename, opts = {}) {
    const genEl =
      (item.generatedEl && item.generatedEl.isConnected ? item.generatedEl : null) ||
      item.imgEl?.closest('generated-image') ||
      item.imgEl?.closest('single-image');
    if (!genEl) return null;

    if (!findDirectDownloadButton(genEl) && !findOverflowMenuButton(genEl)) {
      return null;
    }

    return enqueueNativeDownload(async () => {
      const pageWin = getPageWindow();
      const safeDl = pageWin?.SafeDownloader;
      const origDownload = typeof safeDl?.download === 'function' ? safeDl.download : null;

      let hooked = false;
      let capturedResult = null;
      let captureError = null;
      let resolveCapture = null;
      const capturePromise = new Promise((resolve) => {
        resolveCapture = resolve;
      });

      const interceptor = async function (blob, origFileName, mimeType) {
        // Restore immediately so only this triggered download is intercepted
        if (hooked && safeDl.download === interceptor) {
          safeDl.download = origDownload;
          hooked = false;
        }
        const effectiveMime = (isBlobLike(blob) && blob.type) || mimeType || 'image/jpeg';
        const finalName = normalizeFilenameForMime(filename, effectiveMime);
        const dims = await measureBlobDimensions(blob);
        if (dims && item.id) {
          runtime.fullDimsById.set(item.id, dims);
        }
        try {
          if (!opts.dryRun) {
            // Save directly via GM_download / main-document <a download> instead of
            // Gemini's origDownload, which runs inside an opaque data: sandboxed
            // iframe that Chrome blocks after the first file in batch downloads.
            await saveBlobToDisk(blob, finalName, effectiveMime);
          }
          capturedResult = {
            filename: finalName,
            origFileName,
            width: dims?.width || null,
            height: dims?.height || null,
            size: blob?.size || 0,
            mimeType: effectiveMime,
            fullSize: true,
          };
        } catch (err) {
          captureError = err;
        } finally {
          resolveCapture?.();
        }
      };

      if (origDownload) {
        try {
          safeDl.download = interceptor;
          hooked = safeDl.download === interceptor;
        } catch (_) {
          hooked = false;
        }
      }

      const prevSnack = readGeminiSnackbarText();
      try {
        const triggered = await triggerNativeDownloadClick(genEl);
        if (!triggered) return null;

        if (hooked) {
          const startedAt = Date.now();
          const timeoutMs = 35000;
          await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (err) => {
              if (settled) return;
              settled = true;
              clearInterval(pollTimer);
              clearTimeout(deadlineTimer);
              if (err) reject(err);
              else resolve();
            };

            capturePromise.then(() => finish());

            const pollTimer = setInterval(() => {
              if (Date.now() - startedAt < 700) return;
              const snack = readGeminiSnackbarText();
              if (snack && snack !== prevSnack && /couldn['’]?t download|could not download|failed to download/i.test(snack)) {
                finish(new Error(snack));
              }
            }, 250);

            const deadlineTimer = setTimeout(() => {
              finish(new Error('Timed out waiting for Gemini full-size download.'));
            }, timeoutMs);
          });

          if (captureError) throw captureError;
          // Give Gemini's RxJS finalize() a moment to clear its in-flight download lock
          await sleep(280);
          return capturedResult;
        }

        // Fallback if SafeDownloader couldn't be hooked: native download still runs
        // at full resolution (using Gemini's default filename); wait for snackbar completion.
        const waitDeadline = Date.now() + 30000;
        let sawDownloading = false;
        while (Date.now() < waitDeadline) {
          await sleep(250);
          const snack = readGeminiSnackbarText();
          if (!snack || snack === prevSnack) continue;
          if (/downloading/i.test(snack)) {
            sawDownloading = true;
            continue;
          }
          if (/couldn['’]?t download|could not download|failed to download/i.test(snack)) {
            throw new Error(snack);
          }
          if (/image downloaded|downloaded/i.test(snack)) {
            await sleep(300);
            return {
              filename: null,
              width: null,
              height: null,
              size: 0,
              fullSize: true,
              usedDefaultName: true,
            };
          }
          if (sawDownloading) break;
        }
        await sleep(300);
        return {
          filename: null,
          width: null,
          height: null,
          size: 0,
          fullSize: true,
          usedDefaultName: true,
        };
      } finally {
        if (hooked && safeDl && safeDl.download === interceptor) {
          try {
            safeDl.download = origDownload;
          } catch (_) {}
        }
        if (document.querySelector('.cdk-overlay-container .mat-mdc-menu-panel')) {
          closeOpenCdkMenu();
        }
      }
    });
  }

  async function downloadImageFallback(item, filename) {
    const src = item.imgEl?.src || item.src;
    if (!src) throw new Error('Missing image source.');

    // Direct <a download> on same-origin blob: URL — zero CSP violation, zero re-encoding!
    if (src.startsWith('blob:') || src.startsWith('data:')) {
      const a = document.createElement('a');
      a.href = src;
      a.download = filename;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return {
        filename,
        width: item.naturalWidth || null,
        height: item.naturalHeight || null,
        fullSize: false,
      };
    }

    // Fallback for remote URLs: GM_download or canvas export
    if (typeof GM_download === 'function') {
      await new Promise((resolve, reject) => {
        GM_download({
          url: src,
          name: filename,
          onload: resolve,
          onerror: (err) => reject(new Error(err?.error || 'GM_download failed')),
        });
      });
      return {
        filename,
        width: item.naturalWidth || null,
        height: item.naturalHeight || null,
        fullSize: false,
      };
    }

    const img = item.imgEl;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    return {
      filename,
      width: img.naturalWidth || null,
      height: img.naturalHeight || null,
      fullSize: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Direct Parallel Full-Size Download RPC (hNvQHb + c8o8Fe + FIFE alr=yes)
  // ---------------------------------------------------------------------------
  const PARALLEL_DOWNLOAD_CONCURRENCY = 4;
  let rpcReqCounter = Math.floor(Math.random() * 900000) + 100000;
  let rpcDescriptorCache = { convId: null, byResponse: new Map(), fetchedAt: 0 };
  let diskSaveChain = Promise.resolve();

  /**
   * Serializes fast disk-write calls so parallel network downloads never collide
   * when triggering GM_download or fallback <a download> saves.
   *
   * @param {() => Promise<any>} taskFn - Async disk-save operation to enqueue.
   * @returns {Promise<any>} Resolves when the enqueued save completes.
   */
  function enqueueDiskSave(taskFn) {
    const run = diskSaveChain.then(taskFn, taskFn);
    diskSaveChain = run.catch(() => {});
    return run;
  }

  /**
   * Reads Gemini page RPC context (XSRF token, build label, session ID, conversation ID, authuser).
   *
   * @returns {{ at: string, bl: string, fsid: string, convId: string, uPrefix: string, authUser: string|null } | null}
   */
  function getGeminiRpcContext() {
    const pageWin = getPageWindow();
    const wiz = pageWin?.WIZ_global_data;
    const convMatch = location.pathname.match(/\/app\/([a-f0-9]+)/i);
    if (!wiz?.SNlM0e || !wiz?.cfb2h || !wiz?.FdrFJe || !convMatch) return null;

    const uMatch = location.pathname.match(/^(\/u\/(\d+))/);
    return {
      at: String(wiz.SNlM0e),
      bl: String(wiz.cfb2h),
      fsid: String(wiz.FdrFJe),
      convId: `c_${convMatch[1]}`,
      uPrefix: uMatch ? uMatch[1] : '',
      authUser: uMatch ? uMatch[2] : null,
    };
  }

  /**
   * Builds a Gemini batchexecute endpoint URL for the given RPC ID.
   *
   * @param {{ bl: string, fsid: string, uPrefix: string }} ctx - Gemini RPC context.
   * @param {string} rpcId - Batchexecute RPC identifier (e.g. 'hNvQHb' or 'c8o8Fe').
   * @returns {string} Full relative batchexecute URL.
   */
  function buildBatchExecuteUrl(ctx, rpcId) {
    rpcReqCounter += 100;
    const params = new URLSearchParams({
      rpcids: rpcId,
      'source-path': location.pathname,
      bl: ctx.bl,
      'f.sid': ctx.fsid,
      hl: 'en',
      _reqid: String(rpcReqCounter),
      rt: 'c',
    });
    return `${ctx.uPrefix}/_/BardChatUi/data/batchexecute?${params.toString()}`;
  }

  /**
   * Extracts and JSON-parses the payload string for a given RPC ID from a batchexecute response.
   *
   * @param {string} text - Raw batchexecute response body.
   * @param {string} rpcId - Target RPC identifier.
   * @returns {any|null} Parsed RPC JSON payload or null if not found.
   */
  function parseBatchExecutePayload(text, rpcId) {
    const cleaned = String(text || '').replace(/^\)\]\}'\s*/, '');
    for (const line of cleaned.split('\n')) {
      if (!line.startsWith('[')) continue;
      try {
        const frames = JSON.parse(line);
        if (!Array.isArray(frames)) continue;
        for (const frame of frames) {
          if (Array.isArray(frame) && frame[0] === 'wrb.fr' && frame[1] === rpcId && typeof frame[2] === 'string') {
            return JSON.parse(frame[2]);
          }
        }
      } catch (_) {}
    }
    return null;
  }

  /**
   * Calls Gemini's hNvQHb (ReadChat) RPC to collect generated-image descriptors for every turn
   * in the active conversation so c8o8Fe downloads can run concurrently without the UI lock.
   *
   * @param {boolean} [forceRefresh=false] - Bypass cached descriptors for the current conversation.
   * @returns {Promise<Map<string, Array<{ convId: string, respId: string, rcId: string, img: any[] }>>>}
   */
  async function fetchConversationImageDescriptors(forceRefresh = false) {
    const ctx = getGeminiRpcContext();
    if (!ctx) return new Map();

    if (
      !forceRefresh &&
      rpcDescriptorCache.convId === ctx.convId &&
      rpcDescriptorCache.byResponse.size > 0 &&
      Date.now() - rpcDescriptorCache.fetchedAt < 60000
    ) {
      return rpcDescriptorCache.byResponse;
    }

    const byResponse = new Map();
    let cursor = null;

    // Fetch up to 3 pages (300 turns) if conversation is long
    for (let page = 0; page < 3; page++) {
      const fReq = JSON.stringify([
        [['hNvQHb', JSON.stringify([ctx.convId, 100, cursor, 1, [0], [4], null, 1]), null, 'generic']],
      ]);
      const res = await fetch(buildBatchExecuteUrl(ctx, 'hNvQHb'), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
          'x-same-domain': '1',
        },
        body: new URLSearchParams({ 'f.req': fReq, at: ctx.at }).toString(),
        credentials: 'include',
      });
      if (!res.ok) throw new Error(`ReadChat RPC failed (HTTP ${res.status})`);

      const payload = parseBatchExecutePayload(await res.text(), 'hNvQHb');
      const turns = Array.isArray(payload?.[0]) ? payload[0] : [];

      for (const turn of turns) {
        const respId = turn?.[0]?.[1];
        if (!respId || byResponse.has(respId)) continue;
        const cands = Array.isArray(turn?.[3]?.[0]) ? turn[3][0] : [];
        const cand = cands.find((c) => Array.isArray(c?.[12]?.[7]?.[0]) && c[12][7][0].length > 0) || cands[0];
        if (!cand) continue;

        const rcId = cand[0];
        const genImgs = Array.isArray(cand?.[12]?.[7]?.[0]) ? cand[12][7][0] : [];
        const list = [];
        for (const img of genImgs) {
          if (Array.isArray(img) && typeof img[8] === 'string') {
            list.push({ convId: ctx.convId, respId, rcId, img });
          }
        }
        if (list.length) byResponse.set(respId, list);
      }

      const nextCursor = typeof payload?.[1] === 'string' && payload[1] ? payload[1] : null;
      if (!nextCursor || turns.length < 100) break;
      cursor = nextCursor;
    }

    rpcDescriptorCache = { convId: ctx.convId, byResponse, fetchedAt: Date.now() };
    return byResponse;
  }

  /**
   * Resolves the cached or freshly fetched hNvQHb descriptor matching a detected DOM image item.
   *
   * @param {object} item - Entry from runtime.detectedImages.
   * @returns {Promise<{ convId: string, respId: string, rcId: string, img: any[] } | null>}
   */
  async function getImageDescriptorForItem(item) {
    if (!item?.responseId) return null;
    try {
      let map = await fetchConversationImageDescriptors(false);
      let desc = map.get(item.responseId)?.[item.imgIdx] || null;
      if (!desc) {
        map = await fetchConversationImageDescriptors(true);
        desc = map.get(item.responseId)?.[item.imgIdx] || null;
      }
      return desc;
    } catch (_) {
      return null;
    }
  }

  /**
   * Builds the c8o8Fe (DownloadGeneratedImage) RPC payload from an hNvQHb image descriptor.
   *
   * @param {{ convId: string, respId: string, rcId: string, img: any[] }} desc - Image descriptor.
   * @returns {any[]} Serialized RPC argument array for c8o8Fe.
   */
  function buildDownloadRpcPayload(desc) {
    const { convId, respId, rcId, img } = desc;
    const token = img?.[0]?.[3]?.[5] || null;
    const contentUri = img?.[1]?.[0] || null;
    const meta3 = Array.isArray(img?.[3]) ? img[3] : [];
    const imId = img?.[8] || null;

    return [
      [
        [null, null, null, [null, null, null, null, null, token]],
        [contentUri, 0],
        null,
        [
          meta3[0] ?? 24,
          meta3[1] ?? '',
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          null,
          meta3[16] ? 1 : 0,
          null,
          meta3[18] ?? null,
          null,
          null,
          null,
          meta3[22] || null,
        ],
        null,
        null,
        null,
        null,
        imId,
        null,
      ],
      [respId, rcId, convId, null, null],
      1,
      0,
      1,
    ];
  }

  /**
   * Appends full-size download FIFE flags (=s0-d-I) and alr=yes / authuser query params to a FIFE URL.
   *
   * @param {string} rawUrl - Base FIFE URL returned by c8o8Fe.
   * @param {string|null} authUser - Google account index (e.g. '2') or null.
   * @returns {string} Ready-to-fetch FIFE URL.
   */
  function buildFullSizeFifeUrl(rawUrl, authUser) {
    const u = new URL(rawUrl);
    u.pathname = u.pathname.replace(/=[^/]+$/, '') + '=s0-d-I';
    if (authUser !== null && authUser !== undefined) {
      u.searchParams.set('authuser', String(authUser));
    }
    u.searchParams.set('alr', 'yes');
    return u.toString();
  }

  /**
   * Follows Gemini's FIFE application-level redirect (alr=yes) chain and returns the image Blob.
   *
   * @param {string} rawUrl - Base FIFE URL returned by c8o8Fe.
   * @param {string|null} authUser - Google account index or null.
   * @returns {Promise<{ blob: Blob, mimeType: string }>} Downloaded full-resolution image blob.
   */
  async function fetchFifeImageBlob(rawUrl, authUser) {
    let currentUrl = buildFullSizeFifeUrl(rawUrl, authUser);

    for (let hop = 0; hop < 6; hop++) {
      const res = await fetch(currentUrl, { credentials: 'include' });
      if (!res.ok) throw new Error(`FIFE download failed (HTTP ${res.status})`);

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (contentType.startsWith('image/') || contentType.startsWith('application/octet-stream')) {
        const blob = await res.blob();
        const effectiveMime = (blob.type && blob.type.startsWith('image/') ? blob.type : contentType) || 'image/jpeg';
        return { blob, mimeType: effectiveMime };
      }

      if (contentType.startsWith('text/plain')) {
        const nextUrl = (await res.text()).trim();
        if (nextUrl.startsWith('https://')) {
          currentUrl = nextUrl;
          continue;
        }
      }

      throw new Error(`Unexpected FIFE content-type: ${contentType || 'unknown'}`);
    }

    throw new Error('Exceeded FIFE redirect hop limit.');
  }

  /**
   * Downloads a full-resolution upsampled image directly via Gemini's c8o8Fe RPC and FIFE chain,
   * bypassing Gemini's client-side single-download lock so multiple downloads can run in parallel.
   *
   * @param {object} item - Entry from runtime.detectedImages.
   * @param {string} filename - Desired output filename.
   * @param {{ convId: string, respId: string, rcId: string, img: any[] }|null} descriptor - Pre-fetched image descriptor.
   * @param {{ dryRun?: boolean }} [opts={}] - Optional execution flags.
   * @returns {Promise<object|null>} Download result metadata or null if RPC context/descriptor unavailable.
   */
  async function downloadFullSizeViaRpc(item, filename, descriptor, opts = {}) {
    const ctx = getGeminiRpcContext();
    if (!ctx) return null;

    const desc = descriptor || (await getImageDescriptorForItem(item));
    if (!desc) return null;

    const cPayload = buildDownloadRpcPayload(desc);
    const fReq = JSON.stringify([[['c8o8Fe', JSON.stringify(cPayload), null, 'generic']]]);

    const rpcRes = await fetch(buildBatchExecuteUrl(ctx, 'c8o8Fe'), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded;charset=utf-8',
        'x-same-domain': '1',
      },
      body: new URLSearchParams({ 'f.req': fReq, at: ctx.at }).toString(),
      credentials: 'include',
    });
    if (!rpcRes.ok) throw new Error(`DownloadGeneratedImage RPC failed (HTTP ${rpcRes.status})`);

    const parsed = parseBatchExecutePayload(await rpcRes.text(), 'c8o8Fe');
    const downloadUrl = typeof parsed?.[0] === 'string' && parsed[0].startsWith('https://') ? parsed[0] : null;
    if (!downloadUrl) throw new Error('DownloadGeneratedImage RPC returned no download URL.');

    const { blob, mimeType } = await fetchFifeImageBlob(downloadUrl, ctx.authUser);
    const finalName = normalizeFilenameForMime(filename, mimeType);
    const dims = await measureBlobDimensions(blob);
    if (dims && item.id) {
      runtime.fullDimsById.set(item.id, dims);
    }

    if (!opts.dryRun) {
      await enqueueDiskSave(async () => {
        await saveBlobToDisk(blob, finalName, mimeType);
        // Tiny stagger only when falling back to <a download> without GM_download
        if (typeof GM_download !== 'function') await sleep(120);
      });
    }

    return {
      filename: finalName,
      width: dims?.width || null,
      height: dims?.height || null,
      size: blob?.size || 0,
      mimeType,
      fullSize: true,
      viaRpc: true,
    };
  }

  /**
   * Executes an async worker over an array of items with bounded concurrency.
   *
   * @template T, R
   * @param {T[]} items - Input items to process.
   * @param {number} concurrency - Maximum number of concurrent workers.
   * @param {(item: T, index: number) => Promise<R>} worker - Async work function.
   * @returns {Promise<R[]>} Results ordered by original item index.
   */
  async function runWithConcurrency(items, concurrency, worker) {
    const results = new Array(items.length);
    let nextIdx = 0;
    const workerCount = Math.max(1, Math.min(concurrency, items.length));

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIdx < items.length) {
          const i = nextIdx++;
          results[i] = await worker(items[i], i);
        }
      })
    );
    return results;
  }

  /**
   * Downloads a generated image at full resolution: prefers direct parallelizable c8o8Fe RPC,
   * falls back to Gemini's native download menu pipeline, and finally to the preview blob.
   *
   * @param {object} item - Entry from runtime.detectedImages.
   * @param {string} filename - Desired output filename.
   * @param {{ dryRun?: boolean, descriptor?: object|null }} [opts={}] - Optional execution flags.
   * @returns {Promise<object>} Download result metadata.
   */
  async function downloadImageItem(item, filename, opts = {}) {
    // 1. Direct c8o8Fe + FIFE RPC: full resolution (e.g. 1728x2304), parallelizable, no UI lock.
    try {
      const rpcRes = await downloadFullSizeViaRpc(item, filename, opts.descriptor || null, opts);
      if (rpcRes) return rpcRes;
    } catch (_) {
      // Fall back cleanly to native UI download pipeline
    }

    // 2. Native Gemini menu pipeline (serialized, full resolution).
    const nativeRes = await downloadFullSizeViaNative(item, filename, opts);
    if (nativeRes) return nativeRes;

    // 3. Last-resort preview blob download.
    return downloadImageFallback(item, filename);
  }

  // ---------------------------------------------------------------------------
  // Application Controller & State
  // ---------------------------------------------------------------------------
  const state = loadState();

  const runtime = {
    altMode: false,
    panelOpen: false,
    stagedRefs: [], // [{ id, file, url, name }]
    detectedImages: [],
    selectedImageId: null,
    selectedTiles: [], // ordered array of 1-based tile numbers
    selectedExports: new Set(),
    fullDimsById: new Map(),
    downloading: {
      active: false,
      current: 0,
      total: 0,
    },
    exportPrefix: loadSavedExportPrefix(),
    exportPrefixCustom: loadSavedExportPrefix() !== null,
    queue: {
      running: false,
      paused: false,
      abortRequested: false,
      items: [], // [{ tileNum, mode, status: 'pending'|'running'|'done'|'error', error? }]
      statusText: '',
    },
    toast: null,
    toastTimer: null,
  };

  function persist() {
    saveState(state);
  }

  // ---------------------------------------------------------------------------
  // Styles (Shadow DOM isolated + minimal light-DOM helper for inline badges)
  // ---------------------------------------------------------------------------
  const SHADOW_CSS = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", Roboto, sans-serif;
      color: #e8eaed;
      font-size: 13px;
      line-height: 1.45;
      --bg: rgba(20, 22, 27, 0.94);
      --bg-elev: rgba(30, 33, 41, 0.95);
      --bg-card: rgba(38, 42, 52, 0.72);
      --border: rgba(255, 255, 255, 0.11);
      --border-strong: rgba(255, 255, 255, 0.22);
      --text: #eef1f6;
      --muted: #9aa3b2;
      --accent: #8ab4f8;
      --accent-strong: #669df6;
      --accent-bg: rgba(138, 180, 248, 0.16);
      --green: #81c995;
      --green-bg: rgba(129, 201, 149, 0.16);
      --red: #f28b82;
      --red-bg: rgba(242, 139, 130, 0.15);
      --amber: #fdd663;
      --radius: 12px;
      --shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(255, 255, 255, 0.08);
    }

    * { box-sizing: border-box; }

    /* Top-right Alt Mode toggle button */
    .gps-trigger {
      position: fixed;
      top: 60px;
      right: 16px;
      z-index: 2147483640;
      display: inline-flex;
      align-items: center;
      gap: 7px;
      height: 36px;
      padding: 0 14px;
      border-radius: 999px;
      border: 1px solid rgba(138, 180, 248, 0.42);
      background: rgba(22, 25, 32, 0.92);
      color: #eef1f6;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: 0.01em;
      cursor: pointer;
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.42), 0 0 0 1px rgba(138, 180, 248, 0.18);
      transition: transform 0.14s ease, background 0.14s ease, border-color 0.14s ease, opacity 0.16s ease;
      user-select: none;
    }
    .gps-trigger:hover {
      transform: translateY(-1px);
      background: rgba(32, 38, 52, 0.96);
      border-color: var(--accent);
    }
    .gps-trigger.open {
      background: linear-gradient(135deg, rgba(102, 157, 246, 0.28), rgba(168, 130, 255, 0.24));
      border-color: var(--accent);
    }
    .gps-trigger .badge {
      padding: 1px 6px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: var(--accent);
      color: #10131a;
    }
    .gps-trigger .kbd {
      font-size: 10px;
      font-weight: 500;
      color: var(--muted);
      padding: 1px 5px;
      border-radius: 5px;
      border: 1px solid var(--border);
      background: rgba(255,255,255,0.04);
    }
    .hidden { display: none !important; }

    /* Main Panel */
    .gps-panel {
      position: fixed;
      top: 104px;
      right: 16px;
      width: 450px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 122px);
      z-index: 2147483639;
      display: flex;
      flex-direction: column;
      background: var(--bg);
      border-radius: 16px;
      box-shadow: var(--shadow);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      overflow: hidden;
      outline: none;
      transition: width 0.18s ease, box-shadow 0.14s ease;
    }
    .gps-panel:focus-within {
      box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55), 0 0 0 1px rgba(138, 180, 248, 0.35);
    }
    .gps-panel.wide {
      width: 660px;
    }

    /* Header */
    .gps-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 11px 14px;
      border-bottom: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.02);
      flex-shrink: 0;
    }
    .gps-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      font-weight: 700;
      font-size: 13.5px;
      color: var(--text);
    }
    .gps-brand-dot {
      color: var(--accent);
      display: inline-flex;
    }
    .gps-header-actions {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    /* Tabs */
    .gps-tabs {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 4px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
      background: rgba(0, 0, 0, 0.16);
      flex-shrink: 0;
    }
    .gps-tab {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 10px;
      border: 1px solid transparent;
      border-radius: 9px;
      background: transparent;
      color: var(--muted);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.12s ease;
    }
    .gps-tab:hover { color: var(--text); background: rgba(255, 255, 255, 0.05); }
    .gps-tab.active {
      color: var(--text);
      background: var(--accent-bg);
      border-color: rgba(138, 180, 248, 0.35);
    }
    .gps-tab .pill-count {
      font-size: 10.5px;
      padding: 0 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.1);
      color: var(--text);
    }

    /* Scroll Body */
    .gps-body {
      padding: 12px 14px 14px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
      scrollbar-width: thin;
      scrollbar-color: rgba(255,255,255,0.2) transparent;
    }

    /* Sections & Controls */
    .section {
      display: flex;
      flex-direction: column;
      gap: 7px;
      padding: 10px 11px;
      border-radius: var(--radius);
      background: var(--bg-card);
      border: 1px solid var(--border);
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .section-title {
      font-size: 11.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }

    .row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .row-between {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    button.icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 28px;
      border-radius: 8px;
      border: 1px solid transparent;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
    }
    button.icon-btn:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.08);
    }

    button.btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.06);
      color: var(--text);
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.12s ease;
    }
    button.btn:hover:not(:disabled) {
      background: rgba(255, 255, 255, 0.12);
      border-color: var(--border-strong);
    }
    button.btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    button.btn-primary {
      background: var(--accent-strong);
      border-color: var(--accent);
      color: #0c1220;
    }
    button.btn-primary:hover:not(:disabled) {
      background: var(--accent);
    }
    button.btn-danger {
      background: var(--red-bg);
      border-color: rgba(242, 139, 130, 0.35);
      color: var(--red);
    }
    button.btn-sm {
      padding: 4px 8px;
      font-size: 11.5px;
      border-radius: 7px;
    }

    .chip {
      padding: 4px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.04);
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.12s ease;
    }
    .chip:hover { color: var(--text); border-color: var(--border-strong); }
    .chip.active {
      color: var(--accent);
      background: var(--accent-bg);
      border-color: rgba(138, 180, 248, 0.45);
    }

    textarea, input[type="text"], input[type="number"], select {
      width: 100%;
      border-radius: 9px;
      border: 1px solid var(--border);
      background: rgba(12, 14, 18, 0.72);
      color: var(--text);
      font-family: inherit;
      font-size: 12.5px;
      padding: 8px 10px;
      outline: none;
      transition: border-color 0.12s ease;
    }
    textarea:focus, input:focus, select:focus {
      border-color: var(--accent);
    }
    textarea {
      resize: vertical;
      min-height: 82px;
      line-height: 1.45;
    }
    select { padding: 6px 8px; cursor: pointer; }
    input[type="number"] { width: 56px; padding: 4px 7px; text-align: center; }

    .hint {
      font-size: 11.5px;
      color: var(--muted);
    }
    .preview-box {
      padding: 7px 9px;
      border-radius: 8px;
      background: rgba(138, 180, 248, 0.08);
      border: 1px dashed rgba(138, 180, 248, 0.28);
      font-size: 11.5px;
      color: #c8dcfb;
      word-break: break-word;
    }

    /* Reference Images Dropzone & Thumbs */
    .dropzone {
      border: 1.5px dashed rgba(138, 180, 248, 0.35);
      border-radius: 10px;
      padding: 12px;
      text-align: center;
      cursor: pointer;
      background: rgba(138, 180, 248, 0.05);
      transition: all 0.14s ease;
    }
    .dropzone:hover, .dropzone.dragover {
      border-color: var(--accent);
      background: rgba(138, 180, 248, 0.12);
    }
    .ref-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
      gap: 7px;
      margin-top: 4px;
    }
    .ref-card {
      position: relative;
      aspect-ratio: 3 / 4;
      border-radius: 8px;
      overflow: hidden;
      border: 1.5px solid var(--border);
      background: #111;
    }
    .ref-card.is-main {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px rgba(138, 180, 248, 0.45);
    }
    .ref-card img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .ref-badge {
      position: absolute;
      top: 4px;
      left: 4px;
      padding: 1px 5px;
      border-radius: 5px;
      font-size: 10px;
      font-weight: 700;
      background: rgba(12, 14, 18, 0.82);
      color: #fff;
    }
    .ref-card.is-main .ref-badge {
      background: var(--accent);
      color: #0b1220;
    }
    .ref-actions {
      position: absolute;
      inset: auto 0 0 0;
      display: flex;
      justify-content: space-between;
      padding: 3px;
      background: linear-gradient(transparent, rgba(0, 0, 0, 0.85));
      opacity: 0;
      transition: opacity 0.12s ease;
    }
    .ref-card:hover .ref-actions { opacity: 1; }
    .ref-mini-btn {
      width: 21px;
      height: 21px;
      border-radius: 5px;
      border: none;
      background: rgba(255, 255, 255, 0.16);
      color: #fff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 11px;
      padding: 0;
    }
    .ref-mini-btn:hover { background: rgba(255, 255, 255, 0.3); }
    .ref-mini-btn.del:hover { background: rgba(242, 139, 130, 0.75); }

    /* Source Strip for Tile Picker */
    .source-strip {
      display: flex;
      gap: 7px;
      overflow-x: auto;
      padding-bottom: 4px;
      scrollbar-width: thin;
    }
    .source-thumb {
      position: relative;
      flex: 0 0 auto;
      width: 56px;
      height: 74px;
      border-radius: 8px;
      overflow: hidden;
      border: 2px solid transparent;
      background: #111;
      cursor: pointer;
      padding: 0;
    }
    .source-thumb img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .source-thumb.active {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px rgba(138, 180, 248, 0.45);
    }
    .source-thumb-tag {
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      font-size: 9.5px;
      font-weight: 700;
      text-align: center;
      padding: 2px 2px;
      background: rgba(10, 12, 16, 0.8);
      color: #fff;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    /* Interactive Grid Picker */
    .grid-stage-wrap {
      display: flex;
      justify-content: center;
      background: rgba(0, 0, 0, 0.35);
      border-radius: 10px;
      padding: 6px;
      border: 1px solid var(--border);
    }
    .grid-stage {
      position: relative;
      display: inline-block;
      max-width: 100%;
      line-height: 0;
      border-radius: 7px;
      overflow: hidden;
      user-select: none;
    }
    .grid-stage img {
      display: block;
      max-width: 100%;
      max-height: 350px;
      width: auto;
      height: auto;
    }
    .gps-panel.wide .grid-stage img {
      max-height: 490px;
    }

    /* Sticky Panel Footer */
    .gps-footer {
      padding: 10px 14px;
      border-top: 1px solid var(--border);
      background: rgba(16, 18, 24, 0.96);
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .grid-overlay {
      position: absolute;
      inset: 0;
      display: grid;
    }
    .grid-cell {
      position: relative;
      border: 1px solid rgba(255, 255, 255, 0.32);
      background: rgba(0, 0, 0, 0.06);
      cursor: pointer;
      transition: background 0.1s ease, box-shadow 0.1s ease;
    }
    .grid-cell:hover {
      background: rgba(138, 180, 248, 0.2);
      box-shadow: inset 0 0 0 2px rgba(138, 180, 248, 0.75);
    }
    .grid-cell.selected {
      background: rgba(138, 180, 248, 0.26);
      box-shadow: inset 0 0 0 2.5px var(--accent);
    }
    .cell-num {
      position: absolute;
      top: 5px;
      left: 5px;
      min-width: 21px;
      height: 21px;
      padding: 0 5px;
      border-radius: 6px;
      background: rgba(12, 14, 20, 0.76);
      color: #eef1f6;
      font-size: 11px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      line-height: 1;
      backdrop-filter: blur(4px);
    }
    .grid-cell.selected .cell-num {
      background: var(--accent);
      color: #0b1220;
    }
    .cell-order {
      position: absolute;
      bottom: 5px;
      right: 5px;
      padding: 2px 6px;
      border-radius: 999px;
      background: #101520;
      border: 1px solid var(--accent);
      color: var(--accent);
      font-size: 10px;
      font-weight: 700;
      line-height: 1.1;
    }
    .cell-trim-guide {
      position: absolute;
      border: 1px dashed rgba(253, 214, 99, 0.85);
      pointer-events: none;
    }

    /* Mode Segmented Switch */
    .segmented {
      display: inline-flex;
      padding: 2px;
      border-radius: 9px;
      background: rgba(0, 0, 0, 0.32);
      border: 1px solid var(--border);
    }
    .segmented button {
      border: none;
      background: transparent;
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 7px;
      cursor: pointer;
    }
    .segmented button.active {
      background: var(--accent-bg);
      color: var(--accent);
    }

    /* Queue Status Card */
    .queue-box {
      padding: 9px 10px;
      border-radius: 10px;
      background: rgba(102, 157, 246, 0.12);
      border: 1px solid rgba(138, 180, 248, 0.35);
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .queue-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }
    .q-chip {
      padding: 2px 7px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
      border: 1px solid var(--border);
      background: rgba(0,0,0,0.28);
      color: var(--muted);
    }
    .q-chip.running { border-color: var(--accent); color: var(--accent); background: var(--accent-bg); }
    .q-chip.done { border-color: rgba(129, 201, 149, 0.4); color: var(--green); background: var(--green-bg); }
    .q-chip.error { border-color: rgba(242, 139, 130, 0.4); color: var(--red); background: var(--red-bg); }

    /* Export Grid */
    .export-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
      gap: 8px;
    }
    .export-card {
      position: relative;
      border-radius: 10px;
      overflow: hidden;
      border: 1.5px solid var(--border);
      background: #12141a;
      cursor: pointer;
      display: flex;
      flex-direction: column;
    }
    .export-card.checked {
      border-color: var(--accent);
      box-shadow: 0 0 0 1px rgba(138, 180, 248, 0.45);
    }
    .export-thumb-wrap {
      position: relative;
      aspect-ratio: 3 / 4;
      background: #0a0b0e;
      overflow: hidden;
    }
    .export-thumb-wrap img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      display: block;
    }
    .export-check {
      position: absolute;
      top: 6px;
      left: 6px;
      width: 20px;
      height: 20px;
      border-radius: 6px;
      border: 1.5px solid rgba(255,255,255,0.65);
      background: rgba(12, 14, 18, 0.72);
      color: #0b1220;
      font-weight: 800;
      font-size: 12px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .export-card.checked .export-check {
      background: var(--accent);
      border-color: var(--accent);
    }
    .export-kind {
      position: absolute;
      top: 6px;
      right: 6px;
      padding: 2px 6px;
      border-radius: 5px;
      font-size: 10px;
      font-weight: 700;
      background: rgba(12, 14, 18, 0.8);
      color: #fff;
    }
    .export-kind.single {
      background: rgba(129, 201, 149, 0.9);
      color: #091a10;
    }
    .export-meta {
      padding: 6px 7px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      background: rgba(255,255,255,0.03);
    }
    .export-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .export-dims {
      font-size: 10px;
      color: var(--muted);
    }

    /* Toast */
    .gps-toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 2147483645;
      padding: 9px 14px;
      border-radius: 10px;
      background: rgba(20, 23, 30, 0.96);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-size: 12.5px;
      font-weight: 500;
      box-shadow: 0 10px 28px rgba(0,0,0,0.45);
      max-width: 340px;
    }
    .gps-toast.error { border-color: rgba(242, 139, 130, 0.5); color: var(--red); }
    .gps-toast.success { border-color: rgba(129, 201, 149, 0.5); color: var(--green); }
  `;

  const LIGHT_CSS = `
    body:not([data-gps-alt="1"]) .gps-inline-pick-btn {
      display: none !important;
    }
    .gps-inline-pick-btn {
      position: absolute !important;
      left: 12px !important;
      bottom: 12px !important;
      z-index: 50 !important;
      display: inline-flex !important;
      align-items: center !important;
      gap: 6px !important;
      padding: 6px 11px !important;
      border-radius: 999px !important;
      border: 1px solid rgba(138, 180, 248, 0.55) !important;
      background: rgba(18, 21, 28, 0.88) !important;
      color: #eef1f6 !important;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      cursor: pointer !important;
      backdrop-filter: blur(10px) !important;
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.4) !important;
      transition: transform 0.12s ease, background 0.12s ease !important;
    }
    .gps-inline-pick-btn:hover {
      transform: translateY(-1px) !important;
      background: rgba(34, 44, 64, 0.96) !important;
    }
  `;

  // ---------------------------------------------------------------------------
  // Shadow DOM Mount
  // ---------------------------------------------------------------------------
  const lightStyle = document.createElement('style');
  lightStyle.id = 'gps-light-style';
  lightStyle.textContent = LIGHT_CSS;
  document.head.appendChild(lightStyle);

  const host = document.createElement('div');
  host.id = 'gemini-photoshoot-studio-root';
  const shadow = host.attachShadow({ mode: 'open' });

  // Prevent keyboard, clipboard, and drag/drop events from bubbling out of the
  // Shadow DOM to Gemini's global listeners (which see document.activeElement
  // as the host <div> rather than the inner control and steal focus/files).
  const stopEventPropagation = (e) => e.stopPropagation();
  for (const evt of [
    'keydown',
    'keypress',
    'keyup',
    'beforeinput',
    'input',
    'paste',
    'copy',
    'cut',
    'dragenter',
    'dragover',
    'dragleave',
    'drop',
  ]) {
    host.addEventListener(evt, stopEventPropagation);
  }

  function isPanelFocused() {
    if (!runtime.panelOpen) return false;
    const panel = shadow.querySelector('.gps-panel');
    if (!panel || document.activeElement !== host) return false;
    const active = shadow.activeElement;
    return active === panel || (!!active && panel.contains(active));
  }

  function isTextEditable(el) {
    if (!el) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return ['text', 'search', 'url', 'email', 'password', 'number'].includes(t);
    }
    return !!el.isContentEditable;
  }

  function clearExternalSelection() {
    try {
      const sel = window.getSelection?.();
      if (!sel || sel.rangeCount === 0 || !sel.anchorNode) return;
      const anchorRoot = sel.anchorNode.getRootNode?.();
      if (anchorRoot !== shadow && !host.contains(sel.anchorNode)) {
        sel.removeAllRanges();
      }
    } catch (_) {}
  }

  function extractClipboardImageFiles(clipboardData) {
    if (!clipboardData) return [];
    const files = [];
    if (clipboardData.files && clipboardData.files.length) {
      for (const f of clipboardData.files) {
        if (f && f.type && f.type.startsWith('image/')) files.push(f);
      }
    }
    if (!files.length && clipboardData.items && clipboardData.items.length) {
      for (const item of clipboardData.items) {
        if (item.kind === 'file' && item.type && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    return files;
  }

  const shadowStyle = document.createElement('style');
  shadowStyle.textContent = SHADOW_CSS;
  shadow.appendChild(shadowStyle);

  const appRoot = document.createElement('div');
  shadow.appendChild(appRoot);
  document.body.appendChild(host);

  function showToast(msg, kind = 'info', duration = 3000) {
    runtime.toast = { msg, kind };
    clearTimeout(runtime.toastTimer);
    renderToastOnly();
    runtime.toastTimer = setTimeout(() => {
      runtime.toast = null;
      renderToastOnly();
    }, duration);
  }

  let toastEl = null;
  function renderToastOnly() {
    if (toastEl) {
      toastEl.remove();
      toastEl = null;
    }
    if (runtime.toast) {
      toastEl = h('div', { class: `gps-toast ${runtime.toast.kind}` }, runtime.toast.msg);
      shadow.appendChild(toastEl);
    }
  }

  // ---------------------------------------------------------------------------
  // Inline "Pick Tiles" buttons on generated images (visible only in Alt Mode)
  // ---------------------------------------------------------------------------
  function syncInlineImageButtons() {
    const images = GeminiDOM.getGeneratedImages();
    runtime.detectedImages = images;

    // Auto-select latest grid (or latest image) if none selected or current disappeared
    const stillExists = images.some((i) => i.id === runtime.selectedImageId);
    if (!stillExists) {
      const latestGrid = [...images].reverse().find((i) => i.isGrid);
      runtime.selectedImageId = latestGrid?.id || images[images.length - 1]?.id || null;
      runtime.selectedTiles = [];
    }

    if (!runtime.exportPrefixCustom) {
      const detectedTitle = sanitizeFilenamePrefix(GeminiDOM.getChatTitle());
      if (detectedTitle) {
        runtime.exportPrefix = detectedTitle;
      } else if (runtime.exportPrefix === null) {
        runtime.exportPrefix = '';
      }
    }

    // Attach lightweight inline trigger on each generated image container
    for (const item of images) {
      const container = item.imgEl.closest('.image-container, .overlay-container');
      if (!container) continue;
      if (getComputedStyle(container).position === 'static') {
        container.style.position = 'relative';
      }
      let btn = container.querySelector('.gps-inline-pick-btn');
      if (!btn) {
        btn = h(
          'button',
          {
            type: 'button',
            class: 'gps-inline-pick-btn',
            title: 'Open in Photoshoot Studio tile picker',
          },
          '⊞ Pick Tiles'
        );
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          runtime.selectedImageId = item.id;
          runtime.selectedTiles = [];
          state.activeTab = 'tiles';
          runtime.panelOpen = true;
          persist();
          render({ focusPanel: true });
        });
        container.appendChild(btn);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Reference Images Staging Helpers
  // ---------------------------------------------------------------------------
  function addRefFiles(fileList) {
    const incoming = Array.from(fileList || []).filter((f) => f && f.type && f.type.startsWith('image/'));
    if (!incoming.length) {
      showToast('No image files found.', 'error');
      return;
    }
    for (const file of incoming) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const url = URL.createObjectURL(file);
      runtime.stagedRefs.push({ id, file, url, name: file.name || `ref-${runtime.stagedRefs.length + 1}.png` });
    }
    showToast(`Added ${incoming.length} reference image${incoming.length > 1 ? 's' : ''}.`, 'success');
    render();
  }

  function removeRef(id) {
    const idx = runtime.stagedRefs.findIndex((r) => r.id === id);
    if (idx === -1) return;
    URL.revokeObjectURL(runtime.stagedRefs[idx].url);
    runtime.stagedRefs.splice(idx, 1);
    render();
  }

  function makeRefMain(id) {
    const idx = runtime.stagedRefs.findIndex((r) => r.id === id);
    if (idx <= 0) return;
    const [item] = runtime.stagedRefs.splice(idx, 1);
    runtime.stagedRefs.unshift(item);
    render();
  }

  function clearRefs() {
    for (const r of runtime.stagedRefs) URL.revokeObjectURL(r.url);
    runtime.stagedRefs = [];
    render();
  }

  // ---------------------------------------------------------------------------
  // Tile Upscale Queue Runner (Parallel Batches in Text Ref, Sequential in Crop)
  // ---------------------------------------------------------------------------
  /**
   * Runs the tile generation queue, batching tiles into parallel multi-image prompts
   * in Text Ref mode (per state.tileBatchSize) or one-by-one in Crop & Upload mode.
   *
   * @returns {Promise<void>}
   */
  async function startTileQueue() {
    if (runtime.queue.running) return;
    const source = runtime.detectedImages.find((i) => i.id === runtime.selectedImageId);
    if (!source) {
      showToast('Select a generated grid image first.', 'error');
      return;
    }
    if (!runtime.selectedTiles.length) {
      showToast('Click one or more tiles on the grid first.', 'error');
      return;
    }

    const batches =
      state.upscaleMode === 'crop'
        ? runtime.selectedTiles.map((tileNum) => [tileNum])
        : chunkTiles(runtime.selectedTiles, state.tileBatchSize);

    runtime.queue = {
      running: true,
      paused: false,
      abortRequested: false,
      items: batches.map((tiles) => ({
        tiles,
        mode: state.upscaleMode,
        status: 'pending',
      })),
      statusText: 'Starting queue...',
    };
    render();

    try {
      for (let i = 0; i < runtime.queue.items.length; i++) {
        const job = runtime.queue.items[i];
        const jobLabel = formatTilesLabel(job.tiles);

        // Handle pause
        while (runtime.queue.paused && !runtime.queue.abortRequested) {
          runtime.queue.statusText = `Paused before ${jobLabel}`;
          render();
          await sleep(300);
        }
        if (runtime.queue.abortRequested) break;

        job.status = 'running';
        runtime.queue.statusText = `${jobLabel} (${i + 1}/${runtime.queue.items.length}): preparing...`;
        render();

        try {
          // Wait if Gemini is currently busy from a manual prompt
          while (GeminiDOM.isGenerating() && !runtime.queue.abortRequested) {
            runtime.queue.statusText = 'Waiting for current Gemini response...';
            render();
            await sleep(500);
          }
          if (runtime.queue.abortRequested) break;

          const prompt = buildTileJobPrompt(job.tiles, job.mode);
          const files = [];

          if (job.mode === 'crop') {
            runtime.queue.statusText = `${jobLabel}: cropping from grid...`;
            render();
            const cropped = await cropTileToFile(
              source.imgEl,
              job.tiles[0],
              state.rows,
              state.cols,
              state.cropTrimPct
            );
            files.push(cropped);
          }

          const res = await GeminiDOM.sendAndWaitForCompletion({
            prompt,
            files,
            expectedImageCount: job.tiles.length,
            onProgress: (txt) => {
              runtime.queue.statusText = `${jobLabel} (${i + 1}/${runtime.queue.items.length}): ${txt}`;
              render();
            },
            shouldAbort: () => runtime.queue.abortRequested,
          });

          if (res.aborted) {
            job.status = 'pending';
            break;
          }

          job.status = 'done';
          syncInlineImageButtons();
          render();

          // Polite cooldown before next batch
          if (i < runtime.queue.items.length - 1 && !runtime.queue.abortRequested) {
            runtime.queue.statusText = `Done ${jobLabel}. Cooling down...`;
            render();
            await sleep(state.cooldownMs);
          }
        } catch (err) {
          job.status = 'error';
          job.error = err.message || String(err);
          showToast(`${jobLabel} failed: ${job.error}`, 'error', 4500);
          render();
        }
      }
    } finally {
      const totalTilesCount = runtime.queue.items.reduce((sum, x) => sum + x.tiles.length, 0);
      const doneTilesCount = runtime.queue.items
        .filter((x) => x.status === 'done')
        .reduce((sum, x) => sum + x.tiles.length, 0);
      const aborted = runtime.queue.abortRequested;
      runtime.queue.running = false;
      runtime.queue.paused = false;
      runtime.queue.statusText = aborted
        ? `Stopped (${doneTilesCount}/${totalTilesCount} tiles completed)`
        : `Finished ${doneTilesCount}/${totalTilesCount} tile${doneTilesCount === 1 ? '' : 's'}`;
      syncInlineImageButtons();
      render();
      showToast(runtime.queue.statusText, aborted ? 'info' : 'success');
    }
  }

  /**
   * Fills Gemini's input box with the first tile or first parallel batch without sending.
   *
   * @returns {Promise<void>}
   */
  async function fillFirstTileOnly() {
    const source = runtime.detectedImages.find((i) => i.id === runtime.selectedImageId);
    if (!source) return showToast('Select a source image first.', 'error');
    if (!runtime.selectedTiles.length) return showToast('Click a tile on the grid first.', 'error');

    const firstBatch =
      state.upscaleMode === 'crop'
        ? [runtime.selectedTiles[0]]
        : chunkTiles(runtime.selectedTiles, state.tileBatchSize)[0];

    try {
      const prompt = buildTileJobPrompt(firstBatch, state.upscaleMode);
      if (state.upscaleMode === 'crop') {
        const cropped = await cropTileToFile(
          source.imgEl,
          firstBatch[0],
          state.rows,
          state.cols,
          state.cropTrimPct
        );
        await GeminiDOM.attachFiles([cropped], (m) => showToast(m, 'info', 2000));
      }
      await GeminiDOM.setPromptText(prompt);
      showToast(`Filled ${formatTilesLabel(firstBatch)} into Gemini prompt box.`, 'success');
    } catch (err) {
      showToast(err.message || String(err), 'error');
    }
  }

  async function runMainPhotoshoot({ send }) {
    try {
      const prompt = renderMainTemplate(state.mainPrompt, state.rows, state.cols, state.aspect).trim();
      if (!prompt) return showToast('Main photoshoot prompt is empty.', 'error');

      const files = runtime.stagedRefs.map((r) => r.file);
      if (files.length) {
        await GeminiDOM.attachFiles(files, (m) => showToast(m, 'info', 2500));
      }
      await GeminiDOM.setPromptText(prompt);

      if (send) {
        await GeminiDOM.clickSend();
        showToast(
          files.length
            ? `Sent ${files.length} reference image(s) + photoshoot prompt!`
            : 'Sent photoshoot prompt!',
          'success'
        );
      } else {
        showToast(
          files.length
            ? `Attached ${files.length} image(s) & filled prompt.`
            : 'Filled photoshoot prompt.',
          'success'
        );
      }
    } catch (err) {
      showToast(err.message || String(err), 'error', 4000);
    }
  }

  async function sendRegenPrompt() {
    try {
      const prompt = renderMainTemplate(state.regenPrompt, state.rows, state.cols, state.aspect).trim();
      if (!prompt) return showToast('Regenerate prompt is empty.', 'error');
      await GeminiDOM.setPromptText(prompt);
      await GeminiDOM.clickSend();
      showToast('Sent grid regeneration prompt!', 'success');
    } catch (err) {
      showToast(err.message || String(err), 'error');
    }
  }

  function getActiveExportPrefix() {
    const liveInput = shadow.querySelector('[data-focus-id="export-prefix"]');
    if (liveInput) {
      runtime.exportPrefix = liveInput.value;
      return liveInput.value;
    }
    return runtime.exportPrefix ?? sanitizeFilenamePrefix(GeminiDOM.getChatTitle());
  }

  /**
   * Downloads all selected export images at full resolution using a bounded parallel RPC pool.
   *
   * @returns {Promise<void>}
   */
  async function downloadSelectedExports() {
    if (runtime.downloading.active) return;
    const chosen = runtime.detectedImages.filter((i) => runtime.selectedExports.has(i.id));
    if (!chosen.length) return showToast('Select at least one image to download.', 'error');

    const prefix = getActiveExportPrefix();
    let ok = 0;
    let completed = 0;

    runtime.downloading = { active: true, current: 0, total: chosen.length };
    render();
    showToast(
      `Preparing parallel full-size download (${chosen.length} image${chosen.length === 1 ? '' : 's'})...`,
      'info',
      10000
    );

    try {
      // Pre-fetch all conversation image descriptors in one ReadChat RPC
      let descriptorMap = new Map();
      try {
        descriptorMap = await fetchConversationImageDescriptors(false);
        const missingAny = chosen.some(
          (item) => item.responseId && !descriptorMap.get(item.responseId)?.[item.imgIdx]
        );
        if (missingAny) {
          descriptorMap = await fetchConversationImageDescriptors(true);
        }
      } catch (_) {
        descriptorMap = new Map();
      }

      const concurrency = Math.min(PARALLEL_DOWNLOAD_CONCURRENCY, chosen.length);
      showToast(
        `Downloading ${chosen.length} image${chosen.length === 1 ? '' : 's'} (${concurrency}× parallel)...`,
        'info',
        15000
      );

      await runWithConcurrency(chosen, concurrency, async (item, i) => {
        const filename = buildExportFilename(prefix, i + 1, '.jpg');
        const descriptor = item.responseId ? descriptorMap.get(item.responseId)?.[item.imgIdx] || null : null;

        try {
          await downloadImageItem(item, filename, { descriptor });
          ok++;
        } catch (err) {
          showToast(`Failed downloading ${filename}: ${err.message}`, 'error', 4000);
        } finally {
          completed++;
          runtime.downloading.current = completed;
          render();
          if (completed < chosen.length) {
            showToast(`Downloaded ${completed}/${chosen.length} full-size images...`, 'info', 10000);
          }
        }
      });
    } finally {
      runtime.downloading = { active: false, current: 0, total: 0 };
      render();
    }

    showToast(
      `Downloaded ${ok}/${chosen.length} full-size image${ok === 1 ? '' : 's'}.`,
      ok === chosen.length ? 'success' : 'info'
    );
  }

  // ---------------------------------------------------------------------------
  // Preset Management
  // ---------------------------------------------------------------------------
  function applyPreset(presetId) {
    const p = state.presets.find((x) => x.id === presetId);
    if (!p) return;
    state.activePresetId = p.id;
    state.rows = p.rows || 3;
    state.cols = p.cols || 3;
    state.aspect = p.aspect || '3:4';
    state.mainPrompt = p.mainPrompt ?? state.mainPrompt;
    state.tileTextPrompt = p.tileTextPrompt ?? state.tileTextPrompt;
    state.tileBatchPrompt = p.tileBatchPrompt ?? state.tileBatchPrompt;
    state.tileCropPrompt = p.tileCropPrompt ?? state.tileCropPrompt;
    persist();
    showToast(`Loaded preset "${p.name}"`, 'success', 2000);
    render();
  }

  function saveCurrentPreset(asNew = false) {
    if (asNew) {
      const name = window.prompt('New preset name:', `${state.rows}×${state.cols} Custom`);
      if (!name || !name.trim()) return;
      const newPreset = {
        id: 'preset-' + Date.now(),
        name: name.trim(),
        rows: state.rows,
        cols: state.cols,
        aspect: state.aspect,
        mainPrompt: state.mainPrompt,
        tileTextPrompt: state.tileTextPrompt,
        tileBatchPrompt: state.tileBatchPrompt,
        tileCropPrompt: state.tileCropPrompt,
      };
      state.presets.push(newPreset);
      state.activePresetId = newPreset.id;
      persist();
      showToast(`Saved new preset "${newPreset.name}"`, 'success');
      render();
      return;
    }

    const existing = state.presets.find((x) => x.id === state.activePresetId);
    if (existing) {
      existing.rows = state.rows;
      existing.cols = state.cols;
      existing.aspect = state.aspect;
      existing.mainPrompt = state.mainPrompt;
      existing.tileTextPrompt = state.tileTextPrompt;
      existing.tileBatchPrompt = state.tileBatchPrompt;
      existing.tileCropPrompt = state.tileCropPrompt;
      persist();
      showToast(`Updated preset "${existing.name}"`, 'success');
      render();
    } else {
      saveCurrentPreset(true);
    }
  }

  function deleteCurrentPreset() {
    if (state.presets.length <= 1) {
      return showToast('Keep at least one preset.', 'error');
    }
    const idx = state.presets.findIndex((x) => x.id === state.activePresetId);
    if (idx === -1) return;
    const removed = state.presets.splice(idx, 1)[0];
    state.activePresetId = state.presets[0].id;
    persist();
    showToast(`Deleted preset "${removed.name}"`, 'info');
    render();
  }

  // ---------------------------------------------------------------------------
  // UI Rendering (Pure DOM, Shadow Root)
  // ---------------------------------------------------------------------------
  function renderShootTab() {
    const fileInput = h('input', {
      type: 'file',
      accept: 'image/*',
      multiple: true,
      style: { display: 'none' },
      onChange: (e) => {
        if (e.target.files?.length) addRefFiles(e.target.files);
        e.target.value = '';
      },
    });

    const dropzone = h(
      'div',
      {
        class: 'dropzone',
        tabindex: '0',
        onClick: () => fileInput.click(),
      },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', fontWeight: '600' } },
        ICONS.upload(),
        runtime.stagedRefs.length
          ? `Add more reference images (${runtime.stagedRefs.length} staged)`
          : 'Drop, click, or paste 4–5 reference images'
      ),
      h(
        'div',
        { class: 'hint', style: { marginTop: '3px' } },
        'Image #1 is uploaded first as the primary subject; click ★ on any photo to make it #1.'
      )
    );

    const refGrid = runtime.stagedRefs.length
      ? h(
          'div',
          { class: 'ref-grid' },
          runtime.stagedRefs.map((ref, idx) =>
            h(
              'div',
              { class: `ref-card ${idx === 0 ? 'is-main' : ''}`, title: ref.name },
              h('img', { src: ref.url, alt: ref.name }),
              h('div', { class: 'ref-badge' }, idx === 0 ? '#1 MAIN' : `#${idx + 1}`),
              h(
                'div',
                { class: 'ref-actions' },
                idx > 0
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: 'ref-mini-btn',
                        title: 'Promote to #1 main reference',
                        onClick: (e) => {
                          e.stopPropagation();
                          makeRefMain(ref.id);
                        },
                      },
                      ICONS.star()
                    )
                  : h('span'),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'ref-mini-btn del',
                    title: 'Remove image',
                    onClick: (e) => {
                      e.stopPropagation();
                      removeRef(ref.id);
                    },
                  },
                  '×'
                )
              )
            )
          )
        )
      : null;

    // Grid presets & aspect ratio
    const gridSizes = [
      [3, 3],
      [2, 2],
      [2, 3],
      [3, 2],
      [4, 2],
    ];
    const aspects = ['3:4', '2:3', '4:5', '1:1', '9:16', '16:9'];

    const presetSelect = h(
      'select',
      {
        style: { flex: '1', minWidth: '140px' },
        onChange: (e) => applyPreset(e.target.value),
      },
      state.presets.map((p) =>
        h('option', { value: p.id, selected: p.id === state.activePresetId }, p.name)
      )
    );

    const mainTextarea = h('textarea', {
      value: state.mainPrompt,
      dataset: { focusId: 'main-prompt' },
      placeholder: 'Enter your main photoshoot grid prompt...',
      style: { minHeight: '96px' },
      onInput: (e) => {
        state.mainPrompt = e.target.value;
        persist();
        const pv = shadow.getElementById('gps-main-preview');
        if (pv) pv.textContent = renderMainTemplate(state.mainPrompt, state.rows, state.cols, state.aspect);
      },
    });

    const regenInput = h('input', {
      type: 'text',
      value: state.regenPrompt,
      dataset: { focusId: 'regen-prompt' },
      placeholder: 'Follow-up grid regeneration prompt...',
      style: { flex: '1' },
      onInput: (e) => {
        state.regenPrompt = e.target.value;
        persist();
      },
    });

    const refSection = h(
      'div',
      {
        class: 'section',
        onDragEnter: (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.add('dragover');
        },
        onDragOver: (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.add('dragover');
        },
        onDragLeave: (e) => {
          e.stopPropagation();
          if (!refSection.contains(e.relatedTarget)) {
            dropzone.classList.remove('dragover');
          }
        },
        onDrop: (e) => {
          e.preventDefault();
          e.stopPropagation();
          dropzone.classList.remove('dragover');
          if (e.dataTransfer?.files?.length) addRefFiles(e.dataTransfer.files);
        },
      },
      h(
        'div',
        { class: 'section-head' },
        h('span', { class: 'section-title' }, `Reference Images (${runtime.stagedRefs.length})`),
        runtime.stagedRefs.length
          ? h(
              'button',
              { type: 'button', class: 'btn btn-sm', onClick: clearRefs },
              'Clear All'
            )
          : h('span', { class: 'hint' }, 'Optional if already attached in Gemini')
      ),
      fileInput,
      dropzone,
      refGrid
    );

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },

      // Section 1: Reference images
      refSection,

      // Section 2: Main Photoshoot Prompt & Presets
      h(
        'div',
        { class: 'section' },
        h(
          'div',
          { class: 'section-head' },
          h('span', { class: 'section-title' }, 'Main Photoshoot Prompt'),
          h(
            'div',
            { class: 'row' },
            h('button', { type: 'button', class: 'btn btn-sm', title: 'Update active preset', onClick: () => saveCurrentPreset(false) }, ICONS.save(), 'Save'),
            h('button', { type: 'button', class: 'btn btn-sm', title: 'Save as new preset', onClick: () => saveCurrentPreset(true) }, ICONS.plus(), 'New'),
            h('button', { type: 'button', class: 'icon-btn', title: 'Delete active preset', onClick: deleteCurrentPreset }, ICONS.trash())
          )
        ),
        h('div', { class: 'row' }, presetSelect),

        // Grid + Aspect row
        h(
          'div',
          { class: 'row-between' },
          h(
            'div',
            { class: 'row' },
            h('span', { class: 'hint' }, 'Grid:'),
            gridSizes.map(([r, c]) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `chip ${state.rows === r && state.cols === c ? 'active' : ''}`,
                  onClick: () => {
                    state.rows = r;
                    state.cols = c;
                    runtime.selectedTiles = [];
                    persist();
                    render();
                  },
                },
                `${r}×${c}`
              )
            )
          )
        ),
        h(
          'div',
          { class: 'row' },
          h('span', { class: 'hint' }, 'Aspect:'),
          aspects.map((ar) =>
            h(
              'button',
              {
                type: 'button',
                class: `chip ${state.aspect === ar ? 'active' : ''}`,
                onClick: () => {
                  state.aspect = ar;
                  persist();
                  render();
                },
              },
              ar
            )
          )
        ),

        mainTextarea,

        h(
          'div',
          { class: 'row' },
          h('span', { class: 'hint' }, 'Tokens:'),
          ['{grid}', '{aspect}', '{rows}', '{cols}'].map((tok) =>
            h(
              'button',
              {
                type: 'button',
                class: 'chip',
                onClick: () => insertTokenIntoTextarea(mainTextarea, tok, (v) => { state.mainPrompt = v; persist(); }),
              },
              tok
            )
          )
        ),

        h(
          'div',
          { id: 'gps-main-preview', class: 'preview-box' },
          renderMainTemplate(state.mainPrompt, state.rows, state.cols, state.aspect)
        ),

        h(
          'div',
          { class: 'row', style: { marginTop: '2px' } },
          h(
            'button',
            {
              type: 'button',
              class: 'btn',
              style: { flex: '1' },
              onClick: () => runMainPhotoshoot({ send: false }),
            },
            runtime.stagedRefs.length ? `Attach (${runtime.stagedRefs.length}) & Fill` : 'Fill Prompt'
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-primary',
              style: { flex: '1.3' },
              onClick: () => runMainPhotoshoot({ send: true }),
            },
            ICONS.send(),
            runtime.stagedRefs.length ? `Attach (${runtime.stagedRefs.length}) & Send` : 'Send Grid Prompt'
          )
        )
      ),

      // Section 3: Quick Regenerate Grid
      h(
        'div',
        { class: 'section' },
        h('div', { class: 'section-title' }, 'Quick Grid Follow-up / Regenerate'),
        h(
          'div',
          { class: 'row' },
          regenInput,
          h(
            'button',
            { type: 'button', class: 'btn', onClick: sendRegenPrompt },
            ICONS.send(),
            'Send'
          )
        )
      )
    );
  }

  function insertTokenIntoTextarea(textarea, token, onChange) {
    const start = textarea.selectionStart ?? textarea.value.length;
    const end = textarea.selectionEnd ?? textarea.value.length;
    const next = textarea.value.slice(0, start) + token + textarea.value.slice(end);
    textarea.value = next;
    textarea.focus();
    textarea.setSelectionRange(start + token.length, start + token.length);
    onChange(next);
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function renderTilesTab() {
    const images = runtime.detectedImages;
    const current = images.find((i) => i.id === runtime.selectedImageId) || null;
    const totalTiles = state.rows * state.cols;

    // Source strip
    const sourceStrip = images.length
      ? h(
          'div',
          { class: 'source-strip' },
          images.map((item) =>
            h(
              'button',
              {
                type: 'button',
                class: `source-thumb ${item.id === runtime.selectedImageId ? 'active' : ''}`,
                title: `Turn ${item.turnIdx} · ${item.label} (${item.naturalWidth}×${item.naturalHeight})`,
                onClick: () => {
                  runtime.selectedImageId = item.id;
                  runtime.selectedTiles = [];
                  render();
                },
              },
              h('img', { src: item.src, alt: item.label }),
              h('div', { class: 'source-thumb-tag' }, item.label)
            )
          )
        )
      : h('div', { class: 'hint' }, 'No generated images found in this chat yet. Generate a photoshoot grid first!');

    // Interactive grid stage
    let gridStage = null;
    if (current) {
      const cells = [];
      for (let t = 1; t <= totalTiles; t++) {
        const orderIdx = runtime.selectedTiles.indexOf(t);
        const isSel = orderIdx !== -1;
        const trim = state.cropTrimPct;
        cells.push(
          h(
            'div',
            {
              class: `grid-cell ${isSel ? 'selected' : ''}`,
              title: `Tile ${t} (${tilePositionLabel(t, state.rows, state.cols)})`,
              onClick: () => {
                if (isSel) {
                  runtime.selectedTiles = runtime.selectedTiles.filter((x) => x !== t);
                } else {
                  runtime.selectedTiles = [...runtime.selectedTiles, t];
                }
                render();
              },
            },
            h('span', { class: 'cell-num' }, String(t)),
            isSel ? h('span', { class: 'cell-order' }, `#${orderIdx + 1}`) : null,
            isSel && state.upscaleMode === 'crop' && trim > 0
              ? h('div', {
                  class: 'cell-trim-guide',
                  style: {
                    top: `${trim}%`,
                    left: `${trim}%`,
                    right: `${trim}%`,
                    bottom: `${trim}%`,
                  },
                })
              : null
          )
        );
      }

      gridStage = h(
        'div',
        { class: 'grid-stage-wrap' },
        h(
          'div',
          { class: 'grid-stage' },
          h('img', { src: current.src, alt: current.label }),
          h(
            'div',
            {
              class: 'grid-overlay',
              style: {
                gridTemplateColumns: `repeat(${state.cols}, 1fr)`,
                gridTemplateRows: `repeat(${state.rows}, 1fr)`,
              },
            },
            cells
          )
        )
      );
    }

    // Active tile prompt editor (Parallel Batch vs Single Text Ref vs Crop & Upload)
    const isCropMode = state.upscaleMode === 'crop';
    const isParallelBatch = !isCropMode && state.tileBatchSize !== 1 && runtime.selectedTiles.length !== 1;
    const activeTilePrompt = isCropMode
      ? state.tileCropPrompt
      : isParallelBatch
      ? state.tileBatchPrompt
      : state.tileTextPrompt;

    const previewBatches =
      !isCropMode && runtime.selectedTiles.length
        ? chunkTiles(runtime.selectedTiles, state.tileBatchSize)
        : [];
    const sampleBatch = previewBatches.length
      ? previewBatches[0]
      : isParallelBatch
      ? Array.from(
          { length: Math.min(totalTiles, state.tileBatchSize > 0 ? state.tileBatchSize : Math.min(4, totalTiles)) },
          (_, i) => i + 1
        )
      : [runtime.selectedTiles[0] || 1];

    const renderPreviewText = (tpl) => {
      const rendered = isParallelBatch
        ? renderTileBatchTemplate(tpl, sampleBatch, state.rows, state.cols)
        : renderTileTemplate(tpl, sampleBatch[0], state.rows, state.cols);
      return previewBatches.length > 1 ? `Batch 1/${previewBatches.length}: ${rendered}` : rendered;
    };

    const tileTextarea = h('textarea', {
      value: activeTilePrompt,
      dataset: { focusId: 'tile-prompt' },
      style: { minHeight: '70px' },
      placeholder: isCropMode
        ? 'Prompt sent alongside the cropped tile image...'
        : isParallelBatch
        ? 'Prompt for generating multiple tiles in parallel (use {tiles})...'
        : 'Prompt for generating an individual tile...',
      onInput: (e) => {
        if (isCropMode) state.tileCropPrompt = e.target.value;
        else if (isParallelBatch) state.tileBatchPrompt = e.target.value;
        else state.tileTextPrompt = e.target.value;
        persist();
        const pv = shadow.getElementById('gps-tile-preview');
        if (pv) pv.textContent = renderPreviewText(e.target.value);
      },
    });

    const batchOptions = [
      { value: 1, label: '1 (Seq)' },
      { value: 2, label: '2' },
      { value: 3, label: '3' },
      { value: 4, label: '4' },
      { value: 0, label: 'All' },
    ];
    const activeTokens = isParallelBatch
      ? ['{tiles}', '{count}', '{positions}', '{grid}']
      : ['{tile}', '{row}', '{col}', '{pos}', '{grid}'];

    // Queue status panel
    const queueBox =
      runtime.queue.running || runtime.queue.items.length
        ? h(
            'div',
            { class: 'queue-box' },
            h(
              'div',
              { class: 'row-between' },
              h('span', { style: { fontWeight: '700', fontSize: '12px' } }, runtime.queue.statusText || 'Queue'),
              runtime.queue.running
                ? h(
                    'div',
                    { class: 'row' },
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-sm',
                        onClick: () => {
                          runtime.queue.paused = !runtime.queue.paused;
                          render();
                        },
                      },
                      runtime.queue.paused ? ICONS.play() : ICONS.pause(),
                      runtime.queue.paused ? 'Resume' : 'Pause'
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: 'btn btn-sm btn-danger',
                        onClick: () => {
                          runtime.queue.abortRequested = true;
                          runtime.queue.paused = false;
                          render();
                        },
                      },
                      ICONS.stop(),
                      'Stop'
                    )
                  )
                : h(
                    'button',
                    {
                      type: 'button',
                      class: 'btn btn-sm',
                      onClick: () => {
                        runtime.queue.items = [];
                        runtime.queue.statusText = '';
                        render();
                      },
                    },
                    'Dismiss'
                  )
            ),
            h(
              'div',
              { class: 'queue-chips' },
              runtime.queue.items.map((job) =>
                h(
                  'span',
                  { class: `q-chip ${job.status}`, title: job.error || job.status },
                  `${formatTilesLabel(job.tiles)} · ${
                    job.status === 'done'
                      ? '✓'
                      : job.status === 'running'
                      ? '⚡'
                      : job.status === 'error'
                      ? '✕'
                      : '…'
                  }`
                )
              )
            )
          )
        : null;

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },

      // Section 1: Source image & interactive grid
      h(
        'div',
        { class: 'section' },
        h(
          'div',
          { class: 'section-head' },
          h('span', { class: 'section-title' }, `Pick Grid Image (${images.length})`),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-sm',
              onClick: () => {
                syncInlineImageButtons();
                render();
                showToast(`Found ${runtime.detectedImages.length} generated image(s).`, 'info', 1800);
              },
            },
            ICONS.refresh(),
            'Scan'
          )
        ),
        sourceStrip,

        current
          ? h(
              'div',
              { class: 'row-between', style: { marginTop: '4px' } },
              h(
                'div',
                { class: 'row' },
                h('span', { class: 'hint' }, 'Grid:'),
                h('input', {
                  type: 'number',
                  min: '1',
                  max: '6',
                  value: String(state.rows),
                  dataset: { focusId: 'grid-rows' },
                  title: 'Rows',
                  onChange: (e) => {
                    state.rows = Math.max(1, Math.min(6, Number(e.target.value) || 3));
                    runtime.selectedTiles = runtime.selectedTiles.filter((t) => t <= state.rows * state.cols);
                    persist();
                    render();
                  },
                }),
                h('span', { class: 'hint' }, '×'),
                h('input', {
                  type: 'number',
                  min: '1',
                  max: '6',
                  value: String(state.cols),
                  dataset: { focusId: 'grid-cols' },
                  title: 'Columns',
                  onChange: (e) => {
                    state.cols = Math.max(1, Math.min(6, Number(e.target.value) || 3));
                    runtime.selectedTiles = runtime.selectedTiles.filter((t) => t <= state.rows * state.cols);
                    persist();
                    render();
                  },
                })
              ),
              h(
                'div',
                { class: 'row' },
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-sm',
                    onClick: () => {
                      runtime.selectedTiles = Array.from({ length: totalTiles }, (_, i) => i + 1);
                      render();
                    },
                  },
                  'All'
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'btn btn-sm',
                    onClick: () => {
                      runtime.selectedTiles = [];
                      render();
                    },
                  },
                  'Clear'
                )
              )
            )
          : null,

        gridStage
      ),

      // Section 2: Tile Upscale Mode + Parallel Batch Size + Editable Tile Prompt
      h(
        'div',
        { class: 'section' },
        h(
          'div',
          { class: 'section-head' },
          h(
            'span',
            { class: 'section-title' },
            isCropMode ? 'Crop Tile Prompt' : isParallelBatch ? 'Parallel Tile Prompt' : 'Single Tile Prompt'
          ),
          h(
            'div',
            { class: 'segmented', title: 'Choose text reference (supports parallel batches) or client-side crop & upload' },
            h(
              'button',
              {
                type: 'button',
                class: !isCropMode ? 'active' : '',
                onClick: () => {
                  state.upscaleMode = 'text';
                  persist();
                  render();
                },
              },
              'Text Ref'
            ),
            h(
              'button',
              {
                type: 'button',
                class: isCropMode ? 'active' : '',
                onClick: () => {
                  state.upscaleMode = 'crop';
                  persist();
                  render();
                },
              },
              'Crop & Upload'
            )
          )
        ),

        !isCropMode
          ? h(
              'div',
              { class: 'row-between' },
              h('span', { class: 'hint' }, 'Parallel batch:'),
              h(
                'div',
                { class: 'row' },
                batchOptions.map((opt) =>
                  h(
                    'button',
                    {
                      type: 'button',
                      class: `chip ${state.tileBatchSize === opt.value ? 'active' : ''}`,
                      title:
                        opt.value === 1
                          ? 'Generate 1 tile per turn sequentially'
                          : opt.value === 0
                          ? 'Generate all selected tiles in a single turn'
                          : `Generate up to ${opt.value} tiles per turn in parallel`,
                      onClick: () => {
                        state.tileBatchSize = opt.value;
                        persist();
                        render();
                      },
                    },
                    opt.label
                  )
                )
              )
            )
          : null,

        isCropMode
          ? h(
              'div',
              { class: 'row-between' },
              h('span', { class: 'hint' }, `Border trim inset: ${state.cropTrimPct.toFixed(1)}%`),
              h('input', {
                type: 'range',
                min: '0',
                max: '8',
                step: '0.5',
                value: String(state.cropTrimPct),
                style: { width: '140px' },
                onInput: (e) => {
                  state.cropTrimPct = Number(e.target.value);
                  persist();
                  render();
                },
              })
            )
          : null,

        tileTextarea,

        h(
          'div',
          { class: 'row' },
          h('span', { class: 'hint' }, 'Tokens:'),
          activeTokens.map((tok) =>
            h(
              'button',
              {
                type: 'button',
                class: 'chip',
                onClick: () =>
                  insertTokenIntoTextarea(tileTextarea, tok, (v) => {
                    if (isCropMode) state.tileCropPrompt = v;
                    else if (isParallelBatch) state.tileBatchPrompt = v;
                    else state.tileTextPrompt = v;
                    persist();
                  }),
              },
              tok
            )
          )
        ),

        h(
          'div',
          { id: 'gps-tile-preview', class: 'preview-box' },
          renderPreviewText(activeTilePrompt)
        )
      ),

      queueBox
    );
  }

  function renderExportTab() {
    const images = runtime.detectedImages;
    const singles = images.filter((i) => !i.isGrid);
    const checkedCount = images.filter((i) => runtime.selectedExports.has(i.id)).length;

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      h(
        'div',
        { class: 'section' },
        h(
          'div',
          { class: 'section-head' },
          h('span', { class: 'section-title' }, `Generated Images (${images.length})`),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-sm',
              onClick: () => {
                syncInlineImageButtons();
                render();
              },
            },
            ICONS.refresh(),
            'Refresh'
          )
        ),

        (() => {
          const curPrefix = runtime.exportPrefix ?? sanitizeFilenamePrefix(GeminiDOM.getChatTitle());
          const previewEl = h(
            'div',
            { class: 'hint', style: { fontSize: '11px', marginTop: '-2px' } },
            `Saves as: ${buildExportFilename(curPrefix, 1, '.jpg')}, ${buildExportFilename(curPrefix, 2, '.jpg')}…`
          );
          const onPrefixChange = (e) => {
            runtime.exportPrefix = e.target.value;
            runtime.exportPrefixCustom = true;
            saveExportPrefix(runtime.exportPrefix);
            previewEl.textContent = `Saves as: ${buildExportFilename(runtime.exportPrefix, 1, '.jpg')}, ${buildExportFilename(runtime.exportPrefix, 2, '.jpg')}…`;
          };
          return [
            h(
              'div',
              { class: 'row' },
              h('span', { class: 'hint' }, 'Filename prefix:'),
              h('input', {
                type: 'text',
                value: curPrefix,
                placeholder: 'e.g. MyShoot_',
                dataset: { focusId: 'export-prefix' },
                style: { flex: '1', padding: '5px 8px' },
                onInput: onPrefixChange,
                onChange: onPrefixChange,
              })
            ),
            previewEl,
          ];
        })(),

        h(
          'div',
          { class: 'row-between' },
          h(
            'div',
            { class: 'row' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                disabled: !singles.length,
                onClick: () => {
                  runtime.selectedExports = new Set(singles.map((i) => i.id));
                  render();
                },
              },
              `Singles Only (${singles.length})`
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                onClick: () => {
                  runtime.selectedExports = new Set(images.map((i) => i.id));
                  render();
                },
              },
              'All'
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn-sm',
                onClick: () => {
                  runtime.selectedExports.clear();
                  render();
                },
              },
              'None'
            )
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'btn btn-primary btn-sm',
              disabled: !checkedCount || runtime.downloading.active,
              onClick: downloadSelectedExports,
            },
            ICONS.download(),
            runtime.downloading.active
              ? `Downloading ${runtime.downloading.current}/${runtime.downloading.total}…`
              : `Download (${checkedCount})`
          )
        )
      ),

      images.length
        ? h(
            'div',
            { class: 'export-grid' },
            images.map((item, idx) => {
              const checked = runtime.selectedExports.has(item.id);
              return h(
                'div',
                {
                  class: `export-card ${checked ? 'checked' : ''}`,
                  onClick: () => {
                    if (checked) runtime.selectedExports.delete(item.id);
                    else runtime.selectedExports.add(item.id);
                    render();
                  },
                },
                h(
                  'div',
                  { class: 'export-thumb-wrap' },
                  h('img', { src: item.src, alt: item.label }),
                  h('span', { class: 'export-check' }, checked ? '✓' : ''),
                  h('span', { class: `export-kind ${item.isGrid ? '' : 'single'}` }, item.isGrid ? 'GRID' : item.label)
                ),
                h(
                  'div',
                  { class: 'export-meta' },
                  h(
                    'div',
                    { style: { minWidth: '0' } },
                    h('div', { class: 'export-label' }, `T${item.turnIdx} · ${item.label}`),
                    (() => {
                      const full = runtime.fullDimsById.get(item.id);
                      return h(
                        'div',
                        {
                          class: 'export-dims',
                          title: full
                            ? `Full size: ${full.width}×${full.height}`
                            : `Chat preview: ${item.naturalWidth}×${item.naturalHeight} (downloads full size)`,
                        },
                        full ? `${full.width}×${full.height}` : `${item.naturalWidth}×${item.naturalHeight} · full on DL`
                      );
                    })()
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'icon-btn',
                      title: 'Download full-size image',
                      disabled: runtime.downloading.active,
                      onClick: async (e) => {
                        e.stopPropagation();
                        if (runtime.downloading.active) return;
                        const prefix = getActiveExportPrefix();
                        const filename = buildExportFilename(prefix, idx + 1, '.jpg');
                        runtime.downloading = { active: true, current: 1, total: 1 };
                        render();
                        showToast('Downloading full-size image...', 'info', 10000);
                        try {
                          const res = await downloadImageItem(item, filename);
                          const dimsTxt = res?.width && res?.height ? ` (${res.width}×${res.height})` : '';
                          const nameTxt = res?.filename || filename;
                          showToast(`Downloaded ${nameTxt}${dimsTxt}`, 'success', 2800);
                        } catch (err) {
                          showToast(err.message, 'error', 4000);
                        } finally {
                          runtime.downloading = { active: false, current: 0, total: 0 };
                          render();
                        }
                      },
                    },
                    ICONS.download()
                  )
                )
              );
            })
          )
        : h('div', { class: 'section hint', style: { textAlign: 'center', padding: '20px' } }, 'No generated images in this chat yet.')
    );
  }

  function renderPanelFooter() {
    if (state.activeTab === 'tiles') {
      const isCropMode = state.upscaleMode === 'crop';
      const count = runtime.selectedTiles.length;
      const batches = !isCropMode && count ? chunkTiles(runtime.selectedTiles, state.tileBatchSize) : [];
      const isParallel = !isCropMode && state.tileBatchSize !== 1 && count > 1;

      let primaryLabel = 'Select Tiles Above';
      if (count > 0) {
        if (isCropMode) {
          primaryLabel = `Upscale ${count} Tile${count > 1 ? 's' : ''} (Crop)`;
        } else if (count === 1) {
          primaryLabel = 'Upscale 1 Tile (Text)';
        } else if (state.tileBatchSize === 1) {
          primaryLabel = `Upscale ${count} Tiles (Sequential)`;
        } else if (batches.length === 1) {
          primaryLabel = `Generate ${count} Tiles in Parallel`;
        } else {
          primaryLabel = `Generate ${count} Tiles (${batches.length} batches)`;
        }
      }

      return h(
        'div',
        { class: 'gps-footer' },
        h(
          'button',
          {
            type: 'button',
            class: 'btn',
            disabled: !count || runtime.queue.running,
            onClick: fillFirstTileOnly,
          },
          isParallel ? (batches.length > 1 ? 'Fill 1st Batch' : 'Fill Prompt') : 'Fill 1st'
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'btn btn-primary',
            style: { flex: '1' },
            disabled: !count || runtime.queue.running,
            onClick: startTileQueue,
          },
          ICONS.play(),
          primaryLabel
        )
      );
    }
    return null;
  }

  function render(opts = {}) {
    // Preserve scroll positions and focus across re-renders
    const prevBodyScroll = shadow.querySelector('.gps-body')?.scrollTop || 0;
    const prevStripScroll = shadow.querySelector('.source-strip')?.scrollLeft || 0;
    const prevActive = document.activeElement === host ? shadow.activeElement : null;
    const prevFocusId = prevActive?.dataset?.focusId || null;
    let prevSelStart = null;
    let prevSelEnd = null;
    if (prevFocusId && prevActive && typeof prevActive.selectionStart === 'number') {
      try {
        prevSelStart = prevActive.selectionStart;
        prevSelEnd = prevActive.selectionEnd;
      } catch (_) {}
    }
    const hadPanelFocus = prevActive !== null && shadow.querySelector('.gps-panel')?.contains(prevActive);
    const shouldFocusPanel = !!opts.focusPanel || hadPanelFocus;

    document.body.dataset.gpsAlt = runtime.altMode ? '1' : '0';

    const doneInQueue = runtime.queue.items.filter((x) => x.status === 'done').length;
    const queueBadge = runtime.queue.running
      ? h('span', { class: 'badge' }, `${doneInQueue}/${runtime.queue.items.length}`)
      : null;

    // Top-right button (visible whenever Alt Mode is toggled ON, or while a queue is actively running)
    const showTrigger = runtime.altMode || runtime.queue.running;
    const triggerBtn = h(
      'button',
      {
        type: 'button',
        class: `gps-trigger ${runtime.panelOpen ? 'open' : ''} ${showTrigger ? '' : 'hidden'}`,
        title: 'Open Gemini Photoshoot Studio (tap Alt/Option to hide)',
        onClick: () => {
          runtime.panelOpen = !runtime.panelOpen;
          if (runtime.panelOpen) syncInlineImageButtons();
          render({ focusPanel: runtime.panelOpen });
        },
      },
      h('span', { style: { color: 'var(--accent)', display: 'inline-flex' } }, ICONS.sparkle()),
      'Photoshoot',
      queueBadge,
      h('span', { class: 'kbd' }, '⌥')
    );

    let panelEl = null;
    if (runtime.panelOpen) {
      const tabContent =
        state.activeTab === 'shoot'
          ? renderShootTab()
          : state.activeTab === 'tiles'
          ? renderTilesTab()
          : renderExportTab();

      panelEl = h(
        'div',
        {
          class: `gps-panel ${state.widePanel ? 'wide' : ''}`,
          tabindex: '-1',
          onPointerDown: (e) => {
            clearExternalSelection();
            const path = e.composedPath();
            const interactive = path.find(
              (n) => n instanceof HTMLElement && /^(TEXTAREA|INPUT|SELECT|OPTION|BUTTON|A)$/.test(n.tagName)
            );
            if (!interactive) {
              panelEl.focus({ preventScroll: true });
            }
          },
        },
        h(
          'div',
          { class: 'gps-header' },
          h(
            'div',
            { class: 'gps-brand' },
            h('span', { class: 'gps-brand-dot' }, ICONS.sparkle()),
            'Photoshoot Studio'
          ),
          h(
            'div',
            { class: 'gps-header-actions' },
            h(
              'button',
              {
                type: 'button',
                class: 'icon-btn',
                title: state.widePanel ? 'Compact width' : 'Wide view (better for grid picking)',
                onClick: () => {
                  state.widePanel = !state.widePanel;
                  persist();
                  render();
                },
              },
              ICONS.expand()
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'icon-btn',
                title: 'Close panel (Esc)',
                onClick: () => {
                  runtime.panelOpen = false;
                  render();
                },
              },
              ICONS.close()
            )
          )
        ),
        h(
          'div',
          { class: 'gps-tabs' },
          h(
            'button',
            {
              type: 'button',
              class: `gps-tab ${state.activeTab === 'shoot' ? 'active' : ''}`,
              onClick: () => {
                state.activeTab = 'shoot';
                persist();
                render();
              },
            },
            ICONS.sparkle(),
            'Shoot',
            runtime.stagedRefs.length ? h('span', { class: 'pill-count' }, String(runtime.stagedRefs.length)) : null
          ),
          h(
            'button',
            {
              type: 'button',
              class: `gps-tab ${state.activeTab === 'tiles' ? 'active' : ''}`,
              onClick: () => {
                state.activeTab = 'tiles';
                syncInlineImageButtons();
                persist();
                render();
              },
            },
            ICONS.grid(),
            'Tiles',
            runtime.selectedTiles.length ? h('span', { class: 'pill-count' }, String(runtime.selectedTiles.length)) : null
          ),
          h(
            'button',
            {
              type: 'button',
              class: `gps-tab ${state.activeTab === 'export' ? 'active' : ''}`,
              onClick: () => {
                state.activeTab = 'export';
                syncInlineImageButtons();
                persist();
                render();
              },
            },
            ICONS.download(),
            'Export',
            runtime.detectedImages.length ? h('span', { class: 'pill-count' }, String(runtime.detectedImages.length)) : null
          )
        ),
        h('div', { class: 'gps-body' }, tabContent),
        renderPanelFooter()
      );
    }

    appRoot.replaceChildren(triggerBtn, ...(panelEl ? [panelEl] : []));

    // Restore scroll positions
    const newBody = shadow.querySelector('.gps-body');
    if (newBody && prevBodyScroll) newBody.scrollTop = prevBodyScroll;
    const newStrip = shadow.querySelector('.source-strip');
    if (newStrip && prevStripScroll) newStrip.scrollLeft = prevStripScroll;

    // Preserve focus inside the studio panel across re-renders
    if (runtime.panelOpen && panelEl) {
      if (prevFocusId) {
        const target = shadow.querySelector(`[data-focus-id="${prevFocusId}"]`);
        if (target) {
          target.focus({ preventScroll: true });
          if (prevSelStart !== null && typeof target.setSelectionRange === 'function') {
            try {
              target.setSelectionRange(prevSelStart, prevSelEnd ?? prevSelStart);
            } catch (_) {}
          }
        } else if (shouldFocusPanel) {
          clearExternalSelection();
          panelEl.focus({ preventScroll: true });
        }
      } else if (shouldFocusPanel) {
        clearExternalSelection();
        panelEl.focus({ preventScroll: true });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Alt / Option Mode Toggle (solo Alt tap, never triggers on Option+key combos)
  // ---------------------------------------------------------------------------
  let altSolo = false;

  function onKeyDown(e) {
    if (e.key === 'Alt') {
      if (!e.repeat && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        altSolo = true;
      }
      return;
    }
    // Any other key cancels solo Alt (preserves Option+Arrow, Option+Backspace, accented chars, etc.)
    altSolo = false;

    if (e.key === 'Escape' && runtime.panelOpen) {
      runtime.panelOpen = false;
      render();
    }
  }

  function onKeyUp(e) {
    if (e.key === 'Alt' && altSolo) {
      altSolo = false;
      runtime.altMode = !runtime.altMode;
      if (runtime.altMode) {
        syncInlineImageButtons();
      } else {
        runtime.panelOpen = false;
      }
      render();
    }
  }

  function cancelAltSolo() {
    altSolo = false;
  }

  function onWindowPaste(e) {
    if (!isPanelFocused()) return;

    const imgFiles = extractClipboardImageFiles(e.clipboardData);
    const activeInner = shadow.activeElement;

    if (imgFiles.length) {
      e.preventDefault();
      e.stopImmediatePropagation();
      addRefFiles(imgFiles);
      return;
    }

    // Allow text pasting into text inputs/textareas inside the studio,
    // but block non-image pastes when focused elsewhere in the panel so
    // a stale selection in Gemini's editor cannot steal the paste.
    if (!isTextEditable(activeInner)) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }

  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('paste', onWindowPaste, true);
  window.addEventListener('pointerdown', cancelAltSolo, true);
  window.addEventListener('blur', cancelAltSolo);

  // ---------------------------------------------------------------------------
  // DOM & SPA Route Observer
  // ---------------------------------------------------------------------------
  let lastUrl = location.href;
  let lastImgSig = '';
  let syncTimer = null;

  function scheduleSync() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      const urlChanged = location.href !== lastUrl;
      if (urlChanged) {
        lastUrl = location.href;
        runtime.selectedImageId = null;
        runtime.selectedTiles = [];
        runtime.selectedExports.clear();
        runtime.fullDimsById.clear();
        rpcDescriptorCache = { convId: null, byResponse: new Map(), fetchedAt: 0 };
        const savedForRoute = loadSavedExportPrefix();
        runtime.exportPrefix = savedForRoute;
        runtime.exportPrefixCustom = savedForRoute !== null;
      }

      const imgs = GeminiDOM.getGeneratedImages();
      const sig = imgs.map((i) => `${i.id}:${i.naturalWidth}x${i.naturalHeight}`).join('|');
      if (urlChanged || sig !== lastImgSig) {
        lastImgSig = sig;
        syncInlineImageButtons();
        if (runtime.panelOpen) render();
      }
    }, 350);
  }

  const mo = new MutationObserver(scheduleSync);
  mo.observe(document.body, { childList: true, subtree: true });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('Toggle Photoshoot Studio (Alt Mode)', () => {
      runtime.altMode = true;
      runtime.panelOpen = !runtime.panelOpen;
      syncInlineImageButtons();
      render({ focusPanel: runtime.panelOpen });
    });
  }

  // Expose clean teardown & debug API
  window.__GPS_CLEANUP__ = () => {
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('paste', onWindowPaste, true);
    window.removeEventListener('pointerdown', cancelAltSolo, true);
    window.removeEventListener('blur', cancelAltSolo);
    mo.disconnect();
    clearTimeout(syncTimer);
    clearTimeout(runtime.toastTimer);
    for (const r of runtime.stagedRefs) URL.revokeObjectURL(r.url);
    document.querySelectorAll('.gps-inline-pick-btn').forEach((el) => el.remove());
    delete document.body.dataset.gpsAlt;
    host.remove();
    lightStyle.remove();
  };

  window.__GPS_DEBUG__ = {
    toggleAltMode: (val) => {
      runtime.altMode = typeof val === 'boolean' ? val : !runtime.altMode;
      if (runtime.altMode) syncInlineImageButtons();
      else runtime.panelOpen = false;
      render();
    },
    setPanelOpen: (open, tab) => {
      runtime.altMode = true;
      runtime.panelOpen = open;
      if (tab) state.activeTab = tab;
      syncInlineImageButtons();
      render({ focusPanel: !!open });
    },
    getState: () => ({ state, runtime: { ...runtime, stagedRefsCount: runtime.stagedRefs.length, detectedCount: runtime.detectedImages.length } }),
    cropTileTest: async (tileNum = 1) => {
      syncInlineImageButtons();
      const src = runtime.detectedImages.find((i) => i.id === runtime.selectedImageId);
      if (!src) return null;
      const f = await cropTileToFile(src.imgEl, tileNum, state.rows, state.cols, state.cropTrimPct);
      return { name: f.name, size: f.size, type: f.type };
    },
    downloadImageTest: async (idx = 0, { dryRun = true, prefix } = {}) => {
      syncInlineImageButtons();
      const item = runtime.detectedImages[idx];
      if (!item) return null;
      const p = prefix !== undefined ? prefix : (runtime.exportPrefix ?? GeminiDOM.getChatTitle());
      return downloadImageItem(item, buildExportFilename(p, idx + 1, '.jpg'), { dryRun });
    },
    downloadBatchTest: async (indices = [0, 1, 2, 3], { dryRun = true, concurrency = PARALLEL_DOWNLOAD_CONCURRENCY } = {}) => {
      syncInlineImageButtons();
      const map = await fetchConversationImageDescriptors(true);
      const chosen = indices.map((idx) => runtime.detectedImages[idx]).filter(Boolean);
      const t0 = performance.now();
      const results = await runWithConcurrency(chosen, concurrency, async (item, i) => {
        const s0 = performance.now();
        const descriptor = item.responseId ? map.get(item.responseId)?.[item.imgIdx] || null : null;
        const res = await downloadImageItem(item, buildExportFilename('test_', i + 1, '.jpg'), { dryRun, descriptor });
        return { ...res, ms: Math.round(performance.now() - s0), turnIdx: item.turnIdx, imgIdx: item.imgIdx };
      });
      return {
        wallMs: Math.round(performance.now() - t0),
        sumMs: results.reduce((a, b) => a + (b?.ms || 0), 0),
        count: results.length,
        results,
      };
    },
  };

  // Initial render (Alt Mode starts OFF, completely invisible until Alt/Option is tapped)
  syncInlineImageButtons();
  render();
})();
