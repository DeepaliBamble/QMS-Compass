'use strict';
// Licence checks. Plain Node (no Electron) so it can be unit-tested.
//
// The licence server signs the exact UTF-8 bytes of a JSON payload with Ed25519. The app keeps
// that signed file and verifies it offline with public keys built into the app. Each file is a
// 30-day lease inside a 1-year term: the app renews it silently whenever it is online, so a
// device change or revocation reaches every device within 30 days.
const crypto = require('node:crypto');

const CLOCK_TOLERANCE = 300; // seconds
const DAY = 86_400;

const MESSAGES = {
  ACTIVE: 'Licence active.',
  NOT_ACTIVATED: 'Enter your licence key to activate QMS Compass on this computer.',
  INVALID: 'The licence on this computer is damaged or was changed. Enter your licence key again.',
  DEVICE_MISMATCH: 'This licence is registered to another computer. Use "Change device" to move it here.',
  CLOCK_TAMPERED: "This computer's date and time moved backwards. Correct the clock, then try again.",
  EXPIRED: 'Licence expired, please renew.',
  LEASE_EXPIRED: 'QMS Compass needs to check your licence. Connect to the internet, then select "Check now".',
  REVOKED: 'This licence has been revoked. Contact your administrator.',
};

const SERVER_STATE_FOR_CODE = { revoked: 'REVOKED', device_mismatch: 'DEVICE_MISMATCH', expired: 'EXPIRED' };

class LicenseManager {
  /**
   * @param {object} o
   * @param {{get: Function, set: Function, delete: Function}} o.store  persistent, encrypted
   * @param {Record<string, string>} o.publicKeys  kid -> PEM
   * @param {string} o.deviceId
   * @param {(path: string, body: object) => Promise<{status: number, data: any}>} o.transport  status 0 = offline
   * @param {string} [o.product]
   * @param {() => number} [o.now]  unix seconds
   */
  constructor({ store, publicKeys, deviceId, transport, product = 'qms-compass', now = () => Math.floor(Date.now() / 1000) }) {
    this.store = store;
    this.keys = Object.fromEntries(Object.entries(publicKeys).map(([kid, pem]) => [kid, crypto.createPublicKey(pem)]));
    this.deviceId = deviceId;
    this.transport = transport;
    this.product = product;
    this.now = now;
  }

  /** Verifies a signed licence and returns its payload, or throws. */
  verify(lic) {
    if (!lic || typeof lic.payload !== 'string' || typeof lic.signature !== 'string' || typeof lic.kid !== 'string') {
      throw new Error('malformed licence');
    }
    const key = this.keys[lic.kid];
    if (!key) throw new Error(`unknown signing key ${lic.kid}`);
    const bytes = Buffer.from(lic.payload, 'base64');
    if (!crypto.verify(null, bytes, key, Buffer.from(lic.signature, 'base64'))) throw new Error('bad signature');
    const p = JSON.parse(bytes.toString('utf8'));
    const ints = ['issued_at', 'expires_at', 'lease_expires_at'].every((k) => Number.isInteger(p[k]));
    if (p.v !== 2 || p.kid !== lic.kid || p.product !== this.product || !ints || !Array.isArray(p.features)
      || typeof p.device_id !== 'string' || typeof p.user_id !== 'string') {
      throw new Error('licence is not for this product or version');
    }
    return p;
  }

  /** Remembers the latest time seen; false if the clock went backwards beyond tolerance. */
  clockOk(now, signedAt = 0) {
    // The clock can never legitimately be before the newest signed time we have seen.
    const last = Math.max(Number(this.store.get('lastSeen') ?? 0), signedAt);
    if (now + CLOCK_TOLERANCE < last) return false;
    if (now > last) this.store.set('lastSeen', now);
    return true;
  }

