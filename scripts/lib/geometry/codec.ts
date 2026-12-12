import { join } from 'node:path';
import type { GeoPoint, SegmentGeometry, TripGeometry, TripSection } from '@belgiantrain/shared';

const MAGIC = 0x42544731; // "BTG1"
const VERSION = 2; // 2: routes keep left (see keepLeft in railGraph.ts)

class Writer {
  private buffer = Buffer.allocUnsafe(1 << 20);
  private offset = 0;

  private ensure(extra: number): void {
    if (this.offset + extra <= this.buffer.length) return;
    const next = Buffer.allocUnsafe(Math.max(this.buffer.length * 2, this.offset + extra));
    this.buffer.copy(next, 0, 0, this.offset);
    this.buffer = next;
  }

  u8(value: number): void {
    this.ensure(1);
    this.buffer.writeUInt8(value & 0xff, this.offset);
    this.offset += 1;
  }

  u16(value: number): void {
    this.ensure(2);
    this.buffer.writeUInt16LE(value, this.offset);
    this.offset += 2;
  }

  u32(value: number): void {
    this.ensure(4);
    this.buffer.writeUInt32LE(value, this.offset);
    this.offset += 4;
  }

  f32(value: number): void {
    this.ensure(4);
    this.buffer.writeFloatLE(value, this.offset);
    this.offset += 4;
  }

  f64(value: number): void {
    this.ensure(8);
    this.buffer.writeDoubleLE(value, this.offset);
    this.offset += 8;
  }

  str(value: string): void {
    const bytes = Buffer.from(value, 'utf8');
    if (bytes.length > 0xffff) throw new Error(`geometry cache string too long: ${bytes.length}`);
    this.u16(bytes.length);
    this.ensure(bytes.length);
    bytes.copy(this.buffer, this.offset);
    this.offset += bytes.length;
  }

  finish(): Buffer {
    return this.buffer.subarray(0, this.offset);
  }
}

class Reader {
  private offset = 0;

  constructor(private readonly buffer: Buffer) {}

  private need(bytes: number): void {
    if (this.offset + bytes > this.buffer.length) throw new Error('geometry cache is truncated');
  }

  u8(): number {
    this.need(1);
    const value = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  u16(): number {
    this.need(2);
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  u32(): number {
    this.need(4);
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  f32(): number {
    this.need(4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  f64(): number {
    this.need(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  str(): string {
    const length = this.u16();
    this.need(length);
    const value = this.buffer.toString('utf8', this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

function writePoints(writer: Writer, points: GeoPoint[], cumulativeM: number[]): void {
  writer.u32(points.length);
  for (const point of points) {
    writer.f32(point.lon);
    writer.f32(point.lat);
  }
  writer.u32(cumulativeM.length);
  for (const distance of cumulativeM) writer.f64(distance);
}

function readPoints(reader: Reader): { points: GeoPoint[]; cumulativeM: number[] } {
  const pointCount = reader.u32();
  const points: GeoPoint[] = new Array(pointCount);
  for (let i = 0; i < pointCount; i += 1) points[i] = { lon: reader.f32(), lat: reader.f32() };
  const cumulativeCount = reader.u32();
  const cumulativeM: number[] = new Array(cumulativeCount);
  for (let i = 0; i < cumulativeCount; i += 1) cumulativeM[i] = reader.f64();
  return { points, cumulativeM };
}

export function encodeGeometryCache(
  segments: Iterable<SegmentGeometry>,
  trips: Iterable<TripGeometry>,
): Buffer {
  const writer = new Writer();
  writer.u32(MAGIC);
  writer.u8(VERSION);
  const segmentList = [...segments];
  writer.u32(segmentList.length);
  for (const segment of segmentList) {
    writer.str(segment.id);
    writer.u8(segment.approximate ? 1 : 0);
    writer.f64(segment.lengthM);
    writePoints(writer, segment.points, segment.cumulativeM);
  }
  const tripList = [...trips];
  writer.u32(tripList.length);
  for (const trip of tripList) {
    writer.str(trip.tripId);
    writer.u8(trip.approximate ? 1 : 0);
    writer.f64(trip.lengthM);
    writePoints(writer, trip.points, trip.cumulativeM);
    writer.u16(trip.sections.length);
    for (const section of trip.sections) {
      writer.f64(section.startM);
      writer.f64(section.endM);
      writer.u8(section.approximate ? 1 : 0);
      writer.str(section.fromStopId);
      writer.str(section.toStopId);
    }
  }
  return writer.finish();
}

export function decodeGeometryCache(buffer: Buffer): {
  segments: Map<string, SegmentGeometry>;
  trips: Map<string, TripGeometry>;
} {
  const reader = new Reader(buffer);
  if (reader.u32() !== MAGIC) throw new Error('geometry cache has the wrong magic bytes');
  if (reader.u8() !== VERSION) throw new Error('geometry cache version is not supported');
  const segments = new Map<string, SegmentGeometry>();
  const segmentCount = reader.u32();
  for (let i = 0; i < segmentCount; i += 1) {
    const id = reader.str();
    const approximate = reader.u8() === 1;
    const lengthM = reader.f64();
    const { points, cumulativeM } = readPoints(reader);
    segments.set(id, { id, points, cumulativeM, lengthM, approximate });
  }
  const trips = new Map<string, TripGeometry>();
  const tripCount = reader.u32();
  for (let i = 0; i < tripCount; i += 1) {
    const tripId = reader.str();
    const approximate = reader.u8() === 1;
    const lengthM = reader.f64();
    const { points, cumulativeM } = readPoints(reader);
    const sectionCount = reader.u16();
    const sections: TripSection[] = new Array(sectionCount);
    for (let s = 0; s < sectionCount; s += 1) {
      sections[s] = {
        startM: reader.f64(),
        endM: reader.f64(),
        approximate: reader.u8() === 1,
        fromStopId: reader.str(),
        toStopId: reader.str(),
      };
    }
    trips.set(tripId, { id: tripId, tripId, points, cumulativeM, lengthM, approximate, sections });
  }
  return { segments, trips };
}

/**
 * Routed segments keyed by station-id pair. Station ids do not change, so the file only
 * grows; the server adds new pairs and rewrites it periodically.
 */
export function geometryCachePath(dataDir: string): string {
  return join(dataDir, 'cache', 'geometry.bin');
}
