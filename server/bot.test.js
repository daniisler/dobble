'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
// the tests must not depend on a developer's local .env: real environment variables win over it
process.env.APP_NAME = 'MatchMe';
delete process.env.TRUST_PROXY;
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'matchme-bot-'));
const WebSocket = require('ws');
const { server, rooms } = require('./server');
const bots = require('./bot');
test.after(() => { server.closeAllConnections(); server.close(); });

const common = (x, y) => x.find((s) => y.includes(s));
const fixed = (v) => () => v;                     // a "random" source that always returns v

test('bot timing: average ± variation, the smart factors, form and the floor', () => {
  const s = { ms: 4000, jitter: 1000, err: 0 };
  // rnd 0.5: exactly the average; 0 and 1: the ends of the variation
  assert.equal(bots.botDelay(s, { perCard: 8 }, fixed(0.5)), 4000);
  assert.equal(bots.botDelay(s, { perCard: 8 }, fixed(0)), 3000);
  assert.equal(bots.botDelay(s, { perCard: 8 }, fixed(0.999999)), 5000);
  // the symbol that was just played is found much faster; remembered symbols and a known centre card a bit faster
  // (a quarter of ms, at least 0.75 s, plus a random extra of up to 1.5 s that is mostly small)
  assert.equal(bots.botDelay(s, { perCard: 8, repeat: true }, fixed(0)), 1000);
  assert.equal(bots.botDelay(s, { perCard: 8, repeat: true }, fixed(0.5)), 1375);
  assert.equal(bots.botDelay(s, { perCard: 8, repeat: true }, fixed(0.999999)), 2500);
  assert.equal(bots.botDelay({ ms: 2000, jitter: 0, err: 0 }, { repeat: true }, fixed(0)), 750);
  assert.equal(bots.botDelay(s, { perCard: 8, remembered: true }, fixed(0.5)), 2800);
  assert.equal(bots.botDelay(s, { perCard: 8, ownPlay: true }, fixed(0.5)), 3200);
  assert.equal(bots.botDelay(s, { perCard: 8, mistake: true }, fixed(0.5)), 2400);
  // more symbols per card take longer, fewer take less
  assert.ok(bots.botDelay(s, { perCard: 18 }, fixed(0.5)) > 4000);
  assert.ok(bots.botDelay(s, { perCard: 4 }, fixed(0.5)) < 4000);
  // form scales the time; time already spent on the own card partly carries over
  assert.equal(bots.botDelay(s, { perCard: 8, form: 1.25 }, fixed(0.5)), 5000);
  assert.equal(bots.botDelay(s, { perCard: 8, spent: 2000 }, fixed(0.5)), 3500);
  // never faster than a human could react
  assert.equal(bots.botDelay({ ms: 500, jitter: 5000, err: 0 }, { perCard: 3 }, fixed(0)), bots.MIN_MS);
  // form wanders, but stays between ×0.8 and ×1.25
  let f = 1;
  for (let i = 0; i < 1000; i++) { f = bots.nextForm(f, fixed(1)); }
  assert.equal(f, 1.25);
  for (let i = 0; i < 1000; i++) { f = bots.nextForm(f, fixed(0)); }
  assert.equal(f, 0.8);
});

test('the browser offers the same bot presets as the server', () => {
  const app = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const inApp = Function('return ' + /const BOT_PRESETS = (\{.*\});/.exec(app)[1])();
  assert.deepEqual(inApp, bots.PRESETS);
  assert.deepEqual(Object.values(inApp).map((p) => p.ms), [8000, 4500, 3000]);
});

test('bot settings are checked', () => {
  assert.deepEqual(bots.cleanSettings({ ms: 3000, jitter: 500, err: 5, extra: 1 }), { ms: 3000, jitter: 500, err: 5 });
  for (const bad of [null, {}, { ms: 100, jitter: 0, err: 0 }, { ms: 3000, jitter: -1, err: 0 }, { ms: 3000, jitter: 0, err: 50 }, { ms: 1.5, jitter: 0, err: 0 }, { ms: '3000', jitter: 0, err: 0 }])
    assert.equal(bots.cleanSettings(bad), null);
  for (const p of Object.values(bots.PRESETS)) assert.deepEqual(bots.cleanSettings(p), p);
});

