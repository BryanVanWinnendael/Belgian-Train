package main

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Mirrors scripts/lib/irail/feed.ts and types.ts. Feed state is guarded by app.mu; HTTP
// requests and geometry warm-up run without it.

type TripStop struct {
	StopID      string  `json:"stopId"`
	ArrSec      float64 `json:"arrSec"`
	DepSec      float64 `json:"depSec"`
	ArrDelaySec float64 `json:"arrDelaySec"`
	DepDelaySec float64 `json:"depDelaySec"`
	Skipped     bool    `json:"skipped"`
	// Platform is "" when iRail does not know it; PlatformChanged when it differs from the plan.
	Platform        string `json:"platform,omitempty"`
	PlatformChanged bool   `json:"platformChanged,omitempty"`
	// Occupancy is SNCB's forecast when leaving the stop: low, medium, high, or "" when unknown.
	Occupancy string `json:"occupancy,omitempty"`
}

type Trip struct {
	ID          string     `json:"id"`
	Vehicle     string     `json:"vehicle"`
	Category    string     `json:"category"`
	Label       string     `json:"label"`
	Headsign    string     `json:"headsign"`
	ServiceDate string     `json:"serviceDate"`
	Stops       []TripStop `json:"stops"`
	Cancelled   bool       `json:"cancelled"`
	FetchedAtMs float64    `json:"fetchedAtMs"`

	prediction *Prediction // trips are replaced, not mutated, on refresh
}

type Schedule struct {
	Stations     map[string]Station
	stationOrder []string // Map insertion order, as in TS
	TripsByID    map[string]*Trip
}

func newSchedule() *Schedule {
	return &Schedule{Stations: map[string]Station{}, TripsByID: map[string]*Trip{}}
}

func (s *Schedule) addStation(st Station) {
	if _, ok := s.Stations[st.ID]; !ok {
		s.stationOrder = append(s.stationOrder, st.ID)
	}
	s.Stations[st.ID] = st
}

// stationWithImportance is the persisted and served station shape.
type stationWithImportance struct {
	Station
	Importance float64 `json:"importance"`
}

type pendingVehicle struct {
	vehicle     string
	serviceDate string
	depMs       float64
	addedMs     float64
}

var discoveryStationRe = regexp.MustCompile(`^BE\.NMBS\.0088`)

const (
	stationRevisitMs = 60_000.0
	tripRefreshMs    = 60_000.0
	soonMs           = 30 * 60_000.0
	finishedKeepMs   = 30 * 60_000.0
	pendingKeepMs    = 3 * 3600_000.0
	missingRetryMs   = 30 * 60_000.0
	saveEveryMs      = 5 * 60_000.0
	stationsMaxAgeMs = 7 * 24 * 3600_000.0
	idleMs           = 1000
	staleAfterSec    = 180.0
)

func tripIDOf(vehicle, serviceDate string) string {
	return vehicle + "_" + strings.ReplaceAll(serviceDate, "-", "")
}

func tripFromVehicle(parsed *parsedVehicle, fetchedAtMs float64) *Trip {
	base := serviceDateBase(parsed.serviceDate)
	last := len(parsed.stops) - 1
	stops := make([]TripStop, len(parsed.stops))
	cancelled := true
	for i, s := range parsed.stops {
		skipped := s.arrCanceled && s.depCanceled
		if i == 0 {
			skipped = s.depCanceled
		} else if i == last {
			skipped = s.arrCanceled
		}
		stops[i] = TripStop{StopID: s.station.ID, ArrSec: s.schedArr - base, DepSec: s.schedDep - base,
			ArrDelaySec: s.arrDelay, DepDelaySec: s.depDelay, Skipped: skipped,
			Platform: s.platform, PlatformChanged: s.platformChanged, Occupancy: s.occupancy}
		cancelled = cancelled && skipped
	}
	return &Trip{
		ID: tripIDOf(parsed.vehicle, parsed.serviceDate), Vehicle: parsed.vehicle, Category: parsed.category,
		Label: parsed.label, Headsign: parsed.stops[last].station.Name, ServiceDate: parsed.serviceDate,
		Stops: stops, Cancelled: cancelled, FetchedAtMs: fetchedAtMs,
	}
}

