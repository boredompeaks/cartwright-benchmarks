// Negative traffic alone (it also runs as the "fuzz" bucket inside funnel.js).
import { suite as funnel } from './funnel.js';
export function suite(A) { __ENV.BUCKETS = 'fuzz'; __ENV.STANDALONE = '1'; return funnel(A); }
