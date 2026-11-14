'use strict';
// Build- and run-time settings. Release builds (package.json qms.build = "release", set by
// electron-builder extraMetadata) ignore every environment override below.
const fs = require('node:fs');
const path = require('node:path');
const pkg = require('../../package.json');

const qms = pkg.qms ?? {};
const isRelease = qms.build === 'release';
const isDev = !isRelease;
const TEST = isDev && process.env.QMS_TEST === '1';
const devEnv = (name) => (isDev ? process.env[name] : undefined);

/** Licence-signing public keys, by key id. Release keys live in license-keys.json. */
function loadPublicKeys() {
  const file = devEnv('QMS_LICENSE_PUBKEYS') ?? path.join(__dirname, 'license-keys.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** Optional admin-managed file listing extra hostnames that may be resolved (e.g. a corporate proxy). */
function machineAllowHosts() {
  const file = process.platform === 'win32'
    ? path.join(process.env.ProgramData || 'C:\\ProgramData', 'QMS Compass', 'network.json')
    : process.platform === 'darwin'
      ? '/Library/Application Support/QMS Compass/network.json'
      : '/etc/qms-compass/network.json';
  try {
    const hosts = JSON.parse(fs.readFileSync(file, 'utf8')).allowHosts ?? [];
    return hosts.filter((h) => typeof h === 'string' && /^[a-z0-9.-]{1,253}$/i.test(h));
  } catch {
    return [];
  }
}

function origin(url) {
  const u = new URL(url);
  if (isRelease && u.protocol !== 'https:') throw new Error(`${url} must use https in release builds`);
  return u.origin;
}

const licenseOrigin = origin(devEnv('QMS_LICENSE_URL') ?? qms.licenseUrl ?? 'https://license.invalid');
const aiOrigin = origin(devEnv('QMS_AI_ORIGIN') ?? 'https://api.anthropic.com');

module.exports = Object.freeze({
  isRelease,
  isDev,
  TEST,
  product: 'qms-compass',
  licenseOrigin,
  aiOrigin,
  publicKeys: loadPublicKeys(),
  defaultModel: qms.defaultModel ?? 'claude-sonnet-5-5',
  /** The only URL prefixes the app may contact. Everything else is blocked. */
  egressPrefixes: [`${aiOrigin}/v1/messages`, `${aiOrigin}/v1/models`, `${licenseOrigin}/api/`],
  /** The only hostnames Chromium may resolve. */
  resolvableHosts: [...new Set([new URL(aiOrigin).hostname, new URL(licenseOrigin).hostname, ...machineAllowHosts()])],
  testDeviceId: TEST ? process.env.QMS_TEST_DEVICE_ID : undefined,
  testUserData: TEST ? process.env.QMS_TEST_USERDATA : undefined,
  testDownloads: TEST ? process.env.QMS_TEST_DOWNLOADS : undefined,
});
