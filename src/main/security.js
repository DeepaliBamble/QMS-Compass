'use strict';
// Network and navigation lockdown applied to every session and every web contents.
// Layers, outermost first: OS sandbox (packaging) > DNS allowlist > this file > per-tool CSP > in-page seal.
const path = require('node:path');
const { Menu } = require('electron');
const { refusedSwitches, ALLOWED_SWITCHES, FORBIDDEN_SWITCHES } = require('./switches');

const ALLOWED_SCHEMES = new Set(['app:', 'blob:', 'data:']);
const DEAD_PROXY = 'socks5://127.0.0.1:9';
const DOWNLOAD_EXTENSIONS = new Set(['.pdf', '.xlsx', '.csv', '.json', '.docx', '.html', '.htm', '.txt', '.md', '.png']);
const DOWNLOADS_PER_MINUTE = 6;

function schemeOf(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

/** "app://dmaic". Node's URL reports origin "null" for custom schemes, so build it by hand. */
function originOf(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

const locked = new WeakSet();

/**
 * Locks a session down. Called from app 'session-created', i.e. as the session is born:
 * Chromium starts some background fetches (spellcheck dictionaries) as soon as a session
 * exists, and those never pass through webRequest. Order matters; keep this synchronous.
 * @param {Electron.Session} ses
 * @param {{ onBlocked: (info: object) => void, isDev: boolean, downloadsDir?: string, documentsDir: string }} opts
 */
function lockDownSession(ses, { onBlocked, isDev, downloadsDir, documentsDir }) {
  if (locked.has(ses)) return;
  locked.add(ses);

  // 1. Spellchecker: Chromium downloads Hunspell dictionaries from Google (redirector.gvt1.com)
  //    outside webRequest. Disable it and point any download at a dead local address.
  ses.setSpellCheckerEnabled(false);
  ses.setSpellCheckerDictionaryDownloadURL('http://127.0.0.1:9/');
  if (process.platform !== 'darwin') ses.setSpellCheckerLanguages([]);

  // 2. Request filter: only bundled app files, blobs and data URLs.
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const scheme = schemeOf(details.url);
    const allowed = ALLOWED_SCHEMES.has(scheme) || (isDev && scheme === 'devtools:');
    if (!allowed) onBlocked({ url: details.url, resourceType: details.resourceType, via: 'webRequest' });
    callback({ cancel: !allowed });
  });

  // 3. Anything outside the filter (speculative preconnects, browser-internal fetches) goes to
  //    a proxy that does not exist. SOCKS5 also means hostnames are never resolved locally.
  ses.setProxy({ mode: 'fixed_servers', proxyRules: DEAD_PROXY }).catch((err) => onBlocked({ url: '', via: `setProxy failed: ${err}` }));

  // 4. No device, media, external-protocol or other permissions except writing to the clipboard.
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const ok = permission === 'clipboard-sanitized-write';
    if (!ok) onBlocked({ url: details?.externalURL ?? details?.requestingUrl ?? '', resourceType: `permission:${permission}`, via: 'permission' });
    callback(ok);
  });
  ses.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_req, callback) => callback({}));

  // 5. Downloads: only in-app blobs/data URLs, only document file types, rate-limited.
  const recent = [];
  ses.on('will-download', (_event, item) => {
    const name = path.basename(item.getFilename()) || 'download';
    const ext = path.extname(name).toLowerCase();
    const now = Date.now();
    while (recent.length && now - recent[0] > 60_000) recent.shift();
    const reason = !ALLOWED_SCHEMES.has(schemeOf(item.getURL())) ? 'source'
      : !DOWNLOAD_EXTENSIONS.has(ext) ? `type ${ext || '(none)'}`
        : recent.length >= DOWNLOADS_PER_MINUTE ? 'rate' : null;
    if (reason) {
      onBlocked({ url: item.getURL().slice(0, 200), resourceType: `download:${name}`, via: `will-download (${reason})` });
      item.cancel();
      return;
    }
    recent.push(now);
    if (downloadsDir) {
      item.setSavePath(path.join(downloadsDir, name));
      return;
    }
    item.setSaveDialogOptions({ title: 'Save file', defaultPath: path.join(documentsDir, name) });
  });
}

