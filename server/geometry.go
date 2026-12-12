package main

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"
)

// Mirrors scripts/lib/geometry/service.ts. Every method expects the caller to hold app.mu,
// except warmTrip and save, which take it themselves.

const snapCandidateM = 30 // parallel tracks at a station are 4–20 m apart

// encodeURIComponent matches JavaScript, so cache keys equal the TS server's.
func encodeURIComponent(s string) string {
	const hex = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			b.WriteByte('%')
			b.WriteByte(hex[c>>4])
			b.WriteByte(hex[c&15])
		}
	}
	return b.String()
}

func geometryID(from, to string) string {
	return encodeURIComponent(from) + "__" + encodeURIComponent(to)
}

type GeometryService struct {
	cfg       *Config
	mu        *sync.Mutex
	schedule  *Schedule
	log, warn func(string, ...any)

	cache       map[string]*SegmentGeometry
	tripCache   map[string]*TripGeometry
	osm         int
	straight    int
	graphFile   string
	cacheFile   string
	graph       *railGraph
	graphLoaded bool
	graphUsed   time.Time
	dirty       bool
	loadMs      float64
	snapWarned  map[string]bool
}

func newGeometryService(cfg *Config, mu *sync.Mutex, schedule *Schedule, log, warn func(string, ...any)) *GeometryService {
	g := &GeometryService{
		cfg: cfg, mu: mu, schedule: schedule, log: log, warn: warn,
		cache:     map[string]*SegmentGeometry{},
		tripCache: map[string]*TripGeometry{},
		graphFile: filepath.Join(cfg.DataDir, "rail-graph.json"),
		cacheFile: geometryCachePath(cfg.DataDir),
	}
	g.logStartup()
	g.loadCache()
	return g
}

func (g *GeometryService) loadCache() {
	data, err := os.ReadFile(g.cacheFile)
	if err != nil {
		return
	}
	started := time.Now()
	segments, err := decodeGeometryCache(data)
	if err != nil {
		g.warn("geometry: could not read %s: %v; segments will be routed again", g.cacheFile, err)
		return
	}
	g.cache = segments
	g.loadMs = math.Round(float64(time.Since(started).Microseconds()) / 1000)
	g.log("geometry: cache loaded (%d segments, %.1f MB, %.0f ms)", len(segments), float64(len(data))/(1024*1024), g.loadMs)
}

// save writes routed segments. Straight lines are not stored: a better graph may fix them.
func (g *GeometryService) save() error {
	g.mu.Lock()
	if !g.dirty {
		g.mu.Unlock()
		return nil
	}
	routed := make([]*SegmentGeometry, 0, len(g.cache))
	for _, s := range g.cache {
		if !s.Approximate && len(s.Points) >= 2 {
			routed = append(routed, s)
		}
	}
	g.dirty = false
	g.mu.Unlock()
	data, err := encodeGeometryCache(routed)
	if err == nil {
		err = writeFileAtomic(g.cacheFile, data)
	}
	if err != nil {
		g.mu.Lock()
		g.dirty = true
		g.mu.Unlock()
	}
	return err
}

func (g *GeometryService) trySave() {
	if err := g.save(); err != nil {
		g.warn("geometry: could not save %s: %v", g.cacheFile, err)
	}
}

func writeFileAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func (g *GeometryService) get(from, to string) *SegmentGeometry {
	id := geometryID(from, to)
	if cached, ok := g.cache[id]; ok {
		return cached
	}
	a, okA := g.schedule.Stations[from]
	b, okB := g.schedule.Stations[to]
	if !okA || !okB {
		// Not cached: the station may still be added by a later vehicle response.
		g.straight++
		return makeGeometry(id, nil, true)
	}
	var geometry *SegmentGeometry
	if g.cfg.GeometryMode == "auto" {
		geometry = g.fromOsm(from, to, a, b, id)
	}
	level := "osm"
	if geometry == nil {
		level = "straight"
		geometry = makeGeometry(id, []GeoPoint{{Lon: a.Lon, Lat: a.Lat}, {Lon: b.Lon, Lat: b.Lat}}, true)
		g.straight++
	} else {
		g.osm++
		g.dirty = true
	}
	g.cache[id] = geometry
	suffix := ""
	if geometry.Approximate {
		suffix = " (approximate straight line)"
	}
	debugf("geometry %s %s -> %s: %d pts, %.1f km%s; totals osm=%d straight=%d", level, from, to, len(geometry.Points), geometry.LengthM/1000, suffix, g.osm, g.straight)
	return geometry
}

