// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Tiny DOM and formatting helpers for the views. */

/** @param {string} sel @param {ParentNode} [root] */
export const $ = (sel, root = document) => /** @type {HTMLElement} */ (root.querySelector(sel));
export const $$ = (sel, root = document) => /** @type {HTMLElement[]} */ ([...root.querySelectorAll(sel)]);

/**
 * Create an element. `attrs` keys: `class`, `text`, `on<Event>`, `dataset`,
 * boolean attributes, or anything else as an attribute.
 * @param {string} tag
 * @param {Record<string, any>|null} [attrs]
 * @param {...(Node|string|null|undefined|false)} children
 */
export function h(tag, attrs = null, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  el.append(...children.filter((c) => c != null && c !== false));
  return el;
}

/** <svg class="icon"><use href="#i-name"/></svg> */
export function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  return t.content.firstElementChild;
}

/** Small button with an icon and a label. */
export const button = (iconName, label, onclick, cls = '') =>
  h('button', { type: 'button', class: `btn btn-sm ${cls}`.trim(), onclick }, icon(iconName), label);

/** 75 → "1:15", 3725 → "1:02:05" */
export function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
}

const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const dateFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

export const formatClock = (t) => timeFmt.format(t);

/** "Today", "Yesterday", "Monday", "3 Nov 2026" */
export function formatDay(t, now = Date.now()) {
  const start = (x) => new Date(new Date(x).toDateString()).getTime();
  const days = Math.round((start(now) - start(t)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return dayFmt.format(t);
  return dateFmt.format(t);
}

/** Download text as a file. */
export function downloadText(filename, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
