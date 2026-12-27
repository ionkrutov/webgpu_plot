/// <reference types="@webgpu/types" />
import type { GpuContext } from "./gpu-context.js";

/** Data-space extent of an artist plus the smallest non-zero steps between neighbouring points. */
export interface DataBounds {
    xMin: number; xMax: number; yMin: number; yMax: number;
    minStepX: number; minStepY: number;
}

/**
 * Everything an artist needs to know about the axes for one frame.
 * Only values, no references to the axes: artists never read axes internals.
 */
export interface ViewState {
    readonly gpu: GpuContext;
    /** Visible data range (float64). */
    readonly vx0: number; readonly vx1: number; readonly vy0: number; readonly vy1: number;
    /** Origin subtracted from data before the float32 upload; bumped whenever it changes. */
    readonly ox: number; readonly oy: number; readonly originVersion: number;
    /** Plot area in clip space of the axes cell. */
    readonly rx0: number; readonly rx1: number; readonly ry0: number; readonly ry1: number;
    /** Axes cell size in CSS px. */
    readonly w: number; readonly h: number;
    readonly texScale: number;
    /** Shared per-axes View uniform (48 B), already written for this frame. */
    readonly viewBuf: GPUBuffer;
}

/** Draw phases inside one axes: artists of the same phase are drawn together to limit pipeline switches. */
export enum DrawPhase { Fill, Stroke, Marker }
export const DRAW_PHASES = 3;

/**
 * Something drawn inside an axes. It owns its GPU resources, brings them up to date in
 * prepare() from the per-frame view `V`, and records its own draw calls.
 */
export abstract class Artist<V = ViewState> {
    abstract prepare(view: V): void;
    encodeCompute(_pass: GPUComputePassEncoder, _gpu: GpuContext): void {}
    encodeDraw(_pass: GPURenderPassEncoder, _gpu: GpuContext, _phase: DrawPhase): void {}
    /** Frees GPU resources (device change or removal). They are recreated lazily by prepare(). */
    abstract releaseGpu(): void;
}

/**
 * An artist of 2-D axes. Geometry is generated on the GPU from the uploaded data and the
 * ViewState, so the cost of prepare() must not depend on the point count when only the
 * view changes: panning and zooming rewrite small uniform buffers.
 */
export abstract class Artist2D extends Artist<ViewState> {
    /** Extent of the data, or null when there is nothing to show. */
    abstract bounds(): DataBounds | null;
}
