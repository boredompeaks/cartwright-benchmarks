/**
 * Benchmark-only EverShop payment method.
 *
 * EverShop loads enabled extensions in production from
 * <extension resolve>/dist/bootstrap.js (bin/extension/index.ts). This file is
 * plain ESM so no build step is needed.
 *
 * It registers the `bench_mock` method so a cart can select it at checkout.
 * It deliberately registers NO capture/void/refund handlers: the shared mock
 * gateway is outside the SUT network and EverShop exposes no customer-facing
 * capture endpoint, so capture is adapter-mediated and recorded in
 * socket.json `payment.fallback`. Claiming a native capture here would be a
 * fake.
 */
import { registerPaymentMethod } from '@evershop/evershop/checkout/services';

export default async () => {
  registerPaymentMethod({
    init: async () => ({
      code: 'bench_mock',
      name: 'Bench Mock Gateway'
    }),
    validator: async () => true
  });
};
