// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Phone card: display, keypad, call controls and the incoming-call overlay. */

import { CallState as S } from '../call/call-manager.js';
import { sanitizeDialString } from '../dsp/dtmf.js';
import { settings } from '../settings.js';
import { $, $$, icon, formatDuration } from './dom.js';

const STATUS = {
  [S.OFFLINE]: 'Not connected',
  [S.CONNECTING]: 'Connecting to modem…',
  [S.FAULT]: 'Modem not responding',
  [S.IDLE]: 'Ready',
  [S.INCOMING]: 'Incoming call',
  [S.ANSWERING]: 'Answering…',
  [S.DIALING]: 'Dialing…',
  [S.CALLING]: 'Calling…',
  [S.ACTIVE]: 'In call',
  [S.ENDING]: 'Call ended',
};

const CALL_VIEW = new Set([S.ANSWERING, S.DIALING, S.CALLING, S.ACTIVE, S.ENDING]);
const HANGUP_ENABLED = new Set([S.ANSWERING, S.DIALING, S.CALLING, S.ACTIVE]);
const DTMF_STATES = new Set([S.CALLING, S.ACTIVE]);
const MAX_DIGITS = 40;
const LONG_PRESS_MS = 550;

export class PhoneView {
  /**
   * @param {{cm: import('../call/call-manager.js').CallManager,
   *          audio: import('../audio/engine.js').AudioEngine}} deps
   */
  constructor({ cm, audio }) {
    this.cm = cm;
    this.audio = audio;
    this.digits = '';
    this.lastDialed = '';
    this.dtmfSent = '';
    this.keypadOpen = false;
    this._flashTimer = 0;
    this._flash = '';

    this.el = {
      card: $('#phone'),
      banner: $('#banner'),
      bannerText: $('#banner-text'),
      status: $('#status-label'),
      timer: $('#status-timer'),
      name: $('#display-name'),
      number: $('#display-number'),
      sub: $('#display-sub'),
      call: $('#btn-call'),
      backspace: $('#btn-backspace'),
      mute: $('#btn-mute'),
      keypadBtn: $('#btn-keypad'),
      hideKeypad: $('#btn-hide-keypad'),
      volume: /** @type {HTMLInputElement} */ ($('#call-volume')),
      incoming: $('#incoming'),
      incomingName: $('#incoming-name'),
      incomingNumber: $('#incoming-number'),
      incomingAvatar: $('#incoming-avatar'),
      answer: $('#btn-answer'),
      decline: $('#btn-decline'),
    };

    this._bind();
    cm.on('change', () => this.render());
    cm.on('state', ({ to }) => {
      if (to === S.DIALING || to === S.ANSWERING) {
        this.dtmfSent = '';
        this.keypadOpen = false;
      }
    });
    cm.on('dtmf', (d) => this.flash(`Received tone ${d}`));
    settings.on('change:volume', (v) => { this.el.volume.value = String(v); });
    this.el.volume.value = String(settings.get('volume'));
    setInterval(() => this.renderTimer(), 1000);
    this.render();
  }

  // ------------------------------------------------------------ public

  /** Put a number in the display (e.g. from Recents). */
  setNumber(number) {
    if (this.cm.inCall) return;
    this.digits = sanitizeDialString(number).slice(0, MAX_DIGITS);
    this.render();
  }

  /** Show a persistent warning above the display ('' hides it). */
  setBanner(text) {
    this.el.banner.hidden = !text;
    this.el.bannerText.textContent = text;
  }

  flash(text) {
    this._flash = text;
    clearTimeout(this._flashTimer);
    this._flashTimer = setTimeout(() => {
      this._flash = '';
      this.render();
    }, 2500);
    this.render();
  }

  // ------------------------------------------------------------ actions

  press(key) {
    this.audio.unlock();
    const st = this.cm.state;
    if (DTMF_STATES.has(st)) {
      this.cm.sendDigit(key);
      this.dtmfSent = (this.dtmfSent + key).slice(-24);
      this.render();
      return;
    }
    if (CALL_VIEW.has(st) || st === S.INCOMING) return;
    if (this.digits.length >= MAX_DIGITS) return;
    this.digits += key;
    if (key !== ',') this.audio.tones.key(key, settings.get('volume'));
    this.render();
  }

