/// <reference types="@webgpu/types" />
import type { Font } from "opentype.js";
import type { GpuContext } from "./gpu-context.js";
import type { Line } from "./line.js";
import type { AxisData, ResolvedOptions } from "./styles.js";
import type { GridSlot, Insets, Rect } from "./layout.js";
import type { Interpreter } from "./labels.js";
import type { VectorPainter } from "./painter.js";

/** What an Axes needs from its owning Figure. */
export interface FigureHost {
    readonly opts: ResolvedOptions;
    readonly font: Font | null;
    readonly gpu: GpuContext | null;
    /** Framebuffer pixels per CSS pixel of the supersampled render target. */
    readonly texScale: number;
    requestRender(): void;
}

export type LegendLocation = 'northeast' | 'northwest' | 'southeast' | 'southwest';
export type HoldState = boolean | 'on' | 'off';
export interface TextOptions { interpreter?: Interpreter }
export interface LegendOptions extends TextOptions { location?: LegendLocation }

export interface ViewSnapshot { x0: number; x1: number; y0: number; y1: number }

/**
 * What every axes has, 2-D (Axes2D) or 3-D (Axes3D): a grid cell, titles, hold state, limits,
 * interaction and rendering hooks. Created through Figure.subplot() / Figure.gca().
 */
export abstract class Axes {
    protected _title = '';
    protected _xlabel = '';
    protected _ylabel = '';
    /** Interpreters given with a label; the others follow the figure option. */
    protected labelInterpreters: { title?: Interpreter; xlabel?: Interpreter; ylabel?: Interpreter; zlabel?: Interpreter; legend?: Interpreter } = {};
    protected xGroup: Set<Axes> | null = null;
    protected yGroup: Set<Axes> | null = null;

    /** Exponents fixed with tickExponent(); the other axes choose their own. */
    protected fixedExponents: { x?: number; y?: number; z?: number } = {};

    /** Grid cell in figure pixels. */
    cell: Rect = { x: 0, y: 0, w: 0, h: 0 };

    constructor(protected readonly fig: FigureHost, public slot: GridSlot) {}

    // =====================================================================
    // Titles
    // =====================================================================

    get titleText(): string { return this._title; }
    get xlabelText(): string { return this._xlabel; }
    get ylabelText(): string { return this._ylabel; }

    title(text: string, options?: TextOptions): this  { this._title  = text; return this.setLabelOptions('title', options); }
    xlabel(text: string, options?: TextOptions): this { this._xlabel = text; return this.setLabelOptions('xlabel', options); }
    ylabel(text: string, options?: TextOptions): this { this._ylabel = text; return this.setLabelOptions('ylabel', options); }

    /**
     * MATLAB's ax.XAxis.Exponent: tick labels are divided by 10^exponent and "×10^n" is written once
     * at the end of the axis. 0 keeps full numbers, 'auto' (default) decides from the limits.
     */
    tickExponent(axis: 'x' | 'y' | 'z', exponent: number | 'auto'): this {
        if (exponent === 'auto') delete this.fixedExponents[axis];
        else if (Number.isInteger(exponent)) this.fixedExponents[axis] = exponent;
        else throw new Error("tickExponent: the exponent must be an integer or 'auto'");
        this.fig.requestRender();
        return this;
    }

    protected setLabelOptions(kind: keyof Axes['labelInterpreters'], options?: TextOptions): this {
        if (options?.interpreter) this.labelInterpreters[kind] = options.interpreter;
        else delete this.labelInterpreters[kind];
        this.fig.requestRender();
        return this;
    }

    protected interpreterOf(kind: keyof Axes['labelInterpreters']): Interpreter {
        return this.labelInterpreters[kind] ?? this.fig.opts.interpreter;
    }

    // =====================================================================
    // Content, decorations and limits
    // =====================================================================

    /** 2-D series of these axes (empty for 3-D axes). */
    get lines(): readonly Line[] { return []; }
    /** True when there is plotted 2-D data that hold on has to keep. */
    get hasContent(): boolean { return this.lines.length > 0; }
    /** True after hold('on'). */
    abstract get holding(): boolean;
    abstract plot(...args: unknown[]): Line[];
    abstract scatter(x: AxisData, y: AxisData, ...rest: unknown[]): Line[];
    abstract hold(state?: HoldState): this;
    abstract cla(): this;
    /** Whether the legend is on. */
    get legendShown(): boolean { return false; }

