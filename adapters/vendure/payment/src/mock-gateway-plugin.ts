import { VendurePlugin } from '@vendure/core';

import { mockGatewayPaymentHandler } from './mock-gateway-payment-handler';

/**
 * Registers the benchmark-only mock gateway payment handler.
 * Never enable this plugin outside the benchmark stack.
 */
@VendurePlugin({
  configuration: (config) => {
    config.paymentOptions.paymentMethodHandlers.push(mockGatewayPaymentHandler);
    return config;
  },
})
export class MockGatewayPlugin {}
