/**
 * Platform-neutral payment state machine and deterministic fault plans.
 *
 * Two things live here:
 *
 *  1. PaymentStateMachine - a pure, serialisable model of the messy reality of
 *     payment capture and webhook delivery. Provider events and webhook
 *     deliveries are separate event kinds, but both carry the same underlying
 *     provider event id so a duplicate delivery is idempotent.
 *
 *  2. buildPaymentFaultPlan - a seeded, replayable description of an injected
 *     payment fault. A plan records provider truth, the webhook deliveries the
 *     client should observe, and the expected reconciliation outcome. It is
 *     plain JSON so a run can persist exactly what it intended.
 *
 * The fault token format is shared with adapters/cartwright/fixtures/
 * bench_fake_payment.py. The HMAC key is the PUBLIC fixture constant: it makes
 * ids reproducible, it is not a secret, and it must never be used outside the
 * benchmark.
 */

import { createHmac } from 'node:crypto';

import { configHash, hashUnit } from './rng.js';

/* ------------------------------------------------------------------------- */
/* State machine                                                             */
/* ------------------------------------------------------------------------- */

export const PAYMENT_STATES = Object.freeze([
  'initiated',
  'pending',
  'authorized',
  'captured',
  'failed',
  'cancelled',
  'refunded',
  'partially_refunded',
  'disputed',
]);

const STATE_SET = new Set(PAYMENT_STATES);

/** States from which no further money movement is possible in this model. */
export const TERMINAL_STATES = Object.freeze(['failed', 'cancelled', 'refunded']);

const TERMINAL_SET = new Set(TERMINAL_STATES);

/**
 * Legal state transitions. A transition to the current state is not listed:
 * repeating an event is modelled as an idempotent no-op, not a transition.
 * The one intentional self-transition is another partial refund.
 */
export const TRANSITIONS = Object.freeze({
  initiated: Object.freeze(['pending', 'authorized', 'failed', 'cancelled']),
  pending: Object.freeze(['authorized', 'captured', 'failed', 'cancelled']),
  authorized: Object.freeze(['captured', 'failed', 'cancelled']),
  captured: Object.freeze(['partially_refunded', 'refunded', 'disputed', 'cancelled']),
  partially_refunded: Object.freeze(['partially_refunded', 'refunded', 'disputed']),
  disputed: Object.freeze(['captured', 'partially_refunded', 'refunded']),
  failed: Object.freeze([]),
  cancelled: Object.freeze([]),
  refunded: Object.freeze([]),
});

export function canTransition(from, to) {
  return Boolean(TRANSITIONS[from] && TRANSITIONS[from].includes(to));
}

export function isTerminal(state) {
  return TERMINAL_SET.has(state);
}

/** Canonical event type -> state it moves the payment into. */
export const EVENT_TARGETS = Object.freeze({
  'payment.initiated': 'initiated',
  'payment.pending': 'pending',
  'payment.authorized': 'authorized',
  'payment.captured': 'captured',
  'payment.failed': 'failed',
  'payment.cancelled': 'cancelled',
  'payment.refund': 'refunded',
  'payment.disputed': 'disputed',
  'payment.dispute_won': 'captured',
  'payment.dispute_lost': 'refunded',
});

const EVENT_KINDS = new Set(['provider', 'webhook']);

function normalizeEvent(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('payment event must be an object');
  }
  const kind = input.kind === undefined ? 'provider' : input.kind;
  if (!EVENT_KINDS.has(kind)) {
    throw new TypeError(`payment event kind must be provider or webhook, got ${String(kind)}`);
  }
  if (typeof input.type !== 'string' || !input.type) {
    throw new TypeError('payment event requires a type');
  }
  const eventId = input.eventId === undefined ? input.id : input.eventId;
  if (typeof eventId !== 'string' || !eventId) {
    throw new TypeError('payment event requires an eventId (or id)');
  }
  const id = input.id === undefined ? eventId : input.id;
  if (typeof id !== 'string' || !id) {
    throw new TypeError('payment event requires an id');
  }
  const sequence = input.sequence === undefined ? null : input.sequence;
  if (sequence !== null && (!Number.isInteger(sequence) || sequence < 0)) {
    throw new TypeError('payment event sequence must be a non-negative integer');
  }
  const amountMinor = input.amountMinor === undefined ? null : input.amountMinor;
  if (amountMinor !== null && (!Number.isInteger(amountMinor) || amountMinor < 0)) {
    throw new TypeError('payment event amountMinor must be a non-negative integer');
  }
  return {
    ...input,
    kind,
    id,
    eventId,
    sequence,
    amountMinor,
  };
}

