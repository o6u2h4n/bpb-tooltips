// Twitch link: sends the backpack and the grid position to the extension's backend, which passes
// them to viewers. Nothing is sent until the streamer pastes a connection code on /twitch.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const pushGap = 1100 * time.Millisecond // Twitch allows about one message a second per channel
const saveGap = 5 * time.Second         // saved copy for viewers who join late (Twitch allows 20 a minute)
const keepAlive = 5 * time.Minute       // re-save now and then, so viewers can tell a live backpack from an old one

type linkCode struct {
	URL string `json:"u"`
	Key string `json:"k"`
}

// parseCode reads "bpb1:<base64url JSON {u, k}>" from the extension's settings page.
func parseCode(s string) (linkCode, error) {
	s = strings.TrimSpace(s)
	if !strings.HasPrefix(s, "bpb1:") {
		return linkCode{}, errors.New("that isn't a connection code (it starts with bpb1:)")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(s[5:], "="))
	if err != nil {
		return linkCode{}, errors.New("the code is cut off or changed; copy it again")
	}
	var c linkCode
	if json.Unmarshal(raw, &c) != nil || c.Key == "" {
		return linkCode{}, errors.New("the code is cut off or changed; copy it again")
	}
	u, err := url.Parse(c.URL)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil || (u.Path != "" && u.Path != "/") {
		return linkCode{}, errors.New("the code holds an address that isn't a plain https site")
	}
	c.URL = "https://" + u.Host
	return c, nil
}

type savedConfig struct {
	Code string      `json:"code,omitempty"`
	Grid *[4]float64 `json:"grid,omitempty"`
}

type pusher struct {
	mu       sync.Mutex
	file     string
	client   *http.Client
	code     string
	link     *linkCode
	grid     *[4]float64
	state    State
	haveData bool
	dirty    bool
	unsaved  bool
	lastPush time.Time
	lastSave time.Time
	wait     time.Time // after an error
	status   string
	sent     int
	now      func() time.Time
}

func configPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = "."
	}
	return filepath.Join(dir, "bpb-overlay", "config.json")
}

func newPusher(file string) *pusher {
	p := &pusher{file: file, client: &http.Client{Timeout: 15 * time.Second}, status: "Not linked to Twitch yet", now: time.Now}
	if b, err := os.ReadFile(file); err == nil {
		var c savedConfig
		if json.Unmarshal(b, &c) == nil {
			p.grid = c.Grid
			if c.Code != "" {
				if l, err := parseCode(c.Code); err == nil {
					p.code, p.link = c.Code, &l
					p.status = "Linked to " + l.URL + ", waiting for the game"
				}
			}
		}
	}
	return p
}

func (p *pusher) saveLocked() {
	b, _ := json.MarshalIndent(savedConfig{Code: p.code, Grid: p.grid}, "", "  ")
	os.MkdirAll(filepath.Dir(p.file), 0o700)
	if err := os.WriteFile(p.file, b, 0o600); err != nil {
		log.Printf("Could not save settings: %v", err)
	}
}

func (p *pusher) setCode(s string) (linkCode, error) {
	l, err := parseCode(s)
	if err != nil {
		return l, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.code, p.link = strings.TrimSpace(s), &l
	p.saveLocked()
	p.dirty, p.unsaved, p.wait = true, true, time.Time{}
	p.status = "Linked to " + l.URL
	log.Printf("Linked to Twitch backend %s", l.URL)
	return l, nil
}

func (p *pusher) unlink() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.code, p.link = "", nil
	p.saveLocked()
	p.status = "Not linked to Twitch"
}

func (p *pusher) setGrid(g [4]float64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.grid != nil && *p.grid == g {
		return
	}
	p.grid = &g
	p.saveLocked()
	p.dirty = true
}

func (p *pusher) setState(st State) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.state, p.haveData, p.dirty = st, true, true
}

// message builds what viewers get: {v, n, t, g, i:[[name,[x0,y0,x1,y1,...]],...], s:[shop names],
// o:[opponent's backpack, like i, only during a fight]}.
func (p *pusher) messageLocked() map[string]any {
	flatten := func(list []Item) [][2]any {
		out := [][2]any{}
		for _, it := range list {
			flat := make([]int, 0, len(it.Cells)*2)
			for _, c := range it.Cells {
				flat = append(flat, c[0], c[1])
			}
			out = append(out, [2]any{it.Name, flat})
		}
		return out
	}
	items, opp := [][2]any{}, [][2]any{}
	if p.state.Found {
		items, opp = flatten(p.state.Items), flatten(p.state.Opponent)
	}
	shop := []string{}
	if p.state.Found {
		for i, name := range p.state.Shop {
			if i >= 10 {
				break
			}
			if len(name) > 60 {
				name = name[:60]
			}
			shop = append(shop, name)
		}
	}
	m := map[string]any{"v": 1, "n": p.now().UnixMilli(), "t": p.state.Timestamp, "i": items, "s": shop}
	if len(opp) > 0 {
		m["o"] = opp
	}
	if p.grid != nil {
		m["g"] = p.grid[:]
	}
	return m
}

