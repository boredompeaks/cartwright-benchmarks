/**
 * Deterministic, non-routable per-VU client IPs for origin proxy/throttle tests.
 *
 * This is a BENCHMARK-ONLY aid. It controls the X-Forwarded-For value the
 * origin sees; it does not prove anything about an Internet-facing edge. The
 * shared benchmark Nginx only honours a caller-supplied X-Forwarded-For when
 * BENCH_TRUST_CLIENT_XFF=1 (capacity profile), and that mode must never be
 * used for UAT or production.
 *
 * No k6 imports live here so Node tests can exercise the exact same code.
 */

export const DEFAULT_CLIENT_IP_CIDR = '198.18.0.0/15';

// RFC 1918 private space plus the RFC 2544 benchmark range. The whole
// configured CIDR must fit inside one of these; public/third-party space is
// rejected rather than trusting an operator to pick a safe address.
export const NON_ROUTABLE_IPV4_RANGES = [
  { cidr: '10.0.0.0/8', network: 0x0a000000, size: 2 ** 24 },
  { cidr: '172.16.0.0/12', network: 0xac100000, size: 2 ** 20 },
  { cidr: '192.168.0.0/16', network: 0xc0a80000, size: 2 ** 16 },
  { cidr: '198.18.0.0/15', network: 0xc6120000, size: 2 ** 17 },
];

function defaultReadEnv(name) {
  const source = typeof __ENV === 'undefined' ? {} : __ENV;
  const value = source[name];
  return value === undefined ? '' : String(value).trim();
}

function parseBoolean(raw, name) {
  const value = String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase();
  if (value === '') return false;
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  throw new Error(`${name} must be a boolean, got '${raw}'`);
}

export function ipv4ToInt(ip) {
  if (typeof ip === 'number') {
    if (!Number.isInteger(ip) || ip < 0 || ip > 0xffffffff) {
      throw new Error(`invalid IPv4 value '${ip}'`);
    }
    return ip;
  }
  const text = String(ip === undefined || ip === null ? '' : ip).trim();
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!match) throw new Error(`invalid IPv4 address '${text}'`);
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) {
    throw new Error(`invalid IPv4 address '${text}'`);
  }
  return (
    octets[0] * 0x1000000 + (octets[1] << 16) + (octets[2] << 8) + octets[3]
  ) >>> 0;
}

export function intToIpv4(value) {
  const ip = ipv4ToInt(value);
  return [
    Math.floor(ip / 0x1000000) % 256,
    Math.floor(ip / 0x10000) % 256,
    Math.floor(ip / 0x100) % 256,
    ip % 256,
  ].join('.');
}

export function parseIpv4Cidr(raw) {
  const text = String(raw === undefined || raw === null ? '' : raw).trim();
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(text);
  if (!match) throw new Error(`invalid IPv4 CIDR '${text}'`);
  const prefix = Number(match[2]);
  if (prefix < 0 || prefix > 32) throw new Error(`invalid IPv4 CIDR '${text}'`);
  const base = ipv4ToInt(match[1]);
  const size = 2 ** (32 - prefix);
  const network = Math.floor(base / size) * size;
  const broadcast = network + size - 1;
  // /31 point-to-point links and /32 single addresses are usable as-is;
  // larger pools exclude the network and directed-broadcast addresses.
  const usable =
    prefix <= 30
      ? { first: network + 1, last: broadcast - 1, size: size - 2 }
      : { first: network, last: broadcast, size };
  return {
    cidr: `${intToIpv4(network)}/${prefix}`,
    prefix,
    network,
    broadcast,
    size,
    usableFirst: usable.first,
    usableLast: usable.last,
    usableSize: usable.size,
  };
}

export function isNonRoutableIpv4(ip) {
  let value;
  try {
    value = ipv4ToInt(ip);
  } catch (_) {
    return false;
  }
  return NON_ROUTABLE_IPV4_RANGES.some(
    (range) => value >= range.network && value < range.network + range.size,
  );
}

function assertNonRoutablePool(parsed) {
  const allowed = NON_ROUTABLE_IPV4_RANGES.some(
    (range) =>
      parsed.network >= range.network &&
      parsed.broadcast < range.network + range.size,
  );
  if (!allowed) {
    throw new Error(
      `BENCH_SIMULATE_CLIENT_IP_CIDR '${parsed.cidr}' is not fully non-routable; ` +
        `use a range inside ${NON_ROUTABLE_IPV4_RANGES.map((range) => range.cidr).join(', ')}`,
    );
  }
}

/**
 * Read simulation controls. A caller-supplied reader keeps this module free of
 * k6 globals and makes the exact same validation usable in Node static tests.
 */
