// BPB Overlay helper: watches Backpack Battles' state.json (written when the game runs with
// -write_state) and serves a local overlay page for OBS or a browser at http://127.0.0.1:8765/.
// It only listens on this computer and only ever fetches https://backpackbattles.wiki.gg.
package main

import (
	"embed"
	"encoding/base64"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const version = "0.4.1"

//go:embed web
var webFS embed.FS

const wikiHost = "backpackbattles.wiki.gg"
const maxImageBytes = 400 * 1024
const maxTextBytes = 8 * 1024 * 1024

// Item is one entry of the game's inventory list: a bag or an item and the squares it covers.
type Item struct {
	Name  string   `json:"name"`
	Cells [][2]int `json:"cells"`
}

// State is the normalized game state the overlay reads.
type State struct {
	Seq       int64    `json:"seq"`
	Found     bool     `json:"found"`
	Path      string   `json:"path"`
	Items     []Item   `json:"items"`
	Opponent  []Item   `json:"opponent"` // only during a fight
	Shop      []string `json:"shop"`
	Timestamp int64    `json:"timestamp"`
	UpdatedAt int64    `json:"updatedAt"`
	Error     string   `json:"error,omitempty"`
}

var cellRe = regexp.MustCompile(`^\(\s*(-?\d+)\s*,\s*(-?\d+)\s*\)$`)

// parseState turns the game's file into State. The game writes
// {"inventory":[["Name",["(x, y)",...]],...],"shop":["Name",...],"timestamp":N}; during a fight
// "opponent" holds the other player's backpack in the same form, and "shop" is missing.
func parseState(raw []byte) (State, error) {
	var f struct {
		Inventory []json.RawMessage `json:"inventory"`
		Opponent  []json.RawMessage `json:"opponent"`
		Shop      []string          `json:"shop"`
		Timestamp json.Number       `json:"timestamp"`
	}
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if err := dec.Decode(&f); err != nil {
		return State{}, err
	}
	st := State{Shop: f.Shop, Items: []Item{}}
	if st.Shop == nil {
		st.Shop = []string{}
	}
	if ts, err := f.Timestamp.Int64(); err == nil {
		st.Timestamp = ts
	}
	st.Items = parseEntries(f.Inventory)
	st.Opponent = parseEntries(f.Opponent)
	return st, nil
}

// parseEntries reads [["Name",["(x, y)",...]],...], skipping entries it can't read.
func parseEntries(list []json.RawMessage) []Item {
	out := []Item{}
	for _, e := range list {
		var pair []json.RawMessage
		if json.Unmarshal(e, &pair) != nil || len(pair) < 2 {
			continue
		}
		var it Item
		if json.Unmarshal(pair[0], &it.Name) != nil || it.Name == "" {
			continue
		}
		var cells []string
		if json.Unmarshal(pair[1], &cells) != nil {
			continue
		}
		for _, c := range cells {
			m := cellRe.FindStringSubmatch(strings.TrimSpace(c))
			if m == nil {
				continue
			}
			x, _ := strconv.Atoi(m[1])
			y, _ := strconv.Atoi(m[2])
			it.Cells = append(it.Cells, [2]int{x, y})
		}
		if len(it.Cells) > 0 {
			out = append(out, it)
		}
	}
	return out
}

type hub struct {
	mu      sync.Mutex
	state   State
	clients map[chan []byte]struct{}
	push    *pusher // Twitch link, or nil
}

func (h *hub) snapshot() []byte {
	h.mu.Lock()
	defer h.mu.Unlock()
	b, _ := json.Marshal(h.state)
	return b
}

func (h *hub) set(st State) {
	h.mu.Lock()
	st.Seq = h.state.Seq + 1
	h.state = st
	if h.push != nil {
		h.push.setState(st)
	}
	b, _ := json.Marshal(st)
	for c := range h.clients {
		select {
		case c <- b:
		default: // slow client: it will get the next one
		}
	}
	h.mu.Unlock()
}

// watch polls the file; the game rewrites it in place, so a read can catch it half-written.
// A read that doesn't parse is retried on the next tick instead of being shown.
func (h *hub) watch(path string) {
	var lastMod time.Time
	var lastSize int64 = -1
	var lastRaw string
	missing := false
	for {
		fi, err := os.Stat(path)
		if err != nil {
			if !missing {
				missing = true
				log.Printf("Waiting for %s (start the game with the launch option -write_state)", path)
				h.set(State{Path: path, Items: []Item{}, Shop: []string{}, Error: "state file not found yet"})
			}
			time.Sleep(500 * time.Millisecond)
			continue
		}
		if missing {
			missing = false
			log.Printf("Found the state file")
		}
		if !fi.ModTime().Equal(lastMod) || fi.Size() != lastSize {
			raw, err := os.ReadFile(path)
			if err == nil && string(raw) != lastRaw {
				st, perr := parseState(raw)
				if perr == nil {
					lastMod, lastSize, lastRaw = fi.ModTime(), fi.Size(), string(raw)
					st.Found = true
					st.Path = path
					st.UpdatedAt = time.Now().UnixMilli()
					h.set(st)
					log.Printf("Backpack updated: %d entries, opponent %d, shop %v", len(st.Items), len(st.Opponent), st.Shop)
				}
			} else if err == nil {
				lastMod, lastSize = fi.ModTime(), fi.Size()
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
}

func (h *hub) serveEvents(w http.ResponseWriter, r *http.Request) {
	fl, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming not supported", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	c := make(chan []byte, 4)
	h.mu.Lock()
	h.clients[c] = struct{}{}
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.clients, c)
		h.mu.Unlock()
	}()
	fmt.Fprintf(w, "data: %s\n\n", h.snapshot())
	fl.Flush()
	ping := time.NewTicker(20 * time.Second)
	defer ping.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case b := <-c:
			fmt.Fprintf(w, "data: %s\n\n", b)
			fl.Flush()
		case <-ping.C:
			fmt.Fprint(w, ": ping\n\n")
			fl.Flush()
		}
	}
}

