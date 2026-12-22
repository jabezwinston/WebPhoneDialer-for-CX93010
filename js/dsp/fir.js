// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Polyphase FIR resampling between the AudioContext rate and the modem's
 * 8 kHz, by an integer factor (6 for 48 kHz). Worklet-safe.
 *
 * One Kaiser-windowed low-pass serves both directions: the decimator uses
 * it as the anti-alias filter, the interpolator as the image-reject filter.
 */

/** Zeroth-order modified Bessel function of the first kind. */
function besselI0(x) {
  let sum = 1;
  let term = 1;
  const q = (x * x) / 4;
  for (let k = 1; k < 50; k++) {
    term *= q / (k * k);
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

/**
 * Linear-phase low-pass, unity DC gain.
 * @param {number} taps
 * @param {number} cutoffHz -6 dB point
 * @param {number} rate
 * @param {number} beta Kaiser β (7 ≈ 72 dB stop-band)
 */
export function kaiserLowpass(taps, cutoffHz, rate, beta) {
  const h = new Float64Array(taps);
  const fc = cutoffHz / rate;
  const mid = (taps - 1) / 2;
  const i0b = besselI0(beta);
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const t = n - mid;
    const sinc = t === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * t) / (Math.PI * t);
    const r = (2 * n) / (taps - 1) - 1;
    const win = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    h[n] = sinc * win;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

/** Defaults: passband to ~3.3 kHz, ≥72 dB rejection from ~4.07 kHz. */
export const RESAMPLER_TAPS = 288;
export const RESAMPLER_CUTOFF = 3700;
export const RESAMPLER_BETA = 7;

function designFor(factor, rate) {
  const taps = Math.ceil(RESAMPLER_TAPS / factor) * factor;
  return kaiserLowpass(taps, RESAMPLER_CUTOFF, rate, RESAMPLER_BETA);
}

/** High rate → 8 kHz. */
export class Decimator {
  /** @param {number} factor @param {number} highRate */
  constructor(factor, highRate) {
    this.factor = factor;
    const h = designFor(factor, highRate);
    this.n = h.length;
    this.h = Float32Array.from(h);
    this.hist = new Float32Array(this.n * 2);
    this.pos = 0;
    this.phase = 0;
  }

  /**
   * @param {Float32Array} input high-rate samples
   * @param {Float32Array} output receives up to ceil(input.length / factor)
   * @returns {number} samples written
   */
  process(input, output) {
    const { n, h, hist, factor } = this;
    let w = 0;
    for (let i = 0; i < input.length; i++) {
      hist[this.pos] = hist[this.pos + n] = input[i];
      this.pos = this.pos + 1 === n ? 0 : this.pos + 1;
      if (++this.phase === factor) {
        this.phase = 0;
        // Window [pos, pos+n) is oldest→newest; h is symmetric.
        let acc = 0;
        const base = this.pos;
        for (let k = 0; k < n; k++) acc += h[k] * hist[base + k];
        output[w++] = acc;
      }
    }
    return w;
  }
}

/** 8 kHz → high rate. */
export class Interpolator {
  /** @param {number} factor @param {number} highRate */
  constructor(factor, highRate) {
    this.factor = factor;
    const h = designFor(factor, highRate);
    const m = h.length / factor;
    this.m = m;
    // sub[p][i] multiplies hist[pos + i] (oldest→newest), gain × factor.
    this.sub = [];
    for (let p = 0; p < factor; p++) {
      const s = new Float32Array(m);
      for (let j = 0; j < m; j++) s[m - 1 - j] = factor * h[p + factor * j];
      this.sub.push(s);
    }
    this.hist = new Float32Array(m * 2);
    this.pos = 0;
    this.phase = 0;
  }

  /**
   * Fill `output`, pulling a new 8 kHz sample every `factor` outputs.
   * @param {Float32Array} output
   * @param {() => number} pull
   */
  process(output, pull) {
    const { m, hist, factor, sub } = this;
    for (let i = 0; i < output.length; i++) {
      if (this.phase === 0) {
        const x = pull();
        hist[this.pos] = hist[this.pos + m] = x;
        this.pos = this.pos + 1 === m ? 0 : this.pos + 1;
      }
      const s = sub[this.phase];
      let acc = 0;
      const base = this.pos;
      for (let k = 0; k < m; k++) acc += s[k] * hist[base + k];
      output[i] = acc;
      if (++this.phase === factor) this.phase = 0;
    }
  }
}
