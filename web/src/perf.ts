/**
 * Browser-side timing for `?perf=1`.
 *
 * Marks are cheap no-ops unless the flag is present. Resource sizes come from the
 * PerformanceResourceTiming entries (transferSize/decodedBodySize), so the panel shows
 * what actually crossed the network, not an estimate.
 */
export interface ResourceSummary {
  count: number;
  transfer: number;
  decoded: number;
}

export interface RequestEntry {
  url: string;
  type: string;
  transfer: number;
  decoded: number;
}

export interface PerfSummary {
  marks: Record<string, number>;
  measures: Record<string, number>;
  resources: Record<string, ResourceSummary>;
  /** The largest individual requests by transfer size. */
  largest: RequestEntry[];
  longTasks: { count: number; totalMs: number };
  firstPaintMs: number;
}

const enabled = new URLSearchParams(location.search).get('perf') === '1';
const marks = new Map<string, number>();
const measures = new Map<string, number>();
const resources = new Map<string, ResourceSummary>();
const requests: RequestEntry[] = [];
const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`;

function largestRequests(limit: number): RequestEntry[] {
  return [...requests].sort((a, b) => b.transfer - a.transfer).slice(0, limit);
}
const longTasks = { count: 0, totalMs: 0 };
const clickSteps = new Set<string>();
let firstPaintMs = 0;
let panel: HTMLDivElement | null = null;
let timer: number | null = null;

function resourceType(url: string): string {
  if (url.includes('/api/')) return 'api';
  if (/\.(png|jpe?g|webp|pbf|pmtiles|mvt)(\?|$)/.test(url)) return 'tiles';
  if (/\.(js|mjs)(\?|$)/.test(url)) return 'script';
  if (/\.css(\?|$)/.test(url)) return 'style';
  if (/\.json(\?|$)/.test(url)) return 'json';
  return 'other';
}

function addResource(url: string, transfer: number, decoded: number): void {
  const type = resourceType(url);
  requests.push({ url: url.replace(location.origin, ''), type, transfer, decoded });
  const summary = resources.get(type) ?? { count: 0, transfer: 0, decoded: 0 };
  summary.count += 1;
  summary.transfer += transfer;
  summary.decoded += decoded;
  resources.set(type, summary);
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
}

function renderPanel(): void {
  if (!panel) return;
  const rows = [...measures.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, ms]) => `${name}: ${Math.round(ms)} ms`);
  const requestRows = [...resources.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, value]) => `${type} ${value.count}× ${kb(value.transfer)} / ${kb(value.decoded)} decoded`);
  // Cache hits have transferSize 0; show the decoded size so they are still visible.
  const largest = largestRequests(5).map(
    (entry) => `${escapeHtml(entry.url.split('?')[0]!.slice(-36))} ${kb(entry.transfer)} / ${kb(entry.decoded)}`,
  );
  panel.innerHTML = [
    '<strong>perf</strong>',
    ...rows,
    `<strong>requests (${requests.length})</strong>`,
    ...requestRows,
    '<strong>largest</strong>',
    ...largest,
    `long tasks: ${longTasks.count} (${Math.round(longTasks.totalMs)} ms)`,
    `first paint: ${Math.round(firstPaintMs)} ms`,
  ].join('<br>');
}

export const perf = {
  enabled,

  mark(name: string): void {
    if (!enabled) return;
    marks.set(name, performance.now());
    performance.mark(name);
  },

  measure(name: string, start: string, end?: string): void {
    if (!enabled) return;
    const from = marks.get(start);
    if (from === undefined) return;
    const to = end ? (marks.get(end) ?? performance.now()) : performance.now();
    measures.set(name, to - from);
    try {
      performance.measure(name, { start: from, end: to });
    } catch {
      // A missing mark must never break the app.
    }
  },

  /** Starts a click measurement; each `clickStep` then records once until the next click. */
  clickStart(): void {
    if (!enabled) return;
    // Drop the previous click's numbers so a step that never fires reads as missing, not stale.
    for (const measure of clickSteps) measures.delete(measure);
    clickSteps.clear();
    this.mark('click-start');
  },

  clickStep(mark: string, measure: string): void {
    if (!enabled || clickSteps.has(measure)) return;
    clickSteps.add(measure);
    this.mark(mark);
    this.measure(measure, 'click-start', mark);
  },

  install(): void {
    if (!enabled) return;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
            addResource(entry.name, entry.transferSize ?? 0, entry.decodedBodySize ?? 0);
          }
        });
        observer.observe({ type: 'resource', buffered: true });
      } catch {
        // Older browsers: the panel simply shows no request rows.
      }
      try {
        const paint = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.name === 'first-contentful-paint') firstPaintMs = entry.startTime;
          }
        });
        paint.observe({ type: 'paint', buffered: true });
      } catch {
        // Ignore.
      }
      try {
        const long = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.count += 1;
            longTasks.totalMs += entry.duration;
          }
        });
        long.observe({ type: 'longtask', buffered: true });
      } catch {
        // Long Task API is not available everywhere.
      }
    }
    panel = document.createElement('div');
    panel.id = 'perf-panel';
    panel.className = 'perf-panel';
    panel.setAttribute('aria-hidden', 'true');
    document.body.appendChild(panel);
    renderPanel();
    timer = window.setInterval(renderPanel, 1000);
  },

  stop(): void {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  },

  summary(): PerfSummary {
    return {
      marks: Object.fromEntries(marks),
      measures: Object.fromEntries(measures),
      resources: Object.fromEntries(resources),
      largest: largestRequests(10),
      longTasks: { ...longTasks },
      firstPaintMs,
    };
  },
};

if (enabled) {
  (window as unknown as { __perf?: typeof perf }).__perf = perf;
}
