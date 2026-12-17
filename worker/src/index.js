// BPB Helper backend (Cloudflare Worker). Unofficial, not made by PlayWithFurcifer.
//
// What it does:
//   POST /push         The streamer's helper sends the current backpack here (with its helper key).
//                      The Worker signs it with the extension secret and broadcasts it to viewers
//                      through Twitch Extension PubSub; now and then it also saves it in the
//                      extension's "developer" configuration, so viewers who join late see it at once.
//   GET  /helper-key   The extension's settings page asks for the channel's connection code.
//                      Only the broadcaster's own Twitch token gets it.
//   GET  /wiki?url=    Cached copy of a Backpack Battles Wiki API page (the item data).
//   GET  /img?url=     Cached copy of a Backpack Battles Wiki picture.
//
// Settings (wrangler.toml [vars] and secrets):
//   CLIENT_ID          the extension's Client ID (not secret)
//   EXTENSION_SECRET   the extension secret from the Twitch developer console (secret, base64)
//   OWNER_ID           optional: the Twitch user ID that owns the extension. Leave it empty while
//                      the extension runs only on the owner's own channel.

const WIKI_HOST = 'backpackbattles.wiki.gg';
const TWITCH_API = 'https://api.twitch.tv/helix/extensions';
const MAX_MESSAGE = 4800; // Twitch's limit is 5 KB per PubSub message and per configuration segment
const WIKI_TTL = 24 * 60 * 60;
const MAX_IMAGE = 400 * 1024;
const MAX_TEXT = 8 * 1024 * 1024;

const enc = new TextEncoder();

