// End-to-end check without the network: a push body made by the helper's Go tests goes through
// the Worker (with a fake Twitch API), and the PubSub message it sends drives the Twitch extension
// page in jsdom. Also checks the settings page gets a connection code from the Worker.
// Usage: BPB_DUMP=/tmp/bpb-push.json go test ./...   (in bpb-overlay), then
//        JSDOM_MODULE=/path/to/node_modules/jsdom node dev/test-chain.mjs /tmp/bpb-push.json
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import worker, { signJwt, cleanMessage } from '../worker/src/index.js';

const require = createRequire(import.meta.url);
const { JSDOM } = require(process.env.JSDOM_MODULE || 'jsdom');
const here = path.dirname(fileURLToPath(import.meta.url));
const files = path.join(here, '..', 'extension', 'dist', 'files');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log((c ? 'ok - ' : 'FAIL - ') + m); if (!c) failed++; };

const EBS = 'https://bpb-helper.test.workers.dev';
const env = { CLIENT_ID: 'testclient', EXTENSION_SECRET: Buffer.from('chain test secret 0123456789').toString('base64') };
const channel = '4242';

// 1. Helper body -> Worker -> fake Twitch
const pushBody = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const twitchCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith('https://api.twitch.tv/')) { twitchCalls.push({ url: String(url), init }); return new Response(null, { status: 204 }); }
  throw new Error('unexpected fetch ' + url);
};
const call = (p, init) => worker.fetch(new Request(EBS + p, init), env, {});
const bTok = await signJwt(env, { exp: Math.floor(Date.now() / 1000) + 300, role: 'broadcaster', channel_id: channel, opaque_user_id: 'U' + channel });
const codeRes = await (await call('/helper-key', { headers: { Authorization: 'Bearer ' + bTok } })).json();
const link = JSON.parse(Buffer.from(codeRes.code.slice(5), 'base64url').toString());
pushBody.message.n = Date.now();
pushBody.save = true;
const pr = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + link.k }, body: JSON.stringify(pushBody) });
ok(pr.status === 200, 'Worker accepts the helper\'s real push body');
const pubsubMsg = JSON.parse(twitchCalls.find((c) => c.url.endsWith('/pubsub')).init.body).message;
const savedMsg = JSON.parse(twitchCalls.find((c) => c.url.endsWith('/configurations')).init.body).content;
ok(pubsubMsg === savedMsg && pubsubMsg.length < 5000, 'broadcast and saved copy are the same message, under 5 KB (' + pubsubMsg.length + ' bytes)');

// 2. Extension page in jsdom with a fake Twitch helper
function pageHtml(name, fake) {
  let html = fs.readFileSync(path.join(files, name), 'utf8');
  html = html.replace(/<link [^>]*>/g, '');
  html = html.replace('<script src="https://extension-files.twitch.tv/helper/v1/twitch-ext.min.js"></script>', '<script>' + fake + '</script>');
  return html.replace(/<script src="([^"]+)"><\/script>/g, (m, f) => '<script>' + (f === 'ebs.js' ? "window.BPB_EBS = '" + EBS + "';" : fs.readFileSync(path.join(files, f), 'utf8')) + '</script>');
}
const FAKE = `window.__tw = { listeners: [], ctx: [], cfg: [], auth: [] };
window.Twitch = { ext: {
  listen(t, cb) { __tw.listeners.push(cb); },
  onContext(cb) { __tw.ctx.push(cb); },
  onAuthorized(cb) { __tw.auth.push(cb); },
  configuration: { developer: undefined, onChanged(cb) { __tw.cfg.push(cb); } }
} };`;
const shapes = { 'Broom': ['020', '010', '010', '010', '010', '303'], 'Gloves of Haste': ['22', '11'], 'Garlic': ['1', '1', '3'], 'Leather Bag': ['11', '11'], 'Relic Case': ['1', '1', '1', '1'] };
const items = Object.keys(shapes).map((name) => ({
  name, title: name, rarity: name === 'Broom' ? 'Common' : 'Rare', classes: ['Neutral'], types: /Bag|Case/.test(name) ? ['Bag'] : ['Weapon'],
  costText: '3', stats: { Damage: '2-4' }, effect: name + ' effect text', recipes: [], imageUrls: ['https://backpackbattles.wiki.gg/images/' + name.replace(/ /g, '_') + '.png'],
  grid: { w: shapes[name][0].length, h: shapes[name].length, rows: shapes[name] }
}));

