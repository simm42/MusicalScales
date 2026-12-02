// Stand-alone metronome on the Tuner page: tempo, beats per bar, tap tempo,
// and a flashing beat light. Uses the same tempo as the Practice page.
// While it plays it can also listen (the microphone) and show the note being played and
// how in tune it is – the nearest note, as there is no music to follow here.

import { Metronome } from '../metronome.js';
import { hold, release } from '../wakelock.js';
import { Meter, fmtCents } from './meter.js';
import { instrumentInfo, detectionRange } from '../instruments.js';
import { freqToMidi, noteName, spellMidi } from '../theory.js';
import { clickMask } from '../practice.js';
import { MicError } from '../audio/mic.js';

/** Listening with the metronome: what counts as a note, and how long to smooth over. */
export const METRO_TUNER = { gate: 0.003, clarityMin: 0.85, smoothSec: 0.15, minFrames: 3 };

/**
 * The nearest note to a pitch heard, for the metronome's tuner: { midi, cents, name }.
 * Named as written for the instrument (a double bass sounds an octave below its music).
 * @param {number} m sounding pitch (fractional MIDI, at the chosen A)
 */
export function nearestNote(m, info) {
  const midi = Math.round(m);
  const written = midi - ((info && info.transpose) || 0);
  return { midi, cents: (m - midi) * 100, name: noteName(spellMidi(written, 'sharp'), { octave: true }) };
}

export class MetronomeCard {
  /**
   * @param {object} o
   * @param {() => string} [o.getInstrument] for the range listened to and the note names
   * @param {() => number} [o.getA4]
   * @param {() => object} [o.getPrec] tolerances for the bar's colours (the practice precision)
   * @param {() => void} [o.beforeListen] stop anything else using the microphone
   */
  constructor({ engine, getBpm, setBpm, getInstrument = () => 'violin', getA4 = () => 440, getPrec = () => ({ fullCents: 10, zeroCents: 40 }), beforeListen = null }) {
    this.engine = engine;
    this.getBpm = getBpm;
    this.setBpm = setBpm;
    this.getInstrument = getInstrument;
    this.getA4 = getA4;
    this.getPrec = getPrec;
    this.beforeListen = beforeListen;
    this.el = {
      bpm: document.getElementById('mBpm'),
      slider: document.getElementById('mSlider'),
      beats: document.getElementById('mBeats'),
      start: document.getElementById('mStart'),
      tap: document.getElementById('mTap'),
      lights: document.getElementById('mLights'),
      listen: document.getElementById('mListen'),
      meter: document.getElementById('mMeter'),
      error: document.getElementById('mError'),
    };
    this.metro = null;
    this.taps = [];
    this.listening = false;
    this.smooth = [];
    this.voicedRun = 0;
    this.meter = this.el.meter ? new Meter(this.el.meter) : null;
    this.onFrames = (fs) => fs.forEach((f) => this.frame(f));
    try { this.el.beats.value = localStorage.getItem('scales.metroBeats') || '4'; } catch { /* ignore */ }
    if (this.el.listen) {
      try { this.el.listen.checked = localStorage.getItem('scales.metroListen') !== '0'; } catch { /* ignore */ }
      this.el.listen.addEventListener('change', () => {
        try { localStorage.setItem('scales.metroListen', this.el.listen.checked ? '1' : '0'); } catch { /* ignore */ }
        if (!this.running) return;
        // inside the tap (iOS)
        if (this.el.listen.checked) { this.engine.unlock('play-and-record'); this.listen(); } else this.stopListening(true);
      });
    }
    this.refresh();
    const changeBpm = (v) => {
      const bpm = Math.min(240, Math.max(30, Math.round(Number(v) || 60)));
      this.setBpm(bpm);
      this.refresh();
      if (this.running) this.restart();
    };
    this.el.bpm.addEventListener('change', () => changeBpm(this.el.bpm.value));
    this.el.slider.addEventListener('input', () => { this.el.bpm.value = this.el.slider.value; });
    this.el.slider.addEventListener('change', () => changeBpm(this.el.slider.value));
    this.el.beats.addEventListener('change', () => {
      try { localStorage.setItem('scales.metroBeats', this.el.beats.value); } catch { /* ignore */ }
      this.drawLights();
      if (this.running) this.restart();
    });
    this.el.start.addEventListener('click', () => (this.running ? this.stop() : this.start()));
    this.el.tap.addEventListener('click', () => this.tap());
    this.drawLights();
  }

  get running() { return !!(this.metro && this.metro.running); }
  get beats() { return Number(this.el.beats.value) || 4; }
  get wantsListen() { return !!(this.el.listen && this.el.listen.checked); }

  refresh() {
    const bpm = this.getBpm();
    this.el.bpm.value = bpm;
    this.el.slider.value = bpm;
  }

  drawLights() {
    this.el.lights.innerHTML = '';
    for (let k = 0; k < Math.max(1, this.beats); k++) {
      const d = document.createElement('span');
      d.className = 'm-light' + (k === 0 && this.beats > 1 ? ' accent' : '');
      this.el.lights.appendChild(d);
    }
  }

