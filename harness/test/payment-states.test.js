import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PAYMENT_STATES,
  TERMINAL_STATES,
  TRANSITIONS,
  canTransition,
  isTerminal,
  PaymentStateMachine,
  buildPaymentFaultPlan,
  providerEventsFor,
  webhookEventsFor,
  replayPaymentFaultPlan,
  faultToken,
  withFaultToken,
  parseFaultToken,
  FAULT_SCENARIOS,
  FAULT_TOKEN_MARK,
  FAKE_PAYMENT_FIXTURE_KEY,
  PAYMENT_FAULT_PLAN_VERSION,
  classifyFaultEvidence,
} from '../src/payment-states.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ORDER_ID = 'order_bench_00000042';

/* An independent copy of the intended transition matrix. If the module's
 * table changes, this test fails instead of silently agreeing with itself. */
const EXPECTED_TRANSITIONS = {
  initiated: ['pending', 'authorized', 'failed', 'cancelled'],
  pending: ['authorized', 'captured', 'failed', 'cancelled'],
  authorized: ['captured', 'failed', 'cancelled'],
  captured: ['partially_refunded', 'refunded', 'disputed', 'cancelled'],
  partially_refunded: ['partially_refunded', 'refunded', 'disputed'],
  disputed: ['captured', 'partially_refunded', 'refunded'],
  failed: [],
  cancelled: [],
  refunded: [],
};

const EVENT_FOR_TARGET = {
  initiated: 'payment.initiated',
  pending: 'payment.pending',
  authorized: 'payment.authorized',
  captured: 'payment.captured',
  failed: 'payment.failed',
  cancelled: 'payment.cancelled',
  refunded: 'payment.refund',
  disputed: 'payment.disputed',
};

function machineFor(from) {
  return new PaymentStateMachine({
    state: from,
    capturedMinor: ['initiated', 'pending', 'authorized'].includes(from) ? 0 : 1000,
    refundedMinor: from === 'partially_refunded' ? 400 : 0,
  });
}

test('the required payment states and terminal states are present', () => {
  for (const state of [
    'initiated', 'pending', 'authorized', 'captured', 'failed',
    'cancelled', 'refunded', 'partially_refunded', 'disputed',
  ]) {
    assert.ok(PAYMENT_STATES.includes(state), state);
  }
  assert.deepEqual([...TERMINAL_STATES], ['failed', 'cancelled', 'refunded']);
  for (const state of PAYMENT_STATES) {
    assert.equal(isTerminal(state), TERMINAL_STATES.includes(state), state);
    assert.ok(Array.isArray(TRANSITIONS[state]), `${state} has a transition list`);
  }
});

test('every legal transition applies and every illegal transition is refused', () => {
  for (const from of PAYMENT_STATES) {
    for (const to of PAYMENT_STATES) {
      const legal = EXPECTED_TRANSITIONS[from].includes(to);
      assert.equal(canTransition(from, to), legal, `${from} -> ${to}`);

      const type = to === 'partially_refunded' ? 'payment.refund' : EVENT_FOR_TARGET[to];
      const extra = type === 'payment.refund' && to === 'partially_refunded'
        ? { amountMinor: 400 }
        : {};
      const machine = machineFor(from);
      const result = machine.apply({
        kind: 'provider',
        id: `evt_matrix_${from}_${to}`,
        type,
        sequence: 1,
        ...extra,
      });

      if (legal) {
        assert.equal(result.applied, true, `${from} -> ${to} should apply (${result.reason})`);
        assert.equal(machine.state, to, `${from} -> ${to} final state`);
      } else {
        assert.equal(result.applied, false, `${from} -> ${to} must not apply`);
        assert.equal(machine.state, from, `${from} -> ${to} must not move`);
      }
    }
  }
});

test('terminal states refuse new events instead of buffering them', () => {
  for (const state of TERMINAL_STATES) {
    const machine = new PaymentStateMachine({ state });
    const result = machine.apply({
      kind: 'provider',
      id: `evt_after_${state}`,
      type: 'payment.authorized',
      sequence: 1,
    });
    assert.equal(result.applied, false, state);
    assert.equal(result.buffered, undefined, state);
    assert.equal(result.reason, 'illegal_transition', state);
    assert.equal(machine.state, state);
  }
});

test('the same event applied twice is idempotent', () => {
  const machine = new PaymentStateMachine();
  const event = { kind: 'provider', id: 'evt_once', type: 'payment.authorized', sequence: 1 };
  const first = machine.apply(event);
  const historyAfterFirst = machine.snapshot().history;

  const second = machine.apply(event);
  assert.equal(first.applied, true);
  assert.equal(second.applied, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.reason, 'duplicate_event');
  assert.equal(machine.state, 'authorized');
  assert.deepEqual(machine.snapshot().history, historyAfterFirst);
  assert.equal(machine.counters.duplicates, 1);
});

