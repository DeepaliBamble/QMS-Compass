# Security design

**Promise:** files users open in QMS Compass stay on their computer. Only two things ever leave it:

1. **Licence checks** go to your licence server.
2. **Claude requests** go to `api.anthropic.com`. The user starts them in DMAIC, and they are sent with the user's own API key.

Both are sent by the app's main process, and only to exact URL prefixes. Tool pages cannot reach any network at all.

**Not promised:** that the app cannot be copied or cracked by someone with admin rights on their own machine. Licensing stops casual sharing and makes a moved, revoked or expired licence stop working. That is the normal level for desktop software.

## How traffic is controlled (outermost first)

| # | Layer | What it does | Where |
|---|---|---|---|
| 1 | **DNS allowlist** | Chromium may resolve only `api.anthropic.com` and the licence host. Every other name fails with "not found" before any DNS query. DNS-over-HTTPS is off. This also covers lookups that bypass every other layer: `dns-prefetch`, preconnect, WebRTC STUN names. | `main.js` `configureChromium` |
| 2 | **One way out** | Licence and Claude calls use a dedicated in-memory session. Its request filter allows only `https://api.anthropic.com/v1/messages`, `/v1/models` and `<licence server>/api/`. It uses the system proxy, so corporate networks work. | `security.js` `configureEgressSession`, `config.js` |
| 3 | **Sealed page sessions** | Tool and launcher pages may load only `app:`, `blob:` and `data:`. Anything else goes to a dead SOCKS5 proxy. More detail below the table. | `security.js` `lockDownSession` |
| 4 | **Navigation** | Pages stay on their own origin. `window.open`, `<webview>`, `mailto:`/`ms-excel:`-style links and `file://` are refused. WebRTC is limited to proxied UDP, which means none. | `security.js` `hardenContents` |
| 5 | **Per-tool CSP** | `default-src 'none'`. `connect-src` allows `'self'`, `data:` and `blob:` only. No frames, workers, objects or form posts. Sent on every response. | `build-modules.mjs`, `protocol.js` |
| 6 | **In-page seal** | Removes `WebSocket`, `RTCPeerConnection`, `EventSource`, `WebTransport`, `sendBeacon` and `serviceWorker` before any tool code runs. | `src/shared/seal.js` |
| 7 | **Process hardening** | Sandbox, context isolation and no Node in pages. Only DMAIC gets a bridge, and it carries a prompt only. The launcher bridge checks the sender. More detail below the table. | `main.js`, `switches.js` |
| 8 | **OS** | macOS App Sandbox with outgoing connections only. Flatpak with network. No Windows firewall rule. See "What changed" below. | `packaging/` |

More detail on layers 3 and 7:

- **Sealed page sessions (layer 3):**
  - The spellchecker is disabled when each session is created, because it fetched a Google dictionary outside every filter.
  - Every permission is denied except clipboard write, including opening links in other apps.
  - Downloads must come from in-app `blob:`/`data:` URLs, must be a document type (pdf, xlsx, csv, json, docx, html, txt, md, png), and are capped at 6 a minute.
- **Process hardening (layer 7):**
  - **Release builds:**
    - Environment overrides, DevTools and test hooks are ignored.
    - The licence server must use https.
    - Only an allowlist of harmless startup switches is accepted, so `--remote-debugging-port`, `--proxy-server`, `--host-resolver-rules`, `--no-sandbox`, `--enable-features` and the like refuse to start.
  - **Fuses:**
    - no RunAsNode, NODE_OPTIONS or `--inspect`;
    - app code loads only from `app.asar`, with an integrity check on macOS and Windows.

Each tool runs on its own origin (`app://dmaic`, …), so tools can't read each other's saved work.

### What changed when the AI came back

The first build was fully offline, and the OS blocked all networking. Licence checks and Claude now need the network, so:

