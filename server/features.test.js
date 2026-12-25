'use strict';
// The options beyond the normal game: collect mode, teams, best-of-N matches, watching; and the account features:
// a player's own statistics and changing the password.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.APP_NAME = 'MatchMe';
delete process.env.TRUST_PROXY;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'matchme-feat-'));
const WebSocket = require('ws');
const db = require('./db');
const { ORDERS } = require('./deck');
const { server, Room, rooms } = require('./server');
let port;
test.before(async () => { await new Promise((r) => server.listen(0, r)); port = server.address().port; });
test.after(() => { server.closeAllConnections(); server.close(); });

// ---- the room driven directly, with fake sockets
const fakeWs = (user) => ({ readyState: 1, user, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, terminate() { }, all(t) { return this.sent.filter((m) => m.t === t); }, last(t) { return this.all(t).at(-1); } });
function roomWith(n, opts = {}, users = []) {
  const room = new Room('F' + Math.random()); rooms.set(room.code, room);
  const ws = Array.from({ length: n }, (_, i) => { const w = fakeWs(users[i]); room.add(w, 'P' + (i + 1)); return w; });
  Object.assign(room, opts);
  if (room.teams) room.players.forEach((p, i) => { p.team = i % room.teams; });
  return [room, ...ws];
}
const deal = (room) => { room.begin(); clearTimeout(room.timer); if (room.state === 'countdown') room.start(); };
const match = (room, p) => p.stack[p.played].find((s) => room.center.includes(s));
const play = (room, p) => room.play(p, p.played, match(room, p));
const lobbyOf = (room) => room.lobbyMsg();

// ---- real connections
function client() {
  const ws = new WebSocket(`ws://localhost:${port}`), q = [], waiters = [];
  ws.on('message', (r) => { const m = JSON.parse(r), i = waiters.findIndex((w) => w.t === m.t && (!w.f || w.f(m))); if (i >= 0) waiters.splice(i, 1)[0].res(m); else q.push(m); });
  ws.next = (t, f) => { const i = q.findIndex((m) => m.t === t && (!f || f(m))); return i >= 0 ? Promise.resolve(q.splice(i, 1)[0]) : new Promise((res) => waiters.push({ t, f, res })); };
  ws.sendj = (o) => ws.send(JSON.stringify(o));
  ws.sync = async () => { const c = Math.random(); ws.sendj({ t: 'ping', c }); await ws.next('pong', (m) => m.c === c); };      // everything sent before has been handled
  return new Promise((res) => ws.on('open', () => res(ws)));
}
const http = async (method, url, token, body) => {
  const r = await fetch(`http://localhost:${port}${url}`, { method, headers: token ? { Authorization: 'Bearer ' + token } : {}, body: body && JSON.stringify(body) });
  return { status: r.status, ...(await r.json()) };
};

test('collect mode: the player with the match takes the centre card, the most cards win', () => {
  const [room, a, b] = roomWith(2, { mode: 'collect', stackSize: 3 });
  deal(room);
  const A = a.player, B = b.player, start = a.last('start');
  assert.equal(start.mode, 'collect'); assert.equal(start.stack.length, 1); assert.equal(start.pile, 6);
  assert.equal(room.pile.length, 5);
  const taken = room.center, next = room.pile.at(-1);
  play(room, A);
  assert.equal(A.stack[1], taken, 'the centre card is now the own card');
  assert.equal(room.center, next);
  const m = b.last('play');
  assert.deepEqual([m.by, m.card, m.pile, m.left], [A.id, next, 5, [[A.id, 1], [B.id, 0]]]);
  assert.ok(!('place' in m));
  // B was too slow for the card that is gone: no penalty
  const s = B.stack[0].find((x) => taken.includes(x) && !next.includes(x));
  if (s !== undefined) { room.play(B, 0, s); assert.equal(b.last('rej').why, 'late'); }
  // a wrong symbol is penalised as usual
  room.recent = [];
  room.play(B, 0, B.stack[0].find((x) => !room.center.includes(x)));
  assert.equal(b.last('rej').why, 'wrong'); B.penaltyUntil = 0;
  for (const p of [B, B, B, B]) play(room, p);
  assert.equal(room.state, 'playing'); assert.equal(room.pile.length, 0);
  play(room, A);
  const end = a.last('end');
  assert.equal(room.state, 'lobby'); assert.equal(end.winner, B.id); assert.equal(end.mode, 'collect');
  assert.deepEqual(end.ranking.map((r) => [r.id, r.played]), [[B.id, 4], [A.id, 2]]);
  assert.equal(room.wins[B.id], 1);
});

