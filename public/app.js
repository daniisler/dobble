'use strict';
const $ = (id) => document.getElementById(id);
const BASE = 57;                 // default images needed for the standard deck: loaded before the app opens
const defaultUrl = (i) => `/img/${i}.webp`;
let DECKS = [2, 3, 4, 5, 7, 8, 9, 11, 13, 16].map((q) => ({ q, cards: q * q + q + 1, perCard: q + 1 }));

// ------------------------------------------------------------ image cache
// Every image is fetched AND decoded before it is ever needed, so swapping a
// card is just DOM work on already-decoded bitmaps.
const cache = new Map();      // url -> Promise<HTMLImageElement | null>
const ready = new Map();      // url -> HTMLImageElement (decoded)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMG_TIMEOUT = 4000, IMG_TRIES = 3;
// One attempt: resolves when the file has arrived, rejects on error or when it takes longer than IMG_TIMEOUT.
function loadOnce(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const t = setTimeout(() => { img.src = ''; reject(new Error('timeout')); }, IMG_TIMEOUT);
    img.onload = () => { clearTimeout(t); resolve(img); };
    img.onerror = () => { clearTimeout(t); reject(new Error('error')); };
    img.src = url;
  });
}
// Decoding is a bonus (it makes the first draw instant), so it may never block: background tabs can leave decode() pending.
async function decodeSoon(img) {
  if (!img.decode) return;
  try { await Promise.race([img.decode(), sleep(1500)]); } catch { }
}
// Never hangs: every attempt has a timeout and a stalled or failed image is retried (with a cache-busting query).
// Resolves to null if it still fails; the failure is not remembered, so a later call tries again.
function preload(url) {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    for (let a = 0; a < IMG_TRIES; a++) {
      try {
        const img = await loadOnce(a ? `${url}?r=${a}` : url);
        await decodeSoon(img);
        ready.set(url, img);
        return img;
      } catch { await sleep(300 * (a + 1)); }
    }
    cache.delete(url);
    return null;
  })();
  cache.set(url, p);
  return p;
}
// Which images does a player download? (1) the 57 default images of the standard deck, before the app opens (they
// are cached by the browser, so repeat visits cost nothing); (2) after joining or creating a room, exactly the images
// that room's deck needs (a bigger deck needs more default images, custom images come from the creator's uploads), and
// again every time the creator changes the deck size or an image. The Ready button waits for all of them.
const roomUrls = (m) => Array.from({ length: m.n }, (_, i) => m.images[i] || defaultUrl(i));
const preloadRoom = (m) => roomUrls(m).filter((u) => !ready.has(u)).forEach(preload);

// ------------------------------------------------------------ theme
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  $('theme').textContent = t === 'light' ? '🌙' : '☀️';
  try { localStorage.setItem('theme', t); } catch { }
}
$('theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
setTheme(document.documentElement.dataset.theme || 'dark');

// ------------------------------------------------------------ screens
function show(id) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  if (id === 'home') closeCreateDialog();
  if (id === 'game') resetZoom();
}

// Phones zoom in when a text field is focused (and stay zoomed). Before a game the page must be at 100 % again:
// drop focus, then briefly lock the viewport scale, which makes the browser snap back, and release it.
function resetZoom() {
  if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  const meta = document.querySelector('meta[name=viewport]');
  if (!meta) return;
  const original = meta.content;
  meta.content = 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no';
  window.scrollTo(0, 0);
  setTimeout(() => { meta.content = original; if (typeof fitCards === 'function') try { fitCards(); } catch { } }, 150);
}

// ------------------------------------------------------------ state
let ws, token = localStorage.getItem('token') || null, username = null;
let me = null, lobby = null, selectedLib = null, library = [], lobbyNotice = '';
let G = null;   // game state

// ------------------------------------------------------------ websocket
let openWaiters = [];
const whenConnected = () => (ws && ws.readyState === 1 ? Promise.resolve() : new Promise((r) => openWaiters.push(r)));
// Our seat in a room ({code, id, secret}) is kept in sessionStorage: after a dropped connection or a page reload the
// browser asks the server for the same seat back (the server holds it for RECONNECT_GRACE_SECONDS).
let seat = null, reconnectTimer = 0;
try { seat = JSON.parse(sessionStorage.getItem('seat') || 'null'); } catch { }
function setSeat(v) { seat = v; try { v ? sessionStorage.setItem('seat', JSON.stringify(v)) : sessionStorage.removeItem('seat'); } catch { } }
function backToStart() {
  hideConn(); send({ t: 'leave' }); setSeat(null); startQueue = null;
  me = null; lobby = null; G = null; $('count').hidden = true; $('overlay').hidden = true; $('banner').hidden = true;
  show('home');
}
function connect() {
  if (ws && ws.readyState <= 1) return;
  clearTimeout(reconnectTimer);
  ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
  const mine = ws;
  const stuck = setTimeout(() => { if (mine.readyState === 0) mine.close(); }, 6000);   // a connection attempt that never answers is retried
  ws.onopen = () => {
    clearTimeout(stuck); lastMsgAt = performance.now(); openWaiters.splice(0).forEach((r) => r());
    if (seat) mine.send(JSON.stringify({ t: 'resume', code: seat.code, id: seat.id, secret: seat.secret, token }));
  };
  ws.onmessage = (e) => { lastMsgAt = performance.now(); onMsg(JSON.parse(e.data)); if (connShown === 'stall' && !playStuck()) hideConn(); };
  ws.onclose = () => {
    clearTimeout(stuck);
    if (mine !== ws) return;                               // an old connection that closed late: the new one is already in use
    if (seat && $('loading').classList.contains('active') === false && !$('home').classList.contains('active')) {
      showConn('Connection lost. Trying to reconnect to your room…', 'closed');   // the room, the game and our cards stay as they are
    }
    reconnectTimer = setTimeout(connect, 1000);
  };
}
const connected = () => !!ws && ws.readyState === 1;
const send = (o) => connected() && (ws.send(JSON.stringify(o)), true);

// ---- connection watchdog: the server answers pings; if nothing has come back for STALL_MS (default 5 s), or a card
// we played has not been answered for that long, tell the player that the connection is lost.
let STALL_MS = 5000;     // overridden by the server (CONNECTION_TIMEOUT_SECONDS in .env)
let pingTimer = 0;
let lastMsgAt = 0, connShown = null;
function playStuck() { return !!(G && G.active && G.pending.length && G.pendingSince && performance.now() - G.pendingSince > STALL_MS); }
function showConn(msg, kind) { connShown = kind; $('connmsg').textContent = msg; $('connlost').hidden = false; }
function hideConn() { connShown = null; $('connlost').hidden = true; }
$('connbtn').onclick = backToStart;
$('connretry').onclick = () => {
  $('connmsg').textContent = 'Reconnecting…';
  if (ws && ws.readyState === 1) { try { ws.close(); } catch { } }   // a stalled connection: drop it, the new one resumes our seat
  else connect();
};
function startPings() {
  clearInterval(pingTimer);
  pingTimer = setInterval(() => { if (connected()) ws.send('{"t":"ping"}'); }, Math.max(500, Math.min(2000, STALL_MS / 2.5)));
}
startPings();
setInterval(() => {
  if (!ws || ws.readyState !== 1 || me == null || connShown) return;
  if (performance.now() - lastMsgAt > STALL_MS || playStuck()) showConn('The server is not responding. Check your internet connection.', 'stall');
}, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastMsgAt = performance.now(); if (G && G.pendingSince) G.pendingSince = performance.now(); } });

// While a game is being set up (onStart waits for its pictures) everything else the server says has to wait for its turn:
// a play, a cancel or the end of the game would otherwise get lost.
let startQueue = null;
function onMsg(m) {
  if (startQueue) { if (m.t !== 'pong') startQueue.push(m); return; }
  switch (m.t) {
    case 'joined':
      me = m.you; mySets = null; setSeat({ code: m.code, id: m.you, secret: m.secret });
      if (m.resumed) {
        hideConn();
        if (m.state !== 'playing' || m.sit) { G = null; $('overlay').hidden = true; $('banner').hidden = true; }   // our game ended or was cancelled meanwhile (another one may be running)
      }
      break;
    case 'resumefail':
      setSeat(null); me = null; lobby = null; G = null; hideConn(); $('count').hidden = true; $('overlay').hidden = true; $('banner').hidden = true;
      show('home'); $('homeerr').textContent = 'Your room is no longer available.';
      break;
    case 'error': $('homeerr').textContent = m.msg; break;
    case 'kicked':
      setSeat(null); mySets = null; me = null; lobby = null; G = null; hideConn(); show('home');
      $('homeerr').textContent = 'The room creator removed you from the room.';
      break;
    case 'loggedout':                          // our session has ended (the password was changed, maybe on another device)
      if (!token) break;
      clearSession();
      if (lobby) renderEditor();
      $('homeerr').textContent = 'You have been logged out. Please log in again.';
      break;
    case 'sets': mySets = m; renderSets(); break;
    case 'editerr': $('editorerr').textContent = m.msg; break;
    case 'notice': setNotice(m.msg); break;
    case 'lobby': onLobby(m); break;
    case 'newplayer': onNewPlayer(m); break;
    case 'count': onCount(m); break;
    case 'cancelled': onCancelled(m); break;
    case 'start': onStart(m); break;
    case 'play': onPlay(m); break;
    case 'prog': onProg(m); break;
    case 'rej': onRej(m); break;
    case 'end': onEnd(m); break;
  }
}

