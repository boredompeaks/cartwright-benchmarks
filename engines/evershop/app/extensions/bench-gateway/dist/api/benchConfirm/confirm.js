import { payFromIntent } from '../../services/gateway.js';
export default async (request, response) => {
  const b = request.body || {};
  const r = await payFromIntent(typeof b.order_id === 'string' ? b.order_id : '', typeof b.intent_id === 'string' ? b.intent_id : '');
  response.status(r.status).json(r.status === 200 ? { data: r.body } : { error: { status: r.status, message: r.body.error } });
};
