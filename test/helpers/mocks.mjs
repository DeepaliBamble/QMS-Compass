// Local stand-ins for the licence server and the Anthropic API, bound to 127.0.0.1.
// The licence mock follows the same contract as license-server/server.py.
import crypto from 'node:crypto';
import http from 'node:http';

const DAY = 86_400;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  try { return JSON.parse(raw || '{}'); } catch { return {}; }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function makeSigningKey(kid = 'k1') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { kid, privateKey, publicPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

/** Signs exactly the bytes it ships, like the real server. */
export function signLicense(key, payload) {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8');
  return { kid: key.kid, payload: bytes.toString('base64'), signature: crypto.sign(null, bytes, key.privateKey).toString('base64') };
}

export async function startLicenseServer(key, { leaseDays = 30 } = {}) {
  const licenses = new Map();
  let offset = 0;
  const now = () => Math.floor(Date.now() / 1000) + offset;
  const fail = (res, status, code, message) => send(res, status, { detail: { code, message } });
  const issue = (res, k, row) => send(res, 200, {
    server_time: now(),
    license: signLicense(key, {
      v: 2, kid: key.kid, license_id: crypto.createHash('sha256').update(k).digest('hex').slice(0, 16),
      user_id: row.userId, user_name: row.userName, product: 'qms-compass', features: row.features,
      device_id: row.deviceId, issued_at: now(), expires_at: row.expiresAt,
      lease_expires_at: Math.min(row.expiresAt, now() + leaseDays * DAY),
    }),
  });

  const { server, url } = await listen(async (req, res) => {
    const body = await readJson(req);
    const row = licenses.get(body.license_key);
    if (!row) return fail(res, 404, 'invalid_license', 'License key not found');
    if (row.revoked) return fail(res, 403, 'revoked', 'This license has been revoked');
    if (now() >= row.expiresAt) return fail(res, 403, 'expired', 'License expired. Please renew.');
    if (req.url === '/api/activate') {
      if (!row.deviceId) row.deviceId = body.device_id;
      else if (row.deviceId !== body.device_id) return fail(res, 409, 'device_mismatch', 'License is bound to another device.');
      return issue(res, body.license_key, row);
    }
    if (req.url === '/api/sync') {
      if (row.deviceId !== body.device_id) return fail(res, 409, 'device_mismatch', 'License is bound to another device.');
      return issue(res, body.license_key, row);
    }
    if (req.url === '/api/device-reset') {
      if (row.userId !== body.user_id) return fail(res, 403, 'user_mismatch', 'User ID does not match this license');
      if (row.email && row.email.toLowerCase() !== String(body.email ?? '').trim().toLowerCase()) return fail(res, 403, 'user_mismatch', 'Email does not match this license');
      if (row.deviceId !== body.new_device_id) {
        if (row.resetsUsed >= 1 + row.extraResets) return fail(res, 403, 'reset_limit_reached', 'Device change limit reached, contact admin.');
        row.deviceId = body.new_device_id;
        row.resetsUsed += 1;
      }
      return issue(res, body.license_key, row);
    }
    return fail(res, 404, 'not_found', 'Not found');
  });

  return {
    url,
    add(k, { userId, userName = '', email = '', features = ['dmaic', 'human-factor', 'di-lifecycle', 'annex1'], days = 365 }) {
      licenses.set(k, { userId, userName, email, features, deviceId: null, resetsUsed: 0, extraResets: 0, revoked: false, issuedAt: now(), expiresAt: now() + days * DAY });
    },
    revoke(k) { licenses.get(k).revoked = true; },
    setOffset(seconds) { offset = seconds; },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Anthropic API stand-in. Keys starting with sk-ant-good are accepted. */
export async function startAnthropic() {
  const requests = [];
  const { server, url } = await listen(async (req, res) => {
    const keyOk = String(req.headers['x-api-key'] ?? '').startsWith('sk-ant-good');
    if (req.url.startsWith('/v1/models')) return send(res, keyOk ? 200 : 401, keyOk ? { data: [] } : { error: { type: 'authentication_error' } });
    if (req.url === '/v1/messages' && req.method === 'POST') {
      const body = await readJson(req);
      requests.push({ headers: req.headers, body });
      if (!keyOk) return send(res, 401, { error: { type: 'authentication_error' } });
      return send(res, 200, { content: [{ type: 'text', text: 'Here you go: {"hello":"world"}' }], stop_reason: 'end_turn' });
    }
    return send(res, 404, {});
  });
  return { url, requests, close: () => new Promise((r) => server.close(r)) };
}
