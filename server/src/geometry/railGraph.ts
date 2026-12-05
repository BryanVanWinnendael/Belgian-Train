import { distanceM } from '@belgiantrain/shared';

export type Node = [number, number]; // [lat, lon]
export type Edge = [number, number, number]; // [a, b, metres]

export interface RailGraph {
  nodes: Node[];
  edges: Edge[];
  stations: Record<string, number>; // station id -> node index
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

/** Undirected adjacency, built once per graph object and reused by routing and diagnostics. */
const adjacencyCache = new WeakMap<RailGraph, Map<number, Array<[number, number]>>>();

export function adjacencyOf(graph: RailGraph): Map<number, Array<[number, number]>> {
  const cached = adjacencyCache.get(graph);
  if (cached) return cached;
  const adjacency = new Map<number, Array<[number, number]>>();
  const add = (node: number, next: number, weight: number): void => {
    const list = adjacency.get(node);
    if (list) list.push([next, weight]);
    else adjacency.set(node, [[next, weight]]);
  };
  for (const [a, b, weight] of graph.edges) {
    add(a, b, weight);
    add(b, a, weight);
  }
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
  const adjacency = adjacencyOf(graph);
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
      for (const [next] of adjacency.get(node) ?? []) {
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

/** Dijkstra over the undirected rail graph. Returns node indices, or null when unreachable. */
export function shortestPath(graph: RailGraph, from: number, to: number): number[] | null {
  if (from === to) return [from];
  const adjacency = adjacencyOf(graph);
  const distances = new Map<number, number>([[from, 0]]);
  const previous = new Map<number, number>();
  const heap = new MinHeap();
  heap.push([0, from]);
  while (heap.size > 0) {
    const [distance, node] = heap.pop()!;
    if (node === to) break;
    if (distance > (distances.get(node) ?? Number.POSITIVE_INFINITY)) continue;
    for (const [next, weight] of adjacency.get(node) ?? []) {
      const candidate = distance + weight;
      if (candidate < (distances.get(next) ?? Number.POSITIVE_INFINITY)) {
        distances.set(next, candidate);
        previous.set(next, node);
        heap.push([candidate, next]);
      }
    }
  }
  if (!distances.has(to)) return null;
  const path: number[] = [];
  let cursor: number | undefined = to;
  while (cursor !== undefined) {
    path.push(cursor);
    if (cursor === from) break;
    cursor = previous.get(cursor);
  }
  const ordered = path.reverse();
  return ordered[0] === from ? ordered : null;
}
