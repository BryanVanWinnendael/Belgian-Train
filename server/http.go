package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"math"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// REST routes, PMTiles range serving, compression, security headers and static web/dist.

// attribution follows the Belgian Mobility terms (§4: "Source: [PTO Name] – Open Data – [Date of
// dataset update]") and CC BY 4.0 (licence link, and a note that positions are derived, not published).
// MapLibre renders it as HTML.
func attribution(version string) string {
	source := "Source: NMBS-SNCB – Open Data"
	if version != "" {
		source += " – " + version
	}
	return source + ` (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noopener">CC BY 4.0</a>; positions estimated by this app) · iRail API`
}

func writeJSON(w http.ResponseWriter, r *http.Request, status int, v any) {
	data, err := json.Marshal(v)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/json; charset=utf-8")
	h.Add("Vary", "Accept-Encoding")
	// Stations (~360 KB) and trip geometry (~100 KB) would otherwise go out uncompressed.
	if len(data) > 1024 && strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.BestSpeed)
		_, _ = zw.Write(data)
		_ = zw.Close()
		data = buf.Bytes()
		h.Set("Content-Encoding", "gzip")
	}
	h.Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func writeError(w http.ResponseWriter, r *http.Request, status int, message string) {
	writeJSON(w, r, status, map[string]string{"error": message})
}

func notModified(w http.ResponseWriter, r *http.Request, etag string) bool {
	w.Header().Set("ETag", etag)
	if r.Header.Get("If-None-Match") == etag {
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	return false
}

// timedWriter adds Server-Timing and the security headers when the status is written.
type timedWriter struct {
	http.ResponseWriter
	r       *http.Request
	app     *App
	started time.Time
	wrote   bool
}

// API calls slower than this are logged as warnings; every other call only at debug level.
const slowRequestMs = 2000

var patternParam = regexp.MustCompile(`\{([^}.]+)(\.\.\.)?\}`)

func routeName(pattern string) string {
	if _, p, ok := strings.Cut(pattern, " "); ok {
		pattern = p
	}
	if pattern == "" || pattern == "/" {
		return "unmatched"
	}
	return patternParam.ReplaceAllString(pattern, ":$1")
}

func (t *timedWriter) WriteHeader(status int) {
	if !t.wrote {
		t.wrote = true
		h := t.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		if strings.HasPrefix(t.r.URL.Path, "/api/") {
			ms := msSince(t.started)
			t.app.perf.recordRest(routeName(t.r.Pattern), ms)
			h.Set("Server-Timing", fmt.Sprintf("app;dur=%.1f", ms))
			switch {
			case status >= 500:
				warnf("http: %s %s -> %d (%.0f ms)", t.r.Method, t.r.URL.RequestURI(), status, ms)
			case ms >= slowRequestMs:
				warnf("http: slow %s %s -> %d (%.0f ms)", t.r.Method, t.r.URL.RequestURI(), status, ms)
			default:
				debugf("http: %s %s -> %d (%.0f ms)", t.r.Method, t.r.URL.RequestURI(), status, ms)
			}
		}
	}
	t.ResponseWriter.WriteHeader(status)
}

func (t *timedWriter) Write(b []byte) (int, error) {
	if !t.wrote {
		t.WriteHeader(http.StatusOK)
	}
	return t.ResponseWriter.Write(b)
}

func (a *App) middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/ws" {
			next.ServeHTTP(w, r) // the upgrade needs the raw writer
			return
		}
		next.ServeHTTP(&timedWriter{ResponseWriter: w, r: r, app: a, started: time.Now()}, r)
	})
}

