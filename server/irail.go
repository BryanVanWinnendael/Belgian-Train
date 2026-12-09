package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Mirrors scripts/lib/irail/{limiter,client,parse,fixture}.ts.

// TokenBucket is the one rate limit shared by every iRail request (feed and compositions).
type TokenBucket struct {
	mu           sync.Mutex
	rate         float64
	capacity     float64
	tokens       float64
	lastRefill   float64
	blockedUntil float64
	clock        func() float64
}

func newTokenBucket(rate float64) *TokenBucket {
	capacity := math.Max(1, math.Min(iRailBurst, math.Ceil(rate*2)))
	now := wallClock()
	return &TokenBucket{rate: rate, capacity: capacity, tokens: capacity, lastRefill: now, clock: wallClock}
}

func (b *TokenBucket) tryTake(now float64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if now < b.blockedUntil {
		return false
	}
	elapsed := math.Max(0, now-b.lastRefill) / 1000
	b.tokens = math.Min(b.capacity, b.tokens+elapsed*b.rate)
	b.lastRefill = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (b *TokenBucket) penalize(retryAfterMs float64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.blockedUntil = math.Max(b.blockedUntil, b.clock()+math.Max(0, retryAfterMs))
}

func (b *TokenBucket) acquire() {
	for {
		now := b.clock()
		if b.tryTake(now) {
			return
		}
		b.mu.Lock()
		wait := math.Max(50, math.Max(b.blockedUntil-now, 1000/b.rate))
		b.mu.Unlock()
		time.Sleep(time.Duration(math.Min(wait, 5000)) * time.Millisecond)
	}
}

type irailResponse struct {
	status       int
	body         any
	cacheControl string
}

var errRateLimited = errors.New("iRail rate limit (HTTP 429)")

type clientStats struct {
	requests, errors, rateLimited int
	lastFetchMs                   *float64
}

// IrailClient is the only place that talks to api.irail.be.
type IrailClient struct {
	cfg     *Config
	http    *http.Client
	limiter *TokenBucket // nil in fixture mode
	clock   func() float64
	mu      sync.Mutex
	stats   clientStats
}

func (c *IrailClient) requestsPerSec() float64 {
	if c.limiter == nil {
		return 0
	}
	return c.limiter.rate
}

func (c *IrailClient) snapshotStats() clientStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.stats
}

func (c *IrailClient) count(f func(*clientStats)) {
	c.mu.Lock()
	f(&c.stats)
	c.mu.Unlock()
}

func (c *IrailClient) get(path string, params map[string]string) (irailResponse, error) {
	if c.limiter != nil {
		c.limiter.acquire()
	}
	query := url.Values{"format": {"json"}, "lang": {"en"}}
	for k, v := range params {
		query.Set(k, v)
	}
	req, _ := http.NewRequest(http.MethodGet, strings.TrimSuffix(c.cfg.IRailBaseURL, "/")+path+"?"+query.Encode(), nil)
	req.Header.Set("User-Agent", c.cfg.IRailUserAgent)
	req.Header.Set("Accept", "application/json")
	c.count(func(s *clientStats) { s.requests++ })
	res, err := c.http.Do(req)
	if err != nil {
		c.count(func(s *clientStats) { s.errors++ })
		return irailResponse{}, err
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		c.count(func(s *clientStats) { s.rateLimited++ })
		retry, _ := strconv.ParseFloat(res.Header.Get("Retry-After"), 64)
		if c.limiter != nil {
			if retry > 0 {
				c.limiter.penalize(retry * 1000)
			} else {
				c.limiter.penalize(5000)
			}
		}
		return irailResponse{}, errRateLimited
	}
	cacheControl := res.Header.Get("Cache-Control")
	setFetched := func() {
		now := c.clock()
		c.count(func(s *clientStats) { s.lastFetchMs = &now })
	}
	// Unknown vehicles/stations: a normal answer, not an outage.
	if res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusBadRequest {
		setFetched()
		return irailResponse{status: res.StatusCode, cacheControl: cacheControl}, nil
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		c.count(func(s *clientStats) { s.errors++ })
		return irailResponse{}, fmt.Errorf("iRail %s returned HTTP %d", path, res.StatusCode)
	}
	var body any
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return irailResponse{}, err
	}
	setFetched()
	return irailResponse{status: res.StatusCode, body: body, cacheControl: cacheControl}, nil
}

