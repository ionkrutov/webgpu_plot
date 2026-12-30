/// <reference types="@webgpu/types" />
import type { Font } from "opentype.js";
import { Axes2D } from "./axes2d.js";
import type { Contour2D } from "./contour2d.js";
import { parseColor, parseFormat } from "./format.js";
import { textMesh } from "./font-utils.js";
import type { Painter, VectorPainter } from "./painter.js";
import type { GpuContext } from "./gpu-context.js";
import type { Insets, Rect } from "./layout.js";
import type { Line } from "./line.js";
import type { MapPipelines } from "./map-gpu.js";
import { layoutLabels } from "./map-labels.js";
import type { PlacedTile } from "./map-labels.js";
import { BASEMAPS } from "./map-style.js";
import type { BasemapName, ColorStops, LayerColor, MapStyle, MapStyleOverrides } from "./map-style.js";
import {
    DEFAULT_ATTRIBUTION, DEFAULT_TILES, FILL_LAYERS, LINE_LAYERS, MERC_HALF, TILE_EXTENT, TileSource,
    latOf, lonOf, mercX, mercY,
} from "./map-tiles.js";
import type { FillLayer, LineLayer, TileData } from "./map-tiles.js";
import { parsePlotArgs } from "./plot-args.js";
import type { AxisData, RGB, RGBA } from "./styles.js";

export type GeoLimits = [latlim: [number, number], lonlim: [number, number]];

/** Smallest ground distance of one CSS pixel (m), reached at the deepest zoom. */
const MIN_MPP = 0.05;
/** Smallest view (m) chosen automatically, e.g. around a single point. */
const MIN_AUTO_SPAN = 1500;
const UNIFORM_STRIDE = 256;
const GPU_CACHE_LIMIT = 160;
/** Levels below and above the wanted one whose tiles stand in while it loads. */
const FINER_LEVELS = 2;
const OVERVIEW_LEVELS = 4;
/** Labels cover this share of the plot size beyond each edge, so panning can just shift them. */
const LABEL_MARGIN = 0.25;
/** Minimum time between label layouts that are only due to newly shown tiles. */
const LABEL_INTERVAL_MS = 300;
/** Cross-fade from the tiles shown before to those of a new zoom level. */
const FADE_MS = 250;
/** Time constant of the glide following a step of the mouse wheel. */
const GLIDE_MS = 60;

/** Line widths in px at zoom 14. */
const WIDTHS: Record<LineLayer, number> = {
    water: 1.5, boundary: 1, rail: 1, path: 1, minorRoad: 3, majorRoad: 5, motorway: 6,
};
const CASED: readonly LineLayer[] = ['minorRoad', 'majorRoad', 'motorway'];

type Layer = { buffer: GPUBuffer; count: number };
interface TileBuffers { fills: Map<FillLayer, Layer>; lines: Map<LineLayer, Layer> }
interface DrawItem { buffers: TileBuffers; scissor: [number, number, number, number] }
/** What a tile area showed before its own tile: nothing, a coarser tile or finer ones. */
type Before = 'none' | 'coarser' | 'finer';
interface Paints { land: number; fills: [FillLayer, number][]; casing: [LineLayer, number][]; lines: [LineLayer, number][] }

const rgbOf = (color: string): RGB => parseColor(color).slice(0, 3) as RGB;

/** The colour of a layer at a zoom level. */
function colorAt(color: LayerColor, zoom: number): RGBA {
    if (typeof color === 'string') return parseColor(color);
    const next = color.findIndex(([z]) => z > zoom);
    if (next <= 0) return parseColor(color[next === 0 ? 0 : color.length - 1]![1]);
    const [z0, c0] = color[next - 1]!, [z1, c1] = color[next]!;
    const t = (zoom - z0) / (z1 - z0), a = parseColor(c0), b = parseColor(c1);
    return [0, 1, 2].map(i => a[i]! + (b[i]! - a[i]!) * t) as unknown as RGBA;
}

function project(v: AxisData, f: (deg: number) => number): Float64Array {
    return Float64Array.from(v as ArrayLike<unknown>, e => e === null || e === undefined ? NaN : f(+(e as number)));
}

/**
 * A map in Web Mercator projection with vector tiles as background; data units are projected metres.
 * geoplot(lat, lon) and geoscatter(lat, lon) draw on it.
 */
