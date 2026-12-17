package main

import (
	"archive/zip"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// NMBS open data: the static GTFS timetable (downloaded once a day) plus the GTFS-RT trip
// updates (delays, cancellations, skipped stops, platform changes), polled as JSON.

type gtfsStop struct{ station, platform string }

type gtfsStopTime struct{ stop, seq, arr, dep int32 } // seconds after the service day's noon-minus-12h

type gtfsTrip struct {
	id, category, number string
	days                 uint8 // bit d set: runs on gtfsTimetable.dates[d]
	times                []gtfsStopTime
}

type gtfsTimetable struct {
	dates    []string // YYYY-MM-DD
	stops    []gtfsStop
	stopIdx  map[string]int32
	stations map[string]Station // GTFS station data by iRail id, for stations the iRail list lacks
	trips    []*gtfsTrip
	version  string // feed_info.txt feed_version, e.g. 2026-12-16: the "date of dataset update" to credit
}

// irailStationID maps gs:nmbssncb:S8814001 / gs:nmbssncb:8814001_10 to BE.NMBS.008814001, the
// id the rail graph and geometry cache use.
func irailStationID(stopID string) string {
	code := strings.TrimPrefix(strings.TrimPrefix(stopID, "gs:nmbssncb:"), "S")
	if i := strings.IndexByte(code, '_'); i >= 0 {
		code = code[:i]
	}
	return "BE.NMBS.00" + code
}

// eachRow calls fn for every row of a file in the zip; get returns a column by header name.
func eachRow(z *zip.Reader, name string, fn func(get func(string) string)) error {
	var file *zip.File
	for _, f := range z.File {
		if f.Name == name {
			file = f
		}
	}
	if file == nil {
		return fmt.Errorf("%s missing", name)
	}
	rc, err := file.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	r := csv.NewReader(rc)
	r.FieldsPerRecord, r.LazyQuotes, r.ReuseRecord = -1, true, true
	header, err := r.Read()
	if err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	cols := map[string]int{}
	for i, h := range header {
		cols[strings.TrimSpace(strings.TrimPrefix(h, string(rune(0xFEFF))))] = i
	}
	var row []string
	get := func(col string) string {
		if i, ok := cols[col]; ok && i < len(row) {
			return strings.TrimSpace(row[i])
		}
		return ""
	}
	for {
		row, err = r.Read()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("%s: %w", name, err)
		}
		fn(get)
	}
}

// gtfsTime reads H:MM:SS (hours may pass 24); -1 when empty or malformed.
func gtfsTime(s string) int32 {
	if v, ok := parseServiceTime(s); ok {
		return int32(v)
	}
	return -1
}

// activeServices is service_id -> bitmask of the dates (YYYYMMDD) it runs on.
func activeServices(z *zip.Reader, dates []string) (map[string]uint8, error) {
	out := map[string]uint8{}
	weekdays := []string{"sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"}
	err := eachRow(z, "calendar.txt", func(get func(string) string) {
		for d, date := range dates {
			t, _ := time.Parse("20060102", date)
			if get(weekdays[t.Weekday()]) == "1" && get("start_date") <= date && date <= get("end_date") {
				out[get("service_id")] |= 1 << d
			}
		}
	})
	if err != nil {
		return nil, err
	}
	return out, eachRow(z, "calendar_dates.txt", func(get func(string) string) {
		for d, date := range dates {
			if get("date") != date {
				continue
			}
			if get("exception_type") == "1" {
				out[get("service_id")] |= 1 << d
			} else {
				out[get("service_id")] &^= 1 << d
			}
		}
	})
}

