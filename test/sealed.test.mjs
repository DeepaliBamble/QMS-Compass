// End-to-end checks of the desktop app (dev build, driven by Playwright), against local
// stand-ins for the licence server and the Anthropic API.
// Run: npm test            (OS-level syscall check: npm run test:os)
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import JSZip from 'jszip';
import { _electron as electron } from 'playwright';
import { makeSigningKey, startAnthropic, startLicenseServer } from './helpers/mocks.mjs';

const manifest = JSON.parse(readFileSync('generated/manifest.json', 'utf8'));
const tmp = (p) => mkdtempSync(path.join(os.tmpdir(), p));
const downloads = tmp('qms-dl-');
const EXTERNAL = 'https://example.com/';
const DAY = 86_400;
const GOOD_KEY = 'sk-ant-good-0123456789abcdefghijKLMN';
const LIC = { main: 'QMS-AAAA-0001-0001-0001-0001', moves: 'QMS-BBBB-0002-0002-0002-0002' };
// Editors such as VS Code export ELECTRON_RUN_AS_NODE=1, which turns Electron into plain Node.
const { ELECTRON_RUN_AS_NODE, ...cleanEnv } = process.env;

const signing = makeSigningKey('k1');
const pubkeysFile = path.join(tmp('qms-keys-'), 'keys.json');
writeFileSync(pubkeysFile, JSON.stringify({ k1: signing.publicPem }));
let licenseServer;
let anthropic;

let app;
let launcher;
const windows = new Map();
const deviceA = { device: 'device-A', userData: tmp('qms-ud-a-') };

async function launch({ device, userData } = deviceA) {
  if (app) await app.close();
  app = await electron.launch({
    args: ['.', '--password-store=basic'], // keep tests out of the real OS keychain
    env: {
      ...cleanEnv, QMS_TEST: '1', QMS_TEST_DOWNLOADS: downloads, QMS_TEST_USERDATA: userData, QMS_TEST_DEVICE_ID: device,
      QMS_LICENSE_URL: licenseServer.url, QMS_LICENSE_PUBKEYS: pubkeysFile, QMS_AI_ORIGIN: anthropic.url,
    },
  });
  launcher = await app.firstWindow();
  await launcher.waitForSelector('body[data-ready="true"]');
  windows.clear();
}

async function openModule(id, { fresh = false } = {}) {
  if (fresh && windows.has(id)) {
    await windows.get(id).close();
    windows.delete(id);
  }
  if (windows.has(id) && !windows.get(id).isClosed()) return windows.get(id);
  const [win] = await Promise.all([app.waitForEvent('window'), launcher.click(`[data-module="${id}"]`)]);
  await win.waitForLoadState('load');
  await win.waitForTimeout(800); // let first render and deferred work run
  windows.set(id, win);
  return win;
}

