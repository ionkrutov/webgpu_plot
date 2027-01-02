/// <reference types="@webgpu/types" />
import { SHAPE_IDS } from "./marker.js";
import { Artist, DrawPhase } from "./artist.js";
import { ContourMarch } from "./contour-gpu.js";
import type { GpuContext } from "./gpu-context.js";
import { ARC_BLOCK, ITEM_SIZE, POINT_GAP } from "./shaders3d.js";
import type { LineStyle, MarkerShape, RGB } from "./styles.js";

/** Receives change notifications from artists. */
export interface ArtistOwner { _artistChanged(): void }

/** What a 3-D artist needs from its axes for one frame. */
export interface ViewState3D {
    readonly gpu: GpuContext;
    /** Camera uniform and colormap buffer of the axes. */
    readonly camera: GPUBuffer;
    readonly lut: GPUBuffer;
    /** Visible limits per axis as centre and half-width: they map data into the plot box. */
    readonly mid: readonly number[];
    readonly half: readonly number[];
    readonly cLo: number; readonly cHi: number;
    /** Colour of hidden-line faces (mesh). */
    readonly panel: RGB;
}

export type Range = [number, number];

/** Finite extent of the data of one artist. */
export interface Extent3D { xyz: [Range, Range, Range]; c: Range }

export const emptyRange = (): Range => [Infinity, -Infinity];

export function extendRange(r: Range, values: ArrayLike<number>): Range {
    for (let i = 0; i < values.length; i++) {
        const v = values[i]!;
        if (Number.isFinite(v)) { if (v < r[0]) r[0] = v; if (v > r[1]) r[1] = v; }
    }
    return r;
}

const centre = (r: Range) => r[1] >= r[0] ? (r[0] + r[1]) / 2 : 0;

/** Data in the layout of the shaders, relative to `origin` to keep float32 precision. */
interface Upload {
    points: Float32Array<ArrayBuffer>;
    origin: [number, number, number];
    cOrigin: number;
    /** Marker size per point. */
    sizes?: Float32Array<ArrayBuffer> | undefined;
}

/** How the shaders draw an artist in the current frame (see the Item struct). */
export interface Style3D {
    rows?: number; cols?: number;
    topology?: 0 | 1 | 2;
    stroke: RGB | 'mapped';
    fill?: RGB; fillAlpha?: number; faceMode?: number;
    halfWidth?: number; dash?: readonly [number, number];
    markerSize?: number; shape?: MarkerShape; sizePerPoint?: boolean;
    /** Vertex count of faces and instance counts of lines and markers. */
    faces?: number; lines?: number; markers?: number;
    /** Boxes: skip the edges of faces that point away from the camera. */
    frontEdges?: boolean;
    /** A closed body: where it is cut open, the inside is drawn hatched. */
    solid?: boolean;
    /** A cut face: hatched from whichever side it is seen. */
    hatched?: boolean;
}

