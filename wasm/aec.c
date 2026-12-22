/*
 * Copyright (c) 2026 Jabez Winston
 * Date : 12-Nov-2026
 * Developed with assistance from Anthropic Claude Code
 * SPDX-License-Identifier: MIT
 */

/*
 * Acoustic echo canceller for 8 kHz telephone audio — freestanding wasm32,
 * no libc. Mirrors js/dsp/aec.js (the JavaScript fallback) step for step.
 *
 *   ref  far-end signal as played to the speaker
 *   mic  microphone signal (near-end speech + echo of ref)
 *   out  mic with the estimated echo removed
 *
 * Two-path NLMS (Ochiai et al.):
 *   - A background filter adapts continuously with NLMS whenever the far end
 *     is active. During double talk it is disturbed by near-end speech —
 *     that is fine, nobody listens to it.
 *   - A foreground filter produces the output. It never adapts; it receives
 *     a copy of the background taps only when the background cancels
 *     clearly better than the foreground *and* removes most of the mic
 *     energy (i.e. the mic is mostly echo, not near-end speech).
 *   This needs no double-talk threshold tied to the speaker→mic loss
 *   (which can be ~0 dB on a laptop) and re-learns echo-path changes.
 *   - 1024 taps (128 ms) cover browser output+input latency plus a room
 *     tail, so there is no bulk-delay search.
 *   - Mild non-linear processor: -12 dB on the residual only while the far
 *     end talks alone and the foreground is cancelling well.
 *
 * Build: wasm/build.sh  (clang --target=wasm32, no Emscripten)
 */

#define EXPORT(name) __attribute__((export_name(name)))

#define MAX_TAPS 2048
#define MIN_TAPS 64
#define IO_MAX 512
#define CHECK_EVERY 64

#define FAR_ACTIVE 1e-6f    /* mean ref power for "far end talking" (-60 dBFS) */
#define NLP_GAIN 0.25f      /* -12 dB */
#define FAST 0.98f          /* ~6 ms power smoothing (NLP) */
#define MID 0.998f          /* ~60 ms (filter comparison) */
#define SLOW 0.9998f        /* ~600 ms (reported ERLE) */

static float wf[MAX_TAPS];  /* foreground (output) */
static float wb[MAX_TAPS];  /* background (adapting) */
static float x[2 * MAX_TAPS];
static float io_ref[IO_MAX], io_mic[IO_MAX], io_out[IO_MAX];

static int taps = 1024;
static int pos = 0, since_recompute = 0, check = 0;
static float mu = 0.3f, delta = 0.1f;
static int nlp_on = 1;
static float gain = 1.0f;
static float pd_fast = 0, pe_fast = 0;          /* mic / foreground error */
static float pd_mid = 0, pf_mid = 0, pb_mid = 0;
static float pd_slow = 0, pf_slow = 0;
static double xpow = 0.0;

static void zero(float *p, int n) {
    for (volatile int i = 0; i < n; i++) p[i] = 0.0f;
}

EXPORT("aec_reset") void aec_reset(void) {
    zero(wf, MAX_TAPS);
    zero(wb, MAX_TAPS);
    zero(x, 2 * MAX_TAPS);
    pos = since_recompute = check = 0;
    gain = 1.0f;
    pd_fast = pe_fast = pd_mid = pf_mid = pb_mid = pd_slow = pf_slow = 0.0f;
    xpow = 0.0;
}

/* Returns the tap count actually used (clamped). */
EXPORT("aec_init") int aec_init(int n, float step, int nlp) {
    if (n < MIN_TAPS) n = MIN_TAPS;
    if (n > MAX_TAPS) n = MAX_TAPS;
    taps = n;
    mu = step;
    delta = (float)n * 1e-4f;
    nlp_on = nlp;
    aec_reset();
    return taps;
}

EXPORT("aec_ref") float *aec_ref(void) { return io_ref; }
EXPORT("aec_mic") float *aec_mic(void) { return io_mic; }
EXPORT("aec_out") float *aec_out(void) { return io_out; }
EXPORT("aec_io_max") int aec_io_max(void) { return IO_MAX; }
EXPORT("aec_pd") float aec_pd(void) { return pd_slow; }
EXPORT("aec_pe") float aec_pe(void) { return pf_slow; }
/* Near-end activity while the canceller is converged ("double talk"). */
EXPORT("aec_dt") int aec_dt(void) {
    return pd_slow > 4.0f * pf_slow && pe_fast > 0.5f * pd_fast && pd_fast > 1e-7f;
}

EXPORT("aec_process") void aec_process(int n) {
    const int L = taps;
    if (n > IO_MAX) n = IO_MAX;

    for (int i = 0; i < n; i++) {
        const float xn = io_ref[i];
        const float d = io_mic[i];

        /* Insert newest ref sample; window is x[pos .. pos+L), newest first. */
        pos = pos == 0 ? L - 1 : pos - 1;
        const float old = x[pos];
        xpow += (double)xn * xn - (double)old * old;
        x[pos] = xn;
        x[pos + L] = xn;
        if (++since_recompute >= L) {
            double s = 0.0;
            for (int k = 0; k < L; k++) s += (double)x[pos + k] * x[pos + k];
            xpow = s;
            since_recompute = 0;
        }
        if (xpow < 0.0) xpow = 0.0;

        /* Both echo estimates in one pass. */
        const float *xp = x + pos;
        float yf = 0.0f, yb = 0.0f;
        for (int k = 0; k < L; k++) {
            yf += wf[k] * xp[k];
            yb += wb[k] * xp[k];
        }
        const float ef = d - yf;
        const float eb = d - yb;
        const float d2 = d * d, f2 = ef * ef, b2 = eb * eb;

        pd_fast = FAST * pd_fast + (1.0f - FAST) * d2;
        pe_fast = FAST * pe_fast + (1.0f - FAST) * f2;
        pd_mid = MID * pd_mid + (1.0f - MID) * d2;
        pf_mid = MID * pf_mid + (1.0f - MID) * f2;
        pb_mid = MID * pb_mid + (1.0f - MID) * b2;

        const int far_active = (float)(xpow / L) > FAR_ACTIVE;

        /* Background NLMS. */
        if (far_active) {
            const float g = mu * eb / ((float)xpow + delta);
            for (int k = 0; k < L; k++) wb[k] += g * xp[k];
            pd_slow = SLOW * pd_slow + (1.0f - SLOW) * d2;
            pf_slow = SLOW * pf_slow + (1.0f - SLOW) * f2;
        }

        /* Promote the background when it is clearly better. */
        if (++check == CHECK_EVERY) {
            check = 0;
            if (far_active && pb_mid < 0.6f * pf_mid && pb_mid < 0.5f * pd_mid) {
                for (int k = 0; k < L; k++) wf[k] = wb[k];
                pf_mid = pb_mid;
            } else if (pf_mid > 2.0f * pd_mid && pd_mid > 1e-9f) {
                /* Foreground is adding echo (path changed): drop it. */
                zero(wf, L);
                pf_mid = pd_mid;
            }
        }

        /* Residual echo suppression. */
        float target = 1.0f;
        if (nlp_on && far_active && pd_fast > 4.0f * pe_fast) target = NLP_GAIN;
        gain += (target < gain ? 0.05f : 0.002f) * (target - gain);

        io_out[i] = ef * gain;
    }
}
