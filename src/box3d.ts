// FDTD-style structures (parallelepipeds, curved waveguides, rings): argument parsing and artists.
import { Surface3D, emptyRange } from "./artists3d.js";
import type { Extent3D, Style3D, ViewState3D } from "./artists3d.js";
import { parseColor } from "./format.js";
import type { RGB } from "./styles.js";

export type Vec3 = readonly [number, number, number];

const AXES = ['x', 'y', 'z'] as const;
const ORDINALS = ['first', 'second', 'third'] as const;
/** The six faces as corner indices; bit 0, 1, 2 of a corner selects edge a, b, c. Outward for a right-handed a, b, c. */
const FACES = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [0, 2, 3, 1], [4, 5, 7, 6]] as const;

/** An opaque or translucent body built from 2-column strips of a surface grid. */
export abstract class Solid3D extends Surface3D {
    /** Face opacity, 0..1. Set it before the first frame or call invalidate(). */
    faceAlpha = 1;
    /** Middle of the bounding box. */
    abstract centre: Vec3;
    /** Convex hexahedra filling the body; bit 0, 1, 2 of a corner index selects the edge. */
    abstract readonly pieces: readonly (readonly Vec3[])[];
    constructor(x: Float64Array, y: Float64Array, z: Float64Array, rows: number) {
        super(x, y, z, new Float64Array(x.length).fill(NaN), rows, 2);
        this.faceColor = [0, 0.447, 0.741];
    }

    override get opacity(): number { return this.faceAlpha; }

    protected override style(view: ViewState3D): Style3D {
        return { ...super.style(view), solid: true };
    }
}

/**
 * A parallelepiped given by a corner and its three edge vectors. It is a grid surface with one
 * 2 × 2 patch per face, separated by rows of NaN, so it shares the surface shaders.
 */
export class Box3D extends Solid3D {
    centre: Vec3;
    readonly pieces: readonly (readonly Vec3[])[];

    constructor(origin: Vec3, a: Vec3, b: Vec3, c: Vec3) {
        const det = a[0] * (b[1] * c[2] - b[2] * c[1]) - a[1] * (b[0] * c[2] - b[2] * c[0]) + a[2] * (b[0] * c[1] - b[1] * c[0]);
        // A left-handed triple would turn the faces inside out.
        const [u, v] = det < 0 ? [b, a] : [a, b];
        const rows = FACES.length * 3 - 1;
        const [x, y, z] = [0, 1, 2].map(k => {
            const out = new Float64Array(rows * 2).fill(NaN);
            FACES.forEach((face, f) => {
                // Grid order (0,0) (0,1) (1,0) (1,1) from the cyclic corner order.
                [face[0], face[1], face[3], face[2]].forEach((n, i) => {
                    out[f * 6 + i] = origin[k]! + (n & 1 ? u[k]! : 0) + (n & 2 ? v[k]! : 0) + (n & 4 ? c[k]! : 0);
                });
            });
            return out;
        });
        super(x!, y!, z!, rows);
        this.pieces = [Array.from({ length: 8 }, (_, n) =>
            [0, 1, 2].map(k => origin[k]! + (n & 1 ? u[k]! : 0) + (n & 2 ? v[k]! : 0) + (n & 4 ? c[k]! : 0)) as unknown as Vec3)];
        this.centre = [0, 1, 2].map(k => origin[k]! + (a[k]! + b[k]! + c[k]!) / 2) as unknown as Vec3;
    }

    // No edges of the far side: they would show through translucent faces and across a cut.
    protected override style(view: ViewState3D): Style3D {
        return { ...super.style(view), frontEdges: true };
    }
}

/** Point of a path in the x-y plane. */
export type Vec2 = readonly [number, number];

interface Sweep { pieces: Vec3[][]; points: Float64Array[]; faces: Float64Array; rows: number; edgeStart: number; edges: number; centre: Vec3 }

