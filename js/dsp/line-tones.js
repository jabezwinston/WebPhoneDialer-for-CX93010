// Copyright (c) 2026 Jabez Winston
// Date : 28-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * What the EPABX plays on the line: ringback, the busy tone, or someone
 * answering, heard in 40 ms frames. Measured on a real EPABX (28-Nov-2026):
 * every tone is 304 Hz, below the 340-500 Hz that ITU-T E.180 allows, so
 * LineMonitor's probes (350-620 Hz) never hear it. Dial tone and ringback
 * pulse 25 times a second, ringback 0.45 s on, 0.28 off, 0.45 on, 2.3 off;
 * the busy tone is steady and square-ish, 0.3 s on, 0.3 off.
 *
 * It also tells whether the busy tone is on now (`busyTone`): the modem's
 * own busy report came twice while someone talked in one call.
 */

const FRAME = 320;   // 40 ms: one whole pulse of the 25 Hz tones
// The tone, its 25 Hz sidebands (pulsing), its third harmonic (the busy tone is square-ish)
const PROBES = [279, 304, 329, 912].map((f) => 2 * Math.cos((2 * Math.PI * f) / 8000));
const TONE_SHARE = 0.5;   // of a frame's power in the probes: tones 0.62-0.89, speech at most 0.2
const TONE_RMS = 60;      // 16-bit units
const STEADY = 0.4;       // sidebands to tone: the busy tone at most 0.18, the pulsing ones from 0.73
const SOUND_RMS = 200;    // a frame of speech (seen 150-1960, half over 425); ringback's gaps 5-40
// The busy tone: steady runs of 4-12 frames (seen 6-7) apart by 3-12 others (seen 7-8);
// at the fourth frame of the second run (about 1 s after the digits).
const RUN_MIN = 4;
const RUN_MAX = 12;
const GAP_MIN = 3;
const GAP_MAX = 12;
const TALK_FRAMES = 10;   // someone answered: speech in 6 of the last 10 frames,
const TALK_MIN = 6;
const PICKED_UP = 80;     // or 3.2 s without a tone once it rang (its gap is 2.3 s)
const RECENT = 25;        // a steady frame in the last second: the busy tone is on

/** The frame's power at one probe (Goertzel; `c` its coefficient), in the units of the frame's energy. */
function probe(x, c) {
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < x.length; i++) {
    const s0 = x[i] + c * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return ((s1 * s1 + s2 * s2 - c * s1 * s2) * 2) / x.length;
}

export class LineTones {
  constructor() {
    this.frame = new Float64Array(FRAME);
    this.reset();
  }

  /** A new call: nothing heard yet. */
  reset() {
    this.n = 0;
    this.frames = 0;
    this.run = 0;          // steady frames in a row
    this.lastRun = 0;
    this.gap = 0;          // other frames since the last steady one
    this.cycles = 0;       // runs and gaps of the busy tone's lengths, in a row
    this.pulses = 0;       // pulsing frames in a row
    this.rang = false;
    this.lastTone = 0;
    this.lastSteady = -RECENT - 1;
    this.talk = [];
    this.said = new Set();
  }

  /** Whether the busy tone (a steady one) is on the line now. */
  get busyTone() {
    return this.frames - this.lastSteady <= RECENT;
  }

  /**
   * The line's sound (8 kHz float, ±1), as it comes.
   * @param {Float32Array} samples
   * @returns {('ringing'|'busy'|'answered')[]} what it heard, each once a call
   */
  push(samples) {
    const heard = [];
    for (let i = 0; i < samples.length; i++) {
      this.frame[this.n++] = samples[i] * 32768;
      if (this.n < FRAME) continue;
      this.n = 0;
      const what = this._next();
      if (what && !this.said.has(what)) {
        this.said.add(what);
        heard.push(what);
      }
    }
    return heard;
  }

  _next() {
    const x = this.frame;
    let energy = 0;
    for (let i = 0; i < FRAME; i++) energy += x[i] * x[i];
    const [low, tone, high, third] = PROBES.map((c) => probe(x, c));
    const loud = Math.sqrt(energy / FRAME);
    const isTone = loud >= TONE_RMS && low + tone + high + third >= TONE_SHARE * energy;
    const steady = isTone && low + high < STEADY * tone;
    const at = this.frames++;
    if (isTone) this.lastTone = at;
    if (steady) this.lastSteady = at;

    this.talk.push(!isTone && loud >= SOUND_RMS);
    if (this.talk.length > TALK_FRAMES) this.talk.shift();

    if (this._busy(steady)) return 'busy';
    this.pulses = isTone && !steady ? this.pulses + 1 : 0;
    if (this.talk.filter(Boolean).length >= TALK_MIN) return 'answered';
    if (this.rang && at - this.lastTone >= PICKED_UP) return 'answered';
    if (this.pulses >= 5) {
      this.rang = true;
      return 'ringing';
    }
    return null;
  }

  // The busy tone's on and off times, counted
  _busy(steady) {
    if (!steady) {
      if (this.run) this.lastRun = this.run;
      this.run = 0;
      this.gap++;
      if (this.gap > GAP_MAX) this.cycles = 0;
      return false;
    }
    if (this.gap) {
      const runFits = this.lastRun >= RUN_MIN && this.lastRun <= RUN_MAX;
      const gapFits = this.gap >= GAP_MIN && this.gap <= GAP_MAX;
      this.cycles = runFits && gapFits ? this.cycles + 1 : 0;
      this.gap = 0;
    }
    this.run++;
    if (this.run > RUN_MAX) this.cycles = 0;   // a tone that doesn't stop
    return this.cycles >= 1 && this.run === RUN_MIN;
  }
}
