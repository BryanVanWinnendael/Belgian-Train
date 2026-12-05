import type {
  GeoJSONSource,
  Map as MapLibreMap,
  MapGeoJSONFeature,
  MapMouseEvent,
  SymbolLayerSpecification,
} from 'maplibre-gl';
import type { Station, TrainView } from '@belgiantrain/shared';
import { stationPopup } from './map.js';

export interface StationLayerOptions {
  bounds: [number, number, number, number];
  getTrains: () => TrainView[];
  stationName: (id: string | null) => string;
}

const SOURCE = 'stations';
const LAYER_IDS = ['stations-halo', 'stations-dot', 'stations-label-major', 'stations-label-all'];

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/**
 * Station dots and labels from the iRail station list. Departures in the popup
 * come from the trains already in memory, so opening it never calls the server.
 */
export class StationLayer {
  private data: Station[] = [];
  private visible = true;

  constructor(
    private readonly map: MapLibreMap,
    private readonly options: StationLayerOptions,
  ) {}

  attach(stations: Station[]): void {
    this.data = stations;
    // isStyleLoaded() is also false while tiles stream in, after style.load has already
    // fired, so waiting for style.load could wait forever. idle always comes.
    if (!this.map.isStyleLoaded()) {
      this.map.once('idle', () => this.attach(stations));
      return;
    }
    const geojson = {
      type: 'FeatureCollection' as const,
      features: stations.map((station) => ({
        type: 'Feature' as const,
        properties: { id: station.id, name: station.name, importance: station.importance ?? 0 },
        geometry: { type: 'Point' as const, coordinates: [station.lon, station.lat] },
      })),
    };
    const existing = this.map.getSource(SOURCE) as GeoJSONSource | undefined;
    if (existing) existing.setData(geojson);
    else this.map.addSource(SOURCE, { type: 'geojson', data: geojson });

    if (this.map.getLayer('stations-dot')) return;
    this.map.addLayer({
      id: 'stations-halo',
      type: 'circle',
      source: SOURCE,
      minzoom: 8,
      paint: {
        'circle-color': '#ffffff',
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, ['case', ['>=', ['get', 'importance'], 40], 3, 1.5], 13, ['case', ['>=', ['get', 'importance'], 40], 6, 3], 17, ['case', ['>=', ['get', 'importance'], 40], 10, 6]],
        'circle-stroke-width': 1,
        'circle-stroke-color': '#5c5c5c',
        'circle-opacity': 0.98,
      },
    });
    this.map.addLayer({
      id: 'stations-dot',
      type: 'circle',
      source: SOURCE,
      minzoom: 8,
      paint: {
        'circle-color': '#ffffff',
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 8, ['case', ['>=', ['get', 'importance'], 40], 2, 0.8], 13, ['case', ['>=', ['get', 'importance'], 40], 4, 2], 17, ['case', ['>=', ['get', 'importance'], 40], 7, 4]],
        'circle-stroke-width': 1,
        'circle-stroke-color': '#6b6b6b',
      },
    });
    const labelLayout: SymbolLayerSpecification['layout'] = {
      'text-field': ['get', 'name'],
      'text-font': ['Noto Sans Regular'],
      'text-size': ['interpolate', ['linear'], ['zoom'], 9, 10, 14, 12, 17, 13],
      'text-offset': [0, -1.2],
      'text-anchor': 'bottom',
      'text-allow-overlap': false,
      'text-padding': 4,
    };
    this.map.addLayer({
      id: 'stations-label-major',
      type: 'symbol',
      source: SOURCE,
      minzoom: 9,
      filter: ['>=', ['get', 'importance'], 40],
      layout: labelLayout,
      paint: {
        'text-color': '#3b3b3b',
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.4,
      },
    });
    this.map.addLayer({
      id: 'stations-label-all',
      type: 'symbol',
      source: SOURCE,
      minzoom: 12,
      layout: labelLayout,
      paint: {
        'text-color': '#4a4a4a',
        'text-halo-color': '#ffffff',
        'text-halo-width': 1.2,
      },
    });

    const open = (event: MapMouseEvent & { features?: MapGeoJSONFeature[] }) => {
      const feature = event.features?.[0];
      if (!feature) return;
      const id = String(feature.properties?.id ?? '');
      const name = String(feature.properties?.name ?? id);
      const departures = this.departuresFor(id, name);
      stationPopup(name, departures)
        .setLngLat(event.lngLat)
        .addTo(this.map);
    };
    for (const id of ['stations-halo', 'stations-dot', 'stations-label-major', 'stations-label-all']) {
      this.map.on('click', id, open);
      this.map.on('mouseenter', id, () => (this.map.getCanvas().style.cursor = 'pointer'));
      this.map.on('mouseleave', id, () => (this.map.getCanvas().style.cursor = ''));
    }
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    for (const id of LAYER_IDS) {
      if (this.map.getLayer(id)) this.map.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
    }
  }

  get isVisible(): boolean {
    return this.visible;
  }

  private departuresFor(stationId: string, stationName: string): Array<{ label: string; time: string; delayed: boolean }> {
    const now = Date.now();
    const rows: Array<{ label: string; time: string; delayed: boolean; at: number }> = [];
    for (const train of this.options.getTrains()) {
      if (train.cancelled) continue;
      const atRoot = train.atStopId;
      const nextRoot = train.nextStopId;
      const atThis = atRoot === stationId || nextRoot === stationId;
      const named =
        (atRoot && this.options.stationName(atRoot) === stationName) ||
        (nextRoot && this.options.stationName(nextRoot) === stationName);
      if (!atThis && !named) continue;
      const at = atRoot === stationId ? now : train.arrMs;
      if (at < now - 60_000) continue;
      rows.push({ label: train.label, time: formatTime(at), delayed: train.delaySec >= 60, at });
    }
    return rows
      .sort((a, b) => a.at - b.at)
      .slice(0, 6)
      .map(({ label, time, delayed }) => ({ label, time, delayed }));
  }
}
