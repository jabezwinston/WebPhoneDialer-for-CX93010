// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Acoustic echo cancellation at 8 kHz. Worklet-safe.
 *
 * The primary implementation is wasm/aec.c compiled to WebAssembly; the
 * JavaScript class below is the same algorithm (see aec.c for the design
 * notes), used when the .wasm cannot be loaded.
 */

const MIN_TAPS = 64;
const MAX_TAPS = 2048;
const CHECK_EVERY = 64;
const FAR_ACTIVE = 1e-6;
const NLP_GAIN = 0.25;
const FAST = 0.98;
const MID = 0.998;
const SLOW = 0.9998;

export const AEC_DEFAULTS = Object.freeze({ taps: 1024, mu: 0.3, nlp: true });

/**
 * @typedef {object} EchoCanceller
 * @property {'wasm'|'js'} engine
 * @property {(ref: Float32Array, mic: Float32Array, out: Float32Array, n: number) => void} process
 * @property {() => void} reset
 * @property {() => number} erleDb long-term echo return loss enhancement
 * @property {() => boolean} doubleTalk near-end speech over converged echo
 */

/**
 * Two-path NLMS — see wasm/aec.c for the design.
 * @implements {EchoCanceller}
 */
export class JsEchoCanceller {
  constructor({ taps = AEC_DEFAULTS.taps, mu = AEC_DEFAULTS.mu, nlp = AEC_DEFAULTS.nlp } = {}) {
    this.engine = 'js';
    const L = Math.max(MIN_TAPS, Math.min(MAX_TAPS, Math.floor(taps)));
    this.L = L;
    this.mu = mu;
    this.delta = L * 1e-4;
    this.nlp = nlp;
    this.wf = new Float32Array(L);
    this.wb = new Float32Array(L);
    this.x = new Float32Array(2 * L);
    this.reset();
  }

  reset() {
    this.wf.fill(0);
    this.wb.fill(0);
    this.x.fill(0);
    this.pos = 0;
    this.sinceRecompute = 0;
    this.check = 0;
    this.gain = 1;
    this.pdFast = this.peFast = 0;
    this.pdMid = this.pfMid = this.pbMid = 0;
    this.pdSlow = this.pfSlow = 0;
    this.xpow = 0;
  }

  process(ref, mic, out, n) {
    const { L, wf, wb, x, mu, delta } = this;
    for (let i = 0; i < n; i++) {
      const xn = ref[i];
      const d = mic[i];

      this.pos = this.pos === 0 ? L - 1 : this.pos - 1;
      const pos = this.pos;
      const old = x[pos];
      this.xpow += xn * xn - old * old;
      x[pos] = xn;
      x[pos + L] = xn;
      if (++this.sinceRecompute >= L) {
        let s = 0;
        for (let k = 0; k < L; k++) s += x[pos + k] * x[pos + k];
        this.xpow = s;
        this.sinceRecompute = 0;
      }
      if (this.xpow < 0) this.xpow = 0;

      let yf = 0;
      let yb = 0;
      for (let k = 0; k < L; k++) {
        const xv = x[pos + k];
        yf += wf[k] * xv;
        yb += wb[k] * xv;
      }
      const ef = d - yf;
      const eb = d - yb;
      const d2 = d * d;
      const f2 = ef * ef;
      const b2 = eb * eb;

      this.pdFast = FAST * this.pdFast + (1 - FAST) * d2;
      this.peFast = FAST * this.peFast + (1 - FAST) * f2;
      this.pdMid = MID * this.pdMid + (1 - MID) * d2;
      this.pfMid = MID * this.pfMid + (1 - MID) * f2;
      this.pbMid = MID * this.pbMid + (1 - MID) * b2;

      const farActive = this.xpow / L > FAR_ACTIVE;

      if (farActive) {
        const g = (mu * eb) / (this.xpow + delta);
        for (let k = 0; k < L; k++) wb[k] += g * x[pos + k];
        this.pdSlow = SLOW * this.pdSlow + (1 - SLOW) * d2;
        this.pfSlow = SLOW * this.pfSlow + (1 - SLOW) * f2;
      }

      if (++this.check === CHECK_EVERY) {
        this.check = 0;
        if (farActive && this.pbMid < 0.6 * this.pfMid && this.pbMid < 0.5 * this.pdMid) {
          wf.set(wb);
          this.pfMid = this.pbMid;
        } else if (this.pfMid > 2 * this.pdMid && this.pdMid > 1e-9) {
          wf.fill(0);
          this.pfMid = this.pdMid;
        }
      }

      const target = this.nlp && farActive && this.pdFast > 4 * this.peFast ? NLP_GAIN : 1;
      this.gain += (target < this.gain ? 0.05 : 0.002) * (target - this.gain);

      out[i] = ef * this.gain;
    }
  }

  erleDb() {
    return erle(this.pdSlow, this.pfSlow);
  }

  doubleTalk() {
    return this.pdSlow > 4 * this.pfSlow && this.peFast > 0.5 * this.pdFast && this.pdFast > 1e-7;
  }
}

/** @implements {EchoCanceller} */
export class WasmEchoCanceller {
  /**
   * Instantiates synchronously — fine off the main thread (worklet, Node).
   * @param {BufferSource|WebAssembly.Module} wasm
   */
  constructor(wasm, { taps = AEC_DEFAULTS.taps, mu = AEC_DEFAULTS.mu, nlp = AEC_DEFAULTS.nlp } = {}) {
    this.engine = 'wasm';
    const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
    const { exports } = new WebAssembly.Instance(module, {});
    this.ex = exports;
    this.taps = exports.aec_init(taps, mu, nlp ? 1 : 0);
    this.ioMax = exports.aec_io_max();
    const mem = /** @type {WebAssembly.Memory} */ (exports.memory).buffer;
    this.ref = new Float32Array(mem, exports.aec_ref(), this.ioMax);
    this.mic = new Float32Array(mem, exports.aec_mic(), this.ioMax);
    this.out = new Float32Array(mem, exports.aec_out(), this.ioMax);
  }

  process(ref, mic, out, n) {
    for (let off = 0; off < n; off += this.ioMax) {
      const len = Math.min(this.ioMax, n - off);
      this.ref.set(ref.subarray(off, off + len));
      this.mic.set(mic.subarray(off, off + len));
      this.ex.aec_process(len);
      out.set(this.out.subarray(0, len), off);
    }
  }

  reset() {
    this.ex.aec_reset();
  }

  erleDb() {
    return erle(this.ex.aec_pd(), this.ex.aec_pe());
  }

  doubleTalk() {
    return this.ex.aec_dt() !== 0;
  }
}

function erle(pd, pe) {
  if (pd < 1e-9) return 0;
  return 10 * Math.log10(pd / Math.max(pe, 1e-12));
}

/**
 * WASM when possible, JavaScript otherwise.
 * @param {BufferSource|WebAssembly.Module|null} wasm
 * @param {{taps?:number, mu?:number, nlp?:boolean}} [opts]
 * @returns {EchoCanceller}
 */
export function createEchoCanceller(wasm, opts) {
  if (wasm && typeof WebAssembly !== 'undefined') {
    try {
      return new WasmEchoCanceller(wasm, opts);
    } catch { /* fall back */ }
  }
  return new JsEchoCanceller(opts);
}
