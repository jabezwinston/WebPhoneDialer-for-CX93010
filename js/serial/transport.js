// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * Chooses between native Web Serial and the WebUSB CDC-ACM shim, and hides
 * their differences behind SerialPort-like objects.
 */

import { UsbCdcPort } from './usb-cdc.js';
import { CONEXANT_VID } from '../modem/codes.js';

const nav = /** @type {any} */ (globalThis.navigator ?? {});

export const hasWebSerial = 'serial' in nav;
export const hasWebUsb = 'usb' in nav;
export const isAndroid = /Android/i.test(nav.userAgent ?? '');

/**
 * @param {'auto'|'serial'|'usb'} preference
 * @returns {'serial'|'usb'|null}
 */
export function resolveTransport(preference) {
  if (preference === 'serial') return hasWebSerial ? 'serial' : null;
  if (preference === 'usb') return hasWebUsb ? 'usb' : null;
  // Android's Web Serial does not list USB-OTG serial devices; WebUSB does.
  if (isAndroid && hasWebUsb) return 'usb';
  if (hasWebSerial) return 'serial';
  if (hasWebUsb) return 'usb';
  return null;
}

export const TRANSPORT_LABEL = { serial: 'Web Serial', usb: 'WebUSB' };

/**
 * Show the browser's device picker.
 * @param {'serial'|'usb'} kind
 * @param {{filter: boolean}} opts only offer Conexant devices
 */
export async function requestPort(kind, { filter }) {
  if (kind === 'serial') {
    return nav.serial.requestPort(filter ? { filters: [{ usbVendorId: CONEXANT_VID }] } : {});
  }
  const device = await nav.usb.requestDevice({
    filters: filter ? [{ vendorId: CONEXANT_VID }] : [],
  });
  return new UsbCdcPort(device);
}

/**
 * A previously granted port that can be reopened without a prompt, Conexant
 * devices first.
 * @param {'serial'|'usb'} kind
 */
export async function findGrantedPort(kind) {
  if (kind === 'serial') {
    const ports = await nav.serial.getPorts();
    return ports.find((p) => p.getInfo().usbVendorId === CONEXANT_VID) ?? ports[0] ?? null;
  }
  const devices = await nav.usb.getDevices();
  const d = devices.find((x) => x.vendorId === CONEXANT_VID) ?? devices[0];
  return d ? new UsbCdcPort(d) : null;
}

/**
 * Call `cb(port)` whenever a previously granted device is plugged in.
 * @param {'serial'|'usb'} kind
 * @param {(port: any) => void} cb
 */
export function onDevicePlugged(kind, cb) {
  if (kind === 'serial') {
    nav.serial.addEventListener('connect', (e) => cb(e.target));
  } else {
    nav.usb.addEventListener('connect', (e) => cb(new UsbCdcPort(e.device)));
  }
}
