/**
 * Minimal GeoJSON → PMTiles v3 (MVT, gzip) writer, so `npm run build:data` needs no
 * tippecanoe install. Tiles are cut with geojson-vt and encoded with vt-pbf, the same
 * libraries MapLibre uses for GeoJSON sources, so the rendered result matches.
 * Spec: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
 */
import { gzipSync } from 'node:zlib';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { fromGeojsonVt } from '@maplibre/vt-pbf';
import { zxyToTileId } from 'pmtiles';

export interface BuildOptions {
  layer: string;
  minZoom: number;
  maxZoom: number;
  /** Properties to keep; everything else is dropped to keep tiles small. */
  keep: string[];
  /** Root directory budget; the spec requires header + root ≤ 16 KB. Lowered in tests. */
  rootMaxBytes?: number;
}

interface Entry {
  tileId: number;
  offset: number;
  length: number;
  runLength: number;
}

type Bbox = [number, number, number, number];

const HEADER_BYTES = 127;
const ROOT_MAX_BYTES = 16_384 - HEADER_BYTES;

function writeVarint(out: number[], value: number): void {
  // Tile ids exceed 2^31 at high zoom, so avoid 32-bit bitwise operators.
  let v = value;
  while (v >= 0x80) {
    out.push((v % 0x80) | 0x80);
    v = Math.floor(v / 0x80);
  }
  out.push(v);
}

function serializeDirectory(entries: Entry[]): Buffer {
  const out: number[] = [];
  writeVarint(out, entries.length);
  let lastId = 0;
  for (const entry of entries) {
    writeVarint(out, entry.tileId - lastId);
    lastId = entry.tileId;
  }
  for (const entry of entries) writeVarint(out, entry.runLength);
  for (const entry of entries) writeVarint(out, entry.length);
  entries.forEach((entry, i) => {
    const previous = entries[i - 1];
    if (previous && entry.offset === previous.offset + previous.length) writeVarint(out, 0);
    else writeVarint(out, entry.offset + 1);
  });
  return gzipSync(Buffer.from(out));
}

/** Root directory, plus leaf directories when the root alone would not fit in 16 KB. */
function buildDirectories(entries: Entry[], rootMaxBytes: number): { root: Buffer; leaves: Buffer } {
  const root = serializeDirectory(entries);
  if (root.length <= rootMaxBytes) return { root, leaves: Buffer.alloc(0) };
  for (let leafSize = Math.min(4096, Math.max(16, Math.ceil(entries.length / 8))); ; leafSize *= 2) {
    const rootEntries: Entry[] = [];
    const leafParts: Buffer[] = [];
    let offset = 0;
    for (let i = 0; i < entries.length; i += leafSize) {
      const chunk = entries.slice(i, i + leafSize);
      const leaf = serializeDirectory(chunk);
      rootEntries.push({ tileId: chunk[0]!.tileId, offset, length: leaf.length, runLength: 0 });
      leafParts.push(leaf);
      offset += leaf.length;
    }
    const nextRoot = serializeDirectory(rootEntries);
    // A single leaf is as small as the root can get; stop doubling there.
    if (nextRoot.length <= rootMaxBytes || leafSize >= entries.length) return { root: nextRoot, leaves: Buffer.concat(leafParts) };
  }
}

function bboxOf(geojson: GeoJSON.FeatureCollection): Bbox {
  const box: Bbox = [Infinity, Infinity, -Infinity, -Infinity];
  const visit = (coords: unknown): void => {
    if (typeof (coords as number[])[0] === 'number') {
      const [lon, lat] = coords as number[];
      box[0] = Math.min(box[0], lon!);
      box[1] = Math.min(box[1], lat!);
      box[2] = Math.max(box[2], lon!);
      box[3] = Math.max(box[3], lat!);
    } else for (const child of coords as unknown[]) visit(child);
  };
  for (const feature of geojson.features) {
    if (feature.geometry && 'coordinates' in feature.geometry) visit(feature.geometry.coordinates);
  }
  return box;
}