// ------------------------------------------------------------ home / accounts
async function api(method, url, body, raw) {
  const r = await fetch(url, { method, headers: Object.assign(token ? { Authorization: 'Bearer ' + token } : {}, raw ? {} : { 'Content-Type': 'application/json' }), body: raw ? body : body && JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const err = new Error(j.error || 'Request failed'); err.status = r.status; throw err; }
  return j;
}
function renderAuth() {
  $('nickrow').hidden = !!username;
  $('member').hidden = !username;
  if (!username) $('delform').hidden = $('pwform').hidden = true;
  $('whoami').textContent = username || '';
}
function setSession(r) { token = r.token; username = r.username; localStorage.setItem('token', token); }
function clearSession() { mySets = null; token = null; username = null; library = []; localStorage.removeItem('token'); renderAuth(); }

$('btn-logout').onclick = async () => { try { await api('POST', '/api/logout'); } catch { } clearSession(); };
$('btn-delete').onclick = () => { closePassword(); $('delform').hidden = false; $('delerr').textContent = ''; $('delpass').focus(); };
$('del-cancel').onclick = () => { $('delform').hidden = true; $('delpass').value = ''; };
$('del-go').onclick = async () => {
  try {
    await api('POST', '/api/delete-account', { password: $('delpass').value });
    $('delpass').value = ''; $('delform').hidden = true; clearSession();
    $('homeerr').textContent = 'Your account and all your images were deleted.';
  } catch (e) { $('delerr').textContent = e.message; }
};

$('btn-password').onclick = () => { $('pwform').hidden = false; $('delform').hidden = true; $('pwerr').textContent = ''; $('pw-old').focus(); };
function closePassword() { $('pwform').hidden = true; for (const id of ['pw-old', 'pw-new', 'pw-again']) $(id).value = ''; }
$('pw-cancel').onclick = closePassword;
$('pw-go').onclick = async () => {
  if ($('pw-new').value !== $('pw-again').value) { $('pwerr').textContent = 'The two new passwords are not the same.'; return; }
  try {
    await api('POST', '/api/change-password', { password: $('pw-old').value, newPassword: $('pw-new').value });
    closePassword(); clearSession();
    $('homeerr').textContent = 'Password changed. You are logged out on every device: log in with the new password.';
  } catch (e) { $('pwerr').textContent = e.message; }
};
$('btn-stats').onclick = async () => {
  $('homeerr').textContent = '';
  let s;
  try { s = await api('GET', '/api/stats'); } catch (e) { $('homeerr').textContent = e.message; return; }
  const tiles = [
    ['Games', s.games], ['Wins', s.wins], ['Games won', s.games ? Math.round(100 * s.wins / s.games) + ' %' : '–'],
    ['Average per card', s.avgMs == null ? '–' : fmtS(s.avgMs)], ['Fastest card', s.bestMs == null ? '–' : fmtS(s.bestMs)],
    ['Cards played', s.cards], ['Misses', s.misses],
  ];
  $('statsgrid').replaceChildren(...tiles.map(([label, v]) => {
    const d = document.createElement('div'), b = document.createElement('b'), t = document.createElement('span');
    b.textContent = v; t.textContent = label; d.append(b, t); return d;
  }));
  $('statsbots').textContent = s.botGames ? `Against bots only: ${s.botGames} game${s.botGames === 1 ? '' : 's'}, ${s.botWins} won. They count for the times, cards and misses, not for games and wins.` : '';
  $('statsdlg').showModal();
};

$('btn-join').onclick = () => {
  $('homeerr').textContent = '';
  if (!username && !$('nick').value.trim()) { $('homeerr').textContent = 'Enter a nickname first.'; $('nick').focus(); return; }
  if (!send({ t: 'join', code: $('code').value, name: $('nick').value, token })) $('homeerr').textContent = 'Not connected to the server yet, retrying…';
};
$('code').oninput = (e) => { e.target.value = e.target.value.toUpperCase(); };

// Creating a room is where accounts matter: custom images need one. Logged-in users create right away.
const createRoom = (name) => {
  if (!send({ t: 'create', name, token })) { $('homeerr').textContent = $('dlgerr').textContent = 'Not connected to the server yet, retrying…'; }
};
$('btn-create').onclick = () => {
  $('homeerr').textContent = '';
  if (username) return createRoom();
  openAccountDialog(false);
};
$('btn-login').onclick = () => { $('homeerr').textContent = ''; openAccountDialog(true); };
// the same form serves for creating a room (log in, register or go on as a guest) and for just logging in
let loginOnly = false;
function openAccountDialog(only) {
  loginOnly = only;
  $('dlgtitle').textContent = only ? 'Log in' : 'Create a room';
  $('dlg-login').textContent = only ? 'Log in' : 'Log in & create';
  $('dlg-register').textContent = only ? 'Register' : 'Register & create';
  $('guestpart').hidden = only;
  $('homepanel').hidden = true; $('createdlg').hidden = false; $('dlgerr').textContent = '';
  $('guestnick').value = $('nick').value;
  $('user').focus();
}
function closeCreateDialog() { $('homepanel').hidden = false; $('createdlg').hidden = true; }
$('dlg-back').onclick = closeCreateDialog;
async function authThenCreate(mode) {
  try {
    setSession(await api('POST', '/api/' + mode, { username: $('user').value, password: $('pass').value }));
    $('pass').value = ''; renderAuth();
    await loadLibrary();
    if (loginOnly) closeCreateDialog(); else createRoom();
  } catch (e) { $('dlgerr').textContent = e.message; }
}
$('createdlg').onsubmit = () => { authThenCreate('login'); return false; };
$('dlg-login').onclick = (e) => { e.preventDefault(); authThenCreate('login'); };
$('dlg-register').onclick = () => authThenCreate('register');
$('dlg-guest').onclick = () => {
  const nm = $('guestnick').value.trim();
  if (!nm) { $('dlgerr').textContent = 'Enter a nickname to play as a guest.'; $('guestnick').focus(); return; }
  $('nick').value = nm;
  createRoom(nm);
};

// ------------------------------------------------------------ lobby
function setNotice(msg) {
  lobbyNotice = msg; $('lobbyerr').textContent = msg;
  clearTimeout(setNotice.t);
  if (msg) setNotice.t = setTimeout(() => { lobbyNotice = ''; $('lobbyerr').textContent = ''; }, 8000);
}
function onLobby(m) {
  lobby = m;
  if (m.state === 'playing') $('count').hidden = true;   // sitting this game out: no countdown
  preloadRoom(m);                          // on every update, whatever screen we are on (e.g. results)
  if (G && G.active) return;               // game running; ignore lobby pushes until results are dismissed
  if (G && G.results) { G.pendingLobby = m; return; }
  showLobby();
}
// ---- options that go beyond the normal game (Advanced settings)
const teamName = (t) => 'Team ' + 'ABCD'[t];
const MODE_NAMES = { classic: 'Classic: be the first without cards', collect: 'Collect: win the most cards' };
const winsNeeded = (series) => (series + 1) / 2;
const seriesLabel = (v) => (v === 1 ? 'Single games' : `Best of ${v}: first to ${winsNeeded(v)} wins`);
function specialRules(m) {                   // what everybody should know before the game; nothing for a normal game
  const out = [];
  if (m.mode === 'collect') out.push('🃏 Collect: find the match to take the card in the middle. Most cards wins');
  if (m.teams) out.push(`👥 ${m.teams} teams` + (m.mode === 'collect' ? '' : ': the first team without cards wins'));
  if (m.series > 1) out.push(`🏁 First to ${winsNeeded(m.series)} wins the match`);
  return out;
}
// the standing of a best-of-N match: "Ann 2 : 1 Bob"; names: id -> name (players who have left are not shown)
function matchText(match, teams, names) {
  const rows = teams ? Array.from({ length: teams }, (_, t) => [teamName(t), match.scores['t' + t] || 0]) : Object.keys(names).map((id) => [names[id], match.scores[id] || 0]);
  return rows.sort((a, b) => b[1] - a[1]).map(([n, w]) => `${n} ${w}`).join(' · ');
}
function fillSelect(sel, values, label, value, isCreator, labelId) {
  if (sel.options.length !== values.length) sel.replaceChildren(...values.map((v) => { const o = document.createElement('option'); o.value = v; o.textContent = label(v); return o; }));
  sel.value = value; sel.hidden = !isCreator; $(labelId).hidden = !isCreator;
}
function renderRules(m, isCreator) {
  const rules = specialRules(m), names = Object.fromEntries(m.players.map((p) => [p.id, p.name]));
  if (m.match && Object.keys(m.match.scores).length) rules.push((m.match.over ? 'Last match: ' : 'Match so far: ') + matchText(m.match, m.teams, names));
  $('rules').hidden = !rules.length; $('rules').textContent = rules.join('\n');
  fillSelect($('mode'), Object.keys(MODE_NAMES), (v) => MODE_NAMES[v], m.mode, isCreator, 'modelabel');
  $('modetext').textContent = !isCreator ? `Game mode: ${MODE_NAMES[m.mode]}` : m.mode === 'collect'
    ? 'Everybody holds one card. Whoever finds the match takes the card in the middle, which becomes their new card. When the pile is empty, the most cards win.' : 'The normal game.';
  fillSelect($('teams'), [0, 2, 3, 4], (v) => (v ? `${v} teams` : 'No teams'), m.teams, isCreator, 'teamslabel');
  const sizes = Array.from({ length: m.teams }, (_, t) => m.players.filter((p) => p.team === t).length);
  $('teamstext').textContent = !m.teams ? (isCreator ? 'Everybody plays for themselves.' : 'No teams')
    : (m.mode === 'collect' ? 'The team with the most cards per player wins.' : 'The first team whose players have all played their cards wins.')
    + ' Click a team name in the player list to switch.' + (new Set(sizes).size > 1 ? ' The teams are not equally big at the moment.' : '');
  fillSelect($('series'), [1, 3, 5, 7], seriesLabel, m.series, isCreator, 'serieslabel');
  $('seriestext').textContent = isCreator ? (m.series > 1 ? 'Wins are counted over several games.' : '') : `Match length: ${seriesLabel(m.series)}`;
}
$('mode').onchange = (e) => send({ t: 'setmode', v: e.target.value });
$('teams').onchange = (e) => send({ t: 'setteams', v: +e.target.value });
$('series').onchange = (e) => send({ t: 'setseries', v: +e.target.value });
$('btn-watch').onclick = () => send({ t: 'watch', v: true });
$('btn-unwatch').onclick = () => { send({ t: 'watch', v: false }); G = null; $('banner').hidden = true; if (lobby) showLobby(); };
const deckLabel = (d) => `${d.cards} cards · ${d.perCard} symbols per card`;
function showLobby() {
  const m = lobby;
  show('lobby');
  const isCreator = m.creator === me;
  $('roomcode').textContent = m.code;
  $('playerlist').innerHTML = '';
  for (const p of m.players) {
    const li = document.createElement('li');
    li.innerHTML = '<span></span><span></span>';
    li.children[0].textContent = p.name + (p.id === m.creator ? ' ★' : '') + (p.id === me ? ' (you)' : '');
    if (p.team !== undefined) {                                // own team: click to switch; the creator can move everybody
      const may = m.state === 'lobby' && (isCreator || p.id === me), b = document.createElement(may ? 'button' : 'span');
      b.className = 'team' + (may ? ' small' : ''); b.textContent = Settings.mark(p.team) + teamName(p.team); b.style.setProperty('--c', Settings.color(p.team));
      if (may) { b.title = 'Switch to the next team'; b.onclick = () => send({ t: 'setteam', id: p.id, team: (p.team + 1) % m.teams }); }
      li.children[0].append(' ', b);
    }
    // from the second finished game on, show the wins in this room
    li.children[1].textContent = (m.games >= 2 ? `🏆 ${p.wins}` + (p.ready ? ' · ' : '') : '') + (p.away ? 'reconnecting…' : p.ready ? 'ready' : '');
    if (p.ready) li.children[1].className = 'ready';
    if (isCreator && p.id !== me && m.state === 'lobby') {     // the creator can hand the room over or remove players
      if (!p.away && !p.bot) {
        const h = document.createElement('button');
        h.className = 'secondary small kick'; h.textContent = 'Make host'; h.title = `${p.name} becomes the room creator`;
        h.onclick = () => { if (confirm(`Make ${p.name} the host of this room? You will lose the creator's controls.`)) send({ t: 'host', id: p.id }); };
        li.children[1].append(' ', h);
      }
      const k = document.createElement('button');
      k.className = 'secondary small kick'; k.textContent = p.bot ? 'Remove' : 'Kick'; k.title = `Remove ${p.name} from the room`;
      k.onclick = () => send({ t: 'kick', id: p.id });
      li.children[1].append(' ', k);
    }
    if (p.sit) li.children[1].textContent = p.watch ? 'watching' : 'sitting out';
    $('playerlist').appendChild(li);
  }
  // deck size: the creator picks, everybody sees
  const sel = $('deck');
  if (sel.options.length !== DECKS.length) {
    sel.replaceChildren(...DECKS.map((d) => { const o = document.createElement('option'); o.value = d.q; o.textContent = deckLabel(d); return o; }));
  }
  sel.value = m.q; sel.hidden = !isCreator; $('deckrow').querySelector('label').hidden = !isCreator;
  const cur = DECKS.find((d) => d.q === m.q);
  $('decktext').textContent = isCreator
    ? `${cur.cards} cards → ${cur.perCard} symbols on every card. Any two cards share exactly one symbol. ` +
    `This deck needs ${m.n} different images (slots you don't fill use the default images).`
    : `Deck: ${deckLabel(cur)}`;
  // cards per player: the creator chooses how long the game is
  const ssel = $('stack');
  const presets = m.maxStack <= 20 ? Array.from({ length: m.maxStack }, (_, i) => i + 1)     // small decks: every number
    : [3, 5, 10, 15, 20, 25, 30, 40, 50, 75, 100, 150, 200].filter((v) => v <= m.maxStack).concat([m.maxStack]);
  const opts = [...new Set(presets.concat([m.stack]))].filter((v) => v >= 1).sort((a, b) => a - b);
  ssel.replaceChildren(...opts.map((v) => { const o = document.createElement('option'); o.value = v; o.textContent = v === m.maxStack ? `${v} (maximum)` : String(v); return o; }));
  ssel.value = m.stack; ssel.hidden = !isCreator; $('stacklabel').hidden = !isCreator;
  const np = m.players.length, tooMany = m.stack > m.maxStack;
  $('stacktext').textContent = tooMany
    ? `${np} player${np === 1 ? '' : 's'} × ${m.stack} cards is more than this deck can deal. At most ${m.maxStack} per player, so lower it or choose a bigger deck.`
    : m.mode === 'collect' ? `The pile has ${m.stack} cards for every player` + (isCreator ? `: ${m.stack * np} with ${np} player${np === 1 ? '' : 's'}. This deck allows up to ${m.maxStack} each.` : '.')
    : isCreator ? `Each player gets ${m.stack} cards${m.teams ? '' : ' and the first to play them all wins'}. With ${np} player${np === 1 ? '' : 's'} this deck allows up to ${m.maxStack} each.`
      : `Cards per player: ${m.stack}`;
  $('stacktext').classList.toggle('err', tooMany);
  // penalty length: the creator chooses, everybody sees
  const psel = $('penalty');
  if (!psel.options.length) psel.replaceChildren(...[1, 2, 3, 4, 5].map((s) => { const o = document.createElement('option'); o.value = s * 1000; o.textContent = `${s} second${s === 1 ? '' : 's'}`; return o; }));
  psel.value = m.penaltyMs; psel.hidden = !isCreator; $('penaltylabel').hidden = !isCreator;
  // how many players have to finish: the creator chooses, everybody sees
  const rsel = $('ranks');
  const maxRanks = Math.max(1, m.players.length - 1);
  const rOpts = [...new Set([0].concat(Array.from({ length: maxRanks }, (_, i) => i + 1), [m.ranks]))].sort((a, b) => a - b);
  rsel.replaceChildren(...rOpts.map((v) => { const o = document.createElement('option'); o.value = v; o.textContent = ranksLabel(v); return o; }));
  const ranksApply = m.mode === 'classic' && !m.teams;           // (the other games have their own end)
  rsel.value = m.ranks; rsel.hidden = !(isCreator && ranksApply); $('rankslabel').hidden = !(isCreator && ranksApply); $('rankstext').hidden = !ranksApply;
  $('rankstext').textContent = isCreator ? 'The game goes on until this many players have played all their cards.' : `Game ends when: ${ranksLabel(m.ranks)}`;
  $('penaltytext').textContent = isCreator ? 'How long a player is locked out after clicking a wrong symbol.' : `Penalty for a wrong symbol: ${m.penaltyMs / 1000} s`;
  renderBots(m, isCreator);
  renderRules(m, isCreator);
  const mine = m.players.find((p) => p.id === me);
  const btn = $('btn-ready');
  const running = m.state !== 'lobby' && !!(mine && mine.sit);      // a game is starting or running without us
  btn.classList.toggle('on', !!(mine && mine.ready));
  btn.textContent = running ? (m.canLate ? 'Join late' : m.teams ? 'Game is running' : 'Game full') : mine && mine.ready ? 'Ready ✓' : 'Ready';
  $('runningnote').hidden = !running;
  $('btn-watch').hidden = !(running && m.state === 'playing');
  $('runningnote').textContent = (m.state === 'playing' ? '⏳ A game is currently running. ' : '⏳ A game is starting without you. ') + (m.canLate ? 'You can join late, or wait for the next one.' : 'You can join the next one.');
  const tooSmall = !running && m.stack > m.maxStack;                      // the deck cannot be dealt to everybody in the room
  btn.classList.toggle('waiting', tooSmall);   // (a plain "not allowed" look, so its tooltip still shows)
  btn.title = running ? (m.canLate ? 'Join the running game now with a fresh stack of cards.' : m.teams ? 'Nobody can join a running team game. You can get ready for the next one when it has finished.' : 'There are not enough cards left in the deck to join this game. You can get ready for the next one when it has finished.')
    : tooSmall ? `This deck is too small for ${m.players.length} players with ${m.stack} cards each. The host has to lower the cards per player (max ${m.maxStack}) or pick a bigger deck.` : '';
  const waiting = m.players.filter((p) => p.id !== me && (!p.ready || p.away)).length;
  $('lobbystatus').textContent = m.state === 'playing' ? ''
    : tooSmall ? `The deck is too small for ${m.players.length} players with ${m.stack} cards each: ${isCreator ? 'lower the cards per player or pick a bigger deck' : 'the host has to lower the cards per player or pick a bigger deck'}.`
    : m.state === 'countdown' ? 'Starting…' : 'The game starts when everyone is ready.';
  if (!isCreator && m.locked) $('lobbystatus').textContent += ' 🔒 This room is locked.';
  const lock = $('btn-lock');
  lock.hidden = !(isCreator && m.state === 'lobby');
  lock.textContent = m.locked ? '🔒 Room is locked: click to let new players join' : '🔓 Lock room (no new players can join)';
  const sn = $('btn-startnow');
  sn.hidden = !(isCreator && m.state === 'lobby' && np >= 2 && waiting > 0);
  sn.textContent = `Start now without ${waiting} player${waiting === 1 ? '' : 's'} who ${waiting === 1 ? 'is' : 'are'} not ready`;
  $('crowdwarn').hidden = np <= 6;
  $('crowdwarn').textContent = `${np} players: with more than 6 players the game can get crowded.`;
  $('lobbyerr').textContent = lobbyNotice;
  // make sure the full image set for this room is decoded before the player can ready up
  const need = roomUrls(m).filter((u) => !ready.has(u));
  btn.disabled = need.length > 0 || (running && !m.canLate);       // ("Game full" when no stack of cards is left)
  sn.disabled = $('btn-watch').disabled = need.length > 0;
  if (need.length) {
    btn.textContent = 'Loading images…'; Promise.all(need.map(preload)).then(async () => {
      if (lobby !== m) return;
      if (need.some((u) => !ready.has(u))) await sleep(2000);          // some image failed: wait a moment, then try again
      if (lobby === m) showLobby();
    });
  }
  renderEditor();
}
$('deck').onchange = (e) => send({ t: 'setdeck', q: +e.target.value });
$('stack').onchange = (e) => send({ t: 'setstack', n: +e.target.value });
$('btn-ready').onclick = () => {
  const me_ = lobby && lobby.players.find((p) => p.id === me);
  if (lobby && lobby.state !== 'lobby') { if (me_ && me_.sit && lobby.canLate) send({ t: 'joinlate' }); return; }
  if (lobby && lobby.stack > lobby.maxStack) return;
  const mine = lobby.players.find((p) => p.id === me);
  setNotice('');
  send({ t: 'ready', v: !(mine && mine.ready) });
};
$('btn-leave').onclick = backToStart;
$('btn-startnow').onclick = () => send({ t: 'startnow' });
$('btn-lock').onclick = () => send({ t: 'lock', v: !(lobby && lobby.locked) });
$('ranks').onchange = (e) => send({ t: 'setranks', n: +e.target.value });
$('btn-addbot').onclick = () => send({ t: 'addbot', ...BOT_PRESETS.medium });

// ---- bots: computer players the room creator adds (the server runs them; see server/bot.js)
const MAX_BOTS = 8;
const BOT_PRESETS = { easy: { ms: 8000, jitter: 3000, err: 10 }, medium: { ms: 4500, jitter: 1500, err: 5 }, hard: { ms: 3000, jitter: 1000, err: 2 } };
const BOT_OPTS = {
  ms: [1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 6000, 7000, 8000, 10000, 12000, 15000, 20000],
  jitter: [0, 250, 500, 750, 1000, 1500, 2000, 3000, 4000, 5000],
  err: [0, 2, 5, 10, 20],
};
const fmtSec = (ms) => `${+(ms / 1000).toFixed(2)} s`;
const botLabel = { ms: (v) => fmtSec(v), jitter: (v) => '± ' + fmtSec(v), err: (v) => `${v}%` };
const botPreset = (b) => Object.keys(BOT_PRESETS).find((k) => ['ms', 'jitter', 'err'].every((f) => BOT_PRESETS[k][f] === b[f])) || 'custom';
const botSummary = (b) => `${fmtSec(b.ms)} ± ${fmtSec(b.jitter)} per card, ${b.err}% mistakes`;
function renderBots(m, isCreator) {
  const list = m.players.filter((p) => p.bot);
  $('botslabel').hidden = !isCreator && !list.length;
  $('btn-addbot').hidden = !isCreator;
  $('btn-addbot').disabled = list.length >= MAX_BOTS;
  $('botstext').textContent = isCreator
    ? 'Computer players. Seconds per card is how long a bot needs on average to find the match; it is faster when the match is the symbol just played or one it used itself a moment ago, and slower on cards with many symbols.'
    : '';
  $('botlist').replaceChildren(...list.map((p) => {
    const div = document.createElement('div');
    div.className = 'bot';
    const head = document.createElement('div'); head.className = 'bot-head';
    const name = document.createElement('span'); name.className = 'bot-name'; name.textContent = p.name;
    head.append(name);
    div.append(head);
    if (!isCreator) {
      const t = document.createElement('span'); t.className = 'hint'; t.textContent = botSummary(p.bot);
      head.append(t);
      return div;
    }
    const set = (b) => send({ t: 'setbot', id: p.id, ...b });
    const pre = document.createElement('select');
    pre.title = 'Preset';
    for (const [v, txt] of [['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard'], ['custom', 'Custom']]) {
      const o = document.createElement('option'); o.value = v; o.textContent = txt; o.disabled = v === 'custom'; pre.append(o);
    }
    pre.value = botPreset(p.bot);
    pre.onchange = () => { if (BOT_PRESETS[pre.value]) set(BOT_PRESETS[pre.value]); };
    const rm = document.createElement('button');
    rm.className = 'secondary small'; rm.textContent = 'Remove'; rm.title = `Remove ${p.name} from the room`;
    rm.onclick = () => send({ t: 'kick', id: p.id });
    head.append(pre, rm);
    const opts = document.createElement('div'); opts.className = 'bot-opts';
    for (const [f, txt] of [['ms', 'Seconds per card'], ['jitter', 'Variation'], ['err', 'Mistakes']]) {
      const l = document.createElement('label'); l.textContent = txt;
      const sel = document.createElement('select');
      for (const v of [...new Set(BOT_OPTS[f].concat([p.bot[f]]))].sort((a, b) => a - b)) {
        const o = document.createElement('option'); o.value = v; o.textContent = botLabel[f](v); sel.append(o);
      }
      sel.value = p.bot[f];
      sel.onchange = () => set({ ...p.bot, [f]: +sel.value });
      l.append(sel);
      opts.append(l);
    }
    div.append(opts);
    return div;
  }));
}
$('penalty').onchange = (e) => send({ t: 'setpenalty', ms: +e.target.value });

function onCount(m) {
  $('count').hidden = !m.n;
  $('countnum').textContent = m.n;
  $('countnote').textContent = lobby ? specialRules(lobby).slice(0, 2).join('\n') : '';
  $('btn-cancel-count').hidden = !(lobby && lobby.creator === me);
}
$('btn-cancel-count').onclick = () => send({ t: 'cancel' });
function onCancelled(m) {
  $('count').hidden = true; $('overlay').hidden = true; $('btn-cancel').hidden = true;
  G = null;
  setNotice(m.playing ? 'The room creator cancelled the game.' : 'The room creator cancelled the start.');
}

// ---- custom image editor (lobby creator with an account)
// ---- sets of picks (the room creator's account): switch, add, rename, delete
let mySets = null;
function renderSets() {
  const on = !!(mySets && lobby && lobby.creator === me && username);
  $('setbar').hidden = !on; $('sethint').hidden = !on;
  if (!on) return;
  const sel = $('setsel'); sel.innerHTML = '';
  for (const st of mySets.sets) { const o = document.createElement('option'); o.value = st.id; o.textContent = st.name; sel.appendChild(o); }
  sel.value = mySets.current;
  $('set-del').disabled = false;
}
$('setsel').onchange = (e) => { $('editorerr').textContent = ''; selectedLib = null; send({ t: 'useset', id: +e.target.value }); };
$('set-new').onclick = () => { const n = prompt('Name of the new set', `Set ${(mySets ? mySets.sets.length : 0) + 1}`); if (n !== null) { selectedLib = null; send({ t: 'newset', name: n }); } };
$('set-rename').onclick = () => {
  const cur = mySets && mySets.sets.find((x) => x.id === mySets.current);
  const n = prompt('New name for this set', cur ? cur.name : ''); if (n !== null) send({ t: 'renameset', name: n });
};
$('set-del').onclick = () => {
  const cur = mySets && mySets.sets.find((x) => x.id === mySets.current);
  if (cur && confirm(`Delete the set "${cur.name}"? Your uploaded images stay in your library.`)) { selectedLib = null; send({ t: 'delset' }); }
};

function renderEditor() {
  renderSets();
  const isCreator = lobby.creator === me;
  $('editor').hidden = !(isCreator && username);
  $('editornote').hidden = !(isCreator && !username);
  $('editornote').textContent = 'To use your own images, log in before creating a room.';
  if (!(isCreator && username)) return;
  const n = lobby.n;
  const slots = $('slots'); slots.innerHTML = '';
  for (let i = 0; i < n; i++) {
    const custom = lobby.images[i];
    const c = document.createElement('div');
    c.className = 'cell' + (custom ? ' custom' : '');
    const img = new Image(); img.src = custom || defaultUrl(i); c.appendChild(img);
    c.onclick = () => {
      $('editorerr').textContent = '';
      if (selectedLib) { send({ t: 'setimage', slot: i, img: selectedLib }); selectedLib = null; }
      else if (custom) send({ t: 'setimage', slot: i, img: null });
    };
    slots.appendChild(c);
  }
  const lib = $('library'); lib.innerHTML = '';
  const usedAt = {};
  for (const [slot, url] of Object.entries(lobby.images)) if (+slot < n) usedAt[url] = +slot + 1;
  if (selectedLib && !library.some((im) => im.id === selectedLib && !usedAt[im.url])) selectedLib = null;
  for (const im of library) {
    const c = document.createElement('div');
    const used = usedAt[im.url];
    c.className = 'cell' + (selectedLib === im.id ? ' picked' : '') + (used ? ' used' : '');
    if (used) { c.title = `Used in slot ${used}`; const b = document.createElement('span'); b.className = 'badge'; b.textContent = '#' + used; c.appendChild(b); }
    const img = new Image(); img.src = im.url; c.appendChild(img);
    const x = document.createElement('span'); x.className = 'x'; x.textContent = '✕';
    x.onclick = async (e) => { e.stopPropagation(); try { await api('DELETE', '/api/images/' + im.id); if (selectedLib === im.id) selectedLib = null; await loadLibrary(); } catch (er) { $('editorerr').textContent = er.message; } };
    c.appendChild(x);
    c.onclick = () => {
      if (used) { $('editorerr').textContent = `That image is already used in slot ${used}. Click that slot to free it first.`; return; }
      $('editorerr').textContent = '';
      selectedLib = selectedLib === im.id ? null : im.id; renderEditor();
    };
    lib.appendChild(c);
  }
}
async function loadLibrary() {
  if (!token) { library = []; return; }
  try { library = (await api('GET', '/api/images')).images; } catch { library = []; }
  if (lobby) renderEditor();
}
// ---- export / import of pictures and sets (zip)
async function exportZip(scope) {
  $('editorerr').textContent = '';
  try {
    const r = await fetch('/api/export?set=' + scope, { headers: { Authorization: 'Bearer ' + token } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Export failed');
    const cur = mySets && mySets.sets.find((x) => x.id === mySets.current);
    const base = scope === 'all' ? 'all-images' : (cur ? cur.name : 'set').replace(/[^\w-]+/g, '_');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(await r.blob()); a.download = `${base}.zip`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } catch (er) { $('editorerr').textContent = er.message; }
}
$('btn-export-all').onclick = () => exportZip('all');
$('btn-export-set').onclick = () => { if (mySets) exportZip(mySets.current); };
$('importfile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const err = $('editorerr'); err.textContent = '';
  $('importlabel').classList.add('disabled');
  try {
    const r = await api('POST', '/api/import', f, true);
    if (mySets) { mySets.sets = r.allSets; renderSets(); }
    await loadLibrary();
    err.textContent = `Imported ${r.images} image${r.images === 1 ? '' : 's'} and ${r.sets} set${r.sets === 1 ? '' : 's'}` + (r.skipped ? `, ${r.skipped} skipped (limit reached or unreadable).` : '.');
  } catch (er) { err.textContent = er.message; }
  $('importlabel').classList.remove('disabled');
};
$('btn-reset').onclick = () => send({ t: 'resetimages' });
// Shrinks one picture in the browser (saves bandwidth; the server shrinks again to be safe) and uploads it.
async function uploadOne(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error('not a readable image'); }
  try {
    const s = 256, cv = document.createElement('canvas'); cv.width = cv.height = s;
    const k = Math.min(s / bmp.width, s / bmp.height, 1), w = bmp.width * k, h = bmp.height * k;
    cv.getContext('2d').drawImage(bmp, (s - w) / 2, (s - h) / 2, w, h);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/webp', 0.85));
    await api('POST', '/api/images', blob, true);
  } finally { bmp.close(); }                                   // free the decoded bitmap right away (matters with many images)
}

// Each chosen picture opens in the editor first (remove background, draw, ...): upload it, skip it, or upload all the rest unchanged.
async function reviewImages(files) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const r = await ImageEditor.open(files[i], { index: i + 1, total: files.length });
    if (r.action === 'cancel') return [];
    if (r.action === 'skip') continue;
    out.push(r.file);
    if (r.action === 'rest') { out.push(...files.slice(i + 1)); break; }
  }
  return out;
}

