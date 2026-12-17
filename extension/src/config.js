// Broadcaster settings page: gives the streamer the connection code for the helper and shows
// whether a backpack has arrived.
(function () {
  'use strict';
  const EBS = String(window.BPB_EBS || '').replace(/\/+$/, '');
  const $ = (id) => document.getElementById(id);
  let auth = null;
  const ext = window.Twitch && window.Twitch.ext;

  function ago(ms) {
    const s = Math.round(ms / 1000);
    if (s < 90) return s + ' seconds ago';
    const m = Math.round(s / 60);
    if (m < 90) return m + ' minutes ago';
    return Math.round(m / 60) + ' hours ago';
  }
  function showLive() {
    const d = ext && ext.configuration.developer;
    let m = null;
    try { m = d && d.content ? JSON.parse(d.content) : null; } catch (e) { m = null; }
    if (!m || !m.n) { $('live').textContent = 'No backpack has arrived yet. Once the helper is linked and the game is running, this shows when it last sent one.'; return; }
    $('live').textContent = 'Last backpack saved ' + ago(Date.now() - m.n) + ', with ' + (m.i || []).length + ' bags and items' +
      (m.g ? ', grid at ' + m.g.join(', ') : ', no grid position yet (line it up in OBS with ?setup=1)') + '. Reopen this page to refresh.';
  }

  if (!ext) { $('msg').className = 'err'; $('msg').textContent = 'This page only works inside Twitch.'; return; }
  ext.onAuthorized((a) => { auth = a; $('get').disabled = false; });
  ext.configuration.onChanged(showLive);

  $('get').addEventListener('click', () => {
    if (!auth) return;
    $('msg').textContent = '';
    $('get').disabled = true;
    fetch(EBS + '/helper-key', { headers: { Authorization: 'Bearer ' + auth.token } })
      .then((r) => r.json().then((j) => ({ ok: r.ok, j })))
      .then(({ ok, j }) => {
        if (!ok || !j.code) throw new Error(j.error || 'no code');
        $('code').value = j.code;
        $('codebox').classList.remove('hidden');
      })
      .catch((e) => { $('msg').className = 'err'; $('msg').textContent = 'Could not get the code: ' + e.message + '. Check that the backend is deployed.'; })
      .finally(() => { $('get').disabled = false; });
  });
  $('copy').addEventListener('click', () => {
    $('code').select();
    if (navigator.clipboard) navigator.clipboard.writeText($('code').value).catch(() => document.execCommand('copy'));
    else document.execCommand('copy');
    $('copy').textContent = 'Copied';
  });
})();
