/// <reference types="@webgpu/types" />
import { MarkerStyle } from "./styles.js";
import type { AxisData, LineStyle, MarkerShape, RGBA } from "./styles.js";
import type { Axes2D } from "./axes2d.js";
import { markerShapeOf } from "./plot-args.js";
import { Artist2D, DrawPhase } from "./artist.js";
import type { DataBounds, ViewState } from "./artist.js";
import type { GpuContext } from "./gpu-context.js";
import { DASH_PATTERNS, INFO_DISPATCH_ARGS, INFO_DRAW_ARGS, LineGpu, modeOf } from "./line-gpu.js";
import type { Stage } from "./line-gpu.js";
import { resolveMarker } from "./marker.js";

const MAX_DASHED_SEGS = 5_000;

export interface LineInit {
    color: RGBA;
    lineStyle: LineStyle;
    lineWidth: number;
    marker: MarkerStyle | null;
    displayName: string;
}

/**
 * Handle to one plotted series (MATLAB's Line object). Property setters trigger a redraw.
 * Created by Axes2D.plot(); do not construct directly.
 */
export class Line extends Artist2D {
    /** @internal numeric x (dates → ms, categories → index) */
    xs: Float64Array;
    /** @internal */
    ys: Float64Array;
    /** @internal true when xs is non-decreasing (enables O(log n) range culling) */
    sorted: boolean;
    /** @internal bumped whenever xs/ys change; GPU buffers are re-uploaded lazily */
    dataVersion = 0;

    private _color: RGBA;
    private _lineStyle: LineStyle;
    private _lineWidth: number;
    private _marker: MarkerStyle | null;
    private _displayName: string;
    private _visible = true;
    private deleted = false;
    private gpuRes: LineGpu | null = null;

    /** @internal */
    constructor(readonly axes: Axes2D, xs: Float64Array, ys: Float64Array, sorted: boolean, init: LineInit) {
        super();
        this.xs = xs; this.ys = ys; this.sorted = sorted;
        this._color = init.color;
        this._lineStyle = init.lineStyle;
        this._lineWidth = init.lineWidth;
        this._marker = init.marker;
        this._displayName = init.displayName;
    }

    get color(): RGBA { return this._color; }
    set color(v: RGBA) { this._color = v; this.touch(); }

    get lineStyle(): LineStyle { return this._lineStyle; }
    set lineStyle(v: LineStyle) { this._lineStyle = v; this.touch(); }

    get lineWidth(): number { return this._lineWidth; }
    set lineWidth(v: number) { this._lineWidth = v; this.touch(); }

    get visible(): boolean { return this._visible; }
    set visible(v: boolean) { this._visible = v; this.touch(); }

    get displayName(): string { return this._displayName; }
    set displayName(v: string) { this._displayName = v; this.touch(); }

    /** Marker style object, or null when the line has no markers. */
    get marker(): MarkerStyle | null { return this._marker; }
    set marker(v: MarkerStyle | MarkerShape | null) {
        this._marker = v === null || v === 'none' ? null
                     : typeof v === 'string' ? Object.assign(new MarkerStyle(), { shape: markerShapeOf(v) })
                     : v;
        this.touch();
    }

    get markerSize(): number { return this._marker?.size ?? 0; }
    set markerSize(v: number) { this.ensureMarker().size = v; this.touch(); }

    get markerFaceColor(): RGBA | null { return this._marker?.faceColor ?? null; }
    set markerFaceColor(v: RGBA | null) { this.ensureMarker().faceColor = v; this.touch(); }

    get markerEdgeColor(): RGBA | null { return this._marker?.edgeColor ?? null; }
    set markerEdgeColor(v: RGBA | null) { this.ensureMarker().edgeColor = v; this.touch(); }

    /** Numeric x values (Date → ms since epoch, category → index). */
    get xData(): Float64Array { return this.xs; }
    get yData(): Float64Array { return this.ys; }
    get length(): number { return this.xs.length; }

    /** Replaces the data of this line and recomputes automatic axis limits. */
    setData(x: AxisData | null, y: AxisData): void {
        if (this.deleted) throw new Error('Line has been deleted');
        this.axes._replaceData(this, x, y);
    }

    /** Removes the line from its axes. */
    delete(): void {
        if (this.deleted) return;
        this.deleted = true;
        this.axes._removeSeries(this);
    }

    bounds(): DataBounds | null {
        const { xs, ys } = this;
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        let minStepX = Infinity, minStepY = Infinity;
        for (let i = 0; i < xs.length; i++) {
            const x = xs[i]!, y = ys[i]!;
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            if (x < xMin) xMin = x; if (x > xMax) xMax = x;
            if (y < yMin) yMin = y; if (y > yMax) yMax = y;
            if (i > 0) {
                const dx = Math.abs(x - xs[i - 1]!), dy = Math.abs(y - ys[i - 1]!);
                if (dx > 1e-300 && dx < minStepX) minStepX = dx;
                if (dy > 1e-300 && dy < minStepY) minStepY = dy;
            }
        }
        return Number.isFinite(xMin) ? { xMin, xMax, yMin, yMax, minStepX, minStepY } : null;
    }

