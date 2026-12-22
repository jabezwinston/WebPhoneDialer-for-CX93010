// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * User settings with persistence and change notifications.
 * Hardware timings default to the values verified on a real CX93010.
 */

import { Emitter } from './util/emitter.js';
import { load, save } from './util/store.js';

export const DEFAULT_SETTINGS = Object.freeze({
  // Connection
  transport: 'auto',        // 'auto' | 'serial' | 'usb'
  deviceFilter: true,       // only offer Conexant (VID 0x0572) devices in the picker
  autoReconnect: true,      // reopen a previously granted port on load / replug

  // Audio
  micId: '',
  speakerId: '',
  aec: 'wasm',              // 'wasm' | 'browser' | 'off'
  noiseSuppression: false,
  autoGain: true,
  micGain: 1.0,             // 0 – 2
  volume: 0.8,              // 0 – 1
  ringVolume: 0.6,          // 0 – 1

  // Line / dialing (hardware-verified defaults)
  country: '53',            // +GCI code (codes.js COUNTRIES), '' = the modem's own; India: the EPABX busy tone is reported
  dialToneWaitMs: 800,      // off-hook → first DTMF digit
  dtmfToneMs: 180,
  dtmfGapMs: 120,
  pauseMs: 2000,            // ',' in a dial string
  deadLineSec: 15,          // silent-line remote-hangup watchdog (0 = off)
  ringTimeoutSec: 5,        // no RING for this long → caller gave up
  callProgress: true,       // detect ringback / busy / answer on outgoing calls

  // Appearance & notifications
  theme: 'system',          // 'system' | 'light' | 'dark'
  notifications: false,
});

class Settings extends Emitter {
  constructor() {
    super();
    this._values = { ...DEFAULT_SETTINGS, ...load('settings', {}) };
  }

  /** @param {keyof typeof DEFAULT_SETTINGS} key */
  get(key) {
    return this._values[key];
  }

  /** Snapshot of every setting. */
  all() {
    return { ...this._values };
  }

  /**
   * @param {keyof typeof DEFAULT_SETTINGS} key
   * @param {any} value
   */
  set(key, value) {
    if (!(key in DEFAULT_SETTINGS) || this._values[key] === value) return;
    this._values[key] = value;
    save('settings', this._values);
    this.emit('change', { key, value });
    this.emit(`change:${key}`, value);
  }

  reset() {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) this.set(/** @type {any} */ (k), v);
  }
}

export const settings = new Settings();
