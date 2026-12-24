import { createHmac, timingSafeEqual } from 'node:crypto';
import { commit, rollback, startTransaction } from '@evershop/postgres-query-builder';
import { getConnection, pool } from '@evershop/evershop/lib/postgres';
import { addOrderActivityLog, markOrderPlaced, updatePaymentStatus } from '@evershop/evershop/oms/services';

export const GW = () => process.env.GATEWAY_URL || 'http://127.0.0.1:9099';
export const SECRET = () => process.env.MOCK_WEBHOOK_SECRET || 'bench-webhook-secret';
export const SELF = () => process.env.BENCH_PUBLIC_URL || 'http://127.0.0.1:3000';
export const minor = (decimal) => Math.round(Number(decimal) * 100);

export async function gw(path, method = 'GET', body, headers = {}) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(GW() + path, { method, signal: ac.signal, headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  } finally { clearTimeout(t); }
}

export function verifySignature(sig, rawBody) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig || '');
  if (!m || Math.abs(Date.now() / 1000 - Number(m[1])) > 300) return false;
  const want = createHmac('sha256', SECRET()).update(`${m[1]}.${rawBody}`).digest('hex');
  return timingSafeEqual(Buffer.from(want), Buffer.from(m[2]));
}

/**
 * Pay an order from a gateway intent. The intent is read at the gateway, never taken from the client: it must have
 * succeeded and carry this order's uuid and total. The order row is locked FOR UPDATE for the transaction (as EverShop's
 * Stripe webhook does), so the shopper's return and the webhook, arriving together, record one payment.
 * Returns { status, body } for the route to send.
 */
export async function payFromIntent(orderUuid, intentId) {
  if (!orderUuid || !intentId) return { status: 400, body: { error: 'order_id and intent_id are required' } };
  const g = await gw(`/v1/intents/${encodeURIComponent(intentId)}`);
  if (g.status >= 500) return { status: 502, body: { error: `gateway ${g.status}` } };   // a retry can succeed
  const it = g.json;
  if (g.status !== 200 || !it) return { status: 400, body: { error: `gateway ${g.status}` } };
  const conn = await getConnection(pool);
  try {
    await startTransaction(conn);
    const { rows } = await conn.query('SELECT * FROM "order" WHERE uuid = $1 FOR UPDATE', [orderUuid]);
    const order = rows[0];
    const done = async (status, body) => { await commit(conn); return { status, body }; };
    if (!order) return await done(404, { error: 'no such order' });
    if (order.payment_method !== 'bench_gateway') return await done(400, { error: 'not a bench_gateway order' });
    if (it.metadata?.order_uuid !== order.uuid || it.amount_minor !== minor(order.grand_total) || String(it.currency).toUpperCase() !== order.currency) {
      return await done(400, { error: 'intent does not belong to this order or amount differs' });
    }
    if (it.status !== 'succeeded') return await done(409, { error: `intent ${it.status}`, payment_status: order.payment_status });
    const paid = await conn.query('SELECT 1 FROM payment_transaction WHERE payment_transaction_order_id = $1 AND transaction_type = $2 LIMIT 1',
      [order.order_id, 'online']);
    if (paid.rows.length) return await done(200, { order_id: order.uuid, payment_status: order.payment_status, already: true });
    if (order.payment_status !== 'pending') return await done(409, { error: `order payment_status ${order.payment_status}` });
    await conn.query(`INSERT INTO payment_transaction (payment_transaction_order_id, transaction_id, transaction_type, amount, payment_action)
      VALUES ($1, $2, 'online', $3, 'Automatic')`, [order.order_id, intentId, order.grand_total]);
    await updatePaymentStatus(order.order_id, 'bench_captured', conn);
    await addOrderActivityLog(order.order_id, `Payment captured by the bench gateway. Transaction ID: ${intentId}`, false, conn);
    await markOrderPlaced(order.order_id, conn);
    return await done(200, { order_id: order.uuid, payment_status: 'bench_captured' });
  } catch (e) {
    await rollback(conn).catch(() => conn.release());   // commit and rollback release the connection
    return { status: 500, body: { error: 'processing' } };   // the webhook's sender retries a 5xx
  }
}
