/// <reference types="@webgpu/types" />
import { Axes } from "./axes.js";
import type { FigureHost, HoldState, ViewSnapshot } from "./axes.js";
import { DRAW_PHASES } from "./artist.js";
import { Contour3D, extendRange, Line3D, Scatter3D, Surface3D } from "./artists3d.js";
import type { Artist3D, ArtistOwner, EdgeColor, FaceColor, Range, ViewState3D } from "./artists3d.js";
import { parseContourArgs, parseGridArgs, parsePlot3Args, parseScatter3Args } from "./args3d.js";
import { Box3D, boxProps, Cap3D, rectGeometry, ringGeometry, Solid3D, styleBox, vec3, waveguideGeometry } from "./box3d.js";
import type { Vec3, Waveguide3D } from "./box3d.js";
import { bars3d } from "./bars3d.js";
import { barWidth, parseHist3Args } from "./hist-args.js";
import { buildLut, lookup, LUT_SIZE } from "./colormap.js";
import type { ColormapName } from "./colormap.js";
import { COLOR_ORDER, parseColor } from "./format.js";
import { pushText, textMesh } from "./font-utils.js";
import { labelMesh, labelOverhang } from "./labels.js";
import type { TextOptions } from "./axes.js";
import { GrowBuffer } from "./gpu-utils.js";
import type { Insets, Rect } from "./layout.js";
import { MarkerStyle } from "./styles.js";
import type { RGB } from "./styles.js";
import { getTickStep, niceTicks, axisExponent, exponentLabel, formatScaledTick } from "./ticks.js";

/** Radius (box units) of the sphere that is fitted into the plot area. */
const FIT_RADIUS = 1.75;
/** Half the depth range of the orthographic projection; leaves room for panning. */
const DEPTH_RADIUS = 20;
/** Distance (box units) from the camera to the centre of the plot box. */
const CAMERA_DISTANCE = 6;
/** Far plane distance behind the looked-at point. */
const FAR_MARGIN = 40;
const DEFAULT_AZ = -37.5, DEFAULT_EL = 30;
const BIG_SURFACE = 10_000;

type V3 = readonly [number, number, number];
const AXIS_NAMES = ['x', 'y', 'z'] as const;

function defaultRange(min: number, max: number): [number, number] {
    if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
    if (max === min) { const d = Math.abs(min) * 0.1 || 1; min -= d; max += d; }
    const t = niceTicks(min, max, 5);
    return [t[0]!, t[t.length - 1]!];
}

/** Ticks inside [lo, hi] including the end points when they are tick values. */
function inclusiveTicks(lo: number, hi: number): { values: number[]; step: number } {
    const step = getTickStep(lo, hi);
    const values: number[] = [];
    for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) values.push(parseFloat((i * step).toPrecision(12)));
    return { values, step };
}

export type Projection = 'orthographic' | 'perspective';
/** Views of the number keys, as [azimuth, elevation]. */
export const STANDARD_VIEWS = {
    front: [0, 0], back: [180, 0], right: [90, 0], left: [-90, 0], top: [0, 90], bottom: [0, -90],
} as const;

const toLimit = (v: number | Date) => v instanceof Date ? v.getTime() : v;

/**
 * 3-D axes (MATLAB's axes in a 3-D view): plot3, scatter3, surf, mesh and contour3 with an
 * orbit camera, depth-tested GPU rendering and a MATLAB-style box with ticks on the back walls.
 * Drag rotates, the wheel zooms the data limits, double-click resets the view; moving the plot
 * with Shift-drag (or right-drag) is off unless pan('on'). Axes holding structures (boxes, waveguides, rings) have a free camera as in
 * Blender instead: see freeCamera.
 */
export class Axes3D extends Axes implements ArtistOwner {
    private artists: Artist3D[] = [];
    /** Cut faces of the bodies, rebuilt when the limits or the facing planes change. */
    private caps = new Map<Solid3D, Cap3D>();
    private capsKey: string | null = null;
    private holdOn3 = false;
    private colorIdx3 = 0;
    private zlabelText = '';
    private gridOn3 = true;

    // camera
    private az = DEFAULT_AZ; private el = DEFAULT_EL; private zoom3 = 1;
    /** How far the structures' data window was panned or zoomed off centre, in data units. */
    private shift: V3 = [0, 0, 0];
    private grabbedShift: V3 = [0, 0, 0];
    /** Screen offset in px of a panned plot; only without the free camera. */
    private panX = 0; private panY = 0;
    private panMode: boolean | null = null;
    private projectionMode: Projection | null = null;

    // limits / ticks per axis (x, y, z)
    private limManual: ([number, number] | null)[] = [null, null, null];
    private rng: [number, number][] = [[0, 1], [0, 1], [0, 1]];
    private tickVals: number[][] = [[], [], []];
    private tickText: string[][] = [[], [], []];
    private exponents = [0, 0, 0];
    private limDirty = true;
    /** axis('equal'): one data unit has the same length on all axes. */
    private equal = false;
    /** Half-size of the plot box per axis; [1, 1, 1] is the cube. */
    private shape: [number, number, number] = [1, 1, 1];

    // colours
    private lut = buildLut('parula');
    private cmapName: ColormapName | 'custom' = 'parula';
    private cLimManual: [number, number] | null = null;
    private cRange: [number, number] = [0, 1];
    private colorbarOn = false;
    private cbTicks: { values: number[]; step: number } = { values: [], step: 1 };

    // layout (px relative to the cell)
    private pL = 0; private pR = 0; private pT = 0; private pB = 0;

    // GPU
    private gpuOwner: GPUDevice | null = null;
    private ubuf: GPUBuffer | null = null;
    private lutBuf: GPUBuffer | null = null;
    /** Colormap currently stored in lutBuf. */
    private uploadedLut: Float32Array | null = null;
    private readonly decoBack = new GrowBuffer('3d walls');
    private readonly decoGrid = new GrowBuffer('3d grid');
    private readonly decoEdges = new GrowBuffer('3d box edges');
    private readonly decoFront = new GrowBuffer('3d box and text');

    private get host(): FigureHost { return this.fig; }

    // =====================================================================
    // Content
    // =====================================================================

    get artistList(): readonly Artist3D[] { return this.artists; }

    /** @internal */
    _artistChanged(): void {
        this.limDirty = true;
        this.host.requestRender();
    }

    private add<T extends Artist3D>(a: T): T {
        a.owner = this;
        this.artists.push(a);
        this._artistChanged();
        return a;
    }

    /** Removes an artist created by this axes. */
    remove(a: Artist3D): this {
        const i = this.artists.indexOf(a);
        if (i >= 0) { this.artists.splice(i, 1); a.owner = null; a.releaseGpu(); this._artistChanged(); }
        return this;
    }

    private dropArtists(): void {
        for (const a of this.artists) { a.owner = null; a.releaseGpu(); }
        this.artists = [];
    }

