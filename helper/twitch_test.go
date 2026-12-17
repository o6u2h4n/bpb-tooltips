package main

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func makeCode(u, k string) string {
	b, _ := json.Marshal(linkCode{URL: u, Key: k})
	return "bpb1:" + base64.RawURLEncoding.EncodeToString(b)
}

func TestParseCode(t *testing.T) {
	c, err := parseCode("  " + makeCode("https://bpb-helper.x.workers.dev", "123.abc") + "\n")
	if err != nil || c.URL != "https://bpb-helper.x.workers.dev" || c.Key != "123.abc" {
		t.Fatalf("good code: %+v %v", c, err)
	}
	for _, bad := range []string{"hello", "bpb1:%%%", makeCode("http://plain.example", "k"), makeCode("https://x.example/path", "k"), makeCode("https://x.example", "")} {
		if _, err := parseCode(bad); err == nil {
			t.Fatalf("should refuse %q", bad)
		}
	}
}

type fakeBackend struct {
	mu     sync.Mutex
	bodies []map[string]any
	auth   []string
	status int
}

func (f *fakeBackend) handler(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var m map[string]any
	b, _ := io.ReadAll(r.Body)
	json.Unmarshal(b, &m)
	f.bodies = append(f.bodies, m)
	f.auth = append(f.auth, r.Header.Get("Authorization"))
	if f.status != 0 {
		w.WriteHeader(f.status)
		w.Write([]byte(`{"ok":false,"error":"helper key not accepted"}`))
		return
	}
	w.Write([]byte(`{"ok":true}`))
}

func TestPusherThrottleAndSave(t *testing.T) {
	fb := &fakeBackend{}
	srv := httptest.NewTLSServer(http.HandlerFunc(fb.handler))
	defer srv.Close()
	clock := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	p := newPusher(filepath.Join(t.TempDir(), "config.json"))
	p.client = srv.Client()
	p.now = func() time.Time { return clock }

	p.tick()
	if len(fb.bodies) != 0 {
		t.Fatal("sent before linking")
	}
	if _, err := p.setCode(makeCode(srv.URL, "42.secretkey")); err != nil {
		t.Fatal(err)
	}
	p.tick()
	if len(fb.bodies) != 0 {
		t.Fatal("sent before any game data")
	}
	st, _ := parseState([]byte(sample1))
	st.Found = true
	p.setGrid([4]float64{52, 22, 40, 54})
	p.setState(st)
	p.tick()
	if len(fb.bodies) != 1 || fb.auth[0] != "Bearer 42.secretkey" {
		t.Fatalf("first push: %v %v", len(fb.bodies), fb.auth)
	}
	m := fb.bodies[0]["message"].(map[string]any)
	if fb.bodies[0]["save"] != true || len(m["i"].([]any)) != 8 || m["g"].([]any)[0].(float64) != 52 {
		t.Fatalf("first message: %v", fb.bodies[0])
	}
	if shop := m["s"].([]any); len(shop) != 5 || shop[0] != "Pan" {
		t.Fatalf("shop names: %v", m["s"])
	}
	first := m["i"].([]any)[0].([]any)
	if first[0] != "Relic Case" || len(first[1].([]any)) != 8 {
		t.Fatalf("item format: %v", first)
	}

	// A change within a second waits; after the gap it goes without a saved copy.
	st2, _ := parseState([]byte(sample2))
	st2.Found = true
	p.setState(st2)
	clock = clock.Add(500 * time.Millisecond)
	p.tick()
	if len(fb.bodies) != 1 {
		t.Fatal("pushed too soon")
	}
	clock = clock.Add(700 * time.Millisecond)
	p.tick()
	if len(fb.bodies) != 2 || fb.bodies[1]["save"] != false {
		t.Fatalf("second push: %v", fb.bodies)
	}
	if dump := os.Getenv("BPB_DUMP"); dump != "" { // for the JS chain test in bpb-twitch/dev
		b, _ := json.Marshal(fb.bodies[1])
		os.WriteFile(dump, b, 0o644)
	}
	// Nothing new: the saved copy still catches up once saveGap has passed.
	clock = clock.Add(2 * time.Second)
	p.tick()
	if len(fb.bodies) != 2 {
		t.Fatal("pushed without a change or a due save")
	}
	clock = clock.Add(3 * time.Second)
	p.tick()
	if len(fb.bodies) != 3 || fb.bodies[2]["save"] != true {
		t.Fatalf("catch-up save: %v", fb.bodies)
	}
	clock = clock.Add(10 * time.Second)
	p.tick()
	if len(fb.bodies) != 3 {
		t.Fatal("kept sending with nothing new")
	}
	clock = clock.Add(5 * time.Minute)
	p.tick()
	if len(fb.bodies) != 4 || fb.bodies[3]["save"] != true {
		t.Fatalf("keep-alive save: %v", len(fb.bodies))
	}

	// A refused key waits a minute and says so.
	fb.status = 401
	p.setState(st)
	clock = clock.Add(2 * time.Second)
	p.tick()
	if !strings.Contains(p.info()["status"].(string), "refused") {
		t.Fatalf("status: %v", p.info())
	}
	n := len(fb.bodies)
	clock = clock.Add(10 * time.Second)
	p.tick()
	if len(fb.bodies) != n {
		t.Fatal("retried a refused key too soon")
	}

	// Settings survive a restart.
	p2 := newPusher(p.file)
	if p2.link == nil || p2.grid == nil || p2.grid[2] != 40 {
		t.Fatalf("not saved: %+v", p2.info())
	}
}

