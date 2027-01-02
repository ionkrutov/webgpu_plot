import type { Axes2D } from "./axes2d.js";
import { buildLut, lookup } from "./colormap.js";
import type { ColormapName } from "./colormap.js";
import { Rects2D } from "./rects.js";
import type { RGB, RGBA } from "./styles.js";

export interface HeatmapData {
    xLabels: string[];
    yLabels: string[];
    /** values[row][column]; row 0 is drawn at the top. */
    values: number[][];
}

/** Handle to a heatmap (MATLAB's HeatmapChart). */
export class Heatmap extends Rects2D {
    private lut: Float32Array;
    private manual: [number, number] | null = null;
    colorbarVisible = true;
    /** Show the value in every cell that is large enough for it. */
    cellLabels = true;

    /** @internal */
    constructor(axes: Axes2D, readonly data: HeatmapData, cmap: ColormapName | readonly RGB[] = 'parula') {
        super(axes, [], [0, 0.447, 0.741], null);
        this.lut = buildLut(cmap);
        this.recolor();
    }

    /** The colour limits: caxis() or the range of the values. */
    get limits(): [number, number] {
        if (this.manual) return this.manual;
        let lo = Infinity, hi = -Infinity;
        for (const row of this.data.values) for (const v of row) {
            if (Number.isFinite(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
        }
        return lo < hi ? [lo, hi] : Number.isFinite(lo) ? [lo - 0.5, lo + 0.5] : [0, 1];
    }
    setLimits(range: readonly [number, number] | 'auto'): void {
        if (range !== 'auto' && !(range[0] < range[1])) throw new Error('caxis: limits must be increasing');
        this.manual = range === 'auto' ? null : [range[0], range[1]];
        this.recolor();
    }

    setColormap(cmap: ColormapName | readonly RGB[]): void {
        this.lut = buildLut(cmap);
        this.recolor();
    }

    colorOf(v: number): RGB {
        const [lo, hi] = this.limits, rgb = [0, 0, 0];
        lookup(this.lut, v, lo, hi, rgb, 0);
        return [rgb[0]!, rgb[1]!, rgb[2]!];
    }

    private recolor(): void {
        const rows = this.data.values.length;
        this.rects = [];
        this.data.values.forEach((row, i) => row.forEach((v, j) => {
            const color: RGBA = Number.isFinite(v) ? [...this.colorOf(v), 1] : [0.15, 0.15, 0.15, 1];
            const y = rows - 1 - i;
            this.rects.push({ x0: j - 0.5, x1: j + 0.5, y0: y - 0.5, y1: y + 0.5, color });
        }));
        this.update();
    }

    protected override describe(i: number): string {
        const cols = this.data.xLabels.length, row = Math.floor(i / cols), col = i % cols;
        return `x: ${this.data.xLabels[col]}\ny: ${this.data.yLabels[row]}\nvalue: ${this.data.values[row]![col]}`;
    }
}
