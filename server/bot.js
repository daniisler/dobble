'use strict';
// Computer players ("bots"), added by the room creator. The server runs them: a bot looks at its own card and the centre
// card for a while and then clicks, through the same Room.play() a human click goes through, so it plays by the same rules
// and gets the same penalties. This file holds the settings and the timing; server.js runs the timers.

const MAX_BOTS = 8;
const PRESETS = {
  easy: { ms: 6000, jitter: 2000, err: 10 },
  medium: { ms: 3500, jitter: 1500, err: 5 },
  hard: { ms: 2000, jitter: 750, err: 2 },
};
const LIMITS = { ms: [500, 20000], jitter: [0, 5000], err: [0, 30] };

const MIN_MS = 350;        // nobody reacts faster than this
const REPEAT = 0.35;       // the match is the symbol that was just played (it is still ringed on the centre card)
const REMEMBERED = 0.7;    // the match is a symbol the bot matched itself in its last few plays
const OWN_PLAY = 0.8;      // the bot just played: the centre card is the card it was just looking at
const HASTY = 0.6;         // a wrong click comes quicker than a right one
const CARRY = 0.5;         // up to this share of the time already spent on the own card carries over to a new centre card
const RECENT = 3;          // how many of its own matched symbols a bot "remembers"

// a bot's settings from a message: {ms, jitter, err} as integers in range, or null
function cleanSettings(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (!Number.isInteger(m[k]) || m[k] < lo || m[k] > hi) return null;
    out[k] = m[k];
  }
  return out;
}

// How long (ms) a bot needs to find the match on this pair of cards.
//   s:   the bot's settings {ms, jitter, err}: average time per card and ± random variation, for a card of 8 symbols
//   sit: {perCard, repeat, remembered, ownPlay, mistake, form, spent}
//        spent: ms the bot has already been looking at its own card (a new centre card does not wipe that out completely)
function botDelay(s, sit, rnd = Math.random) {
  let t = s.ms + (rnd() * 2 - 1) * s.jitter;
  t *= Math.sqrt((sit.perCard || 8) / 8);              // more symbols per card take longer to scan
  if (sit.repeat) t *= REPEAT;
  if (sit.remembered) t *= REMEMBERED;
  if (sit.ownPlay) t *= OWN_PLAY;
  if (sit.mistake) t *= HASTY;
  t *= sit.form || 1;
  t -= (sit.spent || 0) * rnd() * CARRY;
  return Math.max(MIN_MS, Math.round(t));
}

// the bot's form wanders a little from look to look: good and bad streaks, between ×0.8 and ×1.25
function nextForm(form, rnd = Math.random) {
  return Math.min(1.25, Math.max(0.8, form * (1 + (rnd() - 0.5) * 0.16)));
}

module.exports = { MAX_BOTS, PRESETS, LIMITS, MIN_MS, RECENT, cleanSettings, botDelay, nextForm };