/** Smallest valid .docx with one paragraph (JSZip 2 API, dev dependency only). */
function makeDocx(text) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`);
  return zip.generate({ type: 'nodebuffer' });
}

/** Console warnings/errors the main process recorded for one origin (dev builds only). */
const consoleFor = (origin, since = 0) => app.evaluate(
  (_, [o, t]) => globalThis.__qms.console.filter((m) => m.origin === o && m.at >= t), [origin, since]);
const blockedLog = () => app.evaluate(() => globalThis.__qms.blocked);
const bridge = (fn, arg) => launcher.evaluate(([f, a]) => window.qms[f](a), [fn, arg]);

async function waitForDownload(predicate, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = readdirSync(downloads).find(predicate);
    if (hit) return path.join(downloads, hit);
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function waitFor(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

before(async () => {
  licenseServer = await startLicenseServer(signing);
  anthropic = await startAnthropic();
  licenseServer.add(LIC.main, { userId: 'U001', userName: 'Asha Rao', email: 'asha@example.com' });
  licenseServer.add(LIC.moves, { userId: 'U002', email: 'ravi@example.com' });
  await launch();
});
after(async () => {
  await app?.close();
  await licenseServer?.close();
  await anthropic?.close();
});

describe('licence gate', () => {
  test('before activation the launcher is locked and tools refuse to open', async () => {
    assert.equal(await launcher.isVisible('#lock'), true);
    assert.equal(await launcher.textContent('#lock-title'), 'Activate QMS Compass');
    assert.equal((await bridge('openModule', 'dmaic')).ok, false);
  });

  test('activation unlocks every tool', async () => {
    await launcher.fill('#license-key', LIC.main.toLowerCase());
    await launcher.click('#activate-form button[type=submit]');
    await launcher.waitForSelector('#home:not([hidden]) [data-module]');
    const ids = await launcher.$$eval('[data-module]:not([disabled])', (els) => els.map((e) => e.dataset.module));
    assert.deepEqual(ids.sort(), manifest.modules.map((m) => m.id).sort());
    assert.equal((await bridge('licenseStatus')).userName, 'Asha Rao');
  });

  test('launcher loads cleanly', async () => {
    assert.deepEqual(await consoleFor('app://launcher'), []);
  });
});

for (const mod of manifest.modules) {
  describe(`module ${mod.id}`, () => {
    test('opens with no CSP violations or script errors', async () => {
      const win = await openModule(mod.id);
      assert.match(win.url(), new RegExp(`^app://${mod.id}/`));
      if (mod.smoke.text) assert.match(await win.locator(mod.smoke.selector).first().innerText(), new RegExp(mod.smoke.text));
      assert.deepEqual(await consoleFor(`app://${mod.id}`), []);
    });

    test('has no launcher bridge or Node; only AI tools get the AI bridge', async () => {
      const win = await openModule(mod.id);
      assert.deepEqual(await win.evaluate(() => [typeof window.qms, typeof window.require, typeof window.process]),
        ['undefined', 'undefined', 'undefined']);
      assert.equal(await win.evaluate(() => typeof window.qmsAI), mod.ai ? 'object' : 'undefined');
    });

    test('page script cannot reach the network, the licence server or the Claude API', async () => {
      const win = await openModule(mod.id);
      const targets = [EXTERNAL, `${licenseServer.url}/api/sync`, `${anthropic.url}/v1/messages`];
      const r = await win.evaluate(async (urls) => {
        const out = { fetch: [], xhr: [] };
        const load = (el, attr, url) => new Promise((res) => {
          el.onload = () => res('REACHED'); el.onerror = () => res('blocked'); el[attr] = url; document.head.append(el);
          setTimeout(() => res('blocked'), 3000);
        });
        for (const url of urls) {
          try { await fetch(url, { method: 'POST', mode: 'no-cors', body: '{}' }); out.fetch.push('REACHED'); } catch { out.fetch.push('blocked'); }
          out.xhr.push(await new Promise((res) => {
            const x = new XMLHttpRequest(); x.onload = () => res('REACHED'); x.onerror = () => res('blocked');
            try { x.open('GET', url); x.send(); } catch { res('blocked'); }
          }));
        }
        out.img = await load(new Image(), 'src', urls[0]);
        const link = document.createElement('link'); link.rel = 'stylesheet';
        out.css = await load(link, 'href', urls[0]);
        out.script = await load(document.createElement('script'), 'src', urls[0]);
        out.windowOpen = window.open(urls[0]) ? 'REACHED' : 'blocked';
        // Resource hints are not covered by CSP; the DNS allowlist and OS trace cover them.
        for (const rel of ['dns-prefetch', 'preconnect', 'prefetch']) {
          const l = document.createElement('link'); l.rel = rel; l.href = 'https://canary-qms-dns.example/'; document.head.append(l);
        }
        out.apis = ['WebSocket', 'RTCPeerConnection', 'EventSource', 'WebTransport'].filter((n) => typeof window[n] === 'function');
        out.sendBeacon = typeof navigator.sendBeacon;
        return out;
      }, targets);
      assert.deepEqual(r, {
        fetch: ['blocked', 'blocked', 'blocked'], xhr: ['blocked', 'blocked', 'blocked'], img: 'blocked', css: 'blocked',
        script: 'blocked', windowOpen: 'blocked', apis: [], sendBeacon: 'undefined',
      });
    });

    test('WebRTC from a fresh iframe gathers no network candidates', async () => {
      const win = await openModule(mod.id);
      const r = await win.evaluate(async () => {
        try {
          const f = document.createElement('iframe');
          document.body.append(f);
          const W = f.contentWindow;
          if (!W || typeof W.RTCPeerConnection !== 'function') { f.remove(); return { result: 'no-api', candidates: [] }; }
          const pc = new W.RTCPeerConnection({ iceServers: [{ urls: 'stun:canary-qms-stun.example:3478' }, { urls: 'stun:192.0.2.1:3478' }] });
          pc.createDataChannel('x');
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise((res) => setTimeout(res, 1500));
          const candidates = pc.localDescription.sdp.split('\n').filter((l) => l.startsWith('a=candidate')).map((l) => l.trim());
          pc.close();
          f.remove();
          return { result: 'ran', candidates };
        } catch (e) {
          return { result: `blocked:${e.name}`, candidates: [] };
        }
      });
      assert.deepEqual(r.candidates.filter((c) => / typ (srflx|relay|host)/.test(c)), [], JSON.stringify(r));
    });

    test('cannot navigate away from its own origin, or hand links to other apps', async () => {
      const win = await openModule(mod.id);
      await win.evaluate((url) => { location.href = url; }, EXTERNAL);
      await win.waitForTimeout(400);
      assert.match(win.url(), new RegExp(`^app://${mod.id}/`));
      await win.evaluate(() => {
        for (const href of ['mailto:qa@example.com', 'ms-excel:ofe|u|https://example.com/x.xlsx', 'file://example.com/share/x']) {
          const a = document.createElement('a'); a.href = href; document.body.append(a); a.click(); a.remove();
        }
      });
      await win.waitForTimeout(600);
      assert.match(win.url(), new RegExp(`^app://${mod.id}/`));
      const urls = (await blockedLog()).map((b) => b.url);
      // file:// is refused by Chromium itself before navigation starts, so it never reaches the log.
      for (const scheme of ['mailto:', 'ms-excel:']) assert.ok(urls.some((u) => u.startsWith(scheme)), `${scheme} not blocked: ${urls.slice(-8)}`);
    });
  });
}

