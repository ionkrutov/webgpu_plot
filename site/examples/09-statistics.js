// title: Histograms and heatmap
import { figure, subplot, hist, hist3, heatmap, scatter, plot, hold, title, xlabel, ylabel, zlabel, legend, colorbar, view, xlim, ylim } from "webgpu-plot";

// Normally distributed test data
const randn = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
const x = Array.from({ length: 2000 }, randn);
const y = x.map(v => 0.6 * v + 0.8 * randn());

// %% hist: 10 bins by default, or a number of bins, or bin centres
figure();
subplot(1, 3, 1);
hist(x);
title("hist(x)");
subplot(1, 3, 2);
const { bars } = hist(x, 30, { FaceColor: "#77ac30" });
bars.barWidth = 0.5;   // also: { BarWidth: 0.5 } in the call; 0.8 by default
title("hist(x, 30), BarWidth 0.5");
subplot(1, 3, 3);
const { counts, centers } = hist(x, [-3, -2, -1, 0, 1, 2, 3], { FaceColor: "#d95319" });
title("bin centres");
console.log("centres", centers, "counts", counts);

// %% hist3: a bivariate histogram
figure();
subplot(1, 2, 1);
hist3(x, y);
title("hist3(x, y)");
subplot(1, 2, 2);
hist3(x.map((v, i) => [v, y[i]]), { Nbins: [20, 20], CDataMode: "auto" });
colorbar();
view(-37.5, 40);
title("20 x 20, coloured by height");

// %% heatmap with labels
figure();
heatmap(["Mon", "Tue", "Wed", "Thu", "Fri"], ["north", "south", "east", "west"], [
    [12, 19, 23, 17, 9],
    [7, 11, 15, 22, 28],
    [31, 24, 18, 12, 6],
    [14, 14, 16, 18, 20],
], { Title: "orders per day", Colormap: "viridis" });

// %% marker shapes
figure();
const markers = ["o", "+", "*", ".", "x", "_", "|", "s", "d", "^", "v", ">", "<", "p", "h"];
hold("on");
markers.forEach((m, i) => {
    plot([i + 1], [3], "b" + m, { MarkerSize: 18 });
    plot([i + 1], [2], "k" + m, { MarkerSize: 18, MarkerFaceColor: "y" });
    plot([i + 1], [1], "r" + m, { MarkerSize: 18, LineWidth: 3 });
});
scatter([1, 4, 7, 10, 13], [0, 0, 0, 0, 0], 200, "m", "filled");
xlim([0, 16]);
ylim([-0.6, 3.6]);
title("hollow, filled, LineWidth 3, scatter 'filled'");
