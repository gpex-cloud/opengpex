/**
 * OpenGPEX - AVIF Codec Worker (@jsquash/avif ST encode + decode)
 *
 * Dedicated Worker for AVIF encoding AND decoding using @jsquash/avif
 * (Emscripten ST builds). Lazily loaded by AvifHandler for AVIF export and
 * by the `avif-proxy` ingest channel (15b / 16-wg) for high-depth decode.
 *
 * - Encode: ST encoder (avif_enc.js) — no MT pthreads.
 * - Decode: libavif/dav1d wasm (avif_dec.js) — bit-exact at native depth
 *   (gpex-cloud/probes/avif B2: meanDev ≤ 0.86/255 across all samples,
 *   lossless ramps round-trip with zero error; 12MP ≈ 0.57s steady-state).
 *   The decoder is probed-validated against @jsquash/avif 2.1.1 EXACTLY —
 *   bumping the package requires re-running the probe sample gate.
 * - WASM + JS served from /ext/wasm/avif/ (enc) and /ext/wasm/avif/dec/ (dec).
 * - Protocol:
 *     encode: { id, rgbaData, width, height, options } → { id, avifBytes } | { id, error }
 *     decode: { id, op: 'decode', avifBytes, bitDepth } →
 *             { id, pixels, width, height, isU16, bitDepth } | { id, error }
 *   (messages without `op` are encodes — backward compatible)
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

import { fetchBinaryWithProgress } from '/hb/js/fetch-binary.mjs';

let avifModule = null;
let avifInitPromise = null;
let avifDecModule = null;
let avifDecInitPromise = null;

/** Default encoding options (inlined from @jsquash/avif/meta.js) */
const defaultOptions = {
  quality: 50,
  qualityAlpha: -1,
  denoiseLevel: 0,
  tileColsLog2: 0,
  tileRowsLog2: 0,
  speed: 6,
  // YUV444: chroma subsampling is a user-facing fidelity policy decision
  // (2026-10-22) — saturated hues (colour wheels, flat swatches) lose measurably
  // at 4:2:0 (PSNR 34→44 dB on the calibration scene), and AVIF is the
  // highest-fidelity lossy target, so it pays the ~20-50% size premium.
  subsample: 3,
  chromaDeltaQ: false,
  sharpness: 0,
  tune: 0,        // AVIFTune.auto
  enableSharpYUV: false,
  bitDepth: 8,
  lossless: false,
};

async function ensureAvifReady() {
  if (avifModule) return;
  if (avifInitPromise) return avifInitPromise;

  avifInitPromise = (async () => {
    self.postMessage({ type: 'lib-download', id: 'avif-enc', phase: 'loading', loaded: 0 });

    // Dynamic import of the Emscripten ST encoder module (served from same directory)
    const avifEnc = await import('/ext/wasm/avif/avif_enc.js');
    const wasmBinary = await fetchBinaryWithProgress('/ext/wasm/avif/avif_enc.wasm', 'avif-enc');
    self.postMessage({ type: 'lib-download', id: 'avif-enc', phase: 'initializing', loaded: wasmBinary.byteLength });

    // Pass pre-fetched bytes via `wasmBinary` rather than `instantiateWasm`:
    // Embind registration relies on Emscripten's own instantiation sequence.
    avifModule = await avifEnc.default({
      locateFile: (file) => `/ext/wasm/avif/${file}`,
      wasmBinary,
    });

    self.postMessage({ type: 'lib-download', id: 'avif-enc', phase: 'ready', loaded: 0 });
    console.log('[AvifWorker] avif_enc.wasm initialized (ST mode)');
  })().catch((err) => {
    avifInitPromise = null;
    self.postMessage({ type: 'lib-download', id: 'avif-enc', phase: 'error', loaded: 0 });
    throw err;
  });

  return avifInitPromise;
}

async function ensureAvifDecReady() {
  if (avifDecModule) return;
  if (avifDecInitPromise) return avifDecInitPromise;

  avifDecInitPromise = (async () => {
    self.postMessage({ type: 'lib-download', id: 'avif-dec', phase: 'loading', loaded: 0 });

    const avifDec = await import('/ext/wasm/avif/dec/avif_dec.js');
    const wasmBinary = await fetchBinaryWithProgress('/ext/wasm/avif/dec/avif_dec.wasm', 'avif-dec');
    self.postMessage({ type: 'lib-download', id: 'avif-dec', phase: 'initializing', loaded: wasmBinary.byteLength });

    avifDecModule = await avifDec.default({
      locateFile: (file) => `/ext/wasm/avif/dec/${file}`,
      wasmBinary,
    });

    self.postMessage({ type: 'lib-download', id: 'avif-dec', phase: 'ready', loaded: 0 });
    console.log('[AvifWorker] avif_dec.wasm initialized (libavif decode)');
  })().catch((err) => {
    avifDecInitPromise = null;
    self.postMessage({ type: 'lib-download', id: 'avif-dec', phase: 'error', loaded: 0 });
    throw err;
  });

  return avifDecInitPromise;
}

/**
 * Encode RGBA → AVIF.
 *
 * `rgbaData` is a `Uint8Array` (SDR lane, 8-bit) or a `Uint16Array` (HDR lane,
 * PQ code values 0..1023 with `options.bitDepth: 10`) — the encoder's
 * `bitDepth` option selects how the buffer words are read; the SDR default
 * path is unchanged.
 */
async function encodeAvif(rgbaData, width, height, options) {
  await ensureAvifReady();

  const encOpts = { ...defaultOptions, ...options };
  const bytes = new Uint8Array(
    rgbaData.buffer,
    rgbaData.byteOffset,
    rgbaData.byteLength,
  );
  const output = avifModule.encode(bytes, width, height, encOpts);

  if (!output) {
    throw new Error('Encoding error — encoder returned null');
  }

  return new Uint8Array(output.buffer || output);
}

/**
 * Decode AVIF → raw RGBA at the requested bit depth.
 * Returns a `Uint16Array` at NATIVE depth (0..2^bit−1 — NOT left-aligned ×64;
 * probe-calibrated) for bitDepth 10/12/16, or an 8-bit `Uint8ClampedArray`
 * ImageData-shaped buffer for the default 8.
 */
async function decodeAvif(avifBytes, bitDepth) {
  await ensureAvifDecReady();
  const img = avifDecModule.decode(new Uint8Array(avifBytes), bitDepth ?? 8);
  if (!img) {
    throw new Error('Decoding error — decoder returned null');
  }
  return img;
}

// ═══════════════════════════════════════════════════════════════════════════════
// Worker Message Handler
// ═══════════════════════════════════════════════════════════════════════════════

self.onmessage = async ({ data: msg }) => {
  const { id, op } = msg;

  try {
    if (op === 'decode') {
      const img = await decodeAvif(msg.avifBytes, msg.bitDepth);
      const pixels = img.data instanceof Uint16Array
        ? new Uint16Array(img.data)
        : new Uint8ClampedArray(img.data.buffer || img.data);
      self.postMessage(
        { id, pixels, width: img.width, height: img.height, isU16: img.data instanceof Uint16Array, bitDepth: msg.bitDepth ?? 8 },
        [pixels.buffer],
      );
      return;
    }

    // default: encode (legacy messages carry no `op`)
    const { rgbaData, width, height, options } = msg;
    const avifBytes = await encodeAvif(rgbaData, width, height, options || {});
    self.postMessage({ id, avifBytes }, [avifBytes.buffer]);
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
