// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Watches received line audio (8 kHz float) for two things the modem
 * cannot report on an EPABX extension:
 *
 * 1. Dead line → remote hangup. The far end hanging up produces no busy
 *    tone, CPC break or <DLE> event there; the line just goes quiet
 *    (~150 RMS16 vs 500–1500 for speech). Once real audio has been heard,
 *    a sustained stretch below the dead threshold counts as a hangup.
 *    Thresholds and the 1 s window are the hardware-verified values.
 *
 * 2. Call progress after in-band dialing — ringback, busy, answer — from
 *    32 ms frames classified as silence / tone / speech with Goertzel
 *    filters at the common call-progress and DTMF frequencies. Cadence
 *    rules are deliberately loose; this only drives the display, plus
 *    ending a call that is busy before it is answered.
 */

const RATE = 8000;
const FRAME = 256;                  // 32 ms
const FRAME_MS = (FRAME * 1000) / RATE;
const WINDOW = RATE;                // 1 s dead-line window

export const RX_SPEECH_RMS = 350 / 32768;
export const RX_DEAD_RMS = 250 / 32768;

const SILENCE_RMS = 120 / 32768;
const TONE_MIN_RMS = 200 / 32768;
const TONE_RATIO = 0.6;
const SPEECH_MAX_RATIO = 0.35;

const PROGRESS_FREQS = [350, 375, 400, 425, 440, 450, 480, 620];
const DTMF_FREQS = [697, 770, 852, 941, 1209, 1336, 1477];
const FREQS = [...PROGRESS_FREQS, ...DTMF_FREQS];
const COEFFS = FREQS.map((f) => 2 * Math.cos((2 * Math.PI * f) / RATE));

/** Busy / reorder: on and off each 150–900 ms, four cycles in a row. */
const BUSY_MIN_MS = 150;
const BUSY_MAX_MS = 900;
const BUSY_CYCLES = 4;
/** Ringback: a tone burst 250 ms – 2.5 s long. */
const RING_MIN_MS = 250;
const RING_MAX_MS = 2500;
/** Answer: speech in ≥ 10 of the last 16 frames (~0.5 s). */
const ANSWER_WINDOW = 16;
const ANSWER_FRAMES = 10;

/**
 * Fraction of frame energy near the probe frequencies (0…1).
 * @param {Float32Array} frame
 * @param {number} energy Σx²
 */
