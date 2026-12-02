import { TripsLayer } from '@deck.gl/geo-layers';
import { ScatterplotLayer } from '@deck.gl/layers';
import type { Layer } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import type { Map as MapLibreMap } from 'maplibre-gl';
import {
  positionAt,
  type FeedMode,
  type GeoPoint,
  type SegmentGeometry,
  type Station,
  type TrainSegment,
  type TrainView,
} from '@belgiantrain/shared';
import { api } from './api.js';
import type { TerrainElevation } from './map.js';

type Rgba = [number, number, number, number];
type Rgb = [number, number, number];
type Position = [number, number, number];

interface TrailDatum {
  id: string;
  path: Array<[number, number]>;
  /** Cumulative metres shifted so the train's current position is time 0. */
  timestamps: number[];
  color: Rgb;
}

interface TrainDatum {
  id: string;
  label: string;
  position: Position;
  color: Rgba;
  approximate: boolean;
}

export interface TrainSnapshot {
  mode: FeedMode;
  trains: TrainView[];
  nowMs: number;
}

export interface LiveOptions {
  maxSpeedKmh: number;
  /** How much of the travelled segment stays visible behind a train, in metres. */
  trailLengthM: number;
  /** Called when a train marker is clicked, or with null when empty space is clicked. */
  onTrainClick?: (id: string | null) => void;
}

const COLORS: Record<'onTime' | 'slight' | 'late' | 'veryLate' | 'cancelled', Rgba> = {
  onTime: [64, 196, 255, 235],
  slight: [255, 204, 76, 235],
  late: [255, 150, 64, 235],
  veryLate: [255, 74, 74, 235],
  cancelled: [150, 158, 170, 200],
};

function colorFor(train: TrainView): Rgba {
  if (train.cancelled) return COLORS.cancelled;
  if (train.delaySec >= 900) return COLORS.veryLate;
  if (train.delaySec >= 300) return COLORS.late;
  if (train.delaySec >= 60) return COLORS.slight;
  return COLORS.onTime;
}

function rgb(color: Rgba): Rgb {
  return [color[0], color[1], color[2]];
}

/**
 * Keeps the WebSocket train state and draws it at the browser's frame rate.
 * The server only sends state changes; interpolation happens locally from the segment timing.
 */
export class LiveTrains {
  readonly stations = new Map<string, Station>();
  readonly latest = new Map<string, { lon: number; lat: number; bearing: number }>();
  mode: FeedMode = 'schedule-only';
  selectedId: string | null = null;
  filter: ((train: TrainView) => boolean) | null = null;

  private readonly trains = new Map<string, TrainView>();
  private readonly geometry = new Map<string, SegmentGeometry>();
  private readonly pendingGeometry = new Set<string>();
  private readonly elevations: TerrainElevation;
  private readonly options: LiveOptions;
  private overlay: MapLibreOverlay | null = null;
  private clockOffsetMs = 0;

  constructor(
    private readonly map: MapLibreMap,
    elevations: TerrainElevation,
    options: LiveOptions,
  ) {
    this.elevations = elevations;
    this.options = options;
  }

  attach(): void {
    this.overlay = new MapLibreOverlay({
      interleaved: true,
      layers: [],
      onClick: (info) => this.options.onTrainClick?.((info.object as TrainDatum | undefined)?.id ?? null),
    });
    this.map.addControl(this.overlay);
    requestAnimationFrame(this.frame);
  }

  setSnapshot(snapshot: TrainSnapshot): void {
    this.mode = snapshot.mode;
    this.clockOffsetMs = snapshot.nowMs - Date.now();
    this.trains.clear();
    for (const train of snapshot.trains) this.trains.set(train.id, train);
  }

  applyDiff(message: { type: 'diff'; serverNowMs: number; upsert: TrainView[]; remove: string[] }): void {
    this.clockOffsetMs = message.serverNowMs - Date.now();
    for (const id of message.remove) {
      this.trains.delete(id);
      this.latest.delete(id);
    }
    for (const train of message.upsert) this.trains.set(train.id, train);
  }

  get count(): number {
    return this.trains.size;
  }

  get visibleCount(): number {
    return this.visibleTrains().length;
  }

  /** Every train, filtered or not, for the searchable list. */
  list(): TrainView[] {
    return [...this.trains.values()];
  }

  get(id: string): TrainView | undefined {
    return this.trains.get(id);
  }

  get modeLabel(): FeedMode {
    return this.mode;
  }

