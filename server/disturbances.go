package main

import (
	"strings"
	"sync"
	"unicode"
)

// Current disturbances and planned works from iRail (/v1/disturbances, the NMBS RSS feed).
// iRail does not link them to trains, so trains are matched by station names in the title.

type Disturbance struct {
	ID          string  `json:"id"`
	Title       string  `json:"title"`
	Description string  `json:"description"`
	Type        string  `json:"type"` // "disturbance" (unplanned) or "planned" (works)
	Link        string  `json:"link,omitempty"`
	TimestampMs float64 `json:"timestampMs"`
}

type DisturbanceService struct {
	client *IrailClient
	file   string
	warn   func(string, ...any)
	mu     sync.Mutex
	list   []Disturbance
	loaded bool
}

func parseDisturbances(payload any) []Disturbance {
	out := []Disturbance{}
	for _, d := range list(record(payload)["disturbance"]) {
		desc := strings.TrimSpace(text(d["description"]))
		// The feed appends the link texts ("Meer info", ...) as the last lines; drop them.
		for _, l := range list(record(d["descriptionLinks"])["descriptionLink"]) {
			if t := text(l["text"]); t != "" {
				desc = strings.TrimSpace(strings.TrimSuffix(desc, t))
			}
		}
		out = append(out, Disturbance{
			ID: text(d["id"]), Title: strings.TrimSpace(text(d["title"])), Description: desc,
			Type: text(d["type"]), Link: text(d["link"]), TimestampMs: num(d["timestamp"], 0) * 1000,
		})
	}
	return out
}

func (s *DisturbanceService) refresh() {
	if s.file != "" { // DISTURBANCES_FILE: a mock list for demos, re-read on every refresh
		var body any
		if err := readJSON(s.file, &body); err != nil {
			s.warn("disturbances: %v", err)
			return
		}
		s.mu.Lock()
		s.list, s.loaded = parseDisturbances(body), true
		s.mu.Unlock()
		return
	}
	res, err := s.client.get("/v1/disturbances", nil)
	if err != nil || res.body == nil {
		if err != nil {
			s.warn("disturbances: %v", err)
		}
		return
	}
	parsed := parseDisturbances(res.body)
	s.mu.Lock()
	changed := len(parsed) != len(s.list) || !s.loaded
	s.list, s.loaded = parsed, true
	s.mu.Unlock()
	if changed {
		infof("disturbances: %d active", len(parsed))
	}
}

func (s *DisturbanceService) all() ([]Disturbance, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.list, s.loaded
}

// placeKey lowercases, drops accents and turns punctuation into single spaces, padded so
// strings.Contains matches whole words only ("Lot" must not match "pilot").
func placeKey(s string) string {
	var b strings.Builder
	b.WriteByte(' ')
	space := true
	for _, r := range strings.ToLower(s) {
		r = foldAccent(r)
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			space = false
		} else if !space {
			b.WriteByte(' ')
			space = true
		}
	}
	if !space {
		b.WriteByte(' ')
	}
	return b.String()
}

func foldAccent(r rune) rune {
	switch r {
	case 'à', 'á', 'â', 'ä':
		return 'a'
	case 'è', 'é', 'ê', 'ë':
		return 'e'
	case 'ì', 'í', 'î', 'ï':
		return 'i'
	case 'ò', 'ó', 'ô', 'ö':
		return 'o'
	case 'ù', 'ú', 'û', 'ü':
		return 'u'
	case 'ç':
		return 'c'
	}
	return r
}

// matchDisturbances returns the disturbances whose title names at least two stops of the
// route (works "A - B" on this line), or one stop for an unplanned disturbance. Station names
// like "Brussel-Zuid/Midi" are tried per language half.
func matchDisturbances(all []Disturbance, stopNames []string) []Disturbance {
	var keys [][]string
	for _, name := range stopNames {
		var variants []string
		for _, part := range append(strings.Split(name, "/"), name) {
			if k := placeKey(part); len(k) > 3 { // skip empty and 1-letter halves
				variants = append(variants, k)
			}
		}
		keys = append(keys, variants)
	}
	var out []Disturbance
	for _, d := range all {
		title := placeKey(d.Title)
		hits := 0
		for _, variants := range keys {
			for _, k := range variants {
				if strings.Contains(title, k) {
					hits++
					break
				}
			}
		}
		if hits >= 2 || (hits == 1 && d.Type != "planned") {
			out = append(out, d)
		}
	}
	return out
}