// loadTimetable reads the trains (no buses) running on the given service dates (YYYY-MM-DD).
func loadTimetable(path string, serviceDates []string) (*gtfsTimetable, error) {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return nil, err
	}
	defer zr.Close()
	z := &zr.Reader
	compact := make([]string, len(serviceDates))
	for i, d := range serviceDates {
		compact[i] = strings.ReplaceAll(d, "-", "")
	}
	services, err := activeServices(z, compact)
	if err != nil {
		return nil, err
	}
	tt := &gtfsTimetable{dates: serviceDates, stopIdx: map[string]int32{}, stations: map[string]Station{}}
	_ = eachRow(z, "feed_info.txt", func(get func(string) string) { tt.version = strings.TrimSpace(get("feed_version")) }) // optional file

	categories := map[string]string{} // route_id -> IC, S1, P...; rail routes only
	err = eachRow(z, "routes.txt", func(get func(string) string) {
		if typ, _ := strconv.Atoi(get("route_type")); typ != 3 && (typ < 700 || typ > 799) {
			categories[get("route_id")] = get("route_short_name")
		}
	})
	if err != nil {
		return nil, err
	}

	byID := map[string]*gtfsTrip{}
	err = eachRow(z, "trips.txt", func(get func(string) string) {
		days := services[get("service_id")]
		category, ok := categories[get("route_id")]
		if days == 0 || !ok || get("trip_short_name") == "" {
			return
		}
		t := &gtfsTrip{id: get("trip_id"), category: category, number: get("trip_short_name"), days: days}
		byID[t.id] = t
		tt.trips = append(tt.trips, t)
	})
	if err != nil {
		return nil, err
	}

	err = eachRow(z, "stops.txt", func(get func(string) string) {
		id := get("stop_id")
		station := irailStationID(id)
		platform := get("platform_code")
		if strings.EqualFold(platform, "TE BEPAL") { // "to be decided"
			platform = ""
		}
		tt.stopIdx[id] = int32(len(tt.stops))
		tt.stops = append(tt.stops, gtfsStop{station: station, platform: platform})
		lat, _ := strconv.ParseFloat(get("stop_lat"), 64)
		lon, _ := strconv.ParseFloat(get("stop_lon"), 64)
		if _, seen := tt.stations[station]; !seen && lat != 0 && lon != 0 {
			tt.stations[station] = Station{ID: station, Name: get("stop_name"), Lat: lat, Lon: lon}
		}
	})
	if err != nil {
		return nil, err
	}

	err = eachRow(z, "stop_times.txt", func(get func(string) string) {
		t := byID[get("trip_id")]
		if t == nil {
			return
		}
		stop, ok := tt.stopIdx[get("stop_id")]
		if !ok {
			return
		}
		seq, _ := strconv.Atoi(get("stop_sequence"))
		t.times = append(t.times, gtfsStopTime{stop: stop, seq: int32(seq), arr: gtfsTime(get("arrival_time")), dep: gtfsTime(get("departure_time"))})
	})
	if err != nil {
		return nil, err
	}
	kept := tt.trips[:0]
	for _, t := range tt.trips {
		if prepareTimes(t) {
			kept = append(kept, t)
		}
	}
	tt.trips = kept
	return tt, nil
}

// prepareTimes sorts a trip's stops and fills times GTFS leaves empty between timepoints.
// False when the trip has fewer than two stops or no usable times.
func prepareTimes(t *gtfsTrip) bool {
	sort.Slice(t.times, func(i, j int) bool { return t.times[i].seq < t.times[j].seq })
	ts := t.times
	if len(ts) < 2 {
		return false
	}
	for i := range ts {
		if ts[i].arr < 0 {
			ts[i].arr = ts[i].dep
		}
		if ts[i].dep < 0 {
			ts[i].dep = ts[i].arr
		}
	}
	if ts[0].dep < 0 || ts[len(ts)-1].arr < 0 {
		return false
	}
	for i := 1; i < len(ts)-1; i++ {
		if ts[i].arr >= 0 {
			continue
		}
		j := i + 1
		for ts[j].arr < 0 {
			j++
		}
		prev, next := ts[i-1].dep, ts[j].arr
		for k := i; k < j; k++ {
			v := prev + (next-prev)*int32(k-i+1)/int32(j-i+1)
			ts[k].arr, ts[k].dep = v, v
		}
	}
	return true
}