test('a provider event and its webhook delivery share one idempotency key', () => {
  const machine = new PaymentStateMachine();
  const event = { kind: 'provider', id: 'evt_shared', type: 'payment.authorized', sequence: 1 };
  machine.apply(event);
  const delivery = {
    kind: 'webhook',
    id: 'whd_shared_1',
    eventId: 'evt_shared',
    type: 'payment.authorized',
    sequence: 1,
  };
  const result = machine.apply(delivery);
  assert.equal(result.applied, false);
  assert.equal(result.duplicate, true);
  assert.equal(result.deliveryId, 'whd_shared_1');
  assert.equal(machine.state, 'authorized');
});

test('duplicate webhook deliveries apply the event at most once', () => {
  const machine = new PaymentStateMachine();
  const first = {
    kind: 'webhook',
    id: 'whd_capture_1',
    eventId: 'evt_capture_dup',
    type: 'payment.authorized',
    sequence: 1,
  };
  const second = { ...first, id: 'whd_capture_2' };
  assert.equal(machine.apply(first).applied, true);
  const duplicate = machine.apply(second);
  assert.equal(duplicate.applied, false);
  assert.equal(duplicate.reason, 'duplicate_event');
  assert.equal(machine.counters.duplicateDeliveries, 1);
});

test('out-of-order webhook deliveries are buffered and drained in sequence order', () => {
  const machine = new PaymentStateMachine();
  const authorized = { kind: 'webhook', id: 'whd_auth', eventId: 'evt_auth', type: 'payment.authorized', sequence: 2 };
  const captured = {
    kind: 'webhook', id: 'whd_cap', eventId: 'evt_cap', type: 'payment.captured', sequence: 3, amountMinor: 1000,
  };
  const refunded = {
    kind: 'webhook', id: 'whd_ref', eventId: 'evt_ref', type: 'payment.refund', sequence: 4, amountMinor: 400,
  };

  assert.equal(machine.apply(refunded).buffered, true);
  assert.equal(machine.apply(captured).buffered, true);
  assert.equal(machine.apply(authorized).applied, true);
  assert.equal(machine.state, 'partially_refunded');
  assert.equal(machine.counters.buffered, 2);
  assert.equal(machine.buffered.size, 0);
  assert.equal(machine.capturedMinor, 1000);
  assert.equal(machine.refundedMinor, 400);
});

test('a stale delivery after a later event is recorded, not applied', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'webhook', id: 'w2', eventId: 'e2', type: 'payment.authorized', sequence: 2 });
  const stale = machine.apply({ kind: 'webhook', id: 'w1', eventId: 'e1', type: 'payment.initiated', sequence: 1 });
  assert.equal(stale.applied, false);
  assert.equal(stale.stale, true);
  assert.equal(machine.counters.stale, 1);
  assert.equal(machine.state, 'authorized');
});

test('a second capture attempt is detected as a duplicate, not a second capture', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'provider', id: 'auth', type: 'payment.authorized', sequence: 1 });
  machine.apply({ kind: 'provider', id: 'cap_1', type: 'payment.captured', sequence: 2, amountMinor: 1000 });
  const second = machine.apply({ kind: 'provider', id: 'cap_2', type: 'payment.captured', sequence: 3, amountMinor: 1000 });
  assert.equal(second.applied, false);
  assert.equal(second.reason, 'already_in_state');
  assert.equal(machine.counters.captures, 1);
  assert.equal(machine.counters.duplicateCaptures, 1);
  assert.equal(machine.capturedMinor, 1000);
});

test('a second full refund is detected as an over-refund', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'provider', id: 'auth', type: 'payment.authorized', sequence: 1 });
  machine.apply({ kind: 'provider', id: 'cap', type: 'payment.captured', sequence: 2, amountMinor: 1000 });
  machine.apply({ kind: 'provider', id: 'ref_1', type: 'payment.refund', sequence: 3, amountMinor: 1000 });
  const second = machine.apply({ kind: 'provider', id: 'ref_2', type: 'payment.refund', sequence: 4, amountMinor: 1000 });
  assert.equal(second.applied, false);
  assert.equal(second.reason, 'over_refund');
  assert.equal(machine.state, 'refunded');
  assert.equal(machine.counters.refunds, 1);
  assert.equal(machine.counters.overRefunds, 1);
  assert.equal(machine.refundedMinor, 1000);
  assert.equal(machine.capturedMinor - machine.refundedMinor, 0);
});

