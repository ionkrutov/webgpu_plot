/// <reference types="@webgpu/types" />
import { arc3dCode, shader3dCode } from "./shaders3d.js";

export const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';

export interface Pipelines3D {
    /** Bindings of the render pipelines: camera, item, points, colormap, per-point extra. */
    layout: GPUBindGroupLayout;
    tri: GPURenderPipeline;
    /** Translucent faces: front faces only, without depth writes. */
    blend: GPURenderPipeline;
    line: GPURenderPipeline;
    marker: GPURenderPipeline;
    /** Dash arc lengths; the three passes share arcLayout. */
    arcLayout: GPUBindGroupLayout;
    arc: { blocks: GPUComputePipeline; starts: GPUComputePipeline; add: GPUComputePipeline };
}

export function createPipelines3D(device: GPUDevice, format: GPUTextureFormat, sampleCount: number): Pipelines3D {
    const module = device.createShaderModule({ code: shader3dCode });
    const blend: GPUBlendState = {
        color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
        alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };
    const depth = (bias = 0): GPUDepthStencilState => ({
        format: DEPTH_FORMAT, depthWriteEnabled: true, depthCompare: 'less-equal',
        depthBias: bias, depthBiasSlopeScale: bias,
    });
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const layout = device.createBindGroupLayout({
        label: '3d artist',
        entries: [
            { binding: 0, visibility: both, buffer: { type: 'uniform' } },
            { binding: 1, visibility: both, buffer: { type: 'uniform' } },
            { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
            { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        ],
    });
    const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
    const make = (vs: string, fs: string, bias = 0, cullMode: GPUCullMode = 'none', depthWrite = true): GPURenderPipeline =>
        device.createRenderPipeline({
            layout: pipelineLayout,
            vertex: { module, entryPoint: vs },
            fragment: { module, entryPoint: fs, targets: [{ format, blend }] },
            primitive: { topology: 'triangle-list', cullMode },
            depthStencil: { ...depth(bias), depthWriteEnabled: depthWrite },
            multisample: { count: sampleCount },
        });
    const compute = (code: GPUShaderModule, entryPoint: string, layout: GPUPipelineLayout) =>
        device.createComputePipeline({ layout, compute: { module: code, entryPoint } });
    const arcLayout = device.createBindGroupLayout({
        label: '3d arc length',
        entries: [
            { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
    });
    const arcModule = device.createShaderModule({ code: arc3dCode });
    const arcPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [arcLayout] });

    return {
        layout,
        // Faces are pushed back slightly so that edges drawn on them stay visible.
        tri: make('vsTri', 'fsTri', 1),
        blend: make('vsTri', 'fsTri', 1, 'back', false),
        line: make('vsLine', 'fsLine'),
        marker: make('vsMarker', 'fsMarker'),
        arcLayout,
        arc: {
            blocks: compute(arcModule, 'csArcBlocks', arcPipelineLayout),
            starts: compute(arcModule, 'csArcStarts', arcPipelineLayout),
            add: compute(arcModule, 'csArcAdd', arcPipelineLayout),
        },
    };
}
