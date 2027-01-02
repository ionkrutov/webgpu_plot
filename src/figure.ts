/// <reference types="@webgpu/types" />
import type { Font } from "opentype.js";
import type { Axes } from "./axes.js";
import { Axes3D } from "./axes3d.js";
import { FigureCore } from "./figure-core.js";
import { injectStyles } from "./dom-styles.js";
import { loadFont } from "./font.js";
import type { FontSource } from "./font.js";
import { GpuContext } from "./gpu-context.js";
import { enumerateAdapters } from "./gpu-utils.js";
import type { AdapterOption } from "./gpu-utils.js";
import { PdfPage } from "./pdf.js";
import { PdfPainter } from "./vector-export.js";
import { onLabelsChanged } from "./labels.js";
import type { FigureOptions, ResolvedOptions } from "./styles.js";

/** What dragging and hovering over 2-D axes do. */
export type InteractionMode = 'pan' | 'zoomRegion' | 'inspect';
export type ExportFormat = 'png' | 'jpeg' | 'pdf';

const ICONS = {
    home: `<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round">
        <polyline points="2,9 9,2.5 16,9"/><polyline points="4,8 4,15.5 14,15.5 14,8"/><polyline points="7.5,15.5 7.5,11 10.5,11 10.5,15.5"/></svg>`,
    zoomRegion: `<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
        <rect x="1" y="1" width="12" height="12" stroke-dasharray="3 2"/>
        <line x1="11" y1="11" x2="17" y2="17"/>
        <line x1="14" y1="17" x2="17" y2="17"/><line x1="17" y1="14" x2="17" y2="17"/></svg>`,
    inspect: `<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8">
        <circle cx="9" cy="9" r="4"/>
        <line x1="9" y1="1" x2="9" y2="5"/><line x1="9" y1="13" x2="9" y2="17"/>
        <line x1="1" y1="9" x2="5" y2="9"/><line x1="13" y1="9" x2="17" y2="9"/></svg>`,
    save: `<svg viewBox="0 0 18 18" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="9" y1="2" x2="9" y2="12"/><polyline points="5,8 9,13 13,8"/><line x1="2" y1="16" x2="16" y2="16"/></svg>`,
};

function cssLength(v: number | string): string { return typeof v === 'number' ? `${v}px` : v; }

/**
 * A figure window: one WebGPU canvas hosting one or more Axes laid out on a grid.
 * Create with Plotter.figure() or the MATLAB-style figure() function.
 */
export class Figure extends FigureCore {
    readonly windowEl: HTMLDivElement;
    readonly canvas: HTMLCanvasElement;
    /** Resolves when the GPU is initialised; rejects if WebGPU is unavailable. */
    readonly ready: Promise<void>;

    private readonly container: HTMLDivElement;
    private readonly zoomRectEl: HTMLDivElement;
    private readonly crosshairV: HTMLDivElement;
    private readonly crosshairH: HTMLDivElement;
    private readonly tooltip: HTMLDivElement;
    private readonly titleLabel: HTMLSpanElement | null = null;
    private readonly gpuSelect: HTMLSelectElement | null = null;
    private readonly btnZoomRegion: HTMLButtonElement | null = null;
    private readonly btnInspect: HTMLButtonElement | null = null;

    private readonly fontSource: FontSource;
    private readonly abort = new AbortController();
    private readonly resizeObserver: ResizeObserver;
    private canvasCtx: GPUCanvasContext | null = null;
    private adapters: AdapterOption[] = [];
    private currentAdapter: AdapterOption | null = null;
    private unsubLost: (() => void) | null = null;
    private readonly unsubLabels: () => void;

    private mode: InteractionMode = 'pan';
    private panDrag: { ax: Axes; snap: ReturnType<Axes['getView']>; x: number; y: number; pan: boolean; dolly: boolean; lastY: number } | null = null;
    private zoomDrag: { ax: Axes; x: number; y: number } | null = null;

    private rafId = 0;
    private destroyed = false;

