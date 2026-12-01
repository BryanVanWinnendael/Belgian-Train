import { positionAt, type SegmentGeometry, type ServerMessage, type Station, type TrainView } from '@belgiantrain/shared';
import './style.css';

const app = document.querySelector<HTMLDivElement>('#app')!;
app.innerHTML = `
  <header class="topbar">
    <strong>Live Belgian Trains</strong>
    <span id="freshness"></span>
    <span id="status">connecting…</span>
  </header>
  <div class="debug-map"><svg id="map" viewBox="0 0 1000 760" preserveAspectRatio="xMidYMid meet"></svg></div>`;
const svg = document.querySelector<SVGSVGElement>('#map')!;
const status = document.querySelector<HTMLSpanElement>('#status')!;
const freshness = document.querySelector<HTMLSpanElement>('#freshness')!;

const BOUNDS = { minLon: 2.5, maxLon: 6.5, minLat: 49.4, maxLat: 51.7 };
const project = (lon: number, lat: number): [number, number] => [
  ((lon - BOUNDS.minLon) / (BOUNDS.maxLon - BOUNDS.minLon)) * 1000,
  ((BOUNDS.maxLat - lat) / (BOUNDS.maxLat - BOUNDS.minLat)) * 760,
];

const trains = new Map<string, TrainView>();
let stations = new Map<string, Station>();
let clockOffsetMs = 0;
const geometryCache = new Map<string, SegmentGeometry>();

async function loadStations(): Promise<void> {
  const response = await fetch('/api/stations');
  const list = (await response.json()) as Station[];
  stations = new Map(list.map((station) => [station.id, station]));
  const layer = document.querySelector<SVGGElement>('#station-layer');
  if (!layer) return;
  layer.innerHTML = list
    .map((station) => {
      const [x, y] = project(station.lon, station.lat);
      return `<circle cx="${x}" cy="${y}" r="4" fill="#8aa"/><text x="${x + 6}" y="${y - 6}" fill="#8aa" font-size="12">${escapeHtml(station.name)}</text>`;
    })
    .join('');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
}

svg.innerHTML = `
  <rect width="1000" height="760" fill="#111a2e"/>
  <g id="station-layer"></g>
  <g id="train-layer"></g>`;

function render(): void {
  const layer = document.querySelector<SVGGElement>('#train-layer')!;
  const now = Date.now() + clockOffsetMs;
  const circles: string[] = [];
  for (const train of trains.values()) {
    let point: { lon: number; lat: number } | null = null;
    if (train.segment) {
      const geometry = geometryCache.get(train.segment.geomId);
      if (!geometry) {
        // Positions first appear on the next frame while the geometry loads.
        void fetch(`/api/geometry/${encodeURIComponent(train.segment.fromStopId)}/${encodeURIComponent(train.segment.toStopId)}`)
          .then((response) => response.json() as Promise<SegmentGeometry>)
          .then((result) => geometryCache.set(result.id, result))
          .catch(() => undefined);
      }
      if (geometry) point = positionAt(train.segment, geometry, now)?.point ?? null;
    } else if (train.atStopId) {
      const station = stations.get(train.atStopId);
      if (station) point = { lon: station.lon, lat: station.lat };
    }
    if (!point) continue;
    const [x, y] = project(point.lon, point.lat);
    const color = train.cancelled ? '#777' : train.delaySec >= 900 ? '#f44' : train.delaySec >= 300 ? '#fa3' : train.delaySec >= 60 ? '#fd3' : '#4cf';
    circles.push(`<circle cx="${x}" cy="${y}" r="6" fill="${color}"><title>${escapeHtml(train.label)}</title></circle>`);
  }
  layer.innerHTML = circles.join('');
  status.textContent = `${trains.size} trains · ${new Date(now).toLocaleTimeString()}`;
  requestAnimationFrame(render);
}

function connect(): void {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${protocol}//${location.host}/ws`);
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data as string) as ServerMessage;
    clockOffsetMs = message.serverNowMs - Date.now();
    if (message.type === 'snapshot') {
      trains.clear();
      for (const train of message.trains) trains.set(train.id, train);
      status.textContent = `${message.mode} · ${message.trains.length} trains`;
    } else {
      for (const id of message.remove) trains.delete(id);
      for (const train of message.upsert) trains.set(train.id, train);
    }
  };
  socket.onclose = () => {
    status.textContent = 'disconnected — reconnecting…';
    setTimeout(connect, 1000);
  };
}

async function refreshHealth(): Promise<void> {
  try {
    const health = (await (await fetch('/api/health')).json()) as {
      mode: string;
      realtime: { ageSec: number | null; stale: boolean };
    };
    if (health.mode === 'schedule-only') {
      freshness.textContent = 'schedule only';
      freshness.className = 'badge';
    } else {
      freshness.textContent = health.realtime.stale
        ? `real-time STALE (${Math.round(health.realtime.ageSec ?? 0)}s)`
        : `real-time ${Math.round(health.realtime.ageSec ?? 0)}s ago`;
      freshness.className = health.realtime.stale ? 'badge stale' : 'badge';
    }
  } catch {
    freshness.textContent = 'server unreachable';
    freshness.className = 'badge stale';
  }
}

void loadStations();
connect();
requestAnimationFrame(render);
void refreshHealth();
setInterval(() => void refreshHealth(), 5000);
