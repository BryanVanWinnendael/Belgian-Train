import { climbAndDescent, pointAtDistance, terrariumMetres, tilePixel, type TripGeometry } from '@belgiantrain/shared';
import type { Map as MapLibreMap } from 'maplibre-gl';
import type { CabInfo } from './cab.js';
import type { LiveTrains } from './trains.js';

/** Camera shots the ride cycles through, relative to the train's heading (yaw 90 = from its left). */
const SHOTS = [
  { name: 'Above', yaw: 0, pitch: 40, zoom: 18.3 },
  { name: 'Side', yaw: 90, pitch: 72, zoom: 19 },
  { name: 'Behind', yaw: 0, pitch: 76, zoom: 19 },
  { name: 'Side', yaw: -90, pitch: 72, zoom: 19 },
];
const SHOT_MS = 12_000;
/** Last part of each shot spent gliding into the next one. */
const BLEND = 0.25;
const PROFILE_POINTS = 120;
/** DEM zoom: ~100 m pixels, a handful of tiles even for a cross-country trip. */
const DEM_ZOOM = 10;
const PANEL_PX = 190;

/** Heights along the trip, read from the Terrarium DEM tiles the map's terrain uses. */
async function loadProfile(trip: TripGeometry, tilesUrl: string): Promise<number[]> {
  const tiles = new Map<string, Promise<ImageData>>();
  const tile = (x: number, y: number): Promise<ImageData> => {
    const key = `${x}/${y}`;
    let pending = tiles.get(key);
    if (!pending) {
      const url = tilesUrl.replace('{z}', String(DEM_ZOOM)).replace('{x}', String(x)).replace('{y}', String(y));
      pending = fetch(url)
        .then((response) => {
          if (!response.ok) throw new Error(`DEM tile ${key}: ${response.status}`);
          return response.blob();
        })
        .then(createImageBitmap)
        .then((bitmap) => {
          const ctx = new OffscreenCanvas(256, 256).getContext('2d', { willReadFrequently: true })!;
          ctx.drawImage(bitmap, 0, 0);
          return ctx.getImageData(0, 0, 256, 256);
        });
      tiles.set(key, pending);
    }
    return pending;
  };
  return Promise.all(
    Array.from({ length: PROFILE_POINTS }, async (_, i) => {
      const { lon, lat } = pointAtDistance(trip, (trip.lengthM * i) / (PROFILE_POINTS - 1)).point;
      const { x, y, px, py } = tilePixel(lon, lat, DEM_ZOOM);
      const { data } = await tile(x, y);
      const o = (py * 256 + px) * 4;
      return terrariumMetres(data[o]!, data[o + 1]!, data[o + 2]!);
    }),
  );
}

const smoothstep = (t: number): number => t * t * (3 - 2 * t);
const km = (m: number): string => (m / 1000).toFixed(1);
const signed = (m: number): string => `${m >= 0 ? '+' : '−'}${Math.abs(Math.round(m))} m`;

/** Follows a train from outside, slowly circling between shots, with ride progress and height. */
export class RideView {
  readonly root: HTMLDivElement;
  trainId: string | null = null;
  private start = 0;
  private bearing: number | null = null;
  private saved: { zoom: number; pitch: number } | null = null;
  private heights: number[] | null = null;
  private profileFor = '';
  private profileHtml = '';
  private readonly el: Record<string, HTMLElement> = {};

