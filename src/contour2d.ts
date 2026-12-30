/// <reference types="@webgpu/types" />
import { Artist2D, DrawPhase } from "./artist.js";
import type { DataBounds, ViewState } from "./artist.js";
import type { Axes2D } from "./axes2d.js";
import { buildLut, lookup, LUT_SIZE } from "./colormap.js";
import type { ColormapName } from "./colormap.js";
import { contourSegments } from "./contour.js";
import type { Grid } from "./contour.js";
import { ContourMarch } from "./contour-gpu.js";
import type { GpuContext } from "./gpu-context.js";
import type { VectorPainter } from "./painter.js";
import type { RGB, RGBA } from "./styles.js";

/** Cells searched on each side of the mouse by the data tip. */
const TIP_CELLS = 32;

interface GpuRes {
    gpu: GpuContext;
    viewBuf: GPUBuffer;
    originVersion: number;
    grid: GPUBuffer;
    lut: GPUBuffer;
    style: GPUBuffer;
    march: ContourMarch;
    bind: GPUBindGroup;
}

/**
 * Handle to the contour lines of one grid (MATLAB's Contour object). Created by Axes2D.contour().
 * The segments are computed on the GPU; panning and zooming do not recompute them.
 */
export class Contour2D extends Artist2D {
    readonly lineStyle = '-';
    readonly marker = null;

    private readonly lut: Float32Array;
    private fixed: RGB | null;
    private _lineWidth: number;
    private _visible = true;
    private _displayName = '';
    private deleted = false;
    private cached: DataBounds | null | undefined;
    private res: GpuRes | null = null;

    /** @internal */
    constructor(
        readonly axes: Axes2D, private readonly data: Grid, readonly levels: readonly number[],
        cmap: ColormapName | readonly RGB[], color: RGB | null, lineWidth: number,
    ) {
        super();
        this.lut = buildLut(cmap);
        this.fixed = color;
        this._lineWidth = lineWidth;
    }

    /** The fixed colour, or the colour of the middle level (used by the legend). */
    get color(): RGBA {
        if (this.fixed) return [...this.fixed, 1];
        const rgb = [0, 0, 0];
        lookup(this.lut, this.levels[this.levels.length >> 1] ?? 0, this.levels[0] ?? 0, this.levels[this.levels.length - 1] ?? 1, rgb, 0);
        return [rgb[0]!, rgb[1]!, rgb[2]!, 1];
    }
    set color(v: RGB) { this.fixed = v; this.touch(); }

    get lineWidth(): number { return this._lineWidth; }
    set lineWidth(v: number) { this._lineWidth = v; this.touch(); }

    get visible(): boolean { return this._visible; }
    set visible(v: boolean) { this._visible = v; this.touch(); }

    get displayName(): string { return this._displayName; }
    set displayName(v: string) { this._displayName = v; this.touch(); }

    /** Removes the contour from its axes. */
    delete(): void {
        if (this.deleted) return;
        this.deleted = true;
        this.axes._removeSeries(this);
    }

