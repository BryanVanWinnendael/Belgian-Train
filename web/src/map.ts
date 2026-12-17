import 'maplibre-gl/dist/maplibre-gl.css';
import * as maplibregl from 'maplibre-gl';
import { Map as MapLibreMap, AttributionControl, type StyleSpecification } from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import type { GeoPoint } from '@belgiantrain/shared';
import { darkPalette } from './style/palette.dark.js';
import { lightPalette } from './style/palette.light.js';

/** Below this pitch the map counts as 2D: flat buildings and flat trains. */
export const FLAT_PITCH = 20;

/** Our own building layers follow the palette; the body class flips before the style swap. */
const buildingColor = (): string =>
  (document.body.classList.contains('dark') ? darkPalette : lightPalette).buildingTop;

// MapLibre v6 builds its worker URL at runtime from import.meta.url, which Vite cannot see,
// so a production build ships without the worker and the map never loads. Emit it as an
// asset and point MapLibre at it. The dev server resolves the default URL fine.
if (import.meta.env.PROD) maplibregl.setWorkerUrl(workerUrl);

// Register the PMTiles protocol once so MapLibre can read .pmtiles sources.
const pmtilesProtocol = new Protocol();
maplibregl.addProtocol('pmtiles', pmtilesProtocol.tile.bind(pmtilesProtocol));

export interface MapOptions {
  /** Train data credit (NMBS-SNCB – Open Data – dataset date, CC BY 4.0 · iRail API; HTML), shown in the map's "i" attribution. */
  attribution: string;
  styleLight: string;
  styleDark: string;
  terrainEnabled: boolean;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
  projection: ProjectionMode;
  startPitch: number;
  allowFlat: boolean;
  minPitch: number;
  mapBounds: [number, number, number, number];
  outsideMode: 'fade' | 'hide' | 'none';
  outsideColor: string;
  dark: boolean;
}

export const DEFAULT_VIEW = { center: [4.55, 50.72] as [number, number], zoom: 7.5, bearing: 0 };
export const MAX_PITCH = 80;