test('collect mode: a draw goes to who reached the number first; a returning player gets the own card back', () => {
  const [room, a, b] = roomWith(2, { mode: 'collect', stackSize: 1 });
  deal(room);
  const A = a.player, B = b.player;
  play(room, B); B.lastPlayAt -= 50;
  room.disconnect(b);
  const again = fakeWs(); room.resume(again, B);
  const s = again.last('start');
  assert.deepEqual([s.resume.played, s.stack.length, s.stack[1], s.pile], [1, 2, B.stack[1], 1]);
  assert.deepEqual(s.center, room.center);
  play(room, A);
  assert.equal(a.last('end').winner, B.id);
});

test('collect mode: how many cards the deck can deal, and joining late with a single card', () => {
  const [room] = roomWith(3, { mode: 'collect' });                       // 57 cards: 3 hands + a pile of 54
  assert.equal(room.maxStack(), 18);
  room.stackSize = 18; deal(room);
  assert.equal(room.state, 'playing'); assert.equal(room.spare.length, 0); assert.equal(room.canLateJoin(), false);
  room.cancel(); assert.equal(room.pile.length, 0);
  room.stackSize = 17; deal(room);                                       // three cards are left over
  const d = fakeWs(); room.add(d, 'late');
  assert.equal(room.canLateJoin(), true);
  room.lateJoin(d.player);
  assert.equal(d.last('start').stack.length, 1); assert.equal(d.last('start').resume.played, 0);
  play(room, d.player);
  assert.equal(d.last('play').left.find(([id]) => id === d.player.id)[1], 1);
  room.cancel();
});

test('teams: the first team whose players have all finished wins, not the first player', () => {
  const [room, a, b, c, d] = roomWith(4, { teams: 2, stackSize: 1, ranks: 1 });          // 1 and 3 against 2 and 4
  deal(room);
  assert.deepEqual(a.last('start').players.map((p) => p.team), [0, 1, 0, 1]);
  play(room, a.player); assert.equal(room.state, 'playing', 'the "top 1" setting does not apply');
  play(room, b.player); assert.equal(room.state, 'playing');
  play(room, d.player);
  const end = c.last('end');
  assert.equal(end.teams[0].team, 1);
  assert.deepEqual(end.teams.map((t) => [t.team, t.players, t.cards]), [[1, 2, 0], [0, 2, 1]]);
  assert.deepEqual(end.ranking.map((r) => r.id), [b.player.id, d.player.id, a.player.id, c.player.id]);
  assert.deepEqual(room.wins, { [b.player.id]: 1, [d.player.id]: 1 });
});

test('teams: when the last unfinished player of a team leaves, the team has finished', () => {
  const [room, a, , c] = roomWith(4, { teams: 2, stackSize: 1 });
  deal(room);
  play(room, a.player);
  room.remove(c);
  assert.equal(a.last('end').teams[0].team, 0);
});

test('teams in collect mode are compared per player, so a bigger team has no advantage', () => {
  const [room, a, b, c] = roomWith(3, { mode: 'collect', teams: 2, stackSize: 2 });      // 1 and 3 against 2; a pile of 6
  deal(room);
  for (const p of [a, c, a, b, b, b]) play(room, p.player);
  assert.deepEqual(a.last('end').teams.map((t) => [t.team, t.cards]), [[1, 3], [0, 3]]);
  assert.equal(a.last('end').winner, b.player.id);
});

