/// <reference types="@webgpu/types" />
import type { Font } from "opentype.js";
import { Axes } from "./axes.js";
import type { FigureHost } from "./axes.js";
import { Axes3D } from "./axes3d.js";
import { Axes2D } from "./axes2d.js";
import { DEPTH_FORMAT } from "./gpu-3d.js";
import { GeoAxes } from "./geoaxes.js";
import { STENCIL_FORMAT } from "./map-gpu.js";
import { pushText } from "./font-utils.js";
import { labelMesh, labelOverhang } from "./labels.js";
import type { Interpreter } from "./labels.js";
import type { TextOptions } from "./axes.js";
import type { PdfPainter } from "./vector-export.js";
import { MSAA_SAMPLES } from "./gpu-context.js";
import type { GpuContext } from "./gpu-context.js";
import { GrowBuffer } from "./gpu-utils.js";
import { slotFromIndex, slotsEqual, slotsOverlap, solveLayout } from "./layout.js";
import type { GridSlot } from "./layout.js";
import type { PlotSeries, ResolvedOptions } from "./styles.js";
import type { Line } from "./line.js";

/**
 * Everything a figure is except the DOM: the axes tree, layout and GPU rendering into any texture view.
 * Subclasses (the browser Figure, future headless/offscreen hosts) provide the GPU context, the font,
 * the output target and the scheduling of renders.
 */
export abstract class FigureCore implements FigureHost {
    readonly opts: ResolvedOptions;
    font: Font | null = null;
    gpu: GpuContext | null = null;
    texScale = 2;

    protected _axes: Axes[] = [];
    protected current: Axes | null = null;
    protected active: Axes | null = null;
    protected tile: { rows: number; cols: number; next: number } | null = null;
    protected suptitle = '';
    private suptitleInterpreter: Interpreter | undefined;

    private readonly suptitleBuf = new GrowBuffer('suptitle');
    private target: { tex: GPUTexture; msaa: GPUTexture; depth: GPUTexture | null; stencil: GPUTexture | null; bind: GPUBindGroup; w: number; h: number } | null = null;

    constructor(opts: ResolvedOptions) { this.opts = opts; }

    abstract requestRender(): void;

    // =====================================================================
    // Axes management
    // =====================================================================

    get axes(): readonly Axes[] { return this._axes; }

    /** Current axes; creates a 1×1 subplot when the figure is empty. */
    gca(): Axes { return this.current ?? this.subplot(1, 1, 1); }

    /**
     * MATLAB subplot(m, n, p): selects (creating if needed) the p-th cell of an m×n grid.
     * `p` may be an array of indices; the axes then spans their bounding box.
     * Axes that overlap the new one are removed.
     */
    subplot(rows: number, cols: number, p: number | readonly number[]): Axes {
        const slot = slotFromIndex(rows, cols, p);
        const same = this._axes.find(a => slotsEqual(a.slot, slot));
        if (same) { same.slot = slot; this.current = same; return same; }
        for (const a of this._axes.filter(a => slotsOverlap(a.slot, slot))) this.removeAxes(a);
        return this.addAxes(slot);
    }

    /** Starts an m×n tiled layout (removes existing axes); fill it with nexttile(). */
    tiledlayout(rows: number, cols: number): this {
        slotFromIndex(rows, cols, 1);
        this.clf();
        this.tile = { rows, cols, next: 0 };
        return this;
    }

    /** Next free tile of the current tiledlayout (or an explicit 1-based index). */
    nexttile(p?: number | readonly number[]): Axes {
        const t = this.tile;
        if (!t) throw new Error('nexttile: call tiledlayout(rows, cols) first');
        if (p === undefined) {
            if (t.next >= t.rows * t.cols) throw new Error('nexttile: the layout is full');
            p = ++t.next;
        }
        return this.subplot(t.rows, t.cols, p);
    }

    protected addAxes(slot: GridSlot): Axes { return this.attach(new Axes2D(this, slot)); }

    protected attach<T extends Axes>(ax: T): T {
        this._axes.push(ax);
        this.current = ax;
        this.requestRender();
        return ax;
    }

    protected swap<T extends Axes>(old: Axes, next: T): T {
        this.removeAxes(old);
        return this.attach(next);
    }

    /** Current axes as 3-D axes; empty 2-D axes (or 2-D axes without hold) are replaced in place. */
    gca3(): Axes3D {
        const cur = this.current;
        if (cur instanceof Axes3D) return cur;
        if (!cur) return this.attach(new Axes3D(this, slotFromIndex(1, 1, 1)));
        if (cur.holding && cur.hasContent) {
            throw new Error('Cannot add a 3-D plot to 2-D axes with hold on; use subplot() for new axes');
        }
        return this.swap(cur, new Axes3D(this, cur.slot));
    }

    /** Current axes for 2-D plotting; 3-D axes without hold are replaced in place, as in MATLAB. */
    gca2d(): Axes2D {
        const cur = this.gca();
        if (cur instanceof Axes2D && !(cur instanceof GeoAxes)) return cur;
        if (cur.holding) {
            throw new Error(`Cannot plot 2-D data into ${cur instanceof GeoAxes ? 'map' : '3-D'} axes with hold on; use subplot() for new axes`);
        }
        return this.swap(cur, new Axes2D(this, cur.slot));
    }

