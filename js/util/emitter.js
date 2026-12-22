// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Minimal event emitter. Works in window, worker and Node scopes
 * (EventTarget/CustomEvent are not available everywhere we run tests).
 */
export class Emitter {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._handlers = new Map();
  }

  /**
   * Subscribe to an event. Returns an unsubscribe function.
   * @param {string} type
   * @param {(detail: any) => void} fn
   */
  on(type, fn) {
    let set = this._handlers.get(type);
    if (!set) this._handlers.set(type, (set = new Set()));
    set.add(fn);
    return () => set.delete(fn);
  }

  /** Subscribe for a single emission. */
  once(type, fn) {
    const off = this.on(type, (d) => { off(); fn(d); });
    return off;
  }

  /**
   * @param {string} type
   * @param {any} [detail]
   */
  emit(type, detail) {
    const set = this._handlers.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(detail);
      } catch (err) {
        // A broken listener must never break the emitter (e.g. the serial
        // read loop), so report and carry on.
        console.error(`[emitter] '${type}' handler failed:`, err);
      }
    }
  }
}
