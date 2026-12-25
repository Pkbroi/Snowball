/**
 * imageWorker — derivative image generation, off the main thread.
 *
 * Messages, all answered off-thread with createImageBitmap +
 * OffscreenCanvas, so decoding / downscaling a 2560px chart never
 * blocks scrolling or typing:
 *   { id, blob, maxDim, quality } -> { id, blob } | { id, blob: null, reuse: true }
 *     one derivative (thumbnail or medium). Round 20 (A-M2): when the
 *     original already fits the tier, blob is null + reuse — the
 *     caller serves the original itself instead of a re-encode.
 *   { id, blob, deriveAll: true } -> { id, deriveAll: true, thumb,
 *     medium, width, height }
 *     one decode producing BOTH tiers plus the original dimensions —
 *     the upload path, so a chart is decoded once instead of three
 *     times (dimensions + thumb + medium used to be three decodes).
 *     thumb/medium are null when the original fits that tier (A-M2).
 *   { id, blob, validate: true } -> { id, validate: true, ok, width, height }
 *     decode-only validation (export, A-M3): proves the pixels
 *     decode without a main-thread bitmap.
 * The worker NEVER touches the original — it only ever receives a Blob
 * and returns smaller derived Blobs (thumbnail / medium).
 *
 * Backup parsing moved to backupWorker.js (round 11).
 */
import { isImageSizeAllowed } from '../data/backupParse.js';

self.onmessage = async (e) => {
  const { id, blob, maxDim, quality, deriveAll, validate } = e.data || {};
  try {
    if (!blob || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas === 'undefined') {
      throw new Error('worker image APIs unavailable');
    }
    const bitmap = await createImageBitmap(blob);
    try {
      // A-H1 cap, enforced in the worker too: a header the sniffers
      // could not read must not derive/store an oversize chart.
      if (!isImageSizeAllowed(bitmap.width, bitmap.height)) {
        const err = new Error(`image is ${bitmap.width}x${bitmap.height}, over the size limit`);
        err.code = 'IMAGE_TOO_LARGE';
        throw err;
      }
      if (validate) {
        self.postMessage({ id, validate: true, ok: true, width: bitmap.width, height: bitmap.height });
        return;
      }
      const derive = async (maxDimForTier, qualityForTier) => {
        const scale = Math.min(1, maxDimForTier / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('no 2d context');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, width, height);
        return canvas.convertToBlob({ type: 'image/webp', quality: qualityForTier });
      };
      if (deriveAll) {
        // One decode, both tiers, from the same bitmap. Original
        // already fits a tier -> null for that tier (reuse original,
        // no re-encode): medium <=1600px (round 11), thumb <=480px
        // (round 20 A-M2).
        const maxSide = Math.max(bitmap.width, bitmap.height);
        const [thumb, medium] = await Promise.all([
          maxSide <= 480 ? Promise.resolve(null) : derive(480, 0.8),
          maxSide <= 1600 ? Promise.resolve(null) : derive(1600, 0.85),
        ]);
        self.postMessage({ id, deriveAll: true, thumb, medium, width: bitmap.width, height: bitmap.height });
      } else if (Math.max(bitmap.width, bitmap.height) <= maxDim) {
        self.postMessage({ id, blob: null, reuse: true, width: bitmap.width, height: bitmap.height });
      } else {
        const out = await derive(maxDim, quality);
        self.postMessage({ id, blob: out });
      }
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message ? err.message : err), code: err?.code ?? null });
  }
};