// ---- GTFS-RT, as JSON: 64-bit integers sometimes arrive as {"low":…,"high":…,"unsigned":…}.

type flexInt int64

func (v *flexInt) UnmarshalJSON(b []byte) error {
	var n json.Number
	if json.Unmarshal(b, &n) == nil {
		i, err := strconv.ParseFloat(string(n), 64)
		*v = flexInt(i)
		return err
	}
	var s string
	if json.Unmarshal(b, &s) == nil {
		i, _ := strconv.ParseInt(s, 10, 64)
		*v = flexInt(i)
		return nil
	}
	var long struct{ Low, High int64 }
	if err := json.Unmarshal(b, &long); err != nil {
		return err
	}
	*v = flexInt(long.High<<32 | long.Low&0xffffffff)
	return nil
}

type rtEvent struct {
	Time  *flexInt `json:"time"`
	Delay *flexInt `json:"delay"`
}

type rtStopUpdate struct {
	StopSequence         int32    `json:"stopSequence"`
	StopID               string   `json:"stopId"`
	Arrival              *rtEvent `json:"arrival"`
	Departure            *rtEvent `json:"departure"`
	ScheduleRelationship int      `json:"scheduleRelationship"`
}

type rtTripUpdate struct {
	Trip struct {
		TripID               string `json:"tripId"`
		StartDate            string `json:"startDate"`
		ScheduleRelationship int    `json:"scheduleRelationship"`
	} `json:"trip"`
	StopTimeUpdate []rtStopUpdate `json:"stopTimeUpdate"`
}

type rtMessage struct {
	Header struct {
		Timestamp flexInt `json:"timestamp"`
	} `json:"header"`
	Entity []struct {
		TripUpdate *rtTripUpdate `json:"tripUpdate"`
	} `json:"entity"`
}

const (
	rtTripCanceled = 3 // TripDescriptor.CANCELED
	rtStopSkipped  = 1 // StopTimeUpdate.SKIPPED
	rtStopNoData   = 2 // StopTimeUpdate.NO_DATA
)

// realtime is one parsed trip-update feed, keyed by GTFS trip id + "|" + start date (YYYYMMDD).
type realtime struct {
	generatedMs float64
	trips       map[string]*rtTripUpdate
	byPattern   map[string]*rtTripUpdate // same key with tripPattern(tripId)
}

// tripPattern drops the validity suffix of an NMBS trip id
// (gt:nmbssncb:88____:100::<from>:<to>:<stops>:<hhmm>:<until>[:T<hash>]). NMBS publishes identical
// copies of a train under several ids and the trip update may name a copy that does not run that
// day (EC 9256 is updated as its 9258 twin), so a miss on the exact id falls back to this.
func tripPattern(id string) string {
	parts := strings.Split(id, ":")
	if len(parts) < 10 {
		return id
	}
	return strings.Join(parts[:9], ":")
}

func parseRealtime(data []byte) (*realtime, error) {
	var m rtMessage
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	rt := &realtime{generatedMs: float64(m.Header.Timestamp) * 1000, trips: map[string]*rtTripUpdate{}, byPattern: map[string]*rtTripUpdate{}}
	for _, e := range m.Entity {
		if u := e.TripUpdate; u != nil && u.Trip.TripID != "" {
			rt.trips[u.Trip.TripID+"|"+u.Trip.StartDate] = u
			rt.byPattern[tripPattern(u.Trip.TripID)+"|"+u.Trip.StartDate] = u
		}
	}
	return rt, nil
}

// eventDelay is the reported delay, or the predicted time minus the scheduled one.
func eventDelay(ev *rtEvent, schedEpoch float64) (float64, bool) {
	switch {
	case ev == nil:
		return 0, false
	case ev.Delay != nil:
		return float64(*ev.Delay), true
	case ev.Time != nil && *ev.Time > 0:
		return float64(*ev.Time) - schedEpoch, true
	}
	return 0, false
}

