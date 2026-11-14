#!/usr/bin/env node
// Installs a licence-signing PUBLIC key into the app (src/main/license-keys.json).
//   npm run licence:install-key -- license-server/keys/public.pem [kid]
// Keep old kids when rotating so licences signed with the previous key still verify.
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [pemPath, kid = 'k1'] = process.argv.slice(2);
if (!pemPath) { console.error('usage: install-licence-key <public.pem> [kid]'); process.exit(2); }
const pem = readFileSync(pemPath, 'utf8');
const key = crypto.createPublicKey(pem);
if (key.asymmetricKeyType !== 'ed25519') { console.error(`not an Ed25519 public key: ${key.asymmetricKeyType}`); process.exit(1); }
if (/PRIVATE KEY/.test(pem)) { console.error('that is a PRIVATE key; never ship it'); process.exit(1); }
const file = new URL('../src/main/license-keys.json', import.meta.url);
let keys = {};
try { keys = JSON.parse(readFileSync(file, 'utf8')); } catch { /* new file */ }
keys[kid] = key.export({ type: 'spki', format: 'pem' });
writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`);
console.log(`Installed key "${kid}". Kids in the app: ${Object.keys(keys).join(', ')}`);
