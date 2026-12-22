// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Receive jitter buffer at 8 kHz. Audio from the modem arrives in bursty
 * USB reads on the modem's clock; playback runs on the sound card's clock.
 * The buffer prefills to a target depth, re-prefills after an underrun and
 * skips ahead when drift has let it grow past the maximum, so latency
 * stays bounded for calls of any length.
 */
export class JitterBuffer {
  /**
   * @param {{rate?:number, targetMs?:number, maxMs?:number, capacityMs?:number}} [opts]
   */
  constructor({ rate = 8000, targetMs = 60, maxMs = 200, capacityMs = 1000 } = {}) {
    this.rate = rate;
    this.target = Math.round((rate * targetMs) / 1000);
    this.max = Math.round((rate * maxMs) / 1000);
    this.buf = new Float32Array(Math.round((rate * capacityMs) / 1000));
    this.read = 0;
    this.write = 0;
    this.level = 0;
    this.playing = false;
    this.underruns = 0;
    this.skips = 0;
  }

  /** @param {Float32Array} samples */
  push(samples) {
    const cap = this.buf.length;
    for (let i = 0; i < samples.length; i++) {
      this.buf[this.write] = samples[i];
      this.write = this.write + 1 === cap ? 0 : this.write + 1;
      if (this.level < cap) this.level++;
      else this.read = this.read + 1 === cap ? 0 : this.read + 1;
    }
    if (this.level > this.max) {
      // Clock drift (or a stall) built up latency: drop back to target.
      const drop = this.level - this.target;
      this.read = (this.read + drop) % cap;
      this.level -= drop;
      this.skips++;
    }
  }

  /** Next sample for playback (0 while prefilling / underrun). */
  pull() {
    if (!this.playing) {
      if (this.level < this.target) return 0;
      this.playing = true;
    }
    if (this.level === 0) {
      this.playing = false;
      this.underruns++;
      return 0;
    }
    const s = this.buf[this.read];
    this.read = this.read + 1 === this.buf.length ? 0 : this.read + 1;
    this.level--;
    return s;
  }

  get levelMs() {
    return (this.level * 1000) / this.rate;
  }

  reset() {
    this.read = this.write = this.level = 0;
    this.playing = false;
  }
}
