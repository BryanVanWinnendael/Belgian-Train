import { PathLayer, TextLayer } from '@deck.gl/layers';
import { MapView, type Layer, type PickingInfo } from '@deck.gl/core';
import { MapLibreOverlay } from '@deck.gl/maplibre';
import type { GeoJSONSource, Map as MapLibreMap, MapLayerMouseEvent } from 'maplibre-gl';
import {
  DOT_MAX_ZOOM,
  carPlacements,
  endCabKinds,
  headDistanceAt,
  lodFor,
  metersPerPixel,
  pointAtDistance,
  pointAtDistanceRaw,
  segmentIndex,
  trainLengthPx,
  type CompositionSummary,
  type FeedMode,
  type Station,
  type TrainView,
  type TripGeometry,
} from '@belgiantrain/shared';
import { lineRgb, readableText, type Rgb, type Rgba } from './colors.js';
import { api } from './api.js';
import { FIRST_CLASS_BANDS, IndexedMeshLayer, TRAIN_MESHES } from './trainMesh.js';
import { FLAT_PITCH, type TerrainElevation } from './map.js';

type Position = [number, number, number];

const CAR_MIN_WIDTH_PX = 6;
/** Zoomed out a real train is a few pixels; its band stays this long so the direction shows. */
const BAND_MIN_PX = 28;

