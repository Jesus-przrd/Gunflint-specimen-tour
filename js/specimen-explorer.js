// Specimen Explorer overlay — layered on top of the unmodified zarr-viewer
// page (same HTML/scripts, copied into specimen-explorer.html). This module
// never touches zarr-viewer.js's internal state; it only reads the public
// window.evostitch.zarrViewer.projectMicronsToScreen() helper to keep a
// hotspot glued to a fixed µm-space sample location while the user pans and
// zooms the real mosaic.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// ── Evidence tiers ("show only observed") ───────────────────────────────
// data/evidence-tiers.json tags each named mesh node, across every model
// file, as observado/inferido/analogia/contexto — see that file's "note"
// for where each classification comes from. Fetched once; if it's missing
// or a model's nodes aren't in it, the toggle row just stays hidden rather
// than erroring.
let evidenceTiers = null;
let observedOnlyMode = false;
const evidenceTiersReady = fetch('data/evidence-tiers.json')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => { evidenceTiers = data; })
    .catch((err) => { console.warn('[specimen-explorer] evidence-tiers.json unavailable:', err); });

// ── Specimen data ────────────────────────────────────────────────────────
// To add a specimen: give its µm position in the sample (read off the
// viewer's coordinate readout) and fill in the three model slots. A model
// slot with file:null renders as a "not reconstructed yet" tab instead of a
// broken load.
const SPECIMENS = [
    {
        id: 'gunflintia',
        xUm: 7284.8,
        yUm: 1163.8,
        eyebrow: 'Specimen SCH-55-22B-004 · Schreiber, Ontario',
        name: 'Gunflintia minuta',
        nickname: '"The Multitude" — the most abundant fossil in the Gunflint',
        siteImage: 'img/specimens/gunflintia-site.jpg',
        meta: [
            { label: 'Length', value: '109.5 µm' },
            { label: 'Sheath Ø', value: '2.0 µm' },
            { label: 'Cells', value: '~30 · 3.5 µm each' },
            { label: 'Age', value: '~1.9 Ga' },
        ],
        models: {
            living: {
                label: 'Living',
                file: 'models/gunflintia_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag inferido">Inferred</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>Reconstructing the living organism</h3>
                    <p>Gunflintia is by far the most abundant fossil in the Gunflint: a simple tubular filament, sometimes divided into segments by cross-walls. It's a <strong>trichome</strong> — a row of individual cells — wrapped in an outer mucilage <strong>sheath</strong>, the same architecture as living cyanobacteria like <em>Oscillatoria</em> or <em>Lyngbya</em>.</p>
                    <p>This specimen measures <strong>109.5 µm</strong> long by <strong>2.0 µm</strong> wide — measured directly in the viewer — putting it in the range of <em>G. minuta</em> Type 2, the population that preserves actual cells rather than an empty sheath. With a cell length of 3.5 µm (Lepot et al. 2017), the reconstructed trichome has about 30 cells.</p>
                    <p>The blue-green color isn't arbitrary: cyanobacteria with chlorophyll <em>a</em> + phycocyanin look like this — never the emerald green of plants (chlorophyll <em>b</em>), which these organisms don't have.</p>
                    <p>Photosynthetic? That's not settled — Strother &amp; Tobin (1987) argue this species compares more favorably with iron bacteria than with cyanobacteria. But the intracellular iron granules Lepot found in this type of specimen — visible in the Interior tab — are the strongest single piece of evidence for an oxygenic photosynthesizer: mineralization after death coats cell walls, and these granules sit nowhere near the wall.</p>
                `,
            },
            cutaway: {
                label: 'Interior',
                file: 'models/gunflintia_cut_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag inferido">Inferred</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>Cross-section of a single cell</h3>
                    <p>The piece shows half a cell + one whole cell + half a cell, giving two readings at once: a cross-section at each end, and a longitudinal cut exposing the chain of cells through the sheath.</p>
                    <p>The nested layers run, outside to inside: sheath, cell wall, membrane, cytoplasm — and inside the cytoplasm, thylakoids, a nucleoid, and carboxysomes.</p>
                    <p><strong>Notice the contrast between two bodies:</strong> the nucleoid is a diffuse region with no defined edge — it's scattered DNA, not an organelle — while the carboxysomes are sharp-edged icosahedra. That's deliberate: a compact, well-bounded body at the center would read as a nucleus, and that's exactly the misreading that led to Gunflint microfossils being mistakenly declared eukaryotic decades ago.</p>
                    <p>The <strong>iron granules</strong> are the best-evidenced piece of the interior: Lepot et al. (2017) found them scattered toward the center of the cells, never against the wall — the opposite of what mineralization after the organism's death would produce.</p>
                `,
            },
            fossil: {
                label: 'Fossil',
                file: 'models/gunflintia_fossil_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span>
                    <h3>The fossil as preserved</h3>
                    <p>This is what's actually in the rock: a discontinuous tube of kerogen (carbonized organic matter), irregular in thickness with a sawtooth-textured edge, inside a slab of translucent silica — chert. It's the reason anyone can see these microfossils at all: they're cut into thin sections and viewed by transmitted light.</p>
                    <p>As a Type 2 specimen (&gt;1.4 µm wide), the model shows the transverse organic partitions — the septa — and the cylindrical quartz grains that filled each cell compartment as the organism mineralized. Both are observed evidence, not artistic filler: they're exactly what distinguishes a Type 2 from an empty Type 1 sheath.</p>
                    <p>What you <strong>won't</strong> find here are the iron granules from the Interior tab — that story is told once, in the didactic cutaway, so it isn't duplicated between the two pieces.</p>
                `,
            },
        },
    },
    {
        id: 'huroniospora',
        xUm: 7444.3,
        yUm: 1094.4,
        eyebrow: 'Specimen SCH-55-22B-002 · Schreiber, Ontario',
        name: 'Huroniospora sp.',
        nickname: '"The Carved Beads" — round-to-oval bodies with a delicate reticulate wall',
        siteImage: 'img/specimens/huroniospora-site.jpg',
        meta: [
            { label: 'Diameter', value: '11.0 µm' },
            { label: 'Axial ratio', value: '1.15' },
            { label: 'Wall', value: '~0.15 µm' },
            { label: 'Age', value: '~1.9 Ga' },
        ],
        models: {
            living: {
                label: 'Living',
                file: 'models/huroniospora_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag inferido">Inferred</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>Reconstructing the living organism</h3>
                    <p><em>Huroniospora</em> is the second most abundant fossil in the Gunflint: a round-to-oval, single-celled body with a wall of its own — <strong>not a sheathed filament</strong> like <em>Gunflintia</em>. An earlier build of this model gave it a sheath by analogy; that was a mistake, caught by Jesús and confirmed against the real material by Kenneth Williford. No source describes a sheath in this genus, so the model has just two parts: wall and cytoplasm.</p>
                    <p>This specimen measures <strong>11.0 µm</strong> across — measured directly in the viewer — with an axial ratio of 1.15, meaning it's subtly egg-shaped rather than a perfect sphere (Strother &amp; Tobin 1987, measured across 250 cells). A mathematically perfect sphere reads as a plastic ball; a little asymmetry reads as a cell.</p>
                    <p>The 0.15 µm wall thickness is a judgment call, not a direct measurement: Lepot et al. (2017) split <em>Huroniospora</em> into two non-overlapping wall-thickness populations — thin (40–60 nm) and thick (110–600 nm) — using electron microscopy, at a resolution no optical microscope can reach. At 11.0 µm across, this specimen falls above the thin-walled population's size range, so it's assigned to the thick-walled group, and 0.15 µm is that population's low end.</p>
                    <p>That assignment matters: Lepot found intracellular iron only in thick-walled specimens — see the Interior tab.</p>
                `,
            },
            cutaway: {
                label: 'Interior',
                file: 'models/huroniospora_cut_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag inferido">Inferred</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>What's inside: an open question, honestly modeled</h3>
                    <p>This is the model's most consequential judgment call, and the literature genuinely disagrees. <strong>Lepot et al. (2017)</strong> found iron minerals concentrated <em>inside</em> thick-walled <em>Huroniospora</em> cells — almost none in or near the walls, the reverse of what mineralization after death would produce — and reads this as evidence of an active, iron-tolerant oxygenic photosynthesizer. <strong>Strother &amp; Tobin (1987)</strong>, by contrast, found not one dividing cell pair in 626 specimens and argue from that absence that <em>Huroniospora</em> is a resting spore or cyst, not a vegetative cell.</p>
                    <p>This model adopts the <strong>vegetative-cell</strong> reading, because Lepot's evidence is direct geochemistry on the cell's actual contents, while the cyst argument rests on something never observed rather than something that was. But this is a decision, not a settled fact — a second cutaway built around the cyst hypothesis would be an equally legitimate piece.</p>
                    <p>The nested layers run, outside to inside: wall, membrane, cytoplasm — and inside the cytoplasm, thylakoids, a diffuse nucleoid, and carboxysomes. As with <em>Gunflintia</em>, the nucleoid is deliberately blurred and ill-defined rather than a compact, edge-traceable body: a sharp central sphere would misread as a cell nucleus, exactly the error that once led to Gunflint microfossils being wrongly called eukaryotic.</p>
                    <p>The <strong>iron granules</strong> are the best-evidenced piece of the interior — the strongest single reason this model leans vegetative at all.</p>
                `,
            },
            fossil: {
                label: 'Fossil',
                file: 'models/huroniospora_fossil_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag inferido">Inferred</span>
                    <h3>The fossil as preserved</h3>
                    <p>This fossil survived in noticeably better shape than <em>Gunflintia</em>'s, and that's itself a finding: Wacey et al. (2013) show that aerobic decomposers preferentially consumed the <em>Gunflintia</em> sheath while the <em>Huroniospora</em> cyst wall resisted. So unlike <em>Gunflintia</em>'s fossil, riddled with several gaps, this wall runs <strong>continuous</strong> apart from a single irregular break — modeled jagged rather than as a clean circular opening, so it reads as damage rather than as a claim that this particular cell excysted.</p>
                    <p>The wall's carved, net-like texture — the feature that gave this genus its "Carved Beads" nickname — only appears here, never in the living model. Lepot et al. (2017) showed the wall's relief tracks the shape of the surrounding quartz crystals: it's mineral overgrowth after death, not the living cell's original surface.</p>
                    <p>The body is also flattened along one axis — from round in life to noticeably compressed — consistent with post-mortem compaction Strother &amp; Tobin describe in organic-rich layers of the chert. As in the Interior tab, the iron granules aren't shown here either, so that story is told exactly once.</p>
                `,
            },
        },
    },
    {
        id: 'eoastrion',
        xUm: 786.0,
        yUm: 2349.1,
        eyebrow: 'Specimen SCH-55-22B-008 · Schreiber, Ontario',
        name: 'Eoastrion bifurcatum',
        nickname: '"The Dawn Star" — filaments radiating from a central body',
        siteImage: 'img/specimens/eoastrion-site.jpg',
        meta: [
            { label: 'Central body', value: '4.18 µm' },
            { label: 'Filaments', value: '6 · 2.58–6.93 µm' },
            { label: 'Age', value: '~1.9 Ga' },
            { label: 'Affinity', value: 'uncertain' },
        ],
        models: {
            living: {
                label: 'Living',
                file: 'models/eoastrion_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>Reconstructing the living organism</h3>
                    <p><em>Eoastrion</em> is one of the most enigmatic fossils in the Gunflint: septate filaments radiating from an irregular central body — like a small firework caught in the mud 1.9 billion years ago. This specimen has a central body of <strong>4.18 µm</strong> and six filaments — 6.93, 4.35, and four at 2.58 µm — all measured directly on the z-stack.</p>
                    <p>Every filament here is short relative to the body: the type species <em>E. simplex</em> requires filaments 3–5&times; the body's size, and the longest one here reaches barely 1.7&times;. That places this specimen in <em>E. bifurcatum</em> instead, whose diagnosis doesn't constrain that ratio. Some recent work treats the two names as synonyms, in which case the more honest label may end up being simply <em>Eoastrion</em> sp. — an open question, not a settled one.</p>
                    <p>Whether this was even a living organism gets asked at three nested levels. Most researchers treat it as biological — a likely microcolony of manganese- and iron-oxidizing microbes, comparable to the living genus <em>Metallogenium</em> — but a minority view questions biogenicity altogether. And <em>Metallogenium</em> itself is disputed even today: whether it's truly a microbe or an inorganic mineral precipitate that just resembles one is still unresolved.</p>
                    <p>The ochre color follows from the <em>Metallogenium</em> comparison, not from anything preserved in the fossil, and is deliberately a different hue from <em>Gunflintia</em> and <em>Huroniospora</em>'s blue-green — this isn't part of their photosynthesis story. This organism likely didn't even share their neighborhood: it belongs to a different, probably planktonic environment, not the stromatolite mats the other two called home.</p>
                `,
            },
            cutaway: {
                label: 'Interior',
                file: null,
                html: `
                    <h3>Interior — not yet reconstructed</h3>
                    <div class="pending-note">
                        <p><em>Eoastrion</em> remains the least evidenced taxon in the project: only the original 1965 description and a handful of later mentions exist, with no nanoscale study of what its filaments or central body actually contained.</p>
                        <p>Modeling an interior needs real evidence to stand on — presenting a hypothesis as an observation would be the easy way out, not the right one.</p>
                    </div>
                `,
            },
            fossil: {
                label: 'Fossil',
                file: 'models/eoastrion_fossil_001.glb',
                html: `
                    <span class="evidence-tag observado">Observed</span><span class="evidence-tag analogia">Analogy</span>
                    <h3>The fossil as preserved</h3>
                    <p>This fossil tells a different kind of story than <em>Gunflintia</em>'s or <em>Huroniospora</em>'s. Both of those are stories of loss — organic matter that decayed away, leaving a diminished trace behind. <em>Eoastrion</em> has no sheath to be eaten and no cyst wall to resist decay, so that story doesn't apply here at all.</p>
                    <p>If the <em>Metallogenium</em> comparison on the Living tab is right, this organism deposited iron and manganese oxides <strong>while it was alive</strong> — meaning it may have started turning into a fossil well before it died, rather than in spite of its own chemistry. That leads to a real, testable prediction: if there's a genuine oxide crust, the fossil's filaments should read <em>thicker</em> than the living reconstruction — the opposite of what happens to <em>Gunflintia</em>'s sheath as it's consumed. That's still an open question; the granular surface on this model represents a hypothesis about mineral crust, not a confirmed observation.</p>
                    <p>What's directly observed here: the central body's opacity — Barghoorn &amp; Tyler describe it as "usually opaque" — its flattening, and the shape and count of all six filaments, each measured on the real z-stack. There's also a useful asymmetry worth knowing about these two models: unlike the Living tab, this one doesn't take a position on whether <em>Eoastrion</em> was a living organism at all — it's simply what's preserved in the rock, whichever way that debate eventually resolves.</p>
                `,
            },
        },
    },
];

const MODEL_ORDER = ['living', 'cutaway', 'fossil'];

// ── DOM refs ─────────────────────────────────────────────────────────────
const el = {
    hotspotLayer: document.getElementById('specimen-hotspot-layer'),
    detail: document.getElementById('specimen-detail'),
    backBtn: document.getElementById('specimen-back-btn'),
    detailBg: document.getElementById('detail-bg'),
    detailStage: document.getElementById('detail-stage'),
    canvas: document.getElementById('detail-canvas'),
    loading: document.getElementById('model-loading'),
    loadingFill: document.getElementById('model-loading-fill'),
    loadingLabel: document.getElementById('model-loading-label'),
    eyebrow: document.getElementById('specimen-eyebrow'),
    name: document.getElementById('specimen-name'),
    nickname: document.getElementById('specimen-nickname'),
    meta: document.getElementById('specimen-meta'),
    tabs: document.getElementById('model-tabs'),
    description: document.getElementById('model-description'),
    evidenceRow: document.getElementById('evidence-toggle-row'),
    evidenceToggle: document.getElementById('observed-only-toggle'),
    evidenceSummary: document.getElementById('evidence-summary'),
};

// ── Hotspots, repositioned every frame against the live viewer ─────────────
const hotspotEls = new Map();
let detailOpen = false;

function buildHotspots() {
    for (const specimen of SPECIMENS) {
        const btn = document.createElement('div');
        btn.className = 'hotspot';
        btn.dataset.visible = 'false';
        btn.innerHTML = `
            <div class="hotspot-pulse"></div>
            <div class="hotspot-core"></div>
            <div class="hotspot-label">${specimen.name}</div>
        `;
        btn.addEventListener('click', () => openSpecimen(specimen));
        el.hotspotLayer.appendChild(btn);
        hotspotEls.set(specimen.id, btn);
    }
}

function trackHotspots() {
    if (detailOpen) return;
    try {
        const api = window.evostitch && window.evostitch.zarrViewer;
        const project = api && api.projectMicronsToScreen;
        for (const specimen of SPECIMENS) {
            const btn = hotspotEls.get(specimen.id);
            const pos = project ? project(specimen.xUm, specimen.yUm) : null;
            if (pos) {
                btn.style.left = pos.x + 'px';
                btn.style.top = pos.y + 'px';
                btn.dataset.visible = pos.visible ? 'true' : 'false';
            } else {
                btn.dataset.visible = 'false';
            }
        }
    } catch (err) {
        console.error('[specimen-explorer] hotspot tracking error:', err);
    }
}

// ── Three.js viewer (detail takeover) ────────────────────────────────────
const viewer = {
    renderer: null,
    scene: null,
    camera: null,
    modelInner: null,   // rotates + scales under user input
    currentObject: null, // loaded gltf.scene, swapped on tab change
    currentTierNodes: [], // [{mesh, tier, baseOpacity?, baseTransparent?}] for the loaded model
    loader: null,
    userScale: 1,
    dragging: false,
    lastX: 0,
    lastY: 0,
    rafHandle: null,
    resizeObserver: null,
};

const MIN_SCALE = 0.6;
const MAX_SCALE = 3.5;
const CAMERA_DISTANCE = 4.6;

function initViewer() {
    if (viewer.renderer) return;

    viewer.renderer = new THREE.WebGLRenderer({ canvas: el.canvas, antialias: true, alpha: true });
    viewer.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    viewer.renderer.setClearColor(0x000000, 0);
    viewer.renderer.outputColorSpace = THREE.SRGBColorSpace;
    viewer.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    viewer.renderer.toneMappingExposure = 1.1;

    viewer.scene = new THREE.Scene();

    viewer.camera = new THREE.PerspectiveCamera(35, 1, 0.1, 100);
    viewer.camera.position.set(0, 0.15, CAMERA_DISTANCE);
    viewer.camera.lookAt(0, 0, 0);

    // Fixed camera — the model rotates/scales inside this group, the
    // camera itself never moves once the scene is framed.
    viewer.modelInner = new THREE.Group();
    viewer.scene.add(viewer.modelInner);

    const hemi = new THREE.HemisphereLight(0xd8e4ff, 0x14141f, 1.0);
    viewer.scene.add(hemi);

    const key = new THREE.DirectionalLight(0xfff2df, 2.0);
    key.position.set(3, 4, 5);
    viewer.scene.add(key);

    const fill = new THREE.DirectionalLight(0xbfd4ff, 0.8);
    fill.position.set(-4, 1, -3);
    viewer.scene.add(fill);

    viewer.loader = new GLTFLoader();

    setupInteraction();

    viewer.resizeObserver = new ResizeObserver(() => resizeViewer());
    viewer.resizeObserver.observe(el.detailStage);
    resizeViewer();
}

function resizeViewer() {
    if (!viewer.renderer) return;
    const w = el.detailStage.clientWidth || 1;
    const h = el.detailStage.clientHeight || 1;
    viewer.renderer.setSize(w, h, false);
    viewer.camera.aspect = w / h;
    viewer.camera.updateProjectionMatrix();
}

function setupInteraction() {
    const canvas = el.canvas;

    canvas.addEventListener('pointerdown', (e) => {
        viewer.dragging = true;
        viewer.lastX = e.clientX;
        viewer.lastY = e.clientY;
        canvas.setPointerCapture(e.pointerId);
        canvas.classList.add('dragging');
    });

    canvas.addEventListener('pointermove', (e) => {
        if (!viewer.dragging || !viewer.modelInner) return;
        const dx = e.clientX - viewer.lastX;
        const dy = e.clientY - viewer.lastY;
        viewer.lastX = e.clientX;
        viewer.lastY = e.clientY;
        viewer.modelInner.rotation.y += dx * 0.006;
        viewer.modelInner.rotation.x = clamp(viewer.modelInner.rotation.x + dy * 0.006, -1.2, 1.2);
    });

    function endDrag(e) {
        viewer.dragging = false;
        canvas.classList.remove('dragging');
        if (e && canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) {
            canvas.releasePointerCapture(e.pointerId);
        }
    }
    canvas.addEventListener('pointerup', endDrag);
    canvas.addEventListener('pointercancel', endDrag);

    canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const factor = Math.exp(-e.deltaY * 0.0015);
        viewer.userScale = clamp(viewer.userScale * factor, MIN_SCALE, MAX_SCALE);
        applyUserScale();
    }, { passive: false });
}

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function applyUserScale() {
    if (!viewer.currentObject) return;
    const base = viewer.currentObject.userData.baseScale || 1;
    viewer.currentObject.scale.setScalar(base * viewer.userScale);
}

function clearCurrentObject() {
    if (viewer.currentObject) {
        viewer.modelInner.remove(viewer.currentObject);
        viewer.currentObject.traverse((obj) => {
            if (obj.geometry) obj.geometry.dispose();
            if (obj.material) {
                const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
                for (const m of mats) {
                    for (const key of Object.keys(m)) {
                        if (m[key] && m[key].isTexture) m[key].dispose();
                    }
                    m.dispose();
                }
            }
        });
        viewer.currentObject = null;
    }
    viewer.currentTierNodes = [];
}

// Tags each mesh node in `object` with its evidence tier (by name, against
// data/evidence-tiers.json) and shows/hides the "show only observed" row
// accordingly. Nodes with no tier entry (e.g. a stray Blender helper empty)
// are left completely alone — always visible, never toggled.
function applyEvidenceTiers(object, fileName) {
    viewer.currentTierNodes = [];
    const modelData = evidenceTiers?.models?.find((m) => m.file === fileName);

    if (!modelData) {
        el.evidenceRow.hidden = true;
        return;
    }

    const nodeMap = new Map(modelData.nodes.map((n) => [n.node, n]));
    object.traverse((child) => {
        const info = nodeMap.get(child.name);
        if (!info) return;
        const tierMeta = evidenceTiers.tiers[info.tier];
        const entry = { mesh: child, tier: info.tier, visibility: tierMeta.visibleInObservedOnly };
        if (entry.visibility === 'ghost' && child.material) {
            // Clone so opacity changes can't bleed into a material shared
            // with another (non-ghosted) node.
            child.material = child.material.clone();
            entry.baseOpacity = child.material.opacity;
            entry.baseTransparent = child.material.transparent;
        }
        viewer.currentTierNodes.push(entry);
    });

    if (viewer.currentTierNodes.length === 0) {
        el.evidenceRow.hidden = true;
        return;
    }

    el.evidenceRow.hidden = false;
    const observedCount = viewer.currentTierNodes.filter((e) => e.tier === 'observado').length;
    el.evidenceSummary.textContent = `${observedCount} of ${viewer.currentTierNodes.length} pieces observed`;
    applyObservedOnlyVisibility();
}

// Applies the current observedOnlyMode to whatever's in viewer.currentTierNodes.
// Called both when a model finishes loading and when the toggle changes.
function applyObservedOnlyVisibility() {
    for (const entry of viewer.currentTierNodes) {
        if (!observedOnlyMode) {
            entry.mesh.visible = true;
            if (entry.baseOpacity !== undefined) {
                entry.mesh.material.opacity = entry.baseOpacity;
                entry.mesh.material.transparent = entry.baseTransparent;
            }
            continue;
        }
        if (entry.visibility === true) {
            entry.mesh.visible = true;
        } else if (entry.visibility === false) {
            entry.mesh.visible = false;
        } else if (entry.visibility === 'ghost') {
            entry.mesh.visible = true;
            entry.mesh.material.transparent = true;
            entry.mesh.material.opacity = 0.15;
        }
    }
}

function applyLoadedGltf(gltf, fileName) {
    clearCurrentObject();

    const object = gltf.scene;

    // Normalize: center the model and scale its bounding sphere to a fixed
    // radius so every specimen frames consistently regardless of its
    // native µm scale.
    const box = new THREE.Box3().setFromObject(object);
    const center = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = sphere.radius || 1;
    const targetRadius = 1.25;
    const baseScale = targetRadius / radius;

    // Position is applied in the parent's (unscaled) space while scale acts
    // on local vertex coordinates first, so the centering translation must
    // itself be scaled by baseScale — a plain position.sub(center) only
    // centers correctly when baseScale is 1.
    object.scale.setScalar(baseScale);
    object.position.copy(center).multiplyScalar(-baseScale);
    object.userData.baseScale = baseScale;

    viewer.modelInner.rotation.set(0, 0, 0);
    viewer.userScale = 1;

    viewer.modelInner.add(object);
    viewer.currentObject = object;
    applyUserScale();
    applyEvidenceTiers(object, fileName);
}

// Fetches the .glb as a plain ArrayBuffer and hands it to GLTFLoader.parse()
// instead of using loader.load(). loader.load()'s internal streaming fetch
// (used to report byte-level progress) proved unreliable for large files —
// a plain fetch().arrayBuffer() call is the more robust path and is retried
// on failure since this often runs over a local dev server.
//
// Buffers are cached by URL so flipping between model tabs (living/cutaway/
// fossil) and back never re-downloads a multi-MB file over the network.
const bufferCache = new Map();

function fetchArrayBuffer(url, attempt = 1) {
    if (bufferCache.has(url)) return Promise.resolve(bufferCache.get(url));
    return fetch(url)
        .then((resp) => {
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            return resp.arrayBuffer();
        })
        .then((buf) => {
            bufferCache.set(url, buf);
            return buf;
        })
        .catch((err) => {
            if (attempt >= 3) throw err;
            return new Promise((r) => setTimeout(r, 400)).then(() => fetchArrayBuffer(url, attempt + 1));
        });
}

function loadModel(url) {
    return new Promise((resolve, reject) => {
        el.loading.hidden = false;
        el.loadingFill.style.width = '20%';
        el.loadingLabel.textContent = 'Downloading model…';

        fetchArrayBuffer(url)
            .then((buffer) => {
                el.loadingFill.style.width = '70%';
                el.loadingLabel.textContent = 'Processing geometry…';
                return new Promise((res, rej) => {
                    viewer.loader.parse(buffer, url, res, rej);
                });
            })
            .then((gltf) => evidenceTiersReady.then(() => gltf))
            .then((gltf) => {
                el.loadingFill.style.width = '100%';
                applyLoadedGltf(gltf, url.split('/').pop());
                el.loading.hidden = true;
                resolve();
            })
            .catch((err) => {
                el.loading.hidden = true;
                console.error('[specimen-explorer] model load failed:', err);
                reject(err);
            });
    });
}

function startRenderLoop() {
    if (viewer.rafHandle) return;
    const tick = () => {
        viewer.rafHandle = requestAnimationFrame(tick);
        if (viewer.renderer && viewer.scene && viewer.camera) {
            viewer.renderer.render(viewer.scene, viewer.camera);
        }
    };
    tick();
}

function stopRenderLoop() {
    if (viewer.rafHandle) {
        cancelAnimationFrame(viewer.rafHandle);
        viewer.rafHandle = null;
    }
}

// ── Panel + tabs ─────────────────────────────────────────────────────────
function populatePanel(specimen) {
    el.eyebrow.textContent = specimen.eyebrow;
    el.name.textContent = specimen.name;
    el.nickname.textContent = specimen.nickname;

    el.meta.innerHTML = specimen.meta
        .map((m) => `<span><strong>${m.value}</strong> ${m.label}</span>`)
        .join('');

    el.tabs.innerHTML = '';
    for (const key of MODEL_ORDER) {
        const model = specimen.models[key];
        if (!model) continue;
        const tab = document.createElement('button');
        tab.className = 'model-tab' + (model.file ? '' : ' pending');
        tab.textContent = model.label;
        tab.dataset.key = key;
        tab.addEventListener('click', () => selectModel(specimen, key));
        el.tabs.appendChild(tab);
    }
}

function setActiveTab(key) {
    for (const tab of el.tabs.children) {
        tab.classList.toggle('active', tab.dataset.key === key);
    }
}

async function selectModel(specimen, key) {
    setActiveTab(key);
    const model = specimen.models[key];
    el.description.innerHTML = model.html;

    if (model.file) {
        el.canvas.style.visibility = 'visible';
        try {
            await loadModel(model.file);
        } catch (e) {
            el.description.insertAdjacentHTML(
                'beforeend',
                '<div class="pending-note"><p>Could not load the 3D model. Check the console.</p></div>'
            );
        }
    } else {
        clearCurrentObject();
        el.canvas.style.visibility = 'hidden';
        el.loading.hidden = true;
        el.evidenceRow.hidden = true;
    }
}

// ── View transitions ─────────────────────────────────────────────────────
function openSpecimen(specimen) {
    detailOpen = true;
    el.detailBg.src = specimen.siteImage;
    el.detailBg.alt = `Extraction site of ${specimen.name} in the sample`;
    populatePanel(specimen);

    el.detail.hidden = false;
    void el.detail.offsetWidth; // force reflow so the opacity transition animates
    el.detail.classList.add('entering');

    initViewer();
    resizeViewer();
    startRenderLoop();

    const firstKey = MODEL_ORDER.find((k) => specimen.models[k]);
    selectModel(specimen, firstKey);
}

function closeSpecimen() {
    detailOpen = false;
    el.detail.classList.remove('entering');
    stopRenderLoop();
    setTimeout(() => { el.detail.hidden = true; }, 350);
}

el.backBtn.addEventListener('click', closeSpecimen);
window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el.detail.hidden) closeSpecimen();
});
el.evidenceToggle.addEventListener('change', (e) => {
    observedOnlyMode = e.target.checked;
    applyObservedOnlyVisibility();
});

// ── Init ─────────────────────────────────────────────────────────────────
// setInterval rather than requestAnimationFrame: this is a cheap DOM
// position update, not a paint-synced render, and browsers can throttle rAF
// for a hidden/occluded document — setInterval keeps the hotspot tracking
// the live camera regardless.
buildHotspots();
trackHotspots();
setInterval(trackHotspots, 40);

// ── Temporary on-screen diagnostics (?debug=1) ──────────────────────────
// Mobile browsers don't give easy console access. This surfaces the state
// that matters for tracking down why the mosaic canvas renders blank on
// some devices, as plain text you can screenshot. Remove once diagnosed.
if (new URLSearchParams(location.search).has('debug')) {
    const jsErrors = [];
    window.addEventListener('error', (e) => {
        jsErrors.push(`${e.message} @ ${e.filename}:${e.lineno}`);
    });
    window.addEventListener('unhandledrejection', (e) => {
        jsErrors.push('unhandled promise rejection: ' + (e.reason?.message || e.reason));
    });

    const panel = document.createElement('pre');
    panel.style.cssText = `
        position: fixed; inset: auto 0 0 0; z-index: 99999;
        max-height: 60vh; overflow: auto; margin: 0;
        background: rgba(0,0,0,0.92); color: #7fd97f;
        font: 10px/1.4 monospace; padding: 8px;
        white-space: pre-wrap; word-break: break-all;
    `;
    document.body.appendChild(panel);

    function renderDebug() {
        const canvas = document.querySelector('#viewer canvas');
        let glInfo = 'no canvas';
        if (canvas) {
            const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
            if (gl) {
                const dbg = gl.getExtension('WEBGL_debug_renderer_info');
                glInfo = JSON.stringify({
                    version: gl.getParameter(gl.VERSION),
                    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
                    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
                    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
                    isContextLost: gl.isContextLost(),
                });
            } else {
                glInfo = 'canvas has no webgl/webgl2 context';
            }
        }

        const zarrState = window.evostitch?.zarrViewer?.getState?.() || null;
        const jpeg = window.evostitch?.jpegCodec?.getState?.() || null;

        panel.textContent = [
            'UA: ' + navigator.userAgent,
            'canvas: ' + (canvas ? `${canvas.width}x${canvas.height} (css ${canvas.clientWidth}x${canvas.clientHeight})` : 'MISSING'),
            'webgl: ' + glInfo,
            'zarrViewer.getState: ' + JSON.stringify(zarrState),
            'jpegCodec.getState: ' + JSON.stringify(jpeg),
            'js errors (' + jsErrors.length + '): ' + JSON.stringify(jsErrors, null, 1),
        ].join('\n\n');
    }

    renderDebug();
    setInterval(renderDebug, 1000);
}
