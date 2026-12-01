import { distanceM } from '@belgiantrain/shared';

export type Node = [number, number]; // [lat, lon]
export type Edge = [number, number, number]; // [a, b, metres]

export interface RailGraph {
  nodes: Node[];
  edges: Edge[];
  stations: Record<string, number>; // stop_id -> node index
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

export function nearestNode(nodes: Node[], point: Node, maxDistanceM: number): number | null {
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
  return bestDistance <= maxDistanceM ? best : null;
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
