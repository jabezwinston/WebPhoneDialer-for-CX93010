// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Call state machine: drives the modem and the audio engine through a call.
 *
 *   OFFLINE ─connect─► CONNECTING ─init ok─► IDLE        (init fails → FAULT)
 *   IDLE ─ring─► INCOMING ─answer─► ANSWERING ─► ACTIVE
 *   IDLE ─dial─► DIALING ─digits sent─► CALLING ─answer heard─► ACTIVE
 *   any call state ─hangup / remote end─► ENDING ─► IDLE
 *
 * Every teardown goes through one serialized path (`hangup`), so user
 * clicks, modem events and watchdogs can race freely.
 *
 * Events:
 *   'state'    { from, to }
 *   'change'   call details / progress updated
 *   'callend'  CallRecord
 *   'dtmf'     digit received from the line
 *   'notice'   { level: 'info'|'warn'|'error', message }
 */

import { Emitter } from '../util/emitter.js';
import { delay, abortError, isAbort } from '../util/async.js';
import { log } from '../util/log.js';
import { decodeUlaw } from '../dsp/g711.js';
import { dialSequence, dtmfTone, sanitizeDialString } from '../dsp/dtmf.js';
import { LineMonitor } from '../dsp/line-monitor.js';
import { LineTones } from '../dsp/line-tones.js';

export const CallState = Object.freeze({
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  FAULT: 'fault',
  IDLE: 'idle',
  INCOMING: 'incoming',
  ANSWERING: 'answering',
  DIALING: 'dialing',
  CALLING: 'calling',
  ACTIVE: 'active',
  ENDING: 'ending',
});

const S = CallState;
/** States with the line off-hook. */
const OFF_HOOK = new Set([S.ANSWERING, S.DIALING, S.CALLING, S.ACTIVE]);
/** States in which the voice duplex stream is (or is about to be) up. */
const VOICE = new Set([S.DIALING, S.CALLING, S.ACTIVE]);
/** Caller ID that arrives before the first ring is kept this long. */
const EARLY_CID_MS = 10000;

/**
 * @typedef {object} CallRecord
 * @property {string} id
 * @property {'in'|'out'} direction
 * @property {string} number
 * @property {string} name
 * @property {string} display
 * @property {number} startedAt
 * @property {number|null} connectedAt  voice path up (dial finished / answered)
 * @property {number|null} answeredAt   far end answered (outgoing: detected)
 * @property {number|null} endedAt
 * @property {'completed'|'answered'|'missed'|'declined'|'busy'|'failed'|'cancelled'|null} outcome
 * @property {string} [endReason]
 */

export class CallManager extends Emitter {
  /**
   * @param {{modem: import('../modem/modem.js').Modem,
   *          audio: import('../audio/engine.js').AudioEngine,
   *          settings: {get(key: string): any}}} deps
   */
  constructor({ modem, audio, settings }) {
    super();
    this.modem = modem;
    this.audio = audio;
    this.settings = settings;

    this.state = S.OFFLINE;
    /** @type {CallRecord|null} */
    this.call = null;
    /** Outgoing call progress heard on the line: '' | 'ringing'. */
    this.progress = '';
    this.muted = false;
    this.lastError = '';

    this._abort = null;
    this._ending = null;
    this._ringTimer = 0;
    this._earlyCid = null;
    this._rxScratch = new Float32Array(4096);

    this.monitor = new LineMonitor({
      onDead: () => {
        if (this.state === S.ACTIVE || this.state === S.CALLING) {
          log.info('call', 'Line dead for the watchdog period — presuming remote hangup');
          this.hangup('remote');
        }
      },
      onProgress: (e) => this._onProgress(e),
    });
    /** The EPABX's own 304 Hz tones, which LineMonitor doesn't hear. */
    this.tones = new LineTones();
    /** This line has played the EPABX's tones: its busy report needs the tone heard. */
    this.epabx = false;

    audio.onTx = (frame) => modem.writeVoice(frame);
    this._bindModem();
  }

  get isReady() {
    return this.state !== S.OFFLINE && this.state !== S.CONNECTING && this.state !== S.FAULT;
  }

