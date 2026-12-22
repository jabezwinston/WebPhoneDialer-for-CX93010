// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * CX93010 voice modem driver over a SerialPort-compatible object
 * (native Web Serial, or the WebUSB CDC-ACM shim in serial/usb-cdc.js).
 *
 * Events:
 *   'open'      { usbVendorId, usbProductId }
 *   'close'     { reason, lost }          port closed or device unplugged
 *   'ring'      'text' | 'dle'            incoming ring
 *   'callerid'  CallerId                  (see at.js)
 *   'event'     { name, code }            <DLE> event, plus 'voiceend' for an
 *                                         unrequested <DLE><ETX>
 *   'dtmf'      digit                     DTMF detected by the modem
 *   'audio'     Uint8Array                Mu-law from the line (voice mode)
 *   'voice'     boolean                   voice duplex state entered / left
 *   'init'      InitStep[]                init finished (or failed)
 */

import { Emitter } from '../util/emitter.js';
import { SerialQueue, delay } from '../util/async.js';
import { log } from '../util/log.js';
import { ModemStream, shield } from './stream.js';
import { classifyLine, isEcho, isNumericRing, CallerIdCollector } from './at.js';
import { DLE, DLE_TX, initSequence, QUERY_SEQUENCE, DEFAULT_BAUD } from './codes.js';

/** Drop voice TX rather than queue more than ~1 s behind the line. */
const TX_BACKLOG_LIMIT = 8000;
const QUIET_EVENTS = new Set(['quiet', 'txunderrun', 'dtmfstart', 'dtmfoff']);

/**
 * @typedef {{ok:boolean, code:string, lines:string[]}} CommandResult
 * @typedef {{cmd:string, used:string, label:string, required?:boolean, ok:boolean, code:string}} InitStep
 */

export class Modem extends Emitter {
  constructor() {
    super();
    /** @type {any} SerialPort-like */
    this.port = null;
    /** @type {WritableStreamDefaultWriter|null} */
    this.writer = null;
    this._reader = null;
    this._readDone = null;
    this._queue = new SerialQueue();
    this._pending = null;
    this._encoder = new TextEncoder();
    this._stoppingVoice = false;
    /** @type {(() => void)[]} */
    this._voiceEndWaiters = [];

    this.ready = false;
    /** @type {InitStep[]} */
    this.initSteps = [];
    this.stats = { rxBytes: 0, txBytes: 0, rxAudio: 0, txAudio: 0, txDropped: 0 };

    this._cid = new CallerIdCollector((cid) => {
      log.info('call', `Caller ID: ${cid.display}${cid.name ? ` (${cid.name})` : ''}`);
      this.emit('callerid', cid);
    });

    this._stream = new ModemStream({
      onLine: (line) => this._onLine(line),
      onAudio: (chunk) => {
        this.stats.rxAudio += chunk.length;
        this.emit('audio', chunk);
      },
      onEvent: (name, code) => this._onDleEvent(name, code),
      onDtmf: (digit) => {
        log.info('dle', `<DLE>${digit} → DTMF ${digit}`);
        this.emit('dtmf', digit);
      },
      onVoiceEnd: () => this._onVoiceEnd(),
    });
  }

  get isOpen() {
    return !!this.port;
  }

  get inVoice() {
    return this._stream.voice;
  }

  // ---------------------------------------------------------------- port

  /**
   * @param {any} port SerialPort-like
   * @param {{baudRate?: number}} [opts]
   */
  async open(port, { baudRate = DEFAULT_BAUD } = {}) {
    if (this.port) throw new Error('Modem already open');
    await port.open({
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      // The default 255-byte buffer overruns easily at 8 kB/s of voice.
      bufferSize: 16384,
    });
    try {
      // DTR + RTS asserted, or the modem ignores us.
      await port.setSignals({ dataTerminalReady: true, requestToSend: true });
    } catch (err) {
      log.warn('sys', `setSignals failed: ${err.message}`);
    }
    this.port = port;
    this.writer = port.writable.getWriter();
    this._onDisconnect = () => this._lost('Device disconnected');
    port.addEventListener?.('disconnect', this._onDisconnect);
    this._readDone = this._readLoop(port);
    const info = port.getInfo?.() ?? {};
    log.info('sys', `Port open at ${baudRate} baud${info.usbVendorId ? ` (USB ${hex4(info.usbVendorId)}:${hex4(info.usbProductId)})` : ''}`);
    this.emit('open', info);
  }

  async close() {
    const port = this.port;
    if (!port) return;
    this.port = null;
    this.ready = false;
    this._teardown(new Error('Port closed'), port);
    try { await this._reader?.cancel(); } catch { /* ignore */ }
    await this._readDone?.catch(() => {});
    try { await port.close(); } catch { /* ignore */ }
    log.info('sys', 'Port closed');
    this.emit('close', { reason: 'closed', lost: false });
  }