    private beginPlot(): void {
        if (this.holdOn3) return;
        this.dropArtists();
        this.colorIdx3 = 0;
        this.limManual = [null, null, null];
        this.shift = [0, 0, 0];
        this.equal = false;
    }

    /** plot3(x, y, z [, 'r--o'] [, { LineWidth }]) — see parsePlot3Args. */
    plot3(...args: unknown[]): Line3D[] {
        const specs = parsePlot3Args(args);
        this.beginPlot();
        return specs.map(sp => {
            const l = new Line3D(sp.x, sp.y, sp.z);
            const p = sp.props;
            l.color = p.color ? [p.color[0], p.color[1], p.color[2]] : [...COLOR_ORDER[this.colorIdx3++ % COLOR_ORDER.length]!];
            if (p.lineStyle) l.lineStyle = p.lineStyle;
            if (p.lineWidth !== undefined) l.lineWidth = p.lineWidth;
            if (p.marker instanceof MarkerStyle) { l.marker = p.marker.shape; l.markerSize = p.marker.size; }
            else if (p.marker) l.marker = p.marker;
            if (p.markerSize !== undefined) l.markerSize = p.markerSize;
            if (p.markerFaceColor) l.markerFaceColor = Array.isArray(p.markerFaceColor) ? [p.markerFaceColor[0], p.markerFaceColor[1], p.markerFaceColor[2]] : p.markerFaceColor;
            if (p.displayName) l.displayName = p.displayName;
            return this.add(l);
        });
    }

    /** scatter3(x, y, z [, size [, color]] [, 'filled']). Colour values are mapped through colormap(). */
    scatter3(...args: unknown[]): Scatter3D {
        const sp = parseScatter3Args(args);
        this.beginPlot();
        const s = new Scatter3D(sp.x, sp.y, sp.z);
        if (sp.size !== undefined) s.size = sp.size;
        s.color = sp.color ?? [...COLOR_ORDER[this.colorIdx3++ % COLOR_ORDER.length]!];
        s.filled = sp.filled;
        if (sp.marker) s.marker = sp.marker;
        return this.add(s);
    }

    /**
     * surf(Z) surf(X, Y, Z) surf(X, Y, Z, C) [, 'FaceColor', 'interp' | 'flat' | 'none' | color]
     * [, 'EdgeColor', 'none' | 'flat' | color] [, 'LineWidth', n].
     * Edges are hidden by default on grids larger than 100 × 100.
     */
    surf(...args: unknown[]): Surface3D { return this.makeSurface('surf', args); }

    /** Wireframe surface with hidden-line removal; same arguments as surf(). */
    mesh(...args: unknown[]): Surface3D { return this.makeSurface('mesh', args); }

    private makeSurface(fn: 'surf' | 'mesh', args: unknown[]): Surface3D {
        const g = parseGridArgs(fn, args, false);
        const s = new Surface3D(g.x, g.y, g.z, g.c, g.rows, g.cols);
        if (fn === 'mesh') { s.faceColor = 'background'; s.edgeColor = 'flat'; }
        else if (g.rows * g.cols > BIG_SURFACE) s.edgeColor = 'none';
        for (const [k, v] of propertyPairs(fn, g.rest)) {
            switch (k.toLowerCase()) {
                case 'facecolor': s.faceColor = faceColorOf(v); break;
                case 'edgecolor': s.edgeColor = edgeColorOf(v); break;
                case 'linewidth': s.lineWidth = +(v as number); break;
                default: throw new Error(`${fn}: unknown property "${k}"`);
            }
        }
        this.beginPlot();
        return this.add(s);
    }

    /**
     * hist3(X [, nbins]) or hist3(x, y [, nbins]): a bivariate histogram as 3-D bars; see
     * parseHist3Args. Returns the counts N[i][j] (x bin i, y bin j), the bin centres and the bars.
     */
    hist3(...args: unknown[]): { N: number[][]; centers: [number[], number[]]; bars: Surface3D } {
        const { bx, by, counts, props } = parseHist3Args(args);
        this.beginPlot();
        const bars = bars3d(bx.edges, by.edges, counts, barWidth('hist3', props));
        const auto = String(props.get('cdatamode') ?? '').toLowerCase() === 'auto';
        const face = props.get('facecolor');
        if (face !== undefined) bars.faceColor = face === 'none' || face === 'flat' || face === 'interp' ? face : parseColor(face as string).slice(0, 3) as [number, number, number];
        else bars.faceColor = auto ? 'flat' : [0.3, 0.6, 0.85];
        const edge = props.get('edgecolor');
        if (edge !== undefined) bars.edgeColor = edge === 'none' ? 'none' : parseColor(edge as string).slice(0, 3) as [number, number, number];
        this.add(bars);
        return { N: counts, centers: [bx.centers, by.centers], bars };
    }

    /** contour3(Z [, levels]) contour3(X, Y, Z [, levels]) — levels is a count or a list; lines are coloured by level. */
    contour3(...args: unknown[]): Contour3D {
        const { grid: g, levels } = parseContourArgs(args);
        this.beginPlot();
        return this.add(new Contour3D(g.x, g.y, g.z, g.rows, g.cols, levels));
    }

    /**
     * addrect({ x, 'x span', y, 'y span', z, 'z span', color, alpha }) — a box as in Lumerical; also
     * 'x min' / 'x max', 'first axis' / 'rotation 1' (to third / 3), 'EdgeColor' and 'LineWidth'.
     * Name/value pairs work too. Like patch(), it adds to the axes whether or not hold is on.
     */
    addrect(...args: unknown[]): Box3D {
        const p = boxProps('addrect', args);
        return this.addBox('addrect', rectGeometry('addrect', p), p);
    }

    /** parallelepiped(corner, a, b, c [, properties]): a corner and its three edge vectors. */
    parallelepiped(corner: Vec3, a: Vec3, b: Vec3, c: Vec3, ...args: unknown[]): Box3D {
        const fn = 'parallelepiped';
        const geometry = [vec3(fn, 'corner', corner), vec3(fn, 'a', a), vec3(fn, 'b', b), vec3(fn, 'c', c)] as const;
        return this.addBox(fn, geometry, boxProps(fn, args));
    }

    /**
     * addwaveguide({ poles | path, width, 'z min', 'z max', color, alpha }): a waveguide in the x-y
     * plane. 'poles' are the control points of a Bezier curve (as in Lumerical), 'path' is followed
     * point by point. The bend radius should exceed half the width.
     */
    addwaveguide(...args: unknown[]): Waveguide3D {
        const p = boxProps('addwaveguide', args);
        return this.addSolid('addwaveguide', waveguideGeometry('addwaveguide', p), p);
    }

    /** addring({ x, y, 'inner radius', 'outer radius', 'theta start', 'theta stop', 'z min', 'z max' }). */
    addring(...args: unknown[]): Waveguide3D {
        const p = boxProps('addring', args);
        return this.addSolid('addring', ringGeometry('addring', p), p);
    }