  backspace() {
    if (this.cm.inCall) return;
    this.digits = this.digits.slice(0, -1);
    this.render();
  }

  clear() {
    if (this.cm.inCall) return;
    this.digits = '';
    this.render();
  }

  /** Call button / Enter. */
  primary() {
    this.audio.unlock();
    const st = this.cm.state;
    if (st === S.INCOMING) {
      this.cm.answer();
    } else if (HANGUP_ENABLED.has(st)) {
      this.cm.hangup('local');
    } else if (st === S.IDLE) {
      if (!this.digits && this.lastDialed) {
        this.digits = this.lastDialed; // first press recalls, second dials
        this.render();
        return;
      }
      if (!this.digits) return;
      this.lastDialed = this.digits;
      const number = this.digits;
      this.digits = '';
      this.cm.dial(number);
    }
  }

  /** Escape. */
  secondary() {
    const st = this.cm.state;
    if (st === S.INCOMING) this.cm.decline();
    else if (HANGUP_ENABLED.has(st)) this.cm.hangup('local');
    else this.clear();
  }

  toggleMute() {
    if (!DTMF_STATES.has(this.cm.state) && this.cm.state !== S.DIALING) return;
    this.cm.setMuted(!this.cm.muted);
  }

  // ------------------------------------------------------------ rendering