// ---- parse.ts ----
// Every iRail JSON value is a string; lists can be a single object when they hold one item.

type jsonObj = map[string]any

func record(v any) jsonObj {
	if m, ok := v.(jsonObj); ok {
		return m
	}
	return jsonObj{}
}

func list(v any) []jsonObj {
	switch t := v.(type) {
	case []any:
		out := make([]jsonObj, 0, len(t))
		for _, item := range t {
			out = append(out, record(item))
		}
		return out
	case jsonObj:
		return []jsonObj{t}
	}
	return nil
}

func text(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	}
	return ""
}

// num is Number(value) with a fallback for missing, empty and non-numeric values.
func num(v any, fallback float64) float64 {
	switch t := v.(type) {
	case float64:
		return t
	case bool:
		if t {
			return 1
		}
		return 0
	case string:
		if strings.TrimSpace(t) == "" {
			if t == "" {
				return fallback
			}
			return 0
		}
		if n, ok := parseNum(t); ok {
			return n
		}
	}
	return fallback
}

func flag(v any) bool { return v == "1" || v == 1.0 || v == true }

var busRe = regexp.MustCompile(`(?i)BUS`)

// isTrainType: buses and other replacement services appear on liveboards but are not trains.
func isTrainType(typ, vehicle string) bool {
	return !busRe.MatchString(typ) && !busRe.MatchString(vehicle)
}

var vehiclePrefixRe = regexp.MustCompile(`(?i)^BE\.NMBS\.`)

func vehicleKey(id string) string {
	return strings.ToUpper(vehiclePrefixRe.ReplaceAllString(strings.TrimSpace(id), ""))
}

// irailDate turns 2026-06-16 into 160626, the date format of the vehicle and composition endpoints.
func irailDate(serviceDate string) string {
	parts := strings.Split(serviceDate, "-")
	if len(parts) < 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" || len(parts[0]) < 2 {
		return strings.ReplaceAll(serviceDate, "-", "")
	}
	return parts[2] + parts[1] + parts[0][2:]
}

type Station struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Lat  float64 `json:"lat"`
	Lon  float64 `json:"lon"`
}

func stationFrom(info jsonObj, fallbackName string) (Station, bool) {
	id := text(info["id"])
	lon := num(info["locationX"], math.NaN())
	lat := num(info["locationY"], math.NaN())
	if id == "" || math.IsNaN(lat) || math.IsNaN(lon) || (lat == 0 && lon == 0) {
		return Station{}, false
	}
	name := text(info["standardname"])
	if name == "" {
		name = text(info["name"])
	}
	if name == "" {
		name = fallbackName
	}
	if name == "" {
		name = id
	}
	return Station{ID: id, Name: name, Lat: lat, Lon: lon}, true
}

func parseStations(payload any) []Station {
	var out []Station
	for _, row := range list(record(payload)["station"]) {
		if s, ok := stationFrom(row, ""); ok {
			out = append(out, s)
		}
	}
	return out
}

type liveboardDeparture struct {
	vehicle string
	time    float64
}

func parseLiveboard(payload any) []liveboardDeparture {
	var out []liveboardDeparture
	for _, row := range list(record(record(payload)["departures"])["departure"]) {
		info := record(row["vehicleinfo"])
		name := text(row["vehicle"])
		if name == "" {
			name = text(info["name"])
		}
		d := liveboardDeparture{vehicle: vehicleKey(name), time: num(row["time"], 0)}
		if d.vehicle != "" && d.time > 0 && isTrainType(text(info["type"]), d.vehicle) {
			out = append(out, d)
		}
	}
	return out
}

