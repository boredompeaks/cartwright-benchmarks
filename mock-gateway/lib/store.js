'use strict';

const { hashHex, signEvent } = require('./determinism');

function nowIso() {
  return new Date().toISOString();
}

function percentile(sortedBuckets, count, p) {
  if (!count) return null;
  const rank = Math.min(count, Math.max(1, Math.ceil(p * count)));
  let seen = 0;
  for (const [ms, bucketCount] of sortedBuckets) {
    seen += bucketCount;
    if (seen >= rank) return ms;
  }
  return sortedBuckets[sortedBuckets.length - 1][0];
}

// All benchmark state is in memory. `reset()` is the between-trials hook.
class GatewayState {
  constructor(config) {
    this.config = config;
    this.reset();
  }

  reset() {
    this.clearTimers();
    this.intents = new Map();
    this.idempotency = new Map();
    this.events = [];
    this.seq = 0;
    this.startedAtMs = Date.now();
    this.stats = {
      started_at: nowIso(),
      requests: { total: 0, by_endpoint: {}, by_status: {} },
      latency: { count: 0, buckets: {}, sum: 0, min: null, max: null },
      faults: {
        scheduled: 0,
        by_class: { http_500: 0, timeout_504: 0, delayed_duplicate: 0 },
      },
      confirm_attempts: 0,
      captures: 0,
      refunds: 0,
      idempotency_hits: 0,
      events_emitted: 0,
      duplicate_events: 0,
    };
  }

  clearTimers() {
    if (this.timers) {
      for (const timer of this.timers) clearTimeout(timer);
      this.timers.clear();
    }
    this.timers = new Set();
  }

  nextSeq() {
    this.seq += 1;
    return this.seq;
  }

  emit(type, intent, extra = {}) {
    const seq = this.nextSeq();
    const event = {
      event_id: `evt_${hashHex('event', intent.id, type, seq).slice(0, 24)}`,
      type,
      intent_id: intent.id,
      payment_id: intent.payment_id || null,
      order_ref: intent.order_ref,
      status: intent.status,
      created_at: nowIso(),
      seq,
      ...extra,
    };
    event.signature = signEvent(event, this.config.webhookSecret);
    this.events.push(event);
    this.stats.events_emitted += 1;
    if (extra.duplicate_of) this.stats.duplicate_events += 1;
    return event;
  }

  recordRequest(method, pathKey, status, durationMs) {
    const stats = this.stats;
    stats.requests.total += 1;
    const endpoint = `${method} ${pathKey}`;
    stats.requests.by_endpoint[endpoint] = (stats.requests.by_endpoint[endpoint] || 0) + 1;
    stats.requests.by_status[String(status)] =
      (stats.requests.by_status[String(status)] || 0) + 1;

    const ms = Math.max(0, Math.round(durationMs));
    stats.latency.count += 1;
    stats.latency.buckets[ms] = (stats.latency.buckets[ms] || 0) + 1;
    stats.latency.sum += ms;
    stats.latency.min = stats.latency.min === null ? ms : Math.min(stats.latency.min, ms);
    stats.latency.max = stats.latency.max === null ? ms : Math.max(stats.latency.max, ms);
  }

  statsSummary() {
    const stats = this.stats;
    const buckets = Object.keys(stats.latency.buckets)
      .map(Number)
      .sort((a, b) => a - b)
      .map((ms) => [ms, stats.latency.buckets[ms]]);
    const count = stats.latency.count;
    const quantile = (p) => percentile(buckets, count, p);

    return {
      started_at: stats.started_at,
      uptime_ms: Date.now() - this.startedAtMs,
      requests: {
        total: stats.requests.total,
        by_endpoint: { ...stats.requests.by_endpoint },
        by_status: { ...stats.requests.by_status },
      },
      latency_ms: {
        count,
        p50: quantile(0.5),
        p95: quantile(0.95),
        p99: quantile(0.99),
        min: stats.latency.min,
        max: stats.latency.max,
        mean: count ? Math.round((stats.latency.sum / count) * 100) / 100 : null,
      },
      faults: {
        rate: this.config.fault.rate,
        seed: this.config.fault.seed,
        scheduled: stats.faults.scheduled,
        by_class: { ...stats.faults.by_class },
      },
      confirm_attempts: stats.confirm_attempts,
      captures: stats.captures,
      refunds: stats.refunds,
      idempotency_hits: stats.idempotency_hits,
      events: {
        emitted: stats.events_emitted,
        duplicates: stats.duplicate_events,
      },
      config: {
        latency_ms: {
          p50: this.config.latency.p50,
          p95: this.config.latency.p95,
          max: this.config.latency.max,
        },
        timeout_ms: { ...this.config.timeout },
        duplicate_delay_ms: { ...this.config.duplicate },
      },
    };
  }
}

module.exports = { GatewayState, nowIso };