/** Faces and outline of a rectangle of `width` × [z0, z1] swept along a path in the x-y plane. */
function sweep(path: readonly Vec2[], width: number, z0: number, z1: number, closed: boolean): Sweep {
    const n = path.length;
    const dirs: Vec2[] = [];
    for (let i = 0; i + 1 < n; i++) {
        const dx = path[i + 1]![0] - path[i]![0], dy = path[i + 1]![1] - path[i]![1], len = Math.hypot(dx, dy);
        dirs.push([dx / len, dy / len]);
    }
    // Offset from the centre line to the left side wall at every point (mitred joints).
    const side = path.map((_, i): Vec2 => {
        const a = dirs[i - 1] ?? (closed ? dirs[n - 2]! : dirs[0]!);
        const b = dirs[i] ?? (closed ? dirs[0]! : dirs[n - 2]!);
        const tx = a[0] + b[0], ty = a[1] + b[1], len = Math.hypot(tx, ty);
        const cos = len / 2;   // of half the turning angle
        const d = width / 2 / Math.max(cos, 0.25);
        return len > 1e-9 ? [-ty / len * d, tx / len * d] : [-b[1] * width / 2, b[0] * width / 2];
    });
    // Corners of the cross-section: bottom left, bottom right, top right, top left.
    const corner = (i: number, k: number): Vec3 => {
        const s = k === 0 || k === 3 ? 1 : -1;
        return [path[i]![0] + s * side[i]![0], path[i]![1] + s * side[i]![1], k < 2 ? z0 : z1];
    };
    const gap: Vec3 = [NaN, NaN, NaN];
    const out: Vec3[] = [];
    for (let k = 0; k < 4; k++) {
        for (let i = 0; i < n; i++) out.push(corner(i, (k + 1) % 4), corner(i, k));
        out.push(gap, gap);
    }
    if (!closed) {
        out.push(corner(0, 0), corner(0, 1), corner(0, 3), corner(0, 2), gap, gap);
        out.push(corner(n - 1, 1), corner(n - 1, 0), corner(n - 1, 2), corner(n - 1, 3));
    } else out.length -= 2;
    const rows = out.length / 2;
    // Outline as separate point pairs after the grid: the four long edges and the two ends.
    // The colour value of the two points holds the grid rows of the two faces meeting at the edge,
    // so that the shader can hide edges of faces which point away.
    const edgeStart = out.length;
    const faces: number[] = [];
    const strip = (k: number, i: number) => k * (n + 1) + i;
    for (let k = 0; k < 4; k++) for (let i = 0; i + 1 < n; i++) {
        out.push(corner(i, k), corner(i + 1, k));
        faces.push(strip(k, i), strip((k + 3) % 4, i));
    }
    if (!closed) for (const [i, cap] of [[0, 0], [n - 1, 3]] as const) for (let k = 0; k < 4; k++) {
        out.push(corner(i, k), corner(i, (k + 1) % 4));
        faces.push(strip(k, i && n - 2), 4 * (n + 1) + cap);
    }
    const values = new Float64Array(out.length).fill(NaN);
    values.set(faces, edgeStart);
    const mid = (j: 0 | 1) => {
        let lo = Infinity, hi = -Infinity;
        for (const p of path) { lo = Math.min(lo, p[j]); hi = Math.max(hi, p[j]); }
        return (lo + hi) / 2;
    };
    // One piece per segment: along the path, across it, upwards.
    const pieces = path.slice(1).map((_, i) =>
        [0, 1, 2, 3, 4, 5, 6, 7].map(m => corner(i + (m & 1), m & 4 ? (m & 2 ? 3 : 2) : (m & 2 ? 0 : 1))));
    return {
        pieces,
        points: [0, 1, 2].map(k => Float64Array.from(out, p => p[k]!)),
        faces: values,
        rows, edgeStart, edges: (out.length - edgeStart) / 2, centre: [mid(0), mid(1), (z0 + z1) / 2],
    };
}

/** A waveguide or ring: a rectangular cross-section swept along a path. */
export class Waveguide3D extends Solid3D {
    centre: Vec3;
    readonly pieces: readonly (readonly Vec3[])[];
    private readonly edgeStart: number;
    private readonly edges: number;

    constructor(path: readonly Vec2[], width: number, z0: number, z1: number, closed = false) {
        const s = sweep(path, width, z0, z1, closed);
        super(s.points[0]!, s.points[1]!, s.points[2]!, s.rows);
        this.c = s.faces;
        this.pieces = s.pieces;
        this.centre = s.centre;
        this.edgeStart = s.edgeStart;
        this.edges = s.edges;
    }

