# Mock gateway contract

Base URL (local): `http://127.0.0.1:9099`.

All engines use this service for payment intent creation and confirmation. Engine-specific payment plugins translate between this protocol and the engine's payment provider API. The gateway is deterministic and benchmark-only.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | `{ "status": "ok" }` |
| POST | `/v1/intents` | Create intent. Body: `{ "amount_minor": 6899, "currency": "INR", "order_ref": "...", "idempotency_key": "..." }`. Returns `{ "id": "pi_...", "status": "requires_payment", "amount_minor": 6899, "currency": "INR", "order_ref": "...", "idempotency_key": "..." }`. |
| POST | `/v1/intents/{id}/confirm` | Confirm/capture. Body: `{ "idempotency_key": "...", "payment_ref": "..." }`. Returns `200` with `{ "id", "status": "succeeded", "payment_id": "pay_...", "duplicate": false }` or deterministic fault. |
| GET | `/v1/intents/{id}` | Fetch intent/status. |
| POST | `/v1/intents/{id}/refund` | Refund. Body: `{ "amount_minor": ..., "idempotency_key": "..." }`. |
| GET | `/v1/events` | List webhook events (`?since=<seq>`), including injected duplicates/delays. |
| POST | `/v1/admin/reset` | Clear in-memory state (between trials). |
| GET | `/v1/stats` | Latency/fault counters for `gateway.json` evidence. |

## Determinism and faults

- Latency: target p50 ~120 ms, p95 ~350 ms, seeded by `order_ref` + `idempotency_key`.
- Fault rate: `MOCK_FAULT_RATE=0.03` (3%) over confirms. Deterministic from hash of `order_ref` + confirm attempt.
- Fault classes: `http_500`, `timeout_504`, `delayed_duplicate` (first confirm succeeds, duplicate event is queued with delay).
- Idempotency: repeated create/confirm with the same `Idempotency-Key` returns the same result and never creates a second capture.
- Events: every state transition emits an event `{ "event_id", "type", "intent_id", "payment_id", "order_ref", "status", "created_at", "signature" }`, signature = hex HMAC-SHA256 of canonical JSON with `MOCK_WEBHOOK_SECRET` (default `mock-gateway-secret`).
- `POST /v1/admin/reset` must be safe between trials.

## Adapter usage

Adapters should call `POST /v1/intents` from their payment-intent operation and `POST /v1/intents/{id}/confirm` from their pay/confirm operation. If an engine cannot call the gateway server-side, its adapter may call the gateway from the operation module and pass the resulting payment reference into the engine; that fallback must be recorded in `socket.json` under `payment.fallback`.
