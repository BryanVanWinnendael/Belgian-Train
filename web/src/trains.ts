import { PathLayer, ScatterplotLayer, TextLayer } from '@deck.gl/layers';
import { SimpleMeshLayer } from '@deck.gl/mesh-layers';
import type { Layer, PickingInfo } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import { CubeGeometry } from '@luma.gl/engine';
import type { Map as MapLibreMap } from 'maplibre-gl';
import {
  carPlacements,
  headDistanceAt,
  lodFor,
  pointAtDistance,
  trainLengthPx,
  type CompositionSummary,
  type FeedMode,
  type Station,
  type TrainView,
  type TripGeometry,
} from '@belgiantrain/shared';
import { lineRgb, readableText, type Rgb, type Rgba } from './colors.js';
import { api } from './api.js';
import type { TerrainElevation } from './map.js';

type Position = [number, number, number];

interface FrameTrain {
  id: string;
  train: TrainView;
  trip: TripGeometry | null;
  position: Position;
  middle: Pose;
  head: number;
  lengthM: number;
  lengthPx: number;
  bearing: number;
  color: Rgba;
  rgb: Rgb;
  textColor: Rgba;
  label: string;
  delayed: boolean;
  estimated: boolean;
  dotOpacity: number;
  pillOpacity: number;
  carsOpacity: number;
  level: 'L0' | 'L1' | 'L2';
}

interface Pose {
  lon: number;
  lat: number;
  bearing: number;
}

interface CarDatum {
  id: string;
  trainId: string;
  position: Position;
  orientation: [number, number, number];
  scale: [number, number, number];
  color: Rgba;
  opacity: number;
  label: string;
  middle: Position;
  textColor: Rgba;
  background: Rgba;
  train: FrameTrain;
}

export interface TrainSnapshot {
  mode: FeedMode;
  trains: TrainView[];
  nowMs: number;
}

export interface LiveOptions {
  maxSpeedKmh: number;
  carLodMinPx: number;
  carWidthM: number;
  carHeightM: number;
  maxCarTrains: number;
  onTrainClick?: (id: string | null) => void;
  onTrainHover?: (id: string | null) => void;
  onViewport?: (bounds: [number, number, number, number], zoom: number, pitch: number) => void;
}

function delayRgb(delaySec: number): Rgba {
  if (delaySec >= 300) return [230, 76, 60, 255];
  return [232, 162, 28, 255];
}

function polylineSlice(trip: TripGeometry, startM: number, endM: number): Array<[number, number]> {
  const from = Math.max(0, Math.min(startM, trip.lengthM));
  const to = Math.max(from, Math.min(endM, trip.lengthM));
  const points: Array<[number, number]> = [];
  points.push([pointAtDistance(trip, from).point.lon, pointAtDistance(trip, from).point.lat]);
  for (let i = 0; i < trip.points.length; i += 1) {
    const distance = trip.cumulativeM[i] ?? 0;
    if (distance <= from || distance >= to) continue;
    const point = trip.points[i]!;
    points.push([point.lon, point.lat]);
  }
  const end = pointAtDistance(trip, to).point;
  points.push([end.lon, end.lat]);
  return points;
}

/**
 * Keeps WebSocket train state and draws it at the browser's frame rate.
 * One marker per train at low zoom; individual true-scale cars when the
 * projected train is long enough on screen.
 */
export class LiveTrains {
  readonly stations = new Map<string, Station>();
  readonly latest = new Map<string, { lon: number; lat: number; bearing: number }>();
  mode: FeedMode = 'live';
  selectedId: string | null = null;
  filter: ((train: TrainView) => boolean) | null = null;

  private readonly trains = new Map<string, TrainView>();
  private readonly trips = new Map<string, TripGeometry>();
  private readonly pendingTrips = new Map<string, Promise<TripGeometry | null>>();
  /** Trip id → epoch ms before which a failed geometry fetch is not retried. */
  private readonly failedTrips = new Map<string, number>();
  private readonly frameData = new Map<string, FrameTrain>();
  private readonly carMesh = new CubeGeometry();
  private readonly options: LiveOptions;
  private overlay: MapLibreOverlay | null = null;
  private clockOffsetMs = 0;
  private labelsVisible = true;
  private trailsVisible = false;
  private lastFrameAt = 0;
  private fps = 0;
  private levels = { l0: 0, l1: 0, l2: 0 };
  private carCount = 0;
  private pickedTrainThisPointer = false;

