'use strict';
// Stable device fingerprint. Only a salted hash leaves the machine, never the raw id.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

function rawMachineId() {
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(out)?.[1] ?? null;
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 5000 });
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1] ?? null;
    }
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try {
        const id = fs.readFileSync(file, 'utf8').trim();
        if (id) return id;
      } catch { /* try next */ }
    }
  } catch { /* fall through */ }
  return null;
}

/**
 * @param {{ get: Function, set: Function }} store fallback install id lives here if the OS id is unavailable
 */
function deviceId(store) {
  let raw = rawMachineId();
  if (!raw) {
    raw = store.get('installId');
    if (!raw) {
      raw = crypto.randomUUID();
      store.set('installId', raw);
    }
  }
  return crypto.createHash('sha256').update(`qms-compass-device|${raw}`).digest('hex').slice(0, 32);
}

module.exports = { deviceId };
