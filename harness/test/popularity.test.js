import test from 'node:test';
import assert from 'node:assert/strict';

import {
  zipfWeights, buildCdf, pickFromCdf, buildPopularityIndex, buildSessionPopularity,
  DEFAULT_ZIPF_EXPONENT,
} from '../src/popularity.js';
import { productIdForPool, argsForOperationPool } from '../src/operation-args.js';

test('zipf weights are normalized and rank ordered', () => {
  const weights = zipfWeights(20);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  assert.ok(Math.abs(total - 1) < 1e-12);
  for (let rank = 1; rank < weights.length; rank += 1) {
    assert.ok(weights[rank - 1] > weights[rank]);
  }
  assert.equal(DEFAULT_ZIPF_EXPONENT, 1.1);
});

test('exponent 0 is uniform and size 0 is empty', () => {
  const uniform = zipfWeights(5, { exponent: 0 });
  for (const weight of uniform) assert.ok(Math.abs(weight - 0.2) < 1e-12);
  assert.deepEqual(zipfWeights(0), []);
  assert.equal(pickFromCdf([], 0.5), -1);
});

test('the CDF is monotonic and picking is O(log n) over it', () => {
  const cdf = buildCdf(zipfWeights(100));
  for (let index = 1; index < cdf.length; index += 1) assert.ok(cdf[index] >= cdf[index - 1]);
  assert.equal(cdf[cdf.length - 1], 1);
  for (const uniform of [0, 0.01, 0.25, 0.5, 0.99, 1]) {
    const picked = pickFromCdf(cdf, uniform);
    assert.ok(picked >= 0 && picked < cdf.length);
  }
  // Same draw -> same product.
  assert.equal(pickFromCdf(cdf, 0.42), pickFromCdf(cdf, 0.42));
});

test('empirical frequencies follow the Zipf ratio', () => {
  const size = 50;
  const exponent = 1.1;
  const index = buildPopularityIndex({ size, exponent });
  const counts = new Array(size).fill(0);
  const draws = 200000;
  for (let draw = 0; draw < draws; draw += 1) {
    counts[index.pick((draw + 0.5) / draws)] += 1;
  }
  for (let rank = 1; rank < 10; rank += 1) assert.ok(counts[rank - 1] > counts[rank]);
  const ratio = counts[0] / counts[1];
  const expected = 2 ** exponent;
  assert.ok(Math.abs(ratio - expected) < 0.15, `ratio ${ratio} vs ${expected}`);
});

test('the hot-set overlay raises a product frequency', () => {
  const base = buildPopularityIndex({ size: 100 });
  const hot = buildPopularityIndex({ size: 100, hotSet: [99], hotBoost: 20 });
  assert.ok(hot.probability(99) > base.probability(99) * 5);
  assert.deepEqual(hot.hotSet, [99]);
  // Other products keep their relative order.
  assert.ok(hot.probability(0) > hot.probability(1));
});

test('per-session affinity is deterministic and favours its products', () => {
  const index = buildPopularityIndex({ size: 100 });
  const first = buildSessionPopularity(index, { seed: 7, sessionIndex: 3, affinitySize: 2, affinityStrength: 4 });
  const second = buildSessionPopularity(index, { seed: 7, sessionIndex: 3, affinitySize: 2, affinityStrength: 4 });
  assert.deepEqual(first.affinity, second.affinity);
  assert.equal(first.affinity.length, 2);
  for (const product of first.affinity) {
    assert.ok(first.probability(product) > index.probability(product));
  }
  // A different session gets a different deterministic draw sequence.
  const other = buildSessionPopularity(index, { seed: 7, sessionIndex: 4, affinitySize: 2, affinityStrength: 4 });
  assert.notDeepEqual(first.affinity, other.affinity);
});

test('session affinity copes with a tiny catalogue', () => {
  const index = buildPopularityIndex({ size: 1 });
  const session = buildSessionPopularity(index, { affinitySize: 3, affinityStrength: 1 });
  assert.deepEqual(session.affinity, [0]);
  assert.equal(session.pick(0.5), 0);
  const empty = buildSessionPopularity(buildPopularityIndex({ size: 0 }), {});
  assert.equal(empty.pick(0.5), -1);
});

test('the same session seed picks the same product sequence', () => {
  const index = buildPopularityIndex({ size: 200 });
  const catalogue = Array.from({ length: 200 }, (_, position) => `product-${position}`);
  const state = { productIds: catalogue, hotProductIds: ['hot-1'] };
  const sequence = (sessionIndex) => {
    const affinity = buildSessionPopularity(index, {
      seed: 42, sessionIndex, affinitySize: 3, affinityStrength: 1,
    });
    return Array.from({ length: 20 }, (_, draw) => productIdForPool(state, 'cold', {
      popularity: affinity, uniform: (draw + 0.5) / 20,
    }));
  };
  assert.deepEqual(sequence(5), sequence(5));
  assert.notDeepEqual(sequence(5), sequence(6));
});

test('popularity is skewed: the top decile beats a uniform tenth', () => {
  const index = buildPopularityIndex({ size: 1000 });
  const counts = new Array(1000).fill(0);
  const draws = 100000;
  for (let draw = 0; draw < draws; draw += 1) counts[index.pick((draw + 0.5) / draws)] += 1;
  const topDecile = counts.slice(0, 100).reduce((sum, count) => sum + count, 0) / draws;
  assert.ok(topDecile > 0.1, `top decile share ${topDecile}`);
});

test('the hot pool wins when requested, regardless of popularity', () => {
  const index = buildPopularityIndex({ size: 50 });
  const affinity = buildSessionPopularity(index, { seed: 1, sessionIndex: 0, affinitySize: 5, affinityStrength: 10 });
  const state = {
    productIds: Array.from({ length: 50 }, (_, position) => `cold-${position}`),
    hotProductIds: ['hot-a', 'hot-b'],
  };
  for (let uniform = 0; uniform < 1; uniform += 0.1) {
    assert.equal(productIdForPool(state, 'hot', { popularity: affinity, uniform }), 'hot-a');
  }
  const cold = productIdForPool(state, 'cold', { popularity: affinity, uniform: 0.7 });
  assert.ok(state.productIds.includes(cold));
});

test('step params reach the operation argument object', () => {
  const state = { productIds: ['p-1'], hotProductIds: ['p-1'] };
  const withParams = argsForOperationPool('checkout', state, { params: { payment_method: 'cod' } });
  assert.equal(withParams[1].payment_method, 'cod');
  const withoutParams = argsForOperationPool('checkout', state);
  assert.equal(withoutParams[1].payment_method, undefined);
});

test('a 1000-product catalogue keeps the top SKU share realistic', () => {
  const index = buildPopularityIndex({ size: 1000 });
  const top = index.probability(0);
  // Before the product pool, every request hit one SKU (31.8% upstream).
  assert.ok(top < 0.318, `top-1 share ${top}`);
  assert.ok(top > 0.05, `top-1 share ${top}`);
  const counts = new Array(1000).fill(0);
  const draws = 100000;
  for (let draw = 0; draw < draws; draw += 1) counts[index.pick((draw + 0.5) / draws)] += 1;
  assert.ok(Math.abs(counts[0] / draws - top) < 0.01);
});
