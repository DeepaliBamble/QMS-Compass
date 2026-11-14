'use strict';
// Bridge for AI-enabled tools (DMAIC). Pages hand over a prompt and get the parsed JSON reply.
// The API key, model and network access stay in the main process.
const { contextBridge, ipcRenderer } = require('electron');

const configured = ipcRenderer.sendSync('ai:configured') === true;

contextBridge.exposeInMainWorld('qmsAI', Object.freeze({
  configured,
  json: async (prompt) => {
    const r = await ipcRenderer.invoke('ai:json', String(prompt));
    if (r && r.ok) return r.value;
    // Same error shape the tool already understands: { code, message }.
    throw { code: r?.code ?? 'unavailable', message: r?.message ?? 'AI request failed' }; // eslint-disable-line no-throw-literal
  },
}));