function mercatorY(lat: number): number {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

/** Lowest zoom at which the whole allowed area fits the viewport. */
export function boundsFitZoom(bounds: [number, number, number, number], width: number, height: number): number {
  const [west, south, east, north] = bounds;
  const dx = Math.abs(east - west) / 360;
  const dy = Math.abs(mercatorY(south) - mercatorY(north));
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const zoomX = Math.log2(w / (256 * dx));
  const zoomY = Math.log2(h / (256 * dy));
  // MapLibre uses 512 px tiles, so one zoom level higher than the 256 px form.
  return Math.max(3, Math.min(zoomX, zoomY) + 1);
}

export function updateMinZoom(map: MapLibreMap, bounds: [number, number, number, number]): void {
  const container = map.getContainer();
  map.setMinZoom(boundsFitZoom(bounds, container.clientWidth, container.clientHeight));
}

/** Globe projection does not enforce maxBounds, so clamp the camera after every move. */
export function enforceMapView(map: MapLibreMap, bounds: [number, number, number, number], minPitch: number): void {
  const [west, south, east, north] = bounds;
  const center = map.getCenter();
  const lng = Math.min(east, Math.max(west, center.lng));
  const lat = Math.min(north, Math.max(south, center.lat));
  if (Math.abs(lng - center.lng) > 1e-6 || Math.abs(lat - center.lat) > 1e-6) {
    map.setCenter([lng, lat]);
  }
  if (map.getZoom() < map.getMinZoom()) map.setZoom(map.getMinZoom());
  if (map.getPitch() < minPitch) map.setPitch(minPitch);
}

/** Returns to the default Benelux camera in the requested pitch mode. */
export function resetView(map: MapLibreMap, startPitch: number): void {
  map.easeTo({ ...DEFAULT_VIEW, pitch: startPitch, duration: 700 });
}

export function fitBenelux(
  map: MapLibreMap,
  bounds: [number, number, number, number],
  pitch: number,
): void {
  map.easeTo({
    center: [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2],
    zoom: boundsFitZoom(bounds, map.getContainer().clientWidth, map.getContainer().clientHeight),
    pitch,
    bearing: 0,
    duration: 700,
  });
}

export function createMap(container: HTMLElement, options: MapOptions): MapLibreMap {
  const minZoom = boundsFitZoom(options.mapBounds, container.clientWidth, container.clientHeight);
  const minPitch = options.allowFlat ? 0 : options.minPitch;
  // Both themes' JSON is cached up front, so the dark-mode switch recolours without a fetch.
  for (const url of [options.styleLight, options.styleDark]) loadStyle(url).catch(() => undefined);
  const map = new MapLibreMap({
    container,
    style: options.dark ? options.styleDark : options.styleLight,
    ...DEFAULT_VIEW,
    pitch: options.allowFlat ? options.startPitch : Math.max(options.startPitch, options.minPitch),
    maxBounds: options.mapBounds,
    minZoom,
    minPitch,
    maxPitch: MAX_PITCH,
    renderWorldCopies: false,
    canvasContextAttributes: { antialias: true },
    attributionControl: false,
  });

  map.addControl(new AttributionControl({ compact: true, customAttribution: [options.attribution, '© OpenStreetMap contributors', 'OpenFreeMap', 'Natural Earth'] }), 'bottom-right');

  map.on('style.load', () => {
    setupStyle(map, options);
    setProjection(map, options.projection);
    enforceMapView(map, options.mapBounds, minPitch);
  });
  map.on('moveend', () => enforceMapView(map, options.mapBounds, minPitch));
  return map;
}

function setupStyle(map: MapLibreMap, options: MapOptions): void {
  const paletteColor =
    (map.getStyle()?.metadata as Record<string, unknown> | undefined)?.['belgiantrain:outsideFade'] ?? options.outsideColor;

  if (options.terrainEnabled && !map.getSource('terrain-dem')) {
    map.addSource('terrain-dem', {
      type: 'raster-dem',
      tiles: [options.terrainTilesUrl],
      encoding: 'terrarium',
      tileSize: 256,
      maxzoom: 15,
    });
    map.setTerrain({ source: 'terrain-dem', exaggeration: options.terrainExaggeration });
  }

  setSky(map, options.dark);

  // Soft light: the default 0.5 paints building walls dark grey.
  map.setLight({ anchor: 'viewport', intensity: 0.2 });

  hideLibertyRails(map);
  addOutsideMask(map, options, String(paletteColor));
  addBuildings(map);
}

function setSky(map: MapLibreMap, dark: boolean): void {
  map.setSky({
    'sky-color': dark ? '#1c1d20' : '#dceaf5',
    'horizon-color': dark ? '#1c1d20' : '#eaf3fa',
    'fog-color': dark ? '#1c1d20' : '#eef4f8',
    'sky-horizon-blend': 0.6,
    'horizon-fog-blend': 0.7,
    'fog-ground-blend': 0.8,
    'atmosphere-blend': 0,
  });
}

const boundaryColor = (dark: boolean): string => (dark ? '#5d6572' : '#9b9b93');
const railColors = (dark: boolean): { core: string; casing: string } =>
  dark ? { core: '#9aa0a6', casing: '#4a5058' } : { core: '#8d8d8d', casing: '#c7c4bb' };

/** Fade/hide everything outside BE/NL/LU while keeping country boundaries. */
async function addOutsideMask(map: MapLibreMap, options: MapOptions, color: string): Promise<void> {
  if (options.outsideMode === 'none') return;
  if (!map.getSource('benelux-mask')) {
    try {
      const [mask, countries] = await Promise.all([
        fetch('/data/benelux-mask.geojson').then((response) => (response.ok ? response.json() : null)),
        fetch('/data/benelux-countries.geojson').then((response) => (response.ok ? response.json() : null)),
      ]);
      if (!map.getStyle()) return;
      if (mask && !map.getSource('benelux-mask')) map.addSource('benelux-mask', { type: 'geojson', data: mask });
      if (countries && !map.getSource('benelux-countries')) {
        map.addSource('benelux-countries', { type: 'geojson', data: countries });
      }
    } catch {
      return;
    }
  }
  const before = map.getStyle()?.layers?.find((layer) => layer.type === 'symbol')?.id;
  if (map.getSource('benelux-mask') && !map.getLayer('benelux-outside')) {
    map.addLayer(
      {
        id: 'benelux-outside',
        type: 'fill',
        source: 'benelux-mask',
        paint: {
          'fill-color': color,
          'fill-opacity': options.outsideMode === 'hide' ? 1 : 0.62,
        },
      },
      before,
    );
  }
  if (map.getSource('benelux-countries') && !map.getLayer('benelux-boundary')) {
    map.addLayer(
      {
        id: 'benelux-boundary',
        type: 'line',
        source: 'benelux-countries',
        paint: {
          'line-color': boundaryColor(options.dark),
          'line-width': 1,
          'line-dasharray': [2, 2],
          'line-opacity': 0.85,
        },
      },
      before,
    );
  }
}

/** Basemap buildings are the fallback; the custom height tileset wins when present. */
function addBuildings(map: MapLibreMap): void {
  const style = map.getStyle();
  if (!style?.layers || style.layers.some((layer) => layer.id === '3d-buildings')) return;
  const hasExtrusion = style.layers.some((layer) => layer.type === 'fill-extrusion');
  if (hasExtrusion) return;
  const vectorSource = Object.entries(style.sources ?? {}).find(([, source]) => source.type === 'vector')?.[0];
  if (!vectorSource) return;
  const firstSymbol = style.layers.find((layer) => layer.type === 'symbol')?.id;
  map.addLayer(
    {
      id: '3d-buildings',
      type: 'fill-extrusion',
      source: vectorSource,
      'source-layer': 'building',
      minzoom: 14,
      paint: {
        'fill-extrusion-color': buildingColor(),
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], ['get', 'height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], ['get', 'min_height'], 0],
        'fill-extrusion-opacity': 0.6,
        'fill-extrusion-vertical-gradient': false,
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
    // Only the basemap's own transportation rails: our rail-lines and OpenRailwayMap layers also say "rail".
    if ('source-layer' in layer && layer['source-layer'] === 'transportation' && layer.id.toLowerCase().includes('rail')) {
      try {
        map.setLayoutProperty(layer.id, 'visibility', 'none');
      } catch {
        /* ignore */
      }
    }
  }
}

/** True when any coordinate of a GeoJSON geometry lies inside the bounds. */
function coordinatesInBounds(value: unknown, bounds: [number, number, number, number]): boolean {
  if (!Array.isArray(value)) return false;
  if (typeof value[0] === 'number' && typeof value[1] === 'number') {
    return value[0] >= bounds[0] && value[0] <= bounds[2] && value[1] >= bounds[1] && value[1] <= bounds[3];
  }
  return value.some((child) => coordinatesInBounds(child, bounds));
}

function filterGeoJson<T>(data: T, bounds: [number, number, number, number]): T {
  const collection = data as { features?: Array<{ geometry?: { coordinates?: unknown } | null }> };
  if (!Array.isArray(collection.features)) return data;
  return {
    ...collection,
    features: collection.features.filter((feature) =>
      feature.geometry?.coordinates ? coordinatesInBounds(feature.geometry.coordinates, bounds) : false,
    ),
  } as T;
}

/** Own OSM-derived rail layer. Widths encode the simplified → individual-track transition. */
export async function addRailLayer(
  map: MapLibreMap,
  url: string,
  bounds: [number, number, number, number],
  dark = false,
): Promise<void> {
  if (!url || map.getSource('rail-lines')) return;
  const isPmtiles = url.endsWith('.pmtiles');
  if (isPmtiles) {
    map.addSource('rail-lines', {
      type: 'vector',
      url: `pmtiles://${window.location.origin}${url.startsWith('/') ? url : '/' + url}`,
      bounds,
    });
  } else {
    try {
      const response = await fetch(url);
      if (!response.ok) return;
      const data = filterGeoJson(await response.json(), bounds);
      map.addSource('rail-lines', { type: 'geojson', data });
    } catch {
      return;
    }
  }
  if (map.getLayer('rail-casing')) return;
  const { core, casing } = railColors(dark);
  const vectorLayer: { 'source-layer'?: string } = isPmtiles ? { 'source-layer': 'rails' } : {};
  map.addLayer({
    id: 'rail-casing',
    type: 'line',
    source: 'rail-lines',
    ...vectorLayer,
    minzoom: 6,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': casing,
      'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1, 12, 2.5, 14, 4.5, 18, 7],
      'line-opacity': 0.9,
    },
  });
  map.addLayer({
    id: 'rail-core',
    type: 'line',
    source: 'rail-lines',
    ...vectorLayer,
    minzoom: 6,
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': core,
      'line-width': ['interpolate', ['linear'], ['zoom'], 6, 0.5, 12, 1.2, 14, 2.2, 18, 3.5],
      'line-opacity': ['case', ['==', ['get', 'tunnel'], 'yes'], 0.45, 0.95],
      'line-dasharray': ['case', ['==', ['get', 'tunnel'], 'yes'], ['literal', [2, 2]], ['literal', [1, 0]]],
    },
  });
  // Sidings only at high zoom, matching the reference's track bundle.
  map.addLayer({
    id: 'rail-sidings',
    type: 'line',
    source: 'rail-lines',
    ...vectorLayer,
    minzoom: 15,
    filter: ['match', ['get', 'service'], ['siding', 'yard'], true, false],
    layout: { 'line-join': 'round' },
    paint: { 'line-color': core, 'line-width': 1, 'line-opacity': 0.6 },
  });
}

export function setRailVisibility(map: MapLibreMap, visible: boolean): void {
  for (const id of ['rail-casing', 'rail-core', 'rail-sidings']) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
  }
}

