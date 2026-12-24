/**
 * Vendure 3.6 payment integration for the benchmark's mock gateway (Stripe-shaped intents, signed webhooks).
 *
 *  shop mutation createBenchPaymentIntent  creates the intent server-side for the active order (idempotency key = order
 *        code + total, so a changed cart gets a new intent) and returns its id; the shopper confirms at the gateway.
 *  handler createPayment (addPaymentToOrder, method "bench-gateway")  reads the intent: it must have succeeded, carry this
 *        order's code and the order's total; then the payment is Settled with transactionId = intent id. The client's word
 *        is never taken for it (the old adapter accepted a "confirmed" flag from the shopper).
 *  POST /bench-payments/webhook  verifies the HMAC signature (t=..,v1=hmac(secret, t.body), 300 s) and, if the order is
 *        still waiting for payment, adds the payment itself (as Vendure's Stripe plugin does). A replayed or duplicate event
 *        changes nothing. Shopper and webhook can arrive together, so both paths take a Postgres advisory lock on the
 *        intent id inside their transaction and skip if a payment with that transaction id exists.
 */
import { Body, Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { Args, Mutation, Resolver } from '@nestjs/graphql';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { raw } from 'body-parser';
import { gql } from 'graphql-tag';
import {
  ActiveOrderService, Allow, Ctx, Injector, LanguageCode, Logger, Order, OrderService, Payment, PaymentMethodHandler,
  Permission, PluginCommonModule, RequestContext, RequestContextService, TransactionalConnection, VendurePlugin, ChannelService,
} from '@vendure/core';

const GW = () => process.env.GATEWAY_URL || 'http://127.0.0.1:9099';
const SECRET = () => process.env.MOCK_WEBHOOK_SECRET || 'bench-webhook-secret';
const SELF = () => process.env.VENDURE_PUBLIC_URL || 'http://127.0.0.1:3000';
type Intent = { id: string; status: string; amount_minor: number; currency: string; client_secret?: string; reference?: string; metadata?: Record<string, string> };

async function gw<T>(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: T }> {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(GW() + path, { method, signal: ac.signal, headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => null)) as T };
  } finally { clearTimeout(t); }
}

let connection: TransactionalConnection;
async function lockAndCheck(ctx: RequestContext, intentId: string): Promise<boolean> {
  const repo = connection.getRepository(ctx, Payment);
  await repo.query('select pg_advisory_xact_lock(hashtext($1))', [intentId]);
  return (await repo.count({ where: { transactionId: intentId, state: 'Settled' } })) > 0;
}

export const benchGatewayHandler = new PaymentMethodHandler({
  code: 'bench-gateway',
  description: [{ languageCode: LanguageCode.en, value: 'Benchmark mock gateway' }],
  args: {},
  init: (injector: Injector) => { connection = injector.get(TransactionalConnection); },
  createPayment: async (ctx, order, amount, args, metadata) => {
    const intentId = String(metadata?.intentId || '');
    if (!intentId) return { amount, state: 'Declined', errorMessage: 'no intentId' };
    const g = await gw<Intent>(`/v1/intents/${encodeURIComponent(intentId)}`);
    const it = g.json;
    if (g.status !== 200 || !it) return { amount, state: 'Declined', errorMessage: `gateway ${g.status}` };
    if (it.metadata?.order_code !== order.code || it.amount_minor !== amount) {
      return { amount, state: 'Declined', errorMessage: 'intent does not belong to this order or amount differs' };
    }
    if (it.status !== 'succeeded') return { amount, state: 'Declined', errorMessage: `intent ${it.status}` };
    if (await lockAndCheck(ctx, intentId)) return { amount, state: 'Declined', errorMessage: 'already paid' };
    return { amount, state: 'Settled', transactionId: intentId, metadata: { public: { intentId } } };
  },
  settlePayment: () => ({ success: true }),
});

