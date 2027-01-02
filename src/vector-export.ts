// The vector implementation of Painter: writes axes decorations and data into a PDF page.
import type { Font } from "opentype.js";
import { labelMesh, labelShapes } from "./labels.js";
import type { PathCmd } from "./font-utils.js";
import type { TextSpec, VectorPainter } from "./painter.js";
import type { ResolvedMarker } from "./marker.js";
import { num } from "./pdf.js";
import type { PdfPage } from "./pdf.js";
import type { RGB, RGBA } from "./styles.js";

/** Width of the GPU hairlines in CSS px. */
const HAIRLINE = 0.5;
/** Control point distance of a quarter circle drawn as a cubic. */
const KAPPA = 0.5523;

const rgb = (c: RGB | RGBA) => `${num(c[0])} ${num(c[1])} ${num(c[2])}`;

export class PdfPainter implements VectorPainter {
    /** Position of the current axes cell on the page. */
    x = 0;
    y = 0;

    constructor(readonly page: PdfPage, private readonly font: Font) {}

    /** Runs `draw` in cell coordinates with its own graphics state. */
    private cell(draw: () => void): void {
        this.page.op(`q 1 0 0 1 ${num(this.x)} ${num(this.y)} cm`);
        draw();
        this.page.op('Q');
    }

    rect(x0: number, y0: number, x1: number, y1: number, color: RGB): void {
        this.cell(() => this.page.op(`${rgb(color)} rg ${num(x0)} ${num(y0)} ${num(x1 - x0)} ${num(y1 - y0)} re f`));
    }

    line(x0: number, y0: number, x1: number, y1: number, color: RGB): void {
        this.cell(() => this.page.op(`${rgb(color)} RG ${HAIRLINE} w ${num(x0)} ${num(y0)} m ${num(x1)} ${num(y1)} l S`));
    }

    private fillShapes(shapes: readonly PathCmd[][], color: RGB, matrix: string): void {
        this.cell(() => {
            this.page.op(`${matrix} cm ${rgb(color)} rg`);
            for (const shape of shapes) {
                let x = 0, y = 0;
                const out: string[] = [];
                for (const c of shape) {
                    if (c.type === 'Z') { out.push('h'); continue; }
                    if (c.type === 'M') out.push(`${num(c.x)} ${num(c.y)} m`);
                    else if (c.type === 'L') out.push(`${num(c.x)} ${num(c.y)} l`);
                    else if (c.type === 'C') out.push(`${num(c.x1)} ${num(c.y1)} ${num(c.x2)} ${num(c.y2)} ${num(c.x)} ${num(c.y)} c`);
                    else out.push(
                        `${num(x + (c.x1 - x) * 2 / 3)} ${num(y + (c.y1 - y) * 2 / 3)} ` +
                        `${num(c.x + (c.x1 - c.x) * 2 / 3)} ${num(c.y + (c.y1 - c.y) * 2 / 3)} ${num(c.x)} ${num(c.y)} c`);
                    x = c.x; y = c.y;
                }
                if (out.length) this.page.op(`${out.join(' ')} f`);
            }
        });
    }

    text(spec: TextSpec, x: number, y: number, color: RGB): void {
        const shapes = labelShapes(spec.text, this.font, spec.size, spec.interpreter);
        this.fillShapes(shapes, color, `1 0 0 1 ${num(x)} ${num(y)}`);
    }

    textRotated(spec: TextSpec, baselineX: number, centerY: number, color: RGB): void {
        const shapes = labelShapes(spec.text, this.font, spec.size, spec.interpreter);
        const half = labelMesh(spec.text, this.font, spec.size, spec.interpreter).width / 2;
        this.fillShapes(shapes, color, `0 -1 1 0 ${num(baselineX)} ${num(centerY + half)}`);
    }

    stroke(paths: readonly number[][], color: RGBA, width: number, dash: readonly number[] = []): void {
        if (paths.length === 0) return;
        this.cell(() => {
            this.page.alpha(color[3] ?? 1);
            this.page.op(`${rgb(color)} RG ${num(width)} w 1 j [${dash.join(' ')}] 0 d`);
            for (const p of paths) {
                const out = [`${num(p[0]!)} ${num(p[1]!)} m`];
                for (let i = 2; i + 1 < p.length; i += 2) out.push(`${num(p[i]!)} ${num(p[i + 1]!)} l`);
                this.page.op(out.join(' '));
            }
            this.page.op('S');
        });
    }

