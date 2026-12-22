import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLooseYaml, parseMarkdownTables } from '../src/yaml.js';
import { loadDatasetConfig, parseDatasetCounts } from '../src/dataset.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const matrixText = readFileSync(resolve(REPO, 'matrix.yaml'), 'utf8');
const datasetText = readFileSync(resolve(REPO, 'dataset.yaml'), 'utf8');

test('parses nested mappings, sequences and flow values', () => {
  const value = parseLooseYaml(`
preamble prose: that is not yaml
root:
  child:
    list: [a, b, 3]
    flow: {from: 1, to: 2, unit: m}
  items:
    - name: one
      weight: 0.5
    - name: two
      nested:
        deep: true
  empty:
`);
  assert.equal(value.root.child.list[2], 3);
  assert.deepEqual(value.root.child.flow, { from: 1, to: 2, unit: 'm' });
  assert.equal(value.root.items[0].name, 'one');
  assert.equal(value.root.items[0].weight, 0.5);
  assert.equal(value.root.items[1].nested.deep, true);
  assert.equal(value.root.empty, null);
});

test('parses the real matrix.yaml despite its prose preamble', () => {
  const matrix = parseLooseYaml(matrixText);
  // One runnable phase: the 72-stage default matrix expands tiers/modes in the
  // planner. Admin focus is commented out and stays non-comparative.
  assert.equal(matrix.run_order.length, 1);
  assert.equal(matrix.run_order[0].phase, 'combined_full');
  assert.deepEqual(matrix.run_order[0].families, ['catalog_reads', 'auth', 'cart', 'checkout', 'checkout_hot', 'fuzz']);
  assert.deepEqual(matrix.plan.tiers, ['A', 'B']);
  assert.deepEqual(matrix.plan.modes, ['knee', 'defense']);
  assert.equal(Object.keys(matrix.families).length, 7);
  assert.equal(matrix.profiles.full_ramp.warmup.from_rps, 1);
  assert.equal(matrix.profiles.full_ramp.warmup.to_rps, 1);
  assert.equal(matrix.profiles.full_ramp.ramp.from_rps, 1);
  assert.equal(matrix.profiles.full_ramp.ramp.to_rps, 32);
  assert.equal(matrix.profiles.full_ramp.ramp.step, '30s');
  assert.equal(matrix.profiles.full_ramp.ramp.mode, 'exponential');
  assert.equal(matrix.profiles.full_ramp.randomization.burst.multiplier[1], 3.0);
  // Final teardown policy runs the tuned profile only (docs/FAIRNESS.md:29).
  assert.deepEqual(matrix.profiles_enabled, ['tuned']);
});

test('extracts a legacy Markdown dataset table and counts', () => {
  const table = [
    '| Entity | Count | Notes |',
    '| --- | --- | --- |',
    '| categories | 20 | |',
    '| products | 10000 | 100 hot products |',
    '| variants per product | 2 | |',
    '| stock per cold variant | 1000000 | |',
    '| hot sku stock | 100000 | |',
    '| product images | 1 | |',
    '| customers | 5000 | |',
    '| staff/admin identities | 128 | |',
    '| addresses | 2 | |',
    '| coupons | 5 | |',
    '| historical orders | 5000 | |',
    '| shipping methods | 3 | |',
    '| tax classes/rates | 2 | |',
    '',
  ].join('\n');
  const rows = parseMarkdownTables(table);
  assert.ok(rows.length >= 12);
  const counts = parseDatasetCounts(table);
  assert.equal(counts.products, 10000);
  assert.equal(counts.hotProducts, 100);
  assert.equal(counts.customers, 5000);
  assert.equal(counts.addressesPerCustomer, 2);
  assert.equal(counts.coupons, 5);
});

test('loadDatasetConfig reads the strict dataset.yaml seed and records a missing-seed warning', () => {
  const dataset = loadDatasetConfig(datasetText);
  assert.equal(dataset.products, 2000);
  assert.equal(dataset.hotProducts, 200);
  assert.equal(dataset.hotStock, 100000);
  // dataset.yaml is strict YAML with a fixed numeric seed; no warning remains.
  assert.equal(dataset.seed, parseLooseYaml(datasetText).seed);
  assert.ok(Number.isInteger(dataset.seed));
  assert.equal(dataset.warnings.length, 0);
  const seeded = loadDatasetConfig(datasetText, { seed: 42 });
  assert.equal(seeded.seed, 42);
  assert.equal(seeded.warnings.length, 0);
  // The legacy table form without a seed still produces exactly one warning.
  const legacy = loadDatasetConfig('| Entity | Count |\n| --- | --- |\n| products | 100 |\n');
  assert.equal(legacy.seed, null);
  assert.equal(legacy.warnings.length, 1);
});

test('tolerates a document that stops being YAML after a valid mapping', () => {
  const value = parseLooseYaml('a: 1\n\n## heading\n\n- prose bullet\n- another\n');
  assert.deepEqual(value, { a: 1 });
});
