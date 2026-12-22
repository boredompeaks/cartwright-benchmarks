/**
 * Declarative shopper journeys -> deterministic session state machine.
 *
 * journeys.yaml describes archetypes (browse-only, cart abandon, guest or
 * signed-in checkout, refunds, COD, admin order ops, ...). A session is seeded
 * from (run seed, session index) using the shared hash helpers, so the same
 * inputs always replay the same path without shared state between VUs.
 *
 * The machine is intentionally small:
 *
 *   loadJourneys(text)          parse + validate journeys.yaml
 *   pickJourney(seed, i, w)      weighted, deterministic archetype choice
 *   startSession({...})         seed one session
 *   nextStep(state)             next instruction to execute (or done)
 *   applyStepResult(state, r)   absorb one dispatch result, maybe abandon
 *   isComplete(state)           completed or abandoned
 *
 * A step is one canonical adapter operation. Branch nodes choose a step list
 * from a condition (`signed_in`, `guest`, `has_cart`, `order_exists`,
 * `guest_checkout_supported`). Abandonment is a seeded per-step draw, scaled
 * by BENCH_JOURNEY_ABANDON_SCALE; a failed dispatch always abandons.
 *
 * Guest sessions never silently reuse a signed-in identity: a guest journey
 * is forced to identity `guest`, and a guest checkout either runs with no
 * session or abandons with `guest_checkout_unsupported`.
 */

import { hashUnit, hashString } from './rng.js';
import { parseLooseYaml } from './yaml.js';
import { ALL_OPERATIONS } from './dispatch.js';

export const JOURNEY_CONDITIONS = Object.freeze([
  'signed_in', 'guest', 'has_cart', 'order_exists', 'guest_checkout_supported',
]);

export const JOURNEY_AUDIENCES = Object.freeze(['any', 'guest', 'customer', 'staff']);

export const JOURNEY_ABANDON_REASONS = Object.freeze([
  'abandoned', 'step_failed', 'capability_gap', 'guest_checkout_unsupported',
  'max_steps', 'cart_abandoned', 'checkout_abandoned', 'payment_failed',
]);

export const DEFAULT_THINK_TIME = Object.freeze({
  distribution: 'uniform', min_ms: 0, max_ms: 0, median_ms: 0, sigma: 0.5, mean_ms: 0, value_ms: 0,
});

const CART_OPERATIONS = Object.freeze(['cartAdd', 'cartUpdate', 'cartRemove', 'couponApply']);

function number(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp01(value) {
  return Math.min(1, Math.max(0, number(value, 0)));
}

function envNumber(env, key, fallback) {
  if (env && env[key] !== undefined && env[key] !== '') return number(env[key], fallback);
  return fallback;
}

/** Inverse standard-normal CDF (Acklam's rational approximation). */
export function inverseNormal(probability) {
  const p = Math.min(1 - 1e-12, Math.max(1e-12, Number(probability) || 0));
  const a = [-3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2,
    1.38357751867269e2, -3.066479806614716e1, 2.506628277459239];
  const b = [-5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2,
    6.680131188771972e1, -1.328068155288572e1];
  const c = [-7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838,
    -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416];
  const plow = 0.02425;
  const phigh = 1 - plow;
  if (p < plow) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > phigh) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5])
      / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  const q = p - 0.5;
  const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
    / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/** Normalize the flexible think-time YAML shapes into one spec. */
export function normalizeThinkTime(raw, fallback = DEFAULT_THINK_TIME) {
  if (raw === undefined || raw === null) return { ...fallback };
  if (typeof raw === 'number') {
    return { ...DEFAULT_THINK_TIME, distribution: 'constant', value_ms: raw, min_ms: raw, max_ms: raw, median_ms: raw };
  }
  if (Array.isArray(raw)) {
    const min = number(raw[0], 0);
    const max = number(raw[1], min);
    return { ...DEFAULT_THINK_TIME, distribution: 'uniform', min_ms: min, max_ms: max, median_ms: (min + max) / 2 };
  }
  const distribution = String(raw.distribution ?? raw.type ?? 'uniform').toLowerCase();
  const min = number(raw.min_ms ?? raw.minMs, fallback.min_ms ?? 0);
  const max = number(raw.max_ms ?? raw.maxMs, Math.max(min, fallback.max_ms ?? min));
  const median = number(raw.median_ms ?? raw.medianMs, (min + max) / 2);
  return {
    distribution,
    min_ms: min,
    max_ms: max,
    median_ms: median,
    sigma: number(raw.sigma, 0.5),
    mean_ms: number(raw.mean_ms ?? raw.meanMs, median),
    value_ms: number(raw.value_ms ?? raw.valueMs, median),
  };
}

