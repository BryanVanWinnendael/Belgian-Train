package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"math"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/coder/websocket"
)

// WebSocket hub; the encoder half of shared/src/ws.ts.
// Lock order: hub.mu → app.mu → comps.mu.

const (
	heartbeat            = 30 * time.Second
	viewportIntervalMs   = 1000
	maxDictionaryEntries = 50_000
	clientQueue          = 8 // a client this far behind gets a snapshot instead of diffs
)

type DictionaryDelta struct {
	Start            int                   `json:"start"`
	Strings          []string              `json:"strings"`
	CompositionStart int                   `json:"compositionStart"`
	Compositions     []*CompositionSummary `json:"compositions"`
}

type trainDictionary struct {
	strings          []string
	stringIndex      map[string]int
	compositions     []*CompositionSummary
	compositionIndex map[string]int
	byPointer        map[*CompositionSummary]int
	sentStrings      int
	sentCompositions int
}

func newTrainDictionary() *trainDictionary {
	return &trainDictionary{stringIndex: map[string]int{}, compositionIndex: map[string]int{}, byPointer: map[*CompositionSummary]int{},
		strings: []string{}, compositions: []*CompositionSummary{}}
}

func (d *trainDictionary) str(v string) int {
	if v == "" {
		return -1
	}
	if i, ok := d.stringIndex[v]; ok {
		return i
	}
	d.strings = append(d.strings, v)
	d.stringIndex[v] = len(d.strings) - 1
	return len(d.strings) - 1
}

func (d *trainDictionary) composition(c *CompositionSummary) int {
	if c == nil {
		return -1
	}
	// Summaries are shared, immutable pointers; the JSON key catches equal copies.
	if i, ok := d.byPointer[c]; ok {
		return i
	}
	raw, _ := json.Marshal(c)
	key := string(raw)
	i, ok := d.compositionIndex[key]
	if !ok {
		d.compositions = append(d.compositions, c)
		i = len(d.compositions) - 1
		d.compositionIndex[key] = i
	}
	d.byPointer[c] = i
	return i
}

func (d *trainDictionary) size() int { return len(d.strings) + len(d.compositions) }

func (d *trainDictionary) full() DictionaryDelta {
	return DictionaryDelta{Strings: d.strings, Compositions: d.compositions}
}

func (d *trainDictionary) delta() *DictionaryDelta {
	if len(d.strings) == d.sentStrings && len(d.compositions) == d.sentCompositions {
		return nil
	}
	delta := &DictionaryDelta{Start: d.sentStrings, Strings: d.strings[d.sentStrings:],
		CompositionStart: d.sentCompositions, Compositions: d.compositions[d.sentCompositions:]}
	d.sentStrings, d.sentCompositions = len(d.strings), len(d.compositions)
	return delta
}

func appendNum(b []byte, v float64) []byte {
	if v == 0 {
		return append(b, '0') // also -0
	}
	return strconv.AppendFloat(b, v, 'f', -1, 64)
}

func round5(v float64) float64 { return jsRound(v*1e5) / 1e5 }

var stateCodes = map[string]float64{"AT_STATION": 0, "MOVING": 1, "CANCELLED": 2}

// encode writes one CompactTrain (see shared/src/ws.ts for the field order).
func (d *trainDictionary) encode(b []byte, t *TrainView) []byte {
	ints := func(values ...float64) {
		for _, v := range values {
			b = appendNum(b, v)
			b = append(b, ',')
		}
	}
	opt := func(p *float64, f func(float64) float64) {
		if p == nil {
			b = append(b, "null"...)
		} else {
			b = appendNum(b, f(*p))
		}
		b = append(b, ',')
	}
	state, ok := stateCodes[t.State]
	if !ok {
		state = 1
	}
	cancelled := 0.0
	if t.Cancelled {
		cancelled = 1
	}
	b = append(b, '[')
	ints(float64(d.str(t.TripID)), float64(d.str(t.Label)), float64(d.str(t.Category)), float64(d.str(t.Headsign)),
		state, t.DelaySec, cancelled, jsRound(t.S0Meters), jsRound(t.S1Meters), t.DepMs, t.ArrMs,
		float64(d.str(deref(t.AtStopID))), float64(d.str(deref(t.NextStopID))), t.SpeedKmh,
		float64(d.str(t.ServiceDate)), float64(d.composition(t.Composition)))
	opt(t.Lon, round5)
	opt(t.Lat, round5)
	opt(t.Bearing, jsRound)
	if s := t.Segment; s != nil {
		approximate := 0.0
		if s.Approximate {
			approximate = 1
		}
		b = append(b, '[')
		ints(float64(d.str(s.FromStopID)), float64(d.str(s.ToStopID)), s.DepMs, s.ArrMs, approximate)
		b = appendNum(b, jsRound(s.LengthM))
		b = append(b, ']')
	} else {
		b = append(b, "null"...)
	}
	b = append(b, ',')
	b = appendNum(b, t.RouteVersion)
	return append(b, ']')
}