    private gpuFor(gpu: GpuContext, view: ViewState): LineGpu {
        const mode = modeOf(this._lineStyle);
        const hasMarker = !!this._marker && this._marker.shape !== 'none';
        let lg = this.gpuRes;
        if (!lg || lg.gpu !== gpu || !lg.matches(this.length, mode, hasMarker, view.viewBuf)) {
            lg?.destroy();
            lg = this.gpuRes = new LineGpu(gpu, this.length, mode, hasMarker, view.viewBuf);
        }
        if (lg.dataVersion !== this.dataVersion || lg.originVersion !== view.originVersion) {
            lg.upload(this.xs, this.ys, view.ox, view.oy);
            lg.dataVersion = this.dataVersion;
            lg.originVersion = view.originVersion;
        }
        return lg;
    }

    /** Writes the view-dependent inputs of csRange; the visible index range itself is decided on the GPU. */
    private writeRange(view: ViewState, st: Stage, cap: number, extra: 0 | 1, vertsPer: number, decim = false): void {
        const ab = new ArrayBuffer(32), u = new Uint32Array(ab);
        u[0] = cap; u[1] = this.sorted ? 1 : 0; u[2] = extra; u[3] = vertsPer; u[4] = this.length; u[5] = decim ? 1 : 0;
        view.gpu.device.queue.writeBuffer(st.rangeParam, 0, ab);
    }

    prepare(view: ViewState): void {
        const gpu = view.gpu, dev = gpu.device;
        const lg = this.gpuFor(gpu, view);
        if (!this._visible) return;

        const [dr, dg, db] = this._color;
        const alpha = this._color[3] ?? 1;

        if (lg.solid) {
            this.writeRange(view, lg.solid, lg.maxSegs, 0, 6, true);
            dev.queue.writeBuffer(lg.solid.param, 0, new Float32Array([this._lineWidth / 2, dr, dg, db, alpha]));
        }

        if (lg.dashed) {
            const pattern = DASH_PATTERNS[this._lineStyle] ?? [];
            this.writeRange(view, lg.dashed, MAX_DASHED_SEGS, 0, 0);
            const ab = new ArrayBuffer(80), f = new Float32Array(ab), u = new Uint32Array(ab);
            f[0] = this._lineWidth / 2; f[1] = dr; f[2] = dg; f[3] = db; f[4] = alpha;
            u[9] = gpu.maxDashQuads; u[10] = pattern.length;
            f.set(pattern, 12);
            dev.queue.writeBuffer(lg.dashed.param, 0, ab);
        }

        if (lg.marker && this._marker) {
            this.writeRange(view, lg.marker, lg.maxMarkers, 1, 6);
            const m = resolveMarker(this._marker, this._color);
            const ab = new ArrayBuffer(64), f = new Float32Array(ab), u = new Uint32Array(ab);
            f[0] = m.outerR; f[1] = m.innerR;
            f[2] = m.face[0]; f[3] = m.face[1]; f[4] = m.face[2]; f[5] = m.face[3];
            f[6] = m.edge[0]; f[7] = m.edge[1]; f[8] = m.edge[2];
            f[12] = m.edge[3];
            u[13] = m.shapeId;
            dev.queue.writeBuffer(lg.marker.param, 0, ab);
        }
    }

    encodeCompute(pass: GPUComputePassEncoder, gpu: GpuContext): void {
        const lg = this.gpuRes;
        if (!lg || !this._visible) return;
        const range = (st: Stage) => {
            pass.setPipeline(gpu.rangeComputePipeline);
            pass.setBindGroup(0, st.rangeBind);
            pass.dispatchWorkgroups(1);
        };
        if (lg.solid) {
            range(lg.solid);
            pass.setPipeline(gpu.solidComputePipeline);
            pass.setBindGroup(0, lg.solid.bind);
            pass.dispatchWorkgroupsIndirect(lg.solid.info, INFO_DISPATCH_ARGS);
        }
        if (lg.dashed) {
            range(lg.dashed);
            pass.setPipeline(gpu.dashedComputePipeline);
            pass.setBindGroup(0, lg.dashed.bind);
            pass.dispatchWorkgroups(1);
        }
        if (lg.marker) {
            range(lg.marker);
            pass.setPipeline(gpu.markerComputePipeline);
            pass.setBindGroup(0, lg.marker.bind);
            pass.dispatchWorkgroupsIndirect(lg.marker.info, INFO_DISPATCH_ARGS);
        }
    }

    encodeDraw(pass: GPURenderPassEncoder, gpu: GpuContext, phase: DrawPhase): void {
        const lg = this.gpuRes;
        if (!lg || !this._visible) return;
        if (phase === DrawPhase.Fill && lg.solid) {
            pass.setPipeline(gpu.seriesLinePipeline);
            pass.setVertexBuffer(0, lg.solid.out);
            pass.drawIndirect(lg.solid.info, INFO_DRAW_ARGS);
        } else if (phase === DrawPhase.Stroke && lg.dashed) {
            pass.setPipeline(gpu.seriesLinePipeline);
            pass.setVertexBuffer(0, lg.dashed.out);
            pass.drawIndirect(lg.dashed.args, 0);
        } else if (phase === DrawPhase.Marker && lg.marker) {
            pass.setPipeline(gpu.markerRenderPipeline);
            pass.setVertexBuffer(0, lg.marker.out);
            pass.drawIndirect(lg.marker.info, INFO_DRAW_ARGS);
        }
    }

    releaseGpu(): void {
        this.gpuRes?.destroy();
        this.gpuRes = null;
    }

    private ensureMarker(): MarkerStyle {
        return this._marker ??= new MarkerStyle();
    }

    private touch(): void { if (!this.deleted) this.axes._lineStyleChanged(); }
}