  constructor(
    private readonly map: MapLibreMap,
    private readonly live: LiveTrains,
    private readonly info: (id: string) => CabInfo | null,
    private readonly tilesUrl: string,
    private readonly onExit: () => void,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'ride';
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="ride-top">
        <span class="ride-shot" data-el="shot"></span>
        <button type="button" class="cab-exit" data-el="exit">Leave ride</button>
      </div>
      <div class="ride-panel">
        <div class="ride-head">
          <span class="line-badge" data-el="badge"></span>
          <strong data-el="number"></strong>
          <span class="ride-dest">→ <span data-el="dest"></span></span>
          <span class="ride-speed" data-el="speed"></span>
        </div>
        <div class="ride-next"><span class="cab-label">Next stop</span> <span data-el="next"></span> <span data-el="time"></span></div>
        <div class="ride-row">
          <span class="cab-label">Ride</span>
          <div class="ride-bar" data-el="bar"><i data-el="done"></i></div>
          <span class="ride-num" data-el="progress"></span>
        </div>
        <div class="ride-ends"><span data-el="from"></span><span data-el="to"></span></div>
        <div class="ride-row">
          <span class="cab-label">Height</span>
          <svg class="ride-profile" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true" data-el="profile"></svg>
          <span class="ride-num" data-el="height"></span>
        </div>
        <div class="ride-climb" data-el="climb"></div>
      </div>`;
    for (const node of this.root.querySelectorAll<HTMLElement>('[data-el]')) this.el[node.dataset.el!] = node;
    this.el.exit!.addEventListener('click', () => this.exit());
    document.addEventListener('keydown', (event) => {
      if (this.trainId && event.key === 'Escape') this.exit();
    });
    document.body.append(this.root);
  }

  enter(id: string): void {
    this.saved ??= { zoom: this.map.getZoom(), pitch: this.map.getPitch() };
    this.trainId = id;
    this.live.rideId = id;
    this.bearing = null;
    this.start = performance.now();
    this.map.setPadding({ top: 0, bottom: PANEL_PX, left: 0, right: 0 });
    this.root.hidden = false;
    document.body.classList.add('ride-view');
    requestAnimationFrame(this.loop);
  }

  exit(): void {
    if (!this.trainId) return;
    this.trainId = null;
    this.live.rideId = null;
    this.root.hidden = true;
    document.body.classList.remove('ride-view');
    const saved = this.saved;
    this.saved = null;
    if (saved) this.map.jumpTo({ zoom: saved.zoom, pitch: saved.pitch });
    this.onExit();
  }

  private readonly loop = (stamp: number): void => {
    const id = this.trainId;
    if (!id) return;
    requestAnimationFrame(this.loop);
    const info = this.info(id);
    if (!info) {
      this.exit(); // the train left the feed
      return;
    }
    const pose = this.live.ridePose(id);
    if (pose) {
      if (this.bearing === null) this.bearing = pose.bearing;
      this.bearing += ((((pose.bearing - this.bearing + 540) % 360) - 180) * 0.03);
      const t = Math.max(0, stamp - this.start) / SHOT_MS;
      const index = Math.floor(t) % SHOTS.length;
      const from = SHOTS[index]!;
      const to = SHOTS[(index + 1) % SHOTS.length]!;
      const k = smoothstep(Math.max(0, (t - Math.floor(t) - (1 - BLEND)) / BLEND));
      this.map.jumpTo({
        center: [pose.lon, pose.lat],
        bearing: this.bearing + from.yaw + (((to.yaw - from.yaw + 540) % 360) - 180) * k,
        pitch: from.pitch + (to.pitch - from.pitch) * k,
        zoom: from.zoom + (to.zoom - from.zoom) * k,
      });
      this.set('shot', `Ride along · ${(k < 0.5 ? from : to).name} view`);
      this.renderRide(pose.trip, pose.head);
    }
    this.set('badge', info.badge);
    this.el.badge!.style.background = info.color;
    this.set('number', info.number);
    this.set('dest', info.destination);
    this.set('next', info.atStation ? 'At the platform' : info.nextStop || '—');
    this.set('time', info.atStation ? '' : info.nextTime);
    this.set('speed', `${Math.round(this.live.get(id)?.speedKmh ?? 0)} km/h`);
  };

  private set(key: string, text: string): void {
    if (this.el[key]!.textContent !== text) this.el[key]!.textContent = text;
  }

  private renderRide(trip: TripGeometry, head: number): void {
    const share = Math.max(0, Math.min(1, head / trip.lengthM));
    this.el.done!.style.width = `${(share * 100).toFixed(2)}%`;
    this.set('progress', `${km(share * trip.lengthM)} / ${km(trip.lengthM)} km · ${Math.round(share * 100)}%`);
    const stations = this.live.stations;
    this.set('from', stations.get(trip.sections[0]?.fromStopId ?? '')?.name ?? '');
    this.set('to', stations.get(trip.sections.at(-1)?.toStopId ?? '')?.name ?? '');
    // Stop ticks on the bar, drawn once per trip.
    if (this.el.bar!.dataset.trip !== trip.tripId) {
      this.el.bar!.dataset.trip = trip.tripId;
      for (const tick of this.el.bar!.querySelectorAll('b')) tick.remove();
      for (const section of trip.sections.slice(1)) {
        const tick = document.createElement('b');
        tick.style.left = `${((section.startM / trip.lengthM) * 100).toFixed(2)}%`;
        this.el.bar!.append(tick);
      }
    }
    this.renderHeight(trip, share);
  }

  private renderHeight(trip: TripGeometry, share: number): void {
    if (!this.tilesUrl) {
      this.set('height', 'No height data');
      return;
    }
    if (this.profileFor !== trip.tripId) {
      this.profileFor = trip.tripId;
      this.heights = null;
      this.set('height', 'Loading…');
      this.set('climb', '');
      this.el.profile!.innerHTML = this.profileHtml = '';
      loadProfile(trip, this.tilesUrl).then(
        (heights) => {
          if (this.profileFor === trip.tripId) this.heights = heights;
        },
        () => {
          if (this.profileFor === trip.tripId) this.set('height', 'No height data');
        },
      );
    }
    const heights = this.heights;
    if (!heights) return;
    const low = Math.min(...heights);
    const high = Math.max(...heights);
    // At least 30 m of range so a flat line doesn't look like a mountain.
    const range = Math.max(30, high - low);
    const y = (h: number): number => 23 - ((h - low) / range) * 21;
    if (!this.profileHtml) {
      const line = heights.map((h, i) => `${((i / (heights.length - 1)) * 100).toFixed(2)},${y(h).toFixed(2)}`).join(' L ');
      const { climb, descent } = climbAndDescent(heights);
      this.el.profile!.innerHTML = this.profileHtml = `
        <clipPath id="ride-done"><rect x="0" y="0" height="24" width="0"/></clipPath>
        <path class="area" d="M 0,24 L ${line} L 100,24 Z"/>
        <path class="area done" clip-path="url(#ride-done)" d="M 0,24 L ${line} L 100,24 Z"/>
        <path class="line" d="M ${line}"/>
        <line class="now" x1="0" x2="0" y1="0" y2="24"/>`;
      this.set(
        'climb',
        `↑ ${Math.round(climb)} m climb · ↓ ${Math.round(descent)} m descent · ${signed(heights.at(-1)! - heights[0]!)} start → end · ${Math.round(low)} to ${Math.round(high)} m`,
      );
    }
    // Height here, between the two nearest samples.
    const at = share * (heights.length - 1);
    const i = Math.min(heights.length - 2, Math.floor(at));
    const here = heights[i]! + (heights[i + 1]! - heights[i]!) * (at - i);
    this.el.profile!.querySelector('rect')!.setAttribute('width', (share * 100).toFixed(2));
    const now = this.el.profile!.querySelector('line')!;
    now.setAttribute('x1', (share * 100).toFixed(2));
    now.setAttribute('x2', (share * 100).toFixed(2));
    this.set('height', `${Math.round(here)} m · ${signed(here - heights[0]!)} from start`);
  }
}
