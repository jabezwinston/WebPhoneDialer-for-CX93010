// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Recent-calls list persisted in the browser. */

import { Emitter } from '../util/emitter.js';
import { load, save } from '../util/store.js';

const KEY = 'recents';
const MAX = 200;

/**
 * @typedef {object} RecentCall
 * @property {string} id
 * @property {'in'|'out'} direction
 * @property {string} number
 * @property {string} name
 * @property {string} display
 * @property {number} startedAt
 * @property {number} durationSec  talk time (0 when never connected)
 * @property {string} outcome
 */

class Recents extends Emitter {
  constructor() {
    super();
    /** @type {RecentCall[]} */
    this.items = load(KEY, []);
  }

  /** @param {import('./call-manager.js').CallRecord} call */
  add(call) {
    const from = call.answeredAt ?? call.connectedAt;
    const item = {
      id: call.id,
      direction: call.direction,
      number: call.number,
      name: call.name,
      display: call.display,
      startedAt: call.startedAt,
      durationSec: from && call.endedAt ? Math.max(0, Math.round((call.endedAt - from) / 1000)) : 0,
      outcome: call.outcome ?? 'completed',
    };
    this.items = [item, ...this.items].slice(0, MAX);
    save(KEY, this.items);
    this.emit('change');
  }

  remove(id) {
    this.items = this.items.filter((i) => i.id !== id);
    save(KEY, this.items);
    this.emit('change');
  }

  clear() {
    this.items = [];
    save(KEY, this.items);
    this.emit('change');
  }
}

export const recents = new Recents();
