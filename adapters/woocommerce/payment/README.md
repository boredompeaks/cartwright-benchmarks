# Benchmark-only WooCommerce payment bridge

`bench-payment.php` is a thin WooCommerce payment gateway (`bench_gateway`)
that speaks the shared mock-gateway protocol in `docs/GATEWAY-CONTRACT.md`:

1. `process_payment(order)` creates one intent (`POST /v1/intents`) with a
   stable idempotency key derived from the WooCommerce order id, stores the
   intent id in `_bench_gateway_intent_id`, then confirms it
   (`POST /v1/intents/{id}/confirm`).
2. Only a confirmed `status=succeeded` with a `payment_id` calls
   `WC_Order::payment_complete($payment_id)`. A fault or a non-succeeded
   status marks the order failed and records a `confirm_fault` row; it is
   **never** reported as captured.
3. The gateway's webhook receiver (`POST /wp-json/bench-gateway/v1/webhook`)
   verifies an HMAC-SHA256 hex signature over the raw body with
   `MOCK_WEBHOOK_SECRET`, records the event and completes an unpaid order at
   most once for a succeeded event.

The plugin appends evidence to `{prefix}bench_gateway_events` (created by
`fixtures/seed.php`). `invariants.sql` computes webhook/fault recovery from
that ledger: a fault is reconciled when a later confirm/webhook success for the
same order arrives within 60 seconds.

## Wiring

- Mounted read-only at `wp-content/plugins/bench-payment` by `compose.yml` and
  activated by `fixtures/seed.sh` (re-applied by `fixtures/reset.sh`).
- `BENCH_GATEWAY_URL` defaults to `http://host.docker.internal:9099`; the web
  and cli services declare `host.docker.internal:host-gateway`. The gateway
  stays outside the SUT cgroup, so when it runs on the host it must listen on an
  address reachable from the Docker bridge (not only 127.0.0.1).
- WooCommerce settings option: `woocommerce_bench_gateway_settings`
  (`enabled`, `title`, `description`).

This plugin is benchmark-only. It must never be deployed to a production
WordPress installation.
