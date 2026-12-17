package main

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
)

// Position engine; mirrors shared/src/position.ts. Expects app.mu to be held.

type TrainSegment struct {
	FromStopID  string  `json:"fromStopId"`
	ToStopID    string  `json:"toStopId"`
	DepMs       float64 `json:"depMs"`
	ArrMs       float64 `json:"arrMs"`
	GeomID      string  `json:"geomId"`
	Approximate bool    `json:"approximate"`
	LengthM     float64 `json:"lengthM"`
}

type TrainView struct {
	ID          string              `json:"id"`
	Label       string              `json:"label"`
	Category    string              `json:"category"`
	Headsign    string              `json:"headsign"`
	State       string              `json:"state"`
	DelaySec    float64             `json:"delaySec"`
	Cancelled   bool                `json:"cancelled"`
	Segment     *TrainSegment       `json:"segment"`
	TripID      string              `json:"tripId"`
	S0Meters    float64             `json:"s0Meters"`
	S1Meters    float64             `json:"s1Meters"`
	DepMs       float64             `json:"depMs"`
	ArrMs       float64             `json:"arrMs"`
	AtStopID    *string             `json:"atStopId"`
	NextStopID  *string             `json:"nextStopId"`
	SpeedKmh    float64             `json:"speedKmh"`
	UpdatedMs   float64             `json:"updatedMs"`
	ServiceDate string              `json:"serviceDate"`
	Lon         *float64            `json:"lon,omitempty"`
	Lat         *float64            `json:"lat,omitempty"`
	Bearing     *float64            `json:"bearing,omitempty"`
	Composition *CompositionSummary `json:"composition,omitempty"`
	// RouteVersion changes when the trip's stops or platforms do (see routeVersion).
	RouteVersion float64 `json:"routeVersion"`
}

type StopDetail struct {
	StopID          string  `json:"stopId"`
	Name            string  `json:"name"`
	SchedArrSec     float64 `json:"schedArrSec"`
	SchedDepSec     float64 `json:"schedDepSec"`
	PredArrSec      float64 `json:"predArrSec"`
	PredDepSec      float64 `json:"predDepSec"`
	Skipped         bool    `json:"skipped"`
	Occupancy       string  `json:"occupancy,omitempty"`
	Platform        string  `json:"platform,omitempty"`
	PlatformChanged bool    `json:"platformChanged,omitempty"`
}

type TrainDetail struct {
	TrainView
	Stops      []StopDetail `json:"stops"`
	StopOffset *int         `json:"stopOffset,omitempty"`
	// Disturbances whose title names stations on this route (a heuristic; see disturbances.go).
	Disturbances []Disturbance `json:"disturbances,omitempty"`
}

type PredStop struct {
	stopID                 string
	predArrSec, predDepSec float64
	skipped                bool
}

type Prediction struct {
	stops     []PredStop
	cancelled bool
	delaySec  float64
	delaysSec []float64 // departure delay; arrival delay at the terminus
}

// tripPrediction: scheduled + reported delay; a train never leaves before it arrives.
func tripPrediction(t *Trip) *Prediction {
	if t.prediction != nil {
		return t.prediction
	}
	last := len(t.Stops) - 1
	p := &Prediction{stops: make([]PredStop, len(t.Stops)), delaysSec: make([]float64, len(t.Stops)), cancelled: t.Cancelled}
	for i, s := range t.Stops {
		arr := s.ArrSec + s.ArrDelaySec
		p.stops[i] = PredStop{stopID: s.StopID, predArrSec: arr, predDepSec: math.Max(arr, s.DepSec+s.DepDelaySec), skipped: s.Skipped}
		if i == last {
			p.delaysSec[i] = s.ArrDelaySec
		} else {
			p.delaysSec[i] = s.DepDelaySec
		}
	}
	for _, d := range p.delaysSec {
		if d != 0 {
			p.delaySec = jsRound(d)
			break
		}
	}
	t.prediction = p
	return p
}

// positionAt is the shared linear interpolation; ok=false outside the segment.
func positionAt(seg *TrainSegment, g *SegmentGeometry, nowMs, maxSpeedKmh float64) (GeoPoint, float64, float64, bool) {
	duration := seg.ArrMs - seg.DepMs
	if duration <= 0 || nowMs < seg.DepMs || nowMs > seg.ArrMs {
		return GeoPoint{}, 0, 0, false
	}
	progress := math.Max(0, math.Min(1, (nowMs-seg.DepMs)/duration))
	point, bearing := pointAtDistance(g, progress*seg.LengthM)
	speed := math.Min((seg.LengthM/(duration/1000))*3.6, maxSpeedKmh)
	return point, bearing, speed, true
}

const (
	maxDelaySec = 6 * 3600
	maxEarlySec = 3600
)

