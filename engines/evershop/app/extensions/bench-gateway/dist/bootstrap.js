/**
 * EverShop 2.4 payment method for the benchmark's mock gateway (Stripe-shaped intents, signed webhooks), built the way
 * EverShop's own Stripe module is: checkout creates the order with payment_status "pending"; the intent is created
 * server-side from the order's own total; the order is paid (payment_transaction row, bench_captured, markOrderPlaced)
 * only after the server has read a succeeded intent of this order and amount, from the shopper's return or the webhook.
 * Plain ESM, no build step: EverShop loads <extension>/dist/bootstrap.js and <extension>/dist/api/* in production.
 */
import config from 'config';
import { registerPaymentMethod } from '@evershop/evershop/checkout/services';

export default async () => {
  config.util.setModuleDefaults('oms', {
    order: {
      paymentStatus: {
        bench_captured: { name: 'Captured', isDefault: false, isCancelable: false, isRefundable: false, badge: 'success' },
        bench_failed: { name: 'Failed', isDefault: false, isCancelable: true, badge: 'critical' }
      },
      psoMapping: { 'bench_captured:*': 'processing', 'bench_captured:delivered': 'completed', 'bench_failed:*': 'new' }
    }
  });
  registerPaymentMethod({ init: async () => ({ code: 'bench_gateway', name: 'Bench gateway' }), validator: async () => true });
};
