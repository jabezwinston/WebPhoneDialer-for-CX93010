// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Recents tab: call history grouped by day. */

import { recents } from '../call/recents.js';
import { CallState as S } from '../call/call-manager.js';
import { load, save } from '../util/store.js';
import { $$, h, icon, button, formatDuration, formatClock, formatDay } from './dom.js';

const OUTCOME_LABEL = {
  completed: 'Outgoing',
  cancelled: 'Cancelled',
  busy: 'Busy',
  failed: 'Failed',
  answered: 'Incoming',
  missed: 'Missed',
  declined: 'Declined',
};

const ICON = { in: 'phone-in', out: 'phone-out', missed: 'phone-missed' };
const SEEN_KEY = 'recentsSeenAt';

export class RecentsView {
  /**
   * @param {HTMLElement} root
   * @param {{cm: import('../call/call-manager.js').CallManager,
   *          onPick: (number: string) => void,
   *          onCall: (number: string) => void}} deps
   */
  constructor(root, { cm, onPick, onCall }) {
    this.root = root;
    this.cm = cm;
    this.onPick = onPick;
    this.onCall = onCall;
    this.seenAt = load(SEEN_KEY, 0) || Date.now();
    recents.on('change', () => this.render());
    cm.on('state', () => this._updateCallButtons());
    setInterval(() => this.render(), 60000);
    this.render();
  }

  setVisible(v) {
    this.visible = v;
    this._badge();
  }

  render() {
    const items = recents.items;
    const head = h('div', { class: 'panel-head' },
      h('h2', { text: 'Recent calls' }),
      items.length > 0 && button('trash', 'Clear all', () => recents.clear(), 'btn-ghost'),
    );

    if (!items.length) {
      this.root.replaceChildren(head, h('div', { class: 'empty' }, icon('clock'),
        h('div', { text: 'No calls yet' }),
        h('div', { text: 'Calls you make and receive will appear here.' })));
      this._badge();
      return;
    }

    const list = h('ul', { class: 'recents' });
    let lastDay = '';
    for (const item of items) {
      const day = formatDay(item.startedAt);
      if (day !== lastDay) {
        list.append(h('li', { class: 'day', text: day }));
        lastDay = day;
      }
      list.append(this._row(item));
    }
    this.root.replaceChildren(head, list);
    this._updateCallButtons();
    this._badge();
  }

  _row(item) {
    const title = item.name || item.display || item.number || 'Unknown';
    const meta = [OUTCOME_LABEL[item.outcome] ?? item.outcome, formatClock(item.startedAt)];
    if (item.durationSec > 0) meta.push(formatDuration(item.durationSec));
    if (item.name && item.display) meta.unshift(item.display);
    const dialable = /[0-9]/.test(item.number);
    const kind = item.outcome === 'missed' ? 'missed' : item.direction;

    return h('li', { class: 'recent', dataset: { outcome: item.outcome } },
      h('span', { class: 'recent-icon', title: OUTCOME_LABEL[item.outcome] }, icon(ICON[kind])),
      h('button', {
        type: 'button',
        class: 'recent-main',
        title: dialable ? 'Put this number in the dialer' : '',
        disabled: !dialable,
        onclick: () => this.onPick(item.number),
      },
        h('span', { class: 'recent-title', text: title }),
        h('span', { class: 'recent-meta', text: meta.join(' · ') }),
      ),
      h('span', { class: 'recent-actions' },
        h('button', {
          type: 'button',
          class: 'icon-btn remove',
          'aria-label': 'Remove from history',
          title: 'Remove',
          onclick: () => recents.remove(item.id),
        }, icon('x')),
        dialable && h('button', {
          type: 'button',
          class: 'icon-btn ok call',
          'aria-label': `Call ${item.number}`,
          title: 'Call back',
          onclick: () => this.onCall(item.number),
        }, icon('phone')),
      ),
    );
  }

  _updateCallButtons() {
    for (const b of $$('.call', this.root)) b.disabled = this.cm.state !== S.IDLE;
  }

  /** Count missed calls since the tab was last open; an open tab clears them. */
  _badge() {
    if (this.visible) {
      this.seenAt = Date.now();
      save(SEEN_KEY, this.seenAt);
    }
    const n = recents.items.filter((i) => i.outcome === 'missed' && i.startedAt > this.seenAt).length;
    for (const b of $$('[data-missed]')) {
      b.hidden = n === 0;
      b.textContent = String(n);
    }
  }
}