    private addBox(fn: string, [o, a, b, c]: readonly [Vec3, Vec3, Vec3, Vec3], props: Map<string, unknown>): Box3D {
        return this.addSolid(fn, new Box3D(o, a, b, c), props);
    }

    private addSolid<T extends Solid3D>(fn: string, box: T, props: Map<string, unknown>): T {
        const auto = !props.has('color') && !props.has('facecolor');
        if (auto) box.faceColor = [...COLOR_ORDER[this.colorIdx3 % COLOR_ORDER.length]!];
        styleBox(fn, box, props);
        if (auto) this.colorIdx3++;
        return this.add(box);
    }

    /**
     * With structures on the axes the camera is free: unlimited orbit, middle-drag, Ctrl-drag and
     * the number keys, and zoom and pan follow the pointer. The plot box stays in place; zoom
     * and pan move the data limits.
     */
    get freeCamera(): boolean { return this.artists.some(a => a instanceof Solid3D); }

    /** Screen position of the looked-at point. */
    private screenCentre(): [number, number] {
        if (this.freeCamera) { const f = this.fit(); return [f.cx, f.cy]; }
        return [(this.pL + this.pR) / 2 + this.panX, (this.pT + this.pB) / 2 + this.panY];
    }

    zlabel(text: string, options?: TextOptions): this { this.zlabelText = text; return this.setLabelOptions('zlabel', options); }
    get zlabelValue(): string { return this.zlabelText; }

    override plot(..._args: unknown[]): never {
        throw new Error('plot() cannot draw into 3-D axes; use plot3(), or create 2-D axes with subplot()');
    }
    override scatter(..._args: unknown[]): never {
        throw new Error('scatter() cannot draw into 3-D axes; use scatter3()');
    }

    override get holding(): boolean { return this.holdOn3; }
    override hold(state?: HoldState): this {
        this.holdOn3 = state === undefined ? !this.holdOn3 : state === true || state === 'on';
        return this;
    }

    override cla(): this {
        this.dropArtists();
        this.colorIdx3 = 0;
        this.limManual = [null, null, null]; this.cLimManual = null;
        this.shift = [0, 0, 0];
        this.equal = false;
        this._artistChanged();
        return this;
    }

    override grid(state?: HoldState): this {
        this.gridOn3 = state === undefined ? !this.gridOn3 : state === true || state === 'on';
        this.host.requestRender();
        return this;
    }

    /** Legends are not drawn for 3-D axes. */
    override legend(..._args: unknown[]): this { return this; }

    // ---- limits ----

