/// <reference types="@webgpu/types" />
// GPU contour lines, shared by contour() and contour3(): a compute shader runs marching squares
// when the data changes; the 2-D vertex shader expands the segments for the current view.

/** Grid points are vec4f(x, y, z, _) relative to an origin; x > 1e38 marks a missing point. */
const marchCode = `
struct Params { rows: u32, cols: u32, levels: u32, cap: u32 }
@group(0) @binding(0) var<uniform> prm: Params;
@group(0) @binding(1) var<storage, read> grid: array<vec4f>;
@group(0) @binding(2) var<storage, read> levels: array<f32>;              // relative to the z origin
@group(0) @binding(3) var<storage, read_write> segs: array<vec4f>;        // two points per segment
@group(0) @binding(4) var<storage, read_write> args: array<atomic<u32>, 4>; // drawIndirect

// Point where z crosses the level on the edge p-q.
fn cross_(p: vec4f, q: vec4f, level: f32) -> vec2f {
    let t = (level - p.z) / (q.z - p.z);
    return p.xy + (q.xy - p.xy) * t;
}

@compute @workgroup_size(64)
fn csContour(@builtin(global_invocation_id) id: vec3u, @builtin(num_workgroups) groups: vec3u) {
    let cell = id.x + id.y * groups.x * 64u;
    let width = prm.cols - 1u;
    if (cell >= (prm.rows - 1u) * width) { return; }
    let first = cell / width * prm.cols + cell % width;
    var q = array<vec4f, 4>(grid[first], grid[first + 1u], grid[first + prm.cols + 1u], grid[first + prm.cols]);
    for (var v = 0u; v < 4u; v++) {
        if (q[v].x > 1e38) { return; }
    }

    for (var l = 0u; l < prm.levels; l++) {
        let level = levels[l];
        var k = 0u;
        for (var v = 0u; v < 4u; v++) {
            if (q[v].z >= level) { k |= 1u << v; }
        }
        if (k == 0u || k == 15u) { continue; }

        // Edge e joins corner e and corner (e + 1) % 4; a segment is a pair of edges.
        var edges = vec4u(0u);
        var count = 1u;
        switch (k) {
            case 1u, 14u: { edges = vec4u(3u, 0u, 0u, 0u); }
            case 2u, 13u: { edges = vec4u(0u, 1u, 0u, 0u); }
            case 3u, 12u: { edges = vec4u(3u, 1u, 0u, 0u); }
            case 4u, 11u: { edges = vec4u(1u, 2u, 0u, 0u); }
            case 6u, 9u:  { edges = vec4u(0u, 2u, 0u, 0u); }
            case 7u, 8u:  { edges = vec4u(3u, 2u, 0u, 0u); }
            default: {   // saddle: 5 or 10
                count = 2u;
                let centerHigh = (q[0].z + q[1].z + q[2].z + q[3].z) * 0.25 >= level;
                if ((k == 5u) == centerHigh) { edges = vec4u(0u, 1u, 2u, 3u); }
                else { edges = vec4u(3u, 0u, 1u, 2u); }
            }
        }
        for (var s = 0u; s < count; s++) {
            let slot = atomicAdd(&args[1], 1u);
            if (slot >= prm.cap) { continue; }
            for (var end = 0u; end < 2u; end++) {
                let e = edges[2u * s + end];
                // Edges 2 and 3 run from the higher to the lower corner index.
                let p = cross_(q[e], q[(e + 1u) % 4u], level);
                segs[2u * slot + end] = vec4f(p, level, level);
            }
        }
    }
}

// The counter may exceed the buffer; the draw must not.
@compute @workgroup_size(1)
fn csClamp() {
    atomicStore(&args[1], min(atomicLoad(&args[1]), prm.cap));
}
`;

/** One instance per segment: a quad of the line width in screen px. */
const line2dCode = `
struct View {
    xMin:    f32, xMax:    f32, yMin:    f32, yMax:    f32,
    plotX0:  f32, plotX1:  f32, plotY0:  f32, plotY1:  f32,
    canvasW: f32, canvasH: f32, texScale: f32, _pad:   f32,
}
struct Style {
    color: vec4f,   // fixed colour; a = 0 selects the colormap
    misc:  vec4f,   // x: line half width, y: lower colour limit, z: 1 / range
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> st: Style;
@group(0) @binding(2) var<storage, read> segs: array<vec4f>;
@group(0) @binding(3) var<storage, read> lut: array<vec4f>;

struct Out {
    @builtin(position) pos: vec4f,
    @location(0) color: vec4f,
}

fn px(p: vec2f) -> vec2f {
    let t = (p - vec2f(view.xMin, view.yMin)) / vec2f(view.xMax - view.xMin, view.yMax - view.yMin);
    let clip = mix(vec2f(view.plotX0, view.plotY0), vec2f(view.plotX1, view.plotY1), t);
    return vec2f(clip.x + 1.0, 1.0 - clip.y) * 0.5 * vec2f(view.canvasW, view.canvasH);
}

@vertex fn vsContour(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Out {
    let a = px(segs[2u * i].xy);
    let b = px(segs[2u * i + 1u].xy);
    let d = b - a;
    let len = length(d);
    var n = vec2f(0.0);
    if (len >= 1e-6) { n = vec2f(-d.y, d.x) / len * st.misc.x; }
    var corners = array<vec2f, 6>(a - n, a + n, b + n, a - n, b + n, b - n);

    var o: Out;
    let c = corners[v] / (0.5 * vec2f(view.canvasW, view.canvasH));
    o.pos = vec4f(c.x - 1.0, 1.0 - c.y, 0.0, 1.0);
    let t = clamp((segs[2u * i].w - st.misc.y) * st.misc.z, 0.0, 1.0);
    o.color = select(vec4f(lut[u32(floor(t * 255.0 + 0.5))].rgb, 1.0), st.color, st.color.a > 0.0);
    return o;
}

@fragment fn fsContour(o: Out) -> @location(0) vec4f {
    return o.color;
}
`;

