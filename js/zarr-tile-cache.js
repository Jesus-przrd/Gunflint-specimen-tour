/**
 * zarr-tile-cache.js — Pre-decoded tile cache for OME-Zarr Z navigation.
 *
 * Problem: Viv's ZarrPixelSource.getTile() fetches compressed JPEG bytes from
 * the HTTP server and runs WASM JPEG decode on every Z switch.  For 54 visible
 * tiles × 3 channels that is ~162 sequential WASM decodes (~8 ms each) ≈ 1.3 s
 * of visible latency per Z switch — even when the HTTP bytes are cached.
 *
 * Solution: wrap ZarrPixelSource.getTile() so that decoded results are stored in
 * an LRU Map.  A background loop pre-decodes adjacent Z-planes while the user
 * is idle, so that the next getTile call for those planes returns instantly from
 * the Map (no WASM, no HTTP).
 *
 * Architecture:
 *   ZarrPixelSource.getTile() ← patched
 *       cache HIT  → return stored {data, width, height}   (< 0.1 ms)
 *       cache MISS → original getTile → store result → return  (normal path)
 *
 * Background pre-decode:
 *   onZChange(newZ) or onSliderShow() → preDecodeAdjacent(centerZ)
 *       For Z ∈ [centerZ-RADIUS, centerZ+RADIUS], channels, and visible tiles:
 *           call patched getTile (cache miss → decode → stores result)
 *           yield to event loop (setTimeout 0) between tiles
 *
 * Public API (attached to window.evostitch.zarrTileCache):
 *   init(config)        — wrap loader levels, configure
 *   onZChange(z)        — called after every Z switch
 *   onSliderShow()      — called when the Z slider first appears
 *   onViewportChange()  — invalidate cache if viewport tile set changed
 *   clearCache()        — release all cached memory
 *   getStats()          — { hits, misses, preDecoded, cacheSizeMB, cachedTiles }
 *   isInitialized()     — boolean
 *
 * IIFE — no build step needed.
 */