/**
 * Sample a think time (ms) from a spec at one uniform draw. Deterministic:
 * the same (spec, uniform) always yields the same value, and the result is
 * clamped to the configured [min, max].
 */
export function sampleThinkTime(spec, uniform) {
  const resolved = normalizeThinkTime(spec);
  const u = clamp01(uniform);
  const spread = Math.max(0, resolved.max_ms - resolved.min_ms);
  let value;
  switch (resolved.distribution) {
    case 'constant':
      value = resolved.value_ms;
      break;
    case 'exponential': {
      const mean = Math.max(1e-9, resolved.mean_ms);
      value = resolved.min_ms + -mean * Math.log(1 - Math.min(1 - 1e-12, u));
      break;
    }
    case 'lognormal': {
      const median = Math.max(1e-9, resolved.median_ms);
      value = Math.exp(Math.log(median) + resolved.sigma * inverseNormal(u));
      break;
    }
    case 'uniform':
    default:
      value = resolved.min_ms + spread * u;
      break;
  }
  if (!Number.isFinite(value)) value = resolved.min_ms;
  if (resolved.max_ms > resolved.min_ms) return Math.min(resolved.max_ms, Math.max(resolved.min_ms, value));
  return Math.max(0, value);
}

function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.branch !== undefined && raw.branch !== null) {
    const branch = typeof raw.branch === 'object' ? raw.branch : { on: String(raw.branch) };
    return {
      type: 'branch',
      on: String(branch.on ?? branch.condition ?? ''),
      then: normalizeSteps(branch.then ?? branch.if_true ?? branch.ifTrue ?? []),
      else: normalizeSteps(branch.else ?? branch.if_false ?? branch.ifFalse ?? []),
      when: branch.when ?? raw.when ?? null,
    };
  }
  if (raw.abandon !== undefined && raw.abandon !== null && typeof raw.abandon === 'object') {
    return {
      type: 'abandon',
      reason: String(raw.abandon.reason ?? 'abandoned'),
      probability: clamp01(raw.abandon.probability ?? 1),
      when: raw.when ?? null,
    };
  }
  if (raw.op !== undefined && raw.op !== null) {
    return {
      type: 'op',
      op: String(raw.op),
      action: raw.action ?? null,
      resource: raw.resource ?? null,
      as: raw.as ?? null,
      product_pool: raw.product_pool ?? raw.productPool ?? null,
      when: raw.when ?? raw.condition ?? null,
      params: raw.params && typeof raw.params === 'object' ? { ...raw.params } : null,
      think: raw.think !== undefined ? normalizeThinkTime(raw.think)
        : (raw.think_ms !== undefined ? normalizeThinkTime(raw.think_ms) : null),
      abandon: raw.abandon === undefined || raw.abandon === null ? null : number(raw.abandon, null),
    };
  }
  return null;
}

function normalizeSteps(raw) {
  const list = Array.isArray(raw) ? raw : (raw ? [raw] : []);
  return list.map(normalizeStep).filter(Boolean);
}

function normalizeAbandon(raw, fallback = 0.02) {
  if (raw === undefined || raw === null) return { default: fallback, steps: {} };
  if (typeof raw === 'number') return { default: raw, steps: {} };
  if (typeof raw === 'object') {
    const steps = {};
    const source = raw.steps && typeof raw.steps === 'object' ? raw.steps : raw;
    for (const [key, value] of Object.entries(source)) {
      if (key === 'default') continue;
      if (typeof value === 'number') steps[key] = value;
    }
    return { default: number(raw.default, fallback), steps };
  }
  return { default: fallback, steps: {} };
}