  _lost(reason) {
    const port = this.port;
    if (!port) return;
    this.port = null;
    this.ready = false;
    this._teardown(new Error(reason), port);
    this._reader?.cancel().catch(() => {});
    port.close?.().catch(() => {});
    log.error('sys', reason);
    this.emit('close', { reason, lost: true });
  }

  _teardown(err, port) {
    this._failPending(err);
    if (this._stream.voice) {
      this._stream.exitVoice();
      this.emit('voice', false);
    }
    for (const w of this._voiceEndWaiters.splice(0)) w();
    try { this.writer?.releaseLock(); } catch { /* ignore */ }
    this.writer = null;
    port.removeEventListener?.('disconnect', this._onDisconnect);
  }

  async _readLoop(port) {
    while (this.port === port && port.readable) {
      const reader = port.readable.getReader();
      this._reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value?.length) {
            this.stats.rxBytes += value.length;
            this._stream.feed(value);
          }
        }
      } catch (err) {
        if (this.port !== port) break;
        // Buffer overrun / framing / break errors are recoverable: the port
        // hands out a fresh readable. A fatal error leaves it null.
        log.warn('sys', `Serial read: ${err.name} ${err.message}`);
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
        if (this._reader === reader) this._reader = null;
      }
    }
    port.removeEventListener?.('disconnect', this._onDisconnect);
    if (this.port === port) this._lost('Serial stream ended');
  }

  _write(bytes) {
    if (!this.writer) return Promise.reject(new Error('Modem not connected'));
    this.stats.txBytes += bytes.length;
    return this.writer.write(bytes);
  }

  // ------------------------------------------------------------ commands

  /**
   * Send an AT command and wait for its final result code. Commands are
   * queued, so concurrent callers never interleave.
   * @param {string} cmd without trailing CR
   * @param {{timeout?: number}} [opts]
   * @returns {Promise<CommandResult>}
   */
  command(cmd, { timeout = 5000 } = {}) {
    return this._queue.run(() => this._command(cmd, timeout));
  }

  _command(cmd, timeout) {
    if (!this.writer) return Promise.reject(new Error('Modem not connected'));
    if (this.inVoice) return Promise.reject(new Error(`Cannot send ${cmd} during voice duplex`));
    log.info('tx', cmd);
    return new Promise((resolve, reject) => {
      const p = { cmd, lines: [], resolve, reject, timer: 0 };
      p.timer = setTimeout(() => {
        if (this._pending === p) this._pending = null;
        log.warn('sys', `${cmd}: no reply within ${timeout} ms`);
        reject(new Error(`No reply to ${cmd}`));
      }, timeout);
      this._pending = p;
      this._write(this._encoder.encode(cmd + '\r')).catch((err) => {
        clearTimeout(p.timer);
        if (this._pending === p) this._pending = null;
        reject(err);
      });
    });
  }

  _failPending(err) {
    const p = this._pending;
    if (!p) return;
    this._pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  _onLine(line) {
    log.info('rx', line);
    const p = this._pending;
    if (p && isEcho(line, p.cmd)) return;

    const k = classifyLine(line);
    if (k.kind === 'ring' || (!p && isNumericRing(line))) {
      this._ring('text');
      return;
    }
    if (k.kind === 'cid') {
      this._cid.field(k.key, k.value);
      return;
    }
    if (k.kind === 'final') {
      if (k.ok && k.code.startsWith('CONNECT')) {
        // Everything after this line — even in the same USB read — is voice.
        this._stream.enterVoice();
        log.info('sys', 'Voice duplex started');
        this.emit('voice', true);
      }
      if (p) {
        this._pending = null;
        clearTimeout(p.timer);
        p.resolve({ ok: k.ok, code: k.code, lines: p.lines });
      }
      return;
    }
    if (p) p.lines.push(line);
  }

  _ring(source) {
    this._cid.ring();
    this.emit('ring', source);
  }

  _onDleEvent(name, code) {
    if (!QUIET_EVENTS.has(name)) log.info('dle', `<DLE>${code} → ${name}`);
    if (name === 'ring') {
      this._ring('dle');
      return;
    }
    this.emit('event', { name, code });
  }

  _onVoiceEnd() {
    const requested = this._stoppingVoice;
    this._stoppingVoice = false;
    log.info('dle', `<DLE><ETX> → voice duplex ended${requested ? '' : ' by modem'}`);
    for (const w of this._voiceEndWaiters.splice(0)) w();
    this.emit('voice', false);
    if (!requested) this.emit('event', { name: 'voiceend', code: 'ETX' });
  }

  // ---------------------------------------------------------- voice mode

  /**
   * Run the voice-mode initialisation sequence (see codes.js).
   * @param {{onStep?: (step: InitStep) => void}} [opts]
   * @returns {Promise<InitStep[]>}
   */
  async init({ onStep, country } = {}) {
    this.ready = false;
    this._cid.reset();
    /** @type {InitStep[]} */
    const steps = [];
    const finish = () => {
      this.initSteps = steps;
      this.emit('init', steps);
    };

    for (const step of initSequence(country)) {
      let used = step.cmd;
      let res = null;
      let error = '';
      try {
        res = await this.command(step.cmd, { timeout: step.timeout ?? 5000 });
        if (!res.ok && step.fallback) {
          used = step.fallback;
          res = await this.command(step.fallback);
        }
      } catch (err) {
        error = err.message;
      }
      const entry = {
        cmd: step.cmd, used, label: step.label, required: !!step.required,
        ok: !!res?.ok, code: res?.code ?? error,
      };
      steps.push(entry);
      onStep?.(entry);
      if (!entry.ok) {
        if (step.required) {
          finish();
          throw new Error(`${step.label} failed (${used} → ${entry.code})`);
        }
        log.warn('sys', `${used} → ${entry.code}; continuing`);
      }
      if (step.settle) await delay(step.settle);
    }
    this.ready = true;
    finish();
    log.info('sys', 'Modem ready (voice mode, Mu-law 8 kHz)');
    return steps;
  }

  /** Read back identification and voice settings for Diagnostics. */
  async query() {
    const out = [];
    for (const cmd of QUERY_SEQUENCE) {
      try {
        const r = await this.command(cmd, { timeout: 3000 });
        out.push({ cmd, ok: r.ok, code: r.code, lines: r.lines });
      } catch (err) {
        out.push({ cmd, ok: false, code: err.message, lines: [] });
      }
    }
    return out;
  }

  /** Forget caller-ID collected so far (call ended / modem idle again). */
  resetCallerId() {
    this._cid.reset();
  }

  /** Take the line off-hook. In +FCLASS=8 this also answers a ringing call. */
  async offHook() {
    const r = await this.command('AT+VLS=1', { timeout: 5000 });
    if (!r.ok) log.warn('sys', `AT+VLS=1 → ${r.code}`);
  }

  /** Enter full-duplex voice (AT+VTR → CONNECT). */
  async startDuplex() {
    const r = await this.command('AT+VTR', { timeout: 10000 });
    if (!r.ok || !r.code.startsWith('CONNECT')) throw new Error(`AT+VTR failed (${r.code})`);
  }

  /**
   * Queue Mu-law audio for the line. Silently dropped outside voice mode.
   * @param {Uint8Array} mulaw
   */
  writeVoice(mulaw) {
    if (!this.inVoice || !this.writer) return;
    const backlog = this.writer.desiredSize;
    if (backlog !== null && backlog < -TX_BACKLOG_LIMIT) {
      this.stats.txDropped += mulaw.length;
      return;
    }
    this.stats.txAudio += mulaw.length;
    this._write(shield(mulaw)).catch((err) => log.warn('sys', `Voice write failed: ${err.message}`));
  }

  /** Leave voice duplex with <DLE>^ and wait for the modem's <DLE><ETX>. */
  stopDuplex(timeout = 1500) {
    return this._queue.run(() => this._stopDuplex(timeout));
  }

  async _stopDuplex(timeout = 1500) {
    if (!this.inVoice || !this.writer) return;
    this._stoppingVoice = true;
    const ended = new Promise((r) => this._voiceEndWaiters.push(r));
    try {
      await this._write(new Uint8Array([DLE, DLE_TX.FULL_DUPLEX_ABORT]));
    } catch { /* port gone — handled by close */ }
    const clean = await Promise.race([ended.then(() => true), delay(timeout).then(() => false)]);
    if (!clean && this._stream.voice) {
      log.warn('sys', 'No <DLE><ETX> after <DLE>^; forcing command mode');
      this._stoppingVoice = false;
      this._voiceEndWaiters.length = 0;
      this._stream.exitVoice();
      this.emit('voice', false);
    }
    // Let the trailing OK drain before the next command (hardware-tested).
    await delay(500);
  }

  /**
   * Leave voice mode (if active) and put the line on-hook. Runs as one
   * queued unit, so a still-pending AT+VTR completes (and its CONNECT is
   * seen) before we decide whether voice mode needs aborting.
   */
  hangup() {
    return this._queue.run(async () => {
      await this._stopDuplex();
      for (const [cmd, timeout] of [['ATH0', 5000], ['AT+VLS=0', 3000]]) {
        try {
          await this._command(cmd, timeout);
        } catch (err) {
          log.warn('sys', `${cmd}: ${err.message}`);
        }
      }
    });
  }
}

const hex4 = (n) => (n ?? 0).toString(16).padStart(4, '0');
