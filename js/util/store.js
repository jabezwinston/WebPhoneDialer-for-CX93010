// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * localStorage wrapper that never throws: storage can be unavailable
 * (private windows, blocked site data), in which case values live only for
 * the session.
 */

const PREFIX = 'phonedialer.';
const memory = new Map();

function storage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * @template T
 * @param {string} key
 * @param {T} fallback
 * @returns {T}
 */
export function load(key, fallback) {
  const k = PREFIX + key;
  try {
    const raw = storage()?.getItem(k);
    if (raw != null) return JSON.parse(raw);
  } catch { /* fall through */ }
  return memory.has(k) ? memory.get(k) : fallback;
}

/**
 * @param {string} key
 * @param {any} value
 */
export function save(key, value) {
  const k = PREFIX + key;
  memory.set(k, value);
  try {
    storage()?.setItem(k, JSON.stringify(value));
  } catch { /* memory copy is enough */ }
}
