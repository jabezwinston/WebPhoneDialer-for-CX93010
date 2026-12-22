// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * DTMF synthesis (ITU-T Q.23) for in-band dialing.
 *
 * The CX93010 cannot dial with ATDT and still transmit voice (TX goes mute),
 * and in +VTR duplex there is no DTE→modem DTMF code — so every digit,
 * dialed or in-call, is generated here as audio in the transmit stream.
 */

export const DTMF_FREQS = Object.freeze({
  1: [697, 1209], 2: [697, 1336], 3: [697, 1477], A: [697, 1633],
  4: [770, 1209], 5: [770, 1336], 6: [770, 1477], B: [770, 1633],
  7: [852, 1209], 8: [852, 1336], 9: [852, 1477], C: [852, 1633],
  '*': [941, 1209], 0: [941, 1336], '#': [941, 1477], D: [941, 1633],
});

/** Per-tone amplitude; two tones peak at 0.7 FS (verified to dial). */
const TONE_AMPLITUDE = 0.35;
const RAMP_MS = 3;

/** Characters accepted in a dial string; ',' is a pause. */
export const DIAL_CHARS = /[0-9*#A-D,]/;

/** @param {string} input */
export function sanitizeDialString(input) {
  return [...String(input).toUpperCase()].filter((c) => DIAL_CHARS.test(c)).join('');
}

/**
 * One DTMF digit as float PCM, with short ramps to avoid clicks.
 * @param {string} digit
 * @param {number} ms
 * @param {number} [rate]
 * @returns {Float32Array|null}
 */
export function dtmfTone(digit, ms, rate = 8000) {
  const pair = DTMF_FREQS[String(digit).toUpperCase()];
  if (!pair) return null;
  const n = Math.round((rate * ms) / 1000);
  const ramp = Math.min(Math.round((rate * RAMP_MS) / 1000), n >> 1);
  const out = new Float32Array(n);
  const w1 = (2 * Math.PI * pair[0]) / rate;
  const w2 = (2 * Math.PI * pair[1]) / rate;
  for (let i = 0; i < n; i++) {
    let env = 1;
    if (i < ramp) env = i / ramp;
    else if (i >= n - ramp) env = (n - 1 - i) / ramp;
    out[i] = TONE_AMPLITUDE * env * (Math.sin(w1 * i) + Math.sin(w2 * i));
  }
  return out;
}

/**
 * A whole dial string as one buffer: tone + gap per digit, silence per ','.
 * @param {string} number
 * @param {{toneMs:number, gapMs:number, pauseMs:number, rate?:number}} timing
 */
export function dialSequence(number, { toneMs, gapMs, pauseMs, rate = 8000 }) {
  const parts = [];
  for (const ch of sanitizeDialString(number)) {
    if (ch === ',') {
      parts.push(new Float32Array(Math.round((rate * pauseMs) / 1000)));
      continue;
    }
    parts.push(dtmfTone(ch, toneMs, rate));
    parts.push(new Float32Array(Math.round((rate * gapMs) / 1000)));
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}