  render() {
    const { cm, el } = this;
    const st = cm.state;
    const call = cm.call;
    const callView = CALL_VIEW.has(st) && !!call;

    el.card.dataset.state = st;
    el.card.dataset.mode = callView ? 'call' : 'dial';
    el.card.dataset.keypad = this.keypadOpen ? 'open' : 'closed';

    el.status.textContent = st === S.CALLING && cm.progress === 'ringing' ? 'Ringing…' : STATUS[st];

    // Main display
    const number = (!callView ? this.digits : call.direction === 'in' ? call.display : call.number) || '';
    el.name.textContent = callView ? call.name : '';
    el.number.textContent = number || (st === S.OFFLINE ? 'Connect the modem to start' : 'Enter a number');
    el.number.classList.toggle('placeholder', !number);
    el.number.dataset.size = number.length > 22 ? 'xs' : number.length > 16 ? 's' : number.length > 12 ? 'm' : '';

    let sub = this._flash;
    if (!sub && callView && this.dtmfSent) sub = `Tones sent: ${this.dtmfSent}`;
    if (!sub && callView && cm.muted) sub = 'Microphone muted';
    if (!sub && st === S.FAULT) sub = cm.lastError;
    el.sub.textContent = sub;
    el.sub.classList.toggle('flash', !!this._flash);

    // Call / end button
    el.call.classList.toggle('end', callView);
    el.call.setAttribute('aria-label', callView ? 'End call' : 'Call');
    el.call.title = callView ? 'End call (Esc)' : 'Call (Enter)';
    el.call.disabled = callView
      ? !HANGUP_ENABLED.has(st)
      : st !== S.IDLE || (!this.digits && !this.lastDialed);
    el.backspace.disabled = !this.digits || callView;

    // In-call controls
    const canMute = st === S.DIALING || DTMF_STATES.has(st);
    el.mute.disabled = !canMute;
    el.mute.setAttribute('aria-pressed', String(cm.muted));
    el.mute.querySelector('.ring').replaceChildren(icon(cm.muted ? 'mic-off' : 'mic'));
    el.mute.lastElementChild.textContent = cm.muted ? 'Unmute' : 'Mute';
    el.keypadBtn.disabled = !DTMF_STATES.has(st);
    el.keypadBtn.setAttribute('aria-pressed', String(this.keypadOpen));

    for (const k of $$('.key', el.card)) {
      /** @type {HTMLButtonElement} */ (k).disabled = callView ? !DTMF_STATES.has(st) : st === S.INCOMING;
    }

    // Incoming overlay
    const incoming = st === S.INCOMING && !!call;
    el.incoming.hidden = !incoming;
    if (incoming) {
      el.incomingName.textContent = call.name || call.display || 'Unknown caller';
      el.incomingNumber.textContent = call.name ? call.display : '';
      const initials = (call.name || '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();
      el.incomingAvatar.replaceChildren(initials || icon('phone-in'));
    }

    this.renderTimer();
  }

  renderTimer() {
    const call = this.cm.call;
    const st = this.cm.state;
    const from = call && (call.answeredAt ?? call.connectedAt);
    const show = from && (st === S.CALLING || st === S.ACTIVE || st === S.ENDING);
    const end = st === S.ENDING && call?.endedAt ? call.endedAt : Date.now();
    this.el.timer.textContent = show ? formatDuration((end - from) / 1000) : '';
  }

  // ------------------------------------------------------------ input

  _bind() {
    const { el } = this;

    for (const key of $$('.key', el.card)) {
      const k = key.dataset.key;
      const lp = k === '*' ? longPress(key, () => this.press(',')) : null;
      key.addEventListener('click', () => {
        if (lp?.fired()) return;
        this.press(k);
      });
    }

    const lpBack = longPress(el.backspace, () => this.clear());
    el.backspace.addEventListener('click', () => {
      if (!lpBack.fired()) this.backspace();
    });

    el.call.addEventListener('click', () => this.primary());
    el.answer.addEventListener('click', () => this.primary());
    el.decline.addEventListener('click', () => this.cm.decline());
    el.mute.addEventListener('click', () => this.toggleMute());
    el.keypadBtn.addEventListener('click', () => {
      this.keypadOpen = !this.keypadOpen;
      this.render();
    });
    el.hideKeypad.addEventListener('click', () => {
      this.keypadOpen = false;
      this.render();
    });
    el.volume.addEventListener('input', () => settings.set('volume', Number(el.volume.value)));

    document.addEventListener('keydown', (e) => this._onKey(e));
    document.addEventListener('paste', (e) => {
      if (isEditable(e.target) || this.cm.inCall) return;
      const text = e.clipboardData?.getData('text') ?? '';
      const clean = sanitizeDialString(text);
      if (!clean) return;
      e.preventDefault();
      this.digits = (this.digits + clean).slice(0, MAX_DIGITS);
      this.render();
    });
  }

  _onKey(e) {
    if (isEditable(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
    const k = e.key;
    if (/^[0-9*#]$/.test(k)) {
      e.preventDefault();
      this.press(k);
      const btn = /** @type {HTMLElement|null} */ (this.el.card.querySelector(`.key[data-key="${CSS.escape(k)}"]`));
      if (btn && !btn.offsetParent) return;
      btn?.classList.add('pressed');
      setTimeout(() => btn?.classList.remove('pressed'), 120);
    } else if (k === ',' || k === 'p' || k === 'P') {
      e.preventDefault();
      if (!this.cm.inCall) this.press(',');
    } else if (k === 'Enter') {
      const t = /** @type {HTMLElement} */ (e.target);
      // A focused keypad key would otherwise repeat its digit; other buttons act normally.
      if (t.closest?.('button') && !t.closest('.key')) return;
      e.preventDefault();
      this.primary();
    } else if (k === 'Escape') {
      e.preventDefault();
      this.secondary();
    } else if (k === 'Backspace') {
      e.preventDefault();
      this.backspace();
    } else if ((k === 'm' || k === 'M') && this.cm.inCall) {
      e.preventDefault();
      this.toggleMute();
    }
  }
}

function isEditable(t) {
  const el = /** @type {HTMLElement} */ (t);
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

/**
 * Fire `onLong` after holding `el`; `fired()` tells the click handler to
 * skip the short-press action that follows.
 */
function longPress(el, onLong) {
  let timer = 0;
  let fired = false;
  const start = (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    fired = false;
    clearTimeout(timer);
    timer = setTimeout(() => {
      fired = true;
      navigator.vibrate?.(15);
      onLong();
    }, LONG_PRESS_MS);
  };
  const cancel = () => clearTimeout(timer);
  el.addEventListener('pointerdown', start);
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) el.addEventListener(type, cancel);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  return {
    fired() {
      const f = fired;
      fired = false;
      return f;
    },
  };
}
