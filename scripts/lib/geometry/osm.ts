import sax from 'sax';

/** A single OSM way with its coordinates in order (only railway ways are kept). */
export interface OsmWay {
  coords: Array<[number, number]>;
  tags: Record<string, string>;
}

const RAIL_TYPES = new Set(['rail', 'light_rail', 'subway', 'tram', 'narrow_gauge', 'monorail']);

/** Any railway way we can draw as a track, including sidings and yards. Abandoned/disused excluded. */
export function isRailLine(tags: Record<string, string>): boolean {
  const railway = tags.railway ?? '';
  if (!RAIL_TYPES.has(railway)) return false;
  if (tags.abandoned === 'yes' || tags.disused === 'yes') return false;
  return true;
}

/**
 * Railway ways SNCB trains can run on: `railway=rail` only. Metro, tram and light rail are drawn
 * but never routed: Brussels metro runs under Simonis and Brussel-West, and stations snapping to it
 * sent trains along metro and tram lines beside the real track. Disused/abandoned lines and
 * sidings/yards/spurs are excluded too.
 */
export function isRoutableRail(tags: Record<string, string>): boolean {
  if (!isRailLine(tags) || tags.railway !== 'rail') return false;
  const service = tags.service ?? '';
  return service !== 'yard' && service !== 'siding' && service !== 'spur';
}

export function parseOverpassJson(text: string, options: { routableOnly?: boolean } = {}): OsmWay[] {
  const routableOnly = options.routableOnly ?? true;
  const filter = (tags: Record<string, string>) => (routableOnly ? isRoutableRail(tags) : isRailLine(tags));
  const parsed = JSON.parse(text) as {
    elements?: Array<{
      type?: string;
      id?: number;
      lat?: number;
      lon?: number;
      nodes?: number[];
      geometry?: Array<{ lat?: number; lon?: number }>;
      tags?: Record<string, string>;
    }>;
  };
  const nodes = new Map<number, [number, number]>();
  for (const element of parsed.elements ?? []) {
    if (element.type === 'node' && element.id !== undefined && element.lat !== undefined && element.lon !== undefined) {
      nodes.set(element.id, [element.lat, element.lon]);
    }
  }
  const ways: OsmWay[] = [];
  for (const element of parsed.elements ?? []) {
    if (element.type !== 'way') continue;
    const tags = element.tags ?? {};
    if (!filter(tags)) continue;
    const coords: Array<[number, number]> = [];
    if (element.geometry) {
      for (const point of element.geometry) {
        if (point.lat !== undefined && point.lon !== undefined) coords.push([point.lat, point.lon]);
      }
    } else {
      for (const ref of element.nodes ?? []) {
        const node = nodes.get(ref);
        if (node) coords.push(node);
      }
    }
    if (coords.length >= 2) ways.push({ coords, tags });
  }
  return ways;
}

/**
 * Streaming OSM XML parser. Nodes are collected first and ways are resolved at the end,
 * which matches the usual node-then-way ordering of `.osm` extracts.
 */
export function parseOsmXml(xml: string, options: { routableOnly?: boolean } = {}): OsmWay[] {
  const routableOnly = options.routableOnly ?? true;
  const filter = (tags: Record<string, string>) => (routableOnly ? isRoutableRail(tags) : isRailLine(tags));
  const parser = sax.parser(true, { trim: true });
  const nodes = new Map<string, [number, number]>();
  const rawWays: Array<{ refs: string[]; tags: Record<string, string> }> = [];
  let current: { refs: string[]; tags: Record<string, string> } | null = null;

  parser.onopentag = (tag) => {
    const name = tag.name;
    const attrs = tag.attributes as Record<string, string>;
    if (name === 'node') {
      const lat = Number(attrs.lat);
      const lon = Number(attrs.lon);
      if (attrs.id !== undefined && Number.isFinite(lat) && Number.isFinite(lon)) {
        nodes.set(attrs.id, [lat, lon]);
      }
    } else if (name === 'way') {
      current = { refs: [], tags: {} };
    } else if (name === 'nd' && current) {
      if (attrs.ref !== undefined) current.refs.push(attrs.ref);
    } else if (name === 'tag' && current) {
      if (attrs.k !== undefined && attrs.v !== undefined) current.tags[attrs.k] = attrs.v;
    }
  };
  parser.onclosetag = (name) => {
    if (name === 'way' && current) {
      rawWays.push(current);
      current = null;
    }
  };
  parser.onerror = () => {
    throw new Error('invalid OSM XML');
  };
  parser.write(xml).close();

  const ways: OsmWay[] = [];
  for (const way of rawWays) {
    if (!filter(way.tags)) continue;
    const coords: Array<[number, number]> = [];
    for (const ref of way.refs) {
      const node = nodes.get(ref);
      if (node) coords.push(node);
    }
    if (coords.length >= 2) ways.push({ coords, tags: way.tags });
  }
  return ways;
}