export function tonalRatio(frame, energy) {
  if (energy <= 0) return 0;
  const n = frame.length;
  let total = 0;
  for (let f = 0; f < COEFFS.length; f++) {
    const c = COEFFS[f];
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s0 = frame[i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const power = s1 * s1 + s2 * s2 - c * s1 * s2;
    total += (2 * power) / (n * energy);
  }
  return Math.min(1, total);
}

/**
 * @typedef {'silence'|'tone'|'speech'|'noise'} FrameClass
 * @typedef {'ringing'|'busy'|'answered'} ProgressEvent
 */

export class LineMonitor {
  /**
   * @param {{onDead?: () => void, onProgress?: (e: ProgressEvent) => void}} handlers
   */
  constructor({ onDead, onProgress } = {}) {
    this.onDead = onDead;
    this.onProgress = onProgress;
    this.deadMs = 15000;
    this.frame = new Float32Array(FRAME);
    this.reset();
  }

  /**
   * @param {{deadMs?: number, progress?: boolean}} mode
   *   deadMs: 0 disables the dead-line watchdog; progress: watch for
   *   ringback / busy / answer (outgoing call not yet answered)
   */
  configure({ deadMs, progress }) {
    if (deadMs !== undefined) this.deadMs = deadMs;
    if (progress !== undefined) {
      this.progress = progress;
      this._resetProgress();
    }
  }

  /** Arm the dead-line watchdog (call is answered). */
  armDeadLine() {
    this.deadArmed = true;
    this.silentMs = 0;
  }

  reset() {
    this.frameLen = 0;
    this.winEnergy = 0;
    this.winCount = 0;
    this.deadArmed = false;
    this.deadFired = false;
    this.speechSeen = false;
    this.silentMs = 0;
    this.progress = false;
    /** @type {{rms:number, ratio:number, cls:FrameClass}} */
    this.last = { rms: 0, ratio: 0, cls: 'silence' };
    this._resetProgress();
  }

  _resetProgress() {
    this.toneOn = false;
    this.runMs = 0;
    this.pendingFlip = 0;
    /** @type {{on:number, off:number}[]} */
    this.cycles = [];
    this.lastOnMs = 0;
    this.speechHistory = [];
    this.reported = new Set();
  }

  /** @param {Float32Array} samples */
  push(samples) {
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      this.winEnergy += s * s;
      if (++this.winCount === WINDOW) this._window();
      this.frame[this.frameLen++] = s;
      if (this.frameLen === FRAME) {
        this.frameLen = 0;
        this._frame();
      }
    }
  }

  _window() {
    const rms = Math.sqrt(this.winEnergy / this.winCount);
    this.winEnergy = 0;
    this.winCount = 0;
    if (!this.deadArmed) return;
    if (rms >= RX_SPEECH_RMS) this.speechSeen = true;
    this.silentMs = rms < RX_DEAD_RMS ? this.silentMs + 1000 : 0;
    if (this.deadMs > 0 && this.speechSeen && this.silentMs >= this.deadMs && !this.deadFired) {
      this.deadFired = true;
      this.onDead?.();
    }
  }

  _frame() {
    let energy = 0;
    for (let i = 0; i < FRAME; i++) energy += this.frame[i] * this.frame[i];
    const rms = Math.sqrt(energy / FRAME);
    let cls = /** @type {FrameClass} */ ('noise');
    let ratio = 0;
    if (rms < SILENCE_RMS) {
      cls = 'silence';
    } else {
      ratio = tonalRatio(this.frame, energy);
      if (ratio >= TONE_RATIO && rms >= TONE_MIN_RMS) cls = 'tone';
      else if (ratio <= SPEECH_MAX_RATIO && rms >= RX_SPEECH_RMS) cls = 'speech';
    }
    this.last = { rms, ratio, cls };
    if (this.progress) this._progress(cls);
  }

  _progress(cls) {
    // Answer detection.
    this.speechHistory.push(cls === 'speech');
    if (this.speechHistory.length > ANSWER_WINDOW) this.speechHistory.shift();
    if (this.speechHistory.filter(Boolean).length >= ANSWER_FRAMES) {
      this._report('answered');
      return;
    }

    // Tone cadence, with a one-frame debounce on state changes.
    const isTone = cls === 'tone';
    if (isTone === this.toneOn) {
      this.pendingFlip = 0;
      this.runMs += FRAME_MS;
      return;
    }
    if (++this.pendingFlip < 2) {
      this.runMs += FRAME_MS;
      return;
    }
    this.pendingFlip = 0;
    const ended = this.runMs;
    this.runMs = 2 * FRAME_MS;
    if (this.toneOn) {
      // tone → gap
      this.lastOnMs = ended;
      if (ended >= RING_MIN_MS && ended <= RING_MAX_MS) this._report('ringing');
    } else if (this.lastOnMs > 0) {
      // gap → tone: one complete on/off cycle
      this.cycles.push({ on: this.lastOnMs, off: ended });
      if (this.cycles.length > BUSY_CYCLES) this.cycles.shift();
      const busy = this.cycles.length === BUSY_CYCLES && this.cycles.every(
        (c) => c.on >= BUSY_MIN_MS && c.on <= BUSY_MAX_MS && c.off >= BUSY_MIN_MS && c.off <= BUSY_MAX_MS,
      );
      if (busy) this._report('busy');
    }
    this.toneOn = isTone;
  }

  _report(e) {
    if (this.reported.has(e)) return;
    this.reported.add(e);
    this.onProgress?.(e);
  }
}