function normalizeProfile(name, raw = {}) {
  return {
    name,
    abandonScale: number(raw.abandon_scale ?? raw.abandonScale, 1),
    signedInShare: clamp01(number(raw.signed_in_share ?? raw.signedInShare, 0.5)),
    stepServiceMs: Math.max(0, number(raw.step_service_ms ?? raw.stepServiceMs, 350)),
    serviceSigma: Math.max(0, number(raw.service_sigma ?? raw.serviceSigma, 0.6)),
    serviceTailWeight: clamp01(number(raw.service_tail_weight ?? raw.serviceTailWeight, 0.5)),
    maxSteps: Math.max(1, number(raw.max_steps ?? raw.maxSteps, 40)),
    weights: raw.weights && typeof raw.weights === 'object' ? { ...raw.weights } : {},
    branchProbabilities: raw.branch_probabilities && typeof raw.branch_probabilities === 'object'
      ? { ...raw.branch_probabilities }
      : {},
    thinkTime: normalizeThinkTime(raw.think_time ?? raw.thinkTime),
  };
}

function normalizeJourney(name, raw = {}) {
  return {
    name,
    weight: Math.max(0, number(raw.weight, 1)),
    audience: String(raw.audience ?? 'any').toLowerCase(),
    description: raw.description ? String(raw.description) : '',
    forbidLogin: Boolean(raw.forbid_login ?? raw.forbidLogin),
    think: raw.think_time !== undefined || raw.thinkTime !== undefined
      ? normalizeThinkTime(raw.think_time ?? raw.thinkTime)
      : null,
    abandon: normalizeAbandon(raw.abandon),
    maxSteps: raw.max_steps !== undefined || raw.maxSteps !== undefined
      ? Math.max(1, number(raw.max_steps ?? raw.maxSteps, 40))
      : null,
    steps: normalizeSteps(raw.steps),
  };
}

/** Recursively collect operation steps (used for validation and sizing). */
export function collectOperations(steps = []) {
  const operations = [];
  for (const step of steps) {
    if (!step) continue;
    if (step.type === 'op') operations.push(step);
    else if (step.type === 'branch') {
      operations.push(...collectOperations(step.then), ...collectOperations(step.else));
    }
  }
  return operations;
}

export function countOperations(steps = []) {
  return collectOperations(steps).length;
}

function hasLogin(steps = []) {
  return collectOperations(steps).some((step) => step.op === 'login' || step.op === 'register');
}

/** Parse, normalize and validate journeys.yaml. Throws on structural errors. */
export function loadJourneys(text, { env = {} } = {}) {
  const doc = parseLooseYaml(text) || {};
  const errors = [];
  const rawProfiles = doc.profiles && typeof doc.profiles === 'object' ? doc.profiles : {};
  const profiles = {};
  for (const [name, raw] of Object.entries(rawProfiles)) profiles[name] = normalizeProfile(name, raw);
  if (!Object.keys(profiles).length) profiles.default = normalizeProfile('default', {});

  const requestedProfile = env.BENCH_JOURNEY_PROFILE
    ? String(env.BENCH_JOURNEY_PROFILE)
    : null;
  const profileName = requestedProfile || doc.default_profile || 'default';
  const profile = profiles[profileName];
  if (!profile) {
    const known = Object.keys(profiles).sort().join(', ');
    const source = requestedProfile ? 'BENCH_JOURNEY_PROFILE' : 'default_profile';
    throw new Error(`unknown journey profile "${profileName}" from ${source}; known profiles: ${known}`);
  }

  const rawJourneys = doc.journeys && typeof doc.journeys === 'object' ? doc.journeys : {};
  const journeys = {};
  for (const [name, raw] of Object.entries(rawJourneys)) {
    const journey = normalizeJourney(name, raw);
    if (!journey.steps.length) errors.push(`journey ${name} has no steps`);
    if (!JOURNEY_AUDIENCES.includes(journey.audience)) errors.push(`journey ${name} has unknown audience ${journey.audience}`);
    if (journey.audience === 'guest' && hasLogin(journey.steps)) {
      errors.push(`journey ${name} is guest-only but contains a login/register step`);
    }
    if (journey.forbidLogin && hasLogin(journey.steps)) {
      errors.push(`journey ${name} forbids login but contains a login/register step`);
    }
    const walk = (steps) => {
      for (const step of steps) {
        if (step.type === 'op' && !ALL_OPERATIONS.includes(step.op)) {
          errors.push(`journey ${name} references unknown operation ${step.op}`);
        }
        if (step.type === 'branch') {
          if (!JOURNEY_CONDITIONS.includes(step.on)) errors.push(`journey ${name} branches on unknown condition ${step.on}`);
          walk(step.then);
          walk(step.else);
        }
      }
    };
    walk(journey.steps);
    journeys[name] = journey;
  }
  if (!Object.keys(journeys).length) errors.push('journeys.yaml declares no journeys');

  if (errors.length) throw new Error(`invalid journeys.yaml: ${errors.join('; ')}`);

  const weights = {};
  for (const journey of Object.values(journeys)) {
    const multiplier = number(profile.weights?.[journey.name], 1);
    weights[journey.name] = Math.max(0, journey.weight * multiplier);
  }
  const abandonScale = envNumber(env, 'BENCH_JOURNEY_ABANDON_SCALE', profile.abandonScale);
  const model = {
    version: number(doc.version, 1),
    profileName: profile.name,
    profile,
    abandonScale,
    journeys,
    list: Object.values(journeys),
    weights,
  };
  return model;
}

