// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * G.711 Mu-law codec (ITU-T). Worklet-safe: no DOM, no globals.
 */

const BIAS = 0x84;
const CLIP = 32635;

/**
 * @param {number} sample signed 16-bit
 * @returns {number} Mu-law byte
 */
export function linearToUlaw(sample) {
  const sign = sample < 0 ? 0x80 : 0;
  let s = sign ? -sample : sample;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

/**
 * @param {number} byte Mu-law byte
 * @returns {number} signed 16-bit
 */
export function ulawToLinear(byte) {
  const u = ~byte & 0xff;
  const exponent = (u >> 4) & 0x07;
  const mantissa = u & 0x0f;
  const s = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return u & 0x80 ? -s : s;
}

const DECODE = new Float32Array(256);
for (let i = 0; i < 256; i++) DECODE[i] = ulawToLinear(i) / 32768;

const ENCODE = new Uint8Array(65536);
for (let i = 0; i < 65536; i++) ENCODE[i] = linearToUlaw(i - 32768);

/** Mu-law byte for digital silence. */
export const ULAW_SILENCE = 0xff;

/**
 * Float [-1, 1] → Mu-law.
 * @param {Float32Array} pcm
 * @param {Uint8Array} [out]
 */
export function encodeUlaw(pcm, out = new Uint8Array(pcm.length)) {
  for (let i = 0; i < pcm.length; i++) {
    let s = pcm[i];
    s = s < -1 ? -1 : s > 1 ? 1 : s;
    out[i] = ENCODE[((s * 32767) | 0) + 32768];
  }
  return out;
}

/**
 * Mu-law → float [-1, 1].
 * @param {Uint8Array} bytes
 * @param {Float32Array} [out]
 */
export function decodeUlaw(bytes, out = new Float32Array(bytes.length)) {
  for (let i = 0; i < bytes.length; i++) out[i] = DECODE[bytes[i]];
  return out;
}
