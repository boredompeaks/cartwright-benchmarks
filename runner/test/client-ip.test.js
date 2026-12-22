'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  enabledFromEnv,
  headersToObject,
  withForwardedHeaders,
  installClientIpForwarding,
  runWithClientIp,
  clientIpContextFromRequest,
} = require('../lib/client-ip');

test('forwarding is opt-in', () => {
  assert.equal(enabledFromEnv({}), false);
  assert.equal(enabledFromEnv({ BENCH_SIMULATE_CLIENT_IPS: '0' }), false);
  assert.equal(enabledFromEnv({ BENCH_SIMULATE_CLIENT_IPS: '1' }), true);
  assert.equal(enabledFromEnv({ BENCH_SIMULATE_CLIENT_IPS: 'true' }), true);
});

test('forwarding headers never overwrite an explicit adapter header', () => {
  const context = { xff: '198.18.0.7', realIp: '198.18.0.7' };
  const added = withForwardedHeaders({ Accept: 'application/json' }, context);
  assert.equal(added['X-Forwarded-For'], '198.18.0.7');
  assert.equal(added['X-Real-IP'], '198.18.0.7');
  const preserved = withForwardedHeaders({ 'x-forwarded-for': '203.0.113.1' }, context);
  assert.equal(preserved['x-forwarded-for'], '203.0.113.1');
  assert.equal(
    Object.keys(preserved).filter((key) => key.toLowerCase() === 'x-forwarded-for').length,
    1,
  );
  assert.deepEqual(withForwardedHeaders(null, context)['X-Forwarded-For'], '198.18.0.7');
});

test('header bags normalize objects, flat arrays and Headers', () => {
  assert.deepEqual(headersToObject({ A: '1' }), { A: '1' });
  assert.deepEqual(headersToObject(['A', '1', 'B', '2']), { A: '1', B: '2' });
  assert.deepEqual(headersToObject([['A', '1']]), { A: '1' });
  assert.deepEqual(headersToObject(new Headers({ A: '1' })), { a: '1' });
  assert.deepEqual(headersToObject(undefined), {});
});

test('the driver POST headers become the forwarding context', () => {
  assert.deepEqual(
    clientIpContextFromRequest({ headers: { 'x-forwarded-for': '198.18.0.2' } }),
    { xff: '198.18.0.2', realIp: '' },
  );
  assert.equal(clientIpContextFromRequest({ headers: {} }), null);
});

test('node:http requests carry the per-dispatch X-Forwarded-For', async () => {
  let received = null;
  const server = http.createServer((req, res) => {
    received = req.headers['x-forwarded-for'];
    res.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const forwarding = installClientIpForwarding({ env: { BENCH_SIMULATE_CLIENT_IPS: '1' } });
  try {
    await runWithClientIp({ xff: '198.18.0.7' }, () => new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    }));
    assert.equal(received, '198.18.0.7');
    received = null;
    await runWithClientIp(null, () => new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/`, (res) => {
        res.resume();
        res.on('end', resolve);
      }).on('error', reject);
    }));
    assert.equal(received, undefined, 'without a context nothing is added');
  } finally {
    forwarding.uninstall();
    await new Promise((resolve) => server.close(resolve));
  }
});