// getVia is get, but ending on the given platform tracks when the graph knows them, so two trains
// at different platforms of one station are drawn on different tracks.
func (g *GeometryService) getVia(from, fromPlat, to, toPlat string) *SegmentGeometry {
	base := g.get(from, to)
	if fromPlat == "" && toPlat == "" || base.Approximate {
		return base
	}
	id := geometryID(from, to) + "@" + encodeURIComponent(fromPlat) + "@" + encodeURIComponent(toPlat)
	if cached, ok := g.cache[id]; ok {
		return cached
	}
	geometry := base // also cached under id (but not saved) when no platform track is known
	if graph := g.loadGraph(); graph != nil {
		platformNode := func(stop, platform string) int {
			if n := graph.platformNode(stop, platform); n >= 0 || platform == "" || graph.platforms[stop] != nil {
				return n // a guess could collide with a tagged track
			}
			if n, _ := g.resolveStationNode(graph, stop, g.schedule.Stations[stop]); n >= 0 {
				return graph.guessPlatformNode(n, platform)
			}
			return -1
		}
		fromNode, toNode := platformNode(from, fromPlat), platformNode(to, toPlat)
		if fromNode >= 0 || toNode >= 0 {
			ends := func(node int, stop string) []int {
				if node >= 0 {
					return []int{node}
				}
				if n, _ := g.resolveStationNode(graph, stop, g.schedule.Stations[stop]); n >= 0 {
					return graph.nodesWithin(graph.lat[n], graph.lon[n], snapCandidateM)
				}
				return nil
			}
			sources, targets := ends(fromNode, from), ends(toNode, to)
			path := graph.keepLeft(graph.shortestPath(sources, targets), sources, targets)
			if len(path) >= 2 {
				points := make([]GeoPoint, len(path))
				for k, i := range path {
					points[k] = GeoPoint{Lon: graph.lon[i], Lat: graph.lat[i]}
				}
				// A wrongly tagged track would send the train on a detour; keep the plain route then.
				if routed := makeGeometry(id, points, false); routed.LengthM <= base.LengthM*1.2+1000 {
					geometry = routed
					g.dirty = true
				}
			}
		}
	}
	g.cache[id] = geometry
	return geometry
}

// warmTrip routes every uncached segment of a trip, releasing the lock between segments.
func (g *GeometryService) warmTrip(trip *Trip) {
	for i := 0; i+1 < len(trip.Stops); i++ {
		g.mu.Lock()
		a, b := trip.Stops[i], trip.Stops[i+1]
		g.getVia(a.StopID, a.Platform, b.StopID, b.Platform)
		g.mu.Unlock()
	}
}

func (g *GeometryService) forgetTrip(tripID string) { delete(g.tripCache, tripID) }

// trip is the whole trip as one polyline, concatenated from its segments.
func (g *GeometryService) trip(tripID string) *TripGeometry {
	if cached, ok := g.tripCache[tripID]; ok {
		return cached
	}
	trip := g.schedule.TripsByID[tripID]
	if trip == nil || len(trip.Stops) < 2 {
		return nil
	}
	parts := make([]tripPart, 0, len(trip.Stops)-1)
	for i := 0; i+1 < len(trip.Stops); i++ {
		a, b := trip.Stops[i], trip.Stops[i+1]
		parts = append(parts, tripPart{geometry: g.getVia(a.StopID, a.Platform, b.StopID, b.Platform), from: a.StopID, to: b.StopID})
	}
	result := makeTripGeometry(tripID, parts)
	g.tripCache[tripID] = result
	return result
}

// tripDistanceAtStop is the distance along the trip at a stop index.
func (g *GeometryService) tripDistanceAtStop(tripID string, stopIndex int) float64 {
	trip := g.trip(tripID)
	if trip == nil {
		return 0
	}
	if stopIndex >= 0 && stopIndex < len(trip.Sections) {
		return trip.Sections[stopIndex].StartM
	}
	return trip.LengthM
}

func (g *GeometryService) logStartup() {
	if info, err := os.Stat(g.graphFile); err == nil {
		sizeMb := float64(info.Size()) / (1024 * 1024)
		g.log("geometry: rail graph found (%.1f MB) at %s; loading lazily", sizeMb, g.graphFile)
		if info.Size() < 100_000 {
			g.warn("geometry: rail graph at %s is only %.1f MB and is probably the demo fixture. "+
				"Build a Belgium-wide graph (scripts/build-rail-graph or scripts/osm-pbf-to-rail-json.py) or most segments will be straight lines.", g.graphFile, sizeMb)
		}
	} else {
		g.warn("geometry: RAIL GRAPH MISSING at %s. Every segment will be a straight line. "+
			"Build it with: npm run rail-graph -- --url https://overpass-api.de/api/interpreter", g.graphFile)
	}
	if g.cfg.GeometryMode == "auto" {
		g.log("geometry preference: OSM rail graph -> straight line (approximate)")
	} else {
		g.log("geometry preference: forced straight lines")
	}
}

