// Bulk admin operations alone, or alongside browse to measure lock contention (BUCKETS=admin,browse).
import { suite as funnel } from './funnel.js';
export function suite(A) { if (!__ENV.BUCKETS) __ENV.BUCKETS = 'admin'; __ENV.STANDALONE = '1'; return funnel(A); }
