# PhoneDialer

A browser softphone for the **Conexant CX93010** USB voice modem. It makes and
answers calls on a real phone line, with caller ID, in-call tones, echo
cancellation, call history and modem diagnostics.

**Live: https://jabezwinston.github.io/WebPhoneDialer-for-CX93010/**

## Requirements

- Chrome or Edge 123+ on desktop (Web Serial), or Chrome on Android with a
  USB-OTG adapter (WebUSB)
- `https://` or `http://localhost`
- Linux: membership of the `dialout` group, or a udev rule for WebUSB

## Run locally

```bash
python3 -m http.server 8080
```

Open http://localhost:8080, press **Connect** and choose the modem (`0572:1340`). Set your
country in Settings; the default is India.

Keys: digits dial, `,` pauses, `Enter` calls or answers, `Esc` hangs up or
declines, `m` mutes.

## Technical details

- **Audio:** G.711 µ-law at 8 kHz, resampled to 48 kHz in an AudioWorklet,
  with a jitter buffer.
- **Echo cancellation:** adaptive filter in WebAssembly with a JavaScript
  fallback, or the browser's own.
- **Dialing:** digits are sent as synthesized DTMF audio, because `ATDT` mutes
  the modem's transmit path for the whole call.
- **Flow control:** off. With RTS/CTS the modem silently drops outgoing voice.
- **Incoming calls:** rings arrive as `<DLE>R`, not only as `RING`.
- **Remote hangup:** some PBX lines give no signal, so a call ends after 15 s
  of silence (adjustable in Settings).
- **Busy and ringback:** detected by listening to the line, including the
  304 Hz tones of the tested EPABX.

The AT command setup is in `js/modem/codes.js`; the call state machine is in
`js/call/call-manager.js`.

## License

[MIT](LICENSE)