    // The values in `c` are face indices, not colour data.
    protected override measure(): Extent3D {
        return { ...super.measure(), c: emptyRange() };
    }

    // Only the outline is drawn, not the joints between the segments of the path.
    protected override style(view: ViewState3D): Style3D {
        const style = super.style(view);
        return { ...style, topology: 1 as const, lines: style.lines ? this.edges : 0 };
    }

    protected override drawLines(pass: GPURenderPassEncoder, count: number): void {
        pass.draw(6, count, 0, this.edgeStart / 2);
    }
}

/** An axis limit cutting through bodies: the data plane `axis` = `value`, seen from `side` (-1 or 1). */
export interface CutPlane { axis: number; value: number; side: number }

/** Faces that close a body where the axis limits cut it open. */
export class Cap3D extends Surface3D {
    private constructor(x: Float64Array, y: Float64Array, z: Float64Array, private readonly alpha: number) {
        super(x, y, z, new Float64Array(x.length).fill(NaN), x.length / 2, 2);
        this.edgeColor = 'none';
    }

    /** The cut faces of `body` on the given planes, or null if no plane passes through it. */
    static of(body: Solid3D, planes: readonly CutPlane[]): Cap3D | null {
        const out: Vec3[] = [];
        const gap: Vec3 = [NaN, NaN, NaN];
        for (const { axis, value, side } of planes) {
            const a = (axis + 1) % 3, b = (axis + 2) % 3;
            for (const piece of body.pieces) {
                if (!piece.some(p => p[axis]! < value) || !piece.some(p => p[axis]! > value)) continue;
                // Where the edges cross the plane.
                const cut: Vec3[] = [];
                piece.forEach((p, n) => {
                    for (const bit of [1, 2, 4]) {
                        const q = piece[n | bit]!;
                        if (n & bit || (p[axis]! < value) === (q[axis]! < value)) continue;
                        const t = (value - p[axis]!) / (q[axis]! - p[axis]!);
                        cut.push([0, 1, 2].map(k => p[k]! + t * (q[k]! - p[k]!)) as unknown as Vec3);
                    }
                });
                // A convex polygon, counter-clockwise as seen from the camera's side.
                const ma = cut.reduce((s, p) => s + p[a]!, 0) / cut.length;
                const mb = cut.reduce((s, p) => s + p[b]!, 0) / cut.length;
                const angle = (p: Vec3) => side * Math.atan2(p[b]! - mb, p[a]! - ma);
                cut.sort((p, q) => angle(p) - angle(q));
                // As a 2-column strip that zig-zags across the polygon.
                for (let r = 0; r < Math.ceil(cut.length / 2); r++) out.push(cut[(cut.length - r) % cut.length]!, cut[1 + r]!);
                out.push(gap, gap);
            }
        }
        if (!out.length) return null;
        const [x, y, z] = [0, 1, 2].map(k => Float64Array.from(out, p => p[k]!));
        // Denser than a translucent body's own faces, so that the filling is clearly visible.
        const alpha = body.faceAlpha < 1 ? Math.min(0.9, body.faceAlpha + 0.15) : 1;
        const cap = new Cap3D(x!, y!, z!, alpha);
        cap.faceColor = body.faceColor;
        return cap;
    }

    override get opacity(): number { return this.alpha; }

    protected override style(view: ViewState3D): Style3D {
        return { ...super.style(view), hatched: true };
    }
}

/** Removes repeated neighbouring points and rejects paths that cannot be swept. */
function cleanPath(fn: string, points: readonly Vec2[]): Vec2[] {
    const out = points.filter((p, i) => i === 0 || Math.hypot(p[0] - points[i - 1]![0], p[1] - points[i - 1]![1]) > 0);
    if (out.length < 2) throw new Error(`${fn}: the path needs at least two different points`);
    return out;
}

function points2(fn: string, name: string, v: unknown): Vec2[] {
    if (!Array.isArray(v) || v.length < 2) throw new Error(`${fn}: "${name}" must be a list of at least two [x, y] points`);
    return v.map((p: ArrayLike<number>): Vec2 => {
        if (!p || p.length !== 2) throw new Error(`${fn}: "${name}" must be a list of [x, y] points`);
        return [finite(fn, name, p[0]), finite(fn, name, p[1])];
    });
}

