import { describe, expect, it } from 'vitest';
import { PMTiles, type RangeResponse, type Source } from 'pmtiles';
import { buildPmtiles } from './pmtiles.js';

class BufferSource implements Source {
  constructor(private readonly buffer: Buffer) {}
  getKey(): string {
    return 'memory';
  }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const slice = this.buffer.subarray(offset, offset + length);
    return { data: slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer };
  }
}

function line(lon: number, tunnel: string): GeoJSON.Feature {
  return {
    type: 'Feature',
    properties: { tunnel, service: null, maxspeed: '160' },
    geometry: { type: 'LineString', coordinates: [[lon, 50.8], [lon + 0.05, 50.9]] },
  };
}

describe('PMTiles writer', () => {
  it('writes an archive the pmtiles reader can open, with only the kept properties', async () => {
    const input: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: Array.from({ length: 50 }, (_, i) => line(3 + i * 0.06, i % 2 ? 'yes' : 'no')),
    };
    const { buffer, tiles } = buildPmtiles(input, { layer: 'rails', minZoom: 5, maxZoom: 12, keep: ['tunnel', 'service'] });
    expect(tiles).toBeGreaterThan(50);

    const archive = new PMTiles(new BufferSource(buffer));
    const header = await archive.getHeader();
    expect(header).toMatchObject({ specVersion: 3, minZoom: 5, maxZoom: 12, numAddressedTiles: tiles, clustered: true });
    expect(header.minLon).toBeCloseTo(3, 3);
    expect(header.maxLat).toBeCloseTo(50.9, 3);
    const metadata = (await archive.getMetadata()) as { vector_layers: Array<{ id: string }> };
    expect(metadata.vector_layers[0]!.id).toBe('rails');

    // Brussels at z10 is covered; the tile is gzipped MVT containing the layer name but not dropped props.
    const tile = await archive.getZxy(10, 524, 343);
    expect(tile).toBeDefined();
    // The writer stores gzip tiles; the reader decompresses them.
    expect(buffer.subarray(Number(header.tileDataOffset)).subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true);
    const pbf = Buffer.from(tile!.data);
    expect(pbf.includes(Buffer.from('rails'))).toBe(true);
    expect(pbf.includes(Buffer.from('tunnel'))).toBe(true);
    expect(pbf.includes(Buffer.from('maxspeed'))).toBe(false);
    expect(await archive.getZxy(10, 0, 0)).toBeUndefined();
  });

  it('spills into leaf directories when the root exceeds its budget', async () => {
    const input: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: Array.from({ length: 50 }, (_, i) => line(3 + i * 0.06, 'no')),
    };
    // Real feeds hit the 16 KB root limit; a tiny budget forces the same code path here.
    const { buffer } = buildPmtiles(input, { layer: 'rails', minZoom: 5, maxZoom: 12, keep: [], rootMaxBytes: 200 });
    const archive = new PMTiles(new BufferSource(buffer));
    const header = await archive.getHeader();
    expect(header.rootDirectoryLength).toBeLessThanOrEqual(200);
    expect(header.leafDirectoryLength).toBeGreaterThan(0);
    // Tiles at both ends of the id range resolve through leaf directories.
    expect(await archive.getZxy(5, 16, 10)).toBeDefined();
    expect(await archive.getZxy(10, 524, 343)).toBeDefined();
  });
});
