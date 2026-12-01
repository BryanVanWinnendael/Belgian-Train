import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import type { Health, ServerMessage } from '@belgiantrain/shared';
import { api, type AppConfig } from './api.js';
import { createMap, setProjection, TerrainElevation, type ProjectionMode } from './map.js';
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
      <button id="projection" class="button" type="button">Globe view</button>
    </div>
  </header>
  <div id="map" class="map"></div>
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

let config: AppConfig | null = null;
let projection: ProjectionMode = 'globe';

async function boot(): Promise<void> {
  config = await api.config();
  attribution.textContent = config.attribution;

  const map = createMap(document.querySelector<HTMLDivElement>('#map')!, {
    styleUrl: config.mapStyleUrl,
    terrainTilesUrl: config.terrainTilesUrl,
    terrainExaggeration: config.terrainExaggeration,
  });
  map.once('style.load', () => setProjection(map, projection));

  const live = new LiveTrains(map, new TerrainElevation(map), {
    maxSpeedKmh: config.maxSpeedKmh,
    trailLengthM: 4000,
  });

  void api.stations().then((stations) => {
    for (const station of stations) live.stations.set(station.id, station);
  });

  map.once('load', () => {
    live.attach();
    loading.remove();
  });
  map.on('error', (event) => {
    if (!map.isStyleLoaded()) loading.textContent = `Map failed to load: ${event.error?.message ?? 'unknown error'}`;
  });

  projectionButton.addEventListener('click', () => {
    projection = projection === 'globe' ? 'mercator' : 'globe';
    projectionButton.textContent = projection === 'globe' ? 'Mercator view' : 'Globe view';
    setProjection(map, projection);
  });

  setInterval(() => {
    countPill.textContent = `${live.visibleCount} train${live.visibleCount === 1 ? '' : 's'}`;
  }, 500);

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

function connect(live: LiveTrains): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = config?.wsUrl ?? '/ws';
  const socket = new WebSocket(`${protocol}//${location.host}${wsUrl}`);

  socket.onopen = () => {
    modePill.textContent = 'connected';
  };
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data as string) as ServerMessage;
    if (message.type === 'snapshot') {
      live.setSnapshot({ mode: message.mode, trains: message.trains, nowMs: message.serverNowMs });
    } else {
      live.applyDiff(message);
    }
    modePill.textContent = live.modeLabel;
    modePill.className = `pill mode-${live.modeLabel}`;
  };
  socket.onclose = () => {
    modePill.textContent = 'disconnected — reconnecting…';
    modePill.className = 'pill stale';
    setTimeout(() => connect(live), 1500);
  };
}

boot().catch((error: unknown) => {
  loading.textContent = error instanceof Error ? error.message : String(error);
});