test('teams: at least two are needed, newcomers join the smallest one, nobody joins a running team game', () => {
  const [room, a, b] = roomWith(2, { teams: 2 });
  b.player.team = 0;
  a.player.ready = b.player.ready = true; room.checkStart();
  assert.equal(room.state, 'lobby'); assert.equal(a.player.ready, false);
  assert.match(a.last('notice').msg, /at least two teams/);
  const c = fakeWs(); room.add(c, 'new'); assert.equal(c.player.team, 1);
  assert.equal(room.addBot({ ms: 500, jitter: 0, err: 0 }).team, 1);
  deal(room);
  const d = fakeWs(); room.add(d, 'late');
  assert.equal(lobbyOf(room).canLate, false);
  room.cancel();
});

test('a match goes over several games and starts afresh after it is decided', () => {
  const [room, a, b] = roomWith(2, { series: 3, stackSize: 1 });
  const A = a.player, B = b.player;
  const game = (p) => { deal(room); play(room, p); return a.last('end').match; };
  assert.deepEqual(game(A), { to: 2, scores: { [A.id]: 1 }, over: false });
  deal(room); room.cancel();                                              // cancelled games do not count
  assert.deepEqual(lobbyOf(room).match.scores, { [A.id]: 1 });
  assert.equal(game(B).over, false);
  assert.deepEqual(game(A), { to: 2, scores: { [A.id]: 2, [B.id]: 1 }, over: true });
  assert.equal(lobbyOf(room).match.over, true);
  assert.deepEqual(game(B), { to: 2, scores: { [B.id]: 1 }, over: false });
  assert.deepEqual(room.wins, { [A.id]: 2, [B.id]: 2 });                  // the room tally is not affected
});

test('a match between teams counts the wins per team', () => {
  const [room, a, b] = roomWith(2, { series: 5, teams: 2, stackSize: 1 });
  for (const p of [a, b, b]) { deal(room); play(room, p.player); }
  assert.deepEqual(a.last('end').match, { to: 3, scores: { t0: 1, t1: 2 }, over: false });
});

test('somebody sitting out can watch: they see the current card of every player, but none of the cards to come', () => {
  const [room, a, b, c, d] = roomWith(4, { stackSize: 2 });
  a.player.ready = b.player.ready = true; room.startNow(); clearTimeout(room.timer); room.start();
  room.watch(a.player, true); assert.equal(a.player.watch, false, 'a player cannot');
  room.watch(c.player, true);
  const s = c.last('start');
  assert.equal(s.watch, true); assert.deepEqual(s.stack, []); assert.deepEqual(s.players.map((p) => p.id), [a.player.id, b.player.id]);
  assert.equal(lobbyOf(room).players[2].watch, true);
  const A = a.player, B = b.player;
  assert.deepEqual(s.hands, [[A.id, A.stack[0]], [B.id, B.stack[0]]]);
  assert.ok(![A.stack[1], B.stack[1]].some((x) => JSON.stringify(c.sent).includes(JSON.stringify(x))), 'not the next cards');
  play(room, A);
  assert.deepEqual(c.last('play').hand, A.stack[1]);
  assert.equal(c.all('play').length, 1); assert.equal(d.all('play').length, 0, 'the others stay in the lobby');
  for (const w of [a, b]) assert.ok(w.sent.every((m) => !('hand' in m) && !('hands' in m)), 'players never get these');
  assert.ok(!JSON.stringify(a.sent).includes(JSON.stringify(B.stack[0])) && !JSON.stringify(b.sent).includes(JSON.stringify(A.stack[1])));
  room.play(c.player, 0, 0); assert.equal(c.last('rej').t, 'rej'); assert.equal(c.player.misses, 0);
  room.watch(c.player, false);
  play(room, b.player); assert.equal(c.all('play').length, 1);
  room.watch(c.player, true); assert.deepEqual(c.last('start').resume.left, [[a.player.id, 1], [b.player.id, 1]]);
  play(room, a.player);
  assert.equal(c.last('play').hand, null, 'finished: no card');
  assert.ok(c.last('end')); assert.equal(d.last('end'), undefined);
  assert.equal(c.player.watch, false); assert.equal(c.player.sit, false);
  room.watch(c.player, true); assert.equal(c.player.watch, false, 'nothing to watch in the lobby');
});

