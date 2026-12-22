// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Application log: a bounded ring of entries that the Diagnostics panel
 * renders live, mirrored to the devtools console.
 *
 * Channels:
 *   tx    — AT command written to the modem
 *   rx    — text line received from the modem
 *   dle   — <DLE> shielded event received
 *   call  — call state machine
 *   audio — audio engine / worklet
 *   sys   — everything else (connection, init, errors)
 */

import { Emitter } from './emitter.js';

const MAX_ENTRIES = 1500;

const CONSOLE_STYLE = {
  tx: 'color:#0e7490',
  rx: 'color:#7c3aed',
  dle: 'color:#c2410c',
  call: 'color:#15803d',
  audio: 'color:#2563eb',
  sys: 'color:#6b7280',
};

class Log extends Emitter {
  constructor() {
    super();
    /** @type {{t:number, ch:string, level:string, msg:string}[]} */
    this.entries = [];
    this.mirrorToConsole = true;
  }

  /**
   * @param {'tx'|'rx'|'dle'|'call'|'audio'|'sys'} ch
   * @param {string} msg
   * @param {'info'|'warn'|'error'} [level]
   */
  add(ch, msg, level = 'info') {
    const entry = { t: Date.now(), ch, level, msg };
    this.entries.push(entry);
    if (this.entries.length > MAX_ENTRIES) {
      this.entries.splice(0, this.entries.length - MAX_ENTRIES);
    }
    if (this.mirrorToConsole && typeof console !== 'undefined') {
      const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      fn(`%c[${ch}] ${msg}`, CONSOLE_STYLE[ch] || '');
    }
    this.emit('entry', entry);
  }

  info(ch, msg) { this.add(ch, msg, 'info'); }
  warn(ch, msg) { this.add(ch, msg, 'warn'); }
  error(ch, msg) { this.add(ch, msg, 'error'); }

  clear() {
    this.entries = [];
    this.emit('clear');
  }

  /** Plain-text export for bug reports. */
  toText() {
    return this.entries
      .map((e) => `${new Date(e.t).toISOString()} ${e.ch.padEnd(5)} ${e.level === 'info' ? '' : e.level.toUpperCase() + ' '}${e.msg}`)
      .join('\n');
  }
}

export const log = new Log();
