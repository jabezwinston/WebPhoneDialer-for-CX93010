// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Small async helpers shared across modules. */

/**
 * Resolve after `ms`, or reject with an AbortError if `signal` aborts first.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

export const isAbort = (err) => err?.name === 'AbortError';

/**
 * Serializes async operations: each `run(fn)` starts only after the previous
 * one has settled. A failure never blocks the queue.
 */
export class SerialQueue {
  constructor() {
    this._tail = Promise.resolve();
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  run(fn) {
    const task = this._tail.then(fn);
    this._tail = task.catch(() => {});
    return task;
  }
}