// tripWindow is the predicted epoch ms of the first departure and last arrival.
func tripWindow(t *Trip) (float64, float64) {
	base := serviceDateBase(t.ServiceDate)
	first, last := t.Stops[0], t.Stops[len(t.Stops)-1]
	return (base + first.DepSec + first.DepDelaySec) * 1000, (base + last.ArrSec + last.ArrDelaySec) * 1000
}

type Feed struct {
	mu        *sync.Mutex
	client    *IrailClient
	mode      string
	clock     func() float64
	dataDir   string
	persist   bool
	log, warn func(string, ...any)
	geometry  *GeometryService // nil = no hooks

	schedule      *Schedule
	lastVisit     map[string]float64
	importance    map[string]float64
	pending       map[string]*pendingVehicle
	pendingOrder  []string // insertion order for ties, like a JS Map
	resolved      map[string]float64
	byDate        map[string][]*Trip
	steps         int
	lastPruneMs   float64
	lastSaveMs    float64
	stationsReady bool

	stopCh chan struct{}
	done   chan struct{}
}

func newFeed(mu *sync.Mutex, client *IrailClient, mode string, clock func() float64, dataDir string, persist bool,
	schedule *Schedule, log, warn func(string, ...any)) *Feed {
	return &Feed{
		mu: mu, client: client, mode: mode, clock: clock, dataDir: dataDir, persist: persist, log: log, warn: warn,
		schedule: schedule, lastVisit: map[string]float64{}, importance: map[string]float64{},
		pending: map[string]*pendingVehicle{}, resolved: map[string]float64{},
	}
}

// ready, tripsFor and importanceOf expect app.mu to be held.
func (f *Feed) ready() bool { return f.stationsReady }

func (f *Feed) tripsFor(serviceDate string) []*Trip {
	if f.byDate == nil {
		f.byDate = map[string][]*Trip{}
		for _, t := range f.schedule.TripsByID {
			f.byDate[t.ServiceDate] = append(f.byDate[t.ServiceDate], t)
		}
		// Go maps have no order; sort so snapshots are stable between ticks.
		for _, trips := range f.byDate {
			sort.Slice(trips, func(a, b int) bool { return trips[a].ID < trips[b].ID })
		}
	}
	return f.byDate[serviceDate]
}

func (f *Feed) importanceOf(id string) float64 { return f.importance[id] }

type savedStations struct {
	SavedAtMs float64                 `json:"savedAtMs"`
	Stations  []stationWithImportance `json:"stations"`
}

type savedTrips struct {
	SavedAtMs float64 `json:"savedAtMs"`
	Trips     []*Trip `json:"trips"`
}

func readJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

