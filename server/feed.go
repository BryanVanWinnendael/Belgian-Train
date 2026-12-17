package main

import (
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// Trips come from the NMBS GTFS timetable plus GTFS-RT (live) or from the offline iRail fixture.
// Feed state is guarded by app.mu; downloads and geometry warm-up run without it.

type TripStop struct {
	StopID      string  `json:"stopId"`
	ArrSec      float64 `json:"arrSec"`
	DepSec      float64 `json:"depSec"`
	ArrDelaySec float64 `json:"arrDelaySec"`
	DepDelaySec float64 `json:"depDelaySec"`
	Skipped     bool    `json:"skipped"`
	// Platform is "" when unknown; PlatformChanged when it differs from the plan.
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
	routeVer   float64
}

// routeVersion is a hash of routeKey: it changes when a stop or platform does, telling the browser
// to re-fetch the trip's track.
func routeVersion(t *Trip) float64 {
	if t.routeVer == 0 {
		h := fnv.New32a()
		h.Write([]byte(routeKey(t)))
		t.routeVer = float64(h.Sum32() | 1)
	}
	return t.routeVer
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

const (
	finishedKeepMs   = 30 * 60_000.0
	lookAheadMs      = 3 * 3600_000.0 // trips starting this soon are on the map and station boards
	stationsMaxAgeMs = 7 * 24 * 3600_000.0
	staleAfterSec    = 180.0
	// GTFS-RT is one ~1 MB request for every train: often while someone watches, rarely otherwise.
	rtPollActive = 30 * time.Second
	rtPollIdle   = 5 * time.Minute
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
	client    *IrailClient // station list; fixture trips
	http      *http.Client // GTFS
	gtfsURL   string
	mode      string
	clock     func() float64
	dataDir   string
	persist   bool
	log, warn func(string, ...any)
	geometry  *GeometryService // nil = no hooks
	wanted    func() bool      // someone has the map open: poll GTFS-RT often

	schedule      *Schedule
	importance    map[string]float64
	byDate        map[string][]*Trip
	stationsReady bool

	// Live mode. timetable, pollEvery, rtFetchMs, rtGeneratedMs and errors are read under mu;
	// the rest belongs to the feed goroutine.
	timetable     *gtfsTimetable
	timetableDay  string
	retryAt       time.Time
	rt            *realtime
	rtETag        string
	lastPoll      time.Time
	pollEvery     time.Duration
	rtFetchMs     float64
	rtGeneratedMs float64
	errors        int
	rtFailures    int  // realtime polls failed in a row
	rtLogged      bool // the first good poll was logged

	stopCh chan struct{}
	done   chan struct{}
}

func newFeed(mu *sync.Mutex, client *IrailClient, mode string, clock func() float64, dataDir string, persist bool,
	schedule *Schedule, log, warn func(string, ...any)) *Feed {
	return &Feed{
		mu: mu, client: client, mode: mode, clock: clock, dataDir: dataDir, persist: persist, log: log, warn: warn,
		schedule: schedule, importance: map[string]float64{}, pollEvery: rtPollIdle,
		http: &http.Client{Timeout: 60 * time.Second},
	}
}

// gtfsKeyTransport sends the Belgian Mobility key in `bmc-partner-key`, only to the feed's own host
// so a redirect elsewhere (e.g. blob storage for the zip) does not leak it.
type gtfsKeyTransport struct{ host, key string }

func (t gtfsKeyTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Host == t.host {
		r = r.Clone(r.Context())
		r.Header.Set("bmc-partner-key", t.key)
	}
	return http.DefaultTransport.RoundTrip(r)
}

// useKey sends key with every GTFS request to baseURL's host.
func (f *Feed) useKey(baseURL, key string) {
	if u, err := url.Parse(baseURL); err == nil && key != "" {
		f.http.Transport = gtfsKeyTransport{host: u.Host, key: key}
	}
}

// ready, tripsFor and importanceOf expect app.mu to be held.
func (f *Feed) ready() bool { return f.stationsReady && (f.mode != "live" || f.timetable != nil) }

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

func readJSON(path string, v any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, v)
}

func fileExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// loadStations reads iRail's station list (English names, the ids the rail graph uses), from the
// saved copy while it is under a week old.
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
			if f.persist {
				if data, err := json.Marshal(savedStations{SavedAtMs: wallClock(), Stations: stations}); err == nil {
					if err := writeFileAtomic(file, data); err != nil {
						f.warn("irail: could not save %s: %v", file, err)
					}
				}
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
	}
	f.stationsReady = true
	f.log("irail: %d stations", len(f.schedule.Stations))
	return nil
}