export class GeoAxes extends Axes2D {
    private basemap: keyof typeof BASEMAPS | null = 'streets';
    private theme: keyof typeof BASEMAPS = 'streets';
    private overrides: Partial<MapStyle> = {};
    private tiles = DEFAULT_TILES;
    private attribution = DEFAULT_ATTRIBUTION;
    private geoLim: GeoLimits | null = null;
    /** View and resolution after the last aspect correction. */
    private fitted: { x0: number; x1: number; y0: number; y1: number; mpp: number } | null = null;
    private readonly onTiles = () => this.fig.requestRender();

    // ---- GPU ----
    private mapGpu: GpuContext | null = null;
    private readonly uploaded = new Map<TileData, TileBuffers>();
    private labelBuf: GPUBuffer | null = null;
    private labelUniforms: GPUBuffer | null = null;
    private labelBind: GPUBindGroup | null = null;
    private labelCount = 0;
    /** View and tiles the labels were laid out for. */
    private labelled: { key: string; x0: number; y1: number; tiles: Set<TileData>; time: number } | null = null;
    private labelTimer: ReturnType<typeof setTimeout> | undefined;
    private tileUniforms: GPUBuffer | null = null;
    private tileBind: GPUBindGroup | null = null;
    private paintUniforms: GPUBuffer | null = null;
    private paintBind: GPUBindGroup | null = null;
    private draws: DrawItem[] = [];
    private paints: Paints | null = null;

    // ---- transitions ----
    private lastLevel: number | null = null;
    /** Tile areas of the last frame: showing their own tile, or what stood in for it. */
    private shown = new Set<string>();
    private standing = new Map<string, Before>();
    private readonly fades = new Map<string, { start: number; before: Before }>();
    /** Zoom still to be applied, as a logarithm of the factor. */
    private glide: { x: number; y: number; left: number; time: number } | null = null;

    // =====================================================================
    // Public API
    // =====================================================================

    /** geoplot(lat, lon [, 'r--o'] [, lat2, lon2, ...] [, props]): lines in geographic coordinates. */
    geoplot(...args: unknown[]): Line[] {
        const specs = parsePlotArgs(args).map(s => {
            if (s.x === null) throw new Error('geoplot: latitude and longitude are both required');
            return { x: project(s.y, mercX), y: project(s.x, mercY), props: s.props };
        });
        return this.plotSeries(specs);
    }

    /** Markers at geographic positions: geoscatter(lat, lon [, 'r'] [, { MarkerSize: 8 }]). */
    geoscatter(lat: AxisData, lon: AxisData, ...rest: unknown[]): Line[] {
        const [spec, ...more] = rest;
        const fmt = typeof spec !== 'string' ? 'o' : parseFormat(spec).marker ? spec : spec + 'o';
        return this.geoplot(lat, lon, fmt, ...(typeof spec === 'string' ? more : rest));
    }

    override plot(..._args: unknown[]): Line[] { throw new Error('plot: these are map axes; use geoplot(lat, lon)'); }
    override contour(..._args: unknown[]): Contour2D { throw new Error('contour: not supported on map axes'); }

    /**
     * geobasemap(name) with a name of BASEMAPS or 'none', or a vector tile server:
     * a URL template with {z}/{x}/{y} (OpenMapTiles schema), optionally with { attribution }.
     */
    geobasemap(name: BasemapName | (string & {}), options: { attribution?: string } = {}): this {
        if (name === 'none') {
            this.basemap = null;
        } else if (Object.hasOwn(BASEMAPS, name)) {
            this.theme = this.basemap = name as keyof typeof BASEMAPS;
        } else if (name.includes('{z}')) {
            this.tiles = name;
            this.attribution = options.attribution ?? '';
            this.basemap = this.theme;
        } else {
            throw new Error(`geobasemap: unknown basemap "${name}"`);
        }
        this.fig.requestRender();
        return this;
    }

    /** Changes colours of single layers on top of the basemap, e.g. { water: '#036', roads: 'white', buildings: 'none' }. */
    geostyle(style: MapStyleOverrides): this {
        const { roads, ...rest } = style;
        const next: Partial<MapStyle> = {
            ...(roads !== undefined && { motorway: roads, majorRoad: roads, minorRoad: roads }),
            ...rest,
        };
        for (const [key, value] of Object.entries(next)) {
            if (!Object.hasOwn(BASEMAPS.streets, key)) throw new Error(`geostyle: unknown layer "${key}"`);
            if (typeof value === 'string' && value !== 'none') parseColor(value);
            if (Array.isArray(value)) {
                if (key === 'land' || key === 'casing' || key === 'text' || key === 'textHalo') {
                    throw new Error(`geostyle: "${key}" takes a single colour`);
                }
                const stops = value as ColorStops;
                if (!stops.length || stops.some(([z], i) => i > 0 && !(z > stops[i - 1]![0]))) {
                    throw new Error(`geostyle: "${key}" expects [zoom, colour] pairs in increasing zoom`);
                }
                for (const [, color] of stops) parseColor(color);
            }
        }
        Object.assign(this.overrides, next);
        this.fig.requestRender();
        return this;
    }

