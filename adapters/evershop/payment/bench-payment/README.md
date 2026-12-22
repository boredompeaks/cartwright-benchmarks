# bench-payment (benchmark-only EverShop extension)

Registers the `bench_mock` payment method so checkout can complete against the
benchmark's payment seam. It is mounted read-only into the app container at
`/app/extensions/bench-payment` and enabled by
`config/production.json` (`system.extensions`).

- No real gateway SDK, no network call, no credentials.
- No capture/void/refund handler is registered. The shared mock gateway lives
  outside the SUT network and EverShop has no customer-facing capture endpoint,
  so `adapter.js` performs the gateway create/confirm fallback and records it in
  `socket.json` under `payment.fallback`.
- Production EverShop loads the compiled `dist/bootstrap.js`; the file is plain
  ESM, so there is no build step in this adapter.
