# Vendure mock-gateway payment plugin

Benchmark-only Vendure `PaymentMethodHandler` (code `bench-mock-gateway`) for
the shared mock gateway in `mock-gateway/` (contract: `docs/GATEWAY-CONTRACT.md`).
Never deploy this outside the benchmark.

## Behaviour

| Step | Gateway call | Vendure result |
|---|---|---|
| `createPayment` (primary) | `POST /v1/intents` then `POST /v1/intents/{id}/confirm` | `Settled` with `transactionId = payment_id` |
| `createPayment` (fallback) | none: `metadata.confirmed` + `metadata.paymentRef` from `adapter.js` | `Settled` with the supplied reference, `gatewayCall: skipped-adapter-mediated` |
| gateway fault/decline | deterministic 3% fault schedule | `Declined` with `metadata.errorMessage` |
| `settlePayment` | none | `{ success: true }` (already settled) |
| `createRefund` | `POST /v1/intents/{id}/refund` | `Settled`/`Pending`/`Failed` from the gateway |

The fallback exists because the socket allows an adapter-mediated gateway call
(`docs/GATEWAY-CONTRACT.md` "Adapter usage"). It is enabled with
`BENCH_PAYMENT_FALLBACK=adapter` and recorded in `../socket.json` under
`payment.fallback`. Both modes keep Vendure's payment/order state authoritative:
the adapter never reports a capture that Vendure did not record.

Idempotency: every gateway call carries an idempotency key derived from the
Vendure order code + method (or a caller-supplied key). Repeating a payment
never creates a second capture in the gateway.

## Wiring

`fixtures/vendure-app/src/vendure-config.ts` imports
`./payment/mock-gateway-payment-handler`; the Dockerfile copies
`payment/src/*.ts` into the app's `src/payment/` at build time. The Admin API
payment method row is created by `fixtures/seed.js` with handler code
`bench-mock-gateway`.
