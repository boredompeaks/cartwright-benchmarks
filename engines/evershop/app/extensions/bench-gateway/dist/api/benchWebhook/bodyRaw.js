import bodyParser from 'body-parser';
// the signature covers the exact bytes, so this route keeps its raw body (as EverShop's Stripe webhook does)
export default (request, response, next) => { bodyParser.raw({ type: '*/*' })(request, response, next); };