    /** geolimits(latlim, lonlim) sets the visible area, geolimits('auto') follows the data, geolimits() returns it. */
    geolimits(): GeoLimits;
    geolimits(latlim: readonly [number, number] | 'auto', lonlim?: readonly [number, number]): this;
    geolimits(latlim?: readonly [number, number] | 'auto', lonlim?: readonly [number, number]): GeoLimits | this {
        if (latlim === undefined) {
            this.ensureLimits();
            return [[latOf(this.vy0), latOf(this.vy1)], [lonOf(this.vx0), lonOf(this.vx1)]];
        }
        if (latlim === 'auto') {
            this.geoLim = null;
        } else {
            if (!lonlim || !(latlim[0] < latlim[1]) || !(lonlim[0] < lonlim[1])) {
                throw new Error('geolimits: expected geolimits([south, north], [west, east])');
            }
            this.geoLim = [[latlim[0], latlim[1]], [lonlim[0], lonlim[1]]];
        }
        this.glide = null;
        this.limitsDirty = true;
        this.fig.requestRender();
        return this;
    }

    override cla(): this {
        this.glide = null;
        this.geoLim = null;
        return super.cla();
    }

    // =====================================================================
    // Data, view and ticks
    // =====================================================================

    /** @internal Line.setData takes (lat, lon), like geoplot. */
    override _replaceData(line: Line, lat: AxisData | null, lon: AxisData): void {
        if (lat === null) throw new Error('setData: latitude and longitude are both required');
        super._replaceData(line, project(lon, mercX), project(lat, mercY));
    }

    protected override defaultView(hasData: boolean, xMin: number, xMax: number, yMin: number, yMax: number): [number, number, number, number] {
        if (this.geoLim) {
            const [[s, n], [w, e]] = this.geoLim;
            return [mercX(w), mercX(e), mercY(s), mercY(n)];
        }
        if (!hasData) return [-MERC_HALF, MERC_HALF, -MERC_HALF, MERC_HALF];
        const around = (lo: number, hi: number): [number, number] => {
            const half = Math.max((hi - lo) * 1.15, MIN_AUTO_SPAN) / 2, c = (lo + hi) / 2;
            return [c - half, c + half];
        };
        return [...around(xMin, xMax), ...around(yMin, yMax)];
    }

    override updateTicks(): void { this.ensureLimits(); }

    override insets(): Insets {
        const o = this.fig.opts, capH = o.fontSize * 0.75;
        const title = this.overhang('title'), x = this.overhang('xlabel'), y = this.overhang('ylabel');
        return {
            l: o.paddingLeft + (this._ylabel ? capH + o.paddingYLabelToYTicks + 4 : 0) + y.above + y.below,
            r: o.paddingRight,
            t: o.paddingTop + (this._title ? o.titleFontSize * 0.75 + o.paddingTitleToPlot : 0) + title.above + title.below,
            b: o.paddingBottom + (this._xlabel ? capH + o.paddingXLabelToPlot + 4 : 0) + x.above + x.below,
        };
    }

    override applyLayout(cell: Rect, ins: Insets): void {
        this.cell = cell;
        this.plotL = ins.l; this.plotT = ins.t;
        this.plotR = Math.max(cell.w - ins.r, ins.l); this.plotB = Math.max(cell.h - ins.b, ins.t);
        this.keepProportions();
    }

