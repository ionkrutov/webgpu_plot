import {
    figure, subplot, plot, hold, title, xlabel, ylabel, zlabel, legend, grid, xlim, sgtitle, linkaxes, gca,
    plot3, scatter3, surf, mesh, contour3, colorbar, view, linspace, peaks,
    MarkerStyle, setLatexRenderer, addrect, parallelepiped, addwaveguide, addring, axis, hist, hist3, heatmap, ylim,
} from "./index";
import { latexToSvg } from "./latex";
import type { MarkerShape } from "./index";

setLatexRenderer(latexToSvg);

const SHAPES: MarkerShape[] = ['o', 'square', 'diamond', '^', 'v', '>', '<', 'pentagram', 'hexagram', '+', '*', 'x'];

figure("#plot_container", { name: "webgpu-plot demo", width: 1000, height: 760 });
sgtitle("MATLAB-style API on WebGPU");

// 1) format strings, hold on, legend
const t = Array.from({ length: 400 }, (_, i) => i / 20);
subplot(2, 2, 1);
plot(t, t.map(Math.sin), "r-", { LineWidth: 2 });
hold("on");
plot(t, t.map(Math.cos), "b--");
plot(t, t.map(v => Math.sin(v) * Math.cos(v)), "k:");
title(String.raw`$\sin \alpha$ / $\cos \alpha$`, { interpreter: "latex" });
xlabel("t");
ylabel("amplitude");
legend(String.raw`$\sin t$`, String.raw`$\cos t$`, String.raw`$\sin t \cdot \cos t$`, { interpreter: "latex" });
const ax1 = gca();

// 2) marker shapes, one row per shape
subplot(2, 2, 2);
const xs = Array.from({ length: 24 }, (_, i) => (i * 20) / 23);
SHAPES.forEach((shape, row) => {
    const mk = new MarkerStyle();
    mk.shape = shape; mk.size = 10; mk.edgeWidth = 1.5;
    plot(xs, xs.map(() => SHAPES.length - row), { Marker: mk, LineStyle: "-", LineWidth: 1 });
    hold("on");
});
title("marker shapes (x linked with the left plot)");
xlabel("x");
const ax2 = gca();

// 3) 200k-point random walk with NaN gaps and an explicit x range
subplot(2, 2, [3, 4]);
const n = 2_000_000;
const y = new Float32Array(n);
let acc = 0;
for (let i = 0; i < n; i++) { acc += Math.random() - 0.5; y[i] = i % 50_000 === 0 && i > 0 ? NaN : acc; }
plot(y, "-", { Color: "#d95319", LineWidth: 1 });
title("200 000 points with NaN gaps (double-click to reset the view)");
xlabel("sample");
grid("on");
xlim([0, n]);

linkaxes([ax1, ax2], "x");

// ---- 3-D: drag to rotate, Shift-drag to pan, wheel to zoom, double-click to reset ----
figure("#plot_container", { name: "webgpu-plot 3-D demo", width: 1000, height: 760 });
sgtitle("3-D plots: surf, mesh, plot3 / scatter3, contour3");

const { X, Y, Z } = peaks(60);

subplot(2, 2, 1);
surf(X, Y, Z, { EdgeColor: "none" });
title("surf");
xlabel("x"); ylabel("y"); zlabel("z");
colorbar("on");

subplot(2, 2, 2);
mesh(X, Y, Z);
title("mesh");
xlabel("x"); ylabel("y"); zlabel("z");

subplot(2, 2, 3);
const s = linspace(0, 8 * Math.PI, 600);
plot3(s.map(Math.cos), s.map(Math.sin), s.map(v => v / 4), "r-", { LineWidth: 2 });
hold("on");
const sx = linspace(0, 6 * Math.PI, 80);
scatter3(sx.map(v => 1.5 * Math.cos(v)), sx.map(v => 1.5 * Math.sin(v)), sx.map(v => v / 3), 36, sx, "filled");
title("plot3 + scatter3");
xlabel("x"); ylabel("y"); zlabel("z");

subplot(2, 2, 4);
contour3(X, Y, Z, 16);
view(-30, 40);
title("contour3");
xlabel("x"); ylabel("y"); zlabel("z");

