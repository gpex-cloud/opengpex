/**
 * OpenGPEX - Shared binary fetch + progress reporter for Web Workers.
 *
 * Source of truth: `core/files/workers/fetch-binary.mjs`.
 * `scripts/postinstall-exts.mjs` copies this file to:
 *   - `/hb/js/fetch-binary.mjs` (ESM import for module workers)
 *   - `/hb/js/fetch-binary.js`  (classic importScripts bundle)
 *
 * Reports `{ type: 'lib-download', id, phase, loaded }` messages to the host;
 * the host resolves total byte size from `LIB_RESOURCES` metadata so HTTP
 * Content-Length headers are never required.
 *
 * SPDX-License-Identifier: GPL-3.0-only
 */

export async function fetchBinaryWithProgress(url, id) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${response.status}`);
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer());
    self.postMessage({ type: 'lib-download', id, phase: 'downloading', loaded: bytes.byteLength });
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastPost = 0;

  self.postMessage({ type: 'lib-download', id, phase: 'downloading', loaded: 0 });
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const now = performance.now();
    if (now - lastPost >= 50) {
      lastPost = now;
      self.postMessage({ type: 'lib-download', id, phase: 'downloading', loaded });
    }
  }
  self.postMessage({ type: 'lib-download', id, phase: 'downloading', loaded });

  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function createProgressInstantiateWasm(url, id, logTag) {
  return (imports, receiveInstance) => {
    fetchBinaryWithProgress(url, id)
      .then((bytes) => {
        self.postMessage({ type: 'lib-download', id, phase: 'initializing', loaded: bytes.byteLength });
        return WebAssembly.instantiate(bytes, imports);
      })
      .then((result) => {
        receiveInstance(result.instance, result.module);
      })
      .catch((err) => {
        self.postMessage({ type: 'lib-download', id, phase: 'error', loaded: 0 });
        console.error(`[${logTag}] instantiateWasm failed:`, err);
      });
    return {};
  };
}