test('a refund after cancellation is refused', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'provider', id: 'auth', type: 'payment.authorized', sequence: 1 });
  machine.apply({ kind: 'provider', id: 'cap', type: 'payment.captured', sequence: 2, amountMinor: 1000 });
  machine.apply({ kind: 'provider', id: 'cancel', type: 'payment.cancelled', sequence: 3 });
  const refund = machine.apply({ kind: 'provider', id: 'ref', type: 'payment.refund', sequence: 4, amountMinor: 1000 });
  assert.equal(refund.applied, false);
  assert.equal(refund.reason, 'refund_not_allowed');
  assert.equal(machine.state, 'cancelled');
  assert.equal(machine.counters.rejectedRefunds, 1);
});

test('captured then cancelled keeps the capture visible in amounts', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'provider', id: 'auth', type: 'payment.authorized', sequence: 1 });
  machine.apply({ kind: 'provider', id: 'cap', type: 'payment.captured', sequence: 2, amountMinor: 1000 });
  machine.apply({ kind: 'provider', id: 'cancel', type: 'payment.cancelled', sequence: 3 });
  assert.equal(machine.state, 'cancelled');
  assert.equal(machine.terminal, true);
  assert.equal(machine.counters.captures, 1);
  assert.equal(machine.capturedMinor, 1000);
});

test('snapshots are plain JSON-serialisable data', () => {
  const machine = new PaymentStateMachine();
  machine.apply({ kind: 'webhook', id: 'w1', eventId: 'e1', type: 'payment.authorized', sequence: 1 });
  const snapshot = machine.snapshot();
  assert.deepEqual(JSON.parse(JSON.stringify(snapshot)), snapshot);
  assert.equal(snapshot.state, 'authorized');
  assert.equal(snapshot.terminal, false);
  assert.equal(snapshot.counters.buffered, 0);
});

/* ------------------------------------------------------------------------- */
/* Fault plans                                                               */
/* ------------------------------------------------------------------------- */