    abstract grid(state?: HoldState): this;
    abstract legend(...args: Array<string | false | LegendOptions>): this;
    abstract axis(mode: 'equal' | 'auto' | 'tight'): this;

    abstract xlim(): [number, number];
    abstract xlim(range: readonly [number | Date, number | Date] | 'auto'): this;
    abstract xlim(range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this;
    abstract ylim(): [number, number];
    abstract ylim(range: readonly [number | Date, number | Date] | 'auto'): this;
    abstract ylim(range?: readonly [number | Date, number | Date] | 'auto'): [number, number] | this;

    // =====================================================================
    // Linking
    // =====================================================================

    /** Synchronises view limits of several axes ('x', 'y' or 'xy'). Only 2-D axes follow each other. */
    static link(axes: readonly Axes[], dim: 'x' | 'y' | 'xy' = 'xy'): void {
        if (axes.length < 2) return;
        if (dim.includes('x')) { const g = new Set(axes); for (const a of axes) a.xGroup = g; }
        if (dim.includes('y')) { const g = new Set(axes); for (const a of axes) a.yGroup = g; }
        axes[0]!.propagateView();
    }

    /** Detaches this axes from any link group. */
    unlink(): void {
        this.xGroup?.delete(this); this.yGroup?.delete(this);
        this.xGroup = null; this.yGroup = null;
    }

    /** Pushes this axes' view to its link groups. */
    protected propagateView(): void {}

    // =====================================================================
    // View and interaction (coordinates are CSS px relative to the figure canvas)
    // =====================================================================

    abstract resetView(): void;
    abstract getView(): ViewSnapshot;
    abstract setView(x0: number, x1: number, y0: number, y1: number): void;

    containsPx(px: number, py: number): boolean {
        const c = this.cell;
        return px >= c.x && px < c.x + c.w && py >= c.y && py < c.y + c.h;
    }

    /** Plot area in figure px. */
    abstract plotRectPx(): Rect;
    abstract pxToData(px: number, py: number): { x: number; y: number };
    abstract zoomAround(dataX: number, dataY: number, factor: number): void;
    abstract zoomCentered(factor: number): void;
    /** @internal Zoom by one step of the mouse wheel. */
    wheelZoom(dataX: number, dataY: number, factor: number): void { this.zoomAround(dataX, dataY, factor); }
    /** Zooms to a pixel rectangle (figure px). */
    abstract zoomToPx(x0: number, y0: number, x1: number, y1: number): void;
    abstract panFrom(snap: ViewSnapshot, dxPx: number, dyPx: number): void;
    /** Data point closest to the mouse with its screen position in figure px. */
    abstract nearest(mx: number, my: number): { x: number; y: number; text: string } | null;

    // =====================================================================
    // Layout and rendering (called by the Figure)
    // =====================================================================

    abstract updateTicks(): void;
    /** Space this axes needs around its plot area (CSS px). */
    abstract insets(): Insets;
    abstract applyLayout(cell: Rect, ins: Insets): void;
    /** Writes uniforms and builds CPU-side geometry. Requires updateTicks() and applyLayout() first. */
    abstract prepare(): void;
    abstract encodeCompute(pass: GPUComputePassEncoder): void;
    /** Draws into the shared supersampled target using a viewport/scissor on this axes' cell. */
    abstract encodeDraw(pass: GPURenderPassEncoder, texW: number, texH: number): void;
    /** True for axes with a map background, drawn in a stencil pass before the 2-D pass. */
    get hasMapPass(): boolean { return false; }
    encodeMap(_pass: GPURenderPassEncoder, _texW: number, _texH: number): void {}
    /** True for axes that need the extra depth-tested pass (encodeDraw3D) after the 2-D pass. */
    get hasDepthPass(): boolean { return false; }
    encodeDraw3D(_pass: GPURenderPassEncoder, _texW: number, _texH: number): void {}
    /** Paints the axes as vectors; false when it can only be exported as a picture. */
    paintVector(_out: VectorPainter): boolean { return false; }
    /** Releases every GPU resource (device change / destroy). */
    abstract releaseGpu(): void;
}
