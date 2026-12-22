// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * AudioWorklet for a voice call. Runs on the audio rendering thread.
 *
 *   modem RX (Mu-law) ─► jitter buffer ─► ×6 interpolator ─► speaker
 *                                    └─► AEC reference (delayed)
 *   mic ─► ÷6 decimator ─► AEC ─► [mute / DTMF injection] ─► Mu-law 20 ms frames ─► modem TX
 *
 * Messages in:
 *   {type:'rx', data: Uint8Array}                Mu-law from the line
 *   {type:'inject', id, data: Float32Array}      8 kHz audio replacing the mic (DTMF)
 *   {type:'cancelInject'}
 *   {type:'mute', value: boolean}
 *   {type:'aec', enabled: boolean}
 *   {type:'monitor', gain: number}               local level of injected audio
 * Messages out:
 *   {type:'tx', data: Uint8Array(160)}
 *   {type:'injectDone', id, cancelled: boolean}
 *   {type:'levels', mic, tx, rx, jitterMs, underruns, skips, erle, doubleTalk, aec}
 */

import { Decimator, Interpolator } from '../dsp/fir.js';
import { JitterBuffer } from '../dsp/jitter.js';
import { createEchoCanceller } from '../dsp/aec.js';
import { encodeUlaw, decodeUlaw } from '../dsp/g711.js';

const MODEM_RATE = 8000;
const TX_FRAME = 160;          // 20 ms
const LEVEL_EVERY = 800;       // report levels every 100 ms

/** Allocation-free float FIFO. */
class Fifo {
  constructor(capacity) {
    this.buf = new Float32Array(capacity);
    this.r = 0;
    this.w = 0;
    this.size = 0;
  }
  push(v) {
    if (this.size === this.buf.length) return;
    this.buf[this.w] = v;
    this.w = (this.w + 1) % this.buf.length;
    this.size++;
  }
  shift() {
    if (this.size === 0) return 0;
    const v = this.buf[this.r];
    this.r = (this.r + 1) % this.buf.length;
    this.size--;
    return v;
  }
  clear() {
    this.r = this.w = this.size = 0;
  }
}

class PhoneProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options.processorOptions ?? {};
    const factor = Math.round(sampleRate / MODEM_RATE);
    this.factor = factor;
    this.dec = new Decimator(factor, sampleRate);
    this.int = new Interpolator(factor, sampleRate);
    this.jb = new JitterBuffer({ targetMs: o.jitterMs ?? 60, maxMs: o.jitterMaxMs ?? 200 });

    this.aecEnabled = o.aec !== false;
    this.aec = createEchoCanceller(o.wasm ?? null);
    this.port.postMessage({ type: 'aecEngine', engine: this.aec.engine });

    // Played-signal history for the AEC, pre-delayed by the estimated
    // output+input latency so the 128 ms filter is spent on the room tail.
    this.refFifo = new Fifo(8000);
    const refDelay = Math.max(0, Math.min(2400, Math.round(((o.refDelayMs ?? 0) * MODEM_RATE) / 1000)));
    for (let i = 0; i < refDelay; i++) this.refFifo.push(0);

    this.muted = false;
    this.monitorGain = o.monitorGain ?? 0.25;
    /** @type {{id:number, data:Float32Array}[]} */
    this.injectQueue = [];
    this.injectPos = 0;
    /** Injected samples already played locally, waiting to replace mic samples. */
    this.injFifo = new Fifo(4000);
    this.injPendingDone = [];

    this.rxScratch = new Float32Array(4096);
    this.zeros = new Float32Array(128);
    this.mic8 = new Float32Array(64);
    this.ref8 = new Float32Array(64);
    this.out8 = new Float32Array(64);
    this.tx = new Float32Array(TX_FRAME);
    this.txLen = 0;

    this.lv = { mic: 0, tx: 0, rx: 0, n: 0 };

    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'rx': {
        const n = msg.data.length;
        if (this.rxScratch.length < n) this.rxScratch = new Float32Array(n);
        const pcm = this.rxScratch.subarray(0, n);
        decodeUlaw(msg.data, pcm);
        this.jb.push(pcm);
        break;
      }
      case 'inject':
        this.injectQueue.push({ id: msg.id, data: msg.data });
        break;
      case 'cancelInject':
        for (const item of this.injectQueue) this.port.postMessage({ type: 'injectDone', id: item.id, cancelled: true });
        for (const id of this.injPendingDone) this.port.postMessage({ type: 'injectDone', id, cancelled: true });
        this.injectQueue = [];
        this.injPendingDone = [];
        this.injectPos = 0;
        this.injFifo.clear();
        break;
      case 'mute':
        this.muted = !!msg.value;
        break;
      case 'aec':
        this.aecEnabled = !!msg.enabled;
        if (!this.aecEnabled) this.aec.reset();
        break;
      case 'monitor':
        this.monitorGain = msg.gain;
        break;
    }
  }

  /** Next injected sample (or null when nothing is queued). */
  nextInjected() {
    const item = this.injectQueue[0];
    if (!item) return null;
    const v = item.data[this.injectPos++];
    if (this.injectPos >= item.data.length) {
      this.injectQueue.shift();
      this.injectPos = 0;
      this.injPendingDone.push(item.id);
    }
    return v;
  }

  process(inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    const mic = inputs[0]?.[0] ?? this.zeros;

    // ---- receive path: jitter buffer → speaker (+ local DTMF monitor) ----
    this.int.process(out, () => {
      const rx = this.jb.pull();
      this.lv.rx += rx * rx;
      let played = rx;
      const inj = this.nextInjected();
      if (inj !== null) {
        this.injFifo.push(inj);
        played += this.monitorGain * inj;
      }
      this.refFifo.push(played);
      return played;
    });

    // ---- transmit path: mic → 8 kHz → AEC → frames ----
    const n = this.dec.process(mic.length === out.length ? mic : this.zeros, this.mic8);
    for (let i = 0; i < n; i++) this.ref8[i] = this.refFifo.shift();

    if (this.aecEnabled) this.aec.process(this.ref8, this.mic8, this.out8, n);
    else this.out8.set(this.mic8.subarray(0, n));

    for (let i = 0; i < n; i++) {
      const m = this.mic8[i];
      this.lv.mic += m * m;
      let s;
      if (this.injFifo.size > 0) s = this.injFifo.shift();
      else s = this.muted ? 0 : this.out8[i];
      this.lv.tx += s * s;
      this.tx[this.txLen++] = s;
      if (this.txLen === TX_FRAME) {
        const frame = encodeUlaw(this.tx, new Uint8Array(TX_FRAME));
        this.port.postMessage({ type: 'tx', data: frame }, [frame.buffer]);
        this.txLen = 0;
      }
      if (++this.lv.n === LEVEL_EVERY) this.reportLevels();
    }

    // Injection finished once its samples have also left on the TX side.
    if (this.injPendingDone.length && this.injFifo.size === 0) {
      for (const id of this.injPendingDone) this.port.postMessage({ type: 'injectDone', id, cancelled: false });
      this.injPendingDone = [];
    }
    return true;
  }

  reportLevels() {
    const { lv } = this;
    const db = (sum) => (sum > 0 ? 10 * Math.log10(sum / lv.n) : -120);
    this.port.postMessage({
      type: 'levels',
      mic: db(lv.mic),
      tx: db(lv.tx),
      rx: db(lv.rx),
      jitterMs: this.jb.levelMs,
      underruns: this.jb.underruns,
      skips: this.jb.skips,
      erle: this.aecEnabled ? this.aec.erleDb() : 0,
      doubleTalk: this.aecEnabled && this.aec.doubleTalk(),
      aec: this.aecEnabled ? this.aec.engine : 'off',
    });
    lv.mic = lv.tx = lv.rx = 0;
    lv.n = 0;
  }
}

registerProcessor('phone-processor', PhoneProcessor);