  /** Centres the camera on a train's latest interpolated position. */
  flyTo(id: string): void {
    const position = this.latest.get(id);
    if (!position) return;
    this.map.easeTo({
      center: [position.lon, position.lat],
      zoom: Math.max(this.map.getZoom(), 11),
      duration: 900,
    });
  }

  private now(): number {
    return Date.now() + this.clockOffsetMs;
  }

  private visibleTrains(): TrainView[] {
    const list = [...this.trains.values()];
    if (!this.filter) return list;
    // Keep the selected train on the map even if a filter would hide it.
    return list.filter((train) => train.id === this.selectedId || this.filter!(train));
  }

  private ensureGeometry(segment: TrainSegment): void {
    if (this.geometry.has(segment.geomId) || this.pendingGeometry.has(segment.geomId)) return;
    this.pendingGeometry.add(segment.geomId);
    api
      .geometry(segment.fromStopId, segment.toStopId, {
        shapeId: segment.shapeId ?? null,
        fromDist: segment.fromDist ?? null,
        toDist: segment.toDist ?? null,
      })
      .then((result) => this.geometry.set(result.id, result))
      .catch(() => undefined)
      .finally(() => this.pendingGeometry.delete(segment.geomId));
  }

  private positionOf(train: TrainView, nowMs: number): { point: GeoPoint; bearing: number; progress: number } | null {
    if (train.state === 'MOVING' && train.segment) {
      this.ensureGeometry(train.segment);
      const geometry = this.geometry.get(train.segment.geomId);
      if (!geometry) return null;
      return positionAt(train.segment, geometry, nowMs, this.options.maxSpeedKmh);
    }
    const station = train.atStopId ? this.stations.get(train.atStopId) : undefined;
    if (station) return { point: { lon: station.lon, lat: station.lat }, bearing: 0, progress: 0 };
    return null;
  }

  private frame = (): void => {
    requestAnimationFrame(this.frame);
    const now = this.now();
    const trails: TrailDatum[] = [];
    const points: TrainDatum[] = [];

    for (const train of this.visibleTrains()) {
      const position = this.positionOf(train, now);
      if (!position) continue;
      const color = colorFor(train);
      this.latest.set(train.id, { lon: position.point.lon, lat: position.point.lat, bearing: position.bearing });

      const z = this.elevations.sample(train.id, position.point);
      const approximate = train.segment?.approximate ?? false;
      points.push({
        id: train.id,
        label: train.label,
        position: [position.point.lon, position.point.lat, z + 25],
        color,
        approximate,
      });

      if (train.state === 'MOVING' && train.segment) {
        const geometry = this.geometry.get(train.segment.geomId);
        if (geometry && geometry.lengthM > 0) {
          const distance = position.progress * geometry.lengthM;
          trails.push({
            id: train.id,
            path: geometry.points.map((point) => [point.lon, point.lat]),
            // Shift each trail's clock so the train sits at time 0. A single TripsLayer
            // can then fade every trail correctly without a per-train layer.
            timestamps: geometry.cumulativeM.map((cumulative) => cumulative - distance),
            color: rgb(color),
          });
        }
      }
    }

    if (!this.overlay) return;
    const layers: Layer[] = [
      new TripsLayer<TrailDatum>({
        id: 'train-trails',
        data: trails,
        getPath: (trail) => trail.path,
        getTimestamps: (trail) => trail.timestamps,
        getColor: (trail) => trail.color,
        currentTime: 0,
        trailLength: this.options.trailLengthM,
        fadeTrail: true,
        widthMinPixels: 4,
        opacity: 0.85,
        rounded: true,
        parameters: { depthCompare: 'always' },
      }),
      new ScatterplotLayer<TrainDatum>({
        id: 'train-halos',
        data: points,
        getPosition: (train) => train.position,
        getFillColor: [8, 16, 30, 170],
        getRadius: 9,
        radiusUnits: 'pixels',
      }),
      new ScatterplotLayer<TrainDatum>({
        id: 'trains',
        data: points,
        getPosition: (train) => train.position,
        getFillColor: (train) => train.color,
        getRadius: 6,
        radiusUnits: 'pixels',
        stroked: true,
        getLineColor: (train) => (train.id === this.selectedId ? [255, 255, 255, 255] : [8, 16, 30, 220]),
        getLineWidth: (train) => (train.id === this.selectedId ? 3 : 1.5),
        lineWidthUnits: 'pixels',
        pickable: true,
      }),
    ];
    this.overlay.setProps({ layers });
  };
}
