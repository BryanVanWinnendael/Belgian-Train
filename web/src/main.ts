import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import type { Map as MapLibreMap } from 'maplibre-gl';
import {
  TrainDecoder,
  epochToLocalTime,
  serviceSecondsToEpoch,
  type CompactServerMessage,
  type Health,
  type Station,
  type StopDetail,
  type TrainDetail,
  type TrainView,
} from '@belgiantrain/shared';
import { api, type AppConfig } from './api.js';
import {
  createMap,
  FLAT_PITCH,
  enforceMapView,
  updateMinZoom,
  TerrainElevation,
  addRailLayer,
  addBuildingLayer,
  addOpenRailwayMapOverlay,
  removeOpenRailwayMapOverlay,
  setBasemapLabels,
  setDarkMode,
  setRailVisibility,
  hideLibertyRails,
  type MapOptions,
} from './map.js';
import { lineHex, lineRgb, readableText } from './colors.js';
import { renderDisturbances } from './disturbances.js';
import { carsSummary, renderCars } from './cars.js';
import { perf } from './perf.js';
import type { LiveTrains } from './trains.js';
import type { StationLayer } from './stations.js';
import type { CabInfo, CabView } from './cab.js';
import type { RideView } from './ride.js';
import { lightPalette } from './style/palette.light.js';
import { darkPalette } from './style/palette.dark.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <div id="map" class="map"></div>

  <div class="top-left">
  <div class="count-pill" id="count-pill">
    <span class="count-icon" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="18" height="18"><path fill="currentColor" d="M6 3h12a2 2 0 0 1 2 2v11a3 3 0 0 1-2 2.8V20a1 1 0 0 1-1 1h-1a1 1 0 0 1-1-1v-1H9v1a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-1.2A3 3 0 0 1 4 16V5a2 2 0 0 1 2-2Zm1 3v5h10V6H7Zm1.5 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7 0a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/></svg>
    </span>
    <button id="count-toggle" class="count-toggle" type="button" aria-expanded="false" aria-controls="filter-panel">
      <span id="count">connecting…</span>
      <svg class="chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path fill="currentColor" d="m4 6 4 4 4-4"/></svg>
    </button>
  </div>
  <button id="disturbances" class="control pill-control" type="button" aria-label="Disturbances and works" aria-expanded="false" aria-controls="disturbance-panel">
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 2.5 1.5 21h21L12 2.5Zm-1 7h2v6h-2v-6Zm0 8h2v2h-2v-2Z"/></svg>
    <span id="disturbance-count" class="control-badge" hidden></span>
  </button>
  </div>

  <div id="disturbance-panel" class="disturbance-panel" hidden>
    <h2 class="disturbance-heading">Disturbances &amp; works</h2>
    <div id="disturbance-list" class="disturbance-list"><p class="disturbance-meta">Loading…</p></div>
    <p class="disturbance-meta">Source: SNCB/NMBS via iRail. Refreshed every 5 minutes.</p>
  </div>

  <div id="filter-panel" class="filter-panel" hidden>
    <div class="search">
      <label class="sr-only" for="search">Search trains or stations</label>
      <input id="search" type="text" placeholder="Station or train number" autocomplete="off" spellcheck="false"
        role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="search-suggestions" />
      <button id="search-clear" class="search-clear" type="button" aria-label="Clear search" hidden>×</button>
      <ul id="search-suggestions" class="search-suggestions" role="listbox" aria-label="Stations" hidden></ul>
    </div>
    <div id="category-filters" class="filter-chips" role="group" aria-label="Filter by train type"></div>
    <div id="line-filters" class="filter-chips line-chips" role="group" aria-label="Filter by line" hidden></div>
  </div>

  <div id="control-stack" class="control-stack" role="toolbar" aria-label="Map controls">
    <button id="tools-toggle" class="control" type="button" aria-label="Hide map tools" aria-expanded="true">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M7.4 15.4 12 10.8l4.6 4.6L18 14l-6-6-6 6 1.4 1.4Z"/></svg>
    </button>
    <button id="compass" class="control" type="button" aria-label="Reset bearing and pitch">
      <span id="compass-needle" class="compass-needle" aria-hidden="true">▲</span>
    </button>
    <button id="dimension" class="control text-control" type="button" aria-label="Toggle 2D or 3D">3D</button>
    <button id="dark-mode" class="control" type="button" aria-label="Toggle dark mode" aria-pressed="false">
      <svg class="icon-moon" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/><path fill="currentColor" d="M17 3.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6.6-1.4Z"/></svg>
      <svg class="icon-sun" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><circle cx="12" cy="12" r="4.5" fill="currentColor"/><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/></svg>
    </button>
    <div class="control-wrap">
      <button id="layers" class="control" type="button" aria-label="Map layers" aria-expanded="false">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="m12 3 9 5-9 5-9-5 9-5Zm-7.6 8.2L12 15l7.6-3.8L21 12l-9 5-9-5 1.4-.8Zm0 4L12 19l7.6-3.8L21 16l-9 5-9-5 1.4-.8Z"/></svg>
      </button>
      <div id="layers-menu" class="layers-menu" hidden>
        <label><input type="checkbox" data-layer="stations" checked /> Stations</label>
        <label><input type="checkbox" data-layer="rails" checked /> Rail lines</label>
        <label><input type="checkbox" data-layer="labels" checked /> Train labels</label>
        <label><input type="checkbox" data-layer="buildings" checked /> 3D buildings</label>
        <label><input type="checkbox" data-layer="trails" /> Highlight route</label>
        <label><input type="checkbox" data-layer="orm" /> OpenRailwayMap</label>
        <label><input type="checkbox" data-layer="basemap-labels" /> Street &amp; place names</label>
      </div>
    </div>
    <button id="locate" class="control" type="button" aria-label="Locate me">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm8.9 3h-1.9a7 7 0 0 0-6-6V3a1 1 0 1 0-2 0v2a7 7 0 0 0-6 6H3a1 1 0 1 0 0 2h2a7 7 0 0 0 6 6v2a1 1 0 1 0 2 0v-2a7 7 0 0 0 6-6h1.9a1 1 0 1 0 0-2Zm-8.9 6a5 5 0 1 1 0-10 5 5 0 0 1 0 10Z"/></svg>
    </button>
    <button id="fullscreen" class="control" type="button" aria-label="Toggle fullscreen">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M4 4h6v2H6v4H4V4Zm10 0h6v6h-2V6h-4V4ZM4 14h2v4h4v2H4v-6Zm14 0h2v6h-6v-2h4v-4Z"/></svg>
    </button>
    <button id="zoom-in" class="control" type="button" aria-label="Zoom in">+</button>
    <button id="zoom-out" class="control" type="button" aria-label="Zoom out">−</button>
  </div>

  <aside id="detail" class="detail" hidden aria-live="polite">
    <div class="detail-head">
      <span id="detail-badge" class="line-badge"></span>
      <span id="detail-number" class="detail-number"></span>
      <span class="live-dot" aria-hidden="true"></span>
      <span id="detail-occupancy" class="occ-badge" hidden></span>
      <button id="close-detail" class="button icon" type="button" aria-label="Close detail">×</button>
      <div class="detail-actions">
        <button id="cab-button" class="button" type="button" title="Sit in the driver's cab"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M5 20 3.5 8.5Q3.3 5 7 4.5h10q3.7.5 3.5 4L19 20Z"/><path fill="currentColor" d="M6.2 7.5h11.6l-.5 5H6.7Z"/><circle cx="8" cy="16.5" r="1.2" fill="currentColor"/><circle cx="16" cy="16.5" r="1.2" fill="currentColor"/></svg>Cab view</button>
        <button id="ride-button" class="button" type="button" title="Follow the train from outside, with ride progress and height"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="6.5" width="13" height="11" rx="2.5" fill="currentColor"/><path fill="currentColor" d="m17 10.5 4.5-3v9l-4.5-3Z"/></svg>Ride along</button>
        <button id="follow" class="button" type="button"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2.5 19.5 21 12 16.8 4.5 21Z"/></svg><span>Follow</span></button>
      </div>
    </div>
    <div id="detail-dest" class="detail-dest">
      <svg class="detail-arrow" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M13 5.5l6.5 6.5-6.5 6.5"/></svg>
      <span id="detail-headsign" class="detail-headsign"></span>
    </div>
    <div id="detail-meta" class="detail-meta"></div>
    <div id="detail-cars-row" class="detail-cars-row" hidden>
      <button id="detail-cars" class="detail-cars" type="button" aria-haspopup="dialog">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="7" width="20" height="9" rx="2.5"/><path d="M5 10h3M10.5 10h3M16 10h3M6 19.5h12"/></svg>
        <span class="detail-cars-text"><strong>Train details</strong><span id="detail-cars-summary"></span></span>
        <span class="detail-cars-chevron" aria-hidden="true">›</span>
      </button>
    </div>
    <ol id="detail-stops" class="stops"></ol>
    <button id="detail-more" class="detail-more" type="button" hidden></button>
    <details id="detail-disturbances-wrap" class="detail-disturbances" hidden>
      <summary class="detail-disturbances-summary">⚠ May affect this train <span id="detail-disturbance-count"></span></summary>
      <div id="detail-disturbances" class="disturbance-list"></div>
      <p class="disturbance-meta">Matched by station names on the route; iRail does not link disturbances to trains.</p>
    </details>
    <p id="detail-note" class="detail-note"></p>
    <p id="detail-source" class="detail-source"></p>
  </aside>
  <aside id="station-board" class="detail station-board" hidden aria-live="polite"></aside>
  <dialog id="cars-dialog" class="cars-dialog" aria-labelledby="cars-title">
    <div class="cars-head">
      <span id="cars-badge" class="line-badge"></span>
      <h2 id="cars-title" class="cars-title"></h2>
      <button id="cars-close" class="button icon" type="button" aria-label="Close train details">×</button>
    </div>
    <div id="cars-body"></div>
  </dialog>

  <footer class="footer">
    <span class="footer-status"><span id="mode">connecting…</span> · <span id="freshness">…</span></span>
  </footer>
  <div id="loading" class="loading">Loading map…</div>
  <div id="debug" class="debug" hidden></div>`;

const loading = document.querySelector<HTMLDivElement>('#loading')!;
const modePill = document.querySelector<HTMLSpanElement>('#mode')!;
const freshnessPill = document.querySelector<HTMLSpanElement>('#freshness')!;
const countText = document.querySelector<HTMLSpanElement>('#count')!;
const countToggle = document.querySelector<HTMLButtonElement>('#count-toggle')!;
const filterPanel = document.querySelector<HTMLDivElement>('#filter-panel')!;
const searchInput = document.querySelector<HTMLInputElement>('#search')!;
const searchClear = document.querySelector<HTMLButtonElement>('#search-clear')!;
const searchSuggestions = document.querySelector<HTMLUListElement>('#search-suggestions')!;
const categoryFilters = document.querySelector<HTMLDivElement>('#category-filters')!;
const lineFilters = document.querySelector<HTMLDivElement>('#line-filters')!;
const detail = document.querySelector<HTMLElement>('#detail')!;
const detailBadge = document.querySelector<HTMLSpanElement>('#detail-badge')!;
const detailNumber = document.querySelector<HTMLSpanElement>('#detail-number')!;
const detailHeadsign = document.querySelector<HTMLSpanElement>('#detail-headsign')!;
const detailMeta = document.querySelector<HTMLDivElement>('#detail-meta')!;
const detailStops = document.querySelector<HTMLOListElement>('#detail-stops')!;
const detailOccupancy = document.querySelector<HTMLSpanElement>('#detail-occupancy')!;
const detailMore = document.querySelector<HTMLButtonElement>('#detail-more')!;
const detailNote = document.querySelector<HTMLParagraphElement>('#detail-note')!;
const detailSource = document.querySelector<HTMLParagraphElement>('#detail-source')!;
const detailCarsRow = document.querySelector<HTMLDivElement>('#detail-cars-row')!;
const detailCarsSummary = document.querySelector<HTMLSpanElement>('#detail-cars-summary')!;
const carsDialog = document.querySelector<HTMLDialogElement>('#cars-dialog')!;
const followButton = document.querySelector<HTMLButtonElement>('#follow')!;
const cabButton = document.querySelector<HTMLButtonElement>('#cab-button')!;
const rideButton = document.querySelector<HTMLButtonElement>('#ride-button')!;
const closeDetailButton = document.querySelector<HTMLButtonElement>('#close-detail')!;
const compass = document.querySelector<HTMLButtonElement>('#compass')!;
const compassNeedle = document.querySelector<HTMLSpanElement>('#compass-needle')!;
const dimensionButton = document.querySelector<HTMLButtonElement>('#dimension')!;
const darkButton = document.querySelector<HTMLButtonElement>('#dark-mode')!;
const toolsToggle = document.querySelector<HTMLButtonElement>('#tools-toggle')!;

function setToolsCollapsed(collapsed: boolean): void {
  document.querySelector('#control-stack')!.classList.toggle('collapsed', collapsed);
  toolsToggle.setAttribute('aria-expanded', String(!collapsed));
  toolsToggle.setAttribute('aria-label', collapsed ? 'Show map tools' : 'Hide map tools');
  localStorage.setItem('belgiantrain.toolsCollapsed', String(collapsed));
}
setToolsCollapsed(localStorage.getItem('belgiantrain.toolsCollapsed') === 'true');
toolsToggle.addEventListener('click', () => setToolsCollapsed(toolsToggle.getAttribute('aria-expanded') === 'true'));
const layersButton = document.querySelector<HTMLButtonElement>('#layers')!;
const layersMenu = document.querySelector<HTMLDivElement>('#layers-menu')!;
const locateButton = document.querySelector<HTMLButtonElement>('#locate')!;
const fullscreenButton = document.querySelector<HTMLButtonElement>('#fullscreen')!;
const zoomInButton = document.querySelector<HTMLButtonElement>('#zoom-in')!;
const zoomOutButton = document.querySelector<HTMLButtonElement>('#zoom-out')!;
const debugOverlay = document.querySelector<HTMLDivElement>('#debug')!;
const disturbanceButton = document.querySelector<HTMLButtonElement>('#disturbances')!;
const disturbanceCount = document.querySelector<HTMLSpanElement>('#disturbance-count')!;
const disturbancePanel = document.querySelector<HTMLDivElement>('#disturbance-panel')!;
const disturbanceList = document.querySelector<HTMLDivElement>('#disturbance-list')!;
const detailDisturbancesWrap = document.querySelector<HTMLDetailsElement>('#detail-disturbances-wrap')!;
const detailDisturbanceCount = document.querySelector<HTMLSpanElement>('#detail-disturbance-count')!;
const detailDisturbances = document.querySelector<HTMLDivElement>('#detail-disturbances')!;

function loadDisturbances(): void {
  api
    .disturbances()
    .then((list) => {
      const unplanned = list.filter((d) => d.type !== 'planned').length;
      disturbanceCount.hidden = unplanned === 0;
      disturbanceCount.textContent = String(unplanned);
      disturbanceButton.setAttribute(
        'aria-label',
        `Disturbances and works (${unplanned} disruptions, ${list.length - unplanned} works)`,
      );
      if (list.length > 0) renderDisturbances(disturbanceList, list);
      else {
        delete disturbanceList.dataset.key;
        disturbanceList.replaceChildren('No disturbances or works reported.');
      }
    })
    .catch(() => {
      if (!disturbanceList.dataset.key) disturbanceList.replaceChildren('Disturbances are not available right now.');
    });
}
loadDisturbances();
setInterval(loadDisturbances, 5 * 60_000);
disturbanceButton.addEventListener('click', () => {
  const open = disturbancePanel.hidden;
  disturbancePanel.hidden = !open;
  disturbanceButton.setAttribute('aria-expanded', String(open));
  if (open) {
    filterPanel.hidden = true; // both drop down from the top left
    countToggle.setAttribute('aria-expanded', 'false');
    loadDisturbances();
  }
});

let config: AppConfig | null = null;
let mapOptions: MapOptions | null = null;
let live: LiveTrains | null = null;
let stationLayer: StationLayer | null = null;
let mapInstance: MapLibreMap | null = null;
let socket: WebSocket | null = null;
let stations: Station[] = [];
let searchText = '';
/** Picked train-type chips; empty means "All". */
const groupFilter = new Set<string>();
/** Picked lines (S1, S32…); a type with none picked shows all its lines. */
const lineFilter = new Set<string>();
let suggestionIndex = 0;
let delayedFilter = false;
let detailId: string | null = null;
let detailRequest = 0;
let lastDetail: TrainDetail | null = null;
let stopsExpanded = false;
let followId: string | null = null;
let cab: CabView | null = null;
let ride: RideView | null = null;
let knownCategories = '';
let buildingsEnabled = true;
let ormEnabled = false;
let basemapLabels = false;
let viewportTimer: number | null = null;
let decoder = new TrainDecoder();
const detailCache = new Map<string, TrainDetail>();
let detailAbort: AbortController | null = null;
let hoverTimer: number | null = null;
let centreTimer: number | null = null;
let serverReady = true;

function detailKey(id: string, serviceDate: string | undefined): string {
  return `${id}|${serviceDate ?? ''}`;
}

/** Prefetched or previously opened detail, so a second click is instant. */
function cachedDetail(id: string, serviceDate: string | undefined): TrainDetail | undefined {
  return detailCache.get(detailKey(id, serviceDate));
}

function prefetchDetail(id: string | null): void {
  if (!id || id === detailId) return;
  const train = live?.get(id);
  if (!train) return;
  const key = detailKey(id, train.serviceDate);
  if (detailCache.has(key)) return;
  void api
    .train(id, { window: true })
    .then((detail) => {
      if (!detailCache.has(key)) detailCache.set(key, detail);
    })
    .catch(() => undefined);
}

/** Hover only warms the detail cache once the map is close enough that trains are distinct. */
function scheduleHoverPrefetch(id: string | null): void {
  if (hoverTimer !== null) window.clearTimeout(hoverTimer);
  if (!id) return;
  hoverTimer = window.setTimeout(() => {
    hoverTimer = null;
    if (!mapInstance || mapInstance.getZoom() < 12) return;
    prefetchDetail(id);
  }, 120);
}

/**
 * At street zoom the next click is most likely the train under the crosshair, so keep that
 * detail warm. Every candidate is checked against the cache, so this sends at most one request
 * per train and never touches the iRail rate limit (detail is served from the local schedule).
 */
function prefetchNearestToCentre(): void {
  if (centreTimer !== null) window.clearTimeout(centreTimer);
  centreTimer = window.setTimeout(() => {
    centreTimer = null;
    if (!mapInstance || !live || mapInstance.getZoom() < 12) return;
    const centre = mapInstance.getCenter();
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const [id, position] of live.latest) {
      const dx = position.lon - centre.lng;
      const dy = position.lat - centre.lat;
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = id;
      }
    }
    prefetchDetail(best);
  }, 400);
}

const reducedMotion = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const animationDuration = (): number => (reducedMotion() ? 0 : 600);

function stationName(id: string | null): string {
  return (id && live?.stations.get(id)?.name) || id || '';
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Open a station's departure board and fly the map to it. */
function goToStation(id: string, minZoom = 14): void {
  const station = live?.stations.get(id);
  if (!station || !stationLayer) return;
  stationLayer.openBoard(id, station.name); // also closes the train detail
  mapInstance?.flyTo({
    center: [station.lon, station.lat],
    zoom: Math.max(mapInstance.getZoom(), minZoom),
    padding: mapPadding(true), // keep the station clear of the board
    duration: animationDuration(),
  });
}

const MAX_RESULTS = 6; // per kind, so the dropdown shows both stations and trains

function stationMatches(): Station[] {
  const query = searchText.trim().toLowerCase();
  if (!query) return [];
  return stations
    .filter((station) => station.name.toLowerCase().includes(query))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)) || a.name.localeCompare(b.name))
    .slice(0, MAX_RESULTS);
}

/** Trains by number, spaces ignored: "2412", "ic2412" and "IC 2412" all find IC 2412. */
function trainMatches(): TrainView[] {
  const query = searchText.replace(/\s+/g, '').toLowerCase();
  if (!query || !live) return [];
  const key = (train: TrainView): string => train.label.replace(/\s+/g, '').toLowerCase();
  const number = (train: TrainView): string => train.label.split(/\s+/).pop()!.toLowerCase();
  return live
    .list()
    .filter((train) => key(train).includes(query))
    .sort((a, b) => Number(!number(a).startsWith(query) && !key(a).startsWith(query)) - Number(!number(b).startsWith(query) && !key(b).startsWith(query)) ||
      a.label.localeCompare(b.label, undefined, { numeric: true }))
    .slice(0, MAX_RESULTS);
}

function delayText(seconds: number): string {
  if (seconds < 60) return 'on time';
  return `+${Math.round(seconds / 60)} min`;
}

function delayClass(seconds: number): string {
  if (seconds >= 300) return 'bad';
  if (seconds >= 60) return 'warn';
  return 'ok';
}

function matches(train: TrainView): boolean {
  const group = trainGroup(train.category);
  if (groupFilter.size > 0 && !groupFilter.has(group)) return false;
  // Picked lines only narrow their own type: S1 + IC still shows every IC train.
  if (!lineFilter.has(train.category)) {
    for (const line of lineFilter) if (trainGroup(line) === group) return false;
  }
  return !delayedFilter || train.delaySec >= 60;
}

function applyFilter(): void {
  if (!live) return;
  live.filter = matches;
  live.redraw();
}

/** Filter chips in display order, with the outline colour; iRail's ~40 categories fold into these. */
const TRAIN_GROUPS: Array<[group: string, color: string]> = [
  ['IC', lineHex('IC', 'IC')],
  ['L', lineHex('L', 'L')],
  ['P', lineHex('P', 'P')],
  ['S', lineHex('S1', 'S1')],
  ['International', '#c0392b'],
  ['Other', '#8a9099'],
];
const INTERNATIONAL = new Set(['EC', 'ICE', 'EUR', 'EST', 'TGV', 'THA', 'IZY', 'NJ', 'EN', 'ECD']);

function trainGroup(category: string): string {
  if (category === 'IC' || category === 'L' || category === 'P') return category;
  if (/^S\d*$/.test(category)) return 'S';
  return INTERNATIONAL.has(category) ? 'International' : 'Other';
}

const DELAYED = 'Delayed';

const chip = (attr: string, value: string, label: string, color: string, pressed: boolean): string =>
  `<button class="chip" type="button" ${attr}="${value}" aria-pressed="${pressed}" style="--chip:${color}">${label}</button>`;

/**
 * "All", a chip per group that has trains right now, and "Delayed". Delayed combines with the
 * types (delayed IC trains); "All" clears everything. A picked type with several lines (S1, S2…)
 * gets a second row to narrow it to some of them.
 */
function renderCategoryFilters(categories: Set<string>): void {
  const groups = new Set([...categories].map(trainGroup));
  categoryFilters.innerHTML =
    chip('data-group', '', 'All', 'var(--text)', groupFilter.size === 0 && !delayedFilter) +
    TRAIN_GROUPS.filter(([group]) => groups.has(group))
      .map(([group, color]) => chip('data-group', group, group, color, groupFilter.has(group)))
      .join('') +
    chip('data-group', DELAYED, DELAYED, 'var(--warn)', delayedFilter);

  const sorted = [...categories].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  lineFilters.innerHTML = TRAIN_GROUPS.filter(([group]) => groupFilter.has(group))
    .map(([group]) => {
      const lines = sorted.filter((category) => trainGroup(category) === group);
      if (lines.length < 2) return '';
      const none = !lines.some((line) => lineFilter.has(line));
      return (
        chip('data-all-lines', group, `All ${group}`, 'var(--text)', none) +
        lines
          .map((line) => {
            const dark = readableText(lineRgb({ category: line, label: line }))[0] < 128;
            return chip('data-line', line, line, lineHex(line, line), lineFilter.has(line)).replace(
              'style="',
              `style="--chip-text:${dark ? '#181818' : '#fff'};`,
            );
          })
          .join('')
      );
    })
    .join('');
  lineFilters.hidden = !lineFilters.innerHTML;
}

