// Tests the Worker in Node 22 with a fake Twitch API and fake wiki. Run: node test/worker.test.mjs
import worker, { signJwt, verifyJwt, helperKey, cleanMessage, wikiTarget } from '../src/index.js';

let failed = 0;
const ok = (c, m) => { console.log((c ? 'ok - ' : 'FAIL - ') + m); if (!c) failed++; };
const env = { CLIENT_ID: 'abc123client', EXTENSION_SECRET: Buffer.from('a test secret that is long enough').toString('base64'), OWNER_ID: '' };
const base = 'https://bpb-helper.example.workers.dev';
const call = (path, init) => worker.fetch(new Request(base + path, init), env, { waitUntil: (p) => p });

// Fake network: records Twitch calls, answers wiki requests.
const calls = [];
globalThis.fetch = async (url, init) => {
  url = String(url);
  calls.push({ url, init });
  if (url.startsWith('https://api.twitch.tv/')) return new Response(null, { status: 204 });
  if (url.startsWith('https://backpackbattles.wiki.gg/api.php')) {
    const r = new Response(JSON.stringify({ query: { pages: [] } }), { headers: { 'Content-Type': 'application/json' } });
    Object.defineProperty(r, 'url', { value: url });
    return r;
  }
  if (url.startsWith('https://backpackbattles.wiki.gg/images/')) {
    const r = new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'Content-Type': 'image/png' } });
    Object.defineProperty(r, 'url', { value: url });
    return r;
  }
  throw new Error('unexpected fetch ' + url);
};
const store = new Map();
globalThis.caches = { default: {
  match: async (req) => (store.has(req.url) ? store.get(req.url).clone() : undefined),
  put: async (req, res) => { store.set(req.url, res); }
} };

const decode = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const now = () => Math.floor(Date.now() / 1000);

// JWT round trip and rejection
const tok = await signJwt(env, { exp: now() + 60, role: 'broadcaster', channel_id: '12345' });
ok((await verifyJwt(env, tok))?.channel_id === '12345', 'signs and verifies a JWT');
ok(await verifyJwt(env, tok.slice(0, -2) + 'xx') === null, 'rejects a changed signature');
ok(await verifyJwt(env, await signJwt(env, { exp: now() - 10, role: 'broadcaster' })) === null, 'rejects an expired JWT');
ok(await verifyJwt({ EXTENSION_SECRET: Buffer.from('other').toString('base64') }, tok) === null, 'rejects a JWT signed with another secret');

// Helper key: only the broadcaster gets it
let r = await call('/helper-key', { headers: { Authorization: 'Bearer ' + tok } });
let j = await r.json();
ok(r.status === 200 && j.code.startsWith('bpb1:'), 'broadcaster gets a connection code');
const code = JSON.parse(Buffer.from(j.code.slice(5), 'base64url').toString());
ok(code.u === base && code.k === await helperKey(env, '12345'), 'connection code holds the backend address and the key');
const viewerTok = await signJwt(env, { exp: now() + 60, role: 'viewer', channel_id: '12345' });
r = await call('/helper-key', { headers: { Authorization: 'Bearer ' + viewerTok } });
ok(r.status === 403, 'a viewer does not get the key');
r = await call('/helper-key');
ok(r.status === 403, 'no token, no key');

// Push
const message = { v: 1, n: 7, t: 110838, g: [52, 22, 40, 54], i: [['Broom', [5, 1, 4, 1, 3, 1, 2, 1]], ['Leather Bag', [2, 2, 3, 2, 2, 3, 3, 3]]] };
calls.length = 0;
r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + code.k }, body: JSON.stringify({ message, save: true }) });
j = await r.json();
ok(r.status === 200 && j.ok, 'push with a good key is accepted');
const pub = calls.find((c) => c.url === 'https://api.twitch.tv/helix/extensions/pubsub');
ok(pub && pub.init.method === 'POST', 'sends an Extension PubSub message');
const pubBody = JSON.parse(pub.init.body);
ok(pubBody.broadcaster_id === '12345' && pubBody.target[0] === 'broadcast' && pubBody.is_global_broadcast === false, 'PubSub body targets the channel broadcast');
ok(JSON.parse(pubBody.message).i[0][0] === 'Broom', 'PubSub message carries the backpack');
const claims = decode(pub.init.headers.Authorization.slice(7));
ok(claims.role === 'external' && claims.channel_id === '12345' && claims.pubsub_perms.send[0] === 'broadcast' && claims.user_id === '12345', 'PubSub JWT has the right claims');
ok(pub.init.headers['Client-Id'] === 'abc123client', 'sends the Client-Id header');
const cfg = calls.find((c) => c.url === 'https://api.twitch.tv/helix/extensions/configurations');
const cfgBody = cfg && JSON.parse(cfg.init.body);
ok(cfg && cfg.init.method === 'PUT' && cfgBody.segment === 'developer' && cfgBody.extension_id === 'abc123client', 'saves the backpack in the developer configuration when asked');

