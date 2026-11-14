#!/usr/bin/env node
// OS-level proof (Linux): runs a command under strace and fails if any process in the
// tree opened a connection off this machine or sent a DNS query. This catches traffic
// that in-app checks cannot see (WebRTC/UDP, Chromium internals, native code).
//
//   node scripts/trace-network.mjs                      # traces the full test suite
//   node scripts/trace-network.mjs -- ./dist/linux-unpacked/qms-compass   # traces any command
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sep = process.argv.indexOf('--');
const command = sep === -1
  ? ['node', '--test', '--test-concurrency=1', 'test/sealed.test.mjs']
  : process.argv.slice(sep + 1);
const log = path.join(mkdtempSync(path.join(os.tmpdir(), 'qms-trace-')), 'strace.log');

const { ELECTRON_RUN_AS_NODE, ...env } = process.env;
// -yy annotates every fd with its protocol (and endpoints once connected), so a UDP
// connect() (no packets; used by Chromium to probe for an IPv6 route) can be told apart
// from a TCP connect (sends SYN) or any datagram actually sent.
const run = spawnSync('strace', ['-f', '-qq', '-yy', '-e', 'trace=connect,sendto,sendmsg,sendmmsg', '-e', 'signal=none', '-o', log, ...command], {
  stdio: 'inherit',
  env,
});
if (run.error) {
  console.error(`trace-network: could not run strace (${run.error.message}). Install it with: sudo apt install strace`);
  process.exit(2);
}

const isLoopback = (addr) => addr.startsWith('127.') || addr === '::1' || addr.startsWith('::ffff:127.');

/** Destination of a traced call: the explicit sockaddr, else the connected peer from the -yy annotation. */
function destination(line) {
  const m = /sin_port=htons\((\d+)\), sin_addr=inet_addr\("([^"]+)"\)/.exec(line)
    ?? /sin6_port=htons\((\d+)\).*?inet_pton\(AF_INET6, "([^"]+)"/.exec(line);
  if (m) return { port: m[1], addr: m[2] };
  const peer = /->\[?([0-9a-fA-F:.]+?)\]?:(\d+)\]>/.exec(line);
  return peer ? { port: peer[2], addr: peer[1] } : null;
}

const violations = [];
const routeProbes = new Set();
let deadProxyHits = 0;
let inetCalls = 0;
for (const line of readFileSync(log, 'utf8').split('\n')) {
  const call = /^\d+\s+(\w+)\(/.exec(line)?.[1];
  const proto = /<(TCP|UDP)(?:v6)?:/.exec(line)?.[1];
  if (!call || !proto) continue;
  const dest = destination(line);
  if (!dest) continue;
  inetCalls += 1;
  const local = isLoopback(dest.addr);
  if (call === 'connect' && proto === 'UDP') {
    if (!local) routeProbes.add(`${dest.addr}:${dest.port}`); // sets a default peer; sends nothing
  } else if (call === 'connect') {
    if (!local) violations.push(`TCP connection off this machine: ${line.trim()}`);
    else if (dest.port === '9') deadProxyHits += 1;
  } else if (dest.port === '53') {
    violations.push(`DNS query: ${line.trim()}`);
  } else if (!local) {
    violations.push(`${proto} data sent off this machine: ${line.trim()}`);
  }
}

console.log(`\ntrace-network: ${inetCalls} IP socket calls traced (log: ${log})`);
if (routeProbes.size) console.log(`trace-network: UDP route lookups with no data sent: ${[...routeProbes].join(', ')} (UDP connect() only, used by Chromium/WebRTC to find the default route)`);
if (deadProxyHits) console.log(`trace-network: ${deadProxyHits} attempt(s) stopped by the dead proxy (127.0.0.1:9)`);
if (violations.length) {
  console.error(`trace-network: FAIL, ${violations.length} call(s) left this machine:`);
  for (const v of violations.slice(0, 40)) console.error(`  ${v}`);
  process.exit(1);
}
console.log('trace-network: PASS, no process opened a connection off this machine or made a DNS query');
process.exit(run.status ?? 1);