    /** Current axes as map axes; other axes are replaced in place unless they hold data. */
    gcaGeo(): GeoAxes {
        const cur = this.current;
        if (cur instanceof GeoAxes) return cur;
        if (!cur) return this.attach(new GeoAxes(this, slotFromIndex(1, 1, 1)));
        if (cur.holding && cur.hasContent) {
            throw new Error('Cannot add a map to axes with hold on; use subplot() for new axes');
        }
        return this.swap(cur, new GeoAxes(this, cur.slot));
    }

    protected removeAxes(ax: Axes): void {
        ax.unlink();
        ax.releaseGpu();
        this._axes = this._axes.filter(a => a !== ax);
        if (this.current === ax) this.current = this._axes[this._axes.length - 1] ?? null;
        if (this.active === ax) this.active = null;
        this.requestRender();
    }

    /** Removes all axes and the figure title. */
    clf(): this {
        for (const a of [...this._axes]) this.removeAxes(a);
        this.suptitle = '';
        this.tile = null;
        this.requestRender();
        return this;
    }

    /** Title above all axes. */
    sgtitle(text: string, options?: TextOptions): this {
        this.suptitle = text; this.suptitleInterpreter = options?.interpreter; this.requestRender(); return this;
    }

    /** Synchronises pan/zoom of several axes ('x', 'y' or 'xy'). */
    linkaxes(axes: readonly Axes[], dim: 'x' | 'y' | 'xy' = 'xy'): this { Axes.link(axes, dim); return this; }

    // Shortcuts that act on the current axes
    plot(...args: unknown[]): Line[]            { return this.gca2d().plot(...args); }
    hold(state?: Parameters<Axes['hold']>[0]): this { this.gca().hold(state); return this; }
    title(text: string, options?: TextOptions): this { this.gca().title(text, options); return this; }
    xlabel(text: string, options?: TextOptions): this { this.gca().xlabel(text, options); return this; }
    ylabel(text: string, options?: TextOptions): this { this.gca().ylabel(text, options); return this; }
    legend(...a: Parameters<Axes['legend']>): this { this.gca().legend(...a); return this; }
    grid(state?: Parameters<Axes['grid']>[0]): this { this.gca().grid(state); return this; }
    axis(mode: Parameters<Axes['axis']>[0]): this   { this.gca().axis(mode); return this; }

    /** Replaces the content of the current axes with the given series. */
    setData(series: PlotSeries[]): void { this.gca2d().hold(false).plot(series); }

    /** The axes that toolbar actions work on: under the pointer, else the current one. */
    targetAxes(): Axes | null { return this.active ?? this.current ?? this._axes[0] ?? null; }

    // =====================================================================
    // GPU resources
    // =====================================================================

    /** Frees figure-owned GPU resources (axes buffers, render target). The GpuContext itself is not released. */
    protected releaseGpuResources(): void {
        for (const a of this._axes) a.releaseGpu();
        this.suptitleBuf.destroy();
        this.dropTarget();
    }

    private dropTarget(): void {
        this.target?.tex.destroy();
        this.target?.msaa.destroy();
        this.target?.depth?.destroy();
        this.target?.stencil?.destroy();
        this.target = null;
    }

    // =====================================================================
    // Rendering
    // =====================================================================

