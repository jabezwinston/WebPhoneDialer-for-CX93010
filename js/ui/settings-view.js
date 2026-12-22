// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/** Settings tab: schema-driven controls bound two-way to `settings`. */

import { settings, DEFAULT_SETTINGS } from '../settings.js';
import { hasWebSerial, hasWebUsb } from '../serial/transport.js';
import { COUNTRIES } from '../modem/codes.js';
import { h, button } from './dom.js';

const yes = (b) => (b ? 'available' : 'not available');

/**
 * @typedef {{key: string, label: string, desc?: string, type: 'switch'|'select'|'seg'|'range'|'number',
 *   options?: [string, string][], min?: number, max?: number, step?: number, unit?: string,
 *   format?: (v: number) => string, dynamic?: () => [string, string][], disabled?: () => string|false}} Field
 */

export class SettingsView {
  /**
   * @param {HTMLElement} root
   * @param {{audio: import('../audio/engine.js').AudioEngine,
   *          toast: (msg: string, level?: string) => void,
   *          install: {available: () => boolean, prompt: () => void, on: (fn: () => void) => void}}} deps
   */
  constructor(root, { audio, toast, install }) {
    this.root = root;
    this.audio = audio;
    this.toast = toast;
    this.install = install;
    /** @type {Map<string, (v: any) => void>} */
    this.updaters = new Map();
    this.devices = { inputs: [], outputs: [] };

    /** @type {{title: string, fields: Field[]}[]} */
    this.schema = [
      {
        title: 'Connection',
        fields: [
          {
            key: 'transport', label: 'Connection method', type: 'select',
            desc: `Web Serial ${yes(hasWebSerial)} · WebUSB ${yes(hasWebUsb)} in this browser. Automatic uses WebUSB on Android, Web Serial elsewhere.`,
            options: [['auto', 'Automatic'], ['serial', 'Web Serial (desktop)'], ['usb', 'WebUSB (Android / USB-OTG)']],
          },
          { key: 'deviceFilter', label: 'Only show Conexant modems', desc: 'Filter the device picker to USB vendor 0572.', type: 'switch' },
          { key: 'autoReconnect', label: 'Reconnect automatically', desc: 'Reopen the last modem on launch and whenever it is plugged back in.', type: 'switch' },
        ],
      },
      {
        title: 'Audio',
        fields: [
          { key: 'micId', label: 'Microphone', type: 'select', dynamic: () => this._deviceOptions('inputs') },
          {
            key: 'speakerId', label: 'Speaker', type: 'select', dynamic: () => this._deviceOptions('outputs'),
            disabled: () => (audio.canSelectSpeaker ? false : 'This browser always uses the system output.'),
          },
          {
            key: 'aec', label: 'Echo cancellation', type: 'seg',
            desc: 'WASM: two-path NLMS in the audio thread. Browser: the built-in canceller (from the next call). Choose Off with a headset.',
            options: [['wasm', 'WASM'], ['browser', 'Browser'], ['off', 'Off']],
          },
          { key: 'noiseSuppression', label: 'Noise suppression', desc: 'Browser processing, applies from the next call.', type: 'switch' },
          { key: 'autoGain', label: 'Automatic mic gain', desc: 'Browser processing, applies from the next call.', type: 'switch' },
          { key: 'micGain', label: 'Mic gain', type: 'range', min: 0, max: 2, step: 0.05, format: (v) => `×${v.toFixed(2)}` },
          { key: 'volume', label: 'Call volume', type: 'range', min: 0, max: 1, step: 0.05, format: pct },
          { key: 'ringVolume', label: 'Ringer volume', type: 'range', min: 0, max: 1, step: 0.05, format: pct },
        ],
      },
      {
        title: 'Dialing & line',
        fields: [
          {
            key: 'country', label: 'Country', type: 'select',
            desc: 'Sets the tones the modem knows, such as busy. Applies at once when idle, else after the call. Diagnostics → Check lists the codes this modem takes.',
            options: [['', "Modem's own setting"], ...COUNTRIES.map(([code, name]) => [code, `${name} (${code})`])],
          },
          { key: 'callProgress', label: 'Detect ringback, busy and answer', desc: 'Listens to the line after dialing. Display only — except busy, which ends the call.', type: 'switch' },
          { key: 'dialToneWaitMs', label: 'Wait for dial tone', desc: 'Off-hook to first digit.', type: 'number', min: 0, max: 10000, step: 50, unit: 'ms' },
          { key: 'dtmfToneMs', label: 'DTMF tone length', type: 'number', min: 50, max: 1000, step: 10, unit: 'ms' },
          { key: 'dtmfGapMs', label: 'Gap between digits', type: 'number', min: 40, max: 1000, step: 10, unit: 'ms' },
          { key: 'pauseMs', label: 'Pause ( , ) length', desc: 'Hold * or type a comma to insert a pause, e.g. 0,5551234 behind a PBX.', type: 'number', min: 250, max: 10000, step: 250, unit: 'ms' },
          { key: 'deadLineSec', label: 'Hang up on a silent line after', desc: 'Some PBX lines give no signal when the other side hangs up. 0 turns this off.', type: 'number', min: 0, max: 300, step: 1, unit: 's' },
          { key: 'ringTimeoutSec', label: 'Treat as missed after no ring for', type: 'number', min: 2, max: 30, step: 1, unit: 's' },
        ],
      },
      {
        title: 'Appearance & alerts',
        fields: [
          { key: 'theme', label: 'Theme', type: 'seg', options: [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']] },
          { key: 'notifications', label: 'Incoming-call notifications', desc: 'Show a system notification when a call rings while this tab is in the background.', type: 'switch' },
        ],
      },
    ];

    this._build();
    settings.on('change', ({ key, value }) => this.updaters.get(key)?.(value));
    navigator.mediaDevices?.addEventListener?.('devicechange', () => this.refreshDevices());
    install.on(() => this._renderFooter());
  }

  async refreshDevices() {
    this.devices = await this.audio.listDevices();
    for (const key of ['micId', 'speakerId']) this.updaters.get(`${key}:options`)?.();
  }

  setVisible(v) {
    if (v) this.refreshDevices();
  }

  // ------------------------------------------------------------ build

  _build() {
    const groups = this.schema.map((g) => h('section', { class: 'settings-group' },
      h('h3', { text: g.title }),
      ...g.fields.map((f) => this._field(f)),
    ));
    this.footer = h('div', { class: 'settings-footer' });
    this._renderFooter();
    this.root.replaceChildren(h('div', { class: 'panel-head' }, h('h2', { text: 'Settings' })), ...groups, this.footer);
  }

  _renderFooter() {
    const actions = h('div', { class: 'box-actions' },
      this.install.available() && button('install', 'Install app', () => this.install.prompt(), 'btn-primary'),
      button('refresh', 'Reset to defaults', () => {
        settings.reset();
        this.toast('Settings reset to defaults');
      }),
    );
    this.footer.replaceChildren(actions, h('span', { text: 'PhoneDialer 2.0 · settings are stored in this browser' }));
  }

  /** @param {Field} f */
  _field(f) {
    const id = `set-${f.key}`;
    const value = settings.get(f.key);
    let control;
    let inline = false;

    switch (f.type) {
      case 'switch': {
        inline = true;
        control = h('input', { id, type: 'checkbox', class: 'switch', role: 'switch' });
        control.checked = !!value;
        control.addEventListener('change', () => this._onSwitch(f.key, control));
        this.updaters.set(f.key, (v) => { control.checked = !!v; });
        break;
      }
      case 'select': {
        control = h('select', { id, class: 'select' });
        const fill = () => {
          const opts = f.dynamic ? f.dynamic() : f.options;
          control.replaceChildren(...opts.map(([v, label]) => h('option', { value: v, text: label })));
          control.value = settings.get(f.key);
          if (control.value !== settings.get(f.key)) control.value = '';
        };
        fill();
        const why = f.disabled?.();
        if (why) control.disabled = true;
        control.addEventListener('change', () => settings.set(f.key, control.value));
        this.updaters.set(f.key, (v) => { control.value = v; });
        this.updaters.set(`${f.key}:options`, fill);
        if (why) f = { ...f, desc: why };
        break;
      }
      case 'seg': {
        control = h('div', { class: 'seg', role: 'radiogroup', 'aria-labelledby': `${id}-label` },
          ...f.options.map(([v, label]) => {
            const input = h('input', { type: 'radio', name: id, value: v });
            input.checked = value === v;
            input.addEventListener('change', () => settings.set(f.key, v));
            return h('label', null, input, h('span', { text: label }));
          }));
        this.updaters.set(f.key, (v) => {
          for (const input of control.querySelectorAll('input')) input.checked = input.value === v;
        });
        break;
      }
      case 'range': {
        const input = h('input', { id, type: 'range', min: f.min, max: f.max, step: f.step });
        input.value = String(value);
        const out = h('span', { class: 'range-val', text: f.format(value) });
        input.addEventListener('input', () => {
          out.textContent = f.format(Number(input.value));
          settings.set(f.key, Number(input.value));
        });
        control = h('div', { class: 'range-field' }, input, out,
          f.key === 'ringVolume' && button('play', 'Test', () => this._testRing()));
        this.updaters.set(f.key, (v) => {
          input.value = String(v);
          out.textContent = f.format(Number(v));
        });
        break;
      }
      case 'number': {
        inline = true;
        const input = h('input', { id, type: 'number', class: 'input input-num', min: f.min, max: f.max, step: f.step, inputmode: 'numeric' });
        input.value = String(value);
        input.addEventListener('change', () => {
          const n = Number(input.value);
          const clamped = Number.isFinite(n) ? Math.min(f.max, Math.max(f.min, n)) : DEFAULT_SETTINGS[f.key];
          input.value = String(clamped);
          settings.set(f.key, clamped);
        });
        control = h('span', { class: 'number-field' }, input, h('span', { class: 'range-val', text: f.unit }));
        this.updaters.set(f.key, (v) => { input.value = String(v); });
        break;
      }
    }

    return h('div', { class: `setting${inline ? ' inline' : ''}` },
      h('div', null,
        h('label', { class: 'setting-label', for: f.type === 'seg' ? null : id, id: `${id}-label`, text: f.label }),
        f.desc && h('span', { class: 'setting-desc', text: f.desc }),
      ),
      h('div', { class: 'setting-control' }, control),
    );
  }

  async _onSwitch(key, control) {
    if (key === 'notifications' && control.checked) {
      const problem = !('Notification' in window) ? 'Notifications are not supported in this browser'
        : await Notification.requestPermission() !== 'granted' ? 'Notification permission was not granted' : '';
      if (problem) {
        control.checked = false;
        this.toast(problem, 'warn');
        return;
      }
    }
    settings.set(key, control.checked);
  }

  _deviceOptions(kind) {
    const list = this.devices[kind];
    const opts = [['', 'System default']];
    list.forEach((d, i) => {
      if (d.deviceId === 'default' || d.deviceId === '') return;
      opts.push([d.deviceId, d.label || `${kind === 'inputs' ? 'Microphone' : 'Speaker'} ${i + 1}`]);
    });
    return opts;
  }

  _testRing() {
    this.audio.unlock();
    this.audio.tones.startRing(settings.get('ringVolume'));
    setTimeout(() => this.audio.tones.stopRing(), 2900);
  }
}

const pct = (v) => `${Math.round(v * 100)}%`;