    /** A metre must be as long horizontally as vertically: widens the view, or keeps the scale on resize. */
    private keepProportions(): void {
        const w = this.plotR - this.plotL, h = this.plotB - this.plotT;
        if (w <= 0 || h <= 0) return;
        const f = this.fitted;
        const sameView = f && f.x0 === this.vx0 && f.x1 === this.vx1 && f.y0 === this.vy0 && f.y1 === this.vy1;
        let mpp = sameView ? f.mpp : Math.max((this.vx1 - this.vx0) / w, (this.vy1 - this.vy0) / h);
        mpp = Math.min(mpp, 2 * MERC_HALF / Math.min(w, h));
        const centre = (c: number, span: number) => {
            const room = Math.max(MERC_HALF - span / 2, 0);
            return Math.max(-room, Math.min(room, c));
        };
        const cx = centre((this.vx0 + this.vx1) / 2, mpp * w), cy = centre((this.vy0 + this.vy1) / 2, mpp * h);
        this.vx0 = cx - mpp * w / 2; this.vx1 = cx + mpp * w / 2;
        this.vy0 = cy - mpp * h / 2; this.vy1 = cy + mpp * h / 2;
        this.fitted = { x0: this.vx0, x1: this.vx1, y0: this.vy0, y1: this.vy1, mpp };
    }

    override zoomAround(dataX: number, dataY: number, factor: number): void {
        this.ensureLimits();
        const w = Math.max(this.plotR - this.plotL, 1), h = Math.max(this.plotB - this.plotT, 1);
        const mpp = (this.vx1 - this.vx0) / w, maxMpp = 2 * MERC_HALF / Math.min(w, h);
        const next = Math.max(Math.min(mpp, MIN_MPP), Math.min(Math.max(mpp, maxMpp), mpp * factor));
        const k = next / mpp;
        this.setView(
            dataX + (this.vx0 - dataX) * k, dataX + (this.vx1 - dataX) * k,
            dataY + (this.vy0 - dataY) * k, dataY + (this.vy1 - dataY) * k,
        );
    }