test('watching collect mode: the card just taken is the new current card; newcomers show up with theirs', () => {
  const [room, a, b, c, d] = roomWith(4, { mode: 'collect', stackSize: 3 });
  a.player.ready = b.player.ready = true; room.startNow(); clearTimeout(room.timer); room.start();
  room.watch(c.player, true);
  const taken = room.center; play(room, a.player);
  assert.deepEqual(c.last('play').hand, taken);
  room.lateJoin(d.player);
  assert.deepEqual(c.last('newplayer').hand, d.player.stack[0]); assert.ok(!('hand' in a.last('newplayer')));
  room.cancel();
});

test('a watcher can still join late', () => {
  const [room, a, b, c] = roomWith(3, { stackSize: 2 });
  a.player.ready = b.player.ready = true; room.startNow(); clearTimeout(room.timer); room.start();
  room.watch(c.player, true); room.lateJoin(c.player);
  assert.equal(c.player.watch, false); assert.equal(c.last('start').watch, undefined); assert.equal(c.last('start').stack.length, 2);
  room.cancel();
});

test('two plays in the same millisecond: who came first is ranked first, not who joined first', (t) => {
  t.mock.method(Date, 'now', () => 1e12);
  const run = (n, opts, order) => { const [room, ...ws] = roomWith(n, opts); deal(room); for (const i of order) play(room, room.players[i - 1]); return ws[0].last('end'); };
  assert.deepEqual(run(3, { stackSize: 1 }, [3, 1]).ranking.map((r) => r.id), [3, 1, 2]);
  assert.equal(run(2, { stackSize: 1, mode: 'collect' }, [2, 1]).winner, 2);
  assert.equal(run(4, { stackSize: 1, mode: 'collect', teams: 2 }, [2, 4, 1, 3]).teams[0].team, 1);
});

test('every deck, mode and team setting: random games always end properly', () => {
  let games = 0;
  for (const q of ORDERS) for (const mode of ['classic', 'collect']) for (const teams of [0, 2, 3, 4]) for (const k of [1, 2, 3, 4, 6]) for (let round = 0; round < 2; round++) {
    if (teams && k < 2) continue;
    const [room, ...ws] = roomWith(k, { q, mode, teams });
    room.stackSize = Math.min(1 + Math.floor(Math.random() * 12), room.maxStack());
    if (room.stackSize < 1) { rooms.delete(room.code); continue; }
    const what = `q=${q} ${mode} teams=${teams} players=${k} cards=${room.stackSize}`;
    deal(room);
    assert.equal(room.state, 'playing', what);
    const dealt = [room.center, ...room.pile, ...room.spare, ...room.players.flatMap((p) => p.stack)];
    assert.equal(dealt.length, room.n, what); assert.equal(new Set(dealt).size, room.n, what);           // every card exactly once
    let leaver = round && k > 2 ? Math.floor(Math.random() * 8) : -1, plays = 0;
    while (room.state === 'playing') {
      assert.ok(plays++ < 1000, what + ' never ends');
      if (leaver-- === 0) { room.remove(room.players.at(-1).ws); continue; }
      const can = room.players.filter((p) => p.stack[p.played]), p = can[Math.floor(Math.random() * can.length)];
      assert.equal(p.stack[p.played].filter((s) => room.center.includes(s)).length, 1, what);              // always exactly one match
      const before = p.played; play(room, p); assert.equal(p.played, before + 1, what);
    }
    const end = ws[0].last('end');
    assert.ok(end && end.ranking.length === room.players.length, what);
    assert.equal(end.ranking[0].id, end.winner, what);
    if (mode === 'collect' && !teams) assert.equal(end.ranking[0].played, Math.max(...end.ranking.map((r) => r.played)), what);
    if (mode === 'classic' && !teams) assert.equal(end.ranking[0].left, 0, what);
    if (teams) assert.equal(end.teams[0].team, end.ranking[0].team, what);
    rooms.delete(room.code); games++;
  }
  assert.ok(games > 500, `${games} games`);
});

