# Payment fault evidence

`bench_fake_payment.py` and the Cartwright adapter can inject deterministic
payment faults. This file defines the machine-readable evidence that proves
what was intended and what actually happened, so a fault cannot be counted as
"caught" just because a token was present.

The signed token format is `_bf1_<scenario>_<hmac16>` (HMAC-SHA256 of
`fault:<scenario>` with the public fixture key). Cartwright's verify view binds
`orders_order.razorpay_order_id` to the minted gateway order id, so the token is
carried as a **suffix on the gateway payment id**, not on the gateway order id:
`pay_bench_<gateway_order_id>_<amount>_<currency>_<sig8>_bf1_<scenario>_<hmac16>`.
The backend stores that value in `orders_order.razorpay_payment_id` (the
oracle's `order_gateway_payment_id` mapping), and the provider accepts the
legacy token-in-gateway-order-id form too for older snapshots/tests.

## Where the evidence lives

When a payment fault plan exists and the plan selected a fault
(`scenario != "none"`), the adapter appends one JSON object per faulted
dispatch to:

```
$BENCH_RUN_DIR/faults.jsonl
```

The file is created on first write and appended to afterwards. Each line is a
complete JSON object (JSON Lines), at most 8192 bytes. The adapter truncates
long messages and stacks rather than emitting a partial line.

If `BENCH_PAYMENT_FAULT_RATE` is `0`, unset, or the plan selects no fault, no
line is written and the adapter behaves exactly as it did before fault
injection existed. If `BENCH_RUN_DIR` is not set, no file can be written; the
adapter logs a warning rather than changing the payment outcome.

## Line contract

```json
{
  "ts": "2026-12-19T12:34:56.789Z",
  "dispatchId": "run-42:17:3f2a1c9d8e0b:pay:7",
  "orderId": 7,
  "gatewayOrderId": "order_bench_<clean minted id>",
  "gatewayPaymentId": "pay_bench_order_bench_<clean minted id>_6899_INR_<sig8>_bf1_webhook_lost_987f1eafc2644450",
  "scenario": "webhook_lost",
  "planHash": "1a2b3c4d",
  "expected": {
    "providerState": "captured",
    "clientState": "captured"
  },
  "observed": {
    "outcome": "success",
    "status": 200,
    "errorName": null,
    "message": null,
    "sqlstate": null,
    "providerState": "captured",
    "stack": null
  },
  "match": true,
  "classification": "expected_fault"
}
```

| Field | Meaning |
| --- | --- |
| `ts` | ISO-8601 time the evidence was written. |
| `dispatchId` | Dispatch identity. Uses `ctx.dispatchId` when the runner supplies one, otherwise `runId:iteration:sessionId:pay:orderId`. |
| `orderId` | Order id the adapter was operating on. |
| `gatewayOrderId` | The clean gateway order id Cartwright bound to the order (`razorpay_order_id`); the backend reference gate compares against it. |
| `gatewayPaymentId` | The provider gateway payment id, including the signed fault-token suffix when injected (`razorpay_payment_id` / oracle gateway payment id). |
| `scenario` | Scenario recorded by the fault plan. Never rewritten from the observation. |
| `planHash` | Stable hash of the full intended plan. Same seed/order/rate/scenario produces the same hash. |
| `expected.providerState` | Provider state the plan intends at its end. |
| `expected.clientState` | Client-visible state the plan intends at its end. |
| `observed.outcome` | `success` when the dispatch returned normally (including an already-processed retry), `error` when it threw. |
| `observed.status` | HTTP status when one exists, else `null`. |
| `observed.errorName` | Real exception name, else `null`. |
| `observed.message` | Real exception message, bounded, else `null`. |
| `observed.sqlstate` | PostgreSQL SQLSTATE when the exception carries one, else `null`. |
| `observed.providerState` | Provider state the adapter could actually see (response body or error body), else `unknown`. |
| `observed.stack` | Full stack of the real exception, bounded, else `null`. |
| `match` | Whether the observation is consistent with the intended scenario. |
| `classification` | `expected_fault`, `mismatch_product_bug`, or `mismatch_harness`. |

The intended plan (`scenario`, `planHash`, `expected`) and the observed result
are always kept side by side. An observation never overwrites the plan.

## Matching and mismatch semantics

Each scenario declares an expected set:

- expected outcomes (`success` / `error`),
- expected error names or message fragments,
- expected HTTP statuses,
- every provider state the plan's events pass through, including intermediate
  states and the final state.

An observation matches only when:

1. its outcome is in the expected outcome set,
2. its provider state is in the expected state set (an `unknown` state is not
   used to claim a mismatch, because the adapter cannot always see provider
   internals), and
3. when errors or statuses are declared, the observed error name, message, or
   HTTP status matches one of them.

Classifications:

- `expected_fault` - the observation matches the intended scenario. This is
  the only classification that counts as a caught fault.
- `mismatch_product_bug` - the observation does not match and the error is not
  clearly adapter/harness code. Example: the token says `webhook_lost` but the
  provider raised a capture error.
- `mismatch_harness` - the observation does not match and the error is clearly
  adapter/harness code (`ConfigurationError`, `CapabilityGapError`,
  `TransportError`, a JavaScript `TypeError`/`RangeError`/etc., or an
  adapter/harness message).

A mismatch is **never** reported as `expected_fault`. The presence of a token
alone is not evidence that the intended fault occurred.

## Provider-side stderr trace

On a faulted provider call, `bench_fake_payment.py` writes one structured line
to stderr (captured by `backend.log`), for example:

```
bench-payment-fault {"bench_payment_fault": true, "scenario": "captured_not_received", "provider_state": "captured", "client_state": "authorized", "exception_type": "ProviderUnavailable", "message": "bench fault: payment captured but the client response was lost", "trace": "verify_payment_signature:298"}
```

The prefix is `bench-payment-fault `; the remainder is a JSON object with
`scenario`, provider and client state, the exception type, a bounded message,
and a bounded call trace. It is diagnostic only and never changes payment
behaviour.

## Consuming the evidence

1. Read `faults.jsonl` for the run and group by `gatewayOrderId`/`orderId`.
2. Treat `expected_fault` as an injected fault whose effect was consistent
   with the plan.
3. Treat `mismatch_product_bug` as a real defect unless independent evidence
   shows otherwise.
4. Treat `mismatch_harness` as an adapter or harness defect, not a product
   result.
5. Reconcile against provider truth (`payment_provider_truth(payment_id)` or
   `fetch_payment_record`) and the `orders_order` / `orders_paymentevent` rows.
   The plan's `expected.providerState` is what the injection intended; the
   observed provider/order rows are what actually happened.

## Scope notes

- Cartwright has a `/webhooks/` URL mount but no documented client-callable
  payment-webhook delivery endpoint is used by this adapter. The adapter records
  that as an N/A capability and exercises the payment verify path instead.
- The provider's `verify_payment_signature` validates the signature and the
  signed fault token only; fault behaviour is decided on the provider read
  (`fetch_payment_record` -> ProviderUnavailable/503 for `response_lost`,
  pending/cancelled status -> 400 mismatch) or on the refund calls
  (`create_refund`/`fetch_refund` refusal or duplicate collapse), matching
  Cartwright's real provider error mapping.
- The admin refund endpoint resolves the stored provider payment reference
  server-side. The tokenized `razorpay_payment_id` is that stored reference, so
  refund faults (`double_refund`, `refund_after_cancel`, ...) are observed on
  the refund path without rewriting the order.
- A fault plan is selected from `(BENCH_PAYMENT_FAULT_SEED, clean gateway order
  id, BENCH_PAYMENT_FAULT_RATE)` exactly as harness/src/payment-states.js
  `buildPaymentFaultPlan` defines; replaying the same order yields the same
  plan/token and the same tokenized payment id.