/** The Bezier curve through the first and last pole, shaped by the others (de Casteljau). */
function bezier(poles: readonly Vec2[], samples = 200): Vec2[] {
    return Array.from({ length: samples + 1 }, (_, s) => {
        const t = s / samples;
        const p = poles.map(q => [q[0], q[1]] as [number, number]);
        for (let m = p.length - 1; m > 0; m--) {
            for (let i = 0; i < m; i++) {
                p[i] = [p[i]![0] + (p[i + 1]![0] - p[i]![0]) * t, p[i]![1] + (p[i + 1]![1] - p[i]![1]) * t];
            }
        }
        return p[0]!;
    });
}

/** Path, width and height of an addwaveguide() call. Consumes the geometry properties of `p`. */
export function waveguideGeometry(fn: string, p: Map<string, unknown>): Waveguide3D {
    const poles = take(p, 'poles'), path = take(p, 'path');
    if ((poles === undefined) === (path === undefined)) throw new Error(`${fn}: give either "poles" or "path"`);
    const line = poles !== undefined ? bezier(points2(fn, 'poles', poles)) : points2(fn, 'path', path);
    const width = finite(fn, 'width', take(p, 'width'));
    if (width <= 0) throw new Error(`${fn}: "width" must be positive`);
    const [z, span] = interval(fn, p, 'z');
    return new Waveguide3D(cleanPath(fn, line), width, z - span / 2, z + span / 2);
}

/** A ring or a part of one, as addring() in Lumerical. Angles in degrees, anticlockwise from +x. */
export function ringGeometry(fn: string, p: Map<string, unknown>): Waveguide3D {
    const num = (key: string, name: string, fallback?: number) => {
        const v = take(p, key);
        return v === undefined && fallback !== undefined ? fallback : finite(fn, name, v);
    };
    const x = num('x', 'x', 0), y = num('y', 'y', 0);
    const inner = num('innerradius', 'inner radius'), outer = num('outerradius', 'outer radius');
    if (!(inner >= 0 && outer > inner)) throw new Error(`${fn}: need 0 <= "inner radius" < "outer radius"`);
    const start = num('thetastart', 'theta start', 0), stop = num('thetastop', 'theta stop', 360);
    // As in Lumerical the arc runs anticlockwise from start to stop; equal angles give a full ring.
    const sweepDeg = ((stop - start) % 360 + 360) % 360 || 360;
    const steps = Math.max(2, Math.ceil(sweepDeg / 2));
    const r = (inner + outer) / 2;
    const path = Array.from({ length: steps + 1 }, (_, i): Vec2 => {
        const t = (start + sweepDeg * i / steps) * Math.PI / 180;
        return [x + r * Math.cos(t), y + r * Math.sin(t)];
    });
    const [z, span] = interval(fn, p, 'z');
    return new Waveguide3D(path, outer - inner, z - span / 2, z + span / 2, sweepDeg === 360);
}

/** Property names ignore case, spaces and underscores: 'x span', 'xSpan' and 'x_span' are the same. */
export function boxProps(fn: string, args: readonly unknown[]): Map<string, unknown> {
    let pairs: [unknown, unknown][];
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null && !Array.isArray(args[0])) {
        pairs = Object.entries(args[0]);
    } else {
        if (args.length % 2 !== 0) throw new Error(`${fn}: properties must be name/value pairs`);
        pairs = [];
        for (let i = 0; i < args.length; i += 2) pairs.push([args[i], args[i + 1]]);
    }
    return new Map(pairs.map(([k, v]) => {
        if (typeof k !== 'string') throw new Error(`${fn}: property names must be strings`);
        return [k.toLowerCase().replace(/[\s_]/g, ''), v];
    }));
}

