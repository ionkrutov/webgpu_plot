/** A colour that changes with the zoom level: [zoom, colour] pairs in increasing zoom, blended in between. */
export type ColorStops = readonly (readonly [number, string])[];
export type LayerColor = string | ColorStops;

/**
 * Colours of a map. Each entry is a colour string ('#aad3df', 'red') or 'none' to hide the layer;
 * layers of polygons and lines also accept ColorStops.
 */
export interface MapStyle {
    land: string;
    residential: LayerColor;
    fields: LayerColor;
    grass: LayerColor;
    forest: LayerColor;
    park: LayerColor;
    water: LayerColor;
    buildings: LayerColor;
    motorway: LayerColor;
    majorRoad: LayerColor;
    minorRoad: LayerColor;
    path: LayerColor;
    /** Outline of motorways and streets. */
    casing: string;
    rail: LayerColor;
    boundary: LayerColor;
    text: string;
    textHalo: string;
    /** Multiplier of all line widths. */
    lineScale: number;
    /** Street, water and place names. */
    labels: boolean;
}

/** Partial style; `roads` is a shorthand for motorway, majorRoad and minorRoad. */
export type MapStyleOverrides = Partial<MapStyle> & { roads?: LayerColor };

const streetsLight: MapStyle = {
    land: '#f4f3f0', residential: '#ecebe7', fields: '#eef0dc', grass: '#dcebc8', forest: '#c5dfb3',
    park: '#d2eac1', water: '#aad3df', buildings: '#dcd6ce',
    motorway: '#fbd384', majorRoad: '#fdecae', minorRoad: '#ffffff', path: '#c9b8a8',
    casing: '#c6c1b9', rail: '#a9a9a9', boundary: '#9e8cab',
    text: '#333333', textHalo: '#ffffff', lineScale: 1, labels: true,
};

