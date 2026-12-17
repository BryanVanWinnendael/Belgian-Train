package main

import (
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Train compositions from iRail /v1/composition.

type CompositionSummary struct {
	Units        []float64 `json:"units"`
	Kinds        []string  `json:"kinds,omitempty"`
	Source       string    `json:"source"`
	CarCount     int       `json:"carCount"`
	TotalLengthM float64   `json:"totalLengthM"`
	Materials    []string  `json:"materials,omitempty"`
	Segments     int       `json:"segments,omitempty"`
	// FirstClass lists the units with first-class seats, for the yellow band on the 3D cars.
	FirstClass []int `json:"firstClass,omitempty"`
	// Cars is only sent with train detail; the live feed drops it (see withoutCars).
	Cars []Car `json:"cars,omitempty"`
	lite *CompositionSummary // the same summary without Cars, built once by withLite
}

// Car is one unit's seats and facilities as iRail reports them.
type Car struct {
	Material   string `json:"material,omitempty"` // e.g. M7BDXH
	First      int    `json:"first"`              // first-class seats
	Second     int    `json:"second"`             // second-class seats
	Toilet     bool   `json:"toilet,omitempty"`
	Airco      bool   `json:"airco,omitempty"`
	Bike       bool   `json:"bike,omitempty"`
	Wheelchair bool   `json:"wheelchair,omitempty"`
	Outlets    bool   `json:"outlets,omitempty"`
}

// withLite fills FirstClass and prepares the copy without Cars once, before the summary is
// shared. The live feed's dictionary keys compositions by pointer, so a fresh copy per tick
// would grow it forever.
func (s *CompositionSummary) withLite() *CompositionSummary {
	if s != nil && s.Cars != nil {
		s.FirstClass = nil
		for i, car := range s.Cars {
			if car.First > 0 {
				s.FirstClass = append(s.FirstClass, i)
			}
		}
		lite := *s
		lite.Cars, lite.lite = nil, nil
		s.lite = &lite
	}
	return s
}

// withoutCars keeps the live feed small: facilities only matter once a train is opened.
func (s *CompositionSummary) withoutCars() *CompositionSummary {
	if s == nil || s.lite == nil {
		return s
	}
	return s.lite
}

func endCabKinds(count int) []string {
	kinds := make([]string, count)
	for i := range kinds {
		switch {
		case i == 0:
			kinds[i] = "cabFront"
		case i == count-1:
			kinds[i] = "cabRear"
		default:
			kinds[i] = "coach"
		}
	}
	return kinds
}

type compositionUnit struct {
	lengthM             float64
	parentType, subType string
	car                 Car
}

type parsedComposition struct {
	segments     int
	units        []compositionUnit // first segment, used for rendering
	source       string
	totalLengthM float64
}

// Typical unit lengths by material family (first match wins); iRail often sends 0.
var typeLengths = []struct {
	re *regexp.Regexp
	m  float64
}{
	{regexp.MustCompile(`^HL[ED]`), 19},
	{regexp.MustCompile(`^M6`), 26.8},
	{regexp.MustCompile(`^M7`), 26.5},
	{regexp.MustCompile(`^(I1[01]|I6|M4)`), 26.4},
	{regexp.MustCompile(`^AM08`), 27.1},
	{regexp.MustCompile(`^AM96`), 26.5},
	{regexp.MustCompile(`^AM8[06]`), 25.6},
	{regexp.MustCompile(`^AM[67]`), 23.4},
	{regexp.MustCompile(`^AR41`), 25.6},
}

var (
	locoRe         = regexp.MustCompile(`^HL[EDR]`)
	multipleUnitRe = regexp.MustCompile(`^(AM|AR|MR)`)
	trainIDRe      = regexp.MustCompile(`^[A-Z]{1,4}\d{1,6}$`)
	whitespaceRe   = regexp.MustCompile(`\s+`)
)

func isLoco(u compositionUnit) bool         { return locoRe.MatchString(u.parentType) }
func isMultipleUnit(u compositionUnit) bool { return multipleUnitRe.MatchString(u.parentType) }
func isControlCar(u compositionUnit) bool {
	return !isMultipleUnit(u) && strings.Contains(u.subType, "X")
}

func unitLength(raw float64, parentType string, fallback float64) float64 {
	if raw > 0 {
		return raw
	}
	for _, t := range typeLengths {
		if t.re.MatchString(parentType) {
			return t.m
		}
	}
	return fallback
}

// unitKinds gives each unit a body shape; see the TS doc comment for the rules.
func unitKinds(units []compositionUnit) []string {
	typed := false
	for _, u := range units {
		typed = typed || u.parentType != ""
	}
	if !typed {
		return endCabKinds(len(units))
	}
	letter := func(u compositionUnit) int {
		if u.subType == "" {
			return -1 // charCodeAt(0) of "" is NaN; only used when both have letters
		}
		return int(strings.ToLower(u.subType)[0])
	}
	kinds := make([]string, len(units))
	for i, u := range units {
		kinds[i] = "coach"
		if isLoco(u) {
			kinds[i] = "loco"
		}
	}
	// Multiple units: split each run of one material into sets, then mark the set ends.
	start, step := 0, 0
	for i := 1; i <= len(units); i++ {
		prev := units[i-1]
		continues := false
		delta := 0
		if i < len(units) {
			unit := units[i]
			delta = letter(unit) - letter(prev)
			continues = isMultipleUnit(unit) && unit.parentType == prev.parentType &&
				(unit.subType == "" || prev.subType == "" || ((delta == 1 || delta == -1) && (step == 0 || delta == step)))
		}
		if continues {
			step = delta
			continue
		}
		if isMultipleUnit(units[start]) {
			kinds[start] = "cabFront"
			if i-1 > start {
				kinds[i-1] = "cabRear"
			}
		}
		start, step = i, 0
	}
	// Control cars of hauled stock.
	endsRake := func(j int) bool {
		if j < 0 || j >= len(units) {
			return true
		}
		u := units[j]
		return isLoco(u) || isControlCar(u) || isMultipleUnit(u)
	}
	for i, u := range units {
		if !isControlCar(u) {
			continue
		}
		switch {
		case endsRake(i-1) || units[i-1].parentType != u.parentType:
			kinds[i] = "cabFront"
		case endsRake(i+1) || units[i+1].parentType != u.parentType:
			kinds[i] = "cabRear"
		case float64(i) < float64(len(units))/2:
			kinds[i] = "cabFront"
		default:
			kinds[i] = "cabRear"
		}
	}
	return kinds
}

func compText(v any) string {
	s, _ := v.(string)
	return s
}

func parseComposition(payload any, defaultUnitLengthM float64) *parsedComposition {
	rawSegments := list(record(record(record(payload)["composition"])["segments"])["segment"])
	if len(rawSegments) == 0 {
		return nil
	}
	first := rawSegments[0]
	comp := record(first["composition"])
	var units []compositionUnit
	for _, u := range list(record(comp["units"])["unit"]) {
		material := record(u["materialType"])
		parent := compText(material["parent_type"])
		flag := func(key string) bool { return compText(u[key]) == "1" }
		units = append(units, compositionUnit{
			lengthM:    unitLength(num(u["lengthInMeter"], math.NaN()), parent, defaultUnitLengthM),
			parentType: parent,
			subType:    compText(material["sub_type"]),
			car: Car{
				Material: compText(u["materialSubTypeName"]),
				First:    int(num(u["seatsFirstClass"], 0) + num(u["seatsCoupeFirstClass"], 0)),
				Second:   int(num(u["seatsSecondClass"], 0) + num(u["seatsCoupeSecondClass"], 0)),
				Toilet:   flag("hasToilets"), Airco: flag("hasAirco"), Bike: flag("hasBikeSection"),
				Wheelchair: flag("hasPrmSection"), Outlets: flag("hasFirstClassOutlets") || flag("hasSecondClassOutlets"),
			},
		})
	}
	if len(units) == 0 {
		return nil
	}
	total := 0.0
	for _, u := range units {
		total += u.lengthM
	}
	return &parsedComposition{segments: len(rawSegments), units: units, source: compText(comp["source"]), totalLengthM: total}
}

// irailTrainId: `IC 3033` → `IC3033`; empty when the label is not a train id.
func irailTrainID(label string) string {
	cleaned := strings.ToUpper(strings.TrimSpace(label))
	cleaned = strings.TrimPrefix(cleaned, "BE.NMBS.")
	cleaned = whitespaceRe.ReplaceAllString(cleaned, "")
	if !trainIDRe.MatchString(cleaned) {
		return ""
	}
	return cleaned
}

func toSummary(p *parsedComposition) *CompositionSummary {
	units := make([]float64, len(p.units))
	cars := make([]Car, len(p.units))
	materials := []string{}
	seen := map[string]bool{}
	for i, u := range p.units {
		units[i] = u.lengthM
		cars[i] = u.car
		if u.parentType != "" && !seen[u.parentType] {
			seen[u.parentType] = true
			materials = append(materials, u.parentType)
		}
	}
	source := p.source
	if source == "" {
		source = "irail"
	}
	s := &CompositionSummary{Units: units, Kinds: unitKinds(p.units), Source: source, CarCount: len(units),
		TotalLengthM: jsRound(p.totalLengthM*10) / 10, Materials: materials, Segments: p.segments, Cars: cars}
	return s.withLite()
}

type compCacheEntry struct {
	Key       string              `json:"key"`
	ExpiresAt float64             `json:"expiresAt"`
	Summary   *CompositionSummary `json:"summary"`
	Negative  bool                `json:"negative"`
}

type compQueueItem struct {
	key, id, serviceDate string
	depMs                float64
	attempts             int
}

type CompositionService struct {
	cfg       *Config
	client    *IrailClient
	clock     func() float64
	log       func(string, ...any)
	cacheFile string

	unitLengthM float64
	categories  map[string]float64

	mu        sync.Mutex
	cache     map[string]*compCacheEntry
	order     []string // insertion order for the persisted file
	inFlight  map[string]bool
	queue     []*compQueueItem
	estimates map[string]*CompositionSummary // shared, immutable
	kick      chan struct{}
	stopCh    chan struct{}
}

func newCompositionService(cfg *Config, client *IrailClient, clock func() float64, log func(string, ...any)) *CompositionService {
	c := &CompositionService{
		cfg: cfg, client: client, clock: clock, log: log,
		cacheFile:   filepath.Join(cfg.DataDir, "composition-cache.json"),
		unitLengthM: 26, categories: map[string]float64{"default": 3},
		cache: map[string]*compCacheEntry{}, inFlight: map[string]bool{}, estimates: map[string]*CompositionSummary{},
		kick: make(chan struct{}, 1),
	}
	var defaults struct {
		UnitLengthM *float64           `json:"unitLengthM"`
		Categories  map[string]float64 `json:"categories"`
	}
	if readJSON(filepath.Join(cfg.Root, "config", "composition-defaults.json"), &defaults) == nil {
		if defaults.UnitLengthM != nil {
			c.unitLengthM = *defaults.UnitLengthM
		}
		if defaults.Categories != nil {
			c.categories = defaults.Categories
		}
	}
	c.restore()
	return c
}

// summaryFor always returns a drawable summary: cache, or a placeholder estimate.
func (c *CompositionService) summaryFor(v *TrainView, nowMs float64) *CompositionSummary {
	if id := irailTrainID(v.Label); id != "" {
		c.mu.Lock()
		entry := c.cache[id+"|"+v.ServiceDate]
		c.mu.Unlock()
		if entry != nil && entry.ExpiresAt > nowMs && entry.Summary != nil {
			return entry.Summary
		}
	}
	return c.estimate(v.Category)
}

func (c *CompositionService) estimate(category string) *CompositionSummary {
	c.mu.Lock()
	defer c.mu.Unlock()
	if s, ok := c.estimates[category]; ok {
		return s
	}
	n, ok := c.categories[category]
	if !ok {
		n, ok = c.categories["default"]
		if !ok {
			n = 3
		}
	}
	count := int(math.Max(1, jsRound(n)))
	units := make([]float64, count)
	for i := range units {
		units[i] = c.unitLengthM
	}
	s := &CompositionSummary{Units: units, Kinds: endCabKinds(count), Source: "estimated", CarCount: count,
		TotalLengthM: c.unitLengthM * float64(count), Segments: 1}
	c.estimates[category] = s
	return s
}

func (c *CompositionService) enqueue(v *TrainView, nowMs float64) {
	if !c.cfg.CompositionEnabled || v.Cancelled {
		return
	}
	id := irailTrainID(v.Label)
	if id == "" {
		return
	}
	key := id + "|" + v.ServiceDate
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.cache[key]; e != nil && e.ExpiresAt > nowMs {
		return
	}
	if c.inFlight[key] {
		return
	}
	for _, item := range c.queue {
		if item.key == key {
			return
		}
	}
	c.queue = append(c.queue, &compQueueItem{key: key, id: id, serviceDate: v.ServiceDate, depMs: v.DepMs})
	select {
	case c.kick <- struct{}{}:
	default:
	}
}

// prioritise is called from the WebSocket with the trains inside a client's viewport.
func (c *CompositionService) prioritise(trains []*TrainView, zoom, nowMs float64) {
	if !c.cfg.CompositionEnabled || zoom < c.cfg.CompositionFetchMinZoom {
		return
	}
	for _, t := range trains {
		c.enqueue(t, nowMs)
	}
}

// backgroundFill is the optional low-priority fill, off by default.
func (c *CompositionService) backgroundFill(trains []*TrainView, nowMs float64) {
	if !c.cfg.CompositionEnabled || !c.cfg.CompositionBackground {
		return
	}
	n := 0
	for _, t := range trains {
		if n == 3 {
			break
		}
		if !t.Cancelled {
			c.enqueue(t, nowMs)
			n++
		}
	}
}

func (c *CompositionService) start() {
	if !c.cfg.CompositionEnabled || c.stopCh != nil {
		return
	}
	c.stopCh = make(chan struct{})
	go func() {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-c.stopCh:
				return
			case <-c.kick:
			case <-ticker.C:
			}
			c.pump()
		}
	}()
}