func (d *trainDictionary) encodeAll(trains []*TrainView) json.RawMessage {
	b := []byte{'['}
	for i, t := range trains {
		if i > 0 {
			b = append(b, ',')
		}
		b = d.encode(b, t)
	}
	return append(b, ']')
}

type wsClient struct {
	conn          *websocket.Conn
	send          chan []byte
	cancel        context.CancelFunc
	needsSnapshot bool
	lastViewport  float64
}

type Hub struct {
	app *App

	mu         sync.Mutex
	clients    map[*wsClient]struct{}
	dictionary *trainDictionary
	snapshot   []byte // shared by every client that needs one this tick
}

func newHub(app *App) *Hub {
	return &Hub{app: app, clients: map[*wsClient]struct{}{}, dictionary: newTrainDictionary()}
}

func (h *Hub) serveWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true, // the TS server has no origin check either
		CompressionMode:    websocket.CompressionNoContextTakeover,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(4096)
	ctx, cancel := context.WithCancel(context.Background())
	c := &wsClient{conn: conn, send: make(chan []byte, clientQueue), cancel: cancel, lastViewport: math.Inf(-1)}
	h.mu.Lock()
	h.clients[c] = struct{}{}
	online := len(h.clients)
	h.sendSnapshot(c)
	h.mu.Unlock()
	infof("ws: client connected (%d online)", online)
	go h.writeLoop(ctx, c)
	h.readLoop(ctx, c)
}

func (h *Hub) remove(c *wsClient) {
	h.mu.Lock()
	_, present := h.clients[c] // both loops call remove; log the first
	delete(h.clients, c)
	online := len(h.clients)
	h.mu.Unlock()
	if present {
		infof("ws: client left (%d online)", online)
	}
	c.cancel()
	_ = c.conn.CloseNow()
}

func (h *Hub) writeLoop(ctx context.Context, c *wsClient) {
	ping := time.NewTicker(heartbeat)
	defer ping.Stop()
	defer h.remove(c)
	for {
		select {
		case <-ctx.Done():
			return
		case msg := <-c.send:
			wctx, done := context.WithTimeout(ctx, 10*time.Second)
			err := c.conn.Write(wctx, websocket.MessageText, msg)
			done()
			if err != nil {
				return
			}
		case <-ping.C:
			// WebSocket does not notice a half-open TCP connection on its own.
			pctx, done := context.WithTimeout(ctx, heartbeat)
			err := c.conn.Ping(pctx)
			done()
			if err != nil {
				return
			}
		}
	}
}

func (h *Hub) readLoop(ctx context.Context, c *wsClient) {
	defer h.remove(c)
	for {
		_, data, err := c.conn.Read(ctx)
		if err != nil {
			return
		}
		h.handleViewport(c, data)
	}
}

// handleViewport: client viewports decide which trains get a real composition first.
func (h *Hub) handleViewport(c *wsClient, raw []byte) {
	comps := h.app.comps
	var msg struct {
		Type   string `json:"type"`
		Bounds []any  `json:"bounds"`
		Zoom   any    `json:"zoom"`
	}
	if json.Unmarshal(raw, &msg) != nil || msg.Type != "viewport" || len(msg.Bounds) != 4 {
		return
	}
	var b [4]float64
	for i, v := range msg.Bounds {
		f, ok := v.(float64)
		if !ok {
			return
		}
		b[i] = f
	}
	zoom := num(msg.Zoom, math.NaN())
	if math.IsNaN(zoom) || math.IsInf(zoom, 0) || zoom < h.app.cfg.CompositionFetchMinZoom {
		return
	}
	west, south, east, north := b[0], b[1], b[2], b[3]
	now := h.app.clock()
	h.mu.Lock()
	tooSoon := now-c.lastViewport < viewportIntervalMs
	if !tooSoon {
		c.lastViewport = now
	}
	h.mu.Unlock()
	if tooSoon {
		return
	}
	h.app.mu.Lock()
	var visible []*TrainView
	for _, t := range h.app.engine.current() {
		if t.Lon != nil && t.Lat != nil && *t.Lon >= west && *t.Lon <= east && *t.Lat >= south && *t.Lat <= north {
			visible = append(visible, t)
		}
	}
	h.app.mu.Unlock()
	comps.prioritise(visible, zoom, now)
}

