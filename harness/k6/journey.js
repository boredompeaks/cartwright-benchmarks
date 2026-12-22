/**
 * Journey scenario entrypoint.
 *
 * One open-loop ramping-arrival-rate scenario: the arrival envelope is the
 * same seeded shape as combined-full.js, but every VU iteration runs one
 * complete shopper journey from journeys.yaml (steps in order, think time
 * between them) instead of one independent operation.
 *
 * VU bounds are sized by Little's law from the expected session duration and
 * the peak arrival rate, with a safety factor, and capped by BENCH_MAX_VUS.
 *
 * Env: PLATFORM, BENCH_BASE_URL, BENCH_PROFILE, BENCH_PHASE, BENCH_SEED,
 * BENCH_JOURNEY_PROFILE, BENCH_JOURNEY_ABANDON_SCALE, BENCH_SIGNED_IN_SHARE,
 * BENCH_GUEST_CHECKOUT, BENCH_JOURNEY_SAFETY_FACTOR, BENCH_MAX_VUS,
 * ADAPTER_DRIVER_URL, plus every BENCH_* key documented in harness/README.md.
 */

import { createJourneyRuntime } from './lib/harness.js';

const runtime = createJourneyRuntime({
  phase: __ENV.BENCH_PHASE || 'journey',
  profileName: __ENV.BENCH_PROFILE || 'full_ramp',
  matrixText: open('../../matrix.yaml'),
  journeysText: open('../../journeys.yaml'),
});

export const options = runtime.options;

export function setup() {
  return runtime.setup();
}

export default function (data) {
  runtime.runIteration(data);
}

export function handleSummary(data) {
  return runtime.handleSummary(data);
}
