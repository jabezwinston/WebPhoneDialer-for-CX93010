// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Audio engine: one long-lived AudioContext (48 kHz, so the modem rate is an
 * exact 1/6), the call worklet, microphone and speaker routing, and the
 * local tones.
 *
 * Events:
 *   'levels'  worklet level report (see worklet.js)
 *   'aec'     'wasm' | 'js' — engine actually running in the worklet
 *   'warning' message
 */

import { Emitter } from '../util/emitter.js';
import { SerialQueue } from '../util/async.js';
import { log } from '../util/log.js';
import { Tones } from './tones.js';

const CONTEXT_RATE = 48000;
const WORKLET_URL = new URL('./worklet.js', import.meta.url);
const WASM_URL = new URL('../../wasm/aec.wasm', import.meta.url);

/**
 * @typedef {object} CallAudioOptions
 * @property {'wasm'|'browser'|'off'} aec
 * @property {string} micId
 * @property {string} speakerId
 * @property {boolean} noiseSuppression
 * @property {boolean} autoGain
 * @property {number} micGain
 * @property {number} volume
 */

export class AudioEngine extends Emitter {
  constructor() {
    super();
    /** @type {AudioContext|null} */
    this.ctx = null;
    this._module = null;
    this._wasm = null;
    this._queue = new SerialQueue();
    this.node = null;
    this.micStream = null;
    this.micSource = null;
    this.micGain = null;
    this.outGain = null;
    this.muted = false;
    this.volume = 0.8;
    this.speakerId = '';
    this._injectId = 0;
    /** @type {Map<number, (completed: boolean) => void>} */
    this._injectWaiters = new Map();
    /** Called with each 20 ms Mu-law TX frame. */
    this.onTx = null;
    this.tones = new Tones(() => this._context());
  }

  get inCall() {
    return !!this.node;
  }

  /** Create/resume the context. Call from a user gesture. */
  unlock() {
    const ctx = this._context();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }

  _context() {
    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioContext({ sampleRate: CONTEXT_RATE, latencyHint: 'interactive' });
      this._module = this.ctx.audioWorklet.addModule(WORKLET_URL);
      if (this.speakerId) this._applySink(this.speakerId);
    }
    return this.ctx;
  }

  async _loadWasm() {
    if (!this._wasm) {
      this._wasm = fetch(WASM_URL)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .catch((err) => {
          log.warn('audio', `Echo canceller WASM unavailable (${err.message}); using JavaScript`);
          return null;
        });
    }
    return this._wasm;
  }

  /** Ask for microphone access once, so calls never wait on a prompt. */
  async primeMicPermission() {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
      return true;
    } catch (err) {
      log.warn('audio', `Microphone permission: ${err.message}`);
      return false;
    }
  }

  async listDevices() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return {
        inputs: all.filter((d) => d.kind === 'audioinput'),
        outputs: all.filter((d) => d.kind === 'audiooutput'),
      };
    } catch {
      return { inputs: [], outputs: [] };
    }
  }

  get canSelectSpeaker() {
    return typeof AudioContext !== 'undefined' && 'setSinkId' in AudioContext.prototype;
  }

  /** @param {CallAudioOptions} opts */
  startCall(opts) {
    return this._queue.run(() => this._start(opts));
  }

  stopCall() {
    return this._queue.run(() => this._stop());
  }

  /** @param {CallAudioOptions} opts */
  async _start(opts) {
    if (this.node) return;
    const ctx = this._context();
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    await this._module;
    const wasm = opts.aec === 'wasm' ? await this._loadWasm() : null;

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: opts.micId ? { exact: opts.micId } : undefined,
          echoCancellation: opts.aec === 'browser',
          noiseSuppression: opts.noiseSuppression,
          autoGainControl: opts.autoGain,
          channelCount: 1,
        },
      });
    } catch (err) {
      this.micStream = null;
      log.error('audio', `Microphone unavailable: ${err.message}`);
      this.emit('warning', 'Microphone unavailable — the other side will not hear you');
    }

    const track = this.micStream?.getAudioTracks()[0];
    const inputLatency = /** @type {any} */ (track?.getSettings())?.latency ?? 0.01;
    const outputLatency = (ctx.baseLatency || 0) + (ctx.outputLatency || 0);
    // Conservative: echo must never arrive before its reference.
    const refDelayMs = Math.max(0, 0.75 * (inputLatency + outputLatency) * 1000 - 10);

    const node = new AudioWorkletNode(ctx, 'phone-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { wasm, aec: opts.aec === 'wasm', refDelayMs },
    });
    node.port.onmessage = (e) => this._onWorklet(e.data);
    this.node = node;

    this.outGain = ctx.createGain();
    this.outGain.gain.value = opts.volume;
    this.volume = opts.volume;
    node.connect(this.outGain).connect(ctx.destination);

    if (this.micStream) {
      this.micSource = ctx.createMediaStreamSource(this.micStream);
      this.micGain = ctx.createGain();
      this.micGain.gain.value = opts.micGain;
      this.micSource.connect(this.micGain).connect(node);
    }
    node.port.postMessage({ type: 'mute', value: this.muted });
    if (opts.speakerId !== this.speakerId) await this.setSpeaker(opts.speakerId);

    log.info('audio', `Call audio started (AEC ${opts.aec}, reference delay ${refDelayMs.toFixed(0)} ms, ` +
      `latency out ${(outputLatency * 1000).toFixed(0)} ms / in ${(inputLatency * 1000).toFixed(0)} ms)`);
  }

  async _stop() {
    if (!this.node) return;
    this._finishInjects(false);
    try { this.micSource?.disconnect(); } catch { /* ignore */ }
    try { this.micGain?.disconnect(); } catch { /* ignore */ }
    try { this.node.disconnect(); } catch { /* ignore */ }
    try { this.outGain?.disconnect(); } catch { /* ignore */ }
    this.node.port.onmessage = null;
    this.node.port.close();
    this.micStream?.getTracks().forEach((t) => t.stop());
    this.node = this.micSource = this.micGain = this.outGain = this.micStream = null;
    this.muted = false;
    log.info('audio', 'Call audio stopped');
  }

  _onWorklet(msg) {
    switch (msg.type) {
      case 'tx':
        this.onTx?.(msg.data);
        break;
      case 'levels':
        this.emit('levels', msg);
        break;
      case 'injectDone': {
        const done = this._injectWaiters.get(msg.id);
        this._injectWaiters.delete(msg.id);
        done?.(!msg.cancelled);
        break;
      }
      case 'aecEngine':
        log.info('audio', `Echo canceller engine: ${msg.engine}`);
        this.emit('aec', msg.engine);
        break;
    }
  }

  /** @param {Uint8Array} mulaw */
  feedRx(mulaw) {
    this.node?.port.postMessage({ type: 'rx', data: mulaw });
  }

  /**
   * Play 8 kHz audio into the transmit stream in place of the mic.
   * Resolves true once fully sent, false if cancelled.
   * @param {Float32Array} samples
   */
  inject(samples) {
    if (!this.node) return Promise.resolve(false);
    const id = ++this._injectId;
    return new Promise((resolve) => {
      this._injectWaiters.set(id, resolve);
      this.node.port.postMessage({ type: 'inject', id, data: samples });
    });
  }

  cancelInject() {
    this.node?.port.postMessage({ type: 'cancelInject' });
    this._finishInjects(false);
  }

  _finishInjects(completed) {
    for (const done of this._injectWaiters.values()) done(completed);
    this._injectWaiters.clear();
  }

  setMuted(muted) {
    this.muted = muted;
    this.node?.port.postMessage({ type: 'mute', value: muted });
  }

  setVolume(v) {
    this.volume = v;
    if (this.outGain && this.ctx) this.outGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  setMicGain(v) {
    if (this.micGain && this.ctx) this.micGain.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  /** Switch the worklet AEC on/off mid-call ('browser' needs a new call). */
  setAecEnabled(enabled) {
    this.node?.port.postMessage({ type: 'aec', enabled });
  }

  async setSpeaker(id) {
    this.speakerId = id;
    if (this.ctx) await this._applySink(id);
  }

  async _applySink(id) {
    if (!this.canSelectSpeaker) return;
    try {
      await /** @type {any} */ (this.ctx).setSinkId(id || '');
    } catch (err) {
      log.warn('audio', `Speaker selection failed: ${err.message}`);
    }
  }
}
