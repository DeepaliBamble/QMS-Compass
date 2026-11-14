// Unit tests for the licence client (plain Node).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';
import { makeSigningKey, signLicense } from './helpers/mocks.mjs';

const require = createRequire(import.meta.url);
const { LicenseManager } = require('../src/main/licensing.js');

const DAY = 86_400;
const T0 = 1_800_000_000;
const KEY = makeSigningKey('k1');
const OTHER = makeSigningKey('k1'); // same kid, different key: forged

function memoryStore() {
  const m = new Map();
  return { get: (k) => m.get(k), set: (k, v) => m.set(k, v), delete: (k) => m.delete(k), m };
}

function payload(over = {}) {
  return {
    v: 2, kid: 'k1', license_id: 'abc', user_id: 'U001', user_name: 'Åsa Ñúñez 李', product: 'qms-compass',
    features: ['dmaic'], device_id: 'dev-A', issued_at: T0, expires_at: T0 + 365 * DAY, lease_expires_at: T0 + 30 * DAY, ...over,
  };
}

function manager({ now = T0, transport, store = memoryStore(), device = 'dev-A' } = {}) {
  const clock = { t: now };
  const lm = new LicenseManager({
    store, publicKeys: { k1: KEY.publicPem }, deviceId: device, transport: transport ?? (async () => ({ status: 0 })), now: () => clock.t,
  });
  return { lm, store, clock };
}

const ok = (p = payload(), serverTime = T0) => async () => ({ status: 200, data: { license: signLicense(KEY, p), server_time: serverTime } });
const err = (status, code, message = 'x') => async () => ({ status, data: { detail: { code, message } } });