export const BASEMAPS = {
    'streets-light': streetsLight,
    'streets': {
        ...streetsLight,
        land: '#f2efe9', residential: '#e6e1da', fields: '#eef0d5', grass: '#cdebb0', forest: '#add19e',
        park: '#c8facc', water: '#8ec5dc', buildings: '#d4c8bc',
        motorway: '#e892a2', majorRoad: '#fcd6a4', path: '#e0857a', casing: '#b4ada4',
    },
    'streets-dark': {
        ...streetsLight,
        land: '#1c1f24', residential: '#22262c', fields: '#23281f', grass: '#223026', forest: '#1f3327',
        park: '#213429', water: '#10304a', buildings: '#2d323a',
        motorway: '#8a6d3b', majorRoad: '#6b6f77', minorRoad: '#474c55', path: '#4d4a45',
        casing: '#14161a', rail: '#55595f', boundary: '#6f6385',
        text: '#e0e0e0', textHalo: '#14161a',
    },
    /** Soft colours in the manner of popular navigation maps. */
    'roadmap': {
        ...streetsLight,
        land: '#f5f3ee', residential: '#eeebe4', fields: '#eaefdc', grass: '#cfe8c2', forest: '#b7ddb0',
        park: '#bfe5b3', water: '#90cdf4', buildings: '#e2ded6',
        motorway: '#f9c74f', majorRoad: '#fde293', minorRoad: '#ffffff', path: '#cfc8bc',
        casing: '#d5cfc3', rail: '#b9bcc2', boundary: '#a3a0ab',
        text: '#3c4043',
    },
    /** Quiet greys that leave the colour to the data plotted on top. */
    'grayscale': {
        ...streetsLight,
        land: '#f2f2f2', residential: '#ebebeb', fields: '#eeeeee', grass: '#e6e6e6', forest: '#dcdcdc',
        park: '#e2e2e2', water: '#c4c4c4', buildings: '#d9d9d9',
        motorway: '#a6a6a6', majorRoad: '#ffffff', minorRoad: '#ffffff', path: '#c2c2c2',
        casing: '#bdbdbd', rail: '#b0b0b0', boundary: '#8c8c8c',
        text: '#4d4d4d',
    },
    /** High-contrast black and white, good for printing. */
    'toner': {
        ...streetsLight,
        land: '#ffffff', residential: 'none', fields: 'none', grass: 'none', forest: '#e8e8e8',
        park: '#e8e8e8', water: '#000000', buildings: '#bfbfbf',
        motorway: '#000000', majorRoad: '#1a1a1a', minorRoad: '#4d4d4d', path: '#8c8c8c',
        casing: 'none', rail: '#666666', boundary: '#000000',
        text: '#000000',
    },
    /** Deep blue with golden roads. */
    'midnight': {
        ...streetsLight,
        land: '#0f1b2d', residential: '#132238', fields: '#112132', grass: '#12292f', forest: '#11302f',
        park: '#133231', water: '#050b16', buildings: '#1d2e47',
        motorway: '#f2b84b', majorRoad: '#b08d4f', minorRoad: '#334766', path: '#2b3b55',
        casing: '#0a1220', rail: '#465a78', boundary: '#7a6c9c',
        text: '#d8e1f0', textHalo: '#0a1220',
    },
    /** Sepia tones of an old paper map. */
    'vintage': {
        ...streetsLight,
        land: '#f1e7d0', residential: '#eadcc0', fields: '#ece0bc', grass: '#d9d6a8', forest: '#bfc595',
        park: '#cdd1a0', water: '#9fbfb4', buildings: '#d6c29f',
        motorway: '#b5654a', majorRoad: '#d99a5b', minorRoad: '#fbf5e6', path: '#a98f6c',
        casing: '#b7a27e', rail: '#8d7a5f', boundary: '#8a5a6b',
        text: '#4a3b28', textHalo: '#f6eedb',
    },
    /** White lines on blue, like a technical drawing. */
    'blueprint': {
        ...streetsLight,
        land: '#12477f', residential: '#154d88', fields: 'none', grass: 'none', forest: '#175290',
        park: '#175290', water: '#0b3260', buildings: '#3a72ab',
        motorway: '#ffffff', majorRoad: '#d6e8fb', minorRoad: '#8fb8e3', path: '#6795c6',
        casing: 'none', rail: '#a9c9ec', boundary: '#ffd166',
        text: '#ffffff', textHalo: '#0b3260',
    },

    // The following follow styles for Google Maps from snazzymaps.com (published there under CC0),
    // as far as the layers of OpenMapTiles correspond to Google's features.

    /** "Shades of Grey" by Adam Krogh, style 38. */
    'shades-of-grey': {
        ...streetsLight,
        land: '#333333', residential: '#333333', fields: '#333333', grass: '#333333', forest: '#333333',
        park: '#363636', water: '#2b2b2b', buildings: '#383838',
        motorway: '#2b2b2b', majorRoad: '#2e2e2e', minorRoad: '#292929', path: '#292929',
        casing: '#444444', rail: '#303030', boundary: '#4a4a4a',
        text: '#8a8a8a', textHalo: '#292929',
    },
    /** "Interface map" by samisel, style 1243. */
    'interface': {
        ...streetsLight,
        land: '#f9f5ed', residential: '#f9f5ed', fields: '#f9f5ed', grass: '#f9f5ed', forest: '#f9f5ed',
        park: '#c8e6b4', water: '#aee0f4', buildings: '#efeae0',
        motorway: '#f5f5f5', majorRoad: '#ffffff', minorRoad: '#ffffff', path: '#d9d3c7',
        casing: '#c9c9c9', rail: '#c9c9c9', boundary: '#b5b0a8',
        text: '#878787', textHalo: '#f9f5ed',
    },
    /**
     * "Apple Maps-esque". Local roads are black in its JSON, but Google draws them light from afar,
     * darker at street level and blue-grey close up.
     */
    'apple-esque': {
        ...streetsLight,
        land: '#f7f1df', residential: '#f7f1df', fields: '#d0e3b4', grass: '#d0e3b4', forest: '#d0e3b4',
        park: '#bde6ab', water: '#a2daf2', buildings: '#ede5cf',
        motorway: '#ffe15f', majorRoad: '#ffffff', path: '#d6ccb0',
        minorRoad: [[12, '#ffffff'], [14, '#9aa1a9'], [17, '#b9c9d8']],
        casing: 'none', rail: '#bfb8a6', boundary: '#a8a294',
        text: '#4a4a4a',
    },
    /** "Uber 2017". */
    'uber-2017': {
        ...streetsLight,
        land: '#dde3e3', residential: '#dde3e3', fields: '#dde3e3', grass: '#d3e0da', forest: '#c9dbd1',
        park: '#c5dfc2', water: '#a3c7df', buildings: '#d0d8d9',
        motorway: '#ffffff', majorRoad: '#bbcacf', minorRoad: '#ffffff', path: '#c3ccce',
        casing: '#a9b4b8', rail: 'none', boundary: '#7f969e',
        text: '#6b8494',
    },
} satisfies Record<string, MapStyle>;

export type BasemapName = keyof typeof BASEMAPS | 'none';