  constructor(
    private readonly map: MapLibreMap,
    private readonly elevations: TerrainElevation,
    options: LiveOptions,
  ) {
    this.options = options;
  }

  attach(): void {
    this.overlay = new MapLibreOverlay({
      interleaved: true,
      layers: [],
      onClick: (info: PickingInfo) => {
        const object = info.object as { trainId?: string; id?: string; train?: FrameTrain } | undefined;
        const id = object?.trainId ?? object?.train?.id ?? (object?.id && this.trains.has(object.id) ? object.id : null) ?? null;
        this.pick(id);
      },
    });
    this.map.addControl(this.overlay);
    // A new pointer cancels the pick guard so an empty click always clears.
    this.map.on('mousedown', this.resetPick);
    this.map.on('touchstart', this.resetPick);
    this.map.on('move', this.reportViewport);
    requestAnimationFrame(this.frame);
  }

  private resetPick = (): void => {
    this.pickedTrainThisPointer = false;
  };

  setSnapshot(snapshot: TrainSnapshot): void {
    this.mode = snapshot.mode;
    this.clockOffsetMs = snapshot.nowMs - Date.now();
    this.trains.clear();
    for (const train of snapshot.trains) this.trains.set(train.id, train);
    this.reportViewport();
  }

  applyDiff(message: {
    type: 'diff';
    serverNowMs: number;
    upsert: TrainView[];
    remove: string[];
    positions?: Array<{ id: string; lon: number; lat: number; bearing: number }>;
  }): void {
    this.clockOffsetMs = message.serverNowMs - Date.now();
    for (const id of message.remove) {
      this.trains.delete(id);
      this.latest.delete(id);
      this.frameData.delete(id);
    }
    for (const train of message.upsert) this.trains.set(train.id, train);
    // Position-only updates arrive every tick; mutate in place so the list does not reallocate.
    for (const position of message.positions ?? []) {
      const train = this.trains.get(position.id);
      if (!train) continue;
      train.lon = position.lon;
      train.lat = position.lat;
      train.bearing = position.bearing;
    }
  }

  get count(): number {
    return this.trains.size;
  }

  get visibleCount(): number {
    return this.visibleTrains().filter((train) => !train.cancelled).length;
  }

  get stats(): { fps: number; l0: number; l1: number; l2: number; cars: number } {
    return { fps: Math.round(this.fps), ...this.levels, cars: this.carCount };
  }

  list(): TrainView[] {
    return [...this.trains.values()];
  }

  get(id: string): TrainView | undefined {
    return this.trains.get(id);
  }

  /** True when the current pointer pick landed on a train, so the empty-map clear must not run. */
  get pickedTrain(): boolean {
    return this.pickedTrainThisPointer;
  }

  private pick(id: string | null): void {
    if (id) this.pickedTrainThisPointer = true;
    this.options.onTrainClick?.(id);
  }

  get modeLabel(): FeedMode {
    return this.mode;
  }

  setLabels(visible: boolean): void {
    this.labelsVisible = visible;
  }