// ---- structures: boxes as in Lumerical ----
figure("#plot_container", { name: "webgpu-plot structures demo", width: 1000, height: 500 });
subplot(1, 2, 1);
addrect({ "x span": 4, "y span": 3, "z min": -1, "z max": 0, color: "#8c8c8c" });           // substrate
addrect({ "x span": 4, "y span": 0.5, "z min": 0, "z max": 0.22, color: "#d95319" });       // waveguide
addrect({ "x span": 4, "y span": 3, "z min": 0, "z max": 1, color: "#4dbeee", alpha: 0.25 }); // cladding
axis("equal");
title("addrect");
xlabel("x (um)"); ylabel("y (um)"); zlabel("z (um)");

subplot(1, 2, 2);
addrect({ "x span": 2, "y span": 0.6, "z span": 0.4, "first axis": "z", "rotation 1": 30 });
parallelepiped([-1, -1, 0.5], [1.5, 0, 0], [0.5, 1, 0], [0.3, 0.3, 0.8], { alpha: 0.5 });
axis("equal");
title("rotated and skewed");
xlabel("x"); ylabel("y"); zlabel("z");

// ---- curved waveguides: a ring resonator and an S-bend ----
figure("#plot_container", { name: "webgpu-plot waveguide demo", width: 1000, height: 560 });
const wg = { width: 0.5, "z min": 0, "z max": 0.22, color: "#d95319" };
addrect({ "x span": 10, "y span": 7, "z min": -0.5, "z max": 0, color: "#8c8c8c" });
addring({ y: 1, "inner radius": 1.45, "outer radius": 1.95, "z min": 0, "z max": 0.22, color: "#d95319" });
addwaveguide({ path: [[-5, -1.4], [5, -1.4]], ...wg });                      // bus
addwaveguide({ poles: [[-5, -3], [0, -3], [0, -2], [5, -2]], ...wg });       // S-bend (Bezier)
axis("tight");
axis("equal");
view(-20, 50);
title("addring and addwaveguide");
xlabel("x (um)"); ylabel("y (um)"); zlabel("z (um)");

// ---- camera and a section through the structure ----
// Camera: orbit as in Blender.
//   drag or middle-drag: orbit        Shift-drag or right-drag: pan
//   wheel or Ctrl-drag: zoom          double-click or Home: reset
//   keys 1 / 3 / 7: front / right / top (with Shift: opposite), 5: perspective on / off
// The axes box stays in place: zoom and pan change the limits, like scrolling a 2-D plot.
// Zoom in, or cut a body with xlim / ylim / zlim, to see its filled (hatched) inside.
figure("#plot_container", { name: "webgpu-plot section demo", width: 1000, height: 560 });
addrect({ "x span": 4, "y span": 3, "z min": -0.5, "z max": 0, color: "#8c8c8c" });
addring({ "inner radius": 0.8, "outer radius": 1.1, "z min": 0, "z max": 0.3, color: "#d95319" });
xlim([-0.4, 2]);   // cuts the structure open
axis("equal");
title("section");
xlabel("x"); ylabel("y"); zlabel("z");

// ---- histograms and heatmap ----
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
const hx = Array.from({ length: 2000 }, gauss);
const hy = hx.map(v => 0.6 * v + 0.8 * gauss());
figure("#plot_container", { name: "webgpu-plot statistics demo", width: 1000, height: 760 });
subplot(2, 2, 1);
hist(hx, 30);
title("hist");
subplot(2, 2, 2);
hist3(hx, hy, [15, 15], { CDataMode: "auto" });
title("hist3");
subplot(2, 2, 3);
heatmap(["a", "b", "c", "d"], ["p", "q", "r"], [[1, 2, 3, 4], [8, 6, 4, 2], [3, 9, 5, 7]], { Title: "heatmap" });
subplot(2, 2, 4);
hold("on");
["o", "+", "*", ".", "x", "_", "|", "s", "d", "^", "v", ">", "<", "p", "h"].forEach((m, i) => {
    plot([i + 1], [2], "b" + m, { MarkerSize: 16 });
    plot([i + 1], [1], "k" + m, { MarkerSize: 16, MarkerFaceColor: "y" });
});
ylim([0, 3]);
title("markers");
