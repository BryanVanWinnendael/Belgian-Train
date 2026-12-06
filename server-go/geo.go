package main

import (
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata" // the runtime image has no zoneinfo
)

// Port of shared/src/time.ts and shared/src/geo.ts.

var brussels = func() *time.Location {
	loc, err := time.LoadLocation("Europe/Brussels")
	if err != nil {
		panic(err)
	}
	return loc
}()

// jsRound is Math.round: halves round towards +Infinity (math.Round rounds away from zero).
func jsRound(x float64) float64 { return math.Floor(x + 0.5) }

// serviceDateBase is "local noon minus 12 hours" of a service date, in epoch seconds,
// which keeps DST change days correct. Returns 0 for a malformed date.
func serviceDateBase(serviceDate string) float64 {
	day, err := time.ParseInLocation("2006-01-02", serviceDate, brussels)
	if err != nil {
		return 0
	}
	noon := time.Date(day.Year(), day.Month(), day.Day(), 12, 0, 0, 0, brussels)
	return float64(noon.Unix() - 12*3600)
}

func serviceSecondsToEpoch(serviceDate string, seconds float64) float64 {
	return serviceDateBase(serviceDate) + seconds
}

var serviceTimeRe = regexp.MustCompile(`^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$`)

func parseServiceTime(value string) (float64, bool) {
	m := serviceTimeRe.FindStringSubmatch(strings.TrimSpace(value))
	if m == nil {
		return 0, false
	}
	h, _ := strconv.Atoi(m[1])
	mi, _ := strconv.Atoi(m[2])
	s := 0
	if m[3] != "" {
		s, _ = strconv.Atoi(m[3])
	}
	return float64(h*3600 + mi*60 + s), true
}

func brusselsDate(epochMs float64) string {
	return time.UnixMilli(int64(epochMs)).In(brussels).Format("2006-01-02")
}

func addDays(serviceDate string, days int) string {
	day, err := time.ParseInLocation("2006-01-02", serviceDate, brussels)
	if err != nil {
		return ""
	}
	return day.AddDate(0, 0, days).Format("2006-01-02")
}

// relevantServiceDates is yesterday plus today, for trips running past midnight.
func relevantServiceDates(nowMs float64) []string {
	today := brusselsDate(nowMs)
	return []string{addDays(today, -1), today}
}

type GeoPoint struct {
	Lon float64 `json:"lon"`
	Lat float64 `json:"lat"`
}

type SegmentGeometry struct {
	ID          string     `json:"id"`
	Points      []GeoPoint `json:"points"`
	CumulativeM []float64  `json:"cumulativeM"`
	LengthM     float64    `json:"lengthM"`
	Approximate bool       `json:"approximate"`
}

type TripSection struct {
	StartM      float64 `json:"startM"`
	EndM        float64 `json:"endM"`
	Approximate bool    `json:"approximate"`
	FromStopID  string  `json:"fromStopId"`
	ToStopID    string  `json:"toStopId"`
}

type TripGeometry struct {
	SegmentGeometry
	TripID   string        `json:"tripId"`
	Sections []TripSection `json:"sections"`
}

const earthRadiusM = 6371000.0

func toRad(deg float64) float64 { return (deg * math.Pi) / 180 }
func toDeg(rad float64) float64 { return (rad * 180) / math.Pi }

func haversine(aLat, aLon, bLat, bLon float64) float64 {
	dLat := toRad(bLat - aLat)
	dLon := toRad(bLon - aLon)
	s1 := math.Sin(dLat / 2)
	s2 := math.Sin(dLon / 2)
	h := s1*s1 + math.Cos(toRad(aLat))*math.Cos(toRad(bLat))*s2*s2
	return 2 * earthRadiusM * math.Asin(math.Min(1, math.Sqrt(h)))
}

func distanceM(a, b GeoPoint) float64 { return haversine(a.Lat, a.Lon, b.Lat, b.Lon) }

func bearingDeg(a, b GeoPoint) float64 {
	lat1 := toRad(a.Lat)
	lat2 := toRad(b.Lat)
	dLon := toRad(b.Lon - a.Lon)
	y := math.Sin(dLon) * math.Cos(lat2)
	x := math.Cos(lat1)*math.Sin(lat2) - math.Sin(lat1)*math.Cos(lat2)*math.Cos(dLon)
	return math.Mod(toDeg(math.Atan2(y, x))+360, 360)
}

func makeGeometry(id string, points []GeoPoint, approximate bool) *SegmentGeometry {
	if points == nil {
		points = []GeoPoint{}
	}
	cumulative := make([]float64, 1, max(1, len(points)))
	for i := 1; i < len(points); i++ {
		cumulative = append(cumulative, cumulative[i-1]+distanceM(points[i-1], points[i]))
	}
	return &SegmentGeometry{ID: id, Points: points, CumulativeM: cumulative, LengthM: cumulative[len(cumulative)-1], Approximate: approximate}
}

func pointAtDistanceRaw(g *SegmentGeometry, metres float64) (GeoPoint, GeoPoint, GeoPoint) {
	target := math.Max(0, math.Min(metres, g.LengthM))
	index := 1
	for index < len(g.CumulativeM)-1 && g.CumulativeM[index] < target {
		index++
	}
	start := g.Points[index-1]
	end := start
	if index < len(g.Points) {
		end = g.Points[index]
	}
	var span, before float64
	if index < len(g.CumulativeM) {
		span = g.CumulativeM[index] - g.CumulativeM[index-1]
		before = g.CumulativeM[index-1]
	}
	f := 0.0
	if span > 0 {
		f = (target - before) / span
	}
	return GeoPoint{Lon: start.Lon + (end.Lon-start.Lon)*f, Lat: start.Lat + (end.Lat-start.Lat)*f}, start, end
}

// pointAtDistance returns the point and tangent bearing at a distance along a polyline.
func pointAtDistance(g *SegmentGeometry, metres float64) (GeoPoint, float64) {
	if len(g.Points) == 0 {
		return GeoPoint{}, 0
	}
	target := math.Max(0, math.Min(metres, g.LengthM))
	point, start, end := pointAtDistanceRaw(g, target)
	before, _, _ := pointAtDistanceRaw(g, target-5)
	after, _, _ := pointAtDistanceRaw(g, target+5)
	if distanceM(before, after) > 0.01 {
		return point, bearingDeg(before, after)
	}
	return point, bearingDeg(start, end)
}

// makeTripGeometry concatenates segment geometries into one polyline for the whole trip.
func makeTripGeometry(tripID string, parts []tripPart) *TripGeometry {
	points := []GeoPoint{}
	cumulative := []float64{}
	sections := []TripSection{}
	offset := 0.0
	approximate := false
	for _, part := range parts {
		g := part.geometry
		sections = append(sections, TripSection{StartM: offset, EndM: offset + g.LengthM, Approximate: g.Approximate, FromStopID: part.from, ToStopID: part.to})
		approximate = approximate || g.Approximate
		for i, p := range g.Points {
			if len(points) > 0 && i == 0 {
				continue // duplicated joint between consecutive segments
			}
			points = append(points, p)
			c := 0.0
			if i < len(g.CumulativeM) {
				c = g.CumulativeM[i]
			}
			cumulative = append(cumulative, offset+c)
		}
		offset += g.LengthM
	}
	return &TripGeometry{
		SegmentGeometry: SegmentGeometry{ID: tripID, Points: points, CumulativeM: cumulative, LengthM: offset, Approximate: approximate},
		TripID:          tripID,
		Sections:        sections,
	}
}

type tripPart struct {
	geometry *SegmentGeometry
	from, to string
}
