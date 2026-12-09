package main

import (
	"bufio"
	"encoding/json"
	"math"
	"os"
	"sort"
)

// Mirrors scripts/lib/geometry/railGraph.ts. Nodes are flat lat/lon arrays and the adjacency
// is CSR (node i's neighbours are next/weight[start[i]:start[i+1]]), so the Belgian graph
// stays a few MB instead of a slice per node.

const gridCellDeg = 0.01

type railGraph struct {
	lat, lon  []float64
	edgeCount int
	stations  map[string]int
	platforms map[string]map[string]int
	start     []uint32
	next      []uint32
	weight    []float64

	grid       map[[2]int32][]int32
	components []int32
	sizes      []int
	// Dijkstra scratch, reset through `touched` after each run.
	dist    []float64
	prev    []int32
	touched []int32
}

// loadRailGraph reads data/rail-graph.json ({nodes:[[lat,lon]], edges:[[a,b,m]], stations}).
// Returns nil without error when the file is not a graph.
func loadRailGraph(path string) (*railGraph, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var raw struct {
		Nodes    [][2]float64   `json:"nodes"`
		Edges    [][3]float64   `json:"edges"`
		Stations map[string]int `json:"stations"`
		// Platforms is station id -> OSM railway:track_ref -> node on that platform track.
		Platforms map[string]map[string]int `json:"platforms"`
	}
	if err := json.NewDecoder(bufio.NewReaderSize(f, 1<<20)).Decode(&raw); err != nil {
		return nil, err
	}
	if raw.Nodes == nil || raw.Edges == nil {
		return nil, nil
	}
	g := newRailGraph(raw.Nodes, raw.Edges, raw.Stations)
	g.platforms = raw.Platforms
	return g, nil
}

// platformNode is the node on a station's platform track, or -1 when the graph does not know it.
func (g *railGraph) platformNode(stationID, platform string) int {
	if node, ok := g.platforms[stationID][platform]; ok && platform != "" && node >= 0 && node < g.nodeCount() {
		return node
	}
	return -1
}

func newRailGraph(nodes [][2]float64, edges [][3]float64, stations map[string]int) *railGraph {
	n := len(nodes)
	g := &railGraph{lat: make([]float64, n), lon: make([]float64, n), stations: stations, edgeCount: len(edges)}
	if g.stations == nil {
		g.stations = map[string]int{}
	}
	for i, node := range nodes {
		g.lat[i], g.lon[i] = node[0], node[1]
	}
	valid := func(e [3]float64) bool {
		return e[0] >= 0 && e[1] >= 0 && int(e[0]) < n && int(e[1]) < n
	}
	g.start = make([]uint32, n+1)
	for _, e := range edges {
		if valid(e) {
			g.start[int(e[0])+1]++
			g.start[int(e[1])+1]++
		}
	}
	for i := 0; i < n; i++ {
		g.start[i+1] += g.start[i]
	}
	fill := append([]uint32(nil), g.start[:n]...)
	g.next = make([]uint32, g.start[n])
	g.weight = make([]float64, g.start[n])
	for _, e := range edges {
		if !valid(e) {
			continue
		}
		a, b := int(e[0]), int(e[1])
		g.next[fill[a]], g.weight[fill[a]] = uint32(b), e[2]
		fill[a]++
		g.next[fill[b]], g.weight[fill[b]] = uint32(a), e[2]
		fill[b]++
	}
	return g
}

func (g *railGraph) nodeCount() int { return len(g.lat) }

func cellOf(lat, lon float64) [2]int32 {
	return [2]int32{int32(math.Floor(lat / gridCellDeg)), int32(math.Floor(lon / gridCellDeg))}
}

func (g *railGraph) gridIndex() map[[2]int32][]int32 {
	if g.grid == nil {
		g.grid = map[[2]int32][]int32{}
		for i := range g.lat {
			key := cellOf(g.lat[i], g.lon[i])
			g.grid[key] = append(g.grid[key], int32(i))
		}
	}
	return g.grid
}

// nearestNodeInfo is the nearest node and its distance, even beyond any snap threshold.
func (g *railGraph) nearestNodeInfo(lat, lon float64) (int, float64) {
	best, bestDistance := -1, math.Inf(1)
	for i := range g.lat {
		if d := haversine(lat, lon, g.lat[i], g.lon[i]); d < bestDistance {
			best, bestDistance = i, d
		}
	}
	return best, bestDistance
}