type Tick struct {
	trains []*TrainView
	upsert []*TrainView
	remove []string
}

type Engine struct {
	cfg        *Config
	schedule   *Schedule
	geometry   *GeometryService
	feed       *Feed
	comps      *CompositionService
	previous   map[string]string
	lastTrains []*TrainView
}

func newEngine(cfg *Config, schedule *Schedule, geometry *GeometryService, feed *Feed, comps *CompositionService) *Engine {
	return &Engine{cfg: cfg, schedule: schedule, geometry: geometry, feed: feed, comps: comps, previous: map[string]string{}}
}

func stateKey(v *TrainView) string {
	var b strings.Builder
	f := func(x float64) { b.WriteString(strconv.FormatFloat(x, 'g', -1, 64)); b.WriteByte('|') }
	s := func(x string) { b.WriteString(x); b.WriteByte('|') }
	s(v.State)
	f(v.DelaySec)
	if v.Cancelled {
		s("1")
	} else {
		s("0")
	}
	if v.Segment != nil {
		s(v.Segment.GeomID)
		f(v.Segment.DepMs)
		f(v.Segment.ArrMs)
	} else {
		s("|0|0")
	}
	f(v.S0Meters)
	f(v.S1Meters)
	s(deref(v.AtStopID))
	s(deref(v.NextStopID))
	f(v.SpeedKmh)
	f(v.RouteVersion)
	// Head lon/lat/bearing are streamed separately every tick.
	if c := v.Composition; c != nil {
		s(c.Source)
		f(float64(c.CarCount))
		f(c.TotalLengthM)
	}
	return b.String()
}

