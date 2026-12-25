// k6 run tests/k6_unit.js  — unit tests for classification and scenario building, inside the k6 runtime.
import { check, fail } from 'k6';
import { classify } from '../k6/lib/core.js';
import { funnelScenarios, ladderStages } from '../k6/lib/scenarios.js';
export const options = { iterations: 1, vus: 1, thresholds: { checks: ['rate==1'] } };
const cfg = JSON.parse(open(__ENV.BENCH_JSON));
export default function () {
  const C = (r, ctx) => classify(r, ctx);
  check(null, {
    '2xx ok': () => C({ status: 200 }, { bucket: 'browse' }) === 'ok',
    'k6 http error code is not a network error': () => C({ status: 404, errorCode: 1404 }, { bucket: 'fuzz' }) === 'rejected',
    'timeout is fail': () => C({ status: 0, errorCode: 1050 }, { bucket: 'browse' }) === 'fail',
    'dial error is fail': () => C({ status: 0, errorCode: 1212 }, { bucket: 'cart' }) === 'fail',
    '429 shed': () => C({ status: 429 }, { bucket: 'browse' }) === 'shed',
    '503 + Retry-After shed': () => C({ status: 503, headers: { 'Retry-After': '1' } }, { bucket: 'browse' }) === 'shed',
    '503 without Retry-After fail': () => C({ status: 503, headers: {} }, { bucket: 'browse' }) === 'fail',
    'fuzz 5xx without internals is fail_500': () => C({ status: 500 }, { bucket: 'fuzz' }) === 'fail_500',
    'fuzz 5xx with a stack trace is a leak': () => C({ status: 500, body: 'Traceback (most recent call last):' }, { bucket: 'fuzz' }) === 'fail_leak',
    'fuzz stack trace on 400 is a leak': () => C({ status: 400, body: 'Error\n    at f (/app/x.js:10:3)' }, { bucket: 'fuzz' }) === 'fail_leak',
    'fuzz SQL text is a leak': () => C({ status: 200, body: 'ERROR: syntax error at or near "OR"' }, { bucket: 'fuzz' }) === 'fail_leak',
    'undeclared 4xx is functional error': () => C({ status: 409 }, { bucket: 'checkout' }) === 'fail_4xx',
    'declared 4xx is rejected': () => C({ status: 409 }, { bucket: 'checkout', expect: [409] }) === 'rejected',
    'GraphQL error on 200 is functional error': () => C({ status: 200 }, { bucket: 'cart', bodyError: 'x' }) === 'fail_4xx',
    '5xx elsewhere fail': () => C({ status: 502 }, { bucket: 'checkout' }) === 'fail',
  });
  const sc = funnelScenarios(cfg, { LADDER: '100,200', PLATEAU_S: '300', WARMUP_S: '120' });
  const total = (b) => sc[b].stages[sc[b].stages.length - 1].target / 60;
  let sum = 0; for (const b of Object.keys(cfg.mix)) sum += total(b);
  check(sc, {
    'one scenario per bucket': () => Object.keys(sc).length === Object.keys(cfg.mix).length,
    'bucket rates sum to the total': () => Math.abs(sum - 200) < 0.5,
    'browse is 58 %': () => Math.abs(total('browse') - 116) < 0.1,
    'integer rates': () => Object.values(sc).every((s) => s.stages.every((x) => Number.isInteger(x.target))),
    'warmup + 2 plateaus with ramps': () => sc.browse.stages.length === 6,
  });
  const cal = funnelScenarios(cfg, { LADDER: '100', PLATEAU_S: '300', WARMUP_S: '0' }, { checkout: 2 });
  check(cal, { 'calibration halves iteration rate': () => cal.checkout.stages[1].target === 240 });
  const st = funnelScenarios(cfg, { LADDER: '50', PLATEAU_S: '60', WARMUP_S: '0', BUCKETS: 'fuzz', STANDALONE: '1' });
  check(st, { 'standalone bucket takes the whole rate': () => st.fuzz.stages[1].target === 3000 && Object.keys(st).length === 1 });
}
