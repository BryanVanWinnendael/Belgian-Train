package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestMatchDisturbances(t *testing.T) {
	all := []Disturbance{
		{ID: "works", Type: "planned", Title: "Bruges / Brugge - Aalter - Gand-Saint-Pierre / Gent-Sint-Pieters"},
		{ID: "one-end", Type: "planned", Title: "Hasselt - Genk"},
		{ID: "incident", Type: "disturbance", Title: "Liège-Guillemins: technical problem"},
		{ID: "substring", Type: "disturbance", Title: "Pilot project Ledeberg"},
	}
	ids := func(route ...string) []string {
		var out []string
		for _, d := range matchDisturbances(all, route) {
			out = append(out, d.ID)
		}
		return out
	}
	if got := ids("Oostende", "Brugge", "Gent-Sint-Pieters", "Brussel-Zuid/Midi"); !reflect.DeepEqual(got, []string{"works"}) {
		t.Fatalf("works between two route stops: %v", got)
	}
	if got := ids("Hasselt", "Liege-Guillemins", "Lot", "Lede"); !reflect.DeepEqual(got, []string{"incident"}) {
		t.Fatalf("one-stop works, accent-free incident, whole words only: %v", got)
	}
}

func TestDropIdleGraph(t *testing.T) {
	g := &GeometryService{mu: &sync.Mutex{}, log: func(string, ...any) {}}
	g.graph, g.graphLoaded, g.graphUsed = &railGraph{}, true, time.Now()
	g.dropIdleGraph(time.Minute)
	if g.graph == nil {
		t.Fatal("graph used just now was dropped")
	}
	g.graphUsed = time.Now().Add(-2 * time.Minute)
	g.dropIdleGraph(time.Minute)
	if g.graph != nil || g.graphLoaded {
		t.Fatal("idle graph was kept; it must be dropped and marked for reload")
	}
}

func TestServiceDateBaseAcrossDST(t *testing.T) {
	// 2026-03-29 has 23 hours in Brussels; noon-minus-12h keeps 12:00 at base+12h.
	base := serviceDateBase("2026-03-29")
	noon := time.Date(2026, 3, 29, 12, 0, 0, 0, brussels).Unix()
	if float64(noon)-base != 12*3600 {
		t.Fatalf("base %v is not noon-12h", base)
	}
	if serviceDateBase("nope") != 0 {
		t.Fatal("bad date should give 0")
	}
}

func TestCompositionKeptForServiceDay(t *testing.T) {
	// Rows from the old short-TTL cache: today's must come back valid, yesterday's must be dropped.
	now := float64(time.Date(2026, 12, 14, 23, 30, 0, 0, brussels).UnixMilli())
	summary := &CompositionSummary{Source: "Atlas", Kinds: []string{"loco"}, Cars: []Car{{}}}
	file := filepath.Join(t.TempDir(), "cache.json")
	rows := []*compCacheEntry{
		{Key: "IC1|2026-12-14", ExpiresAt: now - 3_600_000, Summary: summary},
		{Key: "IC1|2026-12-12", ExpiresAt: now - 3_600_000, Summary: summary},
	}
	data, _ := json.Marshal(rows)
	if err := os.WriteFile(file, data, 0o644); err != nil {
		t.Fatal(err)
	}
	c := &CompositionService{cacheFile: file, clock: func() float64 { return now }, cache: map[string]*compCacheEntry{}}
	c.restore()
	if e := c.cache["IC1|2026-12-14"]; e == nil || e.ExpiresAt <= now {
		t.Fatalf("today's composition expired: %+v", e)
	}
	if c.cache["IC1|2026-12-12"] != nil {
		t.Fatal("a past service day was kept")
	}
	// Valid until 06:00 the next morning, so trains running past midnight keep it.
	if end := serviceDayEndMs("2026-12-14"); end != float64(time.Date(2026, 12, 15, 6, 0, 0, 0, brussels).UnixMilli()) {
		t.Fatalf("service day end %v", end)
	}
}

