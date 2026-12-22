import {
  CreatePaymentResult,
  CreateRefundResult,
  LanguageCode,
  PaymentMethodHandler,
  SettlePaymentResult,
} from '@vendure/core';

/**
 * Benchmark-only payment handler for the shared mock gateway.
 *
 * Primary mode: createPayment calls POST /v1/intents and then
 * POST /v1/intents/{id}/confirm on the gateway, and records the returned
 * payment id as the payment transactionId.
 *
 * Adapter-mediated fallback (BENCH_PAYMENT_FALLBACK=adapter): adapter.js has
 * already created and confirmed the intent and passes
 * metadata.confirmed + metadata.paymentRef. The handler records that
 * reference and does NOT call the gateway again, so a payment can never be
 * captured twice by the two layers.
 *
 * This handler must never be deployed outside the benchmark.
 */

interface GatewayIntent {
  id: string;
  status: string;
  amount_minor: number;
  currency: string;
}

interface GatewayConfirmation {
  id: string;
  status: string;
  payment_id?: string;
  duplicate?: boolean;
}

interface BenchMetadata {
  orderRef?: string;
  idempotencyKey?: string;
  amountMinor?: number;
  currency?: string;
  intentId?: string;
  paymentRef?: string;
  confirmed?: boolean;
  benchFallback?: boolean;
}

async function gatewayCall<T>(baseUrl: string, path: string, body: unknown, idempotencyKey: string): Promise<T> {
  const response = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'idempotency-key': idempotencyKey,
    },
    body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const message = typeof json.error === 'string' ? json.error : `gateway HTTP ${response.status}`;
    throw new Error(message);
  }
  return json as T;
}

export const mockGatewayPaymentHandler = new PaymentMethodHandler({
  code: 'bench-mock-gateway',
  description: [
    {
      languageCode: LanguageCode.en,
      value: 'Benchmark mock gateway (never use in production)',
    },
  ],
  args: {
    gatewayUrl: { type: 'string', defaultValue: 'http://127.0.0.1:9099' },
    webhookSecret: { type: 'string', defaultValue: 'mock-gateway-secret' },
  },

  createPayment: async (ctx, order, amount, args, rawMetadata): Promise<CreatePaymentResult> => {
    const metadata = (rawMetadata || {}) as BenchMetadata;
    const idempotencyKey = metadata.idempotencyKey || `${order.code}:${order.id}`;
    const currency = metadata.currency || order.currencyCode;
    const orderRef = metadata.orderRef || order.code;

    if (metadata.confirmed && metadata.paymentRef) {
      return {
        amount: order.totalWithTax ?? amount,
        state: 'Settled' as const,
        transactionId: metadata.paymentRef,
        metadata: {
          ...metadata,
          gatewayCall: 'skipped-adapter-mediated',
          reconciledAt: new Date().toISOString(),
        },
      };
    }

    try {
      const intent = await gatewayCall<GatewayIntent>(
        args.gatewayUrl,
        '/v1/intents',
        {
          amount_minor: metadata.amountMinor ?? order.totalWithTax ?? amount,
          currency,
          order_ref: orderRef,
          idempotency_key: idempotencyKey,
        },
        idempotencyKey,
      );
      const confirmation = await gatewayCall<GatewayConfirmation>(
        args.gatewayUrl,
        `/v1/intents/${encodeURIComponent(intent.id)}/confirm`,
        { idempotency_key: idempotencyKey, payment_ref: intent.id },
        idempotencyKey,
      );
      if (confirmation.status !== 'succeeded' || !confirmation.payment_id) {
        return {
          amount: order.totalWithTax ?? amount,
          state: 'Declined' as const,
          metadata: {
            ...metadata,
            intentId: intent.id,
            gatewayStatus: confirmation.status,
            errorMessage: 'mock gateway did not confirm the payment',
          },
        };
      }
      return {
        amount: order.totalWithTax ?? amount,
        state: 'Settled' as const,
        transactionId: confirmation.payment_id,
        metadata: {
          ...metadata,
          intentId: intent.id,
          paymentRef: confirmation.payment_id,
          duplicate: confirmation.duplicate === true,
          gatewayCall: 'plugin',
          reconciledAt: new Date().toISOString(),
        },
      };
    } catch (error) {
      return {
        amount: order.totalWithTax ?? amount,
        state: 'Declined' as const,
        metadata: {
          ...metadata,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
      };
    }
  },

  settlePayment: async (): Promise<SettlePaymentResult> => ({ success: true }),

  createRefund: async (ctx, input, amount, order, payment, args): Promise<CreateRefundResult> => {
    const metadata = (payment.metadata || {}) as BenchMetadata;
    const idempotencyKey = `refund:${payment.id}:${amount}`;
    if (!metadata.intentId) {
      return {
        state: 'Failed' as const,
        transactionId: payment.transactionId,
        metadata: { errorMessage: 'payment has no gateway intent id; cannot refund' },
      };
    }
    try {
      const refund = await gatewayCall<{ id: string; status: string }>(
        args.gatewayUrl,
        `/v1/intents/${encodeURIComponent(metadata.intentId)}/refund`,
        { amount_minor: amount, idempotency_key: idempotencyKey },
        idempotencyKey,
      );
      return {
        state: refund.status === 'succeeded' ? ('Settled' as const) : ('Pending' as const),
        transactionId: refund.id,
        metadata: { ...metadata, refundStatus: refund.status },
      };
    } catch (error) {
      return {
        state: 'Failed' as const,
        transactionId: payment.transactionId,
        metadata: { ...metadata, errorMessage: error instanceof Error ? error.message : String(error) },
      };
    }
  },
});
