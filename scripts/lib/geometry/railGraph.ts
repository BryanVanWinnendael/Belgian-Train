import { distanceM } from '@belgiantrain/shared';

export type Node = [number, number]; // [lat, lon]
export type Edge = [number, number, number]; // [a, b, metres]

export interface RailGraph {
  nodes: Node[];
  edges: Edge[];
  stations: Record<string, number>; // station id -> node index
  /** station id -> OSM railway:track_ref (the platform number) -> node on that track */
  platforms?: Record<string, Record<string, number>>;
}

/**
 * For each station, the node of each `railway:track_ref` track nearest the station, within
 * `radiusM`. A track node counts only for the station it is nearest to, so neighbouring
 * stations don't steal each other's platforms.
 */
export function platformNodes(
  nodes: Node[],
  ways: Array<WayGeometry & { tags: Record<string, string> }>,
  stations: Array<{ id: string; lat: number; lon: number }>,
  radiusM = 500,
): Record<string, Record<string, number>> {
  const index = new Map(nodes.map((node, i) => [key(node), i]));
  const best = new Map<string, { node: number; distance: number }>(); // `${station}\n${ref}`
  const pad = radiusM / 60_000; // generous degrees for the coarse prefilter
  for (const way of ways) {
    const ref = way.tags['railway:track_ref']?.trim();
    if (!ref) continue;
    const lats = way.coords.map((c) => c[0]);
    const lons = way.coords.map((c) => c[1]);
    const box = [Math.min(...lats) - pad, Math.max(...lats) + pad, Math.min(...lons) - 2 * pad, Math.max(...lons) + 2 * pad];
    const near = stations.filter((s) => s.lat >= box[0]! && s.lat <= box[1]! && s.lon >= box[2]! && s.lon <= box[3]!);
    for (const station of near) {
      let nearest: Node | null = null;
      let distance = Infinity;
      for (const coord of way.coords) {
        const d = distanceM({ lat: coord[0], lon: coord[1] }, station);
        if (d < distance) [nearest, distance] = [coord, d];
      }
      if (!nearest || distance > radiusM) continue;
      const point = { lat: nearest[0], lon: nearest[1] };
      if (near.some((other) => distanceM(point, other) < distance - 1)) continue;
      const node = index.get(key(nearest));
      const id = `${station.id}\n${ref}`;
      if (node !== undefined && distance < (best.get(id)?.distance ?? Infinity)) best.set(id, { node, distance });
    }
  }
  const out: Record<string, Record<string, number>> = {};
  for (const [id, { node }] of best) {
    const [station, ref] = id.split('\n') as [string, string];
    (out[station] ??= {})[ref] = node;
  }
  return out;
}

export interface WayGeometry {
  coords: Node[];
}

function key(node: Node): string {
  return `${node[0].toFixed(6)},${node[1].toFixed(6)}`;
}

/** Turns a list of way polylines into a deduplicated undirected graph. */
export function graphFromWays(ways: WayGeometry[]): { nodes: Node[]; edges: Edge[] } {
  const index = new Map<string, number>();
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const nodeFor = (point: Node): number => {
    const id = key(point);
    const existing = index.get(id);
    if (existing !== undefined) return existing;
    const next = nodes.length;
    nodes.push(point);
    index.set(id, next);
    return next;
  };
  for (const way of ways) {
    for (let i = 1; i < way.coords.length; i += 1) {
      const a = way.coords[i - 1]!;
      const b = way.coords[i]!;
      const na = nodeFor(a);
      const nb = nodeFor(b);
      if (na === nb) continue;
      edges.push([na, nb, distanceM({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] })]);
    }
  }
  return { nodes, edges };
}

/**
 * Joins near-miss gaps in OSM: two tracks that meet on the ground but not at a shared node leave
 * whole areas (Oostende, Brussel-West, Charleroi-Ouest) as islands, and every train into them fell
 * back to a straight line. A track end (degree 1) is linked to the nearest node of a *different*
 * component within `maxGapM` (Oostende's only link is 32 m), so parallel tracks of one network never
 * get fake crossovers.
 * Returns the number of links added.
 */
