// evostitch Zarr Prefetch Engine - Intelligent Z-plane prefetching for OME-Zarr viewer
// Prefetches adjacent Z-plane chunks so the Service Worker caches them before
// the user navigates. Viv/deck.gl then gets cache hits via the SW.
//
// The SW handles all caching/eviction. This module only needs to issue fetch()
// requests for predicted Z-planes — the SW intercepts and caches automatically.

(function() {
    'use strict';

    // Configuration
    const CONFIG = {
        // Adjacent planes to prefetch when idle (both directions)
        adjacentRadius: 2,
        // Extra planes ahead when scrolling fast
        predictiveDepth: 4,
        // Velocity threshold (planes/sec) for predictive mode
        velocityThreshold: 1.5,
        // Velocity decay factor per measurement
        velocityDecay: 0.7,
        // Debounce delay before starting prefetch (ms)
        prefetchDelay: 100,
        // Max concurrent prefetch requests
        maxConcurrent: 4,
        // Enable debug logging
        debug: false
    };

    // State
    let state = {
        initialized: false,
        currentZ: 0,
        zCount: 1,
        zarrStoreUrl: '',   // Full zarr store URL (e.g., https://...r2.dev/dataset/0/)
        resolutionLevels: [],   // Array of { level, zChunkSize, yChunks, xChunks }
        axes: [],
        levelCount: 0,
        dimensionSeparator: '.',  // Zarr chunk separator ('.' = zarr v2 default; '/' if .zarray says so)
        levelPaths: [],   // Actual zarr path strings from .zattrs datasets (e.g. ["1","2","3","4"])

        // Velocity tracking
        lastZChangeTime: 0,
        lastZ: 0,
        velocity: 0,            // planes/sec, positive = forward

        // Viewport callbacks
        getViewState: null,         // Function returning current deck.gl viewState
        getContainerSize: null,     // Function returning { width, height }

        // Track which Z-planes have been prefetched this session
        prefetchedPlanes: new Set(),

        // In-flight tracking
        pendingFetches: new Map(),  // url -> AbortController
        prefetchTimeout: null,

        // Stats
        stats: {
            hits: 0,
            misses: 0,
            prefetched: 0,
            aborted: 0,
            errors: 0,
            lateFetchCount: 0,
            prefetchedBytes: 0,
            zSwitchCount: 0
        }
    };

    /**
     * Initialize the prefetch engine
     * @param {Object} config - Configuration
     * @param {string} config.zarrStoreUrl - Full zarr store URL (what was passed to loadOmeZarr)
     * @param {string} config.baseUrl - Base R2 URL (fallback)
     * @param {number} config.zCount - Total number of Z-planes
     * @param {Array} config.axes - Axes names (e.g., ['t', 'c', 'z', 'y', 'x'])
     * @param {number} [config.levelCount] - Number of resolution levels (from loader.data.length)
     * @param {number} [config.currentZ=0] - Starting Z-plane
     * @param {Object} [config.options] - Override default CONFIG values
     */
    function init(config) {
        if (!config || !config.zCount) {
            console.error('[evostitch] ZarrPrefetch: init requires zCount');
            return false;
        }

        // Use the full zarr store URL if available, fall back to baseUrl
        state.zarrStoreUrl = (config.zarrStoreUrl || config.baseUrl || '').replace(/\/$/, '');
        state.zCount = config.zCount;
        state.currentZ = config.currentZ || 0;
        state.axes = config.axes || ['t', 'c', 'z', 'y', 'x'];
        state.levelCount = config.levelCount || 0;
        state.levelPaths = config.levelPaths || [];
        state.getViewState = config.getViewState || null;
        state.getContainerSize = config.getContainerSize || null;
        state.lastZ = state.currentZ;
        state.lastZChangeTime = 0;
        state.velocity = 0;
        state.prefetchedPlanes.clear();

        // Apply config overrides
        if (config.options) {
            Object.keys(config.options).forEach(function(key) {
                if (key in CONFIG) {
                    CONFIG[key] = config.options[key];
                }
            });
        }

        // Fetch resolution level info from .zarray metadata (async)
        extractResolutionInfo(state.levelCount);

        state.initialized = true;
        log('Initialized: zarrStoreUrl=' + state.zarrStoreUrl + ', zCount=' + state.zCount +
            ', levels pending, sep=' + state.dimensionSeparator);

        // Prefetch adjacent planes for initial position (will re-run after .zarray loads)
        schedulePrefetch();

        return true;
    }

    /**
     * Extract resolution level metadata by fetching .zarray for each level.
     * Replaces the old approach of accessing Viv's private _data API.
     * Fetches {zarrStoreUrl}/{level}/.zarray and parses shape, chunks,
     * and dimension_separator from the JSON response.
     * @param {number} levelCount - Number of resolution levels to fetch
     */
    function extractResolutionInfo(levelCount) {
        state.resolutionLevels = [];

        if (levelCount === 0 || !state.zarrStoreUrl) {
            log('No level count or store URL, skipping .zarray fetch');
            return;
        }

        var zIdx = state.axes.indexOf('z');
        var yIdx = state.axes.indexOf('y');
        var xIdx = state.axes.indexOf('x');

        // Pre-allocate to maintain level ordering despite async fetches
        var levels = new Array(levelCount);
        var fetches = [];
        for (var i = 0; i < levelCount; i++) {
            // Use the actual zarr path from .zattrs when available (e.g. "1", "2", ...)
            // so that chunk URLs match exactly what Viv fetches.
            var levelPath = (state.levelPaths.length > i) ? String(state.levelPaths[i]) : String(i);
            fetches.push(fetchZarrayForLevel(i, levelPath, levels, zIdx, yIdx, xIdx));
        }

        Promise.all(fetches).then(function() {
            state.resolutionLevels = levels;  // preserve index→level mapping (nulls = failed fetches)
            var populated = levels.filter(function(l) { return l != null; }).length;
            log('Resolution levels extracted via .zarray: ' + populated + '/' + levelCount +
                ', sep=' + state.dimensionSeparator);
            // Re-schedule prefetch now that we have resolution data
            schedulePrefetch();
        }).catch(function(err) {
            log('Error fetching .zarray metadata: ' + err.message);
        });
    }

    /**
     * Fetch and parse .zarray metadata for a single resolution level.
     * @param {number} level - Resolution level index
     * @param {Array} levels - Pre-allocated array to store results by index
     * @param {number} zIdx - Index of z axis
     * @param {number} yIdx - Index of y axis
     * @param {number} xIdx - Index of x axis
     * @returns {Promise}
     */
    function fetchZarrayForLevel(level, levelPath, levels, zIdx, yIdx, xIdx) {
        var url = state.zarrStoreUrl + '/' + levelPath + '/.zarray';

        return fetch(url, { mode: 'cors', credentials: 'omit' })
            .then(function(response) {
                if (!response.ok) {
                    log('.zarray fetch failed for level ' + level + ': ' + response.status);
                    return null;
                }
                return response.json();
            })
            .then(function(zarray) {
                if (!zarray) return;

                var shape = zarray.shape;
                var chunks = zarray.chunks;

                // Extract dimension separator from the first level
                if (level === 0 && zarray.dimension_separator) {
                    state.dimensionSeparator = zarray.dimension_separator;
                }

                if (!shape || !chunks) return;

                var ySize = yIdx >= 0 ? shape[yIdx] : 0;
                var xSize = xIdx >= 0 ? shape[xIdx] : 0;
                var yChunkSize = yIdx >= 0 ? chunks[yIdx] : 256;
                var xChunkSize = xIdx >= 0 ? chunks[xIdx] : 256;
                var zChunkSize = zIdx >= 0 ? chunks[zIdx] : 1;

                levels[level] = {
                    level: level,
                    path: levelPath,   // Actual zarr path string (e.g. "1", "2", ...)
                    shape: shape,
                    chunks: chunks,
                    zChunkSize: zChunkSize,
                    yChunks: ySize > 0 ? Math.ceil(ySize / yChunkSize) : 0,
                    xChunks: xSize > 0 ? Math.ceil(xSize / xChunkSize) : 0,
                    yChunkSize: yChunkSize,
                    xChunkSize: xChunkSize
                };
            })
            .catch(function(err) {
                log('.zarray fetch error for level ' + level + ': ' + err.message);
            });
    }

    /**
     * Generate chunk URLs for a given Z-plane at a specific resolution level.
     * Must match Viv's URL construction exactly:
     *   HTTPStore.getItem(keyPrefix + chunkCoords.join(sep))
     *   resolveUrl(storeUrl, key)
     *
     * For OME-Zarr with '/' separator:
     *   {zarrStoreUrl}/{level}/{t}/{c}/{z}/{y}/{x}
     *
     * @param {number} z - Z-plane index
     * @param {number} levelIdx - Resolution level index
     * @param {Object} [tileRange] - Optional viewport tile range to constrain x/y loops
     * @param {number} tileRange.minTileX
     * @param {number} tileRange.maxTileX
     * @param {number} tileRange.minTileY
     * @param {number} tileRange.maxTileY
     * @returns {string[]} Array of chunk URLs
     */
    function getChunkUrlsForZ(z, levelIdx, tileRange) {
        var urls = [];
        var info = state.resolutionLevels[levelIdx];
        if (!info) return urls;

        var zIdx = state.axes.indexOf('z');
        if (zIdx < 0) return urls;

        var sep = state.dimensionSeparator;
        var zChunk = Math.floor(z / info.zChunkSize);

        var cIdx = state.axes.indexOf('c');
        var cCount = cIdx >= 0 && info.shape ? info.shape[cIdx] : 1;

        // Use viewport tile range if provided, otherwise fetch all chunks
        var yMin = tileRange ? tileRange.minTileY : 0;
        var yMax = tileRange ? tileRange.maxTileY : info.yChunks - 1;
        var xMin = tileRange ? tileRange.minTileX : 0;
        var xMax = tileRange ? tileRange.maxTileX : info.xChunks - 1;

        for (var c = 0; c < cCount; c++) {
            for (var y = yMin; y <= yMax; y++) {
                for (var x = xMin; x <= xMax; x++) {
                    // Build chunk coordinate array following axes order
                    var coords = [];
                    for (var a = 0; a < state.axes.length; a++) {
                        var axis = state.axes[a];
                        if (axis === 't') coords.push(0);
                        else if (axis === 'c') coords.push(c);
                        else if (axis === 'z') coords.push(zChunk);
                        else if (axis === 'y') coords.push(y);
                        else if (axis === 'x') coords.push(x);
                    }

                    // Viv builds: keyPrefix + coords.join(sep)
                    // keyPrefix = path + '/' (from pathToPrefix in .zattrs datasets)
                    // Then resolveUrl(storeUrl, key) makes the full URL.
                    // Use the stored zarr path (e.g. "1") not the array index (e.g. 0).
                    var levelPath = (info.path !== undefined) ? String(info.path) : String(levelIdx);
                    var chunkKey = levelPath + '/' + coords.join(sep);
                    var url = state.zarrStoreUrl + '/' + chunkKey;
                    urls.push(url);
                }
            }
        }

        return urls;
    }

    /**
     * Compute visible tile range for a resolution level using viewport math.
     * Returns null if viewport info is unavailable (graceful fallback to all chunks).
     * @param {number} levelIdx - Resolution level index
     * @returns {Object|null} { minTileX, maxTileX, minTileY, maxTileY } or null
     */
    function getViewportTileRange(levelIdx) {
        var vpm = window.evostitch && window.evostitch.viewportMath;
        if (!vpm || !state.getViewState || !state.getContainerSize) return null;

        var viewState = state.getViewState();
        var containerSize = state.getContainerSize();
        if (!viewState || !containerSize) return null;

        var info = state.resolutionLevels[levelIdx];
        if (!info) return null;

        var bounds = vpm.viewStateToBounds(viewState, containerSize);
        return vpm.boundsToTileRange(bounds, info, 2);  // 2-tile margin
    }

    /**
     * Called when Z-plane changes - triggers velocity tracking and prefetch
     * @param {number} newZ - New Z-plane index
     */
    function onZChange(newZ) {
        if (!state.initialized) return;
        if (newZ === state.currentZ) return;

        var now = performance.now();
        var dt = now - state.lastZChangeTime;

        // Update velocity with exponential smoothing
        if (dt < 1000 && state.lastZChangeTime > 0) {
            var instantVelocity = (newZ - state.lastZ) / dt * 1000;
            state.velocity = state.velocity * CONFIG.velocityDecay +
                instantVelocity * (1 - CONFIG.velocityDecay);
        } else {
            state.velocity = 0;
        }

        state.lastZChangeTime = now;
        state.lastZ = state.currentZ;
        state.currentZ = newZ;
        state.stats.zSwitchCount++;

        log('Z changed to ' + newZ + ', velocity=' + state.velocity.toFixed(1) + ' planes/sec');

        // Abort stale prefetches that are no longer relevant
        abortStalePrefetches();

        // Schedule new prefetch
        schedulePrefetch();
    }

    /**
     * Schedule prefetch with debounce
     */
    function schedulePrefetch() {
        if (state.prefetchTimeout) {
            clearTimeout(state.prefetchTimeout);
        }

        state.prefetchTimeout = setTimeout(function() {
            state.prefetchTimeout = null;
            executePrefetch();
        }, CONFIG.prefetchDelay);
    }

    /**
     * Determine which Z-planes to prefetch based on velocity and position
     * @returns {number[]} Ordered list of Z-planes to prefetch (highest priority first)
     */
    function predictPlanesToPrefetch() {
        var planes = [];
        var speed = Math.abs(state.velocity);
        var direction = Math.sign(state.velocity);

        if (speed >= CONFIG.velocityThreshold) {
            // Fast navigation: prefetch further ahead in direction of travel
            var depth = Math.min(CONFIG.predictiveDepth,
                Math.ceil(speed / CONFIG.velocityThreshold));

            // Ahead in direction of travel (highest priority)
            for (var i = 1; i <= depth; i++) {
                var ahead = state.currentZ + direction * i;
                if (ahead >= 0 && ahead < state.zCount) {
                    planes.push(ahead);
                }
            }

            // One plane behind (for direction reversal)
            var behind = state.currentZ - direction;
            if (behind >= 0 && behind < state.zCount) {
                planes.push(behind);
            }
        } else {
            // Idle or slow navigation: prefetch symmetrically
            for (var r = 1; r <= CONFIG.adjacentRadius; r++) {
                if (state.currentZ + r < state.zCount) {
                    planes.push(state.currentZ + r);
                }
                if (state.currentZ - r >= 0) {
                    planes.push(state.currentZ - r);
                }
            }
        }

        return planes;
    }

    /**
     * Execute prefetch for predicted Z-planes.
     * Filters to viewport-visible chunks + 2-tile margin when viewport info is available.
     * Just issues fetch() calls — the Service Worker intercepts and caches them.
     */
    function executePrefetch() {
        if (!state.initialized) return;

        var planes = predictPlanesToPrefetch();
        if (planes.length === 0) return;

        log('Prefetching planes: [' + planes.join(', ') + ']');

        // Determine which resolution level(s) to prefetch
        var levelsToFetch = choosePrefetchLevels();

        // Compute viewport tile ranges per level (null = no filtering, fetch all)
        var tileRanges = {};
        for (var l = 0; l < levelsToFetch.length; l++) {
            tileRanges[levelsToFetch[l]] = getViewportTileRange(levelsToFetch[l]);
        }

        for (var p = 0; p < planes.length; p++) {
            var z = planes[p];

            // Skip if already prefetched this session
            if (state.prefetchedPlanes.has(z)) {
                state.stats.hits++;
                continue;
            }
            state.stats.misses++;

            for (var l = 0; l < levelsToFetch.length; l++) {
                prefetchPlane(z, levelsToFetch[l], tileRanges[levelsToFetch[l]]);
            }
        }
    }

    /**
     * Choose which resolution levels to prefetch.
     * Prioritizes the level matching current zoom, plus coarser levels for fast placeholders.
     * @returns {number[]} Resolution level indices to prefetch
     */
    function choosePrefetchLevels() {
        if (state.resolutionLevels.length === 0) return [];

        var levels = [];
        var count = state.resolutionLevels.length;
        var added = {};

        // Prioritize level matching current zoom (what the user actually sees)
        var vpm = window.evostitch && window.evostitch.viewportMath;
        if (vpm && state.getViewState) {
            var viewState = state.getViewState();
            if (viewState) {
                var currentLevel = vpm.zoomToLevel(viewState.zoom, count);
                if (state.resolutionLevels[currentLevel]) {
                    levels.push(currentLevel);
                    added[currentLevel] = true;
                }
            }
        }

        // Coarsest level (smallest, fastest placeholder)
        if (!added[count - 1]) {
            levels.push(count - 1);
            added[count - 1] = true;
        }

        // Mid-level for progressive refinement
        if (count > 2) {
            var mid = Math.floor(count / 2);
            if (!added[mid]) {
                levels.push(mid);
            }
        }

        return levels;
    }

    /**
     * Prefetch chunks for a Z-plane at a given resolution level.
     * When tileRange is provided, only fetches viewport-visible chunks.
     * Just issues fetch() requests — the SW intercepts and caches them.
     * @param {number} z - Z-plane index
     * @param {number} levelIdx - Resolution level index
     * @param {Object} [tileRange] - Optional viewport tile range from getViewportTileRange
     */
    /**
     * Fire a single background fetch for a chunk URL, tracking it in pendingFetches.
     * Called by both prefetchPlane (rate-limited) and warmAllPlanes (unlimited).
     * @param {string} url - Chunk URL to fetch
     * @param {number} z   - Z-plane index this chunk belongs to
     */
    function fireBackgroundFetch(url, z) {
        var controller = new AbortController();
        state.pendingFetches.set(url, controller);

        fetch(url, {
            signal: controller.signal,
            mode: 'cors',
            credentials: 'omit'
        }).then(function(response) {
            state.pendingFetches.delete(url);
            if (!response.ok) {
                state.stats.errors++;
                return;
            }
            state.stats.prefetched++;
            state.prefetchedPlanes.add(z);
            var contentLength = response.headers.get('Content-Length');
            if (contentLength) {
                state.stats.prefetchedBytes += parseInt(contentLength, 10) || 0;
            }
        }).catch(function(err) {
            state.pendingFetches.delete(url);
            if (err.name === 'AbortError') {
                state.stats.aborted++;
            } else {
                state.stats.errors++;
                log('Fetch error: ' + err.message + ' (' + url + ')');
            }
        });
    }

    function prefetchPlane(z, levelIdx, tileRange) {
        var urls = getChunkUrlsForZ(z, levelIdx, tileRange);
        if (urls.length === 0) return;

        // Limit concurrent requests
        var activeFetches = state.pendingFetches.size;
        var slotsAvailable = CONFIG.maxConcurrent - activeFetches;
        if (slotsAvailable <= 0) return;

        var toFetch = urls.slice(0, slotsAvailable);

        log('Prefetching Z=' + z + ' level=' + levelIdx +
            ' (' + toFetch.length + '/' + urls.length + ' chunks)');

        toFetch.forEach(function(url) {
            if (!state.pendingFetches.has(url)) {
                fireBackgroundFetch(url, z);
            }
        });
    }

    /**
     * Fire a single fire-and-forget fetch for bulk warming.
     * NOT tracked in pendingFetches so abortStalePrefetches never touches these.
     * @param {string} url
     * @param {number} z - Z-plane index (captured as parameter, no closure issue)
     */
    function fireBulkFetch(url, z) {
        fetch(url, { mode: 'cors', credentials: 'omit' })
            .then(function(response) {
                if (response.ok) {
                    state.stats.prefetched++;
                    state.prefetchedPlanes.add(z);
                } else {
                    state.stats.errors++;
                }
            })
            .catch(function() {
                state.stats.errors++;
            });
    }

    /**
     * Warm all Z-planes for the current viewport level.
     * Called when the Z-slider becomes visible — fills the cache before the
     * user drags so every Z switch is a cache hit.
     *
     * Uses fire-and-forget fetches (not tracked in pendingFetches) so that
     * abortStalePrefetches() cannot accidentally abort them when the slider moves.
     * Uses only the level Viv is currently rendering (not coarser/finer levels)
     * and a tile-count cap to avoid flooding the browser at low zoom.
     */
    function warmAllPlanes() {
        if (!state.initialized || state.resolutionLevels.length === 0) return;

        var count = state.resolutionLevels.length;

        // Use the level Viv is currently rendering at the current zoom.
        var levelIdx = count - 1;
        var vpm = window.evostitch && window.evostitch.viewportMath;
        if (vpm && state.getViewState) {
            var vs = state.getViewState();
            if (vs) {
                levelIdx = vpm.zoomToLevel(vs.zoom, count);
            }
        }

        // Require viewport filtering — never fall back to full level (too many tiles).
        var tileRange = getViewportTileRange(levelIdx);
        if (!tileRange) {
            log('warmAllPlanes: no viewport range available, skipping');
            return;
        }

        // Safety cap: skip if viewport is too wide (user is at overview zoom).
        var tilesPerPlane = (tileRange.maxTileX - tileRange.minTileX + 1) *
                            (tileRange.maxTileY - tileRange.minTileY + 1);
        var MAX_TILES_PER_PLANE = 100;
        if (tilesPerPlane > MAX_TILES_PER_PLANE) {
            log('warmAllPlanes: ' + tilesPerPlane + ' tiles/plane > cap ' +
                MAX_TILES_PER_PLANE + ', skipping');
            return;
        }

        var fired = 0;
        for (var z = 0; z < state.zCount; z++) {
            if (state.prefetchedPlanes.has(z)) continue;
            var urls = getChunkUrlsForZ(z, levelIdx, tileRange);
            for (var ui = 0; ui < urls.length; ui++) {
                fireBulkFetch(urls[ui], z);
                fired++;
            }
        }

        log('warmAllPlanes: fired ' + fired + ' requests (level=' + levelIdx +
            ', ' + tilesPerPlane + ' tiles/plane, ' + state.zCount + ' planes)');
    }

    /**
     * Abort prefetch requests that are no longer relevant.
     *
     * pendingFetches only tracks regular prefetch requests (maxConcurrent=4 max).
     * warmAllPlanes uses fireBulkFetch which is fire-and-forget (not tracked here).
     * Since the count is trivially small, just abort all of them and let
     * schedulePrefetch re-issue fresh requests for the new Z neighbourhood.
     * O(pendingFetches.size) — at most maxConcurrent iterations.
     */
    function abortStalePrefetches() {
        if (state.pendingFetches.size === 0) return;
        state.pendingFetches.forEach(function(controller, url) {
            controller.abort();
            state.stats.aborted++;
            log('Aborted stale prefetch: ' + url);
        });
        state.pendingFetches.clear();
    }

    /**
     * Check if a Z-plane is prefetched, loading, or not started
     * @param {number} z - Z-plane index
     * @returns {string} 'cached' | 'loading' | 'none'
     */
    function getPrefetchState(z) {
        if (state.prefetchedPlanes.has(z)) return 'cached';

        for (var l = 0; l < state.resolutionLevels.length; l++) {
            var urls = getChunkUrlsForZ(z, l);
            for (var i = 0; i < urls.length; i++) {
                if (state.pendingFetches.has(urls[i])) return 'loading';
            }
        }

        return 'none';
    }

    /**
     * Explicitly request a plane be prefetched
     * @param {number} z - Z-plane index to warm
     */
    function warmPlane(z) {
        if (!state.initialized) return;
        if (z < 0 || z >= state.zCount) return;
        if (state.prefetchedPlanes.has(z)) return;

        var levels = choosePrefetchLevels();
        for (var l = 0; l < levels.length; l++) {
            prefetchPlane(z, levels[l]);
        }
        log('Warming plane Z=' + z);
    }

    /**
     * Called when viewport changes (pan/zoom) while Z-slider is visible.
     * Debounced — viewport changes are rapid during pan/zoom.
     * Clears prefetchedPlanes tracking since viewport tiles may differ,
     * then re-evaluates prefetch for new viewport.
     * @param {Object} viewState - deck.gl viewState
     */
    var viewportChangeTimer = null;
    function onViewportChange(viewState) {
        if (!state.initialized) return;

        if (viewportChangeTimer) {
            clearTimeout(viewportChangeTimer);
        }
        viewportChangeTimer = setTimeout(function() {
            viewportChangeTimer = null;
            // Clear tracking — old viewport tiles may not match new viewport
            state.prefetchedPlanes.clear();
            log('Viewport changed, re-evaluating prefetch');
            executePrefetch();
        }, 200);
    }

    /**
     * Called when onViewportLoad fires (tiles for current viewport finished loading).
     * Increments lateFetchCount if there are still pending prefetch requests,
     * meaning the viewer loaded tiles before prefetch completed.
     */
    function onViewportLoad() {
        if (!state.initialized) return;
        if (state.pendingFetches.size > 0) {
            state.stats.lateFetchCount++;
            log('Late fetch detected: ' + state.pendingFetches.size + ' prefetches still pending at viewport load');
        }
    }

    /**
     * Get prefetch statistics
     * @returns {Object} Stats including hits, misses, cache size, velocity
     */
    function getStats() {
        var zSwitches = state.stats.zSwitchCount;
        return {
            hits: state.stats.hits,
            misses: state.stats.misses,
            prefetched: state.stats.prefetched,
            aborted: state.stats.aborted,
            errors: state.stats.errors,
            lateFetchCount: state.stats.lateFetchCount,
            totalZSwitches: zSwitches,
            prefetchedBytes: state.stats.prefetchedBytes,
            prefetchedBytesPerZSwitch: zSwitches > 0 ? Math.round(state.stats.prefetchedBytes / zSwitches) : 0,
            prefetchedPlanes: Array.from(state.prefetchedPlanes),
            pendingFetches: state.pendingFetches.size,
            velocity: Math.round(state.velocity * 10) / 10,
            currentZ: state.currentZ,
            zCount: state.zCount,
            resolutionLevels: state.resolutionLevels.length,
            zarrStoreUrl: state.zarrStoreUrl,
            dimensionSeparator: state.dimensionSeparator
        };
    }

    /**
     * Toggle debug logging
     * @param {boolean} enabled - Whether to enable debug logging
     */
    function setDebug(enabled) {
        CONFIG.debug = !!enabled;
    }

    /**
     * Clean up all prefetch state and abort pending requests
     */
    function destroy() {
        if (!state.initialized) return;

        // Clear scheduled prefetch
        if (state.prefetchTimeout) {
            clearTimeout(state.prefetchTimeout);
            state.prefetchTimeout = null;
        }

        // Clear viewport change timer
        if (viewportChangeTimer) {
            clearTimeout(viewportChangeTimer);
            viewportChangeTimer = null;
        }

        // Abort all pending fetches
        state.pendingFetches.forEach(function(controller) {
            controller.abort();
        });
        state.pendingFetches.clear();

        // Reset state
        state.prefetchedPlanes.clear();
        state.initialized = false;
        state.velocity = 0;
        state.getViewState = null;
        state.getContainerSize = null;
        state.stats = { hits: 0, misses: 0, prefetched: 0, aborted: 0, errors: 0, lateFetchCount: 0, prefetchedBytes: 0, zSwitchCount: 0 };

        log('Destroyed');
    }

    /**
     * Debug logging
     * @param {string} message - Log message
     */
    function log(message) {
        if (CONFIG.debug) {
            console.log('[evostitch] ZarrPrefetch: ' + message);
        }
    }

    /**
     * Get resolution level metadata
     * @returns {Array} Array of { level, shape, chunks, zChunkSize, yChunks, xChunks, yChunkSize, xChunkSize }
     */
    function getResolutionLevels() {
        return state.resolutionLevels.slice();
    }

    /**
     * Get axes order
     * @returns {Array} e.g., ['t', 'c', 'z', 'y', 'x']
     */
    function getAxes() {
        return state.axes.slice();
    }

    /**
     * Get zarr store URL
     * @returns {string}
     */
    function getStoreUrl() {
        return state.zarrStoreUrl;
    }

    /**
     * Get dimension separator
     * @returns {string} '/' or '.'
     */
    function getDimensionSeparator() {
        return state.dimensionSeparator;
    }

    // Expose public API
    window.evostitch = window.evostitch || {};
    window.evostitch.zarrPrefetch = {
        init: init,
        onZChange: onZChange,
        onViewportChange: onViewportChange,
        onViewportLoad: onViewportLoad,
        getPrefetchState: getPrefetchState,
        warmPlane: warmPlane,
        warmAllPlanes: warmAllPlanes,
        getStats: getStats,
        setDebug: setDebug,
        destroy: destroy,
        getChunkUrlsForZ: getChunkUrlsForZ,
        getResolutionLevels: getResolutionLevels,
        getAxes: getAxes,
        getStoreUrl: getStoreUrl,
        getDimensionSeparator: getDimensionSeparator,
        // Used by zarr-tile-cache.js to determine which tiles to pre-decode
        getViewportTileRange: getViewportTileRange,
        // Expose for testing
        CONFIG: CONFIG
    };

})();
