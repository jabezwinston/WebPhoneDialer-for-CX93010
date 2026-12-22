// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Diagnostics tab: modem status, init results, audio meters, line monitor, live log, AT console. */

import { log } from '../util/log.js';
import { CallState as S } from '../call/call-manager.js';
import { TRANSPORT_LABEL } from '../serial/transport.js';
import { h, icon, button, downloadText } from './dom.js';

const CHANNELS = [
  ['all', 'All'], ['tx', 'AT ›'], ['rx', '‹ AT'], ['dle', 'DLE'], ['call', 'Call'], ['audio', 'Audio'], ['sys', 'System'],
];
/** Key/value tables: field name → label. Each value cell is kept in `this.out`. */
const MODEM_ROWS = {
  state: 'State', transport: 'Transport', device: 'USB device', identity: 'Identity',
  voice: 'Voice duplex', rate: 'Serial in / out', drop: 'Voice TX dropped',
};
const AUDIO_ROWS = { jitter: 'Jitter buffer', underruns: 'Underruns / skips', aec: 'Echo canceller', erle: 'Echo removed (ERLE)' };
const LINE_ROWS = { cls: 'Line audio', level: 'Level', dead: 'Silent-line watchdog', progress: 'Call progress' };
const MAX_ROWS = 700;
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export class DiagnosticsView {
  /**
   * @param {HTMLElement} root
   * @param {{cm: import('../call/call-manager.js').CallManager,
   *          audio: import('../audio/engine.js').AudioEngine,
   *          getConnection: () => {kind: string|null, info: any}}} deps
   */
  constructor(root, { cm, audio, getConnection }) {
    this.root = root;
    this.cm = cm;
    this.audio = audio;
    this.modem = cm.modem;
    this.getConnection = getConnection;
    this.filter = 'all';
    this.paused = false;
    this.identity = '';
    this.history = [];
    this.historyPos = 0;
    this._lastStats = { ...this.modem.stats, t: performance.now() };
    /** @type {Record<string, HTMLElement>} */
    this.out = {};
    this.meters = {};

    this._build();
    log.on('entry', (e) => this._append(e));
    log.on('clear', () => this.logEl.replaceChildren());
    audio.on('levels', (lv) => {
      this._levels = lv;
      if (this.visible && !this._raf) this._raf = requestAnimationFrame(() => this._renderLevels());
    });
    this.modem.on('init', () => this._renderSteps());
    cm.on('change', () => this._renderStatus());
    setInterval(() => this._tick(), 1000);
    this._renderStatus();
    this._renderSteps();
    for (const e of log.entries) this._append(e);
  }

  setVisible(v) {
    this.visible = v;
    if (v) {
      this._renderStatus();
      this.logEl.scrollTop = this.logEl.scrollHeight;
    }
  }

  // ------------------------------------------------------------ build

  _build() {
    const table = (rows) => h('dl', { class: 'kv' }, ...Object.entries(rows).flatMap(([key, label]) => {
      this.out[key] = h('dd', { text: '—' });
      return [h('dt', { text: label }), this.out[key]];
    }));
    const meter = (key, label) => {
      const bar = h('i');
      const val = h('span', { class: 'val', text: '—' });
      this.meters[key] = { bar, val };
      return h('div', { class: 'meter-row' }, h('span', { text: label }), h('div', { class: 'meter' }, bar), val);
    };
    const box = (title, ...children) => h('section', { class: 'box' }, h('h3', { text: title }), ...children);

    this.queryBtn = button('search', 'Read modem settings', () => this._query());
    this.reinitBtn = button('refresh', 'Re-run init', () => this.cm.reinit());
    this.stepsEl = h('ul', { class: 'steps' });

    // Log
    this.chips = CHANNELS.map(([id, label]) => h('button', {
      type: 'button', class: 'chip', 'aria-pressed': String(id === this.filter),
      onclick: () => this._setFilter(id),
    }, label));
    this.pauseBtn = button('pause', 'Pause', () => this._togglePause());
    this.pauseBtn.setAttribute('aria-pressed', 'false');
    this.logEl = h('div', { class: 'log', role: 'log', 'aria-label': 'Modem log' });
    this.cmdInput = h('input', {
      class: 'input', type: 'text', placeholder: 'AT command, e.g. ATI3', spellcheck: 'false', autocomplete: 'off',
      autocapitalize: 'characters', 'aria-label': 'AT command',
      onkeydown: (e) => this._consoleKey(e),
    });
    this.sendBtn = button('send', 'Send', () => this._send());
    const logBox = box('Log',
      h('div', { class: 'log-toolbar' },
        h('div', { class: 'chips' }, ...this.chips),
        this.pauseBtn,
        button('trash', 'Clear', () => log.clear()),
        button('download', 'Export', () => downloadText(
          `phonedialer-log-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`, log.toText())),
      ),
      this.logEl,
      h('div', { class: 'console' }, this.cmdInput, this.sendBtn),
    );
    logBox.classList.add('box-wide');

    this.root.replaceChildren(
      h('div', { class: 'panel-head' }, h('h2', { text: 'Diagnostics' })),
      h('div', { class: 'diag-grid' },
        box('Modem', table(MODEM_ROWS), h('div', { class: 'box-actions' }, this.queryBtn, this.reinitBtn)),
        box('Initialisation', this.stepsEl),
        box('Audio', meter('mic', 'Mic'), meter('tx', 'TX'), meter('rx', 'RX'), table(AUDIO_ROWS)),
        box('Line monitor', table(LINE_ROWS)),
        logBox),
    );
  }

  // ------------------------------------------------------------ status

  _renderStatus() {
    const { cm } = this;
    const st = cm.state;
    const cls = { idle: 'ok', active: 'ok', fault: 'bad', offline: '', connecting: 'warn', ending: 'warn' }[st] ?? 'accent';
    this.out.state.replaceChildren(h('span', { class: `pill ${cls}`, text: st }));
    const conn = this.getConnection();
    this.out.transport.textContent = conn.kind ? TRANSPORT_LABEL[conn.kind] : '—';
    const info = conn.info;
    this.out.device.textContent = info?.usbVendorId
      ? `${hex4(info.usbVendorId)}:${hex4(info.usbProductId)}${info.usbVendorId === 0x0572 ? ' (Conexant)' : ''}`
      : this.modem.isOpen ? 'serial port' : '—';
    this.out.identity.textContent = this.identity || '—';
    this.out.voice.textContent = this.modem.inVoice ? 'Yes' : 'No';
    const consoleOk = st === S.IDLE || st === S.FAULT;
    for (const el of [this.cmdInput, this.sendBtn, this.queryBtn, this.reinitBtn]) el.disabled = !consoleOk;
  }

  _renderSteps() {
    const steps = this.modem.initSteps;
    if (!steps.length) {
      this.stepsEl.replaceChildren(h('li', { class: 'note', text: 'Runs when the modem connects.' }));
      return;
    }
    this.stepsEl.replaceChildren(...steps.map((s) => {
      const state = s.ok ? 'ok' : s.required ? 'bad' : 'skip';
      return h('li', { class: state, title: s.label },
        icon(s.ok ? 'check' : s.required ? 'x' : 'minus'),
        h('span', null, h('code', { text: s.used }), ' ', h('span', { class: 'label', text: s.label })),
        h('span', { class: 'label', text: s.code }),
      );
    }));
  }

  _tick() {
    const now = performance.now();
    const s = this.modem.stats;
    const dt = (now - this._lastStats.t) / 1000;
    const rin = (s.rxBytes - this._lastStats.rxBytes) / dt;
    const rout = (s.txBytes - this._lastStats.txBytes) / dt;
    this._lastStats = { ...s, t: now };
    if (!this.visible) return;
    this.out.rate.textContent = `${fmtRate(rin)} / ${fmtRate(rout)}`;
    this.out.drop.textContent = s.txDropped ? `${s.txDropped} bytes` : 'none';
    this.out.voice.textContent = this.modem.inVoice ? 'Yes' : 'No';

    const mon = this.cm.monitor;
    const live = this.cm.state === S.CALLING || this.cm.state === S.ACTIVE;
    if (live) {
      const c = mon.last.cls;
      const pill = { speech: 'ok', tone: 'accent', silence: '', noise: 'warn' }[c];
      this.out.cls.replaceChildren(h('span', { class: `pill ${pill}`, text: c }));
      this.out.level.textContent = `${Math.round(mon.last.rms * 32768)} RMS16 · tonal ${(mon.last.ratio * 100).toFixed(0)}%`;
      this.out.dead.textContent = mon.deadMs
        ? `${mon.speechSeen ? 'armed' : 'waiting for speech'} · silent ${(mon.silentMs / 1000).toFixed(0)} / ${mon.deadMs / 1000} s`
        : 'off';
      this.out.progress.textContent = mon.progress ? (this.cm.progress || 'listening') : this.cm.state === S.ACTIVE ? 'answered' : 'off';
    } else {
      for (const key in LINE_ROWS) this.out[key].textContent = '—';
    }
    if (!this.audio.inCall) this._renderLevels(true);
  }

  _renderLevels(idle = false) {
    this._raf = 0;
    const lv = idle ? null : this._levels;
    for (const [key, { bar, val }] of Object.entries(this.meters)) {
      const db = lv ? lv[key] : -Infinity;
      bar.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
      bar.classList.toggle('hot', db > -6);
      val.textContent = !lv ? '—' : db <= -100 ? '−∞ dB' : `${db.toFixed(0)} dB`;
    }
    if (lv) {
      this.out.jitter.textContent = `${lv.jitterMs.toFixed(0)} ms`;
      this.out.underruns.textContent = `${lv.underruns} / ${lv.skips}`;
      const engine = lv.aec === 'off' ? 'off' : lv.aec === 'wasm' ? 'WASM NLMS' : 'JavaScript NLMS';
      this.out.aec.replaceChildren(engine, lv.doubleTalk ? h('span', { class: 'pill accent', style: 'margin-left:6px', text: 'double talk' }) : '');
      this.out.erle.textContent = lv.aec === 'off' ? '—' : `${lv.erle.toFixed(1)} dB`;
    } else {
      for (const key in AUDIO_ROWS) this.out[key].textContent = '—';
    }
  }

  // ------------------------------------------------------------ log

  _setFilter(id) {
    this.filter = id;
    for (const [i, c] of this.chips.entries()) c.setAttribute('aria-pressed', String(CHANNELS[i][0] === id));
    this.logEl.replaceChildren();
    for (const e of log.entries.slice(-MAX_ROWS)) this._append(e, true);
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  _togglePause() {
    this.paused = !this.paused;
    this.pauseBtn.setAttribute('aria-pressed', String(this.paused));
    this.pauseBtn.replaceChildren(icon(this.paused ? 'play' : 'pause'), this.paused ? 'Resume' : 'Pause');
    if (!this.paused) this._setFilter(this.filter);
  }

  _append(e, bulk = false) {
    if (this.paused && !bulk) return;
    if (this.filter !== 'all' && e.ch !== this.filter) return;
    const el = this.logEl;
    const stick = bulk || el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    el.append(h('div', { class: 'log-line', dataset: { ch: e.ch, level: e.level } },
      h('time', { text: timeFmt.format(e.t) }),
      h('span', { class: 'ch', text: e.ch }),
      h('span', { class: 'msg', text: e.msg }),
    ));
    while (el.childElementCount > MAX_ROWS) el.firstElementChild.remove();
    if (stick && !bulk) el.scrollTop = el.scrollHeight;
  }

  // ------------------------------------------------------------ console

  async _send() {
    const cmd = this.cmdInput.value.trim();
    if (!cmd) return;
    this.history.push(cmd);
    this.historyPos = this.history.length;
    this.cmdInput.value = '';
    try {
      const r = await this.modem.command(cmd, { timeout: 8000 });
      if (!r.ok) log.warn('sys', `${cmd} → ${r.code}`);
    } catch (err) {
      log.error('sys', `${cmd}: ${err.message}`);
    }
  }

  _consoleKey(e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      this._send();
    } else if (e.key === 'ArrowUp' && this.historyPos > 0) {
      e.preventDefault();
      this.cmdInput.value = this.history[--this.historyPos];
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.historyPos = Math.min(this.history.length, this.historyPos + 1);
      this.cmdInput.value = this.history[this.historyPos] ?? '';
    }
  }

  async _query() {
    const results = await this.modem.query();
    const ati = results.find((r) => r.cmd === 'ATI3')?.lines[0] || results.find((r) => r.cmd === 'ATI')?.lines[0];
    this.identity = ati || '';
    for (const r of results) log.info('sys', `${r.cmd} → ${r.lines.join(' | ') || '(no data)'} [${r.code}]`);
    this._renderStatus();
  }
}

const hex4 = (n) => n.toString(16).padStart(4, '0');
const fmtRate = (bps) => (bps >= 1000 ? `${(bps / 1000).toFixed(1)} kB/s` : `${Math.round(bps)} B/s`);