/**
 * Turns one session into the app's only way out: requests may go only to the given URL
 * prefixes (Claude API, licence server). Uses the system proxy so corporate networks work.
 */
async function configureEgressSession(ses, { prefixes, onBlocked }) {
  ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
    const allowed = prefixes.some((p) => details.url.startsWith(p));
    if (!allowed) onBlocked({ url: details.url, resourceType: details.resourceType, via: 'egress' });
    callback({ cancel: !allowed });
  });
  await ses.setProxy({ mode: 'system' });
}

const isLocked = (ses) => locked.has(ses);

function editContextMenu(params) {
  const { editFlags, isEditable, selectionText } = params;
  if (!isEditable && !selectionText) return;
  Menu.buildFromTemplate([
    { role: 'undo', enabled: editFlags.canUndo, visible: isEditable },
    { role: 'redo', enabled: editFlags.canRedo, visible: isEditable },
    { type: 'separator', visible: isEditable },
    { role: 'cut', enabled: editFlags.canCut, visible: isEditable },
    { role: 'copy', enabled: editFlags.canCopy },
    { role: 'paste', enabled: editFlags.canPaste, visible: isEditable },
    { type: 'separator' },
    { role: 'selectAll' },
  ]).popup();
}

/**
 * @param {Electron.WebContents} contents
 * @param {{ isDev: boolean, onBlocked: Function, onConsole?: Function }} opts
 */
function hardenContents(contents, { isDev, onBlocked, onConsole }) {
  const sameOrigin = (url) => schemeOf(url) === 'app:' && originOf(url) === originOf(contents.getURL());
  const guard = (kind) => (event, legacyUrl) => {
    const url = event.url ?? legacyUrl;
    if (!sameOrigin(url)) {
      event.preventDefault();
      onBlocked({ url, resourceType: kind, via: kind });
    }
  };

  contents.setWindowOpenHandler(({ url }) => {
    onBlocked({ url, resourceType: 'window.open', via: 'setWindowOpenHandler' });
    return { action: 'deny' };
  });
  contents.on('will-navigate', guard('will-navigate'));
  contents.on('will-frame-navigate', guard('will-frame-navigate'));
  contents.on('will-redirect', guard('will-redirect'));
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  contents.on('context-menu', (_e, params) => editContextMenu(params));

  if (!isDev) contents.on('devtools-opened', () => contents.closeDevTools());
  if (onConsole) {
    contents.on('console-message', (event, legacyLevel, legacyMessage) => {
      const level = typeof event.level === 'string' ? event.level : ['verbose', 'info', 'warning', 'error'][legacyLevel];
      if (level === 'warning' || level === 'error') {
        // Early warnings (e.g. response headers) arrive before the URL commits; fall back to the source.
        const origin = originOf(contents.getURL()) || originOf(event.sourceId ?? '') || 'unattributed';
        onConsole({ origin, level, message: event.message ?? legacyMessage });
      }
    });
    contents.on('preload-error', (_e, preloadPath, error) => onConsole({ origin: originOf(contents.getURL()), level: 'error', message: `preload ${preloadPath}: ${error}` }));
    contents.on('render-process-gone', (_e, details) => onConsole({ origin: originOf(contents.getURL()), level: 'error', message: `renderer gone: ${details.reason}` }));
  }
}

module.exports = {
  lockDownSession, configureEgressSession, isLocked, hardenContents, refusedSwitches, originOf, schemeOf,
  ALLOWED_SCHEMES, DEAD_PROXY, DOWNLOAD_EXTENSIONS, FORBIDDEN_SWITCHES, ALLOWED_SWITCHES,
};
