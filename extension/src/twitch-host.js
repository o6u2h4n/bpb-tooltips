// Connects the shared hover overlay (overlay.js) to Twitch:
// - the backpack and grid position arrive by Extension PubSub ("broadcast"), and the last saved
//   copy comes from the extension's developer configuration when a viewer opens the stream;
// - item data and pictures come through the extension's backend, never straight from the wiki;
// - the grid is placed over the stream video inside the player, which may have black bars.
(function (root) {
  'use strict';
  const EBS = String(root.BPB_EBS || '').replace(/\/+$/, '');
  const MAX_AGE_MS = 15 * 60 * 1000; // a saved backpack older than this is from an earlier stream

  // data.js talks to "chrome.runtime"; here those requests go to the backend's cached wiki copy.
  const PREFIX = 'bpbTwitch:';
  root.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        if (msg.kind === 'image') { cb({ ok: false, error: 'pictures load as <img>' }); return; }
        root.fetch(EBS + '/wiki?url=' + encodeURIComponent(msg.url)).then((r) => r.json()).then(cb, (e) => cb({ ok: false, error: String(e) }));
      }
    },
    storage: {
      local: {
        get(key, cb) {
          let v;
          try { v = JSON.parse(root.localStorage.getItem(PREFIX + key)); } catch (e) { v = undefined; }
          cb({ [key]: v == null ? undefined : v });
        },
        set(obj, cb) {
          try { Object.keys(obj).forEach((k) => root.localStorage.setItem(PREFIX + k, JSON.stringify(obj[k]))); } catch (e) { /* not kept */ }
          if (cb) cb();
        }
      }
    }
  };

  // Message from the helper: {v:1, n: send time in ms, t, g:[x,y,w,h], i:[[name,[x0,y0,...]],...], s:[shop names], o:[opponent, like i]}
  function entries(list) {
    const out = [];
    (Array.isArray(list) ? list : []).forEach((e) => {
      if (!Array.isArray(e) || typeof e[0] !== 'string' || !Array.isArray(e[1])) return;
      const cells = [];
      for (let k = 0; k + 1 < e[1].length; k += 2) cells.push([e[1][k], e[1][k + 1]]);
      out.push({ name: e[0], cells });
    });
    return out;
  }
  function toState(m) {
    const items = entries(m.i);
    const opponent = entries(m.o);
    const shop = Array.isArray(m.s) ? m.s.filter((v) => typeof v === 'string').slice(0, 10) : [];
    return { found: true, items, opponent, shop, timestamp: m.t || 0 };
  }

  let videoAspect = 16 / 9;
  function placeVideo() {
    const box = root.document.getElementById('video');
    if (!box) return;
    const W = root.innerWidth;
    const H = root.innerHeight;
    let w = W;
    let h = W / videoAspect;
    if (h > H) { h = H; w = H * videoAspect; }
    box.style.left = ((W - w) / 2) + 'px';
    box.style.top = ((H - h) / 2) + 'px';
    box.style.width = w + 'px';
    box.style.height = h + 'px';
  }
  root.addEventListener('resize', placeVideo);

  root.BPB_HOST = {
    imgSrc: (url) => EBS + '/img?url=' + encodeURIComponent(url),
    toState,
    placeVideo,
    connect(api) {
      let lastN = -1;
      function apply(text, saved) {
        let m;
        try { m = JSON.parse(text); } catch (e) { return; }
        if (!m || m.v !== 1 || typeof m.n !== 'number' || m.n < lastN) return;
        if (saved && Date.now() - m.n > MAX_AGE_MS) return;
        lastN = m.n;
        if (Array.isArray(m.g) && m.g.length === 4) api.setGrid({ x: m.g[0], y: m.g[1], w: m.g[2], h: m.g[3] });
        api.applyState(toState(m));
      }
      root.BPB_HOST.apply = apply;
      placeVideo();
      const ext = root.Twitch && root.Twitch.ext;
      if (!ext) { api.setStatus('Twitch helper not loaded'); return; }
      ext.onContext((ctx, changed) => {
        const m = /^(\d+)x(\d+)$/.exec((ctx && ctx.videoResolution) || '');
        if (m && +m[1] > 0 && +m[2] > 0) videoAspect = +m[1] / +m[2];
        placeVideo();
      });
      ext.configuration.onChanged(() => {
        const d = ext.configuration.developer;
        if (d && d.content) apply(d.content, true);
      });
      ext.listen('broadcast', (target, contentType, message) => apply(message, false));
    }
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