function tileRange(z: number, [minLon, minLat, maxLon, maxLat]: Bbox): [number, number, number, number] {
  const n = 2 ** z;
  const x = (lon: number) => Math.min(n - 1, Math.max(0, Math.floor(((lon + 180) / 360) * n)));
  const y = (lat: number) => {
    const rad = (lat * Math.PI) / 180;
    return Math.min(n - 1, Math.max(0, Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n)));
  };
  return [x(minLon), y(maxLat), x(maxLon), y(minLat)];
}

function int32(buffer: Buffer, offset: number, degrees: number): void {
  buffer.writeInt32LE(Math.round(degrees * 1e7), offset);
}

export function buildPmtiles(input: GeoJSON.FeatureCollection, options: BuildOptions): { buffer: Buffer; tiles: number } {
  const features = input.features
    .filter((feature) => feature.geometry)
    .map((feature) => ({
      ...feature,
      properties: Object.fromEntries(
        options.keep.filter((key) => feature.properties?.[key] != null).map((key) => [key, feature.properties![key]]),
      ),
    }));
  const collection: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features };
  const bbox = bboxOf(collection);
  const index = new GeoJSONVT(collection, { maxZoom: options.maxZoom, indexMaxZoom: options.minZoom, tolerance: 3, buffer: 64 });

  // Collect tiles in tile-id order (z, then Hilbert order) so the archive is clustered.
  const tiles: Array<{ tileId: number; data: Buffer }> = [];
  for (let z = options.minZoom; z <= options.maxZoom; z += 1) {
    const [x0, y0, x1, y1] = tileRange(z, bbox);
    for (let x = x0; x <= x1; x += 1) {
      for (let y = y0; y <= y1; y += 1) {
        const tile = index.getTile(z, x, y);
        if (!tile || tile.features.length === 0) continue;
        const pbf = fromGeojsonVt({ [options.layer]: tile }, { version: 2, extent: 4096 });
        tiles.push({ tileId: zxyToTileId(z, x, y), data: gzipSync(pbf) });
      }
    }
  }
  tiles.sort((a, b) => a.tileId - b.tileId);

  const entries: Entry[] = [];
  let offset = 0;
  for (const tile of tiles) {
    entries.push({ tileId: tile.tileId, offset, length: tile.data.length, runLength: 1 });
    offset += tile.data.length;
  }
  const tileData = Buffer.concat(tiles.map((tile) => tile.data));
  const { root, leaves } = buildDirectories(entries, options.rootMaxBytes ?? ROOT_MAX_BYTES);
  const fields = Object.fromEntries(options.keep.map((key) => [key, 'String']));
  const metadata = gzipSync(
    JSON.stringify({
      vector_layers: [{ id: options.layer, fields, minzoom: options.minZoom, maxzoom: options.maxZoom }],
    }),
  );

  const header = Buffer.alloc(HEADER_BYTES);
  header.write('PMTiles', 0, 'ascii');
  header.writeUInt8(3, 7);
  const rootOffset = HEADER_BYTES;
  const metadataOffset = rootOffset + root.length;
  const leavesOffset = metadataOffset + metadata.length;
  const dataOffset = leavesOffset + leaves.length;
  const u64 = (at: number, value: number) => header.writeBigUInt64LE(BigInt(value), at);
  u64(8, rootOffset);
  u64(16, root.length);
  u64(24, metadataOffset);
  u64(32, metadata.length);
  u64(40, leavesOffset);
  u64(48, leaves.length);
  u64(56, dataOffset);
  u64(64, tileData.length);
  u64(72, entries.length); // addressed tiles
  u64(80, entries.length); // tile entries
  u64(88, entries.length); // tile contents
  header.writeUInt8(1, 96); // clustered
  header.writeUInt8(2, 97); // internal compression: gzip
  header.writeUInt8(2, 98); // tile compression: gzip
  header.writeUInt8(1, 99); // tile type: MVT
  header.writeUInt8(options.minZoom, 100);
  header.writeUInt8(options.maxZoom, 101);
  int32(header, 102, bbox[0]);
  int32(header, 106, bbox[1]);
  int32(header, 110, bbox[2]);
  int32(header, 114, bbox[3]);
  header.writeUInt8(options.minZoom, 118);
  int32(header, 119, (bbox[0] + bbox[2]) / 2);
  int32(header, 123, (bbox[1] + bbox[3]) / 2);

  return { buffer: Buffer.concat([header, root, metadata, leaves, tileData]), tiles: entries.length };
}