// Uploading many pictures: three at a time, with a progress bar that fills up and a summary at the end.
let uploading = false;
$('file').onchange = async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length || uploading) return;
  uploading = true;
  const reviewed = await reviewImages(files);      // the editor opens for each picture first
  if (!reviewed.length) { uploading = false; return; }
  files.splice(0, files.length, ...reviewed);
  $('uploadlabel').classList.add('disabled'); $('file').disabled = true; $('btn-reset').disabled = true;
  $('editorerr').textContent = '';
  const bar = $('upprogress'), fill = $('upfill'), text = $('uptext');
  bar.hidden = false; fill.classList.remove('done'); fill.style.width = '0%';
  let next = 0, done = 0, ok = 0, stopped = '';
  const failed = [];
  const show = () => { fill.style.width = (done / files.length * 100) + '%'; text.textContent = `Uploading ${done} / ${files.length}…`; };
  show();
  const worker = async () => {
    while (next < files.length && !stopped) {
      const f = files[next++];
      try { await uploadOne(f); ok++; }
      catch (er) {
        if (er.status === 429 || /limit reached/i.test(er.message)) stopped = er.message;      // no point in trying the rest
        else failed.push(`${f.name}: ${er.message}`);
      }
      done++; show();
      if (ok && ok % 10 === 0) loadLibrary();                  // the library fills up while uploading
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await loadLibrary();
  const skipped = files.length - done;
  fill.style.width = '100%'; fill.classList.toggle('done', !stopped && !failed.length);
  text.textContent = `Done: ${ok} of ${files.length} uploaded` + (failed.length ? `, ${failed.length} failed` : '') + (skipped ? `, ${skipped} skipped` : '') + '.';
  const problems = failed.slice(0, 3).concat(failed.length > 3 ? [`and ${failed.length - 3} more`] : []);
  if (stopped) problems.unshift(`Stopped: ${stopped}`);
  $('editorerr').textContent = problems.join(' · ');
  $('uploadlabel').classList.remove('disabled'); $('file').disabled = false; $('btn-reset').disabled = false;
  uploading = false;
  setTimeout(() => { if (!uploading && !stopped && !failed.length) bar.hidden = true; }, 3000);   // a clean run hides the bar again
};

// ------------------------------------------------------------ cards
// Random circle packing inside the unit disc (the card). Circle sizes are random; the whole set is scaled so
// it fills as much of the card as the random start allows, and the card edge acts as a wall, so symbols
// spread out to the rim instead of huddling in the middle. Returns [{x, y, r}] in percent of the card box.
function packCircles(n) {
  const WALL = 0.965;
  const w = Array.from({ length: n }, () => 0.5 + Math.random());           // relative sizes (up to 3:1)
  const sumSq = w.reduce((s, v) => s + v * v, 0);
  for (const target of [0.70, 0.66, 0.62, 0.58, 0.54, 0.50, 0.46]) {
    const k = Math.sqrt(target / sumSq) * WALL;
    const r = w.map((v) => v * k);
    for (let attempt = 0; attempt < 4; attempt++) {
      const c = r.map((ri) => {
        const a = Math.random() * Math.PI * 2, d = Math.sqrt(Math.random()) * (WALL - ri);
        return { x: Math.cos(a) * d, y: Math.sin(a) * d };
      });
      const relax = () => {
        let worst = 0;
        for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
          let dx = c[j].x - c[i].x, dy = c[j].y - c[i].y, d = Math.hypot(dx, dy);
          const gap = r[i] + r[j] - d;
          if (gap <= 0) continue;
          if (gap > worst) worst = gap;
          if (d < 1e-6) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d = Math.hypot(dx, dy); }
          const f = gap / 2 / d;
          c[i].x -= dx * f; c[i].y -= dy * f; c[j].x += dx * f; c[j].y += dy * f;
        }
        for (let i = 0; i < n; i++) {                       // the card edge is a wall
          const d = Math.hypot(c[i].x, c[i].y), lim = WALL - r[i];
          if (d > lim) { c[i].x *= lim / d; c[i].y *= lim / d; }
        }
        return worst;
      };
      let worst = 1;
      for (let it = 0; it < 120 && worst > 0.004; it++) worst = relax();
      if (worst <= 0.004) return c.map((p, i) => ({ x: 50 + p.x * 50, y: 50 + p.y * 50, r: r[i] * 50 }));
    }
  }
  const out = [];                                           // fallback: ring
  for (let i = 0; i < n; i++) { const t = (i / n) * Math.PI * 2; out.push({ x: 50 + 30 * Math.cos(t), y: 50 + 30 * Math.sin(t), r: 100 / (n + 2) }); }
  return out;
}

