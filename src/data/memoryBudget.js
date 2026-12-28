/* Package 2 (adaptive memory ceiling): cache caps scaled by the
 * machine's reported memory / core count.
 *
 * The defaults below are EXACTLY the caps the app shipped with
 * (tuned for the user's laptop): unknown hardware — no
 * navigator.deviceMemory (Firefox/Safari/jsdom), no core count —
 * gets the defaults unchanged, and a typical laptop
 * (deviceMemory 8, the maximum Chrome reports, >= 4 cores) gets
 * exactly the defaults, never less. Only a genuinely small
 * machine (deviceMemory <= 4, or <= 2 cores) trades some
 * scroll-back warmth for a lower decoded-bitmap ceiling. Caps
 * never grow above the defaults: they were tuned for the user's
 * laptop, and larger decoded residency on bigger hardware is
 * unmeasured — this is a ceiling for weaker machines, not a
 * raise. Every cap stays bounded at every tier.
 *
 * deviceMemory is approximate by design (powers of two, capped
 * at 8 in Chrome), so the tiers are coarse on purpose — this is
 * a ceiling adjustment, not a measurement. */

export const DEFAULT_MEMORY_BUDGET = Object.freeze({
  thumbBlobMax: 800,        // resident thumb Blobs (~25 KB each)
  thumbUrlMax: 300,         // retained journal thumb object URLs
  groupThumbUrlMax: 200,    // cross-year (All/Groups) thumb URLs
  predecodeMaxCount: 120,   // pre-decoded thumbs, entries
  predecodeMaxBytes: 48 * 1024 * 1024, // …and estimated decoded bytes
  mediumUrlMax: 10,         // journal 1600px medium URLs
  eventImgUrlMax: 300,      // event picture thumb URLs
  eventMedUrlMax: 10,       // event detail medium URLs
  fullImgUrlMax: 6,         // full-original URLs (lightbox)
});

const scale = (budget, factor) => {
  const out = {};
  for (const [k, v] of Object.entries(budget)) {
    out[k] = Math.max(1, Math.round(v * factor));
  }
  return Object.freeze(out);
};

/**
 * Pure sizing function (unit-tested). Inputs may be undefined.
 * - deviceMemory <= 2 or cores <= 2  -> half caps (small machine)
 * - deviceMemory <= 4               -> three-quarter caps, with the
 *   two big bitmap holders (thumb blobs, pre-decode) halved
 * - anything else (incl. unknown, and typical/large laptops)
 *                                    -> the shipped defaults
 * A low core count alone never shrinks below defaults unless it
 * is <= 2 (decode concurrency, not memory, is the core cost, and
 * the queues are already bounded).
 */
export function memoryBudget({ deviceMemory, hardwareConcurrency } = {}) {
  const mem = typeof deviceMemory === 'number' && Number.isFinite(deviceMemory) && deviceMemory > 0
    ? deviceMemory : null;
  const cores = typeof hardwareConcurrency === 'number' && Number.isFinite(hardwareConcurrency) && hardwareConcurrency > 0
    ? hardwareConcurrency : null;
  if ((mem !== null && mem <= 2) || (cores !== null && cores <= 2)) {
    return scale(DEFAULT_MEMORY_BUDGET, 0.5);
  }
  if (mem !== null && mem <= 4) {
    const out = { ...scale(DEFAULT_MEMORY_BUDGET, 0.75) };
    // The decoded-bitmap holders halve (report C9); URL-slot caps
    // (cheap until decoded) only trim to three-quarters.
    out.thumbBlobMax = Math.round(DEFAULT_MEMORY_BUDGET.thumbBlobMax / 2);
    out.predecodeMaxCount = Math.round(DEFAULT_MEMORY_BUDGET.predecodeMaxCount / 2);
    out.predecodeMaxBytes = Math.round(DEFAULT_MEMORY_BUDGET.predecodeMaxBytes / 2);
    return Object.freeze(out);
  }
  return DEFAULT_MEMORY_BUDGET;
}

/** The live budget for this machine, read once at module load. */
export function currentMemoryBudget() {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  return memoryBudget({
    deviceMemory: nav?.deviceMemory,
    hardwareConcurrency: nav?.hardwareConcurrency,
  });
}
