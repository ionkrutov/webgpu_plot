// CPU counterpart of the line compute shaders, for vector export.
import { DASH_PATTERNS, modeOf } from "./line-gpu.js";
import { resolveMarker } from "./marker.js";
import type { Line } from "./line.js";
import type { VectorPainter } from "./painter.js";
import type { DrawPhase } from "./artist.js";

export interface PlotMap {
    toX(v: number): number; toY(v: number): number;
    /** Plot area in cell px. */
    left: number; top: number; right: number; bottom: number;
}

/** Points closer than this (px) cannot be told apart on paper. */
const CELL = 0.25;
/** Margin around the plot area kept outside the clip rectangle, px. */
const MARGIN = 20;

/** Clips a segment to the rectangle (Liang–Barsky); null when nothing is left. */
function clipSegment(x0: number, y0: number, x1: number, y1: number, m: PlotMap): [number, number, number, number] | null {
    let t0 = 0, t1 = 1;
    const dx = x1 - x0, dy = y1 - y0;
    const edges: [number, number][] = [
        [-dx, x0 - (m.left - MARGIN)], [dx, m.right + MARGIN - x0],
        [-dy, y0 - (m.top - MARGIN)], [dy, m.bottom + MARGIN - y0],
    ];
    for (const [p, q] of edges) {
        if (p === 0) { if (q < 0) return null; continue; }
        const t = q / p;
        if (p < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
        else       { if (t < t0) return null; if (t < t1) t1 = t; }
    }
    return [x0 + dx * t0, y0 + dy * t0, x0 + dx * t1, y0 + dy * t1];
}

/**
 * The visible part of a line as polylines; NaNs start a new one. Within one CELL of x a sorted line
 * keeps the first, lowest, highest and last point, so peaks survive and the size stays bounded.
 */
export function linePaths(xs: Float64Array, ys: Float64Array, sorted: boolean, map: PlotMap): number[][] {
    const paths: number[][] = [];
    let path: number[] = [];
    let px = NaN, py = NaN;                        // previous point
    const end = () => { if (path.length >= 4) paths.push(path); path = []; };
    const add = (x: number, y: number) => {
        if (Number.isNaN(px)) { px = x; py = y; return; }
        const s = clipSegment(px, py, x, y, map);
        px = x; py = y;
        if (!s) { end(); return; }
        const n = path.length;
        if (n && (Math.abs(path[n - 2]! - s[0]) > 1e-6 || Math.abs(path[n - 1]! - s[1]) > 1e-6)) end();
        if (!path.length) path.push(s[0], s[1]);
        path.push(s[2], s[3]);
    };

    let from = 0, to = xs.length;
    if (sorted) {
        // Only the points in view and one neighbour on each side.
        const lower = (inside: (x: number) => boolean) => {
            let lo = 0, hi = xs.length;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (inside(map.toX(xs[mid]!))) hi = mid; else lo = mid + 1; }
            return lo;
        };
        from = Math.max(0, lower(x => x >= map.left - MARGIN) - 1);
        to = Math.min(xs.length, lower(x => x > map.right + MARGIN) + 1);
    }

    let column = NaN;
    type Point = [index: number, x: number, y: number];
    let first: Point | null = null, low: Point | null = null, high: Point | null = null, last: Point | null = null;
    const flush = () => {
        if (!first) return;
        const kept = [first, low!, high!, last!].sort((a, b) => a[0] - b[0]);
        kept.forEach((p, i) => { if (i === 0 || p[0] !== kept[i - 1]![0]) add(p[1], p[2]); });
        first = null;
    };
    for (let i = from; i < to; i++) {
        const x = map.toX(xs[i]!), y = map.toY(ys[i]!);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { flush(); end(); px = NaN; continue; }
        if (!sorted) { add(x, y); continue; }
        const c = Math.floor(x / CELL);
        const point: Point = [i, x, y];
        if (!first || c !== column) { flush(); column = c; first = low = high = last = point; continue; }
        if (y < low![2]) low = point;
        if (y > high![2]) high = point;
        last = point;
    }
    flush();
    end();
    return paths;
}

/** Paints what the GPU draws in one phase: solid strokes, dashed strokes or markers. */
export function paintLine(line: Line, out: VectorPainter, map: PlotMap, phase: DrawPhase, phases: { fill: DrawPhase; stroke: DrawPhase; marker: DrawPhase }): void {
    if (!line.visible) return;
    const mode = modeOf(line.lineStyle);
    if ((phase === phases.fill && mode === 'solid') || (phase === phases.stroke && mode === 'dashed')) {
        out.stroke(linePaths(line.xData, line.yData, line.sorted, map), line.color, line.lineWidth, DASH_PATTERNS[line.lineStyle]);
    }
    const marker = line.marker;
    if (phase !== phases.marker || !marker || marker.shape === 'none') return;
    const resolved = resolveMarker(marker, line.color);
    const xs = line.xData, ys = line.yData, r = resolved.outerR;
    const seen = new Set<string>();
    for (let i = 0; i < xs.length; i++) {
        const x = map.toX(xs[i]!), y = map.toY(ys[i]!);
        if (!(x >= map.left - r && x <= map.right + r && y >= map.top - r && y <= map.bottom + r)) continue;
        // Coinciding markers are written once, which keeps huge scatter plots small.
        const key = `${Math.round(x / CELL)},${Math.round(y / CELL)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.marker(x, y, resolved);
    }
}