// A card keeps its layout for the whole game: the card you click looks the same in your hand and in the centre.
const layouts = new Map();
function layoutCard(card) {
  const key = card.join(',');
  let l = layouts.get(key);
  if (!l) {
    const circles = packCircles(card.length);
    // random assignment of symbols to the packed spots, each with its own random rotation
    const order = card.slice().sort(() => Math.random() - 0.5);
    l = circles.map((c, i) => ({ sym: order[i], x: c.x, y: c.y, size: c.r * 2 * 1.1, rot: Math.random() * 360 }));
    layouts.set(key, l);
  }
  return l;
}
function precomputeLayouts(cards) {            // spread the work over idle time so clicks are never blocked
  let i = 0;
  const step = () => { if (i < cards.length) { layoutCard(cards[i++]); setTimeout(step, 0); } };
  step();
}

// Keyboard play: every symbol of the own card shows the key that stands for it, numbered from top to bottom.
let symbolOfKey = {};
function labelKeys(card, frag) {
  symbolOfKey = {};
  if (!Settings.get('keys')) return;
  layoutCard(card).slice().sort((a, b) => a.y - b.y).forEach((it, i) => {
    const k = Settings.LABELS[i];
    symbolOfKey[k] = it.sym;
    const b = document.createElement('span');
    b.className = 'key'; b.textContent = k.toUpperCase(); b.style.left = it.x + '%'; b.style.top = it.y + '%';
    frag.appendChild(b);
  });
}
function drawCard(el, card, interactive) {
  if (!card) return el.replaceChildren();              // (collect mode: the next card of the pile is not known yet)
  const frag = document.createDocumentFragment();
  for (const it of layoutCard(card)) {
    const src = G.urls[it.sym];
    const img = ready.get(src) ? ready.get(src).cloneNode() : new Image();
    if (!img.src) img.src = src;
    img.style.cssText = `left:${it.x - it.size / 2}%;top:${it.y - it.size / 2}%;width:${it.size}%;height:${it.size}%;transform:rotate(${it.rot}deg)`;
    img.dataset.sym = it.sym;
    img.draggable = false;
    if (interactive) img.className = 'hit';
    frag.appendChild(img);
  }
  if (interactive) labelKeys(card, frag);
  el.replaceChildren(frag);
}

