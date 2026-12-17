import type { Map as MapLibreMap } from 'maplibre-gl';
import type { LiveTrains } from './trains.js';

/** What the cab display shows; main.ts fills it from the train and its stop list. */
export interface CabInfo {
  badge: string;
  number: string;
  color: string;
  destination: string;
  nextStop: string;
  nextTime: string;
  delaySec: number;
  atStation: boolean;
}

const EYE_HEIGHT_M = 3.6;
/** Looking slightly down: with the wide lens this puts the horizon in the upper third of the windscreen. */
const PITCH = 79;
/** Vertical field of view: wider than the map's 37° so the cab shows more of the line. */
const FOV = 60;
const FOV_RANGE: [number, number] = [30, 85];
/** How far the driver can look up/down from straight ahead, in degrees. */
const TILT_RANGE: [number, number] = [-20, 10];
/** Far enough round to look out of the door windows; the cab's back wall is behind that. */
const YAW_MAX = 110;
const MAX_KMH = 200;
const MAX_BAR = 10;

/** A round dial: 240° sweep, ticks and numbers, and a needle turned through `--value` (0..1). */
function dial(max: number, labelStep: number, minorStep: number, unit: string, className: string): string {
  const parts: string[] = [];
  for (let v = 0; v <= max + 1e-9; v += minorStep) {
    const major = Math.abs(v / labelStep - Math.round(v / labelStep)) < 1e-6;
    const a = ((-120 + (240 * v) / max) * Math.PI) / 180;
    const r1 = major ? 37 : 40;
    const [s, c] = [Math.sin(a), -Math.cos(a)];
    parts.push(`<line x1="${50 + s * r1}" y1="${50 + c * r1}" x2="${50 + s * 44}" y2="${50 + c * 44}" class="${major ? 'major' : ''}"/>`);
    if (major) parts.push(`<text x="${50 + s * 29}" y="${50 + c * 29 + 3}">${Math.round(v)}</text>`);
  }
  return `<div class="cab-dial ${className}">
    <svg viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="48" class="bezel"/>
      <path d="M 11.9 72 A 44 44 0 1 1 88.1 72" class="arc"/>
      ${parts.join('')}
      <text x="50" y="70" class="unit">${unit}</text>
      <g class="needle"><path d="M 49 52 L 50 12 L 51 52 Z"/></g>
      <circle cx="50" cy="50" r="4" class="hub"/>
    </svg>
    <span class="cab-readout"></span>
  </div>`;
}

/**
 * The cab's window openings, in vh around the driver: x = 0 is straight ahead and 1° of head
 * turn is 100/FOV vh (so ±54° spans x ±90), y = 0 is the top of the screen when looking ahead.
 * Front: a split windscreen. Each side: a side window, then the door window further back.
 */
const WINDOWS = `
  M -72 7 Q -70 4.5 -66 4.4 L -0.9 4 L -0.9 64 L -76 64 Q -79 64 -78.6 61.8 Z
  M 72 7 Q 70 4.5 66 4.4 L 0.9 4 L 0.9 64 L 76 64 Q 79 64 78.6 61.8 Z
  M 104 10 L 148 9 Q 152 9 152 13 L 152 57 Q 152 60 148 60 L 99 60 Q 96 60 96.5 57 Z
  M -104 10 L -148 9 Q -152 9 -152 13 L -152 57 Q -152 60 -148 60 L -99 60 Q -96 60 -96.5 57 Z
  M 168 12 Q 168 9 171 9 L 197 9 Q 200 9 200 12 L 200 50 Q 200 53 197 53 L 171 53 Q 168 53 168 50 Z
  M -168 12 Q -168 9 -171 9 L -197 9 Q -200 9 -200 12 L -200 50 Q -200 53 -197 53 L -171 53 Q -168 53 -168 50 Z`;

const FRAME_SVG = `<svg class="cab-frame" viewBox="-300 -40 600 180" preserveAspectRatio="none" aria-hidden="true">
  <defs>
    <linearGradient id="cab-wall" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1a1c22"/><stop offset="0.6" stop-color="#121418"/><stop offset="1" stop-color="#08090b"/>
    </linearGradient>
    <linearGradient id="cab-glass" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0" stop-color="#fff" stop-opacity="0.1"/><stop offset="0.35" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <path fill="url(#cab-glass)" d="${WINDOWS}"/>
  <path fill="url(#cab-wall)" fill-rule="evenodd" d="M -300 -40 H 300 V 140 H -300 Z ${WINDOWS}"/>
  <path class="cab-rail" d="M -290 66 H -100 M 100 66 H 290"/>
</svg>`;

export class CabView {
  readonly root: HTMLDivElement;
  trainId: string | null = null;
  private lastHead = 0;
  private lastAt = 0;
  private speedMs = 0;
  private accel = 0;
  private bearing: number | null = null;
  private saved: { maxPitch: number; maxZoom: number; zoom: number; pitch: number; fov: number } | null = null;
  private readonly el: Record<string, HTMLElement> = {};
  /** Head turn left/right and up/down relative to the track ahead, and the lens width. */
  private yaw = 0;
  private tilt = 0;
  private fov = FOV;
  private recentring = false;
  private interiorTransform = '';
  private drag: { x: number; y: number } | null = null;

