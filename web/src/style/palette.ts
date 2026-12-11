export interface Palette {
  name: 'light' | 'dark';
  background: string;
  land: string;
  park: string;
  wood: string;
  grass: string;
  residential: string;
  sand: string;
  water: string;
  waterway: string;
  aeroway: string;
  road: string;
  roadCasing: string;
  motorway: string;
  motorwayCasing: string;
  boundary: string;
  text: string;
  textHalo: string;
  buildingTop: string;
  buildingSide: string;
  rail: string;
  railCasing: string;
  outsideFade: string;
}

type Json = Record<string, unknown>;

const layerIds = (style: Json): Json[] => (Array.isArray(style.layers) ? (style.layers as Json[]) : []);

function setPaint(layer: Json, key: string, value: unknown): void {
  const paint = (layer.paint && typeof layer.paint === 'object' ? layer.paint : {}) as Json;
  paint[key] = value;
  layer.paint = paint;
}

/**
 * Overrides Liberty's paint properties with the BeRails-like palette.
 * The base style keeps its sources, sprite, glyphs and line widths.
 */
export function applyPalette(base: unknown, palette: Palette): Json {
  const style = structuredClone(base) as Json;
  const layers = layerIds(style);

  for (const layer of layers) {
    const id = String(layer.id);
    const type = String(layer.type);
    if (id === 'natural_earth') {
      layer.layout = { ...(layer.layout as Json), visibility: 'none' };
    } else if (id === 'background') {
      setPaint(layer, 'background-color', palette.land);
    } else if (id === 'park') {
      setPaint(layer, 'fill-color', palette.park);
      setPaint(layer, 'fill-opacity', 0.75);
      setPaint(layer, 'fill-outline-color', palette.park);
    } else if (id === 'landcover_wood') {
      setPaint(layer, 'fill-color', palette.wood);
      setPaint(layer, 'fill-opacity', 0.55);
    } else if (id === 'landcover_grass') {
      setPaint(layer, 'fill-color', palette.grass);
      setPaint(layer, 'fill-opacity', 0.4);
    } else if (id === 'landuse_residential') {
      setPaint(layer, 'fill-color', palette.residential);
    } else if (id === 'landcover_sand' || id === 'landcover_ice') {
      setPaint(layer, 'fill-color', palette.sand);
    } else if (id === 'landuse_pitch' || id === 'landuse_track' || id === 'landuse_cemetery') {
      setPaint(layer, 'fill-color', palette.grass);
      setPaint(layer, 'fill-opacity', 0.5);
    } else if (id === 'landuse_hospital' || id === 'landuse_school') {
      setPaint(layer, 'fill-color', palette.residential);
    } else if (id === 'park_outline' || id === 'road_area_pattern') {
      // Clean look: no dashed park edges or pedestrian-area hatching.
      layer.layout = { ...(layer.layout as Json), visibility: 'none' };
    } else if (id === 'water' || id.startsWith('waterway')) {
      if (type === 'fill') setPaint(layer, 'fill-color', palette.water);
      else if (type === 'line') setPaint(layer, 'line-color', palette.water);
    } else if (id.startsWith('aeroway')) {
      if (type === 'fill') setPaint(layer, 'fill-color', palette.aeroway);
      else if (type === 'line') setPaint(layer, 'line-color', palette.aeroway);
    } else if (id === 'building') {
      setPaint(layer, 'fill-color', palette.buildingTop);
      setPaint(layer, 'fill-outline-color', palette.buildingSide);
    } else if (id === 'building-3d') {
      setPaint(layer, 'fill-extrusion-color', palette.buildingTop);
      setPaint(layer, 'fill-extrusion-opacity', 0.92);
      setPaint(layer, 'fill-extrusion-vertical-gradient', false);
      layer.minzoom = 14;
    } else if (id.startsWith('boundary')) {
      setPaint(layer, 'line-color', palette.boundary);
      if (id === 'boundary_3') setPaint(layer, 'line-dasharray', [2, 2]);
      setPaint(layer, 'line-opacity', 0.9);
    } else if (id.includes('rail')) {
      // Our own rail data replaces the basemap rails.
      layer.layout = { ...(layer.layout as Json), visibility: 'none' };
    } else if (type === 'line' && (id.includes('road_') || id.includes('tunnel_') || id.includes('bridge_'))) {
      const motorway = id.includes('motorway') || id.includes('trunk') || id.includes('primary');
      if (id.includes('path')) {
        // Footpaths: thin solid lines, only at street zoom.
        layer.minzoom = Math.max(15, Number(layer.minzoom ?? 0));
        setPaint(layer, 'line-color', id.endsWith('_casing') ? palette.roadCasing : palette.road);
        setPaint(layer, 'line-dasharray', [1, 0]);
      } else if (id.endsWith('_casing')) {
        setPaint(layer, 'line-color', motorway ? palette.motorwayCasing : palette.roadCasing);
      } else if (!id.includes('arrow') && !id.includes('rail')) {
        setPaint(layer, 'line-color', motorway ? palette.motorway : palette.road);
      }
    } else if (type === 'symbol') {
      if (id.startsWith('poi_r') || id === 'poi_transit' || id.includes('shield') || id.includes('arrow')) {
        // POIs, transit stops, road shields and one-way arrows are noise next to the trains.
        layer.layout = { ...(layer.layout as Json), visibility: 'none' };
      } else if (id === 'highway-name-minor') {
        layer.minzoom = Math.max(15, Number(layer.minzoom ?? 0));
      } else if (id === 'highway-name-path') {
        layer.minzoom = 16;
      }
      const paint = (layer.paint as Json | undefined) ?? {};
      if ('text-color' in paint) setPaint(layer, 'text-color', palette.text);
      if ('text-halo-color' in paint) setPaint(layer, 'text-halo-color', palette.textHalo);
    }
  }

  // Custom layers appended at the end; the app owns them at runtime.
  style.metadata = {
    ...(style.metadata as Json),
    'belgiantrain:palette': palette.name,
    'belgiantrain:outsideFade': palette.outsideFade,
  };
  return style;
}
