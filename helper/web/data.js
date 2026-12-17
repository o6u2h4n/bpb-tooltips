// Loads and caches item data from the Backpack Battles Wiki.
// Network goes through the service worker (background.js), which only talks to the wiki.
(function (root) {
  'use strict';

  const BPB = root.BPB = root.BPB || {};
  const W = BPB.wiki;

  const WIKI = 'https://backpackbattles.wiki.gg';
  const API = WIKI + '/api.php';
  const CACHE_KEY = 'bpbItems.v6';
  const TTL_MS = 24 * 60 * 60 * 1000;
  const BATCH = 50;

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(res || { ok: false, error: 'no response' });
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  async function getText(url) {
    const res = await send({ type: 'bpb-fetch', url });
    if (!res.ok) throw new Error('Wiki request failed (' + (res.status || res.error) + ')');
    return res.text;
  }

  async function api(params) {
    const qs = new URLSearchParams(Object.assign({ format: 'json', formatversion: '2', origin: '*' }, params));
    return JSON.parse(await getText(API + '?' + qs.toString()));
  }

  function absUrl(u) {
    if (!u) return '';
    if (u.startsWith('//')) return 'https:' + u;
    if (u.startsWith('/')) return WIKI + u;
    return u;
  }

  function pageUrl(title) {
    return WIKI + '/wiki/' + encodeURIComponent(title.replace(/ /g, '_')).replace(/%2F/g, '/');
  }

  function imagePath(file) {
    return file ? WIKI + '/images/' + encodeURIComponent(file.replace(/ /g, '_')) : '';
  }

  function fileUrl(file, width) {
    if (!file) return '';
    return WIKI + '/wiki/Special:FilePath/' + encodeURIComponent(file.replace(/ /g, '_')) + (width ? '?width=' + width : '');
  }

  // Current-game item pages, without demo copies and translation subpages.
  function isItemTitle(t) {
    return !/\(demo\)\s*$/i.test(t) && !t.includes('/') && !/ items$/i.test(t);
  }

  // Candidate item titles: Category:Item (one page per item; Category:Items holds the list and type pages),
  // falling back to the links on the Items page.
  async function listTitles() {
    const titles = new Set();
    let cont = null;
    for (let guard = 0; guard < 20; guard++) {
      const p = { action: 'query', list: 'categorymembers', cmtitle: 'Category:Item', cmnamespace: '0', cmlimit: '500' };
      if (cont) p.cmcontinue = cont;
      let j;
      try { j = await api(p); } catch (e) { break; }
      ((j.query && j.query.categorymembers) || []).forEach((m) => titles.add(m.title));
      cont = j.continue && j.continue.cmcontinue;
      if (!cont) break;
    }
    if (titles.size < 30) {
      const j = await api({ action: 'parse', page: 'Items', prop: 'links' });
      ((j.parse && j.parse.links) || []).forEach((l) => {
        if (l.ns === 0 && l.exists !== false) titles.add(l.title);
      });
    }
    return Array.from(titles).filter(isItemTitle);
  }

  // Fast path: wikitext of 50 pages per request, infobox parameters read directly.
  async function loadFromWikitext(titles, onProgress) {
    const items = [];
    for (let i = 0; i < titles.length; i += BATCH) {
      const chunk = titles.slice(i, i + BATCH);
      const j = await api({
        action: 'query', prop: 'revisions|pageimages', rvprop: 'content', rvslots: 'main',
        piprop: 'original', pilimit: String(BATCH), redirects: '1', titles: chunk.join('|')
      });
      ((j.query && j.query.pages) || []).forEach((pg) => {
        const rev = pg.revisions && pg.revisions[0];
        const text = rev && (rev.slots ? rev.slots.main.content : rev.content);
        if (!text) return;
        const img = pg.original && pg.original.source;
        const item = W.itemFromWikitext(pg.title, text, img);
        if (item) items.push(item);
      });
      if (onProgress) onProgress(Math.min(i + BATCH, titles.length), titles.length);
    }
    return items;
  }

  // Slow path: rendered HTML, one page per request (only used if the fast path finds almost nothing).
  async function loadFromHtml(titles, onProgress) {
    const items = [];
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < titles.length) {
        const title = titles[next++];
        try {
          const j = await api({ action: 'parse', page: title, prop: 'text', redirects: '1' });
          const html = j.parse && j.parse.text;
          if (html) {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const item = W.itemFromDocument((j.parse && j.parse.title) || title, doc);
            if (item) items.push(item);
          }
        } catch (e) { /* skip this page */ }
        done++;
        if (onProgress) onProgress(done, titles.length);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return items;
  }

  async function fetchRecipes() {
    const j = await api({ action: 'parse', page: 'Recipe', prop: 'text', redirects: '1' });
    const html = j.parse && j.parse.text;
    if (!html) return [];
    return W.recipesFromDocument(new DOMParser().parseFromString(html, 'text/html'));
  }

  function finish(items) {
    const seen = new Set();
    return items.filter((it) => {
      if (seen.has(it.title)) return false;
      seen.add(it.title);
      it.url = pageUrl(it.title);
      // Picture candidates, best first. The wiki keeps item art at /images/<File>.png, e.g. WoodenSword.png.
      const guess = it.title.replace(/[^A-Za-z0-9]/g, '') + '.png';
      const cands = [
        it.imageFile && imagePath(it.imageFile),
        absUrl(it.imageUrl),
        it.imageFile && fileUrl(it.imageFile),
        imagePath(guess),
        fileUrl(guess)
      ].filter(Boolean);
      it.imageUrls = Array.from(new Set(cands));
      it.imageUrl = it.imageUrls[0] || '';
      return true;
    }).sort((a, b) => a.name.localeCompare(b.name));
  }

  async function fetchAll(onProgress) {
    const titles = await listTitles();
    if (!titles.length) throw new Error('No item pages found on the wiki');
    let items = await loadFromWikitext(titles, onProgress);
    let source = 'wikitext';
    if (items.length < 20) {
      // Infobox may be built by Lua with no parameters: read rendered pages instead, keep whichever finds more.
      const fromHtml = await loadFromHtml(titles, onProgress);
      if (fromHtml.length > items.length) { items = fromHtml; source = 'html'; }
    }
    if (!items.length) throw new Error('Could not read item data from the wiki');
    items = finish(items);
    // Recipes are optional: if the Recipe page can't be read, items still show.
    let recipeCount = 0;
    try {
      const recipes = await fetchRecipes();
      W.attachRecipes(items, recipes);
      recipeCount = recipes.length;
    } catch (e) {
      W.attachRecipes(items, []);
    }
    return { items, source, recipeCount };
  }

  function storageGet(key) {
    return new Promise((r) => chrome.storage.local.get(key, (v) => r(v && v[key])));
  }
  function storageSet(obj) {
    return new Promise((r) => chrome.storage.local.set(obj, r));
  }

  // Returns {items, fetchedAt, stale}. Uses the cache when fresh; `force` refetches.
  async function load(opts) {
    opts = opts || {};
    const cached = await storageGet(CACHE_KEY);
    if (cached && !opts.force && Date.now() - cached.fetchedAt < TTL_MS) {
      return { items: cached.items, fetchedAt: cached.fetchedAt, stale: false };
    }
    if (cached && !opts.force && opts.allowStale) {
      return { items: cached.items, fetchedAt: cached.fetchedAt, stale: true };
    }
    const { items, source, recipeCount } = await fetchAll(opts.onProgress);
    const record = { items, fetchedAt: Date.now(), source, recipeCount };
    await storageSet({ [CACHE_KEY]: record });
    return { items, fetchedAt: record.fetchedAt, stale: false };
  }

  // Item pictures come through the service worker as bytes, because Twitch's page rules can block
  // images from other sites. The browser's HTTP cache keeps repeat loads cheap.
  const imgCache = new Map();
  const imgQueue = [];
  let imgActive = 0;
  function pumpImages() {
    while (imgActive < 4 && imgQueue.length) {
      const job = imgQueue.shift();
      imgActive++;
      send({ type: 'bpb-fetch', url: job.url, kind: 'image' })
        .then((res) => job.resolve(res && res.ok ? res : null))
        .finally(() => { imgActive--; pumpImages(); });
    }
  }
  function fetchImage(url) {
    if (!imgCache.has(url)) {
      imgCache.set(url, new Promise((resolve) => { imgQueue.push({ url, resolve }); pumpImages(); }));
    }
    return imgCache.get(url);
  }
  // First candidate that loads: {type, base64} or null.
  async function loadImage(urls) {
    for (const u of urls || []) {
      const r = await fetchImage(u);
      if (r) return r;
    }
    return null;
  }

  BPB.data = { WIKI, isItemTitle, load, loadImage, pageUrl, fileUrl, imagePath, absUrl, listTitles, fetchAll, fetchRecipes };
})(typeof globalThis !== 'undefined' ? globalThis : this);
