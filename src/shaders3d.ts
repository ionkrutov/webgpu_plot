// Shaders of the 3-D pipelines. JavaScript only uploads the raw data; vertex shaders pull the
// points from storage buffers and do the normalisation, colour mapping, normals and culling.
// Compute shaders generate contour segments and dash arc lengths.
// Orthographic projection; binding 0 is the camera of the Axes3D, binding 1 the artist's Item.

import { markerSdfCode } from "./marker-wgsl.js";

/**
 * Points are vec4f(x, y, z, c) relative to a per-artist origin (float32 precision).
 * x = POINT_GAP marks a missing point; c = -POINT_GAP a missing colour value.
 */
export const POINT_GAP = 3e38;

/** Size of the Item uniform in bytes. */
export const ITEM_SIZE = 128;

/** Points summed by one invocation of the dash arc length passes. */
export const ARC_BLOCK = 1024;

const ITEM = `
struct Item {
    k:      vec4f,   // normalisation scale per axis
    off:    vec4f,   // centre of the visible limits, relative to the data origin
    stroke: vec4f,   // fixed line / marker edge colour
    fill:   vec4f,   // fixed face colour; a = marker face alpha
    clim:   vec4f,   // x: lower colour limit, y: 1 / range
    style:  vec4f,   // x: line half width, y: dash, z: gap, w: marker diameter (px)
    info:   vec4u,   // x: rows (or point count), y: cols, z: line topology, w: stroke uses colormap
    info2:  vec4u,   // x: face mode, y: marker shape, z: per-point marker size, w: 1 front edges only, 2 closed body, 4 cut face
}
@group(0) @binding(1) var<uniform> it: Item;
@group(0) @binding(2) var<storage, read> pts: array<vec4f>;

fn gap(p: vec4f) -> bool { return p.x > 1e38; }
fn box(p: vec4f) -> vec3f { return (p.xyz - it.off.xyz) * it.k.xyz; }
`;

