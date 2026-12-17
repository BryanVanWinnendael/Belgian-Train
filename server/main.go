package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strconv"
	"sync"
	"syscall"
	"time"
)

// Entry point: load config, boot the feed and geometry, serve HTTP and WS in one process.

type App struct {
	mu       sync.Mutex // schedule, geometry, engine and feed state (Node's single thread)
	cfg      *Config
	clock    func() float64
	schedule *Schedule
	feed     *Feed
	geometry *GeometryService
	engine   *Engine
	comps    *CompositionService
	perf     *Perf
	hub      *Hub

	disturbances *DisturbanceService
	occupancy    *OccupancyCache // nil in fixture mode, where trips carry their occupancy
}

// LOG_LEVEL: debug < info < warn < error/fatal/silent (the last three print no warnings).
const (
	levelDebug = iota
	levelInfo
	levelWarn
	levelQuiet
)

var logLevel = levelInfo

func logAt(min int, tag, format string, args ...any) {
	if logLevel <= min {
		log.Printf(tag+" "+format, args...)
	}
}

func debugf(format string, args ...any) { logAt(levelDebug, "DEBUG", format, args...) }
func infof(format string, args ...any)  { logAt(levelInfo, "INFO", format, args...) }
func warnf(format string, args ...any)  { logAt(levelWarn, "WARN", format, args...) }

func loggers(level string) (info, warn func(string, ...any)) {
	switch level {
	case "debug":
		logLevel = levelDebug
	case "warn":
		logLevel = levelWarn
	case "error", "fatal", "silent":
		logLevel = levelQuiet
	default:
		logLevel = levelInfo
	}
	return infof, warnf
}

func buildApp(cfg *Config) (*App, error) {
	bootStart := time.Now()
	perf := newPerf()
	app := &App{cfg: cfg, clock: createClock(cfg, wallClock), schedule: newSchedule(), perf: perf}
	info, warn := loggers(cfg.LogLevel)

	// Live trains come from NMBS GTFS(-RT); iRail adds stations, occupancy, disturbances and
	// compositions. Fixture mode serves iRail JSON offline, without a rate limit, for everything.
	client := &IrailClient{cfg: cfg, clock: app.clock, http: &http.Client{Timeout: 30 * time.Second}}
	mode := "live"
	var fixtureVehicles []string
	if cfg.IRailFixture != "" {
		fixture, err := loadFixture(cfg.IRailFixture)
		if err != nil {
			return nil, err
		}
		client.http.Transport = newFixtureTransport(fixture, app.clock)
		mode = "fixture"
		for _, t := range fixture.Trips {
			fixtureVehicles = append(fixtureVehicles, t.Vehicle)
		}
	} else {
		client.limiter = newTokenBucket(cfg.IRailMaxRps)
		app.occupancy = &OccupancyCache{client: client, clock: app.clock, entries: map[string]*occupancyEntry{}}
	}
	app.feed = newFeed(&app.mu, client, mode, app.clock, cfg.DataDir, mode == "live", app.schedule, info, warn)
	app.feed.gtfsURL = cfg.GTFSBaseURL
	app.feed.useKey(cfg.GTFSBaseURL, cfg.GTFSAPIKey)
	if mode == "live" && cfg.GTFSAPIKey == "" {
		warn("GTFS_API_KEY is not set: anonymous access allows only 100 requests/day, fewer than the trip-update polls")
	}
	started := time.Now()
	if err := app.feed.loadStations(); err != nil {
		return nil, err
	}
	perf.phase("stationsLoad", msSince(started))

	started = time.Now()
	app.geometry = newGeometryService(cfg, &app.mu, app.schedule, info, warn)
	app.feed.geometry = app.geometry
	perf.phase("geometryInit", msSince(started))
	perf.phase("geometryCacheLoad", app.geometry.loadMs)
	if mode == "fixture" {
		started = time.Now()
		if err := app.feed.loadVehicles(fixtureVehicles); err != nil {
			return nil, err
		}
		perf.phase("fixtureWarmUp", msSince(started))
	}
	app.disturbances = &DisturbanceService{client: client, file: cfg.DisturbancesFile, warn: warn}
	if mode == "fixture" || cfg.DisturbancesFile != "" {
		app.disturbances.refresh()
	}
	app.comps = newCompositionService(cfg, client, app.clock, info)
	app.engine = newEngine(cfg, app.schedule, app.geometry, app.feed, app.comps)
	started = time.Now()
	app.mu.Lock()
	app.engine.tick(app.clock())
	app.mu.Unlock()
	perf.phase("firstTick", msSince(started))
	app.hub = newHub(app)
	app.feed.wanted = app.hub.hasClients
	perf.phase("ready", msSince(bootStart))
	info("ready in %.0f ms (%s mode, log level %s)", msSince(bootStart), mode, cfg.LogLevel)
	return app, nil
}

// every runs fn on an interval until ctx ends.
func every(ctx context.Context, d time.Duration, fn func()) {
	go func() {
		ticker := time.NewTicker(d)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				fn()
			}
		}
	}()
}

func main() {
	// Live data is ~30 MB; the default GOGC=100 lets the heap reach twice that between collections.
	// GC here is cheap (sub-ms every few seconds), so trade a little CPU for memory. GOGC env wins.
	if _, ok := os.LookupEnv("GOGC"); !ok {
		debug.SetGCPercent(25)
	}
	root := findRoot()
	// Like process.loadEnvFile: variables already set in the environment win.
	loadEnvFile(filepath.Join(root, ".env"))
	cfg := loadConfig(root, os.LookupEnv)
	app, err := buildApp(cfg)
	if err != nil {
		log.Fatalf("startup failed: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	app.hub.start(ctx)
	app.feed.start()
	app.comps.start()
	every(ctx, 5*time.Minute, app.geometry.trySave)
	every(ctx, time.Minute, func() { app.geometry.dropIdleGraph(10 * time.Minute) })
	if app.feed.mode == "live" || cfg.DisturbancesFile != "" {
		// One request per 5 minutes from the shared iRail budget; the feed changes slowly.
		go app.disturbances.refresh()
		every(ctx, 5*time.Minute, app.disturbances.refresh)
	}
	every(ctx, 10*time.Second, func() {
		if !app.hub.hasClients() {
			return // compositions are only shown to visitors; don't fetch them for nobody
		}
		app.mu.Lock()
		trains := app.engine.snapshot(app.clock())
		app.mu.Unlock()
		app.comps.backgroundFill(trains, app.clock())
	})

	server := &http.Server{Addr: ":" + strconv.Itoa(cfg.Port), Handler: app.routes(), ReadHeaderTimeout: 10 * time.Second}
	go func() {
		<-ctx.Done()
		infof("shutting down")
		app.hub.closeAll()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
	}()
	infof("server listening on http://0.0.0.0:%d", cfg.Port)
	if err := server.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("listen: %v", err)
	}
	app.comps.stop()
	app.feed.stop()
	app.geometry.trySave()
}
