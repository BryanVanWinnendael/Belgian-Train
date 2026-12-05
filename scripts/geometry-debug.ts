/**
 * Prints the resolved geometry for one station pair and optionally exports it as GeoJSON.
 *
 * Usage:
 *   npm run geometry:debug -- BE.NMBS.008814001 BE.NMBS.008821006
 *   npm run geometry:debug -- BE.NMBS.008814001 BE.NMBS.008821006 --geojson data/bru-ant.geojson
 *   npm run geometry:debug -- BE.NMBS.008814001 BE.NMBS.008821006 --stations fixtures/irail.json
 */
import { existsSync, writeFileSync } from 'node:fs';
import { loadConfig } from '../server/src/config.js';
import { GeometryService, type GeometryLevel } from '../server/src/geometry/service.js';
import { loadStations } from './irail-data.js';

interface Args {
  from: string;
  to: string;
  stations: string | null;
  geojson: string | null;
}

function usage(): never {
  console.log('usage: geometry-debug <fromStationId> <toStationId> [--stations file.json] [--geojson out.geojson]');
  process.exit(1);
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const args: Args = { from: '', to: '', stations: null, geojson: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const value = (): string => {
      const next = argv[i + 1];
      if (!next) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === '--stations') args.stations = value();
    else if (arg === '--geojson') args.geojson = value();
    else if (arg === '--help' || arg === '-h') usage();
    else if (arg.startsWith('-')) throw new Error(`unknown argument: ${arg}`);
    else positional.push(arg);
  }
  args.from = positional[0] ?? '';
  args.to = positional[1] ?? '';
  if (!args.from || !args.to) usage();
  return args;
}

const levelText: Record<GeometryLevel, string> = {
  osm: 'OSM rail graph',
  straight: 'straight-line fallback (APPROXIMATE)',
};

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  const schedule = await loadStations(config, args.stations);
  for (const stationId of [args.from, args.to]) {
    if (!schedule.stations.has(stationId)) {
      throw new Error(`unknown station id "${stationId}"; iRail ids look like BE.NMBS.008814001`);
    }
  }
  const service = new GeometryService(config, () => schedule, console.log, console.warn);

  const geometry = service.get(args.from, args.to);
  const level = service.levelOf(geometry.id) ?? 'straight';
  const diagnosis = service.diagnose(args.from, args.to);
  const describe = (info: typeof diagnosis.from): string =>
    `${info.stopId} (${info.name}) ` +
    (info.snapped
      ? `snapped to component ${info.component} (${info.componentSize} nodes), nearest ${Math.round(info.nearestDistanceM ?? 0)} m`
      : `NOT snapped: nearest node ${info.nearestDistanceM === null ? 'n/a' : `${Math.round(info.nearestDistanceM)} m`} > ${info.maxSnapDistanceM} m`);

  console.log(`geometry id: ${geometry.id}`);
  console.log(`level: ${levelText[level]}`);
  console.log(`points: ${geometry.points.length}`);
  console.log(`length: ${(geometry.lengthM / 1000).toFixed(3)} km`);
  console.log(`approximate: ${geometry.approximate}`);
  console.log(`graph: ${diagnosis.graphLoaded ? `${diagnosis.graphNodes} nodes, ${diagnosis.graphEdges} edges` : 'NOT LOADED'}`);
  console.log(`from: ${describe(diagnosis.from)}`);
  console.log(`to: ${describe(diagnosis.to)}`);
  console.log(`same component: ${diagnosis.sameComponent === null ? 'n/a' : diagnosis.sameComponent}`);

  if (args.geojson) {
    const featureCollection = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: geometry.points.map((point) => [point.lon, point.lat]),
          },
          properties: {
            id: geometry.id,
            level,
            lengthM: geometry.lengthM,
            approximate: geometry.approximate,
          },
        },
        ...geometry.points
          .filter((_point, index) => index === 0 || index === geometry.points.length - 1)
          .map((point) => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [point.lon, point.lat] },
            properties: {},
          })),
      ],
    };
    writeFileSync(args.geojson, JSON.stringify(featureCollection));
    console.log(`wrote ${args.geojson}`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
