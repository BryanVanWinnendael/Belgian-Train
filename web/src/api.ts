import type { Disturbance, FeedMode, Health, Station, StationDeparture, TrainDetail, TripGeometry } from '@belgiantrain/shared';

export interface AppConfig {
  mode: FeedMode;
  mapStyleLight: string;
  mapStyleDark: string;
  terrainEnabled: boolean;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
  attribution: string;
  maxSpeedKmh: number;
  wsUrl: string;
  projection: 'mercator' | 'globe';
  startPitch: number;
  allowFlat: boolean;
  minPitch: number;
  mapBounds: [number, number, number, number];
  outsideMode: 'fade' | 'hide' | 'none';
  carLodMinPx: number;
  carWidthM: number;
  carHeightM: number;
  maxCarTrains: number;
  compositionEnabled: boolean;
  compositionFetchMinZoom: number;
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${response.url}`);
  return (await response.json()) as T;
}

export const api = {
  config: () => fetch('/api/config').then((response) => json<AppConfig>(response)),
  stations: () => fetch('/api/stations').then((response) => json<Station[]>(response)),
  health: () => fetch('/api/health').then((response) => json<Health>(response)),
  stationDepartures: (stationId: string) =>
    fetch(`/api/stations/${encodeURIComponent(stationId)}/departures`).then((response) => json<StationDeparture[]>(response)),
  disturbances: () => fetch('/api/disturbances').then((response) => json<Disturbance[]>(response)),
  tripGeometry: (tripId: string, signal?: AbortSignal) =>
    fetch(`/api/trips/${encodeURIComponent(tripId)}/geometry`, { signal }).then((response) => json<TripGeometry>(response)),
  // Trip ids already include the service date (IC2811_20261205).
  train: (tripId: string, options: { window?: boolean; signal?: AbortSignal } = {}) =>
    fetch(`/api/trains/${encodeURIComponent(tripId)}${options.window ? '?window=1' : ''}`, {
      signal: options.signal,
    }).then((response) => json<TrainDetail>(response)),
};