func (a *App) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/stations", a.stations)
	mux.HandleFunc("GET /api/stations/{id}/departures", a.stationDepartures)
	mux.HandleFunc("GET /api/trips/{tripId}/geometry", a.tripGeometry)
	mux.HandleFunc("GET /api/geometry/{from}/{to}", a.segmentGeometry)
	mux.HandleFunc("GET /api/trains/{tripId}", a.train)
	mux.HandleFunc("GET /api/disturbances", a.disturbanceList)
	mux.HandleFunc("GET /api/health", a.health)
	mux.HandleFunc("GET /api/config", a.config)
	// PMTiles only for the large offline datasets; range requests keep tile reads small.
	mux.Handle("GET /api/rail-lines.pmtiles", a.pmtiles("rail-lines.pmtiles"))
	mux.Handle("GET /api/buildings.pmtiles", a.pmtiles("buildings.pmtiles"))
	mux.Handle("GET /api/buildings", a.pmtiles("buildings.pmtiles"))
	// Tiny dev fixtures still work; a multi-megabyte GeoJSON request is rejected.
	mux.Handle("GET /api/rail-lines", a.smallGeoJSON("rail-lines.geojson", 2*1024*1024))
	mux.Handle("GET /api/buildings.geojson", a.smallGeoJSON("buildings.geojson", 5*1024*1024))
	mux.HandleFunc("GET /ws", a.hub.serveWS)
	mux.HandleFunc("/", a.static)
	return a.middleware(mux)
}

func (a *App) stations(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	// Vehicles can add stations the list lacked; the count changes the ETag.
	etag := fmt.Sprintf(`W/"stations-%d"`, len(a.schedule.Stations))
	out := make([]stationWithImportance, 0, len(a.schedule.stationOrder))
	for _, id := range a.schedule.stationOrder {
		out = append(out, stationWithImportance{Station: a.schedule.Stations[id], Importance: a.feed.importanceOf(id)})
	}
	a.mu.Unlock()
	w.Header().Set("Cache-Control", "public, max-age=3600")
	if notModified(w, r, etag) {
		return
	}
	writeJSON(w, r, http.StatusOK, out)
}

func (a *App) stationDepartures(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	a.mu.Lock()
	_, known := a.schedule.Stations[id]
	var out []StationDeparture
	if known {
		out = a.engine.departures(id, a.clock())
	}
	a.mu.Unlock()
	if !known {
		writeError(w, r, http.StatusNotFound, "Unknown station")
		return
	}
	w.Header().Set("Cache-Control", "private, max-age=15")
	writeJSON(w, r, http.StatusOK, out)
}

func (a *App) tripGeometry(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripId")
	a.mu.Lock()
	_, known := a.schedule.TripsByID[tripID]
	var trip *TripGeometry
	if known {
		trip = a.geometry.trip(tripID)
	}
	a.mu.Unlock()
	if !known {
		writeError(w, r, http.StatusNotFound, "Unknown trip")
		return
	}
	if trip == nil {
		writeError(w, r, http.StatusNotFound, "No geometry for this trip")
		return
	}
	// A diverted train gets a new stop list, so the polyline is not immutable.
	w.Header().Set("Cache-Control", "public, max-age=300")
	if notModified(w, r, fmt.Sprintf(`W/"%s-%d-%d"`, tripID, int64(jsRound(trip.LengthM)), len(trip.Points))) {
		return
	}
	writeJSON(w, r, http.StatusOK, roundedTrip(trip))
}

// roundedTrip trims the float32-derived coordinates (printed with 17 digits) to 6 decimals,
// about 10 cm, and distances to 0.1 m: the same track at ~40% of the bytes to send and parse.
func roundedTrip(trip *TripGeometry) *TripGeometry {
	out := *trip
	out.Points = make([]GeoPoint, len(trip.Points))
	for i, p := range trip.Points {
		out.Points[i] = GeoPoint{Lon: math.Round(p.Lon*1e6) / 1e6, Lat: math.Round(p.Lat*1e6) / 1e6}
	}
	out.CumulativeM = make([]float64, len(trip.CumulativeM))
	for i, m := range trip.CumulativeM {
		out.CumulativeM[i] = math.Round(m*10) / 10
	}
	return &out
}

