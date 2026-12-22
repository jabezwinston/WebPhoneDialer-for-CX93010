// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * PhoneDialer — bootstrap. Wires modem, audio, call manager, settings and
 * views together; handles connecting (picker, auto-reconnect, replug) and
 * the service worker.
 */

import { log } from './util/log.js';
import { settings } from './settings.js';
import { Modem } from './modem/modem.js';
import { AudioEngine } from './audio/engine.js';
import { CallManager, CallState as S } from './call/call-manager.js';
import { recents } from './call/recents.js';
import {
  hasWebSerial, hasWebUsb, resolveTransport, requestPort, findGrantedPort, onDevicePlugged, TRANSPORT_LABEL,
} from './serial/transport.js';
import { PhoneView } from './ui/phone-view.js';
import { RecentsView } from './ui/recents-view.js';
import { DiagnosticsView } from './ui/diagnostics-view.js';
import { SettingsView } from './ui/settings-view.js';
import { Shell } from './ui/shell.js';

const modem = new Modem();
const audio = new AudioEngine();
const cm = new CallManager({ modem, audio, settings });

/** @type {{kind: 'serial'|'usb'|null, info: any}} */
const connection = { kind: null, info: null };
modem.on('open', (info) => { connection.info = info; });
modem.on('close', () => { connection.info = null; });

// ------------------------------------------------------------------ views

const install = createInstallPrompt();
const phone = new PhoneView({ cm, audio });
const views = {
  recents: new RecentsView(document.getElementById('panel-recents'), {
    cm,
    onPick: (n) => {
      phone.setNumber(n);
      shell.show('keypad');
    },
    onCall: (n) => {
      phone.setNumber(n);
      shell.show('keypad');
      phone.primary();
    },
  }),
  diagnostics: new DiagnosticsView(document.getElementById('panel-diagnostics'), {
    cm, audio, getConnection: () => connection,
  }),
  settings: null,
};
const shell = new Shell({ cm, audio, onConnect: onConnectClicked, getConnection: () => connection }, views);
views.settings = new SettingsView(document.getElementById('panel-settings'), {
  audio, install, toast: (m, l) => shell.toast(m, l),
});
shell._applyView();

cm.on('callend', (call) => recents.add(call));

// ------------------------------------------------------------------ live settings

settings.on('change', ({ key, value }) => {
  switch (key) {
    case 'volume': audio.setVolume(value); break;
    case 'micGain': audio.setMicGain(value); break;
    case 'speakerId': audio.setSpeaker(value); break;
    case 'aec':
      if (audio.inCall) {
        audio.setAecEnabled(value === 'wasm');
        if (value === 'browser') shell.toast('Browser echo cancellation applies from the next call');
      }
      break;
    case 'deadLineSec': cm.monitor.configure({ deadMs: value * 1000 }); break;
    case 'country': if (cm.state === S.IDLE) cm.reinit(); break;   // else the re-init after the call
    case 'transport': connectionHint(); break;
  }
});

// ------------------------------------------------------------------ connecting

async function onConnectClicked() {
  audio.unlock();
  if (cm.state !== S.OFFLINE) {
    await cm.disconnect();
    return;
  }
  const kind = resolveTransport(settings.get('transport'));
  if (!kind) {
    shell.toast('This browser cannot reach USB serial devices. Use Chrome or Edge.', 'error');
    return;
  }
  let port;
  try {
    port = await requestPort(kind, { filter: settings.get('deviceFilter') });
  } catch (err) {
    if (err.name !== 'NotFoundError') shell.toast(`Could not choose a device: ${err.message}`, 'error');
    else if (settings.get('deviceFilter')) shell.toast('No device chosen. Turn off “Only show Conexant modems” in Settings to see every port.');
    return;
  }
  await openPort(port, kind);
  audio.primeMicPermission().then(() => views.settings.refreshDevices());
}

async function openPort(port, kind) {
  connection.kind = kind;
  try {
    await cm.connect(port);
  } catch (err) {
    log.error('sys', `Could not open the port: ${err.message}`);
    shell.toast(`Could not open the modem: ${err.message}`, 'error');
  }
}

async function autoReconnect() {
  if (!settings.get('autoReconnect') || cm.state !== S.OFFLINE) return;
  const kind = resolveTransport(settings.get('transport'));
  if (!kind) return;
  try {
    const port = await findGrantedPort(kind);
    if (!port) return;
    log.info('sys', `Reconnecting to a previously used modem (${TRANSPORT_LABEL[kind]})`);
    await openPort(port, kind);
  } catch (err) {
    log.warn('sys', `Auto-reconnect: ${err.message}`);
  }
}

function connectionHint() {
  if (!window.isSecureContext) {
    phone.setBanner('Open this page over https:// or http://localhost — USB access needs a secure context.');
    shell.connectBtn.disabled = true;
  } else if (!hasWebSerial && !hasWebUsb) {
    phone.setBanner('This browser has neither Web Serial nor WebUSB. Use Chrome or Edge on desktop, or Chrome on Android.');
    shell.connectBtn.disabled = true;
  } else if (!resolveTransport(settings.get('transport'))) {
    phone.setBanner(`${settings.get('transport') === 'usb' ? 'WebUSB' : 'Web Serial'} is not available here — change the connection method in Settings.`);
  } else {
    phone.setBanner('');
  }
}

connectionHint();
for (const kind of /** @type {const} */ (['serial', 'usb'])) {
  if ((kind === 'serial' && hasWebSerial) || (kind === 'usb' && hasWebUsb)) {
    onDevicePlugged(kind, (port) => {
      if (settings.get('autoReconnect') && cm.state === S.OFFLINE && resolveTransport(settings.get('transport')) === kind) {
        log.info('sys', 'Modem plugged in');
        openPort(port, kind);
      }
    });
  }
}
autoReconnect();

// Audio may only start after a user gesture; unlock on the first one so the
// ringer works for calls that arrive later.
const unlock = () => audio.unlock();
document.addEventListener('pointerdown', unlock, { once: true, capture: true });
document.addEventListener('keydown', unlock, { once: true, capture: true });

window.addEventListener('beforeunload', (e) => {
  if (cm.inCall) e.preventDefault();
});

// ------------------------------------------------------------------ PWA

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('sw.js').catch((err) => log.warn('sys', `Service worker: ${err.message}`));
}

function createInstallPrompt() {
  let deferred = null;
  const listeners = new Set();
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    listeners.forEach((fn) => fn());
  });
  window.addEventListener('appinstalled', () => {
    deferred = null;
    listeners.forEach((fn) => fn());
  });
  return {
    available: () => !!deferred,
    prompt: async () => {
      if (!deferred) return;
      deferred.prompt();
      await deferred.userChoice.catch(() => {});
      deferred = null;
      listeners.forEach((fn) => fn());
    },
    on: (fn) => listeners.add(fn),
  };
}

// Debug handle for the devtools console.
Object.assign(window, { __phone: { cm, modem, audio, settings, recents, log } });
log.info('sys', `PhoneDialer ready — ${[hasWebSerial && 'Web Serial', hasWebUsb && 'WebUSB'].filter(Boolean).join(' + ') || 'no USB access'}`);