- **Windows:** the firewall block rule is gone. Windows block rules override allow rules, so a block on the .exe would also block licensing and Claude. If IT wants OS-level enforcement, they can restrict the app to the two hosts at their proxy or firewall.
- **macOS:** the sandbox now includes `com.apple.security.network.client`, which allows outgoing connections. `network.server` is still absent.
- **Linux:** Flatpak now has `--share=network`.

Enforcement of *which* hosts may be contacted moved into the app (layers 1 to 3). Those layers are verified at the OS level on Linux; see "Evidence".

## Claude (DMAIC only)

- **The API key** is stored with Electron `safeStorage`, which uses the macOS Keychain, Windows DPAPI or the Linux Secret Service.
  - On Linux without a keyring, the key is kept in memory for the session only, and the launcher says so.
  - The key is never written to disk in plain text. A test searches the profile folder for it.
- **DMAIC** gets `window.qmsAI.json(prompt)`. The main process adds the key and model and calls `/v1/messages`.
  - The page knows only whether a key is set.
  - Tests check that the key is absent from the DOM, `localStorage`, `sessionStorage` and DMAIC's state.
- **Requests are limited:** at most 1,000,000 characters each and 4 in flight at once, with retries on 429, 529 and 5xx errors.
- **The model** is set in Home → Settings. The default is `claude-sonnet-5-5`.
- **The other three tools have no AI bridge** (tested).

## Licensing

**The licence file.** The server signs the exact JSON bytes it sends with Ed25519, and the app verifies those bytes with public keys built in (`src/main/license-keys.json`, by key id). The payload contains:
- the user and the device;
- the product and the tools included;
- a 1-year term;
- a **30-day lease**, renewed silently whenever the app is online (checked every 6 hours, and at startup when due).

**What the app enforces:**
- **Locked states:**
  - not activated;
  - invalid;
  - on another device;
  - clock moved back (against the latest of: the last time seen, the signing time, and the server time);
  - expired (no grace period);
  - check-in overdue;
  - revoked.
- **Tool access:** when locked, the tools are closed and can't be opened. Each tool must also be in the licence's feature list.
- **Device change** is done from the lock screen. It needs the licence key, the user ID and the email on file, and is allowed once per term; after that the message is "Device change limit reached, contact admin.". The old computer locks at its next check-in, at most 30 days later.
- **Server responses** that say revoked, device moved or expired are stored encrypted. Offline, they last until the next good response.

