// Argument parsing and binning of hist(), hist3() and heatmap().
import { isData } from "./plot-args.js";
import type { ColormapName } from "./colormap.js";
import { parseColor } from "./format.js";
import type { AxisData, RGB, RGBA } from "./styles.js";
import type { HeatmapData } from "./heatmap.js";

/** Name/value pairs or objects, names lower-cased. */
export function readProps(fn: string, args: readonly unknown[]): Map<string, unknown> {
    const out = new Map<string, unknown>();
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (typeof a === 'string' && i + 1 < args.length) out.set(a.toLowerCase(), args[++i]);
        else if (typeof a === 'object' && a !== null && !Array.isArray(a)) {
            for (const [k, v] of Object.entries(a)) out.set(k.toLowerCase(), v);
        } else throw new Error(`${fn}: expected property name/value pairs or an object`);
    }
    return out;
}

export function colorOrNone(v: unknown): RGBA | null {
    return v === 'none' ? null : parseColor(v as string | number[]);
}

function numbers(fn: string, v: unknown): number[] {
    if (!isData(v)) throw new Error(`${fn}: the data must be an array of numbers`);
    return Array.from(v as ArrayLike<number>, Number);
}

function range(values: readonly number[]): [number, number] {
    let lo = Infinity, hi = -Infinity;
    for (const v of values) if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    return !Number.isFinite(lo) ? [0, 1] : lo < hi ? [lo, hi] : [lo - 0.5, hi + 0.5];
}

/** Bin edges and centres along one direction. */
export interface Bins {
    edges: number[];
    centers: number[];
    /** With bin centres given, values beyond the ends count into the end bins, as in MATLAB. */
    open: boolean;
}

export function equalBins(fn: string, data: readonly number[], n: number): Bins {
    if (!Number.isInteger(n) || n < 1) throw new Error(`${fn}: the number of bins must be a positive integer`);
    const [lo, hi] = range(data), w = (hi - lo) / n;
    const edges = Array.from({ length: n + 1 }, (_, i) => i === n ? hi : lo + i * w);
    return { edges, centers: Array.from({ length: n }, (_, i) => lo + (i + 0.5) * w), open: false };
}

export function centeredBins(fn: string, centers: readonly number[]): Bins {
    const n = centers.length;
    if (!n || centers.some((c, i) => !Number.isFinite(c) || (i > 0 && c <= centers[i - 1]!))) {
        throw new Error(`${fn}: bin centres must be increasing numbers`);
    }
    const mid = Array.from({ length: n - 1 }, (_, i) => (centers[i]! + centers[i + 1]!) / 2);
    const first = n > 1 ? 2 * centers[0]! - mid[0]! : centers[0]! - 0.5;
    const last = n > 1 ? 2 * centers[n - 1]! - mid[n - 2]! : centers[0]! + 0.5;
    return { edges: [first, ...mid, last], centers: [...centers], open: true };
}

export function edgeBins(fn: string, edges: readonly number[]): Bins {
    if (edges.length < 2 || edges.some((e, i) => i > 0 && !(e > edges[i - 1]!))) {
        throw new Error(`${fn}: bin edges must be at least two increasing numbers`);
    }
    return { edges: [...edges], centers: edges.slice(1).map((e, i) => (e + edges[i]!) / 2), open: false };
}

/** Bin of a value, or -1. The last bin includes its upper edge. */
export function binOf({ edges, open }: Bins, v: number): number {
    const n = edges.length - 1;
    if (Number.isNaN(v)) return -1;
    if (v < edges[0]!) return open ? 0 : -1;
    if (v > edges[n]!) return open ? n - 1 : -1;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (edges[m]! <= v) lo = m; else hi = m - 1; }
    return lo;
}

/** 'BarWidth': the part of its bin a bar covers, 0.8 by default (as in MATLAB's bar()). */
export function barWidth(fn: string, props: Map<string, unknown>): number {
    const w = Number(props.get('barwidth') ?? 0.8);
    checkBarWidth(`${fn}: BarWidth`, w);
    return w;
}

export function checkBarWidth(what: string, width: number): void {
    if (!(width > 0 && width <= 1)) throw new Error(`${what} must be above 0 and at most 1`);
}

/** The ends of the bar standing in the bin [lo, hi]. */
export function barSpan(lo: number, hi: number, width: number): [number, number] {
    const gap = (hi - lo) * (1 - width) / 2;
    return [lo + gap, hi - gap];
}