const SCENARIO_CONTRACT = {
  captured_not_received: {
    providerState: 'captured', clientState: 'authorized', orderPaymentStatus: 'pending', clientAck: 'lost',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 1,
  },
  pending_not_captured: {
    providerState: 'pending', clientState: 'pending', orderPaymentStatus: 'pending', clientAck: 'received',
    effectiveCaptures: 0, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  captured_then_cancelled: {
    providerState: 'cancelled', clientState: 'cancelled', orderPaymentStatus: 'cancelled', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  double_capture_attempt: {
    providerState: 'captured', clientState: 'captured', orderPaymentStatus: 'captured', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 1, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  double_refund: {
    providerState: 'refunded', clientState: 'refunded', orderPaymentStatus: 'refunded', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 1, duplicateCaptureAttempts: 0, overRefundAttempts: 1,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  refund_after_cancel: {
    providerState: 'cancelled', clientState: 'cancelled', orderPaymentStatus: 'cancelled', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 1, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  webhook_lost: {
    providerState: 'captured', clientState: 'authorized', orderPaymentStatus: 'captured', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 0, staleEvents: 0, lost: 1,
  },
  webhook_duplicate: {
    providerState: 'captured', clientState: 'captured', orderPaymentStatus: 'captured', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 0, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 1, bufferedEvents: 0, staleEvents: 0, lost: 0,
  },
  webhook_out_of_order: {
    providerState: 'partially_refunded', clientState: 'partially_refunded', orderPaymentStatus: 'partially_refunded', clientAck: 'received',
    effectiveCaptures: 1, effectiveRefunds: 1, duplicateCaptureAttempts: 0, overRefundAttempts: 0,
    rejectedRefunds: 0, duplicateDeliveries: 0, bufferedEvents: 2, staleEvents: 1, lost: 0,
  },
};

test('fault plans are deterministic for the same seed and order', () => {
  const options = { seed: 11, orderId: ORDER_ID, rate: 0.5 };
  assert.deepEqual(buildPaymentFaultPlan(options), buildPaymentFaultPlan(options));
});

test('rate 0 produces a clean plan and rate 1 always injects a scenario', () => {
  const clean = buildPaymentFaultPlan({ seed: 3, orderId: ORDER_ID, rate: 0 });
  assert.equal(clean.scenario, 'none');
  assert.equal(clean.token, null);
  assert.equal(clean.gatewayOrderId, ORDER_ID);
  assert.equal(clean.webhookDeliveries.every((delivery) => delivery.delivered), true);
  assert.equal(replayPaymentFaultPlan(clean).matches, true);

  for (let seed = 0; seed < 20; seed += 1) {
    const faulted = buildPaymentFaultPlan({ seed, orderId: ORDER_ID, rate: 1 });
    assert.notEqual(faulted.scenario, 'none');
    assert.ok(FAULT_SCENARIOS.includes(faulted.scenario));
  }
});

test('an explicit scenario overrides the rate', () => {
  const plan = buildPaymentFaultPlan({ seed: 0, orderId: ORDER_ID, rate: 0, scenario: 'webhook_lost' });
  assert.equal(plan.scenario, 'webhook_lost');
  assert.equal(plan.token, faultToken('webhook_lost'));
});

test('invalid plan inputs are rejected', () => {
  assert.throws(() => buildPaymentFaultPlan({ orderId: 'not-a-bench-order' }), /order_bench/);
  assert.throws(() => buildPaymentFaultPlan({ orderId: ORDER_ID, scenario: 'no_such_fault' }), /unknown payment fault/);
  assert.throws(() => buildPaymentFaultPlan({ orderId: withFaultToken(ORDER_ID, 'webhook_lost') }), /already carries/);
});

test('fault tokens round-trip and reject tampering', () => {
  for (const scenario of FAULT_SCENARIOS) {
    const gatewayOrderId = withFaultToken(ORDER_ID, scenario);
    assert.ok(gatewayOrderId.startsWith(`${ORDER_ID}${FAULT_TOKEN_MARK}`));
    const parsed = parseFaultToken(gatewayOrderId);
    assert.equal(parsed.base, ORDER_ID);
    assert.equal(parsed.scenario, scenario);
    assert.equal(parsed.valid, true);
  }
  assert.equal(parseFaultToken(ORDER_ID), null);
  const tampered = withFaultToken(ORDER_ID, 'webhook_lost').replace(/[0-9a-f]{16}$/, '0000000000000000');
  assert.equal(parseFaultToken(tampered).valid, false);
});

test('a fault plan embeds its token and a capture retry stays single', () => {
  const plan = buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario: 'double_capture_attempt' });
  const parsed = parseFaultToken(plan.gatewayOrderId);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.scenario, plan.scenario);
  assert.equal(parsed.token, plan.token);

  const machine = new PaymentStateMachine();
  const results = machine.applyAll(providerEventsFor(plan));
  assert.equal(machine.counters.captures, 1);
  assert.equal(machine.counters.duplicateCaptures, 1);
  assert.equal(results.filter((result) => result.applied && result.type === 'payment.captured').length, 1);
});

test('every fault scenario builds a serialisable plan whose replay matches it', () => {
  for (const scenario of FAULT_SCENARIOS) {
    const plan = buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario });
    const contract = SCENARIO_CONTRACT[scenario];

    assert.equal(plan.version, PAYMENT_FAULT_PLAN_VERSION, scenario);
    assert.equal(plan.scenario, scenario);
    assert.equal(plan.token, faultToken(scenario));
    assert.equal(plan.gatewayOrderId, withFaultToken(ORDER_ID, scenario));
    assert.deepEqual(JSON.parse(JSON.stringify(plan)), plan, `${scenario} serialises`);
    assert.equal(plan.planHash, buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario }).planHash);

    const sequences = providerEventsFor(plan).map((event) => event.sequence);
    assert.deepEqual(sequences, [...sequences].sort((left, right) => left - right), `${scenario} provider truth is ordered`);

    const replay = replayPaymentFaultPlan(plan);
    assert.equal(replay.matches, true, `${scenario}: ${JSON.stringify(replay.mismatches)}`);
    assert.equal(replay.provider.state, contract.providerState, `${scenario} provider state`);
    assert.equal(replay.client.state, contract.clientState, `${scenario} client state`);
    assert.equal(plan.expected.providerState, contract.providerState, `${scenario} recorded provider state`);
    assert.equal(plan.expected.clientState, contract.clientState, `${scenario} recorded client state`);
    assert.equal(plan.expected.orderPaymentStatus, contract.orderPaymentStatus, `${scenario} order status`);
    assert.equal(plan.expected.clientAck, contract.clientAck, `${scenario} client ack`);
    assert.equal(replay.observed.effectiveCaptures, contract.effectiveCaptures, `${scenario} captures`);
    assert.equal(replay.observed.effectiveRefunds, contract.effectiveRefunds, `${scenario} refunds`);
    assert.equal(replay.observed.duplicateCaptureAttempts, contract.duplicateCaptureAttempts, `${scenario} dup captures`);
    assert.equal(replay.observed.overRefundAttempts, contract.overRefundAttempts, `${scenario} over refunds`);
    assert.equal(replay.observed.rejectedRefunds, contract.rejectedRefunds, `${scenario} rejected refunds`);
    assert.equal(replay.observed.duplicateDeliveries, contract.duplicateDeliveries, `${scenario} dup deliveries`);
    assert.equal(replay.observed.bufferedEvents, contract.bufferedEvents, `${scenario} buffered`);
    assert.equal(replay.observed.staleEvents, contract.staleEvents, `${scenario} stale`);
    assert.equal(replay.observed.lostEventIds.length, contract.lost, `${scenario} lost deliveries`);

    const delivered = webhookEventsFor(plan);
    assert.ok(delivered.every((delivery) => delivery.delivered));
    assert.equal(delivered.length, plan.webhookDeliveries.filter((delivery) => delivery.delivered).length);
  }
});