func TestIrailTrainIDAndUnitKinds(t *testing.T) {
	for in, want := range map[string]string{"IC 3033": "IC3033", "BE.NMBS.S12345": "S12345", "IC-3033": "", "": ""} {
		if got := irailTrainID(in); got != want {
			t.Errorf("irailTrainID(%q) = %q, want %q", in, got, want)
		}
	}
	units := []compositionUnit{{parentType: "AM08", subType: "c"}, {parentType: "AM08", subType: "b"}, {parentType: "AM08", subType: "a"},
		{parentType: "AM08", subType: "a"}, {parentType: "AM08", subType: "b"}, {parentType: "AM08", subType: "c"}}
	want := []string{"cabFront", "coach", "cabRear", "cabFront", "coach", "cabRear"}
	if got := unitKinds(units); !reflect.DeepEqual(got, want) {
		t.Errorf("unitKinds = %v, want %v", got, want)
	}
	hauled := []compositionUnit{{parentType: "HLE18"}, {parentType: "M6", subType: "B"}, {parentType: "M6", subType: "BXCT"}}
	if got := unitKinds(hauled); !reflect.DeepEqual(got, []string{"loco", "coach", "cabRear"}) {
		t.Errorf("hauled unitKinds = %v", got)
	}
}

// Seats and facilities per car, from iRail's all-string unit fields; the live feed drops them.
func TestCompositionCars(t *testing.T) {
	unit := func(sub, first, second, wc, bike string) map[string]any {
		return map[string]any{"materialType": map[string]any{"parent_type": "M7", "sub_type": sub}, "materialSubTypeName": "M7" + sub,
			"seatsFirstClass": first, "seatsSecondClass": second, "seatsCoupeSecondClass": "2", "hasToilets": wc, "hasAirco": "1",
			"hasBikeSection": bike, "hasPrmSection": bike, "hasSecondClassOutlets": "1", "lengthInMeter": "27"}
	}
	payload := map[string]any{"composition": map[string]any{"segments": map[string]any{"segment": map[string]any{
		"composition": map[string]any{"source": "IDA", "units": map[string]any{"unit": []any{unit("BDXH", "0", "100", "0", "1"), unit("ABUH", "58", "74", "1", "0")}}},
	}}}}
	s := toSummary(parseComposition(payload, 26))
	want := []Car{
		{Material: "M7BDXH", Second: 102, Airco: true, Bike: true, Wheelchair: true, Outlets: true},
		{Material: "M7ABUH", First: 58, Second: 76, Toilet: true, Airco: true, Outlets: true},
	}
	if !reflect.DeepEqual(s.Cars, want) {
		t.Errorf("cars = %+v", s.Cars)
	}
	lite := s.withoutCars()
	if lite.Cars != nil || lite.CarCount != 2 || s.Cars == nil || !reflect.DeepEqual(lite.FirstClass, []int{1}) {
		t.Errorf("withoutCars = %+v, original cars %v", lite, s.Cars)
	}
	// One shared copy: the WebSocket dictionary keys compositions by pointer.
	if s.withoutCars() != lite {
		t.Error("withoutCars made a new copy")
	}
}

func TestShortestPathPrefersCheaperRoute(t *testing.T) {
	g := newRailGraph([][2]float64{{0, 0}, {0, 1}, {0, 2}, {1, 1}}, [][3]float64{{0, 1, 1}, {1, 2, 1}, {0, 3, 1}, {3, 2, 5}}, nil)
	if got := g.shortestPath([]int{0}, []int{2}); !reflect.DeepEqual(got, []int{0, 1, 2}) {
		t.Fatalf("path = %v", got)
	}
	// Scratch arrays must be reset for the next run.
	if got := g.shortestPath([]int{3}, []int{1}); !reflect.DeepEqual(got, []int{3, 0, 1}) {
		t.Fatalf("second path = %v", got)
	}
}

