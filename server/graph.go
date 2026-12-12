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
	return g.cheapestPath(sources, targets, nil)
}

const (
	keepLeftMinM    = 2.0  // closer than this is the same track
	keepLeftMaxM    = 15.0 // double track is ~4 m apart, four-track lines up to ~12 m
	keepLeftPenalty = 0.25 // extra cost per metre on any track that is not left of the plain route
	keepLeftSwitchM = 150  // fixed cost of moving onto a left track, so short sidings aren't worth it
)

// keepLeft re-routes `path` onto the parallel track to its left wherever there is one. Belgian
// trains run on the left; the plain shortest path puts both directions on the same track.
func (g *railGraph) keepLeft(path, sources, targets []int) []int {
	if len(path) < 2 {
		return path
	}
	// Local metres around the route; flat-earth is fine for 15 m offsets.
	lat0 := g.lat[path[0]] * math.Pi / 180
	kx, ky := 111320*math.Cos(lat0), 110540.0
	xy := func(i int) (float64, float64) { return g.lon[i] * kx, g.lat[i] * ky }
	padLat, padLon := keepLeftMaxM/ky, keepLeftMaxM/kx
	segments := map[[2]int32][]int{} // grid cell -> path segments within keepLeftMaxM of it
	for s := 0; s+1 < len(path); s++ {
		a, b := path[s], path[s+1]
		lo := cellOf(math.Min(g.lat[a], g.lat[b])-padLat, math.Min(g.lon[a], g.lon[b])-padLon)
		hi := cellOf(math.Max(g.lat[a], g.lat[b])+padLat, math.Max(g.lon[a], g.lon[b])+padLon)
		for la := lo[0]; la <= hi[0]; la++ {
			for lo1 := lo[1]; lo1 <= hi[1]; lo1++ {
				key := [2]int32{la, lo1}
				segments[key] = append(segments[key], s)
			}
		}
	}
	grid := g.gridIndex()
	left := map[int32]bool{}
	for cell, segs := range segments {
		for _, i := range grid[cell] {
			px, py := xy(int(i))
			best, offset := math.Inf(1), 0.0
			for _, s := range segs {
				ax, ay := xy(path[s])
				bx, by := xy(path[s+1])
				dx, dy := bx-ax, by-ay
				length2 := dx*dx + dy*dy
				if length2 == 0 {
					continue
				}
				t := math.Max(0, math.Min(1, ((px-ax)*dx+(py-ay)*dy)/length2))
				if d := math.Hypot(px-ax-t*dx, py-ay-t*dy); d < best {
					// Positive cross product: the node is left of the direction of travel.
					best, offset = d, (dx*(py-ay)-dy*(px-ax))/math.Sqrt(length2)
				}
			}
			if offset >= keepLeftMinM && offset <= keepLeftMaxM && best <= offset+1 {
				left[i] = true
			}
		}
	}
	if len(left) == 0 {
		return path
	}
	route := g.cheapestPath(sources, targets, func(from, to int32, m float64) float64 {
		switch {
		case left[from] && left[to]:
			return m
		case left[to]:
			return m*(1+keepLeftPenalty) + keepLeftSwitchM
		default:
			return m * (1 + keepLeftPenalty)
		}
	})
	// Never trade a sane route for a detour.
	if len(route) < 2 || g.pathLengthM(route) > g.pathLengthM(path)*1.1+500 {
		return path
	}
	return route
}

// guessPlatformNode is for stations where OSM has no railway:track_ref: the parallel tracks within
// 60 m are ordered across the station and platform p takes the p-th (wrapping), so trains at
// different platforms don't stack on one node. -1 when p is not a number or there is one track.
func (g *railGraph) guessPlatformNode(station int, platform string) int {
	p := 0
	for _, c := range platform {
		if c < '0' || c > '9' {
			break
		}
		p = p*10 + int(c-'0')
	}
	if p <= 0 {
		return -1
	}
	near := g.nodesWithin(g.lat[station], g.lon[station], 60)
	kx, ky := 111320*math.Cos(g.lat[station]*math.Pi/180), 110540.0
	angle := func(i, j int) float64 { return math.Atan2((g.lat[j]-g.lat[i])*ky, (g.lon[j]-g.lon[i])*kx) }
	// Main track direction; doubled angles so both directions of a track agree.
	var sx, sy float64
	for _, i := range near {
		for e := g.start[i]; e < g.start[i+1]; e++ {
			a := angle(i, int(g.next[e]))
			sx, sy = sx+math.Cos(2*a), sy+math.Sin(2*a)
		}
	}
	axis := math.Atan2(sy, sx) / 2
	type track struct {
		offset, along float64
		node          int
	}
	var tracks []track
	for _, i := range near {
		parallel := g.start[i] < g.start[i+1]
		for e := g.start[i]; e < g.start[i+1]; e++ {
			// Skip crossover and switch nodes: they sit between tracks.
			if d := math.Abs(math.Sin(angle(i, int(g.next[e])) - axis)); d > 0.17 {
				parallel = false
			}
		}
		if parallel {
			x, y := (g.lon[i]-g.lon[station])*kx, (g.lat[i]-g.lat[station])*ky
			tracks = append(tracks, track{-x*math.Sin(axis) + y*math.Cos(axis), math.Abs(x*math.Cos(axis) + y*math.Sin(axis)), i})
		}
	}
	sort.Slice(tracks, func(a, b int) bool { return tracks[a].offset < tracks[b].offset })
	var reps []track // one node per track: the one nearest the station along the line
	for k, t := range tracks {
		switch {
		case k == 0 || t.offset-tracks[k-1].offset > 2.5:
			reps = append(reps, t)
		case t.along < reps[len(reps)-1].along:
			reps[len(reps)-1] = t
		}
	}
	if len(reps) < 2 {
		return -1
	}
	return reps[(p-1)%len(reps)].node
}

func (g *railGraph) pathLengthM(path []int) float64 {
	total := 0.0
	for k := 1; k < len(path); k++ {
		total += haversine(g.lat[path[k-1]], g.lon[path[k-1]], g.lat[path[k]], g.lon[path[k]])
	}
	return total
}

// cheapestPath is shortestPath with edge costs from cost(from, to, metres) when cost is not nil.
func (g *railGraph) cheapestPath(sources, targets []int, cost func(from, to int32, m float64) float64) []int {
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
			w := g.weight[e]
			if cost != nil {
				w = cost(node, int32(next), w)
			}
			candidate := item.d + w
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
