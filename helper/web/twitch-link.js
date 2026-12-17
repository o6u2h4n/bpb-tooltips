(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  function show(info) {
    $('status').textContent = info.status || '';
    $('backend').textContent = info.backend ? 'Sending to ' + info.backend : '';
    $('grid').textContent = 'Grid position: ' + (info.grid ? info.grid.join(', ') : 'not set yet');
  }
  function refresh() { fetch('/link', { cache: 'no-store' }).then((r) => r.json()).then(show, () => { $('status').textContent = 'Helper not running'; }); }
  $('link').addEventListener('click', () => {
    $('msg').textContent = '';
    fetch('/link', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: $('code').value })
      .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
      .then(({ ok, j }) => {
        if (!ok) { $('msg').className = 'err'; $('msg').textContent = j.error || 'Not linked'; return; }
        $('msg').className = ''; $('msg').textContent = 'Linked. Your backpack will go to Twitch while the game runs.';
        $('code').value = '';
        show(j);
      });
  });
  $('unlink').addEventListener('click', () => { fetch('/link', { method: 'DELETE' }).then((r) => r.json()).then(show); });
  refresh();
  setInterval(refresh, 2000);
})();
