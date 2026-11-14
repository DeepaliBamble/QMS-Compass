'use strict';
// QMS Compass desktop: main process. Hosts the bundled HTML tools in locked-down windows that
// can only load files shipped inside the app. The only traffic that leaves the computer is
// licence checks and Claude requests made with the user's own key, both from this process.
const path = require('node:path');
const { app, BrowserWindow, Menu, dialog, ipcMain, protocol, session, systemPreferences } = require('electron');
const config = require('./config');
const { createHandler } = require('./protocol');
const {
  configureEgressSession, hardenContents, isLocked, lockDownSession, originOf, refusedSwitches,
} = require('./security');

const ROOT = path.join(__dirname, '..', '..');
const GENERATED = path.join(ROOT, 'generated');
const manifest = require(path.join(GENERATED, 'manifest.json'));

const { isDev, TEST } = config;
const isMac = process.platform === 'darwin';

// 'persistent': work is kept in this computer's app-data folder until the user erases it.
// 'ephemeral':  everything is held in memory and gone when the app quits.
const STORAGE = 'persistent';
const PARTITION = STORAGE === 'persistent' ? 'persist:qms-compass' : 'qms-compass';
const EGRESS_PARTITION = 'qms-egress'; // in memory; used only by this process for licence + Claude
const SYNC_EVERY_MS = 6 * 3600 * 1000;

const LAUNCHER_CSP = [
  "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "font-src 'self'",
  "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-src 'none'",
  "worker-src 'none'", "frame-ancestors 'none'",
].join('; ');

// Diagnostics for tests; holds no user content (blocked URLs and console warnings only).
const state = { partition: PARTITION, blocked: [], console: [], nowOffset: 0 };
globalThis.__qms = state;
const MAX_LOG = 200;
const remember = (list, entry) => { list.push({ ...entry, at: Date.now() }); if (list.length > MAX_LOG) list.shift(); };
const onBlocked = (info) => remember(state.blocked, info);
const onConsole = isDev ? (info) => remember(state.console, info) : undefined;

// ---------------------------------------------------------------- before ready
function refuseToStart() {
  const refused = config.isRelease ? refusedSwitches(app.commandLine, process.argv.slice(1)) : [];
  if (!refused.length) return false;
  dialog.showErrorBox('QMS Compass', `QMS Compass cannot start with these options: --${refused.join(', --')}`);
  app.exit(1);
  return true;
}

function configureChromium() {
  if (TEST && config.testUserData) app.setPath('userData', config.testUserData);
  // DNS allowlist: Chromium may resolve only the Claude API and licence server hostnames.
  // This also covers lookups that bypass webRequest and the proxy (dns-prefetch, preconnect).
  const exclude = config.resolvableHosts.map((h) => `EXCLUDE ${h}`).join(', ');
  app.commandLine.appendSwitch('host-resolver-rules', `MAP * ~NOTFOUND, ${exclude}`);
  app.commandLine.appendSwitch('force-webrtc-ip-handling-policy', 'disable_non_proxied_udp');
  app.enableSandbox();
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
  ]);
}

// ---------------------------------------------------------------- services (after ready)
let store;
let license;
let ai;
let launcherWin = null;
const moduleWindows = new Map();
const moduleById = new Map(manifest.modules.map((m) => [m.id, m]));

