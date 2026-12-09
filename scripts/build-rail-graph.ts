/**
 * Builds data/rail-graph.json from an OpenStreetMap extract.
 *
 * Usage:
 *   npm run rail-graph -- --in fixtures/rail.osm --out data/rail-graph.json
 *   npm run rail-graph -- --url https://overpass-api.de/api/interpreter --out data/rail-graph.json
 *
 * Input can be an Overpass JSON response (out geom) or an OSM XML file. PBF is not parsed
 * in-process: convert it first with `osmium cat belgium.osm.pbf -o belgium.osm`.
 *
 * Stations are pre-snapped to the graph. They come from `--stations <file>` (an iRail fixture
 * or data/irail-stations.json), else the server's saved list, else one iRail /v1/stations call.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { loadConfig } from './lib/config.js';
import { geometryCachePath } from './lib/geometry/codec.js';
import { isRoutableRail, parseOsmXml, parseOverpassJson } from './lib/geometry/osm.js';
import { bridgeGaps, graphFromWays, nearestNode, platformNodes, type RailGraph } from './lib/geometry/railGraph.js';
import { loadStations } from './irail-data.js';

interface Args {
  input: string | null;
  url: string | null;
  out: string;
  linesOut: string | null;
  stations: string | null;
  maxSnapM: number;
}

const BELGIUM_BBOX = '49.4,2.5,51.6,6.5';
const OVERPASS_QUERY = `[out:json][timeout:180];way["railway"~"^(rail|light_rail|subway|tram|narrow_gauge|monorail)$"](${BELGIUM_BBOX});out geom;`;

function parseArgs(argv: string[]): Args {
  const args: Args = {
    input: 'fixtures/rail.osm',
    url: null,
    out: 'data/rail-graph.json',
    linesOut: 'data/rail-lines.geojson',
    stations: null,
    maxSnapM: 300,
  };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--in') args.input = value();
    else if (arg === '--url') {
      args.url = value();
      args.input = null;
    } else if (arg === '--out') args.out = value();
    else if (arg === '--lines-out') args.linesOut = value();
    else if (arg === '--no-lines') args.linesOut = null;
    else if (arg === '--stations') args.stations = value();
    else if (arg === '--max-snap') args.maxSnapM = Number(value());
    else if (arg === '--help' || arg === '-h') {
      console.log('usage: build-rail-graph [--in file.osm|file.json] [--url overpass] [--out data/rail-graph.json] [--stations fixtures/irail.json] [--max-snap 300]');
      process.exit(0);
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  // npm drops flag-like tokens when forwarding to a script with `&&`, so also accept
  // positional input/output: `npm run rail-graph -- fixtures/rail.osm data/rail-graph.json`.
  if (positional[0]) args.input = positional[0];
  if (positional[1]) args.out = positional[1];
  args.out = resolve(args.out);
  if (args.input) args.input = resolve(args.input);
  // The demo graph pairs with the demo stations; no network call needed.
  if (!args.stations && args.input === resolve('fixtures/rail.osm')) args.stations = 'fixtures/irail.json';
  return args;
}

async function readWays(args: Args, routableOnly = true) {
  if (args.url) {
    const response = await fetch(args.url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ data: OVERPASS_QUERY }).toString(),
    });
    if (!response.ok) throw new Error(`Overpass returned HTTP ${response.status} ${response.statusText}`);
    return parseOverpassJson(await response.text(), { routableOnly });
  }
  if (!args.input) throw new Error('provide --in <file> or --url <overpass endpoint>');
  const ext = extname(args.input).toLowerCase();
  if (ext === '.pbf' || args.input.toLowerCase().endsWith('.osm.pbf')) {
    throw new Error(
      'PBF extracts are not parsed directly. Convert first, for example:\n' +
        `  osmium cat ${args.input} -o rail.osm\n` +
        'then rerun with --in rail.osm',
    );
  }
  const text = readFileSync(args.input, 'utf8');
  return ext === '.json' ? parseOverpassJson(text, { routableOnly }) : parseOsmXml(text, { routableOnly });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // Read/fetch once; keep sidings and yards for the drawn rail layer but route only over
  // main/branch track. This matters for a country-wide extract.
  const allWays = await readWays(args, false);
  const ways = allWays.filter((way) => isRoutableRail(way.tags));
  if (ways.length === 0) throw new Error('no routable railway ways found in the input');

  const { nodes, edges } = graphFromWays(ways);
  const bridged = bridgeGaps(nodes, edges);
  console.log(`ways=${allWays.length} routable=${ways.length} nodes=${nodes.length} edges=${edges.length} (${bridged} gap links)`);

  // Export all rail lines (including sidings/yards) as GeoJSON for the map layer.
  if (args.linesOut) {
    const features = allWays.map((way) => ({
      type: 'Feature' as const,
      geometry: {
        type: 'LineString' as const,
        coordinates: way.coords.map(([lat, lon]) => [lon, lat]),
      },
      properties: {
        railway: way.tags.railway ?? null,
        usage: way.tags.usage ?? null,
        service: way.tags.service ?? null,
        tunnel: way.tags.tunnel ?? null,
        bridge: way.tags.bridge ?? null,
        layer: way.tags.layer ?? null,
        maxspeed: way.tags.maxspeed ?? null,
        electrified: way.tags.electrified ?? null,
      },
    }));
    const geojson = { type: 'FeatureCollection', features };
    mkdirSync(dirname(resolve(args.linesOut)), { recursive: true });
    writeFileSync(resolve(args.linesOut), JSON.stringify(geojson));
    console.log(`wrote ${features.length} rail lines to ${args.linesOut}`);
  }


  const graph: RailGraph = { nodes, edges, stations: {} };
  const config = loadConfig({ ...process.env, DATA_DIR: dirname(args.out) });
  try {
    const { stations } = await loadStations(config, args.stations);
    for (const station of stations.values()) {
      const index = nearestNode(nodes, [station.lat, station.lon], args.maxSnapM);
      if (index !== null) graph.stations[station.id] = index;
    }
    console.log(`snapped ${Object.keys(graph.stations).length}/${stations.size} stations within ${args.maxSnapM} m`);
    graph.platforms = platformNodes(nodes, ways, [...stations.values()]);
    const refs = Object.values(graph.platforms).reduce((sum, byRef) => sum + Object.keys(byRef).length, 0);
    console.log(`platform tracks: ${refs} at ${Object.keys(graph.platforms).length} stations`);
    const ratio = Object.keys(graph.stations).length / Math.max(1, stations.size);
    if (ratio < 0.5) {
      console.warn(
        `WARNING: only ${(ratio * 100).toFixed(1)}% of stations snapped to the rail graph (stations abroad never do); ` +
          'many segments will use the straight-line fallback',
      );
    }
  } catch (error) {
    console.warn(`no stations snapped: ${error instanceof Error ? error.message : String(error)}`);
  }

  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, JSON.stringify(graph));
  // Routes are only valid for the graph they were computed on; drop the segment cache so
  // the server re-routes on the new graph.
  const cacheFile = geometryCachePath(dirname(args.out));
  if (existsSync(cacheFile)) rmSync(cacheFile);
  console.log(`wrote ${args.out} (cleared ${cacheFile})`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