    constructor(
        opts: ResolvedOptions, fontSource: FontSource,
        figOpts: FigureOptions = {}, container?: HTMLElement | string,
    ) {
        super(opts);
        injectStyles();
        this.fontSource = fontSource;

        const toolbar = figOpts.toolbar ?? true;
        this.windowEl = document.createElement('div');
        this.windowEl.className = toolbar ? 'wgp-window' : 'wgp-window wgp-embedded';
        const width = figOpts.width ?? (toolbar ? undefined : '100%');
        const height = figOpts.height ?? (toolbar ? undefined : '100%');
        if (width !== undefined) this.windowEl.style.width = cssLength(width);
        if (height !== undefined) this.windowEl.style.height = cssLength(height);

        this.container = document.createElement('div');
        this.container.className = 'wgp-canvas-container';
        this.canvas = document.createElement('canvas');
        this.canvas.className = 'wgp-canvas';
        this.canvas.style.touchAction = 'none';
        this.canvas.style.cursor = 'grab';
        // Focusable for the view keys of 3-D axes.
        this.canvas.tabIndex = 0;
        this.canvas.style.outline = 'none';
        this.zoomRectEl = this.div('wgp-zoom-rect');
        this.crosshairV = this.div('wgp-crosshair-v');
        this.crosshairH = this.div('wgp-crosshair-h');
        this.tooltip = this.div('wgp-tooltip');
        this.container.append(this.canvas, this.zoomRectEl, this.crosshairV, this.crosshairH, this.tooltip);

        if (toolbar) {
            const header = document.createElement('div');
            header.className = 'wgp-header';
            this.titleLabel = document.createElement('span');
            this.titleLabel.className = 'wgp-title';
            this.titleLabel.textContent = figOpts.name ?? figOpts.title ?? '';

            const bar = document.createElement('div');
            bar.className = 'wgp-toolbar';
            const mkBtn = (title: string, html: string, onClick: () => void): HTMLButtonElement => {
                const b = document.createElement('button');
                b.className = 'wgp-btn'; b.type = 'button'; b.title = title; b.innerHTML = html;
                b.addEventListener('click', onClick, { signal: this.abort.signal });
                return b;
            };
            const target = () => this.targetAxes();
            const btnIn  = mkBtn('Zoom In', '+', () => target()?.zoomCentered(1 / 1.5));
            const btnOut = mkBtn('Zoom Out', '&#8722;', () => target()?.zoomCentered(1.5));
            this.btnZoomRegion = mkBtn('Zoom Region', ICONS.zoomRegion, () => this.setMode(this.mode === 'zoomRegion' ? 'pan' : 'zoomRegion'));
            const btnHome = mkBtn('Reset View', ICONS.home, () => { for (const a of this._axes) a.resetView(); });
            this.btnInspect = mkBtn('Inspect Values', ICONS.inspect, () => this.setMode(this.mode === 'inspect' ? 'pan' : 'inspect'));

            this.gpuSelect = document.createElement('select');
            this.gpuSelect.className = 'wgp-select';
            this.gpuSelect.title = 'GPU Adapter';
            this.gpuSelect.addEventListener('change', () => {
                const opt = this.adapters[parseInt(this.gpuSelect!.value, 10)];
                if (opt) this.useAdapter(opt).catch(e => this.showError(e));
            }, { signal: this.abort.signal });

            const save = document.createElement('div');
            save.className = 'wgp-save';
            const menu = document.createElement('div');
            menu.className = 'wgp-save-menu';
            for (const fmt of ['png', 'jpeg', 'pdf'] as const) {
                const item = document.createElement('button');
                item.className = 'wgp-save-item'; item.type = 'button'; item.textContent = fmt.toUpperCase();
                item.addEventListener('click', e => {
                    e.stopPropagation();
                    menu.classList.remove('wgp-open');
                    this.download(fmt).catch(err => console.error(err));
                }, { signal: this.abort.signal });
                menu.appendChild(item);
            }
            const btnSave = mkBtn('Save as Image', ICONS.save, () => menu.classList.toggle('wgp-open'));
            btnSave.addEventListener('click', e => e.stopPropagation(), { signal: this.abort.signal });
            window.addEventListener('click', () => menu.classList.remove('wgp-open'), { signal: this.abort.signal });
            save.append(btnSave, menu);

            bar.append(btnIn, btnOut, this.btnZoomRegion, btnHome, this.btnInspect, save, this.gpuSelect);
            header.append(this.titleLabel, bar);
            this.windowEl.append(header);
        }
        this.windowEl.append(this.container);

        this.bindPointerEvents();
        this.resizeObserver = new ResizeObserver(() => this.requestRender());
        this.resizeObserver.observe(this.container);
        this.unsubLabels = onLabelsChanged(() => this.requestRender());

        const host = typeof container === 'string' ? document.querySelector(container) : container ?? document.body;
        if (!host) throw new Error(`Figure: container "${String(container)}" not found`);
        host.appendChild(this.windowEl);

        if (figOpts.title || figOpts.xlabel || figOpts.ylabel) {
            const ax = this.gca();
            if (figOpts.title)  ax.title(figOpts.title);
            if (figOpts.xlabel) ax.xlabel(figOpts.xlabel);
            if (figOpts.ylabel) ax.ylabel(figOpts.ylabel);
        }

        this.ready = this.init();
        this.ready.catch(e => this.showError(e));
    }