@Resolver()
class BenchPaymentResolver {
  constructor(private active: ActiveOrderService) {}
  @Mutation()
  @Allow(Permission.Owner)
  async createBenchPaymentIntent(@Ctx() ctx: RequestContext): Promise<{ intentId: string; clientSecret: string } | null> {
    const order = await this.active.getActiveOrder(ctx, undefined);
    // only an order that Vendure accepted for payment gets an intent (the transition is where Vendure checks stock)
    if (!order || order.state !== 'ArrangingPayment' || order.totalWithTax <= 0) return null;
    const g = await gw<Intent>('/v1/intents', 'POST', { amount_minor: order.totalWithTax, currency: order.currencyCode, reference: order.code,
      webhook_url: `${SELF()}/bench-payments/webhook`, metadata: { order_code: order.code } },
      { 'idempotency-key': `vendure-${order.code}-${order.totalWithTax}` });
    if (g.status !== 200 || !g.json) throw new Error(`gateway ${g.status}`);
    return { intentId: g.json.id, clientSecret: g.json.client_secret || '' };
  }
}

@Controller('bench-payments')
class BenchWebhookController {
  constructor(private orders: OrderService, private rcs: RequestContextService, private channels: ChannelService, private conn: TransactionalConnection) {}
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: any, @Headers('x-mock-signature') sig: string) {
    const rawBody: string = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig || '');
    const want = m ? createHmac('sha256', SECRET()).update(`${m[1]}.${rawBody}`).digest('hex') : '';
    if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > 300 || !timingSafeEqual(Buffer.from(want), Buffer.from(m[2]))) {
      req.res.status(400); return { error: 'bad signature' };
    }
    const ev = JSON.parse(rawBody) as { type: string; data: { intent_id: string; metadata?: { order_code?: string } } };
    if (ev.type !== 'payment_intent.succeeded' || !ev.data?.metadata?.order_code) return { ignored: ev.type };
    const ctx = await this.rcs.create({ apiType: 'admin', channelOrToken: await this.channels.getDefaultChannel() });
    const res = await this.conn.withTransaction(ctx, async (tx) => {
      const order = await this.orders.findOneByCode(tx, ev.data.metadata!.order_code!);
      if (!order) return { status: 404, body: { error: 'no such order' } };
      if (order.state !== 'ArrangingPayment') return { status: 200, body: { already: order.state } };
      const r: any = await this.orders.addPaymentToOrder(tx, order.id, { method: 'bench-gateway', metadata: { intentId: ev.data.intent_id } });
      if (r.errorCode) return { status: 200, body: { not_added: r.errorCode, message: r.message } };
      const pay = (r.payments || []).find((p: Payment) => p.transactionId === ev.data.intent_id);
      return pay && pay.state === 'Settled' ? { status: 200, body: { ok: true } } : { status: 200, body: { declined: pay && pay.errorMessage } };
    }).catch((e: Error) => { Logger.error(`bench webhook: ${e.message}`, 'BenchGateway'); return { status: 500, body: { error: 'processing' } }; });
    req.res.status(res.status); return res.body;   // a 5xx makes the gateway retry
  }
}

@VendurePlugin({
  imports: [PluginCommonModule],
  controllers: [BenchWebhookController],
  shopApiExtensions: {
    schema: gql`
      type BenchPaymentIntent { intentId: String! clientSecret: String! }
      extend type Mutation { createBenchPaymentIntent: BenchPaymentIntent }
    `,
    resolvers: [BenchPaymentResolver],
  },
  configuration: (config) => {
    config.paymentOptions.paymentMethodHandlers.push(benchGatewayHandler);
    // the signature covers the exact bytes, so this route keeps its raw body
    config.apiOptions.middleware.push({ route: '/bench-payments', handler: raw({ type: '*/*' }), beforeListen: true });
    return config;
  },
  compatibility: '^3.0.0',
})
export class BenchGatewayPlugin {}