// loadStations reads the station list (persisted copy when fresh), then saved trips.
func (f *Feed) loadStations() error {
	file := filepath.Join(f.dataDir, "irail-stations.json")
	var stations []stationWithImportance
	found := false
	if f.persist && fileExists(file) {
		var saved savedStations
		if err := readJSON(file, &saved); err != nil {
			f.warn("irail: ignoring %s: %v", file, err)
		} else if wallClock()-saved.SavedAtMs < stationsMaxAgeMs {
			stations, found = saved.Stations, true
		}
	}
	if !found {
		res, err := f.client.get("/v1/stations", nil)
		if err == nil {
			for _, s := range parseStations(res.body) {
				stations = append(stations, stationWithImportance{Station: s})
			}
		} else if fileExists(file) {
			// A stale list beats no map at all.
			var saved savedStations
			if rerr := readJSON(file, &saved); rerr != nil {
				return rerr
			}
			stations = saved.Stations
			f.warn("irail: station list request failed, using the saved copy: %v", err)
		} else {
			return err
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, s := range stations {
		f.schedule.addStation(s.Station)
		if s.Importance != 0 {
			f.importance[s.ID] = s.Importance
		}
	}
	f.stationsReady = true
	if f.persist {
		f.loadTrips()
	}
	rps := "unlimited"
	if r := f.client.requestsPerSec(); r > 0 {
		rps = fmtNum(r)
	}
	f.log("irail: %d stations, %d polled, %d saved trips, %s req/s",
		len(f.schedule.Stations), len(f.discoveryStations()), len(f.schedule.TripsByID), rps)
	return nil
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func (f *Feed) loadTrips() {
	file := filepath.Join(f.dataDir, "irail-trips.json")
	if !fileExists(file) {
		return
	}
	var saved savedTrips
	if err := readJSON(file, &saved); err != nil {
		f.warn("irail: ignoring %s: %v", file, err)
		return
	}
	now := f.clock()
	dates := relevantServiceDates(now)
	for _, t := range saved.Trips {
		if t == nil || len(t.Stops) == 0 || (t.ServiceDate != dates[0] && t.ServiceDate != dates[1]) {
			continue
		}
		if _, end := tripWindow(t); end+finishedKeepMs < now {
			continue
		}
		f.schedule.TripsByID[t.ID] = t
	}
	f.byDate = nil
}

func (f *Feed) save() error {
	f.mu.Lock()
	if !f.persist || !f.stationsReady {
		f.mu.Unlock()
		return nil
	}
	now := wallClock()
	stations := savedStations{SavedAtMs: now, Stations: make([]stationWithImportance, 0, len(f.schedule.stationOrder))}
	for _, id := range f.schedule.stationOrder {
		stations.Stations = append(stations.Stations, stationWithImportance{Station: f.schedule.Stations[id], Importance: f.importance[id]})
	}
	trips := savedTrips{SavedAtMs: now, Trips: make([]*Trip, 0, len(f.schedule.TripsByID))}
	for _, t := range f.schedule.TripsByID {
		trips.Trips = append(trips.Trips, t)
	}
	stationData, err1 := json.Marshal(stations)
	tripData, err2 := json.Marshal(trips) // trips are immutable once published
	f.lastSaveMs = now
	f.mu.Unlock()
	if err1 != nil {
		return err1
	}
	if err2 != nil {
		return err2
	}
	if err := writeFileAtomic(filepath.Join(f.dataDir, "irail-stations.json"), stationData); err != nil {
		return err
	}
	return writeFileAtomic(filepath.Join(f.dataDir, "irail-trips.json"), tripData)
}

func (f *Feed) trySave() {
	if err := f.save(); err != nil {
		f.warn("irail: could not save state: %v", err)
	}
}

func (f *Feed) start() {
	if f.stopCh != nil {
		return
	}
	f.stopCh = make(chan struct{})
	f.done = make(chan struct{})
	go func() {
		defer close(f.done)
		for {
			worked, err := f.step()
			if err != nil {
				f.warn("irail: %v", err)
			}
			select {
			case <-f.stopCh:
				return
			default:
			}
			// The token bucket paces live requests; fixtures have no limiter.
			if !worked || f.client.limiter == nil {
				select {
				case <-f.stopCh:
					return
				case <-time.After(idleMs * time.Millisecond):
				}
			}
			f.mu.Lock()
			due := wallClock()-f.lastSaveMs > saveEveryMs
			f.mu.Unlock()
			if due {
				f.trySave()
			}
		}
	}()
}

func (f *Feed) stop() {
	if f.stopCh != nil {
		close(f.stopCh)
		<-f.done
	}
	f.trySave()
}

// warmUp (fixture/demo start) reads every liveboard once and fetches every vehicle found.
func (f *Feed) warmUp() error {
	f.mu.Lock()
	stations := f.discoveryStations()
	f.mu.Unlock()
	for _, id := range stations {
		if err := f.visitStation(id); err != nil {
			return err
		}
	}
	for {
		f.mu.Lock()
		empty := len(f.pending) == 0
		f.mu.Unlock()
		if empty {
			break
		}
		if err := f.fetchPending(); err != nil {
			return err
		}
	}
	f.mu.Lock()
	f.prune(f.clock())
	f.mu.Unlock()
	return nil
}

// step makes one request. Returns false when nothing was due.
func (f *Feed) step() (bool, error) {
	f.mu.Lock()
	now := f.clock()
	if now-f.lastPruneMs > 60_000 {
		f.prune(now)
	}
	f.steps++
	// Every other request refreshes the running train with the oldest data. Without this, one of
	// ~550 station liveboards was nearly always due and running trains kept hours-old delays.
	if f.steps%2 == 0 {
		if stale := f.stalestTrip(now); stale != nil {
			f.mu.Unlock()
			return true, f.fetchVehicle(stale.Vehicle, stale.ServiceDate, "")
		}
	}
	discoverFirst := len(f.pending) < 10 || f.steps%4 == 1
	station := ""
	if discoverFirst {
		station = f.nextStation(now)
	}
	hasPending := len(f.pending) > 0
	var stale *Trip
	if station == "" && !hasPending {
		stale = f.stalestTrip(now)
		if stale == nil && !discoverFirst {
			station = f.nextStation(now)
		}
	}
	f.mu.Unlock()
	switch {
	case station != "":
		return true, f.visitStation(station)
	case hasPending:
		return true, f.fetchPending()
	case stale != nil:
		return true, f.fetchVehicle(stale.Vehicle, stale.ServiceDate, "")
	}
	return false, nil
}

func (f *Feed) discoveryStations() []string {
	var out []string
	for _, id := range f.schedule.stationOrder {
		if discoveryStationRe.MatchString(id) {
			out = append(out, id)
		}
	}
	return out
}

func (f *Feed) nextStation(now float64) string {
	best, bestScore := "", -1.0
	for _, id := range f.discoveryStations() {
		visited, seen := f.lastVisit[id]
		if seen && now-visited < stationRevisitMs {
			continue
		}
		// Never-visited stations go first, busy ones before quiet ones.
		waited := 1e12
		if seen {
			waited = now - visited
		}
		if score := waited * (1 + math.Sqrt(f.importance[id])); score > bestScore {
			best, bestScore = id, score
		}
	}
	return best
}

func (f *Feed) visitStation(stationID string) error {
	f.mu.Lock()
	now := f.clock()
	f.lastVisit[stationID] = now
	f.mu.Unlock()
	res, err := f.client.get("/v1/liveboard", map[string]string{"id": stationID, "arrdep": "departure"})
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, d := range parseLiveboard(res.body) {
		depMs := d.time * 1000
		// A departure shortly after midnight usually belongs to a train that started the day before.
		serviceDate := brusselsDate(depMs - 3*3600_000)
		key := tripIDOf(d.vehicle, serviceDate)
		if _, ok := f.schedule.TripsByID[key]; ok {
			continue
		}
		if _, ok := f.pending[key]; ok {
			continue
		}
		if retry, ok := f.resolved[key]; ok && retry > now {
			continue
		}
		f.pending[key] = &pendingVehicle{vehicle: d.vehicle, serviceDate: serviceDate, depMs: depMs, addedMs: now}
		f.pendingOrder = append(f.pendingOrder, key)
	}
	return nil
}

func (f *Feed) deletePending(key string) {
	delete(f.pending, key)
	for i, k := range f.pendingOrder {
		if k == key {
			f.pendingOrder = append(f.pendingOrder[:i], f.pendingOrder[i+1:]...)
			break
		}
	}
}

func (f *Feed) fetchPending() error {
	f.mu.Lock()
	var best *pendingVehicle
	bestKey := ""
	for _, key := range f.pendingOrder {
		if entry := f.pending[key]; best == nil || entry.depMs < best.depMs {
			best, bestKey = entry, key
		}
	}
	if best == nil {
		f.mu.Unlock()
		return nil
	}
	f.deletePending(bestKey)
	f.mu.Unlock()
	return f.fetchVehicle(best.vehicle, best.serviceDate, bestKey)
}

func (f *Feed) stalestTrip(now float64) *Trip {
	var best *Trip
	for _, t := range f.schedule.TripsByID {
		if now-t.FetchedAtMs < tripRefreshMs {
			continue
		}
		start, end := tripWindow(t)
		if start-soonMs > now || end < now {
			continue
		}
		if best == nil || t.FetchedAtMs < best.FetchedAtMs || (t.FetchedAtMs == best.FetchedAtMs && t.ID < best.ID) {
			best = t
		}
	}
	return best
}

func (f *Feed) fetchVehicle(vehicle, serviceDate, pendingKey string) error {
	now := f.clock()
	res, err := f.client.get("/v1/vehicle", map[string]string{"id": "BE.NMBS." + vehicle, "date": irailDate(serviceDate)})
	if err != nil {
		return err
	}
	parsed := parseVehicle(res.body)
	f.mu.Lock()
	if parsed == nil {
		if pendingKey != "" {
			f.resolved[pendingKey] = now + missingRetryMs
		}
		// A known trip that disappeared keeps its last data until it is pruned.
		if known := f.schedule.TripsByID[tripIDOf(vehicle, serviceDate)]; known != nil {
			known.FetchedAtMs = now
		}
		f.mu.Unlock()
		return nil
	}
	trip := tripFromVehicle(parsed, now)
	if pendingKey != "" && pendingKey != trip.ID {
		f.resolved[pendingKey] = now + pendingKeepMs
	}
	for _, s := range parsed.stops {
		if _, ok := f.schedule.Stations[s.station.ID]; !ok {
			f.schedule.addStation(s.station)
		}
	}
	previous := f.schedule.TripsByID[trip.ID]
	changed := previous == nil || routeKey(previous) != routeKey(trip)
	f.mu.Unlock()
	if changed && f.geometry != nil {
		f.geometry.warmTrip(trip)
	}
	f.mu.Lock()
	f.schedule.TripsByID[trip.ID] = trip
	if previous != nil && changed && f.geometry != nil {
		f.geometry.forgetTrip(trip.ID)
	}
	f.byDate = nil
	f.mu.Unlock()
	return nil
}

func routeKey(t *Trip) string {
	ids := make([]string, len(t.Stops))
	for i, s := range t.Stops {
		ids[i] = s.StopID + "@" + s.Platform // a platform change moves the train to another track
	}
	return strings.Join(ids, "|")
}

func (f *Feed) prune(now float64) {
	f.lastPruneMs = now
	dates := relevantServiceDates(now)
	removed := 0
	for id, t := range f.schedule.TripsByID {
		if _, end := tripWindow(t); (t.ServiceDate == dates[0] || t.ServiceDate == dates[1]) && end+finishedKeepMs >= now {
			continue
		}
		delete(f.schedule.TripsByID, id)
		if f.geometry != nil {
			f.geometry.forgetTrip(id)
		}
		removed++
	}
	if removed > 0 {
		f.byDate = nil
	}
	for _, key := range append([]string(nil), f.pendingOrder...) {
		if now-f.pending[key].addedMs > pendingKeepMs {
			f.deletePending(key)
		}
	}
	for key, retry := range f.resolved {
		if retry < now {
			delete(f.resolved, key)
		}
	}
	// Busy stations get polled more often; counts from today's known trips.
	if len(f.schedule.TripsByID) > 0 {
		counts := map[string]float64{}
		for _, t := range f.schedule.TripsByID {
			for _, s := range t.Stops {
				counts[s.StopID]++
			}
		}
		for id, c := range counts {
			counts[id] = math.Max(c, f.importance[id])
		}
		f.importance = counts
	}
}

type IrailStatus struct {
	RequestsPerSec      float64  `json:"requestsPerSec"`
	Stations            int      `json:"stations"`
	Trips               int      `json:"trips"`
	OldestRunningAgeSec *float64 `json:"oldestRunningAgeSec"`
	DiscoveryCycleSec   *float64 `json:"discoveryCycleSec"`
	LastFetchMs         *float64 `json:"lastFetchMs"`
	AgeSec              *float64 `json:"ageSec"`
	Stale               bool     `json:"stale"`
	Errors              int      `json:"errors"`
	RateLimited         int      `json:"rateLimited"`
}

func ptr[T any](v T) *T { return &v }

// status expects app.mu to be held.
func (f *Feed) status() IrailStatus {
	now := f.clock()
	stats := f.client.snapshotStats()
	var oldest *float64
	for _, t := range f.schedule.TripsByID {
		start, end := tripWindow(t)
		if start > now || end < now {
			continue
		}
		if age := (now - t.FetchedAtMs) / 1000; oldest == nil || age > *oldest {
			oldest = ptr(age)
		}
	}
	var cycle *float64
	polled := f.discoveryStations()
	if len(polled) > 0 {
		all := true
		longest := math.Inf(-1)
		for _, id := range polled {
			v, ok := f.lastVisit[id]
			if !ok {
				all = false
				break
			}
			longest = math.Max(longest, (now-v)/1000)
		}
		if all {
			cycle = ptr(jsRound(longest))
		}
	}
	var age *float64
	if stats.lastFetchMs != nil {
		age = ptr(math.Max(0, (now-*stats.lastFetchMs)/1000))
	}
	s := IrailStatus{
		RequestsPerSec: f.client.requestsPerSec(), Stations: len(f.schedule.Stations), Trips: len(f.schedule.TripsByID),
		DiscoveryCycleSec: cycle, LastFetchMs: stats.lastFetchMs,
		Stale:  f.mode == "live" && (age == nil || *age > staleAfterSec),
		Errors: stats.errors, RateLimited: stats.rateLimited,
	}
	if oldest != nil {
		s.OldestRunningAgeSec = ptr(jsRound(*oldest))
	}
	if age != nil {
		s.AgeSec = ptr(jsRound(*age))
	}
	return s
}