function weightedEntries(weights) {
  if (!weights) return [];
  if (Array.isArray(weights)) {
    return weights.map((entry) => {
      if (Array.isArray(entry)) return { name: String(entry[0]), weight: number(entry[1], 0) };
      if (typeof entry === 'string') return { name: entry, weight: 1 };
      return { name: String(entry.name ?? entry.journey ?? ''), weight: number(entry.weight, 0) };
    });
  }
  return Object.entries(weights).map(([name, weight]) => ({ name, weight: number(weight, 0) }));
}

/**
 * Deterministic weighted journey choice from (seed, session index).
 * Stateless, so two VUs that see the same tuple agree.
 */
export function pickJourney(seed, index, weights) {
  const entries = weightedEntries(weights).filter((entry) => entry.name);
  if (!entries.length) return null;
  const total = entries.reduce((sum, entry) => sum + Math.max(0, entry.weight), 0);
  const uniform = hashUnit(seed, 'journey', index);
  if (total <= 0) return entries[Math.min(entries.length - 1, Math.floor(uniform * entries.length))].name;
  let threshold = uniform * total;
  for (const entry of entries) {
    threshold -= Math.max(0, entry.weight);
    if (threshold < 0) return entry.name;
  }
  return entries[entries.length - 1].name;
}

/** Resolve one named condition against a session state. */
export function conditionValue(state, condition) {
  switch (String(condition ?? '')) {
    case '':
    case 'always':
      return true;
    case 'signed_in':
      return Boolean(state?.signedIn);
    case 'guest':
      return !state?.signedIn;
    case 'has_cart':
      return Boolean(state?.hasCart);
    case 'order_exists':
      return Boolean(state?.orderExists);
    case 'guest_checkout_supported':
      return Boolean(state?.guestCheckoutSupported);
    default:
      return false;
  }
}

function matchesWhen(instruction, state) {
  const when = instruction?.when;
  if (when === undefined || when === null || when === '') return true;
  const conditions = Array.isArray(when) ? when : [when];
  return conditions.every((condition) => conditionValue(state, condition));
}

function drawUnit(state, ...parts) {
  return hashUnit(state.seed, 'journey', state.index, ...parts);
}

function abandon(state, reason) {
  // Idempotent: the first terminal reason wins. A later failed dispatch, a
  // repeated applyStepResult, or a second abandon control never overwrites it
  // or creates a second terminal event.
  if (!state || state.abandoned || state.completed) return state;
  state.abandoned = true;
  state.abandonReason = String(reason || 'abandoned');
  state.current = null;
  return state;
}

/** The single terminal outcome of a session, or null while it is running. */
export function terminalOutcome(state) {
  if (state?.abandoned) return { outcome: 'abandoned', reason: state.abandonReason };
  if (state?.completed) return { outcome: 'completed', reason: 'completed' };
  return null;
}

