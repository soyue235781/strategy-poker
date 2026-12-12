/*
 * Audio: looping BGM tracks (title / in-game) with crossfade, and chiptune-style
 * sound effects synthesized with WebAudio (no SFX files needed).
 * Browsers block audio until the first user gesture, so everything stays silent until then.
 */
window.GameAudio = (function () {
  'use strict';
  const TRACKS = { title: '/assets/audio/title.mp3', game: '/assets/audio/game.mp3' };
  const BGM_MAX = 0.5; // <audio> volume at 100 % master × 100 % music
  const SFX_MAX = 1.25; // gain on the synth effects at 100 % × 100 %
  const PREF_KEY = 'sp_audio';

  // Volumes 0..1 (0 = off). Older saves had on/off switches only: off → 0.
  let prefs = { master: 0.8, bgm: 0.85, sfx: 0.8 };
  try {
    const saved = JSON.parse(localStorage.getItem(PREF_KEY)) || {};
    for (const k of ['master', 'bgm', 'sfx']) {
      if (typeof saved[k] === 'number' && saved[k] >= 0 && saved[k] <= 1) prefs[k] = saved[k];
      else if (saved[k] === false) prefs[k] = 0;
    }
  } catch (e) { /* defaults */ }
  const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch (e) { /* ignore */ } };

  let unlocked = false;
  let ctx = null;
  let wanted = null;
  const players = {};

  // ---------- BGM ----------
  function player(name) {
    if (!players[name]) {
      const a = new Audio(TRACKS[name]);
      a.loop = true; a.preload = 'auto'; a.volume = 0;
      players[name] = a;
    }
    return players[name];
  }
  // One ticker moves every track's volume toward its target: simple crossfade, no races.
  setInterval(() => {
    for (const name of Object.keys(TRACKS)) {
      const target = unlocked && name === wanted ? BGM_MAX * prefs.master * prefs.bgm : 0;
      if (target === 0 && !players[name]) continue;
      // (step size also covers slider moves: they glide instead of jumping)
      const a = player(name);
      const v = a.volume + Math.sign(target - a.volume) * Math.min(0.025, Math.abs(target - a.volume));
      a.volume = Math.max(0, Math.min(1, v));
      if (target > 0 && a.paused) a.play().catch(() => {});
      if (target === 0 && a.volume === 0 && !a.paused) { a.pause(); a.currentTime = 0; }
    }
  }, 40);

  function setTrack(name) { wanted = TRACKS[name] ? name : null; }

  function unlock() {
    if (unlocked) return;
    unlocked = true;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) ctx = new AC();
  }
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => document.addEventListener(ev, unlock, { capture: true }));

  // ---------- SFX (synth) ----------
  let out = null; // master gain for every effect
  function ready() {
    if (!unlocked || !ctx || prefs.master * prefs.sfx <= 0) return null;
    if (!out) { out = ctx.createGain(); out.connect(ctx.destination); }
    out.gain.value = SFX_MAX * prefs.master * prefs.sfx;
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }
  function tone({ type = 'square', f = 440, f2 = 0, dur = 0.08, vol = 0.12, at = 0 }) {
    const c = ready(); if (!c) return;
    const t = c.currentTime + at;
    const o = c.createOscillator(); const g = c.createGain();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g).connect(out);
    o.start(t); o.stop(t + dur + 0.02);
  }
  let noiseBuf = null;
  function noise({ dur = 0.08, vol = 0.15, at = 0, filter = 'highpass', freq = 2000 }) {
    const c = ready(); if (!c) return;
    if (!noiseBuf) {
      noiseBuf = c.createBuffer(1, c.sampleRate * 0.5, c.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const t = c.currentTime + at;
    const s = c.createBufferSource(); s.buffer = noiseBuf;
    const fl = c.createBiquadFilter(); fl.type = filter; fl.frequency.value = freq;
    const g = c.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    s.connect(fl).connect(g).connect(out);
    s.start(t); s.stop(t + dur + 0.02);
  }
  const arp = (notes, step, opts) => notes.forEach((f, i) => tone(Object.assign({ f, at: i * step }, opts)));

  const sfx = {
    /** card sliding off the deck */
    deal() { noise({ dur: 0.07, vol: 0.12, freq: 3000 }); tone({ type: 'triangle', f: 1400, f2: 700, dur: 0.04, vol: 0.06 }); },
    /** card landing on the table */
    place() { tone({ type: 'square', f: 220, f2: 90, dur: 0.07, vol: 0.12 }); noise({ dur: 0.05, vol: 0.1, filter: 'lowpass', freq: 900 }); },
    /** picking a community card to ban */
    banPick() { tone({ type: 'square', f: 660, f2: 520, dur: 0.05, vol: 0.07 }); },
    /** ban locked in */
    banConfirm() { tone({ type: 'square', f: 330, f2: 140, dur: 0.12, vol: 0.12 }); noise({ dur: 0.06, vol: 0.08, filter: 'lowpass', freq: 1200 }); },
    /** both bans revealed: two quick red stamps */
    banReveal() {
      noise({ dur: 0.07, vol: 0.14, filter: 'lowpass', freq: 1600 }); tone({ type: 'square', f: 196, f2: 98, dur: 0.1, vol: 0.12 });
      noise({ dur: 0.07, vol: 0.14, filter: 'lowpass', freq: 1600, at: 0.14 }); tone({ type: 'square', f: 233, f2: 110, dur: 0.1, vol: 0.12, at: 0.14 });
    },
    round() { arp([523, 659, 784, 1047], 0.07, { dur: 0.1, vol: 0.08 }); },
    final() { arp([392, 523, 659, 784, 1047], 0.08, { dur: 0.12, vol: 0.09 }); },
    win() { arp([523, 659, 784], 0.08, { dur: 0.09, vol: 0.1 }); tone({ f: 1047, dur: 0.35, vol: 0.1, at: 0.24 }); tone({ type: 'triangle', f: 523, dur: 0.35, vol: 0.08, at: 0.24 }); },
    lose() { arp([392, 330, 262], 0.13, { type: 'triangle', dur: 0.14, vol: 0.12 }); tone({ type: 'square', f: 196, f2: 110, dur: 0.4, vol: 0.08, at: 0.39 }); },
    draw() { tone({ f: 440, dur: 0.1, vol: 0.08 }); tone({ f: 440, dur: 0.18, vol: 0.08, at: 0.14 }); },
  };

  /** Run fn at a performance.now() timestamp (or immediately if it already passed). */
  function at(ms, fn) { setTimeout(fn, Math.max(0, ms - performance.now())); }

  // ---------- volume (settings screen) ----------
  const getVolume = (key) => prefs[key];
  function setVolume(key, value) {
    if (!(key in prefs)) return;
    prefs[key] = Math.max(0, Math.min(1, Number(value) || 0));
    savePrefs(); unlock();
    if (out) out.gain.value = SFX_MAX * prefs.master * prefs.sfx;
  }

  return { setTrack, sfx, at, getVolume, setVolume };
})();