func (g *GeometryService) fromOsm(from, to string, a, b Station, id string) *SegmentGeometry {
	graph := g.loadGraph()
	if graph == nil {
		return nil
	}
	fromNode, fromDist := g.resolveStationNode(graph, from, a)
	toNode, toDist := g.resolveStationNode(graph, to, b)
	if fromNode < 0 || toNode < 0 {
		g.logSnapFailure(from, fromNode, fromDist)
		g.logSnapFailure(to, toNode, toDist)
		return nil
	}
	// Any track near the snapped node may start/end the route, so a station snapped to the far
	// track of a double-track line doesn't detour to a crossover and back.
	candidates := func(i int) []int { return graph.nodesWithin(graph.lat[i], graph.lon[i], snapCandidateM) }
	sources, targets := candidates(fromNode), candidates(toNode)
	path := graph.keepLeft(graph.shortestPath(sources, targets), sources, targets)
	if len(path) < 2 {
		component, sizes := graph.componentsOf()
		fc, tc := component[fromNode], component[toNode]
		note := ""
		if fc != tc {
			note = " - graph is disconnected between them"
		}
		g.warn("geometry: no rail path %s -> %s; %s is in component %d (%d nodes), %s in component %d (%d nodes)%s",
			from, to, from, fc, sizes[fc], to, tc, sizes[tc], note)
		return nil
	}
	points := make([]GeoPoint, len(path))
	for k, i := range path {
		points[k] = GeoPoint{Lon: graph.lon[i], Lat: graph.lat[i]}
	}
	return makeGeometry(id, points, false)
}

func (g *GeometryService) logSnapFailure(stopID string, node int, distance float64) {
	// Once per stop: border stations (Lille, Aachen, Paris) miss the graph on every route.
	if node >= 0 || g.snapWarned[stopID] {
		return
	}
	if g.snapWarned == nil {
		g.snapWarned = map[string]bool{}
	}
	g.snapWarned[stopID] = true
	name := stopID
	if s, ok := g.schedule.Stations[stopID]; ok {
		name = s.Name
	}
	g.warn("geometry: stop %s (%s) did not snap to the rail graph: nearest node %.0f m > %v m limit", stopID, name, distance, g.cfg.MaxSnapDistanceM)
}

// resolveStationNode returns the node index (or -1) and its distance.
func (g *GeometryService) resolveStationNode(graph *railGraph, stopID string, station Station) (int, float64) {
	if known, ok := graph.stations[stopID]; ok && known >= 0 && known < graph.nodeCount() {
		return known, 0
	}
	index, distance := graph.nearestNodeInfo(station.Lat, station.Lon)
	if index >= 0 && distance <= g.cfg.MaxSnapDistanceM {
		return index, distance
	}
	return -1, distance
}

func (g *GeometryService) loadGraph() *railGraph {
	g.graphUsed = time.Now()
	if g.graphLoaded {
		return g.graph
	}
	g.graphLoaded = true
	if _, err := os.Stat(g.graphFile); err != nil {
		return nil
	}
	graph, err := loadRailGraph(g.graphFile)
	if err != nil {
		g.warn("geometry: could not read rail graph at %s: %v", g.graphFile, err)
		return nil
	}
	g.graph = graph
	// Decoding the graph JSON leaves tens of MB of garbage; hand it back to the OS now.
	debug.FreeOSMemory()
	if graph != nil {
		g.log("geometry: rail graph loaded: %d nodes, %d edges, %d pre-snapped stations", graph.nodeCount(), graph.edgeCount, len(graph.stations))
	}
	return graph
}

// dropIdleGraph frees the rail graph when no segment needed routing for `idle`. Most segments come
// from the geometry cache, so the graph is only needed for new station pairs; it reloads on demand.
func (g *GeometryService) dropIdleGraph(idle time.Duration) {
	g.mu.Lock()
	drop := g.graph != nil && time.Since(g.graphUsed) > idle
	if drop {
		g.graph, g.graphLoaded = nil, false
	}
	g.mu.Unlock()
	if drop {
		debug.FreeOSMemory()
		g.log("geometry: rail graph unloaded after %v unused", idle)
	}
}

func (g *GeometryService) String() string {
	return fmt.Sprintf("osm=%d straight=%d", g.osm, g.straight)
}