  constructor(
    private readonly map: MapLibreMap,
    private readonly live: LiveTrains,
    private readonly info: (id: string) => CabInfo | null,
    private readonly onExit: () => void,
  ) {
    this.root = document.createElement('div');
    this.root.className = 'cab';
    this.root.hidden = true;
    this.root.innerHTML = `
      <div class="cab-interior" data-el="interior">
      ${FRAME_SVG}
      <div class="cab-dash">
        <div class="cab-lever" title="Traction / brake lever">
          <span>T</span><span>0</span><span>R</span>
          <i data-el="lever"></i>
        </div>
        ${dial(MAX_KMH, 20, 10, 'km/h', 'cab-speed')}
        <div class="cab-screen">
          <div class="cab-screen-top">
            <span class="line-badge" data-el="badge"></span>
            <strong data-el="number"></strong>
            <span class="cab-clock" data-el="clock"></span>
          </div>
          <span class="cab-label">Next stop</span>
          <div class="cab-next"><span data-el="next"></span><span class="cab-time" data-el="time"></span></div>
          <div class="cab-dest">→ <span data-el="dest"></span> <span class="cab-delay" data-el="delay"></span></div>
        </div>
        ${dial(MAX_BAR, 2, 1, 'bar', 'cab-brake')}
        <div class="cab-panel">
          <span class="cab-panel-title">TBL1+</span>
          <div class="cab-lamps"><i class="on"></i><i data-el="lamp"></i><i></i></div>
          <span class="cab-doors" data-el="doors">Doors</span>
        </div>
      </div>
      </div>
      <div class="cab-top">
        <span class="cab-hint">Drag or <kbd>←</kbd><kbd>→</kbd> to look around · scroll to zoom · <kbd>Esc</kbd> to leave</span>
        <span class="cab-buttons">
          <button type="button" class="cab-exit" data-el="ahead" hidden>Look ahead</button>
          <button type="button" class="cab-exit" data-el="exit">Leave cab</button>
        </span>
      </div>`;
    for (const node of this.root.querySelectorAll<HTMLElement>('[data-el]')) this.el[node.dataset.el!] = node;
    this.el.exit!.addEventListener('click', () => this.exit());
    this.el.ahead!.addEventListener('click', () => (this.recentring = true));
    document.addEventListener('keydown', (event) => {
      if (!this.trainId) return;
      if (event.key === 'Escape') this.exit();
      else if (event.key === 'ArrowLeft') this.look(-15, 0);
      else if (event.key === 'ArrowRight') this.look(15, 0);
      else if (event.key === 'ArrowUp') this.look(0, 3);
      else if (event.key === 'ArrowDown') this.look(0, -3);
      else if (event.key === 'Home') this.recentring = true;
    });
    // Drag to turn your head, like grabbing the cab and the scene; the dashboard stays clickable.
    this.root.addEventListener('pointerdown', (event) => {
      if ((event.target as Element).closest('.cab-dash, .cab-top')) return;
      this.drag = { x: event.clientX, y: event.clientY };
      this.root.setPointerCapture(event.pointerId);
      this.root.classList.add('is-dragging');
    });
    this.root.addEventListener('pointermove', (event) => {
      if (!this.drag) return;
      const degPerPx = this.fov / window.innerHeight;
      this.look(-(event.clientX - this.drag.x) * degPerPx, (event.clientY - this.drag.y) * degPerPx);
      this.drag = { x: event.clientX, y: event.clientY };
    });
    const endDrag = (): void => {
      this.drag = null;
      this.root.classList.remove('is-dragging');
    };
    this.root.addEventListener('pointerup', endDrag);
    this.root.addEventListener('pointercancel', endDrag);
    this.root.addEventListener('dblclick', () => (this.recentring = true));
    this.root.addEventListener(
      'wheel',
      (event) => {
        event.preventDefault();
        this.fov = Math.min(FOV_RANGE[1], Math.max(FOV_RANGE[0], this.fov + event.deltaY * 0.03));
        this.map.setVerticalFieldOfView(this.fov);
      },
      { passive: false },
    );
    document.body.append(this.root);
  }

  private look(yaw: number, tilt: number): void {
    this.recentring = false;
    this.yaw = Math.min(YAW_MAX, Math.max(-YAW_MAX, this.yaw + yaw));
    this.tilt = Math.min(TILT_RANGE[1], Math.max(TILT_RANGE[0], this.tilt + tilt));
  }

  enter(id: string): void {
    this.saved ??= {
      maxPitch: this.map.getMaxPitch(),
      maxZoom: this.map.getMaxZoom(),
      zoom: this.map.getZoom(),
      pitch: this.map.getPitch(),
      fov: this.map.getVerticalFieldOfView(),
    };
    this.yaw = 0;
    this.tilt = 0;
    this.fov = FOV;
    this.map.setVerticalFieldOfView(FOV);
    this.trainId = id;
    this.live.cabId = id;
    this.bearing = null;
    this.lastAt = 0;
    this.speedMs = 0;
    this.accel = 0;
    this.map.setMaxPitch(Math.max(PITCH + TILT_RANGE[1], this.saved.maxPitch));
    this.map.setMaxZoom(24);
    this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    this.root.hidden = false;
    document.body.classList.add('cab-view');
    requestAnimationFrame(this.loop);
  }