// TestKeepLeft: on a double-track line both directions take the shorter south track unless
// keepLeft moves eastbound trains to their left, the north track.
func TestKeepLeft(t *testing.T) {
	const lat, stepM, n = 50.8, 100.0, 21
	dLon := stepM / (111320 * math.Cos(lat*math.Pi/180))
	var nodes [][2]float64
	var edges [][3]float64
	for track, offsetM := range []float64{0, 4} { // south, north
		for i := 0; i < n; i++ {
			nodes = append(nodes, [2]float64{lat + offsetM/110540, 4 + float64(i)*dLon})
			if i > 0 {
				edges = append(edges, [3]float64{float64(track*n + i - 1), float64(track*n + i), stepM + float64(track)*0.01})
			}
		}
	}
	g := newRailGraph(nodes, edges, nil)
	west, east := []int{0, n}, []int{n - 1, 2*n - 1}
	if got := g.keepLeft(g.shortestPath(west, east), west, east); got[0] != n || got[len(got)-1] != 2*n-1 {
		t.Fatalf("eastbound should run on the north track, got %v", got)
	}
	if got := g.keepLeft(g.shortestPath(east, west), east, west); got[0] != n-1 || got[len(got)-1] != 0 {
		t.Fatalf("westbound should stay on the south track, got %v", got)
	}
}

// TestGuessPlatformNode: three untagged parallel tracks; platforms 1–3 get one track each.
func TestGuessPlatformNode(t *testing.T) {
	dLon := 20 / (111320 * math.Cos(50.8*math.Pi/180))
	var nodes [][2]float64
	var edges [][3]float64
	for track := 0; track < 3; track++ {
		for i := 0; i < 5; i++ {
			nodes = append(nodes, [2]float64{50.8 + float64(track)*5/110540, 4 + float64(i)*dLon})
			if i > 0 {
				edges = append(edges, [3]float64{float64(track*5 + i - 1), float64(track*5 + i), 20})
			}
		}
	}
	g := newRailGraph(nodes, edges, nil)
	seen := map[int]bool{}
	for _, p := range []string{"1", "2", "3"} {
		n := g.guessPlatformNode(2, p)
		if n < 0 || seen[n/5] {
			t.Fatalf("platform %s got node %d; want a track of its own", p, n)
		}
		seen[n/5] = true
	}
	if g.guessPlatformNode(2, "A") != -1 {
		t.Fatal("a non-numeric platform must not be guessed")
	}
}

// TestUnstack: two trains on one spot facing the same way; the second moves one train back.
func TestUnstack(t *testing.T) {
	e := &Engine{geometry: &GeometryService{schedule: &Schedule{}}}
	at := func(id string, bearing float64) *TrainView {
		return &TrainView{ID: id, TripID: id, State: "AT_STATION", Lon: ptr(4.0), Lat: ptr(50.0), Bearing: ptr(bearing), S0Meters: 500, S1Meters: 500}
	}
	a, b, c := at("a", 90), at("b", 90), at("c", 270)
	e.unstack([]*TrainView{b, c, a}, 0)
	if a.S0Meters != 500 || b.S0Meters != 500-83 || c.S0Meters != 500 {
		t.Fatalf("S0: a=%v b=%v c=%v; want only b moved back", a.S0Meters, b.S0Meters, c.S0Meters)
	}
}

func TestRouteEndsOnPlatformTrack(t *testing.T) {
	// A → junction M → B, where B has track 1 (node 2, the snapped station node) and track 2 (node 3).
	graph := newRailGraph([][2]float64{{50, 4.0}, {50, 4.09}, {50, 4.1}, {50.0002, 4.1}},
		[][3]float64{{0, 1, 6400}, {1, 2, 710}, {1, 3, 712}}, map[string]int{"A": 0, "B": 2})
	graph.platforms = map[string]map[string]int{"B": {"2": 3}}
	g := &GeometryService{cfg: &Config{GeometryMode: "auto", MaxSnapDistanceM: 300}, log: func(string, ...any) {},
		schedule: &Schedule{Stations: map[string]Station{"A": {ID: "A", Lat: 50, Lon: 4.0}, "B": {ID: "B", Lat: 50, Lon: 4.1}}},
		cache:    map[string]*SegmentGeometry{}, graph: graph, graphLoaded: true}
	end := func(s *SegmentGeometry) GeoPoint { return s.Points[len(s.Points)-1] }
	if p := end(g.getVia("A", "", "B", "2")); p.Lat != 50.0002 {
		t.Fatalf("platform 2 route ends at %v, want the track-2 node", p)
	}
	if got, base := g.getVia("A", "", "B", "9"), g.get("A", "B"); got != base {
		t.Fatal("an unknown platform must fall back to the plain station route")
	}
}

