// The amount comes from the order, never from the client; only a pending bench_gateway order gets an intent (as Stripe's).
import { select } from '@evershop/postgres-query-builder';
import { pool } from '@evershop/evershop/lib/postgres';
import { gw, minor, SELF } from '../../services/gateway.js';
export default async (request, response) => {
  const id = request.body && request.body.order_id;
  const order = typeof id === 'string' ? await select().from('order').where('uuid', '=', id).and('payment_method', '=', 'bench_gateway')
    .and('payment_status', '=', 'pending').load(pool).catch(() => null) : null;
  if (!order) { response.status(400).json({ error: { status: 400, message: 'Invalid order' } }); return; }
  const amount = minor(order.grand_total);
  const g = await gw('/v1/intents', 'POST', { amount_minor: amount, currency: order.currency, reference: order.order_number,
    webhook_url: `${SELF()}/api/bench/webhook`, metadata: { order_uuid: order.uuid } }, { 'idempotency-key': `evershop-${order.uuid}-${amount}` })
    .catch(() => ({ status: 599, json: null }));
  if (g.status !== 200 || !g.json) { response.status(502).json({ error: { status: 502, message: `gateway ${g.status}` } }); return; }
  response.status(200).json({ data: { intentId: g.json.id, clientSecret: g.json.client_secret || '' } });
};
