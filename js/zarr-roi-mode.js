/**
 * zarr-roi-mode.js — ROI Focus Mode for Z-stack navigation.
 *
 * The user selects an area by clicking and dragging directly on the viewer.
 * The selected region is pre-decoded into the zarr-tile-cache, enabling
 * instant Z-plane navigation within that area.
 *
 *   INACTIVE   Idle. User enters via the Focus Mode button (⊙ / key F).
 *
 *   DRAWING    Full-screen canvas overlay. User drags to draw a rectangle.
 *              A live tile-count and estimated load-time label updates as
 *              they draw. Esc cancels.
 *
 *   SELECTING  Rectangle confirmed. Prompt card shown (Enfocar / Cancelar).
 *
 *   LOADING    Pre-decodes every Z-plane tile for the selected area into the
 *              zarr-tile-cache LRU. Animated progress bar shown.
 *
 *   FOCUSED    Deck.gl zoomed to the selected area. Z slider visible. Pan/zoom
 *              constrained to the selection. Z navigation is instant because
 *              all tiles are already in the JS cache.
 *
 *   EXIT       User clicks "Salir" → viewport restored to entry state.
 *
 * Public API (window.evostitch.zarrRoiMode):
 *   init(config)              — wire loader, callbacks
 *   startDrawMode()           — entry point, called by the ⊙ button / F key
 *   constrainViewState(vs)    — clamp pan/zoom in FOCUSED mode
 *   getMode()                 — 'inactive'|'drawing'|'selecting'|'loading'|'focused'
 *   isActive()                — true iff mode === 'focused'
 *   getFocusSpec()            — pre-loaded level specs for zarr-focus-renderer
 *
 * IIFE — no build step needed.
 */