test('bots play collect mode and team games to the end', { timeout: 30000 }, async () => {
  const quick = { ms: 500, jitter: 0, err: 0 };
  await Promise.all([{ mode: 'collect', stackSize: 2 }, { mode: 'collect', teams: 2, stackSize: 2 }, { teams: 2, stackSize: 2 }].map(async (opts) => {
    const [room, a] = roomWith(1, opts);
    room.addBot(quick); room.addBot(quick); room.addBot(quick);
    deal(room);
    while (room.state === 'playing') await new Promise((r) => setTimeout(r, 50));
    assert.ok(a.last('end'), JSON.stringify(opts));
    assert.ok(room.players.every((p) => !p.botTimer));
  }));
});

test('only the creator changes the options, only in the lobby, only to valid values', async () => {
  const a = await client(), b = await client();
  a.sendj({ t: 'create', name: 'a' }); const { code } = await a.next('joined');
  b.sendj({ t: 'join', code, name: 'b' }); await b.next('joined');
  const room = rooms.get(code), [A, B] = room.players;
  const state = () => [room.mode, room.teams, room.series];
  b.sendj({ t: 'setmode', v: 'collect' }); b.sendj({ t: 'setteams', v: 2 }); b.sendj({ t: 'setseries', v: 3 }); await b.sync();
  for (const v of [null, 'x', 1, 6, -2, 2.5, '2', {}, [2]]) for (const t of ['setmode', 'setteams', 'setseries']) if (!(t === 'setseries' && v === 1)) a.sendj({ t, v });
  await a.sync();
  assert.deepEqual(state(), ['classic', 0, 1]);
  a.sendj({ t: 'setteam', id: A.id, team: 1 }); await a.sync(); assert.equal(A.team, 0, 'no teams, nothing to switch');
  b.sendj({ t: 'ready', v: true }); await b.sync();
  a.sendj({ t: 'setteams', v: 2 }); a.sendj({ t: 'setmode', v: 'collect' }); a.sendj({ t: 'setseries', v: 3 }); await a.sync();
  assert.deepEqual(state(), ['collect', 2, 3]); assert.deepEqual([A.team, B.team], [0, 1]);
  assert.equal(B.ready, false); assert.match((await b.next('notice')).msg, /changed the teams/);
  b.sendj({ t: 'setteam', id: A.id, team: 1 }); await b.sync(); assert.equal(A.team, 0, 'not somebody else');
  for (const team of [2, -1, 1.5, null, 'x']) b.sendj({ t: 'setteam', id: B.id, team });
  b.sendj({ t: 'setteam', id: B.id, team: 0 }); await b.sync(); assert.equal(B.team, 0);
  b.sendj({ t: 'ready', v: true }); await b.sync();
  a.sendj({ t: 'setteam', id: B.id, team: 1 }); await a.sync(); assert.equal(B.team, 1); assert.equal(B.ready, false);
  room.match.scores.t0 = 1;
  a.sendj({ t: 'setmode', v: 'classic' }); await a.sync(); assert.deepEqual(room.match.scores, {}, 'another game, another match');
  a.sendj({ t: 'ready', v: true }); b.sendj({ t: 'ready', v: true }); await a.next('start');
  a.sendj({ t: 'setmode', v: 'collect' }); a.sendj({ t: 'setteam', id: A.id, team: 1 }); await a.sync();
  assert.equal(room.mode, 'classic'); assert.equal(A.team, 0);
  a.sendj({ t: 'cancel' }); await a.sync(); a.close(); b.close();
});

