import { payFromIntent, verifySignature } from '../../services/gateway.js';
export default async (request, response) => {
  const raw = Buffer.isBuffer(request.body) ? request.body.toString('utf8') : '';
  if (!verifySignature(request.headers['x-mock-signature'], raw)) { response.status(400).json({ error: 'bad signature' }); return; }
  let ev; try { ev = JSON.parse(raw); } catch { response.status(400).json({ error: 'bad body' }); return; }
  if (ev.type !== 'payment_intent.succeeded' || !ev.data?.metadata?.order_uuid) { response.json({ ignored: ev.type }); return; }
  const r = await payFromIntent(ev.data.metadata.order_uuid, ev.data.intent_id);
  // a 5xx makes the gateway retry; a terminal answer (wrong order, already paid) is acknowledged
  response.status(r.status >= 500 ? r.status : 200).json(r.body);
};
