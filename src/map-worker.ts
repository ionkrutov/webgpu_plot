// Loads and decodes map tiles off the main thread. build.mjs bundles this file into a string that
// map-tiles.ts starts as a blob worker.
import { fetchTile, tileBuffers } from "./map-tiles.js";

const scope = self as unknown as {
    onmessage: (e: MessageEvent<{ id: number; url: string }>) => void;
    postMessage(message: unknown, transfer?: Transferable[]): void;
};

scope.onmessage = ({ data: { id, url } }) => {
    fetchTile(url).then(
        tile => scope.postMessage({ id, tile }, tileBuffers(tile)),
        e => scope.postMessage({ id, error: e instanceof Error ? e.message : String(e) }),
    );
};