    private div(cls: string): HTMLDivElement {
        const d = document.createElement('div');
        d.className = cls;
        return d;
    }

    // =====================================================================
    // Axes management
    // =====================================================================


    // =====================================================================
    // GPU lifecycle
    // =====================================================================

    private async init(): Promise<void> {
        if (!navigator.gpu) throw new Error('WebGPU is not supported in this browser');
        const [font, adapters] = await Promise.all([loadFont(this.fontSource), enumerateAdapters()]);
        if (this.destroyed) return;
        this.font = font;
        this.adapters = adapters;
        if (adapters.length === 0) throw new Error('No GPUAdapter found');

        this.canvasCtx = this.canvas.getContext('webgpu');
        if (!this.canvasCtx) throw new Error('Could not obtain a WebGPU canvas context');

        if (this.gpuSelect) {
            adapters.forEach((a, i) => {
                const o = document.createElement('option');
                o.value = String(i); o.textContent = a.label;
                o.selected = a.powerPreference === this.opts.adapter?.powerPreference;
                this.gpuSelect!.appendChild(o);
            });
            this.gpuSelect.disabled = adapters.length <= 1;
        }
        await this.useAdapter(this.opts.adapter ?? adapters[0]!);
    }

    private async useAdapter(option: AdapterOption): Promise<void> {
        const ctx = await GpuContext.acquire(option);
        if (this.destroyed || !this.canvasCtx) { ctx.release(); return; }

        const old = this.gpu;
        this.releaseGpuResources();
        this.unsubLost?.();

        this.gpu = ctx;
        this.currentAdapter = option;
        this.unsubLost = ctx.onLost(() => this.onDeviceLost());
        this.canvasCtx.configure({ device: ctx.device, format: ctx.format, alphaMode: 'opaque' });
        old?.release();
        this.requestRender();
    }

    private onDeviceLost(): void {
        if (this.destroyed || !this.currentAdapter) return;
        this.gpu = null;
        this.releaseGpuResources();
        this.useAdapter(this.currentAdapter).catch(e => this.showError(e));
    }

    private showError(e: unknown): void {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(e);
        let box = this.container.querySelector('.wgp-error');
        if (!box) { box = this.div('wgp-error'); this.container.appendChild(box); }
        box.textContent = msg;
    }

    // =====================================================================
    // Rendering
    // =====================================================================

    /** Schedules a render on the next animation frame (coalesces multiple calls). */
    requestRender(): void {
        if (this.destroyed || this.rafId) return;
        this.rafId = requestAnimationFrame(() => { this.rafId = 0; this.render(); });
    }

    /** @deprecated use requestRender() */
    scheduleRender(): void { this.requestRender(); }