func (a *App) segmentGeometry(w http.ResponseWriter, r *http.Request) {
	from, to := r.PathValue("from"), r.PathValue("to")
	a.mu.Lock()
	_, okA := a.schedule.Stations[from]
	_, okB := a.schedule.Stations[to]
	var g *SegmentGeometry
	if okA && okB {
		g = a.geometry.get(from, to)
	}
	a.mu.Unlock()
	if g == nil {
		writeError(w, r, http.StatusNotFound, "Unknown station")
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=86400")
	writeJSON(w, r, http.StatusOK, g)
}

func (a *App) train(w http.ResponseWriter, r *http.Request) {
	tripID := r.PathValue("tripId")
	a.mu.Lock()
	_, known := a.schedule.TripsByID[tripID]
	a.mu.Unlock()
	if !known {
		writeError(w, r, http.StatusNotFound, "Unknown trip")
		return
	}
	at := a.clock()
	w.Header().Set("Cache-Control", "private, max-age=5")
	if notModified(w, r, fmt.Sprintf(`W/"%s-%d"`, tripID, int64(math.Floor(at/5000)))) {
		return
	}
	// Trip ids include the service date, so there is exactly one candidate.
	a.mu.Lock()
	detail := a.engine.detail(tripID, at, r.URL.Query().Get("window") == "1")
	var names []string
	trip := a.schedule.TripsByID[tripID]
	if trip != nil {
		for _, s := range trip.Stops { // the full route, also when detail is a window
			names = append(names, a.schedule.Stations[s.StopID].Name)
		}
	}
	a.mu.Unlock()
	if detail == nil {
		writeError(w, r, http.StatusNotFound, "Trip is not currently running")
		return
	}
	if a.occupancy != nil {
		occupancy := a.occupancy.forTrip(trip)
		for i := range detail.Stops {
			detail.Stops[i].Occupancy = occupancy[detail.Stops[i].StopID]
		}
	}
	all, _ := a.disturbances.all()
	detail.Disturbances = matchDisturbances(all, names)
	writeJSON(w, r, http.StatusOK, detail)
}

func (a *App) disturbanceList(w http.ResponseWriter, r *http.Request) {
	all, loaded := a.disturbances.all()
	if !loaded {
		writeError(w, r, http.StatusServiceUnavailable, "Disturbances not loaded yet")
		return
	}
	w.Header().Set("Cache-Control", "public, max-age=60")
	writeJSON(w, r, http.StatusOK, all)
}

func (a *App) health(w http.ResponseWriter, r *http.Request) {
	a.mu.Lock()
	ready := a.feed.ready()
	progress := "loading the timetable"
	if ready {
		progress = "ready"
	}
	body := map[string]any{
		"mode": a.feed.mode, "feed": a.feed.status(), "activeTrains": a.engine.activeCount(),
		"nowMs": a.clock(), "ready": ready, "progress": progress,
	}
	a.mu.Unlock()
	body["perf"] = a.perf.snapshot()
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, r, http.StatusOK, body)
}

func (a *App) config(w http.ResponseWriter, r *http.Request) {
	c := a.cfg
	version := ""
	a.mu.Lock()
	if a.feed.timetable != nil {
		version = a.feed.timetable.version
	}
	a.mu.Unlock()
	w.Header().Set("Cache-Control", "public, max-age=60")
	writeJSON(w, r, http.StatusOK, map[string]any{
		"mode": a.feed.mode, "mapStyleLight": c.MapStyleLight, "mapStyleDark": c.MapStyleDark,
		"terrainEnabled": c.TerrainEnabled, "terrainTilesUrl": c.TerrainTilesURL, "terrainExaggeration": c.TerrainExaggeration,
		"railLinesUrl": c.RailLinesURL, "buildingTilesUrl": c.BuildingTilesURL,
		"openRailwayMapStyle": c.OpenRailwayMapStyle, "openRailwayMapTileSize": c.OpenRailwayMapTileSize,
		"attribution": attribution(version), "maxSpeedKmh": c.MaxSpeedKmh,
		"clockOffsetMs": 0, // the browser derives this from serverNowMs
		"wsUrl":         "/ws", "projection": c.Projection, "startPitch": c.StartPitch, "allowFlat": c.AllowFlat,
		"minPitch": c.MinPitch, "mapBounds": c.MapBounds, "outsideMode": c.OutsideMode,
		"carLodMinPx": c.CarLodMinPx, "carWidthM": c.CarWidthM, "carHeightM": c.CarHeightM, "maxCarTrains": c.MaxCarTrains,
		"compositionEnabled": c.CompositionEnabled, "compositionFetchMinZoom": c.CompositionFetchMinZoom,
	})
}

const immutable = "public, max-age=31536000, immutable"