export function bridgeGaps(nodes: Node[], edges: Edge[], maxGapM = 50): number {
  const parent = Int32Array.from({ length: nodes.length }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const degree = new Uint32Array(nodes.length);
  for (const [a, b] of edges) {
    degree[a] = degree[a]! + 1;
    degree[b] = degree[b]! + 1;
    parent[find(a)] = find(b);
  }
  const grid = gridFor(nodes);
  let added = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    if (degree[i] !== 1) continue;
    const point = nodes[i]!;
    const latCell = Math.floor(point[0] / GRID_CELL_DEG);
    const lonCell = Math.floor(point[1] / GRID_CELL_DEG);
    let best = -1;
    let bestDistance = maxGapM;
    for (let dLat = -1; dLat <= 1; dLat += 1) {
      for (let dLon = -1; dLon <= 1; dLon += 1) {
        for (const j of grid.get(`${latCell + dLat},${lonCell + dLon}`) ?? []) {
          if (find(j) === find(i)) continue;
          const node = nodes[j]!;
          const d = distanceM({ lat: point[0], lon: point[1] }, { lat: node[0], lon: node[1] });
          if (d <= bestDistance) {
            bestDistance = d;
            best = j;
          }
        }
      }
    }
    if (best < 0) continue;
    edges.push([i, best, bestDistance]);
    parent[find(i)] = find(best);
    added += 1;
  }
  return added;
}

/** Nearest node and its distance, even when it is farther away than any snap threshold. */
export function nearestNodeInfo(nodes: Node[], point: Node): { index: number; distanceM: number } {
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const d = distanceM({ lat: point[0], lon: point[1] }, { lat: node[0], lon: node[1] });
    if (d < bestDistance) {
      bestDistance = d;
      best = i;
    }
  }
  return { index: best, distanceM: bestDistance };
}

// Grid index for snap lookups: a country-wide graph has millions of nodes, so scanning all of
// them per station (or per fixture stop at runtime) is too slow. 0.01° is ~1.1 km.
const GRID_CELL_DEG = 0.01;
const gridCache = new WeakMap<Node[], Map<string, number[]>>();

