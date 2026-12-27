/// <reference types="@webgpu/types" />
import { DASHED_BYTES_PER_QUAD, MARKER_BYTES_PER_PT, SOLID_BYTES_PER_SEG } from "./gpu-context.js";
import type { GpuContext } from "./gpu-context.js";
import type { LineStyle } from "./styles.js";

export type LineMode = 'solid' | 'dashed' | 'none';

/** On/off pixel lengths (CSS px) for each line style. */
export const DASH_PATTERNS: Record<string, number[]> = {
    '-':  [],
    '--': [8, 8],
    ':':  [2, 4],
    '-.': [8, 4, 4, 6],
};

export function modeOf(style: LineStyle): LineMode {
    if (style === 'none') return 'none';
    return (DASH_PATTERNS[style]?.length ?? 0) === 0 ? 'solid' : 'dashed';
}

/** Marks "no point here" (NaN/Inf) inside float32 storage; the compute shaders treat it as a gap. */
export const GAP = 1e38;

/** One compute stage: params, GPU-written visible range (`info`), range bind group, geometry bind group. */
export interface Stage {
    out: GPUBuffer;
    param: GPUBuffer;
    /** u32 [startI, stride, items, _, drawArgs(4), dispatchArgs(3)] written by csRange. */
    info: GPUBuffer;
    rangeParam: GPUBuffer;
    rangeBind: GPUBindGroup;
    bind: GPUBindGroup;
}
export interface DashedStage extends Stage { args: GPUBuffer }

/** Byte offsets inside Stage.info. */
export const INFO_DRAW_ARGS = 16;
export const INFO_DISPATCH_ARGS = 32;

/** GPU resources of one series on one device. */
export class LineGpu {
    readonly raw: GPUBuffer;
    dataVersion = -1;
    originVersion = -1;

    readonly maxSegs: number;
    readonly maxMarkers: number;

    readonly solid: Stage | null = null;
    readonly marker: Stage | null = null;
    readonly dashed: DashedStage | null = null;

    constructor(
        readonly gpu: GpuContext,
        readonly n: number,
        readonly mode: LineMode,
        readonly hasMarker: boolean,
        readonly viewBuf: GPUBuffer,
    ) {
        const dev = gpu.device;
        this.maxSegs    = Math.max(1, Math.min(n - 1, gpu.maxSegs));
        this.maxMarkers = Math.max(1, Math.min(n, gpu.maxMarkers));

        this.raw = dev.createBuffer({
            label: 'series raw',
            size: Math.max(n * 8, 8),
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });

        const uniform = (size: number, label: string) => dev.createBuffer({
            label, size, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
        const outBuf = (size: number, label: string) => dev.createBuffer({
            label, size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.VERTEX,
        });

        const rangeParts = (label: string) => {
            const info = dev.createBuffer({
                label: `${label} info`, size: 48,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT,
            });
            const rangeParam = uniform(32, `${label} range params`);
            const rangeBind = dev.createBindGroup({
                layout: gpu.rangeComputePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: rangeParam } },
                    { binding: 1, resource: { buffer: this.raw } },
                    { binding: 2, resource: { buffer: info } },
                    { binding: 6, resource: { buffer: viewBuf } },
                ],
            });
            return { info, rangeParam, rangeBind };
        };

        if (mode === 'solid') {
            const out = outBuf(this.maxSegs * SOLID_BYTES_PER_SEG, 'solid out');
            const param = uniform(48, 'solid params');
            const r = rangeParts('solid');
            const bind = dev.createBindGroup({
                layout: gpu.solidComputePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: param } },
                    { binding: 1, resource: { buffer: this.raw } },
                    { binding: 2, resource: { buffer: out } },
                    { binding: 3, resource: { buffer: r.info } },
                    { binding: 6, resource: { buffer: viewBuf } },
                ],
            });
            this.solid = { out, param, bind, ...r };
        }

        if (hasMarker) {
            const out = outBuf(this.maxMarkers * MARKER_BYTES_PER_PT, 'marker out');
            const param = uniform(64, 'marker params');
            const r = rangeParts('marker');
            const bind = dev.createBindGroup({
                layout: gpu.markerComputePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: param } },
                    { binding: 1, resource: { buffer: this.raw } },
                    { binding: 2, resource: { buffer: out } },
                    { binding: 3, resource: { buffer: r.info } },
                    { binding: 6, resource: { buffer: viewBuf } },
                ],
            });
            this.marker = { out, param, bind, ...r };
        }

        if (mode === 'dashed') {
            const out = outBuf(gpu.maxDashQuads * DASHED_BYTES_PER_QUAD, 'dashed out');
            const param = uniform(80, 'dashed params');
            const args = dev.createBuffer({
                label: 'dashed draw args', size: 16,
                usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST,
            });
            dev.queue.writeBuffer(args, 0, new Uint32Array([0, 1, 0, 0]));
            const r = rangeParts('dashed');
            const bind = dev.createBindGroup({
                layout: gpu.dashedComputePipeline.getBindGroupLayout(0),
                entries: [
                    { binding: 0, resource: { buffer: param } },
                    { binding: 1, resource: { buffer: this.raw } },
                    { binding: 2, resource: { buffer: out } },
                    { binding: 3, resource: { buffer: args } },
                    { binding: 4, resource: { buffer: r.info } },
                    { binding: 6, resource: { buffer: viewBuf } },
                ],
            });
            this.dashed = { out, param, args, bind, ...r };
        }
    }

    matches(n: number, mode: LineMode, hasMarker: boolean, viewBuf: GPUBuffer): boolean {
        return this.n === n && this.mode === mode && this.hasMarker === hasMarker && this.viewBuf === viewBuf;
    }

    /** Uploads x/y relative to (ox, oy) so float32 keeps full precision for dates and large offsets. */
    upload(xs: Float64Array, ys: Float64Array, ox: number, oy: number): void {
        const raw = new Float32Array(this.n * 2);
        for (let i = 0; i < this.n; i++) {
            const x = xs[i]!, y = ys[i]!;
            // Only the non-finite coordinate becomes GAP: x must stay monotonic for csRange's binary search.
            raw[i * 2] = Number.isFinite(x) ? x - ox : GAP;
            raw[i * 2 + 1] = Number.isFinite(y) ? y - oy : GAP;
        }
        if (raw.byteLength > 0) this.gpu.device.queue.writeBuffer(this.raw, 0, raw);
    }

    destroy(): void {
        this.raw.destroy();
        for (const g of [this.solid, this.marker, this.dashed]) {
            g?.out.destroy();
            g?.param.destroy();
            g?.info.destroy();
            g?.rangeParam.destroy();
        }
        this.dashed?.args.destroy();
    }
}