func (h *Hub) hasClients() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.clients) > 0
}

func (h *Hub) start(ctx context.Context) {
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				h.publish()
			}
		}
	}()
}

type compactDiff struct {
	Type        string           `json:"type"`
	ServerNowMs float64          `json:"serverNowMs"`
	Upsert      json.RawMessage  `json:"upsert"`
	Remove      []string         `json:"remove"`
	Dict        *DictionaryDelta `json:"dict,omitempty"`
	Positions   json.RawMessage  `json:"positions,omitempty"`
}

type compactSnapshot struct {
	Type        string          `json:"type"`
	ServerNowMs float64         `json:"serverNowMs"`
	Mode        string          `json:"mode"`
	Dict        DictionaryDelta `json:"dict"`
	Trains      json.RawMessage `json:"trains"`
}

func (h *Hub) publish() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.snapshot = nil
	if len(h.clients) == 0 {
		return
	}
	app := h.app
	app.mu.Lock()
	started := time.Now()
	tick := app.engine.tick(app.clock())
	app.mu.Unlock()
	app.perf.recordTick(msSince(started))
	if h.dictionary.size() > maxDictionaryEntries {
		h.dictionary = newTrainDictionary()
		for c := range h.clients {
			c.needsSnapshot = true
		}
	}
	// Positions move every tick even when the state does not; sent separately so upsert stays sparse.
	positions := []byte{'['}
	count := 0
	for _, t := range tick.trains {
		if t.Lon == nil || t.Lat == nil {
			continue
		}
		if count > 0 {
			positions = append(positions, ',')
		}
		bearing := 0.0
		if t.Bearing != nil {
			bearing = *t.Bearing
		}
		positions = append(positions, '[')
		positions = appendNum(positions, float64(h.dictionary.str(t.ID)))
		positions = append(positions, ',')
		positions = appendNum(positions, round5(*t.Lon))
		positions = append(positions, ',')
		positions = appendNum(positions, round5(*t.Lat))
		positions = append(positions, ',')
		positions = appendNum(positions, jsRound(bearing))
		positions = append(positions, ']')
		count++
	}
	positions = append(positions, ']')
	if len(tick.upsert) == 0 && len(tick.remove) == 0 && count == 0 {
		return
	}
	msg := compactDiff{Type: "diff", Upsert: h.dictionary.encodeAll(tick.upsert), Remove: tick.remove}
	msg.Dict = h.dictionary.delta()
	if count > 0 {
		msg.Positions = positions
	}
	msg.ServerNowMs = app.clock()
	payload, err := json.Marshal(msg)
	if err != nil {
		return
	}
	app.perf.recordWsDiff(len(payload))
	for c := range h.clients {
		if c.needsSnapshot {
			c.needsSnapshot = false
			h.sendSnapshot(c)
		} else {
			h.enqueue(c, payload)
		}
	}
}

// enqueue never blocks; a full queue means the client missed dictionary entries.
func (h *Hub) enqueue(c *wsClient, payload []byte) {
	select {
	case c.send <- payload:
	default:
		c.needsSnapshot = true
	}
}

// sendSnapshot builds (and gzip-measures) one snapshot per tick. Caller holds h.mu.
func (h *Hub) sendSnapshot(c *wsClient) {
	if h.snapshot == nil {
		app := h.app
		app.mu.Lock()
		trains := app.engine.snapshot(app.clock())
		mode := app.feed.mode
		app.mu.Unlock()
		msg := compactSnapshot{Type: "snapshot", Mode: mode}
		msg.Trains = h.dictionary.encodeAll(trains)
		msg.Dict = h.dictionary.full()
		msg.ServerNowMs = app.clock()
		payload, err := json.Marshal(msg)
		if err != nil {
			return
		}
		h.snapshot = payload
		var gz bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&gz, gzip.BestSpeed)
		_, _ = zw.Write(payload)
		_ = zw.Close()
		app.perf.recordWsSnapshot(len(payload), gz.Len())
	}
	h.enqueue(c, h.snapshot)
}

func (h *Hub) closeAll() {
	h.mu.Lock()
	clients := make([]*wsClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
	}
	h.mu.Unlock()
	for _, c := range clients {
		_ = c.conn.Close(websocket.StatusGoingAway, "server shutting down")
		c.cancel()
	}
}