func TestGeometryCodecRoundTrip(t *testing.T) {
	segments := []*SegmentGeometry{makeGeometry("a__b", []GeoPoint{{4.35, 50.84}, {4.4, 50.9}}, false)}
	data, err := encodeGeometryCache(segments)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := decodeGeometryCache(data)
	if err != nil || decoded["a__b"].LengthM != segments[0].LengthM || len(decoded["a__b"].Points) != 2 {
		t.Fatalf("round trip failed: %v %+v", err, decoded)
	}
	if _, err := decodeGeometryCache(data[:len(data)/2]); err == nil {
		t.Fatal("truncated cache should fail")
	}
	// The cache written by the TS server must decode.
	real, err := os.ReadFile(filepath.Join(findRoot(), "data", "cache", "geometry.bin"))
	if err != nil {
		t.Skip("no data/cache/geometry.bin")
	}
	all, err := decodeGeometryCache(real)
	if err != nil && strings.Contains(err.Error(), "version") {
		t.Skip("data/cache/geometry.bin is an older version; the server re-routes and rewrites it")
	}
	if err != nil || len(all) == 0 {
		t.Fatalf("real cache: %v (%d segments)", err, len(all))
	}
}

func TestEncodeURIComponent(t *testing.T) {
	if got := geometryID("BE.NMBS.008814001", "a b/é"); got != "BE.NMBS.008814001__a%20b%2F%C3%A9" {
		t.Fatal(got)
	}
}

