#!/usr/bin/env node
// Turns each single-file HTML app in sources/ into a sealed module under generated/:
//   1. swaps every CDN <script>/<link> for a pinned, vendored local copy
//   2. applies the module's patches (each must match an exact number of times)
//   3. moves inline <script> blocks into files so CSP can forbid inline script
//   4. injects the CSP meta tag, the in-page seal and any module CSS
//   5. writes a manifest with per-module CSP and SHA-256 of every output file
// Any mismatch fails the build: a new app version cannot quietly add a CDN or an API call.

import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULES } from '../modules.config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'generated');
const SHARED = path.join(OUT, 'shared');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sha256b64 = (str) => createHash('sha256').update(str, 'utf8').digest('base64');

class BuildError extends Error {}
const fail = (msg) => { throw new BuildError(msg); };

function countOccurrences(haystack, needle) {
  let n = 0;
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++;
  return n;
}

function replaceExactly(html, find, replace, count, label) {
  const n = countOccurrences(html, find);
  if (n !== count) fail(`${label}: expected ${count} match(es), found ${n}\n  looking for: ${find.slice(0, 160)}`);
  return html.split(find).join(replace);
}

/** XML/SVG/Office namespaces: identifiers, never fetched. */
const SAFE_URL = /^https?:\/\/(www\.w3\.org|schemas\.openxmlformats\.org|schemas\.microsoft\.com|purl\.org|ns\.adobe\.com)\//;

const JS_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module']);

/**
 * Walks the HTML like a (simplified) parser: skips comments and raw-text elements,
 * and hands every inline <script> element to `onScript`. Returns the rewritten HTML.
 */
function rewriteInlineScripts(html, onScript) {
  let out = '';
  let i = 0;
  const lower = html.toLowerCase();
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { out += html.slice(i); break; }
    out += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const stop = end === -1 ? html.length : end + 3;
      out += html.slice(lt, stop); i = stop; continue;
    }
    const tag = /^<(style|textarea|title|script)\b/i.exec(html.slice(lt, lt + 12));
    if (!tag) { out += '<'; i = lt + 1; continue; }
    const name = tag[1].toLowerCase();
    const openEnd = html.indexOf('>', lt);
    if (openEnd === -1) fail(`unterminated <${name}> tag`);
    const close = lower.indexOf(`</${name}`, openEnd + 1);
    if (close === -1) fail(`missing </${name}>`);
    const closeEnd = html.indexOf('>', close) + 1;
    const openTag = html.slice(lt, openEnd + 1);
    const body = html.slice(openEnd + 1, close);
    if (name === 'script' && !/\ssrc\s*=/i.test(openTag)) {
      const type = (/\stype\s*=\s*["']?([^"'\s>]+)/i.exec(openTag)?.[1] ?? '').toLowerCase();
      out += JS_TYPES.has(type) ? onScript(body, type) : html.slice(lt, closeEnd);
    } else {
      out += html.slice(lt, closeEnd);
    }
    i = closeEnd;
  }
  return out;
}

/** Inline event-handler attribute values in markup (not inside scripts). */
function staticHandlers(html) {
  const markup = rewriteInlineScripts(html, () => '');
  return [...markup.matchAll(/\son[a-z]+\s*=\s*"([^"]*)"/gi)].map((m) => m[1]);
}

function cspFor(mod, handlerHashes) {
  const script = ["'self'"];
  if (mod.scriptPolicy === 'inline') script.push("'unsafe-inline'");
  else if (handlerHashes.length) script.push("'unsafe-hashes'", ...handlerHashes.map((h) => `'sha256-${h}'`));
  const d = {
    'default-src': ["'none'"],
    'script-src': script,
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:'],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'", 'data:', 'blob:'],
    'media-src': ["'self'", 'data:', 'blob:'],
    'worker-src': ["'none'"],
    'frame-src': ["'none'"],
    'child-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
    'manifest-src': ["'none'"],
  };
  const meta = Object.entries(d).map(([k, v]) => `${k} ${v.join(' ')}`).join('; ');
  // frame-ancestors only works as a header; the meta copy omits it to avoid a console warning.
  return { header: `${meta}; frame-ancestors 'none'`, meta };
}