const styleJson = new Map<string, Promise<StyleSpecification>>();

function loadStyle(url: string): Promise<StyleSpecification> {
  let pending = styleJson.get(url);
  if (!pending) {
    pending = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`style ${url}: ${response.status}`);
      return response.json() as Promise<StyleSpecification>;
    });
    pending.catch(() => styleJson.delete(url));
    styleJson.set(url, pending);
  }
  return pending;
}

/**
 * Light and dark are the same basemap in other colours, so only paint values change: tiles,
 * terrain and our own sources stay loaded. A style with different layers gets a full reload.
 */
export async function setDarkMode(map: MapLibreMap, options: MapOptions, dark: boolean): Promise<'recoloured' | 'reloaded'> {
  const url = dark ? options.styleDark : options.styleLight;
  const style = await loadStyle(url).catch(() => null);
  if (!style || style.layers.some((layer) => !map.getLayer(layer.id))) {
    map.setStyle(url, { diff: false });
    return 'reloaded';
  }
  type PaintKey = Parameters<MapLibreMap['setPaintProperty']>[1];
  for (const layer of style.layers) {
    for (const [key, value] of Object.entries('paint' in layer ? (layer.paint ?? {}) : {})) {
      map.setPaintProperty(layer.id, key as PaintKey, value);
    }
  }
  setSky(map, dark);
  const paint = (id: string, key: PaintKey, value: string): void => {
    if (map.getLayer(id)) map.setPaintProperty(id, key, value);
  };
  paint('benelux-outside', 'fill-color', options.outsideColor);
  paint('benelux-boundary', 'line-color', boundaryColor(dark));
  const { core, casing } = railColors(dark);
  paint('rail-casing', 'line-color', casing);
  paint('rail-core', 'line-color', core);
  paint('rail-sidings', 'line-color', core);
  paint('3d-buildings', 'fill-extrusion-color', buildingColor());
  paint('buildings-3d', 'fill-extrusion-color', buildingColor());
  return 'recoloured';
}