func (c *CompositionService) stop() {
	if c.stopCh != nil {
		close(c.stopCh)
		c.stopCh = nil
	}
}

type compStats struct {
	Positive int `json:"positive"`
	Negative int `json:"negative"`
	Queued   int `json:"queued"`
	InFlight int `json:"inFlight"`
}

func (c *CompositionService) stats() compStats {
	c.mu.Lock()
	defer c.mu.Unlock()
	s := compStats{Queued: len(c.queue), InFlight: len(c.inFlight)}
	for _, e := range c.cache {
		if e.Negative {
			s.Negative++
		} else {
			s.Positive++
		}
	}
	return s
}

func (c *CompositionService) pump() {
	for {
		select {
		case <-c.stopCh:
			return
		default:
		}
		c.mu.Lock()
		if len(c.queue) == 0 {
			c.mu.Unlock()
			return
		}
		item := c.queue[0]
		c.queue = c.queue[1:]
		if c.inFlight[item.key] {
			c.mu.Unlock()
			continue
		}
		c.inFlight[item.key] = true
		c.mu.Unlock()
		err := c.fetchInto(item)
		c.mu.Lock()
		delete(c.inFlight, item.key)
		if err != nil {
			if item.attempts < 2 {
				item.attempts++
				c.queue = append(c.queue, item)
			} else {
				c.log("composition failed for %s: %v", item.id, err)
			}
		}
		c.mu.Unlock()
	}
}