describe('session layer (bypasses page CSP)', () => {
  test('a window in the app session cannot load an external URL', async () => {
    const result = await app.evaluate(async ({ BrowserWindow }, url) => {
      const w = new BrowserWindow({ show: false, webPreferences: { partition: globalThis.__qms.partition, sandbox: true } });
      try { await w.loadURL(url); return 'REACHED'; } catch (e) { return e.code; } finally { w.destroy(); }
    }, EXTERNAL);
    assert.equal(result, 'ERR_BLOCKED_BY_CLIENT');
  });

  test('the default session is locked down too', async () => {
    const result = await app.evaluate(async ({ BrowserWindow }, url) => {
      const w = new BrowserWindow({ show: false });
      try { await w.loadURL(url); return 'REACHED'; } catch (e) { return e.code; } finally { w.destroy(); }
    }, EXTERNAL);
    assert.equal(result, 'ERR_BLOCKED_BY_CLIENT');
  });

  test('the egress session reaches only the Claude and licence endpoints', async () => {
    const r = await app.evaluate(async ({ session }, [ai, lic, ext]) => {
      const s = session.fromPartition('qms-egress');
      const status = async (u) => { try { return (await s.fetch(u)).status; } catch { return 'blocked'; } };
      return {
        external: await status(ext), aiOtherPath: await status(`${ai}/v1/files`),
        licenceAdmin: await status(`${lic}/admin/licenses`), aiModels: await status(`${ai}/v1/models`),
      };
    }, [anthropic.url, licenseServer.url, EXTERNAL]);
    assert.deepEqual(r, { external: 'blocked', aiOtherPath: 'blocked', licenceAdmin: 'blocked', aiModels: 401 });
  });

  test('a download with a program file type is refused', async () => {
    const win = await openModule('dmaic');
    await win.evaluate(() => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['MZ'])); a.download = 'invoice.exe'; document.body.append(a); a.click(); a.remove();
    });
    assert.ok(await waitFor(async () => (await blockedLog()).some((b) => b.resourceType === 'download:invoice.exe')));
    assert.equal(readdirSync(downloads).includes('invoice.exe'), false);
  });
});