func TestGridAndLinkRoutes(t *testing.T) {
	h := &hub{clients: map[chan []byte]struct{}{}, state: State{Items: []Item{}, Shop: []string{}}}
	h.push = newPusher(filepath.Join(t.TempDir(), "config.json"))
	srv := httptest.NewServer(newMux(h, &wikiProxy{client: http.DefaultClient, cache: map[string][]byte{}}))
	defer srv.Close()
	post := func(path, origin, body string) int {
		req, _ := http.NewRequest("POST", srv.URL+path, strings.NewReader(body))
		req.Host = "127.0.0.1:8765"
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		return res.StatusCode
	}
	if c := post("/grid", "http://127.0.0.1:8765", "52.5,22,40,54"); c != 204 {
		t.Fatalf("grid from the overlay page: %d", c)
	}
	if h.push.grid == nil || h.push.grid[0] != 52.5 {
		t.Fatalf("grid not kept: %+v", h.push.grid)
	}
	if c := post("/grid", "https://evil.example", "1,1,1,1"); c != 403 {
		t.Fatalf("grid from another site: %d", c)
	}
	if c := post("/grid", "", "1,1,0,1"); c != 400 {
		t.Fatalf("zero width: %d", c)
	}
	if c := post("/link", "https://evil.example", makeCode("https://evil.example", "k")); c != 403 {
		t.Fatalf("link from another site: %d", c)
	}
	if c := post("/link", "http://127.0.0.1:8765", "nonsense"); c != 400 {
		t.Fatalf("bad code: %d", c)
	}
	if c := post("/link", "http://127.0.0.1:8765", makeCode("https://bpb.example.workers.dev", "1.k")); c != 200 {
		t.Fatalf("good code: %d", c)
	}
	if h.push.info()["backend"] != "https://bpb.example.workers.dev" {
		t.Fatalf("info: %v", h.push.info())
	}
}

// A real fight (your 51 entries + the opponent's 45) still fits Twitch's 5 KB message limit.
func TestFightMessageSize(t *testing.T) {
	raw, err := os.ReadFile("dev/samples/fight-dec17.json")
	if err != nil {
		t.Skip("no sample game file in dev/samples")
	}
	st, _ := parseState(raw)
	st.Found = true
	p := newPusher(filepath.Join(t.TempDir(), "config.json"))
	p.setGrid([4]float64{52.12, 22.34, 40.11, 54.21})
	p.setState(st)
	p.mu.Lock()
	m := p.messageLocked()
	p.mu.Unlock()
	b, _ := json.Marshal(m)
	if len(m["o"].([][2]any)) != 45 || len(m["s"].([]string)) != 0 || len(b) > 4500 {
		t.Fatalf("fight message: %d opponent entries, %d bytes", len(m["o"].([][2]any)), len(b))
	}
	t.Logf("fight message is %d bytes", len(b))
}