    /**
     * Renders the whole figure and blits it to `output` (any colour view of gpu.format).
     * `cw`×`ch` is the logical (CSS px) size; `texScale` the supersampling factor of the offscreen target.
     */
    protected renderTo(output: GPUTextureView, cw: number, ch: number, texScale: number): void {
        const gpu = this.gpu, font = this.font;
        if (!gpu || !font || cw === 0 || ch === 0) return;
        const dev = gpu.device;
        const o = this.opts, style = o.style;

        this.texScale = texScale;
        const tw = Math.max(1, Math.round(cw * texScale)), th = Math.max(1, Math.round(ch * texScale));
        const target = this.ensureTarget(gpu, tw, th);

        // Layout: measure every axes, then align panels on the grid
        const [cr, cg, cb] = style.axisColor;
        const heading = this.suptitleLabel();
        const over = heading ? labelOverhang(heading, o.titleFontSize) : { above: 0, below: 0 };
        const topMargin = heading ? o.titleFontSize * 0.75 + 16 + over.above + over.below : 0;
        for (const a of this._axes) a.updateTicks();
        const placed = solveLayout(
            { x: 0, y: topMargin, w: cw, h: Math.max(0, ch - topMargin) },
            this._axes.map(a => ({ slot: a.slot, insets: a.insets() })),
        );
        this._axes.forEach((a, i) => a.applyLayout(placed[i]!.cell, placed[i]!.plot));
        for (const a of this._axes) a.prepare();

        const suptitle: number[] = [];
        if (heading) {
            pushText(suptitle, heading, (cw - heading.width) / 2, 8 + o.titleFontSize * 0.75 + over.above, cw, ch, cr, cg, cb);
        }
        this.suptitleBuf.write(dev, suptitle, 5);

        const enc = dev.createCommandEncoder();
        const cp = enc.beginComputePass();
        for (const a of this._axes) a.encodeCompute(cp);
        cp.end();

        const [fr, fg, fb] = style.background.figureColor;
        const threeD = this._axes.filter(a => a.hasDepthPass);
        const clearValue = { r: fr, g: fg, b: fb, a: 1 };

        const maps = this._axes.filter(a => a.hasMapPass);
        if (maps.length > 0) {
            target.stencil ??= dev.createTexture({
                size: [tw, th], format: STENCIL_FORMAT, sampleCount: MSAA_SAMPLES,
                usage: GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const mp = enc.beginRenderPass({
                colorAttachments: [{ view: target.msaa.createView(), loadOp: 'clear', storeOp: 'store', clearValue }],
                depthStencilAttachment: {
                    view: target.stencil.createView(), stencilClearValue: 0, stencilLoadOp: 'clear', stencilStoreOp: 'discard',
                },
            });
            for (const a of maps) a.encodeMap(mp, tw, th);
            mp.end();
        }

        const color: GPURenderPassColorAttachment = {
            view: target.msaa.createView(), loadOp: maps.length > 0 ? 'load' : 'clear',
            storeOp: threeD.length > 0 ? 'store' : 'discard', clearValue,
        };
        if (threeD.length === 0) color.resolveTarget = target.tex.createView();
        const rp = enc.beginRenderPass({ colorAttachments: [color] });
        for (const a of this._axes) a.encodeDraw(rp, tw, th);
        if (this.suptitleBuf.buffer && this.suptitleBuf.count > 0) {
            rp.setViewport(0, 0, tw, th, 0, 1);
            rp.setScissorRect(0, 0, tw, th);
            rp.setPipeline(gpu.textPipeline);
            rp.setVertexBuffer(0, this.suptitleBuf.buffer);
            rp.draw(this.suptitleBuf.count);
        }
        rp.end();

        if (threeD.length > 0) {
            target.depth ??= dev.createTexture({
                size: [tw, th], format: DEPTH_FORMAT, sampleCount: MSAA_SAMPLES,
                usage: GPUTextureUsage.RENDER_ATTACHMENT,
            });
            const rp3 = enc.beginRenderPass({
                colorAttachments: [{
                    view: target.msaa.createView(), resolveTarget: target.tex.createView(), loadOp: 'load', storeOp: 'discard',
                }],
                depthStencilAttachment: {
                    view: target.depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard',
                },
            });
            for (const a of threeD) a.encodeDraw3D(rp3, tw, th);
            rp3.end();
        }

        const blit = enc.beginRenderPass({
            colorAttachments: [{
                view: output, loadOp: 'clear', storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
            }],
        });
        blit.setPipeline(gpu.blitPipeline);
        blit.setBindGroup(0, target.bind);
        blit.draw(6);
        blit.end();

        dev.queue.submit([enc.finish()]);
    }


    private suptitleLabel() {
        if (!this.suptitle || !this.font) return null;
        return labelMesh(this.suptitle, this.font, this.opts.titleFontSize, this.suptitleInterpreter ?? this.opts.interpreter);
    }

    /**
     * Paints the laid out figure (render it first) as vectors on a page of `cw`×`ch` CSS px.
     * Returns the axes that can only be exported as pictures.
     */
    protected paintVector(out: PdfPainter, cw: number, ch: number, picture: (ax: Axes) => void): void {
        const { style, titleFontSize: size } = this.opts;
        out.rect(0, 0, cw, ch, style.background.figureColor);
        for (const a of this._axes) {
            out.x = a.cell.x; out.y = a.cell.y;
            if (!a.paintVector(out)) picture(a);
        }
        out.x = 0; out.y = 0;
        const heading = this.suptitleLabel();
        if (heading) {
            out.text(
                { text: this.suptitle, size, interpreter: this.suptitleInterpreter ?? this.opts.interpreter },
                (cw - heading.width) / 2, 8 + size * 0.75 + labelOverhang(heading, size).above, style.axisColor,
            );
        }
    }

    private ensureTarget(gpu: GpuContext, w: number, h: number) {
        if (this.target && this.target.w === w && this.target.h === h) return this.target;
        this.dropTarget();
        const tex = gpu.device.createTexture({
            size: [w, h], format: gpu.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
        });
        const msaa = gpu.device.createTexture({
            size: [w, h], format: gpu.format, sampleCount: MSAA_SAMPLES,
            usage: GPUTextureUsage.RENDER_ATTACHMENT,
        });
        const bind = gpu.device.createBindGroup({
            layout: gpu.blitPipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: gpu.sampler },
                { binding: 1, resource: tex.createView() },
            ],
        });
        return (this.target = { tex, msaa, depth: null, stencil: null, bind, w, h });
    }


    /** Frees every resource of the axes tree; call from the subclass destructor. */
    protected destroyCore(): void {
        for (const a of this._axes) { a.unlink(); a.releaseGpu(); }
        this._axes = []; this.current = null; this.active = null;
        this.suptitleBuf.destroy();
        this.dropTarget();
    }
}