func (c *CompositionService) set(entry *compCacheEntry) {
	if _, ok := c.cache[entry.Key]; !ok {
		c.order = append(c.order, entry.Key)
	}
	c.cache[entry.Key] = entry
}

func (c *CompositionService) fetchInto(item *compQueueItem) error {
	// The shared client waits for the process-wide token bucket and handles 429s.
	res, err := c.client.get("/v1/composition", map[string]string{"id": item.id, "date": irailDate(item.serviceDate)})
	if err != nil {
		return err
	}
	now := c.clock()
	var parsed *parsedComposition
	if res.body != nil {
		parsed = parseComposition(res.body, c.cfg.DefaultUnitLengthM)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if parsed == nil {
		c.set(&compCacheEntry{Key: item.key, ExpiresAt: now + c.cfg.CompositionNegativeTTLMin*60_000, Negative: true})
		return nil
	}
	// A train keeps its composition for the whole ride: fetch it once per service day.
	c.set(&compCacheEntry{Key: item.key, ExpiresAt: serviceDayEndMs(item.serviceDate), Summary: toSummary(parsed)})
	if parsed.segments > 1 {
		c.log("composition %s: %d segments (using the first)", item.id, parsed.segments)
	}
	c.persist()
	return nil
}

// persist writes the cache; only scripts/composition-stats reads it. Caller holds c.mu.
func (c *CompositionService) persist() {
	rows := make([]*compCacheEntry, 0, len(c.order))
	for _, key := range c.order {
		rows = append(rows, c.cache[key])
	}
	if data, err := json.Marshal(rows); err == nil {
		_ = os.WriteFile(c.cacheFile, data, 0o644)
	}
}

func (c *CompositionService) restore() {
	var rows []*compCacheEntry
	if readJSON(c.cacheFile, &rows) != nil {
		return
	}
	now := c.clock()
	for _, row := range rows {
		// Entries cached before unit kinds (0 m lengths) or carriage facilities existed: refetch those.
		if row == nil || row.Key == "" || (row.Summary != nil && (row.Summary.Kinds == nil || row.Summary.Cars == nil)) {
			continue
		}
		if !row.Negative {
			// Older files used short TTLs; a fetched composition is good for its whole day.
			_, date, _ := strings.Cut(row.Key, "|")
			row.ExpiresAt = serviceDayEndMs(date)
		}
		if row.ExpiresAt <= now {
			continue // past service days: drop so the file doesn't grow forever
		}
		row.Summary.withLite()
		c.set(row)
	}
}

// serviceDayEndMs is when a service date's last trains are done: 30 h after its midnight.
func serviceDayEndMs(serviceDate string) float64 {
	return (serviceDateBase(serviceDate) + 30*3600) * 1000
}