export function loadClientIpSimulation(readEnv = defaultReadEnv) {
  const read = typeof readEnv === 'function' ? readEnv : defaultReadEnv;
  const enabled = parseBoolean(read('BENCH_SIMULATE_CLIENT_IPS'), 'BENCH_SIMULATE_CLIENT_IPS');
  if (!enabled) {
    return { enabled: false, realIp: false, cidr: '', poolSize: 0 };
  }

  const parsed = parseIpv4Cidr(read('BENCH_SIMULATE_CLIENT_IP_CIDR') || DEFAULT_CLIENT_IP_CIDR);
  assertNonRoutablePool(parsed);

  const sizeRaw = String(read('BENCH_SIMULATE_CLIENT_IP_POOL_SIZE') || '').trim();
  let poolSize = parsed.usableSize;
  if (sizeRaw !== '') {
    if (!/^\d+$/.test(sizeRaw) || Number(sizeRaw) < 1) {
      throw new Error(
        `BENCH_SIMULATE_CLIENT_IP_POOL_SIZE must be a positive integer, got '${sizeRaw}'`,
      );
    }
    poolSize = Number(sizeRaw);
    if (poolSize > parsed.usableSize) {
      throw new Error(
        `BENCH_SIMULATE_CLIENT_IP_POOL_SIZE=${poolSize} exceeds the ` +
          `${parsed.usableSize} usable addresses in ${parsed.cidr}`,
      );
    }
  }

  return {
    enabled: true,
    cidr: parsed.cidr,
    network: parsed.network,
    broadcast: parsed.broadcast,
    first: parsed.usableFirst,
    last: parsed.usableFirst + poolSize - 1,
    poolSize,
    realIp: parseBoolean(
      read('BENCH_SIMULATE_CLIENT_IP_REAL_IP'),
      'BENCH_SIMULATE_CLIENT_IP_REAL_IP',
    ),
  };
}

/** VU 1 -> first pool address; VU N -> Nth address. Never wraps. */
export function clientIpForVu(vu, config) {
  if (!config || !config.enabled) return '';
  const index = Math.max(1, Math.floor(Number(vu) || 1));
  if (index > config.poolSize) {
    throw new Error(
      `simulated client IP pool ${config.cidr} has ${config.poolSize} unique addresses; ` +
        `VU ${index} has no assignment. Reduce max VUs or enlarge ` +
        'BENCH_SIMULATE_CLIENT_IP_CIDR / BENCH_SIMULATE_CLIENT_IP_POOL_SIZE.',
    );
  }
  return intToIpv4(config.first + index - 1);
}

function hasHeader(headers, name) {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/**
 * Add the simulated X-Forwarded-For (and optional X-Real-IP) unless the caller
 * already supplied that header. Explicit headers always win, case-insensitively.
 */
export function applySimulatedClientIp(headers, vu, config) {
  const base = headers || {};
  if (!config || !config.enabled) return base;
  const additions = {};
  if (!hasHeader(base, 'X-Forwarded-For')) {
    additions['X-Forwarded-For'] = clientIpForVu(vu, config);
  }
  if (config.realIp && !hasHeader(base, 'X-Real-IP')) {
    additions['X-Real-IP'] = clientIpForVu(vu, config);
  }
  return Object.keys(additions).length ? Object.assign({}, base, additions) : base;
}

/** k6's per-scenario VU upper bounds sum to a safe process-wide bound. */
export function configuredVuCapacity(options) {
  let total = 0;
  for (const scenario of Object.values((options && options.scenarios) || {})) {
    const candidates = [scenario.maxVUs, scenario.vus, scenario.preAllocatedVUs]
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (candidates.length) total += Math.max(...candidates);
  }
  return total;
}

/**
 * Verify every VU assignment in 1..maxVus is present, unique, and non-routable.
 * Throws when maxVus exceeds the configured pool, before any traffic is sent.
 */
export function assertClientIpAssignments(config, maxVus, label = 'configured workload') {
  if (!config || !config.enabled) return { enabled: false, checked: 0 };
  const requested = Math.max(0, Math.floor(Number(maxVus) || 0));
  if (requested > config.poolSize) {
    throw new Error(
      `${label}: BENCH_SIMULATE_CLIENT_IPS needs ${requested} unique VU addresses but ` +
        `${config.cidr} pool has ${config.poolSize}. Reduce max VUs or enlarge ` +
        'BENCH_SIMULATE_CLIENT_IP_CIDR / BENCH_SIMULATE_CLIENT_IP_POOL_SIZE.',
    );
  }
  const seen = new Set();
  for (let vu = 1; vu <= requested; vu += 1) {
    const value = ipv4ToInt(clientIpForVu(vu, config));
    if (!isNonRoutableIpv4(value)) {
      throw new Error(`${label}: VU ${vu} assignment ${intToIpv4(value)} is public/routable`);
    }
    if (value < config.first || value > config.last) {
      throw new Error(`${label}: VU ${vu} assignment ${intToIpv4(value)} is outside the pool`);
    }
    if (seen.has(value)) {
      throw new Error(`${label}: duplicate simulated client IP ${intToIpv4(value)}`);
    }
    seen.add(value);
  }
  return {
    enabled: true,
    checked: requested,
    cidr: config.cidr,
    poolSize: config.poolSize,
    first: intToIpv4(config.first),
    last: intToIpv4(config.last),
  };
}

/** Full-pool variant for static/tiny validation; O(poolSize). */
export function assertClientIpPoolIntegrity(config) {
  if (!config || !config.enabled) return { enabled: false, checked: 0 };
  return assertClientIpAssignments(config, config.poolSize, 'configured pool');
}

/** Init-time capacity check used by the combined/ramp runtimes. */
export function assertClientIpCapacity(config, options, label = 'k6 init') {
  return assertClientIpAssignments(config, configuredVuCapacity(options), label);
}

/** Bounded, non-secret metadata for the run summary. */
export function clientIpMetadata(config) {
  if (!config || !config.enabled) return { enabled: false };
  return {
    enabled: true,
    cidr: config.cidr,
    pool_size: config.poolSize,
    first: intToIpv4(config.first),
    last: intToIpv4(config.last),
    real_ip: config.realIp,
  };
}
