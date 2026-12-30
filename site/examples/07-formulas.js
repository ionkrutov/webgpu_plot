// title: Formulas: sin α, cos α
import { figure, subplot, plot, hold, title, xlabel, ylabel, legend, grid, linspace, setLatexRenderer } from "webgpu-plot";
import { latexToSvg } from "webgpu-plot/latex";

// interpreter: "latex" typesets $...$ with MathJax.
// String.raw keeps every backslash: write \sin, not \\sin.
setLatexRenderer(latexToSvg);
const alpha = linspace(-2 * Math.PI, 2 * Math.PI, 400);
const s = alpha.map(Math.sin), c = alpha.map(Math.cos);
const latex = { interpreter: "latex" };

// %% LaTeX title, labels and legend
figure();
plot(alpha, s, "r-", { LineWidth: 2 });
hold("on");
plot(alpha, c, "b--");
plot(alpha, alpha.map(a => Math.sin(a) * Math.cos(a)), "k:");
title(String.raw`$\sin \alpha$ and $\cos \alpha$`, latex);
xlabel(String.raw`$\alpha$, rad`, latex);
ylabel(String.raw`$f(\alpha)$`, latex);
legend(String.raw`$\sin \alpha$`, String.raw`$\cos \alpha$`, String.raw`$\sin \alpha \cdot \cos \alpha$`, latex);
grid("on");

// %% Formulas in subplot titles
figure();
subplot(2, 1, 1);
plot(alpha, alpha.map(a => Math.sin(a) ** 2), "r-");
title(String.raw`$\sin^2 \alpha = \frac{1 - \cos 2\alpha}{2}$`, latex);
grid("on");

subplot(2, 1, 2);
plot(alpha, alpha.map(a => Math.cos(a) ** 2), "b-");
title(String.raw`$\cos^2 \alpha = \frac{1 + \cos 2\alpha}{2}$`, latex);
xlabel(String.raw`$\alpha$`, latex);
grid("on");

// %% Greek letters without MathJax: interpreter "tex"
figure();
plot(alpha, s, "r-");
hold("on");
plot(alpha, c, "b-");
title(String.raw`sin \alpha, cos \alpha, sin^2 \alpha`, { interpreter: "tex" });
xlabel(String.raw`\alpha`, { interpreter: "tex" });
legend(String.raw`sin \alpha`, String.raw`cos \alpha`, { interpreter: "tex" });
grid("on");
