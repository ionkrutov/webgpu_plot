// Public entry point of the library.

export { Plotter } from "./plotter.js";
export { Figure } from "./figure.js";
export type { ExportFormat, InteractionMode } from "./figure.js";
export { Axes } from "./axes.js";
export type { HoldState, LegendLocation, LegendOptions, TextOptions, ViewSnapshot } from "./axes.js";
export { setLatexRenderer } from "./labels.js";
export type { Interpreter, LatexRenderer } from "./labels.js";
export { Axes2D } from "./axes2d.js";
export { GeoAxes } from "./geoaxes.js";
export type { GeoLimits } from "./geoaxes.js";
export { BASEMAPS } from "./map-style.js";
export type { BasemapName, ColorStops, LayerColor, MapStyle, MapStyleOverrides } from "./map-style.js";
export { Line } from "./line.js";
export { Contour2D } from "./contour2d.js";
export { Axes3D } from "./axes3d.js";
export { Line3D, Scatter3D, Surface3D, Contour3D } from "./artists3d.js";
export type { FaceColor, EdgeColor } from "./artists3d.js";
export { Box3D, Solid3D, Waveguide3D } from "./box3d.js";
export type { Vec2, Vec3 } from "./box3d.js";
export type { ColormapName } from "./colormap.js";
export { COLORMAP_NAMES } from "./colormap.js";
export { linspace, meshgrid, peaks } from "./grid-utils.js";

export { GridStyle, BackgroundStyle, MarkerStyle, PlotStyle, matlabStyle } from "./styles.js";
export type {
    MarkerShape, LineStyle, RGB, RGBA, AxisData, NumericArray,
    PlotterOptions, FigureOptions, PlotSeries,
} from "./styles.js";
export type { LineProps } from "./plot-args.js";
export { COLOR_ORDER, parseFormat, parseColor } from "./format.js";
export { enumerateAdapters } from "./gpu-utils.js";
export type { AdapterOption } from "./gpu-utils.js";

// MATLAB-style functions: plot, subplot, hold, title, xlabel, ylabel, legend, xlim, ylim, ...
export { Rects2D } from "./rects.js";
export type { Rect2D } from "./rects.js";
export { Heatmap } from "./heatmap.js";
export * from "./matlab.js";
