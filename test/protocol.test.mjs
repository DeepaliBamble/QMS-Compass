// Unit tests for the app:// file server (runs in plain Node, no Electron).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { createHandler } = require('../src/main/protocol.js');

const root = mkdtempSync(path.join(os.tmpdir(), 'qms-proto-'));
const modRoot = path.join(root, 'modules', 'dmaic');
const shared = path.join(root, 'shared');
mkdirSync(path.join(modRoot, 'sub'), { recursive: true });
mkdirSync(path.join(shared, 'vendor'), { recursive: true });
writeFileSync(path.join(modRoot, 'index.html'), '<!doctype html><p>hi</p>');
writeFileSync(path.join(modRoot, 'app-1.js'), 'void 0;');
writeFileSync(path.join(shared, 'vendor', 'lib.js'), 'void 1;');
writeFileSync(path.join(root, 'secret.txt'), 'do not serve');

const CSP = "default-src 'none'";
const handle = createHandler({ hosts: new Map([['dmaic', { root: modRoot, csp: CSP }]]), sharedRoot: shared });
const get = (url, method = 'GET') => handle(new Request(url, { method }));

describe('app:// protocol handler', () => {
  test('serves the module index with its CSP and safe headers', async () => {
    const res = await get('app://dmaic/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), CSP);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.match(await res.text(), /hi/);
  });

  test('serves scripts with a JS type and the CSP header', async () => {
    const res = await get('app://dmaic/app-1.js');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), CSP);
    assert.match(res.headers.get('content-type'), /^text\/javascript/);
  });

  test('maps /_shared/ to the vendored files', async () => {
    assert.equal((await get('app://dmaic/_shared/vendor/lib.js')).status, 200);
  });

  test('unknown host is 404', async () => {
    assert.equal((await get('app://evil/index.html')).status, 404);
  });

  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2f%2e%2e%2fsecret.txt',
    '/_shared/../../secret.txt', '/_shared/%2e%2e/%2e%2e/secret.txt', '/sub/..%5c..%5csecret.txt']) {
    test(`path traversal ${p} never serves outside the root`, async () => {
      const res = await get(`app://dmaic${p}`);
      assert.ok([400, 403, 404].includes(res.status), `status ${res.status}`);
      if (res.status === 200) assert.doesNotMatch(await res.text(), /do not serve/);
    });
  }

  for (const p of ['/index.html::$DATA', '/index.html%3A%3A$DATA', '/index.html.', '/index.html%20', '/sub./x']) {
    test(`Windows alias form ${p} is rejected`, async () => {
      assert.equal((await get(`app://dmaic${p}`)).status, 404);
    });
  }

  test('NUL byte and malformed escapes are rejected', async () => {
    assert.ok([400, 404].includes((await get('app://dmaic/index.html%00.js')).status));
    assert.equal((await get('app://dmaic/%E0%A4%A')).status, 400);
  });

  test('only GET and HEAD are allowed', async () => {
    assert.equal((await get('app://dmaic/', 'POST')).status, 405);
    const head = await get('app://dmaic/', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
  });

  test('missing file is 404', async () => {
    assert.equal((await get('app://dmaic/nope.js')).status, 404);
  });
});