async function openOverlay(opts) {
  const fetched = [];
  const errors = [];
  const dom = new JSDOM(pageHtml('video_overlay.html', FAKE), {
    url: 'https://testclient.ext-twitch.tv/testclient/1.0.0/abc/video_overlay.html?anchor=video_overlay&platform=web',
    runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(w) {
      if (opts.seed) w.localStorage.setItem('bpbTwitch:bpbItems.v6', JSON.stringify({ items, fetchedAt: Date.now(), source: 'test', recipeCount: 0 }));
      w.fetch = async (u) => { fetched.push(String(u)); return { json: async () => ({ ok: false, error: 'offline in test' }) }; };
      w.addEventListener('error', (e) => errors.push(e.message));
    }
  });
  await sleep(50);
  return { dom, w: dom.window, d: dom.window.document, tw: dom.window.__tw, fetched, errors };
}

const p = await openOverlay({ seed: true });
const { w, d, tw } = p;
ok(tw.listeners.length === 1 && tw.cfg.length === 1 && tw.ctx.length === 1, 'listens to broadcast, configuration and context');
tw.ctx.forEach((cb) => cb({ videoResolution: '1920x1080', displayResolution: '1024x768' }, ['videoResolution']));
const video = d.getElementById('video');
ok(video.style.top === '96px' && video.style.height === '576px' && video.style.width === '1024px', 'grid box follows the video inside the player (black bars top and bottom)');

ok(d.getElementById('grid').classList.contains('hidden'), 'before any backpack arrives, nothing over the video takes the mouse');
// Saved copy when the viewer opens the stream
w.Twitch.ext.configuration.developer = { version: '1', content: savedMsg };
tw.cfg.forEach((cb) => cb());
const grid = d.getElementById('grid');
ok(grid.style.left === '52%' && grid.style.width === '40%', 'grid position comes from the helper\'s message');
ok(!grid.classList.contains('hidden'), 'once a backpack arrives, its hover area is there');
// jsdom has no layout: give the grid the box a browser would.
const gbox = () => ({ left: 1024 * 0.52, top: 96 + 576 * 0.22, width: 1024 * 0.40, height: 576 * 0.54 });
grid.getBoundingClientRect = gbox;
const card = d.getElementById('card');
const hover = (x, y) => { const b = gbox(); grid.dispatchEvent(new w.MouseEvent('mousemove', { clientX: b.left + (x + 0.5) * b.width / 9, clientY: b.top + (y + 0.5) * b.height / 7, bubbles: true })); };
await sleep(50);
hover(3, 1);
ok(!card.classList.contains('hidden') && /Broom effect text/.test(card.textContent), 'hovering the turned Broom shows its card');
ok(/◆ Diamonds/.test(card.textContent) && d.querySelectorAll('#marks .mk.own').length === 4, 'card shows its spots and outlines its squares');
const img = card.querySelector('img');
ok(img && img.src.startsWith(EBS + '/img?url=' + encodeURIComponent('https://backpackbattles.wiki.gg/images/')), 'picture loads through the backend');
hover(2, 3);
ok(/Gloves of Haste/.test(card.textContent) && /★ Stars: Gloves of Haste/.test(card.textContent), 'lower Gloves: the upper Gloves sit on its stars');
// Shop: the helper's shop list (Pan, Leather Bag, ...) reaches viewers; Leather Bag sits on the top shelf.
ok(JSON.stringify(JSON.parse(pubsubMsg).s) === '["Pan","Leather Bag","Stone","Walrus Tusk","Banana"]', 'shop names go through the Worker');
const topZone = d.querySelector('#video .shopzone[data-slot="top"]');
ok(d.querySelectorAll('#video .shopzone').length === 5, 'shop boxes sit inside the video box');
topZone.dispatchEvent(new w.MouseEvent('mousemove', { clientX: 900, clientY: 150, bubbles: true }));
ok(/Leather Bag/.test(card.textContent) && /In the shop/.test(card.textContent), 'viewers can hover the shop\'s Leather Bag');