function createServices() {
  const { SecretStore } = require('./secrets');
  const { deviceId } = require('./device');
  const { LicenseManager } = require('./licensing');
  const { AiBroker } = require('./ai');

  store = new SecretStore(path.join(app.getPath('userData'), 'secure-store.bin'), { allowWeakSecrets: TEST });
  const egress = session.fromPartition(EGRESS_PARTITION);
  const egressFetch = (url, init) => egress.fetch(url, init);

  const transport = async (apiPath, body) => {
    try {
      const r = await egressFetch(`${config.licenseOrigin}${apiPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, app_version: app.getVersion() }),
        signal: AbortSignal.timeout(10_000),
      });
      let data = null;
      try { data = await r.json(); } catch { /* non-JSON error page */ }
      return { status: r.status, data };
    } catch {
      return { status: 0, data: null };
    }
  };

  license = new LicenseManager({
    store,
    publicKeys: config.publicKeys,
    deviceId: config.testDeviceId ?? deviceId(store),
    transport,
    product: config.product,
    now: () => Math.floor(Date.now() / 1000) + (TEST ? state.nowOffset : 0),
  });
  ai = new AiBroker({
    fetch: egressFetch,
    origin: config.aiOrigin,
    getKey: () => store.get('anthropicKey'),
    getModel: () => store.get('model') ?? config.defaultModel,
  });
  return configureEgressSession(egress, { prefixes: config.egressPrefixes, onBlocked });
}

// ---------------------------------------------------------------- licence gate
function allowedModules(status = license.evaluate()) {
  if (status.state !== 'ACTIVE') return new Set();
  const all = status.features.includes('*');
  return new Set(manifest.modules.filter((m) => all || status.features.includes(m.id)).map((m) => m.id));
}

/** Pushes the licence status to the launcher and closes tools the licence no longer covers. */
function licenseChanged() {
  const status = license.evaluate();
  const allowed = allowedModules(status);
  for (const [id, win] of moduleWindows) if (!allowed.has(id) && !win.isDestroyed()) win.close();
  if (launcherWin && !launcherWin.isDestroyed()) launcherWin.webContents.send('license:changed', publicStatus(status));
  return status;
}

function publicStatus(status) {
  const { deviceId, ...rest } = status;
  return { ...rest, deviceId: deviceId.slice(0, 8) };
}

let syncing = null;
function maybeSync() {
  if (syncing || !license.syncDue()) return syncing;
  syncing = license.sync().finally(() => { syncing = null; licenseChanged(); });
  return syncing;
}

// ---------------------------------------------------------------- windows
function showLauncher() {
  if (launcherWin && !launcherWin.isDestroyed()) {
    launcherWin.show();
    launcherWin.focus();
    return;
  }
  // webPreferences are written out in full (no spread) so static scanners can verify them.
  launcherWin = new BrowserWindow({
    width: 1040, height: 760, minWidth: 720, minHeight: 560,
    title: 'QMS Compass', show: false, backgroundColor: '#f4f2ec',
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      disableBlinkFeatures: 'Auxclick',
      devTools: isDev,
      preload: path.join(__dirname, 'preload-launcher.js'),
    },
  });
  launcherWin.once('ready-to-show', () => launcherWin.show());
  launcherWin.on('closed', () => { launcherWin = null; });
  launcherWin.loadURL('app://launcher/');
}

function openModule(id) {
  const mod = moduleById.get(id);
  if (!mod) return { ok: false, message: 'Unknown tool.' };
  const status = license.evaluate();
  if (!allowedModules(status).has(id)) {
    return { ok: false, state: status.state, message: status.state === 'ACTIVE' ? 'Your licence does not include this tool.' : status.message };
  }
  const existing = moduleWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.focus();
    return { ok: true };
  }
  const win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 900, minHeight: 600,
    title: mod.title, show: false, backgroundColor: '#ffffff',
    webPreferences: {
      partition: PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
      spellcheck: false,
      navigateOnDragDrop: false,
      safeDialogs: true,
      disableBlinkFeatures: 'Auxclick',
      devTools: isDev,
      // Only AI tools get a bridge, and it carries prompts only; the key stays in this process.
      preload: mod.ai ? path.join(__dirname, 'preload-ai.js') : undefined,
    },
  });
  moduleWindows.set(id, win);
  win.on('closed', () => moduleWindows.delete(id));
  win.once('ready-to-show', () => win.show());
  win.loadURL(`app://${id}/`);
  return { ok: true };
}

function reloadAiModules() {
  for (const [id, win] of moduleWindows) if (moduleById.get(id).ai && !win.isDestroyed()) win.webContents.reload();
}

async function eraseAllData() {
  if (!TEST) {
    const { response } = await dialog.showMessageBox(launcherWin ?? undefined, {
      type: 'warning',
      buttons: ['Cancel', 'Erase all data'],
      defaultId: 0,
      cancelId: 0,
      message: 'Erase all working data?',
      detail: 'This deletes every assessment and investigation QMS Compass has saved on this computer. Files you exported are not affected. This cannot be undone.',
    });
    if (response !== 1) return false;
  }
  // destroy() skips unload handlers, so no tool can write its state back after the wipe.
  for (const win of moduleWindows.values()) if (!win.isDestroyed()) win.destroy();
  moduleWindows.clear();
  const ses = session.fromPartition(PARTITION);
  await ses.clearStorageData();
  await ses.clearCache();
  await ses.clearCodeCaches({});
  return true;
}

// ---------------------------------------------------------------- IPC
function fromLauncher(event) {
  if (originOf(event.senderFrame?.url ?? '') !== 'app://launcher' || event.senderFrame?.parent) {
    throw new Error('Rejected IPC from an untrusted frame');
  }
}

/** Only the top frame of a tool marked ai: true in modules.config.mjs. */
function fromAiModule(event) {
  const frame = event.senderFrame;
  const origin = originOf(frame?.url ?? '');
  const mod = origin.startsWith('app://') ? moduleById.get(origin.slice('app://'.length)) : null;
  if (!mod?.ai || frame.parent) throw new Error('Rejected AI request from an untrusted frame');
  return mod;
}

function registerIpc() {
  const launcherOnly = (channel, fn) => ipcMain.handle(channel, (event, ...args) => { fromLauncher(event); return fn(...args); });

  launcherOnly('modules:list', () => {
    const allowed = allowedModules();
    return manifest.modules.map(({ id, mark, title, summary }) => ({ id, mark, title, summary, allowed: allowed.has(id) }));
  });
  launcherOnly('modules:open', (id) => (typeof id === 'string' ? openModule(id) : { ok: false }));
  launcherOnly('data:erase', () => eraseAllData());
  launcherOnly('app:info', () => ({ version: app.getVersion(), storage: STORAGE }));

  launcherOnly('license:status', () => publicStatus(license.evaluate()));
  const afterLicenseCall = async (promise) => { const r = await promise; licenseChanged(); return { ...r, status: publicStatus(license.evaluate()) }; };
  launcherOnly('license:activate', (key) => afterLicenseCall(license.activate(String(key ?? '').slice(0, 100))));
  launcherOnly('license:sync', () => afterLicenseCall(license.sync()));
  launcherOnly('license:reset', (form) => afterLicenseCall(license.deviceReset({
    licenseKey: String(form?.licenseKey ?? '').slice(0, 100),
    userId: String(form?.userId ?? '').slice(0, 100),
    email: String(form?.email ?? '').slice(0, 200),
  })));

  launcherOnly('ai:settings', () => ({
    configured: Boolean(store.get('anthropicKey')),
    model: store.get('model') ?? config.defaultModel,
    keychain: store.strong,
  }));
  launcherOnly('ai:setKey', async (key) => {
    const k = String(key ?? '').trim();
    const test = await ai.testKey(k);
    if (!test.ok) return test;
    const persisted = store.set('anthropicKey', k, { secret: true });
    reloadAiModules();
    return { ok: true, persisted };
  });
  launcherOnly('ai:clearKey', () => { store.delete('anthropicKey'); reloadAiModules(); return { ok: true }; });
  launcherOnly('ai:setModel', (model) => {
    if (!ai.constructor.validModel(model)) return { ok: false, message: 'Model ids look like claude-sonnet-5-5.' };
    store.set('model', model);
    return { ok: true };
  });

  ipcMain.on('ai:configured', (event) => {
    try {
      fromAiModule(event);
      event.returnValue = Boolean(store.get('anthropicKey'));
    } catch {
      event.returnValue = false;
    }
  });
  ipcMain.handle('ai:json', async (event, prompt) => {
    const mod = fromAiModule(event);
    if (!allowedModules().has(mod.id)) return { ok: false, code: 'not_granted', message: license.evaluate().message };
    return ai.json(prompt);
  });
}

// ---------------------------------------------------------------- menu
function buildMenu() {
  if (isMac) {
    // macOS adds online "Start Dictation" and "Emoji & Symbols" to any Edit menu unless told not to.
    systemPreferences.setUserDefault('NSDisabledDictationMenuItem', 'boolean', true);
    systemPreferences.setUserDefault('NSDisabledCharacterPaletteMenuItem', 'boolean', true);
  }
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [{ role: 'about' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }],
    }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Home', accelerator: 'CmdOrCtrl+Shift+H', click: showLauncher },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'delete' }, { type: 'separator' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(isDev ? [{ type: 'separator' }, { role: 'toggleDevTools' }] : []),
      ],
    },
    { label: 'Window', submenu: [{ role: 'minimize' }, { role: 'close' }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------- start
function start() {
  configureChromium();
  const sessionOptions = {
    onBlocked,
    isDev,
    documentsDir: app.getPath('documents'),
    downloadsDir: config.testDownloads,
  };
  // Lock every session as it is created, before Chromium can start background fetches.
  app.on('session-created', (ses) => lockDownSession(ses, sessionOptions));
  app.on('web-contents-created', (_e, contents) => hardenContents(contents, { isDev, onBlocked, onConsole }));
  app.on('second-instance', showLauncher);
  app.on('window-all-closed', () => app.quit());
  // Logout/shutdown on Linux sends SIGTERM; quit cleanly so saved work is flushed to disk.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => app.quit());

  app.whenReady().then(async () => {
    app.configureHostResolver({ secureDnsMode: 'off' }); // no DNS-over-HTTPS side channel
    const appSession = session.fromPartition(PARTITION);
    await createServices();
    for (const ses of [session.defaultSession, appSession, session.fromPartition(EGRESS_PARTITION)]) {
      if (!isLocked(ses)) throw new Error('session was not locked down at creation');
    }
    const hosts = new Map([
      ['launcher', { root: path.join(ROOT, 'src', 'launcher'), csp: LAUNCHER_CSP }],
      ...manifest.modules.map((m) => [m.id, { root: path.join(GENERATED, 'modules', m.id), csp: m.csp }]),
    ]);
    appSession.protocol.handle('app', createHandler({ hosts, sharedRoot: path.join(GENERATED, 'shared') }));
    if (process.platform === 'win32') app.setAppUserModelId('com.qmscompass.desktop');
    registerIpc();
    buildMenu();
    showLauncher();
    setTimeout(maybeSync, TEST ? 0 : 3000);
    setInterval(maybeSync, SYNC_EVERY_MS).unref();
  });
}

if (!refuseToStart()) {
  if (app.requestSingleInstanceLock()) start();
  else app.quit();
}

// Exposed for tests only (dev builds): lets the suite trigger a licence check deterministically.
if (TEST) globalThis.__qmsTest = { maybeSync: () => maybeSync(), licenseChanged: () => licenseChanged() };