**The licence server** (`license-server/`, hardened from the client's starter) has:
- separate public and admin apps;
- an admin token of at least 32 characters;
- per-IP and per-key rate limits;
- 80-bit licence keys;
- an audit log;
- 40 tests.

## Evidence (14 Nov 2026, Linux, Electron 45.3.2)

- **Tests:** `npm test` runs every suite; `npm run test:os` runs them under `strace`.
  - **Unit and contract tests:**
    - the file server, including path traversal and Windows `::$DATA`/trailing-dot/trailing-space paths;
    - the licence client, including forged files, non-ASCII names, lease, clock, revocation, device moves and offline behaviour;
    - the Claude broker;
    - the startup-switch guard;
    - the app's licence client against the real Python server.
  - **End to end,** against local stand-ins for the licence server and Anthropic:
    - the licence gate and activation;
    - per tool: CSP, network attempts (fetch, XHR, image, CSS, script, `window.open`, resource hints, WebRTC in a fresh iframe), navigation, and external-protocol links;
    - the session and egress allowlists;
    - `.exe` downloads refused;
    - the Claude key flow, key secrecy and the drafting request;
    - DMAIC PDF export, the Word tools, and DI tool injection;
    - persistence and erase;
    - lapsed check-in, revocation, and device moves across simulated computers.
- **OS trace:** all 99 tests ran under `strace -f -yy` with PASS. No process opened a TCP connection off the machine, sent a datagram off the machine, or made a DNS query. The only off-machine calls were UDP `connect()`s with no data, which Chromium and WebRTC use to find the default route.
- **Release package (`dist/linux-unpacked`):**
  - the fuses are set;
  - the release marker is present;
  - a normal start works;
  - `--enable-features`, `--remote-debugging-port` and `--allow-file-access-from-files` are refused;
  - an environment variable that tried to redirect the licence server was ignored;
  - idle and unlicensed, the net-log showed no network activity.

### Real problems found and fixed during this work

1. **Spellchecker dictionary download.**
   - **Problem:** Chromium fetched `redirector.gvt1.com/.../en-us-10-2.bdic` at startup, outside every filter. Google redirected it, and the redirect URL contained the machine's public IP.
   - **Fix:** each session is now locked when it is created.
2. **Speculative connections.** These start before a blocked navigation is cancelled. The dead proxy absorbed them, and the DNS allowlist now stops them earlier.
3. **Injection in the DI tool from an imported assessment file.**
   - **Problem:** document-type IDs went unescaped into `onclick`, and the tool saved them, so the script would run again on every launch.
   - **Fix:** a cleaner patch on import and on load, with a test for each.
4. **Release builds refused every launch.**
   - **Problem:** Electron adds `--allow-file-access-from-files` to its own command line, and the guard listed it as forbidden.
   - **Fix:** removed from the injected-switch list. A user passing it is still refused.
5. **Linux without a keyring lost the licence on every restart.**
   - **Problem:** safeStorage reports "unavailable" in that case.
   - **Fix:** licence data now uses Electron's fallback obfuscation (the licence is signed, so tampering is still detected), while the API key stays in memory only.

## Known gaps

- **OS-level network enforcement is gone, by decision.** The app enforces the allowlist; the OS no longer does. That's proven on Linux, but untested on macOS and Windows (Phase 0).
- **Licence server choices to make:**
  - Make email **required** when creating licences. Without it, the licence key plus the user ID in the licence file is enough to move a licence.
  - Rate limits are per worker process. Use one worker, or a shared store.
  - The device-change allowance is per term, so a multi-year licence still gets one.
- **Up to 30 days of overlap** after a device move or revocation on a computer kept offline. Set `LEASE_DAYS` lower (for example 7) to narrow it.
- **The DI tool still needs `'unsafe-inline'`.** The cleaner closes the known path; the real fix is event delegation in its source.
- **`html-docx-js` 0.3.1** is unmaintained. Its bundled `jszip` 2.x and `lodash.merge` advisories aren't reachable as used, but scanners will flag them, so replace it.
- **DMAIC changes are exact-match build patches,** which break loudly when the source changes. Better: an official hook in the tool's source.
- **Local tampering:** someone with admin rights can extract `app.asar` or reset the clock state. This is normal for offline licensing.

## Phase 0 checks (run on each platform before selling)

**macOS** (needs a Mac and an Apple Developer ID):
1. Replace `TEAMID`, then run `npm run dist:mac` with signing set up.
2. Run `codesign -d --entitlements -`. It should show `app-sandbox` and `network.client`, and **no** `network.server`.
3. Use every tool, plus activation and a Claude draft. Confirm the device ID works under the sandbox: it runs `ioreg`, and falls back to a stored install ID if that fails.

**Windows:**
1. Install as admin, then activate.
2. Use every tool and a Claude draft.
3. Run `Get-NetTCPConnection -OwningProcess (Get-Process "QMS Compass").Id`. It should show only the licence host and Anthropic's IP addresses.
4. Check that the app works behind a corporate proxy, since it uses the system proxy settings.

**Linux:** run `npm run dist:flatpak`, then check `flatpak info --show-permissions`. It should show network, and no session bus or `org.freedesktop.Flatpak`.

**Any platform, for a customer's IT team:**
1. Start the app with `--log-net-log=netlog.json`, use it, then quit.
2. The only hosts in the log should be the licence server and `api.anthropic.com`.
