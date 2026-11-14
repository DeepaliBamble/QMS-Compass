'use strict';
// Claude broker. Tool pages never see the API key and cannot reach the network themselves:
// they hand a prompt to the main process, which calls the Anthropic Messages API with the
// user's own key. Plain Node (fetch injected) so it can be unit-tested.

const MAX_PROMPT_CHARS = 1_000_000;
const MAX_IN_FLIGHT = 4;
const TIMEOUT_MS = 150_000;
const MODEL_RE = /^claude-[a-z0-9.-]{3,60}$/;
const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{20,200}$/;

/** Pulls a JSON value out of a model reply (it may add text around it). */
function parseLoose(text) {
  const t = String(text ?? '').trim();
  try {
    return JSON.parse(t);
  } catch { /* fall through */ }
  const a = t.search(/[[{]/);
  const b = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(t.slice(a, b + 1));
    } catch { /* fall through */ }
  }
  throw Object.assign(new Error('Reply was not JSON'), { code: 'invalid_json' });
}

class AiBroker {
  /**
   * @param {object} o
   * @param {(url: string, init: object) => Promise<Response>} o.fetch  egress-only fetch
   * @param {string} o.origin  e.g. https://api.anthropic.com
   * @param {() => string | undefined} o.getKey
   * @param {() => string} o.getModel
   */
  constructor({ fetch, origin, getKey, getModel, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { fetch, origin, getKey, getModel, sleep });
    this.inFlight = 0;
  }

  static validKey(key) {
    return typeof key === 'string' && KEY_RE.test(key.trim());
  }

  static validModel(model) {
    return typeof model === 'string' && MODEL_RE.test(model);
  }

  headers(key) {
    return { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  }

  /** Checks a key with the free models endpoint. */
  async testKey(key) {
    if (!AiBroker.validKey(key)) return { ok: false, code: 'format', message: 'Claude API keys start with "sk-ant-".' };
    try {
      const r = await this.fetch(`${this.origin}/v1/models?limit=1`, { method: 'GET', headers: this.headers(key.trim()) });
      if (r.ok) return { ok: true };
      if (r.status === 401 || r.status === 403) return { ok: false, code: 'auth', message: 'Anthropic rejected this key.' };
      return { ok: false, code: 'unavailable', message: `Anthropic answered ${r.status}. Try again later.` };
    } catch {
      return { ok: false, code: 'network', message: 'Could not reach api.anthropic.com. Check the internet connection.' };
    }
  }

  /** Sends one prompt and returns { ok, value } with the parsed JSON reply, or { ok: false, code, message }. */
  async json(prompt) {
    if (typeof prompt !== 'string' || !prompt || prompt.length > MAX_PROMPT_CHARS) {
      return { ok: false, code: 'bad_request', message: 'The request was empty or too large.' };
    }
    const key = this.getKey();
    if (!key) return { ok: false, code: 'unavailable', message: 'Add your Claude API key in QMS Compass Home → Settings.' };
    if (this.inFlight >= MAX_IN_FLIGHT) return { ok: false, code: 'rate_limited', message: 'Too many AI requests at once.' };
    this.inFlight += 1;
    try {
      return await this.send(key, prompt);
    } finally {
      this.inFlight -= 1;
    }
  }

  async send(key, prompt) {
    const body = JSON.stringify({
      model: this.getModel(),
      max_tokens: 8000,
      messages: [{ role: 'user', content: `${prompt}\n\nReply with only the JSON value, with no other text.` }],
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
      let r;
      try {
        r = await this.fetch(`${this.origin}/v1/messages`, { method: 'POST', headers: this.headers(key), body, signal: ac.signal });
      } catch (e) {
        return e?.name === 'AbortError'
          ? { ok: false, code: 'timeout', message: 'Claude took too long to answer.' }
          : { ok: false, code: 'network', message: 'Could not reach api.anthropic.com. Check the internet connection.' };
      } finally {
        clearTimeout(timer);
      }
      if ((r.status === 429 || r.status === 529 || r.status >= 500) && attempt < 2) {
        await this.sleep(1500 * (attempt + 1));
        continue;
      }
      if (r.status === 401 || r.status === 403) return { ok: false, code: 'unavailable', message: 'Anthropic rejected the API key. Update it in Home → Settings.' };
      if (r.status === 429) return { ok: false, code: 'rate_limited', message: 'Claude rate limit reached. Try again shortly.' };
      if (!r.ok) return { ok: false, code: 'unavailable', message: `Claude API error ${r.status}.` };
      try {
        const j = await r.json();
        const text = (j.content ?? []).map((c) => c.text ?? '').join('');
        return { ok: true, value: parseLoose(text) };
      } catch (e) {
        return { ok: false, code: e.code ?? 'invalid_json', message: 'Claude did not return the expected format.' };
      }
    }
    return { ok: false, code: 'unavailable', message: 'Claude is busy. Try again shortly.' };
  }
}

module.exports = { AiBroker, parseLoose };
