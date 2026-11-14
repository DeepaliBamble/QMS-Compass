'use strict';
// Launcher page. Talks to the main process only through the frozen window.qms bridge,
// and builds DOM with textContent (never innerHTML).
(() => {
  const $ = (id) => document.getElementById(id);
  const qms = window.qms;
  let toastTimer;

  const TITLES = {
    NOT_ACTIVATED: 'Activate QMS Compass',
    INVALID: 'Activate QMS Compass',
    DEVICE_MISMATCH: 'This licence is registered to another computer',
    CLOCK_TAMPERED: "Check this computer's clock",
    EXPIRED: 'Licence expired',
    LEASE_EXPIRED: 'Licence check needed',
    REVOKED: 'Licence revoked',
  };
  const NEEDS_KEY = new Set(['NOT_ACTIVATED', 'INVALID', 'REVOKED']);
  const CAN_CHECK = new Set(['DEVICE_MISMATCH', 'CLOCK_TAMPERED', 'EXPIRED', 'LEASE_EXPIRED', 'REVOKED']);
  let offerMove = false; // set when activation says the licence is on another computer

  function toast(message) {
    const el = $('toast');
    el.textContent = message;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 3600);
  }

  const date = (t) => (t ? new Date(t * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '–');

  /** Runs an action with its button disabled, and writes the outcome into `out`. */
  async function busy(button, out, action) {
    button.disabled = true;
    out.textContent = 'Working…';
    out.className = 'result';
    try {
      const r = await action();
      out.textContent = r?.message ?? (r?.ok ? 'Done.' : 'Something went wrong.');
      out.classList.add(r?.ok ? 'ok' : 'bad');
      return r;
    } catch (err) {
      out.textContent = err?.message ?? 'Something went wrong.';
      out.classList.add('bad');
      return null;
    } finally {
      button.disabled = false;
    }
  }

  function card(mod) {
    const li = document.createElement('li');
    li.className = 'card';
    const tile = document.createElement('div');
    tile.className = 'tile';
    tile.setAttribute('aria-hidden', 'true');
    tile.textContent = mod.mark || mod.title.slice(0, 2).toUpperCase();
    const title = document.createElement('h2');
    title.textContent = mod.title;
    const summary = document.createElement('p');
    summary.textContent = mod.allowed ? mod.summary : 'Not included in your licence.';
    const body = document.createElement('div');
    body.className = 'card-body';
    body.append(title, summary);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'open';
    open.dataset.module = mod.id;
    open.textContent = 'Open';
    open.disabled = !mod.allowed;
    open.setAttribute('aria-label', `Open ${mod.title}`);
    open.addEventListener('click', async () => {
      const r = await qms.openModule(mod.id);
      if (!r?.ok) toast(r?.message ?? 'This tool cannot be opened.');
    });
    li.append(tile, body, open);
    return li;
  }

  function licenseDetails(s) {
    const rows = [
      ['Licensed to', s.userName ? `${s.userName} (${s.userId})` : s.userId],
      ['Valid until', `${date(s.expiresAt)}${s.daysLeft != null ? ` · ${s.daysLeft} days left` : ''}`],
      ['Next check-in by', date(s.leaseExpiresAt)],
      ['Last checked', s.lastSync ? new Date(s.lastSync * 1000).toLocaleString() : 'never'],
      ['This computer', s.deviceId],
    ];
    const dl = $('license-details');
    dl.replaceChildren(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v ?? '–';
      return [dt, dd];
    }));
  }

  async function renderModules() {
    $('modules').replaceChildren(...(await qms.listModules()).map(card));
  }

  async function render(status) {
    const active = status.state === 'ACTIVE';
    $('lock').hidden = active;
    $('home').hidden = !active;
    if (active) {
      licenseDetails(status);
      await renderModules();
      return;
    }
    $('lock-title').textContent = TITLES[status.state] ?? 'Licence';
    $('lock-message').textContent = status.message;
    $('activate-form').hidden = !NEEDS_KEY.has(status.state);
    $('check-row').hidden = !CAN_CHECK.has(status.state) && !offerMove;
    $('check-now').hidden = !CAN_CHECK.has(status.state);
    $('show-move').hidden = status.state !== 'DEVICE_MISMATCH' && !offerMove;
    if (!offerMove) $('move-form').hidden = true;
  }

  async function renderAi() {
    const s = await qms.aiSettings();
    $('ai-state').textContent = s.configured
      ? `A key is saved${s.keychain ? ' in the keychain' : ' for this session only (no OS keychain found)'}. AI drafting is on in DMAIC.`
      : 'No key saved. AI drafting is off; every tool still works by hand.';
    $('clear-key').hidden = !s.configured;
    $('model').value = s.model;
  }

  function wire() {
    $('activate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = $('license-key').value;
      const r = await busy(e.submitter, $('lock-result'), () => qms.activate(key));
      // New computer while the licence is still on the old one: offer the move.
      offerMove = r?.code === 'device_mismatch';
      if (offerMove) $('move-key').value = key.trim().toUpperCase();
      if (r?.status) await render(r.status);
    });
    for (const [id, out] of [['check-now', 'lock-result'], ['check-now-2', 'lic-result']]) {
      $(id).addEventListener('click', async (e) => {
        const r = await busy(e.currentTarget, $(out), () => qms.checkLicense());
        if (r?.status) render(r.status);
      });
    }
    $('show-move').addEventListener('click', () => { $('move-form').hidden = false; $('move-key').focus(); });
    $('move-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await busy(e.submitter, $('lock-result'), () => qms.changeDevice({
        licenseKey: $('move-key').value, userId: $('move-user').value, email: $('move-email').value,
      }));
      if (r?.status) render(r.status);
    });

    $('key-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await busy(e.submitter, $('ai-result'), async () => {
        const res = await qms.setApiKey($('api-key').value);
        return res.ok ? { ok: true, message: res.persisted ? 'Key saved and working.' : 'Key works, but it is kept only until QMS Compass closes (no OS keychain).' } : res;
      });
      if (r?.ok) $('api-key').value = '';
      renderAi();
    });
    $('clear-key').addEventListener('click', async (e) => {
      await busy(e.currentTarget, $('ai-result'), async () => ({ ...(await qms.clearApiKey()), message: 'Key removed.' }));
      renderAi();
    });
    $('model-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await busy(e.submitter, $('ai-result'), async () => {
        const r = await qms.setModel($('model').value.trim());
        return r.ok ? { ok: true, message: 'Model saved.' } : r;
      });
    });

    $('erase').addEventListener('click', async () => {
      if (await qms.eraseAllData()) toast('All working data erased.');
    });
    qms.onLicenseChanged((status) => render(status));
  }

  async function init() {
    wire();
    const [info, status] = await Promise.all([qms.appInfo(), qms.licenseStatus()]);
    $('version').textContent = `Version ${info.version}`;
    $('storage').textContent = info.storage === 'persistent' ? 'Work is saved on this computer only' : 'Work is erased when the app closes';
    await Promise.all([render(status), renderAi()]);
    document.body.dataset.ready = 'true';
  }

  init().catch((err) => toast(`Could not start: ${err.message}`));
})();