    /** @internal The wheel zooms gradually instead of jumping. */
    override wheelZoom(dataX: number, dataY: number, factor: number): void {
        if (this.glide) {
            Object.assign(this.glide, { x: dataX, y: dataY, left: this.glide.left + Math.log(factor) });
            return;
        }
        const glide = this.glide = { x: dataX, y: dataY, left: Math.log(factor), time: performance.now() };
        const step = (now: number) => {
            // Any other change of the view ends the glide.
            if (this.glide !== glide) return;
            const share = 1 - Math.exp(-Math.max(now - glide.time, 0) / GLIDE_MS);
            const part = Math.abs(glide.left) < 0.005 ? glide.left : glide.left * share;
            glide.left -= part;
            glide.time = now;
            this.zoomAround(glide.x, glide.y, Math.exp(part));
            this.glide = glide.left === 0 ? null : glide;
            if (this.glide) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }

    override setView(x0: number, x1: number, y0: number, y1: number): void {
        this.glide = null;
        super.setView(x0, x1, y0, y1);
    }

    protected override inspectText(x: number, y: number): string {
        return `lat: ${latOf(y).toFixed(5)}\nlon: ${lonOf(x).toFixed(5)}`;
    }

    // =====================================================================
    // Rendering
    // =====================================================================

    private get mapStyle(): MapStyle { return { ...BASEMAPS[this.basemap ?? this.theme], ...this.overrides }; }

    protected override panelFill(): RGB | null { return this.basemap ? null : super.panelFill(); }

    override get hasMapPass(): boolean { return this.basemap !== null; }

    protected override decorate(font: Font, p: Painter): void {
        if (!this.basemap || !this.attribution) return;
        const style = this.mapStyle, size = Math.max(9, Math.round(this.fig.opts.fontSize * 0.7));
        const mesh = textMesh(this.attribution, font, size);
        const x = this.plotR - mesh.width - 8, y = this.plotB - size - 6;
        p.rect(x, y, this.plotR - 1, this.plotB - 1, rgbOf(style.textHalo));
        p.text({ text: this.attribution, size }, x + 4, this.plotB - 5, rgbOf(style.text));
    }

    /** Maps are exported as a picture. */
    override paintVector(_out: VectorPainter): boolean { return false; }

    override prepare(): void {
        super.prepare();
        this.draws = [];
        this.paints = null;
        const gpu = this.fig.gpu, font = this.fig.font;
        const w = this.plotR - this.plotL, h = this.plotB - this.plotT;
        if (!gpu || !font || !this.basemap || w <= 0 || h <= 0 || this.cell.w <= 0) return;
        if (this.mapGpu !== gpu) this.releaseMap();
        this.mapGpu = gpu;

        const style = this.mapStyle;
        const mpp = (this.vx1 - this.vx0) / w;
        const zoom = Math.log2(2 * MERC_HALF / (mpp * 512));
        const source = TileSource.of(this.tiles);
        const z = Math.max(0, Math.min(source.maxZoom, Math.round(zoom)));
        const n = 2 ** z, size = 2 * MERC_HALF / n;
        const index = (m: number) => Math.max(0, Math.min(n - 1, Math.floor(m / size)));

        const wanted: [number, number][] = [];
        for (let y = index(MERC_HALF - this.vy1); y <= index(MERC_HALF - this.vy0); y++) {
            for (let x = index(this.vx0 + MERC_HALF); x <= index(this.vx1 + MERC_HALF); x++) wanted.push([x, y]);
        }
        // Tiles in the middle are requested first.
        const mx = ((this.vx0 + this.vx1) / 2 + MERC_HALF) / size - 0.5, my = (MERC_HALF - (this.vy0 + this.vy1) / 2) / size - 0.5;
        wanted.sort((a, b) => Math.hypot(a[0] - mx, a[1] - my) - Math.hypot(b[0] - mx, b[1] - my));

        const s = this.fig.texScale;
        // Positions in cell px; neighbouring tiles share the rounded device-px edge.
        const pxX = (tx: number, level: number) => this.plotL + (-MERC_HALF + tx * 2 * MERC_HALF / 2 ** level - this.vx0) / mpp;
        const pxY = (ty: number, level: number) => this.plotT + (this.vy1 - (MERC_HALF - ty * 2 * MERC_HALF / 2 ** level)) / mpp;
        const devX = (px: number) => Math.round((this.cell.x + px) * s), devY = (px: number) => Math.round((this.cell.y + px) * s);
        const clip = {
            x0: Math.ceil((this.cell.x + this.plotL) * s), x1: Math.floor((this.cell.x + this.plotR) * s),
            y0: Math.ceil((this.cell.y + this.plotT) * s), y1: Math.floor((this.cell.y + this.plotB) * s),
        };

        const uniforms: number[] = [];
        const labelTiles = new Map<TileData, PlacedTile>();
        /** Draws a tile of `level` within the screen area of the tile (areaX, areaY) of `areaLevel`. */
        const draw = (data: TileData, level: number, areaX: number, areaY: number, areaLevel: number, labels: boolean, alpha = 1) => {
            const x0 = Math.max(clip.x0, devX(pxX(areaX, areaLevel))), x1 = Math.min(clip.x1, devX(pxX(areaX + 1, areaLevel)));
            const y0 = Math.max(clip.y0, devY(pxY(areaY, areaLevel))), y1 = Math.min(clip.y1, devY(pxY(areaY + 1, areaLevel)));
            if (x1 <= x0 || y1 <= y0) return;

            const shift = areaLevel - level;
            const originX = pxX(shift > 0 ? areaX >> shift : areaX, level), originY = pxY(shift > 0 ? areaY >> shift : areaY, level);
            const scale = 2 * MERC_HALF / 2 ** level / TILE_EXTENT / mpp;
            const slot = new Array<number>(UNIFORM_STRIDE / 4).fill(0);
            slot.splice(0, 6, originX, originY, scale, alpha, this.cell.w, this.cell.h);
            uniforms.push(...slot);
            this.draws.push({ buffers: this.upload(gpu.device, data), scissor: [x0, y0, x1 - x0, y1 - y0] });
            if (labels) labelTiles.set(data, { data, x: originX, y: originY, scale });
        };
        /** Loaded finer tiles covering a missing one, as left over after zooming out. */
        const finer = (level: number, x: number, y: number, depth: number, out: [TileData, number, number, number][]): boolean => {
            let complete = true;
            for (let i = 0; i < 4; i++) {
                const cx = 2 * x + (i & 1), cy = 2 * y + (i >> 1), data = source.peek(level + 1, cx, cy);
                if (data) out.push([data, level + 1, cx, cy]);
                else complete = depth > 1 && finer(level + 1, cx, cy, depth - 1, out) && complete;
            }
            return complete;
        };

        /** A loaded tile of `level` or coarser covering the tile (x, y) of level z. */
        const coarser = (level: number, x: number, y: number): [TileData, number] | null => {
            for (; level >= 0; level--) {
                const data = source.peek(level, x >> (z - level), y >> (z - level));
                if (data) return [data, level];
            }
            return null;
        };

        const now = performance.now();
        const shown = new Set<string>(), standing = new Map<string, Before>(), fading = new Set<string>();
        /** Draws a wanted tile, blending from what its area showed before. */
        const drawWanted = (data: TileData, x: number, y: number, key: string) => {
            shown.add(key);
            let fade = this.fades.get(key);
            if (!this.shown.has(key)) {
                // Panning at an unchanged level brings in cached tiles without a transition.
                const changed = this.lastLevel !== null && this.lastLevel !== z;
                const before = this.standing.get(key) ?? (changed ? (this.lastLevel! < z ? 'coarser' : 'finer') : null);
                fade = before ? { start: now, before } : undefined;
                if (fade) this.fades.set(key, fade);
            }
            const t = fade ? (now - fade.start) / FADE_MS : 1;
            if (!fade || t >= 1) {
                this.fades.delete(key);
                draw(data, z, x, y, z, true);
                return;
            }
            fading.add(key);
            // Added details fade in over the coarser tile; surplus ones fade out over the new one.
            if (fade.before === 'finer') {
                const children: [TileData, number, number, number][] = [];
                finer(z, x, y, FINER_LEVELS, children);
                draw(data, z, x, y, z, true);
                for (const [child, l, cx, cy] of children) draw(child, l, cx, cy, l, false, 1 - t);
            } else {
                const under = fade.before === 'coarser' ? coarser(z - 1, x, y) : null;
                if (under) draw(under[0], under[1], x, y, z, false);
                draw(data, z, x, y, z, true, t);
            }
        };

        for (const [x, y] of wanted) {
            const key = `${this.tiles} ${z}/${x}/${y}`;
            let data = source.peek(z, x, y);
            if (data) { drawWanted(data, x, y, key); continue; }
            // A much coarser tile is loaded as well: it covers the view while zooming out.
            const overview = Math.max(0, z - OVERVIEW_LEVELS);
            source.request(overview, x >> (z - overview), y >> (z - overview), this.onTiles);
            source.request(z, x, y, this.onTiles);

            const children: [TileData, number, number, number][] = [];
            const complete = finer(z, x, y, FINER_LEVELS, children);
            let level = z;
            // Otherwise the matching part of a coarser tile stands in.
            while (!complete && !data && level > 0) { level--; data = source.peek(level, x >> (z - level), y >> (z - level)); }
            if (data) draw(data, level, x, y, z, true);
            else for (const [child, l, cx, cy] of children) draw(child, l, cx, cy, l, false);
            standing.set(key, data ? 'coarser' : children.length ? 'finer' : 'none');
        }
        this.lastLevel = z;
        this.shown = shown;
        this.standing = standing;
        for (const key of this.fades.keys()) if (!fading.has(key)) this.fades.delete(key);
        if (fading.size) this.fig.requestRender();

        this.writeUniforms(gpu, uniforms, this.paintSlots(style, zoom));
        this.evict();

        this.prepareLabels(gpu, font, style, zoom, mpp, labelTiles);
    }

    /** Lays labels out only when needed; otherwise the existing ones are shifted with the map. */
    private prepareLabels(gpu: GpuContext, font: Font, style: MapStyle, zoom: number, mpp: number, tiles: Map<TileData, PlacedTile>): void {
        clearTimeout(this.labelTimer);
        if (!style.labels) { this.labelCount = 0; this.labelled = null; return; }

        const w = this.plotR - this.plotL, h = this.plotB - this.plotT;
        const fontSize = this.fig.opts.fontSize;
        const key = [mpp.toPrecision(9), this.cell.w, this.cell.h, this.plotL, this.plotT, w, h, fontSize].join();
        const old = this.labelled;
        let stale = !old || old.key !== key
            || Math.abs(old.x0 - this.vx0) / mpp > w * LABEL_MARGIN || Math.abs(this.vy1 - old.y1) / mpp > h * LABEL_MARGIN;
        if (!stale && [...tiles.keys()].some(t => !old!.tiles.has(t))) {
            const wait = old!.time + LABEL_INTERVAL_MS - performance.now();
            if (wait <= 0) stale = true;
            else this.labelTimer = setTimeout(this.onTiles, wait);
        }

        const dev = gpu.device;
        if (stale) {
            const xy = layoutLabels([...tiles.values()], {
                font, fontSize, zoom,
                left: this.plotL - w * LABEL_MARGIN, right: this.plotR + w * LABEL_MARGIN,
                top: this.plotT - h * LABEL_MARGIN, bottom: this.plotB + h * LABEL_MARGIN,
            });
            if (!this.labelBuf || this.labelBuf.size < xy.byteLength) {
                this.labelBuf?.destroy();
                this.labelBuf = dev.createBuffer({
                    size: Math.max(1024, Math.ceil(xy.byteLength * 1.5 / 4) * 4), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
                });
            }
            dev.queue.writeBuffer(this.labelBuf, 0, xy);
            this.labelCount = xy.length / 2;
            this.labelled = { key, x0: this.vx0, y1: this.vy1, tiles: new Set(tiles.keys()), time: performance.now() };
        }

        if (!this.labelUniforms) {
            this.labelUniforms = dev.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            this.labelBind = dev.createBindGroup({
                layout: gpu.mapPipelines.label.getBindGroupLayout(0),
                entries: [{ binding: 0, resource: { buffer: this.labelUniforms } }],
            });
        }
        const at = this.labelled!;
        dev.queue.writeBuffer(this.labelUniforms, 0, new Float32Array([
            (at.x0 - this.vx0) / mpp, (this.vy1 - at.y1) / mpp, this.cell.w, this.cell.h,
            ...rgbOf(style.text), 1, ...rgbOf(style.textHalo), 1,
        ]));
    }

    /** Colour and half width of every visible layer, as uniform slots. */
    private paintSlots(style: MapStyle, zoom: number): number[] {
        const data: number[] = [];
        const add = (color: LayerColor, width = 0, opacity = 1): number => {
            const slot = new Array<number>(UNIFORM_STRIDE / 4).fill(0);
            const [r, g, b, a] = colorAt(color, zoom);
            slot.splice(0, 5, r, g, b, (a ?? 1) * opacity, width / 2);
            data.push(...slot);
            return data.length / slot.length * UNIFORM_STRIDE - UNIFORM_STRIDE;
        };
        const scale = Math.max(0.35, Math.min(4, 2 ** ((zoom - 14) * 0.5))) * style.lineScale;
        const paints: Paints = { land: add(style.land === 'none' ? '#ffffff' : style.land), fills: [], casing: [], lines: [] };
        for (const key of FILL_LAYERS) if (style[key] !== 'none') paints.fills.push([key, add(style[key])]);
        for (const key of LINE_LAYERS) {
            if (style[key] === 'none') continue;
            paints.lines.push([key, add(style[key], WIDTHS[key] * scale)]);
            if (CASED.includes(key) && zoom > 11.5 && style.casing !== 'none') {
                paints.casing.push([key, add(style.casing, WIDTHS[key] * scale + 2, Math.min(1, zoom - 11.5))]);
            }
        }
        this.paints = paints;
        return data;
    }

    private upload(device: GPUDevice, data: TileData): TileBuffers {
        let buffers = this.uploaded.get(data);
        if (buffers) {
            // Re-insertion keeps the map in least-recently-used order.
            this.uploaded.delete(data);
        } else {
            const make = <K extends string>(src: Partial<Record<K, Int16Array<ArrayBuffer>>>, stride: number) => {
                const out = new Map<K, Layer>();
                for (const [key, array] of Object.entries(src) as [K, Int16Array<ArrayBuffer>][]) {
                    if (array.byteLength === 0) continue;
                    const buffer = device.createBuffer({ size: array.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
                    device.queue.writeBuffer(buffer, 0, array);
                    out.set(key, { buffer, count: array.byteLength / stride });
                }
                return out;
            };
            buffers = { fills: make(data.fills, 12), lines: make(data.lines, 8) };
        }
        this.uploaded.set(data, buffers);
        return buffers;
    }

    private evict(): void {
        const used = new Set(this.draws.map(d => d.buffers));
        for (const [data, buffers] of this.uploaded) {
            if (this.uploaded.size <= GPU_CACHE_LIMIT) break;
            if (used.has(buffers)) continue;
            destroyTile(buffers);
            this.uploaded.delete(data);
        }
    }

    private writeUniforms(gpu: GpuContext, tiles: number[], paints: number[]): void {
        const dev = gpu.device, pipelines = gpu.mapPipelines;
        const write = (
            old: GPUBuffer | null, oldBind: GPUBindGroup | null, data: number[], layout: GPUBindGroupLayout,
        ): [GPUBuffer, GPUBindGroup] => {
            const array = new Float32Array(Math.max(data.length, UNIFORM_STRIDE / 4));
            array.set(data);
            let buffer = old, bind = oldBind;
            if (!buffer || !bind || buffer.size < array.byteLength) {
                buffer?.destroy();
                buffer = dev.createBuffer({ size: array.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
                bind = dev.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer, size: 32 } }] });
            }
            dev.queue.writeBuffer(buffer, 0, array);
            return [buffer, bind];
        };
        // Slot 0 belongs to the background, which is never faded; the tiles follow.
        const background = new Array<number>(UNIFORM_STRIDE / 4).fill(0);
        background.splice(3, 3, 1, this.cell.w, this.cell.h);
        [this.tileUniforms, this.tileBind] = write(this.tileUniforms, this.tileBind, background.concat(tiles), pipelines.tileLayout);
        [this.paintUniforms, this.paintBind] = write(this.paintUniforms, this.paintBind, paints, pipelines.paintLayout);
    }