// buildTrip turns a timetable trip plus its trip update (nil when none) into a Trip. A stop without
// an update keeps the delay of the stop before it, as GTFS-RT propagates delays downstream.
func (tt *gtfsTimetable) buildTrip(gt *gtfsTrip, serviceDate string, u *rtTripUpdate, stations map[string]Station, fetchedAtMs float64) *Trip {
	base := serviceDateBase(serviceDate)
	updates := map[int32]*rtStopUpdate{}
	if u != nil {
		for i := range u.StopTimeUpdate {
			updates[u.StopTimeUpdate[i].StopSequence] = &u.StopTimeUpdate[i]
		}
	}
	stops := make([]TripStop, len(gt.times))
	carry := 0.0
	allSkipped := true
	for i, st := range gt.times {
		s := tt.stops[st.stop]
		ts := TripStop{StopID: s.station, ArrSec: float64(st.arr), DepSec: float64(st.dep),
			ArrDelaySec: carry, DepDelaySec: carry, Platform: s.platform}
		if up := updates[st.seq]; up != nil {
			ts.Skipped = up.ScheduleRelationship == rtStopSkipped
			if up.ScheduleRelationship != rtStopNoData {
				arr, hasArr := eventDelay(up.Arrival, base+ts.ArrSec)
				dep, hasDep := eventDelay(up.Departure, base+ts.DepSec)
				if !hasArr {
					arr = dep
				}
				if !hasDep {
					dep = arr
				}
				if hasArr || hasDep {
					ts.ArrDelaySec, ts.DepDelaySec, carry = arr, dep, dep
				}
			}
			// The live stop id names the platform the train actually uses.
			if idx, ok := tt.stopIdx[up.StopID]; ok && up.StopID != "" {
				if p := tt.stops[idx].platform; p != "" && p != ts.Platform {
					ts.PlatformChanged, ts.Platform = ts.Platform != "", p
				}
			}
		}
		allSkipped = allSkipped && ts.Skipped
		stops[i] = ts
	}
	vehicle := gt.category + gt.number
	headsign := stations[stops[len(stops)-1].StopID].Name
	return &Trip{
		ID: tripIDOf(vehicle, serviceDate), Vehicle: vehicle, Category: gt.category, Label: gt.category + " " + gt.number,
		Headsign: headsign, ServiceDate: serviceDate, Stops: stops, FetchedAtMs: fetchedAtMs,
		Cancelled: allSkipped || (u != nil && u.Trip.ScheduleRelationship == rtTripCanceled),
	}
}

// ---- downloads ----

const gtfsZipMaxAge = 20 * time.Hour

// downloadTimetable refreshes data/gtfs/nmbssncb.zip when it is missing or older than a day's
// worth of changes, and returns its path. A failed download keeps an existing copy.
func downloadTimetable(client *http.Client, baseURL, dataDir string, warn func(string, ...any)) (string, error) {
	path := filepath.Join(dataDir, "gtfs", "nmbssncb.zip")
	if info, err := os.Stat(path); err == nil && time.Since(info.ModTime()) < gtfsZipMaxAge {
		return path, nil
	}
	err := func() error {
		res, err := client.Get(baseURL + "/static")
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("GTFS download: HTTP %d", res.StatusCode)
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		tmp := path + ".tmp"
		out, err := os.Create(tmp)
		if err != nil {
			return err
		}
		if _, err := io.Copy(out, res.Body); err != nil {
			out.Close()
			return err
		}
		if err := out.Close(); err != nil {
			return err
		}
		zr, err := zip.OpenReader(tmp) // a truncated zip must not replace a good one
		if err != nil {
			return err
		}
		zr.Close()
		return os.Rename(tmp, path)
	}()
	if err != nil && fileExists(path) {
		warn("gtfs: download failed, using the old timetable: %v", err)
		return path, nil
	}
	return path, err
}