(function () {
    'use strict';

    window.evostitch = window.evostitch || {};

    // ── Mode constants ────────────────────────────────────────────────────────
    var MODE = {
        INACTIVE:  'inactive',
        DRAWING:   'drawing',
        SELECTING: 'selecting',
        LOADING:   'loading',
        FOCUSED:   'focused'
    };

    // Extra zoom applied when entering focus mode (1 step ≈ ×2 magnification).
    var FOCUS_ZOOM_DELTA = 1.5;

    // Minimum drag size in CSS px to register as a valid selection.
    var MIN_DRAG_PX = 30;

    // ── Module state ──────────────────────────────────────────────────────────
    var state = {
        mode: MODE.INACTIVE,

        // Set via init()
        loaderData:       null,
        channelCount:     1,
        zCount:           1,
        getViewState:     null,
        getContainerSize: null,

        // Callbacks to zarr-viewer.js
        onFocusReady: null,
        onExitMode:   null,

        // Snapshot of viewState when draw mode started (for exit restore + zoom math)
        entryViewState: null,

        // ROI in level-0 image coordinates (derived from the user's drawn rectangle)
        roiBounds: null,

        // Tile preload area: full focus-viewport bounds (always ≥ roiBounds).
        // Wider than roiBounds because FOCUS_ZOOM_DELTA < log2(1/ROI_fraction).
        preloadBounds: null,

        // Per-level tile specs for the preload pass.
        roiLevels: [],

        maxFocusZoom:  null,
        preloadAbort:  null,
        prevCacheMaxMB: null
    };

    // ── Draw-canvas state ─────────────────────────────────────────────────────
    var draw = {
        canvas:     null,
        ctx:        null,
        hasStarted: false,   // true once the user presses the mouse button
        active:     false,   // true while the mouse button is held
        x0: 0, y0: 0,       // drag-start (CSS px, viewport-relative)
        x1: 0, y1: 0        // drag-end / current position
    };

    // ── Warp animation state ──────────────────────────────────────────────────
    var warp = {
        canvas:     null,
        ctx:        null,
        rafId:      null,
        stars:      [],
        speed:      0,
        active:     false,
        winding:    false,
        onComplete: null
    };

    var warpMsg = {
        timer:    null,
        msgIndex: -1,   // index of currently displayed loading message (avoids duplicate transitions)
        MSGS_EXIT: [
            'Exiting focus mode...',
            'Restoring panoramic view...'
        ]
    };

    // ── Eyepiece state ────────────────────────────────────────────────────────
    var eyepiece = {
        canvas:   null,   // #eyepiece-mask-canvas
        svg:      null,   // #eyepiece-svg
        circle:   null,   // #eyepiece-circle-el
        x: 0, y: 0,       // circle center (viewport px)
        r: 0,             // circle radius (viewport px)
        dragging: false,
        dragOffX: 0, dragOffY: 0
    };

    function log(msg) {
        if (window.evostitch.debug) console.log('[zarr-roi-mode] ' + msg);
    }

    // ── Init ─────────────────────────────────────────────────────────────────
    function init(config) {
        state.loaderData       = config.loaderData       || null;
        state.channelCount     = config.channelCount     || 1;
        state.zCount           = config.zCount           || 1;
        state.getViewState     = config.getViewState     || null;
        state.getContainerSize = config.getContainerSize || null;
        state.onFocusReady     = config.onFocusReady     || null;
        state.onExitMode       = config.onExitMode       || null;
        log('init: zCount=' + state.zCount + ' ch=' + state.channelCount);
    }

    // ── Geometry ──────────────────────────────────────────────────────────────

    /**
     * Convert a viewport-space rectangle (CSS px, window-relative) to
     * level-0 image coordinates using the current deck.gl viewState.
     *
     * deck.gl's OrthographicView is scoped to the #viewer div, so we subtract
     * the viewer's getBoundingClientRect() offset before converting.
     */
    function calcRoiBoundsFromScreenRect(screenRect) {
        var vs = state.getViewState ? state.getViewState() : null;
        var sz = state.getContainerSize ? state.getContainerSize() : null;
        if (!vs || !sz) return null;

        // Viewer position within the full viewport
        var viewerEl   = document.getElementById('viewer');
        var viewerRect = viewerEl ? viewerEl.getBoundingClientRect() : { left: 0, top: 0 };

        // scale: level-0 pixels per CSS pixel
        var scale = Math.pow(2, vs.zoom);

        // Top-left corner of the viewer in level-0 image coordinates
        var vpLeft = vs.target[0] - sz.width  / (2 * scale);
        var vpTop  = vs.target[1] - sz.height / (2 * scale);

        // Screen rect converted to viewer-local CSS px, then to level-0
        var relX = screenRect.x - viewerRect.left;
        var relY = screenRect.y - viewerRect.top;

        return {
            minX: vpLeft + relX / scale,
            maxX: vpLeft + (relX + screenRect.w) / scale,
            minY: vpTop  + relY / scale,
            maxY: vpTop  + (relY + screenRect.h) / scale
        };
    }

    /**
     * Compute the area of the viewport visible at FOCUS ZOOM, centred on the
     * given ROI.  Adds a 512-px margin for tile-boundary rounding.
     *
     * Uses entryViewState.zoom so the prediction is stable even if the user
     * presses keyboard zoom shortcuts while the canvas is open.
     */
    function calcFocusViewportBounds(roiBounds) {
        var sz = state.getContainerSize ? state.getContainerSize() : null;
        if (!sz) return null;

        var entryZoom = state.entryViewState ? state.entryViewState.zoom
                      : (state.getViewState ? state.getViewState().zoom : 0);

        var cx = (roiBounds.minX + roiBounds.maxX) / 2;
        var cy = (roiBounds.minY + roiBounds.maxY) / 2;

        var focusScale = Math.pow(2, entryZoom + FOCUS_ZOOM_DELTA);
        var vpW = sz.width  / focusScale;
        var vpH = sz.height / focusScale;

        var MARGIN_L0 = 512;
        return {
            minX: cx - vpW / 2 - MARGIN_L0,
            maxX: cx + vpW / 2 + MARGIN_L0,
            minY: cy - vpH / 2 - MARGIN_L0,
            maxY: cy + vpH / 2 + MARGIN_L0
        };
    }

    /**
     * Convert ROI bounds (level-0 px) into tile indices at a given pyramid level.
     */
    function calcRoiTileRange(roiBounds, levelIdx) {
        var pf = window.evostitch && window.evostitch.zarrPrefetch;
        if (!pf) return null;

        var levels = pf.getResolutionLevels();
        var info   = levels && levels[levelIdx];
        if (!info) return null;

        var levelW = info.shape[info.shape.length - 1];
        var levelH = info.shape[info.shape.length - 2];

        var l0 = state.loaderData && state.loaderData[0];
        if (!l0 || !l0.shape) return null;
        var l0W = l0.shape[l0.shape.length - 1];
        var l0H = l0.shape[l0.shape.length - 2];

        var scaleX = levelW / l0W;
        var scaleY = levelH / l0H;

        var rxMin = roiBounds.minX * scaleX;
        var rxMax = roiBounds.maxX * scaleX;
        var ryMin = roiBounds.minY * scaleY;
        var ryMax = roiBounds.maxY * scaleY;

        var cw = info.xChunkSize || 512;
        var ch = info.yChunkSize || 512;

        var minTX = Math.max(0,               Math.floor(rxMin / cw));
        var maxTX = Math.min(info.xChunks - 1, Math.floor((rxMax - 1) / cw));
        var minTY = Math.max(0,               Math.floor(ryMin / ch));
        var maxTY = Math.min(info.yChunks - 1, Math.floor((ryMax - 1) / ch));

        return { minTileX: minTX, maxTileX: maxTX, minTileY: minTY, maxTileY: maxTY };
    }

    /**
     * Choose pyramid levels to pre-load for the focus zoom.
     * Covers 2–3 adjacent levels so cache hits are guaranteed regardless of
     * which rounding variant Viv uses internally.
     */
    function chooseLevelsForFocus() {
        var pf  = window.evostitch && window.evostitch.zarrPrefetch;
        var vpm = window.evostitch && window.evostitch.viewportMath;
        if (!pf || !vpm) return [0];

        var levels = pf.getResolutionLevels();
        var count  = levels ? levels.filter(function(l) { return l != null; }).length : 1;
        if (count === 0) return [0];

        var candidates = [count - 1];

        if (state.getViewState) {
            var entryZoom = state.entryViewState ? state.entryViewState.zoom
                          : state.getViewState().zoom;
            var focusZoom = entryZoom + FOCUS_ZOOM_DELTA;
            var mid     = vpm.zoomToLevel(focusZoom, count);
            var finer   = Math.max(0, mid - 1);
            var coarser = Math.min(count - 1, mid + 1);
            candidates = [finer, mid, coarser];
        }

        var seen = {}, result = [];
        candidates.forEach(function(idx) {
            var i = Math.max(0, Math.min(count - 1, idx));
            if (!seen[i]) { seen[i] = true; result.push(i); }
        });
        return result;
    }

    // ── Draw canvas ───────────────────────────────────────────────────────────

    /** Entry point: called when the user clicks the ⊙ button or presses F. */
    function startDrawMode() {
        if (state.mode !== MODE.INACTIVE) return;
        if (!state.loaderData) return;

        var vs = state.getViewState ? state.getViewState() : null;
        if (!vs) return;

        state.mode = MODE.DRAWING;
        state.entryViewState = { target: vs.target.slice(), zoom: vs.zoom };

        draw.canvas = document.getElementById('roi-draw-canvas');
        if (!draw.canvas) { _exitDrawMode(); return; }

        draw.canvas.width  = window.innerWidth;
        draw.canvas.height = window.innerHeight;
        draw.ctx        = draw.canvas.getContext('2d');
        draw.hasStarted = false;
        draw.active     = false;
        draw.x0 = draw.y0 = draw.x1 = draw.y1 = 0;

        draw.canvas.style.cursor        = 'crosshair';
        draw.canvas.style.pointerEvents = 'auto';
        draw.canvas.style.display       = 'block';

        _attachDrawListeners();
        _renderDrawCanvas();
        log('DRAWING mode started at zoom=' + vs.zoom.toFixed(2));
    }

    function _attachDrawListeners() {
        draw.canvas.addEventListener('mousedown', _onDrawMouseDown);
        draw.canvas.addEventListener('mousemove', _onDrawMouseMove);
        draw.canvas.addEventListener('mouseup',   _onDrawMouseUp);
        document.addEventListener('keydown', _onDrawKeyDown);
    }

    function _detachDrawListeners() {
        if (!draw.canvas) return;
        draw.canvas.removeEventListener('mousedown', _onDrawMouseDown);
        draw.canvas.removeEventListener('mousemove', _onDrawMouseMove);
        draw.canvas.removeEventListener('mouseup',   _onDrawMouseUp);
        document.removeEventListener('keydown', _onDrawKeyDown);
    }

    function _onDrawMouseDown(e) {
        draw.active     = true;
        draw.hasStarted = true;
        draw.x0 = draw.x1 = e.clientX;
        draw.y0 = draw.y1 = e.clientY;
        _renderDrawCanvas();
    }

    function _onDrawMouseMove(e) {
        if (!draw.active) return;
        draw.x1 = e.clientX;
        draw.y1 = e.clientY;
        _renderDrawCanvas();
    }

    function _onDrawMouseUp(e) {
        if (!draw.active) return;
        draw.active = false;
        draw.x1 = e.clientX;
        draw.y1 = e.clientY;

        var rect = _getScreenRect();
        if (rect.w < MIN_DRAG_PX || rect.h < MIN_DRAG_PX) {
            // Too small — reset without leaving draw mode
            draw.hasStarted = false;
            draw.x0 = draw.y0 = draw.x1 = draw.y1 = 0;
            _renderDrawCanvas();
            return;
        }

        _onRectDrawn(rect);
    }

    function _onDrawKeyDown(e) {
        if (e.key === 'Escape') _exitDrawMode();
    }

    /** Returns normalised {x, y, w, h} — always positive w and h. */
    function _getScreenRect() {
        return {
            x: Math.min(draw.x0, draw.x1),
            y: Math.min(draw.y0, draw.y1),
            w: Math.abs(draw.x1 - draw.x0),
            h: Math.abs(draw.y1 - draw.y0)
        };
    }

    function _renderDrawCanvas() {
        var ctx = draw.ctx;
        if (!ctx) return;
        var cw = draw.canvas.width;
        var ch = draw.canvas.height;

        ctx.clearRect(0, 0, cw, ch);

        // Semi-transparent dim overlay over the whole viewport
        ctx.fillStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.fillRect(0, 0, cw, ch);

        if (!draw.hasStarted) {
            // Initial hint text
            ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
            ctx.font = '14px IBM Plex Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText('Select the sample area you want to slice  ·  Esc to cancel', cw / 2, ch / 2);
            return;
        }

        var rect = _getScreenRect();
        if (rect.w < 2 || rect.h < 2) return;

        // Cut the selection out of the dim overlay so the viewer shows through
        ctx.clearRect(rect.x, rect.y, rect.w, rect.h);

        // Yellow border
        ctx.strokeStyle = 'rgba(255, 210, 40, 0.9)';
        ctx.lineWidth = 2;
        ctx.strokeRect(rect.x, rect.y, rect.w, rect.h);

        // Corner accent marks (L-shapes)
        var L = 14;
        ctx.strokeStyle = 'rgba(255, 210, 40, 1.0)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        // Top-left
        ctx.moveTo(rect.x,          rect.y + L);      ctx.lineTo(rect.x,          rect.y);          ctx.lineTo(rect.x + L,      rect.y);
        // Top-right
        ctx.moveTo(rect.x+rect.w-L, rect.y);          ctx.lineTo(rect.x+rect.w,   rect.y);          ctx.lineTo(rect.x+rect.w,   rect.y + L);
        // Bottom-right
        ctx.moveTo(rect.x+rect.w,   rect.y+rect.h-L); ctx.lineTo(rect.x+rect.w,   rect.y+rect.h);   ctx.lineTo(rect.x+rect.w-L, rect.y+rect.h);
        // Bottom-left
        ctx.moveTo(rect.x + L,      rect.y+rect.h);   ctx.lineTo(rect.x,          rect.y+rect.h);   ctx.lineTo(rect.x,          rect.y+rect.h-L);
        ctx.stroke();

        // Tile count + estimated time label
        var tileCount = _calcLiveTileCount(rect);
        if (tileCount !== null && tileCount > 0) {
            var estSec = Math.round(tileCount * 0.05);
            var label  = '~' + tileCount + ' tiles  ·  ~' + estSec + 's';

            ctx.font = '12px IBM Plex Mono, monospace';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';

            var tm   = ctx.measureText(label);
            var padX = 10, lh = 22;
            var lw   = tm.width + padX * 2;

            var labelX = rect.x + rect.w / 2;
            var labelY = rect.y > 40 ? rect.y - 14 : rect.y + rect.h + 14;

            ctx.fillStyle = 'rgba(18, 18, 28, 0.88)';
            _roundRect(ctx, labelX - lw / 2, labelY - lh / 2, lw, lh, 4);
            ctx.fill();

            ctx.fillStyle = 'rgba(255, 210, 40, 0.95)';
            ctx.fillText(label, labelX, labelY);
        }
    }

    function _roundRect(ctx, x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y);
        ctx.lineTo(x + w - r, y);
        ctx.arcTo(x + w, y,   x + w, y + r,   r);
        ctx.lineTo(x + w, y + h - r);
        ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
        ctx.lineTo(x + r, y + h);
        ctx.arcTo(x, y + h, x, y + h - r,   r);
        ctx.lineTo(x, y + r);
        ctx.arcTo(x, y,   x + r, y,           r);
        ctx.closePath();
    }

    function _calcLiveTileCount(screenRect) {
        if (!state.loaderData) return null;
        var roiBounds = calcRoiBoundsFromScreenRect(screenRect);
        if (!roiBounds) return null;

        var focusBounds  = calcFocusViewportBounds(roiBounds) || roiBounds;
        var levelIndices = chooseLevelsForFocus();
        var total = 0;
        levelIndices.forEach(function(lIdx) {
            var tr = calcRoiTileRange(focusBounds, lIdx);
            if (tr && tr.maxTileX >= tr.minTileX && tr.maxTileY >= tr.minTileY) {
                total += (tr.maxTileX - tr.minTileX + 1) * (tr.maxTileY - tr.minTileY + 1);
            }
        });
        return total * state.zCount * state.channelCount;
    }

    /**
     * Called on mouse-up with a valid rectangle.
     * Transitions DRAWING → SELECTING, freezes the canvas (no more mouse events),
     * and shows the confirm/cancel card.
     */
    function _onRectDrawn(screenRect) {
        state.roiBounds = calcRoiBoundsFromScreenRect(screenRect);
        if (!state.roiBounds) { _exitDrawMode(); return; }

        var tileBounds = state.roiBounds;

        var levelIndices = chooseLevelsForFocus();
        state.roiLevels  = [];
        levelIndices.forEach(function(lIdx) {
            var tr = calcRoiTileRange(tileBounds, lIdx);
            if (tr && tr.maxTileX >= tr.minTileX && tr.maxTileY >= tr.minTileY) {
                state.roiLevels.push({ levelIdx: lIdx, tileRange: tr });
            }
        });

        if (state.roiLevels.length === 0) { _exitDrawMode(); return; }

        state.mode = MODE.SELECTING;
        _detachDrawListeners();
        draw.canvas.style.pointerEvents = 'none';  // card overlay takes pointer events

        state.roiLevels.forEach(function(spec) {
            log('SELECTING: level=' + spec.levelIdx +
                ' X[' + spec.tileRange.minTileX + '-' + spec.tileRange.maxTileX + ']' +
                ' Y[' + spec.tileRange.minTileY + '-' + spec.tileRange.maxTileY + ']');
        });

        showSelectingOverlay();
    }

    function _exitDrawMode() {
        _detachDrawListeners();
        if (draw.canvas) {
            draw.canvas.style.display       = 'none';
            draw.canvas.style.pointerEvents = 'auto';
            if (draw.ctx) draw.ctx.clearRect(0, 0, draw.canvas.width, draw.canvas.height);
        }
        draw.hasStarted = draw.active = false;
        draw.x0 = draw.y0 = draw.x1 = draw.y1 = 0;
        state.mode          = MODE.INACTIVE;
        state.entryViewState = null;
        state.roiBounds      = null;
        state.preloadBounds  = null;
        state.roiLevels      = [];
        log('draw mode exited → INACTIVE');
    }

    // ── UI helpers ────────────────────────────────────────────────────────────
    function el(id) { return document.getElementById(id); }

    function showSelectingOverlay() {
        var overlay = el('roi-select-overlay');
        if (!overlay) return;

        var sum = 0;
        state.roiLevels.forEach(function(spec) {
            sum += (spec.tileRange.maxTileX - spec.tileRange.minTileX + 1) *
                   (spec.tileRange.maxTileY - spec.tileRange.minTileY + 1);
        });
        var tileCount = sum * state.zCount * state.channelCount;

        var estEl = el('roi-est-time');
        if (estEl) {
            var secs = Math.max(2, Math.ceil(tileCount / 60));
            estEl.textContent = secs <= 3 ? 'a couple of seconds'
                              : secs < 10 ? 'about ' + secs + ' seconds'
                              : 'about ' + (Math.round(secs / 5) * 5) + ' seconds';
        }

        overlay.style.display = 'flex';
    }

    function hideSelectingOverlay() {
        var o = el('roi-select-overlay');
        if (o) o.style.display = 'none';
    }

    function showLoadingOverlay(total) {
        var o = el('roi-loading-overlay');
        if (!o) return;
        updateProgressBar(0, total);
        o.style.display = 'flex';
    }

    function updateProgressBar(loaded, total) {
        var fill  = el('roi-progress-fill');
        var pctEl = el('roi-progress-pct');
        var cntEl = el('roi-progress-count');
        if (!fill) return;
        var pct = total > 0 ? Math.round(loaded / total * 100) : 0;
        fill.style.width = pct + '%';
        if (pctEl) pctEl.textContent = pct + '%';
        if (cntEl) cntEl.textContent = loaded + ' / ' + total + ' tiles';
        _updateWarpMsg(loaded, total);
    }

    function hideLoadingOverlay() {
        var o = el('roi-loading-overlay');
        if (o) o.style.display = 'none';
    }

    function showFocusBar() {
        var b = el('roi-focus-bar');
        if (b) b.style.display = 'flex';
        _showEyepiece();
    }

    function hideFocusBar() {
        var b = el('roi-focus-bar');
        if (b) b.style.display = 'none';
        _hideEyepiece();
    }

    // ── Eyepiece helpers ──────────────────────────────────────────────────────

    function _showEyepiece() {
        eyepiece.canvas = el('eyepiece-mask-canvas');
        eyepiece.svg    = el('eyepiece-svg');
        eyepiece.circle = el('eyepiece-circle-el');
        if (!eyepiece.canvas || !eyepiece.circle) return;

        // Size: 38% of the shorter viewport dimension
        var shorter = Math.min(window.innerWidth, window.innerHeight);
        eyepiece.r = Math.round(shorter * 0.38);
        eyepiece.x = Math.round(window.innerWidth  / 2);
        eyepiece.y = Math.round(window.innerHeight / 2);

        _updateEyepieceMask();
        _updateEyepieceSVG();

        eyepiece.canvas.style.display = 'block';
        if (eyepiece.svg) eyepiece.svg.style.display = 'block';

        eyepiece.circle.removeEventListener('mousedown', _onEyepieceDragStart);
        eyepiece.circle.addEventListener('mousedown', _onEyepieceDragStart);
        log('eyepiece shown r=' + eyepiece.r + ' at (' + eyepiece.x + ',' + eyepiece.y + ')');
    }

    function _hideEyepiece() {
        if (eyepiece.circle) {
            eyepiece.circle.removeEventListener('mousedown', _onEyepieceDragStart);
        }
        if (eyepiece.canvas) eyepiece.canvas.style.display = 'none';
        if (eyepiece.svg)    eyepiece.svg.style.display    = 'none';
        eyepiece.dragging = false;
        document.removeEventListener('mousemove', _onEyepieceDragMove);
        document.removeEventListener('mouseup',   _onEyepieceDragEnd);
        log('eyepiece hidden');
    }

    function _updateEyepieceMask() {
        var c = eyepiece.canvas;
        if (!c) return;
        var W = window.innerWidth;
        var H = window.innerHeight;
        if (c.width !== W)  c.width  = W;
        if (c.height !== H) c.height = H;
        var ctx2 = c.getContext('2d');
        ctx2.clearRect(0, 0, W, H);
        ctx2.fillStyle = 'rgba(0,0,0,0.70)';
        ctx2.fillRect(0, 0, W, H);
        // Cut circular hole so focus renderer canvas shows through
        ctx2.globalCompositeOperation = 'destination-out';
        ctx2.beginPath();
        ctx2.arc(eyepiece.x, eyepiece.y, eyepiece.r, 0, Math.PI * 2);
        ctx2.fill();
        ctx2.globalCompositeOperation = 'source-over';
    }

    function _updateEyepieceSVG() {
        var circ = eyepiece.circle;
        if (!circ) return;
        var cx = eyepiece.x, cy = eyepiece.y, r = eyepiece.r;
        circ.setAttribute('cx', cx);
        circ.setAttribute('cy', cy);
        circ.setAttribute('r',  r);
        // Update crosshair
        var h = el('ep-ch-h');
        var v = el('ep-ch-v');
        if (h) {
            h.setAttribute('x1', cx - r); h.setAttribute('y1', cy);
            h.setAttribute('x2', cx + r); h.setAttribute('y2', cy);
        }
        if (v) {
            v.setAttribute('x1', cx); v.setAttribute('y1', cy - r);
            v.setAttribute('x2', cx); v.setAttribute('y2', cy + r);
        }
    }

    function _onEyepieceDragStart(e) {
        e.preventDefault();
        e.stopPropagation();
        eyepiece.dragging = true;
        eyepiece.dragOffX = e.clientX - eyepiece.x;
        eyepiece.dragOffY = e.clientY - eyepiece.y;
        if (eyepiece.circle) eyepiece.circle.style.cursor = 'grabbing';
        document.addEventListener('mousemove', _onEyepieceDragMove);
        document.addEventListener('mouseup',   _onEyepieceDragEnd);
    }

    function _onEyepieceDragMove(e) {
        if (!eyepiece.dragging) return;
        eyepiece.x = e.clientX - eyepiece.dragOffX;
        eyepiece.y = e.clientY - eyepiece.dragOffY;
        _updateEyepieceMask();
        _updateEyepieceSVG();
    }

    function _onEyepieceDragEnd() {
        eyepiece.dragging = false;
        if (eyepiece.circle) eyepiece.circle.style.cursor = 'grab';
        document.removeEventListener('mousemove', _onEyepieceDragMove);
        document.removeEventListener('mouseup',   _onEyepieceDragEnd);
    }

    // ── Warp animation ───────────────────────────────────────────────────────

    function _makeStar(cx, cy) {
        var angle = Math.random() * Math.PI * 2;
        var dist  = 8 + Math.random() * 55;
        var warm  = Math.random() > 0.3;
        return {
            x:     cx + Math.cos(angle) * dist,
            y:     cy + Math.sin(angle) * dist,
            prevX: cx + Math.cos(angle) * dist,
            prevY: cy + Math.sin(angle) * dist,
            vel:   0.015 + Math.random() * 0.025,
            alpha: 0.4 + Math.random() * 0.6,
            r: warm ? 255 : 200,
            g: warm ? 230 : 220,
            b: warm ? 160 : 255
        };
    }

    function _drawWarpFrame() {
        var ctx = warp.ctx;
        var W   = warp.canvas.width;
        var H   = warp.canvas.height;
        var cx  = W / 2;
        var cy  = H / 2;

        // Partial clear — leaves streak trails
        ctx.fillStyle = 'rgba(2, 3, 12, 0.35)';
        ctx.fillRect(0, 0, W, H);

        var spd = warp.speed;
        for (var i = 0; i < warp.stars.length; i++) {
            var s  = warp.stars[i];
            s.prevX = s.x;
            s.prevY = s.y;

            var dx = s.x - cx;
            var dy = s.y - cy;
            s.x += dx * s.vel * spd;
            s.y += dy * s.vel * spd;

            var dist  = Math.sqrt(dx * dx + dy * dy);
            var frac  = Math.min(1, dist / (Math.max(W, H) * 0.4));
            var alpha = s.alpha * frac * Math.min(1, spd);

            if (alpha > 0.01) {
                var lw = Math.max(0.5, frac * 2.5);
                ctx.strokeStyle = 'rgba(' + s.r + ',' + s.g + ',' + s.b + ',' + alpha + ')';
                ctx.lineWidth   = lw;
                ctx.beginPath();
                ctx.moveTo(s.prevX, s.prevY);
                ctx.lineTo(s.x, s.y);
                ctx.stroke();

                // Bright tip dot
                ctx.fillStyle = 'rgba(' + s.r + ',' + s.g + ',' + s.b + ',' + (alpha * 0.8) + ')';
                ctx.beginPath();
                ctx.arc(s.x, s.y, lw / 2, 0, Math.PI * 2);
                ctx.fill();
            }

            // Recycle off-screen star
            if (s.x < -10 || s.x > W + 10 || s.y < -10 || s.y > H + 10) {
                warp.stars[i] = _makeStar(cx, cy);
            }
        }
    }

    function _startWarpEffect() {
        var c = document.getElementById('warp-canvas');
        if (!c) return;
        warp.canvas  = c;
        warp.canvas.width  = window.innerWidth;
        warp.canvas.height = window.innerHeight;
        warp.ctx     = c.getContext('2d');
        warp.speed   = 0.15;
        warp.active  = true;
        warp.winding = false;

        var cx = warp.canvas.width  / 2;
        var cy = warp.canvas.height / 2;
        warp.stars = [];
        for (var i = 0; i < 200; i++) warp.stars.push(_makeStar(cx, cy));

        var viewerEl = document.getElementById('viewer');
        if (viewerEl) {
            viewerEl.style.transition = 'opacity 0.5s ease';
            viewerEl.style.opacity    = '0';
        }

        c.style.display = 'block';
        requestAnimationFrame(function() { c.style.opacity = '1'; });

        _startWarpMessages();

        var startTime = performance.now();
        (function loop(t) {
            if (!warp.active) return;
            warp.speed = Math.min(1.5, 0.15 + (t - startTime) / 700);
            _drawWarpFrame();
            warp.rafId = requestAnimationFrame(loop);
        })(performance.now());
    }

    // ────────────────────────────────────────────────────────────────────────

    function _stopWarpEffect(onComplete) {
        _stopWarpMessages();
        warp.active = false;
        _hideWarpCanvas(onComplete || null);
    }

    function _hideWarpCanvas(onComplete) {
        var c = warp.canvas;
        if (!c) return;

        // Reveal the already-focused viewer so it shows through the breath
        var viewerEl = document.getElementById('viewer');
        if (viewerEl) {
            viewerEl.style.transition = 'opacity 0.6s ease';
            viewerEl.style.opacity    = '1';
        }

        // Breath sequence: partial fade → inhale back → final exhale
        c.style.transition = 'opacity 0.2s ease';
        c.style.opacity    = '0.45';

        setTimeout(function() {
            c.style.transition = 'opacity 0.28s ease';
            c.style.opacity    = '0.85';

            setTimeout(function() {
                c.style.transition = 'opacity 0.5s ease';
                c.style.opacity    = '0';

                setTimeout(function() {
                    c.style.display = 'none';
                    if (warp.ctx) warp.ctx.clearRect(0, 0, c.width, c.height);
                    if (onComplete) onComplete();
                }, 520);
            }, 280);
        }, 200);
    }

    var _WARP_MSGS = [
        'Slicing sample',                          // 0 – 25 %
        'Removing slide from specimen',            // 25 – 50 %
        'Placing the specimen on the microscope',  // 50 – 75 %
        'Almost there...'                          // 75 – 100 %
    ];

    function _startWarpMessages() {
        var statusEl = document.getElementById('warp-status');
        if (!statusEl) return;
        statusEl.style.display = 'block';
        warpMsg.msgIndex = 0;
        _showWarpMsg(statusEl, _WARP_MSGS[0]);
    }

    // Called from updateProgressBar on every progress tick.
    // Switches the displayed message whenever the progress crosses a quartile.
    function _updateWarpMsg(loaded, total) {
        if (!warp.active) return;
        var statusEl = document.getElementById('warp-status');
        if (!statusEl) return;
        var pct = total > 0 ? (loaded / total) * 100 : 0;
        var idx = pct < 25 ? 0 : pct < 50 ? 1 : pct < 75 ? 2 : 3;
        if (idx !== warpMsg.msgIndex) {
            warpMsg.msgIndex = idx;
            _showWarpMsg(statusEl, _WARP_MSGS[idx]);
        }
    }

    function _showWarpMsg(el, text) {
        el.style.opacity = '0';
        setTimeout(function() {
            el.textContent = text;
            el.style.opacity = '1';
        }, 300);
    }

    function _stopWarpMessages() {
        if (warpMsg.timer) {
            clearTimeout(warpMsg.timer);
            clearInterval(warpMsg.timer);
            warpMsg.timer = null;
        }
        var statusEl = document.getElementById('warp-status');
        if (statusEl) {
            statusEl.style.opacity = '0';
            setTimeout(function() { statusEl.style.display = 'none'; }, 400);
        }
    }

    // ── Reverse warp animation (exit focus mode) ──────────────────────────────

    function _makeStarReverse(cx, cy) {
        var angle   = Math.random() * Math.PI * 2;
        var maxDist = Math.sqrt(cx * cx + cy * cy) * (0.55 + Math.random() * 0.45);
        var warm    = Math.random() > 0.3;
        var x = cx + Math.cos(angle) * maxDist;
        var y = cy + Math.sin(angle) * maxDist;
        return {
            x: x, y: y, prevX: x, prevY: y,
            vel:   0.015 + Math.random() * 0.025,
            alpha: 0.4 + Math.random() * 0.6,
            r: warm ? 255 : 200,
            g: warm ? 230 : 220,
            b: warm ? 160 : 255
        };
    }

    function _drawWarpFrameReverse() {
        var ctx = warp.ctx;
        var W   = warp.canvas.width;
        var H   = warp.canvas.height;
        var cx  = W / 2;
        var cy  = H / 2;

        ctx.fillStyle = 'rgba(2, 3, 12, 0.35)';
        ctx.fillRect(0, 0, W, H);

        var spd = warp.speed;
        for (var i = 0; i < warp.stars.length; i++) {
            var s  = warp.stars[i];
            s.prevX = s.x;
            s.prevY = s.y;

            var dx = s.x - cx;
            var dy = s.y - cy;
            // Move TOWARD center
            s.x -= dx * s.vel * spd;
            s.y -= dy * s.vel * spd;

            var dist  = Math.sqrt(dx * dx + dy * dy);
            var frac  = Math.min(1, dist / (Math.max(W, H) * 0.4));
            var alpha = s.alpha * frac * Math.min(1, spd);

            if (alpha > 0.01) {
                var lw = Math.max(0.5, frac * 2.5);
                ctx.strokeStyle = 'rgba(' + s.r + ',' + s.g + ',' + s.b + ',' + alpha + ')';
                ctx.lineWidth   = lw;
                ctx.beginPath();
                ctx.moveTo(s.prevX, s.prevY);
                ctx.lineTo(s.x, s.y);
                ctx.stroke();

                ctx.fillStyle = 'rgba(' + s.r + ',' + s.g + ',' + s.b + ',' + (alpha * 0.8) + ')';
                ctx.beginPath();
                ctx.arc(s.x, s.y, lw / 2, 0, Math.PI * 2);
                ctx.fill();
            }

            // Recycle when too close to center
            var ndx = s.x - cx;
            var ndy = s.y - cy;
            if (Math.sqrt(ndx * ndx + ndy * ndy) < 15) {
                warp.stars[i] = _makeStarReverse(cx, cy);
            }
        }
    }

    function _startReverseWarpMessages() {
        var statusEl = document.getElementById('warp-status');
        if (!statusEl) return;
        statusEl.style.display = 'block';
        var msgs = warpMsg.MSGS_EXIT;
        var idx  = 0;
        _showWarpMsg(statusEl, msgs[0]);
        warpMsg.timer = setInterval(function() {
            idx = Math.min(idx + 1, msgs.length - 1);
            _showWarpMsg(statusEl, msgs[idx]);
            if (idx >= msgs.length - 1) {
                clearInterval(warpMsg.timer);
                warpMsg.timer = null;
            }
        }, 500);
    }

    function _startReverseWarpEffect(onRestoreView) {
        var c = document.getElementById('warp-canvas');
        if (!c) { if (onRestoreView) onRestoreView(); return; }

        warp.canvas = c;
        warp.canvas.width  = window.innerWidth;
        warp.canvas.height = window.innerHeight;
        warp.ctx    = c.getContext('2d');
        warp.speed  = 0.15;
        warp.active = true;

        var cx = warp.canvas.width  / 2;
        var cy = warp.canvas.height / 2;
        warp.stars = [];
        for (var i = 0; i < 200; i++) warp.stars.push(_makeStarReverse(cx, cy));

        // Hide eyepiece + focus bar before the warp covers them
        hideFocusBar();

        // Fade out the focused viewer
        var viewerEl = document.getElementById('viewer');
        if (viewerEl) {
            viewerEl.style.transition = 'opacity 0.4s ease';
            viewerEl.style.opacity    = '0';
        }

        // Show warp canvas
        c.style.display = 'block';
        requestAnimationFrame(function() { c.style.opacity = '1'; });

        _startReverseWarpMessages();

        // RAF loop: ramp up (0-400ms) then ramp down (400-1300ms)
        var startTime = performance.now();
        (function loop(t) {
            if (!warp.active) return;
            var elapsed = t - startTime;

            if (elapsed < 400) {
                warp.speed = Math.min(1.5, 0.15 + elapsed / 280);
            } else {
                warp.speed = Math.max(0, 1.5 - (elapsed - 400) / 900);
            }

            if (warp.speed <= 0) {
                warp.active = false;
                // Restore overview under the canvas — no flash of wrong view
                if (onRestoreView) onRestoreView();
                _stopWarpMessages();
                _hideReverseWarpCanvas();
                return;
            }

            _drawWarpFrameReverse();
            warp.rafId = requestAnimationFrame(loop);
        })(performance.now());
    }

    function _hideReverseWarpCanvas() {
        var c = warp.canvas;
        if (!c) return;

        c.style.transition = 'opacity 0.55s ease';
        c.style.opacity    = '0';

        setTimeout(function() {
            c.style.display = 'none';
            if (warp.ctx) warp.ctx.clearRect(0, 0, c.width, c.height);
            var viewerEl = document.getElementById('viewer');
            if (viewerEl) {
                viewerEl.style.transition = 'opacity 0.5s ease';
                viewerEl.style.opacity    = '1';
            }
        }, 570);
    }

    // ── State machine ─────────────────────────────────────────────────────────

    /** User clicked "Enfocar aquí". SELECTING → LOADING. */
    function onConfirm() {
        if (state.mode !== MODE.SELECTING) return;

        hideSelectingOverlay();
        if (draw.canvas) draw.canvas.style.display = 'none';
        state.mode = MODE.LOADING;

        var tc = window.evostitch && window.evostitch.zarrTileCache;
        if (!tc || !tc.isInitialized()) {
            log('Tile cache not ready — aborting');
            _exitDrawMode();
            return;
        }

        var tilesPerZCh = state.roiLevels.reduce(function(sum, spec) {
            return sum + (spec.tileRange.maxTileX - spec.tileRange.minTileX + 1) *
                         (spec.tileRange.maxTileY - spec.tileRange.minTileY + 1);
        }, 0);
        var total = tilesPerZCh * state.zCount * state.channelCount;

        // Expand the cache to fit the full preload so LRU eviction doesn't
        // discard the nearest Z planes (they are the oldest Map entries).
        var TILE_MB = 0.5;
        var requiredMB = Math.ceil(total * TILE_MB) + 50;
        if (tc.getCacheMaxMB && tc.setCacheMaxMB) {
            var currentCapMB = tc.getCacheMaxMB();
            if (requiredMB > currentCapMB) {
                state.prevCacheMaxMB = currentCapMB;
                tc.setCacheMaxMB(requiredMB);
                log('LOADING: cache expanded ' + currentCapMB.toFixed(0) +
                    ' → ' + requiredMB + ' MB for ' + total + ' tiles');
            }
        }

        var currentZ = tc.getStats ? (tc.getStats().currentZ || 0) : 0;

        log('LOADING: ' + total + ' tiles across ' + state.roiLevels.length + ' levels');

        // Start warp animation (replaces plain loading overlay)
        _startWarpEffect();

        if (tc.abortPreDecode) tc.abortPreDecode();

        state.preloadAbort = tc.preloadRoi({
            levels:       state.roiLevels,
            zCount:       state.zCount,
            channelCount: state.channelCount,
            currentZ:     currentZ,
            onProgress:   function(loaded, tot) { updateProgressBar(loaded, tot); },
            onComplete:   function() { _onLoadComplete(); }
        });
    }

    /** Called when zarr-tile-cache finishes pre-decoding. LOADING → FOCUSED. */
    function _onLoadComplete() {
        if (state.mode !== MODE.LOADING) return;

        var finerLevel = state.roiLevels.reduce(function(minIdx, spec) {
            return Math.min(minIdx, spec.levelIdx);
        }, Infinity);
        var nativeLevelCap = isFinite(finerLevel) ? (-finerLevel + 0.4) : 0;
        var renderOpt = window.evostitch && window.evostitch.zarrRenderOpt;
        state.maxFocusZoom = Math.max(nativeLevelCap, renderOpt ? renderOpt.getStats().maxZoom : 0);

        var roi = state.roiBounds;
        var cx  = (roi.minX + roi.maxX) / 2;
        var cy  = (roi.minY + roi.maxY) / 2;
        var focusViewState = {
            target: [cx, cy, 0],
            zoom:   state.entryViewState.zoom + FOCUS_ZOOM_DELTA
        };

        log('FOCUSED: zoom=' + focusViewState.zoom.toFixed(2) +
            ' centre=[' + Math.round(cx) + ',' + Math.round(cy) + ']' +
            ' maxFocusZoom=' + state.maxFocusZoom.toFixed(2));

        // Apply focus state NOW while the warp canvas still covers the viewer.
        // deck.gl renders the ROI underneath — no flash of the overview on reveal.
        state.mode = MODE.FOCUSED;
        hideLoadingOverlay();
        if (state.onFocusReady) state.onFocusReady(focusViewState);

        // Eyepiece appears under the warp canvas (z-index 1050 < 1103) and is
        // revealed progressively through the breath animation as the warp fades.
        _showEyepiece();

        // Stop RAF immediately — CSS breath handles the rest without main-thread
        // contention. Focus bar appears only after the canvas is fully gone.
        _stopWarpEffect(showFocusBar);
    }

    /** User clicked "Cancelar" in the selection card. SELECTING → INACTIVE. */
    function onCancel() {
        if (state.mode !== MODE.SELECTING) return;
        hideSelectingOverlay();
        _exitDrawMode();
    }

    /** User clicked "Salir del enfoque". FOCUSED → INACTIVE (via reverse warp). */
    function onExitFocusMode() {
        if (state.mode !== MODE.FOCUSED) return;

        if (state.preloadAbort) {
            state.preloadAbort();
            state.preloadAbort = null;
        }

        var entryVs = state.entryViewState;

        state.mode           = MODE.INACTIVE;
        state.entryViewState = null;
        state.roiBounds      = null;
        state.preloadBounds  = null;
        state.roiLevels      = [];
        state.maxFocusZoom   = null;

        // Restore cache cap and release tile memory before the warp begins.
        if (state.prevCacheMaxMB !== null) {
            var tcExit = window.evostitch && window.evostitch.zarrTileCache;
            if (tcExit) {
                if (tcExit.setCacheMaxMB) tcExit.setCacheMaxMB(state.prevCacheMaxMB);
                if (tcExit.clearCache)    tcExit.clearCache();
            }
            state.prevCacheMaxMB = null;
        }

        log('EXIT: restoring zoom=' + (entryVs ? entryVs.zoom.toFixed(2) : '?'));

        // Reverse warp: overview is restored under the canvas so there's no
        // flash of the wrong view when the canvas fades out.
        _startReverseWarpEffect(function() {
            if (state.onExitMode && entryVs) {
                state.onExitMode({ target: entryVs.target.slice(), zoom: entryVs.zoom });
            }
        });
    }

    // ── Pan / zoom constraint ─────────────────────────────────────────────────

    /**
     * Called from zarr-viewer.js onViewStateChange when mode === FOCUSED.
     * Clamps target so the viewport never shows pixels outside the ROI,
     * and prevents zooming past the cached pyramid level boundaries.
     */
    function constrainViewState(viewState) {
        if (state.mode !== MODE.FOCUSED || !state.roiBounds) return viewState;

        var sz = state.getContainerSize ? state.getContainerSize() : null;
        if (!sz) return viewState;

        var roi  = state.roiBounds;
        var roiW = roi.maxX - roi.minX;
        var roiH = roi.maxY - roi.minY;

        var minZoom = state.entryViewState
            ? state.entryViewState.zoom + FOCUS_ZOOM_DELTA - 0.1
            : -Infinity;
        var maxZoom = (state.maxFocusZoom !== null) ? state.maxFocusZoom : Infinity;
        var zoom = Math.max(minZoom, Math.min(maxZoom, viewState.zoom));

        var scale = Math.pow(2, zoom);
        var eyepieceActive = eyepiece.canvas &&
                             eyepiece.canvas.style.display !== 'none' &&
                             eyepiece.r > 0;

        var tx, ty;
        if (eyepieceActive) {
            // Camera centre can reach any point inside the ROI.
            tx = Math.max(roi.minX, Math.min(roi.maxX, viewState.target[0]));
            ty = Math.max(roi.minY, Math.min(roi.maxY, viewState.target[1]));
        } else {
            // Camera centre can reach any point inside the ROI at any zoom level.
            tx = Math.max(roi.minX, Math.min(roi.maxX, viewState.target[0]));
            ty = Math.max(roi.minY, Math.min(roi.maxY, viewState.target[1]));
        }

        return Object.assign({}, viewState, { zoom: zoom, target: [tx, ty, 0] });
    }

    // ── Query helpers ─────────────────────────────────────────────────────────
    function getMode()           { return state.mode; }
    function isActive()          { return state.mode === MODE.FOCUSED; }
    function getFocusSpec()      { return state.roiLevels.slice(); }
    function getRoiBounds()      { return state.roiBounds; }
    function getEntryViewState() { return state.entryViewState; }

    // ── DOM wiring ────────────────────────────────────────────────────────────
    function wireButtons() {
        var confirmBtn = el('roi-confirm-btn');
        var cancelBtn  = el('roi-cancel-btn');
        var exitBtn    = el('roi-exit-btn');

        if (confirmBtn) confirmBtn.addEventListener('click', onConfirm);
        if (cancelBtn)  cancelBtn.addEventListener('click',  onCancel);
        if (exitBtn)    exitBtn.addEventListener('click',    onExitFocusMode);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', wireButtons);
    } else {
        wireButtons();
    }

    // ── Public API ────────────────────────────────────────────────────────────
    window.evostitch.zarrRoiMode = {
        init:               init,
        startDrawMode:      startDrawMode,
        constrainViewState: constrainViewState,
        getMode:            getMode,
        isActive:           isActive,
        getFocusSpec:       getFocusSpec,
        getRoiBounds:       getRoiBounds,
        getEntryViewState:  getEntryViewState
    };

    log('module loaded');
})();
