// Web Mercator, loading of Mapbox Vector Tiles (OpenMapTiles schema) and their conversion into the
// flat arrays the map shaders read. Coordinates of a tile are 0..TILE_EXTENT, y pointing down.
import { VectorTile } from "@mapbox/vector-tile";
import type { VectorTileFeature } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import workerSource from "virtual:map-worker";

const EARTH_RADIUS = 6378137;
/** Half of the Web Mercator world in metres. */
export const MERC_HALF = Math.PI * EARTH_RADIUS;
export const MAX_LATITUDE = 85.05112878;
export const TILE_EXTENT = 4096;

export const mercX = (lon: number): number => EARTH_RADIUS * lon * Math.PI / 180;
export const mercY = (lat: number): number => {
    const phi = Math.max(-MAX_LATITUDE, Math.min(MAX_LATITUDE, lat)) * Math.PI / 180;
    return EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + phi / 2));
};
export const lonOf = (x: number): number => x / EARTH_RADIUS * 180 / Math.PI;
export const latOf = (y: number): number => (2 * Math.atan(Math.exp(y / EARTH_RADIUS)) - Math.PI / 2) * 180 / Math.PI;

/** Polygon layers in drawing order. */
export const FILL_LAYERS = ['residential', 'fields', 'grass', 'forest', 'park', 'water', 'buildings'] as const;
/** Line layers in drawing order. */
export const LINE_LAYERS = ['water', 'boundary', 'rail', 'path', 'minorRoad', 'majorRoad', 'motorway'] as const;
export type FillLayer = typeof FILL_LAYERS[number];
export type LineLayer = typeof LINE_LAYERS[number];

export type LabelKind = 'city' | 'town' | 'water' | 'village' | 'suburb' | 'road';

export interface TileLabel {
    text: string;
    kind: LabelKind;
    rank: number;
    /** x, y pairs: one point, or a polyline for a street. */
    points: number[];
}

export interface TileData {
    /** Per polygon edge: fan anchor, start, end (6 values). */
    fills: Partial<Record<FillLayer, Int16Array<ArrayBuffer>>>;
    /** Per segment: start, end (4 values). */
    lines: Partial<Record<LineLayer, Int16Array<ArrayBuffer>>>;
    /** Height in metres per edge of fills.buildings, for extrusion in 3-D. */
    buildingHeights: Float32Array;
    labels: TileLabel[];
}

const ROAD_CLASS: Record<string, LineLayer> = {
    motorway: 'motorway', trunk: 'motorway',
    primary: 'majorRoad', secondary: 'majorRoad', tertiary: 'majorRoad',
    minor: 'minorRoad', service: 'minorRoad',
    path: 'path', track: 'path',
    rail: 'rail', transit: 'rail',
};
const LANDCOVER: Record<string, FillLayer> = { farmland: 'fields', grass: 'grass', wood: 'forest' };
const PLACES = new Set(['city', 'town', 'village', 'suburb']);

function fillOf(layer: string, cls: string): FillLayer | null {
    switch (layer) {
        case 'water': return 'water';
        case 'building': return 'buildings';
        case 'park': return 'park';
        case 'landcover': return LANDCOVER[cls] ?? null;
        case 'landuse': return cls === 'residential' || cls === 'suburb' || cls === 'neighbourhood' ? 'residential' : null;
        default: return null;
    }
}

function lineOf(layer: string, props: Record<string, unknown>): LineLayer | null {
    switch (layer) {
        case 'waterway': return 'water';
        case 'transportation': return ROAD_CLASS[String(props['class'])] ?? null;
        case 'boundary': return Number(props['admin_level']) <= 4 && !Number(props['maritime']) ? 'boundary' : null;
        default: return null;
    }
}

/** The local name, or the Latin one for scripts the plot font cannot draw. */
function labelText(props: Record<string, unknown>): string {
    const name = String(props['name']);
    return /[^\u0000-\u052F\u2000-\u206F№]/.test(name) ? String(props['name:latin'] ?? name) : name;
}