type vehicleStop struct {
	station                  Station
	schedArr, schedDep       float64
	arrDelay, depDelay       float64
	arrCanceled, depCanceled bool
	platform                 string
	platformChanged          bool
	occupancy                string // low, medium, high; "" when unknown
}

type parsedVehicle struct {
	vehicle, category, label, serviceDate string
	stops                                 []vehicleStop
}

var (
	leadingLettersRe = regexp.MustCompile(`^[A-Z]+`)
	connectionDateRe = regexp.MustCompile(`/(\d{4})(\d{2})(\d{2})/`)
)

// parseVehicle reads /v1/vehicle. The service date comes from the departureConnection URI,
// else the Brussels date of the first scheduled departure.
func parseVehicle(payload any) *parsedVehicle {
	root := record(payload)
	info := record(root["vehicleinfo"])
	name := text(root["vehicle"])
	if name == "" {
		name = text(info["name"])
	}
	vehicle := vehicleKey(name)
	typ := text(info["type"])
	if typ == "" {
		typ = leadingLettersRe.FindString(vehicle)
	}
	if vehicle == "" || !isTrainType(typ, vehicle) {
		return nil
	}
	var stops []vehicleStop
	connectionDate := ""
	for _, row := range list(record(root["stops"])["stop"]) {
		station, ok := stationFrom(record(row["stationinfo"]), text(row["station"]))
		if !ok {
			continue
		}
		t := num(row["time"], 0)
		schedDep := num(row["scheduledDepartureTime"], t)
		schedArr := num(row["scheduledArrivalTime"], schedDep)
		if schedArr == 0 && schedDep == 0 {
			continue
		}
		delay := num(row["delay"], 0)
		canceled := flag(row["canceled"])
		stop := vehicleStop{
			station:     station,
			schedArr:    schedArr,
			arrDelay:    num(row["arrivalDelay"], delay),
			depDelay:    num(row["departureDelay"], delay),
			arrCanceled: canceled,
			depCanceled: canceled,
		}
		// iRail sends "?" when the platform is unknown; platforminfo.normal is "0" after a change.
		if p := text(row["platform"]); p != "?" {
			stop.platform = p
			stop.platformChanged = p != "" && text(record(row["platforminfo"])["normal"]) == "0"
		}
		// SNCB's occupancy forecast for leaving this stop.
		switch o := text(record(row["occupancy"])["name"]); o {
		case "low", "medium", "high":
			stop.occupancy = o
		}
		if stop.schedArr == 0 {
			stop.schedArr = schedDep
		}
		dep := schedDep
		if dep == 0 {
			dep = schedArr
		}
		stop.schedDep = math.Max(dep, schedArr)
		if v, ok := row["arrivalCanceled"]; ok {
			stop.arrCanceled = flag(v)
		}
		if v, ok := row["departureCanceled"]; ok {
			stop.depCanceled = flag(v)
		}
		stops = append(stops, stop)
		if connectionDate == "" {
			if m := connectionDateRe.FindStringSubmatch(text(row["departureConnection"])); m != nil {
				connectionDate = m[1] + "-" + m[2] + "-" + m[3]
			}
		}
	}
	if len(stops) < 2 {
		return nil
	}
	number := text(info["number"])
	if number == "" {
		number = leadingLettersRe.ReplaceAllString(vehicle, "")
	}
	label := text(info["shortname"])
	if label == "" {
		label = strings.TrimSpace(typ + " " + number)
	}
	if connectionDate == "" {
		connectionDate = brusselsDate(stops[0].schedDep * 1000)
	}
	return &parsedVehicle{vehicle: vehicle, category: typ, label: label, serviceDate: connectionDate, stops: stops}
}

// ---- fixture.ts ----
// Offline stand-in for api.irail.be (tests, e2e, demos). It answers through an
// http.RoundTripper, so the same client, parser and feed code run as in production.

type fixtureStop struct {
	Station  string  `json:"station"`
	Time     string  `json:"time"`
	Arr      string  `json:"arr"`
	Dep      string  `json:"dep"`
	Delay    float64 `json:"delay"`
	Canceled bool    `json:"canceled"`
}

