// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Local UI sounds: keypad feedback and the incoming-call ringer.
 * They play on the shared AudioContext, never into the line.
 */

import { DTMF_FREQS } from '../dsp/dtmf.js';

/** Ring cadence 0.4 on · 0.2 off · 0.4 on · 2.0 off. */
const RING_BURSTS = [[0, 0.4], [0.6, 0.4]];
const RING_PERIOD_MS = 3000;
/** Electronic ringer: two pitches alternating at 16 Hz. */
const RING_PITCH = [880, 1100];
const WARBLE = 1 / 32;

export class Tones {
  /** @param {() => AudioContext} getContext */
  constructor(getContext) {
    this.getContext = getContext;
    this._ringTimer = 0;
    this._ringNodes = [];
  }

  /**
   * Short DTMF blip for key presses while idle.
   * @param {string} digit @param {number} volume 0–1
   */
  key(digit, volume = 0.5) {
    const pair = DTMF_FREQS[digit];
    const ctx = this._ctx();
    if (!pair || !ctx || volume <= 0) return;
    const t = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.12 * volume, t + 0.005);
    g.gain.setValueAtTime(0.12 * volume, t + 0.1);
    g.gain.linearRampToValueAtTime(0, t + 0.12);
    g.connect(ctx.destination);
    for (const f of pair) {
      const o = ctx.createOscillator();
      o.frequency.value = f;
      o.connect(g);
      o.start(t);
      o.stop(t + 0.13);
    }
  }

  /** @param {number} volume 0–1 */
  startRing(volume = 0.6) {
    if (this._ringTimer) return;
    const cycle = () => this._ringCycle(volume);
    cycle();
    this._ringTimer = setInterval(cycle, RING_PERIOD_MS);
  }

  stopRing() {
    clearInterval(this._ringTimer);
    this._ringTimer = 0;
    for (const n of this._ringNodes) {
      try { n.stop(); } catch { /* already stopped */ }
    }
    this._ringNodes = [];
  }

  _ringCycle(volume) {
    const ctx = this._ctx();
    if (!ctx || volume <= 0) return;
    const t0 = ctx.currentTime + 0.02;
    const level = 0.18 * volume;
    this._ringNodes = [];
    for (const [start, dur] of RING_BURSTS) {
      const t = t0 + start;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(level, t + 0.01);
      g.gain.setValueAtTime(level, t + dur - 0.02);
      g.gain.linearRampToValueAtTime(0, t + dur);
      g.connect(ctx.destination);
      const o = ctx.createOscillator();
      o.type = 'triangle';
      for (let k = 0, s = t; s < t + dur; k++, s += WARBLE) o.frequency.setValueAtTime(RING_PITCH[k & 1], s);
      o.connect(g);
      o.start(t);
      o.stop(t + dur + 0.01);
      this._ringNodes.push(o);
    }
  }

  _ctx() {
    const ctx = this.getContext();
    if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
}
