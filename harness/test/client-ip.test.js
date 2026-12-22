import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CLIENT_IP_CIDR,
  NON_ROUTABLE_IPV4_RANGES,
  applySimulatedClientIp,
  assertClientIpAssignments,
  assertClientIpCapacity,
  assertClientIpPoolIntegrity,
  clientIpForVu,
  clientIpMetadata,
  configuredVuCapacity,
  intToIpv4,
  ipv4ToInt,
  isNonRoutableIpv4,
  loadClientIpSimulation,
  parseIpv4Cidr,
} from '../src/client-ip.js';

const env = (values = {}) => (name) => values[name] ?? '';

test('client-IP simulation is off by default', () => {
  const config = loadClientIpSimulation(env());
  assert.equal(config.enabled, false);
  assert.equal(applySimulatedClientIp({}, 1, config)['X-Forwarded-For'], undefined);
  assert.deepEqual(clientIpMetadata(config), { enabled: false });
});

test('the default pool is the RFC 2544 range and maps VU N to the Nth address', () => {
  const config = loadClientIpSimulation(env({ BENCH_SIMULATE_CLIENT_IPS: '1' }));
  assert.equal(DEFAULT_CLIENT_IP_CIDR, '198.18.0.0/15');
  assert.equal(config.enabled, true);
  assert.equal(config.cidr, '198.18.0.0/15');
  assert.equal(config.poolSize, 131070);
  assert.equal(clientIpForVu(1, config), '198.18.0.1');
  assert.equal(clientIpForVu(2, config), '198.18.0.2');
  assert.equal(clientIpForVu(131070, config), '198.19.255.254');
  assert.throws(() => clientIpForVu(131071, config), /no assignment/);
});

test('only wholly non-routable pools are accepted', () => {
  assert.throws(
    () => loadClientIpSimulation(env({ BENCH_SIMULATE_CLIENT_IPS: '1', BENCH_SIMULATE_CLIENT_IP_CIDR: '8.8.8.0/24' })),
    /not fully non-routable/,
  );
  assert.throws(
    () => loadClientIpSimulation(env({ BENCH_SIMULATE_CLIENT_IPS: '1', BENCH_SIMULATE_CLIENT_IP_CIDR: '198.16.0.0/14' })),
    /not fully non-routable/,
    'a range straddling 198.18.0.0/15 is rejected',
  );
  for (const range of NON_ROUTABLE_IPV4_RANGES) {
    const first = range.cidr.split('/')[0];
    assert.equal(isNonRoutableIpv4(first), true, `${first} should be non-routable`);
  }
  assert.equal(isNonRoutableIpv4('8.8.8.8'), false);
});

test('explicit forwarding headers are preserved case-insensitively', () => {
  const config = loadClientIpSimulation(env({
    BENCH_SIMULATE_CLIENT_IPS: '1',
    BENCH_SIMULATE_CLIENT_IP_CIDR: '198.18.0.0/30',
  }));
  const preserved = applySimulatedClientIp({ 'x-forwarded-for': '203.0.113.9' }, 2, config);
  assert.equal(preserved['x-forwarded-for'], '203.0.113.9');
  assert.equal(
    Object.keys(preserved).filter((key) => key.toLowerCase() === 'x-forwarded-for').length,
    1,
  );
  const added = applySimulatedClientIp({ Accept: 'application/json' }, 2, config);
  assert.equal(added['X-Forwarded-For'], '198.18.0.2');
  assert.equal('X-Real-IP' in added, false, 'X-Real-IP stays opt-in');
  const realIp = loadClientIpSimulation(env({
    BENCH_SIMULATE_CLIENT_IPS: '1',
    BENCH_SIMULATE_CLIENT_IP_CIDR: '198.18.0.0/30',
    BENCH_SIMULATE_CLIENT_IP_REAL_IP: '1',
  }));
  assert.equal(applySimulatedClientIp({}, 2, realIp)['X-Real-IP'], '198.18.0.2');
});

test('pool capacity is validated before traffic', () => {
  const config = loadClientIpSimulation(env({
    BENCH_SIMULATE_CLIENT_IPS: '1',
    BENCH_SIMULATE_CLIENT_IP_CIDR: '198.18.0.0/30',
  }));
  assert.equal(config.poolSize, 2);
  assert.throws(() => assertClientIpAssignments(config, 3), /needs 3 unique VU addresses/);
  const report = assertClientIpAssignments(config, 2);
  assert.deepEqual([report.checked, report.first, report.last], [2, '198.18.0.1', '198.18.0.2']);
  assert.equal(assertClientIpPoolIntegrity(config).checked, 2);
  assert.throws(
    () => assertClientIpCapacity(config, { scenarios: { a: { maxVUs: 3 } } }),
    /needs 3 unique VU addresses/,
  );
  assert.equal(configuredVuCapacity({ scenarios: { a: { maxVUs: 4 }, b: { preAllocatedVUs: 2 } } }), 6);
});

test('CIDR parsing handles normal, /31 and /32 pools', () => {
  const normal = parseIpv4Cidr('198.18.0.0/15');
  assert.equal(normal.usableSize, 131070);
  assert.equal(intToIpv4(normal.usableFirst), '198.18.0.1');
  assert.equal(intToIpv4(normal.usableLast), '198.19.255.254');
  const pointToPoint = parseIpv4Cidr('198.18.0.0/31');
  assert.equal(pointToPoint.usableSize, 2);
  const single = parseIpv4Cidr('198.18.0.7/32');
  assert.equal(single.usableSize, 1);
  assert.equal(intToIpv4(single.usableFirst), '198.18.0.7');
  assert.equal(ipv4ToInt('198.18.0.7'), single.usableFirst);
});