// wiki cache: text responses kept in memory for the session.
type wikiProxy struct {
	client *http.Client
	mu     sync.Mutex
	cache  map[string][]byte
}

func wikiURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() != wikiHost || u.User != nil || u.Port() != "" {
		return nil, fmt.Errorf("host not allowed")
	}
	return u, nil
}

func (p *wikiProxy) get(raw string, limit int64) ([]byte, string, int, error) {
	u, err := wikiURL(raw)
	if err != nil {
		return nil, "", 0, err
	}
	req, _ := http.NewRequest("GET", u.String(), nil)
	req.Header.Set("User-Agent", "BPB-Overlay/"+version+" (unofficial Backpack Battles stream overlay)")
	res, err := p.client.Do(req)
	if err != nil {
		return nil, "", 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, "", res.StatusCode, fmt.Errorf("status %d", res.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return nil, "", 0, err
	}
	if int64(len(b)) > limit {
		return nil, "", 0, fmt.Errorf("too large")
	}
	return b, res.Header.Get("Content-Type"), 200, nil
}

// /wiki answers like the Chrome extension's service worker: {ok,text} or {ok,type,base64}.
func (p *wikiProxy) serveJSON(w http.ResponseWriter, r *http.Request) {
	raw := r.URL.Query().Get("url")
	kind := r.URL.Query().Get("kind")
	w.Header().Set("Content-Type", "application/json")
	out := map[string]any{"ok": false}
	if kind == "image" {
		b, ct, status, err := p.get(raw, maxImageBytes)
		ct = strings.Split(ct, ";")[0]
		if err == nil && regexp.MustCompile(`^image/(png|jpeg|gif|webp)$`).MatchString(ct) {
			out = map[string]any{"ok": true, "type": ct, "base64": base64.StdEncoding.EncodeToString(b)}
		} else if err != nil {
			out["error"] = err.Error()
			out["status"] = status
		} else {
			out["error"] = "not a small image"
		}
	} else {
		p.mu.Lock()
		cached, hit := p.cache[raw]
		p.mu.Unlock()
		if hit {
			out = map[string]any{"ok": true, "text": string(cached)}
		} else if b, _, status, err := p.get(raw, maxTextBytes); err == nil {
			p.mu.Lock()
			p.cache[raw] = b
			p.mu.Unlock()
			out = map[string]any{"ok": true, "text": string(b)}
		} else {
			out["error"] = err.Error()
			out["status"] = status
		}
	}
	json.NewEncoder(w).Encode(out)
}

// /img streams a wiki picture so the overlay can use a plain <img>.
func (p *wikiProxy) serveImage(w http.ResponseWriter, r *http.Request) {
	b, ct, _, err := p.get(r.URL.Query().Get("url"), maxImageBytes)
	ct = strings.Split(ct, ";")[0]
	if err != nil || !regexp.MustCompile(`^image/(png|jpeg|gif|webp)$`).MatchString(ct) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "max-age=86400")
	w.Write(b)
}

