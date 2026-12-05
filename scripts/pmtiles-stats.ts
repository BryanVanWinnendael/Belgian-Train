// Prints per-zoom tile counts and the largest tiles of a PMTiles archive.
// Usage: npx tsx scripts/pmtiles-stats.ts data/rail-lines.pmtiles
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tileIdToZxy } from 'pmtiles';

const buffer = readFileSync(process.argv[2]!);
const u64 = (at: number) => Number(buffer.readBigUInt64LE(at));

function readVarint(bytes: Buffer, pos: { i: number }): number {
  let value = 0;
  let shift = 1;
  for (;;) {
    const byte = bytes[pos.i++]!;
    value += (byte & 0x7f) * shift;
    if (byte < 0x80) return value;
    shift *= 128;
  }
}

function directory(offset: number, length: number): Array<{ tileId: number; runLength: number; length: number; offset: number }> {
  const bytes = gunzipSync(buffer.subarray(offset, offset + length));
  const pos = { i: 0 };
  const n = readVarint(bytes, pos);
  const entries = Array.from({ length: n }, () => ({ tileId: 0, runLength: 0, length: 0, offset: 0 }));
  let id = 0;
  for (const e of entries) e.tileId = id += readVarint(bytes, pos);
  for (const e of entries) e.runLength = readVarint(bytes, pos);
  for (const e of entries) e.length = readVarint(bytes, pos);
  entries.forEach((e, i) => {
    const raw = readVarint(bytes, pos);
    e.offset = raw === 0 && i > 0 ? entries[i - 1]!.offset + entries[i - 1]!.length : raw - 1;
  });
  return entries;
}

const tiles = [];
for (const entry of directory(u64(8), u64(16))) {
  if (entry.runLength === 0) tiles.push(...directory(u64(40) + entry.offset, entry.length));
  else tiles.push(entry);
}
const byZoom = new Map<number, { count: number; bytes: number; max: number }>();
for (const tile of tiles) {
  const [z] = tileIdToZxy(tile.tileId);
  const row = byZoom.get(z) ?? { count: 0, bytes: 0, max: 0 };
  row.count += 1;
  row.bytes += tile.length;
  row.max = Math.max(row.max, tile.length);
  byZoom.set(z, row);
}
console.log(`root ${u64(16)} B, leaves ${u64(48)} B, ${tiles.length} tiles`);
for (const [z, row] of [...byZoom].sort((a, b) => a[0] - b[0])) {
  console.log(`z${z}: ${row.count} tiles, avg ${(row.bytes / row.count / 1024).toFixed(1)} KB, max ${(row.max / 1024).toFixed(1)} KB gz`);
}
