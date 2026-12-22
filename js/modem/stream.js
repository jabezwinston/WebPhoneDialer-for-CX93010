// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Byte-level parser for everything the modem sends.
 *
 * The serial link carries two kinds of traffic:
 *  - command mode: CR/LF text lines, with <DLE><code> events interleaved
 *    (the CX93010 reports RING as <DLE>R even before +VTR);
 *  - voice mode (after CONNECT to +VTR): Mu-law bytes, DLE-shielded, ending
 *    with <DLE><ETX> followed by OK in command mode again.
 *
 * Mode switches can land in the middle of a USB read, so the parser works
 * byte by byte and the line callback may call `enterVoice()` to make the
 * remaining bytes of the same chunk count as audio.
 */

import { DLE, ETX, SUB, DLE_EVENTS, DTMF_DIGITS } from './codes.js';

/**
 * @typedef {object} StreamHandlers
 * @property {(line: string) => void} [onLine]        text line (CR/LF stripped, non-empty)
 * @property {(audio: Uint8Array) => void} [onAudio]   unshielded Mu-law bytes
 * @property {(name: string, code: string) => void} [onEvent]  <DLE> event (see DLE_EVENTS)
 * @property {(digit: string) => void} [onDtmf]        <DLE><digit> received
 * @property {() => void} [onVoiceEnd]                 <DLE><ETX> in voice mode
 */

const MAX_LINE = 512;

export class ModemStream {
  /** @param {StreamHandlers} handlers */
  constructor(handlers = {}) {
    this.h = handlers;
    this.voice = false;
    this._dle = false;
    this._line = '';
    /** @type {Uint8Array} */
    this._audio = new Uint8Array(4096);
    this._audioLen = 0;
  }

  /** Switch to voice-data parsing (call from onLine when CONNECT arrives). */
  enterVoice() {
    this.voice = true;
    this._dle = false;
    this._line = '';
  }

  /** Force command-mode parsing (used if the modem never sends <DLE><ETX>). */
  exitVoice() {
    this._flushAudio();
    this.voice = false;
    this._dle = false;
  }

  /** @param {Uint8Array} bytes */
  feed(bytes) {
    if (this._audio.length < bytes.length * 2) {
      this._audio = new Uint8Array(bytes.length * 2);
    }
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];

      if (this._dle) {
        this._dle = false;
        if (this.voice) this._voiceCode(b);
        else this._commandCode(b);
        continue;
      }
      if (b === DLE) {
        this._dle = true;
        continue;
      }
      if (this.voice) {
        this._audio[this._audioLen++] = b;
      } else {
        this._text(b);
      }
    }
    this._flushAudio();
  }

  // ---- internals ----

  _voiceCode(b) {
    if (b === DLE) {
      this._audio[this._audioLen++] = DLE;
      return;
    }
    if (b === SUB) {
      // <DLE><SUB> stands for two consecutive DLE data bytes.
      this._audio[this._audioLen++] = DLE;
      this._audio[this._audioLen++] = DLE;
      return;
    }
    this._flushAudio();
    if (b === ETX) {
      this.voice = false;
      this._line = '';
      this.h.onVoiceEnd?.();
      return;
    }
    this._dispatchCode(b);
  }

  _commandCode(b) {
    if (b === ETX) {
      // <DLE><ETX> outside voice mode: the modem released a voice state.
      this.h.onEvent?.('etx', 'ETX');
      return;
    }
    if (b === DLE) return; // stray escaped DLE in text — ignore
    this._dispatchCode(b);
  }

  _dispatchCode(b) {
    const ch = String.fromCharCode(b);
    if (DTMF_DIGITS.includes(ch)) {
      this.h.onDtmf?.(ch);
      return;
    }
    this.h.onEvent?.(DLE_EVENTS[ch] ?? 'unknown', ch);
  }

  _text(b) {
    if (b === 0x0a) {
      const line = this._line.trim();
      this._line = '';
      if (line) this.h.onLine?.(line);
      return;
    }
    if (b === 0x0d) {
      // CR alone does not end a line: chunks often split "\r" | "\n".
      this._line += ' ';
      return;
    }
    if (b < 0x20 || b > 0x7e) return; // drop non-printables
    if (this._line.length < MAX_LINE) this._line += String.fromCharCode(b);
  }

  _flushAudio() {
    if (this._audioLen === 0) return;
    const chunk = this._audio.slice(0, this._audioLen);
    this._audioLen = 0;
    this.h.onAudio?.(chunk);
  }
}

/**
 * DLE-shield outgoing voice data: every 0x10 byte is doubled.
 * @param {Uint8Array} data
 * @returns {Uint8Array}
 */
export function shield(data) {
  let extra = 0;
  for (let i = 0; i < data.length; i++) if (data[i] === DLE) extra++;
  if (extra === 0) return data;
  const out = new Uint8Array(data.length + extra);
  let j = 0;
  for (let i = 0; i < data.length; i++) {
    out[j++] = data[i];
    if (data[i] === DLE) out[j++] = DLE;
  }
  return out;
}
