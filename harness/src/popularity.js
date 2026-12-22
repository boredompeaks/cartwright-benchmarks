/**
 * Product popularity for shopper sessions.
 *
 * Products are ranked by a Zipf law: rank r (0-based) has weight
 * 1 / (r + 1) ^ exponent. The exponent defaults to ~1.1, which is the usual
 * long-tail shape for e-commerce catalogue traffic. The weights are
 * normalized once and turned into a cumulative distribution, so picking a
 * product is a binary search (O(log n)) instead of a linear scan.
 *
 * Two optional overlays keep the model useful without losing determinism:
 *
 *   hot set        a small set of products whose weight is multiplied by
 *                  (1 + hotBoost); the benchmark's hot SKUs
 *   session affinity  per-session weights that favour a few products chosen
 *                  deterministically from (seed, session index)
 *
 * Everything here is pure: no I/O, no clock, no platform names.
 */

import { hashUnit } from './rng.js';

export const DEFAULT_ZIPF_EXPONENT = 1.1;

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(1, Math.max(0, number));
}

function normalizedHotSet(hotSet, size) {
  const hot = new Set();
  for (const value of Array.isArray(hotSet) ? hotSet : []) {
    const index = Number(value);
    if (Number.isInteger(index) && index >= 0 && index < size) hot.add(index);
  }
  return hot;
}

/**
 * Normalized Zipf weights for `size` products.
 * @param {number} size catalogue size
 * @param {{exponent?:number, hotSet?:number[], hotBoost?:number}} options
 * @returns {number[]} weights summing to 1 (or [] for size 0)
 */
export function zipfWeights(size, { exponent = DEFAULT_ZIPF_EXPONENT, hotSet = [], hotBoost = 0 } = {}) {
  const count = Math.max(0, Math.floor(Number(size) || 0));
  if (count === 0) return [];
  const hot = normalizedHotSet(hotSet, count);
  const boost = 1 + Math.max(0, Number(hotBoost) || 0);
  const raw = new Array(count);
  let total = 0;
  for (let rank = 0; rank < count; rank += 1) {
    const weight = 1 / ((rank + 1) ** Math.max(0, Number(exponent) || 0));
    raw[rank] = hot.has(rank) ? weight * boost : weight;
    total += raw[rank];
  }
  if (!(total > 0)) return raw.map(() => 1 / count);
  return raw.map((weight) => weight / total);
}

/** Cumulative distribution from normalized (or raw) weights. */
export function buildCdf(weights) {
  const list = Array.isArray(weights) ? weights : [];
  const cdf = new Array(list.length);
  let total = 0;
  for (let index = 0; index < list.length; index += 1) {
    total += Math.max(0, Number(list[index]) || 0);
    cdf[index] = total;
  }
  // Floating point can leave the last entry at 0.9999999; a draw of 1 must
  // still resolve to a product.
  if (cdf.length && cdf[cdf.length - 1] > 0) cdf[cdf.length - 1] = 1;
  return cdf;
}

/**
 * Pick an index from a precomputed CDF with one uniform draw in [0, 1).
 * Binary search keeps this O(log n). Returns -1 for an empty CDF.
 */
export function pickFromCdf(cdf, uniform) {
  if (!Array.isArray(cdf) || cdf.length === 0) return -1;
  const target = clamp01(uniform);
  let low = 0;
  let high = cdf.length - 1;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (cdf[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Build the immutable catalogue popularity index.
 * @param {{size:number, exponent?:number, hotSet?:number[], hotBoost?:number}} options
 */
export function buildPopularityIndex({ size = 0, exponent = DEFAULT_ZIPF_EXPONENT, hotSet = [], hotBoost = 0 } = {}) {
  const weights = zipfWeights(size, { exponent, hotSet, hotBoost });
  const cdf = buildCdf(weights);
  const hot = normalizedHotSet(hotSet, weights.length);
  return {
    size: weights.length,
    exponent,
    hotSet: [...hot],
    hotBoost: Math.max(0, Number(hotBoost) || 0),
    weights,
    cdf,
    probability(index) {
      return weights[index] ?? 0;
    },
    pick(uniform) {
      return pickFromCdf(cdf, uniform);
    },
  };
}

/**
 * Per-session affinity over an existing index.
 *
 * A session deterministically chooses `affinitySize` products (ranked pick,
 * collision resolved by walking forward) and multiplies their weight by
 * (1 + affinityStrength). The resulting CDF is still O(log n) to sample, so a
 * shopper's session is both reproducible and cheap.
 *
 * @param {ReturnType<typeof buildPopularityIndex>} index
 * @param {{seed?:number, sessionIndex?:number, affinitySize?:number, affinityStrength?:number}} options
 */
export function buildSessionPopularity(index, {
  seed = 0, sessionIndex = 0, affinitySize = 3, affinityStrength = 0.5,
} = {}) {
  if (!index || index.size === 0) {
    return {
      seed, sessionIndex, affinity: [], weights: [], cdf: [],
      probability: () => 0,
      pick: () => -1,
    };
  }
  const wanted = Math.min(index.size, Math.max(0, Math.floor(Number(affinitySize) || 0)));
  const affinity = [];
  const seen = new Set();
  let draw = 0;
  while (affinity.length < wanted) {
    let item = -1;
    // Deterministic rejection sampling: a collision consumes another hash
    // draw instead of walking to the neighbour, which would make adjacent
    // session indices share an affinity set.
    for (let attempt = 0; attempt < index.size; attempt += 1) {
      item = pickFromCdf(index.cdf, hashUnit(seed, 'affinity', sessionIndex, draw));
      draw += 1;
      if (!seen.has(item)) break;
    }
    if (item < 0 || seen.has(item)) {
      item = Array.from({ length: index.size }, (_, position) => position)
        .find((position) => !seen.has(position));
    }
    if (item === undefined || item < 0) break;
    seen.add(item);
    affinity.push(item);
  }
  const strength = 1 + Math.max(0, Number(affinityStrength) || 0);
  const weights = index.weights.map((weight, product) => (seen.has(product) ? weight * strength : weight));
  const cdf = buildCdf(weights);
  return {
    seed,
    sessionIndex,
    affinity,
    weights,
    cdf,
    probability(product) {
      return weights[product] ?? 0;
    },
    pick(uniform) {
      return pickFromCdf(cdf, uniform);
    },
  };
}
