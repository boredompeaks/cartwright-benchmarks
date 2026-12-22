'use strict';

const crypto = require('node:crypto');

// z-score of the 95th percentile of a standard normal distribution.
const Z95 = 1.6448536269514722;
const FAULT_CLASSES = ['http_500', 'timeout_504', 'delayed_duplicate'];

function hashBuffer(...parts) {
  return crypto
    .createHash('sha256')
    .update(parts.map((p) => String(p)).join('\u0000'))
    .digest();
}

// Uniform number in [0, 1) from a stable hash of the inputs.
function hashUnit(...parts) {
  return hashBuffer(...parts).readUIntBE(0, 6) / 2 ** 48;
}

function hashHex(...parts) {
  return hashBuffer(...parts).toString('hex');
}

// Lognormal sample with median = p50 and 95th percentile = p95, deterministically
// derived from `key`. The result is always clamped to `max`.
function sampleLatencyMs(key, latency = {}, seed = 'mock-latency') {
  const p50 = Math.max(0, Number(latency.p50) || 0);
  const p95 = Math.max(0, Number(latency.p95) || 0);
  if (p50 <= 0 || p95 <= 0) return 0;

  const median = Math.max(p50, 1);
  const tail = Math.max(p95, median);
  const max =
    latency.max === undefined || latency.max === null
      ? Math.max(1000, Math.ceil(tail * 4))
      : Math.max(0, Number(latency.max) || 0);
  if (max <= 0) return 0;

  const u1 = Math.min(Math.max(hashUnit(seed, key, 'u1'), 1e-12), 1 - 1e-12);
  const u2 = hashUnit(seed, key, 'u2');
  // Box-Muller -> standard normal.
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  const sigma = Math.log(tail / median) / Z95;
  const ms = Math.exp(Math.log(median) + sigma * z);
  return Math.min(Math.round(ms), max);
}

// Deterministic fault schedule. The same order_ref + attempt always yields the
// same class (or no fault) for a given seed and rate.
function faultFor(orderRef, attempt, fault = {}) {
  const rate = Math.min(1, Math.max(0, Number(fault.rate) || 0));
  if (rate <= 0) return null;
  const seed = fault.seed === undefined ? '42' : String(fault.seed);
  const unit = hashUnit(seed, 'fault', orderRef, attempt);
  if (unit >= rate) return null;
  const pick = hashUnit(seed, 'class', orderRef, attempt);
  return FAULT_CLASSES[Math.floor(pick * FAULT_CLASSES.length) % FAULT_CLASSES.length];
}

function timeoutDelayMs(orderRef, attempt, timeout = {}, seed = '42') {
  const min = Math.max(0, Number(timeout.min) || 0);
  const max = Math.max(min, Number(timeout.max) || 0);
  if (max === 0) return 0;
  const unit = hashUnit(seed, 'timeout', orderRef, attempt);
  return Math.round(min + unit * (max - min));
}

function duplicateDelayMs(orderRef, attempt, duplicate = {}, seed = '42') {
  const min = Math.max(0, Number(duplicate.min) || 0);
  const max = Math.max(min, Number(duplicate.max) || 0);
  if (max === 0) return 0;
  const unit = hashUnit(seed, 'duplicate', orderRef, attempt);
  return Math.round(min + unit * (max - min));
}

// JSON with object keys sorted recursively and no insignificant whitespace.
function canonicalJson(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (type === 'string' || type === 'boolean') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item === undefined ? null : item)).join(',') + ']';
  }
  if (type === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return (
      '{' +
      keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') +
      '}'
    );
  }
  return 'null';
}

// HMAC-SHA256 over the canonical JSON of the event without its signature field.
function signEvent(event, secret) {
  const { signature, ...payload } = event;
  return crypto
    .createHmac('sha256', secret)
    .update(canonicalJson(payload))
    .digest('hex');
}

module.exports = {
  FAULT_CLASSES,
  hashUnit,
  hashHex,
  sampleLatencyMs,
  faultFor,
  timeoutDelayMs,
  duplicateDelayMs,
  canonicalJson,
  signEvent,
};
