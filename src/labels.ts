// Text of titles, axis labels and legends: plain, TeX-like markup, or LaTeX formulas.
import type { Font } from "opentype.js";
import { flattenC, flattenQ, offsetPath, textMesh, textShapes } from "./font-utils.js";
import type { PathCmd, TextMesh } from "./font-utils.js";
import { svgOutline } from "./svg-outline.js";
import earcut from "earcut";

/**
 * 'none' – the string as it is; 'tex' – a small subset of TeX: \alpha, x^2, a_{ij};
 * 'latex' – formulas between $…$, typeset by the renderer given to setLatexRenderer().
 */
export type Interpreter = 'none' | 'tex' | 'latex';

/** Converts a TeX formula to an SVG string with glyphs as paths (see the webgpu-plot/latex module). */
export type LatexRenderer = (tex: string, display: boolean) => string;

export interface Label extends TextMesh {
    /** Extent above and below the baseline, px. */
    ascent: number; descent: number;
}

type Piece =
    | { text: string; x: number; y: number; size: number }
    | { shape: PathCmd[] };

interface Layout { pieces: Piece[]; width: number; ascent: number; descent: number }

let renderer: LatexRenderer | null = null;
let warned = false;
const listeners = new Set<() => void>();
const meshes = new WeakMap<Font, Map<string, Label>>();
const CACHE_LIMIT = 500;
let version = 0;

/** Enables `interpreter: 'latex'`; null disables it again. */
export function setLatexRenderer(fn: LatexRenderer | null): void {
    renderer = fn;
    version++;
    for (const f of listeners) f();
}

/** @internal Called when labels have to be typeset anew. Returns the unsubscribe function. */
export function onLabelsChanged(fn: () => void): () => void {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

const SYMBOLS: Record<string, string> = {
    alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', iota: 'ι',
    kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ',
    phi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
    Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', times: '×', div: '÷', pm: '±', cdot: '·', circ: '°', deg: '°',
    leq: '≤', geq: '≥', neq: '≠', approx: '≈', infty: '∞', partial: '∂', sum: '∑', int: '∫', sqrt: '√',
};

/** 'tex' markup: symbols and (nested) sub- and superscripts. */
function layoutTex(source: string, font: Font, size: number): Layout {
    const out: Layout = { pieces: [], width: 0, ascent: size * 0.75, descent: size * 0.25 };
    let i = 0;
    const word = (): string | null => {
        const m = /^\\([A-Za-z]+|.)/.exec(source.slice(i));
        if (!m) return null;
        i += m[0].length;
        return SYMBOLS[m[1]!] ?? (/^[A-Za-z]/.test(m[1]!) ? m[0] : m[1]!);
    };
    /** Sets characters from x on until the closing brace; returns where they end. */
    const run = (x: number, y: number, s: number, single: boolean): number => {
        let text = '';
        const flush = () => {
            if (!text) return;
            out.pieces.push({ text, x, y, size: s });
            x += textMesh(text, font, s).width;
            out.ascent = Math.max(out.ascent, s * 0.75 - y);
            out.descent = Math.max(out.descent, s * 0.25 + y);
            text = '';
        };
        while (i < source.length) {
            const c = source[i]!;
            if (c === '}') { i++; if (!single) break; continue; }
            if (c === '{') { i++; flush(); x = run(x, y, s, false); }
            else if (c === '^' || c === '_') {
                i++;
                flush();
                const small = s * 0.7, dy = c === '^' ? -s * 0.4 : s * 0.2;
                if (source[i] === '{') { i++; x = run(x, y + dy, small, false); }
                else x = run(x, y + dy, small, true);
            } else if (c === '\\') text += word() ?? source[i++]!;
            else { text += c; i++; }
            if (single) break;
        }
        flush();
        return x;
    };
    out.width = run(0, 0, size, false);
    // Unmatched closing braces end the outer run early: keep the rest as it is.
    while (i < source.length) out.width = run(out.width, 0, size, false);
    return out;
}

/** 'latex': plain text with formulas between $…$ or $$…$$. Null when a formula cannot be typeset. */
function layoutLatex(source: string, font: Font, size: number): Layout | null {
    const parts = source.split(/(\$\$[^$]+\$\$|\$[^$]+\$)/);
    if (parts.length === 1) return null;
    if (!renderer) {
        if (!warned) console.warn("interpreter 'latex' needs a renderer: import { latexToSvg } from 'webgpu-plot/latex'; setLatexRenderer(latexToSvg)");
        warned = true;
        return null;
    }
    const out: Layout = { pieces: [], width: 0, ascent: size * 0.75, descent: size * 0.25 };
    for (let k = 0; k < parts.length; k++) {
        const part = parts[k]!;
        if (!part) continue;
        if (k % 2 === 0) {
            out.pieces.push({ text: part, x: out.width, y: 0, size });
            out.width += textMesh(part, font, size).width;
            continue;
        }
        const display = part.startsWith('$$');
        const formula = svgOutline(renderer(part.slice(display ? 2 : 1, display ? -2 : -1), display), size);
        if (!formula) return null;
        for (const shape of formula.shapes) out.pieces.push({ shape: offsetPath(shape, out.width, 0) });
        for (const t of formula.texts) out.pieces.push({ text: t.text, x: out.width + t.x, y: t.y, size: t.size });
        out.width += formula.width;
        out.ascent = Math.max(out.ascent, formula.ascent);
        out.descent = Math.max(out.descent, formula.descent);
    }
    return out;
}

function layout(text: string, font: Font, size: number, interpreter: Interpreter): Layout | null {
    if (interpreter === 'tex' && /[\\^_{}]/.test(text)) return layoutTex(text, font, size);
    if (interpreter === 'latex' && text.includes('$')) return layoutLatex(text, font, size);
    return null;
}

/** Triangles of a filled outline; contours inside an odd number of others are holes. */
function fillTriangles(path: readonly PathCmd[], out: number[]): void {
    const contours: number[][] = [];
    let current: number[] = [];
    let cx = 0, cy = 0;
    const close = () => { if (current.length >= 6) contours.push(current); current = []; };
    for (const c of path) {
        if (c.type === 'Z') { close(); continue; }
        if (c.type === 'M') { close(); current = [c.x, c.y]; }
        else if (c.type === 'L') current.push(c.x, c.y);
        else if (c.type === 'Q') flattenQ(current, cx, cy, c.x1, c.y1, c.x, c.y, 1, 1, 0.05, 0);
        else flattenC(current, cx, cy, c.x1, c.y1, c.x2, c.y2, c.x, c.y, 1, 1, 0.05, 0);
        cx = c.x; cy = c.y;
    }
    close();

    const inside = (p: number[], x: number, y: number) => {
        let hit = false;
        for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
            if ((p[i + 1]! > y) !== (p[j + 1]! > y) && x < (p[j]! - p[i]!) * (y - p[i + 1]!) / (p[j + 1]! - p[i + 1]!) + p[i]!) hit = !hit;
        }
        return hit;
    };
    const around = contours.map(c => contours.filter(o => o !== c && inside(o, c[0]!, c[1]!)));
    contours.forEach((outer, i) => {
        const depth = around[i]!.length;
        if (depth % 2) return;
        const flat = [...outer], holes: number[] = [];
        contours.forEach((hole, j) => {
            if (around[j]!.length !== depth + 1 || !around[j]!.includes(outer)) return;
            holes.push(flat.length / 2);
            flat.push(...hole);
        });
        for (const k of earcut(flat, holes)) out.push(flat[2 * k]!, flat[2 * k + 1]!);
    });
}