(function () {
    'use strict';

    window.evostitch = window.evostitch || {};

    // ── Configuration ──────────────────────────────────────────────────────────
    var CACHE_MAX_MB        = 500;   // Hard cap; LRU evicts when exceeded (ROI mode needs ~400 MB)
    var PREFETCH_RADIUS     = 2;     // Pre-decode Z ± this many planes
    var TILES_PER_PLANE_CAP = 100;   // Skip pre-decode if viewport too wide

    // ── State ──────────────────────────────────────────────────────────────────
    var state = {
        initialized:    false,
        loaderData:     null,   // ZarrPixelSource[] from Viv
        axes:           null,   // axis name array, e.g. ['t','c','z','y','x']
        channelCount:   1,
        zCount:         1,
        currentZ:       0,
        getViewState:   null,   // () => {zoom, target}

        // LRU decoded-tile cache.
        // Map maintains insertion order — oldest entry = first key().
        // To mark an entry MRU: delete + reinsert (O(1) Map operations).
        cache:          new Map(),  // key → {data: Uint8Array, width, height}
        cacheSizeBytes: 0,
        cacheMaxBytes:  CACHE_MAX_MB * 1024 * 1024,

        // Background pre-decode
        preDecoding:    false,
        preDecodeAbort: false,  // set true to abort current pre-decode loop

        // ── Focus-mode miss throttle ───────────────────────────────────────────
        // In FOCUSED mode, Viv requests full-image tiles at coarser LOD levels
        // on every Z switch.  Tiles outside the pre-cached focus viewport are
        // cache misses that fire simultaneously.  Without a cap, 44–88 concurrent
        // HTTP fetches to localhost exhaust Chrome's per-host socket pool →
        // ERR_INSUFFICIENT_RESOURCES.  Throttling to missFocusCap (≤ Chrome's
        // HTTP/1.1 per-host limit of 6) prevents the error while still delivering
        // all tiles — Viv renders incrementally as they arrive.
        missInFlight:   0,      // current concurrent cache-miss fetches (in focused mode)
        missFocusCap:   6,      // max allowed; matches Chrome HTTP/1.1 per-host limit
        missWaiters:    [],     // queued resolve() fns waiting for an open slot

        stats: { hits: 0, misses: 0, preDecoded: 0 }
    };

    function log(msg) {
        if (window.evostitch.debug) {
            console.log('[zarr-tile-cache] ' + msg);
        }
    }

    // ── Cache key ──────────────────────────────────────────────────────────────
    // Uniquely identifies a tile: pyramid level + non-spatial selection + x/y pixels.
    function makeKey(levelIdx, selection, x, y) {
        return levelIdx + ':' + (selection.t || 0) + ':' + (selection.c !== undefined ? selection.c : 0) +
               ':' + (selection.z !== undefined ? selection.z : 0) + ':' + x + ':' + y;
    }

    // ── LRU helpers (O(1) via Map insertion order) ────────────────────────────
    // JS Maps iterate in insertion order.  To mark an entry as MRU: delete then
    // re-insert it — this moves it to the "end" of the insertion sequence.
    // The LRU entry is always the first key returned by map.keys().next().

    function cacheGet(key) {
        if (!state.cache.has(key)) return null;
        var entry = state.cache.get(key);
        // Move to MRU position: delete + reinsert
        state.cache.delete(key);
        state.cache.set(key, entry);
        state.stats.hits++;
        return entry;
    }

    function cacheSet(key, entry) {
        if (state.cache.has(key)) return;          // already present
        var bytes = entry.data.byteLength;
        // Evict LRU (first Map entry) until we fit within the memory cap
        while (state.cacheSizeBytes + bytes > state.cacheMaxBytes && state.cache.size > 0) {
            var lruKey = state.cache.keys().next().value;
            var old    = state.cache.get(lruKey);
            state.cacheSizeBytes -= old.data.byteLength;
            state.cache.delete(lruKey);
        }
        state.cache.set(key, entry);
        state.cacheSizeBytes += bytes;
    }

    // ── Wrap ZarrPixelSource.getTile ───────────────────────────────────────────
    /**
     * Patch loader.getTile to check the LRU cache before calling the original.
     * First call: HTTP fetch + WASM decode → stores result.
     * Subsequent calls for the same tile: instant Map lookup.
     */
    function wrapLevel(loader, levelIdx) {
        if (!loader || typeof loader.getTile !== 'function') {
            log('level ' + levelIdx + ': getTile not available — cannot wrap');
            return false;
        }

        var orig = loader.getTile.bind(loader);

        loader.getTile = async function (props) {
            var sel = props.selection || {};
            var key = makeKey(levelIdx, sel, props.x, props.y);
            var hit = cacheGet(key);
            if (hit) {
                return hit;   // {data, width, height} — already decoded
            }

            state.stats.misses++;

            // ── Focus-mode miss throttle ──────────────────────────────────────
            // Re-check mode each iteration of the wait loop: if the user exits
            // focus mode (clearCache flushes missWaiters → Promise resolves),
            // the mode changes to 'inactive' and the loop exits cleanly — the
            // fetch then proceeds without throttle, missInFlight stays unchanged.
            var throttled = false;
            if (window.evostitch &&
                window.evostitch.zarrRoiMode &&
                window.evostitch.zarrRoiMode.getMode &&
                window.evostitch.zarrRoiMode.getMode() === 'focused') {
                while (state.missInFlight >= state.missFocusCap &&
                       window.evostitch.zarrRoiMode.getMode() === 'focused') {
                    await new Promise(function(r) { state.missWaiters.push(r); });
                }
                // Only claim a slot if mode is still focused after the wait.
                if (window.evostitch.zarrRoiMode.getMode() === 'focused') {
                    state.missInFlight++;
                    throttled = true;
                }
            }

            var result;
            try {
                result = await orig(props);
            } finally {
                if (throttled) {
                    // Clamp at 0: clearCache() may have reset missInFlight already.
                    state.missInFlight = Math.max(0, state.missInFlight - 1);
                    if (state.missWaiters.length > 0) {
                        state.missWaiters.shift()();
                    }
                }
            }

            if (result && result.data) {
                // Copy typed-array data — the source may be a view into the WASM
                // heap that gets overwritten on the next decode call.
                var src = result.data;
                var copy = new src.constructor(src.length);
                copy.set(src);
                cacheSet(key, { data: copy, width: result.width, height: result.height });
            }

            return result;
        };

        log('level ' + levelIdx + ': getTile wrapped');
        return true;
    }

    // ── Build a non-spatial selection dict for (channel, z) ───────────────────
    function buildSelection(c, z) {
        var sel = {};
        if (state.axes) {
            state.axes.forEach(function (axis) {
                if (axis === 'y' || axis === 'x') return;
                if (axis === 'c') sel[axis] = c;
                else if (axis === 'z') sel[axis] = z;
                else sel[axis] = 0;
            });
        } else {
            sel = { t: 0, c: c, z: z };
        }
        return sel;
    }

    // ── Get viewport tile range from zarr-prefetch ─────────────────────────────
    function getViewportTileRange(levelIdx) {
        var pf = window.evostitch && window.evostitch.zarrPrefetch;
        if (pf && typeof pf.getViewportTileRange === 'function') {
            return pf.getViewportTileRange(levelIdx);
        }
        return null;
    }

    // ── Choose level to pre-decode (same heuristic as zarr-prefetch) ───────────
    function chooseLevelIdx() {
        var count = state.loaderData ? state.loaderData.length : 1;
        var levelIdx = count - 1;   // default: coarsest
        var vpm = window.evostitch && window.evostitch.viewportMath;
        if (vpm && state.getViewState) {
            var vs = state.getViewState();
            if (vs) levelIdx = vpm.zoomToLevel(vs.zoom, count);
        }
        return levelIdx;
    }

    // ── Background pre-decode loop ─────────────────────────────────────────────
    /**
     * Pre-decode tiles for Z-planes adjacent to centerZ.
     * Yields to the event loop between each tile so the UI stays responsive.
     * Aborts immediately if onZChange() is called or if the viewport changes.
     */
    async function preDecodeAdjacent(centerZ) {
        if (!state.initialized || !state.loaderData) return;
        if (state.preDecoding) {
            // Abort the running loop first
            state.preDecodeAbort = true;
            // Wait one tick for it to exit
            await new Promise(function(r) { var ch = new MessageChannel(); ch.port1.onmessage = r; ch.port2.postMessage(0); });
        }

        state.preDecoding    = true;
        state.preDecodeAbort = false;

        var levelIdx   = chooseLevelIdx();
        var tileRange  = getViewportTileRange(levelIdx);
        var loader     = state.loaderData[levelIdx];

        if (!loader || !tileRange) {
            state.preDecoding = false;
            return;
        }

        var tilesWide = tileRange.maxTileX - tileRange.minTileX + 1;
        var tilesTall = tileRange.maxTileY - tileRange.minTileY + 1;
        if (tilesWide * tilesTall > TILES_PER_PLANE_CAP) {
            log('preDecodeAdjacent: ' + (tilesWide * tilesTall) + ' tiles/plane > cap, skipping');
            state.preDecoding = false;
            return;
        }

        // Build Z order: nearest planes first
        var zOrder = [];
        for (var r = 1; r <= PREFETCH_RADIUS; r++) {
            if (centerZ - r >= 0)               zOrder.push(centerZ - r);
            if (centerZ + r <= state.zCount - 1) zOrder.push(centerZ + r);
        }

        var decoded = 0;

        outer:
        for (var zi = 0; zi < zOrder.length; zi++) {
            var z = zOrder[zi];
            for (var c = 0; c < state.channelCount; c++) {
                var sel = buildSelection(c, z);
                for (var ty = tileRange.minTileY; ty <= tileRange.maxTileY; ty++) {
                    for (var tx = tileRange.minTileX; tx <= tileRange.maxTileX; tx++) {
                        if (state.preDecodeAbort) break outer;

                        // tx, ty are TILE INDICES — getTile uses them directly
                        // (_getSlices multiplies by tileSize internally)
                        var key = makeKey(levelIdx, sel, tx, ty);
                        if (!state.cache.has(key)) {
                            try {
                                // Call the WRAPPED getTile — cache miss → decode → stores result
                                await loader.getTile({
                                    x:         tx,
                                    y:         ty,
                                    selection: sel,
                                    signal:    undefined
                                });
                                decoded++;
                                state.stats.preDecoded++;
                            } catch (e) {
                                // Bounds-check errors for edge tiles are expected — ignore
                            }
                        }

                        // Yield to event loop: keeps the UI responsive during pre-decode
                        await new Promise(function(r) { var ch = new MessageChannel(); ch.port1.onmessage = r; ch.port2.postMessage(0); });
                    }
                }
            }
        }

        log('preDecodeAdjacent(Z=' + centerZ + '): decoded ' + decoded +
            ' tiles, cache ' + (state.cacheSizeBytes / 1048576).toFixed(1) + ' MB');
        state.preDecoding = false;
    }

    // ── Public API ─────────────────────────────────────────────────────────────

    /**
     * Initialize the tile cache.
     * Must be called after loadZarr() completes and loaderData is available.
     *
     * @param {Object} config
     * @param {Array}   config.loaderData    — ZarrPixelSource[] from state.loader.data
     * @param {Array}   config.axes          — axis name array, e.g. ['t','c','z','y','x']
     * @param {number}  config.channelCount
     * @param {number}  config.zCount
     * @param {number}  config.currentZ
     * @param {Function} config.getViewState — () => deck.gl viewState
     */
    function init(config) {
        state.loaderData    = config.loaderData    || null;
        state.axes          = config.axes          || null;
        state.channelCount  = config.channelCount  || 1;
        state.zCount        = config.zCount        || 1;
        state.currentZ      = config.currentZ      || 0;
        state.getViewState  = config.getViewState  || null;

        var wrapped = 0;
        if (state.loaderData && Array.isArray(state.loaderData)) {
            state.loaderData.forEach(function (loader, idx) {
                if (wrapLevel(loader, idx)) wrapped++;
            });
        }

        state.initialized = (wrapped > 0);
        log('init: ' + wrapped + '/' + (state.loaderData ? state.loaderData.length : 0) +
            ' levels wrapped, cache cap ' + CACHE_MAX_MB + ' MB');

        return state.initialized;
    }

    /**
     * Call after every Z-plane switch.
     * Aborts any running pre-decode and starts a new one centred on newZ.
     * Deferred 100 ms so the new Z's render can start first.
     */
    function onZChange(newZ) {
        if (!state.initialized) return;
        state.currentZ      = newZ;
        state.preDecodeAbort = true;   // abort any in-progress loop
        setTimeout(function () {
            preDecodeAdjacent(newZ);
        }, 100);
    }

    /**
     * Call when the Z slider becomes visible for the first time.
     * Triggers pre-decode for planes adjacent to the current Z.
     */
    function onSliderShow() {
        if (!state.initialized) return;
        setTimeout(function () {
            preDecodeAdjacent(state.currentZ);
        }, 200);
    }

    /**
     * Call after a viewport pan/zoom completes.
     * Clears cached tiles because the visible tile set may have changed.
     */
    function onViewportChange() {
        if (!state.initialized) return;
        state.preDecodeAbort = true;
        state.cache.clear();
        // (lruOrder removed — Map insertion order provides LRU tracking)
        state.cacheSizeBytes = 0;
        log('cache cleared after viewport change');
        // Re-warm after a short delay
        setTimeout(function () {
            preDecodeAdjacent(state.currentZ);
        }, 300);
    }

    /** Release all cached memory. */
    function clearCache() {
        state.preDecodeAbort = true;
        state.preDecoding    = false;
        state.cache.clear();
        // (lruOrder removed — Map insertion order provides LRU tracking)
        state.cacheSizeBytes = 0;

        // Flush the focus-mode miss throttle queue.
        // Waiting Promises resolve → the while-loop re-checks getMode(), which
        // is already 'inactive' at this point (zarr-roi-mode resets it before
        // calling clearCache), so all waiters exit the throttle zone cleanly.
        state.missInFlight = 0;
        var waiters = state.missWaiters;
        state.missWaiters = [];
        waiters.forEach(function(r) { r(); });

        log('cache cleared');
    }

    /**
     * Return the current cache cap in MB.
     * Used by zarr-roi-mode to snapshot the cap before expanding it for ROI preload.
     */
    function getCacheMaxMB() {
        return state.cacheMaxBytes / (1024 * 1024);
    }

    /**
     * Resize the cache cap on-the-fly.
     *
     * Call before preloadRoi to ensure the full tile set fits without LRU eviction.
     * Without this, the LRU evicts the nearest Z-plane tiles first (they are the
     * oldest Map entries), so the very tiles the user needs for Z navigation are
     * gone by the time the preload finishes — causing cache misses and a storm of
     * simultaneous HTTP fetches that triggers ERR_INSUFFICIENT_RESOURCES.
     *
     * Increasing the cap does not immediately allocate memory; allocations happen
     * lazily inside cacheSet().  Decreasing the cap does not immediately evict —
     * eviction resumes on the next cacheSet() call.
     *
     * @param {number} mb - New cap in megabytes (must be > 0).
     */
    function setCacheMaxMB(mb) {
        if (typeof mb !== 'number' || mb <= 0) return;
        state.cacheMaxBytes = Math.round(mb * 1024 * 1024);
        log('cache cap set to ' + mb.toFixed(0) + ' MB (' + state.cache.size + ' tiles resident)');
    }

    /** Debug statistics. */
    function getStats() {
        return {
            hits:        state.stats.hits,
            misses:      state.stats.misses,
            preDecoded:  state.stats.preDecoded,
            cachedTiles: state.cache.size,
            cacheSizeMB: (state.cacheSizeBytes / 1048576).toFixed(1),
            preDecoding: state.preDecoding,
            initialized: state.initialized,
            currentZ:    state.currentZ
        };
    }

    // ── preloadRoi ─────────────────────────────────────────────────────────────
    /**
     * Pre-decode every Z-plane tile for the ROI into the LRU cache.
     * Used by zarr-roi-mode: fills the cache before entering focus mode so
     * that Z navigation becomes instant (no WASM decode on getTile).
     *
     * Performance design:
     *   • Multiple levels — covers whichever pyramid level Viv selects internally.
     *   • Sorted Z order  — loads currentZ first, then outward so the user can
     *     start navigating nearby planes while the rest load in background.
     *   • ONE yield per Z-plane (not per tile) — 21 yields × 4 ms = 84 ms
     *     overhead vs. the old N_tiles × 4 ms approach (~1+ second).
     *
     * @param {Object}   config
     * @param {Array}    config.levels       — [{levelIdx, tileRange}, ...] from zarrRoiMode
     * @param {number}   config.zCount       — number of Z-planes
     * @param {number}   config.channelCount — number of channels
     * @param {number}  [config.currentZ=0]  — start loading from this Z outward
     * @param {Function} config.onProgress   — (loaded, total) → void
     * @param {Function} config.onComplete   — () → void
     * @returns {Function} abort — call to cancel mid-load
     */
    function preloadRoi(config) {
        if (!state.initialized) {
            if (config.onComplete) config.onComplete();
            return function () {};
        }

        var levels       = config.levels || [];
        var zCount       = config.zCount       || 1;
        var channelCount = config.channelCount || 1;
        var currentZ     = config.currentZ     || 0;

        // Validate all loaders
        var validLevels = levels.filter(function(spec) {
            return state.loaderData[spec.levelIdx] != null;
        });
        if (validLevels.length === 0) {
            log('preloadRoi: no valid loaders');
            if (config.onComplete) config.onComplete();
            return function () {};
        }

        // Total tiles across all levels × Z planes × channels
        var tilesPerZCh = validLevels.reduce(function(sum, spec) {
            return sum + (spec.tileRange.maxTileX - spec.tileRange.minTileX + 1) *
                         (spec.tileRange.maxTileY - spec.tileRange.minTileY + 1);
        }, 0);
        var total  = tilesPerZCh * zCount * channelCount;
        var loaded = 0;

        // Build Z visit order: currentZ first, then spiral outward ±1 ±2 …
        var zOrder = [Math.max(0, Math.min(zCount - 1, currentZ))];
        for (var r = 1; r < zCount; r++) {
            var zUp   = currentZ + r;
            var zDown = currentZ - r;
            if (zUp   < zCount)  zOrder.push(zUp);
            if (zDown >= 0)      zOrder.push(zDown);
        }

        log('preloadRoi: ' + validLevels.length + ' levels, ' + total + ' total tiles' +
            ', Z order starts at ' + currentZ);

        var aborted = false;

        async function run() {
            for (var zi = 0; zi < zOrder.length && !aborted; zi++) {
                var z = zOrder[zi];

                // Process all levels and channels for this Z-plane in one burst
                // (no yield inside — each tile decode is already async via Promises).
                for (var li = 0; li < validLevels.length && !aborted; li++) {
                    var spec   = validLevels[li];
                    var loader = state.loaderData[spec.levelIdx];
                    var tr     = spec.tileRange;

                    for (var c = 0; c < channelCount && !aborted; c++) {
                        var sel = buildSelection(c, z);
                        for (var ty = tr.minTileY; ty <= tr.maxTileY && !aborted; ty++) {
                            for (var tx = tr.minTileX; tx <= tr.maxTileX && !aborted; tx++) {
                                var key = makeKey(spec.levelIdx, sel, tx, ty);
                                if (!state.cache.has(key)) {
                                    try {
                                        // WRAPPED getTile: cache miss → HTTP + WASM decode → store
                                        await loader.getTile({
                                            x:         tx,
                                            y:         ty,
                                            selection: sel,
                                            signal:    undefined
                                        });
                                    } catch (e) {
                                        // Boundary tiles may throw — ignore
                                    }
                                }
                                loaded++;
                                if (config.onProgress) config.onProgress(loaded, total);
                            }
                        }
                    }
                }

                // ONE yield per Z-plane: lets the browser repaint the progress bar.
                // MessageChannel is used instead of setTimeout(0) because browsers
                // throttle setTimeout in background tabs to ≥1s, which would make
                // preloading take ~21s when the tab is not focused.
                await new Promise(function(r) {
                    var ch = new MessageChannel();
                    ch.port1.onmessage = r;
                    ch.port2.postMessage(0);
                });
            }

            if (!aborted) {
                log('preloadRoi complete: ' + loaded + '/' + total + ' tiles, cache ' +
                    (state.cacheSizeBytes / 1048576).toFixed(1) + ' MB');
                if (config.onComplete) config.onComplete();
            }
        }

        run();

        return function abort() {
            aborted = true;
            log('preloadRoi aborted at ' + loaded + '/' + total);
        };
    }

    // Expose on window.evostitch
    window.evostitch.zarrTileCache = {
        init:              init,
        onZChange:         onZChange,
        onSliderShow:      onSliderShow,
        onViewportChange:  onViewportChange,
        clearCache:        clearCache,
        getStats:          getStats,
        isInitialized:     function () { return state.initialized; },
        /** Stop any running preDecodeAdjacent background loop immediately. */
        abortPreDecode:    function () { state.preDecodeAbort = true; log('preDecodeAdjacent aborted'); },
        preloadRoi:        preloadRoi,
        getCacheMaxMB:     getCacheMaxMB,
        setCacheMaxMB:     setCacheMaxMB,
        /**
         * Read a decoded tile directly from the LRU cache without updating LRU
         * order.  Used by zarr-focus-renderer to composite tiles for canvas rendering.
         * Safe in focus mode because the cache is expanded to hold all pre-loaded
         * tiles without eviction, so LRU order is irrelevant.
         *
         * @returns {{data: Uint16Array, width: number, height: number}|null}
         */
        getTileForRenderer: function (levelIdx, c, z, tx, ty) {
            var sel = buildSelection(c, z);
            var key = makeKey(levelIdx, sel, tx, ty);
            return state.cache.get(key) || null;
        }
    };

    log('module loaded');

})();