    render(): void {
        const gpu = this.gpu, ctx = this.canvasCtx;
        if (this.destroyed || !gpu || !this.font || !ctx) return;
        const cw = this.container.clientWidth, ch = this.container.clientHeight;
        if (cw === 0 || ch === 0) return;

        const dpr = window.devicePixelRatio || 1;
        const pw = Math.max(1, Math.round(cw * dpr)), ph = Math.max(1, Math.round(ch * dpr));
        if (this.canvas.width !== pw || this.canvas.height !== ph) { this.canvas.width = pw; this.canvas.height = ph; }
        this.renderTo(ctx.getCurrentTexture().createView(), cw, ch, Math.max(2, dpr));
    }

    // =====================================================================
    // Pointer interaction
    // =====================================================================

    get interactionMode(): InteractionMode { return this.mode; }

    /** Switches between panning, zooming a region and inspecting values, as the toolbar does. */
    setMode(mode: InteractionMode): void {
        this.mode = mode;
        this.btnZoomRegion?.classList.toggle('wgp-active', mode === 'zoomRegion');
        this.btnInspect?.classList.toggle('wgp-active', mode === 'inspect');
        this.hideInspector();
        this.canvas.style.cursor = mode === 'pan' ? 'grab' : 'crosshair';
    }

    private axesAt(x: number, y: number): Axes | null {
        for (let i = this._axes.length - 1; i >= 0; i--) if (this._axes[i]!.containsPx(x, y)) return this._axes[i]!;
        return null;
    }

