// Optional entry point "webgpu-plot/latex": MathJax as the renderer of interpreter: 'latex'.
//   import { setLatexRenderer } from 'webgpu-plot';
//   import { latexToSvg } from 'webgpu-plot/latex';
//   setLatexRenderer(latexToSvg);
import { mathjax } from "mathjax-full/js/mathjax.js";
import { TeX } from "mathjax-full/js/input/tex.js";
import { SVG } from "mathjax-full/js/output/svg.js";
import { liteAdaptor } from "mathjax-full/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "mathjax-full/js/handlers/html.js";
import { AllPackages } from "mathjax-full/js/input/tex/AllPackages.js";

let convert: ((tex: string, display: boolean) => string) | null = null;

function create(): (tex: string, display: boolean) => string {
    // Characters the math font lacks (Cyrillic in \text{…}) are set in the plot font: this is their estimated width.
    const adaptor = liteAdaptor({ unknownCharWidth: 0.55 });
    RegisterHTMLHandler(adaptor);
    const doc = mathjax.document('', {
        InputJax: new TeX({ packages: AllPackages.filter((p: string) => p !== 'bussproofs') }),
        // Every glyph as its own path: the plot library reads the outlines directly.
        // \text{…} stays one string, so the plot font spaces and kerns it.
        OutputJax: new SVG({ fontCache: 'none', mtextInheritFont: true }),
    });
    return (tex, display) => adaptor.innerHTML(doc.convert(tex, { display }));
}

/** Typesets a TeX formula (without the surrounding $) into an SVG string. */
export function latexToSvg(tex: string, display = false): string {
    return (convert ??= create())(tex, display);
}
