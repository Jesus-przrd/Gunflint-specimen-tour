/**
 * zarr-focus-renderer.js — Direct canvas renderer for ROI Focus Mode.
 *
 * Replaces Viv's MultiscaleImageLayer during focus mode with a custom overlay
 * canvas that reads decoded Uint16 tiles directly from zarr-tile-cache's LRU Map.
 *
 * Why this eliminates ERR_INSUFFICIENT_RESOURCES:
 *   Viv's TileLayer always requests tiles for the ENTIRE image at coarser LOD
 *   levels regardless of camera position (deck.gl's standard fallback strategy).
 *   That generates 44–88 simultaneous HTTP fetches per Z-switch for out-of-bounds
 *   tiles.  By replacing Viv with a direct canvas renderer, zero HTTP requests are
 *   made during focus mode — every pixel comes from the pre-decoded JS cache.
 *
 * Architecture:
 *   1. activate()  — overlay <canvas> created, deck.gl canvas hidden.
 *   2. renderZ(z)  — composites all channel tiles for Z=z into one OffscreenCanvas
 *                    using a precomputed 65536-entry LUT + additive Uint8ClampedArray
 *                    blend, then draws it scaled to the overlay canvas.
 *   3. The composited OffscreenCanvas is cached per Z-plane.  Subsequent draws
 *      (including viewState changes) are a single GPU drawImage call — no recomposition.
 *   4. bgPrecompute() — background async loop composites all remaining Z planes
 *                       after activation so future switches are instant.
 *
 * IIFE — no build step needed.
 */
