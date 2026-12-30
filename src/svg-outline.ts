// Turns the SVG that MathJax produces into filled outlines. Only what that output uses is supported.
import type { PathCmd } from "./font-utils.js";

export interface SvgOutline {
    /** Filled shapes in px: origin at the start of the baseline, y down. */
    shapes: PathCmd[][];
    /** <text> elements: characters the math font lacks, to be set in the plot font. */
    texts: { text: string; x: number; y: number; size: number }[];
    width: number; ascent: number; descent: number;
}

/** Affine transform [a, b, c, d, e, f] as in SVG. */
type Matrix = readonly [number, number, number, number, number, number];

const multiply = (m: Matrix, n: Matrix): Matrix => [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

const numbers = (s: string): number[] => (s.match(/-?(?:\d*\.)?\d+(?:e-?\d+)?/gi) ?? []).map(Number);

function parseTransform(s: string): Matrix {
    let m: Matrix = [1, 0, 0, 1, 0, 0];
    for (const [, name, args] of s.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
        const v = numbers(args!);
        if (name === 'translate') m = multiply(m, [1, 0, 0, 1, v[0]!, v[1] ?? 0]);
        else if (name === 'scale') m = multiply(m, [v[0]!, 0, 0, v[1] ?? v[0]!, 0, 0]);
        else if (name === 'matrix') m = multiply(m, v as unknown as Matrix);
    }
    return m;
}

/** Path data → commands, with H, V, S and T expanded. */
function parsePath(d: string, m: Matrix): PathCmd[] {
    const out: PathCmd[] = [];
    const X = (x: number, y: number) => m[0] * x + m[2] * y + m[4];
    const Y = (x: number, y: number) => m[1] * x + m[3] * y + m[5];
    let x = 0, y = 0, startX = 0, startY = 0;
    /** Last control point, for the smooth commands. */
    let qx: number | null = null, qy = 0, cx: number | null = null, cy = 0;
    for (const [, letter, args] of d.matchAll(/([MLHVCSQTZ])([^MLHVCSQTZ]*)/gi)) {
        const cmd = letter!.toUpperCase(), relative = letter !== cmd;
        const v = numbers(args!);
        if (cmd === 'Z') { out.push({ type: 'Z' }); x = startX; y = startY; qx = cx = null; continue; }
        const size = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2 }[cmd as 'M'];
        for (let i = 0; i + size <= v.length; i += size) {
            const bx = relative ? x : 0, by = relative ? y : 0;
            if (cmd === 'M' || cmd === 'L' || cmd === 'H' || cmd === 'V') {
                if (cmd === 'H') x = bx + v[i]!;
                else if (cmd === 'V') y = by + v[i]!;
                else { x = bx + v[i]!; y = by + v[i + 1]!; }
                const move = cmd === 'M' && i === 0;
                if (move) { startX = x; startY = y; }
                out.push(move ? { type: 'M', x: X(x, y), y: Y(x, y) } : { type: 'L', x: X(x, y), y: Y(x, y) });
                qx = cx = null;
            } else if (cmd === 'Q' || cmd === 'T') {
                const px: number = cmd === 'Q' ? bx + v[i]! : qx === null ? x : 2 * x - qx;
                const py: number = cmd === 'Q' ? by + v[i + 1]! : qx === null ? y : 2 * y - qy;
                x = bx + v[i + size - 2]!; y = by + v[i + size - 1]!;
                qx = px; qy = py; cx = null;
                out.push({ type: 'Q', x1: X(px, py), y1: Y(px, py), x: X(x, y), y: Y(x, y) });
            } else {
                const ax: number = cmd === 'C' ? bx + v[i]! : cx === null ? x : 2 * x - cx;
                const ay: number = cmd === 'C' ? by + v[i + 1]! : cx === null ? y : 2 * y - cy;
                const k = i + (cmd === 'C' ? 2 : 0);
                const px = bx + v[k]!, py = by + v[k + 1]!;
                x = bx + v[k + 2]!; y = by + v[k + 3]!;
                cx = px; cy = py; qx = null;
                out.push({ type: 'C', x1: X(ax, ay), y1: Y(ax, ay), x2: X(px, py), y2: Y(px, py), x: X(x, y), y: Y(x, y) });
            }
        }
    }
    return out;
}

const rectPath = (x: number, y: number, w: number, h: number): string => `M${x} ${y}H${x + w}V${y + h}H${x}Z`;

