# QMS Compass desktop

A desktop app that bundles the QMS Compass HTML tools. Files stay on the user's computer. The only network traffic is:
- **licence checks** to your licence server;
- **Claude requests** the user starts in DMAIC, sent to `api.anthropic.com` with their own API key.

Licensing follows the client brief:
- one user and one device;
- a 1-year term, then a full lock;
- one device change per term;
- a signed licence file the app checks offline, renewed every 30 days.

| Tool | Source file | Script policy | AI |
|---|---|---|---|
| DMAIC Investigation | `sources/dmaic.html` | strict | yes, through the broker |
| Human Factor Tool | `sources/human-factor.html` | strict, plus one hashed handler | no |
| Document Life Cycle DI Assessment | `sources/di-lifecycle.html` | inline (state sanitised) | no |
| EU GMP Annex 1 Gap Assessment | `sources/annex1.html` | strict | no |

## Commands

```bash
npm install
npm start                    # build modules, run the app (dev)
npm test                     # build modules, run every test (unit, contract with the real licence server, end to end)
npm run test:os              # end-to-end suite under strace: fails on any off-machine connection or DNS query (Linux)
npm run scan                 # Electronegativity static scan
npm run licence:install-key -- license-server/keys/public.pem k1   # put the licence public key into the app
npm run dist:dir             # unpacked Linux release build in dist/linux-unpacked
npm run dist:linux | dist:flatpak | dist:win | dist:mac
```

The contract test needs the licence server's venv (see `license-server/README.md`), and is skipped without it. If you run Electron from a VS Code terminal, `ELECTRON_RUN_AS_NODE=1` is set; `npm start` and the tests remove it.

### Running against a licence server in development

1. Start the server, following `license-server/README.md`.
2. Run:
   ```bash
   QMS_LICENSE_URL=http://127.0.0.1:8000 QMS_LICENSE_PUBKEYS=/path/keys.json npm start
   ```
   `keys.json` is `{"k1": "<public PEM>"}`.

Release builds ignore these variables. They use `qms.licenseUrl` (set in both `package.json` and `electron-builder.yml`) and `src/main/license-keys.json`.

## How it fits together

```
sources/*.html ──► scripts/build-modules.mjs ──► generated/modules/<id>/  (served as app://<id>/)
                   • CDN tags → pinned local copies       generated/shared/   (/_shared/)
                   • exact-match patches (DMAIC → broker, DI → state cleaner)
                   • inline <script> → files; CSP + seal injected
                   • fails on any unexpected URL in the output

src/main/main.js        windows, licence gate, IPC, menu
src/main/config.js      release vs dev settings, allowed hosts and URL prefixes
src/main/security.js    session lockdown, egress session, navigation guards, downloads
src/main/switches.js    release startup-switch allowlist
src/main/protocol.js    app:// file server (path-checked, CSP on every response)
src/main/licensing.js   signed licence, 30-day lease, clock guard, activate/sync/device change
src/main/ai.js          Claude broker (key stays in main process)
src/main/secrets.js     OS-keychain-backed store (safeStorage)
src/main/device.js      hashed machine id
src/main/preload-*.js   launcher bridge; AI bridge (DMAIC only)
src/launcher/           home screen: tools, lock/activation, Settings (API key, model, licence)
src/shared/seal.js      first script in every tool page
license-server/         FastAPI licence server (public + admin apps), hardened from the client's starter
modules.config.mjs      which tools ship, their CDN replacements, patches, script policy, AI flag
```

## Updating a tool

1. Copy the new HTML over the file in `sources/`.
2. Run `npm test`.

The build **fails loudly** if the new version:
- adds an external resource or URL;
- no longer matches a patch;
- adds inline `on…=` handlers to a strict module.

## Before you sell

1. **Licence keys.**
   1. Run `license-server/keygen.py` on the server.
   2. Run `npm run licence:install-key -- public.pem k1`.
   3. Set the real `licenseUrl` in `package.json` and `electron-builder.yml`.
   4. Never ship `private.pem`.
2. **Licence server decisions:**
   - Make email required on every licence.
   - Choose `LEASE_DAYS`: 30 by default; 7 narrows the window after a device move or revocation.
   - Decide how admin overrides for device changes are approved. This is an open item in the brief.
   - Decide whether locked data is kept or wiped after a long expiry. Also an open item in the brief.
3. **Internal document codes.** DMAIC references `G-TP-QMS-0199/0201/0054` and `G-AN-QMS-0018`, and the client's starter was named `EnzeneAgent`. If those are one company's SOPs, confirm the right to ship them, or make them configurable.
4. **Phase 0** on macOS and Windows: see `docs/SECURITY.md`.
5. **Code signing:** Apple Developer ID plus notarisation, and Windows Authenticode.

## Not built yet (from the brief)

- Auto-updates. This would add a third allowed host: the update server.
- An admin dashboard (phase 2).
- A local model for fully offline AI (phase 2).
- An offline request queue. DMAIC shows an error when Claude can't be reached, and every step still works by hand.