    private bindPointerEvents(): void {
        const signal = this.abort.signal;
        const pos = (e: MouseEvent) => {
            const r = this.canvas.getBoundingClientRect();
            return { x: e.clientX - r.left, y: e.clientY - r.top };
        };
        const clampToPlot = (ax: Axes, x: number, y: number) => {
            const r = ax.plotRectPx();
            return { x: Math.min(Math.max(x, r.x), r.x + r.w), y: Math.min(Math.max(y, r.y), r.y + r.h) };
        };

        this.canvas.addEventListener('wheel', e => {
            e.preventDefault();
            const p = pos(e), ax = this.axesAt(p.x, p.y);
            if (!ax) return;
            this.active = ax;
            const d = ax.pxToData(p.x, p.y);
            ax.wheelZoom(d.x, d.y, e.deltaY > 0 ? 1.15 : 1 / 1.15);
        }, { passive: false, signal });

        this.canvas.addEventListener('contextmenu', e => {
            const p = pos(e);
            if (this.axesAt(p.x, p.y) instanceof Axes3D) e.preventDefault();
        }, { signal });

        this.canvas.addEventListener('pointerdown', e => {
            if (e.button > 2) return;
            const p = pos(e), ax = this.axesAt(p.x, p.y);
            // The right button only pans 3-D axes; the middle one needs their free camera.
            const free = ax instanceof Axes3D && ax.freeCamera;
            if (!ax || (e.button === 2 && !(ax instanceof Axes3D)) || (e.button === 1 && !free)) return;
            e.preventDefault();
            this.canvas.focus({ preventScroll: true });
            this.active = ax;
            if (this.mode === 'zoomRegion' && !(ax instanceof Axes3D)) {
                const s = clampToPlot(ax, p.x, p.y);
                this.zoomDrag = { ax, x: s.x, y: s.y };
                Object.assign(this.zoomRectEl.style, { left: `${s.x}px`, top: `${s.y}px`, width: '0px', height: '0px', display: 'block' });
            } else if (this.mode === 'pan' || ax instanceof Axes3D) {
                const dolly = free && (e.ctrlKey || e.metaKey);
                this.panDrag = { ax, snap: ax.getView(), x: p.x, y: p.y, pan: e.shiftKey || e.button === 2, dolly, lastY: p.y };
                this.canvas.style.cursor = 'grabbing';
            } else {
                return;
            }
            this.canvas.setPointerCapture(e.pointerId);
        }, { signal });

        this.canvas.addEventListener('pointermove', e => {
            const p = pos(e);
            if (this.zoomDrag) {
                const q = clampToPlot(this.zoomDrag.ax, p.x, p.y);
                Object.assign(this.zoomRectEl.style, {
                    left: `${Math.min(this.zoomDrag.x, q.x)}px`, top: `${Math.min(this.zoomDrag.y, q.y)}px`,
                    width: `${Math.abs(q.x - this.zoomDrag.x)}px`, height: `${Math.abs(q.y - this.zoomDrag.y)}px`,
                });
            } else if (this.panDrag) {
                const { ax, snap, x, y, pan } = this.panDrag;
                if (this.panDrag.dolly) {
                    // Ctrl-drag: up moves the camera closer.
                    ax.zoomCentered(Math.exp((p.y - this.panDrag.lastY) * 0.01));
                    this.panDrag.lastY = p.y;
                } else if (ax instanceof Axes3D) ax.dragFrom(snap, p.x - x, p.y - y, pan);
                else ax.panFrom(snap, p.x - x, p.y - y);
            } else {
                const ax = this.axesAt(p.x, p.y);
                if (ax) this.active = ax;
                if (this.mode === 'inspect') { if (ax) this.updateInspector(ax, p.x, p.y); else this.hideInspector(); }
            }
        }, { signal });

        const finish = (e: PointerEvent) => {
            if (this.zoomDrag) {
                const { ax, x, y } = this.zoomDrag;
                this.zoomDrag = null;
                this.zoomRectEl.style.display = 'none';
                const q = clampToPlot(ax, pos(e).x, pos(e).y);
                if (Math.abs(q.x - x) > 5 && Math.abs(q.y - y) > 5) ax.zoomToPx(x, y, q.x, q.y);
            }
            if (this.panDrag) {
                this.panDrag = null;
                this.canvas.style.cursor = 'grab';
            }
            if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
        };
        this.canvas.addEventListener('pointerup', finish, { signal });
        this.canvas.addEventListener('pointercancel', finish, { signal });
        this.canvas.addEventListener('pointerleave', () => { if (!this.panDrag && !this.zoomDrag) this.hideInspector(); }, { signal });
        // Blender's number keys: 1 front, 3 right, 7 top (with Shift or Ctrl the opposite side),
        // 5 perspective / orthographic, Home or . resets.
        this.canvas.addEventListener('keydown', e => {
            const ax = this.active;
            if (!(ax instanceof Axes3D) || !ax.freeCamera || e.altKey) return;
            const key = e.code.replace(/^(Digit|Numpad)/, '');
            const opposite = e.shiftKey || e.ctrlKey;
            if (key === '1') ax.standardView(opposite ? 'back' : 'front');
            else if (key === '3') ax.standardView(opposite ? 'left' : 'right');
            else if (key === '7') ax.standardView(opposite ? 'bottom' : 'top');
            else if (key === '5') ax.projection(ax.projection() === 'perspective' ? 'orthographic' : 'perspective');
            else if (key === 'Home' || key === 'Period' || key === 'Decimal') ax.resetView();
            else return;
            e.preventDefault();
        }, { signal });
        this.canvas.addEventListener('dblclick', e => {
            const p = pos(e);
            this.axesAt(p.x, p.y)?.resetView();
        }, { signal });
    }

    private hideInspector(): void {
        this.crosshairV.style.display = 'none';
        this.crosshairH.style.display = 'none';
        this.tooltip.style.display = 'none';
    }

    private updateInspector(ax: Axes, mx: number, my: number): void {
        const hit = ax.nearest(mx, my);
        if (!hit) { this.hideInspector(); return; }
        const c = ax.plotRectPx();
        Object.assign(this.crosshairV.style, { display: 'block', left: `${hit.x}px`, top: `${c.y}px`, height: `${c.h}px` });
        Object.assign(this.crosshairH.style, { display: 'block', top: `${hit.y}px`, left: `${c.x}px`, width: `${c.w}px` });

        const tip = this.tooltip;
        tip.textContent = hit.text;
        tip.style.display = 'block';
        let tx = mx + 14, ty = my - tip.offsetHeight - 6;
        if (tx + tip.offsetWidth > this.container.clientWidth - 4) tx = mx - tip.offsetWidth - 14;
        if (ty < 4) ty = my + 14;
        tip.style.left = `${Math.max(4, tx)}px`;
        tip.style.top = `${ty}px`;
    }

    // =====================================================================
    // Export
    // =====================================================================