  get inCall() {
    return OFF_HOOK.has(this.state) || this.state === S.INCOMING;
  }

  // ------------------------------------------------------------ connection

  /** Open `port` and initialise the modem. */
  async connect(port) {
    if (this.state !== S.OFFLINE) throw new Error('Already connected');
    this._setState(S.CONNECTING);
    try {
      await this.modem.open(port);
    } catch (err) {
      this._setState(S.OFFLINE);
      throw err;
    }
    await this.reinit();
  }

  /** (Re-)run modem initialisation; ends in IDLE or FAULT. */
  async reinit() {
    if (!this.modem.isOpen) return;
    if (this.state !== S.ENDING) this._setState(S.CONNECTING);
    try {
      await this.modem.init({ country: this.settings.get('country') });
      this.lastError = '';
      this._setState(S.IDLE);
    } catch (err) {
      this.lastError = err.message;
      this._notice('error', `Modem init failed: ${err.message}`);
      if (this.modem.isOpen) this._setState(S.FAULT);
    }
  }

  async disconnect() {
    if (this.inCall) await this.hangup('local');
    await this.modem.close();
    this._setState(S.OFFLINE);
  }

  // ------------------------------------------------------------ calls

  /** Place an outgoing call (dialed in-band as DTMF audio). */
  async dial(raw) {
    const number = sanitizeDialString(raw);
    if (this.state !== S.IDLE || !number) return;
    const s = this.settings;
    this.call = this._newCall('out', number);
    const abort = (this._abort = new AbortController());
    const step = async (p) => {
      const r = await p;
      if (abort.signal.aborted) throw abortError();
      return r;
    };
    this._setState(S.DIALING);
    log.info('call', `Dialing ${number}`);

    try {
      // Same session shape as answering — the only one with working TX on
      // the CX93010. ATDT would mute transmit for the whole call.
      await step(this.audio.startCall(this._audioOptions()));
      await step(this.modem.offHook());
      await step(this.modem.startDuplex());
      await delay(s.get('dialToneWaitMs'), abort.signal);
      const sent = await step(this.audio.inject(dialSequence(number, {
        toneMs: s.get('dtmfToneMs'),
        gapMs: s.get('dtmfGapMs'),
        pauseMs: s.get('pauseMs'),
      })));
      if (!sent) throw abortError();

      this.call.connectedAt = Date.now();
      this.monitor.configure({ progress: !!s.get('callProgress'), deadMs: s.get('deadLineSec') * 1000 });
      this.monitor.armDeadLine();
      this.tones.reset();
      this._setState(S.CALLING);
    } catch (err) {
      if (isAbort(err) || abort.signal.aborted) return;
      this._notice('error', `Dial failed: ${err.message}`);
      this.hangup('failed');
    }
  }

  /** Answer the ringing call. */
  async answer() {
    if (this.state !== S.INCOMING) return;
    const abort = (this._abort = new AbortController());
    const step = async (p) => {
      const r = await p;
      if (abort.signal.aborted) throw abortError();
      return r;
    };
    this._clearRingTimer();
    this._setState(S.ANSWERING);
    try {
      await step(this.audio.startCall(this._audioOptions()));
      await step(this.modem.offHook());      // +VLS=1 answers in +FCLASS=8
      await step(this.modem.startDuplex());
      const now = Date.now();
      this.call.connectedAt = now;
      this.call.answeredAt = now;
      this.monitor.configure({ progress: false, deadMs: this.settings.get('deadLineSec') * 1000 });
      this.monitor.armDeadLine();
      this._setState(S.ACTIVE);
    } catch (err) {
      if (isAbort(err) || abort.signal.aborted) return;
      this._notice('error', `Answer failed: ${err.message}`);
      this.hangup('failed');
    }
  }

  /** Reject the ringing call: pick up and hang straight up. */
  decline() {
    if (this.state !== S.INCOMING) return Promise.resolve();
    return this.hangup('declined');
  }

  /**
   * End whatever is in progress. Idempotent; concurrent callers share the
   * same teardown.
   * @param {'local'|'remote'|'busy'|'failed'|'declined'|'missed'|'lost'} reason
   */
  hangup(reason = 'local') {
    if (this._ending) return this._ending;
    if (!this.inCall) return Promise.resolve();
    this._ending = this._teardown(reason).finally(() => {
      this._ending = null;
    });
    return this._ending;
  }