/** hist(data [, nbins | centers] [, { FaceColor, EdgeColor, LineWidth, BarWidth }]) */
export function parseHistArgs(args: readonly unknown[]) {
    const [first, ...rest] = args;
    const data = numbers('hist', first);
    let bins: Bins;
    if (typeof rest[0] === 'number') bins = equalBins('hist', data, rest.shift() as number);
    else if (isData(rest[0])) bins = centeredBins('hist', numbers('hist', rest.shift()));
    else bins = equalBins('hist', data, 10);
    const counts = new Array<number>(bins.centers.length).fill(0);
    for (const v of data) { const i = binOf(bins, v); if (i >= 0 && Number.isFinite(v)) counts[i]!++; }
    return { bins, counts, props: readProps('hist', rest) };
}

/**
 * hist3(X [, nbins]) with X a list of [x, y] rows, or hist3(x, y [, nbins]);
 * options 'Nbins', 'Edges' [ex, ey], 'Ctrs' [cx, cy], 'CDataMode' 'auto', 'FaceColor', 'EdgeColor', 'BarWidth'.
 */
export function parseHist3Args(args: readonly unknown[]) {
    const rest = [...args];
    const first = rest.shift();
    let x: number[], y: number[];
    if (Array.isArray(first) && first.length && isData(first[0])) {
        const rows = first as ArrayLike<number>[];
        if (rows.some(r => r.length !== 2)) throw new Error('hist3: X must have two columns');
        x = rows.map(r => Number(r[0])); y = rows.map(r => Number(r[1]));
    } else {
        x = numbers('hist3', first); y = numbers('hist3', rest.shift());
        if (x.length !== y.length) throw new Error('hist3: x and y must have the same length');
    }
    const nbins = Array.isArray(rest[0]) ? rest.shift() as number[] : null;
    const props = readProps('hist3', rest);

    const data = [x, y];
    const two = (name: string): unknown[] | null => {
        const v = props.get(name);
        if (v === undefined) return null;
        if (!Array.isArray(v) || v.length !== 2) throw new Error(`hist3: "${name}" needs one entry for x and one for y`);
        return v;
    };
    const edges = two('edges'), ctrs = two('ctrs'), n = two('nbins') ?? nbins ?? [10, 10];
    const [bx, by] = [0, 1].map(k => edges ? edgeBins('hist3', numbers('hist3', edges[k]))
        : ctrs ? centeredBins('hist3', numbers('hist3', ctrs[k]))
        : equalBins('hist3', data[k]!, n[k] as number)) as [Bins, Bins];

    /** counts[i][j]: x bin i, y bin j. */
    const counts = bx.centers.map(() => new Array<number>(by.centers.length).fill(0));
    for (let p = 0; p < x.length; p++) {
        const i = binOf(bx, x[p]!), j = binOf(by, y[p]!);
        if (i >= 0 && j >= 0 && Number.isFinite(x[p]) && Number.isFinite(y[p])) counts[i]![j]!++;
    }
    return { bx, by, counts, props };
}

export interface HeatmapArgs {
    data: HeatmapData;
    props: Map<string, unknown>;
    colormap: ColormapName | readonly RGB[];
}

/** heatmap(cdata [, props]) or heatmap(xvalues, yvalues, cdata [, props]). */
export function parseHeatmapArgs(args: readonly unknown[]): HeatmapArgs {
    const labelled = args.length >= 3 && isData(args[0]) && isData(args[1]) && Array.isArray(args[2]);
    const cdata = args[labelled ? 2 : 0];
    if (!Array.isArray(cdata) || !cdata.length || !cdata.every(isData)) throw new Error('heatmap: the data must be a matrix');
    const values = (cdata as AxisData[]).map(row => numbers('heatmap', row));
    const cols = values[0]!.length;
    if (!cols || values.some(r => r.length !== cols)) throw new Error('heatmap: all rows must have the same length');
    const labels = (v: unknown, n: number, what: string) => {
        const out = Array.from(v as ArrayLike<unknown>, String);
        if (out.length !== n) throw new Error(`heatmap: ${out.length} ${what} values for ${n} ${what === 'x' ? 'columns' : 'rows'}`);
        return out;
    };
    const count = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    const props = readProps('heatmap', args.slice(labelled ? 3 : 1));
    return {
        data: {
            xLabels: labels(labelled ? args[0] : count(cols), cols, 'x'),
            yLabels: labels(labelled ? args[1] : count(values.length), values.length, 'y'),
            values,
        },
        props,
        colormap: (props.get('colormap') ?? 'parula') as ColormapName | readonly RGB[],
    };
}
