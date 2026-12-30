// What axes decorations are drawn with: triangles for the GPU (here) or vector PDF (vector-export.ts).
// Coordinates are CSS px relative to the axes cell, y down.
import type { Font } from "opentype.js";
import { labelMesh } from "./labels.js";
import type { Interpreter } from "./labels.js";
import { pushText, pushTextRotated } from "./font-utils.js";
import { pushMarkerQuad } from "./marker.js";
import type { ResolvedMarker } from "./marker.js";
import type { RGB, RGBA } from "./styles.js";

export interface TextSpec { text: string; size: number; interpreter?: Interpreter }

export interface Painter {
    rect(x0: number, y0: number, x1: number, y1: number, color: RGB): void;
    /** Hairline. */
    line(x0: number, y0: number, x1: number, y1: number, color: RGB): void;
    /** (x, y) is the start of the baseline. */
    text(spec: TextSpec, x: number, y: number, color: RGB): void;
    /** Reads bottom-to-top, centred on centerY, with the baseline at baselineX. */
    textRotated(spec: TextSpec, baselineX: number, centerY: number, color: RGB): void;
    marker(x: number, y: number, marker: ResolvedMarker): void;
}

export interface VectorPainter extends Painter {
    /** Strokes polylines, each a list of x, y pairs. */
    stroke(paths: readonly number[][], color: RGBA, width: number, dash?: readonly number[]): void;
    /** Restricts what `draw` paints to a rectangle. */
    clip(x0: number, y0: number, x1: number, y1: number, draw: () => void): void;
}

/** Appends clip-space triangles and lines in the vertex layouts of the figure's pipelines. */
export class GpuPainter implements Painter {
    constructor(
        private readonly font: Font,
        private readonly w: number, private readonly h: number, private readonly texScale: number,
        private readonly out: { tris: number[]; lines: number[]; markers: number[]; text: number[] },
    ) {}

    rect(x0: number, y0: number, x1: number, y1: number, [r, g, b]: RGB): void {
        const a = x0 * 2 / this.w - 1, c = x1 * 2 / this.w - 1, t = 1 - y0 * 2 / this.h, d = 1 - y1 * 2 / this.h;
        this.out.tris.push(a, t, r, g, b,  c, t, r, g, b,  c, d, r, g, b,  a, t, r, g, b,  c, d, r, g, b,  a, d, r, g, b);
    }

    line(x0: number, y0: number, x1: number, y1: number, [r, g, b]: RGB): void {
        const { w, h } = this;
        this.out.lines.push(x0 * 2 / w - 1, 1 - y0 * 2 / h, r, g, b, x1 * 2 / w - 1, 1 - y1 * 2 / h, r, g, b);
    }

    text(spec: TextSpec, x: number, y: number, [r, g, b]: RGB): void {
        pushText(this.out.text, labelMesh(spec.text, this.font, spec.size, spec.interpreter), x, y, this.w, this.h, r, g, b);
    }

    textRotated(spec: TextSpec, baselineX: number, centerY: number, [r, g, b]: RGB): void {
        pushTextRotated(this.out.text, labelMesh(spec.text, this.font, spec.size, spec.interpreter), baselineX, centerY, this.w, this.h, r, g, b);
    }

    marker(x: number, y: number, marker: ResolvedMarker): void {
        pushMarkerQuad(this.out.markers, x, y, this.w, this.h, this.texScale, marker);
    }
}
