// Checks the hover overlay against a running helper, in jsdom (no browser needed).
// Usage: node dev/test-overlay.cjs <path-to-helper-binary>   (needs jsdom: npm install jsdom)
// Starts the helper on a temp state file and seeds the item cache with made-up shapes, because
// the wiki can't be reached from every machine. Real star and diamond positions come from the wiki.
const { JSDOM } = require(process.env.JSDOM_MODULE || 'jsdom');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'main_test.go'), 'utf8');
const sample = (n) => src.match(new RegExp('const sample' + n + ' = `([^`]*)`'))[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log((c ? 'ok - ' : 'FAIL - ') + m); if (!c) failed++; };

// Made-up shapes: Broom has a star above and two diamonds below; Gloves have two stars above;
// Garlic has a diamond below.
const shapes = {
  'Broom': ['020', '010', '010', '010', '010', '303'],
  'Gloves of Haste': ['22', '11'],
  'Garlic': ['1', '1', '3'],
  'Leather Bag': ['11', '11'],
  'Relic Case': ['1', '1', '1', '1']
};
const items = [
  ['Relic Case', 'Unique', ['Bag']], ['Leather Bag', 'Common', ['Bag']], ['Gloves of Haste', 'Rare', ['Gloves']],
  ['Garlic', 'Common', ['Food']], ['Broom', 'Common', ['Weapon', 'Melee']]
].map(([name, rarity, types]) => ({
  name, title: name, rarity, classes: ['Neutral'], types, costText: '3', stats: { Damage: '2-4' }, inShop: true,
  effect: name + ' effect text', recipe: '', recipes: [], usedIn: [], url: '', imageFile: '',
  imageUrls: ['https://backpackbattles.wiki.gg/images/' + name.replace(/ /g, '_') + '.png'],
  grid: shapes[name] ? { w: shapes[name][0].length, h: shapes[name].length, rows: shapes[name] } : null
}));

async function until(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(100); }
  throw new Error('timed out waiting for ' + what);
}

