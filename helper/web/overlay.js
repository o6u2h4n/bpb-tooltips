// Hover overlay: draws nothing on stream. It lays an invisible 9x7 grid over the game's own
// backpack (lined up once in setup mode) and shows an item card when someone hovers an item,
// with the item's star and diamond squares and what sits on each.
// Squares are counted from 0 at the top left, as in the game's state.json.
(function (root) {
  'use strict';

  const BPB = root.BPB = root.BPB || {};
  const doc = root.document;
  const COLS = 9;
  const ROWS = 7;
  const GRID_KEY = 'bpbOverlay:grid';
  const DEFAULT_GRID = { x: 52, y: 22, w: 40, h: 54 }; // percent of the page; set it in setup mode
  const RARITY_COLORS = {
    common: '#9aa0a6', rare: '#4f9cf9', epic: '#b066ff', legendary: '#f5a623', godly: '#ff4d6d', unique: '#3ddc97'
  };
  // The shop's five places, in backpack squares measured from the grid's top left corner (the game
  // keeps its screen layout fixed, so these follow the grid). Measured on a 1080p-style stream layout, Dec 2026.
  const SHOP_SLOTS = {
    top: [17.4, 0.4, 22.3, 2.55],
    midL: [14.2, 2.6, 18.1, 5.3],
    midR: [18.1, 2.6, 22.3, 5.3],
    botL: [14.2, 5.4, 18.1, 8.6],
    botR: [18.1, 5.4, 22.3, 8.6]
  };
  // Which place each name in state.json's "shop" list sits in (from one shop on Dec 17).
  const SHOP_ORDER = ['midL', 'top', 'botL', 'botR', 'midR'];
  // In a fight the opponent's backpack sits to the right of yours, same size: its top left corner
  // is this many of your backpack's squares right of and below yours (measured Dec 17).
  const OPP_OFFSET = [13.36, 0.09];
  // Where the card sits (top centre), in backpack squares from the grid's top left corner: over
  // your character in the shop, and over each character in a fight (measured Dec 17).
  const CARD_SPOTS = { shop: [6.4, 7.2], fightOwn: [2.2, 7.2], fightOpp: [20.6, 7.2] };
  const BAG_NAME = /\b(bag|case|box|pouch|purse|backpack|sack|holster|quiver|belt|pack)\b/i;

  function rarityColor(r) { return RARITY_COLORS[String(r || '').toLowerCase().split(/\s+/)[0]] || '#5c5c66'; }

  function h(tag, attrs, children) {
    const el = doc.createElement(tag);
    if (attrs) Object.keys(attrs).forEach((k) => {
      const v = attrs[k];
      if (v == null || v === false) return;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'style') el.setAttribute('style', v);
      else el.setAttribute(k, String(v));
    });
    (children || []).forEach((c) => { if (c != null) el.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c); });
    return el;
  }

  // ---------- pure helpers (tested in dev/test-overlay.cjs) ----------

  function norm(name) { return String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }

  function indexItems(items) {
    const map = new Map();
    (items || []).forEach((it) => {
      [it.name, it.title].forEach((n) => { const k = norm(n); if (k && !map.has(k)) map.set(k, it); });
    });
    return map;
  }

  function isBag(entryName, info) {
    if (info && info.types && info.types.some((t) => /bag/i.test(t))) return true;
    if (info && info.types && info.types.length) return false;
    return BAG_NAME.test(entryName);
  }

  // The four quarter turns, as functions of a square [x, y] in the item's wiki shape.
  const TURNS = [
    (x, y) => [x, y],
    (x, y) => [-y, x],
    (x, y) => [-x, -y],
    (x, y) => [y, -x]
  ];

  // Reads the wiki shape ({rows: ['020', '212', ...]}, 1 = item, 2 = star, 3 = diamond).
  function shapeOf(grid) {
    const own = [];
    const spots = [];
    if (!grid || !grid.rows) return { own, spots };
    grid.rows.forEach((row, y) => Array.from(row).forEach((c, x) => {
      if (c === '1') own.push([x, y]);
      else if (c === '2') spots.push({ x, y, kind: 'star' });
      else if (c === '3') spots.push({ x, y, kind: 'diamond' });
    }));
    return { own, spots };
  }

  // Works out how the item sits in the backpack from the order of its squares: the game lists an
  // item's squares in the order of its wiki shape (left to right, top to bottom), turned with the
  // item. Returns the board squares of its stars and diamonds, or null when the shape doesn't fit.
  function placeSpots(grid, cells) {
    const { own, spots } = shapeOf(grid);
    if (!own.length || own.length !== cells.length) return null;
    const key = (c) => c[0] + ',' + c[1];
    const fit = (byOrder) => {
      for (const turn of TURNS) {
        const t = own.map((c) => turn(c[0], c[1]));
        let dx;
        let dy;
        if (byOrder) {
          dx = cells[0][0] - t[0][0];
          dy = cells[0][1] - t[0][1];
          if (t.every((c, i) => c[0] + dx === cells[i][0] && c[1] + dy === cells[i][1])) return { turn, dx, dy };
        } else {
          const want = new Set(cells.map(key));
          dx = Math.min(...cells.map((c) => c[0])) - Math.min(...t.map((c) => c[0]));
          dy = Math.min(...cells.map((c) => c[1])) - Math.min(...t.map((c) => c[1]));
          if (t.every((c) => want.has((c[0] + dx) + ',' + (c[1] + dy)))) return { turn, dx, dy };
        }
      }
      return null;
    };
    const f = fit(true) || fit(false);
    if (!f) return null;
    return spots.map((s) => {
      const p = f.turn(s.x, s.y);
      return { x: p[0] + f.dx, y: p[1] + f.dy, kind: s.kind };
    });
  }

  // The shop's items with the place each sits in. A blank name is an empty place.
  function shopLayout(state, index) {
    const out = [];
    ((state && state.shop) || []).forEach((name, i) => {
      const slot = SHOP_ORDER[i];
      if (!slot || typeof name !== 'string' || !name.trim()) return;
      out.push({ key: 'shop' + i, name, slot, shop: true, cells: [], info: index ? index.get(norm(name)) || null : null });
    });
    return out;
  }

  // A shop place's box in percent of the page, from the grid's box.
  function slotRect(rect, slot) {
    const b = SHOP_SLOTS[slot];
    const cw = rect.w / COLS;
    const ch = rect.h / ROWS;
    return { x: rect.x + b[0] * cw, y: rect.y + b[1] * ch, w: (b[2] - b[0]) * cw, h: (b[3] - b[1]) * ch };
  }

  // The opponent's backpack box in percent of the page, from the grid's box.
  function oppRect(rect) {
    return { x: rect.x + OPP_OFFSET[0] * rect.w / COLS, y: rect.y + OPP_OFFSET[1] * rect.h / ROWS, w: rect.w, h: rect.h };
  }

  // Splits state entries into bags and items, keeping the game's order within each.
  // which = 'opponent' lays out the opponent's backpack instead of yours.
  function layout(state, index, which) {
    const bags = [];
    const items = [];
    const opp = which === 'opponent';
    ((state && (opp ? state.opponent : state.items)) || []).forEach((e, i) => {
      const info = index ? index.get(norm(e.name)) || null : null;
      const cells = (e.cells || []).filter((c) => c[0] >= 0 && c[0] < COLS && c[1] >= 0 && c[1] < ROWS);
      if (!cells.length) return;
      const entry = { key: (opp ? 'o' : '') + i, name: e.name, info, cells, opponent: opp || undefined };
      (isBag(e.name, info) ? bags : items).push(entry);
    });
    return { bags, items, shop: opp ? [] : shopLayout(state, index) };
  }

  // What sits on a square: items first (topmost last in the list), else the bag under it.
  function hitTest(lay, x, y) {
    const on = (e) => e.cells.some((c) => c[0] === x && c[1] === y);
    for (let i = lay.items.length - 1; i >= 0; i--) if (on(lay.items[i])) return lay.items[i];
    for (let i = lay.bags.length - 1; i >= 0; i--) if (on(lay.bags[i])) return lay.bags[i];
    return null;
  }

  // Star and diamond squares of one entry, each with the item on it (or null).
  function spotsFor(lay, entry) {
    const placed = entry.info && entry.info.grid ? placeSpots(entry.info.grid, entry.cells) : null;
    if (!placed) return null;
    return placed.map((s) => {
      const inside = s.x >= 0 && s.x < COLS && s.y >= 0 && s.y < ROWS;
      let item = null;
      if (inside) for (let i = lay.items.length - 1; i >= 0; i--) {
        const it = lay.items[i];
        if (it !== entry && it.cells.some((c) => c[0] === s.x && c[1] === s.y)) { item = it; break; }
      }
      return Object.assign({}, s, { inside, item });
    });
  }

  // "Garlic, Garlic, 1 empty" for the card.
  function describeSpots(list) {
    const names = list.filter((s) => s.item).map((s) => s.item.name);
    const uniq = [];
    list.filter((s) => s.item).forEach((s) => { if (!uniq.includes(s.item)) uniq.push(s.item); });
    const empty = list.filter((s) => !s.item).length;
    const parts = uniq.map((it) => it.name);
    if (empty) parts.push(empty + ' empty');
    return { text: parts.join(', '), filled: names.length, empty };
  }

  function parseGridParam(v) {
    const n = String(v || '').split(',').map(Number);
    if (n.length !== 4 || n.some((x) => !isFinite(x))) return null;
    return { x: n[0], y: n[1], w: n[2], h: n[3] };
  }

  // A host page (the Twitch extension) can set BPB_HOST before this script to change where pictures,
  // the backpack and the grid position come from. Without it, the local helper serves everything.
  function host() { return root.BPB_HOST || {}; }
  function imgSrc(url) { return host().imgSrc ? host().imgSrc(url) : '/img?url=' + encodeURIComponent(url); }

  function picture(info, name) {
    const urls = (info && info.imageUrls) || [];
    if (!urls.length) return null;
    let i = 0;
    const img = h('img', { alt: name, src: imgSrc(urls[0]) });
    img.addEventListener('error', () => { i++; if (i < urls.length) img.src = imgSrc(urls[i]); else img.remove(); });
    return img;
  }

  // ---------- page ----------

  function start() {
    const params = new URLSearchParams(root.location.search);
    const setup = params.get('setup') === '1';
    const followMouse = params.get('card') === 'mouse'; // default: the card sits over a character
    const gridEl = doc.getElementById('grid');
    const marks = doc.getElementById('marks');
    const card = doc.getElementById('card');
    const statusEl = doc.getElementById('status');
    const posEl = doc.getElementById('pos');

    const H = host();
    let rect = parseGridParam(params.get('grid'));
    if (!rect && !H.connect) { try { rect = parseGridParam(root.localStorage.getItem(GRID_KEY)); } catch (e) { rect = null; } }
    rect = rect || Object.assign({}, DEFAULT_GRID);

    let index = new Map();
    let state = null;
    let lay = { bags: [], items: [], shop: [] };
    let olay = { bags: [], items: [], shop: [] };
    // The opponent's backpack during a fight: a second invisible grid, placed from yours.
    const omarks = h('div', { class: 'marks' });
    const oppEl = h('div', { id: 'ogrid', class: 'hidden' }, [omarks]);
    gridEl.parentNode.appendChild(oppEl);
    const own = { el: gridEl, marks, get lay() { return lay; } };
    const opp = { el: oppEl, marks: omarks, get lay() { return olay; } };
    let gameStatus = 'Waiting for the helper…';
    let dataStatus = 'Loading item data…';
    let current = null;

    function setStatus() { if (statusEl) statusEl.textContent = [gameStatus, dataStatus].filter(Boolean).join(' · '); }

    // Hover boxes over the shop's places, next to the grid in the same parent.
    const showShop = params.get('shop') !== '0';
    const zones = {};
    if (showShop) Object.keys(SHOP_SLOTS).forEach((slot) => {
      const z = h('div', { class: 'shopzone', 'data-slot': slot }, [h('div', { class: 'tag', text: 'Shop' })]);
      z.addEventListener('mousemove', (ev) => {
        if (setup) return;
        const hit = (lay.shop || []).find((e) => e.slot === slot) || null;
        if (!hit) { hideCard(); return; }
        if (hit !== current) { current = hit; showCard(hit, ev, null); } else moveCard(ev);
      });
      z.addEventListener('mouseleave', hideCard);
      gridEl.parentNode.appendChild(z);
      zones[slot] = z;
    });

    function placeGrid() {
      const o = oppRect(rect);
      oppEl.style.left = o.x + '%';
      oppEl.style.top = o.y + '%';
      oppEl.style.width = o.w + '%';
      oppEl.style.height = o.h + '%';
      Object.keys(zones).forEach((slot) => {
        const r = slotRect(rect, slot);
        const z = zones[slot];
        z.style.left = r.x + '%';
        z.style.top = r.y + '%';
        z.style.width = r.w + '%';
        z.style.height = r.h + '%';
      });
      gridEl.style.left = rect.x + '%';
      gridEl.style.top = rect.y + '%';
      gridEl.style.width = rect.w + '%';
      gridEl.style.height = rect.h + '%';
      const s = [rect.x, rect.y, rect.w, rect.h].map((v) => Math.round(v * 100) / 100).join(',');
      if (posEl) posEl.textContent = 'grid=' + s;
      return s;
    }
    // The helper keeps the position too, and sends it to the Twitch extension with the backpack.
    function tellHelper(s) {
      if (H.connect || !root.fetch) return;
      root.fetch('/grid', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: s }).catch(() => { /* helper not running */ });
    }
    function saveGrid() { const s = placeGrid(); try { root.localStorage.setItem(GRID_KEY, s); } catch (e) { /* not saved */ } tellHelper(s); }
    function setGrid(r) {
      if (!r || ![r.x, r.y, r.w, r.h].every((v) => isFinite(v)) || r.w <= 0 || r.h <= 0) return;
      rect = { x: r.x, y: r.y, w: r.w, h: r.h };
      placeGrid();
    }

    // Square under the pointer, from the grid's size on the page.
    // Square under the pointer on a board, from the board's size on the page.
    function squareAt(ev, board) {
      const r = board.el.getBoundingClientRect();
      const box = board === opp ? oppRect(rect) : rect;
      const w = r.width || (box.w / 100) * root.innerWidth;
      const hh = r.height || (box.h / 100) * root.innerHeight;
      const left = r.width ? r.left : (box.x / 100) * root.innerWidth;
      const top = r.height ? r.top : (box.y / 100) * root.innerHeight;
      const x = Math.floor(((ev.clientX - left) / w) * COLS);
      const y = Math.floor(((ev.clientY - top) / hh) * ROWS);
      return x >= 0 && y >= 0 && x < COLS && y < ROWS ? [x, y] : null;
    }

    function mark(into, x, y, cls, text) {
      const el = h('div', { class: 'mk ' + cls, text: text || null });
      el.style.left = (x / COLS * 100) + '%';
      el.style.top = (y / ROWS * 100) + '%';
      el.style.width = (100 / COLS) + '%';
      el.style.height = (100 / ROWS) + '%';
      into.appendChild(el);
    }

    function showCard(entry, ev, board) {
      const info = entry.info;
      const name = entry.name;
      card.textContent = '';
      marks.textContent = '';
      omarks.textContent = '';
      const into = board ? board.marks : null;
      if (into) entry.cells.forEach((c) => mark(into, c[0], c[1], 'own'));
      const spots = board ? spotsFor(board.lay, entry) : null;
      (spots || []).filter((s) => s.inside).forEach((s) => mark(into, s.x, s.y, s.kind + (s.item ? ' filled' : ''), s.kind === 'star' ? '★' : '◆'));

      const blank = (v) => (BPB.wiki && BPB.wiki.isBlank ? BPB.wiki.isBlank(v) : !v);
      const rows = [];
      if (info) {
        if (info.costText) rows.push(['Cost', info.costText]);
        Object.keys(info.stats || {}).forEach((k) => { if (info.stats[k]) rows.push([k, info.stats[k]]); });
      }
      const dl = h('dl');
      rows.forEach(([k, v]) => { if (!blank(v)) dl.append(h('dt', { text: k }), h('dd', { text: v })); });
      const spotLines = [];
      if (spots && spots.length) {
        [['star', '★ Stars', 's'], ['diamond', '◆ Diamonds', 'd']].forEach(([kind, label, cls]) => {
          const list = spots.filter((s) => s.kind === kind);
          if (!list.length) return;
          const d = describeSpots(list);
          spotLines.push(h('div', {}, [h('span', { class: cls, text: label + ': ' }), h('span', { class: d.filled ? '' : 'none', text: d.text || 'empty' })]));
        });
      }
      const recipes = info && info.recipes && info.recipes.length
        ? info.recipes.map((r) => r.ingredients.join(' + ') + (r.catalysts.length ? ' (with ' + r.catalysts.join(', ') + ')' : ''))
        : [];
      card.append(...[
        h('div', { class: 'top' }, [picture(info, name), h('div', {}, [
          h('h3', { text: (info && info.name) || name, style: 'color:' + rarityColor(info && info.rarity) }),
          entry.shop ? h('div', { class: 'where', text: 'In the shop' }) : null,
          entry.opponent ? h('div', { class: 'where opp', text: "Opponent's backpack" }) : null,
          h('div', { class: 'meta', text: info ? [info.rarity, (info.classes || []).join(', '), (info.types || []).join(', ')].filter(Boolean).join(' · ') : 'No wiki data yet' })
        ])]),
        rows.length ? dl : null,
        info && !blank(info.effect) ? h('div', { class: 'fx', text: info.effect }) : null,
        spotLines.length ? h('div', { class: 'spots' }, spotLines) : null,
        recipes.length ? h('div', { class: 'rcp', text: 'Recipe: ' + recipes.join(' or ') }) : null,
        h('div', { class: 'credit', text: 'Backpack Battles Wiki (CC BY-SA) · unofficial' })
      ].filter(Boolean));
      card.classList.remove('hidden');
      if (followMouse) moveCard(ev); else pinCard(entry);
    }

    // The card's place over a character, in page pixels.
    function pinCard(entry) {
      const inFight = olay.items.length > 0 || olay.bags.length > 0;
      const spot = entry.opponent ? CARD_SPOTS.fightOpp : inFight ? CARD_SPOTS.fightOwn : CARD_SPOTS.shop;
      const parent = gridEl.parentNode;
      const pb = parent && parent.getBoundingClientRect ? parent.getBoundingClientRect() : null;
      const box = pb && pb.width ? pb : { left: 0, top: 0, width: root.innerWidth, height: root.innerHeight };
      const cx = box.left + (rect.x + spot[0] * rect.w / COLS) / 100 * box.width;
      const ty = box.top + (rect.y + spot[1] * rect.h / ROWS) / 100 * box.height;
      const cw = card.offsetWidth || 300;
      const ch = card.offsetHeight || 220;
      const left = Math.max(4, Math.min(cx - cw / 2, root.innerWidth - cw - 4));
      const top = Math.max(4, Math.min(ty, root.innerHeight - ch - 4));
      card.style.left = left + 'px';
      card.style.top = top + 'px';
    }

    function moveCard(ev) {
      if (card.classList.contains('hidden') || !followMouse) return;
      const cw = card.offsetWidth || 300;
      const ch = card.offsetHeight || 220;
      let left = ev.clientX + 18;
      if (left + cw > root.innerWidth - 4) left = Math.max(4, ev.clientX - cw - 18);
      const top = Math.max(4, Math.min(ev.clientY - 20, root.innerHeight - ch - 4));
      card.style.left = left + 'px';
      card.style.top = top + 'px';
    }

    function hideCard() { current = null; card.classList.add('hidden'); marks.textContent = ''; omarks.textContent = ''; }

    function onMove(ev, board) {
      if (setup) return;
      const sq = squareAt(ev, board);
      const hit = sq ? hitTest(board.lay, sq[0], sq[1]) : null;
      if (!hit) { hideCard(); return; }
      if (hit !== current) { current = hit; showCard(hit, ev, board); } else moveCard(ev);
    }
    gridEl.addEventListener('mousemove', (ev) => onMove(ev, own));
    gridEl.addEventListener('mouseleave', hideCard);
    oppEl.addEventListener('mousemove', (ev) => onMove(ev, opp));
    oppEl.addEventListener('mouseleave', hideCard);

    // Setup mode: drag the grid to move it, drag the corner to resize, arrows to nudge.
    if (setup) {
      doc.body.classList.add('setup');
      doc.getElementById('setup').classList.remove('hidden');
      gridEl.append(h('div', { class: 'tag', text: 'Backpack 9 x 7' }), h('div', { class: 'handle' }));
      oppEl.append(h('div', { class: 'tag', text: "Opponent's backpack (fights)" }));
      oppEl.classList.remove('hidden');
      let drag = null;
      gridEl.addEventListener('mousedown', (ev) => {
        drag = { resize: ev.target.classList.contains('handle'), sx: ev.clientX, sy: ev.clientY, r: Object.assign({}, rect) };
        ev.preventDefault();
      });
      root.addEventListener('mousemove', (ev) => {
        if (!drag) return;
        const dx = (ev.clientX - drag.sx) / root.innerWidth * 100;
        const dy = (ev.clientY - drag.sy) / root.innerHeight * 100;
        if (drag.resize) { rect.w = Math.max(5, drag.r.w + dx); rect.h = Math.max(5, drag.r.h + dy); } else { rect.x = drag.r.x + dx; rect.y = drag.r.y + dy; }
        placeGrid();
      });
      root.addEventListener('mouseup', () => { if (drag) { drag = null; saveGrid(); } });
      root.addEventListener('keydown', (ev) => {
        const step = ev.altKey ? 0.5 : 0.1;
        const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[ev.key];
        if (!d) return;
        if (ev.shiftKey) { rect.w = Math.max(5, rect.w + d[0]); rect.h = Math.max(5, rect.h + d[1]); } else { rect.x += d[0]; rect.y += d[1]; }
        saveGrid();
        ev.preventDefault();
      });
    }

    // Lays out both backpacks and shows only the hover areas that have something under them, so
    // the empty shop boxes don't cover the opponent's backpack during a fight.
    function relayout() {
      lay = layout(state, index);
      olay = layout(state, index, 'opponent');
      if (setup) return;
      // With no backpack yet (helper not linked, or another game on stream) nothing takes the mouse.
      gridEl.classList.toggle('hidden', !(lay.items.length || lay.bags.length));
      oppEl.classList.toggle('hidden', !(olay.items.length || olay.bags.length));
      Object.keys(zones).forEach((slot) => zones[slot].classList.toggle('hidden', !lay.shop.some((e) => e.slot === slot)));
    }

    function applyState(st) {
      state = st;
      gameStatus = !st.found ? 'Waiting for the game (launch option -write_state)' : 'Live, ' + st.items.length + ' entries';
      relayout();
      current = null;
      if (!card.classList.contains('hidden')) hideCard();
      setStatus();
    }

    function connect() {
      if (params.get('demo') === '1') { applyState(BPB.overlay.DEMO); return; }
      if (H.connect) { H.connect({ applyState, setGrid, setStatus: (t) => { gameStatus = t; setStatus(); } }); return; }
      if (!root.EventSource) { poll(); return; }
      const es = new root.EventSource('/events');
      es.onmessage = (m) => { try { applyState(JSON.parse(m.data)); } catch (e) { /* ignore a bad message */ } };
      es.onerror = () => { gameStatus = 'Helper not running (start bpb-overlay.exe)'; setStatus(); };
    }
    function poll() {
      fetch('/state', { cache: 'no-store' }).then((r) => r.json()).then(applyState, () => { gameStatus = 'Helper not running'; setStatus(); })
        .finally(() => setTimeout(poll, 1500));
    }

    async function loadData() {
      try {
        const res = await BPB.data.load({ allowStale: true, onProgress: (d, t) => { dataStatus = 'Loading item data ' + d + '/' + t; setStatus(); } });
        index = indexItems(res.items);
        dataStatus = 'Item data ready';
        relayout();
        setStatus();
        if (res.stale) {
          const fresh = await BPB.data.load({ force: true });
          index = indexItems(fresh.items);
          relayout();
        }
      } catch (e) {
        dataStatus = 'Item data not loaded (' + ((e && e.message) || e) + ')';
        setStatus();
      }
    }

    tellHelper(placeGrid());
    relayout();
    setStatus();
    connect();
    loadData();
    return { applyState, setGrid, hideCard };
  }

  const DEMO = {
    found: true,
    items: [
      { name: 'Leather Bag', cells: [[2, 2], [3, 2], [2, 3], [3, 3]] },
      { name: 'Gloves of Haste', cells: [[2, 2], [3, 2]] },
      { name: 'Gloves of Haste', cells: [[2, 3], [3, 3]] },
      { name: 'Leather Bag', cells: [[4, 2], [5, 2], [4, 3], [5, 3]] },
      { name: 'Garlic', cells: [[4, 2], [4, 3]] },
      { name: 'Garlic', cells: [[5, 2], [5, 3]] },
      { name: 'Relic Case', cells: [[5, 1], [4, 1], [3, 1], [2, 1]] },
      { name: 'Broom', cells: [[5, 1], [4, 1], [3, 1], [2, 1]] }
    ],
    shop: ['Unsettling Presence', 'Fanny Pack', 'Heroic Potion', 'Broom', 'Heart Container'],
    timestamp: 110838
  };

  BPB.overlay = { COLS, ROWS, CARD_SPOTS, SHOP_SLOTS, SHOP_ORDER, OPP_OFFSET, shopLayout, slotRect, oppRect, norm, indexItems, isBag, shapeOf, placeSpots, layout, hitTest, spotsFor, describeSpots, parseGridParam, start, DEMO };
  if (doc && doc.getElementById && doc.getElementById('grid') && !root.BPB_NO_AUTOSTART) BPB.overlay.page = start();
})(typeof globalThis !== 'undefined' ? globalThis : this);
