// Contract test: the app's licence client against the real Python licence server
// (license-server/, run with its own venv). Skipped if the venv is missing.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { LicenseManager } = require('../src/main/licensing.js');

const SERVER_DIR = path.resolve('license-server');
const PY = path.join(SERVER_DIR, '.venv', 'bin', 'python');
const skip = !existsSync(PY) && 'license-server/.venv not set up';
const TOKEN = 'integration-admin-token-0123456789abcdef';
const tmp = mkdtempSync(path.join(os.tmpdir(), 'qms-lic-'));
const procs = [];

const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function serve(appName, port, env) {
  const p = spawn(PY, ['-m', 'uvicorn', `server:${appName}`, '--host', '127.0.0.1', '--port', String(port), '--log-level', 'warning'], { cwd: SERVER_DIR, env: { ...process.env, ...env } });
  procs.push(p);
  for (let i = 0; i < 100; i += 1) {
    try { await fetch(`http://127.0.0.1:${port}/`); return `http://127.0.0.1:${port}`; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error(`${appName} did not start`);
}

let pub; let admin; let publicPem;

function client(deviceId, store = new Map()) {
  const s = { get: (k) => store.get(k), set: (k, v) => store.set(k, v), delete: (k) => store.delete(k) };
  return new LicenseManager({
    store: s, publicKeys: { k1: publicPem }, deviceId,
    transport: async (p, body) => { const r = await fetch(pub + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; },
  });
}

async function createLicence(fields) {
  const r = await fetch(`${admin}/admin/licenses`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': TOKEN }, body: JSON.stringify(fields) });
  assert.equal(r.status, 200);
  return (await r.json()).license_key;
}
const adminPost = (p) => fetch(`${admin}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-token': TOKEN }, body: '{}' });

describe('licence client ⇄ real licence server', { skip }, () => {
  before(async () => {
    const keys = path.join(tmp, 'keys');
    await new Promise((res, rej) => spawn(PY, ['keygen.py', keys], { cwd: SERVER_DIR, stdio: 'ignore' }).on('exit', (c) => (c ? rej(new Error('keygen')) : res())));
    publicPem = readFileSync(path.join(keys, 'public.pem'), 'utf8');
    const env = { LICENSE_DB: path.join(tmp, 'l.db'), LICENSE_PRIVATE_KEY: path.join(keys, 'private.pem'), ADMIN_TOKEN: TOKEN, RATE_LIMIT_PER_IP: '0', RATE_LIMIT_PER_KEY: '0' };
    [pub, admin] = await Promise.all([serve('public_app', await freePort(), env), serve('admin_app', await freePort(), env)]);
  });
  after(() => procs.forEach((p) => p.kill()));

  test('activate, then the licence verifies offline with a 30-day lease', async () => {
    const key = await createLicence({ user_id: 'U100', user_name: 'Zoë Ångström', email: 'zoe@example.com' });
    const a = client('device-A');
    const r = await a.activate(key.toLowerCase());
    assert.equal(r.ok, true, r.message);
    const s = a.evaluate();
    assert.equal(s.state, 'ACTIVE');
    assert.equal(s.userName, 'Zoë Ångström');
    assert.equal(s.leaseDaysLeft, 30);
    assert.deepEqual(s.features, ['dmaic', 'human-factor', 'di-lifecycle', 'annex1']);
  });

  test('device change: once per year with the right email; old device locks at its next check', async () => {
    const key = await createLicence({ user_id: 'U200', email: 'u200@example.com' });
    const a = client('device-A');
    await a.activate(key);
    const b = client('device-B');
    assert.equal((await b.deviceReset({ licenseKey: key, userId: 'U200', email: 'wrong@example.com' })).code, 'user_mismatch');
    assert.equal((await b.deviceReset({ licenseKey: key, userId: 'U200', email: ' U200@example.com ' })).ok, true);
    assert.equal(b.evaluate().state, 'ACTIVE');
    await a.sync();
    assert.equal(a.evaluate().state, 'DEVICE_MISMATCH');
    const c = client('device-C');
    const third = await c.deviceReset({ licenseKey: key, userId: 'U200', email: 'u200@example.com' });
    assert.equal(third.message, 'Device change limit reached, contact admin.');
    assert.equal((await adminPost(`/admin/licenses/${key}/allow-reset`)).status, 200);
    assert.equal((await c.deviceReset({ licenseKey: key, userId: 'U200', email: 'u200@example.com' })).ok, true);
  });

  test('revocation reaches the app at its next check', async () => {
    const key = await createLicence({ user_id: 'U300', email: 'u300@example.com' });
    const a = client('device-A');
    await a.activate(key);
    assert.equal((await adminPost(`/admin/licenses/${key}/revoke`)).status, 200);
    await a.sync();
    assert.equal(a.evaluate().state, 'REVOKED');
  });

  test('restricted features come through', async () => {
    const key = await createLicence({ user_id: 'U400', email: 'u400@example.com', features: ['annex1'] });
    const a = client('device-A');
    await a.activate(key);
    assert.deepEqual(a.evaluate().features, ['annex1']);
  });
});