// tick sends at most one message: a new backpack after pushGap, and a saved copy after saveGap.
func (p *pusher) tick() {
	p.mu.Lock()
	now := p.now()
	if p.link == nil || !p.haveData || now.Before(p.wait) {
		p.mu.Unlock()
		return
	}
	send := p.dirty && now.Sub(p.lastPush) >= pushGap
	save := ((p.dirty || p.unsaved) && now.Sub(p.lastSave) >= saveGap) || now.Sub(p.lastSave) >= keepAlive
	if !send && !save {
		p.mu.Unlock()
		return
	}
	body, _ := json.Marshal(map[string]any{"message": p.messageLocked(), "save": save})
	link := *p.link
	p.dirty = false
	p.lastPush = now
	if save {
		p.lastSave, p.unsaved = now, false
	} else {
		p.unsaved = true
	}
	p.mu.Unlock()

	status, err := p.post(link, body)
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.link == nil || p.link.Key != link.Key {
		return
	}
	if err != nil {
		p.dirty, p.unsaved = true, true
		if status == http.StatusUnauthorized {
			p.wait = p.now().Add(60 * time.Second)
			p.status = "Twitch backend refused the connection code. Copy a new one from the extension's settings."
		} else {
			p.wait = p.now().Add(5 * time.Second)
			p.status = "Couldn't reach the Twitch backend (" + err.Error() + "), trying again"
		}
		log.Print(p.status)
		return
	}
	p.sent++
	p.status = "Sending to Twitch: " + strconv.Itoa(p.sent) + " updates so far"
}

func (p *pusher) post(link linkCode, body []byte) (int, error) {
	req, _ := http.NewRequest("POST", link.URL+"/push", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+link.Key)
	req.Header.Set("Content-Type", "application/json")
	res, err := p.client.Do(req)
	if err != nil {
		return 0, errors.New("no connection")
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
	if res.StatusCode != 200 {
		var e struct {
			Error  string `json:"error"`
			Pubsub struct {
				Status int    `json:"status"`
				Detail string `json:"detail"`
			} `json:"pubsub"`
		}
		json.Unmarshal(b, &e)
		msg := e.Error
		if msg == "" && e.Pubsub.Status != 0 {
			msg = fmt.Sprintf("Twitch answered %d %s", e.Pubsub.Status, strings.TrimSpace(e.Pubsub.Detail))
		}
		if msg == "" {
			msg = res.Status
		}
		return res.StatusCode, errors.New(msg)
	}
	return 200, nil
}

func (p *pusher) run() {
	for {
		p.tick()
		time.Sleep(250 * time.Millisecond)
	}
}

func (p *pusher) info() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	out := map[string]any{"linked": p.link != nil, "status": p.status, "sent": p.sent}
	if p.link != nil {
		out["backend"] = p.link.URL
	}
	if p.grid != nil {
		out["grid"] = p.grid[:]
	}
	return out
}

// Pages on other sites can't post here: browsers send their own Origin with every POST.
func sameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	u, err := url.Parse(o)
	if err != nil {
		return false
	}
	h := u.Hostname()
	return u.Scheme == "http" && (h == "127.0.0.1" || h == "localhost")
}

func parseGrid(s string) ([4]float64, error) {
	var g [4]float64
	parts := strings.Split(strings.TrimSpace(s), ",")
	if len(parts) != 4 {
		return g, errors.New("want x,y,w,h")
	}
	for i, v := range parts {
		f, err := strconv.ParseFloat(strings.TrimSpace(v), 64)
		if err != nil || f < -100 || f > 200 {
			return g, errors.New("bad number")
		}
		g[i] = float64(int(f*100+0.5*sign(f))) / 100
	}
	if g[2] <= 0 || g[3] <= 0 {
		return g, errors.New("size must be above 0")
	}
	return g, nil
}

func sign(f float64) float64 {
	if f < 0 {
		return -1
	}
	return 1
}

func (p *pusher) routes(mux *http.ServeMux) {
	mux.HandleFunc("/grid", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || !sameOrigin(r) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		b, _ := io.ReadAll(io.LimitReader(r.Body, 200))
		g, err := parseGrid(string(b))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		p.setGrid(g)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/link", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		switch r.Method {
		case "GET":
			json.NewEncoder(w).Encode(p.info())
		case "POST", "DELETE":
			if !sameOrigin(r) {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			if r.Method == "DELETE" {
				p.unlink()
				json.NewEncoder(w).Encode(p.info())
				return
			}
			b, _ := io.ReadAll(io.LimitReader(r.Body, 4096))
			if _, err := p.setCode(string(b)); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				json.NewEncoder(w).Encode(map[string]any{"error": err.Error()})
				return
			}
			json.NewEncoder(w).Encode(p.info())
		default:
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		}
	})
}