export function addOpenRailwayMapOverlay(
  map: MapLibreMap,
  style: string,
  tileSize: number,
  bounds: [number, number, number, number],
): void {
  if (!style || map.getSource('openrailwaymap')) return;
  map.addSource('openrailwaymap', {
    type: 'raster',
    tiles: [`https://tiles.openrailwaymap.org/${style}/{z}/{x}/{y}.png`],
    tileSize,
    bounds,
    attribution: '© OpenStreetMap contributors, OpenRailwayMap (CC-BY-SA 2.0)',
  });
  // Under the labels, so place and station names stay readable over the tracks.
  const firstSymbol = map.getStyle()?.layers?.find((layer) => layer.type === 'symbol')?.id;
  map.addLayer({ id: 'openrailwaymap', type: 'raster', source: 'openrailwaymap', paint: { 'raster-opacity': 0.65 } }, firstSymbol);
}

/** Basemap labels kept when street and place names are off: only big cities and countries. */
const KEEP_LABELS = /^label_(city|city_capital|country_\d)$/;

/** Shows or hides the basemap's road, POI, water, town and village labels. Station labels are ours and stay. */
export function setBasemapLabels(map: MapLibreMap, visible: boolean): void {
  for (const layer of map.getStyle()?.layers ?? []) {
    // Basemap symbols are the vector-tile ones; station labels come from a GeoJSON source.
    if (layer.type !== 'symbol' || !('source-layer' in layer) || KEEP_LABELS.test(layer.id)) continue;
    map.setLayoutProperty(layer.id, 'visibility', visible ? 'visible' : 'none');
  }
}

export function removeOpenRailwayMapOverlay(map: MapLibreMap): void {
  if (map.getLayer('openrailwaymap')) map.removeLayer('openrailwaymap');
  if (map.getSource('openrailwaymap')) map.removeSource('openrailwaymap');
}

export function addBuildingLayer(
  map: MapLibreMap,
  url: string,
  bounds: [number, number, number, number],
): void {
  if (!url || map.getSource('buildings')) return;
  const isPmtiles = url.endsWith('.pmtiles');
  if (isPmtiles) {
    map.addSource('buildings', {
      type: 'vector',
      url: `pmtiles://${window.location.origin}${url.startsWith('/') ? url : '/' + url}`,
      bounds,
    });
  } else {
    fetch(url)
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (data && !map.getSource('buildings')) {
          map.addSource('buildings', { type: 'geojson', data: filterGeoJson(data, bounds) });
        }
      })
      .catch(() => undefined);
    return;
  }
  const firstSymbol = map.getStyle()?.layers?.find((layer) => layer.type === 'symbol')?.id;
  if (!map.getLayer('buildings-3d')) {
    map.addLayer(
      {
        id: 'buildings-3d',
        type: 'fill-extrusion',
        source: 'buildings',
        'source-layer': 'buildings',
        minzoom: 13,
        paint: {
          'fill-extrusion-color': buildingColor(),
          'fill-extrusion-height': ['coalesce', ['get', 'height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'min_height'], 0],
          'fill-extrusion-opacity': 0.6,
          'fill-extrusion-vertical-gradient': false,
        },
      },
      firstSymbol,
    );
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
    if (!this.map.getTerrain()) return 0;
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