// Live PubSub update: Broom moved; an older message is ignored
const moved = JSON.parse(pubsubMsg);
moved.n += 1000;
moved.i = moved.i.filter((e) => e[0] !== 'Broom').concat([['Broom', [7, 0, 7, 1, 7, 2, 7, 3, 7, 4]]]);
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify(moved)));
hover(7, 2);
ok(/Broom/.test(card.textContent) && !card.classList.contains('hidden'), 'a live update moves the Broom');
const older = JSON.parse(pubsubMsg);
older.n -= 5000;
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify(older)));
hover(7, 2);
ok(/Broom/.test(card.textContent), 'an older message arriving late is ignored');
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', 'not json'));
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify({ v: 2, n: Date.now() + 1e6, i: [] })));
hover(7, 2);
ok(/Broom/.test(card.textContent), 'broken or unknown messages are ignored');
// Fight: the opponent's backpack arrives as "o" (and no shop); viewers hover it on the right.
const fightMsg = cleanMessage(Object.assign({}, moved, { n: moved.n + 500, s: undefined, o: [['Broom', [1, 2, 1, 3, 1, 4, 1, 5]], ['Garlic', [3, 1, 3, 2]]] }));
ok(!('s' in fightMsg) && fightMsg.o.length === 2, 'the Worker passes the opponent\'s backpack on');
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify(fightMsg)));
const og = d.getElementById('ogrid');
og.getBoundingClientRect = () => { const b = gbox(); return { left: b.left + 13.36 * b.width / 9, top: b.top + 0.09 * b.height / 7, width: b.width, height: b.height, right: 0, bottom: 0 }; };
ok(!og.classList.contains('hidden') && og.parentNode.id === 'video' && d.querySelectorAll('#video .shopzone.hidden').length === 5, "in a fight the opponent's grid shows and the shop boxes step aside");
{ const b = og.getBoundingClientRect(); og.dispatchEvent(new w.MouseEvent('mousemove', { clientX: b.left + 3.5 * b.width / 9, clientY: b.top + 1.5 * b.height / 7, bubbles: true })); }
ok(/Garlic/.test(card.textContent) && /Opponent's backpack/.test(card.textContent), "viewers can hover the opponent's Garlic");
const backToShop = Object.assign({}, moved, { n: fightMsg.n + 500 });
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify(backToShop)));
ok(og.classList.contains('hidden'), "after the fight the opponent's grid goes away");
const empty = Object.assign({}, moved, { n: moved.n + 2000, i: [] });
tw.listeners.forEach((cb) => cb('broadcast', 'application/json', JSON.stringify(empty)));
hover(7, 2);
ok(card.classList.contains('hidden'), 'game closed (empty backpack): no cards');
ok(grid.classList.contains('hidden'), 'game closed: the hover area goes away again');
ok(p.fetched.every((u) => u.startsWith(EBS)), 'every request goes to the backend only');
ok(p.errors.length === 0, 'no script errors ' + p.errors.join(' | '));
p.dom.window.close();

// A saved copy from an earlier stream is ignored; without cached data, item data comes from the backend.
const q = await openOverlay({ seed: false });
const old = JSON.parse(savedMsg);
old.n = Date.now() - 20 * 60 * 1000;
q.w.Twitch.ext.configuration.developer = { version: '1', content: JSON.stringify(old) };
q.tw.cfg.forEach((cb) => cb());
q.d.getElementById('grid').getBoundingClientRect = gbox;
await sleep(100);
const g2 = q.d.getElementById('grid');
const b = gbox();
g2.dispatchEvent(new q.w.MouseEvent('mousemove', { clientX: b.left + 3.5 * b.width / 9, clientY: b.top + 1.5 * b.height / 7, bubbles: true }));
ok(q.d.getElementById('card').classList.contains('hidden'), 'a saved backpack older than 15 minutes is not shown');
ok(g2.classList.contains('hidden'), 'an old saved backpack leaves no hover area');
ok(q.fetched.length > 0 && q.fetched.every((u) => u.startsWith(EBS + '/wiki?url=' + encodeURIComponent('https://backpackbattles.wiki.gg/api.php'))), 'item data is asked from the backend\'s wiki copy');
q.dom.window.close();

// 3. Settings page: gets a code from the Worker
globalThis.fetch = realFetch;
const cfgDom = new JSDOM(pageHtml('config.html', FAKE), {
  url: 'https://testclient.ext-twitch.tv/testclient/1.0.0/abc/config.html', runScripts: 'dangerously', pretendToBeVisual: true,
  beforeParse(w2) { w2.fetch = (u, init) => worker.fetch(new Request(u, init), env, {}); }
});
const cw = cfgDom.window;
await sleep(30);
const cd = cw.document;
ok(cd.getElementById('get').disabled, 'button waits for Twitch sign-in');
const rel = cd.querySelector('a[href="https://github.com/o6u2h4n/bpb-tooltips/releases"]');
ok(rel && rel.target === '_blank' && /noopener/.test(rel.rel) && /↗/.test(rel.textContent), 'settings page links the helper download, marked as off-site');
cw.__tw.auth.forEach((cb) => cb({ channelId: channel, clientId: 'testclient', token: bTok, userId: 'U' + channel }));
cw.Twitch.ext.configuration.developer = { version: '1', content: savedMsg };
cw.__tw.cfg.forEach((cb) => cb());
ok(/Last backpack saved .* 8 bags and items, grid at 52, 22, 40, 54/.test(cd.getElementById('live').textContent), 'settings page shows the last backpack that arrived');
cd.getElementById('get').click();
await sleep(200);
const shown = cd.getElementById('code').value;
ok(shown === codeRes.code && !cd.getElementById('codebox').classList.contains('hidden'), 'Get connection code shows the code for this channel');
cfgDom.window.close();

console.log(failed ? failed + ' failed' : 'all passed');
process.exit(failed ? 1 : 0);