function client(port) {
  const ws = new WebSocket(`ws://localhost:${port}`);
  const q = [], waiters = [];
  const matches = (t, m) => (Array.isArray(t) ? t.includes(m.t) : t === m.t);
  ws.on('message', (r) => {
    const m = JSON.parse(r);
    const w = waiters.findIndex((x) => matches(x.t, m) && (!x.f || x.f(m)));
    if (w >= 0) waiters.splice(w, 1)[0].res(m); else q.push(m);
  });
  ws.next = (t, f) => {
    const i = q.findIndex((m) => matches(t, m) && (!f || f(m)));
    if (i >= 0) return Promise.resolve(q.splice(i, 1)[0]);
    return new Promise((res) => waiters.push({ t, f, res }));
  };
  ws.sendj = (o) => ws.send(JSON.stringify(o));
  return new Promise((res) => ws.on('open', () => res(ws)));
}
async function port() {
  if (!server.listening) await new Promise((r) => server.listen(0, r));
  return server.address().port;
}

test('the creator adds, changes and removes bots; they are always ready, never host, and cannot be resumed', async () => {
  const p = await port();
  const a = await client(p), b = await client(p);
  a.sendj({ t: 'create', name: 'Ann' });
  const ja = await a.next('joined'); const code = (await a.next('lobby')).code;
  b.sendj({ t: 'join', code, name: 'Bob' }); await b.next('joined');

  b.sendj({ t: 'addbot' });                                    // not the creator: ignored
  a.sendj({ t: 'ready', v: true });
  await a.next('lobby', (m) => m.players[0].ready);
  a.sendj({ t: 'addbot', ms: 10, jitter: 0, err: 0 });         // invalid settings: a medium bot
  let l = await a.next('lobby', (m) => m.players.length === 3);
  const bot = l.players[2];
  assert.equal(bot.name, '🤖 Bot 1');
  assert.deepEqual(bot.bot, bots.PRESETS.medium);
  assert.equal(bot.ready, true);
  assert.equal(l.players[0].ready, false);                     // adding a bot un-readies the humans
  assert.match((await a.next('notice')).msg, /added a bot/);

  a.sendj({ t: 'setbot', id: bot.id, ms: 2000, jitter: 9000, err: 0 });   // invalid: ignored
  b.sendj({ t: 'setbot', id: bot.id, ms: 2000, jitter: 0, err: 0 });      // not the creator: ignored
  a.sendj({ t: 'setbot', id: ja.you, ms: 2000, jitter: 0, err: 0 });      // not a bot: ignored
  a.sendj({ t: 'setbot', id: bot.id, ms: 2500, jitter: 500, err: 10 });
  l = await a.next('lobby', (m) => m.players[2] && m.players[2].bot.ms !== bots.PRESETS.medium.ms);
  assert.deepEqual(l.players[2].bot, { ms: 2500, jitter: 500, err: 10 });

  // nobody can take a bot's seat, and a bot cannot become host
  const x = await client(p);
  x.sendj({ t: 'resume', code, id: bot.id, secret: rooms.get(code).players[2].secret });
  await x.next('resumefail'); x.close();
  a.sendj({ t: 'host', id: bot.id });
  a.sendj({ t: 'addbot' });
  l = await a.next('lobby', (m) => m.players.length === 4);
  assert.equal(l.creator, ja.you);
  assert.equal(l.players[3].name, '🤖 Bot 2');

  // at most 8 bots
  for (let i = 0; i < 10; i++) a.sendj({ t: 'addbot' });
  await a.next('lobby', (m) => m.players.filter((q) => q.bot).length === bots.MAX_BOTS);
  a.sendj({ t: 'ping', c: 1 }); await a.next('pong');
  assert.equal(rooms.get(code).players.filter((q) => q.bot).length, bots.MAX_BOTS);

  // removing a bot frees its name; when all humans are ready the game would start, but removing un-readies them first
  a.sendj({ t: 'ready', v: true }); b.sendj({ t: 'ready', v: true });
  a.sendj({ t: 'setstack', n: 1 });                            // (un-readies too; make the deck big enough for 10 players)
  await a.next('lobby', (m) => m.stack === 1);
  a.sendj({ t: 'kick', id: bot.id });
  l = await a.next('lobby', (m) => !m.players.some((q) => q.id === bot.id));
  assert.equal(l.state, 'lobby');
  a.sendj({ t: 'addbot' });
  l = await a.next('lobby', (m) => m.players.some((q) => q.name === '🤖 Bot 1'));

  // the last human leaving closes the room, bots or not
  b.sendj({ t: 'leave' }); a.sendj({ t: 'leave' });
  await a.next('lobby', (m) => m.players.length === bots.MAX_BOTS + 1);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(rooms.has(code), false);
  a.close(); b.close();
});