describe('Claude broker', () => {
  // DMAIC keeps its code in a closure, so these tests drive it through its own UI.
  const aiIndicator = (win) => win.locator('[data-act="aikey"]').first().innerText();

  test('without a key, DMAIC shows AI as off', async () => {
    const win = await openModule('dmaic');
    assert.equal(await win.evaluate(() => window.qmsAI.configured), false);
    assert.match(await aiIndicator(win), /AI off/);
  });

  test('a rejected key is not stored', async () => {
    const r = await bridge('setApiKey', 'sk-ant-bad-0123456789abcdefghijKLMN');
    assert.equal(r.ok, false);
    assert.equal((await bridge('aiSettings')).configured, false);
  });

  test('a working key is stored outside the page; DMAIC switches AI on', async () => {
    assert.equal((await bridge('setApiKey', GOOD_KEY)).ok, true);
    const win = windows.get('dmaic');
    await win.waitForFunction(() => window.qmsAI?.configured === true);
    await win.waitForTimeout(500);
    assert.match(await aiIndicator(win), /AI on/);
    const leaked = await win.evaluate((k) => document.documentElement.outerHTML.includes(k)
      || JSON.stringify({ ...localStorage }).includes(k) || JSON.stringify({ ...sessionStorage }).includes(k)
      || JSON.stringify(window.DMAIC.state).includes(k), GOOD_KEY);
    assert.equal(leaked, false);
  });

  test("DMAIC's AI drafting goes through the broker with the user's key", async () => {
    const win = windows.get('dmaic');
    const before = anthropic.requests.length;
    await win.locator('[data-act="example"]').first().click();
    await win.locator('[data-step="define"]').first().click();
    await win.locator('[data-act="fai"]:visible').first().click(); // "✦ Rephrase" on a filled field
    assert.ok(await waitFor(async () => anthropic.requests.length > before, 15000), 'no request reached the Claude stand-in');
    const last = anthropic.requests.at(-1);
    assert.equal(last.headers['x-api-key'], GOOD_KEY);
    assert.equal(last.headers['anthropic-dangerous-direct-browser-access'], undefined);
    assert.equal(last.body.model, 'claude-sonnet-5-5');
    assert.match(last.body.messages[0].content, /JSON value/);
  });

  test('the key is never written to disk in plain text', async () => {
    const dir = deviceA.userData;
    const hits = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) { try { if (readFileSync(p).includes(GOOD_KEY)) hits.push(p); } catch { /* locked */ } }
      }
    };
    walk(dir);
    assert.deepEqual(hits, []);
  });
});