export function decodeTile(data: ArrayBuffer): TileData {
    const tile = new VectorTile(new PbfReader(new Uint8Array(data)));
    const fills: Partial<Record<FillLayer, number[]>> = {};
    const lines: Partial<Record<LineLayer, number[]>> = {};
    const heights: number[] = [];
    const labels: TileLabel[] = [];

    for (const [name, layer] of Object.entries(tile.layers)) {
        const k = TILE_EXTENT / layer.extent;
        for (let i = 0; i < layer.length; i++) {
            const feature: VectorTileFeature = layer.feature(i);
            const props = feature.properties, cls = String(props['class']);
            const geometry = () => feature.loadGeometry().map(ring => ring.map(p => [p.x * k, p.y * k] as const));

            if (feature.type === 3) {
                const key = fillOf(name, cls);
                if (!key) continue;
                const out = fills[key] ??= [];
                const height = Number(props['render_height']) || 0;
                for (const ring of geometry()) {
                    const a = ring[0]!;
                    // Fan around the first vertex; the stencil buffer resolves concave parts and holes.
                    for (let j = 1; j + 1 < ring.length; j++) {
                        out.push(a[0], a[1], ring[j]![0], ring[j]![1], ring[j + 1]![0], ring[j + 1]![1]);
                        if (key === 'buildings') heights.push(height);
                    }
                }
            } else if (feature.type === 2) {
                if (name === 'transportation_name' && props['name']) {
                    for (const part of geometry()) {
                        labels.push({ text: labelText(props), kind: 'road', rank: 0, points: part.flat() });
                    }
                }
                const key = lineOf(name, props);
                if (!key) continue;
                const out = lines[key] ??= [];
                for (const part of geometry()) {
                    for (let j = 0; j + 1 < part.length; j++) {
                        out.push(part[j]![0], part[j]![1], part[j + 1]![0], part[j + 1]![1]);
                    }
                }
            } else if (feature.type === 1 && props['name']) {
                const kind = name === 'water_name' ? 'water' : name === 'place' && PLACES.has(cls) ? cls as LabelKind : null;
                if (!kind) continue;
                const p = geometry()[0]?.[0];
                // Points in the tile buffer belong to the neighbouring tile.
                if (!p || p[0] < 0 || p[1] < 0 || p[0] >= TILE_EXTENT || p[1] >= TILE_EXTENT) continue;
                labels.push({ text: labelText(props), kind, rank: Number(props['rank']) || 0, points: [p[0], p[1]] });
            }
        }
    }

    const pack = <K extends string>(src: Partial<Record<K, number[]>>) => Object.fromEntries(
        Object.entries(src as Record<string, number[]>).map(([key, v]) => [key, Int16Array.from(v)]),
    ) as Partial<Record<K, Int16Array<ArrayBuffer>>>;
    return { fills: pack(fills), lines: pack(lines), buildingHeights: Float32Array.from(heights), labels };
}

export const DEFAULT_TILES = 'https://tiles.openfreemap.org/planet';
export const DEFAULT_ATTRIBUTION = 'OpenFreeMap © OpenMapTiles  Data from OpenStreetMap';

const MAX_REQUESTS = 8;
const CACHE_LIMIT = 256;
const RETRY_MS = 10_000;

export async function fetchTile(url: string): Promise<TileData> {
    const r = await fetch(url);
    // Servers answer 204 or 404 for tiles without any feature.
    if (r.status === 204 || r.status === 404) return decodeTile(new ArrayBuffer(0));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return decodeTile(await r.arrayBuffer());
}

/** The memory of a tile that can be moved between threads instead of copied. */
export function tileBuffers(tile: TileData): ArrayBuffer[] {
    return [...Object.values(tile.fills), ...Object.values(tile.lines), tile.buildingHeights]
        .map((a: Int16Array<ArrayBuffer> | Float32Array) => a.buffer as ArrayBuffer);
}