// ------------------------------------------------------------ game
// a player's colour (and shape in colour-blind mode); in a team game it is the team's
const tintNo = (id) => (G.teams ? G.team[id] : G.ci[id]) ?? 0;
const tint = (id) => Settings.color(tintNo(id));
const badge = (id) => Settings.mark(tintNo(id));
async function onStart(m) {
  const queue = startQueue = [];
  const urls = [];
  for (let i = 0; i < m.n; i++) urls.push(m.images[i] || defaultUrl(i));
  await Promise.all(urls.map(preload));
  if (startQueue !== queue) return;                // we left the room while the pictures were loading
  startQueue = null;
  layouts.clear();
  G = {
    active: true, ci: {}, team: {}, mode: m.mode, teams: m.teams, watch: !!m.watch, pile: m.pile, last: null, serverLast: null, serverSym: null, creator: m.creator, urls, stack: m.stack, total: m.total,
    penaltyMs: m.penaltyMs || 3000, confirmed: 0, pending: [], center: m.center, serverCenter: m.center, serverPile: m.pile, penaltyUntil: 0, lockKind: null, pendingSince: null, recent: [], left: {}, places: {}, names: {}
  };
  m.players.forEach((p, i) => { G.names[p.id] = p.name; G.ci[p.id] = p.ci ?? i; G.team[p.id] = p.team; });
  if (m.resume) {                                  // coming back into a running game: carry on where the server says we are
    G.confirmed = m.resume.played; G.center = G.serverCenter = m.center;
    for (const [id, n] of m.resume.left) G.left[id] = n;
    for (const [id, n] of m.resume.places || []) G.places[id] = n;
    if (m.resume.penaltyMs > 0) G.penaltyUntil = performance.now() + m.resume.penaltyMs;
  }
  me = m.you;
  $('count').hidden = true; $('overlay').hidden = true; $('banner').hidden = true; $('mine').classList.remove('penalty');
  layoutCard(m.center); m.stack.slice(0, 3).forEach(layoutCard);
  document.querySelectorAll('dialog[open]').forEach((d) => d.close());      // (settings opened while waiting)
  $('watchbar').hidden = !G.watch; $('mine').classList.toggle('readonly', G.watch);
  $('label-mine').textContent = 'Your card: click the match';
  if (G.watch) { G.hands = Object.fromEntries(m.hands); renderWatch(); }
  show('game');
  fitCards();
  renderAll();
  setLast(null);
  updateCancelBtn();
  precomputeLayouts(m.stack.slice(3));
  queue.forEach(onMsg);                            // what happened while the pictures were loading
}
const collecting = () => G.mode === 'collect';
const myIndex = () => G.confirmed + G.pending.length;