/**
 * Stable dispatch identity for one logical step.
 *
 * Deterministic from (run id, VU id, iteration, step ordinal) and therefore
 * identical across retries of the same step. It travels as the
 * `X-Bench-Dispatch-Id` request header only: it is never a metric tag, so it
 * cannot blow up cardinality.
 */
export function dispatchIdFor({ runId = '', vuId = 0, iteration = 0, stepOrdinal = 0 } = {}) {
  // JSON-encode the tuple: a run id containing '|' must not collide with a
  // different (vuId, iteration, stepOrdinal) split.
  const digest = hashString(JSON.stringify([String(runId), Number(vuId), Number(iteration), Number(stepOrdinal)]));
  return `bench-${digest.toString(16).padStart(8, '0')}`;
}

/** Seed one deterministic session. */
export function startSession({
  model = null,
  journey = null,
  seed = 0,
  index = 0,
  identity = 'guest',
  guestCheckoutSupported = true,
  hasCart = false,
  orderExists = false,
  env = {},
} = {}) {
  const spec = typeof journey === 'string' ? model?.journeys?.[journey] : journey;
  if (!spec) throw new Error(`unknown journey ${String(journey)}`);
  const profile = model?.profile || normalizeProfile('default', {});
  const abandonScale = envNumber(env, 'BENCH_JOURNEY_ABANDON_SCALE', model?.abandonScale ?? profile.abandonScale);
  const requested = identity === 'customer' || identity === 'staff' ? identity : 'guest';
  // A guest archetype is always a guest; a staff archetype starts signed out
  // unless the caller already holds a staff identity. Never reuse a signed-in
  // identity for a guest journey.
  let effective = requested;
  if (spec.audience === 'guest') effective = 'guest';
  else if (spec.audience === 'staff' && requested !== 'staff') effective = 'guest';
  const signedIn = effective !== 'guest';
  const maxSteps = spec.maxSteps ?? profile.maxSteps ?? 40;
  return {
    journey: spec.name,
    spec,
    profile,
    seed,
    index,
    abandonScale,
    identity: effective,
    signedIn,
    hasCart: Boolean(hasCart),
    orderExists: Boolean(orderExists),
    guestCheckoutSupported: Boolean(guestCheckoutSupported),
    stepOrdinal: 0,
    executed: 0,
    maxSteps,
    stack: [{ steps: spec.steps, index: 0 }],
    current: null,
    completed: false,
    abandoned: false,
    abandonReason: null,
    history: [],
  };
}

export function isComplete(state) {
  return Boolean(state?.completed || state?.abandoned);
}

/**
 * Advance to the next executable step.
 *
 * Returns `{done:true, reason}` when the journey completed or abandoned, or
 * `{done:false, step, operation, thinkMs, ...}` when an operation should be
 * dispatched. Branch nodes and guarded steps are resolved internally.
 */
export function nextStep(state) {
  if (!state) return { done: true, reason: 'no_state' };
  if (isComplete(state)) {
    return { done: true, reason: state.abandonReason || (state.completed ? 'completed' : 'abandoned'), state };
  }
  while (state.stack.length) {
    const frame = state.stack[state.stack.length - 1];
    if (frame.index >= frame.steps.length) {
      state.stack.pop();
      continue;
    }
    const instruction = frame.steps[frame.index];
    frame.index += 1;
    if (!instruction || !matchesWhen(instruction, state)) continue;

    if (instruction.type === 'branch') {
      const chosen = conditionValue(state, instruction.on) ? instruction.then : instruction.else;
      state.stack.push({ steps: chosen, index: 0 });
      continue;
    }
    if (instruction.type === 'abandon') {
      if (instruction.probability >= 1 || drawUnit(state, 'control-abandon', instruction.reason) < instruction.probability) {
        abandon(state, instruction.reason);
        return { done: true, reason: state.abandonReason, state };
      }
      continue;
    }
    if (instruction.type !== 'op') continue;

    // A guest checkout without adapter support ends the session cleanly,
    // before any dispatch, and never borrows a signed-in identity.
    if (instruction.op === 'checkout' && !state.signedIn && !state.guestCheckoutSupported) {
      abandon(state, 'guest_checkout_unsupported');
      return { done: true, reason: state.abandonReason, state };
    }
    if (state.executed >= state.maxSteps) {
      abandon(state, 'max_steps');
      return { done: true, reason: state.abandonReason, state };
    }

    const thinkSpec = instruction.think || state.spec.think || state.profile.thinkTime || DEFAULT_THINK_TIME;
    const thinkMs = Math.round(sampleThinkTime(thinkSpec, drawUnit(state, 'think', instruction.op, state.stepOrdinal)));
    state.current = instruction;
    return {
      done: false,
      step: instruction,
      operation: instruction.op,
      thinkMs,
      stepOrdinal: state.stepOrdinal,
      identity: state.identity,
      signedIn: state.signedIn,
    };
  }
  state.completed = true;
  return { done: true, reason: 'completed', state };
}