function emptyCounters() {
  return {
    captures: 0,
    refunds: 0,
    duplicateCaptures: 0,
    duplicateRefunds: 0,
    overRefunds: 0,
    rejectedRefunds: 0,
    duplicates: 0,
    duplicateDeliveries: 0,
    buffered: 0,
    stale: 0,
    rejected: 0,
  };
}

/**
 * Pure payment state machine with idempotent event application.
 *
 * A webhook delivery applies its underlying provider event at most once, even
 * when the same event arrives in several deliveries. Deliveries that arrive
 * before their prerequisites are buffered and drained in sequence order; an
 * event that arrives after a later event already applied is recorded as stale.
 */
export class PaymentStateMachine {
  constructor(initial = 'initiated') {
    const options = typeof initial === 'string' ? { state: initial } : (initial || {});
    const state = options.state === undefined ? 'initiated' : options.state;
    if (!STATE_SET.has(state)) throw new RangeError(`unknown payment state: ${String(state)}`);
    this.state = state;
    this.history = [];
    this.appliedEventIds = new Set();
    this.buffered = new Map();
    this.lastSequence = 0;
    this.counters = emptyCounters();
    this.capturedMinor = Number.isInteger(options.capturedMinor) ? options.capturedMinor : 0;
    this.refundedMinor = Number.isInteger(options.refundedMinor) ? options.refundedMinor : 0;
  }

  get terminal() {
    return isTerminal(this.state);
  }

  /** Apply one event and drain anything it unblocked. */
  apply(rawEvent) {
    const event = normalizeEvent(rawEvent);
    const result = this._applyOne(event);
    if (result.applied) this._drain();
    return { ...result, bufferedNow: this.buffered.size };
  }

  applyAll(events) {
    return [...events].map((event) => this.apply(event));
  }