async function vendorFile(entry, files) {
  if (files.has(entry.as)) return;
  const buf = await readFile(path.join(ROOT, entry.file));
  const pkgDir = entry.file.split('/').slice(0, entry.file.startsWith('node_modules/@') ? 3 : 2).join('/');
  const pkg = JSON.parse(await readFile(path.join(ROOT, pkgDir, 'package.json'), 'utf8'));
  await mkdir(path.dirname(path.join(SHARED, entry.as)), { recursive: true });
  await writeFile(path.join(SHARED, entry.as), buf);
  files.set(entry.as, { package: pkg.name, version: pkg.version, license: pkg.license, sha256: sha256(buf), pkgDir });
}

async function vendorFonts(entry, files) {
  if (files.has(entry.as)) return;
  const css = [];
  for (const { pkg, weights } of entry.fonts) {
    const pkgDir = `node_modules/${pkg}`;
    const meta = JSON.parse(await readFile(path.join(ROOT, pkgDir, 'package.json'), 'utf8'));
    for (const w of weights) {
      const src = await readFile(path.join(ROOT, pkgDir, `${w}.css`), 'utf8');
      for (const m of src.matchAll(/url\(\.\/files\/([^)]+)\)/g)) {
        const target = path.join(SHARED, path.dirname(entry.as), 'files', m[1]);
        await mkdir(path.dirname(target), { recursive: true });
        await cp(path.join(ROOT, pkgDir, 'files', m[1]), target);
      }
      css.push(src);
    }
    files.set(`${entry.as}#${pkg}`, { package: meta.name, version: meta.version, license: meta.license, pkgDir });
  }
  await writeFile(path.join(SHARED, entry.as), css.join('\n'));
  files.set(entry.as, { generated: true });
}

async function thirdPartyNotices(files) {
  const seen = new Set();
  const parts = ['Third-party software shipped in QMS Compass desktop.\n'];
  for (const info of files.values()) {
    if (!info.pkgDir || seen.has(info.pkgDir)) continue;
    seen.add(info.pkgDir);
    let text = '';
    for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license', 'OFL.txt']) {
      try { text = await readFile(path.join(ROOT, info.pkgDir, name), 'utf8'); break; } catch { /* try next */ }
    }
    parts.push(`\n===== ${info.package} ${info.version} (${info.license}) =====\n${text || '(license file not found in package; see package.json)'}`);
  }
  await writeFile(path.join(SHARED, 'THIRD_PARTY_NOTICES.txt'), parts.join('\n'));
}