export const shader3dCode = ITEM + `
struct U {
    mvp:  mat4x4f,
    rotR: vec4f,   // view-space right / up / toward-camera axes in box coordinates
    rotU: vec4f,
    rotC: vec4f,
    misc: vec4f,   // x: depth bias, y: pixels per box unit
    scr:  vec4f,   // x, y: viewport size in px
    lim:  vec4f,   // clip half-extent of the plot box per axis
    cam:  vec4f,   // x: perspective, y: near distance, z: depth scale, w: line bias (box units)
    eye:  vec4f,   // camera position in box coordinates
}
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(3) var<storage, read> lut: array<vec4f>;
@group(0) @binding(4) var<storage, read> aux: array<f32>;   // arc length or marker size per point

// Every vertex of a primitive with missing data gets this position, so it is clipped away.
const HIDDEN = vec4f(2.0, 2.0, 2.0, 1.0);

// Pulls a clip position slightly towards the camera, so that lines on faces stay visible.
fn toward(c: vec4f) -> vec4f {
    if (u.cam.x > 0.5) {
        let near = u.cam.y;
        return vec4f(c.xy, u.cam.z * (1.0 - near / max(c.w - u.cam.w, near)) * c.w, c.w);
    }
    return vec4f(c.xy, c.z - u.misc.x, c.w);
}

fn outside(p: vec3f) -> bool { return any(abs(p) > u.lim.xyz); }

fn cmap(c: f32) -> vec3f {
    let t = clamp((c - it.clim.x) * it.clim.y, 0.0, 1.0);
    return lut[u32(floor(t * 255.0 + 0.5))].rgb;
}

// ---- surface faces -------------------------------------------------------

struct TOut {
    @builtin(position) pos: vec4f,
    @location(0) color: vec4f,
    @location(1) wpos: vec3f,
    @location(2) @interpolate(flat) closed: u32,
}

fn at(i: u32, j: u32) -> vec4f { return pts[i * it.info.y + j]; }

fn quadOk(i: u32, j: u32) -> bool {
    return !(gap(at(i, j)) || gap(at(i, j + 1u)) || gap(at(i + 1u, j + 1u)) || gap(at(i + 1u, j)));
}

fn unit(n: vec3f) -> vec3f {
    let l = length(n);
    if (l > 1e-12) { return n / l; }
    return vec3f(0.0);
}

// Quad normal from its diagonals.
fn quadNormal(i: u32, j: u32) -> vec3f {
    let a = box(at(i, j));
    let b = box(at(i, j + 1u));
    let c = box(at(i + 1u, j + 1u));
    let d = box(at(i + 1u, j));
    return unit(cross(c - a, d - b));
}

// Smooth normal: average over the (up to four) quads around a grid point.
fn vertexNormal(i: u32, j: u32) -> vec3f {
    var n = vec3f(0.0);
    for (var di = 0u; di < 2u; di++) {
        for (var dj = 0u; dj < 2u; dj++) {
            if (di > i || dj > j) { continue; }
            let qi = i - di;
            let qj = j - dj;
            if (qi + 1u < it.info.x && qj + 1u < it.info.y && quadOk(qi, qj)) { n += quadNormal(qi, qj); }
        }
    }
    return unit(n);
}

// Face mode: 0 fixed colour, 1 flat colormap, 2 interpolated colormap, 3 unlit background (mesh).
@vertex
fn vsTri(@builtin(vertex_index) vi: u32) -> TOut {
    var o: TOut;
    let quad = vi / 6u;
    let i = quad / (it.info.y - 1u);
    let j = quad % (it.info.y - 1u);
    if (!quadOk(i, j)) { o.pos = HIDDEN; return o; }
    var di = array<u32, 6>(0u, 0u, 1u, 0u, 1u, 1u);
    var dj = array<u32, 6>(0u, 1u, 1u, 0u, 1u, 0u);
    let k = vi % 6u;
    let pi = i + di[k];
    let pj = j + dj[k];
    let p = box(at(pi, pj));
    let mode = it.info2.x;

    var rgb = it.fill.rgb;
    var n = vec3f(0.0);
    if (mode == 2u) {
        rgb = cmap(at(pi, pj).w);
        n = vertexNormal(pi, pj);
    } else if (mode != 3u) {
        if (mode == 1u) {
            rgb = (cmap(at(i, j).w) + cmap(at(i, j + 1u).w) + cmap(at(i + 1u, j + 1u).w) + cmap(at(i + 1u, j).w)) * 0.25;
        }
        n = quadNormal(i, j);
    }

    var shade = 1.0;
    let nl = length(n);
    if (nl > 0.5) {
        let nv = vec3f(dot(n, u.rotR.xyz), dot(n, u.rotU.xyz), dot(n, u.rotC.xyz)) / nl;
        let l = normalize(vec3f(-0.35, 0.45, 0.82));
        shade = 0.45 + 0.55 * abs(dot(nv, l));
    }
    o.pos = u.mvp * vec4f(p, 1.0);
    o.wpos = p;
    o.color = vec4f(rgb * shade, it.fill.a);
    o.closed = it.info2.w & 6u;
    // Where bodies touch (a waveguide on its substrate) the cut face has to win over the
    // neighbour's surface in the same plane, or the two flicker through each other.
    if ((o.closed & 2u) != 0u) {
        var toEye = u.rotC.xyz;
        if (u.cam.x > 0.5) { toEye = u.eye.xyz - box(at(i, j)); }
        if (dot(quadNormal(i, j), toEye) < 0.0) { o.pos = mix(o.pos, toward(o.pos), 0.1); }
    }
    // The cut face of an opaque body wins over that of a translucent body around it.
    if ((o.closed & 4u) != 0u && it.fill.a >= 1.0) { o.pos = mix(o.pos, toward(o.pos), 0.2); }
    return o;
}
@fragment
fn fsTri(i: TOut, @builtin(front_facing) front: bool) -> @location(0) vec4f {
    if (outside(i.wpos)) { discard; }
    // Seeing a closed body from inside means it is cut open: show it as filled, with hatching.
    if ((i.closed & 4u) != 0u || (!front && i.closed != 0u)) {
        let stripe = (i.pos.x + i.pos.y) % 14.0 < 4.0;
        return vec4f(it.fill.rgb * select(0.8, 0.45, stripe), i.color.a);
    }
    return i.color;
}

// ---- lines ---------------------------------------------------------------

struct LOut {
    @builtin(position) pos: vec4f,
    @location(0) color: vec4f,
    @location(1) wpos: vec3f,
    @location(2) s: f32,
    @location(3) dash: vec2f,
}

// Indices of the two ends of segment ii. Topology: 0 polyline, 1 separate pairs, 2 grid edges.
fn segmentEnds(ii: u32) -> vec2u {
    if (it.info.z == 0u) { return vec2u(ii, ii + 1u); }
    if (it.info.z == 1u) { return vec2u(2u * ii, 2u * ii + 1u); }
    let rows = it.info.x;
    let cols = it.info.y;
    let horizontal = rows * (cols - 1u);
    if (ii < horizontal) {
        let p = ii / (cols - 1u) * cols + ii % (cols - 1u);
        return vec2u(p, p + 1u);
    }
    let p = ii - horizontal;
    return vec2u(p, p + cols);
}

// Does the face starting at this grid row look towards the camera?
fn facing(row: u32) -> bool {
    var toEye = u.rotC.xyz;
    if (u.cam.x > 0.5) { toEye = u.eye.xyz - box(at(row, 0u)); }
    return dot(quadNormal(row, 0u), toEye) > 0.0;
}

@vertex
fn vsLine(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> LOut {
    var o: LOut;
    let e = segmentEnds(ii);
    let a = pts[e.x];
    let b = pts[e.y];
    if (gap(a) || gap(b)) { o.pos = HIDDEN; return o; }
    if ((it.info2.w & 1u) != 0u) {
        // A box is one 2 x 2 patch per face, followed by a row of gaps.
        if (!facing(e.x / it.info.y / 3u * 3u)) { o.pos = HIDDEN; return o; }
    }
    // Outline pairs of a swept body carry the rows of their two faces.
    if (it.info.z == 1u && (it.info2.w & 2u) != 0u && !facing(u32(a.w)) && !facing(u32(b.w))) {
        o.pos = HIDDEN;
        return o;
    }
    var ts = array<f32, 6>(0.0, 1.0, 0.0, 0.0, 1.0, 1.0);
    var ss = array<f32, 6>(-1.0, -1.0, 1.0, 1.0, -1.0, 1.0);
    let t = ts[vi];
    let side = ss[vi];
    let p0 = box(a);
    let p1 = box(b);
    let m0 = u.mvp * vec4f(p0, 1.0);
    let m1 = u.mvp * vec4f(p1, 1.0);
    // Cut the segment at the near plane: points behind the camera have no screen position.
    var t0 = 0.0;
    var t1 = 1.0;
    if (u.cam.x > 0.5) {
        let near = u.cam.y;
        if (m0.w < near && m1.w < near) { o.pos = HIDDEN; return o; }
        if (m0.w < near) { t0 = (near - m0.w) / (m1.w - m0.w); }
        if (m1.w < near) { t1 = (near - m0.w) / (m1.w - m0.w); }
    }
    let c0 = mix(m0, m1, t0);
    let c1 = mix(m0, m1, t1);
    let half = u.scr.xy * 0.5;
    let dpx = (c1.xy / c1.w - c0.xy / c0.w) * half;
    let len = length(dpx);
    var dir = vec2f(1.0, 0.0);
    if (len > 1e-4) { dir = dpx / len; }
    let nrm = vec2f(-dir.y, dir.x);
    let hw = it.style.x;
    let along = select(-hw, hw, t > 0.5);
    let off = nrm * side * hw + dir * along;
    let base = toward(mix(c0, c1, t));
    var rgb = it.stroke.rgb;
    if (it.info.w == 1u) { rgb = cmap(a.w); }
    var arc = 0.0;
    if (it.style.y > 0.0) { arc = aux[e.x]; }
    o.pos = vec4f(base.xy + off / half * base.w, base.z, base.w);
    o.color = vec4f(rgb, 1.0);
    o.wpos = mix(p0, p1, mix(t0, t1, t));
    o.s = arc + mix(t0, t1, t) * distance(p0, p1) + along / u.misc.y;
    o.dash = it.style.yz;
    return o;
}
@fragment
fn fsLine(i: LOut) -> @location(0) vec4f {
    if (outside(i.wpos)) { discard; }
    if (i.dash.x > 0.0) {
        let on = i.dash.x / u.misc.y;
        let per = on + i.dash.y / u.misc.y;
        if (i.s - per * floor(i.s / per) > on) { discard; }
    }
    return i.color;
}

// ---- markers -------------------------------------------------------------

struct MOut {
    @builtin(position) pos: vec4f,
    @location(0) local: vec2f,
    @location(1) face: vec4f,
    @location(2) edge: vec4f,
    @location(3) prm: vec3f,     // diameter px, shape, edge width px
    @location(4) wpos: vec3f,
}

// Face mode: 0 fixed face colour, 1 face uses the edge colour (scatter).
@vertex
fn vsMarker(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> MOut {
    var o: MOut;
    let point = pts[ii];
    if (gap(point)) { o.pos = HIDDEN; return o; }
    var cs = array<vec2f, 6>(
        vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
        vec2f(-1.0, 1.0),  vec2f(1.0, -1.0), vec2f(1.0, 1.0));
    let corner = cs[vi];
    let p = box(point);
    let c = toward(u.mvp * vec4f(p, 1.0));
    var size = it.style.w;
    if (it.info2.z == 1u) { size = aux[ii]; }
    var rgb = it.stroke.rgb;
    if (it.info.w == 1u) { rgb = cmap(point.w); }
    let ext = size * 0.5 + 1.5;
    o.pos = vec4f(c.xy + corner * ext * 2.0 / u.scr.xy * c.w, c.z, c.w);
    o.local = corner * ext;
    o.face = it.fill;
    if (it.info2.x == 1u) { o.face = vec4f(rgb, it.fill.a); }
    o.edge = vec4f(rgb, 1.0);
    o.prm = vec3f(size, f32(it.info2.y), 1.0);
    o.wpos = p;
    return o;
}
${markerSdfCode}
@fragment
fn fsMarker(i: MOut) -> @location(0) vec4f {
    if (outside(i.wpos)) { discard; }
    let sid = u32(i.prm.y + 0.5);
    // local has y up, the shapes are defined with y down.
    var d = markerSdf(sid, vec2f(i.local.x, -i.local.y), i.prm.x * 0.5, i.prm.z);
    var face = i.face;
    if (markerIsStroke(sid)) { face = i.edge; }
    let outer = clamp(0.5 - d, 0.0, 1.0);
    let inner = clamp(0.5 - (d + i.prm.z), 0.0, 1.0);
    let ring = max(outer - inner, 0.0);
    let a = i.edge.a * ring + face.a * inner;
    if (a < 0.004) { discard; }
    let rgb = (i.edge.rgb * i.edge.a * ring + face.rgb * face.a * inner) / a;
    return vec4f(rgb, a);
}
`;

