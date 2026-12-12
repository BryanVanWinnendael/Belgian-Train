import type {
  GeoJSONSource,
  Map as MapLibreMap,
  MapMouseEvent,
  MapTouchEvent,
  SymbolLayerSpecification,
} from 'maplibre-gl';
import type { Station, StationDeparture } from '@belgiantrain/shared';
import { api } from './api.js';
import { lineHex } from './colors.js';

export interface StationLayerOptions {
  bounds: [number, number, number, number];
  /** Panel (same place as the train detail) that shows the departure board. */
  panel: HTMLElement;
  /** True when the train is on the map, so its detail can open. */
  isLive: (tripId: string) => boolean;
  onSelect: (tripId: string) => void;
  /** Called when a board opens, so the train detail can close. */
  onOpen: (stationId: string) => void;
  onClose: () => void;
}

const BOARD_REFRESH_MS = 30_000;

const SOURCE = 'stations';
const LAYER_IDS = ['stations-halo', 'stations-dot', 'stations-label-major', 'stations-label-all'];

function formatTime(epochMs: number): string {
  return new Date(epochMs).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

/**
 * Station dots and labels from the iRail station list. Clicking one opens its departure board
 * (GET /api/stations/{id}/departures) in the detail panel's place, refreshed while open.
 */
export class StationLayer {
  private data: Station[] = [];
  private visible = true;
  private pressed: { id: string; name: string; x: number; y: number } | null = null;
  private listening = false;
  private boardTimer = 0;
  private boardToken = 0;

  constructor(
    private readonly map: MapLibreMap,
    private readonly options: StationLayerOptions,
  ) {}

  attach(stations: Station[]): void {
    this.data = stations;
    const geojson = {
      type: 'FeatureCollection' as const,
      features: stations.map((station) => ({
        type: 'Feature' as const,
        properties: { id: station.id, name: station.name, importance: station.importance ?? 0 },
        geometry: { type: 'Point' as const, coordinates: [station.lon, station.lat] },
      })),
    };
    // isStyleLoaded() stays false while tiles stream, and 'idle' never came with 3D buildings and
    // animated trains on desktop, so the layer was never added. addSource only needs the style
    // JSON and throws until it is parsed; style.load has not fired yet then, and this listener
    // runs after main.ts adds the rail layers, so stations stay on top.
    const existing = this.map.getSource(SOURCE) as GeoJSONSource | undefined;
    try {
      if (existing) existing.setData(geojson);
      else this.map.addSource(SOURCE, { type: 'geojson', data: geojson });
    } catch {
      this.map.once('style.load', () => this.attach(stations));
      return;
    }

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

    // Map listeners survive style reloads (dark mode), which re-run attach(); add them once.
    if (this.listening) return;
    this.listening = true;
    // The station is taken at pointer down: with a train selected, deck reads the tap as a miss
    // and deselects it, which drops the map padding and shifts the map before 'click' fires,
    // so a layer click handler would hit-test the wrong spot.
    const press = (event: MapMouseEvent | MapTouchEvent) => {
      const layers = LAYER_IDS.filter((id) => this.map.getLayer(id));
      const feature = layers.length ? this.map.queryRenderedFeatures(event.point, { layers })[0] : undefined;
      this.pressed = feature ? { id: String(feature.properties?.id ?? ''), name: String(feature.properties?.name ?? ''), x: event.point.x, y: event.point.y } : null;
    };
    this.map.on('mousedown', press);
    this.map.on('touchstart', press);
    this.map.on('click', (event) => {
      const hit = this.pressed;
      this.pressed = null;
      if (!hit || Math.hypot(event.point.x - hit.x, event.point.y - hit.y) > 6) return;
      // Stop the map's empty-click handler from closing the board again.
      event.preventDefault();
      this.openBoard(hit.id, hit.name || hit.id);
    });
    for (const id of LAYER_IDS) {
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

  /** Hide the departure board (train selected, close button, empty-map click). */
  close(): void {
    window.clearInterval(this.boardTimer);
    this.boardToken++;
    this.options.panel.hidden = true;
    this.options.onClose();
  }

  /** Open a station's departure board (map click, search result, stop in the train detail). */
  openBoard(stationId: string, name: string): void {
    this.close();
    this.options.onOpen(stationId);
    const panel = this.options.panel;
    const closeButton = document.createElement('button');
    closeButton.type = 'button';
    closeButton.className = 'button icon';
    closeButton.setAttribute('aria-label', 'Close departures');
    closeButton.textContent = '×';
    closeButton.addEventListener('click', () => this.close());
    const actions = el('div', 'detail-actions');
    actions.append(closeButton);
    const head = el('div', 'detail-head');
    head.append(span('detail-number board-title', name), actions);
    const meta = el('div', 'detail-meta');
    meta.append(span('board-kind', 'Departures'));
    const columns = el('div', 'board-row board-columns');
    columns.append(span('', 'Time'), span('', 'Destination'), span('board-platform-head', 'Platform'));
    const list = el('ol', 'board');
    list.append(note('Loading departures…'));
    panel.replaceChildren(head, meta, columns, list);
    panel.hidden = false;
    list.scrollTop = 0;

    const token = this.boardToken;
    const load = (): void => {
      api
        .stationDepartures(stationId)
        .then((rows) => {
          if (token !== this.boardToken) return;
          const live = rows.filter((row) => this.options.isLive(row.tripId)).length;
          meta.replaceChildren(span('board-kind', 'Departures'), span('', ` · ${rows.length} trains · ${live} on the map · ${formatTime(Date.now())}`));
          list.replaceChildren(...(rows.length ? rows.map((row) => this.row(row)) : [note('No departures known yet.')]));
        })
        .catch((error: unknown) => {
          if (token !== this.boardToken) return;
          list.replaceChildren(note(`Could not load the departures (${error instanceof Error ? error.message : 'network error'}).`));
        });
    };
    load();
    this.boardTimer = window.setInterval(load, BOARD_REFRESH_MS);
  }

  /** One board line. Trains already on the map open their detail; later ones are not clickable yet. */
  private row(departure: StationDeparture): HTMLLIElement {
    const li = document.createElement('li');
    const live = this.options.isLive(departure.tripId);
    const item = document.createElement(live ? 'button' : 'div');
    item.className = `board-row board-train${departure.cancelled ? ' cancelled' : ''}`;

    const time = el('span', 'board-time');
    time.append(span('board-sched', formatTime(departure.timeMs)));
    const delayMin = Math.round(departure.delaySec / 60);
    if (!departure.cancelled && delayMin > 0) time.append(span(`board-delay ${delayMin >= 5 ? 'bad' : 'warn'}`, `+${delayMin}'`));

    const dest = el('span', 'board-dest');
    const badge = span('line-badge board-badge', departure.label.split(/\s+/)[0] || departure.category);
    badge.style.background = lineHex(departure.category, departure.label);
    const sub = el('span', 'board-sub');
    sub.append(badge, span('', departure.label));
    if (departure.cancelled) sub.append(span('board-cancelled', 'Cancelled'));
    else if (!live) sub.append(span('board-later', 'not on the map yet'));
    dest.append(span('board-headsign', departure.headsign), sub);

    const platform = span(`board-platform${departure.platformChanged ? ' changed' : ''}`, departure.platform || '–');
    if (departure.platformChanged) platform.title = 'Platform changed';

    item.append(time, dest, platform);
    if (live) {
      (item as HTMLButtonElement).type = 'button';
      item.addEventListener('click', () => this.options.onSelect(departure.tripId));
    }
    li.append(item);
    return li;
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  return element;
}

function span(className: string, text: string): HTMLSpanElement {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function note(text: string): HTMLLIElement {
  const li = document.createElement('li');
  li.className = 'pop-empty';
  li.textContent = text;
  return li;
}