// loadVehicles (fixture/demo) fetches each vehicle for yesterday and today.
func (f *Feed) loadVehicles(vehicles []string) error {
	now := f.clock()
	for _, date := range relevantServiceDates(now) {
		for _, vehicle := range vehicles {
			res, err := f.client.get("/v1/vehicle", map[string]string{"id": "BE.NMBS." + vehicle, "date": irailDate(date)})
			if err != nil {
				return err
			}
			parsed := parseVehicle(res.body)
			if parsed == nil {
				continue
			}
			trip := tripFromVehicle(parsed, now)
			f.mu.Lock()
			for _, s := range parsed.stops {
				if _, ok := f.schedule.Stations[s.station.ID]; !ok {
					f.schedule.addStation(s.station)
				}
			}
			f.mu.Unlock()
			if f.geometry != nil {
				f.geometry.warmTrip(trip)
			}
			f.mu.Lock()
			f.schedule.TripsByID[trip.ID] = trip
			f.mu.Unlock()
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, t := range f.schedule.TripsByID {
		if _, end := tripWindow(t); end+finishedKeepMs < now {
			delete(f.schedule.TripsByID, id)
		}
	}
	f.byDate = nil
	for _, t := range f.schedule.TripsByID {
		for _, s := range t.Stops {
			f.importance[s.StopID]++
		}
	}
	return nil
}

func (f *Feed) start() {
	if f.mode != "live" || f.stopCh != nil {
		return
	}
	f.stopCh, f.done = make(chan struct{}), make(chan struct{})
	go func() {
		defer close(f.done)
		for {
			f.liveStep()
			select {
			case <-f.stopCh:
				return
			case <-time.After(5 * time.Second):
			}
		}
	}()
}

func (f *Feed) stop() {
	if f.stopCh != nil {
		close(f.stopCh)
		<-f.done
	}
}

func (f *Feed) failed(what string, err error) {
	f.warn("gtfs: %s: %v", what, err)
	f.mu.Lock()
	f.errors++
	f.mu.Unlock()
}

// liveStep loads the timetable once per service day and polls GTFS-RT while it is due.
func (f *Feed) liveStep() {
	now := f.clock()
	if today := brusselsDate(now); f.timetableDay != today && time.Now().After(f.retryAt) {
		if err := f.loadTimetable(now); err != nil {
			f.failed("timetable", err)
			f.retryAt = time.Now().Add(5 * time.Minute)
		} else {
			f.timetableDay, f.lastPoll = today, time.Time{}
		}
	}
	if f.timetable == nil {
		return
	}
	every := rtPollIdle
	if f.wanted == nil || f.wanted() {
		every = rtPollActive
	}
	f.mu.Lock()
	f.pollEvery = every
	f.mu.Unlock()
	if time.Since(f.lastPoll) < every {
		return
	}
	f.lastPoll = time.Now()
	if err := f.pollRealtime(); err != nil {
		// Trains keep the last known delays. Warn once per outage, not on every poll.
		if f.rtFailures == 0 {
			f.failed("realtime", err)
		} else {
			debugf("gtfs: realtime still failing (%d in a row): %v", f.rtFailures+1, err)
		}
		f.rtFailures++
	} else {
		if f.rtFailures > 0 || !f.rtLogged {
			f.log("gtfs: realtime ok, %d trips with live updates%s", len(f.rt.trips), recoveredNote(f.rtFailures))
		}
		f.rtFailures, f.rtLogged = 0, true
		debugf("gtfs: realtime poll ok, %d trips with live updates, feed %.0f s old", len(f.rt.trips), (f.clock()-f.rt.generatedMs)/1000)
	}
	f.rebuild(f.clock())
}

func recoveredNote(failures int) string {
	if failures == 0 {
		return ""
	}
	return fmt.Sprintf(" (back after %d failed polls)", failures)
}

func (f *Feed) loadTimetable(now float64) error {
	path, err := downloadTimetable(f.http, f.gtfsURL, f.dataDir, f.warn)
	if err != nil {
		return err
	}
	started := time.Now()
	dates := relevantServiceDates(now)
	tt, err := loadTimetable(path, dates)
	if err != nil {
		return err
	}
	// Busy stations draw bigger: today's train stops per station.
	importance := map[string]float64{}
	for _, t := range tt.trips {
		if t.days&2 != 0 {
			for _, st := range t.times {
				importance[tt.stops[st.stop].station]++
			}
		}
	}
	f.mu.Lock()
	f.timetable, f.importance = tt, importance
	f.mu.Unlock()
	f.log("gtfs: %d trains on %s (%.0f ms)", len(tt.trips), strings.Join(dates, ", "), msSince(started))
	return nil
}

func (f *Feed) pollRealtime() error {
	req, _ := http.NewRequest(http.MethodGet, f.gtfsURL+"/rt/trip-update", nil)
	if f.rtETag != "" {
		req.Header.Set("If-None-Match", f.rtETag)
	}
	res, err := f.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusNotModified {
		f.mu.Lock()
		f.rtFetchMs = f.clock()
		f.mu.Unlock()
		return nil
	}
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	rt, err := parseRealtime(data)
	if err != nil {
		return err
	}
	f.rt, f.rtETag = rt, res.Header.Get("ETag")
	f.mu.Lock()
	f.rtFetchMs, f.rtGeneratedMs = f.clock(), rt.generatedMs
	f.mu.Unlock()
	return nil
}

// rebuild replaces the trips with those running from 30 min ago to 3 h ahead, with live data.
func (f *Feed) rebuild(now float64) {
	tt, rt := f.timetable, f.rt
	fetchedAt := now
	if rt != nil {
		fetchedAt = rt.generatedMs
	}
	f.mu.Lock()
	next := map[string]*Trip{}
	var changed []*Trip
	for d, date := range tt.dates {
		baseMs := serviceDateBase(date) * 1000
		compact := strings.ReplaceAll(date, "-", "")
		for _, gt := range tt.trips {
			if gt.days&(1<<d) == 0 {
				continue
			}
			startMs := baseMs + float64(gt.times[0].dep)*1000
			endMs := baseMs + float64(gt.times[len(gt.times)-1].arr)*1000
			if startMs > now+lookAheadMs || endMs+maxDelaySec*1000+finishedKeepMs < now {
				continue
			}
			for _, st := range gt.times {
				id := tt.stops[st.stop].station
				if _, ok := f.schedule.Stations[id]; !ok {
					if s, ok := tt.stations[id]; ok {
						f.schedule.addStation(s)
					}
				}
			}
			var u *rtTripUpdate
			if rt != nil {
				u = rt.trips[gt.id+"|"+compact]
				if u == nil {
					u = rt.byPattern[tripPattern(gt.id)+"|"+compact]
				}
			}
			trip := tt.buildTrip(gt, date, u, f.schedule.Stations, fetchedAt)
			if _, end := tripWindow(trip); end+finishedKeepMs < now {
				continue
			}
			if _, dup := next[trip.ID]; dup {
				continue
			}
			next[trip.ID] = trip
			if prev := f.schedule.TripsByID[trip.ID]; prev == nil || routeKey(prev) != routeKey(trip) {
				changed = append(changed, trip)
			}
		}
	}
	f.mu.Unlock()
	if f.geometry != nil {
		for _, t := range changed {
			f.geometry.warmTrip(t)
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.geometry != nil {
		for id, prev := range f.schedule.TripsByID {
			if t := next[id]; t == nil || routeKey(prev) != routeKey(t) {
				f.geometry.forgetTrip(id)
			}
		}
	}
	f.schedule.TripsByID = next
	f.byDate = nil
}

func routeKey(t *Trip) string {
	ids := make([]string, len(t.Stops))
	for i, s := range t.Stops {
		ids[i] = s.StopID + "@" + s.Platform // a platform change moves the train to another track
	}
	return strings.Join(ids, "|")
}

type FeedStatus struct {
	Stations int `json:"stations"`
	Trips    int `json:"trips"`
	// Seconds since NMBS generated the real-time data on the map; null before the first poll.
	AgeSec      *float64 `json:"ageSec"`
	LastFetchMs *float64 `json:"lastFetchMs"`
	PollSec     float64  `json:"pollSec"`
	Stale       bool     `json:"stale"`
	Errors      int      `json:"errors"`
}

func ptr[T any](v T) *T { return &v }

// status expects app.mu to be held.
func (f *Feed) status() FeedStatus {
	s := FeedStatus{Stations: len(f.schedule.Stations), Trips: len(f.schedule.TripsByID),
		PollSec: f.pollEvery.Seconds(), Errors: f.errors}
	if f.mode != "live" {
		return s
	}
	if f.rtGeneratedMs > 0 {
		s.AgeSec = ptr(jsRound(math.Max(0, f.clock()-f.rtGeneratedMs) / 1000))
	}
	if f.rtFetchMs > 0 {
		s.LastFetchMs = ptr(f.rtFetchMs)
	}
	// Idle polling is slow on purpose; only call it stale past the current interval plus slack.
	s.Stale = s.AgeSec == nil || *s.AgeSec > staleAfterSec+s.PollSec
	return s
}