  /** Send a DTMF digit during a call (as audio in the TX stream). */
  sendDigit(digit) {
    if (this.state !== S.CALLING && this.state !== S.ACTIVE) return;
    const tone = dtmfTone(digit, this.settings.get('dtmfToneMs'));
    if (!tone) return;
    const gap = new Float32Array(Math.round(8 * this.settings.get('dtmfGapMs')));
    const both = new Float32Array(tone.length + gap.length);
    both.set(tone);
    this.audio.inject(both);
  }

  setMuted(muted) {
    this.muted = muted;
    this.audio.setMuted(muted);
    this.emit('change');
  }

  // ------------------------------------------------------------ internals

  async _teardown(reason) {
    const from = this.state;
    const call = this.call;
    this._abort?.abort();
    this._clearRingTimer();
    this._setState(S.ENDING);
    log.info('call', `Ending call (${reason})`);

    this.monitor.reset();
    this.tones.reset();
    this.audio.cancelInject();
    try {
      await this.audio.stopCall();
    } catch (err) {
      log.warn('audio', `stopCall: ${err.message}`);
    }

    const ringingOnly = from === S.INCOMING;
    if (this.modem.isOpen && (!ringingOnly || reason === 'declined')) {
      try {
        if (reason === 'declined') {
          await this.modem.offHook();
          await delay(400);
        }
        await this.modem.hangup();
      } catch (err) {
        log.warn('sys', `Hangup: ${err.message}`);
      }
    }

    if (call) {
      call.endedAt = Date.now();
      call.endReason = reason;
      call.outcome = outcomeOf(call, reason);
      log.info('call', `Call ${call.direction === 'in' ? 'from' : 'to'} ${call.display}: ${call.outcome}`);
      this.emit('callend', call);
    }
    this.call = null;
    this.progress = '';
    this.muted = false;
    this.modem.resetCallerId();
    this._earlyCid = null;

    if (!this.modem.isOpen) {
      this._setState(S.OFFLINE);
    } else if (ringingOnly && reason !== 'declined') {
      this._setState(S.IDLE); // line was never touched
    } else {
      // Full re-init after every call: required for reliable ring detection.
      await this.reinit();
    }
  }

  _audioOptions() {
    const s = this.settings;
    return {
      aec: s.get('aec'),
      micId: s.get('micId'),
      speakerId: s.get('speakerId'),
      noiseSuppression: s.get('noiseSuppression'),
      autoGain: s.get('autoGain'),
      micGain: s.get('micGain'),
      volume: s.get('volume'),
    };
  }

  _newCall(direction, number, cid = null) {
    return {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      direction,
      number: cid?.number ?? number,
      name: cid?.name ?? '',
      display: cid?.display ?? (number || 'Unknown'),
      startedAt: Date.now(),
      connectedAt: null,
      answeredAt: null,
      endedAt: null,
      outcome: null,
    };
  }

  _setState(to) {
    const from = this.state;
    if (from === to) return;
    this.state = to;
    log.info('call', `${from} → ${to}`);
    this.emit('state', { from, to });
    this.emit('change');
  }

  _notice(level, message) {
    if (level === 'error') this.lastError = message;
    log.add('call', message, level === 'info' ? 'info' : level);
    this.emit('notice', { level, message });
  }

  _armRingTimer() {
    this._clearRingTimer();
    this._ringTimer = setTimeout(() => {
      this._ringTimer = 0;
      if (this.state === S.INCOMING) {
        log.info('call', 'Rings stopped — caller gave up');
        this.hangup('missed');
      }
    }, this.settings.get('ringTimeoutSec') * 1000);
  }

  _clearRingTimer() {
    clearTimeout(this._ringTimer);
    this._ringTimer = 0;
  }

  _onRing() {
    if (this.state === S.IDLE) {
      const early = this._earlyCid && Date.now() - this._earlyCid.at < EARLY_CID_MS ? this._earlyCid.cid : null;
      this._earlyCid = null;
      this.call = this._newCall('in', '', early);
      this._setState(S.INCOMING);
    }
    if (this.state === S.INCOMING) this._armRingTimer();
  }