// nodesWithin returns every node within radiusM of a point, nearest first.
func (g *railGraph) nodesWithin(lat, lon, radiusM float64) []int {
	grid := g.gridIndex()
	cell := cellOf(lat, lon)
	type hit struct {
		d float64
		i int
	}
	var found []hit
	for dLat := int32(-1); dLat <= 1; dLat++ {
		for dLon := int32(-1); dLon <= 1; dLon++ {
			for _, i := range grid[[2]int32{cell[0] + dLat, cell[1] + dLon}] {
				if d := haversine(lat, lon, g.lat[i], g.lon[i]); d <= radiusM {
					found = append(found, hit{d, int(i)})
				}
			}
		}
	}
	sort.SliceStable(found, func(a, b int) bool { return found[a].d < found[b].d })
	out := make([]int, len(found))
	for k, h := range found {
		out[k] = h.i
	}
	return out
}

// componentsOf labels connected components; used to explain why no path exists.
func (g *railGraph) componentsOf() ([]int32, []int) {
	if g.components != nil {
		return g.components, g.sizes
	}
	n := g.nodeCount()
	component := make([]int32, n)
	for i := range component {
		component[i] = -1
	}
	sizes := []int{}
	var queue []uint32
	for s := 0; s < n; s++ {
		if component[s] != -1 {
			continue
		}
		id := int32(len(sizes))
		size := 0
		queue = append(queue[:0], uint32(s))
		component[s] = id
		for len(queue) > 0 {
			node := queue[len(queue)-1]
			queue = queue[:len(queue)-1]
			size++
			for e := g.start[node]; e < g.start[node+1]; e++ {
				next := g.next[e]
				if component[next] != -1 {
					continue
				}
				component[next] = id
				queue = append(queue, next)
			}
		}
		sizes = append(sizes, size)
	}
	g.components, g.sizes = component, sizes
	return component, sizes
}

type heapItem struct {
	d float64
	n int32
}

// minHeap matches the TypeScript MinHeap exactly, so equal-cost ties resolve the same way.
type minHeap []heapItem

func (h *minHeap) push(item heapItem) {
	*h = append(*h, item)
	items := *h
	i := len(items) - 1
	for i > 0 {
		parent := (i - 1) >> 1
		if items[parent].d <= items[i].d {
			break
		}
		items[parent], items[i] = items[i], items[parent]
		i = parent
	}
}

func (h *minHeap) pop() heapItem {
	items := *h
	top := items[0]
	last := items[len(items)-1]
	items = items[:len(items)-1]
	*h = items
	if len(items) > 0 {
		items[0] = last
		i := 0
		for {
			left := i*2 + 1
			right := left + 1
			smallest := i
			if left < len(items) && items[left].d < items[smallest].d {
				smallest = left
			}
			if right < len(items) && items[right].d < items[smallest].d {
				smallest = right
			}
			if smallest == i {
				break
			}
			items[smallest], items[i] = items[i], items[smallest]
			i = smallest
		}
	}
	return top
}

// shortestPath is multi-source/multi-target Dijkstra; nil when unreachable.
func (g *railGraph) shortestPath(sources, targets []int) []int {
	targetSet := make(map[int]struct{}, len(targets))
	for _, t := range targets {
		targetSet[t] = struct{}{}
	}
	for _, s := range sources {
		if _, ok := targetSet[s]; ok {
			return []int{s}
		}
	}
	n := g.nodeCount()
	if g.dist == nil {
		g.dist = make([]float64, n)
		g.prev = make([]int32, n)
		for i := range g.dist {
			g.dist[i] = math.Inf(1)
			g.prev[i] = -1
		}
	}
	defer func() {
		for _, i := range g.touched {
			g.dist[i] = math.Inf(1)
			g.prev[i] = -1
		}
		g.touched = g.touched[:0]
	}()
	heap := minHeap{}
	for _, s := range sources {
		g.dist[s] = 0
		g.touched = append(g.touched, int32(s))
	}
	for _, s := range sources {
		heap.push(heapItem{0, int32(s)})
	}
	reached := -1
	for len(heap) > 0 {
		item := heap.pop()
		node := item.n
		if item.d > g.dist[node] {
			continue
		}
		if _, ok := targetSet[int(node)]; ok {
			reached = int(node)
			break
		}
		for e := g.start[node]; e < g.start[node+1]; e++ {
			next := g.next[e]
			candidate := item.d + g.weight[e]
			if candidate < g.dist[next] {
				if math.IsInf(g.dist[next], 1) {
					g.touched = append(g.touched, int32(next))
				}
				g.dist[next] = candidate
				g.prev[next] = node
				heap.push(heapItem{candidate, int32(next)})
			}
		}
	}
	if reached < 0 {
		return nil
	}
	var path []int
	for cursor := int32(reached); cursor >= 0; cursor = g.prev[cursor] {
		path = append(path, int(cursor))
	}
	for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
		path[i], path[j] = path[j], path[i]
	}
	return path
}
