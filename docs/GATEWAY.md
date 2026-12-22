# Mock gateway implementation notes

Zero-dependency Node.js (>=20) implementation of
[`GATEWAY-CONTRACT.md`](./GATEWAY-CONTRACT.md), living in `mock-gateway/`.

## Usage

```bash
cd mock-gateway
npm start        # node server.js -> http://127.0.0.1:9099
npm test         # node --test (12 tests)
```

`MOCK_GATEWAY_PORT` (default `9099`) and `MOCK_GATEWAY_HOST` (default
`127.0.0.1`) control the listener. All tuning knobs are listed in
`mock-gateway/README.md`; set latency and timeout ranges to `0` for fast tests.

## Layout

| File | Role |
|---|---|
| `mock-gateway/server.js` | Entrypoint, listen/shutdown |
| `mock-gateway/lib/config.js` | Environment parsing and defaults |
| `mock-gateway/lib/determinism.js` | Hash, latency, fault, canonical JSON, HMAC |
| `mock-gateway/lib/store.js` | In-memory intents/events/idempotency/stats |
| `mock-gateway/lib/gateway.js` | HTTP routing and handlers |
| `mock-gateway/test/gateway.test.js` | `node:test` suite |

## Determinism

- **Latency** is a lognormal sample with median `MOCK_LATENCY_P50_MS` and 95th
  percentile `MOCK_LATENCY_P95_MS`, hashed from `order_ref|idempotency_key`
  plus `MOCK_LATENCY_SEED`. It is clamped to `MOCK_LATENCY_MAX_MS`
  (default `max(1000, 4*p95)`). It is applied to `/v1/intents*` requests only;
  health, events, stats and reset stay fast.
- **Faults** are hashed from `MOCK_FAULT_SEED`, `order_ref` and the confirm
  attempt number. With `MOCK_FAULT_RATE=0.03`, ~3% of attempts fault. The
  attempt number increments on every non-replayed confirm, so a retry after a
  500/timeout gets the next deterministic draw. The same `order_ref` + attempt
  always yields the same class (or no fault).
- `http_500` returns immediately with HTTP 500. `timeout_504` sleeps
  `MOCK_TIMEOUT_MIN_MS..MAX_MS` then returns 504. `delayed_duplicate` captures
  normally and schedules a second `payment.captured` event after
  `MOCK_DUPLICATE_DELAY_MIN_MS..MAX_MS`.

## Idempotency

Keys come from the `Idempotency-Key` header, falling back to the body
`idempotency_key`. Records are scoped per operation and resource
(`create:<key>`, `confirm:<intent>:<key>`, `refund:<intent>:<key>`); a replay
returns the stored status and body unchanged. A confirm with a *different* key
against an already captured intent returns the existing payment with
`duplicate: true` and never captures again. Fault responses are not cached, so a
client can retry them.

## Events and stats

Events carry the contract fields plus `seq`, and are signed with HMAC-SHA256
over canonical JSON (sorted keys, no whitespace) of the event without
`signature`. `GET /v1/events?since=<seq>` returns
`{ "events": [...], "next_cursor": <seq> }`. `GET /v1/stats` returns request
counts by endpoint/status, latency p50/p95/p99 from a millisecond histogram,
fault counts by class, capture/refund/idempotency counters and the active
configuration. `POST /v1/admin/reset` clears intents, events, idempotency
records, pending duplicate timers and all counters.

## Contract ambiguities and how they were resolved

1. **Create status code** is not specified; create returns `201` (replays return
   the same stored `201`).
2. **Idempotency vs. faults**: "same key returns the same result" is applied to
   successful results. Fault responses (500/504) are deliberately not cached so
   retries make progress; a timeout does not capture.
3. **Duplicate flag**: an exact-key replay returns the original body
   (`duplicate: false`); a different key on a captured intent returns
   `duplicate: true`.
4. **Events response shape** is not specified; an object with `events` and
   `next_cursor` is returned, and each event includes its `seq`.
5. **Error shape** is not specified; errors use
   `{ "error": { "code": "...", "message": "..." } }`.
6. **Refund over the captured amount** returns `400 refund_exceeds_captured`;
   refunding an uncaptured intent returns `409 intent_not_captured`.