// TestGTFSTimetableAndRealtime: a tiny NMBS-style GTFS zip plus a trip update give the trip its
// iRail station ids, label, delays (carried over stops without data), skipped stop and new platform.
func TestGTFSTimetableAndRealtime(t *testing.T) {
	files := map[string]string{
		"calendar.txt":       "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\ns1,0,0,0,0,0,0,0,20260101,20271231\n",
		"calendar_dates.txt": "service_id,date,exception_type\ns1,20261210,1\nbus,20261210,1\n",
		"routes.txt":         "route_id,route_short_name,route_type\nr1,IC,2\nrb,BUS,3\n",
		"trips.txt":          "route_id,service_id,trip_id,trip_short_name\nr1,s1,t1,3033\nrb,bus,b1,9\n",
		"stops.txt": "stop_id,stop_name,stop_lat,stop_lon,platform_code,parent_station\n" +
			"gs:nmbssncb:S8814001,Bruxelles-Midi,50.83,4.33,,\ngs:nmbssncb:8814001_3,Bruxelles-Midi,50.83,4.33,3,gs:nmbssncb:S8814001\n" +
			"gs:nmbssncb:8813003_1,Bruxelles-Central,50.84,4.35,1,\ngs:nmbssncb:8812005_2,Bruxelles-Nord,50.86,4.36,2,\n" +
			"gs:nmbssncb:8812005_5,Bruxelles-Nord,50.86,4.36,5,\n",
		"stop_times.txt": "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n" +
			"t1,gs:nmbssncb:8813003_1,2,08:05:00,08:06:00\nt1,gs:nmbssncb:8814001_3,1,08:00:00,08:00:00\n" +
			"t1,gs:nmbssncb:8812005_2,3,08:10:00,08:10:00\nb1,gs:nmbssncb:8814001_3,1,08:00:00,08:00:00\nb1,gs:nmbssncb:8812005_2,2,08:10:00,08:10:00\n",
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, _ := zw.Create(name)
		_, _ = w.Write([]byte(body))
	}
	_ = zw.Close()
	path := filepath.Join(t.TempDir(), "nmbssncb.zip")
	if err := os.WriteFile(path, buf.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	tt, err := loadTimetable(path, []string{"2026-12-09", "2026-12-10"})
	if err != nil {
		t.Fatal(err)
	}
	if len(tt.trips) != 1 || tt.trips[0].days != 2 {
		t.Fatalf("want only the train, on the second date: %+v", tt.trips)
	}
	rt, err := parseRealtime([]byte(`{"header":{"timestamp":{"low":1796914000,"high":0,"unsigned":true}},"entity":[{"tripUpdate":{
		"trip":{"tripId":"t1","startDate":"20261210","scheduleRelationship":0},"stopTimeUpdate":[
		{"stopSequence":1,"stopId":"gs:nmbssncb:8814001_3","departure":{"delay":120},"scheduleRelationship":0},
		{"stopSequence":2,"stopId":"gs:nmbssncb:8813003_1","scheduleRelationship":1},
		{"stopSequence":3,"stopId":"gs:nmbssncb:8812005_5","scheduleRelationship":2}]}}]}`))
	if err != nil || rt.generatedMs != 1796914000_000 {
		t.Fatalf("realtime: %v %v", err, rt)
	}
	trip := tt.buildTrip(tt.trips[0], "2026-12-10", rt.trips["t1|20261210"], map[string]Station{}, 0)
	if trip.ID != "IC3033_20261210" || trip.Label != "IC 3033" || trip.Cancelled {
		t.Fatalf("trip: %+v", trip)
	}
	s := trip.Stops
	if s[0].StopID != "BE.NMBS.008814001" || s[0].DepDelaySec != 120 || s[0].Platform != "3" {
		t.Fatalf("first stop: %+v", s[0])
	}
	if !s[1].Skipped || s[1].ArrSec != 8*3600+5*60 {
		t.Fatalf("skipped stop: %+v", s[1])
	}
	if s[2].ArrDelaySec != 120 || s[2].Platform != "5" || !s[2].PlatformChanged {
		t.Fatalf("no-data stop keeps the delay and shows the new platform: %+v", s[2])
	}
	if planned := tt.buildTrip(tt.trips[0], "2026-12-10", nil, map[string]Station{}, 0); routeVersion(planned) == routeVersion(trip) {
		t.Fatal("a platform change must change the route version, so the browser re-fetches the track")
	}
	// Regression: EC 9256's update named its 9258 twin, a copy not running that day.
	twin, err := parseRealtime([]byte(`{"entity":[{"tripUpdate":{"trip":{"tripId":"gt:nmbssncb:88____:100::8400530:8814001:11:2017:20270930:T0177969132","startDate":"20261210"}}}]}`))
	if err != nil || twin.byPattern[tripPattern("gt:nmbssncb:88____:100::8400530:8814001:11:2017:20261211")+"|20261210"] == nil {
		t.Fatal("trip update not found through its twin's id")
	}
}

func TestStationDeparturesListRunningTrainAtLaterStop(t *testing.T) {
	// 08:05: IC3033 left at 08:00 and still departs its middle stop at 08:09.
	env := map[string]string{"IRAIL_FIXTURE": "fixtures/irail.json", "DEMO_TIME": "08:05", "COMPOSITION_ENABLED": "false",
		"DATA_DIR": t.TempDir(), "LOG_LEVEL": "silent"}
	cfg := loadConfig(findRoot(), func(k string) (string, bool) { v, ok := env[k]; return v, ok })
	app, err := buildApp(cfg)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(app.routes())
	defer server.Close()
	// A running train must be on the board of a later stop it still leaves, with its platform, and not on its terminus board (arrivals are not departures).
	app.mu.Lock()
	var trip *Trip
	ahead := -1
	for _, candidate := range app.schedule.TripsByID {
		if app.engine.viewFor(candidate, app.clock()) == nil || candidate.Cancelled {
			continue
		}
		base, p := serviceDateBase(candidate.ServiceDate), tripPrediction(candidate)
		for i := len(candidate.Stops) - 2; i >= 0; i-- {
			if (base+p.stops[i].predDepSec)*1000 > app.clock()+120_000 {
				trip, ahead = candidate, i
			}
		}
		if trip != nil {
			break
		}
	}
	app.mu.Unlock()
	if trip == nil {
		t.Fatal("no running fixture trip with a departure ahead")
	}
	board := func(stationID string) []StationDeparture {
		res, err := http.Get(server.URL + "/api/stations/" + url.PathEscape(stationID) + "/departures")
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		var rows []StationDeparture
		_ = json.NewDecoder(res.Body).Decode(&rows)
		return rows
	}
	found := false
	for _, row := range board(trip.Stops[ahead].StopID) {
		if row.TripID == trip.ID {
			found = row.Platform != ""
		}
	}
	if !found {
		t.Fatalf("%s missing (or without platform) on the %s board", trip.ID, trip.Stops[ahead].StopID)
	}
	for _, row := range board(trip.Stops[len(trip.Stops)-1].StopID) {
		if row.TripID == trip.ID {
			t.Fatalf("%s listed on its terminus board", trip.ID)
		}
	}
	if res, _ := http.Get(server.URL + "/api/stations/NOPE/departures"); res.StatusCode != 404 {
		t.Fatalf("unknown station: HTTP %d", res.StatusCode)
	}
}

// TestFixtureServer boots the whole app on the fixture and checks the HTTP and WS API.
func TestFixtureServer(t *testing.T) {
	root := findRoot()
	env := map[string]string{"IRAIL_FIXTURE": "fixtures/irail.json", "DEMO_TIME": "08:15", "COMPOSITION_ENABLED": "false",
		"DATA_DIR": t.TempDir(), "LOG_LEVEL": "silent"}
	cfg := loadConfig(root, func(k string) (string, bool) { v, ok := env[k]; return v, ok })
	app, err := buildApp(cfg)
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(app.routes())
	defer server.Close()

	getJSON := func(path string, v any) int {
		res, err := http.Get(server.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		_ = json.NewDecoder(res.Body).Decode(v)
		return res.StatusCode
	}
	var stations []map[string]any
	if getJSON("/api/stations", &stations) != 200 || len(stations) == 0 || stations[0]["importance"] == nil {
		t.Fatalf("stations: %v", stations)
	}
	var health map[string]any
	if getJSON("/api/health", &health) != 200 || health["mode"] != "fixture" || health["ready"] != true {
		t.Fatalf("health: %v", health)
	}
	var disturbances []Disturbance
	if getJSON("/api/disturbances", &disturbances) != 200 || len(disturbances) != 2 ||
		disturbances[0].Description != "Fixture: works on the track. Some trains run with a delay." ||
		disturbances[0].TimestampMs != 1796294534000 {
		t.Fatalf("disturbances: %+v", disturbances)
	}
	var notFound map[string]any
	if getJSON("/api/trains/NOPE_1", &notFound) != 404 || notFound["error"] != "Unknown trip" {
		t.Fatalf("unknown trip: %v", notFound)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, strings.Replace(server.URL, "http", "ws", 1)+"/ws", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var snap struct {
		Type   string          `json:"type"`
		Mode   string          `json:"mode"`
		Dict   DictionaryDelta `json:"dict"`
		Trains [][]any         `json:"trains"`
	}
	if err := json.Unmarshal(data, &snap); err != nil || snap.Type != "snapshot" || snap.Mode != "fixture" || len(snap.Trains) == 0 {
		t.Fatalf("snapshot: %v %s", err, data[:min(200, len(data))])
	}
	if len(snap.Trains[0]) != 21 {
		t.Fatalf("compact train has %d fields", len(snap.Trains[0]))
	}
	tripID := snap.Dict.Strings[int(snap.Trains[0][0].(float64))]
	var detail map[string]any
	if getJSON("/api/trains/"+tripID+"?window=1", &detail) != 200 || detail["stops"] == nil || detail["stopOffset"] == nil {
		t.Fatalf("detail: %v", detail)
	}
	// The card refreshes from this every 5 s; a missing composition made it flash "loading composition…".
	if detail["composition"] == nil {
		t.Fatal("detail without composition")
	}
	// The fixture serves an occupancy forecast for every stop.
	if stops, _ := detail["stops"].([]any); len(stops) == 0 || stops[0].(map[string]any)["occupancy"] == nil {
		t.Fatalf("detail stops without occupancy: %v", detail["stops"])
	}
	app.hub.publish() // a diff must go out with remove as [] and positions
	_, data, err = conn.Read(ctx)
	if err != nil || !strings.Contains(string(data), `"type":"diff"`) || !strings.Contains(string(data), `"remove":[]`) {
		t.Fatalf("diff: %v %s", err, data)
	}
}