    private limits(k: number, range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this {
        if (range === undefined) { this.ensureRanges(); return [...this.rng[k]!]; }
        this.shift = [0, 0, 0];
        if (range === 'auto') this.limManual[k] = null;
        else {
            const a = toLimit(range[0]), b = toLimit(range[1]);
            if (!Number.isFinite(a) || !Number.isFinite(b) || !(a < b)) throw new Error(`${AXIS_NAMES[k]}lim: limits must be finite with min < max`);
            this.limManual[k] = [a, b];
        }
        this._artistChanged();
        return this;
    }

    override xlim(): [number, number];
    override xlim(range: readonly [number | Date, number | Date] | 'auto'): this;
    override xlim(range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this { return this.limits(0, range); }
    override ylim(): [number, number];
    override ylim(range: readonly [number | Date, number | Date] | 'auto'): this;
    override ylim(range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this { return this.limits(1, range); }
    zlim(): [number, number];
    zlim(range: readonly [number | Date, number | Date] | 'auto'): this;
    zlim(range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this { return this.limits(2, range); }

    /** 'tight' fits the limits to the data; 'equal' draws all axes to the same scale; 'auto' restores both. */
    override axis(mode: 'equal' | 'auto' | 'tight'): this {
        this.shift = [0, 0, 0];
        if (mode === 'tight') {
            const e = this.dataExtent();
            this.limManual = e.map(([lo, hi]) => Number.isFinite(lo) ? [lo, hi > lo ? hi : lo + 1] as [number, number] : null);
        } else if (mode === 'equal') {
            this.equal = true;
        } else {
            this.limManual = [null, null, null];
            this.equal = false;
        }
        this._artistChanged();
        return this;
    }

    // ---- colour ----

    /** colormap(name) — see COLORMAP_NAMES, append '_r' to reverse — or a list of [r, g, b]. */
    colormap(spec?: ColormapName | readonly RGB[]): ColormapName | 'custom' | this {
        if (spec === undefined) return this.cmapName;
        this.lut = buildLut(spec);
        this.cmapName = typeof spec === 'string' ? spec : 'custom';
        this.host.requestRender();
        return this;
    }

    /** Colour limits; 'auto' uses the data range. */
    caxis(range?: readonly [number, number] | 'auto'): [number, number] | this {
        if (range === undefined) { this.ensureRanges(); return [...this.cRange]; }
        if (range === 'auto') this.cLimManual = null;
        else {
            if (!(range[0] < range[1])) throw new Error('caxis: need min < max');
            this.cLimManual = [range[0], range[1]];
        }
        this._artistChanged();
        return this;
    }

    colorbar(state?: HoldState): this {
        this.colorbarOn = state === undefined ? !this.colorbarOn : state === true || state === 'on';
        this.host.requestRender();
        return this;
    }

    /** MATLAB's alpha(): opacity (0..1) of all boxes, waveguides and rings. */
    alpha(value: number): this {
        if (!(value >= 0 && value <= 1)) throw new Error('alpha: the value must be between 0 and 1');
        for (const a of this.artists) {
            if (!(a instanceof Solid3D)) continue;
            a.faceAlpha = value;
            a.edgeColor = value < 1 && !(a instanceof Box3D) ? 'none' : [0, 0, 0];
            a.invalidate();
        }
        return this;
    }

    /** shading('flat' | 'faceted' | 'interp') for all surfaces. */
    shading(mode: 'flat' | 'faceted' | 'interp'): this {
        for (const a of this.artists) {
            if (!(a instanceof Surface3D) || a instanceof Solid3D) continue;
            a.faceColor = mode === 'interp' ? 'interp' : 'flat';
            a.edgeColor = mode === 'faceted' ? [0, 0, 0] : 'none';
        }
        this._artistChanged();
        return this;
    }

    // ---- camera ----

    /** view(azimuth, elevation) in degrees; view() returns the current angles. */
    view(az?: number, el?: number): [number, number] | this {
        if (az === undefined || el === undefined) return [this.az, this.el];
        if (!Number.isFinite(az) || !Number.isFinite(el)) throw new Error('view: angles must be finite');
        this.az = az; this.el = Math.max(-90, Math.min(90, el));
        this.host.requestRender();
        return this;
    }

    /** 'perspective' or 'orthographic'; by default perspective once the axes hold structures. */
    projection(): Projection;
    projection(mode: Projection): this;
    projection(mode?: Projection): Projection | this {
        if (mode === undefined) return this.projectionMode ?? (this.freeCamera ? 'perspective' : 'orthographic');
        if (mode !== 'perspective' && mode !== 'orthographic') throw new Error("projection: use 'perspective' or 'orthographic'");
        this.projectionMode = mode;
        this.host.requestRender();
        return this;
    }

    /** Looks straight along an axis, like the number pad of Blender. */
    standardView(name: keyof typeof STANDARD_VIEWS): this {
        [this.az, this.el] = STANDARD_VIEWS[name];
        this.host.requestRender();
        return this;
    }

    override resetView(): void {
        this.az = DEFAULT_AZ; this.el = DEFAULT_EL; this.zoom3 = 1; this.shift = [0, 0, 0];
        this.panX = 0; this.panY = 0;
        this.limDirty = true;
        this.host.requestRender();
    }

    override getView(): ViewSnapshot {
        this.grabbedShift = this.shift;
        return { x0: this.az, x1: this.el, y0: this.panX, y1: this.panY };
    }
    override setView(): void { /* 3-D axes are controlled with view() */ }

    /** Whether Shift-drag and right-drag move the plot; by default only on axes with structures. */
    pan(mode: 'on' | 'off'): this {
        if (mode !== 'on' && mode !== 'off') throw new Error("pan: use 'on' or 'off'");
        this.panMode = mode === 'on';
        return this;
    }

    /** Orbits (default) or pans the camera, relative to the snapshot taken when the drag began. */
    dragFrom(snap: ViewSnapshot, dxPx: number, dyPx: number, pan: boolean): void {
        if (pan && !(this.panMode ?? this.freeCamera)) return;
        if (!this.freeCamera) {
            if (pan) { this.panX = snap.y0 + dxPx; this.panY = snap.y1 + dyPx; }
            else { this.az = snap.x0 - dxPx * 0.5; this.el = Math.max(-90, Math.min(90, snap.x1 + dyPx * 0.5)); }
        } else if (pan) {
            this.moveWindow(this.grabbedShift, dxPx, dyPx);
        } else {
            // Upside down, a horizontal drag turns the other way to follow the pointer.
            const flip = Math.cos(snap.x1 * Math.PI / 180) < -1e-9 ? -1 : 1;
            this.az = snap.x0 - dxPx * 0.5 * flip;
            this.el = ((snap.x1 + dyPx * 0.5 + 180) % 360 + 360) % 360 - 180;
        }
        this.host.requestRender();
    }

    override panFrom(snap: ViewSnapshot, dxPx: number, dyPx: number): void { this.dragFrom(snap, dxPx, dyPx, false); }
    /** For 3-D axes: the position inside the cell, which zoomAround() takes. */
    override pxToData(px: number, py: number): { x: number; y: number } { return { x: px - this.cell.x, y: py - this.cell.y }; }
    /** Zooms in (factor < 1) or out. With the free camera, what is under the pointer stays there. */
    override zoomAround(x: number, y: number, factor: number): void {
        if (!this.freeCamera) { this.zoomCentered(factor); return; }
        this.ensureRanges();
        const [cx, cy] = this.screenCentre();
        const hit = this.pick(x - cx, y - cy);
        const before = this.zoom3;
        this.zoomCentered(factor);
        if (!hit) return;
        // Scaling the limits about a data point leaves that point where it is on the screen.
        const k = 1 - before / this.zoom3;
        this.shift = this.shift.map((v, i) => v + k * (hit[i]! - (this.rng[i]![0] + this.rng[i]![1]) / 2)) as unknown as V3;
    }

    /** Data coordinates of the visible surface point at a screen offset from the centre, if any. */
    private pick(dxPx: number, dyPx: number): V3 | null {
        const { r, u, c } = this.basis();
        const { persp, dist } = this.lens();
        const ppu = this.pxPerUnit();
        // The ray through the pointer, in box units.
        const q = [0, 1, 2].map(i => (dxPx * r[i]! - dyPx * u[i]!) / ppu) as unknown as V3;
        const from = [0, 1, 2].map(i => persp ? c[i]! * dist : q[i]! + c[i]! * dist) as unknown as V3;
        const dir = [0, 1, 2].map(i => persp ? q[i]! - c[i]! * dist : -c[i]!) as unknown as V3;
        const mid = this.rng.map(([lo, hi]) => (lo + hi) / 2);
        const unit = this.rng.map(([lo, hi], i) => (hi - lo) / 2 / this.shape[i]! || 1);
        const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
        const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
        const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

        let nearest = Infinity;
        for (const s of this.artists) {
            if (!(s instanceof Surface3D) || !s.visible) continue;
            const corner = (n: number): V3 => [(s.x[n]! - mid[0]!) / unit[0]!, (s.y[n]! - mid[1]!) / unit[1]!, (s.z[n]! - mid[2]!) / unit[2]!];
            for (let i = 0; i + 1 < s.rows; i++) for (let j = 0; j + 1 < s.cols; j++) {
                const n = i * s.cols + j;
                const p00 = corner(n), p01 = corner(n + 1), p10 = corner(n + s.cols), p11 = corner(n + s.cols + 1);
                for (const [a, b, d] of [[p00, p01, p11], [p00, p11, p10]] as const) {
                    // Möller–Trumbore; gaps in the data are NaN and fail every test below.
                    const e1 = sub(b, a), e2 = sub(d, a), h = cross(dir, e2), det = dot(e1, h);
                    if (!(Math.abs(det) > 1e-12)) continue;
                    const o = sub(from, a), v = dot(o, h) / det, g = cross(o, e1), w = dot(dir, g) / det;
                    const t = dot(e2, g) / det;
                    if (!(v >= 0 && w >= 0 && v + w <= 1 && t > 0 && t < nearest)) continue;
                    // Parts outside the box are clipped away, so they cannot be pointed at.
                    if ([0, 1, 2].every(k => Math.abs(from[k]! + t * dir[k]!) <= this.shape[k]! + 1e-6)) nearest = t;
                }
            }
        }
        if (nearest === Infinity) return null;
        return [0, 1, 2].map(k => mid[k]! + (from[k]! + nearest * dir[k]!) * unit[k]!) as unknown as V3;
    }

    /** Moves the data window so that the plot follows a drag of (dx, dy) px from the offset `from`. */
    private moveWindow(from: V3, dxPx: number, dyPx: number): void {
        this.ensureRanges();
        const { r, u, c } = this.basis();
        const ppu = this.pxPerUnit();
        const d = [0, 1, 2].map(i => -(dxPx * r[i]! - dyPx * u[i]!) / ppu) as unknown as V3;
        // Seen from above or below, stay at the same height so that flat structures remain in view.
        const flat = Math.abs(c[2]) > 0.35 ? d[2] / c[2] : 0;
        this.shift = from.map((v, i) => v + (d[i]! - flat * c[i]!) * (this.rng[i]![1] - this.rng[i]![0]) / 2 / (this.shape[i]! || 1)) as unknown as V3;
        this.limDirty = true;
        this.host.requestRender();
    }

    override zoomCentered(factor: number): void {
        this.zoom3 = Math.min(1000, Math.max(0.5, this.zoom3 / factor));
        this.limDirty = true;
        this.host.requestRender();
    }
    override zoomToPx(): void { /* not applicable in 3-D */ }
    override nearest(): null { return null; }

    // =====================================================================
    // Ranges and layout
    // =====================================================================

    private dataExtent(): [number, number][] {
        const ext: Range[] = [[Infinity, -Infinity], [Infinity, -Infinity], [Infinity, -Infinity]];
        for (const a of this.artists) if (a.visible) a.extent().xyz.forEach((r, k) => extendRange(ext[k]!, r));
        return ext;
    }

    private colorExtent(): [number, number] {
        const r: Range = [Infinity, -Infinity];
        for (const a of this.artists) if (a.visible) extendRange(r, a.extent().c);
        const [lo, hi] = r;
        return Number.isFinite(lo) ? [lo, hi > lo ? hi : lo + 1] : [0, 1];
    }

    private ensureRanges(): void {
        if (!this.limDirty) return;
        this.limDirty = false;
        this.capsKey = null;
        const ext = this.dataExtent();
        for (let k = 0; k < 3; k++) {
            const full = this.limManual[k] ?? defaultRange(ext[k]![0], ext[k]![1]);
            // Zoom shrinks the visible data range around its centre; the box and ticks stay in view.
            const mid = (full[0] + full[1]) / 2 + this.shift[k]!, half = (full[1] - full[0]) / 2 / this.zoom3;
            this.rng[k] = [mid - half, mid + half];
            const t = inclusiveTicks(this.rng[k]![0], this.rng[k]![1]);
            this.tickVals[k] = t.values;
            const e = this.fixedExponents[(['x', 'y', 'z'] as const)[k]!] ?? axisExponent(...this.rng[k]!);
            this.exponents[k] = e;
            this.tickText[k] = t.values.map(v => formatScaledTick(v, t.step, e));
        }
        const halves = this.rng.map(([lo, hi]) => (hi - lo) / 2);
        const longest = Math.max(...halves);
        this.shape = (this.equal ? halves.map(h => h / longest) : [1, 1, 1]) as [number, number, number];
        this.cRange = this.cLimManual ?? this.colorExtent();
        this.cbTicks = inclusiveTicks(this.cRange[0], this.cRange[1]);
    }

    override updateTicks(): void { this.ensureRanges(); }

    override insets(): Insets {
        const o = this.host.opts;
        const over = this.titleText && this.host.font
            ? labelOverhang(labelMesh(this.titleText, this.host.font, o.titleFontSize, this.interpreterOf('title')), o.titleFontSize)
            : { above: 0, below: 0 };
        const titleH = this.titleText ? o.titleFontSize * 0.75 + o.paddingTitleToPlot + over.above + over.below : 0;
        return {
            l: o.paddingLeft + 24,
            r: o.paddingRight + 24 + (this.colorbarOn ? 76 : 0),
            t: o.paddingTop + titleH + 4,
            b: o.paddingBottom + 34,
        };
    }

    override applyLayout(cell: Rect, ins: Insets): void {
        this.cell = cell;
        this.pL = ins.l; this.pR = Math.max(cell.w - ins.r, ins.l + 1);
        this.pT = ins.t; this.pB = Math.max(cell.h - ins.b, ins.t + 1);
    }

    override plotRectPx(): Rect {
        return { x: this.cell.x + this.pL, y: this.cell.y + this.pT, w: this.pR - this.pL, h: this.pB - this.pT };
    }

    // =====================================================================
    // Projection
    // =====================================================================

    private basis(): { r: V3; u: V3; c: V3 } {
        const az = this.az * Math.PI / 180, el = this.el * Math.PI / 180;
        const sa = Math.sin(az), ca = Math.cos(az), se = Math.sin(el), ce = Math.cos(el);
        return { r: [ca, sa, 0], u: [-se * sa, se * ca, ce], c: [sa * ce, -ca * ce, se] };
    }

    /**
     * Scale and centre at which the box, as seen now, is as large as the cell allows with room
     * left for the tick labels. Zoom and pan keep the box's shape, so they do not move it.
     */
    private fit(): { ppu: number; cx: number; cy: number } {
        const { r, u, c } = this.basis();
        const { persp, dist } = this.lens();
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < 8; i++) {
            const q = this.shape.map((h, k) => i & (1 << k) ? h : -h) as unknown as V3;
            const dot = (a: V3) => q[0] * a[0] + q[1] * a[1] + q[2] * a[2];
            const near = persp ? dist / (dist - dot(c)) : 1;
            const x = dot(r) * near, y = -dot(u) * near;
            x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
        }
        const fs = this.host.opts.fontSize;
        const left = this.pL + 4 * fs, right = this.pR - 2 * fs, top = this.pT + fs, bottom = this.pB - 2 * fs;
        const ppu = Math.max(1, Math.min((right - left) / (x1 - x0), (bottom - top) / (y1 - y0)));
        return { ppu, cx: (left + right - ppu * (x0 + x1)) / 2, cy: (top + bottom - ppu * (y0 + y1)) / 2 };
    }

    private pxPerUnit(): number {
        if (this.freeCamera) return this.fit().ppu;
        return Math.max(1, Math.min(this.pR - this.pL, this.pB - this.pT)) / (2 * FIT_RADIUS);
    }

    /** Perspective camera: distance to the target and the near clipping distance. */
    private lens(): { persp: boolean; dist: number; near: number } {
        const persp = this.projection() === 'perspective';
        const dist = CAMERA_DISTANCE;
        return { persp, dist, near: 0.05 };
    }

    /** Screen position of a point of the unit cube and its distance from the camera. */
    private camera(): (p: V3) => { x: number; y: number; w: number } {
        const { r, u, c } = this.basis();
        const { persp, dist, near } = this.lens();
        const scale = this.pxPerUnit();
        const [cx, cy] = this.screenCentre();
        const [sx, sy, sz] = this.shape;
        return p => {
            const q: V3 = [p[0] * sx, p[1] * sy, p[2] * sz];
            const dot = (a: V3) => q[0] * a[0] + q[1] * a[1] + q[2] * a[2];
            const w = persp ? dist - dot(c) : Infinity;
            const s = persp ? scale * dist / Math.max(w, near) : scale;
            return { x: cx + s * dot(r), y: cy - s * dot(u), w };
        };
    }

    private projector(): (p: V3) => [number, number] {
        const camera = this.camera();
        return p => { const s = camera(p); return [s.x, s.y]; };
    }

    // =====================================================================
    // Per-frame preparation
    // =====================================================================

    /** Where a limit cuts a body open it gets a face in that plane, so that it looks filled. */
    private updateCaps(): void {
        const { c } = this.basis();
        const { persp, dist } = this.lens();
        const planes: { axis: number; value: number; side: number }[] = [];
        for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) {
            const facing = persp ? side * c[axis]! * dist > this.shape[axis]! : side * c[axis]! > 0;
            if (facing) planes.push({ axis, value: this.rng[axis]![side < 0 ? 0 : 1], side });
        }
        const key = planes.map(p => `${p.axis}:${p.side}`).join();
        if (key === this.capsKey) return;
        this.capsKey = key;
        for (const cap of this.caps.values()) cap.releaseGpu();
        this.caps.clear();
        for (const a of this.artists) {
            if (!(a instanceof Solid3D) || !a.visible || a.opacity <= 0) continue;
            const cap = Cap3D.of(a, planes);
            if (cap) this.caps.set(a, cap);
        }
    }

    override releaseGpu(): void {
        for (const a of this.artists) a.releaseGpu();
        for (const cap of this.caps.values()) cap.releaseGpu();
        for (const b of [this.decoBack, this.decoGrid, this.decoEdges, this.decoFront]) b.destroy();
        this.ubuf?.destroy(); this.lutBuf?.destroy();
        this.ubuf = null; this.lutBuf = null; this.uploadedLut = null; this.gpuOwner = null;
    }

    override encodeCompute(pass: GPUComputePassEncoder): void {
        const gpu = this.host.gpu;
        if (!gpu) return;
        for (const a of this.artists) if (a.visible) a.encodeCompute(pass, gpu);
    }

    override prepare(): void {
        const gpu = this.host.gpu, font = this.host.font;
        if (!gpu || !font) return;
        const { w, h } = this.cell;
        if (w <= 0 || h <= 0) return;
        this.ensureRanges();

        const dev = gpu.device;
        if (this.gpuOwner !== dev) { this.releaseGpu(); this.gpuOwner = dev; }
        this.ubuf ??= dev.createBuffer({ label: '3d uniforms', size: 192, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        this.lutBuf ??= dev.createBuffer({ label: '3d colormap', size: LUT_SIZE * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
        if (this.uploadedLut !== this.lut) {
            this.uploadedLut = this.lut;
            const rgba = new Float32Array(LUT_SIZE * 4);
            for (let i = 0; i < LUT_SIZE; i++) rgba.set(this.lut.subarray(i * 3, i * 3 + 3), i * 4);
            dev.queue.writeBuffer(this.lutBuf, 0, rgba);
        }

        const view: ViewState3D = {
            gpu, camera: this.ubuf, lut: this.lutBuf,
            mid: this.rng.map(([lo, hi]) => (lo + hi) / 2),
            // Data units per box unit, so that the shaders work in the shaped box.
            half: this.rng.map(([lo, hi], k) => (hi - lo) / 2 / this.shape[k]! || 1),
            cLo: this.cRange[0], cHi: this.cRange[1],
            panel: this.host.opts.style.background.panelColor,
        };
        for (const a of this.artists) a.prepare(view);
        this.updateCaps();
        for (const cap of this.caps.values()) cap.prepare(view);

        this.writeUniforms(dev, w, h);
        this.buildDecoration(dev, font, w, h);
    }

    private writeUniforms(dev: GPUDevice, w: number, h: number): void {
        const { r, u, c } = this.basis();
        const { persp, dist, near } = this.lens();
        const scale = this.pxPerUnit();
        const [cx, cy] = this.screenCentre();
        const tx = 2 * cx / w - 1, ty = 1 - 2 * cy / h;
        const kx = 2 * scale * (persp ? dist : 1) / w, ky = 2 * scale * (persp ? dist : 1) / h;
        // Clip w is the distance in front of the camera (1 for the orthographic projection).
        const rw = persp ? [-c[0], -c[1], -c[2], dist] : [0, 0, 0, 1];
        const far = dist + FAR_MARGIN, a = far / (far - near);
        const kz = -1 / (2 * DEPTH_RADIUS);
        const rows = [
            [kx * r[0] + tx * rw[0]!, kx * r[1] + tx * rw[1]!, kx * r[2] + tx * rw[2]!, tx * rw[3]!],
            [ky * u[0] + ty * rw[0]!, ky * u[1] + ty * rw[1]!, ky * u[2] + ty * rw[2]!, ty * rw[3]!],
            persp ? [a * rw[0]!, a * rw[1]!, a * rw[2]!, a * (rw[3]! - near)]
                : [kz * c[0], kz * c[1], kz * c[2], 0.5],
            rw,
        ];
        const f = new Float32Array(48);
        for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) f[col * 4 + row] = rows[row]![col]!;
        f.set([r[0], r[1], r[2], 0, u[0], u[1], u[2], 0, c[0], c[1], c[2], 0], 16);
        f.set([0.012 / (2 * DEPTH_RADIUS), scale, 0, 0, w, h, 0, 0], 28);
        f.set(this.shape.map(s => s + 0.0005), 36);
        f.set([persp ? 1 : 0, near, a, 0.012], 40);
        f.set([c[0] * dist, c[1] * dist, c[2] * dist, 0], 44);
        dev.queue.writeBuffer(this.ubuf!, 0, f);
    }

    /** Back walls, grid, box, tick labels, axis labels, title and colorbar — all in screen space. */
    private buildDecoration(dev: GPUDevice, font: NonNullable<FigureHost['font']>, w: number, h: number): void {
        const o = this.host.opts, style = o.style, fs = o.fontSize;
        const [tr, tg, tb] = style.axisColor;
        const [br, bg, bb] = style.borderColor;
        const cx = (px: number) => px * 2 / w - 1, cy = (py: number) => 1 - py * 2 / h;
        const proj = this.projector();
        const { c } = this.basis();

        const back: number[] = [], grid: number[] = [], edges: number[] = [], front: number[] = [];
        const tri = (out: number[], a: [number, number], b: [number, number], d: [number, number], rgb: V3 | number[]) => {
            for (const p of [a, b, d]) out.push(cx(p[0]), cy(p[1]), rgb[0]!, rgb[1]!, rgb[2]!);
        };
        const thick = (out: number[], a: [number, number], b: [number, number], width: number, rgb: V3) => {
            const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
            const nx = -dy / len * width / 2, ny = dx / len * width / 2;
            const p0: [number, number] = [a[0] + nx, a[1] + ny], p1: [number, number] = [a[0] - nx, a[1] - ny];
            const p2: [number, number] = [b[0] - nx, b[1] - ny], p3: [number, number] = [b[0] + nx, b[1] + ny];
            tri(out, p0, p1, p2, rgb); tri(out, p0, p2, p3, rgb);
        };

        const norm = (k: number, v: number) => { const [lo, hi] = this.rng[k]!; return (v - (lo + hi) / 2) / ((hi - lo) / 2 || 1); };
        const ticksN = [0, 1, 2].map(k => this.tickVals[k]!.map(v => norm(k, v)));
        const at = (k: number, t: number, a: number, b: number): V3 => k === 0 ? [t, a, b] : k === 1 ? [a, t, b] : [a, b, t];

        // Back walls: the faces whose outward normal points away from the camera.
        const wall = [0, 1, 2].map(k => c[k]! >= 0 ? -1 : 1);
        const [pr, pg, pb] = style.background.panelColor;
        for (let k = 0; k < 3; k++) {
            const p = (a: number, b: number): [number, number] => {
                const v: number[] = [0, 0, 0]; v[k] = wall[k]!;
                const o1 = (k + 1) % 3, o2 = (k + 2) % 3; v[o1] = a; v[o2] = b;
                return proj(v as unknown as V3);
            };
            tri(back, p(-1, -1), p(1, -1), p(1, 1), [pr, pg, pb]);
            tri(back, p(-1, -1), p(1, 1), p(-1, 1), [pr, pg, pb]);
        }
        if (this.gridOn3) {
            const [gr, gg, gb] = style.grid.color;
            for (let k = 0; k < 3; k++) {
                const o1 = (k + 1) % 3, o2 = (k + 2) % 3;
                const pt = (a: number, b: number): [number, number] => {
                    const v: number[] = [0, 0, 0]; v[k] = wall[k]!; v[o1] = a; v[o2] = b;
                    return proj(v as unknown as V3);
                };
                for (const t of ticksN[o1]!) { const p = pt(t, -1), q = pt(t, 1); grid.push(cx(p[0]), cy(p[1]), gr, gg, gb, cx(q[0]), cy(q[1]), gr, gg, gb); }
                for (const t of ticksN[o2]!) { const p = pt(-1, t), q = pt(1, t); grid.push(cx(p[0]), cy(p[1]), gr, gg, gb, cx(q[0]), cy(q[1]), gr, gg, gb); }
            }
        }

        // Box edges
        const border: V3 = [br, bg, bb];
        const bw = Math.max(1, style.borderWidth);
        for (let i = 0; i < 8; i++) for (let bit = 1; bit < 8; bit <<= 1) {
            if (i & bit) continue;
            const corner = (n: number): V3 => [n & 1 ? 1 : -1, n & 2 ? 1 : -1, n & 4 ? 1 : -1];
            thick(edges, proj(corner(i)), proj(corner(i | bit)), bw, border);
        }

        // Axis edges: x and y along the lowest edges on screen, z along the left-most vertical edge.
        const center = proj([0, 0, 0]);
        const text: number[] = [];
        const capH = fs * 0.75;
        const drawAxis = (k: number, a: number, b: number) => {
            const p0 = proj(at(k, -1, a, b)), p1 = proj(at(k, 1, a, b));
            const mid: [number, number] = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2];
            const dx = p1[0] - p0[0], dy = p1[1] - p0[1], len = Math.hypot(dx, dy) || 1;
            let nx = -dy / len, ny = dx / len;
            if (nx * (mid[0] - center[0]) + ny * (mid[1] - center[1]) < 0) { nx = -nx; ny = -ny; }
            let maxExtent = 0;
            let last: [number, number] | null = null;
            this.tickVals[k]!.forEach((_, i) => {
                const p = proj(at(k, ticksN[k]![i]!, a, b));
                thick(front, p, [p[0] + nx * 5, p[1] + ny * 5], 1, border);
                const m = textMesh(this.tickText[k]![i]!, font, fs);
                const extent = 0.5 * (Math.abs(nx) * m.width + Math.abs(ny) * capH);
                maxExtent = Math.max(maxExtent, extent);
                const ctr: [number, number] = [p[0] + nx * (9 + extent), p[1] + ny * (9 + extent)];
                if (last && Math.hypot(ctr[0] - last[0], ctr[1] - last[1]) < Math.max(m.width, capH) + 6) return;
                last = ctr;
                pushText(text, m, ctr[0] - m.width / 2, ctr[1] + capH / 2, w, h, tr, tg, tb);
            });
            const name = k === 0 ? this.xlabelText : k === 1 ? this.ylabelText : this.zlabelText;
            if (name) {
                const m = textMesh(name, font, fs);
                const extent = 0.5 * (Math.abs(nx) * m.width + Math.abs(ny) * capH);
                const d = 16 + 2 * maxExtent + extent;
                pushText(text, m, mid[0] + nx * d - m.width / 2, mid[1] + ny * d + capH / 2, w, h, tr, tg, tb);
            }
            const e = this.exponents[k]!;
            if (e) {
                // Past the far end of the axis, on the side of the tick labels.
                const m = labelMesh(exponentLabel(e), font, fs, 'tex');
                const end = p1[1] < p0[1] || (k !== 2 && p1[0] > p0[0]) ? p1 : p0;
                const other = end === p1 ? p0 : p1;
                const ux = (end[0] - other[0]) / len, uy = (end[1] - other[1]) / len;
                const d = 14 + maxExtent;
                pushText(text, m, end[0] + nx * d + ux * (m.width / 2 + 8) - m.width / 2,
                    end[1] + ny * d + uy * (capH + 8) + capH / 2, w, h, tr, tg, tb);
            }
        };
        for (const k of [0, 1]) {
            let best: [number, number] = [-1, -1], bestY = -Infinity;
            for (const a of [-1, 1]) for (const b of [-1, 1]) {
                const y = (proj(at(k, -1, a, b))[1] + proj(at(k, 1, a, b))[1]) / 2;
                if (y > bestY) { bestY = y; best = [a, b]; }
            }
            drawAxis(k, best[0], best[1]);
        }
        let zBest: [number, number] = [-1, -1], zX = Infinity;
        for (const a of [-1, 1]) for (const b of [-1, 1]) {
            const x = proj([a, b, 0])[0];
            if (x < zX) { zX = x; zBest = [a, b]; }
        }
        drawAxis(2, zBest[0], zBest[1]);

        if (this.titleText) {
            const m = labelMesh(this.titleText, font, o.titleFontSize, this.interpreterOf('title'));
            const below = labelOverhang(m, o.titleFontSize).below;
            pushText(text, m, (this.pL + this.pR) / 2 - m.width / 2, this.pT - 4 - o.paddingTitleToPlot - below, w, h, tr, tg, tb);
        }
        if (this.colorbarOn) this.buildColorbar(front, text, font, w, h, cx, cy, thick);

        dev.queue.onSubmittedWorkDone; // keeps the reference for lint; no-op
        dev.queue.onSubmittedWorkDone; // keeps the reference for lint; no-op
        this.decoBack.write(dev, back, 5);
        this.decoGrid.write(dev, grid, 5);
        this.decoEdges.write(dev, edges, 5);
        this.decoFront.write(dev, front.concat(text), 5);
    }

    private colorbarX0(w: number): number {
        const { r } = this.basis();
        const [cxCenter] = this.screenCentre();
        return Math.min(cxCenter + this.pxPerUnit() * (Math.abs(r[0]) * this.shape[0] + Math.abs(r[1]) * this.shape[1]) + 48, w - this.host.opts.paddingRight - 60);
    }

    private buildColorbar(
        front: number[], text: number[], font: NonNullable<FigureHost['font']>, w: number, h: number,
        cx: (v: number) => number, cy: (v: number) => number,
        thick: (out: number[], a: [number, number], b: [number, number], width: number, rgb: V3) => void,
    ): void {
        const o = this.host.opts, style = o.style, fs = o.fontSize;
        const x0 = this.colorbarX0(w), x1 = x0 + 14;
        const y0 = this.pT + 8, y1 = this.pB - 8;
        const [lo, hi] = this.cRange;
        const strips = 64;
        const col = [0, 0, 0], col2 = [0, 0, 0];
        for (let k = 0; k < strips; k++) {
            const ta = y0 + (y1 - y0) * k / strips, tb = y0 + (y1 - y0) * (k + 1) / strips;
            lookup(this.lut, hi - (hi - lo) * k / strips, lo, hi, col, 0);
            lookup(this.lut, hi - (hi - lo) * (k + 1) / strips, lo, hi, col2, 0);
            const v = (x: number, y: number, c: number[]) => front.push(cx(x), cy(y), c[0]!, c[1]!, c[2]!);
            v(x0, ta, col); v(x1, ta, col); v(x1, tb, col2);
            v(x0, ta, col); v(x1, tb, col2); v(x0, tb, col2);
        }
        const border: V3 = style.borderColor;
        const corners: [number, number][] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
        for (let i = 0; i < 4; i++) thick(front, corners[i]!, corners[(i + 1) % 4]!, 1, border);
        const [tr, tg, tb] = style.axisColor;
        const capH = fs * 0.75;
        const e = axisExponent(lo, hi);
        if (e) pushText(text, labelMesh(exponentLabel(e), font, fs, 'tex'), x0, y0 - 6, w, h, tr, tg, tb);
        this.cbTicks.values.forEach(v => {
            const y = y1 - (v - lo) / (hi - lo) * (y1 - y0);
            thick(front, [x1, y], [x1 + 4, y], 1, border);
            const m = textMesh(formatScaledTick(v, this.cbTicks.step, e), font, fs);
            pushText(text, m, x1 + 8, y + capH / 2, w, h, tr, tg, tb);
        });
    }

    // =====================================================================
    // Drawing
    // =====================================================================

    private setCellViewport(pass: GPURenderPassEncoder, texW: number, texH: number): void {
        const s = this.host.texScale, c = this.cell;
        const vx = c.x * s, vy = c.y * s;
        pass.setViewport(vx, vy, Math.min(c.w * s, texW - vx), Math.min(c.h * s, texH - vy), 0, 1);
        const sx = Math.floor(vx), sy = Math.floor(vy);
        pass.setScissorRect(sx, sy, Math.min(texW, Math.ceil(vx + c.w * s)) - sx, Math.min(texH, Math.ceil(vy + c.h * s)) - sy);
    }

    /** Restricts drawing to the plot area, stopping short of the colorbar. */
    private clipToPlot(pass: GPURenderPassEncoder, texW: number, texH: number): void {
        const s = this.host.texScale, c = this.cell, m = 4;
        const right = this.colorbarOn ? Math.min(this.pR, this.colorbarX0(c.w) - 10) : this.pR;
        const x0 = Math.max(0, Math.floor((c.x + this.pL - m) * s)), y0 = Math.max(0, Math.floor((c.y + this.pT - m) * s));
        const x1 = Math.min(texW, Math.ceil((c.x + right + m) * s)), y1 = Math.min(texH, Math.ceil((c.y + this.pB + m) * s));
        pass.setScissorRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0));
    }

    /** Pass 1 (no depth): background walls, grid, box and text. */
    override encodeDraw(pass: GPURenderPassEncoder, texW: number, texH: number): void {
        const gpu = this.host.gpu;
        if (!gpu) return;
        this.setCellViewport(pass, texW, texH);
        const draw = (pl: GPURenderPipeline, buf: GrowBuffer) => {
            if (!buf.buffer || buf.count === 0) return;
            pass.setPipeline(pl); pass.setVertexBuffer(0, buf.buffer); pass.draw(buf.count);
        };
        this.clipToPlot(pass, texW, texH);
        draw(gpu.textPipeline, this.decoBack);
        draw(gpu.linePipeline, this.decoGrid);
        draw(gpu.textPipeline, this.decoEdges);
        this.setCellViewport(pass, texW, texH);
        draw(gpu.textPipeline, this.decoFront);
    }

    /** Pass 2 (depth-tested): surfaces, lines and markers. */
    override get hasDepthPass(): boolean { return true; }

    override encodeDraw3D(pass: GPURenderPassEncoder, texW: number, texH: number): void {
        const gpu = this.host.gpu;
        if (!gpu || this.cell.w <= 0 || this.cell.h <= 0) return;
        this.setCellViewport(pass, texW, texH);
        this.clipToPlot(pass, texW, texH);
        for (let phase = 0; phase < DRAW_PHASES; phase++) {
            for (const a of this.artists) a.encodeDraw(pass, gpu, phase);
            for (const cap of this.caps.values()) cap.encodeDraw(pass, gpu, phase);
        }
        // Translucent bodies last, farthest first.
        const { c } = this.basis();
        const depth = (b: Solid3D) => b.centre.reduce((sum, v, k) => {
            const [lo, hi] = this.rng[k]!;
            return sum + c[k]! * (v - (lo + hi) / 2) / ((hi - lo) / 2 || 1) * this.shape[k]!;
        }, 0);
        const boxes = this.artists.filter((a): a is Solid3D => a instanceof Solid3D && a.opacity < 1);
        for (const b of boxes.sort((a, b) => depth(a) - depth(b))) {
            b.encodeBlend(pass, gpu);
            this.caps.get(b)?.encodeBlend(pass, gpu);
        }
    }
}

// ---------------------------------------------------------------------------
// Property helpers
// ---------------------------------------------------------------------------

function propertyPairs(fn: string, rest: readonly unknown[]): [string, unknown][] {
    if (rest.length === 1 && typeof rest[0] === 'object' && rest[0] !== null && !Array.isArray(rest[0])) {
        return Object.entries(rest[0] as Record<string, unknown>);
    }
    if (rest.length % 2 !== 0) throw new Error(`${fn}: properties must be name/value pairs`);
    const out: [string, unknown][] = [];
    for (let i = 0; i < rest.length; i += 2) {
        if (typeof rest[i] !== 'string') throw new Error(`${fn}: property names must be strings`);
        out.push([rest[i] as string, rest[i + 1]]);
    }
    return out;
}

const rgbOf = (v: unknown): RGB => parseColor(v as string | number[]).slice(0, 3) as RGB;

function faceColorOf(v: unknown): FaceColor {
    if (v === 'flat' || v === 'interp' || v === 'none') return v;
    return rgbOf(v);
}

function edgeColorOf(v: unknown): EdgeColor {
    if (v === 'none' || v === 'flat') return v;
    if (v === 'interp') return 'flat';
    return rgbOf(v);
}