function finite(fn: string, name: string, v: unknown): number {
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${fn}: "${name}" must be a finite number`);
    return v;
}

export function vec3(fn: string, name: string, v: unknown): Vec3 {
    const a = v as ArrayLike<number>;
    if (!a || a.length !== 3) throw new Error(`${fn}: ${name} must be [x, y, z]`);
    return [finite(fn, name, a[0]), finite(fn, name, a[1]), finite(fn, name, a[2])];
}

/** Removes and returns a property. */
function take(p: Map<string, unknown>, key: string): unknown {
    const v = p.get(key);
    p.delete(key);
    return v;
}

/** Centre and span of one axis from 'x' / 'x span' or 'x min' / 'x max'. */
function interval(fn: string, p: Map<string, unknown>, axis: string): [number, number] {
    const [mid, span, min, max] = [axis, `${axis}span`, `${axis}min`, `${axis}max`].map(k => take(p, k));
    if (min !== undefined || max !== undefined) {
        if (mid !== undefined || span !== undefined) throw new Error(`${fn}: give either "${axis}" / "${axis} span" or "${axis} min" / "${axis} max"`);
        const lo = finite(fn, `${axis} min`, min), hi = finite(fn, `${axis} max`, max);
        if (hi < lo) throw new Error(`${fn}: "${axis} max" is below "${axis} min"`);
        return [(lo + hi) / 2, hi - lo];
    }
    const s = finite(fn, `${axis} span`, span);
    if (s < 0) throw new Error(`${fn}: "${axis} span" must not be negative`);
    return [mid === undefined ? 0 : finite(fn, axis, mid), s];
}

/** Rotates v by `deg` degrees about the global axis k (right-hand rule). */
function rotate(v: Vec3, k: number, deg: number): Vec3 {
    const t = deg * Math.PI / 180, co = Math.cos(t), si = Math.sin(t);
    const i = (k + 1) % 3, j = (k + 2) % 3;
    const out: [number, number, number] = [...v];
    out[i] = co * v[i]! - si * v[j]!;
    out[j] = si * v[i]! + co * v[j]!;
    return out;
}

/**
 * Corner and edges of an addrect() call. Consumes the geometry properties of `p`.
 * As in Lumerical, up to three rotations about the centre are applied in order.
 */
export function rectGeometry(fn: string, p: Map<string, unknown>): [Vec3, Vec3, Vec3, Vec3] {
    const iv = AXES.map(a => interval(fn, p, a));
    let edges = iv.map(([, s], k) => [0, 1, 2].map(i => i === k ? s : 0) as unknown as Vec3);
    ORDINALS.forEach((ord, i) => {
        const axis = take(p, `${ord}axis`), angle = take(p, `rotation${i + 1}`);
        if (axis === undefined || axis === 'none') return;
        const k = AXES.indexOf(axis as typeof AXES[number]);
        if (k < 0) throw new Error(`${fn}: "${ord} axis" must be 'x', 'y', 'z' or 'none'`);
        const deg = angle === undefined ? 0 : finite(fn, `rotation ${i + 1}`, angle);
        edges = edges.map(e => rotate(e, k, deg));
    });
    const origin = [0, 1, 2].map(k => iv[k]![0] - (edges[0]![k]! + edges[1]![k]! + edges[2]![k]!) / 2) as unknown as Vec3;
    return [origin, edges[0]!, edges[1]!, edges[2]!];
}

/** Applies the appearance properties and rejects whatever is left over. */
export function styleBox(fn: string, box: Solid3D, p: Map<string, unknown>): void {
    const rgb = (v: unknown): RGB => parseColor(v as string | number[]).slice(0, 3) as RGB;
    for (const [k, v] of p) {
        switch (k) {
            case 'color': case 'facecolor': box.faceColor = v === 'none' ? 'none' : rgb(v); break;
            case 'alpha': case 'facealpha': {
                const a = finite(fn, k, v);
                if (a < 0 || a > 1) throw new Error(`${fn}: alpha must be between 0 and 1`);
                box.faceAlpha = a;
                break;
            }
            case 'edgecolor': box.edgeColor = v === 'none' ? 'none' : rgb(v); break;
            case 'linewidth': box.lineWidth = finite(fn, k, v); break;
            default: throw new Error(`${fn}: unknown property "${k}"`);
        }
    }
    // The outline of a swept body includes its far side, which would make it look hollow.
    if (box instanceof Waveguide3D && box.faceAlpha < 1 && !p.has('edgecolor')) box.edgeColor = 'none';
}