  _onCallerId(cid) {
    if (this.state === S.INCOMING && this.call) {
      Object.assign(this.call, { number: cid.number, name: cid.name, display: cid.display });
      this.emit('change');
    } else if (this.state === S.IDLE) {
      this._earlyCid = { cid, at: Date.now() };
    }
  }

  _onProgress(e) {
    if (this.state !== S.CALLING) return;
    log.info('call', `Call progress: ${e}`);
    if (e === 'ringing') {
      this.progress = 'ringing';
      this.emit('change');
    } else if (e === 'busy') {
      this._notice('warn', 'Line busy');
      this.hangup('busy');
    } else if (e === 'answered') {
      this._markAnswered();
    }
  }

  /** What LineTones heard: the EPABX's ringback, busy tone or an answer. */
  _onTone(e) {
    if (e !== 'answered') this.epabx = true;
    if (this.state === S.CALLING && this.settings.get('callProgress')) this._onProgress(e);
    else if (this.state === S.ACTIVE && e === 'busy') {
      log.info('call', 'Busy tone: the far end hung up');
      this.hangup('remote');
    }
  }

  _markAnswered() {
    if (this.state !== S.CALLING || !this.call) return;
    this.call.answeredAt = Date.now();
    this.progress = '';
    this.monitor.configure({ progress: false });
    this._setState(S.ACTIVE);
  }

  _onModemEvent({ name }) {
    const st = this.state;
    switch (name) {
      case 'voiceend':   // modem left duplex on its own
      case 'linedrop':   // <DLE>P — remote hangup with -STE=4
      case 'loopbreak':
      case 'etx':
        if (VOICE.has(st)) this.hangup('remote');
        break;
      case 'busy':
        // On the EPABX the modem also reports busy while people talk (seen
        // twice in one call): there, it counts only with the busy tone heard.
        if (this.epabx && !this.tones.busyTone) {
          log.info('call', 'Busy report with no busy tone on the line: ignored');
          break;
        }
        if (st === S.DIALING || st === S.CALLING) {
          this._notice('warn', 'Line busy');
          this.hangup('busy');
        } else if (st === S.ACTIVE) this.hangup('remote');
        break;
      case 'dialtone':   // exchange put dial tone back: far end is gone
      case 'silence':    // +VSD presumed-hangup timeout
        if (st === S.ACTIVE) this.hangup('remote');
        break;
      case 'ringback':
        if (st === S.CALLING && !this.progress) {
          this.progress = 'ringing';
          this.emit('change');
        }
        break;
      case 'answertone':
        if (st === S.CALLING) this._markAnswered();
        break;
    }
  }

  _bindModem() {
    const m = this.modem;
    m.on('ring', () => this._onRing());
    m.on('callerid', (cid) => this._onCallerId(cid));
    m.on('event', (e) => this._onModemEvent(e));
    m.on('dtmf', (d) => this.emit('dtmf', d));
    m.on('audio', (bytes) => {
      this.audio.feedRx(bytes);
      if (this.state === S.CALLING || this.state === S.ACTIVE) {
        if (this._rxScratch.length < bytes.length) this._rxScratch = new Float32Array(bytes.length);
        const samples = decodeUlaw(bytes, this._rxScratch.subarray(0, bytes.length));
        this.monitor.push(samples);
        for (const e of this.tones.push(samples)) this._onTone(e);
      }
    });
    m.on('close', ({ reason, lost }) => {
      if (lost) this._notice('error', `Modem lost: ${reason}`);
      if (this.inCall) this.hangup('lost');
      else this._setState(S.OFFLINE);
    });
  }
}

/** @param {CallRecord} call @param {string} reason */
function outcomeOf(call, reason) {
  if (call.direction === 'in') {
    if (call.answeredAt) return 'answered';
    return reason === 'declined' ? 'declined' : 'missed';
  }
  if (reason === 'busy') return 'busy';
  if (reason === 'failed' || (reason === 'lost' && !call.connectedAt)) return 'failed';
  return call.connectedAt ? 'completed' : 'cancelled';
}
