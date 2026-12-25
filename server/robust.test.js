'use strict';
// Things that must not break the server or a running game: hostile messages, forged headers, players who are only watching,
// and the move of an old database.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
process.env.APP_NAME = 'Match 🎮 "Me"';                 // emoji and quotes: neither may end up in a header
process.env.TRUST_PROXY = '1';
process.env.ADMIN_USER = 'boss';
process.env.ADMIN_PASSWORD = 'secret';
const DIR = process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'matchme-rob-'));
// an old "dobble.sqlite" whose server was killed: its data is still in the journal (-wal) only
spawnSync(process.execPath, ['--no-warnings', '-e', `
  const d = new (require('node:sqlite').DatabaseSync)(${JSON.stringify(path.join(DIR, 'dobble.sqlite'))});
  d.exec("PRAGMA journal_mode = WAL; CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT UNIQUE COLLATE NOCASE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL, created INTEGER NOT NULL); INSERT INTO users VALUES (1, 'olduser', 's', 'h', 1)");
  process.kill(process.pid, 'SIGKILL');`]);
const journalSize = fs.statSync(path.join(DIR, 'dobble.sqlite-wal')).size;
const WebSocket = require('ws');
const db = require('./db');
const { server, Room, rooms } = require('./server');
let port;
test.before(async () => { await new Promise((r) => server.listen(0, r)); port = server.address().port; });
test.after(() => { server.closeAllConnections(); server.close(); });

const connect = () => new Promise((res) => { const ws = new WebSocket(`ws://localhost:${port}`); ws.on('open', () => res(ws)); });
const reply = (ws, t) => new Promise((res) => ws.on('message', (r) => { const m = JSON.parse(r); if (m.t === t) res(m); }));

// a room with fake sockets, for driving the room logic directly
const fakeWs = () => ({ readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, terminate() { } });
function roomWith(n) {
  const room = new Room('T' + Math.random()); rooms.set(room.code, room);
  return [room, ...Array.from({ length: n }, (_, i) => { const ws = fakeWs(); room.add(ws, 'P' + (i + 1)); return ws; })];
}
// players 1 and 2 play, the others sit it out
function startWithTwo(room) { room.players[1].ready = true; room.startNow(); }
function deal(room) { clearTimeout(room.timer); room.start(); }

test('an old database is moved together with its journal, so nothing is lost', () => {
  assert.ok(journalSize > 0);                            // (the scenario really is the one described above)
  assert.equal(db.statsOverview().accounts, 1);
  assert.ok(!fs.readdirSync(DIR).some((f) => f.startsWith('dobble.')));
});

test('malformed messages never take the server down', async () => {
  const host = await connect(), joined = reply(host, 'joined');
  host.send('{"t":"create","name":"host"}');
  const { code, you } = await joined;
  const ws = await connect(), failed = reply(ws, 'resumefail'), pong = reply(ws, 'pong');
  for (const m of [null, 1, 'x', [], { t: 'join', code: { toString: 1 } }, { t: 'resume', code, id: you, secret: 'é'.repeat(24) }]) ws.send(JSON.stringify(m));
  await failed;
  ws.send('{"t":"ping"}'); await pong;
  const odd = await connect(), named = reply(odd, 'joined');
  odd.send('{"t":"create","name":{"toString":1}}'); await named;
  assert.equal(rooms.get(code).players[0].name, 'host');
  for (const w of [host, ws, odd]) w.close();
});

test('an app name with emoji and quotes does not break the admin login', async () => {
  const r = await fetch(`http://localhost:${port}/admin`);
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'), 'Basic realm="Match  Me admin"');
});

test('the rate limiter cannot be dodged with a forged X-Forwarded-For', async () => {
  const login = (fwd) => fetch(`http://localhost:${port}/api/login`, { method: 'POST', headers: { 'X-Forwarded-For': fwd }, body: '{"username":"nobody","password":"x"}' }).then((r) => r.status);
  for (let i = 0; i < 20; i++) assert.equal(await login(`9.9.9.${i}, 1.2.3.4`), 400);
  assert.equal(await login('9.9.9.99, 1.2.3.4'), 429);
  assert.equal(await login('1.2.3.4, 5.6.7.8'), 400);           // somebody else behind the same proxy
});

test('somebody who sits a game out does not hold up its countdown when they leave or drop out', () => {
  for (const how of ['remove', 'disconnect']) {
    const [room, , , c] = roomWith(3);
    startWithTwo(room);
    const timer = room.timer;
    room[how](c);
    assert.equal(room.state, 'countdown', how);
    assert.equal(room.timer, timer, how + ': the countdown just goes on');
    clearTimeout(room.timer);
  }
  const [room, , b] = roomWith(3);                              // ... but a player does stop it
  startWithTwo(room); room.disconnect(b);
  assert.equal(room.state, 'lobby');
});

test('the players sitting a game out see who leaves, and the host role goes to somebody who is there', () => {
  const [room, a, b, c, d] = roomWith(4);
  room.players[3].ready = true;
  startWithTwo(room); deal(room);                                // 1, 2 and 4 play, 3 sits it out
  room.disconnect(b);
  c.sent.length = 0;
  room.remove(a);
  assert.equal(room.creator, d.player.id);                       // not 2 (away), not 3 (only watching)
  assert.deepEqual(c.sent.at(-1).players.map((p) => p.id), [2, 3, 4]);
  room.cancel();
});

test('a returning player who sits the running game out is told so', () => {
  const [room, , , c] = roomWith(3), p = c.player;
  startWithTwo(room); deal(room);
  room.disconnect(c);
  const again = fakeWs(); room.resume(again, p);
  const m = again.sent.find((x) => x.t === 'joined');
  assert.equal(m.state, 'playing'); assert.equal(m.sit, true);
  room.cancel();
});

test('the times of a late joiner count from when they joined', () => {
  const [room, , , c] = roomWith(3), p = c.player;
  room.stackSize = 1; room.ranks = 1;
  startWithTwo(room); deal(room);
  room.startedAt -= 60000; for (const q of room.playing) q.startedAt -= 60000;      // the game has been running for a minute
  room.lateJoin(p);
  room.play(p, 0, p.stack[0].find((s) => room.center.includes(s)));
  const end = c.sent.find((m) => m.t === 'end');
  assert.equal(end.winner, p.id);
  assert.ok(end.totalMs < 5000, `${end.totalMs} ms`);
  assert.ok(end.ranking.find((r) => r.id === p.id).avgMs < 5000);
});