const liveCategories = (): Set<string> => new Set((live?.list() ?? []).map((train) => train.category));

function renderSuggestions(): void {
  const focused = document.activeElement === searchInput;
  const stationHits = (focused ? stationMatches() : []).map(
    (station) => `data-station="${escapeHtml(station.id)}">
      <span class="station-result-icon" aria-hidden="true"></span>${escapeHtml(station.name)}`,
  );
  const trainHits = (focused ? trainMatches() : []).map(
    (train) => `data-train="${escapeHtml(train.id)}">
      <span class="suggestion-badge" style="background:${lineHex(train.category, train.label)}">${escapeHtml(train.label)}</span>
      <span class="suggestion-head">${train.cancelled ? '<b>Cancelled</b> · ' : ''}${escapeHtml(train.headsign || stationName(train.nextStopId))}</span>
      ${train.cancelled ? '' : `<span class="delay ${delayClass(train.delaySec)}">${delayText(train.delaySec)}</span>`}`,
  );
  // A number is most likely a train; anything else a station.
  const hits = /\d/.test(searchText) ? [...trainHits, ...stationHits] : [...stationHits, ...trainHits];
  suggestionIndex = Math.min(suggestionIndex, Math.max(hits.length - 1, 0));
  searchSuggestions.innerHTML = hits
    .map((hit, i) => `<li id="suggestion-${i}" role="option" aria-selected="${i === suggestionIndex}" ${hit}</li>`)
    .join('');
  searchSuggestions.hidden = hits.length === 0;
  searchInput.setAttribute('aria-expanded', String(hits.length > 0));
  if (hits.length) searchInput.setAttribute('aria-activedescendant', `suggestion-${suggestionIndex}`);
  else searchInput.removeAttribute('aria-activedescendant');
}