async function buildModule(mod, vendored) {
  const srcBuf = await readFile(path.join(ROOT, mod.source));
  let html = srcBuf.toString('utf8');
  const label = (s) => `[${mod.id}] ${s}`;

  for (const v of mod.vendor) {
    if (v.fonts) {
      await vendorFonts(v, vendored);
      html = replaceExactly(html, v.from, `<link rel="stylesheet" href="/_shared/${v.as}">`, 1, label(`vendor ${v.as}`));
    } else {
      await vendorFile(v, vendored);
      html = replaceExactly(html, v.from, `<script src="/_shared/${v.as}"></script>`, 1, label(`vendor ${v.as}`));
    }
  }
  for (const p of mod.patches ?? []) html = replaceExactly(html, p.find, p.replace, p.count, label(`patch "${p.why}"`));

  const leftovers = [...html.matchAll(/<(?:script|link|img|iframe)\b[^>]*\s(?:src|href)\s*=\s*["']?(?:https?:)?\/\//gi)];
  if (leftovers.length) fail(label(`external resource still referenced: ${leftovers.map((m) => m[0]).join(', ')}`));
  // Any other absolute http(s) URL in the output must be on the module's allowlist or a known XML namespace.
  const unexpected = [...new Set([...html.matchAll(/https?:\/\/[^\s"'`<>)\\]+/g)].map((m) => m[0]))]
    .filter((u) => !SAFE_URL.test(u) && !(mod.allowUrls ?? []).some((a) => u.startsWith(a)));
  if (unexpected.length) fail(label(`unexpected URL(s) in output: ${unexpected.slice(0, 8).join(', ')}`));

  const modDir = path.join(OUT, 'modules', mod.id);
  await mkdir(modDir, { recursive: true });
  const outputs = {};
  let n = 0;
  const warnings = [];
  html = rewriteInlineScripts(html, (body, type) => {
    n += 1;
    const name = `app-${n}.js`;
    outputs[name] = body;
    return `<script src="/${name}"${type === 'module' ? ' type="module"' : ''}></script>`;
  });

  const handlers = mod.allowHandlers ?? [];
  for (const h of handlers) {
    if (!html.includes(h) && !Object.values(outputs).some((js) => js.includes(h))) fail(label(`allowed handler not found: ${h}`));
  }
  if (mod.scriptPolicy === 'strict') {
    const blocked = staticHandlers(html).filter((h) => !handlers.includes(h));
    if (blocked.length) fail(label(`inline handlers in markup would be blocked by CSP: ${blocked.join(' | ')}`));
    for (const [name, js] of Object.entries(outputs)) {
      const built = [...js.matchAll(/\son[a-z]+="([^"$]*)"/g)].map((m) => m[1]).filter((h) => !handlers.includes(h));
      if (built.length) warnings.push(`${name} builds markup with inline handlers CSP will block: ${built.join(' | ')}`);
    }
  }
  const csp = cspFor(mod, handlers.map(sha256b64));

  // Injected right after the first <meta charset>. Some apps omit </head> and others carry
  // extra <head> tags inside export templates, so the closing tag is not a safe anchor.
  // Module CSS uses !important, so loading before the app's own <style> is fine.
  if (mod.css) outputs['offline.css'] = mod.css.trim() + '\n';
  const head = [
    `<meta http-equiv="Content-Security-Policy" content="${csp.meta}">`,
    '<meta name="referrer" content="no-referrer">',
    '<script src="/_shared/seal.js"></script>',
    ...(mod.css ? ['<link rel="stylesheet" href="/offline.css">'] : []),
  ].join('\n');
  const charset = /<meta\s+charset\s*=\s*["']?[\w-]+["']?\s*\/?>/i.exec(html);
  if (!charset || charset.index > 1024) fail(label('no <meta charset> in the first 1024 bytes to anchor the injected tags'));
  html = html.slice(0, charset.index + charset[0].length) + '\n' + head + html.slice(charset.index + charset[0].length);
  outputs['index.html'] = html;

  const hashes = {};
  for (const [name, content] of Object.entries(outputs)) {
    await writeFile(path.join(modDir, name), content);
    hashes[name] = sha256(Buffer.from(content));
  }
  return {
    id: mod.id, mark: mod.mark, title: mod.title, summary: mod.summary, ai: Boolean(mod.ai),
    scriptPolicy: mod.scriptPolicy, csp: csp.header, smoke: mod.smoke,
    source: { file: mod.source, sha256: sha256(srcBuf) },
    files: hashes, inlineScripts: n, staticHandlers: handlers.length, warnings,
  };
}

async function main() {
  await rm(OUT, { recursive: true, force: true });
  await mkdir(SHARED, { recursive: true });
  await cp(path.join(ROOT, 'src/shared/seal.js'), path.join(SHARED, 'seal.js'));
  const vendored = new Map();
  const modules = [];
  for (const mod of MODULES) modules.push(await buildModule(mod, vendored));
  await thirdPartyNotices(vendored);
  const shared = Object.fromEntries([...vendored].filter(([, v]) => v.sha256).map(([k, v]) => [k, { package: v.package, version: v.version, license: v.license, sha256: v.sha256 }]));
  await writeFile(path.join(OUT, 'manifest.json'), JSON.stringify({ modules, shared }, null, 2));

  for (const m of modules) {
    console.log(`${m.id.padEnd(14)} ${m.scriptPolicy.padEnd(6)} scripts=${m.inlineScripts} handlers=${m.staticHandlers} files=${Object.keys(m.files).length}`);
    for (const w of m.warnings) console.warn(`  warning: ${w}`);
  }
  console.log(`vendored: ${Object.entries(shared).map(([k, v]) => `${v.package}@${v.version}`).join(', ')}`);
}

main().catch((e) => {
  console.error(e instanceof BuildError ? `build-modules: ${e.message}` : e);
  process.exit(1);
});
