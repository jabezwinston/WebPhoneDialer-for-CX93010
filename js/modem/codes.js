// Copyright (c) 2026 Jabez Winston
// Date : 12-Nov-2026
// Developed with assistance from Anthropic Claude Code
// SPDX-License-Identifier: MIT

/**
 * CX93010 voice-mode constants, from the AT Commands Reference Manual
 * (REM-201692B, chapter 6) plus what the real hardware actually does.
 */

export const DLE = 0x10;
export const ETX = 0x03;
export const SUB = 0x1a;
export const CAN = 0x18;

/** <DLE> shielded codes sent by the modem to the DTE (Table 6-2). */
export const DLE_EVENTS = Object.freeze({
  R: 'ring',          // incoming ring — CX93010 sends this while on-hook in +FCLASS=8
  r: 'ringback',      // ringing tone heard on the line
  b: 'busy',
  d: 'dialtone',
  q: 'quiet',         // "presumed end of message" timeout
  s: 'silence',       // "presumed hangup" timeout (+VSD hold time)
  c: 'fax',           // 1100 Hz calling tone
  e: 'datacall',      // 1300 Hz calling tone
  a: 'answertone',    // fax or data answer
  f: 'answertone',    // data answer
  J: 'sit',           // special information tone
  l: 'loopbreak',     // loop current interruption
  h: 'localonhook',   // local handset went on-hook
  H: 'localoffhook',  // local handset went off-hook
  P: 'linedrop',      // line voltage decrease — remote hangup with -STE=4
  p: 'linerise',      // line voltage increase
  u: 'txunderrun',
  o: 'rxoverrun',
  '/': 'dtmfstart',
  '~': 'dtmfoff',
  X: 'complexstart',
  '.': 'complexend',
});

export const DTMF_DIGITS = '0123456789*#ABCD';

/** <DLE> codes the DTE may send to the modem (Table 6-3). */
export const DLE_TX = Object.freeze({
  FULL_DUPLEX_ABORT: 0x5e,  // '^' — leave +VTR cleanly
  END_TRANSMIT: ETX,        // only ends the transmit half
  CLEAR_TX_BUFFER: CAN,
});

/**
 * Voice-mode initialisation, in order. `required` steps abort init on
 * failure; the others are logged and skipped (firmware differences).
 *
 * Every value here was settled on real hardware:
 *  - +VSM=131 is Mu-law on the CX93010 (1 is unsigned PCM).
 *  - +VGR only accepts 0 (automatic gain).
 *  - &K0/+FLO=0: Web Serial runs without RTS/CTS, and with the default &K3
 *    the modem silently drops voice TX in duplex mode.
 *  - +VSD=128,100: a 10 s hold so <DLE>s only fires on a dead line.
 *  - -STE=4 asks for <DLE>P on remote hangup (never seen on an EPABX line).
 */
export const INIT_SEQUENCE = Object.freeze([
  { cmd: 'ATZ', timeout: 3000, settle: 500, required: true, label: 'Reset' },
  { cmd: 'ATE0V1', label: 'Echo off, verbose results' },
  { cmd: 'AT&K0', label: 'No hardware flow control' },
  { cmd: 'AT+FCLASS=8', required: true, label: 'Voice mode' },
  { cmd: 'AT+FLO=0', label: 'Voice flow control off' },
  { cmd: 'AT+VCID=1', fallback: 'AT#CID=1', label: 'Caller ID' },
  { cmd: 'AT+VSM=131,8000', required: true, label: 'Mu-law 8 kHz' },
  { cmd: 'AT+VGT=128', label: 'Transmit gain' },
  { cmd: 'AT+VGR=0', label: 'Receive gain (auto)' },
  { cmd: 'AT+VSD=128,100', label: 'Silence detection 10 s' },
  { cmd: 'AT+VIT=0', label: 'Inactivity timer off' },
  { cmd: 'AT+VRN=0', label: 'No ringback monitor' },
  { cmd: 'AT-STE=4', label: 'Remote hangup report' },
  { cmd: 'AT+VLS=0', required: true, label: 'On-hook, monitor line' },
  { cmd: 'ATS0=0', label: 'No auto-answer' },
]);

/**
 * Countries for +GCI (country of installation): the T.35 Annex A code in hex, as
 * the modem takes it. The country sets which call-progress tones the modem knows
 * (busy, dial tone) and the line's national settings. Factory default B5 (US).
 * On the EPABX this was verified on, the busy tone is only reported with India
 * (53). ATZ keeps the setting but unplugging the modem loses it, so it is sent
 * at every init. AT+GCI=? (Diagnostics → Check) lists the codes a modem takes.
 */
export const COUNTRIES = Object.freeze([
  ['07', 'Argentina'], ['09', 'Australia'], ['0A', 'Austria'], ['0F', 'Belgium'], ['16', 'Brazil'],
  ['20', 'Canada'], ['25', 'Chile'], ['26', 'China'], ['31', 'Denmark'], ['36', 'Egypt'],
  ['3C', 'Finland'], ['3D', 'France'], ['04', 'Germany'], ['46', 'Greece'], ['50', 'Hong Kong'],
  ['51', 'Hungary'], ['53', 'India'], ['54', 'Indonesia'], ['57', 'Ireland'], ['58', 'Israel'],
  ['59', 'Italy'], ['00', 'Japan'], ['61', 'Korea'], ['6C', 'Malaysia'], ['73', 'Mexico'],
  ['7B', 'Netherlands'], ['7E', 'New Zealand'], ['82', 'Norway'], ['84', 'Pakistan'], ['89', 'Philippines'],
  ['8A', 'Poland'], ['8B', 'Portugal'], ['B8', 'Russia'], ['98', 'Saudi Arabia'], ['9C', 'Singapore'],
  ['9F', 'South Africa'], ['A0', 'Spain'], ['A1', 'Sri Lanka'], ['A5', 'Sweden'], ['A6', 'Switzerland'],
  ['FE', 'Taiwan'], ['A9', 'Thailand'], ['AE', 'Turkey'], ['B3', 'United Arab Emirates'],
  ['B4', 'United Kingdom'], ['B5', 'United States'],
]);

/**
 * The init sequence for a country: its +GCI code goes out right after ATZ.
 * '' (or anything that isn't a code) leaves the modem's own setting.
 * @param {string} [country]
 */
export function initSequence(country = '') {
  const code = String(country).toUpperCase();
  if (!/^[0-9A-F]{2}$/.test(code)) return INIT_SEQUENCE;
  const name = COUNTRIES.find(([c]) => c === code)?.[1] ?? code;
  const gci = { cmd: `AT+GCI=${code}`, label: `Country: ${name}` };
  return [INIT_SEQUENCE[0], gci, ...INIT_SEQUENCE.slice(1)];
}

/** Commands that read back the voice configuration (Diagnostics → Check). */
export const QUERY_SEQUENCE = Object.freeze([
  'ATI', 'ATI3', 'AT+GCI?', 'AT+GCI=?', 'AT+FCLASS?', 'AT+VSM?', 'AT+VLS?', 'AT+VCID?', 'AT-STE?',
]);

export const CONEXANT_VID = 0x0572;
export const DEFAULT_BAUD = 115200;