function pickSuggestion(option: HTMLElement): void {
  searchInput.value = '';
  searchText = '';
  searchClear.hidden = true;
  renderSuggestions();
  if (option.dataset.station) goToStation(option.dataset.station);
  else if (option.dataset.train) selectTrain(option.dataset.train);
  filterPanel.hidden = true;
  countToggle.setAttribute('aria-expanded', 'false');
}

/** Shared links: ?train=<trip id> or ?station=<station id> reopens what was selected. */
const sharedLink = new URLSearchParams(location.search);
let pendingTrain = sharedLink.get('train');
let pendingStation = sharedLink.get('station');
const SHARED_LINK_ZOOM = 15; // close enough to see the cars or the station's tracks
let resolveMapReady: () => void = () => {};
/** Camera moves before the map's first load get lost, so shared links wait for it. */
const mapReady = new Promise<void>((resolve) => (resolveMapReady = resolve));

/** The tab title from index.html; an open train is put in front of it. */
const SITE_TITLE = document.title;

function setShareParam(key: 'train' | 'station', id: string | null): void {
  const url = new URL(location.href);
  if (id) {
    url.searchParams.delete(key === 'train' ? 'station' : 'train');
    url.searchParams.set(key, id);
  } else {
    url.searchParams.delete(key);
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
}

function selectTrain(id: string | null, fly = true): void {
  setShareParam('train', id);
  detailId = id;
  if (live) live.selectedId = id;
  document.body.classList.toggle('detail-open', id !== null);
  updateMapPadding();
  if (carsDialog.open && lastDetail?.id !== id) carsDialog.close();
  if (!id) {
    document.title = SITE_TITLE;
    cab?.exit();
    ride?.exit();
    detail.hidden = true;
    lastDetail = null;
    stopsExpanded = false;
    setFollowing(null);
    return;
  }
  stationLayer?.close(); // the detail takes the departure board's place
  perf.clickStart();
  const train = live?.get(id);
  document.title = train ? `Train ${train.label} · ${SITE_TITLE}` : SITE_TITLE;
  if (!train) {
    detail.hidden = true;
    return;
  }
  detail.hidden = false;
  if (lastDetail?.id !== id) {
    lastDetail = null;
    stopsExpanded = false;
    detailNote.textContent = '';
    detailOccupancy.hidden = true;
    detailDisturbancesWrap.hidden = true;
    // Collapsed by default so the stop times stay in view.
    detailDisturbancesWrap.open = false;
    detailSource.textContent = '';
    detailCarsRow.hidden = true;
    detailStops.innerHTML = '<li class="stop-loading">Loading stop times…</li>';
    detailMore.hidden = true;
  }
  // Fill the card from the in-memory train immediately; the stop list follows.
  renderDetailBase(train);
  perf.clickStep('detail-core', 'click-core');
  const cached = cachedDetail(id, train.serviceDate);
  if (cached) {
    lastDetail = cached;
    renderDetailBase(cached);
    renderStops(cached);
    renderDetailFooter(cached);
    perf.clickStep('detail-stops', 'click-stops');
  }
  void loadDetail(id, false);
  void live?.selectedTrip(id).then((trip) => {
    if (!trip || detailId !== id) return;
    perf.clickStep('trip-geometry', 'click-geometry');
  });
  if (fly) live?.flyTo(id);
}

/** Map padding that keeps the focus clear of the side card (desktop) or bottom sheet (phones). */
function mapPadding(panelOpen: boolean): { bottom: number; right: number } {
  const mobile = window.matchMedia('(max-width: 760px)').matches;
  return {
    bottom: mobile ? Math.round(window.innerHeight * (panelOpen ? 0.58 : 0)) + 40 : 0,
    right: !mobile && panelOpen ? 392 : 0,
  };
}

function updateMapPadding(): void {
  // The cab and ride cameras set their own padding; the side card is hidden then.
  if (cab?.trainId || ride?.trainId) return;
  mapInstance?.setPadding(mapPadding(detailId !== null));
}

async function loadDetail(id: string, quiet: boolean, all = false): Promise<void> {
  const request = ++detailRequest;
  detailAbort?.abort();
  const controller = new AbortController();
  detailAbort = controller;
  const train = live?.get(id);
  try {
    // Always refetch: selectTrain already painted the cached copy, and delays go stale.
    const detail = await api.train(id, { window: !all, signal: controller.signal });
    if (!all || !detailCache.has(detailKey(id, train?.serviceDate))) {
      detailCache.set(detailKey(id, train?.serviceDate), detail);
    }
    if (request !== detailRequest || detailId !== id) return;
    lastDetail = detail;
    renderDetailBase(detail);
    renderStops(detail);
    renderDetailFooter(detail);
    perf.clickStep('detail-stops', 'click-stops');
  } catch (error) {
    if (controller.signal.aborted || quiet) return;
    detailMeta.textContent = error instanceof Error ? error.message : String(error);
    detailStops.innerHTML = '<li class="stop-loading">Stop times are unavailable.</li>';
    detailMore.hidden = true;
  }
}

function lineParts(train: Pick<TrainView, 'category' | 'label'>): { badge: string; number: string } {
  const label = train.label.trim();
  const [first = label, ...rest] = label.split(/\s+/);
  const category = train.category.trim();
  const badge = category && first.toUpperCase() === category.toUpperCase() ? category : first;
  const number = rest.join(' ') || label.slice(category.length).trim() || label;
  return { badge, number };
}

/** Header and live status, available before the stop-times request resolves. */
function renderDetailBase(train: TrainView): void {
  const { badge, number } = lineParts(train);
  const destination =
    train.headsign ||
    (lastDetail?.id === train.id ? lastDetail.stops.at(-1)?.name : '') ||
    stationName(train.nextStopId) ||
    'Unknown destination';
  const state = train.cancelled || train.state === 'CANCELLED' ? 'cancelled' : train.state === 'AT_STATION' ? 'at station' : 'moving';

  detailBadge.textContent = badge;
  detailBadge.style.background = lineHex(train.category, train.label);
  detailStops.style.setProperty('--train', lineHex(train.category, train.label));
  detailNumber.textContent = number;
  detailHeadsign.textContent = destination;
  detail.classList.toggle('is-delayed', train.delaySec >= 60);
  detail.classList.toggle('is-cancelled', train.cancelled);

  const parts = [
    `<span class="delay ${train.cancelled ? 'muted' : delayClass(train.delaySec)}">${delayText(train.delaySec)}</span>`,
    `<span class="detail-state">${state}</span>`,
  ];
  if (!train.cancelled && train.speedKmh > 0) parts.push(`<span>~${Math.round(train.speedKmh)} km/h</span>`);
  if (train.nextStopId) parts.push(`<span>next: <strong>${stationName(train.nextStopId)}</strong></span>`);
  const composition = train.composition;
  if (composition) {
    const source = composition.source === 'estimated' ? 'estimated length' : composition.source;
    const materials = composition.materials?.length ? ` · ${composition.materials.join(', ')}` : '';
    parts.push(`<span>${composition.carCount} units · ${Math.round(composition.totalLengthM)} m · ${source}${materials}</span>`);
    if (composition.source === 'estimated' && config?.compositionEnabled) {
      parts.push('<span class="composition-loading">loading composition…</span>');
    } else if (composition.source !== 'estimated') {
      perf.clickStep('composition-ready', 'click-composition');
    }
  } else if (config?.compositionEnabled && !train.cancelled) {
    parts.push('<span class="composition-loading">loading composition…</span>');
  }
  detailMeta.innerHTML = parts.join('<span class="dot" aria-hidden="true">·</span>');
  if (!detailSource.textContent) detailSource.textContent = TRAIN_SOURCE;
}

const OCCUPANCY_LABEL = { low: 'Low', medium: 'Medium', high: 'High' } as const;
/** CC BY 4.0 asks to say what was changed: the times are NMBS-SNCB's, the position is our estimate. */
const TRAIN_SOURCE = 'Source: NMBS-SNCB Open Data (CC BY 4.0), position estimated · iRail';
const PERSON_SVG =
  '<svg viewBox="0 0 10 14" aria-hidden="true"><circle cx="5" cy="3" r="2.6"/><path d="M0.6 14v-3.6C0.6 8 2.6 6.6 5 6.6S9.4 8 9.4 10.4V14z"/></svg>';

/** Three person icons, filled up to the forecast level (none for unknown). */
function platformTag(stop: StopDetail): string {
  if (!stop.platform || stop.skipped) return '';
  const title = stop.platformChanged ? 'Platform changed' : 'Platform';
  return `<span class="stop-platform${stop.platformChanged ? ' changed' : ''}" title="${title}">Pl. ${escapeHtml(stop.platform)}</span>`;
}

function occupancyIcons(level: keyof typeof OCCUPANCY_LABEL | undefined): string {
  const filled = level ? { low: 1, medium: 2, high: 3 }[level] : 0;
  return [1, 2, 3].map((i) => PERSON_SVG.replace('<svg', `<svg class="${i <= filled ? 'on' : ''}"`)).join('');
}

function renderStops(train: TrainDetail): void {
  if (train.stops.length === 0) {
    detailStops.innerHTML = '<li class="stop-loading">Stop times are unavailable.</li>';
    detailMore.hidden = true;
    detailOccupancy.hidden = true;
    return;
  }

  const nextIndex = train.stops.findIndex((stop) => stop.stopId === train.nextStopId);
  const atIndex = train.stops.findIndex((stop) => stop.stopId === train.atStopId);
  // How full the train is now: the forecast for leaving the stop it is at, or the one it last left.
  const legIndex = atIndex >= 0 ? atIndex : Math.max(0, nextIndex - 1);
  const occupancy = train.stops[legIndex]?.occupancy;
  detailOccupancy.hidden = false;
  detailOccupancy.className = `occ-badge occ-${occupancy ?? 'unknown'}`;
  detailOccupancy.title = occupancy
    ? `${OCCUPANCY_LABEL[occupancy]} occupancy (SNCB forecast)`
    : 'No occupancy forecast from SNCB for this part of the trip';
  detailOccupancy.innerHTML = `${occupancyIcons(occupancy)}<span>${occupancy ? OCCUPANCY_LABEL[occupancy] : 'unknown'}</span>`;
  const focusIndex = nextIndex >= 0 ? nextIndex : atIndex >= 0 ? atIndex : 0;
  // A windowed response starts at `stopOffset`; indexes below are local to the slice.
  const offset = train.stopOffset ?? 0;
  const totalStops = offset + train.stops.length;
  const collapsedCount = 5;
  const showAll = stopsExpanded || train.stops.length <= collapsedCount;
  const first = showAll ? 0 : focusIndex;
  const last = showAll ? train.stops.length - 1 : Math.min(train.stops.length - 1, first + collapsedCount - 1);
  const terminal = train.stops.at(-1)?.name ?? train.headsign;
  const hidden = train.stops.length - (last + 1);
  const moreLabel = `${hidden} stop${hidden === 1 ? '' : 's'} to ${terminal}`;

  detailStops.innerHTML = train.stops
    .slice(first, last + 1)
    .map((stop, i) => {
      const index = first + i;
      const predSec = index === 0 ? stop.predDepSec : stop.predArrSec;
      const schedSec = index === 0 ? stop.schedDepSec : stop.schedArrSec;
      const time = serviceSecondsToEpoch(train.serviceDate, predSec);
      const sched = serviceSecondsToEpoch(train.serviceDate, schedSec);
      const late = predSec - schedSec;
      const classes = ['stop'];
      if (index < focusIndex) classes.push('is-past');
      if (stop.stopId === train.atStopId) classes.push('is-current');
      if (stop.stopId === train.nextStopId) classes.push('is-next');
      const terminus = index + offset === totalStops - 1;
      if (terminus) classes.push('is-terminal');
      if (stop.skipped) classes.push('is-skipped');
      const badge = stop.skipped
        ? '<span class="stop-note">skipped</span>'
        : late >= 60
          ? `<span class="delay ${delayClass(late)}">${delayText(late)}</span>`
          : '';
      const scheduled = late >= 60 ? `<span class="stop-sched">${epochToLocalTime(sched)}</span>` : '';
      // No forecast at the terminus: nobody boards there.
      const occ = stop.occupancy && !terminus && !stop.skipped
        ? `<span class="stop-occ" title="${OCCUPANCY_LABEL[stop.occupancy]} occupancy expected leaving here"><span class="occ occ-${stop.occupancy}" aria-hidden="true">${occupancyIcons(stop.occupancy)}</span></span>`
        : '';
      return `<li class="${classes.join(' ')}">
        <span class="stop-dot" aria-hidden="true"></span>
        <span class="stop-time">${epochToLocalTime(time)}${scheduled}</span>
        <span class="stop-body">
          <button class="stop-name stop-link" type="button" data-stop="${escapeHtml(stop.stopId)}" title="Departures at ${escapeHtml(stop.name)}">${escapeHtml(stop.name)}</button>
          <span class="stop-tags">${platformTag(stop)}${badge}${occ}</span>
        </span>
      </li>`;
    })
    .join('');

  if (stopsExpanded && train.stops.length > collapsedCount) {
    detailMore.hidden = false;
    detailMore.textContent = 'Show fewer stops';
  } else if (hidden > 0) {
    detailMore.hidden = false;
    detailMore.textContent = `+${moreLabel}`;
  } else {
    detailMore.hidden = true;
  }
}

function renderDetailFooter(train: TrainDetail): void {
  const matched = train.disturbances ?? [];
  detailDisturbancesWrap.hidden = matched.length === 0;
  detailDisturbanceCount.textContent = `(${matched.length})`;
  renderDisturbances(detailDisturbances, matched);
  const composition = train.composition;
  // Only iRail's real composition has carriages; estimates have none.
  detailCarsRow.hidden = !composition?.cars?.length;
  if (composition?.cars?.length) detailCarsSummary.textContent = carsSummary(composition);
  const notes: string[] = [];
  if (train.segment?.approximate) {
    notes.push('The route on the map is an approximate straight line between these stations.');
  }
  detailNote.textContent = notes.join(' ');
  detailNote.hidden = notes.length === 0;
  const source = [TRAIN_SOURCE];
  if (composition) source.push(composition.source === 'estimated' ? 'composition estimated' : `composition ${composition.source}`);
  detailSource.textContent = source.join(' · ');
}

function setFollowing(id: string | null): void {
  followId = id;
  followButton.querySelector('span')!.textContent = id ? 'Following' : 'Follow';
  followButton.setAttribute('aria-pressed', String(id !== null));
}

/** The cab display's data: the live train plus the next stop's time from the stop list. */
function cabInfo(id: string): CabInfo | null {
  const train = live?.get(id);
  if (!train || train.cancelled) return null;
  const detail = lastDetail?.id === id ? lastDetail : null;
  const stop = detail?.stops.find((s) => s.stopId === train.nextStopId);
  return {
    ...lineParts(train),
    color: lineHex(train.category, train.label),
    destination: train.headsign || detail?.stops.at(-1)?.name || '',
    nextStop: stationName(train.nextStopId),
    nextTime: stop && detail ? epochToLocalTime(serviceSecondsToEpoch(detail.serviceDate, stop.predArrSec)) : '',
    delaySec: train.delaySec,
    atStation: train.state === 'AT_STATION',
  };
}

async function enterCab(): Promise<void> {
  const id = detailId;
  if (!id || !live || !mapInstance) return;
  const { CabView } = await import('./cab.js');
  cab ??= new CabView(mapInstance, live, cabInfo, updateMapPadding);
  setFollowing(null);
  ride?.exit();
  cab.enter(id);
}

async function enterRide(): Promise<void> {
  const id = detailId;
  if (!id || !live || !mapInstance) return;
  const { RideView } = await import('./ride.js');
  ride ??= new RideView(mapInstance, live, cabInfo, config?.terrainTilesUrl ?? '', updateMapPadding);
  setFollowing(null);
  cab?.exit();
  ride.enter(id);
}

function followLoop(): void {
  requestAnimationFrame(followLoop);
  // setCenter cancels a running easeTo (2D/3D switch, zoom buttons); catch up once it's done.
  if (!followId || !live || !mapInstance || mapInstance.isMoving()) return;
  const position = live.latest.get(followId);
  if (position) mapInstance.setCenter([position.lon, position.lat]);
}

function pitchMode(): '2d' | '3d' {
  return (mapInstance?.getPitch() ?? 0) >= FLAT_PITCH ? '3d' : '2d';
}

let shownMode: '2d' | '3d' | null = null;

function updateDimensionButton(): void {
  if (!mapInstance) return;
  if (pitchMode() !== shownMode) {
    shownMode = pitchMode();
    setBuildingsVisible(buildingsEnabled);
  }
  dimensionButton.textContent = pitchMode() === '3d' ? '2D' : '3D';
  dimensionButton.setAttribute('aria-label', pitchMode() === '3d' ? 'Switch to 2D' : 'Switch to 3D');
  compassNeedle.style.transform = `rotate(${-mapInstance.getBearing()}deg)`;
}

function setPitchMode(mode: '2d' | '3d'): void {
  if (!mapInstance || !mapOptions) return;
  mapInstance.easeTo({
    pitch: mode === '3d' ? 60 : 0,
    duration: animationDuration(),
  });
  window.setTimeout(updateDimensionButton, animationDuration() + 30);
}

function sendViewport(): void {
  if (!mapInstance || !socket || socket.readyState !== WebSocket.OPEN) return;
  if (viewportTimer !== null) return;
  viewportTimer = window.setTimeout(() => {
    viewportTimer = null;
    if (!mapInstance || !socket || socket.readyState !== WebSocket.OPEN) return;
    const bounds = mapInstance.getBounds();
    socket.send(
      JSON.stringify({
        type: 'viewport',
        bounds: [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
        zoom: mapInstance.getZoom(),
        pitch: mapInstance.getPitch(),
      }),
    );
  }, 1000);
}

async function toggleDarkBySystem(): Promise<boolean> {
  const saved = localStorage.getItem('belgiantrain.dark');
  const prefers = window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (saved === 'true') return true;
  if (saved === 'false') return false;
  return prefers;
}

async function boot(): Promise<void> {
  perf.install();
  perf.mark('boot-start');
  // The deck/maplibre overlay is the largest part of the bundle, so it is a separate chunk.
  // Start downloading it now so it overlaps the config request and map creation.
  const modules = Promise.all([import('./trains.js'), import('./stations.js')]);
  config = await api.config();
  perf.mark('config');
  perf.measure('config', 'boot-start', 'config');
  const dark = await toggleDarkBySystem();
  document.body.classList.toggle('dark', dark);
  darkButton.setAttribute('aria-pressed', String(dark));

  mapOptions = {
    attribution: config.attribution,
    styleLight: config.mapStyleLight,
    styleDark: config.mapStyleDark,
    terrainEnabled: config.terrainEnabled,
    terrainTilesUrl: config.terrainTilesUrl,
    terrainExaggeration: config.terrainExaggeration,
    railLinesUrl: config.railLinesUrl,
    buildingTilesUrl: config.buildingTilesUrl,
    openRailwayMapStyle: config.openRailwayMapStyle,
    openRailwayMapTileSize: config.openRailwayMapTileSize,
    projection: config.projection,
    startPitch: config.startPitch,
    allowFlat: config.allowFlat,
    minPitch: config.minPitch,
    mapBounds: config.mapBounds,
    outsideMode: config.outsideMode,
    outsideColor: dark ? darkPalette.outsideFade : lightPalette.outsideFade,
    dark,
  };

  const map = createMap(document.querySelector<HTMLDivElement>('#map')!, mapOptions);
  if (import.meta.env.DEV || perf.enabled) (window as unknown as { __map?: typeof map }).__map = map;
  mapInstance = map;
  perf.mark('map-created');
  perf.measure('map-created', 'boot-start', 'map-created');
  // The map loads while the deck chunk may still be downloading. Record the first style and
  // load events now so the handlers attached after `await modules` can replay them.
  let styleSeen = false;
  let mapLoaded = false;
  map.once('style.load', () => {
    styleSeen = true;
    perf.mark('style');
    perf.measure('style', 'boot-start', 'style');
  });
  map.once('load', () => {
    mapLoaded = true;
    // `load` fires once the style and the first tiles have rendered: the base map paint.
    perf.mark('map-ready');
    perf.measure('map-ready', 'boot-start', 'map-ready');
  });

  const [{ LiveTrains }, { StationLayer }] = await modules;
  perf.mark('modules');
  perf.measure('modules', 'boot-start', 'modules');

  if (!config.allowFlat) {
    dimensionButton.hidden = true;
    map.setMinPitch(config.minPitch);
  }

  live = new LiveTrains(
    map,
    new TerrainElevation(map),
    {
      maxSpeedKmh: config.maxSpeedKmh,
      carLodMinPx: config.carLodMinPx,
      carWidthM: config.carWidthM,
      carHeightM: config.carHeightM,
      maxCarTrains: config.maxCarTrains,
      onTrainClick: (id) => selectTrain(id),
      onTrainHover: (id) => scheduleHoverPrefetch(id),
      onViewport: () => sendViewport(),
    },
  );
  if (import.meta.env.DEV || perf.enabled) (window as unknown as { __live?: LiveTrains }).__live = live;
  stationLayer = new StationLayer(map, {
    bounds: config.mapBounds,
    panel: document.querySelector<HTMLElement>('#station-board')!,
    isLive: (tripId) => Boolean(live?.get(tripId)),
    onSelect: (tripId) => selectTrain(tripId),
    onOpen: (id) => {
      selectTrain(null);
      setShareParam('station', id);
    },
    onClose: () => setShareParam('station', null),
  });

  const reloadOverlays = (): void => {
    hideLibertyRails(map);
    if (config?.railLinesUrl) void addRailLayer(map, config.railLinesUrl, config.mapBounds, mapOptions?.dark ?? false);
    if (config?.buildingTilesUrl) addBuildingLayer(map, config.buildingTilesUrl, config.mapBounds);
    if (stations.length > 0 && stationLayer) stationLayer.attach(stations);
    // Buildings follow only the layer toggle; their minzoom keeps them off at country zoom.
    setBuildingsVisible(buildingsEnabled);
    // The dark-mode switch replaces the style, so the overlay and label choice are reapplied.
    if (ormEnabled && config) addOpenRailwayMapOverlay(map, config.openRailwayMapStyle || 'standard', config.openRailwayMapTileSize, config.mapBounds);
    setBasemapLabels(map, basemapLabels);
  };
  // Later style loads come from the dark-mode switch.
  map.on('style.load', reloadOverlays);
  if (styleSeen) reloadOverlays();
  map.on('move', () => {
    updateDimensionButton();
    sendViewport();
  });
  map.on('moveend', prefetchNearestToCentre);
  map.on('rotate', updateDimensionButton);
  map.on('pitch', updateDimensionButton);

  void api.stations().then((result) => {
    stations = result;
    for (const station of stations) live!.stations.set(station.id, station);
    stationLayer?.attach(stations);
    if (pendingStation) {
      const id = pendingStation;
      pendingStation = null;
      if (live?.stations.has(id)) void mapReady.then(() => goToStation(id, SHARED_LINK_ZOOM));
      else setShareParam('station', null);
    }
    perf.mark('stations');
    perf.measure('stations', 'boot-start', 'stations');
  });

  const onMapLoad = (): void => {
    live!.attach();
    reloadOverlays();
    loading.remove();
    updateMapPadding();
    followLoop();
    updateDimensionButton();
    if (location.search.includes('debug=1')) debugOverlay.hidden = false;
    resolveMapReady();
  };
  if (mapLoaded) onMapLoad();
  else map.once('load', onMapLoad);
  map.on('error', (event) => {
    if (!map.isStyleLoaded()) loading.textContent = `Map failed to load: ${event.error?.message ?? 'unknown error'}`;
  });

  map.on('dragstart', () => setFollowing(null));
  map.on('click', (event) => {
    // Deck draws trains outside MapLibre's feature list, so a train click also looks
    // like an empty-map click here. The pick guard is set on pointer down and by the
    // deck pick for this same pointer, so a train selection survives this clear.
    window.setTimeout(() => {
      if (live?.pickedTrain) return;
      if (!event.defaultPrevented && map.queryRenderedFeatures(event.point).length === 0) {
        selectTrain(null);
        stationLayer?.close();
      }
    }, 0);
  });
  window.addEventListener('resize', () => {
    updateMapPadding();
    updateMinZoom(map, config!.mapBounds);
    enforceMapView(map, config!.mapBounds, config!.allowFlat ? 0 : config!.minPitch);
  });

  countToggle.addEventListener('click', () => {
    const open = filterPanel.hidden;
    filterPanel.hidden = !open;
    countToggle.setAttribute('aria-expanded', String(open));
    if (open) {
      disturbancePanel.hidden = true;
      disturbanceButton.setAttribute('aria-expanded', 'false');
    }
  });

  compass.addEventListener('click', () => {
    map.easeTo({ bearing: 0, pitch: pitchMode() === '3d' ? 60 : 0, duration: animationDuration() });
  });
  dimensionButton.addEventListener('click', () => setPitchMode(pitchMode() === '3d' ? '2d' : '3d'));
  darkButton.addEventListener('click', () => {
    if (!mapOptions) return;
    // The UI flips on this click and the map recolours on its next frame; nothing waits on the map.
    const next = !mapOptions.dark;
    mapOptions.dark = next;
    mapOptions.outsideColor = next ? darkPalette.outsideFade : lightPalette.outsideFade;
    darkButton.setAttribute('aria-pressed', String(next));
    document.body.classList.toggle('dark', next);
    localStorage.setItem('belgiantrain.dark', String(next));
    void setDarkMode(map, mapOptions, next);
  });
  layersButton.addEventListener('click', () => {
    const open = layersMenu.hidden;
    layersMenu.hidden = !open;
    layersButton.setAttribute('aria-expanded', String(open));
  });
  layersMenu.addEventListener('change', (event) => {
    const input = event.target as HTMLInputElement;
    const layer = input.dataset.layer;
    if (!mapInstance || !config) return;
    if (layer === 'stations') stationLayer?.setVisible(input.checked);
    else if (layer === 'rails') setRailVisibility(mapInstance, input.checked);
    else if (layer === 'labels') live?.setLabels(input.checked);
    else if (layer === 'trails') live?.setTrails(input.checked);
    else if (layer === 'buildings') {
      buildingsEnabled = input.checked;
      setBuildingsVisible(input.checked);
    } else if (layer === 'basemap-labels') {
      basemapLabels = input.checked;
      setBasemapLabels(mapInstance, input.checked);
    } else if (layer === 'orm') {
      ormEnabled = input.checked;
      if (input.checked) addOpenRailwayMapOverlay(mapInstance, config.openRailwayMapStyle || 'standard', config.openRailwayMapTileSize, config.mapBounds);
      else removeOpenRailwayMapOverlay(mapInstance);
    }
  });
  locateButton.addEventListener('click', () => {
    if (!navigator.geolocation) return;
    navigator.geolocation.getCurrentPosition(
      (position) => map.easeTo({ center: [position.coords.longitude, position.coords.latitude], zoom: 14, duration: animationDuration() }),
      () => undefined,
      { timeout: 8000 },
    );
  });
  fullscreenButton.addEventListener('click', () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen().catch(() => undefined);
  });
  zoomInButton.addEventListener('click', () => map.zoomIn({ duration: animationDuration() }));
  zoomOutButton.addEventListener('click', () => map.zoomOut({ duration: animationDuration() }));

  searchInput.addEventListener('input', () => {
    searchText = searchInput.value;
    searchClear.hidden = !searchText;
    suggestionIndex = 0;
    renderSuggestions();
  });
  searchInput.addEventListener('focus', renderSuggestions);
  searchInput.addEventListener('blur', () => {
    searchSuggestions.hidden = true;
    searchInput.setAttribute('aria-expanded', 'false');
  });
  searchInput.addEventListener('keydown', (event) => {
    const count = searchSuggestions.hidden ? 0 : searchSuggestions.children.length;
    if (event.key === 'Escape' && count) {
      event.stopPropagation();
      searchSuggestions.hidden = true;
    } else if (event.key === 'Enter' && count) {
      pickSuggestion(searchSuggestions.children[suggestionIndex] as HTMLElement);
    } else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && count) {
      event.preventDefault();
      suggestionIndex = (suggestionIndex + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      renderSuggestions();
    }
  });
  // mousedown keeps the focus in the input, so the list isn't closed by blur before the click.
  searchSuggestions.addEventListener('mousedown', (event) => event.preventDefault());
  searchSuggestions.addEventListener('click', (event) => {
    const option = (event.target as HTMLElement).closest<HTMLElement>('[role="option"]');
    if (option) pickSuggestion(option);
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    searchInput.dispatchEvent(new Event('input'));
    searchInput.focus();
  });
  categoryFilters.addEventListener('click', (event) => {
    const group = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-group]')?.dataset.group;
    if (group === undefined) return;
    if (!group) {
      groupFilter.clear();
      lineFilter.clear();
      delayedFilter = false;
    } else if (group === DELAYED) delayedFilter = !delayedFilter;
    else if (!groupFilter.delete(group)) groupFilter.add(group);
    else for (const line of lineFilter) if (trainGroup(line) === group) lineFilter.delete(line);
    renderCategoryFilters(liveCategories());
    applyFilter();
  });
  lineFilters.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
    const { line, allLines } = button?.dataset ?? {};
    if (line) {
      if (!lineFilter.delete(line)) lineFilter.add(line);
    } else if (allLines) {
      for (const l of lineFilter) if (trainGroup(l) === allLines) lineFilter.delete(l);
    } else return;
    const scroll = lineFilters.scrollLeft; // re-rendering must not jump the row back to S1
    renderCategoryFilters(liveCategories());
    lineFilters.scrollLeft = scroll;
    applyFilter();
  });
  detailStops.addEventListener('click', (event) => {
    const id = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-stop]')?.dataset.stop;
    if (id) goToStation(id);
  });
  followButton.addEventListener('click', () => setFollowing(followId ? null : detailId));
  closeDetailButton.addEventListener('click', () => selectTrain(null));
  document.querySelector('#detail-cars')!.addEventListener('click', () => {
    const composition = lastDetail?.composition;
    if (!lastDetail || !composition?.cars?.length) return;
    const { badge, number } = lineParts(lastDetail);
    const badgeEl = document.querySelector<HTMLSpanElement>('#cars-badge')!;
    badgeEl.textContent = badge;
    badgeEl.style.background = lineHex(lastDetail.category, lastDetail.label);
    carsDialog.style.setProperty('--train', lineHex(lastDetail.category, lastDetail.label));
    document.querySelector('#cars-title')!.textContent = `${number} → ${detailHeadsign.textContent ?? ''}`;
    document.querySelector('#cars-body')!.innerHTML = renderCars(composition);
    carsDialog.showModal();
  });
  document.querySelector('#cars-close')!.addEventListener('click', () => carsDialog.close());
  // A click on the backdrop lands on the dialog element itself.
  carsDialog.addEventListener('click', (event) => {
    if (event.target === carsDialog) carsDialog.close();
  });
  cabButton.addEventListener('click', () => void enterCab());
  rideButton.addEventListener('click', () => void enterRide());
  detailMore.addEventListener('click', () => {
    if (!lastDetail) return;
    if (stopsExpanded) {
      stopsExpanded = false;
      renderStops(lastDetail);
      return;
    }
    stopsExpanded = true;
    if ((lastDetail.stopOffset ?? 0) > 0) void loadDetail(lastDetail.id, false, true);
    else renderStops(lastDetail);
  });

  setInterval(() => {
    if (!live) return;
    const count = live.visibleCount;
    countText.textContent = `${count} train${count === 1 ? '' : 's'} running`;
    if (!debugOverlay.hidden) {
      const stats = live.stats;
      debugOverlay.textContent = `${stats.fps} fps · L0 ${stats.l0} · L1 ${stats.l1} · L2 ${stats.l2} · cars ${stats.cars}`;
    }
  }, 500);

  setInterval(() => {
    if (detailId) void loadDetail(detailId, true);
  }, 5000);

  void refreshHealth();
  setInterval(() => void refreshHealth(), 10_000);

  connect(live);
}

