import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import type { Map as MapLibreMap } from 'maplibre-gl';
import {
  epochToLocalTime,
  gtfsSecondsToEpoch,
  type Health,
  type ServerMessage,
  type TrainDetail,
  type TrainView,
} from '@belgiantrain/shared';
import { api, type AppConfig } from './api.js';
import { createMap, setProjection, TerrainElevation, applyBasemapTuning, addRailLayer, addBuildingLayer, addOpenRailwayMapOverlay, removeOpenRailwayMapOverlay, setDarkMode, hideLibertyRails, type ProjectionMode } from './map.js';
import { LiveTrains } from './trains.js';

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <header class="topbar">
    <div class="brand">
      <span class="brand-title">Live Belgian Trains</span>
      <span class="brand-sub">estimated positions · not GPS</span>
    </div>
    <div class="controls">
      <span id="mode" class="pill">connecting…</span>
      <span id="freshness" class="pill">…</span>
      <span id="count" class="pill">…</span>
      <button id="rail-focus" class="button" type="button" aria-pressed="true">Rail focus</button>
      <button id="dark-mode" class="button" type="button" aria-pressed="false">Dark</button>
      <button id="orm" class="button" type="button" aria-pressed="false">OpenRailwayMap</button>
      <button id="projection" class="button" type="button">Mercator view</button>
    </div>
  </header>
  <div id="map" class="map"></div>
  <aside class="panel" id="panel">
    <label class="search">
      <span class="sr-only">Search trains</span>
      <input id="search" type="search" placeholder="Search train, headsign, station…" autocomplete="off" />
    </label>
    <div class="filters">
      <div id="category-filters" class="chips" role="group" aria-label="Filter by category"></div>
      <div id="delay-filters" class="chips" role="group" aria-label="Filter by delay"></div>
    </div>
    <ul id="train-list" class="train-list"></ul>
    <p id="empty" class="empty" hidden>No trains match these filters.</p>
  </aside>
  <aside id="detail" class="detail" hidden>
    <div class="detail-head">
      <div class="detail-title">
        <span id="detail-label" class="detail-label"></span>
        <span id="detail-headsign" class="detail-headsign"></span>
      </div>
      <div class="detail-actions">
        <button id="follow" class="button" type="button">Follow</button>
        <button id="close-detail" class="button icon" type="button" aria-label="Close detail">×</button>
      </div>
    </div>
    <div id="detail-meta" class="detail-meta"></div>
    <ol id="detail-stops" class="stops"></ol>
    <p id="detail-note" class="detail-note"></p>
  </aside>
  <footer class="footer">
    <span id="attribution">Source: SNCB/NMBS - Open Data</span>
    <span class="estimate">Positions and speeds are estimated from the timetable plus real-time delays.</span>
  </footer>
  <div id="loading" class="loading">Loading map…</div>`;

const loading = document.querySelector<HTMLDivElement>('#loading')!;
const modePill = document.querySelector<HTMLSpanElement>('#mode')!;
const freshnessPill = document.querySelector<HTMLSpanElement>('#freshness')!;
const countPill = document.querySelector<HTMLSpanElement>('#count')!;
const attribution = document.querySelector<HTMLSpanElement>('#attribution')!;
const projectionButton = document.querySelector<HTMLButtonElement>('#projection')!;
const railFocusButton = document.querySelector<HTMLButtonElement>('#rail-focus')!;
const darkModeButton = document.querySelector<HTMLButtonElement>('#dark-mode')!;
const ormButton = document.querySelector<HTMLButtonElement>('#orm')!;
const searchInput = document.querySelector<HTMLInputElement>('#search')!;
const categoryFilters = document.querySelector<HTMLDivElement>('#category-filters')!;
const delayFilters = document.querySelector<HTMLDivElement>('#delay-filters')!;
const trainList = document.querySelector<HTMLUListElement>('#train-list')!;
const emptyNote = document.querySelector<HTMLParagraphElement>('#empty')!;
const detail = document.querySelector<HTMLElement>('#detail')!;
const detailLabel = document.querySelector<HTMLSpanElement>('#detail-label')!;
const detailHeadsign = document.querySelector<HTMLSpanElement>('#detail-headsign')!;
const detailMeta = document.querySelector<HTMLDivElement>('#detail-meta')!;
const detailStops = document.querySelector<HTMLOListElement>('#detail-stops')!;
const detailNote = document.querySelector<HTMLParagraphElement>('#detail-note')!;
const followButton = document.querySelector<HTMLButtonElement>('#follow')!;
const closeDetailButton = document.querySelector<HTMLButtonElement>('#close-detail')!;

type DelayFilter = 'all' | 'on-time' | 'delayed';

let config: AppConfig | null = null;
let projection: ProjectionMode = 'globe';
let live: LiveTrains | null = null;
let mapInstance: MapLibreMap | null = null;
let searchText = '';
let categoryFilter: string | null = null;
let delayFilter: DelayFilter = 'all';
let detailId: string | null = null;
let detailRequest = 0;
let followId: string | null = null;
let knownCategories = '';
let lastListHtml = '';

function stationName(id: string | null): string {
  return (id && live?.stations.get(id)?.name) || id || '';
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
  if (categoryFilter && train.category !== categoryFilter) return false;
  if (delayFilter === 'on-time' && train.delaySec >= 60) return false;
  if (delayFilter === 'delayed' && train.delaySec < 60) return false;
  const query = searchText.trim().toLowerCase();
  if (!query) return true;
  const haystack = [train.id, train.label, train.headsign, stationName(train.atStopId), stationName(train.nextStopId)];
  return haystack.some((value) => value.toLowerCase().includes(query));
}

function applyFilter(): void {
  if (!live) return;
  live.filter = matches;
  for (const button of filterButtons(categoryFilters)) {
    button.setAttribute('aria-pressed', String(button.dataset.value === (categoryFilter ?? '')));
  }
  for (const button of filterButtons(delayFilters)) {
    button.setAttribute('aria-pressed', String(button.dataset.value === delayFilter));
  }
}

function filterButtons(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('button[data-value]')];
}

function chip(label: string, value: string, pressed: boolean): string {
  return `<button class="chip" type="button" data-value="${value}" aria-pressed="${pressed}">${label}</button>`;
}

function renderCategoryFilters(categories: string[]): void {
  categoryFilters.innerHTML =
    chip('All', '', categoryFilter === null) +
    categories.map((category) => chip(category, category, categoryFilter === category)).join('');
}

function renderDelayFilters(): void {
  const options: Array<[DelayFilter, string]> = [
    ['all', 'Any delay'],
    ['on-time', 'On time'],
    ['delayed', 'Delayed'],
  ];
  delayFilters.innerHTML = options
    .map(([value, label]) => chip(label, value, delayFilter === value))
    .join('');
}

function renderList(): void {
  if (!live) return;
  const trains = live.list().sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
  const visible = trains.filter(matches);
  const html = visible
    .map(
      (train) => `<li>
      <button class="train${train.id === detailId ? ' is-selected' : ''}" type="button" data-id="${train.id}">
        <span class="train-label">${train.label}</span>
        <span class="train-head">${train.headsign || stationName(train.nextStopId)}</span>
        <span class="delay ${train.cancelled ? 'muted' : delayClass(train.delaySec)}">${
          train.cancelled ? 'cancelled' : delayText(train.delaySec)
        }</span>
      </button>
    </li>`,
    )
    .join('');
  // Only touch the DOM when something changed: replacing the list every tick would
  // flicker, steal focus and make rows impossible to click reliably.
  if (html !== lastListHtml) {
    trainList.innerHTML = html;
    lastListHtml = html;
  }
  emptyNote.hidden = visible.length > 0;
}

function selectTrain(id: string | null, fly = true): void {
  detailId = id;
  if (live) live.selectedId = id;
  document.body.classList.toggle('detail-open', id !== null);
  updateMapPadding();
  if (!id) {
    detail.hidden = true;
    setFollowing(null);
    renderList();
    return;
  }
  const train = live?.get(id);
  if (!train) {
    detail.hidden = true;
    return;
  }
  detail.hidden = false;
  renderList();
  void loadDetail(id, false);
  if (fly) live?.flyTo(id);
}

/** Keeps the projected map centre visible above the mobile bottom sheets. */
function updateMapPadding(): void {
  if (!mapInstance) return;
  const mobile = window.matchMedia('(max-width: 760px)').matches;
  const sheet = detailId ? 0.58 : 0.34;
  mapInstance.setPadding({ bottom: mobile ? Math.round(window.innerHeight * sheet) + 30 : 0 });
}

async function loadDetail(id: string, quiet: boolean): Promise<void> {
  const request = ++detailRequest;
  try {
    const train = await api.train(id);
    if (request !== detailRequest || detailId !== id) return;
    renderDetail(train);
  } catch (error) {
    if (quiet) return;
    detailMeta.textContent = error instanceof Error ? error.message : String(error);
    detailStops.innerHTML = '';
  }
}

function renderDetail(train: TrainDetail): void {
  detailLabel.textContent = train.label;
  detailHeadsign.textContent = train.headsign;
  const state = train.cancelled ? 'cancelled' : train.state === 'AT_STATION' ? 'at station' : 'moving';
  const parts = [
    `<span class="delay ${train.cancelled ? 'muted' : delayClass(train.delaySec)}">${delayText(train.delaySec)}</span>`,
    `<span>${state}</span>`,
    `<span>${Math.round(train.speedKmh)} km/h</span>`,
  ];
  if (train.nextStopId) parts.push(`<span>next: ${stationName(train.nextStopId)}</span>`);
  detailMeta.innerHTML = parts.join('<span class="dot">·</span>');

  detailStops.innerHTML = train.stops
    .map((stop) => {
      const arr = gtfsSecondsToEpoch(train.serviceDate, stop.predArrSec);
      const sched = gtfsSecondsToEpoch(train.serviceDate, stop.schedArrSec);
      const late = stop.predArrSec - stop.schedArrSec;
      const badge = stop.skipped
        ? '<span class="stop-note">skipped</span>'
        : late >= 60
          ? `<span class="delay ${delayClass(late)}">${delayText(late)}</span>`
          : '';
      return `<li class="stop${stop.skipped ? ' is-skipped' : ''}">
        <span class="stop-time">${epochToLocalTime(arr)}</span>
        <span class="stop-name">${stop.name}</span>
        ${badge}
        <span class="stop-sched">${epochToLocalTime(sched)}</span>
      </li>`;
    })
    .join('');

  const notes = [
    'Times are real-time predictions where available, otherwise the timetable.',
    'Position and speed are estimated from the timetable and delays — this train has no public GPS feed.',
  ];
  if (train.segment?.approximate) {
    notes.push('The route on the map is an approximate straight line between these stations.');
  }
  detailNote.textContent = notes.join(' ');
}

function setFollowing(id: string | null): void {
  followId = id;
  followButton.textContent = id ? 'Following' : 'Follow';
  followButton.setAttribute('aria-pressed', String(id !== null));
}

/** Per-frame camera follow so it never cancels a user's own fly-to animation. */
function followLoop(): void {
  requestAnimationFrame(followLoop);
  if (!followId || !live || !mapInstance) return;
  const position = live.latest.get(followId);
  if (position) mapInstance.setCenter([position.lon, position.lat]);
}

async function boot(): Promise<void> {
  config = await api.config();
  attribution.textContent = config.attribution;

  const map = createMap(document.querySelector<HTMLDivElement>('#map')!, {
    styleUrl: config.mapStyleUrl,
    terrainTilesUrl: config.terrainTilesUrl,
    terrainExaggeration: config.terrainExaggeration,
    railLinesUrl: config.railLinesUrl,
    buildingTilesUrl: config.buildingTilesUrl,
    openRailwayMapStyle: config.openRailwayMapStyle,
    openRailwayMapTileSize: config.openRailwayMapTileSize,
  });
  // Dev-only handle for debugging and deterministic screenshots.
  if (import.meta.env.DEV) (window as unknown as { __map?: typeof map }).__map = map;
  mapInstance = map;
  map.once('style.load', () => {
    setProjection(map, projection);
    hideLibertyRails(map);
    applyBasemapTuning(map, true);
  });

  live = new LiveTrains(
    map,
    new TerrainElevation(map),
    {
      maxSpeedKmh: config.maxSpeedKmh,
      trailLengthM: 6000,
      onTrainClick: (id) => selectTrain(id),
    },
  );

  void api.stations().then((stations) => {
    for (const station of stations) live!.stations.set(station.id, station);
    renderList();
  });

  map.once('load', () => {
    live!.attach();
    loading.remove();
    renderDelayFilters();
    updateMapPadding();
    followLoop();
    if (config?.railLinesUrl) void addRailLayer(map, config.railLinesUrl);
    if (config?.buildingTilesUrl) addBuildingLayer(map, config.buildingTilesUrl);
  });
  map.on('error', (event) => {
    if (!map.isStyleLoaded()) loading.textContent = `Map failed to load: ${event.error?.message ?? 'unknown error'}`;
  });

  // Following stops as soon as the user takes control of the map.
  map.on('dragstart', () => setFollowing(null));
  window.addEventListener('resize', updateMapPadding);

  railFocusButton.addEventListener('click', () => {
    const next = railFocusButton.getAttribute('aria-pressed') !== 'true';
    railFocusButton.setAttribute('aria-pressed', String(next));
    applyBasemapTuning(map, next);
  });

  darkModeButton.addEventListener('click', () => {
    const next = darkModeButton.getAttribute('aria-pressed') !== 'true';
    darkModeButton.setAttribute('aria-pressed', String(next));
    setDarkMode(map, next);
    document.body.classList.toggle('dark', next);
  });

  ormButton.addEventListener('click', () => {
    const next = ormButton.getAttribute('aria-pressed') !== 'true';
    ormButton.setAttribute('aria-pressed', String(next));
    if (next) addOpenRailwayMapOverlay(map, config?.openRailwayMapStyle || 'standard', config?.openRailwayMapTileSize ?? 256);
    else removeOpenRailwayMapOverlay(map);
  });

  projectionButton.addEventListener('click', () => {
    projection = projection === 'globe' ? 'mercator' : 'globe';
    projectionButton.textContent = projection === 'globe' ? 'Mercator view' : 'Globe view';
    setProjection(map, projection);
  });

  searchInput.addEventListener('input', () => {
    searchText = searchInput.value;
    applyFilter();
    renderList();
  });

  categoryFilters.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-value]');
    if (!button) return;
    categoryFilter = button.dataset.value ? button.dataset.value : null;
    applyFilter();
    renderList();
  });

  delayFilters.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-value]');
    if (!button) return;
    delayFilter = (button.dataset.value as DelayFilter | undefined) ?? 'all';
    applyFilter();
    renderList();
  });

  trainList.addEventListener('click', (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-id]');
    if (!button?.dataset.id) return;
    selectTrain(button.dataset.id);
  });

  followButton.addEventListener('click', () => {
    setFollowing(followId ? null : detailId);
  });
  closeDetailButton.addEventListener('click', () => selectTrain(null));

  setInterval(() => {
    if (!live) return;
    countPill.textContent = `${live.visibleCount} train${live.visibleCount === 1 ? '' : 's'}`;
    renderList();
  }, 500);

  setInterval(() => {
    if (detailId) void loadDetail(detailId, true);
  }, 5000);

  void refreshHealth();
  setInterval(() => void refreshHealth(), 10_000);

  connect(live);
}

async function refreshHealth(): Promise<void> {
  try {
    const health = (await api.health()) as Health;
    if (health.mode === 'schedule-only') {
      freshnessPill.textContent = 'schedule only';
      freshnessPill.className = 'pill';
    } else if (health.realtime.stale) {
      freshnessPill.textContent = `real-time stale (${Math.round(health.realtime.ageSec ?? 0)}s)`;
      freshnessPill.className = 'pill stale';
    } else {
      freshnessPill.textContent = `real-time ${Math.round(health.realtime.ageSec ?? 0)}s ago`;
      freshnessPill.className = 'pill live';
    }
  } catch {
    freshnessPill.textContent = 'server unreachable';
    freshnessPill.className = 'pill stale';
  }
}

function connect(liveTrains: LiveTrains): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = config?.wsUrl ?? '/ws';
  const socket = new WebSocket(`${protocol}//${location.host}${wsUrl}`);

  socket.onopen = () => {
    modePill.textContent = 'connected';
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data as string) as ServerMessage;
    if (message.type === 'snapshot') {
      liveTrains.setSnapshot({ mode: message.mode, trains: message.trains, nowMs: message.serverNowMs });
    } else {
      liveTrains.applyDiff(message);
    }
    modePill.textContent = liveTrains.modeLabel;
    modePill.className = `pill mode-${liveTrains.modeLabel}`;
    if (detailId && message.type === 'diff' && message.upsert.some((train) => train.id === detailId)) {
      void loadDetail(detailId, true);
    }
    if (message.type === 'diff' && detailId && message.remove.includes(detailId)) {
      selectTrain(null);
    }
    renderList();
    const categories = [...new Set(liveTrains.list().map((train) => train.category))].sort();
    const key = categories.join(',');
    if (key !== knownCategories) {
      knownCategories = key;
      renderCategoryFilters(categories);
    }
  };
  socket.onclose = () => {
    modePill.textContent = 'disconnected — reconnecting…';
    modePill.className = 'pill stale';
    setTimeout(() => connect(liveTrains), 1500);
  };
}

boot().catch((error: unknown) => {
  loading.textContent = error instanceof Error ? error.message : String(error);
});