    clip(x0: number, y0: number, x1: number, y1: number, draw: () => void): void {
        this.page.op(`q ${num(this.x + x0)} ${num(this.y + y0)} ${num(x1 - x0)} ${num(y1 - y0)} re W n`);
        draw();
        this.page.op('Q');
    }

    /** The shapes of the marker fragment shader as paths. */
    marker(x: number, y: number, m: ResolvedMarker): void {
        const r = m.outerR, ew = r - Math.abs(m.innerR), page = this.page;
        const polygon = (points: readonly number[]) => {
            let s = `${num(x + points[0]!)} ${num(y + points[1]!)} m`;
            for (let i = 2; i < points.length; i += 2) s += ` ${num(x + points[i]!)} ${num(y + points[i + 1]!)} l`;
            return `${s} h`;
        };
        const circle = (R: number) => {
            const k = R * KAPPA;
            const p = (dx: number, dy: number) => `${num(x + dx)} ${num(y + dy)}`;
            return `${p(R, 0)} m ${p(R, k)} ${p(k, R)} ${p(0, R)} c ${p(-k, R)} ${p(-R, k)} ${p(-R, 0)} c ` +
                   `${p(-R, -k)} ${p(-k, -R)} ${p(0, -R)} c ${p(k, -R)} ${p(R, -k)} ${p(R, 0)} c h`;
        };
        const box = (hw: number, hh: number) => polygon([-hw, -hh, hw, -hh, hw, hh, -hw, hh]);
        const tilted = (hw: number, hh: number) => {
            const c = Math.SQRT1_2;
            return polygon([-hw, -hh, hw, -hh, hw, hh, -hw, hh].map((v, i, a) => i % 2 ? c * (v + a[i - 1]!) : c * (v - a[i + 1]!)));
        };
        const star = (n: number, inner: number) => polygon(Array.from({ length: 2 * n }, (_, i) => {
            const a = Math.PI * i / n, R = i % 2 ? r * inner : r;
            return [R * Math.sin(a), -R * Math.cos(a)];
        }).flat());

        // Line-like markers are filled with the edge colour and are ew wide.
        const hw = ew / 2;
        const strokes: Record<number, () => string> = {
            1: () => `${box(hw, r)} ${box(r, hw)}`,
            2: () => `${box(hw, r)} ${box(r, hw)} ${tilted(hw, r)} ${tilted(r, hw)}`,
            3: () => circle(r * 0.35),
            4: () => `${tilted(hw, r)} ${tilted(r, hw)}`,
            5: () => box(r, hw),
            6: () => box(hw, r),
        };
        const side = r * Math.sqrt(3) / 2;
        const shapes: Record<number, () => string> = {
            7: () => box(r, r),
            8: () => polygon([0, -r, r, 0, 0, r, -r, 0]),
            9: () => polygon([0, -r, side, r / 2, -side, r / 2]),
            10: () => polygon([0, r, -side, -r / 2, side, -r / 2]),
            11: () => polygon([r, 0, -r / 2, side, -r / 2, -side]),
            12: () => polygon([-r, 0, r / 2, -side, r / 2, side]),
            13: () => star(5, 0.382),
            14: () => star(6, 0.57735),
        };

        this.cell(() => {
            const edgeAlpha = m.edge[3];
            const line = strokes[m.shapeId];
            if (line) {
                page.alpha(edgeAlpha);
                page.op(`${rgb(m.edge)} rg ${line()} f`);
                return;
            }
            const path = (shapes[m.shapeId] ?? (() => circle(r)))();
            if (m.innerR >= 0 && m.face[3] > 0) {
                page.alpha(m.face[3]);
                page.op(`${rgb(m.face)} rg ${path} f`);
            }
            if (edgeAlpha > 0 && ew > 0) {
                // Half of a doubled stroke survives the clip: the edge band lies inside the shape.
                page.alpha(edgeAlpha);
                page.op(`q ${path} W n ${rgb(m.edge)} RG ${num(2 * ew)} w ${path} S Q`);
            }
        });
    }
}