interface FrameTrain {
  id: string;
  train: TrainView;
  trip: TripGeometry | null;
  position: Position;
  middle: Pose;
  head: number;
  lengthM: number;
  lengthPx: number;
  /** Drawn band length: the real length, or at least BAND_MIN_PX on screen when zoomed out. */
  bandM: number;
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
  mesh: keyof typeof TRAIN_MESHES;
  position: Position;
  orientation: [number, number, number];
  scale: [number, number, number];
  color: Rgba;
  /** Has first-class seats: gets the yellow band. */
  first: boolean;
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

function delayRgb(delaySec: number): Rgb {
  return delaySec >= 300 ? [230, 76, 60] : [232, 162, 28];
}

function delayCss(delaySec: number): string {
  return `rgb(${delayRgb(delaySec).join(',')})`;
}

/** Zoomed-in labels: "IC 2133 +7'" plus a delay-coloured border, the same colours as the dot ring. */
function trainLabel(train: TrainView): string {
  return train.delaySec >= 60 ? `${train.label} +${Math.round(train.delaySec / 60)}'` : train.label;
}

function labelBorder(train: TrainView): Rgba {
  return train.delaySec >= 60 ? [...delayRgb(train.delaySec), 255] : [255, 255, 255, 255];
}

/** Flat label angle along the track (deck: degrees counter-clockwise from east), flipped to read upright on screen. */
function uprightAngle(bearing: number, mapBearing: number): number {
  const angle = 90 - bearing;
  const onScreen = ((((angle + mapBearing) % 360) + 540) % 360) - 180;
  return Math.abs(onScreen) > 90 ? angle + 180 : angle;
}

const DOT_SOURCE = 'train-dots';
/** Dots refresh at 4 Hz: at country zoom a train moves well under a pixel in 250 ms. */
const DOT_REFRESH_MS = 250;

function polylineSlice(trip: TripGeometry, startM: number, endM: number): Array<[number, number]> {
  const from = Math.max(0, Math.min(startM, trip.lengthM));
  const to = Math.max(from, Math.min(endM, trip.lengthM));
  const start = pointAtDistanceRaw(trip, from);
  const points: Array<[number, number]> = [[start.lon, start.lat]];
  // Only the vertices strictly between the two ends; found by binary search, not a full scan.
  for (let i = segmentIndex(trip.cumulativeM, from); i < trip.points.length; i += 1) {
    const distance = trip.cumulativeM[i] ?? 0;
    if (distance >= to) break;
    if (distance <= from) continue;
    const point = trip.points[i]!;
    points.push([point.lon, point.lat]);
  }
  const end = pointAtDistanceRaw(trip, to);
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
  /** Train seen from its own cab: its cars are not drawn and its track is always loaded. */
  cabId: string | null = null;
  /** Train in the ride-along view: its track is always loaded, its cars stay visible. */
  rideId: string | null = null;
  filter: ((train: TrainView) => boolean) | null = null;

  /**
   * Driver's eye for the cab view: a point just behind the head, looking at the track
   * `lookAheadM` further on (smooths the bends). Null until the train's track has loaded.
   */
  cabPose(id: string, lookAheadM = 120): { lon: number; lat: number; ground: number; bearing: number; head: number } | null {
    const frame = this.frameData.get(id);
    if (!frame?.trip) return null;
    const eye = pointAtDistance(frame.trip, Math.max(0, frame.head - 3)).point;
    const ahead = pointAtDistance(frame.trip, Math.min(frame.trip.lengthM, frame.head + lookAheadM)).point;
    const toRad = Math.PI / 180;
    const dLon = (ahead.lon - eye.lon) * Math.cos(eye.lat * toRad);
    const dLat = ahead.lat - eye.lat;
    const bearing = dLon === 0 && dLat === 0 ? frame.bearing : Math.atan2(dLon, dLat) / toRad;
    return { lon: eye.lon, lat: eye.lat, ground: frame.position[2] - 8, bearing, head: frame.head };
  }

  /** The middle of the train and its track, for the ride-along camera. Null until the track has loaded. */
  ridePose(id: string): { lon: number; lat: number; bearing: number; head: number; trip: TripGeometry } | null {
    const frame = this.frameData.get(id);
    return frame?.trip ? { ...frame.middle, head: frame.head, trip: frame.trip } : null;
  }

  private readonly trains = new Map<string, TrainView>();
  private readonly trips = new Map<string, TripGeometry>();
  private readonly pendingTrips = new Map<string, Promise<TripGeometry | null>>();
  /** Trip id → epoch ms before which a failed geometry fetch is not retried. */
  private readonly failedTrips = new Map<string, number>();
  private readonly frameData = new Map<string, FrameTrain>();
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
  /** View and selection the layers were last built for, and when; see frame(). */
  private builtKey = '';
  private builtAt = 0;
  private dotsPushedAt = 0;
  private dotsSelectedId: string | null = null;
  private fovy = 0;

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
        // A deck miss must not undo a dot (MapLibre layer) pick from the same click.
        if (!id && this.pickedTrainThisPointer) return;
        this.pick(id);
      },
    });
    this.map.addControl(this.overlay);
    // Dots are a MapLibre circle layer, not a deck ScatterplotLayer: on some browsers
    // (Helium/Chromium 148 ANGLE, Zen) deck's point shader drew most dots nowhere and
    // pinned the rest to screen pixels.
    this.addDotLayers();
    this.map.on('style.load', this.addDotLayers);
    this.map.on('click', 'trains-dot', (event: MapLayerMouseEvent) => {
      const id = event.features?.[0]?.properties?.id as string | undefined;
      if (id) this.pick(id);
    });
    this.map.on('mousemove', 'trains-dot', (event: MapLayerMouseEvent) => {
      this.map.getCanvas().style.cursor = 'pointer';
      this.options.onTrainHover?.((event.features?.[0]?.properties?.id as string | undefined) ?? null);
    });
    this.map.on('mouseleave', 'trains-dot', () => {
      this.map.getCanvas().style.cursor = '';
      this.options.onTrainHover?.(null);
    });
    // A new pointer cancels the pick guard so an empty click always clears.
    this.map.on('mousedown', this.resetPick);
    this.map.on('touchstart', this.resetPick);
    this.map.on('move', this.reportViewport);
    requestAnimationFrame(this.frame);
  }

  private resetPick = (): void => {
    this.pickedTrainThisPointer = false;
  };

  /** Re-run on every style load: the dark-mode switch replaces the style and drops added layers. */
  private addDotLayers = (): void => {
    this.redraw();
    if (this.map.getSource(DOT_SOURCE)) return;
    this.map.addSource(DOT_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    // MapLibre strokes outside circle-radius, deck stroked inside, so radii are minus the stroke.
    // maxzoom hides dots on the exact frame pills take over (lodFor uses the same threshold).
    this.map.addLayer({
      id: 'train-delay-ring',
      type: 'circle',
      source: DOT_SOURCE,
      maxzoom: DOT_MAX_ZOOM,
      filter: ['has', 'delay'],
      paint: { 'circle-radius': 4.5, 'circle-opacity': 0, 'circle-stroke-width': 1.5, 'circle-stroke-color': ['get', 'delay'] },
    });
    this.map.addLayer({
      id: 'trains-dot',
      type: 'circle',
      source: DOT_SOURCE,
      maxzoom: DOT_MAX_ZOOM,
      paint: {
        'circle-color': ['get', 'color'],
        'circle-radius': ['-', ['get', 'radius'], ['case', ['get', 'selected'], 2.5, 1.5]],
        'circle-stroke-width': ['case', ['get', 'selected'], 2.5, 1.5],
        'circle-stroke-color': ['case', ['get', 'selected'], '#ffffff', 'rgba(32,36,42,0.86)'],
      },
    });
    this.dotsPushedAt = 0;
  };

  private pushDots(frames: FrameTrain[]): void {
    const source = this.map.getSource(DOT_SOURCE) as GeoJSONSource | undefined;
    if (!source) return;
    // Station and rail layers are (re)added after ours; keep trains above them.
    const order = this.map.getLayersOrder();
    if (order[order.length - 1] !== 'trains-dot') {
      this.map.moveLayer('train-delay-ring');
      this.map.moveLayer('trains-dot');
    }
    source.setData({
      type: 'FeatureCollection',
      features: frames.map((frame) => ({
        type: 'Feature' as const,
        properties: {
          id: frame.id,
          color: `rgb(${frame.rgb[0]},${frame.rgb[1]},${frame.rgb[2]})`,
          radius: Math.max(5, Math.min(9, frame.lengthM / 18)),
          selected: frame.id === this.selectedId,
          ...(frame.delayed ? { delay: delayCss(frame.train.delaySec) } : {}),
        },
        geometry: { type: 'Point' as const, coordinates: [frame.position[0], frame.position[1]] },
      })),
    });
  }

  setSnapshot(snapshot: TrainSnapshot): void {
    this.mode = snapshot.mode;
    this.clockOffsetMs = snapshot.nowMs - Date.now();
    const previous = new Map(this.trains);
    this.trains.clear();
    for (const train of snapshot.trains) this.setTrain(train, previous.get(train.id));
    this.reportViewport();
  }

  /** A platform change re-routes the trip on the server: drop the cached track so it is re-fetched. */
  private setTrain(train: TrainView, previous: TrainView | undefined): void {
    if (previous && previous.routeVersion !== train.routeVersion) {
      this.trips.delete(train.tripId);
      this.failedTrips.delete(train.tripId);
    }
    this.trains.set(train.id, train);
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
    for (const train of message.upsert) this.setTrain(train, this.trains.get(train.id));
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
    this.redraw();
  }

  setTrails(visible: boolean): void {
    this.trailsVisible = visible;
    this.redraw();
  }

  /** Rebuild the layers on the next frame instead of waiting out the zoomed-out throttle. */
  redraw(): void {
    this.builtAt = 0;
  }

  flyTo(id: string, minZoom = 11): void {
    // `latest` fills once the train is drawn; right after the first snapshot use the server's head.
    const train = this.get(id);
    const position = this.latest.get(id) ?? (train?.lon !== undefined && train.lat !== undefined ? { lon: train.lon, lat: train.lat } : null);
    if (!position) return;
    this.map.easeTo({
      center: [position.lon, position.lat],
      zoom: Math.max(this.map.getZoom(), minZoom),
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

  private frameTrain(train: TrainView, now: number, bounds: { contains(point: [number, number]): boolean }): FrameTrain | null {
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
    // Zoomed out, on-screen trains also get their track so they show as a band along it.
    const onScreenPill = lod.pillOpacity > 0.02 && lon !== undefined && lat !== undefined && bounds.contains([lon, lat]);
    const needsTrip =
      lod.carsOpacity > 0.02 ||
      onScreenPill ||
      train.id === this.cabId ||
      train.id === this.rideId ||
      (train.id === this.selectedId && this.trailsVisible);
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
    // Cars need the track; keep the pill until it arrives instead of drawing nothing.
    if (lod.carsOpacity > 0.02 && !trip) {
      lod.pillOpacity = Math.max(lod.pillOpacity, lod.carsOpacity);
      lod.carsOpacity = 0;
      lod.level = 'L1';
    }

    const lengthPx = trainLengthPx(lengthM, lat, zoom);
    const bandM = lod.level === 'L1' ? lengthM * Math.max(1, BAND_MIN_PX / lengthPx) : lengthM;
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
        bandM: 0,
        bearing: 0,
        color,
        rgb,
        textColor: readableText(rgb),
        label: trainLabel(train),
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
    frame.lengthPx = lengthPx;
    frame.bandM = bandM;
    frame.bearing = bearing;
    frame.color = color;
    frame.rgb = rgb;
    frame.textColor = readableText(rgb);
    frame.label = trainLabel(train);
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

    // Zoomed out a train moves well under a pixel per frame, so rebuilding every layer 60 times a
    // second is wasted work. Rebuild once the fastest train (~45 m/s) could have moved half a
    // pixel, at most every 250 ms; at once on zoom, tilt, rotation or selection changes. Panning
    // needs no rebuild: the layers are in map coordinates and the view is padded below.
    const viewKey = [this.map.getZoom(), this.map.getPitch(), this.map.getBearing(), this.selectedId, this.cabId, this.rideId].join('|');
    const metersPerPx = metersPerPixel(this.map.getCenter().lat, this.map.getZoom());
    const interval = this.cabId || this.rideId ? 0 : Math.min(250, ((0.5 * metersPerPx) / 45) * 1000);
    if (viewKey === this.builtKey && stamp - this.builtAt < interval) return;
    this.builtKey = viewKey;
    this.builtAt = stamp;

    const bounds = this.map.getBounds();
    const padLon = (bounds.getEast() - bounds.getWest()) / 4;
    const padLat = (bounds.getNorth() - bounds.getSouth()) / 4;
    const frames: FrameTrain[] = [];
    const allFrames: FrameTrain[] = [];
    let carTrains = 0;
    for (const train of this.visibleTrains()) {
      if (train.cancelled) continue;
      const frame = this.frameTrain(train, now, bounds);
      if (!frame) continue;
      allFrames.push(frame);
      const inside =
        frame.train.id === this.selectedId ||
        (frame.position[0] >= bounds.getWest() - padLon &&
          frame.position[0] <= bounds.getEast() + padLon &&
          frame.position[1] >= bounds.getSouth() - padLat &&
          frame.position[1] <= bounds.getNorth() + padLat);
      if (!inside) continue;
      frames.push(frame);
    }

    const dots = frames.filter((frame) => frame.dotOpacity > 0.02);
    // Every train, not only on-screen dots: the layer's maxzoom gates visibility, so zooming
    // or panning out never shows a gap while waiting for the next refresh.
    if (stamp - this.dotsPushedAt >= DOT_REFRESH_MS || this.dotsSelectedId !== this.selectedId) {
      this.dotsPushedAt = stamp;
      this.dotsSelectedId = this.selectedId;
      this.pushDots(allFrames);
    }
    const pills = this.labelsVisible ? frames.filter((frame) => frame.pillOpacity > 0.02) : [];
    const carData: CarDatum[] = [];
    const carLabels: CarDatum[] = [];
    // Cars switch on by length (carLodMinPx), when a real 2.9 m width is still under 1 px wide.
    const zoom = this.map.getZoom();
    const center = this.map.getCenter();
    const carWidthM = Math.max(this.options.carWidthM, CAR_MIN_WIDTH_PX * metersPerPixel(center.lat, zoom));
    // 2D: where cars would show, each train is a flat rounded band along its track instead.
    const flat = this.map.getPitch() < FLAT_PITCH;
    const flatTrains: FrameTrain[] = [];
    for (const frame of frames) {
      // The cab view sits inside this train: drawing its own cars would block the windscreen.
      if (frame.carsOpacity <= 0.02 || !frame.trip || frame.id === this.cabId) continue;
      if (carTrains >= this.options.maxCarTrains) break;
      carTrains += 1;
      if (flat) {
        flatTrains.push(frame);
        continue;
      }
      const composition = frame.train.composition;
      const lengths = composition?.units?.length ? composition.units : [frame.lengthM];
      const kinds = composition?.kinds?.length === lengths.length ? composition.kinds : endCabKinds(lengths.length);
      const placements = carPlacements(frame.trip, frame.head, lengths);
      const carColor: Rgba = [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.carsOpacity * (frame.estimated ? 0.82 : 1))];
      placements.forEach((placement, index) => {
        const kind = kinds[index] ?? 'coach';
        const datum: CarDatum = {
          id: `${frame.id}-${index}`,
          trainId: frame.id,
          mesh: kind === 'cabFront' || kind === 'cabRear' ? 'cab' : kind,
          position: [placement.position.lon, placement.position.lat, this.options.carHeightM / 2 + 0.2],
          // Meshes point along +x; a rear cab is the same mesh turned around.
          orientation: [0, 90 - placement.bearing + (kind === 'cabRear' ? 180 : 0), 0],
          // The meshes span -1..1, so each axis scale is half the real dimension.
          scale: [placement.lengthM / 2, carWidthM / 2, this.options.carHeightM / 2],
          color: carColor,
          first: composition?.firstClass?.includes(index) ?? false,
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
      l2: carLabels.length + flatTrains.length,
    };
    this.carCount = carData.length;
    // Zoomed out (pill level), trains whose track has arrived are a thinner band too.
    const bandTrains = flatTrains.concat(
      frames.filter((frame) => frame.level === 'L1' && frame.trip && frame.id !== this.cabId),
    );
    // Casing and band draw the same path: slice each track once per frame, not once per layer.
    const bandPaths = new Map(
      bandTrains.map((frame) => [frame.id, polylineSlice(frame.trip!, frame.head - frame.bandM, frame.head)]),
    );
    const zoomedOut = (frame: FrameTrain): boolean => frame.level === 'L1';
    const bandAlpha = (frame: FrameTrain): number => (zoomedOut(frame) ? 1 : frame.carsOpacity);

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
      // Flat 2D trains: a white (or delay-coloured) casing under a line-coloured band.
      ...[
        { id: 'train-flat-casing', width: 18, thin: 10, color: (frame: FrameTrain): Rgba => labelBorder(frame.train) },
        { id: 'train-flat', width: 13, thin: 6, color: (frame: FrameTrain): Rgba => [...frame.rgb, 255] },
      ].map(
        (band) =>
          new PathLayer<FrameTrain>({
            id: band.id,
            data: bandTrains,
            getPath: (frame) => bandPaths.get(frame.id)!,
            getColor: (frame) => {
              const color = band.color(frame);
              return [color[0], color[1], color[2], Math.round(255 * bandAlpha(frame))];
            },
            getWidth: (frame) => (zoomedOut(frame) ? band.thin : band.width),
            widthUnits: 'pixels',
            rounded: true,
            parameters: { depthCompare: 'always' },
            pickable: true,
            onClick: (info: PickingInfo) => {
              this.pick((info.object as FrameTrain | undefined)?.id ?? null);
              return true;
            },
            onHover: (info: PickingInfo) => {
              this.options.onTrainHover?.((info.object as FrameTrain | undefined)?.id ?? null);
            },
          }),
      ),
      // Front marker: a lighter dash just inside the head, so the direction of travel shows.
      new PathLayer<FrameTrain>({
        id: 'train-flat-front',
        data: bandTrains.filter((frame) => zoomedOut(frame) || frame.lengthPx > 30),
        getPath: (frame) => {
          const metersPerPx = frame.lengthM / frame.lengthPx;
          const [from, to] = zoomedOut(frame) ? [10, 3] : [16, 5];
          return polylineSlice(frame.trip!, frame.head - from * metersPerPx, frame.head - to * metersPerPx);
        },
        getColor: (frame) => [255, 255, 255, Math.round((zoomedOut(frame) ? 190 : 150) * bandAlpha(frame))],
        getWidth: (frame) => (zoomedOut(frame) ? 3 : 6),
        widthUnits: 'pixels',
        rounded: true,
        parameters: { depthCompare: 'always' },
      }),
      new TextLayer<FrameTrain>({
        id: 'train-flat-labels',
        // Only where the label fits inside the band.
        data: flatTrains.filter((frame) => frame.lengthPx > frame.label.length * 7 + 18),
        getPosition: (frame) => [frame.middle.lon, frame.middle.lat, 0],
        getText: (frame) => frame.label,
        getAngle: (frame) => uprightAngle(frame.middle.bearing, this.map.getBearing()),
        getSize: 10,
        sizeUnits: 'pixels',
        getColor: (frame) => [frame.textColor[0], frame.textColor[1], frame.textColor[2], Math.round(255 * frame.carsOpacity)],
        getTextAnchor: 'middle',
        getAlignmentBaseline: 'center',
        billboard: false,
        fontFamily: 'Inter, system-ui, sans-serif',
        fontWeight: 700,
        parameters: { depthCompare: 'always' },
      }),
      // X-ray pass: a faint copy that ignores depth, so cars behind buildings still show.
      // The normal pass below covers it wherever the car is in plain view.
      ...(Object.keys(TRAIN_MESHES) as Array<keyof typeof TRAIN_MESHES>).map(
        (mesh) =>
          new IndexedMeshLayer<CarDatum>({
            id: `train-cars-xray-${mesh}`,
            data: carData.filter((datum) => datum.mesh === mesh),
            mesh: TRAIN_MESHES[mesh],
            getPosition: (datum) => datum.position,
            getOrientation: (datum) => datum.orientation,
            getScale: (datum) => datum.scale,
            getColor: (datum) => datum.color,
            opacity: 0.45,
            parameters: { depthCompare: 'always', depthWriteEnabled: false },
          }),
      ),
      ...(Object.keys(TRAIN_MESHES) as Array<keyof typeof TRAIN_MESHES>).map(
        (mesh) =>
          new IndexedMeshLayer<CarDatum>({
            id: `train-cars-${mesh}`,
            data: carData.filter((datum) => datum.mesh === mesh),
            mesh: TRAIN_MESHES[mesh],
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
      ),
      // First class: the yellow band above the windows, as on the real coaches. Not pickable, so
      // clicks land on the car underneath.
      ...(Object.keys(FIRST_CLASS_BANDS) as Array<keyof typeof FIRST_CLASS_BANDS>).map(
        (mesh) =>
          new IndexedMeshLayer<CarDatum>({
            id: `train-first-class-${mesh}`,
            data: carData.filter((datum) => datum.first && datum.mesh === mesh),
            mesh: FIRST_CLASS_BANDS[mesh],
            getPosition: (datum) => datum.position,
            getOrientation: (datum) => datum.orientation,
            getScale: (datum) => datum.scale,
            getColor: (datum) => [242, 194, 0, datum.color[3]],
          }),
      ),
      new TextLayer<FrameTrain>({
        id: 'train-pills',
        data: pills,
        // With a band under it, the pill sits just above the band's middle instead of on the head.
        getPosition: (frame) => {
          if (!frame.trip) return [frame.position[0], frame.position[1], frame.position[2] + 18];
          const point = pointAtDistanceRaw(frame.trip, Math.max(0, frame.head - frame.bandM / 2));
          return [point.lon, point.lat, frame.position[2] + 18];
        },
        getPixelOffset: (frame) => (frame.trip ? [0, -17] : [0, 0]),
        getText: (frame) => frame.label,
        getSize: 13,
        sizeUnits: 'pixels',
        getColor: (frame) => [frame.textColor[0], frame.textColor[1], frame.textColor[2], Math.round(255 * frame.pillOpacity)],
        getBackgroundColor: (frame) => [frame.rgb[0], frame.rgb[1], frame.rgb[2], Math.round(255 * frame.pillOpacity)],
        background: true,
        backgroundPadding: [8, 4],
        backgroundBorderRadius: 7,
        getBorderColor: (frame) => labelBorder(frame.train),
        getBorderWidth: (frame) => (frame.delayed ? 3 : 2),
        getTextAnchor: 'middle',
        getAlignmentBaseline: 'center',
        billboard: true,
        fontFamily: 'Inter, system-ui, sans-serif',
        fontWeight: 700,
        parameters: { depthCompare: 'always' },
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
        getBorderColor: (datum) => labelBorder(datum.train.train),
        getBorderWidth: (datum) => (datum.train.delayed ? 3 : 2),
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

    // deck's MapLibre bridge doesn't pass the FOV on, so with the cab's wider FOV the
    // cars were drawn with deck's default (~37°) and floated off the track up close.
    const fovy = this.map.getVerticalFieldOfView();
    if (fovy !== this.fovy) {
      this.fovy = fovy;
      // The overlay's props type pins `views` to null, but it does take a 'maplibre' view.
      this.overlay.setProps({ layers, views: new MapView({ id: 'maplibre', fovy }) as never });
    } else {
      this.overlay.setProps({ layers });
    }
  };
}
