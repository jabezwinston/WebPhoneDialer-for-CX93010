// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Service worker: makes the app installable and lets it start offline.
 * Network-first for same-origin GETs (so edits show up immediately while
 * developing), falling back to the precached shell when offline.
 */

const CACHE = 'phonedialer-v2';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/main.js',
  'js/settings.js',
  'js/util/emitter.js',
  'js/util/async.js',
  'js/util/log.js',
  'js/util/store.js',
  'js/serial/transport.js',
  'js/serial/usb-cdc.js',
  'js/modem/codes.js',
  'js/modem/stream.js',
  'js/modem/at.js',
  'js/modem/modem.js',
  'js/dsp/g711.js',
  'js/dsp/dtmf.js',
  'js/dsp/fir.js',
  'js/dsp/jitter.js',
  'js/dsp/aec.js',
  'js/dsp/line-monitor.js',
  'js/dsp/line-tones.js',
  'js/audio/engine.js',
  'js/audio/worklet.js',
  'js/audio/tones.js',
  'js/call/call-manager.js',
  'js/call/recents.js',
  'js/ui/dom.js',
  'js/ui/phone-view.js',
  'js/ui/recents-view.js',
  'js/ui/diagnostics-view.js',
  'js/ui/settings-view.js',
  'js/ui/shell.js',
  'wasm/aec.wasm',
  'assets/icons/icon.svg',
  'assets/icons/icon-192.png',
  'assets/icons/icon-512.png',
  'assets/icons/maskable-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(
    // Revalidate with the server every time (cheap 304s), never a stale HTTP cache.
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit ?? caches.match('index.html'))),
  );
});

// Incoming-call notification → bring the app to the front.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      const client = list.find((c) => 'focus' in c);
      return client ? client.focus() : self.clients.openWindow('./');
    }),
  );
});
