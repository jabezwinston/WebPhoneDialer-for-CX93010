// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * SerialPort-compatible wrapper around a WebUSB CDC-ACM device.
 *
 * Android Chrome only lists serial ports the OS exposes, which excludes USB
 * modems on an OTG cable. The CX93010 is a standard CDC-ACM device, so
 * talking to its bulk endpoints over WebUSB is enough. On desktop the OS
 * driver (cdc_acm, usbser.sys…) owns the interface and claiming fails — use
 * native Web Serial there.
 *
 * Implements only what modem.js needs: open, close, readable, writable,
 * setSignals, getInfo and a 'disconnect' event.
 */

const CLASS_CDC = 0x02;
const CLASS_CDC_DATA = 0x0a;
const SET_LINE_CODING = 0x20;
const SET_CONTROL_LINE_STATE = 0x22;
const READ_SIZE = 4096;

export class UsbCdcPort extends EventTarget {
  /** @param {USBDevice} device */
  constructor(device) {
    super();
    this.device = device;
    /** @type {ReadableStream<Uint8Array>|null} */
    this.readable = null;
    /** @type {WritableStream<Uint8Array>|null} */
    this.writable = null;
    this._ifaces = null;
    this._onUsbDisconnect = (e) => {
      if (e.device !== this.device) return;
      this.readable = null;
      this.writable = null;
      this.dispatchEvent(new Event('disconnect'));
    };
  }

  getInfo() {
    return { usbVendorId: this.device.vendorId, usbProductId: this.device.productId };
  }

  /** @param {{baudRate:number, dataBits?:number, stopBits?:number, parity?:string}} opts */
  async open({ baudRate, dataBits = 8, stopBits = 1, parity = 'none' }) {
    const d = this.device;
    if (!d.opened) await d.open();
    if (!d.configuration) await d.selectConfiguration(1);

    const ifaces = findCdcInterfaces(d.configuration);
    if (!ifaces) throw new Error('No CDC-ACM data interface found on this USB device');
    this._ifaces = ifaces;

    try {
      if (ifaces.control != null) await d.claimInterface(ifaces.control);
      if (ifaces.data !== ifaces.control) await d.claimInterface(ifaces.data);
      if (ifaces.alternate) await d.selectAlternateInterface(ifaces.data, ifaces.alternate);
    } catch (err) {
      throw new Error(`Cannot claim the USB interface (${err.message}). ` +
        'On desktop the OS serial driver owns the modem — switch the connection to Web Serial.');
    }

    // 8N1 etc. — CDC line coding: dwDTERate, bCharFormat, bParityType, bDataBits.
    const coding = new DataView(new ArrayBuffer(7));
    coding.setUint32(0, baudRate, true);
    coding.setUint8(4, stopBits === 2 ? 2 : 0);
    coding.setUint8(5, { none: 0, odd: 1, even: 2 }[parity] ?? 0);
    coding.setUint8(6, dataBits);
    await this._classOut(SET_LINE_CODING, 0, coding.buffer).catch(() => {
      // Some CDC firmwares stall line-coding requests; the link still works.
    });

    navigator.usb.addEventListener('disconnect', this._onUsbDisconnect);

    const { inEp, outEp } = ifaces;
    this.readable = new ReadableStream({
      pull: async (ctrl) => {
        try {
          for (;;) {
            const r = await d.transferIn(inEp, READ_SIZE);
            if (r.status === 'stall') {
              await d.clearHalt('in', inEp);
              continue;
            }
            if (r.data && r.data.byteLength > 0) {
              ctrl.enqueue(new Uint8Array(r.data.buffer.slice(r.data.byteOffset, r.data.byteOffset + r.data.byteLength)));
              return;
            }
          }
        } catch (err) {
          this.readable = null; // fatal — matches Web Serial semantics
          throw err;
        }
      },
    });

    this.writable = new WritableStream(
      {
        write: async (chunk) => {
          const r = await d.transferOut(outEp, chunk);
          if (r.status === 'stall') {
            await d.clearHalt('out', outEp);
            await d.transferOut(outEp, chunk);
          }
        },
      },
      new ByteLengthQueuingStrategy({ highWaterMark: 16384 }),
    );
  }

  /** @param {{dataTerminalReady?: boolean, requestToSend?: boolean}} signals */
  async setSignals({ dataTerminalReady = true, requestToSend = true } = {}) {
    await this._classOut(SET_CONTROL_LINE_STATE, (dataTerminalReady ? 1 : 0) | (requestToSend ? 2 : 0));
  }

  async close() {
    navigator.usb.removeEventListener('disconnect', this._onUsbDisconnect);
    this.readable = null;
    this.writable = null;
    const d = this.device;
    try {
      if (this._ifaces) {
        if (this._ifaces.data !== this._ifaces.control) await d.releaseInterface(this._ifaces.data);
        if (this._ifaces.control != null) await d.releaseInterface(this._ifaces.control);
      }
    } catch { /* ignore */ }
    try { await d.close(); } catch { /* ignore */ }
  }

  _classOut(request, value, data) {
    const index = this._ifaces?.control ?? this._ifaces?.data ?? 0;
    return this.device.controlTransferOut(
      { requestType: 'class', recipient: 'interface', request, value, index },
      data,
    );
  }
}

/**
 * Locate the CDC control interface and the data interface with a bulk
 * IN/OUT pair. Falls back to any interface with bulk endpoints.
 * @param {USBConfiguration} config
 */
export function findCdcInterfaces(config) {
  let control = null;
  let data = null;
  for (const iface of config.interfaces) {
    for (const alt of iface.alternates) {
      if (alt.interfaceClass === CLASS_CDC && control == null) control = iface.interfaceNumber;
      const bulk = bulkPair(alt);
      if (bulk && (alt.interfaceClass === CLASS_CDC_DATA || !data)) {
        data = { iface: iface.interfaceNumber, alternate: alt.alternateSetting, ...bulk, isCdc: alt.interfaceClass === CLASS_CDC_DATA };
      }
    }
  }
  if (!data) return null;
  return { control, data: data.iface, alternate: data.alternate, inEp: data.inEp, outEp: data.outEp };
}

function bulkPair(alt) {
  const inEp = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'in');
  const outEp = alt.endpoints.find((e) => e.type === 'bulk' && e.direction === 'out');
  return inEp && outEp ? { inEp: inEp.endpointNumber, outEp: outEp.endpointNumber } : null;
}
