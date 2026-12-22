// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * App shell: navigation (tabs on desktop, bottom bar on mobile), the
 * connection pill, toasts, theme, and everything that happens around an
 * incoming call (ringer, vibration, notification, wake lock).
 */

import { CallState as S } from '../call/call-manager.js';
import { settings } from '../settings.js';
import { load, save } from '../util/store.js';
import { TRANSPORT_LABEL } from '../serial/transport.js';
import { $, $$, h, icon } from './dom.js';

const MOBILE = window.matchMedia('(max-width: 899px)');
const SIDE_TABS = ['recents', 'diagnostics', 'settings'];
const IN_CALL = new Set([S.ANSWERING, S.DIALING, S.CALLING, S.ACTIVE]);
/** Connection pill per call state: [indicator, label]. */
const PILL = {
  [S.OFFLINE]: ['offline', 'Offline'],
  [S.CONNECTING]: ['working', 'Connecting…'],
  [S.FAULT]: ['fault', 'Modem error'],
  [S.IDLE]: ['ready', 'Ready'],
  [S.INCOMING]: ['busy', 'Ringing'],
  [S.ENDING]: ['working', 'Ending call'],
};
const RING_VIBRATION = [400, 200, 400, 2000];

export class Shell {
  /**
   * @param {{cm: import('../call/call-manager.js').CallManager,
   *          audio: import('../audio/engine.js').AudioEngine,
   *          onConnect: () => void,
   *          getConnection: () => {kind: string|null}}} deps
   * @param {{recents: any, diagnostics: any, settings: any}} views
   */
  constructor({ cm, audio, onConnect, getConnection }, views) {
    this.cm = cm;
    this.audio = audio;
    this.views = views;
    this.getConnection = getConnection;
    this.sideTab = load('sideTab', 'recents');
    if (!SIDE_TABS.includes(this.sideTab)) this.sideTab = 'recents';
    this.view = 'keypad';
    this._wakeLock = null;
    this._baseTitle = document.title;

    for (const t of $$('.tab')) t.addEventListener('click', () => this.show(t.dataset.tab));
    for (const b of $$('.nav-btn')) b.addEventListener('click', () => this.show(b.dataset.view));
    MOBILE.addEventListener('change', () => this._applyView());

    this.connectBtn = $('#btn-connect');
    this.connectBtn.addEventListener('click', onConnect);

    cm.on('change', () => this._renderConnection());
    cm.on('state', ({ from, to }) => this._onState(from, to));
    cm.on('notice', ({ level, message }) => this.toast(message, level));
    audio.on('warning', (m) => this.toast(m, 'warn'));

    settings.on('change:theme', (t) => this.applyTheme(t));
    this.applyTheme(settings.get('theme'));

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && IN_CALL.has(cm.state)) this._lockScreen(true);
    });

    this._applyView();
    this._renderConnection();
  }

  /** @param {'keypad'|'recents'|'diagnostics'|'settings'} view */
  show(view) {
    if (SIDE_TABS.includes(view)) {
      this.sideTab = view;
      save('sideTab', view);
    }
    this.view = view;
    this._applyView();
  }

  _applyView() {
    const mobile = MOBILE.matches;
    document.body.dataset.view = mobile ? this.view : 'keypad';
    for (const t of $$('.tab')) t.setAttribute('aria-selected', String(t.dataset.tab === this.sideTab));
    for (const b of $$('.nav-btn')) {
      if (b.dataset.view === (mobile ? this.view : 'keypad')) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    }
    for (const tab of SIDE_TABS) {
      const visible = tab === this.sideTab && (!mobile || this.view === tab);
      $(`#panel-${tab}`).hidden = tab !== this.sideTab;
      this.views[tab]?.setVisible?.(visible);
    }
  }

  applyTheme(theme) {
    if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
  }

  // ------------------------------------------------------------ toasts

  toast(message, level = 'info') {
    const host = $('#toasts');
    const el = h('div', { class: 'toast', dataset: { level }, role: level === 'error' ? 'alert' : 'status' },
      icon(level === 'error' || level === 'warn' ? 'alert' : 'info'),
      h('span', { text: message }));
    host.append(el);
    while (host.childElementCount > 3) host.firstElementChild.remove();
    setTimeout(() => el.remove(), level === 'error' ? 7000 : 4000);
  }

  // ------------------------------------------------------------ connection

  _renderConnection() {
    const st = this.cm.state;
    const conn = this.getConnection();
    const [indicator, label] = PILL[st] ?? ['busy', 'In call'];
    $('#conn-pill').dataset.conn = indicator;
    $('#conn-label').textContent = label;
    $('#conn-detail').textContent = conn.kind && st !== S.OFFLINE ? `· ${TRANSPORT_LABEL[conn.kind]}` : '';

    const offline = st === S.OFFLINE;
    this.connectBtn.className = `btn ${offline ? 'btn-primary' : 'btn-danger-outline'}`;
    this.connectBtn.replaceChildren(icon('power'), h('span', { text: offline ? 'Connect' : 'Disconnect' }));
    this.connectBtn.disabled = st === S.CONNECTING || st === S.ENDING;
    this.connectBtn.title = offline ? 'Choose the modem’s serial port' : 'Close the modem port';
  }

  // ------------------------------------------------------------ call lifecycle

  _onState(from, to) {
    if (to === S.INCOMING) this._startRinging();
    if (from === S.INCOMING) this._stopRinging();
    if (IN_CALL.has(to) && !IN_CALL.has(from)) this._lockScreen(true);
    if (!IN_CALL.has(to) && IN_CALL.has(from)) this._lockScreen(false);
    if ((to === S.INCOMING || to === S.DIALING) && MOBILE.matches) this.show('keypad');
    document.title = to === S.INCOMING ? `Incoming call · ${this._baseTitle}`
      : IN_CALL.has(to) ? `In call · ${this._baseTitle}` : this._baseTitle;
  }

  _startRinging() {
    this.audio.tones.startRing(settings.get('ringVolume'));
    if (navigator.vibrate) {
      const buzz = () => navigator.vibrate(RING_VIBRATION);
      buzz();
      this._vibrateTimer = setInterval(buzz, 3000);
    }
    if (settings.get('notifications') && document.visibilityState !== 'visible') this._notify();
  }

  _stopRinging() {
    this.audio.tones.stopRing();
    clearInterval(this._vibrateTimer);
    navigator.vibrate?.(0);
    this._closeNotification();
  }

  async _notify() {
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const call = this.cm.call;
    const body = call?.name ? `${call.name} · ${call.display}` : call?.display || 'Unknown caller';
    const opts = { body, tag: 'incoming-call', requireInteraction: true, icon: 'assets/icons/icon-192.png', renotify: true };
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.showNotification('Incoming call', opts);
      else new Notification('Incoming call', opts);
    } catch { /* ignore */ }
  }

  async _closeNotification() {
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      for (const n of (await reg?.getNotifications({ tag: 'incoming-call' })) ?? []) n.close();
    } catch { /* ignore */ }
  }

  async _lockScreen(on) {
    try {
      if (on && !this._wakeLock && 'wakeLock' in navigator) {
        this._wakeLock = await navigator.wakeLock.request('screen');
        this._wakeLock.addEventListener('release', () => { this._wakeLock = null; });
      } else if (!on && this._wakeLock) {
        await this._wakeLock.release();
        this._wakeLock = null;
      }
    } catch { /* not allowed now — fine */ }
  }
}