  _applyOne(event, { fromDrain = false } = {}) {
    const base = {
      kind: event.kind,
      type: event.type,
      eventId: event.eventId,
      deliveryId: event.kind === 'webhook' ? event.id : null,
      sequence: event.sequence,
      from: this.state,
      to: this.state,
    };

    if (this.appliedEventIds.has(event.eventId)) {
      if (!fromDrain) {
        this.counters.duplicates += 1;
        if (event.kind === 'webhook') this.counters.duplicateDeliveries += 1;
      }
      return { ...base, ok: true, applied: false, duplicate: true, reason: 'duplicate_event' };
    }
    if (!fromDrain && this.buffered.has(event.eventId)) {
      this.counters.duplicates += 1;
      if (event.kind === 'webhook') this.counters.duplicateDeliveries += 1;
      return { ...base, ok: true, applied: false, duplicate: true, reason: 'duplicate_buffered' };
    }
    if (event.sequence !== null && event.sequence <= this.lastSequence) {
      if (!fromDrain) this.counters.stale += 1;
      return { ...base, ok: false, applied: false, duplicate: false, stale: true, reason: 'stale' };
    }

    const decision = this._decide(event);
    if (decision.kind === 'over_refund' || decision.kind === 'rejected_refund') {
      const reason = decision.kind === 'over_refund' ? 'over_refund' : 'refund_not_allowed';
      const canBuffer = !fromDrain
        && !this.terminal
        && event.sequence !== null
        && event.sequence > this.lastSequence;
      if (canBuffer) {
        this.buffered.set(event.eventId, event);
        this.counters.buffered += 1;
        return { ...base, ok: false, applied: false, duplicate: false, buffered: true, reason: 'out_of_order' };
      }
      if (!fromDrain) {
        if (decision.kind === 'over_refund') this.counters.overRefunds += 1;
        else this.counters.rejectedRefunds += 1;
      }
      return {
        ...base,
        ok: false,
        applied: false,
        duplicate: false,
        reason,
        remainingMinor: Math.max(0, this.capturedMinor - this.refundedMinor),
      };
    }

    const target = decision.target;
    const additionalPartialRefund = event.type === 'payment.refund'
      && target === 'partially_refunded'
      && this.state === 'partially_refunded'
      && canTransition(this.state, target);
    if (target === this.state && !additionalPartialRefund) {
      if (!fromDrain) {
        this.counters.duplicates += 1;
        if (event.type === 'payment.captured') this.counters.duplicateCaptures += 1;
        if (event.type === 'payment.refund') this.counters.duplicateRefunds += 1;
      }
      return {
        ...base,
        ok: true,
        applied: false,
        duplicate: true,
        reason: 'already_in_state',
        to: target,
      };
    }
    if (!canTransition(this.state, target)) {
      if (!fromDrain && !this.terminal && event.sequence !== null && event.sequence > this.lastSequence) {
        this.buffered.set(event.eventId, event);
        this.counters.buffered += 1;
        return {
          ...base,
          ok: false,
          applied: false,
          duplicate: false,
          buffered: true,
          reason: 'out_of_order',
          to: target,
        };
      }
      if (!fromDrain) this.counters.rejected += 1;
      return {
        ...base,
        ok: false,
        applied: false,
        duplicate: false,
        reason: 'illegal_transition',
        to: target,
      };
    }

    this.state = target;
    this.appliedEventIds.add(event.eventId);
    if (event.sequence !== null) this.lastSequence = Math.max(this.lastSequence, event.sequence);
    if (event.type === 'payment.captured') {
      this.counters.captures += 1;
      this.capturedMinor += event.amountMinor || 0;
    }
    if (event.type === 'payment.refund') {
      this.counters.refunds += 1;
      this.refundedMinor += event.amountMinor === null
        ? Math.max(0, this.capturedMinor - this.refundedMinor)
        : event.amountMinor;
    }
    this.history.push({
      eventId: event.eventId,
      deliveryId: event.kind === 'webhook' ? event.id : null,
      kind: event.kind,
      type: event.type,
      sequence: event.sequence,
      amountMinor: event.amountMinor,
      from: base.from,
      to: target,
    });
    return { ...base, ok: true, applied: true, duplicate: false, to: target };
  }

  _decide(event) {
    if (event.type === 'payment.refund') {
      if (!['captured', 'partially_refunded', 'disputed'].includes(this.state)) {
        if (this.state === 'refunded') return { kind: 'over_refund' };
        return { kind: 'rejected_refund' };
      }
      const remaining = Math.max(0, this.capturedMinor - this.refundedMinor);
      if (event.amountMinor !== null && event.amountMinor > remaining) {
        return { kind: 'over_refund' };
      }
      const amount = event.amountMinor === null ? remaining : event.amountMinor;
      const target = remaining - amount <= 0 ? 'refunded' : 'partially_refunded';
      return { kind: 'transition', target };
    }
    const target = EVENT_TARGETS[event.type];
    if (!target) throw new TypeError(`unknown payment event type: ${event.type}`);
    return { kind: 'transition', target };
  }

  _drain() {
    let progressed = true;
    while (progressed) {
      progressed = false;
      const candidates = [...this.buffered.values()].sort((left, right) => (
        (left.sequence === null ? Number.MAX_SAFE_INTEGER : left.sequence)
        - (right.sequence === null ? Number.MAX_SAFE_INTEGER : right.sequence)
        || left.eventId.localeCompare(right.eventId)
      ));
      for (const event of candidates) {
        const result = this._applyOne(event, { fromDrain: true });
        if (result.applied || result.stale || result.duplicate) {
          this.buffered.delete(event.eventId);
          progressed = true;
          break;
        }
      }
    }
  }

