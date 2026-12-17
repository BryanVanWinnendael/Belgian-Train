package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestGTFSKeyOnlyToFeedHost(t *testing.T) {
	seen := map[string]string{}
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen["other"] = r.Header.Get("bmc-partner-key")
	}))
	defer other.Close()
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen["feed"] = r.Header.Get("bmc-partner-key")
		http.Redirect(w, r, other.URL+"/zip", http.StatusFound)
	}))
	defer feed.Close()
	// Same IP, different port: the host check must include the port.
	f := &Feed{http: &http.Client{Timeout: 5 * time.Second}}
	f.useKey(feed.URL+"/api/gtfs/feed/nmbssncb", "secret")
	res, err := f.http.Get(feed.URL + "/api/gtfs/feed/nmbssncb/static")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if seen["feed"] != "secret" || seen["other"] != "" {
		t.Fatalf("key sent to feed=%q other=%q", seen["feed"], seen["other"])
	}
	if gtfsDefaultURL("k") == gtfsDefaultURL("") {
		t.Fatal("a key should switch the default host")
	}
}