calls.length = 0;
r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + code.k }, body: JSON.stringify({ message }) });
ok(r.status === 200 && !calls.some((c) => c.url.includes('/configurations')), 'push without save only broadcasts');

r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer 999.' + code.k.split('.')[1] }, body: JSON.stringify({ message }) });
ok(r.status === 401, 'a key for another channel is refused');
r = await call('/push', { method: 'POST', body: JSON.stringify({ message }) });
ok(r.status === 401, 'push without a key is refused');
r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + code.k }, body: JSON.stringify({ message: { i: [['<script>', [1, 2, 3]]] } }) });
ok(r.status === 400, 'a malformed backpack is refused');
const big = { v: 1, i: Array.from({ length: 80 }, (_, k) => ["A much longer item name for testing number " + k, [1, 1, 2, 1, 3, 1, 4, 1, 5, 1, 6, 1]]) };
r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + code.k }, body: JSON.stringify({ message: big }) });
ok(r.status === 413, 'a message over 5 KB is refused');

// Twitch failure is reported
globalThis.fetch = (orig => async (url, init) => (String(url).includes('/pubsub') ? new Response('{"message":"bad jwt"}', { status: 403 }) : orig(url, init)))(globalThis.fetch);
r = await call('/push', { method: 'POST', headers: { Authorization: 'Bearer ' + code.k }, body: JSON.stringify({ message }) });
j = await r.json();
ok(r.status === 502 && j.pubsub.status === 403, 'a Twitch error comes back to the helper');

// cleanMessage strips extra fields
const cleaned = cleanMessage({ v: 1, n: 1, i: [['Broom', [1, 1]]], extra: 'x', g: [1, 2, 3, 4] });
ok(!('extra' in cleaned) && cleaned.g.length === 4, 'only known fields reach viewers');
const withShop = cleanMessage({ v: 1, n: 1, i: [], s: ['Broom', '', 'Fanny<Pack>'] });
ok(JSON.stringify(withShop.s) === '["Broom","","FannyPack"]', 'shop names reach viewers, cleaned');
let badShop = false;
try { cleanMessage({ v: 1, n: 1, i: [], s: [1, 2] }); } catch (e) { badShop = true; }
ok(badShop, 'a bad shop list is refused');
const withOpp = cleanMessage({ v: 1, n: 1, i: [], o: [['Fortuna’s Kiss', [6, 6]]] });
ok(withOpp.o.length === 1 && withOpp.o[0][0] === 'Fortuna’s Kiss', "the opponent's backpack reaches viewers");
let badOpp = false;
try { cleanMessage({ v: 1, n: 1, i: [], o: [['X', [1]]] }); } catch (e) { badOpp = true; }
ok(badOpp, "a bad opponent list is refused");

// Wiki proxy
ok(wikiTarget('https://backpackbattles.wiki.gg/api.php?action=query&list=categorymembers', 'text'), 'wiki API query allowed');
ok(!wikiTarget('https://backpackbattles.wiki.gg/api.php?action=edit', 'text'), 'wiki edit refused');
ok(!wikiTarget('https://evil.example/api.php?action=query', 'text'), 'other hosts refused');
ok(!wikiTarget('https://backpackbattles.wiki.gg/index.php', 'text'), 'other wiki paths refused');
ok(wikiTarget('https://backpackbattles.wiki.gg/images/Broom.png', 'image'), 'wiki pictures allowed');
r = await call('/wiki?url=' + encodeURIComponent('https://backpackbattles.wiki.gg/api.php?action=query&titles=Broom&format=json'));
j = await r.json();
ok(r.status === 200 && j.ok && JSON.parse(j.text).query, 'wiki text comes back as {ok, text}');
const before = calls.length;
r = await call('/wiki?url=' + encodeURIComponent('https://backpackbattles.wiki.gg/api.php?action=query&titles=Broom&format=json'));
ok(r.status === 200 && calls.length === before, 'second wiki request comes from the cache');
r = await call('/img?url=' + encodeURIComponent('https://backpackbattles.wiki.gg/images/Broom.png'));
ok(r.status === 200 && r.headers.get('Content-Type') === 'image/png' && r.headers.get('Access-Control-Allow-Origin') === '*', 'pictures come through');
r = await call('/img?url=' + encodeURIComponent('https://example.com/x.png'));
ok(r.status === 400, 'pictures from other sites refused');

r = await call('/');
j = await r.json();
ok(j.ready === true, 'health check says ready');
r = await worker.fetch(new Request(base + '/'), {}, {});
j = await r.json();
ok(j.ready === false && j.missing.includes('EXTENSION_SECRET'), 'health check names missing settings');

console.log(failed ? failed + ' failed' : 'all passed');
process.exit(failed ? 1 : 0);
