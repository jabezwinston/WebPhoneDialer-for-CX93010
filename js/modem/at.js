// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * AT response classification and caller-ID assembly. Pure functions/classes —
 * no I/O — so they are unit-tested directly.
 */

const FINAL_OK = /^(OK|CONNECT(\s.*)?|VCON)$/i;
const FINAL_ERR = /^(ERROR|NO CARRIER|NO DIAL ?TONE|NO ANSWER|BUSY|NO LINE REVERSAL DETECTED)$/i;
const RING = /^RING\s*\d*$/i;
const CID = /^(DATE|TIME|NMBR|NAME|MESG|DDN_NMBR)\s*=\s*(.*)$/i;

/**
 * @typedef {{kind:'final', ok:boolean, code:string}
 *   | {kind:'ring'}
 *   | {kind:'cid', key:string, value:string}
 *   | {kind:'text', text:string}} LineKind
 */

/**
 * Numeric result codes (ATV0) are deliberately not recognised: init sets V1,
 * and a bare digit is far more often a query reply ("AT+VLS?" → "0").
 * The one exception is "2" (RING) while no command is pending — see
 * `isNumericRing`.
 *
 * @param {string} line trimmed, non-empty
 * @returns {LineKind}
 */
export function classifyLine(line) {
  if (RING.test(line)) return { kind: 'ring' };
  if (FINAL_OK.test(line)) return { kind: 'final', ok: true, code: line.toUpperCase() };
  if (FINAL_ERR.test(line)) return { kind: 'final', ok: false, code: line.toUpperCase() };
  const cid = CID.exec(line);
  if (cid) return { kind: 'cid', key: cid[1].toUpperCase(), value: cid[2].trim() };
  return { kind: 'text', text: line };
}

/** Numeric RING result code — only meaningful when no command awaits a reply. */
export const isNumericRing = (line) => line === '2';

/** True when `line` is the modem echoing the command we just sent. */
export function isEcho(line, cmd) {
  return line.replace(/\s+/g, '').toUpperCase() === cmd.replace(/\s+/g, '').toUpperCase();
}

/**
 * @typedef {object} CallerId
 * @property {string} number   raw NMBR ('' if absent)
 * @property {string} name
 * @property {string} date     MMDD
 * @property {string} time     HHMM
 * @property {string} display  human-readable number ("Private", "Unavailable", …)
 */

/** NMBR/NAME placeholders defined by Bellcore/ETSI caller-ID. */
const CID_PLACEHOLDER = { P: 'Private', O: 'Unavailable' };

/**
 * Collects caller-ID fields between rings. Emits once per call: as soon as
 * NMBR arrives, or on the second ring if only partial data came.
 */
export class CallerIdCollector {
  /** @param {(cid: CallerId) => void} onCallerId */
  constructor(onCallerId) {
    this.onCallerId = onCallerId;
    this.reset();
  }

  reset() {
    this._fields = {};
    this._rings = 0;
    this._sent = false;
  }

  ring() {
    this._rings++;
    if (this._rings >= 2 && !this._sent && Object.keys(this._fields).length > 0) {
      this._dispatch();
    }
  }

  /** @param {string} key @param {string} value */
  field(key, value) {
    this._fields[key] = value;
    if (key === 'NMBR' && !this._sent) this._dispatch();
  }

  _dispatch() {
    this._sent = true;
    const f = this._fields;
    const number = f.NMBR ?? f.DDN_NMBR ?? '';
    const name = f.NAME && !CID_PLACEHOLDER[f.NAME] ? f.NAME : '';
    this.onCallerId({
      number,
      name,
      date: f.DATE ?? '',
      time: f.TIME ?? '',
      display: CID_PLACEHOLDER[number] ?? (number || 'Unknown'),
    });
  }
}