test('a fast bot plays legal cards, can win, and the room keeps going afterwards', async () => {
  const p = await port();
  const a = await client(p);
  a.sendj({ t: 'create', name: 'Ann' });
  const ja = await a.next('joined'); await a.next('lobby');
  a.sendj({ t: 'setstack', n: 3 });
  a.sendj({ t: 'addbot', ms: 500, jitter: 0, err: 0 });
  await a.next('lobby', (m) => m.players.length === 2 && m.stack === 3);
  a.sendj({ t: 'ready', v: true });
  const s = await a.next('start');
  assert.equal(s.players.length, 2);
  const botId = s.players.find((q) => q.id !== ja.you).id;
  let center = s.center;
  for (let i = 0; i < 3; i++) {
    const m = await a.next('play');
    assert.equal(m.by, botId);
    assert.ok(center.includes(m.s) && m.card.includes(m.s));  // a legal play: the symbol is on both cards
    center = m.card;
  }
  const end = await a.next('end');
  assert.equal(end.winner, botId);
  assert.equal(end.ranking[0].name, '🤖 Bot 1');
  const l = await a.next('lobby', (m) => m.games === 1);
  assert.equal(l.players.find((q) => q.id === botId).ready, true);   // still ready for the next game
  a.close();
});

test('the game ends once every human has finished, even with bots still playing', async () => {
  const p = await port();
  const a = await client(p);
  a.sendj({ t: 'create', name: 'Ann' });
  const ja = await a.next('joined'); await a.next('lobby');
  a.sendj({ t: 'setstack', n: 2 });
  a.sendj({ t: 'addbot', ms: 20000, jitter: 0, err: 0 });
  a.sendj({ t: 'addbot', ms: 20000, jitter: 0, err: 0 });
  await a.next('lobby', (m) => m.players.length === 3 && m.stack === 2);
  a.sendj({ t: 'ready', v: true });
  const s = await a.next('start');
  let cur = s.center;
  for (let i = 0; i < 2; i++) {
    a.sendj({ t: 'play', i, s: common(s.stack[i], cur) });
    await a.next('play', (m) => m.by === ja.you);
    cur = s.stack[i];
  }
  const end = await a.next('end');
  assert.equal(end.winner, ja.you);
  assert.deepEqual(end.ranking.map((r) => r.done), [true, false, false]);
  a.close();
});

test('a bot that clicks a wrong symbol gets the penalty and waits it out', async () => {
  const p = await port();
  const a = await client(p);
  a.sendj({ t: 'create', name: 'Ann' });
  await a.next('joined'); const code = (await a.next('lobby')).code;
  a.sendj({ t: 'setpenalty', ms: 2000 });
  a.sendj({ t: 'addbot', ms: 20000, jitter: 0, err: 0 });
  await a.next('lobby', (m) => m.players.length === 2 && m.penaltyMs === 2000);
  a.sendj({ t: 'ready', v: true });
  await a.next('start');
  const room = rooms.get(code), bot = room.players.find((q) => q.bot);
  clearTimeout(bot.botTimer);
  const t0 = Date.now();
  room.botClick(bot, true);                                     // a mistake
  assert.equal(bot.misses, 1);
  assert.equal(bot.played, 0);
  assert.ok(bot.penaltyUntil > t0);
  assert.ok(bot.botTimer, 'the bot looks again');
  assert.ok(bot.botTimer._idleTimeout >= bot.penaltyUntil - t0, 'not before the lockout is over');
  // cancelling the game stops the bots
  a.sendj({ t: 'cancel' });
  await a.next('cancelled');
  assert.equal(bot.botTimer, null);
  a.close();
});
