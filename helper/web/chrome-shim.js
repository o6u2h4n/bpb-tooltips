// Lets the Chrome extension's data.js run in a normal page: wiki requests go through the
// local helper (/wiki), and the item cache lives in localStorage.
(function () {
  'use strict';
  if (window.chrome && window.chrome.runtime && window.chrome.runtime.id) return;
  const PREFIX = 'bpbOverlay:';
  window.chrome = {
    runtime: {
      lastError: null,
      sendMessage(msg, cb) {
        const q = '/wiki?url=' + encodeURIComponent(msg.url) + (msg.kind ? '&kind=' + encodeURIComponent(msg.kind) : '');
        fetch(q).then((r) => r.json()).then(cb, (e) => cb({ ok: false, error: String(e) }));
      }
    },
    storage: {
      local: {
        get(key, cb) {
          let v;
          try { v = JSON.parse(localStorage.getItem(PREFIX + key)); } catch (e) { v = undefined; }
          cb({ [key]: v == null ? undefined : v });
        },
        set(obj, cb) {
          try { Object.keys(obj).forEach((k) => localStorage.setItem(PREFIX + k, JSON.stringify(obj[k]))); } catch (e) { /* storage full: data reloads next time */ }
          if (cb) cb();
        }
      }
    }
  };
})();
