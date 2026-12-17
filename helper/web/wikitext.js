// Parsing helpers for Backpack Battles Wiki pages.
// Pure functions: no network, no chrome APIs. Works in the content script and in Node (for tests).
(function (root) {
  'use strict';

  const BPB = root.BPB = root.BPB || {};

  // Canonical field -> accepted infobox parameter names (normalised: lowercase, no spaces/_/-).
  const FIELD_ALIASES = {
    rarity: ['rarity', 'tier'],
    class: ['class', 'character', 'hero', 'classes'],
    type: ['type', 'types', 'tags', 'itemtype', 'itemtypes', 'category'],
    cost: ['cost', 'price', 'gold', 'goldcost', 'value'],
    damage: ['damage', 'dmg'],
    stamina: ['stamina', 'staminacost', 'staminausage'],
    cooldown: ['cooldown', 'cd'],
    accuracy: ['accuracy', 'acc'],
    sockets: ['sockets', 'socket', 'gemslots'],
    shop: ['shop', 'inshop', 'buyable', 'sold', 'store', 'shopitem', 'availableinshop'],
    effect: ['effect', 'effects', 'description', 'desc', 'text', 'ability', 'abilities'],
    recipe: ['recipe', 'ingredients', 'crafting', 'craftedfrom', 'recipes'],
    image: ['image', 'icon', 'img', 'file', 'image1']
  };
  const ALIAS_TO_FIELD = {};
  Object.keys(FIELD_ALIASES).forEach((f) => FIELD_ALIASES[f].forEach((a) => { ALIAS_TO_FIELD[a] = f; }));

  const RARITY_ORDER = ['common', 'rare', 'epic', 'legendary', 'godly', 'unique'];

  // Empty or placeholder values the wiki leaves in templates ("null", "none", "-").
  function isBlank(v) {
    return v == null || /^\s*(null|none|undefined|nil|n\/a|-|–|—)?\s*$/i.test(String(v));
  }

  function normKey(k) { return String(k || '').toLowerCase().replace(/[\s_\-:]+/g, ''); }

  // Index just past the '}}' that closes the '{{' at s, or -1.
  function matchBraces(text, s) {
    let depth = 0;
    let i = s;
    while (i < text.length) {
      if (text.startsWith('{{', i)) { depth++; i += 2; }
      else if (text.startsWith('}}', i)) { depth--; i += 2; if (depth === 0) return i; }
      else i++;
    }
    return -1;
  }

  // Bodies (without braces) of all top-level templates in text.
  function topTemplates(text) {
    const out = [];
    let i = 0;
    while (i < text.length) {
      const s = text.indexOf('{{', i);
      if (s < 0) break;
      const e = matchBraces(text, s);
      if (e < 0) break;
      out.push(text.slice(s + 2, e - 2));
      i = e;
    }
    return out;
  }

  // Split on ch where not nested inside {{ }} or [[ ]].
  function splitTop(s, ch) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (let i = 0; i < s.length; i++) {
      const two = s.substr(i, 2);
      if (two === '{{' || two === '[[') { depth++; cur += two; i++; continue; }
      if ((two === '}}' || two === ']]') && depth > 0) { depth--; cur += two; i++; continue; }
      if (s[i] === ch && depth === 0) { parts.push(cur); cur = ''; continue; }
      cur += s[i];
    }
    parts.push(cur);
    return parts;
  }

  function parseTemplate(body) {
    const parts = splitTop(body, '|');
    const name = parts.shift().trim();
    const named = {};
    const positional = [];
    parts.forEach((p) => {
      const kv = splitTop(p, '=');
      if (kv.length > 1 && kv[0].trim() && !/[\[{]/.test(kv[0])) {
        named[kv[0].trim()] = kv.slice(1).join('=').trim();
      } else {
        positional.push(p.trim());
      }
    });
    return { name, named, positional };
  }

  const ENTITIES = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&times;': '×' };

  // Turn a wikitext value into readable plain text.
  function cleanWikitext(v) {
    let s = String(v == null ? '' : v);
    s = s.replace(/<!--[\s\S]*?-->/g, '');
    s = s.replace(/<ref[^>]*\/>/gi, '').replace(/<ref[\s\S]*?<\/ref>/gi, '');
    // Templates, innermost first. {{Icon|Stamina}} -> "Stamina"; {{x|text=Foo}} -> "Foo"; {{Foo}} -> "Foo".
    let guard = 0;
    while (/\{\{[^{}]*\}\}/.test(s) && guard++ < 200) {
      s = s.replace(/\{\{([^{}]*)\}\}/g, (m, body) => {
        const t = parseTemplate(body);
        if (t.named.text) return t.named.text;
        if (t.named.name) return t.named.name;
        if (t.positional.length) return t.positional[t.positional.length - 1];
        return t.name.replace(/^.*[:/]/, '');
      });
    }
    s = s.replace(/\[\[(?:File|Image):[^\]]*\]\]/gi, '');
    s = s.replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1').replace(/\[\[([^\]]*)\]\]/g, '$1');
    s = s.replace(/\[https?:\/\/[^\s\]]+\s+([^\]]+)\]/g, '$1').replace(/\[https?:\/\/[^\]]+\]/g, '');
    s = s.replace(/'{2,}/g, '');
    s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
    s = s.replace(/&[a-z#0-9]+;/gi, (e) => ENTITIES[e.toLowerCase()] || e);
    s = s.replace(/^\s*[*#:]+\s*/gm, '• ');
    s = s.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
    return s.trim();
  }

  // Map raw {param: value} into {fields, extra}. Values must already be plain text.
  function mapFields(raw) {
    const fields = {};
    const extra = {};
    Object.keys(raw).forEach((k) => {
      const val = raw[k];
      if (isBlank(val)) return;
      const f = ALIAS_TO_FIELD[normKey(k)];
      if (f && fields[f] == null) fields[f] = val;
      else if (!/^(name|title|caption|imagesize|size|width|id)$/i.test(normKey(k))) extra[k] = val;
    });
    return { fields, extra };
  }

  function scoreParams(named) {
    const seen = {};
    Object.keys(named).forEach((k) => { const f = ALIAS_TO_FIELD[normKey(k)]; if (f) seen[f] = 1; });
    return Object.keys(seen).length;
  }

  // Find the item infobox in a page's wikitext. Returns null if none looks like an item.
  function findInfobox(wikitext) {
    let best = null;
    let bestScore = 0;
    const visit = (text, depth) => {
      topTemplates(text).forEach((body) => {
        const t = parseTemplate(body);
        const sc = scoreParams(t.named);
        if (sc > bestScore) { best = t; bestScore = sc; }
        if (depth < 2) Object.values(t.named).forEach((v) => { if (v.includes('{{')) visit(v, depth + 1); });
      });
    };
    visit(String(wikitext || ''), 0);
    return bestScore >= 2 ? best : null;
  }

  function imageFileName(v) {
    if (!v) return '';
    let s = String(v).replace(/^\[\[/, '').replace(/\]\]$/, '').split('|')[0];
    s = s.replace(/^(File|Image):/i, '').trim();
    return /\.(png|jpe?g|gif|webp|svg)$/i.test(s) ? s : '';
  }

  function isTruthy(v) {
    if (v == null) return null;
    const s = String(v).trim().toLowerCase();
    if (!s) return null;
    if (/^(no|n|false|0|none|-|✗|✘)$/.test(s) || /^no\b/.test(s) || /not (in|sold|available)/.test(s)) return false;
    if (/^(yes|y|true|1|✓|✔|x)$/.test(s) || /^yes\b/.test(s)) return true;
    return null;
  }

  function firstNumber(v) {
    const m = String(v || '').match(/-?\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }

  // Item shape from the infobox "grid" field: one line per row, one character per square.
  // The wiki uses 1 = the item's own square, 2 = star spot, 3 = diamond spot, 5 = charge path, 0 or - = empty.
  // The wiki draws each row centred, so a short row sits in the middle: Black Pawn's
  // "2-2" over "1" is a star on each side above the item. Short rows are centred the same way here.
  // Returns {w, h, rows: ['020', '212', ...]} with every row the same width and empty as '0', or null.
  const GRID_CODES = { '1': '1', '2': '2', '3': '3', '4': '4', '5': '5' };
  function parseGrid(v) {
    if (v == null) return null;
    const lines = String(v).replace(/<br\s*\/?>/gi, '\n').replace(/&nbsp;|\u00a0/g, ' ')
      .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length || lines.length > 12 || lines.some((l) => !/^[0-9.\- \t]+$/.test(l) || l.length > 12)) return null;
    const cells = lines.map((l) => Array.from(l).map((c) => GRID_CODES[c] || '0'));
    const w = Math.max.apply(null, cells.map((r) => r.length));
    const rows = cells.map((r) => {
      const left = Math.floor((w - r.length) / 2);
      return '0'.repeat(left) + r.join('') + '0'.repeat(w - r.length - left);
    });
    if (!rows.some((r) => r.includes('1'))) return null;
    return { w, h: rows.length, rows };
  }

  function splitList(v) {
    return String(v || '').split(/[,/;\n•]+/).map((x) => x.trim()).filter(Boolean);
  }

  // Build the normalised item record used by the panel.
  function makeItem(title, raw, imageUrl) {
    const { fields, extra } = mapFields(raw);
    const rarityKey = String(fields.rarity || '').toLowerCase().trim();
    // The wiki writes weapon damage as mindamage / maxdamage.
    if (!fields.damage) {
      const pick = (n) => { const k = Object.keys(raw).find((x) => normKey(x) === n); return k && !isBlank(raw[k]) ? String(raw[k]).trim() : ''; };
      const lo = pick('mindamage'), hi = pick('maxdamage');
      if (lo || hi) fields.damage = lo && hi && lo !== hi ? lo + '-' + hi : (lo || hi);
    }
    return {
      title,
      name: title,
      rarity: fields.rarity || '',
      rarityRank: RARITY_ORDER.indexOf(rarityKey.split(/\s+/)[0]),
      classes: splitList(fields.class),
      types: splitList(fields.type),
      cost: firstNumber(fields.cost),
      costText: fields.cost || '',
      inShop: isTruthy(fields.shop),
      stats: {
        Damage: fields.damage || '',
        Stamina: fields.stamina || '',
        Cooldown: fields.cooldown || '',
        Accuracy: fields.accuracy || '',
        Sockets: fields.sockets || ''
      },
      effect: fields.effect || '',
      recipe: fields.recipe || '',
      imageFile: imageFileName(raw.__image || fields.image),
      imageUrl: imageUrl || '',
      grid: null,
      extra
    };
  }

  // Item from wikitext, or null.
  function itemFromWikitext(title, wikitext, imageUrl) {
    const box = findInfobox(wikitext);
    if (!box) return null;
    const raw = {};
    Object.keys(box.named).forEach((k) => {
      const nk = normKey(k);
      if (ALIAS_TO_FIELD[nk] === 'image') { raw.__image = box.named[k]; return; }
      raw[k] = cleanWikitext(box.named[k]);
    });
    const item = makeItem(title, raw, imageUrl);
    const gk = Object.keys(box.named).find((k) => normKey(k) === 'grid');
    if (gk) item.grid = parseGrid(box.named[gk]);
    if (!item.imageFile) item.imageFile = imageFileName(cleanWikitext(raw.__image || ''));
    return item;
  }

  // Item from rendered page HTML (fallback for infoboxes built by Lua with no parameters).
  // Needs a DOM `Document` (DOMParser in the browser, jsdom in tests).
  function itemFromDocument(title, doc) {
    const raw = {};
    let img = null;
    const add = (label, value) => {
      label = String(label || '').replace(/\s+/g, ' ').trim();
      value = String(value || '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
      if (label && value && raw[label] == null) raw[label] = value;
    };
    // Portable infobox (common on wiki.gg).
    doc.querySelectorAll('.portable-infobox .pi-data').forEach((el) => {
      const lab = el.querySelector('.pi-data-label');
      const val = el.querySelector('.pi-data-value');
      add(el.getAttribute('data-source') || (lab && lab.textContent), val && val.textContent);
    });
    // Table infoboxes.
    doc.querySelectorAll('table[class*="infobox"] tr, [class*="infobox"] table tr').forEach((tr) => {
      const th = tr.querySelector('th');
      const td = tr.querySelector('td');
      if (th && td) add(th.textContent, td.textContent);
    });
    // Div-based label/value rows inside anything called infobox.
    doc.querySelectorAll('[class*="infobox"] [class*="label"]').forEach((lab) => {
      const val = lab.nextElementSibling;
      if (val) add(lab.textContent, val.textContent);
    });
    img = doc.querySelector('.portable-infobox img, [class*="infobox"] img');
    if (scoreParams(raw) < 2) return null;
    let imageUrl = '';
    if (img) imageUrl = img.getAttribute('data-src') || img.getAttribute('src') || '';
    return makeItem(title, raw, imageUrl);
  }

  // Recipes from the wiki's Recipe page (rendered HTML). Every table whose header has "Ingredients" counts.
  // Returns [{result, ingredients: [names], catalysts: [names], cls}]. Repeats stay ("Goobling + Goobling").
  function cellNames(cell, seps) {
    if (!cell) return [];
    const out = [];
    const text = String(cell.textContent || '').replace(/\u00a0/g, ' ');
    text.split(seps).forEach((part) => {
      let name = part.replace(/\s+/g, ' ').trim();
      if (!name || isBlank(name)) return;
      let n = 1;
      const m = name.match(/^(\d+)\s*[x×]\s*(.+)$/i) || name.match(/^(.+?)\s*[x×]\s*(\d+)$/i);
      if (m) {
        if (/^\d+$/.test(m[1])) { n = parseInt(m[1], 10); name = m[2].trim(); }
        else { n = parseInt(m[2], 10); name = m[1].trim(); }
      }
      for (let i = 0; i < Math.min(n, 9); i++) out.push(name);
    });
    // Picture-only cells: fall back to link titles.
    if (!out.length) {
      cell.querySelectorAll('a[title]').forEach((a) => {
        const t = a.getAttribute('title');
        if (t && !/^(File|Image):/i.test(t)) out.push(t);
      });
    }
    return out;
  }

  function recipesFromDocument(doc) {
    const recipes = [];
    doc.querySelectorAll('table').forEach((table) => {
      const rows = Array.from(table.querySelectorAll('tr'));
      const headRow = rows.find((r) => r.querySelector('th'));
      if (!headRow) return;
      const heads = Array.from(headRow.children).map((c) => normKey(c.textContent));
      const col = (names) => heads.findIndex((x) => names.includes(x));
      const iName = col(['name', 'item', 'result', 'output']);
      const iIng = col(['ingredients', 'ingredient', 'recipe', 'components']);
      if (iName < 0 || iIng < 0) return;
      const iCat = col(['catalyst', 'catalysts', 'requires']);
      const iCls = col(['class']);
      rows.forEach((r) => {
        if (r === headRow) return;
        const cells = Array.from(r.children);
        if (cells.length <= Math.max(iName, iIng)) return;
        const nameCell = cells[iName];
        const a = nameCell.querySelector('a[title]:not([href*="File:"])');
        const result = (nameCell.textContent || '').replace(/\s+/g, ' ').trim() || (a && a.getAttribute('title')) || '';
        const ingredients = cellNames(cells[iIng], /\s*\+\s*|\n|,/);
        if (!result || !ingredients.length) return;
        recipes.push({
          result,
          ingredients,
          catalysts: iCat >= 0 ? cellNames(cells[iCat], /\s*[+,]\s*|\n|\bor\b/) : [],
          cls: iCls >= 0 ? (cells[iCls].textContent || '').replace(/\s+/g, ' ').trim() : ''
        });
      });
    });
    return recipes;
  }

  // Put recipes on items: item.recipes (how to make it) and item.usedIn (what it makes). Pure.
  function attachRecipes(items, recipes) {
    const byName = new Map();
    items.forEach((it) => { it.recipes = []; it.usedIn = []; byName.set(it.name.toLowerCase(), it); });
    const seen = new Set();
    recipes.forEach((r) => {
      const key = r.result + '|' + r.ingredients.join('+') + '|' + r.catalysts.join(',');
      if (seen.has(key)) return;
      seen.add(key);
      const target = byName.get(r.result.toLowerCase());
      if (target) target.recipes.push({ ingredients: r.ingredients, catalysts: r.catalysts, cls: r.cls });
      new Set(r.ingredients.concat(r.catalysts)).forEach((n) => {
        const src = byName.get(n.toLowerCase());
        if (src && !src.usedIn.includes(r.result)) src.usedIn.push(r.result);
      });
    });
    return items;
  }

  BPB.wiki = {
    isBlank, parseGrid, recipesFromDocument, attachRecipes,
    FIELD_ALIASES, RARITY_ORDER,
    normKey, topTemplates, splitTop, parseTemplate, cleanWikitext,
    findInfobox, imageFileName, isTruthy, firstNumber, splitList,
    makeItem, itemFromWikitext, itemFromDocument
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = BPB.wiki;
})(typeof globalThis !== 'undefined' ? globalThis : this);