function effectiveAbandonProbability(state, step) {
  const base = state.spec.abandon?.steps?.[step.op] ?? state.spec.abandon?.default ?? 0;
  const stepOverride = step.abandon;
  const probability = stepOverride === null || stepOverride === undefined ? base : stepOverride;
  return clamp01(number(probability, 0) * number(state.abandonScale, 1));
}

/**
 * Order existence comes from what the adapter actually returned: an order id
 * or an explicit order-ready flag. A successful checkout call alone is not
 * evidence that an order exists (some adapters only create it on pay, and a
 * response may omit the handle).
 */
export function orderExistsFromResult(operation, result) {
  if (!result || typeof result !== 'object') return false;
  const hasId = (value) => value !== undefined && value !== null && value !== '';
  if (hasId(result.orderId) || hasId(result.order_id)) return true;
  if (result.order && hasId(result.order.id)) return true;
  if (result.orderReady === true) return true;
  // session.js treats a checkout result's top-level id as the created order.
  if (operation === 'checkout' && hasId(result.id)) return true;
  return false;
}

/**
 * Absorb one dispatch result.
 *
 * Successful steps update the session facts (signed in, cart), then a seeded
 * abandonment draw may end the session. Order existence is derived only from
 * the adapter record, never assumed from the operation name. A failed
 * dispatch always abandons: `capability_gap` stays distinguishable from
 * `step_failed`.
 */
export function applyStepResult(state, result = {}) {
  if (!state || isComplete(state) || !state.current) return state;
  const step = state.current;
  state.current = null;
  state.stepOrdinal += 1;
  state.executed += 1;
  const ok = result?.ok !== false && !result?.error;
  const outcome = result?.outcome || (ok ? 'ok' : 'unexpected_error');
  state.history.push({ op: step.op, ok, outcome, action: step.action || null });

  if (!ok) {
    abandon(state, result?.capabilityGap ? 'capability_gap' : 'step_failed');
    return state;
  }
  if (step.op === 'login' || step.op === 'register') {
    state.signedIn = true;
    state.identity = step.as === 'staff' ? 'staff' : 'customer';
  } else if (step.op === 'logout') {
    state.signedIn = false;
    state.identity = 'guest';
  }
  if (CART_OPERATIONS.includes(step.op)) state.hasCart = true;
  if (step.op === 'checkout') state.hasCart = false;
  if (orderExistsFromResult(step.op, result?.result ?? result)) state.orderExists = true;

  const probability = effectiveAbandonProbability(state, step);
  if (probability > 0 && drawUnit(state, 'step-abandon', step.op, state.stepOrdinal) < probability) {
    abandon(state, 'abandoned');
  }
  return state;
}

/** Median think time of a spec. */
export function thinkTimeMedian(spec) {
  const resolved = normalizeThinkTime(spec);
  if (resolved.distribution === 'constant') return resolved.value_ms;
  if (resolved.distribution === 'exponential') return resolved.mean_ms * Math.log(2);
  if (resolved.distribution === 'lognormal') return resolved.median_ms;
  return (resolved.min_ms + resolved.max_ms) / 2;
}

/**
 * MEAN think time of a spec. This is what VU sizing must use: for a
 * lognormal, E[X] = median * exp(sigma^2 / 2), which is larger than the
 * median (sigma 0.6 -> +20%).
 */