describe('DMAIC', () => {
  test('vendored jsPDF, autotable and SheetJS work offline', async () => {
    const win = await openModule('dmaic');
    const r = await win.evaluate(() => {
      const doc = new window.jspdf.jsPDF();
      doc.autoTable({ head: [['k']], body: [['v']] });
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['cell']]), 'S');
      const back = XLSX.read(XLSX.write(wb, { type: 'array', bookType: 'xlsx' }));
      return { pdfBytes: doc.output('arraybuffer').byteLength, cell: back.Sheets.S.A1.v };
    });
    assert.ok(r.pdfBytes > 1000);
    assert.equal(r.cell, 'cell');
  });

  test('exports a PDF report through the save flow', async () => {
    const since = Date.now();
    const win = await openModule('dmaic', { fresh: true });
    const example = win.locator('[data-act="example"]');
    if (await example.count()) await example.first().click(); // the AI test may have loaded it already
    await win.locator('[data-step="report"]').first().click();
    await win.locator('[data-act="pdf"]').first().click();
    const file = await waitForDownload((f) => f.endsWith('.pdf'));
    assert.ok(file, `no PDF in ${downloads}`);
    assert.equal(readFileSync(file).subarray(0, 4).toString(), '%PDF');
    assert.deepEqual((await consoleFor('app://dmaic', since)).filter((m) => m.level === 'error'), []);
  });
});

describe('Human Factor Tool', () => {
  test("reads a real .docx through the tool's own upload code (mammoth)", async () => {
    const win = await openModule('human-factor');
    const html = await win.evaluate(async (b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      return (await readUpload(new File([bytes], 'sample.docx'))).html; // eslint-disable-line no-undef
    }, makeDocx('Hello QMS Compass').toString('base64'));
    assert.match(html, /Hello QMS Compass/);
  });

  test('writes .docx files offline (html-docx-js)', async () => {
    const win = await openModule('human-factor');
    const r = await win.evaluate(async () => {
      const bytes = new Uint8Array(await window.htmlDocx.asBlob('<p>x</p>').arrayBuffer());
      return { size: bytes.length, magic: String.fromCharCode(bytes[0], bytes[1]) };
    });
    assert.equal(r.magic, 'PK');
    assert.ok(r.size > 1000);
  });

  test('HTML from an uploaded file cannot run script', async () => {
    const win = await openModule('human-factor');
    const ran = await win.evaluate(async () => {
      window.__pwned = false;
      const d = document.createElement('div');
      d.innerHTML = '<img src="x" onerror="window.__pwned=true">';
      document.body.append(d);
      await new Promise((r) => setTimeout(r, 300));
      d.remove();
      return window.__pwned;
    });
    assert.equal(ran, false);
  });
});

describe('Document Life Cycle DI tool', () => {
  const HOSTILE = [`x');window.__pwned=1;//`, '"><img src=x onerror="window.__pwned=2">'];

  test('a crafted assessment file cannot inject script', async () => {
    const win = await openModule('di-lifecycle');
    const r = await win.evaluate(async ([a, b]) => {
      window.__pwned = 0;
      const state = { custom: [{ id: a, name: 'A', custom: true }, { id: b, name: 'B', custom: true }], active: { [a]: true, [b]: true }, resp: { [`${a}|Q1`]: { r: 'C' } } };
      importJSON({ target: { files: [new File([JSON.stringify(state)], 'evil.json')], value: '' } }); // eslint-disable-line no-undef
      await new Promise((res) => setTimeout(res, 500));
      document.body.insertAdjacentHTML('beforeend', heatHTML(true)); // eslint-disable-line no-undef
      await new Promise((res) => setTimeout(res, 300));
      return { pwned: window.__pwned, custom: S.custom.length, hostileActive: Object.keys(S.active).filter((k) => /pwned/.test(k)).length }; // eslint-disable-line no-undef
    }, HOSTILE);
    assert.deepEqual(r, { pwned: 0, custom: 0, hostileActive: 0 });
  });

  test('crafted saved state is cleaned on load too', async () => {
    const win = await openModule('di-lifecycle');
    await win.evaluate(([a]) => {
      localStorage.setItem(KEY, JSON.stringify({ custom: [{ id: a, name: 'A', custom: true }], active: { [a]: true } })); // eslint-disable-line no-undef
    }, HOSTILE);
    await win.reload();
    await win.waitForLoadState('load');
    await win.waitForTimeout(500);
    assert.deepEqual(await win.evaluate(() => [S.custom.length, window.__pwned ?? 0]), [0, 0]); // eslint-disable-line no-undef
  });
});