  setTrails(visible: boolean): void {
    this.trailsVisible = visible;
  }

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
    return list.filter((train) => train.id === this.selectedId || this.filter!(train));
  }

  private ensureTrip(tripId: string): Promise<TripGeometry | null> {
    const known = this.trips.get(tripId);
    if (!tripId || known) return Promise.resolve(known ?? null);
    const pending = this.pendingTrips.get(tripId);
    if (pending) return pending;
    // frameTrain calls this every frame; without a backoff a 404 becomes 60 requests/s.
    if ((this.failedTrips.get(tripId) ?? 0) > Date.now()) return Promise.resolve(null);
    const request = api
      .tripGeometry(tripId)
      .then((trip) => {
        this.trips.set(trip.tripId, trip);
        this.failedTrips.delete(tripId);
        return trip;
      })
      .catch((error: unknown) => {
        const notFound = error instanceof Error && /\b404\b/.test(error.message);
        this.failedTrips.set(tripId, Date.now() + (notFound ? 60_000 : 5_000));
        return null;
      })
      .finally(() => this.pendingTrips.delete(tripId));
    this.pendingTrips.set(tripId, request);
    return request;
  }

  /** Starts the selected train's geometry fetch at click time instead of on the next frame. */
  selectedTrip(id: string): Promise<TripGeometry | null> {
    const train = this.get(id);
    return train ? this.ensureTrip(train.tripId) : Promise.resolve(null);
  }

  private reportViewport = (): void => {
    if (!this.options.onViewport || !this.map.isStyleLoaded()) return;
    const bounds = this.map.getBounds();
    this.options.onViewport(
      [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()],
      this.map.getZoom(),
      this.map.getPitch(),
    );
  };

  private frameTrain(train: TrainView, now: number): FrameTrain | null {
    const head = headDistanceAt(train, now);
    const composition: CompositionSummary | null = train.composition ?? null;
    const lengthM = composition?.totalLengthM ?? 78;
    const zoom = this.map.getZoom();
    const latForLod = train.lat ?? 50.7;
    const lod = lodFor(lengthM, latForLod, zoom, this.options.carLodMinPx);
    const rgb = lineRgb(train);
    const estimated = composition?.source === 'estimated';
    const alphaScale = estimated ? 0.82 : 1;
    const color: Rgba = [rgb[0], rgb[1], rgb[2], Math.round(255 * alphaScale)];

    // The server sends the head point with every train, so dots and pills need no geometry.
    // Geometry is fetched only when cars or the selected trail actually need the polyline.
    let trip: TripGeometry | null = null;
    let lon = train.lon;
    let lat = train.lat;
    let bearing = train.bearing ?? 0;
    const needsTrip = lod.carsOpacity > 0.02 || (train.id === this.selectedId && this.trailsVisible);
    if (needsTrip || lon === undefined || lat === undefined) {
      void this.ensureTrip(train.tripId);
      trip = this.trips.get(train.tripId) ?? null;
      if (trip) {
        const headPose = pointAtDistance(trip, head);
        lon = headPose.point.lon;
        lat = headPose.point.lat;
        bearing = headPose.bearing;
      }
    }
    if (lon === undefined || lat === undefined) return null;

    let middle = { lon, lat, bearing };
    if (trip) {
      const pose = pointAtDistance(trip, Math.max(0, head - lengthM / 2));
      middle = { lon: pose.point.lon, lat: pose.point.lat, bearing: pose.bearing };
    }
    this.latest.set(train.id, { lon, lat, bearing });

    let frame = this.frameData.get(train.id);
    if (!frame) {
      frame = {
        id: train.id,
        train,
        trip,
        position: [0, 0, 0],
        middle: { lon: 0, lat: 0, bearing: 0 },
        head,
        lengthM,
        lengthPx: 0,
        bearing: 0,
        color,
        rgb,
        textColor: readableText(rgb),
        label: train.label,
        delayed: train.delaySec >= 60,
        estimated,
        dotOpacity: 0,
        pillOpacity: 0,
        carsOpacity: 0,
        level: 'L0',
      };
      this.frameData.set(train.id, frame);
    }
    frame.train = train;
    frame.trip = trip;
    frame.head = head;
    frame.lengthM = lengthM;
    frame.lengthPx = trainLengthPx(lengthM, lat, zoom);
    frame.bearing = bearing;
    frame.color = color;
    frame.rgb = rgb;
    frame.textColor = readableText(rgb);
    frame.label = train.label;
    frame.delayed = train.delaySec >= 60;
    frame.estimated = estimated;
    frame.dotOpacity = lod.dotOpacity;
    frame.pillOpacity = lod.pillOpacity;
    frame.carsOpacity = lod.carsOpacity;
    frame.level = lod.level;
    frame.position = [lon, lat, this.elevations.sample(train.id, { lon, lat }) + 8];
    frame.middle = middle;
    return frame;
  }

  private frame = (): void => {
    requestAnimationFrame(this.frame);
    if (!this.overlay) return;
    const now = this.now();
    const stamp = performance.now();
    if (this.lastFrameAt > 0) {
      const delta = stamp - this.lastFrameAt;
      if (delta > 0) this.fps = this.fps * 0.9 + (1000 / delta) * 0.1;
    }
    this.lastFrameAt = stamp;

    const bounds = this.map.getBounds();
    const frames: FrameTrain[] = [];
    let carTrains = 0;
    for (const train of this.visibleTrains()) {
      if (train.cancelled) continue;
      const frame = this.frameTrain(train, now);
      if (!frame) continue;
      const inside =
        frame.train.id === this.selectedId ||
        (frame.position[0] >= bounds.getWest() &&
          frame.position[0] <= bounds.getEast() &&
          frame.position[1] >= bounds.getSouth() &&
          frame.position[1] <= bounds.getNorth());
      if (!inside) continue;
      frames.push(frame);
    }

    const dots = frames.filter((frame) => frame.dotOpacity > 0.02);
    const pills = this.labelsVisible ? frames.filter((frame) => frame.pillOpacity > 0.02) : [];
    const carData: CarDatum[] = [];
    const carLabels: CarDatum[] = [];
    for (const frame of frames) {
      if (frame.carsOpacity <= 0.02 || !frame.trip) continue;
      if (carTrains >= this.options.maxCarTrains) break;
      carTrains += 1;
      const composition = frame.train.composition;
      const lengths = composition?.units?.length ? composition.units : [frame.lengthM];
      const placements = carPlacements(frame.trip, frame.head, lengths);
      // Headlights: the lead unit is slightly brighter than the rest.
      const carColor: Rgba = [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.carsOpacity * (frame.estimated ? 0.82 : 1))];
      placements.forEach((placement, index) => {
        const datum: CarDatum = {
          id: `${frame.id}-${index}`,
          trainId: frame.id,
          position: [placement.position.lon, placement.position.lat, this.options.carHeightM / 2 + 0.2],
          orientation: [0, 90 - placement.bearing, 0],
          // luma's cube spans -1..1, so each axis scale is half the real dimension.
          scale: [placement.lengthM / 2, this.options.carWidthM / 2, this.options.carHeightM / 2],
          color: index === 0 ? carColor : [Math.max(0, carColor[0] - 7), Math.max(0, carColor[1] - 7), Math.max(0, carColor[2] - 7), carColor[3]],
          opacity: frame.carsOpacity,
          label: frame.label,
          middle: [frame.middle.lon, frame.middle.lat, this.options.carHeightM + 14],
          textColor: frame.textColor,
          background: [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.carsOpacity)],
          train: frame,
        };
        carData.push(datum);
        if (index === 0) carLabels.push(datum);
      });
    }

    this.levels = {
      l0: dots.length,
      l1: pills.length,
      l2: carLabels.length,
    };
    this.carCount = carData.length;

    const selected = frames.find((frame) => frame.id === this.selectedId) ?? null;
    const selectedPath =
      selected && selected.trip && this.trailsVisible
        ? [
            {
              id: selected.id,
              path: polylineSlice(selected.trip, selected.head, selected.trip.lengthM),
              color: [...selected.rgb, 150] as Rgba,
            },
          ]
        : [];

    const layers: Layer[] = [
      new PathLayer<{ id: string; path: Array<[number, number]>; color: Rgba }>({
        id: 'selected-route',
        data: selectedPath,
        getPath: (datum) => datum.path,
        getColor: (datum) => datum.color,
        getWidth: 4,
        widthUnits: 'pixels',
        rounded: true,
        opacity: 0.8,
        parameters: { depthCompare: 'always' },
      }),
      new ScatterplotLayer<FrameTrain>({
        id: 'train-delay-ring',
        data: dots.filter((frame) => frame.delayed),
        getPosition: (frame) => frame.position,
        getRadius: 6,
        radiusUnits: 'pixels',
        filled: false,
        stroked: true,
        getLineColor: (frame) => delayRgb(frame.train.delaySec),
        getLineWidth: 1.5,
        lineWidthUnits: 'pixels',
      }),
      new ScatterplotLayer<FrameTrain>({
        id: 'trains-dot',
        data: dots,
        getPosition: (frame) => frame.position,
        getFillColor: (frame) => [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.dotOpacity)],
        getRadius: (frame) => Math.max(5, Math.min(9, frame.lengthM / 18)),
        radiusUnits: 'pixels',
        stroked: true,
        getLineColor: (frame) => (frame.id === this.selectedId ? [255, 255, 255, 255] : [32, 36, 42, 220]),
        getLineWidth: (frame) => (frame.id === this.selectedId ? 2.5 : 1.5),
        lineWidthUnits: 'pixels',
        pickable: true,
        onClick: (info: PickingInfo) => {
          this.pick((info.object as FrameTrain | undefined)?.id ?? null);
          return true;
        },
        onHover: (info: PickingInfo) => {
          this.options.onTrainHover?.((info.object as FrameTrain | undefined)?.id ?? null);
        },
      }),
      new SimpleMeshLayer<CarDatum>({
        id: 'train-cars',
        data: carData,
        mesh: this.carMesh,
        getPosition: (datum) => datum.position,
        getOrientation: (datum) => datum.orientation,
        getScale: (datum) => datum.scale,
        getColor: (datum) => datum.color,
        pickable: true,
        onClick: (info: PickingInfo) => {
          this.pick((info.object as CarDatum | undefined)?.trainId ?? null);
          return true;
        },
        onHover: (info: PickingInfo) => {
          this.options.onTrainHover?.((info.object as CarDatum | undefined)?.trainId ?? null);
        },
      }),
      new TextLayer<FrameTrain>({
        id: 'train-pills',
        data: pills,
        getPosition: (frame) => [frame.position[0], frame.position[1], frame.position[2] + 18],
        getText: (frame) => frame.label,
        getSize: 13,
        sizeUnits: 'pixels',
        getColor: (frame) => [frame.textColor[0], frame.textColor[1], frame.textColor[2], Math.round(255 * frame.pillOpacity)],
        getBackgroundColor: (frame) => [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.pillOpacity)],
        background: true,
        backgroundPadding: [8, 4],
        backgroundBorderRadius: 7,
        getBorderColor: [255, 255, 255, 255],
        getBorderWidth: 2,
        getTextAnchor: 'middle',
        getAlignmentBaseline: 'center',
        billboard: true,
        fontFamily: 'Inter, system-ui, sans-serif',
        fontWeight: 700,
        pickable: true,
        onClick: (info: PickingInfo) => {
          this.pick((info.object as FrameTrain | undefined)?.id ?? null);
          return true;
        },
        onHover: (info: PickingInfo) => {
          this.options.onTrainHover?.((info.object as FrameTrain | undefined)?.id ?? null);
        },
      }),
      new TextLayer<CarDatum>({
        id: 'train-car-labels',
        data: carLabels,
        getPosition: (datum) => datum.middle,
        getText: (datum) => datum.label,
        getSize: 12,
        sizeUnits: 'pixels',
        getColor: (datum) => [datum.textColor[0], datum.textColor[1], datum.textColor[2], Math.round(255 * datum.opacity)],
        getBackgroundColor: (datum) => datum.background,
        background: true,
        backgroundPadding: [8, 4],
        backgroundBorderRadius: 7,
        getBorderColor: [255, 255, 255, 255],
        getBorderWidth: 2,
        getPixelOffset: [0, -18],
        getTextAnchor: 'middle',
        getAlignmentBaseline: 'center',
        billboard: true,
        fontFamily: 'Inter, system-ui, sans-serif',
        fontWeight: 700,
        pickable: true,
        onClick: (info: PickingInfo) => {
          this.pick((info.object as CarDatum | undefined)?.trainId ?? null);
          return true;
        },
      }),
    ];

    this.overlay.setProps({ layers });
  };
}
