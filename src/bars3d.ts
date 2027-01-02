// The bars of hist3(): all of them in one surface artist, five faces each.
import { Surface3D } from "./artists3d.js";
import { barSpan } from "./hist-args.js";

/** Corner bits of the visible faces of a box (bit 0, 1, 2 = x, y, z): four walls and the top. */
const FACES = [[0, 4, 6, 2], [1, 3, 7, 5], [0, 1, 5, 4], [2, 6, 7, 3], [4, 5, 7, 6]] as const;

/** Bars standing on z = 0, one per bin of the x and y edges; heights[i][j] belongs to x bin i, y bin j. */
export function bars3d(
    xEdges: readonly number[], yEdges: readonly number[], heights: readonly (readonly number[])[], width: number,
): Surface3D {
    const bars = heights.length * heights[0]!.length;
    // Each face is a 2 × 2 patch of the grid, followed by a row of gaps.
    const rows = bars * FACES.length * 3 - 1;
    const x = new Float64Array(rows * 2).fill(NaN), y = x.slice(), z = x.slice(), c = x.slice();
    let at = 0;
    heights.forEach((column, i) => column.forEach((h, j) => {
        const xs = barSpan(xEdges[i]!, xEdges[i + 1]!, width), ys = barSpan(yEdges[j]!, yEdges[j + 1]!, width);
        for (const face of FACES) {
            [face[0], face[1], face[3], face[2]].forEach((n, k) => {
                x[at + k] = xs[n & 1]!;
                y[at + k] = ys[n >> 1 & 1]!;
                z[at + k] = n & 4 ? h : 0;
                c[at + k] = h;
            });
            at += 6;
        }
    }));
    return new Surface3D(x, y, z, c, rows, 2);
}