function setBuildingsVisible(visible: boolean): void {
  if (!mapInstance) return;
  const flat = pitchMode() === '2d';
  for (const id of ['building-3d', 'buildings-3d', '3d-buildings']) {
    if (mapInstance.getLayer(id)) mapInstance.setLayoutProperty(id, 'visibility', visible && !flat ? 'visible' : 'none');
  }
  // 2D shows the basemap's flat footprints at every zoom instead of the extrusions.
  if (mapInstance.getLayer('building')) mapInstance.setLayerZoomRange('building', 13, visible && flat ? 24 : 14);
}

async function refreshHealth(): Promise<void> {
  try {
    const health = (await api.health()) as Health;
    serverReady = health.ready !== false;
    if (!serverReady) {
      freshnessPill.textContent = 'loading the timetable…';
      if (loading.isConnected) loading.textContent = 'Loading the timetable…';
      return;
    }
    const feed = health.feed;
    if (health.mode === 'fixture') {
      freshnessPill.textContent = 'offline fixture';
    } else if (feed.stale) {
      freshnessPill.textContent = feed.ageSec === null ? 'live data loading…' : `live data stale (${Math.round(feed.ageSec / 60)} min)`;
    } else {
      freshnessPill.textContent = `data ${Math.round(feed.ageSec ?? 0)}s old`;
    }
    freshnessPill.title = `NMBS GTFS-RT, polled every ${feed.pollSec}s · ${feed.trips} trips, ${feed.stations} stations`;
  } catch {
    freshnessPill.textContent = 'server unreachable';
  }
}

