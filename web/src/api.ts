import type { FeedMode, Health, SegmentGeometry, Station, TrainDetail } from '@belgiantrain/shared';

export interface AppConfig {
  mode: FeedMode;
  mapStyleUrl: string;
  terrainTilesUrl: string;
  terrainExaggeration: number;
  railLinesUrl: string;
  buildingTilesUrl: string;
  openRailwayMapStyle: string;
  openRailwayMapTileSize: number;
  attribution: string;
  maxSpeedKmh: number;
  wsUrl: string;
}

async function json<T>(response: Response): Promise<T> {
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${response.url}`);
  return (await response.json()) as T;
}

export const api = {
  config: () => fetch('/api/config').then((response) => json<AppConfig>(response)),
  stations: () => fetch('/api/stations').then((response) => json<Station[]>(response)),
  health: () => fetch('/api/health').then((response) => json<Health>(response)),
  geometry: (
    from: string,
    to: string,
    options: { shapeId?: string | null; fromDist?: number | null; toDist?: number | null } = {},
  ) => {
    const params = new URLSearchParams();
    if (options.shapeId) params.set('shapeId', options.shapeId);
    if (options.fromDist !== null && options.fromDist !== undefined) params.set('fromDist', String(options.fromDist));
    if (options.toDist !== null && options.toDist !== undefined) params.set('toDist', String(options.toDist));
    const query = params.toString();
    return fetch(
      `/api/geometry/${encodeURIComponent(from)}/${encodeURIComponent(to)}${query ? `?${query}` : ''}`,
    ).then((response) => json<SegmentGeometry>(response));
  },
  train: (tripId: string) =>
    fetch(`/api/trains/${encodeURIComponent(tripId)}`).then((response) => json<TrainDetail>(response)),
};