func deref(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (e *Engine) tick(nowMs float64) Tick {
	views := e.snapshot(nowMs)
	upsert := []*TrainView{}
	next := make(map[string]string, len(views))
	for _, v := range views {
		key := stateKey(v)
		next[v.ID] = key
		if e.previous[v.ID] != key {
			upsert = append(upsert, v)
		}
	}
	remove := []string{}
	for id := range e.previous {
		if _, ok := next[id]; !ok {
			remove = append(remove, id)
		}
	}
	e.previous = next
	return Tick{trains: views, upsert: upsert, remove: remove}
}

// snapshot returns current views without touching the diff baseline.
func (e *Engine) snapshot(nowMs float64) []*TrainView {
	views := []*TrainView{}
	for _, serviceDate := range relevantServiceDates(nowMs) {
		nowSec := nowMs/1000 - serviceSecondsToEpoch(serviceDate, 0)
		earliest := nowSec - maxDelaySec
		latest := nowSec + e.cfg.PreDepartureMinutes*60 + maxEarlySec
		for _, t := range e.feed.tripsFor(serviceDate) {
			if len(t.Stops) == 0 || t.Stops[0].DepSec > latest || t.Stops[len(t.Stops)-1].ArrSec < earliest {
				continue
			}
			if v := e.viewFor(t, nowMs); v != nil {
				if e.comps != nil {
					v.Composition = e.comps.summaryFor(v, nowMs).withoutCars()
				}
				views = append(views, v)
			}
		}
	}
	e.unstack(views, nowMs)
	e.lastTrains = views
	return views
}

// unstack moves a train whose head sits on another train's head, facing the same way, to just
// behind it. Coupled trains are separate GTFS trips (IC 740 + IC 19729) and trains with an
// unknown platform share one station node; both were drawn on top of each other.
func (e *Engine) unstack(views []*TrainView, nowMs float64) {
	ordered := slices.Clone(views)
	slices.SortFunc(ordered, func(a, b *TrainView) int { return strings.Compare(a.ID, b.ID) }) // stable leader
	taken := map[string]float64{}                                                              // head spot -> metres of train already standing there
	for _, v := range ordered {
		if v.Cancelled || v.Lon == nil || v.Lat == nil || v.Bearing == nil {
			continue
		}
		spot := fmt.Sprintf("%.5f,%.5f,%d", *v.Lat, *v.Lon, int(math.Round(*v.Bearing/45))%8)
		back := taken[spot]
		length := 78.0 // the client's default train length
		if v.Composition != nil && v.Composition.TotalLengthM > 0 {
			length = v.Composition.TotalLengthM
		}
		taken[spot] = back + length + 5
		if back == 0 {
			continue
		}
		head := v.S0Meters
		if v.State != "AT_STATION" && v.ArrMs > v.DepMs { // as headDistanceAt in shared/src/trip.ts
			head += (v.S1Meters - v.S0Meters) * math.Max(0, math.Min(1, (nowMs-v.DepMs)/(v.ArrMs-v.DepMs)))
		}
		v.S0Meters, v.S1Meters = v.S0Meters-back, v.S1Meters-back
		if trip := e.geometry.trip(v.TripID); trip != nil {
			point, bearing := pointAtDistance(&trip.SegmentGeometry, head-back)
			v.Lon, v.Lat, v.Bearing = ptr(point.Lon), ptr(point.Lat), ptr(bearing)
		}
	}
}

func (e *Engine) activeCount() int      { return len(e.lastTrains) }
func (e *Engine) current() []*TrainView { return e.lastTrains }

func stopIndex(t *Trip, stopID string) int {
	for i, s := range t.Stops {
		if s.StopID == stopID {
			return i
		}
	}
	return 0
}

func (e *Engine) viewFor(t *Trip, nowMs float64) *TrainView {
	p := tripPrediction(t)
	v := &TrainView{
		ID: t.ID, Label: t.Label, Category: t.Category, Headsign: t.Headsign, State: "MOVING",
		DelaySec: p.delaySec, Cancelled: p.cancelled, TripID: t.ID, UpdatedMs: nowMs, ServiceDate: t.ServiceDate,
		RouteVersion: routeVersion(t),
	}
	if p.cancelled {
		v.State = "CANCELLED"
		return v
	}
	base := serviceDateBase(t.ServiceDate)
	toMs := func(sec float64) float64 { return (base + sec) * 1000 }
	stops := make([]PredStop, 0, len(p.stops))
	for _, s := range p.stops {
		if !s.skipped {
			stops = append(stops, s)
		}
	}
	if len(stops) == 0 {
		return nil
	}
	first, last := stops[0], stops[len(stops)-1]
	firstDepMs, lastArrMs := toMs(first.predDepSec), toMs(last.predArrSec)
	nextStop := last.stopID
	for _, s := range stops {
		if toMs(s.predArrSec) > nowMs {
			nextStop = s.stopID
			break
		}
	}
	v.NextStopID = ptr(nextStop)
	v.DepMs, v.ArrMs = firstDepMs, lastArrMs

	distanceAt := func(id string) float64 { return e.geometry.tripDistanceAtStop(t.ID, stopIndex(t, id)) }
	delayAt := func(id string) float64 { return jsRound(p.delaysSec[stopIndex(t, id)]) }
	atStation := func(id string) *TrainView {
		s := distanceAt(id)
		v.State, v.AtStopID, v.S0Meters, v.S1Meters, v.DelaySec = "AT_STATION", ptr(id), s, s, delayAt(id)
		if st, ok := e.schedule.Stations[id]; ok {
			v.Lon, v.Lat = ptr(st.Lon), ptr(st.Lat)
		}
		v.Bearing = ptr(0.0)
		// Stand on the platform track where the routed arrival (or first departure) ends.
		if i := stopIndex(t, id); i > 0 {
			g := e.geometry.getVia(t.Stops[i-1].StopID, t.Stops[i-1].Platform, id, t.Stops[i].Platform)
			if n := len(g.Points); !g.Approximate && n >= 2 {
				v.Lon, v.Lat, v.Bearing = ptr(g.Points[n-1].Lon), ptr(g.Points[n-1].Lat), ptr(bearingDeg(g.Points[n-2], g.Points[n-1]))
			}
		} else if i+1 < len(t.Stops) {
			g := e.geometry.getVia(id, t.Stops[i].Platform, t.Stops[i+1].StopID, t.Stops[i+1].Platform)
			if !g.Approximate && len(g.Points) >= 2 {
				v.Lon, v.Lat, v.Bearing = ptr(g.Points[0].Lon), ptr(g.Points[0].Lat), ptr(bearingDeg(g.Points[0], g.Points[1]))
			}
		}
		return v
	}

	if nowMs < firstDepMs {
		if nowMs < firstDepMs-e.cfg.PreDepartureMinutes*60_000 {
			return nil
		}
		return atStation(first.stopID)
	}
	if nowMs > lastArrMs {
		return nil
	}
	for i, stop := range stops {
		if nowMs >= toMs(stop.predArrSec) && nowMs <= toMs(stop.predDepSec) {
			return atStation(stop.stopID)
		}
		if i+1 >= len(stops) {
			continue
		}
		next := stops[i+1]
		depMs, arrMs := toMs(stop.predDepSec), toMs(next.predArrSec)
		if nowMs >= arrMs || nowMs <= depMs || arrMs <= depMs {
			continue
		}
		g := e.geometry.getVia(stop.stopID, t.Stops[stopIndex(t, stop.stopID)].Platform,
			next.stopID, t.Stops[stopIndex(t, next.stopID)].Platform)
		seg := &TrainSegment{FromStopID: stop.stopID, ToStopID: next.stopID, DepMs: depMs, ArrMs: arrMs,
			GeomID: g.ID, Approximate: g.Approximate, LengthM: g.LengthM}
		point, bearing, speed, ok := positionAt(seg, g, nowMs, e.cfg.MaxSpeedKmh)
		v.Segment, v.DepMs, v.ArrMs = seg, depMs, arrMs
		v.S0Meters, v.S1Meters = distanceAt(stop.stopID), distanceAt(next.stopID)
		v.DelaySec = delayAt(stop.stopID)
		v.SpeedKmh = jsRound(speed)
		if ok {
			v.Lon, v.Lat = ptr(point.Lon), ptr(point.Lat)
		}
		v.Bearing = ptr(bearing)
		return v
	}
	return nil
}

// StationDeparture is one known train still due at a station (GET /api/stations/{id}/departures).
type StationDeparture struct {
	TripID          string  `json:"tripId"`
	Label           string  `json:"label"`
	Category        string  `json:"category"`
	Headsign        string  `json:"headsign"`
	TimeMs          float64 `json:"timeMs"` // scheduled departure, as on a station board
	DelaySec        float64 `json:"delaySec"`
	Cancelled       bool    `json:"cancelled"` // whole train cancelled or this stop skipped
	Platform        string  `json:"platform,omitempty"`
	PlatformChanged bool    `json:"platformChanged,omitempty"`
}

const maxStationDepartures = 60

// departures is the station's departure board: every known trip that still leaves the station
// (by id or same name, as iRail has duplicate ids for some stations), sorted by predicted time.
// Trains ending here are left out, as on a real board.
func (e *Engine) departures(stationID string, nowMs float64) []StationDeparture {
	name := e.schedule.Stations[stationID].Name
	out := []StationDeparture{}
	for _, serviceDate := range relevantServiceDates(nowMs) {
		base := serviceDateBase(serviceDate)
		for _, t := range e.feed.tripsFor(serviceDate) {
			p := tripPrediction(t)
			last := len(t.Stops) - 1
			if last < 1 {
				continue
			}
			for i, s := range t.Stops[:last] {
				if s.StopID != stationID && (name == "" || e.schedule.Stations[s.StopID].Name != name) {
					continue
				}
				if (base+p.stops[i].predDepSec)*1000 < nowMs-60_000 {
					continue
				}
				// Predicted minus scheduled, so the board's "+N'" matches the sort order.
				delay := jsRound(math.Max(0, p.stops[i].predDepSec-s.DepSec))
				out = append(out, StationDeparture{TripID: t.ID, Label: t.Label, Category: t.Category, Headsign: t.Headsign,
					TimeMs: (base + s.DepSec) * 1000, DelaySec: delay, Cancelled: p.cancelled || s.Skipped,
					Platform: s.Platform, PlatformChanged: s.PlatformChanged})
				break
			}
		}
	}
	sort.Slice(out, func(a, b int) bool {
		return out[a].TimeMs+out[a].DelaySec*1000 < out[b].TimeMs+out[b].DelaySec*1000
	})
	if len(out) > maxStationDepartures {
		out = out[:maxStationDepartures]
	}
	return out
}

// detail is the stop list with predicted times, or nil when the trip is not running.
// window returns the next stops plus three past ones.
func (e *Engine) detail(tripID string, nowMs float64, window bool) *TrainDetail {
	t := e.schedule.TripsByID[tripID]
	if t == nil {
		return nil
	}
	p := tripPrediction(t)
	v := e.viewFor(t, nowMs)
	if v == nil {
		return nil
	}
	if e.comps != nil {
		// Same as the live feed; without it the card flips to "loading composition…" on every refresh.
		v.Composition = e.comps.summaryFor(v, nowMs)
	}
	stops := make([]StopDetail, len(t.Stops))
	for i, s := range t.Stops {
		name := s.StopID
		if st, ok := e.schedule.Stations[s.StopID]; ok {
			name = st.Name
		}
		stops[i] = StopDetail{StopID: s.StopID, Name: name, SchedArrSec: s.ArrSec, SchedDepSec: s.DepSec,
			PredArrSec: p.stops[i].predArrSec, PredDepSec: p.stops[i].predDepSec, Skipped: p.stops[i].skipped,
			Occupancy: s.Occupancy, Platform: s.Platform, PlatformChanged: s.PlatformChanged}
	}
	if !window {
		return &TrainDetail{TrainView: *v, Stops: stops}
	}
	find := func(id *string) int {
		if id == nil {
			return -1
		}
		for i, s := range stops {
			if s.StopID == *id {
				return i
			}
		}
		return -1
	}
	focus := 0
	if n := find(v.NextStopID); n >= 0 {
		focus = n
	} else if a := find(v.AtStopID); a >= 0 {
		focus = a
	}
	offset := max(0, focus-3)
	return &TrainDetail{TrainView: *v, Stops: stops[offset:], StopOffset: &offset}
}