export function thinkTimeMean(spec) {
  const resolved = normalizeThinkTime(spec);
  switch (resolved.distribution) {
    case 'constant':
      return resolved.value_ms;
    case 'exponential':
      return resolved.mean_ms;
    case 'lognormal':
      return resolved.median_ms * Math.exp((resolved.sigma ** 2) / 2);
    case 'uniform':
    default:
      return (resolved.min_ms + resolved.max_ms) / 2;
  }
}

export const DEFAULT_BRANCH_PROBABILITY = 0.5;

/**
 * Probability of one branch condition.
 *
 * Explicit `branchProbabilities[condition]` wins. Otherwise the only
 * conditions with a principled source are `signed_in` (profile share) and
 * `guest` (its complement); everything else falls back to the documented
 * default (0.5) rather than pretending to know.
 */
export function branchProbability(condition, {
  branchProbabilities = {}, signedInShare = 0.5, defaultProbability = DEFAULT_BRANCH_PROBABILITY,
} = {}) {
  const name = String(condition ?? '');
  if (branchProbabilities && Object.prototype.hasOwnProperty.call(branchProbabilities, name)) {
    return clamp01(branchProbabilities[name]);
  }
  if (name === '' || name === 'always') return 1;
  if (name === 'signed_in') return clamp01(signedInShare);
  if (name === 'guest') return 1 - clamp01(signedInShare);
  return clamp01(defaultProbability);
}

/**
 * Expected number of executed operation steps in one journey.
 *
 * Unlike countOperations() this does not walk both branch arms: a branch
 * contributes `p * then + (1 - p) * else`, with p derived from the condition
 * (or the configurable default). Guards are treated as probabilistic skips,
 * abandon controls and per-step abandon probabilities truncate the remaining
 * steps, and survival is propagated through the branch so later steps are not
 * over-counted.
 */
export function expectedJourneySteps(journeyOrSteps, {
  branchProbabilities = {},
  signedInShare = 0.5,
  defaultBranchProbability = DEFAULT_BRANCH_PROBABILITY,
  abandonScale = 1,
  abandon = null,
} = {}) {
  const steps = Array.isArray(journeyOrSteps) ? journeyOrSteps : (journeyOrSteps?.steps || []);
  const journeyAbandon = abandon || journeyOrSteps?.abandon || { default: 0, steps: {} };
  const probabilityFor = (condition) => branchProbability(condition, {
    branchProbabilities, signedInShare, defaultProbability: defaultBranchProbability,
  });
  const walk = (list, survival) => {
    let expected = 0;
    let alive = survival;
    for (const instruction of list) {
      if (!instruction || alive <= 0) continue;
      if (instruction.type === 'branch') {
        const probability = probabilityFor(instruction.on);
        const thenArm = walk(instruction.then, alive);
        const elseArm = walk(instruction.else, alive);
        expected += probability * thenArm.expected + (1 - probability) * elseArm.expected;
        alive = probability * thenArm.survival + (1 - probability) * elseArm.survival;
        continue;
      }
      if (instruction.type === 'abandon') {
        alive *= 1 - clamp01(instruction.probability);
        continue;
      }
      if (instruction.type !== 'op') continue;
      const conditions = instruction.when === undefined || instruction.when === null || instruction.when === ''
        ? []
        : (Array.isArray(instruction.when) ? instruction.when : [instruction.when]);
      const guard = conditions.reduce((probability, condition) => probability * probabilityFor(condition), 1);
      expected += alive * guard;
      const base = instruction.abandon ?? journeyAbandon.steps?.[instruction.op] ?? journeyAbandon.default ?? 0;
      const stepAbandon = clamp01(number(base, 0) * number(abandonScale, 1));
      alive *= 1 - guard * stepAbandon;
    }
    return { expected, survival: alive };
  };
  return walk(steps, 1).expected;
}

/**
 * Expected session duration in ms, used for Little's-law VU sizing.
 *
 *   steps      = expectedJourneySteps(branch probabilities, abandonment)
 *   think      = MEAN think time of the journey/profile distribution
 *   service    = mean + tailWeight * (p95 - mean), lognormal per step
 *   duration   = steps * (service + think)
 *
 * A pilot measurement wins over all of it:
 * BENCH_JOURNEY_OBSERVED_SESSION_S (or observedSessionSeconds).
 *
 * Remaining assumptions, stated honestly: branch conditions are independent
 * and their probabilities are profile defaults (only signed_in has a real
 * source); the walk does not track fact changes such as login or checkout; and
 * service time is one lognormal per step, not a per-operation profile.
 */