function b64urlFromBytes(bytes) {
  let s = '';
  bytes.forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function bytesFromB64(s) {
  s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const b64urlJSON = (o) => b64urlFromBytes(enc.encode(JSON.stringify(o)));

// Cleans a pasted secret: drops spaces, line breaks, quote marks and '=' padding.
function cleanSecret(s) {
  return String(s || '').replace(/[\s"'`]/g, '').replace(/=+$/, '');
}
// Returns null if the secret looks right, or a short reason (never the secret itself).
export function secretProblem(env) {
  const s = cleanSecret(env.EXTENSION_SECRET);
  if (!s) return 'EXTENSION_SECRET is not set';
  if (/[^A-Za-z0-9+/_-]/.test(s)) return 'EXTENSION_SECRET has characters a Twitch extension secret never has (' + s.length + ' characters). It may be the Client Secret or another value';
  if (s.length % 4 === 1) return 'EXTENSION_SECRET has the wrong length (' + s.length + ' characters, a Twitch extension secret has 43 or 44)';
  return null;
}
async function hmacKey(env) {
  const problem = secretProblem(env);
  if (problem) throw new Error(problem);
  return crypto.subtle.importKey('raw', bytesFromB64(cleanSecret(env.EXTENSION_SECRET)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function hmac(env, text) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(text)));
}

// Twitch JWTs are HS256, signed with the base64-decoded extension secret.
export async function signJwt(env, payload) {
  const head = b64urlJSON({ alg: 'HS256', typ: 'JWT' });
  const body = b64urlJSON(payload);
  return head + '.' + body + '.' + b64urlFromBytes(await hmac(env, head + '.' + body));
}

export async function verifyJwt(env, token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  let head;
  let payload;
  try {
    head = JSON.parse(new TextDecoder().decode(bytesFromB64(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(bytesFromB64(parts[1])));
  } catch (e) { return null; }
  if (!head || head.alg !== 'HS256') return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(env), bytesFromB64(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  if (!payload || typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
  return payload;
}

// Helper key for a channel: "<channelId>.<signature>". Derived from the extension secret, so the
// Worker stores nothing; making a new extension secret replaces every key.
export async function helperKey(env, channelId) {
  return channelId + '.' + b64urlFromBytes(await hmac(env, 'bpb-helper-key:v1:' + channelId));
}
async function checkHelperKey(env, key) {
  const m = /^(\d{1,20})\.([A-Za-z0-9_-]{20,})$/.exec(String(key || ''));
  if (!m) return null;
  const want = await helperKey(env, m[1]);
  if (want.length !== key.length) return null;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ key.charCodeAt(i);
  return diff === 0 ? m[1] : null;
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};
function json(obj, status, extra) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, CORS, extra || {}) });
}
function bearer(request) {
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get('Authorization') || '');
  return m ? m[1].trim() : '';
}

// Checks the backpack message the helper sends and rebuilds it, so only these fields go to viewers:
// {v:1, n: sequence number, t: game timestamp, g: [x, y, w, h] grid in % of the video,
//  i: [[item name, [x0, y0, x1, y1, ...]], ...], s: [shop names], o: [opponent, like i, in a fight]}
function cleanEntries(list) {
  if (!Array.isArray(list) || list.length > 80) throw new Error('bad item list');
  return list.map((e) => {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || !Array.isArray(e[1])) throw new Error('bad item');
    const name = e[0].replace(/[\u0000-\u001f<>]/g, '').slice(0, 60);
    const cells = e[1];
    if (!name || cells.length % 2 || cells.length > 40 || !cells.every((v) => Number.isInteger(v) && v >= -1 && v <= 20)) throw new Error('bad item');
    return [name, cells];
  });
}

export function cleanMessage(m) {
  if (!m || typeof m !== 'object') throw new Error('not an object');
  const num = (v, lo, hi) => typeof v === 'number' && isFinite(v) && v >= lo && v <= hi;
  const out = { v: 1, n: num(m.n, 0, 1e15) ? Math.floor(m.n) : 0, t: num(m.t, 0, 1e15) ? Math.floor(m.t) : 0, i: [] };
  if (Array.isArray(m.g) && m.g.length === 4 && m.g.every((v) => num(v, -100, 200))) out.g = m.g.map((v) => Math.round(v * 100) / 100);
  out.i = cleanEntries(m.i);
  // The opponent's backpack, only during a fight.
  if (m.o !== undefined) out.o = cleanEntries(m.o);
  // Shop names, in the game's order; an empty string is an empty place.
  if (m.s !== undefined) {
    if (!Array.isArray(m.s) || m.s.length > 10 || !m.s.every((v) => typeof v === 'string')) throw new Error('bad shop list');
    out.s = m.s.map((v) => v.replace(/[\u0000-\u001f<>]/g, '').slice(0, 60));
  }
  return out;
}

async function twitchCall(env, channelId, method, path, body) {
  const now = Math.floor(Date.now() / 1000);
  const jwt = await signJwt(env, {
    exp: now + 120,
    user_id: String(env.OWNER_ID || channelId),
    role: 'external',
    channel_id: channelId,
    pubsub_perms: { send: ['broadcast'] }
  });
  let res;
  try {
    res = await fetch(TWITCH_API + path, {
      method,
      headers: { Authorization: 'Bearer ' + jwt, 'Client-Id': env.CLIENT_ID, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (e) {
    return { ok: false, status: 0, detail: 'Twitch not reachable' };
  }
  let detail = '';
  if (!res.ok) { try { detail = (await res.text()).slice(0, 300); } catch (e) { /* none */ } }
  return { ok: res.ok, status: res.status, detail };
}

async function push(request, env) {
  const channelId = await checkHelperKey(env, bearer(request));
  if (!channelId) return json({ ok: false, error: 'helper key not accepted' }, 401);
  const raw = await request.text();
  if (raw.length > 20000) return json({ ok: false, error: 'too large' }, 413);
  let body;
  let msg;
  try {
    body = JSON.parse(raw);
    msg = cleanMessage(body.message);
  } catch (e) {
    return json({ ok: false, error: 'bad message: ' + e.message }, 400);
  }
  const text = JSON.stringify(msg);
  if (text.length > MAX_MESSAGE) return json({ ok: false, error: 'backpack message is over 5 KB' }, 413);
  const out = { ok: true, channel: channelId };
  out.pubsub = await twitchCall(env, channelId, 'POST', '/pubsub', { target: ['broadcast'], broadcaster_id: channelId, is_global_broadcast: false, message: text });
  if (body.save) {
    out.saved = await twitchCall(env, channelId, 'PUT', '/configurations', {
      extension_id: env.CLIENT_ID, segment: 'developer', broadcaster_id: channelId, version: '1', content: text
    });
  }
  out.ok = out.pubsub.ok && (!out.saved || out.saved.ok);
  return json(out, out.ok ? 200 : 502);
}

async function giveHelperKey(request, env) {
  const token = bearer(request);
  const claims = await verifyJwt(env, token);
  if (!claims) {
    let why = 'Twitch\'s token did not match the extension secret in Cloudflare. Put the newest Extension Secret from this extension\'s Twitch Settings into Cloudflare';
    if (!token) why = 'Twitch sent no token to the settings page';
    else {
      try {
        const p = JSON.parse(new TextDecoder().decode(bytesFromB64(token.split('.')[1])));
        if (p && typeof p.exp === 'number' && p.exp * 1000 < Date.now()) why = 'Twitch\'s token has expired. Reload the settings page';
      } catch (e) { why = 'Twitch\'s token could not be read'; }
    }
    return json({ ok: false, error: why }, 403);
  }
  if (claims.role !== 'broadcaster' || !/^\d+$/.test(String(claims.channel_id || ''))) {
    return json({ ok: false, error: 'Only the broadcaster can get the helper key (Twitch says your role here is ' + String(claims.role || 'unknown') + ')' }, 403);
  }
  const key = await helperKey(env, String(claims.channel_id));
  const url = new URL(request.url);
  const code = 'bpb1:' + b64urlJSON({ u: url.origin, k: key });
  return json({ ok: true, channel: claims.channel_id, code });
}

// Only the wiki's API, pictures and file paths can be fetched.
export function wikiTarget(raw, kind) {
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.hostname !== WIKI_HOST || u.username || u.password || u.port) return null;
  if (kind === 'image') return /^\/(images\/|wiki\/Special:FilePath\/)/.test(u.pathname) ? u : null;
  if (u.pathname !== '/api.php') return null;
  const action = u.searchParams.get('action');
  if (action !== 'query' && action !== 'parse') return null;
  u.searchParams.set('format', 'json');
  return u;
}

async function cachedWiki(request, env, ctx, kind) {
  const target = wikiTarget(new URL(request.url).searchParams.get('url'), kind);
  if (!target) return json({ ok: false, error: 'address not allowed' }, 400);
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  const cacheKey = new Request('https://bpb-cache.invalid/' + kind + '/' + encodeURIComponent(target.toString()));
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }
  let res;
  try {
    res = await fetch(target.toString(), {
      headers: { 'User-Agent': 'BPB-Helper-for-Twitch/1.0 (unofficial Backpack Battles stream extension backend)' },
      redirect: 'follow'
    });
  } catch (e) {
    return json({ ok: false, error: 'wiki not reachable' }, 502);
  }
  if (new URL(res.url || target.toString()).hostname !== WIKI_HOST) return json({ ok: false, error: 'redirect off the wiki' }, 502);
  let out;
  if (kind === 'image') {
    const ct = (res.headers.get('Content-Type') || '').split(';')[0];
    const buf = res.ok ? await res.arrayBuffer() : null;
    if (!buf || !/^image\/(png|jpeg|gif|webp)$/.test(ct) || buf.byteLength > MAX_IMAGE) return new Response('not found', { status: 404, headers: CORS });
    out = new Response(buf, { headers: Object.assign({ 'Content-Type': ct, 'Cache-Control': 'public, max-age=' + WIKI_TTL }, CORS) });
  } else {
    if (!res.ok) return json({ ok: false, status: res.status, error: 'wiki answered ' + res.status }, 502);
    const text = await res.text();
    if (text.length > MAX_TEXT) return json({ ok: false, error: 'too large' }, 502);
    out = new Response(JSON.stringify({ ok: true, text }), { headers: Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=' + WIKI_TTL }, CORS) });
  }
  if (cache) {
    const save = cache.put(cacheKey, out.clone());
    if (ctx && ctx.waitUntil) ctx.waitUntil(save); else await save;
  }
  return out;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
      if (url.pathname === '/push' && request.method === 'POST') return await push(request, env);
      if (url.pathname === '/helper-key' && request.method === 'GET') return await giveHelperKey(request, env);
      if (url.pathname === '/wiki' && request.method === 'GET') return await cachedWiki(request, env, ctx, 'text');
      if (url.pathname === '/img' && request.method === 'GET') return await cachedWiki(request, env, ctx, 'image');
      if (url.pathname === '/' && request.method === 'GET') {
        const missing = ['CLIENT_ID', 'EXTENSION_SECRET'].filter((k) => !env[k]);
        const secret_problem = env.EXTENSION_SECRET ? secretProblem(env) : null;
        const ready = missing.length === 0 && !secret_problem;
        const secret_length = env.EXTENSION_SECRET ? cleanSecret(env.EXTENSION_SECRET).length : 0;
        return json({ ok: true, name: 'BPB Helper backend', ready, missing, secret_length, secret_problem });
      }
      return json({ ok: false, error: 'not found' }, 404);
    } catch (e) {
      return json({ ok: false, error: String((e && e.message) || e) }, 500);
    }
  }
};