// Size both cards to use all the space under the top bar: side by side or stacked, whichever gives bigger cards.
function fitCards() {
  const t = $('table'), game = $('game');
  if (!game.classList.contains('active')) return;
  const w = t.clientWidth, h = t.clientHeight;
  const lab = (document.querySelector('.card-wrap .label').offsetHeight || 24) + 6;   // label + gap
  const ring = 16;                                                                   // room for the glow/ring around a card
  const row = Math.min((w - 16 - 2 * ring) / 2, h - lab - ring);
  const col = Math.min(w - ring, (h - 8 - 2 * lab - 2 * ring) / 2);
  const stacked = col > row;
  t.classList.toggle('col', stacked);
  game.style.setProperty('--card', Math.max(80, Math.floor(stacked ? col : row)) + 'px');
}
window.addEventListener('resize', fitCards);
if (window.ResizeObserver) new ResizeObserver(fitCards).observe($('table'));
// who played the centre card, and which symbol matched (a modest ring on that symbol)
function setLast(id, sym) {
  G.last = id;
  const c = id == null ? null : tint(id);
  const center = $('center');
  center.style.boxShadow = c ? `0 0 0 8px ${c}, 0 6px 30px var(--shadow)` : '';
  const l = $('label-center');
  const who = id == null ? '' : badge(id) + (id === me ? 'You' : G.names[id] || 'Someone');
  l.textContent = collecting() ? (who ? `${who} took it` : 'Centre card') + ` · ${G.pile} left` : who ? `${who} played this card` : 'Centre card';
  l.style.color = c && !Settings.get('marks') ? c : '';       // (colour-blind mode: plain text, easier to read)
  if (id != null) { center.classList.remove('pop'); void center.offsetWidth; center.classList.add('pop'); }
  if (c && sym != null && !collecting()) {
    const el = center.querySelector(`img[data-sym="${sym}"]`);
    if (el) el.style.boxShadow = `0 0 0 3px ${c}99`;
  }
  document.querySelectorAll('#hud span').forEach((el) => { if (+el.dataset.id === id) { el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash'); } });
}
function updateCancelBtn() { $('btn-cancel').hidden = !(G && G.active && G.creator === me); }
$('btn-cancel').onclick = () => { if (confirm('Cancel the game for everyone?')) send({ t: 'cancel' }); };
function renderAll() {
  drawCard($('center'), G.center, false);
  renderMine();
  renderHud();
}
// ---- watching: the lower card is the current card of the player we look at (read-only)
let watchedId = null;                    // stays the same when we go back to the lobby and return
function renderWatch() {                 // the list of players; if the one we were looking at is gone, take the next best
  const m = lobby ? lobby.players : [], ids = Object.keys(G.names).map(Number);
  if (!ids.includes(watchedId)) watchedId = ids.find((id) => !m.some((p) => p.id === id && p.bot)) ?? ids[0];
  $('watchsel').replaceChildren(...ids.map((id) => { const o = document.createElement('option'); o.value = id; o.textContent = badge(id) + G.names[id]; return o; }));
  $('watchsel').value = watchedId;
}
function watchPlayer(id) {
  if (!G || !G.watch || !(id in G.names)) return;
  watchedId = id; $('watchsel').value = id;
  renderMine(); renderHud();
}
$('watchsel').onchange = (e) => watchPlayer(+e.target.value);
$('hud').addEventListener('click', (e) => { if (e.target.dataset.id) watchPlayer(+e.target.dataset.id); });      // tapping a name works as well
function renderMine() {
  if (G.watch) {
    const name = G.names[watchedId], place = G.places[watchedId], card = G.hands[watchedId];
    $('label-mine').textContent = `${badge(watchedId)}${name}'s card`;
    if (card) return drawCard($('mine'), card, false);
    const done = document.createElement('div');
    done.className = 'finished'; done.textContent = place ? `${name} finished ${ordinal(place)}!` : '';
    return $('mine').replaceChildren(done);
  }
  const c = G.stack[myIndex()];
  if (c) { drawCard($('mine'), c, true); return; }
  const done = document.createElement('div');
  done.className = 'finished';
  done.textContent = G.places[me] ? `You finished ${ordinal(G.places[me])}! Waiting for the others…` : '';
  $('mine').replaceChildren(done);
}
function renderHud() {
  const hud = $('hud');
  hud.replaceChildren();
  const start = collecting() ? 0 : G.total;
  const countOf = (id) => (id !== me || G.watch ? G.left[id] ?? start : collecting() ? myIndex() : G.stack.length - myIndex());
  const ids = Object.keys(G.names).map(Number);
  if (G.teams) {                                    // the totals of the teams first, then the players team by team
    ids.sort((a, b) => G.team[a] - G.team[b]);
    for (const t of new Set(ids.map((id) => G.team[id]))) {
      const s = document.createElement('span');
      s.className = 'teamsum'; s.style.setProperty('--c', Settings.color(t));
      s.textContent = `${Settings.mark(t)}${teamName(t)}: ${ids.filter((id) => G.team[id] === t).reduce((n, id) => n + countOf(id), 0)}`;
      hud.appendChild(s);
    }
  }
  for (const id of ids) {
    const s = document.createElement('span');
    s.dataset.id = id;
    s.style.setProperty('--c', tint(id));
    s.textContent = `${badge(id)}${G.names[id]}${id === me ? ' (you)' : ''}: ${G.places[id] ? '✓ ' + ordinal(G.places[id]) : countOf(id)}`;
    if (id === me) s.className = 'me';
    if (G.watch) s.className = id === watchedId ? 'watched' : 'watchable';
    hud.appendChild(s);
  }
}

// Instant feedback: the click is applied locally right away and sent to the
// server; the server arbitrates races and we roll back on rejection.
// Touching a card must never select anything: block the long-press menu, selection and the tap's compatibility events.
for (const id of ['mine', 'center']) {
  const el = $(id);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('selectstart', (e) => e.preventDefault());
  el.addEventListener('dragstart', (e) => e.preventDefault());
  el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });   // pointerdown still fires first
}
$('mine').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const sel = window.getSelection && window.getSelection();
  if (sel && sel.rangeCount) sel.removeAllRanges();
  if (!G || !G.active || G.watch) return;
  const t = e.target;
  if (!t.dataset || t.dataset.sym === undefined) return;
  playSymbol(+t.dataset.sym);
});
document.addEventListener('keydown', (e) => {               // keyboard play (⚙ settings)
  if (!G || !G.active || G.watch || !Settings.get('keys') || !$('game').classList.contains('active') || !$('connlost').hidden || document.querySelector('dialog[open]')) return;
  const k = Settings.keyOf(e);
  if (k === null || symbolOfKey[k] === undefined) return;
  e.preventDefault();
  playSymbol(symbolOfKey[k]);
});
function playSymbol(sym) {
  if (performance.now() < G.penaltyUntil) return;
  const idx = myIndex(), card = G.stack[idx];
  if (!card || !G.center) return;                          // (no centre card: the server is about to tell us the next one)
  if (G.center.includes(sym)) {
    Settings.feedback('match');
    if (!G.pending.length) G.pendingSince = performance.now();
    G.pending.push(idx);
    if (collecting()) { G.stack[idx + 1] = G.center; G.center = null; G.pile--; } else G.center = card;
    send({ t: 'play', i: idx, s: sym });
    drawCard($('center'), G.center, false);
    renderMine();
    renderHud();
    setLast(me, sym);
  } else {
    // not a match for the centre card. Was it right a moment ago, before somebody else played over it?
    // (shown instantly; the server makes the real decision and tells us if it disagrees)
    const now = performance.now();
    const faster = card.includes(sym) && G.recent.findLast((e) => e.by !== me && now - e.at <= LATE_WINDOW && e.prev.includes(sym));
    send({ t: 'play', i: idx, s: sym });
    if (faster) showFaster(faster.by); else startLockout('wrong');
  }
}

