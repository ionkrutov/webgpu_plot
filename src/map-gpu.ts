/// <reference types="@webgpu/types" />
// Map pipelines. Polygons are filled by "stencil, then cover": triangle fans count the winding
// number per sample in the stencil buffer, then one quad paints the samples with a non-zero count.

export const STENCIL_FORMAT: GPUTextureFormat = 'stencil8';

const mapCode = `
struct Tile {
    origin: vec2f,  // tile corner in cell px
    scale:  f32,    // cell px per tile unit
    fade:   f32,    // opacity while blending zoom levels
    cell:   vec2f,  // cell size in px
    _p1:    vec2f,
}
struct Paint {
    color:  vec4f,
    radius: f32,   // line half width in px
}
@group(0) @binding(0) var<uniform> tile: Tile;
@group(1) @binding(0) var<uniform> paint: Paint;

fn toClip(px: vec2f) -> vec4f {
    return vec4f(px.x / tile.cell.x * 2.0 - 1.0, 1.0 - px.y / tile.cell.y * 2.0, 0.0, 1.0);
}
fn toPx(p: vec2i) -> vec2f { return tile.origin + vec2f(p) * tile.scale; }

// One instance per polygon edge: the triangle anchor, start, end.
@vertex fn vsFan(@builtin(vertex_index) v: u32, @location(0) anchor: vec2i, @location(1) edge: vec4i)
    -> @builtin(position) vec4f {
    var p = array<vec2i, 3>(anchor, edge.xy, edge.zw);
    return toClip(toPx(p[v]));
}

@vertex fn vsCover(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
    var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
    return vec4f(p[v], 0.0, 1.0);
}

fn faded() -> vec4f { return vec4f(paint.color.rgb, paint.color.a * tile.fade); }

@fragment fn fsPaint() -> @location(0) vec4f { return faded(); }

struct LineOut {
    @builtin(position) pos: vec4f,
    @location(0) uv:  vec2f,     // along and across the segment, px
    @location(1) len: f32,
}

// One instance per segment: a quad that includes round caps, which also join the segments.
@vertex fn vsRoad(@builtin(vertex_index) v: u32, @location(0) seg: vec4i) -> LineOut {
    let a = toPx(seg.xy);
    let b = toPx(seg.zw);
    let len = length(b - a);
    var dir = vec2f(1.0, 0.0);
    if (len > 1e-6) { dir = (b - a) / len; }
    var q = array<vec2f, 6>(
        vec2f(0.0, -1.0), vec2f(0.0, 1.0), vec2f(1.0, 1.0),
        vec2f(0.0, -1.0), vec2f(1.0, 1.0), vec2f(1.0, -1.0));
    let c = q[v];
    let uv = vec2f(mix(-paint.radius, len + paint.radius, c.x), c.y * paint.radius);
    var o: LineOut;
    o.pos = toClip(a + dir * uv.x + vec2f(-dir.y, dir.x) * uv.y);
    o.uv = uv;
    o.len = len;
    return o;
}

@fragment fn fsRoad(i: LineOut) -> @location(0) vec4f {
    let beyond = i.uv.x - clamp(i.uv.x, 0.0, i.len);
    if (beyond * beyond + i.uv.y * i.uv.y > paint.radius * paint.radius) { discard; }
    return faded();
}
`;

// Label glyphs are stored once; four offset instances draw the halo, the fifth the text.
const labelCode = `
struct Labels {
    offset: vec2f,  // shift since the labels were laid out, px
    cell:   vec2f,
    color:  vec4f,
    halo:   vec4f,
}
@group(0) @binding(0) var<uniform> u: Labels;

struct Out {
    @builtin(position) pos: vec4f,
    @location(0) color: vec4f,
}

@vertex fn vsLabel(@location(0) p: vec2f, @builtin(instance_index) i: u32) -> Out {
    var shift = array<vec2f, 5>(vec2f(1.2, 0.0), vec2f(-1.2, 0.0), vec2f(0.0, 1.2), vec2f(0.0, -1.2), vec2f(0.0, 0.0));
    let px = p + u.offset + shift[i];
    var o: Out;
    o.pos = vec4f(px.x / u.cell.x * 2.0 - 1.0, 1.0 - px.y / u.cell.y * 2.0, 0.0, 1.0);
    o.color = u.halo;
    if (i == 4u) { o.color = u.color; }
    return o;
}

@fragment fn fsLabel(v: Out) -> @location(0) vec4f { return v.color; }
`;

export interface MapPipelines {
    /** Text with halo in the 2-D pass (5 instances, uniforms of 48 bytes). */
    label: GPURenderPipeline;
    tileLayout: GPUBindGroupLayout;
    paintLayout: GPUBindGroupLayout;
    /** Counts windings; writes no colour. */
    stencil: GPURenderPipeline;
    /** Paints where the count is not zero and resets it. */
    cover: GPURenderPipeline;
    /** Unconditional full-viewport fill. */
    background: GPURenderPipeline;
    line: GPURenderPipeline;
}

export function createMapPipelines(device: GPUDevice, format: GPUTextureFormat, sampleCount: number): MapPipelines {
    const module = device.createShaderModule({ code: mapCode });
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const tileLayout = device.createBindGroupLayout({
        label: 'map tile',
        entries: [{ binding: 0, visibility: both, buffer: { type: 'uniform', hasDynamicOffset: true } }],
    });
    const paintLayout = device.createBindGroupLayout({
        label: 'map paint',
        entries: [{ binding: 0, visibility: both, buffer: { type: 'uniform', hasDynamicOffset: true } }],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [tileLayout, paintLayout] });

    const attribute = (shaderLocation: number, offset: number, format: GPUVertexFormat): GPUVertexAttribute =>
        ({ shaderLocation, offset, format });
    const blend: GPUBlendState = {
        color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };
    const make = (
        vs: string, fs: string, buffers: GPUVertexBufferLayout[],
        front: GPUStencilFaceState, back = front, writeMask = 0xf,
    ) => device.createRenderPipeline({
        layout,
        vertex: { module, entryPoint: vs, buffers },
        fragment: { module, entryPoint: fs, targets: [{ format, writeMask, blend }] },
        primitive: { topology: 'triangle-list' },
        depthStencil: { format: STENCIL_FORMAT, stencilFront: front, stencilBack: back },
        multisample: { count: sampleCount },
    });

    const labelModule = device.createShaderModule({ code: labelCode });
    const label = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
            module: labelModule, entryPoint: 'vsLabel',
            buffers: [{ arrayStride: 8, attributes: [attribute(0, 0, 'float32x2')] }],
        },
        fragment: { module: labelModule, entryPoint: 'fsLabel', targets: [{ format }] },
        primitive: { topology: 'triangle-list' },
        multisample: { count: sampleCount },
    });

    return {
        label, tileLayout, paintLayout,
        stencil: make('vsFan', 'fsPaint', [{
            arrayStride: 12, stepMode: 'instance',
            attributes: [attribute(0, 0, 'sint16x2'), attribute(1, 4, 'sint16x4')],
        }], { passOp: 'increment-wrap' }, { passOp: 'decrement-wrap' }, 0),
        cover: make('vsCover', 'fsPaint', [], { compare: 'not-equal', passOp: 'zero' }),
        background: make('vsCover', 'fsPaint', [], {}),
        line: make('vsRoad', 'fsRoad', [{ arrayStride: 8, stepMode: 'instance', attributes: [attribute(0, 0, 'sint16x4')] }], {}),
    };
}
