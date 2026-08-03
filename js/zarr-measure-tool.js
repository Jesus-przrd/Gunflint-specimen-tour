/**
 * zarr-measure-tool.js — Click-to-measure ruler for the OME-Zarr viewer.
 *
 * Lets the user click two points to measure the straight-line distance
 * between them in µm. Works identically in normal (deck.gl) mode and in
 * ROI Focus Mode, because both keep the same {target:[x,y,0], zoom}
 * viewState in level-0 image-pixel coordinates (see zarr-viewer.js
 * updateCoordinatesCore / zarr-focus-renderer.js gridOriginAt — this module
 * reuses that exact screen<->data math). Measurements are stored in data
 * space, so they stay correctly placed across pan/zoom and across
 * entering/exiting focus mode.
 *
 * The overlay canvas is inserted into the #viewer container (same pattern
 * as zarr-focus-renderer's overlay) and only captures pointer events while
 * the tool is active — otherwise pan/zoom passes straight through to
 * deck.gl, exactly like the rest of the viewer when the tool is off.
 *
 * IIFE — no build step needed.
 */
(function () {
    'use strict';

    window.evostitch = window.evostitch || {};

    // ── State ────────────────────────────────────────────────────────────────
    var state = {
        active: false,

        // Wired via init()
        container:        null,   // #viewer element
        getViewState:      null,  // () => {target:[x,y,0], zoom}
        getContainerSize:  null,  // () => {width, height}
        getPixelSize:      null,  // () => {x, y} µm per level-0 pixel

        canvas: null,
        ctx:    null,

        measurements: [],   // [{id, p0:{x,y}, p1:{x,y}, distanceUm}] — p0/p1 in level-0 px
        pending:      null, // {x,y} first point of an in-progress measurement
        hoverPoint:   null, // live cursor position (level-0 px) while pending
        nextId:       1
    };

    function log(msg) {
        if (window.evostitch.debug) console.log('[zarr-measure-tool] ' + msg);
    }

    function el(id) { return document.getElementById(id); }

    // ── Init ─────────────────────────────────────────────────────────────────
    function init(config) {
        state.container       = config.container;
        state.getViewState     = config.getViewState;
        state.getContainerSize = config.getContainerSize;
        state.getPixelSize     = config.getPixelSize || function () { return { x: 1, y: 1 }; };
        log('init');
    }

    // ── Coordinate math (matches zarr-viewer.js / zarr-focus-renderer.js) ─────
    function screenToData(sx, sy) {
        var vs = state.getViewState();
        var sz = state.getContainerSize();
        var scale = Math.pow(2, vs.zoom);
        return {
            x: vs.target[0] + (sx - sz.width  / 2) / scale,
            y: vs.target[1] + (sy - sz.height / 2) / scale
        };
    }

    function dataToScreen(dx, dy) {
        var vs = state.getViewState();
        var sz = state.getContainerSize();
        var scale = Math.pow(2, vs.zoom);
        return {
            x: (dx - vs.target[0]) * scale + sz.width  / 2,
            y: (dy - vs.target[1]) * scale + sz.height / 2
        };
    }

    function distanceUm(p0, p1) {
        var px = state.getPixelSize();
        var dx = (p1.x - p0.x) * (px.x || 1);
        var dy = (p1.y - p0.y) * (px.y || 1);
        return Math.sqrt(dx * dx + dy * dy);
    }

    function formatUm(v) {
        if (v >= 1000) return (v / 1000).toFixed(2) + ' mm';
        if (v >= 10)   return v.toFixed(1) + ' µm';
        return v.toFixed(2) + ' µm';
    }

    // ── Canvas setup ─────────────────────────────────────────────────────────
    function ensureCanvas() {
        if (state.canvas || !state.container) return;

        var c = document.createElement('canvas');
        c.id = 'measure-canvas';
        c.style.cssText =
            'position:absolute;top:0;left:0;width:100%;height:100%;' +
            'z-index:6;pointer-events:none;';
        state.container.style.position = 'relative';
        state.container.appendChild(c);
        state.canvas = c;
        state.ctx    = c.getContext('2d');

        window.addEventListener('resize', resizeCanvas);
        document.addEventListener('fullscreenchange', resizeCanvas);

        resizeCanvas();
    }

    function resizeCanvas() {
        if (!state.canvas || !state.container) return;
        var w = state.container.offsetWidth  || window.innerWidth;
        var h = state.container.offsetHeight || window.innerHeight;
        if (state.canvas.width  !== w) state.canvas.width  = w;
        if (state.canvas.height !== h) state.canvas.height = h;
        redraw();
    }

    // ── Drawing ──────────────────────────────────────────────────────────────
    function roundRect(ctx, x, y, w, h, r) {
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

    function drawPoint(ctx, s) {
        ctx.save();
        ctx.fillStyle = 'rgba(255, 210, 40, 0.95)';
        ctx.beginPath();
        ctx.arc(s.x, s.y, 4, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
    }

    function drawLabel(ctx, x, y, text) {
        ctx.save();
        ctx.font = '12px "IBM Plex Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        var tm = ctx.measureText(text);
        var padX = 8, lh = 20;
        var lw = tm.width + padX * 2;
        var ly = y - 14;

        ctx.fillStyle = 'rgba(18, 18, 28, 0.88)';
        roundRect(ctx, x - lw / 2, ly - lh / 2, lw, lh, 4);
        ctx.fill();

        ctx.fillStyle = 'rgba(255, 210, 40, 0.95)';
        ctx.fillText(text, x, ly);
        ctx.restore();
    }

    function drawSegment(ctx, p0, p1, umValue, isPending) {
        var s0 = dataToScreen(p0.x, p0.y);
        var s1 = dataToScreen(p1.x, p1.y);

        ctx.save();
        ctx.strokeStyle = isPending ? 'rgba(255, 210, 40, 0.65)' : 'rgba(255, 210, 40, 0.95)';
        ctx.lineWidth = 2;
        if (isPending) ctx.setLineDash([6, 4]);
        ctx.beginPath();
        ctx.moveTo(s0.x, s0.y);
        ctx.lineTo(s1.x, s1.y);
        ctx.stroke();
        ctx.restore();

        drawPoint(ctx, s0);
        drawPoint(ctx, s1);

        drawLabel(ctx, (s0.x + s1.x) / 2, (s0.y + s1.y) / 2, formatUm(umValue));
    }

    function redraw() {
        if (!state.ctx) return;
        var ctx = state.ctx;
        ctx.clearRect(0, 0, state.canvas.width, state.canvas.height);

        state.measurements.forEach(function (m) {
            drawSegment(ctx, m.p0, m.p1, m.distanceUm, false);
        });

        if (state.pending && state.hoverPoint) {
            drawSegment(ctx, state.pending, state.hoverPoint, distanceUm(state.pending, state.hoverPoint), true);
        } else if (state.pending) {
            drawPoint(ctx, dataToScreen(state.pending.x, state.pending.y));
        }
    }

    /** Called by zarr-viewer.js whenever the viewState changes (pan/zoom/reset/focus). */
    function onViewStateChange() {
        if (!state.canvas) return;
        redraw();
    }

    // ── Panel UI ─────────────────────────────────────────────────────────────
    function updateButtonUI() {
        var btn = el('measure-tool-btn');
        if (btn) btn.classList.toggle('measure-btn-active', state.active);
    }

    function updatePanel() {
        var panel = el('measure-panel');
        if (!panel) return;

        var hasContent = state.active || state.measurements.length > 0;
        panel.classList.toggle('measure-panel-visible', hasContent);
        if (!hasContent) return;

        var hint = el('measure-hint');
        if (hint) {
            if (!state.active) {
                hint.textContent = state.measurements.length + ' measurement' +
                    (state.measurements.length === 1 ? '' : 's') + ' — press M to measure more';
            } else if (state.pending) {
                hint.textContent = 'Click the second point (Esc to cancel)';
            } else {
                hint.textContent = 'Click two points to measure';
            }
        }

        var list = el('measure-list');
        if (list) {
            list.innerHTML = '';
            state.measurements.forEach(function (m, idx) {
                var row = document.createElement('div');
                row.className = 'measure-item';

                var valSpan = document.createElement('span');
                valSpan.className = 'measure-item-value';
                valSpan.textContent = (idx + 1) + '. ' + formatUm(m.distanceUm);

                var rmBtn = document.createElement('button');
                rmBtn.className = 'measure-item-remove';
                rmBtn.textContent = '×';
                rmBtn.title = 'Remove';
                rmBtn.addEventListener('click', function () { removeMeasurement(m.id); });

                row.appendChild(valSpan);
                row.appendChild(rmBtn);
                list.appendChild(row);
            });
        }
    }

    function removeMeasurement(id) {
        state.measurements = state.measurements.filter(function (m) { return m.id !== id; });
        updatePanel();
        redraw();
    }

    function clearAll() {
        state.measurements = [];
        state.pending = null;
        state.hoverPoint = null;
        updatePanel();
        redraw();
        log('measurements cleared');
    }

    // ── Interaction ──────────────────────────────────────────────────────────
    function onClick(e) {
        var rect = state.canvas.getBoundingClientRect();
        var d = screenToData(e.clientX - rect.left, e.clientY - rect.top);

        if (!state.pending) {
            state.pending = d;
            state.hoverPoint = d;
        } else {
            state.measurements.push({
                id: state.nextId++,
                p0: state.pending,
                p1: d,
                distanceUm: distanceUm(state.pending, d)
            });
            state.pending = null;
            state.hoverPoint = null;
        }
        updatePanel();
        redraw();
    }

    function onMouseMove(e) {
        if (!state.pending) return;
        var rect = state.canvas.getBoundingClientRect();
        state.hoverPoint = screenToData(e.clientX - rect.left, e.clientY - rect.top);
        redraw();
    }

    function onKeyDown(e) {
        if (e.key !== 'Escape') return;
        if (state.pending) {
            state.pending = null;
            state.hoverPoint = null;
            updatePanel();
            redraw();
        } else if (state.active) {
            deactivate();
        }
    }

    function attachListeners() {
        state.canvas.addEventListener('click', onClick);
        state.canvas.addEventListener('mousemove', onMouseMove);
        document.addEventListener('keydown', onKeyDown);
    }

    function detachListeners() {
        if (!state.canvas) return;
        state.canvas.removeEventListener('click', onClick);
        state.canvas.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('keydown', onKeyDown);
    }

    // ── Public: activate / deactivate / toggle ────────────────────────────────
    function activate() {
        if (state.active) return;
        ensureCanvas();
        if (!state.canvas) return;

        state.active = true;
        state.canvas.style.pointerEvents = 'auto';
        state.canvas.style.cursor = 'crosshair';
        attachListeners();
        updateButtonUI();
        updatePanel();
        redraw();
        log('activated');
    }

    function deactivate() {
        if (!state.active) return;
        state.active = false;
        state.pending = null;
        state.hoverPoint = null;
        if (state.canvas) {
            state.canvas.style.pointerEvents = 'none';
            state.canvas.style.cursor = '';
        }
        detachListeners();
        updateButtonUI();
        updatePanel();
        redraw();
        log('deactivated');
    }

    function toggle() {
        // Ignore while the ROI rectangle is being drawn/confirmed/loaded —
        // those are transient full-screen states that shouldn't overlap.
        var roi = window.evostitch && window.evostitch.zarrRoiMode;
        if (roi) {
            var mode = roi.getMode();
            if (mode === 'drawing' || mode === 'selecting' || mode === 'loading') return;
        }
        if (state.active) deactivate(); else activate();
    }

    // ── DOM wiring ────────────────────────────────────────────────────────────
    function wireButtons() {
        var clearBtn = el('measure-clear-btn');
        if (clearBtn) clearBtn.addEventListener('click', clearAll);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', wireButtons);
    } else {
        wireButtons();
    }

    // ── Public API ────────────────────────────────────────────────────────────
    window.evostitch.zarrMeasureTool = {
        init:               init,
        activate:           activate,
        deactivate:         deactivate,
        toggle:             toggle,
        isActive:           function () { return state.active; },
        onViewStateChange:  onViewStateChange,
        clearAll:           clearAll,
        getMeasurements:    function () { return state.measurements.map(function (m) { return Object.assign({}, m); }); }
    };

    log('module loaded');
})();
