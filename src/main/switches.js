'use strict';
// Startup-switch guard for release builds. Plain Node so it can be unit-tested.

/** Release builds accept only these command-line switches (all harmless). */
const ALLOWED_SWITCHES = new Set([
  'log-net-log', 'net-log-capture-mode', // lets IT verify network behaviour
  'ozone-platform', 'ozone-platform-hint', 'enable-wayland-ime', 'force-device-scale-factor', 'lang',
]);
/** Always refused, also when injected by environment variables rather than argv. */
const FORBIDDEN_SWITCHES = [
  'remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins',
  'inspect', 'inspect-brk', 'inspect-port', 'js-flags',
  'disable-web-security', 'disable-site-isolation-trials', 'allow-running-insecure-content',
  'unsafely-treat-insecure-origin-as-secure',
  // Not listed: allow-file-access-from-files. Electron sets it itself on every launch, and this app
  // never loads file:// pages. A user passing it on the command line is still refused by the allowlist.
  'proxy-server', 'proxy-pac-url', 'proxy-bypass-list', 'no-proxy-server', 'proxy-auto-detect',
  'host-rules', 'host-resolver-rules', 'ignore-certificate-errors', 'ssl-key-log-file',
  'load-extension', 'user-data-dir', 'no-sandbox', 'disable-gpu-sandbox', 'disable-setuid-sandbox',
  'disable-seccomp-filter-sandbox', 'renderer-cmd-prefix', 'browser-subprocess-path', 'utility-cmd-prefix',
  'enable-blink-features', 'auth-server-allowlist',
];

/**
 * Switches a release build must refuse. argv is what the user passed (after the executable);
 * hasSwitch also sees switches injected through environment variables.
 */
function refusedSwitches(commandLine, argv) {
  const passed = argv
    .filter((a) => /^(--?|\/)[a-z]/i.test(a) && !/^-psn_|^-NS/.test(a))
    .map((a) => a.replace(/^(--?|\/)/, '').split('=')[0].toLowerCase());
  const notAllowed = passed.filter((s) => !ALLOWED_SWITCHES.has(s));
  const injected = FORBIDDEN_SWITCHES.filter((s) => commandLine.hasSwitch(s));
  return [...new Set([...notAllowed, ...injected])];
}

module.exports = { refusedSwitches, ALLOWED_SWITCHES, FORBIDDEN_SWITCHES };