export function estimateSessionDurationMs(model, {
  stepServiceMs,
  serviceSigma,
  serviceP95Ms,
  serviceTailWeight,
  branchProbabilities,
  signedInShare,
  defaultBranchProbability,
  abandonScale,
  observedSessionSeconds,
  env = {},
} = {}) {
  const profile = model?.profile || normalizeProfile('default', {});
  const observed = number(
    observedSessionSeconds ?? envNumber(env, 'BENCH_JOURNEY_OBSERVED_SESSION_S', null),
    null,
  );
  if (observed !== null && observed > 0) return observed * 1000;

  const medianService = Math.max(0, number(stepServiceMs, profile.stepServiceMs));
  const sigma = Math.max(0, number(
    serviceSigma ?? envNumber(env, 'BENCH_JOURNEY_SERVICE_SIGMA', profile.serviceSigma),
    0.6,
  ));
  const meanService = medianService * Math.exp((sigma ** 2) / 2);
  const modeledP95 = medianService * Math.exp(1.645 * sigma);
  const p95Service = Math.max(meanService, number(
    serviceP95Ms ?? envNumber(env, 'BENCH_JOURNEY_SERVICE_P95_MS', null),
    modeledP95,
  ));
  const tailWeight = clamp01(number(
    serviceTailWeight ?? envNumber(env, 'BENCH_JOURNEY_SERVICE_TAIL_WEIGHT', profile.serviceTailWeight),
    0.5,
  ));
  const effectiveService = meanService + tailWeight * (p95Service - meanService);

  const resolvedBranches = branchProbabilities ?? profile.branchProbabilities ?? {};
  const resolvedSignedIn = number(signedInShare, profile.signedInShare ?? 0.5);
  const resolvedDefault = number(
    defaultBranchProbability ?? envNumber(env, 'BENCH_JOURNEY_BRANCH_DEFAULT', null),
    DEFAULT_BRANCH_PROBABILITY,
  );
  const resolvedAbandonScale = number(abandonScale, model?.abandonScale ?? profile.abandonScale ?? 1);

  const list = model?.list || [];
  const weights = model?.weights || {};
  let weighted = 0;
  let total = 0;
  for (const journey of list) {
    const weight = Math.max(0, number(weights[journey.name], journey.weight));
    if (weight <= 0) continue;
    const steps = expectedJourneySteps(journey, {
      branchProbabilities: resolvedBranches,
      signedInShare: resolvedSignedIn,
      defaultBranchProbability: resolvedDefault,
      abandonScale: resolvedAbandonScale,
    });
    const think = thinkTimeMean(journey.think || profile.thinkTime);
    weighted += weight * steps * (effectiveService + think);
    total += weight;
  }
  return total > 0 ? weighted / total : 0;
}

/**
 * Guest-checkout capability resolution.
 *
 * Precedence: an explicit BENCH_GUEST_CHECKOUT env override, then an adapter
 * capability when the caller actually has one, then the documented default.
 * The source travels with the value so run metadata never claims a capability
 * was inferred when it was not.
 */
export function resolveGuestCheckoutSupport({ env = {}, capability = null } = {}) {
  const raw = env.BENCH_GUEST_CHECKOUT;
  if (raw !== undefined && raw !== null && raw !== '') {
    const text = String(raw).toLowerCase();
    const supported = !['0', 'false', 'no', 'off'].includes(text);
    return { supported, source: 'env' };
  }
  if (capability !== null && capability !== undefined) {
    const value = typeof capability === 'object'
      ? (capability.guestCheckout ?? capability.guest_checkout ?? capability.status)
      : capability;
    const supported = typeof value === 'string'
      ? ['supported', 'partial', 'ok', 'yes', 'true'].includes(value.toLowerCase())
      : Boolean(value);
    return { supported, source: 'adapter_capability' };
  }
  return { supported: true, source: 'default' };
}