function gridFor(nodes: Node[]): Map<string, number[]> {
  const cached = gridCache.get(nodes);
  if (cached) return cached;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]!;
    const key = `${Math.floor(node[0] / GRID_CELL_DEG)},${Math.floor(node[1] / GRID_CELL_DEG)}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(i);
    else grid.set(key, [i]);
  }
  gridCache.set(nodes, grid);
  return grid;
}

export function nearestNode(nodes: Node[], point: Node, maxDistanceM: number): number | null {
  if (nodes.length === 0) return null;
  const grid = gridFor(nodes);
  const latCell = Math.floor(point[0] / GRID_CELL_DEG);
  const lonCell = Math.floor(point[1] / GRID_CELL_DEG);
  const maxRing = Math.ceil(maxDistanceM / (GRID_CELL_DEG * 111_000)) + 1;
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let ring = 0; ring <= maxRing; ring += 1) {
    for (let dLat = -ring; dLat <= ring; dLat += 1) {
      for (let dLon = -ring; dLon <= ring; dLon += 1) {
        if (Math.max(Math.abs(dLat), Math.abs(dLon)) !== ring) continue;
        const bucket = grid.get(`${latCell + dLat},${lonCell + dLon}`);
        if (!bucket) continue;
        for (const index of bucket) {
          const node = nodes[index]!;
          const d = distanceM({ lat: point[0], lon: point[1] }, { lat: node[0], lon: node[1] });
          if (d < bestDistance) {
            bestDistance = d;
            best = index;
          }
        }
      }
    }
  }
  return bestDistance <= maxDistanceM && best >= 0 ? best : null;
}

/**
 * Undirected adjacency in CSR form: node i's neighbours are next/weight[start[i] .. start[i+1]).
 * Built once per graph object and reused by routing and diagnostics. Typed arrays instead of a
 * Map of [next, weight] tuples: ~7 MB instead of ~100 MB for the Belgian graph.
 */
interface Adjacency {
  start: Uint32Array;
  next: Uint32Array;
  weight: Float64Array;
}

const adjacencyCache = new WeakMap<RailGraph, Adjacency>();

function adjacencyOf(graph: RailGraph): Adjacency {
  const cached = adjacencyCache.get(graph);
  if (cached) return cached;
  const n = graph.nodes.length;
  const start = new Uint32Array(n + 1);
  for (const [a, b] of graph.edges) {
    start[a + 1]! += 1;
    start[b + 1]! += 1;
  }
  for (let i = 0; i < n; i += 1) start[i + 1]! += start[i]!;
  const fill = start.slice(0, n);
  const next = new Uint32Array(start[n]!);
  const weight = new Float64Array(start[n]!);
  for (const [a, b, metres] of graph.edges) {
    next[fill[a]!] = b;
    weight[fill[a]!++] = metres;
    next[fill[b]!] = a;
    weight[fill[b]!++] = metres;
  }
  const adjacency = { start, next, weight };
  adjacencyCache.set(graph, adjacency);
  return adjacency;
}

export interface GraphComponents {
  /** Component id per node index. */
  component: Int32Array;
  /** Node count per component id. */
  sizes: number[];
}

const componentCache = new WeakMap<RailGraph, GraphComponents>();

/** Connected components of the rail graph, used to explain why no path exists. */
export function componentsOf(graph: RailGraph): GraphComponents {
  const cached = componentCache.get(graph);
  if (cached) return cached;
  const { start: first, next: neighbours } = adjacencyOf(graph);
  const component = new Int32Array(graph.nodes.length).fill(-1);
  const sizes: number[] = [];
  for (let start = 0; start < graph.nodes.length; start += 1) {
    if (component[start] !== -1) continue;
    const id = sizes.length;
    let size = 0;
    const queue = [start];
    component[start] = id;
    while (queue.length > 0) {
      const node = queue.pop()!;
      size += 1;
      for (let e = first[node]!; e < first[node + 1]!; e += 1) {
        const next = neighbours[e]!;
        if (component[next] !== -1) continue;
        component[next] = id;
        queue.push(next);
      }
    }
    sizes.push(size);
  }
  const result = { component, sizes };
  componentCache.set(graph, result);
  return result;
}

class MinHeap {
  private readonly items: Array<[number, number]> = [];

  push(item: [number, number]): void {
    this.items.push(item);
    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent]![0] <= this.items[i]![0]) break;
      [this.items[parent], this.items[i]] = [this.items[i]!, this.items[parent]!];
      i = parent;
    }
  }

  pop(): [number, number] | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last) {
      this.items[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < this.items.length && this.items[left]![0] < this.items[smallest]![0]) smallest = left;
        if (right < this.items.length && this.items[right]![0] < this.items[smallest]![0]) smallest = right;
        if (smallest === i) break;
        [this.items[smallest], this.items[i]] = [this.items[i]!, this.items[smallest]!];
        i = smallest;
      }
    }
    return top;
  }

  get size(): number {
    return this.items.length;
  }
}

/** Every node within `radiusM` of `point` (grid lookup), nearest first. */
export function nodesWithin(nodes: Node[], point: Node, radiusM: number): number[] {
  const grid = gridFor(nodes);
  const latCell = Math.floor(point[0] / GRID_CELL_DEG);
  const lonCell = Math.floor(point[1] / GRID_CELL_DEG);
  const found: Array<[number, number]> = [];
  for (let dLat = -1; dLat <= 1; dLat += 1) {
    for (let dLon = -1; dLon <= 1; dLon += 1) {
      for (const index of grid.get(`${latCell + dLat},${lonCell + dLon}`) ?? []) {
        const node = nodes[index]!;
        const d = distanceM({ lat: point[0], lon: point[1] }, { lat: node[0], lon: node[1] });
        if (d <= radiusM) found.push([d, index]);
      }
    }
  }
  return found.sort((x, y) => x[0] - y[0]).map(([, index]) => index);
}

/**
 * Dijkstra over the undirected rail graph. Returns node indices, or null when unreachable.
 * `from`/`to` may be candidate sets (multi-source/multi-target): a station snapped to the far
 * track of a double-track line would otherwise force a detour to the next crossover and back.
 */
export function shortestPath(
  graph: RailGraph,
  from: number | number[],
  to: number | number[],
  cost?: (from: number, to: number, metres: number) => number,
): number[] | null {
  const sources = Array.isArray(from) ? from : [from];
  const targets = new Set(Array.isArray(to) ? to : [to]);
  const shared = sources.find((node) => targets.has(node));
  if (shared !== undefined) return [shared];
  const adjacency = adjacencyOf(graph);
  const distances = new Map<number, number>(sources.map((node) => [node, 0]));
  const previous = new Map<number, number>();
  const heap = new MinHeap();
  for (const node of sources) heap.push([0, node]);
  let reached: number | undefined;
  while (heap.size > 0) {
    const [distance, node] = heap.pop()!;
    if (distance > (distances.get(node) ?? Number.POSITIVE_INFINITY)) continue;
    if (targets.has(node)) {
      reached = node;
      break;
    }
    if (distance > (distances.get(node) ?? Number.POSITIVE_INFINITY)) continue;
    for (let e = adjacency.start[node]!; e < adjacency.start[node + 1]!; e += 1) {
      const next = adjacency.next[e]!;
      const metres = adjacency.weight[e]!;
      const candidate = distance + (cost ? cost(node, next, metres) : metres);
      if (candidate < (distances.get(next) ?? Number.POSITIVE_INFINITY)) {
        distances.set(next, candidate);
        previous.set(next, node);
        heap.push([candidate, next]);
      }
    }
  }
  if (reached === undefined) return null;
  const path: number[] = [];
  let cursor: number | undefined = reached;
  while (cursor !== undefined) {
    path.push(cursor);
    cursor = previous.get(cursor);
  }
  return path.reverse();
}

const KEEP_LEFT_MIN_M = 2; // closer than this is the same track
const KEEP_LEFT_MAX_M = 15; // double track is ~4 m apart, four-track lines up to ~12 m
const KEEP_LEFT_PENALTY = 0.25; // extra cost per metre on any track not left of the plain route
const KEEP_LEFT_SWITCH_M = 150; // fixed cost of moving onto a left track, so short sidings aren't worth it

/**
 * Re-routes `path` onto the parallel track to its left wherever there is one. Belgian trains run
 * on the left; the plain shortest path puts both directions on the same track.
 * Mirrors keepLeft in server/graph.go.
 */
export function keepLeft(graph: RailGraph, path: number[], sources: number[], targets: number[]): number[] {
  if (path.length < 2) return path;
  const nodes = graph.nodes;
  const kx = 111_320 * Math.cos((nodes[path[0]!]![0] * Math.PI) / 180);
  const ky = 110_540;
  const xy = (i: number): [number, number] => [nodes[i]![1] * kx, nodes[i]![0] * ky];
  const padLat = KEEP_LEFT_MAX_M / ky;
  const padLon = KEEP_LEFT_MAX_M / kx;
  const cell = (deg: number) => Math.floor(deg / GRID_CELL_DEG);
  const segments = new Map<string, number[]>(); // grid cell -> path segments within KEEP_LEFT_MAX_M
  for (let s = 0; s + 1 < path.length; s += 1) {
    const a = nodes[path[s]!]!;
    const b = nodes[path[s + 1]!]!;
    for (let la = cell(Math.min(a[0], b[0]) - padLat); la <= cell(Math.max(a[0], b[0]) + padLat); la += 1) {
      for (let lo = cell(Math.min(a[1], b[1]) - padLon); lo <= cell(Math.max(a[1], b[1]) + padLon); lo += 1) {
        const key = `${la},${lo}`;
        const list = segments.get(key);
        if (list) list.push(s);
        else segments.set(key, [s]);
      }
    }
  }
  const grid = gridFor(nodes);
  const left = new Set<number>();
  for (const [key, segs] of segments) {
    for (const i of grid.get(key) ?? []) {
      const [px, py] = xy(i);
      let best = Infinity;
      let offset = 0;
      for (const s of segs) {
        const [ax, ay] = xy(path[s]!);
        const [bx, by] = xy(path[s + 1]!);
        const dx = bx - ax;
        const dy = by - ay;
        const length2 = dx * dx + dy * dy;
        if (length2 === 0) continue;
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / length2));
        const d = Math.hypot(px - ax - t * dx, py - ay - t * dy);
        if (d < best) {
          // Positive cross product: the node is left of the direction of travel.
          best = d;
          offset = (dx * (py - ay) - dy * (px - ax)) / Math.sqrt(length2);
        }
      }
      if (offset >= KEEP_LEFT_MIN_M && offset <= KEEP_LEFT_MAX_M && best <= offset + 1) left.add(i);
    }
  }
  if (left.size === 0) return path;
  const route = shortestPath(graph, sources, targets, (from, to, metres) => {
    if (left.has(from) && left.has(to)) return metres;
    if (left.has(to)) return metres * (1 + KEEP_LEFT_PENALTY) + KEEP_LEFT_SWITCH_M;
    return metres * (1 + KEEP_LEFT_PENALTY);
  });
  // Never trade a sane route for a detour.
  if (!route || route.length < 2 || pathLengthM(nodes, route) > pathLengthM(nodes, path) * 1.1 + 500) return path;
  return route;
}

function pathLengthM(nodes: Node[], path: number[]): number {
  let total = 0;
  for (let k = 1; k < path.length; k += 1) {
    const a = nodes[path[k - 1]!]!;
    const b = nodes[path[k]!]!;
    total += distanceM({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] });
  }
  return total;
}
