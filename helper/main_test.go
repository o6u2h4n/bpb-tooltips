package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const sample1 = `{"inventory":[["Relic Case",["(1, 2)","(1, 3)","(1, 4)","(1, 5)"]],["Leather Bag",["(2, 2)","(3, 2)","(2, 3)","(3, 3)"]],["Gloves of Haste",["(2, 2)","(3, 2)"]],["Leather Bag",["(4, 2)","(5, 2)","(4, 3)","(5, 3)"]],["Garlic",["(4, 2)","(4, 3)"]],["Broom",["(1, 2)","(1, 3)","(1, 4)","(1, 5)"]],["Garlic",["(5, 2)","(5, 3)"]],["Gloves of Haste",["(2, 3)","(3, 3)"]]],"shop":["Pan","Leather Bag","Stone","Walrus Tusk","Banana"],"timestamp":10562}`
const sample2 = `{"inventory":[["Leather Bag",["(2, 2)","(3, 2)","(2, 3)","(3, 3)"]],["Gloves of Haste",["(2, 2)","(3, 2)"]],["Gloves of Haste",["(2, 3)","(3, 3)"]],["Leather Bag",["(4, 2)","(5, 2)","(4, 3)","(5, 3)"]],["Garlic",["(4, 2)","(4, 3)"]],["Garlic",["(5, 2)","(5, 3)"]],["Relic Case",["(5, 1)","(4, 1)","(3, 1)","(2, 1)"]],["Broom",["(5, 1)","(4, 1)","(3, 1)","(2, 1)"]]],"shop":["Pan","Leather Bag","Stone","Walrus Tusk","Banana"],"timestamp":110838}`

func TestParse(t *testing.T) {
	st, err := parseState([]byte(sample1))
	if err != nil {
		t.Fatal(err)
	}
	if len(st.Items) != 8 || st.Items[0].Name != "Relic Case" || st.Items[0].Cells[3] != [2]int{1, 5} {
		t.Fatalf("bad items: %+v", st.Items)
	}
	if len(st.Shop) != 5 || st.Timestamp != 10562 {
		t.Fatalf("bad shop/timestamp: %+v", st)
	}
	st2, _ := parseState([]byte(sample2))
	if st2.Items[7].Name != "Broom" || st2.Items[7].Cells[0] != [2]int{5, 1} {
		t.Fatalf("bad sample2: %+v", st2.Items[7])
	}
}

func TestParseRejectsHalfWritten(t *testing.T) {
	if _, err := parseState([]byte(sample1[:120])); err == nil {
		t.Fatal("half-written file should not parse")
	}
	st, err := parseState([]byte(`{"inventory":[["X",["bad"]],["Y",["(0, 0)"]]],"shop":[]}`))
	if err != nil || len(st.Items) != 1 || st.Items[0].Name != "Y" {
		t.Fatalf("expected only Y: %+v %v", st, err)
	}
}

func TestWatchAndServe(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "state.json")
	h := &hub{clients: map[chan []byte]struct{}{}, state: State{Items: []Item{}, Shop: []string{}}}
	go h.watch(path)
	srv := httptest.NewServer(newMux(h, &wikiProxy{client: http.DefaultClient, cache: map[string][]byte{}}))
	defer srv.Close()
	get := func(p string, host string) (int, string) {
		req, _ := http.NewRequest("GET", srv.URL+p, nil)
		req.Host = host
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		b := new(strings.Builder)
		buf := make([]byte, 1<<16)
		for {
			n, e := res.Body.Read(buf)
			b.Write(buf[:n])
			if e != nil {
				break
			}
		}
		return res.StatusCode, b.String()
	}
	time.Sleep(300 * time.Millisecond)
	if _, body := get("/state", "127.0.0.1"); !strings.Contains(body, "not found yet") {
		t.Fatalf("expected waiting state, got %s", body)
	}
	os.WriteFile(path, []byte(sample1), 0644)
	time.Sleep(900 * time.Millisecond)
	if _, body := get("/state", "127.0.0.1"); !strings.Contains(body, `"timestamp":10562`) || !strings.Contains(body, `"found":true`) {
		t.Fatalf("expected sample1, got %s", body)
	}
	os.WriteFile(path, []byte(sample2[:50]), 0644) // half-written: keep showing the last good state
	time.Sleep(900 * time.Millisecond)
	if _, body := get("/state", "127.0.0.1"); !strings.Contains(body, `"timestamp":10562`) {
		t.Fatalf("half-written file replaced state: %s", body)
	}
	os.WriteFile(path, []byte(sample2), 0644)
	time.Sleep(900 * time.Millisecond)
	if _, body := get("/state", "localhost"); !strings.Contains(body, `"timestamp":110838`) {
		t.Fatalf("expected sample2, got %s", body)
	}
	if code, _ := get("/state", "evil.example"); code != 403 {
		t.Fatalf("other hosts must be refused, got %d", code)
	}
	if code, body := get("/", "127.0.0.1"); code != 200 || !strings.Contains(body, "overlay.js") {
		t.Fatalf("index not served: %d", code)
	}
	if _, body := get("/wiki?url=https://example.com/x", "127.0.0.1"); !strings.Contains(body, "host not allowed") {
		t.Fatalf("proxy must refuse other hosts: %s", body)
	}
}

// Real game files (put your own in dev/samples to run this): a shop (44 entries, 5 shop names) and a fight (opponent, no shop).
func TestRealFilesDec17(t *testing.T) {
	raw, err := os.ReadFile("dev/samples/shop-dec17.json")
	if err != nil {
		t.Skip("no sample game file in dev/samples")
	}
	st, err := parseState(raw)
	if err != nil || len(st.Items) != 44 || len(st.Shop) != 5 || len(st.Opponent) != 0 {
		t.Fatalf("shop file: %v %d %v %d", err, len(st.Items), st.Shop, len(st.Opponent))
	}
	raw, err = os.ReadFile("dev/samples/fight-dec17.json")
	if err != nil {
		t.Skip("no sample game file in dev/samples")
	}
	st, err = parseState(raw)
	if err != nil || len(st.Items) != 51 || len(st.Opponent) != 45 || len(st.Shop) != 0 {
		t.Fatalf("fight file: %v %d %d %v", err, len(st.Items), len(st.Opponent), st.Shop)
	}
	if st.Opponent[24].Name != "Fortuna’s Kiss" || st.Opponent[44].Cells[5] != [2]int{8, 5} {
		t.Fatalf("opponent entries: %v %v", st.Opponent[24], st.Opponent[44])
	}
}
