'use strict';

/**
 * Determinism checks for fixtures/ci-setup.sh (no stack/load).
 *
 * The seeded identities are baked into password hashes, encrypted TOTP
 * devices and handles.json, so a CI snapshot is only usable locally when the
 * generated .env carries the same values as the developer .env. Runtime
 * secrets (PostgreSQL password, Django key) must still be random per run.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ADAPTER_DIR = __dirname;
const REPO = path.resolve(ADAPTER_DIR, '..', '..');
const SCRIPT = path.join(ADAPTER_DIR, 'fixtures', 'ci-setup.sh');

const IDENTITY_KEYS = [
  'BENCH_STAFF_PASSWORD',
  'BENCH_CUSTOMER_PASSWORD',
  'BENCH_STAFF_TOTP_SECRET',
  'TOTP_ENCRYPTION_KEY',
  'CARTWRIGHT_STAFF_PASSWORD',
  'CARTWRIGHT_STAFF_TOTP_SECRET',
  'CARTWRIGHT_CUSTOMER_PASSWORD',
];

function parseEnv(text) {
  const env = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

function generate() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cartwright-ci-setup-'));
  const envPath = path.join(tmp, '.env');
  try {
    const res = spawnSync('bash', [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, CI_ENV_PATH: envPath, CI_FORCE_ENV: '1' },
    });
    assert.equal(res.status, 0, res.stderr);
    return parseEnv(fs.readFileSync(envPath, 'utf8'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('ci-setup pins seeded identities and randomizes only runtime secrets', () => {
  const first = generate();
  const second = generate();

  for (const key of IDENTITY_KEYS) {
    assert.ok(first[key], `${key} is generated`);
    assert.ok(!first[key].includes('__SET_AT_INTEGRATION__'), `${key} is resolved`);
    assert.equal(first[key], second[key], `${key} is deterministic across runs`);
  }

  // Adapter-side mirrors must match the values the seeder consumed.
  assert.equal(first.CARTWRIGHT_STAFF_PASSWORD, first.BENCH_STAFF_PASSWORD);
  assert.equal(first.CARTWRIGHT_CUSTOMER_PASSWORD, first.BENCH_CUSTOMER_PASSWORD);
  assert.equal(first.CARTWRIGHT_STAFF_TOTP_SECRET, first.BENCH_STAFF_TOTP_SECRET);

  // Per-run secrets are never baked into seeded rows, so they must differ.
  assert.notEqual(first.POSTGRES_PASSWORD, second.POSTGRES_PASSWORD);
  assert.notEqual(first.DJANGO_SECRET_KEY, second.DJANGO_SECRET_KEY);

  // When a developer .env exists, CI must reproduce its fixture identities.
  const localPath = path.join(ADAPTER_DIR, '.env');
  if (fs.existsSync(localPath)) {
    const local = parseEnv(fs.readFileSync(localPath, 'utf8'));
    for (const key of IDENTITY_KEYS) {
      if (local[key]) assert.equal(first[key], local[key], `${key} matches the local .env`);
    }
  }
});

test('seed workflow always regenerates the adapter .env', () => {
  const workflow = fs.readFileSync(path.join(REPO, '.github', 'workflows', '_seed-engine.yml'), 'utf8');
  assert.match(workflow, /CI_FORCE_ENV:\s*"?1"?/);
});
