# Mock payment gateway

A zero-dependency Node.js (>=20) implementation of
[`docs/GATEWAY-CONTRACT.md`](../docs/GATEWAY-CONTRACT.md): deterministic
latency, a deterministic 3% fault schedule on confirms, idempotency and signed
webhook events.

## Run

```bash
cd mock-gateway
npm start                 # node server.js
# or
node server.js
# tests
npm test                  # node --test test/
```

The server binds `127.0.0.1:9099` by default.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `MOCK_GATEWAY_PORT` | `9099` | Listen port |
| `MOCK_GATEWAY_HOST` | `127.0.0.1` | Listen address |
| `MOCK_LATENCY_P50_MS` | `120` | Median simulated latency (set 0 to disable) |
| `MOCK_LATENCY_P95_MS` | `350` | 95th percentile simulated latency |
| `MOCK_LATENCY_MAX_MS` | `max(1000, 4*p95)` | Hard latency cap |
| `MOCK_LATENCY_SEED` | `mock-latency` | Latency hash seed |
| `MOCK_FAULT_RATE` | `0.03` | Confirm fault probability |
| `MOCK_FAULT_SEED` | `42` | Fault schedule seed |
| `MOCK_TIMEOUT_MIN_MS` / `MOCK_TIMEOUT_MAX_MS` | `2000` / `5000` | `timeout_504` sleep range |
| `MOCK_DUPLICATE_DELAY_MIN_MS` / `MOCK_DUPLICATE_DELAY_MAX_MS` | `500` / `1500` | Delayed duplicate event range |
| `MOCK_WEBHOOK_SECRET` | `mock-gateway-secret` | Event HMAC key |

For fast tests set the latency and timeout ranges to `0`.

## Endpoints

`GET /health`, `POST /v1/intents`, `POST /v1/intents/:id/confirm`,
`GET /v1/intents/:id`, `POST /v1/intents/:id/refund`, `GET /v1/events?since=`,
`POST /v1/admin/reset`, `GET /v1/stats`.

See [`docs/GATEWAY.md`](../docs/GATEWAY.md) for implementation notes and how
contract ambiguities were resolved.