export interface ContourPipelines {
    march: GPUComputePipeline;
    clamp: GPUComputePipeline;
    line2d: GPURenderPipeline;
}

export function createContourPipelines(device: GPUDevice, format: GPUTextureFormat, sampleCount: number): ContourPipelines {
    const module = device.createShaderModule({ code: marchCode });
    const compute = (entryPoint: string) => device.createComputePipeline({ layout: 'auto', compute: { module, entryPoint } });
    const line = device.createShaderModule({ code: line2dCode });
    return {
        march: compute('csContour'),
        clamp: compute('csClamp'),
        line2d: device.createRenderPipeline({
            layout: 'auto',
            vertex: { module: line, entryPoint: 'vsContour' },
            fragment: { module: line, entryPoint: 'fsContour', targets: [{ format }] },
            primitive: { topology: 'triangle-list' },
            multisample: { count: sampleCount },
        }),
    };
}

/** The segments of one grid: computed by the first encode(), then only drawn. */
export class ContourMarch {
    /** Two vec4f(x, y, level, level) per segment. */
    readonly segments: GPUBuffer;
    /** drawIndirect arguments: 6 vertices per segment instance. */
    readonly args: GPUBuffer;
    private readonly levelBuf: GPUBuffer;
    private readonly params: GPUBuffer;
    private readonly binds: { march: GPUBindGroup; clamp: GPUBindGroup } | null = null;
    private readonly cells: number;
    private pending: boolean;

    constructor(
        device: GPUDevice, private readonly pipelines: ContourPipelines,
        grid: GPUBuffer, rows: number, cols: number, levels: Float32Array<ArrayBuffer>,
    ) {
        const count = levels.length;
        this.cells = Math.max(0, rows - 1) * Math.max(0, cols - 1);
        // At most two segments per cell and level; real data stays far below one per cell in total.
        const limit = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize);
        const cap = Math.max(1, Math.min(this.cells * count * 2, Math.max(65536, this.cells * 2), Math.floor(limit / 32)));
        this.pending = this.cells > 0 && count > 0;

        const buffer = (label: string, size: number, usage: number) =>
            device.createBuffer({ label, size: Math.max(16, size), usage });
        this.segments = buffer('contour segments', cap * 32, GPUBufferUsage.STORAGE);
        this.levelBuf = buffer('contour levels', count * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
        this.params = buffer('contour params', 16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        this.args = buffer('contour draw', 16, GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST);
        if (count > 0) device.queue.writeBuffer(this.levelBuf, 0, levels);
        device.queue.writeBuffer(this.params, 0, new Uint32Array([rows, cols, count, cap]));
        device.queue.writeBuffer(this.args, 0, new Uint32Array([6, 0, 0, 0]));

        if (this.pending) {
            const group = (pipeline: GPUComputePipeline, entries: [number, GPUBuffer][]) => device.createBindGroup({
                layout: pipeline.getBindGroupLayout(0),
                entries: entries.map(([binding, b]) => ({ binding, resource: { buffer: b } })),
            });
            this.binds = {
                march: group(pipelines.march, [[0, this.params], [1, grid], [2, this.levelBuf], [3, this.segments], [4, this.args]]),
                clamp: group(pipelines.clamp, [[0, this.params], [4, this.args]]),
            };
        }
    }

    encode(pass: GPUComputePassEncoder): void {
        if (!this.pending || !this.binds) return;
        this.pending = false;
        const groups = Math.ceil(this.cells / 64), x = Math.min(groups, 65535);
        pass.setPipeline(this.pipelines.march);
        pass.setBindGroup(0, this.binds.march);
        pass.dispatchWorkgroups(x, Math.ceil(groups / x));
        pass.setPipeline(this.pipelines.clamp);
        pass.setBindGroup(0, this.binds.clamp);
        pass.dispatchWorkgroups(1);
    }

    destroy(): void {
        for (const b of [this.segments, this.levelBuf, this.params, this.args]) b.destroy();
    }
}