type fixtureTrip struct {
	Vehicle  string        `json:"vehicle"`
	Canceled bool          `json:"canceled"`
	Stops    []fixtureStop `json:"stops"`
}

type irailFixture struct {
	Stations []Station     `json:"stations"`
	Trips    []fixtureTrip `json:"trips"`
	// Served as-is in iRail's /v1/disturbances shape.
	Disturbances []jsonObj `json:"disturbances"`
}

func loadFixture(path string) (*irailFixture, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var f irailFixture
	return &f, json.Unmarshal(data, &f)
}

const liveboardWindowSec = 3 * 3600

type fixtureTransport struct {
	fixture  *irailFixture
	stations map[string]Station
	clock    func() float64
}

func newFixtureTransport(f *irailFixture, clock func() float64) *fixtureTransport {
	t := &fixtureTransport{fixture: f, stations: map[string]Station{}, clock: clock}
	for _, s := range f.Stations {
		t.stations[s.ID] = s
	}
	return t
}

func fmtNum(v float64) string { return strconv.FormatFloat(v, 'f', -1, 64) }
func fmtFlag(v bool) string {
	if v {
		return "1"
	}
	return "0"
}

func stationInfo(s Station) jsonObj {
	return jsonObj{
		"@id":          "http://irail.be/stations/NMBS/" + strings.TrimPrefix(s.ID, "BE.NMBS."),
		"id":           s.ID,
		"name":         s.Name,
		"standardname": s.Name,
		"locationX":    fmtNum(s.Lon),
		"locationY":    fmtNum(s.Lat),
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func serviceTimeToEpoch(serviceDate, value string) float64 {
	seconds, _ := parseServiceTime(value)
	return serviceSecondsToEpoch(serviceDate, seconds)
}

func fixtureStopTimes(stop fixtureStop, serviceDate string) (float64, float64) {
	arr := serviceTimeToEpoch(serviceDate, firstNonEmpty(stop.Arr, stop.Time, stop.Dep, "00:00"))
	dep := serviceTimeToEpoch(serviceDate, firstNonEmpty(stop.Dep, stop.Time, stop.Arr, "00:00"))
	return arr, dep
}

func (t *fixtureTransport) vehicle(id, date string) (int, any) {
	key := strings.TrimPrefix(id, "BE.NMBS.")
	var trip *fixtureTrip
	for i := range t.fixture.Trips {
		if t.fixture.Trips[i].Vehicle == key {
			trip = &t.fixture.Trips[i]
			break
		}
	}
	if trip == nil {
		return 404, jsonObj{"error": 404, "message": "JourneyNotFoundException"}
	}
	serviceDate := brusselsDate(t.clock())
	if len(date) == 6 {
		serviceDate = "20" + date[4:6] + "-" + date[2:4] + "-" + date[0:2]
	}
	compact := strings.ReplaceAll(serviceDate, "-", "")
	typ := leadingLettersRe.FindString(key)
	number := leadingLettersRe.ReplaceAllString(key, "")
	stops := make([]any, 0, len(trip.Stops))
	for index, stop := range trip.Stops {
		station := t.stations[stop.Station]
		arr, dep := fixtureStopTimes(stop, serviceDate)
		canceled := trip.Canceled || stop.Canceled
		at := arr
		if index == 0 {
			at = dep
		}
		stops = append(stops, jsonObj{
			"id":                     strconv.Itoa(index),
			"station":                station.Name,
			"stationinfo":            stationInfo(station),
			"time":                   fmtNum(at),
			"scheduledArrivalTime":   fmtNum(arr),
			"scheduledDepartureTime": fmtNum(dep),
			"delay":                  fmtNum(stop.Delay),
			"arrivalDelay":           fmtNum(stop.Delay),
			"departureDelay":         fmtNum(stop.Delay),
			"canceled":               fmtFlag(canceled),
			"arrivalCanceled":        fmtFlag(canceled),
			"departureCanceled":      fmtFlag(canceled),
			"platform":               strconv.Itoa(index%9 + 1),
			"platforminfo":           jsonObj{"name": strconv.Itoa(index%9 + 1), "normal": "1"},
			"occupancy":              jsonObj{"name": []string{"low", "medium", "high"}[index%3]},
			"left":                   "0",
			"arrived":                "0",
			"isExtraStop":            "0",
			"departureConnection":    "http://irail.be/connections/" + strings.TrimPrefix(station.ID, "BE.NMBS.00") + "/" + compact + "/" + key,
		})
	}
	return 200, jsonObj{
		"version":   "1.4",
		"timestamp": fmtNum(math.Floor(t.clock() / 1000)),
		"vehicle":   "BE.NMBS." + key,
		"vehicleinfo": jsonObj{
			"name": "BE.NMBS." + key, "shortname": typ + " " + number, "number": number, "type": typ,
			"locationX": "0", "locationY": "0", "@id": "http://irail.be/vehicle/" + key,
		},
		"stops": jsonObj{"number": strconv.Itoa(len(stops)), "stop": stops},
	}
}

func (t *fixtureTransport) liveboard(stationID string) (int, any) {
	station, ok := t.stations[stationID]
	if !ok {
		return 400, jsonObj{"error": 400, "message": "Unknown station"}
	}
	nowSec := t.clock() / 1000
	departures := []any{}
	for _, serviceDate := range relevantServiceDates(t.clock()) {
		for _, trip := range t.fixture.Trips {
			for index, stop := range trip.Stops {
				if stop.Station != stationID || index == len(trip.Stops)-1 {
					continue
				}
				_, dep := fixtureStopTimes(stop, serviceDate)
				if math.Abs(dep-nowSec) > liveboardWindowSec {
					continue
				}
				last := t.stations[trip.Stops[len(trip.Stops)-1].Station]
				number := leadingLettersRe.ReplaceAllString(trip.Vehicle, "")
				typ := leadingLettersRe.FindString(trip.Vehicle)
				departures = append(departures, jsonObj{
					"id": strconv.Itoa(len(departures)), "station": last.Name, "stationinfo": stationInfo(last),
					"time": fmtNum(dep), "delay": fmtNum(stop.Delay), "canceled": fmtFlag(trip.Canceled || stop.Canceled),
					"left": "0", "isExtra": "0", "vehicle": "BE.NMBS." + trip.Vehicle,
					"vehicleinfo": jsonObj{"name": "BE.NMBS." + trip.Vehicle, "shortname": typ + " " + number, "number": number, "type": typ},
				})
			}
		}
	}
	return 200, jsonObj{
		"version": "1.4", "station": station.Name, "stationinfo": stationInfo(station),
		"departures": jsonObj{"number": strconv.Itoa(len(departures)), "departure": departures},
	}
}

func (t *fixtureTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	params := req.URL.Query()
	status, body := 404, any(jsonObj{"error": 404, "message": "Not in fixture"})
	switch req.URL.Path {
	case "/v1/stations":
		rows := make([]any, 0, len(t.fixture.Stations))
		for _, s := range t.fixture.Stations {
			rows = append(rows, stationInfo(s))
		}
		status, body = 200, jsonObj{"version": "1.4", "station": rows}
	case "/v1/liveboard":
		status, body = t.liveboard(params.Get("id"))
	case "/v1/vehicle":
		status, body = t.vehicle(params.Get("id"), params.Get("date"))
	case "/v1/disturbances":
		rows := make([]any, 0, len(t.fixture.Disturbances))
		for _, d := range t.fixture.Disturbances {
			rows = append(rows, d)
		}
		status, body = 200, jsonObj{"version": "1.4", "disturbance": rows}
	}
	data, _ := json.Marshal(body)
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": {"application/json"}, "Cache-Control": {"private"}},
		Body:       io.NopCloser(bytes.NewReader(data)),
		Request:    req,
	}, nil
}