  async start() {
    // inside the tap (iOS), and keep a media session so the clicks are heard with the silent switch on
    this.engine.unlock(this.wantsListen ? 'play-and-record' : 'playback');
    this.engine.holdMediaSession(true);
    hold('metronome');
    this.el.start.textContent = '■ Stop';
    this.el.start.classList.add('primary');
    this.startedAt = performance.now();
    const listening = this.wantsListen ? this.listen() : null; // starts the audio inside the tap
    const ctx = await this.engine.ensureContext();
    if (!this.el.start.classList.contains('primary')) return; // stopped meanwhile
    if (!this.metro || this.metro.ctx !== ctx) this.metro = new Metronome(ctx);
    this.restart();
    await listening;
  }

  /** Listen through the microphone and show the note being played. */
  async listen() {
    if (this.beforeListen) this.beforeListen();
    if (this.el.error) this.el.error.hidden = true;
    const inst = this.getInstrument();
    const { minFreq, maxFreq } = inst === 'voice' ? { minFreq: 60, maxFreq: 1400 } : detectionRange(inst, this.getA4());
    this.listening = true;
    this.smooth = [];
    this.voicedRun = 0;
    if (this.meter) { this.el.meter.hidden = false; this.meter.refreshPalette(); this.meter.clear('Play a note'); }
    try {
      const ctx = await this.engine.start({ source: 'mic', minFreq, maxFreq, onFrames: this.onFrames });
      if (!ctx) { this.listening = false; return; } // stopped while starting
    } catch (e) {
      this.listening = false;
      if (this.el.meter) this.el.meter.hidden = true;
      if (this.el.error) {
        this.el.error.textContent = `The metronome is playing, but the note can't be shown: ${e instanceof MicError ? e.message : e.message || e}`;
        this.el.error.hidden = false;
      }
    }
  }

  /** Stop listening – the metronome goes on. `own`: stop the microphone too (else something else has taken it). */
  stopListening(own = false) {
    if (!this.listening) return;
    this.listening = false;
    if (own && this.engine.onFrames === this.onFrames) this.engine.stop();
    if (this.meter) this.meter.clear('');
    if (this.el.meter) this.el.meter.hidden = true;
  }

  restart() {
    const lights = this.el.lights.children;
    this.metro.start(this.getBpm(), {
      countIn: 0,
      beatsPerBar: this.beats,
      onBeat: (k) => {
        for (const l of lights) l.classList.remove('on');
        const l = lights[k % lights.length];
        if (l) { l.classList.add('on'); setTimeout(() => l.classList.remove('on'), 120); }
      },
    });
    // frames that may hold a click are not taken for a note
    const win = this.engine.windowSize && this.metro.ctx ? this.engine.windowSize / this.metro.ctx.sampleRate : 0.085;
    this.masked = clickMask(this.metro.t0, this.metro.spb, win);
  }

  stop() {
    if (this.metro) this.metro.stop();
    this.stopListening(true);
    if (this.el.error) this.el.error.hidden = true;
    release('metronome');
    this.engine.holdMediaSession(false);
    this.el.start.textContent = '▶ Start metronome';
    this.el.start.classList.remove('primary');
  }

  /** One pitch frame from the microphone: the nearest note and how in tune it is. */
  frame(f) {
    if (!this.listening || !this.meter) return;
    if (this.masked && this.masked(f.t)) return; // a click: keep what is shown
    const voiced = f.rms > METRO_TUNER.gate && f.freq > 0 && f.clarity >= METRO_TUNER.clarityMin;
    if (!voiced) { this.smooth = []; this.voicedRun = 0; this.meter.clear('Play a note'); return; }
    const heard = freqToMidi(f.freq, this.getA4());
    // a new note: start again (don't average it with the last one, and wait for it to last)
    const last = this.smooth.length ? this.smooth[this.smooth.length - 1].m : null;
    if (last != null && Math.abs(heard - last) > 0.75) { this.smooth = []; this.voicedRun = 0; }
    this.voicedRun++;
    this.smooth.push({ t: f.t, m: heard });
    while (this.smooth.length && f.t - this.smooth[0].t > METRO_TUNER.smoothSec) this.smooth.shift();
    if (this.voicedRun < METRO_TUNER.minFrames) return; // not a blip
    const m = this.smooth.reduce((a, x) => a + x.m, 0) / this.smooth.length;
    const n = nearestNote(m, instrumentInfo(this.getInstrument()));
    this.meter.setBar(0, n.cents, this.getPrec());
    this.meter.setReadout(n.name, fmtCents(n.cents), '');
  }

  tap() {
    const now = performance.now();
    this.taps = this.taps.filter((t) => now - t < 3000);
    this.taps.push(now);
    if (this.taps.length >= 3) {
      const gaps = this.taps.slice(1).map((t, k) => t - this.taps[k]);
      const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const bpm = Math.min(240, Math.max(30, Math.round(60000 / avg)));
      this.setBpm(bpm);
      this.refresh();
      if (this.running) this.restart();
    }
  }
}