(function () {
    'use strict';

    window.evostitch = window.evostitch || {};

    // ── State ──────────────────────────────────────────────────────────────────
    var state = {
        active: false,

        // Overlay display
        overlayCanvas: null,    // <canvas> placed over deck.gl canvas
        ctx:           null,
        containerW:    0,
        containerH:    0,
        deckCanvas:    null,    // hidden deck.gl <canvas>

        // Rendering params set at activation
        levelIdx:        null,  // pyramid level index used for rendering
        levelDownscale:  1,     // 2^levelIdx — level-0 pixels per level pixel
        chunkW:          512,
        chunkH:          512,
        tileRange:       null,  // {minTileX, maxTileX, minTileY, maxTileY}
        viewState:       null,  // {target:[cx,cy,0], zoom}  — updated by updateViewState
        roiL0:           null,  // {minX,maxX,minY,maxY} selected ROI in level-0 px
        entryViewState:  null,  // view state when the user drew the ROI (entry zoom)

        // Channel info
        channelCount:    0,
        colors:          null,  // [[r,g,b], ...] 0–255 per channel
        channelSettings: null,  // [{visible,min,max}, ...] — live reference from viewer

        // Z info
        currentZ: 0,
        zCount:   1,

        // Per-Z cache: z → { canvas: OffscreenCanvas, ver: number }
        // 'ver' matches settingsVer; stale entries are recomposited on next access.
        zCanvases:   new Map(),
        settingsVer: 0,     // bumped on every channelSettings change

        // Background precompute control
        bgAbort: false,

        // Cache access
        getTile: null       // (levelIdx, c, z, tx, ty) → {data,width,height}|null
    };

    function log(msg) {
        if (window.evostitch && window.evostitch.debug) {
            console.log('[zarr-focus-renderer] ' + msg);
        }
    }

    // ── LUT helpers ───────────────────────────────────────────────────────────

    /**
     * Build a 65536-entry Uint8 lookup table.
     * Maps a Uint16 intensity value through a linear [minVal, maxVal] window to [0, 255].
     */
    function buildLUT(minVal, maxVal) {
        var lut   = new Uint8Array(65536);
        var range = maxVal - minVal;
        if (range <= 0) range = 1;
        var inv = 255 / range;
        for (var v = 0; v < 65536; v++) {
            var n = (v - minVal) * inv;
            lut[v] = n <= 0 ? 0 : n >= 255 ? 255 : (n | 0);
        }
        return lut;
    }

    // ── Tile compositing ──────────────────────────────────────────────────────

    /**
     * Composite all visible channel tiles for Z=z into a single RGBA ImageData.
     *
     * Output dimensions: (maxTileX-minTileX+1)×chunkW  ×  (maxTileY-minTileY+1)×chunkH.
     * Each channel contribution is added with Uint8ClampedArray auto-clamping (additive
     * blending, standard for fluorescence multi-channel compositing).
     */
    function compositeTilesForZ(z) {
        var tr   = state.tileRange;
        var nX   = tr.maxTileX - tr.minTileX + 1;
        var nY   = tr.maxTileY - tr.minTileY + 1;
        var outW = nX * state.chunkW;
        var outH = nY * state.chunkH;

        // Uint8ClampedArray: all values initialised to 0, auto-clamps on write.
        var rgba = new Uint8ClampedArray(outW * outH * 4);
        // Pre-fill alpha to 255 — channels only write R/G/B.
        for (var a = 3; a < rgba.length; a += 4) rgba[a] = 255;

        for (var c = 0; c < state.channelCount; c++) {
            var cs = state.channelSettings[c];
            if (!cs || !cs.visible) continue;

            var lut = buildLUT(cs.min, cs.max);
            var cr  = state.colors[c][0];   // 0–255
            var cg  = state.colors[c][1];
            var cb  = state.colors[c][2];

            for (var ty = tr.minTileY; ty <= tr.maxTileY; ty++) {
                for (var tx = tr.minTileX; tx <= tr.maxTileX; tx++) {
                    var tile = state.getTile(state.levelIdx, c, z, tx, ty);
                    if (!tile) continue;

                    var src  = tile.data;
                    var tW   = tile.width  || state.chunkW;
                    var tH   = tile.height || state.chunkH;
                    var offX = (tx - tr.minTileX) * state.chunkW;
                    var offY = (ty - tr.minTileY) * state.chunkH;

                    // Tight inner loop: LUT lookup + additive RGB blend.
                    // >> 8 ≈ / 255 with integer arithmetic (max error: 1 LSB).
                    for (var py = 0; py < tH; py++) {
                        var srcRow = py * tW;
                        var dstRow = ((offY + py) * outW + offX) * 4;
                        for (var px = 0; px < tW; px++) {
                            var lutVal = lut[src[srcRow + px]];
                            var di     = dstRow + px * 4;
                            rgba[di]     += (lutVal * cr) >> 8;  // Uint8ClampedArray clamps
                            rgba[di + 1] += (lutVal * cg) >> 8;
                            rgba[di + 2] += (lutVal * cb) >> 8;
                        }
                    }
                }
            }
        }

        return new ImageData(rgba, outW, outH);
    }

    // ── Canvas helpers ────────────────────────────────────────────────────────

    function makeOffscreen(w, h) {
        if (typeof OffscreenCanvas !== 'undefined') {
            return new OffscreenCanvas(w, h);
        }
        // Fallback for browsers without OffscreenCanvas (detached <canvas>)
        var el   = document.createElement('canvas');
        el.width = w; el.height = h;
        return el;
    }

    // ── Viewport math ─────────────────────────────────────────────────────────

    /** Screen position of the tile grid's top-left corner at the given viewState. */
    function gridOriginAt(vs) {
        var scale = Math.pow(2, vs.zoom);
        var cx    = vs.target[0];
        var cy    = vs.target[1];
        var tr    = state.tileRange;
        var l0X   = tr.minTileX * state.chunkW * state.levelDownscale;
        var l0Y   = tr.minTileY * state.chunkH * state.levelDownscale;
        return {
            x: (l0X - cx) * scale + state.containerW / 2,
            y: (l0Y - cy) * scale + state.containerH / 2
        };
    }

    /** Screen dimensions of the tile grid at the given viewState. */
    function gridScreenSizeAt(vs) {
        var scale = Math.pow(2, vs.zoom);
        var tr    = state.tileRange;
        var nX    = tr.maxTileX - tr.minTileX + 1;
        var nY    = tr.maxTileY - tr.minTileY + 1;
        return {
            w: nX * state.chunkW * state.levelDownscale * scale,
            h: nY * state.chunkH * state.levelDownscale * scale
        };
    }

    function gridOrigin()     { return gridOriginAt(state.viewState); }
    function gridScreenSize() { return gridScreenSizeAt(state.viewState); }

    // ── Draw cached composite ─────────────────────────────────────────────────

    /**
     * Draw the cached OffscreenCanvas for Z=z at the correct position and scale.
     * Position/scale are always recomputed from state.viewState so zoom/pan works.
     * Returns false if no valid cache entry exists for this Z + settingsVer.
     */
    function drawFromCache(z) {
        var entry = state.zCanvases.get(z);
        if (!entry || entry.ver !== state.settingsVer) return false;

        var origin = gridOrigin();
        var size   = gridScreenSize();
        var ctx    = state.ctx;

        ctx.clearRect(0, 0, state.containerW, state.containerH);

        // Draw tiles at the focus zoom/pan position.
        // The 70% opaque eyepiece mask dims everything outside the hole to 30%
        // brightness; the transparent hole reveals tiles at full brightness.
        ctx.drawImage(entry.canvas, origin.x, origin.y, size.w, size.h);
        return true;
    }

    // ── Public: renderZ ───────────────────────────────────────────────────────

    /**
     * Render Z=z to the overlay canvas.
     *
     * Cache hit  (Z already composited with current settingsVer):
     *   → single GPU drawImage call (~0.1 ms).
     *
     * Cache miss (first visit to this Z, or settings changed):
     *   → synchronous LUT + pixel loop (~30–100 ms depending on tile count),
     *     then stored as OffscreenCanvas.  Background precompute ensures
     *     subsequent Z planes are ready before the user reaches them.
     *
     * @param {number} z
     * @param {Array}  [channelSettings]  optional updated channel settings
     */
    function renderZ(z, channelSettings) {
        if (!state.active) return;
        if (channelSettings) state.channelSettings = channelSettings;
        state.currentZ = z;

        if (drawFromCache(z)) return;   // fast path

        // Slow path: composite all tiles for this Z
        var t0       = performance.now();
        var imageData = compositeTilesForZ(z);
        var nX       = state.tileRange.maxTileX - state.tileRange.minTileX + 1;
        var nY       = state.tileRange.maxTileY - state.tileRange.minTileY + 1;
        var offscreen = makeOffscreen(nX * state.chunkW, nY * state.chunkH);
        offscreen.getContext('2d').putImageData(imageData, 0, 0);

        state.zCanvases.set(z, { canvas: offscreen, ver: state.settingsVer });

        log('composite Z=' + z + ' in ' + Math.round(performance.now() - t0) + ' ms');

        drawFromCache(z);
    }

    // ── Public: updateViewState ───────────────────────────────────────────────

    /**
     * Update the stored viewState (e.g., after a zoom/pan within focus mode)
     * and reposition the current Z's composite on screen.
     * No recomposition is needed — just a drawImage at the new position/scale.
     */
    function updateViewState(vs) {
        if (!state.active) return;
        state.viewState = vs;
        drawFromCache(state.currentZ);
    }

    // ── Background precompute ─────────────────────────────────────────────────

    /**
     * Asynchronously composite all Z planes, starting from currentZ outward.
     * Runs in the background after activation so the first few Z switches feel
     * instant even before the user interacts.
     */
    async function bgPrecompute(startZ) {
        state.bgAbort = false;

        var order = [startZ];
        for (var r = 1; r < state.zCount; r++) {
            if (startZ + r < state.zCount) order.push(startZ + r);
            if (startZ - r >= 0)           order.push(startZ - r);
        }

        // Wait a frame so the initial renderZ call paints first
        await new Promise(function (res) { setTimeout(res, 50); });

        var nX = state.tileRange.maxTileX - state.tileRange.minTileX + 1;
        var nY = state.tileRange.maxTileY - state.tileRange.minTileY + 1;

        for (var i = 0; i < order.length; i++) {
            if (state.bgAbort) break;
            var z = order[i];

            var existing = state.zCanvases.get(z);
            if (existing && existing.ver === state.settingsVer) continue;

            var imageData = compositeTilesForZ(z);
            var offscreen = makeOffscreen(nX * state.chunkW, nY * state.chunkH);
            offscreen.getContext('2d').putImageData(imageData, 0, 0);
            state.zCanvases.set(z, { canvas: offscreen, ver: state.settingsVer });

            log('bgPrecompute z=' + z + ' (' + (i + 1) + '/' + order.length + ')');

            // Yield to main thread between Z planes to keep UI responsive
            await new Promise(function (res) { setTimeout(res, 0); });
        }

        log('bgPrecompute complete (' + state.zCanvases.size + ' planes cached)');
    }

    // ── Public: activate / deactivate ─────────────────────────────────────────

    /**
     * Activate the focus renderer.
     *
     * @param {Object} config
     *   levelIdx        {number}   pyramid level index to render at
     *   tileRange       {Object}   {minTileX, maxTileX, minTileY, maxTileY}
     *   viewState       {Object}   initial {target:[x,y,0], zoom}
     *   channelCount    {number}
     *   colors          {Array}    [[r,g,b], ...] 0–255 per channel
     *   channelSettings {Array}    live [{visible,min,max}, ...] from viewer
     *   currentZ        {number}
     *   zCount          {number}
     *   container       {Element}  the deck.gl parent <div>
     *   getTile         {Function} (lIdx,c,z,tx,ty) → tile|null
     */
    function activate(config) {
        if (state.active) deactivate();

        state.levelIdx        = config.levelIdx;
        state.levelDownscale  = Math.pow(2, config.levelIdx);
        state.chunkW          = config.chunkW  || 512;
        state.chunkH          = config.chunkH  || 512;
        state.tileRange       = config.tileRange;
        state.viewState       = config.viewState;
        state.roiL0           = config.roiL0           || null;
        state.entryViewState  = config.entryViewState  || null;
        state.channelCount    = config.channelCount;
        state.colors          = config.colors;
        state.channelSettings = config.channelSettings;
        state.currentZ        = config.currentZ || 0;
        state.zCount          = config.zCount   || 1;
        state.getTile         = config.getTile;
        state.settingsVer     = 0;
        state.bgAbort         = false;
        state.zCanvases       = new Map();

        var container      = config.container;
        state.containerW   = container.offsetWidth  || window.innerWidth;
        state.containerH   = container.offsetHeight || window.innerHeight;

        // Create overlay canvas
        var ov              = document.createElement('canvas');
        ov.id               = 'focus-overlay-canvas';
        ov.width            = state.containerW;
        ov.height           = state.containerH;
        ov.style.cssText    =
            'position:absolute;top:0;left:0;width:100%;height:100%;' +
            'z-index:5;pointer-events:none;';
        container.style.position = 'relative';
        container.appendChild(ov);
        state.overlayCanvas = ov;
        state.ctx           = ov.getContext('2d');

        // Hide deck.gl canvas so Viv makes zero GPU / HTTP requests
        state.deckCanvas = container.querySelector('canvas:not(#focus-overlay-canvas)');
        if (state.deckCanvas) state.deckCanvas.style.visibility = 'hidden';

        state.active = true;

        // Render current Z immediately, then precompute remaining Z planes
        renderZ(state.currentZ, state.channelSettings);
        bgPrecompute(state.currentZ);

        log('activated: level=' + state.levelIdx +
            ' tileRange=[' + state.tileRange.minTileX + '-' + state.tileRange.maxTileX +
            ']×[' + state.tileRange.minTileY + '-' + state.tileRange.maxTileY + ']' +
            ' channels=' + state.channelCount);
    }

    function deactivate() {
        state.bgAbort = true;
        state.active  = false;

        // Release GPU-backed OffscreenCanvas resources
        state.zCanvases.forEach(function (entry) {
            if (entry.canvas && entry.canvas.close) entry.canvas.close();
        });
        state.zCanvases = new Map();

        // Remove overlay
        if (state.overlayCanvas && state.overlayCanvas.parentNode) {
            state.overlayCanvas.parentNode.removeChild(state.overlayCanvas);
        }
        state.overlayCanvas = null;
        state.ctx           = null;

        // Restore deck.gl canvas
        if (state.deckCanvas) {
            state.deckCanvas.style.visibility = '';
            state.deckCanvas = null;
        }

        log('deactivated');
    }

    // ── Public: channel settings change ──────────────────────────────────────

    /**
     * Call when the user changes brightness/contrast/visibility during focus mode.
     * Invalidates all cached composites and re-renders the current Z.
     */
    function onChannelSettingsChanged(channelSettings) {
        if (!state.active) return;
        if (channelSettings) state.channelSettings = channelSettings;

        state.bgAbort = true;
        state.settingsVer++;

        // Release stale OffscreenCanvases
        state.zCanvases.forEach(function (entry) {
            if (entry.canvas && entry.canvas.close) entry.canvas.close();
        });
        state.zCanvases = new Map();

        // Re-render current Z then restart background precompute
        renderZ(state.currentZ, state.channelSettings);
        bgPrecompute(state.currentZ);
    }

    // ── Public API ────────────────────────────────────────────────────────────

    window.evostitch.zarrFocusRenderer = {
        activate:                 activate,
        deactivate:               deactivate,
        renderZ:                  renderZ,
        updateViewState:          updateViewState,
        onChannelSettingsChanged: onChannelSettingsChanged,
        isActive:                 function () { return state.active; }
    };

    log('module loaded');
})();
