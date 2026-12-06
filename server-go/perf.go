package main

import (
	"math"
	"sort"
	"sync"
	"time"
)

// Port of server/src/perf.ts. Go has no event loop: eventLoop p99/max stay 0 and
// longTasks counts ticks over 50 ms, as in TS.

const (
	perfRing   = 600
	longTaskMs = 50
)

type HealthPercentiles struct {
	P50   float64 `json:"p50"`
	P95   float64 `json:"p95"`
	P99   float64 `json:"p99"`
	Max   float64 `json:"max"`
	Count int     `json:"count"`
}

type HealthPerf struct {
	UptimeMs  float64            `json:"uptimeMs"`
	Phases    map[string]float64 `json:"phases"`
	EventLoop struct {
		P99Ms     float64 `json:"p99Ms"`
		MaxMs     float64 `json:"maxMs"`
		LongTasks int     `json:"longTasks"`
	} `json:"eventLoop"`
	Tick HealthPercentiles `json:"tick"`
	WS   struct {
		SnapshotRawBytes  float64 `json:"snapshotRawBytes"`
		SnapshotGzipBytes float64 `json:"snapshotGzipBytes"`
		LastRawBytes      float64 `json:"lastRawBytes"`
		LastGzipBytes     float64 `json:"lastGzipBytes"`
		Snapshots         int     `json:"snapshots"`
		Diffs             int     `json:"diffs"`
	} `json:"ws"`
	Rest map[string]HealthPercentiles `json:"rest"`
}

func pushRing(ring []float64, v float64) []float64 {
	ring = append(ring, v)
	if len(ring) > perfRing {
		ring = append(ring[:0], ring[1:]...)
	}
	return ring
}

func round1(v float64) float64 { return jsRound(v*10) / 10 }

func percentiles(values []float64) HealthPercentiles {
	if len(values) == 0 {
		return HealthPercentiles{}
	}
	sorted := append([]float64(nil), values...)
	sort.Float64s(sorted)
	at := func(p float64) float64 {
		return sorted[min(len(sorted)-1, int(math.Floor(float64(len(sorted)-1)*p)))]
	}
	return HealthPercentiles{P50: round1(at(0.5)), P95: round1(at(0.95)), P99: round1(at(0.99)),
		Max: round1(sorted[len(sorted)-1]), Count: len(sorted)}
}

func msSince(t time.Time) float64 { return float64(time.Since(t).Microseconds()) / 1000 }

type Perf struct {
	mu        sync.Mutex
	startedAt time.Time
	phases    map[string]float64
	ticks     []float64
	wsRaw     []float64
	wsGzip    []float64
	rest      map[string][]float64
	longTasks []float64
	snapshots int
	diffs     int
}

func newPerf() *Perf {
	return &Perf{startedAt: time.Now(), phases: map[string]float64{}, rest: map[string][]float64{}}
}

func (p *Perf) phase(name string, ms float64) {
	p.mu.Lock()
	p.phases[name] = round1(ms)
	p.mu.Unlock()
}

func (p *Perf) recordTick(ms float64) {
	p.mu.Lock()
	p.ticks = pushRing(p.ticks, ms)
	if ms > longTaskMs {
		p.longTasks = pushRing(p.longTasks, ms)
	}
	p.mu.Unlock()
}

func (p *Perf) recordRest(route string, ms float64) {
	p.mu.Lock()
	p.rest[route] = pushRing(p.rest[route], ms)
	p.mu.Unlock()
}

func (p *Perf) recordWsSnapshot(raw, gzip int) {
	p.mu.Lock()
	p.snapshots++
	p.wsRaw = pushRing(p.wsRaw, float64(raw))
	p.wsGzip = pushRing(p.wsGzip, float64(gzip))
	p.mu.Unlock()
}

func (p *Perf) recordWsDiff(raw int) {
	p.mu.Lock()
	p.diffs++
	p.wsRaw = pushRing(p.wsRaw, float64(raw))
	p.mu.Unlock()
}

func last(values []float64) float64 {
	if len(values) == 0 {
		return 0
	}
	return values[len(values)-1]
}

func maxOf(values []float64) float64 {
	m := 0.0
	for _, v := range values {
		m = math.Max(m, v)
	}
	return m
}

func (p *Perf) snapshot() HealthPerf {
	p.mu.Lock()
	defer p.mu.Unlock()
	var h HealthPerf
	h.UptimeMs = float64(time.Since(p.startedAt).Milliseconds())
	h.Phases = make(map[string]float64, len(p.phases))
	for k, v := range p.phases {
		h.Phases[k] = v
	}
	h.EventLoop.LongTasks = len(p.longTasks)
	h.Tick = percentiles(p.ticks)
	h.WS.SnapshotRawBytes = maxOf(p.wsRaw)
	h.WS.SnapshotGzipBytes = maxOf(p.wsGzip)
	h.WS.LastRawBytes = last(p.wsRaw)
	h.WS.LastGzipBytes = last(p.wsGzip)
	h.WS.Snapshots = p.snapshots
	h.WS.Diffs = p.diffs
	h.Rest = make(map[string]HealthPercentiles, len(p.rest))
	for route, values := range p.rest {
		h.Rest[route] = percentiles(values)
	}
	return h
}