function onPlay(m) {
  if (!G || !G.active) return;
  const now = performance.now();
  G.recent = G.recent.filter((e) => now - e.at <= 2 * LATE_WINDOW);
  G.recent.push({ prev: G.serverCenter, at: now, by: m.by });      // what the centre card was before this play
  const before = G.serverCenter;
  G.serverCenter = m.card; G.serverPile = m.pile; G.serverLast = m.by; G.serverSym = m.s;
  for (const [id, n] of m.left) G.left[id] = n;
  if (m.place) {
    G.places[m.by] = m.place;
    if (m.by === me) renderMine();
    else showBanner(`${G.names[m.by] || 'Someone'} finished ${ordinal(m.place)}!`, m.by, 2000);
  }
  if (m.by === me) {
    G.confirmed++;
    let shown = G.pending.shift() !== undefined;
    if (collecting()) { G.stack.length = G.confirmed; G.stack.push(before); shown = false; }      // our new card; and only now we know the next centre card
    G.pendingSince = G.pending.length ? performance.now() : null;
    if (!shown) {                          // collect mode, or it had been rolled back (an earlier click on the same card was rejected): show it after all
      G.center = m.card; G.pile = m.pile;
      drawCard($('center'), G.center, false);
      renderMine();
      setLast(me, m.s);
    }
  } else if (!G.pending.length) {
    G.center = m.card; G.pile = m.pile;
    drawCard($('center'), G.center, false);
  }
  if (G.watch) { G.hands[m.by] = m.hand; if (m.by === watchedId) renderMine(); }
  renderHud();
  if (m.by !== me && !G.pending.length) setLast(m.by, m.s);
}
function onProg(m) {                      // somebody left, or the creator changed
  if (!G) return;
  G.creator = m.creator;
  const present = new Set(m.left.map((x) => x[0]));
  for (const id of Object.keys(G.names)) if (!present.has(+id)) { delete G.names[id]; delete G.left[id]; }
  for (const [id, n] of m.left) G.left[id] = n;
  updateCancelBtn();
  if (G.active && G.watch) { renderWatch(); renderMine(); }
  if (G.active) renderHud();
}
function onNewPlayer(m) {                  // somebody joined the running game with a fresh stack
  if (!G || !G.active) return;
  G.names[m.id] = m.name; G.ci[m.id] = m.ci;
  for (const [id, n] of m.left) G.left[id] = n;
  if (G.watch) { G.hands[m.id] = m.hand; renderWatch(); }
  renderHud();
}
function onRej(m) {
  if (!G || !G.active) return;
  if (m.i === G.confirmed && G.pending.length) {   // roll back all optimistic plays
    G.pending = []; G.pendingSince = null;
    G.center = G.serverCenter; G.pile = G.serverPile;
    if (collecting()) G.stack.length = G.confirmed + 1;
    renderAll();
    setLast(G.serverLast, G.serverSym);
  }
  // the server's verdict on a wrong click: use it if our instant guess differed or was missing
  if (m.why === 'late') showFaster(m.by);
  else if (m.why === 'wrong' && (G.lockKind !== 'wrong' || performance.now() >= G.penaltyUntil)) startLockout('wrong');
}
// "X was faster!": a short banner at the top. No penalty and no pause, play simply goes on.
let bannerTimer = 0;
function showFaster(by) { Settings.feedback('faster'); showBanner(`${G.names[by] || 'Someone'} was faster!`, by, 1100); }
function showBanner(text, by, ms) {
  const el = $('banner');
  el.textContent = badge(by) + text;
  el.style.setProperty('--c', tint(by));
  el.hidden = false;
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.hidden = true; }, ms);
}

