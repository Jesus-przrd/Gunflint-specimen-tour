# Gunflint Specimen Tour

A standalone demo: the Gunflint Chert sample rendered live (OME-Zarr, pan/zoom),
with pulsing hotspots marking specific microfossil specimens. Clicking a hotspot
opens a rotatable 3D model of that specimen — living reconstruction, interior
cutaway, and fossil-as-preserved, where those models exist — alongside a
description sourced from the project's literature review.

Specimens currently covered: *Gunflintia minuta*, *Huroniospora* sp.,
*Eoastrion bifurcatum*.

## Running locally

Static site, no build step and no dependencies to install. Serve the directory
over HTTP (not `file://` — the service worker requires it) and open `index.html`:

```bash
python3 -m http.server 8080
# open http://localhost:8080
```

## Deploying

Point Netlify (or any static host) at this repo — no build command, publish
directory is `.`. Everything needed is already committed: the app code, the
3D models (`models/`), and a small pre-downsampled OME-Zarr sample of the
mosaic (`sample-data/mosaic_3d_sample/`, ~70MB) so the page works standalone
with no external tile hosting.

That sample is intentionally lower-resolution than the full mosaic (which is
~18GB and lives outside this repo). `index.html` defaults to it via a
`?zarr=sample-data/mosaic_3d_sample` URL param — see the inline script at the
top of `<head>`.

## Origin

Ported from the `evostitch-ysp` sandbox repo (`web/specimen-explorer.html` and
its dependencies) for standalone hosting.
