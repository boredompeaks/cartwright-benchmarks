// Fixed-work admin check (not gated): the admin bucket alone at the same operations per minute on every engine
// (ADMIN_OPS_PER_MIN, default 30), so latency and errors of the same admin work can be compared side by side.
// The gated benchmark keeps admin at 2% of requests; this answers "does an engine hold up under another's batch volume".
import { suite as funnel } from './funnel.js';
export function suite(A) { __ENV.BUCKETS = 'admin'; __ENV.STANDALONE = '1'; __ENV.ADMIN_OPS_PER_MIN = __ENV.ADMIN_OPS_PER_MIN || '30'; return funnel(A); }