  /** Works fully offline. state === 'ACTIVE' means the tools may be used. */
  evaluate() {
    const now = this.now();
    const out = (state, extra = {}) => ({ state, message: MESSAGES[state], deviceId: this.deviceId, ...extra });
    const serverState = this.store.get('serverState');
    if (serverState === 'REVOKED') return out('REVOKED');
    const lic = this.store.get('license');
    if (!lic) return out('NOT_ACTIVATED');
    let p;
    try {
      p = this.verify(lic);
    } catch {
      return out('INVALID');
    }
    const info = {
      userId: p.user_id, userName: p.user_name, features: p.features,
      expiresAt: p.expires_at, leaseExpiresAt: p.lease_expires_at, lastSync: this.store.get('lastSync') ?? null,
    };
    if (serverState === 'DEVICE_MISMATCH' || p.device_id !== this.deviceId) return out('DEVICE_MISMATCH', info);
    if (!this.clockOk(now, p.issued_at)) return out('CLOCK_TAMPERED', info);
    if (serverState === 'EXPIRED' || now >= p.expires_at) return out('EXPIRED', info);
    if (now >= p.lease_expires_at) return out('LEASE_EXPIRED', info);
    return out('ACTIVE', {
      ...info,
      daysLeft: Math.ceil((p.expires_at - now) / DAY),
      leaseDaysLeft: Math.ceil((p.lease_expires_at - now) / DAY),
    });
  }

  async call(path, body, key) {
    let res;
    try {
      res = await this.transport(path, body);
    } catch {
      res = { status: 0, data: null };
    }
    const { status, data } = res;
    if (status === 0) return { ok: false, code: 'offline', message: 'Cannot reach the licence server. Check your internet connection.' };
    if (status === 200) {
      let p;
      try {
        p = this.verify(data?.license);
      } catch {
        return { ok: false, code: 'bad_signature', message: 'The licence server sent a licence this app cannot verify.' };
      }
      if (p.device_id !== this.deviceId) return { ok: false, code: 'device_mismatch', message: MESSAGES.DEVICE_MISMATCH };
      this.store.set('license', data.license);
      this.store.set('licenseKey', key);
      this.store.set('lastSync', this.now());
      this.store.delete('serverState');
      if (Number.isInteger(data.server_time) && data.server_time > Number(this.store.get('lastSeen') ?? 0)) {
        this.store.set('lastSeen', data.server_time);
      }
      return { ok: true, message: 'Licence updated.', status: this.evaluate() };
    }
    const detail = data?.detail && typeof data.detail === 'object' ? data.detail : {};
    const code = typeof detail.code === 'string' ? detail.code : `http_${status}`;
    if (SERVER_STATE_FOR_CODE[code]) this.store.set('serverState', SERVER_STATE_FOR_CODE[code]);
    const message = typeof detail.message === 'string' ? detail.message.slice(0, 300) : `Licence server error (${status}).`;
    return { ok: false, code, message, status: this.evaluate() };
  }

  activate(licenseKey) {
    const key = String(licenseKey ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9-]{8,64}$/.test(key)) return Promise.resolve({ ok: false, code: 'format', message: 'That does not look like a licence key.' });
    return this.call('/api/activate', { license_key: key, device_id: this.deviceId }, key);
  }

  sync() {
    const key = this.store.get('licenseKey');
    if (!key) return Promise.resolve({ ok: false, code: 'not_activated', message: MESSAGES.NOT_ACTIVATED });
    return this.call('/api/sync', { license_key: key, device_id: this.deviceId }, key);
  }

  deviceReset({ licenseKey, userId, email }) {
    const key = String(licenseKey ?? '').trim().toUpperCase();
    const body = { license_key: key, user_id: String(userId ?? '').trim(), new_device_id: this.deviceId };
    if (email) body.email = String(email).trim();
    return this.call('/api/device-reset', body, key);
  }

  /** True when an online check is due: lease in its last `withinDays`, or the app is locked for a reason sync can fix. */
  syncDue(withinDays = 25) {
    const s = this.evaluate();
    if (['LEASE_EXPIRED', 'EXPIRED', 'DEVICE_MISMATCH'].includes(s.state)) return Boolean(this.store.get('licenseKey'));
    return s.state === 'ACTIVE' && s.leaseDaysLeft <= withinDays;
  }
}

module.exports = { LicenseManager, MESSAGES };
