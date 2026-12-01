import * as maplibregl from 'maplibre-gl';
import { Map as MapLibreMap, NavigationControl, AttributionControl } from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import type { GeoPoint } from '@belgiantrain/shared';

// Register the PMTiles protocol once so MapLibre can read .pmtiles sources.
const pmtilesProtocol = new Protocol();
maplibregl.addProtocol('pmtiles', pmtilesProtocol.tile.bind(pmtilesProtocol));

export interface MapOptions {
  styleUrl: string;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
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

  hideLibertyRails(map);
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

/** Hide the basemap's own rail layers so tracks are not drawn twice. */
export function hideLibertyRails(map: MapLibreMap): void {
  const style = map.getStyle();
  if (!style?.layers) return;
  for (const layer of style.layers) {
    if (layer.id.toLowerCase().includes('rail')) {
      try { map.setLayoutProperty(layer.id, 'visibility', 'none'); } catch { /* ignore */ }
    }
  }
}

/** Add our own rail layer from a GeoJSON (or PMTiles) source. */
export async function addRailLayer(map: MapLibreMap, url: string): Promise<void> {
  if (!url || map.getSource('rail-lines')) return;
  try {
    const response = await fetch(url);
    if (!response.ok) return;
    const data = await response.json();
    map.addSource('rail-lines', { type: 'geojson', data });
  } catch {
    return;
  }

  const casingId = 'rail-casing';
  const coreId = 'rail-core';
  if (map.getLayer(casingId)) return;

  map.addLayer({
    id: casingId,
    type: 'line',
    source: 'rail-lines',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': '#1a1f2e',
      'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.5, 10, 1.5, 14, 3, 18, 5],
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: coreId,
    type: 'line',
    source: 'rail-lines',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': [
        'case',
        ['==', ['get', 'tunnel'], 'yes'], '#9aa3b2',
        ['match', ['get', 'service'], 'main', '#f2c14e', 'branch', '#f2c14e', '#c9d1d9'],
      ],
      'line-width': ['interpolate', ['linear'], ['zoom'], 5, 0.3, 10, 1, 14, 2, 18, 4],
      'line-opacity': ['case', ['==', ['get', 'tunnel'], 'yes'], 0.5, 0.95],
      'line-dasharray': ['case', ['==', ['get', 'tunnel'], 'yes'], ['literal', [2, 2]], ['literal', [1, 0]]],
    },
  });

  // Sidings/yards only at high zoom.
  map.setFilter(coreId, ['all']);
}
/** Reduce road/label prominence so tracks and trains stand out. */
export function applyBasemapTuning(map: MapLibreMap, railFocus: boolean): void {
  if (!railFocus) return;
  const style = map.getStyle();
  if (!style?.layers) return;
  for (const layer of style.layers) {
    const id = layer.id.toLowerCase();
    if (id.startsWith('road_') || id.startsWith('tunnel_') || id.startsWith('bridge_')) {
      try { map.setPaintProperty(layer.id, 'line-opacity', 0.55); } catch { /* ignore */ }
    }
    if (id.startsWith('poi_')) {
      try { map.setLayoutProperty(layer.id, 'visibility', 'none'); } catch { /* ignore */ }
    }
  }
}

export function setDarkMode(map: MapLibreMap, dark: boolean): void {
  try {
    if (map.getLayer('background')) map.setPaintProperty('background', 'background-color', dark ? '#0b1020' : '#f8f4f0');
  } catch { /* ignore */ }
}

export function addOpenRailwayMapOverlay(map: MapLibreMap, style: string, tileSize: number): void {
  if (!style || map.getSource('openrailwaymap')) return;
  map.addSource('openrailwaymap', {
    type: 'raster',
    tiles: [`https://tiles.openrailwaymap.org/${style}/{z}/{x}/{y}.png`],
    tileSize,
    attribution: '© OpenStreetMap contributors, OpenRailwayMap (CC-BY-SA 2.0)',
  });
  map.addLayer({ id: 'openrailwaymap', type: 'raster', source: 'openrailwaymap', paint: { 'raster-opacity': 0.7 } });
}

export function removeOpenRailwayMapOverlay(map: MapLibreMap): void {
  if (map.getLayer('openrailwaymap')) map.removeLayer('openrailwaymap');
  if (map.getSource('openrailwaymap')) map.removeSource('openrailwaymap');
}

export function addBuildingLayer(map: MapLibreMap, url: string): void {
  if (!url || map.getSource('buildings')) return;
  const isPmtiles = url.endsWith('.pmtiles');
  if (isPmtiles) {
    map.addSource('buildings', { type: 'vector', url: `pmtiles://${window.location.origin}${url.startsWith('/') ? url : '/' + url}` });
  } else {
    fetch(url).then((r) => (r.ok ? r.json() : null)).then((data) => {
      if (data && !map.getSource('buildings')) map.addSource('buildings', { type: 'geojson', data });
    }).catch(() => undefined);
    return;
  }
  const firstSymbol = map.getStyle()?.layers?.find((l) => l.type === 'symbol')?.id;
  if (!map.getLayer('buildings-3d')) {
    map.addLayer({
      id: 'buildings-3d',
      type: 'fill-extrusion',
      source: 'buildings',
      'source-layer': 'buildings',
      minzoom: 13,
      paint: {
        'fill-extrusion-color': ['interpolate', ['linear'], ['get', 'height'], 0, '#b8c0cc', 50, '#8a93a3', 150, '#5a6270'],
        'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
        'fill-extrusion-opacity': 0.85,
      },
    }, firstSymbol);
  }
}

export type ProjectionMode = 'globe' | 'mercator';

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
