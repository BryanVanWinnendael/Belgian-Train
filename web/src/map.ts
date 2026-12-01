import { Map as MapLibreMap, NavigationControl, AttributionControl } from 'maplibre-gl';
import type { GeoPoint } from '@belgiantrain/shared';

export type ProjectionMode = 'globe' | 'mercator';

export interface MapOptions {
  styleUrl: string;
  terrainTilesUrl: string;
  terrainExaggeration: number;
}

export function createMap(container: HTMLElement, options: MapOptions): MapLibreMap {
  const map = new MapLibreMap({
    container,
    style: options.styleUrl,
    center: [4.6, 50.65],
    zoom: 7.4,
    pitch: 48,
    bearing: -8,
    maxPitch: 85,
    minZoom: 2,
    canvasContextAttributes: { antialias: true },
    attributionControl: false,
  });

  map.addControl(new NavigationControl({ visualizePitch: true }), 'top-right');
  map.addControl(new AttributionControl({ compact: true }), 'bottom-right');

  map.once('style.load', () => setupStyle(map, options));
  return map;
}

function setupStyle(map: MapLibreMap, options: MapOptions): void {
  if (!map.getSource('terrain-dem')) {
    map.addSource('terrain-dem', {
      type: 'raster-dem',
      tiles: [options.terrainTilesUrl],
      encoding: 'terrarium',
      tileSize: 256,
      maxzoom: 15,
    });
  }
  map.setTerrain({ source: 'terrain-dem', exaggeration: options.terrainExaggeration });

  map.setSky({
    'sky-color': '#0a1224',
    'horizon-color': '#1d3a5f',
    'fog-color': '#0a1224',
    'sky-horizon-blend': 0.6,
    'horizon-fog-blend': 0.7,
    'fog-ground-blend': 0.8,
    'atmosphere-blend': 0.9,
  });

  addBuildings(map);
}

/** Adds an extruded building layer unless the chosen style already ships one. */
function addBuildings(map: MapLibreMap): void {
  const style = map.getStyle();
  if (!style?.layers) return;
  const existing = style.layers.some(
    (layer) => layer.type === 'fill-extrusion' && layer['source-layer'] === 'building',
  );
  if (existing) return;

  const vectorSource = Object.entries(style.sources ?? {}).find(([, source]) => source.type === 'vector')?.[0];
  if (!vectorSource) return;
  const firstSymbol = style.layers.find((layer) => layer.type === 'symbol')?.id;

  map.addLayer(
    {
      id: '3d-buildings',
      type: 'fill-extrusion',
      source: vectorSource,
      'source-layer': 'building',
      minzoom: 13,
      paint: {
        'fill-extrusion-color': '#7e8aa3',
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], ['get', 'height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0],
        'fill-extrusion-opacity': 0.55,
      },
    },
    firstSymbol,
  );
}

export function setProjection(map: MapLibreMap, mode: ProjectionMode): void {
  map.setProjection({ type: mode });
}

export class TerrainElevation {
  private readonly samples = new Map<string, { z: number; at: number }>();
  private readonly intervalMs: number;

  constructor(
    private readonly map: MapLibreMap,
    intervalMs = 250,
  ) {
    this.intervalMs = intervalMs;
  }

  /** Samples the DEM at most four times per second per train and caches the height. */
  sample(id: string, point: GeoPoint): number {
    const now = performance.now();
    const cached = this.samples.get(id);
    if (cached && now - cached.at < this.intervalMs) return cached.z;
    const elevation = this.map.queryTerrainElevation([point.lon, point.lat]);
    const z = typeof elevation === 'number' && Number.isFinite(elevation) ? elevation : 0;
    this.samples.set(id, { z, at: now });
    return z;
  }

  clear(): void {
    this.samples.clear();
  }
}