// Wrong symbol: 3 s lockout, with a short "Wrong symbol!" message for the first two seconds.
const LATE_WINDOW = 1000;
let lockRaf = 0;
function startLockout(kind) {
  Settings.feedback('miss');
  G.penaltyUntil = performance.now() + G.penaltyMs;
  G.lockKind = kind;
  $('mine').classList.add('penalty');
  const ov = $('overlay');
  ov.hidden = false;
  cancelAnimationFrame(lockRaf);
  const tick = () => {
    if (!G) { ov.hidden = true; $('mine').classList.remove('penalty'); return; }
    const left = G.penaltyUntil - performance.now();
    if (left <= 0) { ov.hidden = true; $('mine').classList.remove('penalty'); return; }
    $('pen-msg').textContent = G.penaltyMs - left < 2000 ? 'Wrong symbol!' : '';
    $('pen-num').textContent = Math.ceil(left / 1000);
    lockRaf = requestAnimationFrame(tick);
  };
  tick();
}

// ------------------------------------------------------------ results
const fmtS = (ms) => (ms / 1000).toFixed(2) + ' s';
const fmtT = (ms) => {
  const s = ms / 1000, m = Math.floor(s / 60);
  return m ? `${m}:${(s - m * 60).toFixed(1).padStart(4, '0')} min` : `${s.toFixed(1)} s`;
};
function ranksLabel(v) { return v === 0 ? 'Only one player is left (default)' : v === 1 ? 'The first player finishes' : `The top ${v} players have finished`; }
function ordinal(n) {
  const v = n % 100;
  return n + (['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th');
}
function onEnd(m) {
  if (!G) return;
  G.active = false; G.results = true;
  $('overlay').hidden = true; $('btn-cancel').hidden = true;
  const mine = m.ranking.find((r) => r.id === me), collect = m.mode === 'collect';
  const winTeam = m.teams ? m.teams[0].team : null;                 // (teams come best first)
  const isWinner = (r) => (winTeam === null ? r.id === m.winner : r.team === winTeam);
  const won = !!mine && isWinner(mine);
  const medals = ['🥇', '🥈', '🥉'];
  const w = $('winner');
  w.innerHTML = '<div class="trophy">🏆</div><h2></h2><div class="sub"></div>';
  const best = m.ranking[0];
  w.querySelector('h2').textContent = winTeam !== null ? `${teamName(winTeam)} wins!` : won ? 'You win!' : `${best.name} wins!`;
  w.querySelector('.sub').textContent = (collect ? `Collected ${winTeam !== null ? m.teams[0].cards : best.played} cards in ` : winTeam !== null ? 'Played all cards in ' : 'Emptied the stack in ') + `${fmtT(m.totalMs)} · ${m.cards}-card deck`;
  const place = m.ranking.findIndex((r) => r.id === me) + 1;
  const vs = m.teams && m.teams.map((t) => `${teamName(t.team)}: ${t.cards} ${collect ? 'collected' : 'left'} (${t.players} player${t.players === 1 ? '' : 's'})`).join(' · ');
  $('yourresult').textContent = m.teams ? (won ? 'Your team wins! ' : '') + vs : !mine ? '' : won
    ? `${mine.misses ? mine.misses + (mine.misses > 1 ? ' misses' : ' miss') : 'No misses'}, on average ${fmtS(mine.avgMs)} per card.`
    : collect ? `You finished ${ordinal(place)} with ${mine.played} card${mine.played === 1 ? '' : 's'}.`
    : mine.done ? `You finished ${ordinal(place)}.`
    : `You finished ${ordinal(place)} with ${mine.left} card${mine.left === 1 ? '' : 's'} left.`;

  const names = Object.fromEntries(m.ranking.map((r) => [r.id, r.name]));
  $('matchline').hidden = !m.match;
  if (m.match) $('matchline').textContent = (m.match.over ? `🏁 ${winTeam !== null ? teamName(winTeam) : won ? 'You' : best.name} won the match! ` : `First to ${m.match.to} wins: `) + matchText(m.match, m.teams && lobby ? lobby.teams : 0, names);
  $('btn-again').textContent = m.match && !m.match.over ? 'Next game' : 'Play again';

  const table = $('ranking');
  table.replaceChildren();
  const head = document.createElement('tr');
  const showWins = m.games >= 2;                                   // several games in this room: show the win tally
  for (const h of ['#', 'Player'].concat(collect ? ['Cards'] : ['Left', 'Played'], ['Avg / card', 'Fastest', 'Misses'], showWins ? ['Wins in room'] : [])) { const th = document.createElement('th'); th.textContent = h; head.appendChild(th); }
  table.appendChild(head);
  m.ranking.forEach((r, i) => {
    const tr = document.createElement('tr');
    tr.className = (isWinner(r) ? 'win ' : '') + (r.id === me ? 'you' : '');
    const cells = [m.teams ? 'ABCD'[r.team] : medals[i] || String(i + 1), null].concat(collect ? [r.played] : [r.left, r.played], [r.avgMs == null ? '–' : fmtS(r.avgMs), r.bestMs == null ? '–' : fmtS(r.bestMs), r.misses], showWins ? [r.wins] : []);
    cells.forEach((v, k) => {
      const td = document.createElement('td');
      if (k === 1) {
        const dot = document.createElement('span'); dot.className = 'dot'; dot.style.setProperty('--c', tint(r.id));
        td.append(dot, badge(r.id) + r.name);                      // names are always inserted as text
      } else td.textContent = v;
      tr.appendChild(td);
    });
    table.appendChild(tr);
  });

  const awards = [];
  const fast = m.ranking.filter((r) => r.bestMs != null).sort((a, b) => a.bestMs - b.bestMs)[0];
  if (fast) awards.push(`⚡ Fastest card: ${fast.name} (${fmtS(fast.bestMs)})`);
  const clean = m.ranking.filter((r) => r.misses === 0 && r.played > 0);
  if (clean.length && clean.length < m.ranking.length) awards.push(`🎯 No misses: ${clean.map((r) => r.name).join(', ')}`);
  $('awards').replaceChildren(...awards.map((t) => { const s = document.createElement('span'); s.textContent = t; return s; }));
  show('results');
}
function leaveResults() {
  const l = G && G.pendingLobby; G = null;
  if (l) lobby = l;
  if (lobby) showLobby();
}
$('btn-back').onclick = leaveResults;
$('btn-again').onclick = () => { leaveResults(); send({ t: 'ready', v: true }); };

// ------------------------------------------------------------ boot
// The loading screen can never hang: images and the server connection each have timeouts and retries, we move on after
// MAX_BOOT_MS whatever is still missing (it keeps loading in the background and the Ready button waits for it), and
// if the app has still not started after RELOAD_MS the page reloads itself once, which is what a manual reload does.
const MAX_BOOT_MS = 10000, SLOW_MS = 5000, RELOAD_MS = 15000;
let booted = false;
(async function boot() {
  let n = 0;
  const bump = () => { n++; $('loadbar').style.width = (n / BASE * 100) + '%'; $('loadtext').textContent = `Loading images… ${n}/${BASE}`; };
  setTimeout(() => { if (!booted) { $('loadtext').textContent += ' (taking longer than usual…)'; $('loadreload').hidden = false; } }, SLOW_MS);
  setTimeout(() => {
    if (booted) return;
    try { if (!sessionStorage.getItem('autoReload')) { sessionStorage.setItem('autoReload', '1'); location.reload(); } } catch { }
  }, RELOAD_MS);
  connect();
  api('GET', '/api/config').then((r) => { DECKS = r.decks; STALL_MS = r.connectionTimeoutMs; startPings(); if (r.appName) document.title = r.appName; }).catch(() => { });
  await Promise.race([
    Promise.all([whenConnected(), ...[...Array(BASE).keys()].map((i) => preload(defaultUrl(i)).then(bump))]),
    sleep(MAX_BOOT_MS),
  ]);
  if (token) { try { username = (await api('GET', '/api/me')).username; await loadLibrary(); } catch (e) { token = null; if (e.status === 401) localStorage.removeItem('token'); } }   // (a hiccup of the server or the network is no reason to forget the login)
  renderAuth();
  booted = true;
  try { sessionStorage.removeItem('autoReload'); } catch { }
  $('loadreload').hidden = true;
  if (me == null) show('home');   // (a reload inside a room has already been taken back to it)
})();
$('loadreload').onclick = () => location.reload();