describe('data stays on this device and can be erased', () => {
  test('work survives a restart', async () => {
    const win = await openModule('annex1');
    await win.evaluate(() => localStorage.setItem('qms-test', 'kept'));
    await launch();
    const again = await openModule('annex1');
    assert.equal(await again.evaluate(() => localStorage.getItem('qms-test')), 'kept');
  });

  test('"Erase all data" clears every module', async () => {
    await bridge('eraseAllData');
    windows.clear(); // erasing closes every module window
    const win = await openModule('annex1');
    assert.equal(await win.evaluate(() => localStorage.getItem('qms-test')), null);
  });
});

describe('licence lifecycle', () => {
  test('after 30 days without a check-in the tools lock until the app checks in', async () => {
    await openModule('annex1');
    licenseServer.setOffset(31 * DAY);
    await app.evaluate((_, t) => { globalThis.__qms.nowOffset = t; globalThis.__qmsTest.licenseChanged(); }, 31 * DAY);
    await launcher.waitForSelector('#lock:not([hidden])');
    assert.equal(await launcher.textContent('#lock-title'), 'Licence check needed');
    assert.ok(await waitFor(async () => app.windows().length === 1), 'tool windows should close');
    windows.clear();
    assert.equal((await bridge('openModule', 'annex1')).ok, false);
    await launcher.click('#check-now');
    await launcher.waitForSelector('#home:not([hidden])');
    licenseServer.setOffset(0); // later "computers" run on the real clock
  });

  test('revocation closes open tools and locks the app', async () => {
    await openModule('annex1');
    licenseServer.revoke(LIC.main);
    const r = await bridge('checkLicense');
    assert.equal(r.status.state, 'REVOKED');
    await launcher.waitForSelector('#lock:not([hidden])');
    assert.equal(await launcher.textContent('#lock-title'), 'Licence revoked');
    assert.ok(await waitFor(async () => app.windows().length === 1));
    windows.clear();
  });

  test('device change: once per licence year, then "contact admin"; the old computer locks', async () => {
    const b = { device: 'device-B', userData: tmp('qms-ud-b-') };
    await launch(b);
    assert.equal((await bridge('activate', LIC.moves)).ok, true);

    await launch({ device: 'device-C', userData: tmp('qms-ud-c-') });
    await launcher.fill('#license-key', LIC.moves);
    await launcher.click('#activate-form button[type=submit]');
    await launcher.waitForSelector('#show-move:not([hidden])');
    await launcher.click('#show-move');
    await launcher.fill('#move-key', LIC.moves);
    await launcher.fill('#move-user', 'U002');
    await launcher.fill('#move-email', 'Ravi@Example.com');
    await launcher.click('#move-form button[type=submit]');
    await launcher.waitForFunction(() => document.querySelector('#lock-result').textContent !== 'Working…');
    assert.equal(await launcher.textContent('#lock-result'), 'Licence updated.');
    await launcher.waitForSelector('#home:not([hidden])');

    await launch({ device: 'device-D', userData: tmp('qms-ud-d-') });
    const r = await bridge('changeDevice', { licenseKey: LIC.moves, userId: 'U002', email: 'ravi@example.com' });
    assert.equal(r.message, 'Device change limit reached, contact admin.');

    await launch(b);
    assert.equal((await bridge('checkLicense')).status.state, 'DEVICE_MISMATCH');
    await launcher.waitForSelector('#lock:not([hidden])');
  });
});

describe('whole run', () => {
  test('no console warning or error that could not be tied to a page', async () => {
    assert.deepEqual(await consoleFor('unattributed'), []);
  });
});