    bounds(): DataBounds | null {
        if (this.cached !== undefined) return this.cached;
        const { x, y, z, rows, cols } = this.data;
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        let minStepX = Infinity, minStepY = Infinity;
        for (let i = 0; i < z.length; i++) {
            const px = x[i]!, py = y[i]!;
            if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(z[i]!)) continue;
            if (px < xMin) xMin = px; if (px > xMax) xMax = px;
            if (py < yMin) yMin = py; if (py > yMax) yMax = py;
            const dx = i % cols > 0 ? Math.abs(px - x[i - 1]!) : 0;
            const dy = i >= cols ? Math.abs(py - y[i - cols]!) : 0;
            if (dx > 1e-300 && dx < minStepX) minStepX = dx;
            if (dy > 1e-300 && dy < minStepY) minStepY = dy;
        }
        this.cached = rows > 1 && cols > 1 && Number.isFinite(xMin) ? { xMin, xMax, yMin, yMax, minStepX, minStepY } : null;
        return this.cached;
    }

    prepare(view: ViewState): void {
        if (!this._visible) return;
        let res = this.res;
        if (!res || res.gpu !== view.gpu || res.viewBuf !== view.viewBuf || res.originVersion !== view.originVersion) {
            this.releaseGpu();
            res = this.res = this.create(view);
        }
        const lo = this.levels[0] ?? 0, hi = this.levels[this.levels.length - 1] ?? 1;
        view.gpu.device.queue.writeBuffer(res.style, 0, new Float32Array([
            ...(this.fixed ?? [0, 0, 0]), this.fixed ? 1 : 0,
            this._lineWidth / 2, lo - this.originZ(), hi > lo ? 1 / (hi - lo) : 0, 0,
        ]));
    }

    /** @internal Vector export: the segments of every level, computed on the CPU. */
    paintVector(out: VectorPainter, toX: (v: number) => number, toY: (v: number) => number): void {
        if (!this._visible) return;
        const lo = this.levels[0] ?? 0, hi = this.levels[this.levels.length - 1] ?? 1;
        const rgb = [0, 0, 0];
        for (const level of this.levels) {
            const s = contourSegments(this.data, level);
            // Segments of neighbouring cells share end points: join them where they follow each other.
            const paths: number[][] = [];
            let path: number[] = [];
            for (let k = 0; k + 3 < s.length; k += 4) {
                const ax = toX(s[k]!), ay = toY(s[k + 1]!), bx = toX(s[k + 2]!), by = toY(s[k + 3]!);
                if (path.length && Math.abs(path[path.length - 2]! - ax) < 1e-6 && Math.abs(path[path.length - 1]! - ay) < 1e-6) {
                    path.push(bx, by);
                } else paths.push(path = [ax, ay, bx, by]);
            }
            if (this.fixed) out.stroke(paths, this.color, this._lineWidth);
            else {
                lookup(this.lut, level, lo, hi, rgb, 0);
                out.stroke(paths, [rgb[0]!, rgb[1]!, rgb[2]!, 1], this._lineWidth);
            }
        }
    }

    override encodeCompute(pass: GPUComputePassEncoder, _gpu: GpuContext): void {
        if (this._visible) this.res?.march.encode(pass);
    }

    override encodeDraw(pass: GPURenderPassEncoder, gpu: GpuContext, phase: DrawPhase): void {
        if (!this._visible || !this.res || phase !== DrawPhase.Fill) return;
        pass.setPipeline(gpu.contourPipelines.line2d);
        pass.setBindGroup(0, this.res.bind);
        pass.drawIndirect(this.res.march.args, 0);
    }

    releaseGpu(): void {
        const r = this.res;
        if (!r) return;
        r.grid.destroy(); r.lut.destroy(); r.style.destroy(); r.march.destroy();
        this.res = null;
    }

    /**
     * @internal Closest point of a contour line to the data position (mx, my), where one data unit is
     * (sx, sy) px. Searches only the cells around the mouse; needs a meshgrid-like grid.
     */
    nearest(mx: number, my: number, sx: number, sy: number, radius: number): { x: number; y: number; level: number; d2: number } | null {
        const { x, y, z, rows, cols } = this.data;
        if (!this._visible || rows < 2 || cols < 2) return null;
        const window = (n: number, at: (i: number) => number, v: number, r: number): [number, number] | null => {
            let first = -1, last = -1, mid = -1;
            for (let i = 0; i + 1 < n; i++) {
                const a = at(i), b = at(i + 1);
                if (Math.min(a, b) > v + r || Math.max(a, b) < v - r) continue;
                if (first < 0) first = i;
                last = i + 1;
                if (Math.min(a, b) <= v && v <= Math.max(a, b)) mid = i;
            }
            if (first < 0) return null;
            if (mid < 0) mid = (first + last) >> 1;
            return [Math.max(first, mid - TIP_CELLS), Math.min(last, mid + TIP_CELLS)];
        };
        const jr = window(cols, j => x[j]!, mx, radius / sx);
        const ir = window(rows, i => y[i * cols]!, my, radius / sy);
        if (!jr || !ir) return null;

        const w = jr[1] - jr[0] + 1, h = ir[1] - ir[0] + 1;
        const sub: Grid = { x: new Float64Array(w * h), y: new Float64Array(w * h), z: new Float64Array(w * h), rows: h, cols: w };
        for (let i = 0; i < h; i++) {
            const from = (ir[0] + i) * cols + jr[0];
            sub.x.set(x.subarray(from, from + w), i * w);
            sub.y.set(y.subarray(from, from + w), i * w);
            sub.z.set(z.subarray(from, from + w), i * w);
        }

        let best: { x: number; y: number; level: number; d2: number } | null = null;
        for (const level of this.levels) {
            const s = contourSegments(sub, level);
            for (let k = 0; k + 3 < s.length; k += 4) {
                const ax = (s[k]! - mx) * sx, ay = (s[k + 1]! - my) * sy;
                const dx = (s[k + 2]! - mx) * sx - ax, dy = (s[k + 3]! - my) * sy - ay;
                const len = dx * dx + dy * dy;
                const t = len > 0 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / len)) : 0;
                const px = ax + dx * t, py = ay + dy * t, d2 = px * px + py * py;
                if (d2 < (best?.d2 ?? radius * radius)) best = { x: mx + px / sx, y: my + py / sy, level, d2 };
            }
        }
        return best;
    }

    private originZ(): number {
        let lo = Infinity, hi = -Infinity;
        for (const v of this.levels) { if (v < lo) lo = v; if (v > hi) hi = v; }
        return lo <= hi ? (lo + hi) / 2 : 0;
    }

    /** Uploads the grid relative to the axes origin, so the segments match the View uniform. */
    private create(view: ViewState): GpuRes {
        const { gpu, viewBuf, ox, oy, originVersion } = view;
        const dev = gpu.device, { x, y, z, rows, cols } = this.data;
        const oz = this.originZ();
        const points = new Float32Array(z.length * 4);
        for (let i = 0; i < z.length; i++) {
            const px = x[i]!, py = y[i]!, pz = z[i]!;
            const ok = Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz);
            points[i * 4] = ok ? px - ox : 3e38;
            points[i * 4 + 1] = ok ? py - oy : 0;
            points[i * 4 + 2] = ok ? pz - oz : 0;
        }
        const limit = Math.min(dev.limits.maxStorageBufferBindingSize, dev.limits.maxBufferSize);
        if (points.byteLength > limit) throw new Error(`contour: ${points.byteLength} bytes exceed the GPU buffer limit of ${limit}`);
        const buffer = (label: string, size: number, usage: number) =>
            dev.createBuffer({ label, size: Math.max(16, size), usage: usage | GPUBufferUsage.COPY_DST });
        const grid = buffer('contour grid', points.byteLength, GPUBufferUsage.STORAGE);
        dev.queue.writeBuffer(grid, 0, points);
        const lut = buffer('contour colormap', LUT_SIZE * 16, GPUBufferUsage.STORAGE);
        const rgba = new Float32Array(LUT_SIZE * 4);
        for (let i = 0; i < LUT_SIZE; i++) rgba.set(this.lut.subarray(i * 3, i * 3 + 3), i * 4);
        dev.queue.writeBuffer(lut, 0, rgba);
        const style = buffer('contour style', 32, GPUBufferUsage.UNIFORM);

        const pipelines = gpu.contourPipelines;
        const march = new ContourMarch(dev, pipelines, grid, rows, cols, Float32Array.from(this.levels, l => l - oz));
        const bind = dev.createBindGroup({
            layout: pipelines.line2d.getBindGroupLayout(0),
            entries: [viewBuf, style, march.segments, lut].map((b, binding) => ({ binding, resource: { buffer: b } })),
        });
        return { gpu, viewBuf, originVersion, grid, lut, style, march, bind };
    }

    private touch(): void { if (!this.deleted) this.axes._lineStyleChanged(); }
}