/** Arc length in box units up to every point of a polyline, needed by dashed lines. */
export const arc3dCode = ITEM + `
@group(0) @binding(4) var<storage, read_write> aux: array<f32>;

const BLOCK = ${ARC_BLOCK}u;

// Prefix sum in three dispatches. aux holds one value per point, then one per block.

// Lengths relative to the block start, and the total length of each block.
@compute @workgroup_size(64)
fn csArcBlocks(@builtin(global_invocation_id) id: vec3u) {
    let n = it.info.x;
    let start = id.x * BLOCK;
    if (start >= n) { return; }
    var arc = 0.0;
    for (var i = start; i < min(start + BLOCK, n); i++) {
        aux[i] = arc;
        if (i + 1u < n) {
            let a = pts[i];
            let b = pts[i + 1u];
            if (!gap(a) && !gap(b)) { arc += distance(box(a), box(b)); }
        }
    }
    aux[n + id.x] = arc;
}

// Turns the block totals into block start lengths (serial, but only one step per block).
@compute @workgroup_size(1)
fn csArcStarts() {
    let n = it.info.x;
    var arc = 0.0;
    for (var b = 0u; b < (n + BLOCK - 1u) / BLOCK; b++) {
        let len = aux[n + b];
        aux[n + b] = arc;
        arc += len;
    }
}

@compute @workgroup_size(64)
fn csArcAdd(@builtin(global_invocation_id) id: vec3u) {
    let n = it.info.x;
    let start = id.x * BLOCK;
    if (start >= n) { return; }
    let base = aux[n + id.x];
    for (var i = start; i < min(start + BLOCK, n); i++) {
        aux[i] += base;
    }
}
`;
