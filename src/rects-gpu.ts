// Filled rectangles in data coordinates (histogram bars, heatmap cells), one instance each.

export const rectShaderCode = `
struct View {
    xMin:    f32, xMax:    f32, yMin:    f32, yMax:    f32,
    plotX0:  f32, plotX1:  f32, plotY0:  f32, plotY1:  f32,
    canvasW: f32, canvasH: f32, texScale: f32, _pad:   f32,
}
struct Style { edge: vec4f, halfWidth: f32 }
struct Rect  { box: vec4f, color: vec4f }   // x0, y0, x1, y1 relative to the data origin

@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var<uniform> style: Style;
@group(0) @binding(2) var<storage, read> rects: array<Rect>;

struct Out { @builtin(position) pos: vec4f, @location(0) color: vec4f }

// CSS px of a data point, y down.
fn px(x: f32, y: f32) -> vec2f {
    let tx = (x - view.xMin) / (view.xMax - view.xMin);
    let ty = (y - view.yMin) / (view.yMax - view.yMin);
    return vec2f((view.plotX0 + tx * (view.plotX1 - view.plotX0) + 1.0) * view.canvasW * 0.5,
                 (1.0 - (view.plotY0 + ty * (view.plotY1 - view.plotY0))) * view.canvasH * 0.5);
}

// Vertices 0..5 fill the rectangle, 6..29 are its four edges as quads.
@vertex fn vsRect(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> Out {
    var corner = array<vec2f, 6>(
        vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
        vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0));
    let r = rects[ii];
    let a = px(r.box.x, r.box.y);
    let b = px(r.box.z, r.box.w);
    var lo = min(a, b);
    var hi = max(a, b);
    let c = corner[vi % 6u];
    var o: Out;
    o.color = r.color;
    if (vi >= 6u) {
        let hw = style.halfWidth;
        let side = vi / 6u - 1u;       // left, right, top, bottom
        var a0 = lo;
        var a1 = hi;
        if (side == 0u) { a1.x = a0.x; }
        if (side == 1u) { a0.x = a1.x; }
        if (side == 2u) { a1.y = a0.y; }
        if (side == 3u) { a0.y = a1.y; }
        lo = a0 - vec2f(hw);
        hi = a1 + vec2f(hw);
        o.color = style.edge;
    }
    let p = mix(lo, hi, c);
    o.pos = vec4f(p.x / view.canvasW * 2.0 - 1.0, 1.0 - p.y / view.canvasH * 2.0, 0.0, 1.0);
    return o;
}

@fragment fn fsRect(i: Out) -> @location(0) vec4f { return i.color; }
`;