function connect(liveTrains: LiveTrains): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = config?.wsUrl ?? '/ws';
  socket = new WebSocket(`${protocol}//${location.host}${wsUrl}`);

  socket.onopen = () => {
    modePill.textContent = 'connected';
    sendViewport();
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data as string) as CompactServerMessage;
    let upsert: TrainView[] = [];
    if (message.type === 'snapshot') {
      // A snapshot starts a new stream: rebuild the dictionary from scratch.
      decoder = new TrainDecoder();
      decoder.applyDictionary(message.dict);
      const trains = message.trains.map((train) => decoder.decode(train));
      liveTrains.setSnapshot({ mode: message.mode, trains, nowMs: message.serverNowMs });
      perf.mark('first-trains');
      perf.measure('first-trains', 'boot-start', 'first-trains');
      if (pendingTrain) {
        const id = pendingTrain;
        pendingTrain = null;
        if (liveTrains.get(id)) {
          selectTrain(id, false);
          void mapReady.then(() => liveTrains.flyTo(id, SHARED_LINK_ZOOM));
        } else {
          selectTrain(null); // a link to a train that has finished just opens the map
        }
      }
      serverReady = true;
    } else {
      decoder.applyDictionary(message.dict);
      upsert = message.upsert.map((train) => decoder.decode(train));
      const positions = (message.positions ?? []).map((position) => decoder.decodePosition(position));
      liveTrains.applyDiff({
        type: 'diff',
        serverNowMs: message.serverNowMs,
        upsert,
        remove: message.remove,
        positions,
      });
    }
    modePill.textContent = liveTrains.modeLabel;
    if (detailId) {
      const current = liveTrains.get(detailId);
      if (current) renderDetailBase(current);
    }
    if (detailId && upsert.some((train) => train.id === detailId)) {
      void loadDetail(detailId, true);
    }
    if (message.type === 'diff' && detailId && message.remove.includes(detailId)) {
      selectTrain(null);
    }
    const categories = new Set(liveTrains.list().map((train) => train.category));
    const key = [...categories].sort().join(',');
    if (key !== knownCategories) {
      knownCategories = key;
      const scroll = lineFilters.scrollLeft;
      renderCategoryFilters(categories);
      lineFilters.scrollLeft = scroll;
    }
  };
  socket.onclose = () => {
    modePill.textContent = 'disconnected — reconnecting…';
    // Jitter so a server restart does not get every client back in the same instant.
    setTimeout(() => connect(liveTrains), 1000 + Math.random() * 4000);
  };
}

boot().catch((error: unknown) => {
  loading.textContent = error instanceof Error ? error.message : String(error);
});