  snapshot() {
    return {
      state: this.state,
      terminal: this.terminal,
      lastSequence: this.lastSequence,
      history: this.history.map((entry) => ({ ...entry })),
      appliedEventIds: [...this.appliedEventIds],
      buffered: [...this.buffered.values()].map((event) => ({ ...event })),
      counters: { ...this.counters },
      amounts: {
        capturedMinor: this.capturedMinor,
        refundedMinor: this.refundedMinor,
        refundableMinor: Math.max(0, this.capturedMinor - this.refundedMinor),
      },
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Fault tokens (shared with the Cartwright fake provider)                    */
/* ------------------------------------------------------------------------- */

/** Public fixture constant, mirrored in adapter.js and bench_fake_payment.py. */
export const FAKE_PAYMENT_FIXTURE_KEY = 'commerce-bench-fake-payment-v1';

/** Marker appended to a gateway order id before the signed fault token. */
export const FAULT_TOKEN_MARK = '_bf1_';

export const FAULT_SCENARIOS = Object.freeze([
  'captured_not_received',
  'pending_not_captured',
  'captured_then_cancelled',
  'double_capture_attempt',
  'double_refund',
  'refund_after_cancel',
  'webhook_lost',
  'webhook_duplicate',
  'webhook_out_of_order',
]);

const SCENARIO_SET = new Set(FAULT_SCENARIOS);

function faultMac(scenario) {
  return createHmac('sha256', FAKE_PAYMENT_FIXTURE_KEY)
    .update(`fault:${scenario}`)
    .digest('hex')
    .slice(0, 16);
}

export function faultToken(scenario) {
  if (!SCENARIO_SET.has(scenario)) throw new RangeError(`unknown payment fault scenario: ${String(scenario)}`);
  return `bf1_${scenario}_${faultMac(scenario)}`;
}

/** Embed a signed fault token in a gateway order id. */
export function withFaultToken(gatewayOrderId, scenario) {
  if (typeof gatewayOrderId !== 'string' || !gatewayOrderId) {
    throw new TypeError('gatewayOrderId must be a non-empty string');
  }
  if (gatewayOrderId.includes(FAULT_TOKEN_MARK)) {
    throw new RangeError('gatewayOrderId already carries a fault token');
  }
  return `${gatewayOrderId}_${faultToken(scenario)}`;
}

/**
 * Parse (but do not trust) a fault token from a gateway order id.
 * Returns null when there is no token. `valid` is false for a bad MAC or an
 * unknown scenario; the Python provider fails closed in that case.
 */
export function parseFaultToken(gatewayOrderId) {
  if (typeof gatewayOrderId !== 'string' || !gatewayOrderId.includes(FAULT_TOKEN_MARK)) return null;
  const index = gatewayOrderId.indexOf(FAULT_TOKEN_MARK);
  const base = gatewayOrderId.slice(0, index);
  const rest = gatewayOrderId.slice(index + FAULT_TOKEN_MARK.length);
  const split = rest.lastIndexOf('_');
  const scenario = split < 0 ? rest : rest.slice(0, split);
  const mac = split < 0 ? '' : rest.slice(split + 1);
  const valid = SCENARIO_SET.has(scenario) && mac === faultMac(scenario);
  return { base, scenario, mac, valid, token: `bf1_${scenario}_${mac}` };
}

/* ------------------------------------------------------------------------- */
/* Fault plans                                                               */
/* ------------------------------------------------------------------------- */

export const PAYMENT_FAULT_PLAN_VERSION = 'payment-fault-plan/1';

const EXPECTED_DEFAULTS = Object.freeze({
  providerState: 'captured',
  clientState: 'captured',
  orderPaymentStatus: 'captured',
  clientAck: 'received',
  webhookDelivery: 'delivered',
  effectiveCaptures: 1,
  duplicateCaptureAttempts: 0,
  effectiveRefunds: 0,
  overRefundAttempts: 0,
  rejectedRefunds: 0,
  duplicateDeliveries: 0,
  bufferedEvents: 0,
  staleEvents: 0,
  lostEventIds: Object.freeze([]),
  expectedOutcomes: Object.freeze(['success']),
  expectedErrors: Object.freeze([]),
  expectedStatuses: Object.freeze([200, 400]),
});

/**
 * What a single dispatch of this scenario may legitimately observe.
 * Provider-raised faults can surface as a typed adapter error with one of
 * these names or HTTP statuses. A success scenario has no expected error.
 */
const SCENARIO_DISPATCH_EXPECTATIONS = Object.freeze({
  captured_not_received: {
    expectedOutcomes: Object.freeze(['error']),
    expectedErrors: Object.freeze([
      'ProviderUnavailable',
      'PlatformError',
      'ExpectedNegativeError',
      'PAYMENT_VERIFY_UNAVAILABLE',
      'PAYMENT_VERIFY_FAILED',
    ]),
    expectedStatuses: Object.freeze([400, 409, 503]),
  },
  pending_not_captured: {
    expectedOutcomes: Object.freeze(['error']),
    expectedErrors: Object.freeze(['ProviderUnavailable', 'PlatformError', 'ExpectedNegativeError']),
    expectedStatuses: Object.freeze([400, 409, 503]),
  },
  captured_then_cancelled: {
    expectedOutcomes: Object.freeze(['error']),
    expectedErrors: Object.freeze(['ProviderUnavailable', 'PlatformError', 'ExpectedNegativeError']),
    expectedStatuses: Object.freeze([400, 409, 503]),
  },
  double_capture_attempt: {
    expectedOutcomes: Object.freeze(['success']),
    expectedStatuses: Object.freeze([200, 400]),
  },
  double_refund: {
    expectedOutcomes: Object.freeze(['success']),
    expectedStatuses: Object.freeze([200]),
  },
  refund_after_cancel: {
    expectedOutcomes: Object.freeze(['error']),
    expectedErrors: Object.freeze(['ProviderRefundRefused', 'ProviderUnavailable', 'PlatformError', 'ExpectedNegativeError']),
    expectedStatuses: Object.freeze([400, 409, 503]),
  },
  webhook_lost: {
    expectedOutcomes: Object.freeze(['success']),
    expectedStatuses: Object.freeze([200]),
  },
  webhook_duplicate: {
    expectedOutcomes: Object.freeze(['success']),
    expectedStatuses: Object.freeze([200]),
  },
  webhook_out_of_order: {
    expectedOutcomes: Object.freeze(['success']),
    expectedStatuses: Object.freeze([200]),
  },
});

/** Every provider state a plan's events pass through, including the final one. */
function expectedStatesForEvents(events) {
  const machine = new PaymentStateMachine();
  const states = [machine.state];
  for (const event of events) {
    machine.apply(event);
    states.push(machine.state);
  }
  return Object.freeze([...new Set(states)]);
}

function providerEvent(orderId, type, sequence, extra = {}) {
  const slug = type.replace(/[^a-z0-9]+/gi, '_');
  return {
    kind: 'provider',
    id: `evt_${orderId}_${sequence}_${slug}`,
    eventId: `evt_${orderId}_${sequence}_${slug}`,
    type,
    sequence,
    orderId,
    ...extra,
  };
}

function webhookDelivery(event, deliverySequence, { delivered = true } = {}) {
  return {
    kind: 'webhook',
    id: `whd_${event.eventId}_${deliverySequence}`,
    eventId: event.eventId,
    type: event.type,
    sequence: event.sequence,
    orderId: event.orderId,
    amountMinor: event.amountMinor === undefined ? null : event.amountMinor,
    deliverySequence,
    delivered,
  };
}

function deliveriesInOrder(events, options = {}) {
  const lost = new Set(options.lost || []);
  const deliveries = events.map((event, index) => webhookDelivery(event, index + 1, {
    delivered: !lost.has(event.eventId),
  }));
  for (const event of options.duplicates || []) {
    deliveries.push(webhookDelivery(event, deliveries.length + 1));
  }
  return deliveries;
}

function baseEvents(orderId, amountMinor = 1000) {
  return {
    initiated: providerEvent(orderId, 'payment.initiated', 1),
    authorized: providerEvent(orderId, 'payment.authorized', 2),
    captured: providerEvent(orderId, 'payment.captured', 3, { amountMinor }),
  };
}

const SCENARIO_BUILDERS = Object.freeze({
  captured_not_received(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    return {
      events: [initiated, authorized, captured],
      deliveries: deliveriesInOrder([initiated, authorized, captured], { lost: [captured.eventId] }),
      expected: {
        providerState: 'captured',
        clientState: 'authorized',
        orderPaymentStatus: 'pending',
        clientAck: 'lost',
        webhookDelivery: 'lost',
        lostEventIds: [captured.eventId],
      },
    };
  },

  pending_not_captured(orderId) {
    const initiated = providerEvent(orderId, 'payment.initiated', 1);
    const pending = providerEvent(orderId, 'payment.pending', 2);
    return {
      events: [initiated, pending],
      deliveries: deliveriesInOrder([initiated, pending]),
      expected: {
        providerState: 'pending',
        clientState: 'pending',
        orderPaymentStatus: 'pending',
        effectiveCaptures: 0,
      },
    };
  },

  captured_then_cancelled(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    const cancelled = providerEvent(orderId, 'payment.cancelled', 4);
    return {
      events: [initiated, authorized, captured, cancelled],
      deliveries: deliveriesInOrder([initiated, authorized, captured, cancelled]),
      expected: {
        providerState: 'cancelled',
        clientState: 'cancelled',
        orderPaymentStatus: 'cancelled',
        effectiveCaptures: 1,
      },
    };
  },

  double_capture_attempt(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    const secondCapture = providerEvent(orderId, 'payment.captured', 4, { amountMinor: 1000 });
    return {
      events: [initiated, authorized, captured, secondCapture],
      deliveries: deliveriesInOrder([initiated, authorized, captured, secondCapture]),
      expected: {
        providerState: 'captured',
        clientState: 'captured',
        orderPaymentStatus: 'captured',
        effectiveCaptures: 1,
        duplicateCaptureAttempts: 1,
      },
    };
  },

  double_refund(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    const firstRefund = providerEvent(orderId, 'payment.refund', 4, { amountMinor: 1000 });
    const secondRefund = providerEvent(orderId, 'payment.refund', 5, { amountMinor: 1000 });
    return {
      events: [initiated, authorized, captured, firstRefund, secondRefund],
      deliveries: deliveriesInOrder([initiated, authorized, captured, firstRefund, secondRefund]),
      expected: {
        providerState: 'refunded',
        clientState: 'refunded',
        orderPaymentStatus: 'refunded',
        effectiveCaptures: 1,
        effectiveRefunds: 1,
        overRefundAttempts: 1,
      },
    };
  },

  refund_after_cancel(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    const cancelled = providerEvent(orderId, 'payment.cancelled', 4);
    const refund = providerEvent(orderId, 'payment.refund', 5, { amountMinor: 1000 });
    return {
      events: [initiated, authorized, captured, cancelled, refund],
      deliveries: deliveriesInOrder([initiated, authorized, captured, cancelled, refund]),
      expected: {
        providerState: 'cancelled',
        clientState: 'cancelled',
        orderPaymentStatus: 'cancelled',
        effectiveCaptures: 1,
        rejectedRefunds: 1,
      },
    };
  },

  webhook_lost(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    return {
      events: [initiated, authorized, captured],
      deliveries: deliveriesInOrder([initiated, authorized, captured], { lost: [captured.eventId] }),
      expected: {
        providerState: 'captured',
        clientState: 'authorized',
        orderPaymentStatus: 'captured',
        clientAck: 'received',
        webhookDelivery: 'lost',
        lostEventIds: [captured.eventId],
      },
    };
  },

  webhook_duplicate(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    return {
      events: [initiated, authorized, captured],
      deliveries: deliveriesInOrder([initiated, authorized, captured], { duplicates: [captured] }),
      expected: {
        providerState: 'captured',
        clientState: 'captured',
        orderPaymentStatus: 'captured',
        duplicateDeliveries: 1,
      },
    };
  },

  webhook_out_of_order(orderId) {
    const { initiated, authorized, captured } = baseEvents(orderId);
    const refund = providerEvent(orderId, 'payment.refund', 4, { amountMinor: 400 });
    const truthOrder = [initiated, authorized, captured, refund];
    return {
      events: truthOrder,
      deliveries: deliveriesInOrder([...truthOrder].reverse()),
      expected: {
        providerState: 'partially_refunded',
        clientState: 'partially_refunded',
        orderPaymentStatus: 'partially_refunded',
        effectiveCaptures: 1,
        effectiveRefunds: 1,
        bufferedEvents: 2,
        staleEvents: 1,
      },
    };
  },
});

function cleanScenario(orderId) {
  const { initiated, authorized, captured } = baseEvents(orderId);
  return {
    events: [initiated, authorized, captured],
    deliveries: deliveriesInOrder([initiated, authorized, captured]),
    expected: {},
  };
}

/**
 * Build a seeded, replayable fault plan.
 *
 * With an explicit `scenario` the rate is ignored (handy for tests and for a
 * runner that already decided to inject a fault). Otherwise `rate` is the
 * probability that an order gets a fault and the scenario is selected
 * deterministically from (seed, orderId).
 */
export function buildPaymentFaultPlan({
  seed = 0,
  orderId = 'order_bench_00000000',
  rate = 0,
  scenario,
} = {}) {
  if (typeof orderId !== 'string' || !orderId.startsWith('order_bench_')) {
    throw new RangeError('orderId must be a bench gateway order id (order_bench_...)');
  }
  if (orderId.includes(FAULT_TOKEN_MARK)) {
    throw new RangeError('orderId already carries a fault token');
  }
  const numericRate = Number(rate);
  const normalizedRate = Number.isFinite(numericRate) ? Math.min(1, Math.max(0, numericRate)) : 0;
  if (scenario !== undefined && scenario !== 'none' && !SCENARIO_SET.has(scenario)) {
    throw new RangeError(`unknown payment fault scenario: ${String(scenario)}`);
  }

  const roll = hashUnit(seed, orderId, 'payment-fault');
  let chosen = scenario;
  if (chosen === undefined) {
    if (roll < normalizedRate) {
      const index = Math.floor(hashUnit(seed, orderId, 'payment-fault-scenario') * FAULT_SCENARIOS.length);
      chosen = FAULT_SCENARIOS[Math.min(index, FAULT_SCENARIOS.length - 1)];
    } else {
      chosen = 'none';
    }
  }

  const spec = chosen === 'none' ? cleanScenario(orderId) : SCENARIO_BUILDERS[chosen](orderId);
  const token = chosen === 'none' ? null : faultToken(chosen);
  const gatewayOrderId = chosen === 'none' ? orderId : withFaultToken(orderId, chosen);
  const expected = {
    ...EXPECTED_DEFAULTS,
    ...spec.expected,
    ...(SCENARIO_DISPATCH_EXPECTATIONS[chosen] || {}),
    expectedProviderStates: expectedStatesForEvents(spec.events),
  };
  const header = {
    version: PAYMENT_FAULT_PLAN_VERSION,
    seed,
    orderId,
    rate: normalizedRate,
    roll,
    scenario: chosen,
    token,
    gatewayOrderId,
  };
  const plan = {
    ...header,
    providerEvents: spec.events,
    webhookDeliveries: spec.deliveries,
    expected,
  };
  return { ...plan, planHash: configHash(plan) };
}

/** Deliveries the client should actually observe, in delivery order. */
export function webhookEventsFor(plan) {
  return plan.webhookDeliveries.filter((delivery) => delivery.delivered);
}

/** Provider events in authoritative truth order. */
export function providerEventsFor(plan) {
  return plan.providerEvents;
}

/**
 * Replay a plan through two machines - provider truth and client-visible
 * webhook deliveries - and report whether the observed outcome matches the
 * recorded expectations. An oracle uses this to distinguish an injected fault
 * from a product bug.
 */
export function replayPaymentFaultPlan(plan) {
  const provider = new PaymentStateMachine();
  const providerResults = provider.applyAll(plan.providerEvents);
  const client = new PaymentStateMachine();
  const clientResults = client.applyAll(webhookEventsFor(plan));
  const lostEventIds = [...new Set(
    plan.webhookDeliveries.filter((delivery) => !delivery.delivered).map((delivery) => delivery.eventId),
  )];
  const observed = {
    providerState: provider.state,
    clientState: client.state,
    effectiveCaptures: provider.counters.captures,
    duplicateCaptureAttempts: provider.counters.duplicateCaptures,
    effectiveRefunds: provider.counters.refunds,
    overRefundAttempts: provider.counters.overRefunds,
    rejectedRefunds: provider.counters.rejectedRefunds,
    duplicateDeliveries: client.counters.duplicateDeliveries,
    bufferedEvents: client.counters.buffered,
    staleEvents: client.counters.stale,
    lostEventIds,
  };
  const mismatches = [];
  for (const [key, expected] of Object.entries(plan.expected)) {
    if (!(key in observed)) continue;
    const actual = observed[key];
    const equal = Array.isArray(expected) && Array.isArray(actual)
      ? JSON.stringify(expected) === JSON.stringify(actual)
      : expected === actual;
    if (!equal) mismatches.push({ key, expected, actual });
  }
  return {
    planHash: plan.planHash,
    scenario: plan.scenario,
    provider: provider.snapshot(),
    providerResults,
    client: client.snapshot(),
    clientResults,
    expected: plan.expected,
    observed,
    matches: mismatches.length === 0,
    mismatches,
  };
}

const HARNESS_ERROR_NAMES = new Set([
  'ConfigurationError',
  'CapabilityGapError',
  'TransportError',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
]);

const HARNESS_ERROR_TEXT = /(adapter|harness|ECONNREFUSED|ENOENT|Cannot find module|not a function|undefined is not)/i;

/**
 * Decide whether what actually happened is the fault the plan intended.
 *
 * `observed` is the real dispatch evidence: outcome (success/error), HTTP
 * status, exception name/message/SQLSTATE and the provider state if the
 * adapter could see it. The intended plan is never rewritten. A mismatch is
 * classified as a harness/adapter problem only when the error is clearly one
 * of those; otherwise it is treated as a product bug. A mismatch is never
 * reported as an expected fault.
 */
export function classifyFaultEvidence({ plan, observed = {} }) {
  if (!plan || !plan.expected) throw new TypeError('classifyFaultEvidence requires a payment fault plan');
  const expected = {
    outcomes: plan.expected.expectedOutcomes || ['success'],
    errors: plan.expected.expectedErrors || [],
    statuses: plan.expected.expectedStatuses || [],
    providerStates: plan.expected.expectedProviderStates || [plan.expected.providerState],
  };
  const view = {
    outcome: observed.outcome || 'unknown',
    status: observed.status === undefined ? null : observed.status,
    errorName: observed.errorName || null,
    message: observed.message ? String(observed.message) : '',
    providerState: observed.providerState || 'unknown',
  };

  const outcomeMatches = expected.outcomes.includes(view.outcome);
  const stateMatches = view.providerState === 'unknown'
    || expected.providerStates.includes(view.providerState);
  const identityConfigured = expected.errors.length > 0 || expected.statuses.length > 0;
  const errorMatches = expected.errors.includes(view.errorName)
    || (view.status !== null && expected.statuses.includes(Number(view.status)))
    || expected.errors.some((needle) => view.message.includes(needle));
  const identityMatches = !identityConfigured || errorMatches;
  const match = outcomeMatches && stateMatches && identityMatches;

  if (match) return { match: true, classification: 'expected_fault', expected };
  const harness = HARNESS_ERROR_NAMES.has(view.errorName)
    || HARNESS_ERROR_TEXT.test(`${view.errorName || ''} ${view.message}`);
  return {
    match: false,
    classification: harness ? 'mismatch_harness' : 'mismatch_product_bug',
    expected,
  };
}
