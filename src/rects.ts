import { Artist2D, DrawPhase } from "./artist.js";
import type { DataBounds, ViewState } from "./artist.js";
import type { Axes2D } from "./axes2d.js";
import type { GpuContext } from "./gpu-context.js";
import { barSpan, checkBarWidth } from "./hist-args.js";
import type { VectorPainter } from "./painter.js";
import type { RGBA } from "./styles.js";

export interface Rect2D {
    x0: number; y0: number; x1: number; y1: number; color: RGBA;
    /** The x range a narrower histogram bar stands for: used for the axis limits and the data tip. */
    bin?: readonly [number, number];
}

interface GpuRes {
    gpu: GpuContext;
    viewBuf: GPUBuffer;
    originVersion: number;
    data: GPUBuffer;
    style: GPUBuffer;
    bind: GPUBindGroup;
}

/**
 * Handle to a set of filled rectangles: the bars of hist() (and, as Heatmap, the cells of
 * heatmap()). Call update() after changing `rects`.
 */
export class Rects2D extends Artist2D {
    readonly lineStyle = '-';
    readonly marker = null;
    private _visible = true;
    private _displayName = '';
    private deleted = false;
    private dirty = true;
    private res: GpuRes | null = null;

    /** @internal */
    constructor(
        readonly axes: Axes2D, public rects: Rect2D[],
        private _faceColor: RGBA, public edgeColor: RGBA | null, public lineWidth = 1,
    ) { super(); }

    get color(): RGBA { return this._faceColor; }
    set color(v: RGBA) { this._faceColor = v; for (const r of this.rects) r.color = v; this.update(); }

    /** The part of its bin every histogram bar covers, 0 < width <= 1. Heatmap cells have none. */
    get barWidth(): number {
        const r = this.rects.find(r => r.bin && r.bin[1] > r.bin[0]);
        return r ? (r.x1 - r.x0) / (r.bin![1] - r.bin![0]) : 1;
    }
    set barWidth(width: number) {
        checkBarWidth('BarWidth', width);
        for (const r of this.rects) if (r.bin) [r.x0, r.x1] = barSpan(r.bin[0], r.bin[1], width);
        this.update();
    }

    get visible(): boolean { return this._visible; }
    set visible(v: boolean) { this._visible = v; this.update(); }

    get displayName(): string { return this._displayName; }
    set displayName(v: string) { this._displayName = v; this.update(); }

    update(): void {
        if (this.deleted) return;
        this.dirty = true;
        this.axes._lineStyleChanged();
    }

    delete(): void {
        if (this.deleted) return;
        this.deleted = true;
        this.axes._removeSeries(this);
    }

    bounds(): DataBounds | null {
        let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
        let minStepX = Infinity, minStepY = Infinity;
        for (const r of this.rects) {
            xMin = Math.min(xMin, r.bin?.[0] ?? r.x0); xMax = Math.max(xMax, r.bin?.[1] ?? r.x1);
            yMin = Math.min(yMin, r.y0); yMax = Math.max(yMax, r.y1);
            if (r.x1 > r.x0) minStepX = Math.min(minStepX, r.x1 - r.x0);
            if (r.y1 > r.y0) minStepY = Math.min(minStepY, r.y1 - r.y0);
        }
        return Number.isFinite(xMin) ? { xMin, xMax, yMin, yMax, minStepX, minStepY } : null;
    }

    /** @internal The rectangle under a data position, with what the data tip says about it. */
    hit(x: number, y: number): { x: number; y: number; text: string } | null {
        const i = this._visible ? this.rects.findIndex(r => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) : -1;
        if (i < 0) return null;
        const r = this.rects[i]!;
        return { x: (r.x0 + r.x1) / 2, y: r.y1, text: this.describe(i) };
    }

    protected describe(i: number): string {
        const r = this.rects[i]!, f = (v: number) => parseFloat(v.toPrecision(6));
        return `bin: ${f(r.bin?.[0] ?? r.x0)} … ${f(r.bin?.[1] ?? r.x1)}\ncount: ${f(r.y1)}`;
    }

    prepare(view: ViewState): void {
        if (!this._visible) return;
        const { gpu, viewBuf, originVersion } = view;
        const dev = gpu.device;
        let res = this.res;
        if (this.dirty || !res || res.gpu !== gpu || res.viewBuf !== viewBuf || res.originVersion !== originVersion) {
            this.releaseGpu();
            this.dirty = false;
            const data = new Float32Array(Math.max(1, this.rects.length) * 8);
            this.rects.forEach((r, i) => data.set([
                r.x0 - view.ox, r.y0 - view.oy, r.x1 - view.ox, r.y1 - view.oy,
                r.color[0], r.color[1], r.color[2], r.color[3] ?? 1,
            ], i * 8));
            const buffer = dev.createBuffer({ label: 'rects', size: data.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
            dev.queue.writeBuffer(buffer, 0, data);
            const style = dev.createBuffer({ label: 'rect style', size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
            const bind = dev.createBindGroup({
                layout: gpu.rectPipeline.getBindGroupLayout(0),
                entries: [viewBuf, style, buffer].map((b, binding) => ({ binding, resource: { buffer: b } })),
            });
            res = this.res = { gpu, viewBuf, originVersion, data: buffer, style, bind };
        }
        const e = this.edgeColor;
        dev.queue.writeBuffer(res.style, 0, new Float32Array([
            e?.[0] ?? 0, e?.[1] ?? 0, e?.[2] ?? 0, e ? e[3] ?? 1 : 0, e ? this.lineWidth / 2 : 0,
        ]));
    }

    override encodeDraw(pass: GPURenderPassEncoder, gpu: GpuContext, phase: DrawPhase): void {
        if (!this._visible || !this.res || phase !== DrawPhase.Fill || !this.rects.length) return;
        pass.setPipeline(gpu.rectPipeline);
        pass.setBindGroup(0, this.res.bind);
        pass.draw(this.edgeColor && this.lineWidth > 0 ? 30 : 6, this.rects.length);
    }

    releaseGpu(): void {
        this.res?.data.destroy(); this.res?.style.destroy();
        this.res = null;
    }

    /** @internal Vector export. */
    paintVector(out: VectorPainter, toX: (v: number) => number, toY: (v: number) => number): void {
        if (!this._visible) return;
        for (const r of this.rects) {
            const x0 = toX(r.x0), x1 = toX(r.x1), y0 = toY(r.y1), y1 = toY(r.y0);
            out.rect(x0, y0, x1, y1, [r.color[0], r.color[1], r.color[2]]);
            if (this.edgeColor && this.lineWidth > 0) out.stroke([[x0, y0, x1, y0, x1, y1, x0, y1, x0, y0]], this.edgeColor, this.lineWidth);
        }
    }
}
