package main

import (
	"bufio"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Same variables and defaults as scripts/lib/config.ts.

const (
	iRailMaxRPS = 3.0
	iRailBurst  = 5.0
)

type Config struct {
	Root                      string
	IRailFixture              string
	DisturbancesFile          string // mock iRail /v1/disturbances JSON instead of the API (demos)
	MaxSnapDistanceM          float64
	MaxSpeedKmh               float64
	PreDepartureMinutes       float64
	DemoTime                  string
	GeometryMode              string // auto | straight
	Port                      int
	LogLevel                  string
	MapStyleLight             string
	MapStyleDark              string
	TerrainEnabled            bool
	TerrainTilesURL           string
	TerrainExaggeration       float64
	RailLinesURL              string
	BuildingTilesURL          string
	OpenRailwayMapStyle       string
	OpenRailwayMapTileSize    float64
	DataDir                   string
	Projection                string
	StartPitch                float64
	AllowFlat                 bool
	MinPitch                  float64
	MapBounds                 [4]float64
	OutsideMode               string
	CarLodMinPx               float64
	CarWidthM                 float64
	CarHeightM                float64
	MaxCarTrains              float64
	DefaultUnitLengthM        float64
	CompositionEnabled        bool
	CompositionBackground     bool
	CompositionFetchMinZoom   float64
	IRailMaxRps               float64
	IRailUserAgent            string
	IRailBaseURL              string
	GTFSBaseURL               string // NMBS GTFS + GTFS-RT feed (timetable, delays, cancellations, platforms)
	GTFSAPIKey                string // Belgian Mobility Standard key; anonymous access allows only 100 requests/day
	CompositionNegativeTTLMin float64
}

type lookupFunc func(string) (string, bool)

func parseNum(value string) (float64, bool) {
	v, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	return v, err == nil && !math.IsInf(v, 0) && !math.IsNaN(v)
}

// findRoot walks up from the working directory to the repo root (the folder with config/),
// so the binary works from the repo root, from server/ and from /app in Docker.
func findRoot() string {
	dir, _ := os.Getwd()
	for d := dir; ; d = filepath.Dir(d) {
		if _, err := os.Stat(filepath.Join(d, "config", "composition-defaults.json")); err == nil {
			return d
		}
		if filepath.Dir(d) == d {
			return dir
		}
	}
}

func resolvePath(root, p string) string {
	if filepath.IsAbs(p) {
		return p
	}
	return filepath.Join(root, p)
}

func loadConfig(root string, lookup lookupFunc) *Config {
	str := func(key, fallback string) string {
		if v, ok := lookup(key); ok {
			return v
		}
		return fallback
	}
	num := func(key string, fallback float64) float64 {
		v, _ := lookup(key)
		if n, ok := parseNum(v); ok && v != "" {
			return n
		}
		return fallback
	}
	boolean := func(key string, fallback bool) bool {
		v, _ := lookup(key)
		if v == "" {
			return fallback
		}
		return v == "true" || v == "1"
	}

	dataDir := resolvePath(root, str("DATA_DIR", "data"))
	_ = os.MkdirAll(dataDir, 0o755)
	fixture := str("IRAIL_FIXTURE", "")
	if fixture != "" {
		fixture = resolvePath(root, fixture)
	}
	disturbancesFile := str("DISTURBANCES_FILE", "")
	if disturbancesFile != "" {
		disturbancesFile = resolvePath(root, disturbancesFile)
	}
	geometryMode := "auto"
	if v, _ := lookup("GEOMETRY_MODE"); v == "straight" {
		geometryMode = v
	}
	projection := "mercator"
	if v, _ := lookup("PROJECTION"); v == "globe" {
		projection = v
	}
	outside := "fade"
	if v, _ := lookup("OUTSIDE_MODE"); v == "hide" || v == "none" {
		outside = v
	}
	bounds := [4]float64{2.2, 49.2, 7.6, 53.8}
	if v, _ := lookup("MAP_BOUNDS"); v != "" {
		parts := strings.Split(v, ",")
		var parsed [4]float64
		ok := len(parts) == 4
		for i := 0; ok && i < 4; i++ {
			parsed[i], ok = parseNum(parts[i])
		}
		if ok {
			bounds = parsed
		}
	}

	return &Config{
		Root:                      root,
		IRailFixture:              fixture,
		DisturbancesFile:          disturbancesFile,
		MaxSnapDistanceM:          num("MAX_SNAP_DISTANCE_M", 300),
		MaxSpeedKmh:               num("MAX_SPEED_KMH", 200),
		PreDepartureMinutes:       num("PRE_DEPARTURE_MINUTES", 0),
		DemoTime:                  str("DEMO_TIME", ""),
		GeometryMode:              geometryMode,
		Port:                      int(num("PORT", 3001)),
		LogLevel:                  str("LOG_LEVEL", "info"),
		MapStyleLight:             str("MAP_STYLE_LIGHT", "/style/belgian.light.json"),
		MapStyleDark:              str("MAP_STYLE_DARK", "/style/belgian.dark.json"),
		TerrainEnabled:            boolean("TERRAIN", false),
		TerrainTilesURL:           str("TERRAIN_TILES_URL", "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"),
		TerrainExaggeration:       num("TERRAIN_EXAGGERATION", 1.2),
		RailLinesURL:              str("RAIL_LINES_URL", "/api/rail-lines.pmtiles"),
		BuildingTilesURL:          str("BUILDING_TILES_URL", "/api/buildings.pmtiles"),
		OpenRailwayMapStyle:       str("OPENRAILWAYMAP_STYLE", ""),
		OpenRailwayMapTileSize:    num("OPENRAILWAYMAP_TILE_SIZE", 256),
		DataDir:                   dataDir,
		Projection:                projection,
		StartPitch:                num("START_PITCH", 0),
		AllowFlat:                 boolean("ALLOW_FLAT", true),
		MinPitch:                  num("MIN_PITCH", 30),
		MapBounds:                 bounds,
		OutsideMode:               outside,
		CarLodMinPx:               num("CAR_LOD_MIN_PX", 28),
		CarWidthM:                 num("CAR_WIDTH_M", 2.9),
		CarHeightM:                num("CAR_HEIGHT_M", 4),
		MaxCarTrains:              num("MAX_CAR_TRAINS", 400),
		DefaultUnitLengthM:        num("DEFAULT_UNIT_LENGTH_M", 26),
		CompositionEnabled:        boolean("COMPOSITION_ENABLED", true),
		CompositionBackground:     boolean("COMPOSITION_BACKGROUND", false),
		CompositionFetchMinZoom:   num("COMPOSITION_FETCH_MIN_ZOOM", 12),
		IRailMaxRps:               math.Min(iRailMaxRPS, math.Max(0.1, num("IRAIL_MAX_RPS", 2))),
		IRailUserAgent:            str("IRAIL_USER_AGENT", "belgiantrain/0.1 (https://example.invalid; contact@example.invalid)"),
		IRailBaseURL:              str("IRAIL_BASE_URL", "https://api.irail.be"),
		GTFSBaseURL:               str("GTFS_BASE_URL", gtfsDefaultURL(str("GTFS_API_KEY", ""))),
		GTFSAPIKey:                str("GTFS_API_KEY", ""),
		CompositionNegativeTTLMin: num("COMPOSITION_NEGATIVE_TTL_MIN", 20),
	}
}

// loadEnvFile mirrors process.loadEnvFile: KEY=VALUE lines, existing variables win.
func loadEnvFile(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, value, ok := strings.Cut(strings.TrimPrefix(line, "export "), "=")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		if len(value) >= 2 && (value[0] == '"' || value[0] == '\'') && value[len(value)-1] == value[0] {
			value = value[1 : len(value)-1]
		}
		if _, exists := os.LookupEnv(key); !exists {
			_ = os.Setenv(key, value)
		}
	}
}

// gtfsDefaultURL: keyed requests go to the developer portal's gateway, which issues the Standard keys
// (they are rejected as invalid on api.belgianmobility.io); anonymous ones to the discovery host.
func gtfsDefaultURL(key string) string {
	if key != "" {
		return "https://api-management-opendata-production.azure-api.net/api/gtfs/feed/nmbssncb"
	}
	return "https://api-management-discovery-production.azure-api.net/api/gtfs/feed/nmbssncb"
}

func wallClock() float64 { return float64(time.Now().UnixMilli()) }

// createClock shifts the clock to DEMO_TIME on the current Brussels date, then runs in real time.
func createClock(cfg *Config, wall func() float64) func() float64 {
	if cfg.DemoTime == "" {
		return wall
	}
	now := wall()
	date := brusselsDate(now)
	target, err := time.ParseInLocation("2006-01-02T15:04:05", date+"T"+cfg.DemoTime+":00", brussels)
	if err != nil {
		return wall
	}
	offset := float64(target.UnixMilli()) - now
	return func() float64 { return wall() + offset }
}
