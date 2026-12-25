'use strict';
// Personal settings (the ⚙ button): sound, vibration, keyboard play and colour-blind mode. They belong to this browser only
// and never change the rules of the game.
const Settings = (() => {
  const DEFAULTS = { sound: true, vibration: true, keys: false, marks: false };
  let on = {};
  try { on = JSON.parse(localStorage.getItem('settings')) || {}; } catch { }
  const get = (k) => (typeof on[k] === 'boolean' ? on[k] : DEFAULTS[k]);         // (only what somebody has changed is stored)
  function set(k, v) { on[k] = !!v; try { localStorage.setItem('settings', JSON.stringify(on)); } catch { } }

  // ---- sound: a few short tones made on the spot (no files to load). Browsers only allow it after a click or key press.
  let audio = null;
  function wake() {
    if (!get('sound')) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    try {
      if (!audio && AC) audio = new AC();
      if (audio && audio.state === 'suspended') audio.resume().catch(() => { });
    } catch { }
  }
  for (const ev of ['click', 'pointerup', 'keydown']) document.addEventListener(ev, wake, true);
  // tones: [frequency in Hz, start in s, length in s, wave form]
  const TONES = {
    match: [[660, 0, 0.07, 'triangle'], [990, 0.06, 0.1, 'triangle']],
    miss: [[150, 0, 0.28, 'square']],
    faster: [[520, 0, 0.09, 'triangle'], [350, 0.09, 0.14, 'triangle']],
  };
  const BUZZ = { match: 25, miss: [90, 50, 90], faster: 60 };        // ms: on, off, on
  function feedback(what) {
    if (get('vibration') && navigator.vibrate) try { navigator.vibrate(BUZZ[what]); } catch { }
    if (!get('sound')) return;
    wake();
    if (!audio || audio.state !== 'running') return;
    for (const [freq, at, len, type] of TONES[what]) {
      const t = audio.currentTime + at, osc = audio.createOscillator(), gain = audio.createGain();
      osc.type = type; osc.frequency.value = freq;
      gain.gain.setValueAtTime(type === 'square' ? 0.06 : 0.16, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + len);
      osc.connect(gain).connect(audio.destination);
      osc.start(t); osc.stop(t + len);
    }
  }

  // ---- colours of players and teams. Colour-blind mode: the Okabe-Ito colours plus a shape for everybody.
  const COLORS = ['#ff4d4d', '#4da3ff', '#3ddc84', '#ffc833', '#c77dff', '#ff8a3d', '#2ee6d6', '#ff6fb5'];
  const SAFE_COLORS = ['#e69f00', '#56b4e9', '#009e73', '#f0e442', '#0072b2', '#d55e00', '#cc79a7', '#999999'];
  const MARKS = ['●', '▲', '■', '◆', '★', '✚', '▼', '♥'];
  const color = (i) => (get('marks') ? SAFE_COLORS : COLORS)[i % COLORS.length];
  const mark = (i) => (get('marks') ? MARKS[i % MARKS.length] + ' ' : '');

  // ---- keyboard play: the key for each symbol of a card (a card has up to 17)
  const LABELS = [...'1234567890qwertyu'];
  function keyOf(e) {                      // the label a key press stands for, or null
    if (e.ctrlKey || e.altKey || e.metaKey || e.repeat) return null;
    const k = String(e.key).toLowerCase();
    if (LABELS.includes(k)) return k;
    const digit = /^Digit(\d)$/.exec(e.code || '');       // e.g. French keyboards need Shift for digits
    return digit ? digit[1] : null;
  }

  // ---- the dialog
  const $ = (id) => document.getElementById(id);
  for (const k of Object.keys(DEFAULTS)) {
    const box = $('set-' + k);
    box.checked = get(k);
    box.onchange = () => { set(k, box.checked); if (box.checked && k === 'sound') { wake(); setTimeout(() => feedback('match'), 80); } else if (box.checked && k === 'vibration') feedback('match'); };
  }
  $('row-vibration').hidden = !navigator.vibrate;          // (iPhones cannot)
  $('settings').onclick = () => $('settingsdlg').showModal();
  for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', (e) => {
    const r = d.getBoundingClientRect(), outside = e.target === d && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    if (outside || e.target.dataset.close !== undefined) d.close();
  });
  return { get, set, feedback, color, mark, LABELS, keyOf };
})();