interface Pending { url: string; resolve: (tile: TileData) => void; reject: (e: Error) => void }

const pending = new Map<number, Pending>();
let nextId = 0;
/** null when workers are not available, e.g. forbidden by the Content-Security-Policy of the page. */
let worker: Worker | null | undefined;

function startWorker(): Worker | null {
    try {
        const w = new Worker(URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' })));
        w.onmessage = ({ data }: MessageEvent<{ id: number; tile?: TileData; error?: string }>) => {
            const p = pending.get(data.id);
            pending.delete(data.id);
            if (data.tile) p?.resolve(data.tile);
            else p?.reject(new Error(data.error));
        };
        w.onerror = () => {
            w.terminate();
            worker = null;
            for (const p of pending.values()) void fetchTile(p.url).then(p.resolve, p.reject);
            pending.clear();
        };
        return w;
    } catch {
        return null;
    }
}

/** fetchTile() in the worker, so that decoding does not stall panning and zooming. */
function loadTile(url: string): Promise<TileData> {
    if (worker === undefined) worker = startWorker();
    const w = worker;
    if (!w) return fetchTile(url);
    return new Promise((resolve, reject) => {
        pending.set(++nextId, { url, resolve, reject });
        w.postMessage({ id: nextId, url });
    });
}

/**
 * Tiles of one server, shared by all axes. `url` is a TileJSON document or a template with
 * {z}, {x} and {y}.
 */
export class TileSource {
    private static sources = new Map<string, TileSource>();

    static of(url: string): TileSource {
        let s = TileSource.sources.get(url);
        if (!s) TileSource.sources.set(url, s = new TileSource(url));
        return s;
    }

    maxZoom = 14;
    private template: Promise<string> | null = null;
    private readonly cache = new Map<string, TileData>();
    private readonly busy = new Set<string>();
    private readonly failed = new Set<string>();
    private readonly listeners = new Set<() => void>();
    private active = 0;

    private constructor(private readonly url: string) {}

    peek(z: number, x: number, y: number): TileData | undefined {
        const key = `${z}/${x}/${y}`, data = this.cache.get(key);
        // Re-insertion keeps the map in least-recently-used order.
        if (data) { this.cache.delete(key); this.cache.set(key, data); }
        return data;
    }

    /** Starts loading a tile; `onChange` runs when it is worth asking again. */
    request(z: number, x: number, y: number, onChange: () => void): void {
        const key = `${z}/${x}/${y}`;
        if (this.cache.has(key)) return;
        this.listeners.add(onChange);
        if (this.busy.has(key) || this.failed.has(key) || this.active >= MAX_REQUESTS) return;
        this.busy.add(key);
        this.active++;
        void this.load(z, x, y)
            .then(data => {
                this.cache.set(key, data);
                if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
            })
            .catch(e => {
                console.warn(`map tile ${key}:`, e);
                this.failed.add(key);
                setTimeout(() => { this.failed.delete(key); this.notify(); }, RETRY_MS);
            })
            .finally(() => { this.busy.delete(key); this.active--; this.notify(); });
    }

    private notify(): void {
        const list = [...this.listeners];
        this.listeners.clear();
        for (const cb of list) cb();
    }

    private resolveTemplate(): Promise<string> {
        if (this.url.includes('{z}')) return Promise.resolve(this.url);
        this.template ??= fetch(this.url)
            .then(async r => {
                if (!r.ok) throw new Error(`TileJSON ${this.url}: HTTP ${r.status}`);
                const json = await r.json() as { tiles: string[]; maxzoom?: number };
                this.maxZoom = json.maxzoom ?? this.maxZoom;
                return json.tiles[0]!;
            })
            .catch(e => { this.template = null; throw e; });
        return this.template;
    }

    private async load(z: number, x: number, y: number): Promise<TileData> {
        const template = await this.resolveTemplate();
        const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
        // A blob worker cannot resolve addresses relative to the page.
        return loadTile(new URL(url, document.baseURI).href);
    }
}
