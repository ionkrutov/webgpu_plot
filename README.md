# webgpu-plot

WebGPU-accelerated 2D and 3D plotting for the browser with a MATLAB-like API.
Everything is computed and rendered on the user's GPU; there is no server component (only maps download tiles from a tile server).

- 2D: `plot`, `scatter`, `hold`, `subplot`, `legend`, `xlim`/`ylim`, linked axes, 200k+ points with NaN gaps
- 3D: `plot3`, `scatter3`, `surf`, `mesh`, `contour3`, `contour`, `hist`, `hist3`, `heatmap`, `addrect` / `parallelepiped` / `addwaveguide` / `addring` (FDTD-style structures), colormaps, `colorbar`, orbit camera
- Maps: `geoplot`, `geoscatter` on vector maps with configurable colours
- Interactive: pan, zoom, rectangle zoom, value inspector, PNG/JPEG/PDF export
- Anti-aliased vector text, no DOM or canvas 2D for drawing

> MATLAB is a registered trademark of The MathWorks, Inc. This project is not affiliated with or endorsed by MathWorks.

## Playground

Try the library in the browser, with no installation: **https://ionkrutov.github.io/webgpu_plot/**

The playground has a code editor with autocompletion, ready-made examples (2D basics, large data, surfaces, 3D curves, colormaps) and runs your code live. Each run executes in a sandboxed frame, and plots can be saved as PNG, JPEG or PDF.

## Examples

2D lines (`plot`, `hold`, `legend`):

![sin and cos](images/2D_sin_cos.png)

3D surface (`surf`, `colorbar`):

![surf](images/surf.png)

## Requirements

A browser with WebGPU (Chrome/Edge 113+, recent Safari and Firefox) on a secure origin (HTTPS or `localhost`).

## Install

```sh
npm install webgpu-plot
```

```ts
import { figure, subplot, plot, surf, peaks, title } from "webgpu-plot";

figure("#chart", { width: 900, height: 600 });

subplot(1, 2, 1);
const t = Array.from({ length: 200 }, (_, i) => i / 20);
plot(t, t.map(Math.sin), "r-", { LineWidth: 2 });
title("sin");

subplot(1, 2, 2);
const { X, Y, Z } = peaks(50);
surf(X, Y, Z, { EdgeColor: "none" });
title("peaks");
```

Without a bundler, load it from a CDN:

```html
<div id="chart"></div>
<script type="module">
  import { figure, plot } from "https://cdn.jsdelivr.net/npm/webgpu-plot";
  figure("#chart");
  plot([1, 4, 2, 5]);
</script>
```

or use the global build: `<script src=".../webgpu-plot/dist/webgpu-plot.iife.js">` exposes `WebGPUPlot`.

## Formulas

Titles, axis labels and legend entries are plain text by default. `interpreter: "tex"` reads a small subset of TeX (`\alpha`, `x^2`, `a_{ij}`); `"latex"` typesets formulas between `$…$` with MathJax, which is a separate module (about 1.8 MB minified) so that it costs nothing unless imported:

```ts
import { plot, title, xlabel, setLatexRenderer } from "webgpu-plot";
import { latexToSvg } from "webgpu-plot/latex";

setLatexRenderer(latexToSvg);

plot([1, 4, 9]);
title(String.raw`$\sum_{i=1}^{n} x_i^2$`, { interpreter: "latex" });
xlabel(String.raw`\omega_0, rad/s`, { interpreter: "tex" });
```

With the global builds, include `webgpu-plot-latex.iife.js` and call `WebGPUPlot.setLatexRenderer(WebGPUPlotLatex.latexToSvg)`. The `interpreter` option of `setup()` sets the default for all labels.

## Large and small numbers

As in MATLAB, when the axis limits reach 1e4 or stay below 1e-2, a common "×10ⁿ" is taken out of the tick labels. `gca().tickExponent("x", 0)` keeps full numbers, another integer fixes the exponent, `"auto"` restores the default.

## PDF export

`saveas("pdf")`, the toolbar button and `figure.toPdf()` write a one-page PDF of the figure's size. 2-D axes are vectors: lines are thinned to what is visible on paper (peaks and gaps are kept), and text is drawn as glyph outlines, so it cannot be selected or searched. 3-D axes and maps are embedded as lossless pictures.

### Own controls and choice of GPU

With `{ toolbar: false }` a figure is a bare canvas, and a page can add its own controls: `figure.targetAxes()` is the axes under the pointer (`zoomCentered`, `resetView`, `grid`, `legend`, `legendShown`, `title` …), `figure.setMode('pan' | 'zoomRegion' | 'inspect')` sets what dragging and hovering do, and `figure.download(format, filename)` saves it.

The `adapter` option of `Plotter` and `setup()` chooses the GPU of new figures, e.g. one of `enumerateAdapters()`. By default it is the first of that list, the low-power one.

## Maps

```ts
import { geoplot, geobasemap, geostyle, geolimits, title } from "webgpu-plot";

geoplot([47.0105, 47.0245], [28.8638, 28.8323], "r-o", { LineWidth: 3 });   // latitude first
geobasemap("streets-dark");                    // see the list of basemaps below
geostyle({ water: "#0b4f7a", roads: "#c9a227", buildings: "none" });
geolimits([47.00, 47.04], [28.81, 28.88]);     // [south, north], [west, east]
title("Route");
```

Functions: `geoaxes`, `geoplot`, `geoscatter`, `geobasemap`, `geostyle`, `geolimits`.

Basemaps: `streets` (default), `streets-light`, `streets-dark`, `roadmap`, `grayscale`, `toner` (black and white), `midnight`, `vintage`, `blueprint`, `shades-of-grey`, `interface`, `apple-esque`, `uber-2017`, and `none`. The last four named styles follow styles published on [Snazzy Maps](https://snazzymaps.com) under CC0.

Style keys: `land`, `residential`, `fields`, `grass`, `forest`, `park`, `water`, `buildings`, `motorway`, `majorRoad`, `minorRoad`, `path` (`roads` sets the three road classes), `casing`, `rail`, `boundary`, `text`, `textHalo`, `lineScale`, `labels`. A colour of `'none'` hides the layer.

The colour of a polygon or line layer can also depend on the zoom level (0 is the whole world, 14 shows single streets), with smooth transitions: `geostyle({ minorRoad: [[12, "#ffffff"], [14, "#9aa1a9"], [17, "#b9c9d8"]] })`.

Vector tiles are downloaded at run time from [OpenFreeMap](https://openfreemap.org) (no key, no service guarantee). The map data is © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, schema © [OpenMapTiles](https://openmaptiles.org); the attribution shown on the map must stay visible. Another server with the OpenMapTiles schema can be used with `geobasemap("https://host/{z}/{x}/{y}.pbf", { attribution: "..." })`.

The map is flat (Web Mercator); 3D maps are not implemented yet.

## 3D controls

Drag to rotate, Shift-drag or right-drag to pan, wheel to zoom the data range, double-click or the Home button to reset.

## Options

```ts
import { setup, matlabStyle } from "webgpu-plot";

setup({ fontSize: 14, style: matlabStyle(), fontUrl: "/fonts/MyFont.ttf" });
```

`fontUrl` / `font` replace the bundled Roboto Regular. Object-oriented use is available through `Plotter`, `Figure`, `Axes` and `Axes3D`.

## License

MIT. The bundle includes Roboto (Apache-2.0), opentype.js (MIT) and earcut (ISC), the LaTeX module MathJax and mhchemparser (Apache-2.0); see `THIRD_PARTY_NOTICES.md`.