    /** Fills and lines of the map, drawn in the stencil pass before the 2-D pass. */
    override encodeMap(pass: GPURenderPassEncoder, texW: number, texH: number): void {
        const gpu = this.fig.gpu, paints = this.paints, c = this.cell, s = this.fig.texScale;
        if (!gpu || !paints || !this.tileBind || !this.paintBind) return;
        const pipelines: MapPipelines = gpu.mapPipelines;
        const x0 = Math.max(0, Math.ceil((c.x + this.plotL) * s)), y0 = Math.max(0, Math.ceil((c.y + this.plotT) * s));
        const x1 = Math.min(texW, Math.floor((c.x + this.plotR) * s)), y1 = Math.min(texH, Math.floor((c.y + this.plotB) * s));
        if (x1 <= x0 || y1 <= y0) return;

        const vx = c.x * s, vy = c.y * s;
        pass.setViewport(vx, vy, Math.min(c.w * s, texW - vx), Math.min(c.h * s, texH - vy), 0, 1);
        pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);

        const paint = (offset: number) => pass.setBindGroup(1, this.paintBind!, [offset]);
        pass.setBindGroup(0, this.tileBind, [0]);
        pass.setPipeline(pipelines.background);
        paint(paints.land);
        pass.draw(3);

        // Layer by layer over all tiles: while two tiles are blended, what both contain stays unchanged.
        const eachTile = (draw: (buffers: TileBuffers) => void) => this.draws.forEach(({ buffers, scissor }, i) => {
            pass.setScissorRect(...scissor);
            pass.setBindGroup(0, this.tileBind!, [(i + 1) * UNIFORM_STRIDE]);
            draw(buffers);
        });
        for (const [key, offset] of paints.fills) {
            paint(offset);
            eachTile(buffers => {
                const layer = buffers.fills.get(key);
                if (!layer) return;
                pass.setPipeline(pipelines.stencil);
                pass.setVertexBuffer(0, layer.buffer);
                pass.draw(3, layer.count);
                pass.setPipeline(pipelines.cover);
                pass.draw(3);
            });
        }
        pass.setPipeline(pipelines.line);
        const stroke = (key: LineLayer, offset: number) => {
            paint(offset);
            eachTile(buffers => {
                const layer = buffers.lines.get(key);
                if (!layer) return;
                pass.setVertexBuffer(0, layer.buffer);
                pass.draw(6, layer.count);
            });
        };
        // Casings of all streets go below all street surfaces.
        let cased = false;
        for (const [key, offset] of paints.lines) {
            if (!cased && CASED.includes(key)) {
                for (const [k, o] of paints.casing) stroke(k, o);
                cased = true;
            }
            stroke(key, offset);
        }
    }

    protected override encodeBackground(pass: GPURenderPassEncoder, gpu: GpuContext): void {
        if (!this.basemap || !this.labelBuf || !this.labelBind || this.labelCount === 0) return;
        pass.setPipeline(gpu.mapPipelines.label);
        pass.setBindGroup(0, this.labelBind);
        pass.setVertexBuffer(0, this.labelBuf);
        pass.draw(this.labelCount, 5);
    }

    private releaseMap(): void {
        for (const b of this.uploaded.values()) destroyTile(b);
        this.uploaded.clear();
        this.tileUniforms?.destroy();
        this.paintUniforms?.destroy();
        this.tileUniforms = this.paintUniforms = null;
        this.tileBind = this.paintBind = null;
        clearTimeout(this.labelTimer);
        this.labelBuf?.destroy();
        this.labelUniforms?.destroy();
        this.labelBuf = this.labelUniforms = null;
        this.labelBind = null;
        this.labelled = null;
        this.lastLevel = null;
        this.shown.clear();
        this.standing.clear();
        this.fades.clear();
    }

    override releaseGpu(): void {
        super.releaseGpu();
        this.releaseMap();
        this.draws = [];
        this.paints = null;
        this.mapGpu = null;
    }
}

function destroyTile(t: TileBuffers): void {
    for (const layer of [...t.fills.values(), ...t.lines.values()]) layer.buffer.destroy();
}
