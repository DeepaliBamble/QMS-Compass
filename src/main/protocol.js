'use strict';
// app:// handler. Each module is its own origin (app://<id>/), so modules cannot read
// each other's storage. Files come only from the bundled app directory; /_shared/ maps
// to the vendored libraries and fonts. Every HTML response carries that module's CSP.
const fs = require('node:fs/promises');
const path = require('node:path');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const COMMON_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'no-store',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=(), midi=(), display-capture=()',
};

const status = (code) => new Response(null, { status: code });

/** Resolves a URL path inside `base`; returns null if it would escape it. */
function resolveInside(base, urlPath) {
  const file = path.resolve(base, `.${urlPath}`);
  return file === base || file.startsWith(base + path.sep) ? file : null;
}

/**
 * @param {{ hosts: Map<string, {root: string, csp: string}>, sharedRoot: string }} opts
 */
function createHandler({ hosts, sharedRoot }) {
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return status(405);
    let url;
    let urlPath;
    try {
      url = new URL(request.url);
      urlPath = decodeURIComponent(url.pathname);
    } catch {
      return status(400);
    }
    const host = hosts.get(url.hostname);
    if (!host || urlPath.includes('\0')) return status(404);
    // Windows aliases: "a.html::$DATA", "a.html." and "a.html " all open a.html with another extension.
    if (urlPath.includes(':') || urlPath.split('/').some((seg) => /[. ]$/.test(seg))) return status(404);
    if (urlPath.endsWith('/')) urlPath += 'index.html';

    const shared = urlPath.startsWith('/_shared/');
    const file = shared
      ? resolveInside(sharedRoot, urlPath.slice('/_shared'.length))
      : resolveInside(host.root, urlPath);
    if (!file) return status(403);

    let body;
    try {
      body = await fs.readFile(file);
    } catch {
      return status(404);
    }
    const ext = path.extname(file).toLowerCase();
    // CSP on every response, so no path trick can get a document served without it.
    const headers = { ...COMMON_HEADERS, 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Content-Security-Policy': host.csp };
    return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
  };
}

module.exports = { createHandler, resolveInside };