describe('licence client', () => {
  test('not activated until a licence is stored', () => {
    assert.equal(manager().lm.evaluate().state, 'NOT_ACTIVATED');
  });

  test('activation stores a verified licence; non-ASCII names survive', async () => {
    const { lm } = manager({ transport: ok() });
    const r = await lm.activate(' qms-aaaa-bbbb ');
    assert.equal(r.ok, true);
    const s = lm.evaluate();
    assert.equal(s.state, 'ACTIVE');
    assert.equal(s.userName, 'Åsa Ñúñez 李');
    assert.equal(s.leaseDaysLeft, 30);
    assert.deepEqual(s.features, ['dmaic']);
  });

  test('a forged or altered licence is INVALID', async () => {
    const { lm, store } = manager({ transport: ok() });
    await lm.activate('QMS-AAAA-BBBB');
    store.set('license', signLicense(OTHER, payload()));
    assert.equal(lm.evaluate().state, 'INVALID');
    const real = signLicense(KEY, payload());
    const tampered = JSON.parse(Buffer.from(real.payload, 'base64').toString());
    tampered.expires_at += 365 * DAY;
    store.set('license', { ...real, payload: Buffer.from(JSON.stringify(tampered)).toString('base64') });
    assert.equal(lm.evaluate().state, 'INVALID');
  });

  test('the server response must also be signed correctly', async () => {
    const { lm } = manager({ transport: async () => ({ status: 200, data: { license: signLicense(OTHER, payload()) } }) });
    assert.equal((await lm.activate('QMS-AAAA-BBBB')).code, 'bad_signature');
    assert.equal(lm.evaluate().state, 'NOT_ACTIVATED');
  });

  test('wrong product or version is INVALID', async () => {
    for (const bad of [{ product: 'other' }, { v: 1 }, { features: 'all' }]) {
      const { lm, store } = manager();
      store.set('license', signLicense(KEY, payload(bad)));
      assert.equal(lm.evaluate().state, 'INVALID', JSON.stringify(bad));
    }
  });

  test('licence for another device is DEVICE_MISMATCH', () => {
    const { lm, store } = manager({ device: 'dev-B' });
    store.set('license', signLicense(KEY, payload()));
    assert.equal(lm.evaluate().state, 'DEVICE_MISMATCH');
  });

  test('lease runs out after 30 days offline; a check-in renews it', async () => {
    const { lm, clock } = manager({ transport: ok() });
    await lm.activate('QMS-AAAA-BBBB');
    clock.t = T0 + 31 * DAY;
    assert.equal(lm.evaluate().state, 'LEASE_EXPIRED');
    assert.equal(lm.syncDue(), true);
    lm.transport = ok(payload({ lease_expires_at: clock.t + 30 * DAY }), clock.t);
    assert.equal((await lm.sync()).ok, true);
    assert.equal(lm.evaluate().state, 'ACTIVE');
  });

  test('expired after the term, with no grace period', async () => {
    const { lm, clock } = manager({ transport: ok(payload({ lease_expires_at: T0 + 400 * DAY })) });
    await lm.activate('QMS-AAAA-BBBB');
    clock.t = T0 + 365 * DAY;
    assert.equal(lm.evaluate().state, 'EXPIRED');
  });

  test('clock moved backwards locks the app until it is corrected', async () => {
    const { lm, clock } = manager({ transport: ok() });
    await lm.activate('QMS-AAAA-BBBB');
    clock.t = T0 + 5 * DAY;
    assert.equal(lm.evaluate().state, 'ACTIVE');
    clock.t = T0 + 2 * DAY;
    assert.equal(lm.evaluate().state, 'CLOCK_TAMPERED');
    clock.t = T0 + 5 * DAY;
    assert.equal(lm.evaluate().state, 'ACTIVE');
  });

  test('a clock set before the licence was signed is caught on first use', async () => {
    const { lm, store, clock } = manager();
    store.set('license', signLicense(KEY, payload({ issued_at: T0 + 2 * DAY })));
    clock.t = T0;
    assert.equal(lm.evaluate().state, 'CLOCK_TAMPERED');
  });

  test('server time moves the clock guard forward', async () => {
    const { lm, clock } = manager({ transport: ok(payload(), T0 + 3 * DAY) });
    await lm.activate('QMS-AAAA-BBBB');
    clock.t = T0 + DAY;
    assert.equal(lm.evaluate().state, 'CLOCK_TAMPERED');
  });

  test('revocation from the server sticks offline, and survives until a good response', async () => {
    const { lm } = manager({ transport: ok() });
    await lm.activate('QMS-AAAA-BBBB');
    lm.transport = err(403, 'revoked');
    const r = await lm.sync();
    assert.equal(r.ok, false);
    assert.equal(lm.evaluate().state, 'REVOKED');
    lm.transport = async () => ({ status: 0 });
    assert.equal(lm.evaluate().state, 'REVOKED');
  });

  test('device moved elsewhere: server says device_mismatch, app locks', async () => {
    const { lm } = manager({ transport: ok() });
    await lm.activate('QMS-AAAA-BBBB');
    lm.transport = err(409, 'device_mismatch');
    await lm.sync();
    assert.equal(lm.evaluate().state, 'DEVICE_MISMATCH');
  });

  test('device reset sends user id and email and adopts the new licence', async () => {
    let sent;
    const { lm } = manager({ device: 'dev-B', transport: async (p, body) => { sent = { p, body }; return ok(payload({ device_id: 'dev-B' }))(); } });
    const r = await lm.deviceReset({ licenseKey: 'qms-aaaa-bbbb', userId: ' U001 ', email: 'a@b.c ' });
    assert.equal(r.ok, true);
    assert.deepEqual(sent, { p: '/api/device-reset', body: { license_key: 'QMS-AAAA-BBBB', user_id: 'U001', new_device_id: 'dev-B', email: 'a@b.c' } });
    assert.equal(lm.evaluate().state, 'ACTIVE');
  });

  test('reset limit message comes from the server verbatim', async () => {
    const { lm } = manager({ transport: err(403, 'reset_limit_reached', 'Device change limit reached, contact admin.') });
    const r = await lm.deviceReset({ licenseKey: 'QMS-AAAA-BBBB', userId: 'U001' });
    assert.equal(r.message, 'Device change limit reached, contact admin.');
  });

  test('offline calls report offline and change nothing', async () => {
    const { lm } = manager();
    assert.equal((await lm.activate('QMS-AAAA-BBBB')).code, 'offline');
    assert.equal(lm.evaluate().state, 'NOT_ACTIVATED');
  });

  test('a transport that throws counts as offline', async () => {
    const { lm } = manager({ transport: async () => { throw new Error('boom'); } });
    assert.equal((await lm.activate('QMS-AAAA-BBBB')).code, 'offline');
  });

  test('malformed keys are rejected before any network call', async () => {
    let called = false;
    const { lm } = manager({ transport: async () => { called = true; return { status: 0 }; } });
    assert.equal((await lm.activate('x')).code, 'format');
    assert.equal(called, false);
  });

  test('sync is due only near the end of the lease or when locked for a fixable reason', async () => {
    const { lm, clock } = manager({ transport: ok() });
    assert.equal(lm.syncDue(), false);
    await lm.activate('QMS-AAAA-BBBB');
    assert.equal(lm.syncDue(), false);
    clock.t = T0 + 6 * DAY;
    assert.equal(lm.syncDue(), true);
  });
});
