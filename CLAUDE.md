# webgpu-plot

WebGPU 2D/3D plotting and vector maps for the browser with a MATLAB-like API. TypeScript + WGSL, no server. Published to npm; the playground (`site/`, Monaco) deploys to GitHub Pages on push to `master`.

Use this map instead of exploring the whole tree; open only the files the task needs.

## Commands

- `npm run typecheck`
- `npm run build`: types and ESM + IIFE bundles into `dist/`
- `npm run watch`: rebuilds the demo only (`src/demo.ts`, `index.html`)
- `npm run serve`, `npm run serve:site`
- There are no tests (`npm test` fails on purpose). CI runs typecheck and `build:site`.

## Source map (`src/`)

- API: `index.ts` (exports), `matlab.ts` (current figure/axes functions), `plotter.ts`
- Figure: `figure.ts` (DOM, toolbar, mouse, export), `figure-core.ts` (axes tree, render passes, no DOM), `layout.ts`
- Axes: `axes.ts` (base), `axes2d.ts`, `axes3d.ts`, `geoaxes.ts` (maps, extends 2D)
- 2D: `line.ts`, `line-gpu.ts`, `contour2d.ts`, `marker.ts`, `marker-wgsl.ts` (marker shapes, 2-D and 3-D), `rects.ts`, `rects-gpu.ts` (histogram bars), `heatmap.ts`, `hist-args.ts`, `artist.ts`
- 3D: `artists3d.ts`, `box3d.ts` (boxes, waveguides, rings), `bars3d.ts` (hist3), `gpu-3d.ts`, `shaders3d.ts`
- Contours: `contour.ts` (CPU), `contour-gpu.ts` (compute)
- GPU: `gpu-context.ts` (shared device and pipelines), `gpu-utils.ts`, `shaders.ts` (large, search it rather than read it whole)
- Maps: `map-tiles.ts` (Mercator, MVT decoding, cache), `map-worker.ts`, `map-gpu.ts`, `map-labels.ts`, `map-style.ts`
- Labels and export: `labels.ts` (interpreters), `svg-outline.ts` (MathJax SVG), `latex.ts` (entry `webgpu-plot/latex`), `painter.ts` (axes decorations for GPU and PDF), `vector-export.ts`, `line-vector.ts`
- Input parsing: `plot-args.ts`, `args3d.ts`, `format.ts`
- Other: `ticks.ts`, `colormap.ts`, `grid-utils.ts`, `font.ts`, `font-utils.ts`, `styles.ts`, `dom-styles.ts`, `pdf.ts`

## Things to know

- Axes decorations go through `Painter` so that screen and PDF share them; the data has a second CPU path for PDF (`line-vector.ts`, `Contour2D.paintVector`), and marker shapes exist both in `marker-wgsl.ts` and `vector-export.ts`.
- `build.mjs` bundles `map-worker.ts` into the `virtual:map-worker` string.
- The only font the build uses is `fonts/helvetica/roboto-13281/RobotoRegular-3m4L.ttf`.
- Add fonts under `fonts/` only with a licence that allows redistribution (Apache, OFL, public domain).
- 2D data is uploaded to the GPU relative to an origin to keep float32 precision.
- The visible range and min/max decimation of solid lines are computed on the GPU.
- `site/build.mjs` needs the library built first.

## Known issues (found 2026-12-30; check before relying on them)

- `ticks.ts` `getDateTickStep` falls back to one day: no ticks for spans under 3 s, too many around 20.5 days. Month ticks do not fall on the 1st.
- Dashed lines with over 5000 visible points are stride-sampled, so peaks and NaN gaps can be lost (from reading the code, not run).
