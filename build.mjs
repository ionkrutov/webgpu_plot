// Bundles the library and the demo into dist/. `node build.mjs --watch` rebuilds the demo on changes.
import { readFileSync } from 'node:fs';
import { build, context } from 'esbuild';

/** `import source from "virtual:map-worker"`: the tile worker bundled into a string. */
const mapWorker = {
    name: 'map-worker',
    setup(b) {
        b.onResolve({ filter: /^virtual:map-worker$/ }, a => ({ path: a.path, namespace: 'map-worker' }));
        b.onLoad({ filter: /.*/, namespace: 'map-worker' }, async () => {
            const worker = await build({
                entryPoints: ['src/map-worker.ts'],
                bundle: true, minify: true, format: 'iife', platform: 'browser', write: false, metafile: true,
                // The worker shares map-tiles.ts with the library, which must not nest another worker.
                plugins: [{
                    name: 'no-nested-worker',
                    setup(w) {
                        w.onResolve({ filter: /^virtual:map-worker$/ }, a => ({ path: a.path, namespace: 'empty' }));
                        w.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: '', loader: 'text' }));
                    },
                }],
            });
            return { contents: worker.outputFiles[0].text, loader: 'text', watchFiles: Object.keys(worker.metafile.inputs).filter(f => !f.includes(':')) };
        });
    },
};

const common = { bundle: true, platform: 'browser', loader: { '.ttf': 'binary' }, plugins: [mapWorker], logLevel: 'warning' };
// Without the define MathJax looks its version up with require(), which browsers do not have.
const mathjaxVersion = JSON.parse(readFileSync('node_modules/mathjax-full/package.json', 'utf8')).version;
const latex = { ...common, entryPoints: ['src/latex.ts'], minify: true, define: { PACKAGE_VERSION: JSON.stringify(mathjaxVersion) } };
// The demo typesets formulas, so it bundles MathJax and needs the same define.
const demo = { ...common, define: latex.define, entryPoints: ['src/demo.ts'], outfile: 'dist/demo.js', format: 'esm', sourcemap: true };

if (process.argv.includes('--watch')) {
    await (await context(demo)).watch();
} else {
    await Promise.all([
        build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/webgpu-plot.js', format: 'esm', sourcemap: true }),
        build({ ...common, entryPoints: ['src/index.ts'], outfile: 'dist/webgpu-plot.iife.js', format: 'iife', globalName: 'WebGPUPlot', minify: true }),
        // MathJax is a separate entry point: only those who typeset formulas pay for it.
        build({ ...latex, outfile: 'dist/webgpu-plot-latex.js', format: 'esm' }),
        build({ ...latex, outfile: 'dist/webgpu-plot-latex.iife.js', format: 'iife', globalName: 'WebGPUPlotLatex' }),
        build(demo),
    ]);
}