(async () => {
  // Pure checks of the shape placement.
  const O = (() => { const g = {}; new Function('globalThis', fs.readFileSync(path.join(__dirname, '..', 'web', 'overlay.js'), 'utf8'))(g); return g.BPB.overlay; })();
  const broom = { rows: shapes.Broom };
  const k = (l) => l.map((s) => s.kind[0] + s.x + ',' + s.y).sort().join(' ');
  ok(k(O.placeSpots(broom, [[1, 2], [1, 3], [1, 4], [1, 5]])) === 'd0,6 d2,6 s1,1', 'upright Broom: star above, diamonds below');
  ok(k(O.placeSpots(broom, [[5, 1], [4, 1], [3, 1], [2, 1]])) === 'd1,0 d1,2 s6,1', 'turned Broom: spots turn with it (read from square order)');
  ok(O.placeSpots(broom, [[0, 0], [1, 0]]) === null, 'a shape that does not fit gives no spots');
  ok(k(O.placeSpots({ rows: shapes['Gloves of Haste'] }, [[2, 3], [3, 3]])) === 's2,2 s3,2', 'Gloves: stars on the row above');
  const sl = O.shopLayout({ shop: ['Broom', '', 'Garlic'] }, O.indexItems(items));
  ok(sl.length === 2 && sl[0].slot === 'midL' && sl[0].info && sl[0].info.name === 'Broom' && sl[1].slot === 'botL', 'shop names map to their places, blanks skipped');
  const r = O.slotRect({ x: 10, y: 20, w: 45, h: 70 }, 'top');
  ok(Math.abs(r.x - (10 + 17.4 * 5)) < 1e-9 && Math.abs(r.h - 2.15 * 10) < 1e-9, 'shop place boxes follow the grid');
  ok(JSON.stringify(O.parseGridParam('10,20,30.5,40')) === '{"x":10,"y":20,"w":30.5,"h":40}' && O.parseGridParam('1,2') === null, 'grid position from the address');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpb-'));
  const statePath = path.join(dir, 'state.json');
  const port = 18766;
  const base = `http://127.0.0.1:${port}/`;
  fs.writeFileSync(statePath, sample(1));
  const helper = spawn(process.argv[2], ['-port', String(port), '-state', statePath, '-config', path.join(dir, 'config.json')], { stdio: 'ignore' });
  try {
    await sleep(800);
    const html = await (await fetch(base)).text();
    const errors = [];
    const dom = new JSDOM(html, {
      url: base + '?grid=0,0,90,70',
      runScripts: 'dangerously',
      resources: 'usable',
      pretendToBeVisual: true,
      beforeParse(w) {
        w.localStorage.setItem('bpbOverlay:bpbItems.v6', JSON.stringify({ items, fetchedAt: Date.now(), source: 'test', recipeCount: 0 }));
        w.fetch = (u, o) => fetch(new URL(u, base), o);
        w.addEventListener('error', (e) => errors.push(e.message));
      }
    });
    const w = dom.window;
    const d = w.document;
    const grid = d.getElementById('grid');
    const card = d.getElementById('card');
    // jsdom has no layout: the page is 1024 x 768, so the grid is 921.6 x 537.6 at the top left.
    const colW = 1024 * 0.9 / 9;
    const rowH = 768 * 0.7 / 7;
    const hover = (x, y) => grid.dispatchEvent(new w.MouseEvent('mousemove', { clientX: x * colW + colW / 2, clientY: y * rowH + rowH / 2, bubbles: true }));
    const marks = (cls) => d.querySelectorAll('#marks .mk.' + cls).length;

    await until(() => /Live/.test(d.getElementById('status').textContent) && /ready/.test(d.getElementById('status').textContent), 8000, 'state and data');
    ok(d.querySelectorAll('img, .item, .slot').length === 0, 'nothing is drawn while nobody hovers');
    ok(grid.style.left === '0%' && grid.style.width === '90%', 'grid placed from ?grid=');

    hover(2, 3); // lower Gloves of Haste; its stars sit on the upper Gloves
    ok(!card.classList.contains('hidden') && /Gloves of Haste/.test(card.textContent), 'hover shows the Gloves card');
    ok(/★ Stars: Gloves of Haste/.test(card.textContent), 'card says the upper Gloves sit on its stars');
    ok(marks('own') === 2 && marks('star') === 2 && d.querySelectorAll('#marks .mk.filled').length === 2, 'its squares and filled stars are outlined');
    ok(/Backpack Battles Wiki/.test(card.textContent), 'card credits the wiki');
    ok(card.style.left === '505.36px' && card.style.top === '544px', 'in the shop the card sits over your character, not by the mouse');

    hover(1, 4); // Broom, upright in sample 1
    ok(/Broom effect text/.test(card.textContent) && /★ Stars: 1 empty/.test(card.textContent) && /◆ Diamonds: 2 empty/.test(card.textContent), 'Broom card lists empty star and diamonds');

    hover(8, 6);
    ok(card.classList.contains('hidden') && marks('own') === 0, 'card and outlines go away over an empty square');

    hover(4, 2);
    ok(/Garlic/.test(card.textContent) && /◆ Diamonds: 1 empty/.test(card.textContent), 'Garlic card shows its diamond');

    // Shop: sample 1's shop is Pan, Leather Bag, Stone, Walrus Tusk, Banana (Leather Bag goes on the top shelf).
    const zone = (slot) => d.querySelector('.shopzone[data-slot="' + slot + '"]');
    ok(d.querySelectorAll('.shopzone').length === 5 && zone('top').style.left === (17.4 * 10) + '%', 'five shop boxes placed next to the grid');
    zone('top').dispatchEvent(new w.MouseEvent('mousemove', { clientX: 900, clientY: 40, bubbles: true }));
    ok(!card.classList.contains('hidden') && /Leather Bag/.test(card.textContent) && /In the shop/.test(card.textContent), 'hovering the top shelf shows the shop Leather Bag');
    ok(marks('own') === 0 && !/Stars:/.test(card.textContent), 'a shop card marks nothing in the backpack');
    zone('midL').dispatchEvent(new w.MouseEvent('mousemove', { clientX: 700, clientY: 200, bubbles: true }));
    ok(/Pan/.test(card.textContent) && /No wiki data yet/.test(card.textContent), 'an item missing from the wiki data still gets a card');
    zone('midL').dispatchEvent(new w.MouseEvent('mouseleave', { bubbles: false }));
    ok(card.classList.contains('hidden'), 'card goes away when leaving the shop box');

    fs.writeFileSync(statePath, sample(2));
    await until(() => { hover(4, 1); return /Broom/.test(card.textContent) && !card.classList.contains('hidden'); }, 5000, 'live update');
    ok(true, 'live update: the Broom is now found on row 1');
    ok(marks('own') === 4 && marks('star') === 1 && marks('diamond') === 2, 'turned Broom shows its star and both diamonds in the backpack');

    // Fight: the file gets "opponent" and loses "shop".
    const fight = JSON.parse(sample(2));
    delete fight.shop;
    fight.opponent = [['Broom', ['(1, 2)', '(1, 3)', '(1, 4)', '(1, 5)']], ['Garlic', ['(3, 1)', '(3, 2)']]];
    fight.timestamp += 1000;
    fs.writeFileSync(statePath, JSON.stringify(fight));
    const ogrid = d.getElementById('ogrid');
    await until(() => !ogrid.classList.contains('hidden'), 5000, 'fight state');
    ok(d.querySelectorAll('.shopzone.hidden').length === 5, 'in a fight the empty shop boxes step aside');
    ok(ogrid.style.left === (13.36 * 10) + '%' && ogrid.style.width === '90%', "the opponent's grid sits to the right of yours, same size");
    const ox = 1024 * 1.336;
    const ohover = (x, y) => ogrid.dispatchEvent(new w.MouseEvent('mousemove', { clientX: ox + x * colW + colW / 2, clientY: y * rowH + rowH / 2, bubbles: true }));
    ohover(1, 3);
    ok(/Broom effect text/.test(card.textContent) && /Opponent's backpack/.test(card.textContent), "hovering the opponent's Broom shows its card");
    ok(d.querySelectorAll('#ogrid .mk.own').length === 4 && marks('own') === 0, "its squares are outlined on the opponent's side only");
    ok(/◆ Diamonds/.test(card.textContent), "the opponent's star and diamond squares are worked out too");
    ok(card.style.left === '720px', "the opponent's card sits on the right, over their character");
    ohover(8, 6);
    ok(card.classList.contains('hidden'), 'an empty opponent square shows nothing');
    hover(4, 1);
    ok(/Broom/.test(card.textContent) && !/Opponent's/.test(card.textContent), 'your own backpack still works in a fight');
    fs.writeFileSync(statePath, sample(1));
    await until(() => ogrid.classList.contains('hidden'), 5000, 'back to the shop');
    ok(d.querySelectorAll('.shopzone.hidden').length === 0, "back in the shop: shop boxes return, opponent's grid goes");

    ok(errors.length === 0, 'no script errors ' + errors.join(' | '));
    w.close();

    // Setup mode shows the panel and the grid outline.
    const dom2 = new JSDOM(html, { url: base + '?setup=1', runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
      beforeParse(w2) { w2.fetch = (u, o) => fetch(new URL(u, base), o); } });
    await until(() => dom2.window.document.body.classList.contains('setup'), 5000, 'setup mode');
    const d2 = dom2.window.document;
    ok(!d2.getElementById('setup').classList.contains('hidden') && d2.querySelector('#grid .handle'), 'setup mode shows the panel and the resize corner');
    ok(d2.querySelectorAll('.shopzone .tag').length === 5, 'setup mode has the shop boxes to check against the game');
    d2.dispatchEvent(new dom2.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    ok(dom2.window.localStorage.getItem('bpbOverlay:grid') === '52.1,22,40,54', 'arrow key nudges the grid and saves it');
    await until(() => false || true, 10, 'tick');
    let linkInfo = null;
    await until(() => { fetch(base + 'link').then((r) => r.json()).then((j) => { linkInfo = j; }); return linkInfo && linkInfo.grid && linkInfo.grid[0] === 52.1; }, 5000, 'helper learns the grid');
    ok(linkInfo.grid.join(',') === '52.1,22,40,54' && linkInfo.linked === false, 'the helper learns the grid position from the setup page');
    dom2.window.close();
  } catch (e) {
    ok(false, e.stack || String(e));
  } finally {
    helper.kill();
  }
  process.exit(failed ? 1 : 0);
})();