    /** Renders the figure and returns it as an image Blob. */
    async toBlob(type: 'image/png' | 'image/jpeg' = 'image/png', quality = 0.92): Promise<Blob> {
        await this.ready;
        this.render();
        const off = document.createElement('canvas');
        off.width = this.canvas.width; off.height = this.canvas.height;
        // The WebGPU canvas must be read in the same task as the render that filled it.
        off.getContext('2d')!.drawImage(this.canvas, 0, 0);
        return new Promise((res, rej) => off.toBlob(b => b ? res(b) : rej(new Error('Image export failed')), type, quality));
    }

    /**
     * Renders the figure as a one-page PDF of the same size in CSS px. 2-D axes are vectors (text as
     * outlines); 3-D axes and maps are lossless pictures at `resolution` pixels per CSS px.
     */
    async toPdf(resolution = 3): Promise<Blob> {
        await this.ready;
        this.render();
        const gpu = this.gpu, ctx = this.canvasCtx, font = this.font;
        const cw = this.container.clientWidth, ch = this.container.clientHeight;
        if (!gpu || !ctx || !font || cw === 0 || ch === 0) throw new Error('PDF export: the figure is not visible');
        const page = new PdfPage(cw, ch);
        const pictures: Axes[] = [];
        this.paintVector(new PdfPainter(page, font), cw, ch, a => pictures.push(a));
        if (pictures.length) this.addPictures(page, pictures, cw, ch, resolution, gpu.device.limits.maxTextureDimension2D);
        return page.build();
    }

    private addPictures(page: PdfPage, axes: readonly Axes[], cw: number, ch: number, resolution: number, limit: number): void {
        const scale = Math.min(resolution, limit / cw, limit / ch);
        const off = document.createElement('canvas');
        off.width = Math.floor(cw * scale); off.height = Math.floor(ch * scale);
        const c2d = off.getContext('2d', { willReadFrequently: true })!;
        this.canvas.width = off.width; this.canvas.height = off.height;
        this.renderTo(this.canvasCtx!.getCurrentTexture().createView(), cw, ch, scale);
        // Same task as the render, see toBlob().
        c2d.drawImage(this.canvas, 0, 0);
        this.render();

        for (const a of axes) {
            const x0 = Math.round(a.cell.x * scale), y0 = Math.round(a.cell.y * scale);
            const w = Math.min(off.width, Math.round((a.cell.x + a.cell.w) * scale)) - x0;
            const h = Math.min(off.height, Math.round((a.cell.y + a.cell.h) * scale)) - y0;
            if (w <= 0 || h <= 0) continue;
            const rgba = c2d.getImageData(x0, y0, w, h).data;
            const rgb = new Uint8Array(w * h * 3);
            for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
                rgb[i] = rgba[j]!; rgb[i + 1] = rgba[j + 1]!; rgb[i + 2] = rgba[j + 2]!;
            }
            page.image(x0 / scale, y0 / scale, w / scale, h / scale, w, h, rgb);
        }
    }

    /** Saves the figure as PNG, JPEG or PDF through a browser download. */
    async download(format: ExportFormat = 'png', filename?: string): Promise<void> {
        let blob: Blob, ext: string;
        if (format === 'pdf') {
            blob = await this.toPdf();
            ext = 'pdf';
        } else {
            blob = await this.toBlob(format === 'png' ? 'image/png' : 'image/jpeg');
            ext = format === 'png' ? 'png' : 'jpg';
        }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = filename ?? `${this.titleLabel?.textContent || 'plot'}.${ext}`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
    }

    // =====================================================================
    // Teardown
    // =====================================================================

    get isDestroyed(): boolean { return this.destroyed; }

    /** Removes the figure from the DOM and frees all GPU resources and listeners. */
    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.abort.abort();
        this.resizeObserver.disconnect();
        this.unsubLabels();
        if (this.rafId) cancelAnimationFrame(this.rafId);
        this.unsubLost?.();
        this.destroyCore();
        this.canvasCtx?.unconfigure();
        this.gpu?.release();
        this.gpu = null;
        this.windowEl.remove();
    }
}