func defaultStatePath() string {
	appdata := os.Getenv("APPDATA")
	if appdata == "" {
		if home, err := os.UserHomeDir(); err == nil {
			appdata = filepath.Join(home, "AppData", "Roaming")
		}
	}
	return filepath.Join(appdata, "Godot", "app_userdata", "Backpack Battles", "state.json")
}

// Only pages on this computer may use the helper (blocks other sites from reading it via DNS tricks).
func localOnly(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		host, _, err := net.SplitHostPort(r.Host)
		if err != nil {
			host = r.Host
		}
		if host != "127.0.0.1" && host != "localhost" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func newMux(h *hub, p *wikiProxy) http.Handler {
	mux := http.NewServeMux()
	sub, _ := fs.Sub(webFS, "web")
	mux.Handle("/", http.FileServer(http.FS(sub)))
	mux.HandleFunc("/state", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.Write(h.snapshot())
	})
	mux.HandleFunc("/events", h.serveEvents)
	mux.HandleFunc("/wiki", p.serveJSON)
	mux.HandleFunc("/img", p.serveImage)
	mux.HandleFunc("/twitch", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/twitch.html", http.StatusFound) })
	if h.push != nil {
		h.push.routes(mux)
	}
	return localOnly(mux)
}

func main() {
	port := flag.Int("port", 8765, "port for the overlay page")
	statePath := flag.String("state", defaultStatePath(), "path to the game's state.json")
	cfgPath := flag.String("config", configPath(), "where the Twitch link and grid position are saved")
	flag.Parse()

	h := &hub{clients: map[chan []byte]struct{}{}, state: State{Items: []Item{}, Shop: []string{}}}
	h.push = newPusher(*cfgPath)
	go h.push.run()
	p := &wikiProxy{client: &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		if req.URL.Hostname() != wikiHost || req.URL.Scheme != "https" || len(via) > 5 {
			return fmt.Errorf("redirect off the wiki")
		}
		return nil
	}}, cache: map[string][]byte{}}

	go h.watch(*statePath)

	addr := fmt.Sprintf("127.0.0.1:%d", *port)
	fmt.Printf("BPB Overlay %s (unofficial, not made by PlayWithFurcifer)\n\n", version)
	fmt.Printf("Overlay page:  http://%s/\n", addr)
	fmt.Printf("Setup page:    http://%s/?setup=1\n", addr)
	fmt.Printf("Twitch link:   http://%s/twitch\n", addr)
	fmt.Printf("Watching:      %s\n\n", *statePath)
	fmt.Println("In OBS: add a Browser source with the overlay page, the same size as your canvas")
	fmt.Println("(for example 1920 x 1080), over the game capture. Line it up once: open the setup")
	fmt.Println("page in that source (or set its URL to it), right-click > Interact, and drag the grid")
	fmt.Println("onto the game's backpack squares. Then set the URL back to the overlay page.")
	fmt.Println("Start Backpack Battles with the Steam launch option -write_state.")
	fmt.Println("For the Twitch extension, open the Twitch link page once and paste the connection code")
	fmt.Println("from the extension's settings on Twitch.")
	fmt.Println("Keep this window open while you stream. Close it to stop.")
	fmt.Println()
	log.Fatal(http.ListenAndServe(addr, newMux(h, p)))
}
