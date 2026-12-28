// Placement of place, water and street names over a map.
import type { Font } from "opentype.js";
import { textMesh } from "./font-utils.js";
import type { TextMesh } from "./font-utils.js";
import type { LabelKind, TileData } from "./map-tiles.js";

/** A tile as it appears on screen: its corner in cell px and px per tile unit. */
export interface PlacedTile { data: TileData; x: number; y: number; scale: number }

export interface LabelOptions {
    font: Font;
    fontSize: number;
    zoom: number;
    /** Area to label, in cell px. */
    left: number; top: number; right: number; bottom: number;
}

const PRIORITY: Record<LabelKind, number> = { city: 0, town: 1, water: 2, village: 3, suburb: 4, road: 5 };
const MIN_ZOOM: Record<LabelKind, number> = { city: 0, town: 8, water: 3, village: 11, suburb: 11, road: 13 };
const SIZE: Record<LabelKind, number> = { city: 1.1, town: 0.95, water: 0.85, village: 0.85, suburb: 0.8, road: 0.75 };
const MAX_LABELS = 140;

interface Candidate { text: string; kind: LabelKind; rank: number; x: number; y: number; angle: number; mesh: TextMesh; size: number }

/** Point at arc length `s` of a polyline of x, y pairs. */
function along(p: readonly number[], s: number): [number, number] {
    for (let i = 0; i + 3 < p.length; i += 2) {
        const len = Math.hypot(p[i + 2]! - p[i]!, p[i + 3]! - p[i + 1]!);
        if (s <= len) {
            const t = len > 0 ? s / len : 0;
            return [p[i]! + (p[i + 2]! - p[i]!) * t, p[i + 1]! + (p[i + 3]! - p[i + 1]!) * t];
        }
        s -= len;
    }
    return [p[p.length - 2]!, p[p.length - 1]!];
}

function candidates(tiles: readonly PlacedTile[], o: LabelOptions): Candidate[] {
    const out: Candidate[] = [];
    for (const t of tiles) {
        for (const label of t.data.labels) {
            if (o.zoom < MIN_ZOOM[label.kind]) continue;
            const size = Math.round(o.fontSize * SIZE[label.kind]);
            const p = label.points.map((v, i) => (i % 2 ? t.y : t.x) + v * t.scale);
            let x = p[0]!, y = p[1]!, angle = 0;
            let mesh: TextMesh | null = null;

            if (label.kind === 'road') {
                let total = 0;
                for (let i = 0; i + 3 < p.length; i += 2) total += Math.hypot(p[i + 2]! - p[i]!, p[i + 3]! - p[i + 1]!);
                // Cheap rejection before the text is measured.
                if (total < label.text.length * size * 0.45) continue;
                mesh = textMesh(label.text, o.font, size);
                if (total < mesh.width + 10) continue;
                const a = along(p, (total - mesh.width) / 2), b = along(p, (total + mesh.width) / 2);
                const dx = b[0] - a[0], dy = b[1] - a[1];
                // Straight text only fits where the street hardly bends.
                if (Math.hypot(dx, dy) < mesh.width * 0.92) continue;
                [x, y] = along(p, total / 2);
                angle = Math.atan2(dy, dx);
                if (angle > Math.PI / 2) angle -= Math.PI;
                if (angle <= -Math.PI / 2) angle += Math.PI;
            }
            if (x < o.left || x > o.right || y < o.top || y > o.bottom) continue;
            out.push({ text: label.text, kind: label.kind, rank: label.rank, x, y, angle, size, mesh: mesh ?? textMesh(label.text, o.font, size) });
        }
    }
    return out.sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.rank - b.rank);
}

/** Triangle vertices (x, y in cell px) of the labels that fit without overlapping, most important first. */
export function layoutLabels(tiles: readonly PlacedTile[], o: LabelOptions): Float32Array<ArrayBuffer> {
    // Occupied circles, bucketed so that only neighbours are compared; a bucket is wider than two radii.
    const taken = new Map<string, [number, number, number][]>();
    const bucket = o.fontSize * 2;
    const collides = ([x, y, r]: [number, number, number]) => {
        const i = Math.floor(x / bucket), j = Math.floor(y / bucket);
        for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
            if (taken.get(`${i + di},${j + dj}`)?.some(([tx, ty, tr]) => Math.hypot(x - tx, y - ty) < r + tr)) return true;
        }
        return false;
    };
    const names: { text: string; x: number; y: number }[] = [];
    const placed: Candidate[] = [];

    for (const c of candidates(tiles, o)) {
        if (placed.length >= MAX_LABELS) break;
        if (names.some(n => n.text === c.text && Math.hypot(n.x - c.x, n.y - c.y) < 300)) continue;
        // The text box is approximated by circles along its baseline, which also works rotated.
        const r = c.size * 0.6, count = Math.max(1, Math.ceil(c.mesh.width / c.size));
        const circles = Array.from({ length: count }, (_, i): [number, number, number] => {
            const u = c.mesh.width * ((i + 0.5) / count - 0.5);
            return [c.x + u * Math.cos(c.angle), c.y + u * Math.sin(c.angle), r];
        });
        if (circles.some(collides)) continue;
        for (const circle of circles) {
            const cell = `${Math.floor(circle[0] / bucket)},${Math.floor(circle[1] / bucket)}`;
            const list = taken.get(cell);
            if (list) list.push(circle); else taken.set(cell, [circle]);
        }
        names.push(c);
        placed.push(c);
    }

    const out = new Float32Array(placed.reduce((sum, c) => sum + c.mesh.xy.length, 0));
    let k = 0;
    for (const c of placed) {
        const cos = Math.cos(c.angle), sin = Math.sin(c.angle), xy = c.mesh.xy;
        for (let i = 0; i < xy.length; i += 2) {
            const u = xy[i]! - c.mesh.width / 2, v = xy[i + 1]! + c.size * 0.35;
            out[k++] = c.x + u * cos - v * sin;
            out[k++] = c.y + u * sin + v * cos;
        }
    }
    return out;
}