  exit(): void {
    if (!this.trainId) return;
    const pose = this.live.cabPose(this.trainId);
    this.trainId = null;
    this.live.cabId = null;
    this.root.hidden = true;
    document.body.classList.remove('cab-view');
    const saved = this.saved;
    this.saved = null;
    if (!saved) return;
    this.map.setMaxPitch(saved.maxPitch);
    this.map.setMaxZoom(saved.maxZoom);
    this.map.setVerticalFieldOfView(saved.fov);
    // Step back out to the zoom and tilt from before, now centred on the train.
    this.map.jumpTo({
      center: pose ? [pose.lon, pose.lat] : this.map.getCenter(),
      zoom: saved.zoom,
      pitch: saved.pitch,
      bearing: pose?.bearing ?? this.map.getBearing(),
    });
    this.onExit();
  }

  private readonly loop = (stamp: number): void => {
    const id = this.trainId;
    if (!id) return;
    requestAnimationFrame(this.loop);
    const pose = this.live.cabPose(id);
    const info = this.info(id);
    if (!info) {
      this.exit(); // the train left the feed
      return;
    }
    if (pose) {
      // Speed and acceleration from how far the head moved, smoothed over about a second.
      if (this.lastAt > 0 && stamp > this.lastAt) {
        const dt = (stamp - this.lastAt) / 1000;
        const speed = Math.max(0, (pose.head - this.lastHead) / dt);
        if (Math.abs(speed - this.speedMs) < 60) {
          const k = Math.min(1, dt * 1.5);
          const next = this.speedMs + (speed - this.speedMs) * k;
          this.accel += ((next - this.speedMs) / dt - this.accel) * k;
          this.speedMs = next;
        }
      }
      this.lastHead = pose.head;
      this.lastAt = stamp;
      // Turn the view through the shortest angle so a bend never spins the camera.
      if (this.bearing === null) this.bearing = pose.bearing;
      const turn = ((pose.bearing - this.bearing + 540) % 360) - 180;
      this.bearing += turn * 0.08;
      if (this.recentring) {
        this.yaw *= 0.85;
        this.tilt *= 0.85;
        if (Math.abs(this.yaw) < 0.2 && Math.abs(this.tilt) < 0.1) {
          this.yaw = this.tilt = 0;
          this.recentring = false;
        }
      }
      this.el.ahead!.hidden = this.yaw === 0 && this.tilt === 0;
      // The cab turns the other way round your head, and grows when zooming in, like the scene.
      const pxPerDeg = window.innerHeight / FOV;
      const transform = `scale(${(FOV / this.fov).toFixed(3)}) translate(${(-this.yaw * pxPerDeg).toFixed(1)}px, ${(this.tilt * pxPerDeg).toFixed(1)}px)`;
      if (this.interiorTransform !== transform) this.el.interior!.style.transform = this.interiorTransform = transform;
      const camera = this.map.calculateCameraOptionsFromCameraLngLatAltRotation(
        [pose.lon, pose.lat],
        pose.ground + EYE_HEIGHT_M,
        this.bearing + this.yaw,
        PITCH + this.tilt,
      );
      this.map.jumpTo(camera);
    }
    this.render(info);
  };

  private render(info: CabInfo): void {
    const kmh = this.speedMs * 3.6;
    // No brake or throttle data in the feed: both follow the estimated acceleration.
    const braking = info.atStation ? 1 : Math.max(0, Math.min(1, -this.accel / 1.0));
    const traction = Math.max(-1, Math.min(1, this.accel / 0.6));
    const bar = info.atStation ? 3.8 : 5 - braking * 1.5;
    const set = (key: string, text: string): void => {
      if (this.el[key]!.textContent !== text) this.el[key]!.textContent = text;
    };
    this.root.style.setProperty('--speed', String(Math.min(1, kmh / MAX_KMH)));
    this.root.style.setProperty('--brake', String(bar / MAX_BAR));
    this.root.style.setProperty('--lever', String(braking > 0.05 ? -braking : traction));
    this.root.querySelector<HTMLElement>('.cab-speed .cab-readout')!.textContent = `${Math.round(kmh)} km/h`;
    this.root.querySelector<HTMLElement>('.cab-brake .cab-readout')!.textContent = `${bar.toFixed(1)} bar`;
    set('badge', info.badge);
    this.el.badge!.style.background = info.color;
    set('number', info.number);
    set('clock', new Date().toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    set('next', info.nextStop || '—');
    set('time', info.nextTime);
    set('dest', info.destination);
    set('delay', info.delaySec >= 60 ? `+${Math.round(info.delaySec / 60)}'` : '');
    this.el.doors!.classList.toggle('on', info.atStation);
    this.el.lamp!.classList.toggle('on', kmh > 1);
  }
}