test('own statistics: wins against people, bots apart, nothing for solo games, gone with the account', async () => {
  const { token } = await http('POST', '/api/register', null, { username: 'stat', password: 'secret1' });
  const other = await http('POST', '/api/register', null, { username: 'stat2', password: 'secret1' });
  const user = db.userForToken(token), user2 = db.userForToken(other.token);
  assert.equal((await http('GET', '/api/stats')).status, 401);
  assert.deepEqual(await http('GET', '/api/stats', token), { status: 200, games: 0, wins: 0, botGames: 0, botWins: 0, cards: 0, misses: 0, bestMs: null, avgMs: null });
  const run = (users, winner, bots = 0) => {
    const [room, ...ws] = roomWith(users.length, { stackSize: 1 }, users);
    for (let i = 0; i < bots; i++) room.addBot({ ms: 20000, jitter: 0, err: 0 });
    deal(room);
    for (const p of room.playing) { p.startedAt -= 2000; p.lastPlayAt -= 2000; }
    play(room, ws[winner].player); assert.equal(room.state, 'lobby');
  };
  run([user, null], 0); run([user, user2], 1); run([user], 0, 1); run([user], 0); run([user, user], 0);     // (the last: alone in two windows)
  const s = await http('GET', '/api/stats', token);
  assert.deepEqual([s.games, s.wins, s.botGames, s.cards], [2, 1, 3, 3]);
  assert.ok(s.bestMs >= 2000 && s.bestMs < 2500 && s.avgMs >= 2000, JSON.stringify(s));
  assert.deepEqual([(await http('GET', '/api/stats', other.token)).games, (await http('GET', '/api/stats', other.token)).wins], [1, 1]);
  await http('POST', '/api/delete-account', token, { password: 'secret1' });
  assert.equal(db.playerStats(user.id).cards, 0);
  assert.equal(db.playerStats(user2.id).games, 1);
});

test('changing the password logs out every device, also those in a room', async () => {
  const reg = await http('POST', '/api/register', null, { username: 'pwuser', password: 'secret1' });
  const phone = await http('POST', '/api/login', null, { username: 'pwuser', password: 'secret1' });
  const bystander = await http('POST', '/api/register', null, { username: 'other', password: 'secret1' });
  const ws = await client(); ws.sendj({ t: 'create', token: phone.token }); const { code, secret, you } = await ws.next('joined');
  const room = rooms.get(code); assert.ok(room.players[0].userId);
  const change = (password, newPassword, token = reg.token) => http('POST', '/api/change-password', token, { password, newPassword });
  assert.equal((await change('secret1', 'newsecret', 'x')).status, 401);
  assert.equal((await change('wrong', 'newsecret')).error, 'Wrong password');
  assert.match((await change('secret1', '123')).error, /6\+/);
  assert.equal((await http('GET', '/api/me', phone.token)).status, 200, 'a failed attempt changes nothing');
  assert.equal((await change('secret1', 'newsecret')).status, 200);
  await ws.next('loggedout');
  for (const t of [reg.token, phone.token]) assert.equal((await http('GET', '/api/me', t)).status, 401);
  assert.equal((await http('GET', '/api/me', bystander.token)).status, 200);
  assert.equal(room.players.length, 1); assert.equal(room.players[0].userId, null);         // still in the room, as a guest
  assert.equal((await http('POST', '/api/login', null, { username: 'pwuser', password: 'secret1' })).status, 400);
  assert.equal((await http('POST', '/api/login', null, { username: 'pwuser', password: 'newsecret' })).status, 200);
  // an old token is not silently turned into a nameless guest, but a seat in a room is kept
  const old = await client(); old.sendj({ t: 'create', token: phone.token }); await old.next('loggedout');
  old.sendj({ t: 'resume', code, id: you, secret, token: phone.token }); assert.equal((await old.next('joined')).resumed, true); await old.next('loggedout');
  ws.close(); old.close();
  const again = (await http('POST', '/api/login', null, { username: 'pwuser', password: 'newsecret' })).token, codes = [];
  for (let i = 0; i < 6; i++) codes.push((await change('guess' + i, 'newsecret', again)).status);
  assert.ok(codes.includes(429), codes.join());
});