function storage(dev: GPUDevice, label: string, bytes: number, data?: Float32Array<ArrayBuffer>): GPUBuffer {
    const limit = Math.min(dev.limits.maxStorageBufferBindingSize, dev.limits.maxBufferSize);
    if (bytes > limit) throw new Error(`${label}: ${bytes} bytes exceed the GPU buffer limit of ${limit}`);
    const buf = dev.createBuffer({ label, size: Math.max(16, bytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    if (data && data.byteLength > 0) dev.queue.writeBuffer(buf, 0, data);
    return buf;
}

/** Packs coordinates and optional colour values into vec4f(x, y, z, c). */
function pack(
    x: Float64Array, y: Float64Array, z: Float64Array, c: Float64Array | null, ext: Extent3D,
): Upload {
    const origin: [number, number, number] = [centre(ext.xyz[0]), centre(ext.xyz[1]), centre(ext.xyz[2])];
    const cOrigin = centre(ext.c);
    const points = new Float32Array(x.length * 4);
    for (let i = 0; i < x.length; i++) {
        const px = x[i]!, py = y[i]!, pz = z[i]!, pc = c ? c[i]! : 0;
        const ok = Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz);
        points[i * 4]     = ok ? px - origin[0] : POINT_GAP;
        points[i * 4 + 1] = ok ? py - origin[1] : 0;
        points[i * 4 + 2] = ok ? pz - origin[2] : 0;
        points[i * 4 + 3] = Number.isFinite(pc) ? pc - cOrigin : -POINT_GAP;
    }
    return { points, origin, cOrigin };
}

/**
 * Something drawn by an Axes3D. The data is uploaded once; panning, zooming and recolouring
 * only rewrite a small uniform. Change a property, then call invalidate() to redraw.
 */
export abstract class Artist3D extends Artist<ViewState3D> {
    visible = true;
    /** Face opacity; faces below 1 are drawn by encodeBlend() after everything opaque. */
    get opacity(): number { return 1; }
    /** @internal */ owner: ArtistOwner | null = null;
    /** Call after changing the data or a property. */
    invalidate(): void {
        this.cached = null;
        this.stale = true;
        this.owner?._artistChanged();
    }

    private cached: Extent3D | null = null;
    private stale = true;
    private upload: Upload | null = null;
    private style3: Style3D | null = null;
    private item: GPUBuffer | null = null;
    protected points: GPUBuffer | null = null;
    private extra: GPUBuffer | null = null;
    private bind: GPUBindGroup | null = null;
    private bound: [GPUBuffer, GPUBuffer] | null = null;
    private arcBind: GPUBindGroup | null = null;
    /** Normalisation the arc lengths were computed for. */
    private arcKey = '';
    private arcPending = false;

    /** Data extent for the automatic axis and colour limits; cached until invalidate(). */
    extent(): Extent3D { return this.cached ??= this.measure(); }

    protected abstract measure(): Extent3D;
    protected abstract pack(ext: Extent3D): Upload;
    protected abstract style(view: ViewState3D): Style3D;

    /** Buffer the vertex shaders read points from. */
    protected renderPoints(): GPUBuffer { return this.points!; }

    override prepare(view: ViewState3D): void {
        if (!this.visible) return;
        const dev = view.gpu.device;
        if (this.stale || !this.points) {
            this.stale = false;
            this.releaseData();
            this.upload = this.pack(this.extent());
            const n = this.upload.points.length / 4;
            this.points = storage(dev, '3d points', this.upload.points.byteLength, this.upload.points);
            // Sizes of a scatter, or room for the arc lengths (points, then blocks) of a dashed line.
            this.extra = storage(dev, '3d extra', (n + Math.ceil(n / ARC_BLOCK)) * 4, this.upload.sizes);
            this.createData(view.gpu, n);
        }
        const up = this.upload!;
        const st = this.style3 = this.style(view);

        const k = view.half.map(h => 1 / h), off = view.mid.map((m, i) => m - up.origin[i]!);
        const f = new Float32Array(ITEM_SIZE / 4), u = new Uint32Array(f.buffer);
        f.set([k[0]!, k[1]!, k[2]!], 0);
        f.set([off[0]!, off[1]!, off[2]!], 4);
        if (st.stroke !== 'mapped') f.set(st.stroke, 8);
        f.set([...(st.fill ?? [0, 0, 0]), st.fillAlpha ?? 1], 12);
        f.set([view.cLo - up.cOrigin, view.cHi > view.cLo ? 1 / (view.cHi - view.cLo) : 0], 16);
        const [dash, gapPx] = st.dash ?? [0, 0];
        f.set([st.halfWidth ?? 0, dash, gapPx, st.markerSize ?? 0], 20);
        u.set([st.rows ?? up.points.length / 4, st.cols ?? 0, st.topology ?? 0, st.stroke === 'mapped' ? 1 : 0], 24);
        u.set([st.faceMode ?? 0, SHAPE_IDS[st.shape ?? 'o'] ?? 0, st.sizePerPoint ? 1 : 0, (st.frontEdges ? 1 : 0) | (st.solid ? 2 : 0) | (st.hatched ? 4 : 0)], 28);
        this.item ??= dev.createBuffer({ label: '3d item', size: ITEM_SIZE, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        dev.queue.writeBuffer(this.item, 0, f);

        if (!this.bind || this.bound?.[0] !== view.camera || this.bound[1] !== view.lut) {
            this.bound = [view.camera, view.lut];
            this.bind = dev.createBindGroup({
                layout: view.gpu.pipelines3d.layout,
                entries: [view.camera, this.item, this.renderPoints(), view.lut, this.extra!]
                    .map((buffer, binding) => ({ binding, resource: { buffer } })),
            });
        }

        if (dash > 0 && st.lines) {
            const key = `${k.join()}|${off.join()}`;
            if (key !== this.arcKey) { this.arcKey = key; this.arcPending = true; }
        }
    }

    override encodeCompute(pass: GPUComputePassEncoder, gpu: GpuContext): void {
        if (!this.arcPending || !this.points) return;
        this.arcPending = false;
        const { arc, arcLayout } = gpu.pipelines3d;
        this.arcBind ??= gpu.device.createBindGroup({
            layout: arcLayout,
            entries: [
                { binding: 1, resource: { buffer: this.item! } },
                { binding: 2, resource: { buffer: this.points } },
                { binding: 4, resource: { buffer: this.extra! } },
            ],
        });
        pass.setBindGroup(0, this.arcBind);
        const groups = Math.ceil(this.points.size / 16 / ARC_BLOCK / 64);
        pass.setPipeline(arc.blocks);
        pass.dispatchWorkgroups(groups);
        pass.setPipeline(arc.starts);
        pass.dispatchWorkgroups(1);
        pass.setPipeline(arc.add);
        pass.dispatchWorkgroups(groups);
    }

    override encodeDraw(pass: GPURenderPassEncoder, gpu: GpuContext, phase: DrawPhase): void {
        const st = this.style3;
        if (!this.visible || !this.bind || !st) return;
        const p = gpu.pipelines3d;
        const count = phase === DrawPhase.Fill ? st.faces : phase === DrawPhase.Stroke ? st.lines : st.markers;
        if (!count || (phase === DrawPhase.Fill && this.opacity < 1)) return;
        pass.setPipeline(phase === DrawPhase.Fill ? p.tri : phase === DrawPhase.Stroke ? p.line : p.marker);
        pass.setBindGroup(0, this.bind);
        // Faces are plain vertices; lines and markers are instanced quads.
        if (phase === DrawPhase.Fill) pass.draw(count);
        else if (phase === DrawPhase.Stroke) this.drawLines(pass, count);
        else pass.draw(6, count);
    }

    protected drawLines(pass: GPURenderPassEncoder, count: number): void { pass.draw(6, count); }

    /** Translucent faces. Only the near side is drawn, so that a body looks solid, not like a shell. */
    encodeBlend(pass: GPURenderPassEncoder, gpu: GpuContext): void {
        const st = this.style3, opacity = this.opacity;
        if (!this.visible || !this.bind || !st?.faces || opacity >= 1 || opacity <= 0) return;
        pass.setBindGroup(0, this.bind);
        pass.setPipeline(gpu.pipelines3d.blend);
        pass.draw(st.faces);
    }

    /** Extra GPU resources of a subclass, created after the points are uploaded. */
    protected createData(_gpu: GpuContext, _points: number): void {}

    protected releaseData(): void {
        this.points?.destroy(); this.extra?.destroy();
        this.points = null; this.extra = null;
        this.bind = null; this.arcBind = null; this.arcKey = ''; this.arcPending = false;
    }

    override releaseGpu(): void {
        this.releaseData();
        this.item?.destroy();
        this.item = null; this.bound = null; this.style3 = null; this.upload = null;
        this.stale = true;
    }
}

const xyzExtent = (x: Float64Array, y: Float64Array, z: Float64Array): [Range, Range, Range] =>
    [extendRange(emptyRange(), x), extendRange(emptyRange(), y), extendRange(emptyRange(), z)];

/** On/off lengths in px; 0 means solid. */
const DASH: Record<string, [number, number]> = { '-': [0, 0], '--': [8, 6], ':': [2, 4], '-.': [8, 6] };

export class Line3D extends Artist3D {
    color: RGB = [0, 0.447, 0.741];
    lineStyle: LineStyle = '-';
    lineWidth = 1;
    marker: MarkerShape = 'none';
    markerSize = 6;
    markerFaceColor: RGB | 'none' | 'auto' = 'none';
    displayName = '';
    constructor(public x: Float64Array, public y: Float64Array, public z: Float64Array) { super(); }

    protected override measure(): Extent3D { return { xyz: xyzExtent(this.x, this.y, this.z), c: emptyRange() }; }
    protected override pack(ext: Extent3D): Upload { return pack(this.x, this.y, this.z, null, ext); }
    protected override style(): Style3D {
        const n = this.x.length;
        const face = this.markerFaceColor === 'none' ? null : this.markerFaceColor === 'auto' ? this.color : this.markerFaceColor;
        return {
            stroke: this.color,
            fill: face ?? [0, 0, 0], fillAlpha: face ? 1 : 0,
            halfWidth: this.lineWidth / 2, dash: DASH[this.lineStyle] ?? [0, 0],
            markerSize: this.markerSize, shape: this.marker,
            lines: this.lineStyle !== 'none' && this.lineWidth > 0 ? Math.max(0, n - 1) : 0,
            markers: this.marker !== 'none' ? n : 0,
        };
    }
}

export class Scatter3D extends Artist3D {
    /** Marker diameter in px: one value or one per point. */
    size: number | Float64Array = 6;
    /** One RGB colour, or one value per point mapped through the axes' colormap. */
    color: RGB | Float64Array = [0, 0.447, 0.741];
    filled = false;
    marker: MarkerShape = 'o';
    constructor(public x: Float64Array, public y: Float64Array, public z: Float64Array) { super(); }

    private get values(): Float64Array | null { return this.color instanceof Float64Array ? this.color : null; }

    protected override measure(): Extent3D {
        return { xyz: xyzExtent(this.x, this.y, this.z), c: extendRange(emptyRange(), this.values ?? []) };
    }
    protected override pack(ext: Extent3D): Upload {
        const up = pack(this.x, this.y, this.z, this.values, ext);
        if (typeof this.size !== 'number') up.sizes = Float32Array.from(this.size);
        return up;
    }
    protected override style(): Style3D {
        return {
            stroke: this.color instanceof Float64Array ? 'mapped' : this.color,
            faceMode: 1, fillAlpha: this.filled ? 1 : 0,
            markerSize: typeof this.size === 'number' ? this.size : 0,
            sizePerPoint: typeof this.size !== 'number', shape: this.marker,
            markers: this.x.length,
        };
    }
}

export type FaceColor = 'flat' | 'interp' | 'none' | 'background' | RGB;
export type EdgeColor = 'flat' | 'none' | RGB;

/** A grid surface; point (i, j) is stored at i * cols + j. */
export class Surface3D extends Artist3D {
    faceColor: FaceColor = 'flat';
    edgeColor: EdgeColor = [0, 0, 0];
    lineWidth = 1;
    constructor(
        public x: Float64Array, public y: Float64Array, public z: Float64Array, public c: Float64Array,
        public readonly rows: number, public readonly cols: number,
    ) { super(); }

    protected override measure(): Extent3D {
        return { xyz: xyzExtent(this.x, this.y, this.z), c: extendRange(emptyRange(), this.c) };
    }
    protected override pack(ext: Extent3D): Upload { return pack(this.x, this.y, this.z, this.c, ext); }
    protected override style(view: ViewState3D): Style3D {
        const { rows, cols, faceColor: face, edgeColor: edge } = this;
        const grid = rows > 1 && cols > 1;
        return {
            rows, cols, topology: 2,
            stroke: edge === 'flat' ? 'mapped' : edge === 'none' ? [0, 0, 0] : edge,
            fill: face === 'background' ? view.panel : Array.isArray(face) ? face : [0, 0, 0],
            fillAlpha: this.opacity,
            faceMode: face === 'flat' ? 1 : face === 'interp' ? 2 : face === 'background' ? 3 : 0,
            halfWidth: this.lineWidth / 2,
            faces: face !== 'none' && grid ? 6 * (rows - 1) * (cols - 1) : 0,
            lines: edge !== 'none' && this.lineWidth > 0 && rows > 0 && cols > 0
                ? rows * (cols - 1) + (rows - 1) * cols : 0,
        };
    }
}

/**
 * Contour lines of a grid at the z values `levels`. The segments are computed on the GPU
 * (marching squares) when the data changes.
 */
export class Contour3D extends Artist3D {
    lineWidth = 1;
    constructor(
        public x: Float64Array, public y: Float64Array, public z: Float64Array,
        public readonly rows: number, public readonly cols: number, public levels: number[],
    ) { super(); }

    private march: ContourMarch | null = null;

    protected override measure(): Extent3D {
        const z = extendRange(emptyRange(), this.z);
        const inside = this.levels.filter(l => l >= z[0] && l <= z[1]);
        return {
            xyz: [extendRange(emptyRange(), this.x), extendRange(emptyRange(), this.y), extendRange(emptyRange(), inside)],
            c: extendRange(emptyRange(), this.levels),
        };
    }

    protected override pack(ext: Extent3D): Upload {
        // The grid keeps every z, so its origin is independent of the levels.
        const z = extendRange(emptyRange(), this.z);
        const up = pack(this.x, this.y, this.z, null, { xyz: [ext.xyz[0], ext.xyz[1], z], c: ext.c });
        // A segment carries its level as the colour value, relative to the z origin.
        up.cOrigin = up.origin[2];
        return up;
    }

    protected override style(): Style3D {
        return {
            topology: 1, stroke: 'mapped', halfWidth: this.lineWidth / 2,
            lines: this.rows > 1 && this.cols > 1 && this.levels.length > 0 && this.lineWidth > 0 ? 1 : 0,
        };
    }

    protected override renderPoints(): GPUBuffer { return this.march!.segments; }

    protected override drawLines(pass: GPURenderPassEncoder): void { pass.drawIndirect(this.march!.args, 0); }

    protected override createData(gpu: GpuContext): void {
        const originZ = centre(extendRange(emptyRange(), this.z));
        const rel = Float32Array.from(this.levels, l => l - originZ);
        this.march = new ContourMarch(gpu.device, gpu.contourPipelines, this.points!, this.rows, this.cols, rel);
    }

    override encodeCompute(pass: GPUComputePassEncoder): void { this.march?.encode(pass); }

    protected override releaseData(): void {
        super.releaseData();
        this.march?.destroy();
        this.march = null;
    }
}
