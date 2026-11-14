// Unit tests for the Claude broker and the startup-switch guard (plain Node).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, test } from 'node:test';

const require = createRequire(import.meta.url);
const { AiBroker, parseLoose } = require('../src/main/ai.js');

const KEY = 'sk-ant-good-0123456789abcdefghij';
const reply = (text, status = 200) => new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status });

function broker(responses, { key = KEY } = {}) {
  const calls = [];
  const queue = [...responses];
  const b = new AiBroker({
    origin: 'https://api.anthropic.com',
    getKey: () => key,
    getModel: () => 'claude-sonnet-5-5',
    sleep: async () => {},
    fetch: async (url, init) => {
      calls.push({ url, init });
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { b, calls };
}

describe('Claude broker', () => {
  test('sends the prompt with the key, model and API version; parses the JSON reply', async () => {
    const { b, calls } = broker([reply('Sure: {"a":[1,2]} done')]);
    assert.deepEqual(await b.json('Draft it'), { ok: true, value: { a: [1, 2] } });
    assert.equal(calls[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(calls[0].init.headers['x-api-key'], KEY);
    assert.equal(calls[0].init.headers['anthropic-version'], '2023-06-01');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.model, 'claude-sonnet-5-5');
    assert.match(body.messages[0].content, /^Draft it/);
  });

  test('retries overload and server errors, then succeeds', async () => {
    const { b, calls } = broker([reply('', 529), reply('', 500), reply('[1]')]);
    assert.deepEqual(await b.json('x'), { ok: true, value: [1] });
    assert.equal(calls.length, 3);
  });

  test('maps errors to codes the tool understands', async () => {
    assert.equal((await broker([reply('', 401)]).b.json('x')).code, 'unavailable');
    assert.equal((await broker([reply('', 429), reply('', 429), reply('', 429)]).b.json('x')).code, 'rate_limited');
    assert.equal((await broker([new TypeError('fetch failed')]).b.json('x')).code, 'network');
    assert.equal((await broker([Object.assign(new Error('x'), { name: 'AbortError' })]).b.json('x')).code, 'timeout');
    assert.equal((await broker([reply('no json here')]).b.json('x')).code, 'invalid_json');
  });

  test('no key, empty or oversized prompts never reach the network', async () => {
    const { b, calls } = broker([], { key: '' });
    assert.equal((await b.json('x')).code, 'unavailable');
    const { b: b2, calls: c2 } = broker([]);
    assert.equal((await b2.json('')).code, 'bad_request');
    assert.equal((await b2.json('x'.repeat(1_000_001))).code, 'bad_request');
    assert.equal(calls.length + c2.length, 0);
  });

  test('caps concurrent requests', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const b = new AiBroker({ origin: 'o', getKey: () => KEY, getModel: () => 'm', fetch: async () => { await gate; return reply('{}'); } });
    const pending = Array.from({ length: 4 }, () => b.json('x'));
    assert.equal((await b.json('x')).code, 'rate_limited');
    release();
    await Promise.all(pending);
  });

  test('testKey checks format first, then the models endpoint', async () => {
    assert.equal((await broker([]).b.testKey('nope')).code, 'format');
    assert.equal((await broker([new Response('{}', { status: 200 })]).b.testKey(KEY)).ok, true);
    assert.equal((await broker([new Response('{}', { status: 401 })]).b.testKey(KEY)).code, 'auth');
  });

  test('model ids are validated', () => {
    assert.equal(AiBroker.validModel('claude-sonnet-5-5'), true);
    assert.equal(AiBroker.validModel('gpt-4'), false);
    assert.equal(AiBroker.validModel('claude-x"; rm -rf /'), false);
  });

  test('parseLoose', () => {
    assert.deepEqual(parseLoose(' {"x":1} '), { x: 1 });
    assert.deepEqual(parseLoose('text [1,2] more'), [1, 2]);
    assert.throws(() => parseLoose('none'), { code: 'invalid_json' });
  });
});

const { refusedSwitches } = require('../src/main/switches.js');
const cmd = (set = []) => ({ hasSwitch: (s) => set.includes(s) });

describe('release startup-switch guard', () => {
  test('a normal launch passes, including file arguments and macOS -psn', () => {
    assert.deepEqual(refusedSwitches(cmd(), []), []);
    assert.deepEqual(refusedSwitches(cmd(), ['C:\\cases\\a.json', '-psn_0_12345']), []);
  });
  test('IT verification switches are allowed', () => {
    assert.deepEqual(refusedSwitches(cmd(), ['--log-net-log=n.json', '--net-log-capture-mode=Default']), []);
  });
  test('debugging and rerouting switches are refused in every prefix form', () => {
    for (const a of ['--remote-debugging-port=9222', '-remote-debugging-port=9222', '/remote-debugging-port=9222', '--REMOTE-DEBUGGING-PORT=1']) {
      assert.deepEqual(refusedSwitches(cmd(), [a]), ['remote-debugging-port'], a);
    }
    assert.deepEqual(refusedSwitches(cmd(), ['--enable-features=Foo']), ['enable-features']);
  });
  test('switches injected outside argv (environment) are caught', () => {
    assert.deepEqual(refusedSwitches(cmd(['proxy-server']), []), ['proxy-server']);
  });
});