/** The border of a rectangle, stroke centred on it; the inner contour runs the other way, so it is a hole. */
const framePath = (x: number, y: number, w: number, h: number, t: number): string =>
    rectPath(x - t / 2, y - t / 2, w + t, h + t) + `M${x + t / 2} ${y + t / 2}V${y + h - t / 2}H${x + w - t / 2}V${y + t / 2}Z`;

/** A straight rule of width t, cut into dashes when asked. */
function rulePath(x1: number, y1: number, x2: number, y2: number, t: number, dashed: boolean): string {
    const length = Math.hypot(x2 - x1, y2 - y1);
    if (!length) return '';
    const ux = (x2 - x1) / length, uy = (y2 - y1) / length, nx = -uy * t / 2, ny = ux * t / 2;
    const dash = dashed ? 3 * t : length;
    let d = '';
    for (let a = 0; a < length; a += 2 * dash) {
        const b = Math.min(a + dash, length);
        const ax = x1 + ux * a, ay = y1 + uy * a, bx = x1 + ux * b, by = y1 + uy * b;
        d += `M${ax + nx} ${ay + ny}L${bx + nx} ${by + ny}L${bx - nx} ${by - ny}L${ax - nx} ${ay - ny}Z`;
    }
    return d;
}

/** Outlines of one formula at `fontSize` px per em, or null when the SVG reports a TeX error. */
export function svgOutline(svg: string, fontSize: number): SvgOutline | null {
    if (svg.includes('data-mjx-error') || svg.includes('data-mml-node="merror"')) return null;
    const out: SvgOutline = { shapes: [], texts: [], width: 0, ascent: 0, descent: 0 };
    const scale = fontSize / 1000;
    const stack: Matrix[] = [[scale, 0, 0, scale, 0, 0]];
    let root = true;
    let text: { m: Matrix; size: number; body: string } | null = null;

    for (const token of svg.match(/<[^>]*>|[^<]+/g) ?? []) {
        if (token[0] !== '<') { if (text) text.body += token; continue; }
        const tag = /^<(\/?)([\w:-]+)/.exec(token);
        if (!tag) continue;
        const [, closing, name] = tag;
        if (closing) {
            if (name === 'text' && text) {
                const body = text.body.replace(/&#x([\da-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
                    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
                out.texts.push({ text: body, x: text.m[4], y: text.m[5], size: text.size * Math.abs(text.m[0]) });
                text = null;
            }
            if (name === 'g' || name === 'svg') stack.pop();
            continue;
        }
        const attrs: Record<string, string> = {};
        for (const [, k, v] of token.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[k!] = v!;
        const num = (k: string, fallback = 0) => k in attrs ? parseFloat(attrs[k]!) : fallback;
        let m = stack[stack.length - 1]!;
        if (attrs.transform) m = multiply(m, parseTransform(attrs.transform));

        if (name === 'svg') {
            const [vx = 0, vy = 0, vw = 0, vh = 0] = numbers(attrs.viewBox ?? '');
            if (root) {
                root = false;
                out.width = vw * scale; out.ascent = -vy * scale; out.descent = (vy + vh) * scale;
            } else {
                // Nested viewports stretch brackets and arrows.
                const w = num('width', vw), h = num('height', vh);
                m = multiply(m, [1, 0, 0, 1, num('x'), num('y')]);
                if (vw && vh) m = multiply(m, [w / vw, 0, 0, h / vh, -vx * w / vw, -vy * h / vh]);
            }
        } else if (name === 'path' && attrs.d) {
            out.shapes.push(parsePath(attrs.d, m));
        } else if (name === 'rect' && !('data-bgcolor' in attrs)) {
            const x = num('x'), y = num('y'), w = num('width'), h = num('height');
            // Table frames and \boxed are outlines, fraction bars are filled.
            const frame = 'data-frame' in attrs || attrs.fill === 'none';
            out.shapes.push(parsePath(frame ? framePath(x, y, w, h, num('stroke-width', 70)) : rectPath(x, y, w, h), m));
        } else if (name === 'line') {
            out.shapes.push(parsePath(rulePath(
                num('x1'), num('y1'), num('x2'), num('y2'), num('stroke-width', 70), attrs.class === 'mjx-dashed'), m));
        } else if (name === 'text') {
            text = { m, size: parseFloat(attrs['font-size'] ?? '1000'), body: '' };
        }
        if ((name === 'g' || name === 'svg') && !token.endsWith('/>')) stack.push(m);
    }
    return out;
}