/** Triangle mesh and extent of a label; cached, so formulas are typeset once. */
export function labelMesh(text: string, font: Font, size: number, interpreter: Interpreter = 'none'): Label {
    let cache = meshes.get(font);
    if (!cache) meshes.set(font, cache = new Map());
    const key = `${version}|${interpreter}|${size}|${text}`;
    let label = cache.get(key);
    if (label) return label;

    const l = layout(text, font, size, interpreter);
    if (!l) {
        label = { ...textMesh(text, font, size), ascent: size * 0.75, descent: size * 0.25 };
    } else {
        const xy: number[] = [];
        for (const p of l.pieces) {
            if ('shape' in p) { fillTriangles(p.shape, xy); continue; }
            const m = textMesh(p.text, font, p.size).xy;
            for (let i = 0; i < m.length; i += 2) xy.push(m[i]! + p.x, m[i + 1]! + p.y);
        }
        label = { xy: Float32Array.from(xy), width: l.width, ascent: l.ascent, descent: l.descent };
    }
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(key, label);
    return label;
}

/** Outlines of a label for vector export, in the same coordinates as its mesh. */
export function labelShapes(text: string, font: Font, size: number, interpreter: Interpreter = 'none'): PathCmd[][] {
    const l = layout(text, font, size, interpreter);
    if (!l) return textShapes(text, font, size);
    return l.pieces.flatMap(p => 'shape' in p ? [p.shape] : textShapes(p.text, font, p.size).map(s => offsetPath(s, p.x, p.y)));
}

/** Room a label needs beyond a plain line of text of the same size (tall formulas). */
export function labelOverhang(label: Label, size: number): { above: number; below: number } {
    return { above: Math.max(0, label.ascent - size * 0.75), below: Math.max(0, label.descent - size * 0.25) };
}
