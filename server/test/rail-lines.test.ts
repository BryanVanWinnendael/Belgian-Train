import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { parseOsmXml } from '../src/geometry/osm.js';
import { GeometryService } from '../src/geometry/service.js';
import { graphFixture, shortSchedule, tempDataDir } from './helpers.js';

function pointToSegmentM(p: { lat: number; lon: number }, a: [number, number], b: [number, number]): number {
  // a,b are [lat,lon] (OSM coords). Approximate with equirectangular.
  const cosLat = Math.cos((p.lat * Math.PI) / 180);
  const ax = a[1] * cosLat * 111320;
  const ay = a[0] * 111320;
  const bx = b[1] * cosLat * 111320;
  const by = b[0] * 111320;
  const px = p.lon * cosLat * 111320;
  const py = p.lat * 111320;
  const dx = bx - ax;
  const dy = by - ay;
  const t = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1);
  const clamped = Math.max(0, Math.min(1, t));
  const cx = ax + clamped * dx;
  const cy = ay + clamped * dy;
  return Math.hypot(px - cx, py - cy);
}

describe('rail lines vs geometry cache', () => {
  it('keeps routed geometry on the exported rail lines', () => {
    const osm = readFileSync('fixtures/rail.osm', 'utf8');
    const allLines = parseOsmXml(osm, { routableOnly: false });
    const segments: Array<[[number, number], [number, number]]> = [];
    for (const way of allLines) {
      for (let i = 1; i < way.coords.length; i += 1) {
        segments.push([way.coords[i - 1]!, way.coords[i]!]);
      }
    }

    const schedule = shortSchedule();
    const dataDir = tempDataDir();
    writeFileSync(join(dataDir, 'rail-graph.json'), JSON.stringify(graphFixture()));

    const config = { ...loadConfig({}), dataDir };
    const service = new GeometryService(config, () => schedule, () => undefined);
    const geometry = service.get('BRU', 'ANT');
    expect(geometry.approximate).toBe(false);

    for (const point of geometry.points) {
      const nearest = Math.min(...segments.map((seg) => pointToSegmentM(point, seg[0], seg[1])));
      expect(nearest).toBeLessThan(50);
    }
  });
});