// pmtiles serves a range-read archive; http.ServeContent handles Range, HEAD and If-None-Match.
func (a *App) pmtiles(fileName string) http.Handler {
	file := filepath.Join(a.cfg.DataDir, fileName)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, err := os.Open(file)
		if err != nil {
			writeError(w, r, http.StatusNotFound, "Not generated yet")
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			writeError(w, r, http.StatusNotFound, "Not generated yet")
			return
		}
		mtimeMs := int64(jsRound(float64(info.ModTime().UnixNano()) / 1e6))
		h := w.Header()
		h.Set("Content-Type", "application/x-pmtiles")
		h.Set("Accept-Ranges", "bytes")
		h.Set("ETag", `"`+strconv.FormatInt(info.Size(), 16)+"-"+strconv.FormatInt(mtimeMs, 16)+`"`)
		h.Set("Cache-Control", immutable)
		http.ServeContent(w, r, "", time.Time{}, f)
	})
}

// smallGeoJSON is a dev convenience; production data is served as PMTiles.
func (a *App) smallGeoJSON(fileName string, maxBytes int64) http.Handler {
	file := filepath.Join(a.cfg.DataDir, fileName)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, err := os.Open(file)
		if err != nil {
			writeError(w, r, http.StatusNotFound, "Not generated yet")
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			writeError(w, r, http.StatusNotFound, "Not generated yet")
			return
		}
		if info.Size() > maxBytes {
			writeError(w, r, http.StatusNotFound, fmt.Sprintf(
				"GeoJSON disabled for large files (%.1f MB); use the PMTiles endpoint", float64(info.Size())/1024/1024))
			return
		}
		w.Header().Set("Content-Type", "application/geo+json")
		w.Header().Set("Cache-Control", "public, max-age=3600")
		http.ServeContent(w, r, "", time.Time{}, f)
	})
}

// Explicit types: Windows' registry can map .js to text/plain.
var contentTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
	".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
	".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm", ".pbf": "application/x-protobuf",
	".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8", ".map": "application/json",
}

func contentTypeOf(name string) string {
	ext := strings.ToLower(filepath.Ext(name))
	if t, ok := contentTypes[ext]; ok {
		return t
	}
	if t := mime.TypeByExtension(ext); t != "" {
		return t
	}
	return "application/octet-stream"
}

// static serves the built SPA from web/dist (with .br/.gz siblings), falling back to index.html.
func (a *App) static(w http.ResponseWriter, r *http.Request) {
	webDist := filepath.Join(a.cfg.Root, "web", "dist")
	isAPI := strings.HasPrefix(r.URL.Path, "/api") || strings.HasPrefix(r.URL.Path, "/ws")
	if isAPI || !fileExists(filepath.Join(webDist, "index.html")) || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		writeError(w, r, http.StatusNotFound, "Not found")
		return
	}
	rel := path.Clean("/" + r.URL.Path)
	if rel == "/" {
		rel = "/index.html"
	}
	file := filepath.Join(webDist, filepath.FromSlash(rel))
	if info, err := os.Stat(file); err != nil || info.IsDir() {
		if r.Method != http.MethodGet {
			writeError(w, r, http.StatusNotFound, "Not found")
			return
		}
		file, rel = filepath.Join(webDist, "index.html"), "/index.html"
	}
	h := w.Header()
	if rel == "/index.html" {
		h.Set("Cache-Control", "no-cache")
	} else if strings.HasPrefix(rel, "/assets/") {
		h.Set("Cache-Control", immutable)
	}
	h.Set("Content-Type", contentTypeOf(file))
	h.Add("Vary", "Accept-Encoding")
	accept := r.Header.Get("Accept-Encoding")
	for _, enc := range []struct{ token, ext string }{{"br", ".br"}, {"gzip", ".gz"}} {
		if strings.Contains(accept, enc.token) && fileExists(file+enc.ext) {
			file = file + enc.ext
			h.Set("Content-Encoding", enc.token)
			break
		}
	}
	f, err := os.Open(file)
	if err != nil {
		writeError(w, r, http.StatusNotFound, "Not found")
		return
	}
	defer f.Close()
	info, _ := f.Stat()
	http.ServeContent(w, r, "", info.ModTime(), f)
}
