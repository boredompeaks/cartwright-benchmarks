'use strict';

// Configuration is read once at startup from the environment. Tests pass an
// explicit `env` object so they never inherit the developer's shell settings.

function toNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nonNegative(value, fallback) {
  return Math.max(0, toNumber(value, fallback));
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function loadConfig(env = {}) {
  const p50 = nonNegative(env.MOCK_LATENCY_P50_MS, 120);
  const p95 = nonNegative(env.MOCK_LATENCY_P95_MS, 350);
  // Default cap keeps the long tail bounded even for a large p95 override.
  const maxDefault = Math.max(1000, Math.ceil(Math.max(p50, p95) * 4));

  return {
    port: Math.trunc(toNumber(env.MOCK_GATEWAY_PORT, 9099)),
    host:
      typeof env.MOCK_GATEWAY_HOST === 'string' && env.MOCK_GATEWAY_HOST
        ? env.MOCK_GATEWAY_HOST
        : '127.0.0.1',
    latency: {
      p50,
      p95,
      max: nonNegative(env.MOCK_LATENCY_MAX_MS, maxDefault),
      seed: env.MOCK_LATENCY_SEED || 'mock-latency',
    },
    fault: {
      rate: clamp(toNumber(env.MOCK_FAULT_RATE, 0.03), 0, 1),
      seed: env.MOCK_FAULT_SEED || '42',
    },
    timeout: {
      min: nonNegative(env.MOCK_TIMEOUT_MIN_MS, 2000),
      max: nonNegative(env.MOCK_TIMEOUT_MAX_MS, 5000),
    },
    duplicate: {
      min: nonNegative(env.MOCK_DUPLICATE_DELAY_MIN_MS, 500),
      max: nonNegative(env.MOCK_DUPLICATE_DELAY_MAX_MS, 1500),
    },
    webhookSecret: env.MOCK_WEBHOOK_SECRET || 'mock-gateway-secret',
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeConfig(base, extra) {
  if (!isPlainObject(extra)) return base;
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    out[key] =
      isPlainObject(value) && isPlainObject(base[key])
        ? mergeConfig(base[key], value)
        : value;
  }
  return out;
}

module.exports = { loadConfig, mergeConfig, clamp };