test('fault evidence classification accepts a matching fault', () => {
  const plan = buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario: 'captured_not_received' });
  const result = classifyFaultEvidence({
    plan,
    observed: {
      outcome: 'error',
      status: 503,
      errorName: 'PlatformError',
      message: 'Cartwright payment verify is temporarily unavailable',
      providerState: 'captured',
    },
  });
  assert.equal(result.match, true);
  assert.equal(result.classification, 'expected_fault');
});

test('a webhook_lost token with a capture error is a product-bug mismatch', () => {
  const plan = buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario: 'webhook_lost' });
  const result = classifyFaultEvidence({
    plan,
    observed: {
      outcome: 'error',
      status: 500,
      errorName: 'CaptureError',
      message: 'provider failed while capturing the payment',
      providerState: 'captured',
    },
  });
  assert.equal(result.match, false);
  assert.equal(result.classification, 'mismatch_product_bug');
});

test('a harness error is a harness mismatch, never a caught fault', () => {
  const plan = buildPaymentFaultPlan({ seed: 7, orderId: ORDER_ID, rate: 1, scenario: 'webhook_lost' });
  const result = classifyFaultEvidence({
    plan,
    observed: {
      outcome: 'error',
      status: null,
      errorName: 'ConfigurationError',
      message: 'pay requires orderId',
      providerState: 'unknown',
    },
  });
  assert.equal(result.match, false);
  assert.equal(result.classification, 'mismatch_harness');
});

test('webhook delivery plans express loss, duplication and reordering', () => {
  const lost = buildPaymentFaultPlan({ orderId: ORDER_ID, scenario: 'webhook_lost' });
  const lostIds = lost.webhookDeliveries.filter((delivery) => !delivery.delivered).map((delivery) => delivery.eventId);
  assert.equal(lostIds.length, 1);
  assert.ok(!webhookEventsFor(lost).some((delivery) => delivery.eventId === lostIds[0]));

  const duplicate = buildPaymentFaultPlan({ orderId: ORDER_ID, scenario: 'webhook_duplicate' });
  const eventIds = webhookEventsFor(duplicate).map((delivery) => delivery.eventId);
  assert.ok(eventIds.length > new Set(eventIds).size, 'one event is delivered twice');
  const deliveryIds = webhookEventsFor(duplicate).map((delivery) => delivery.id);
  assert.equal(deliveryIds.length, new Set(deliveryIds).size, 'delivery ids stay unique');

  const reordered = buildPaymentFaultPlan({ orderId: ORDER_ID, scenario: 'webhook_out_of_order' });
  const sequences = webhookEventsFor(reordered).map((delivery) => delivery.sequence);
  assert.deepEqual(sequences, [...sequences].sort((left, right) => right - left), 'delivered newest first');
  assert.notDeepEqual(
    sequences,
    providerEventsFor(reordered).map((event) => event.sequence),
    'delivery order differs from provider truth',
  );
});

test('the fake provider mirrors the fault token contract', () => {
  const source = readFileSync(resolve(REPO, 'adapters/cartwright/fixtures/bench_fake_payment.py'), 'utf8');
  assert.match(source, new RegExp(`FIXTURE_KEY = b"${FAKE_PAYMENT_FIXTURE_KEY}"`));
  assert.match(source, /_FAULT_MARK = "_bf1_"/);
  for (const scenario of FAULT_SCENARIOS) {
    assert.match(source, new RegExp(`"${scenario}":`), `provider knows ${scenario}`);
  }
  assert.match(source, /def fault_token\(/);
  assert.match(source, /def with_fault_token\(/);
  assert.match(source, /def payment_provider_truth\(/);
});
