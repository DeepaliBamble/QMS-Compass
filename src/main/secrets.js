'use strict';
// Small encrypted key-value store in the app-data folder. The encryption key is held by the
// OS keychain through Electron safeStorage (macOS Keychain, Windows DPAPI, Linux Secret Service).
// Values marked secret (the Claude API key) are only written to disk when a real keychain backs
// the encryption; otherwise they live in memory for this session.
const fs = require('node:fs');
const { safeStorage } = require('electron');

class SecretStore {
  /**
   * @param {string} file
   * @param {{ allowWeakSecrets?: boolean }} [opts] allowWeakSecrets is for tests only
   */
  constructor(file, { allowWeakSecrets = false } = {}) {
    // Linux without a keyring: Electron reports no encryption at all. Fall back to its built-in
    // obfuscation so licence data still persists; `strong` stays false, so the Claude key does not.
    if (process.platform === 'linux' && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true);
    this.file = file;
    this.allowWeakSecrets = allowWeakSecrets;
    this.memory = new Map();
    this.data = this.load();
  }

  /** True when encryption keys come from a real OS keychain (not Linux "basic_text"). */
  get strong() {
    if (!safeStorage.isEncryptionAvailable()) return false;
    return process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text';
  }

  load() {
    if (!safeStorage.isEncryptionAvailable()) return {};
    try {
      return JSON.parse(safeStorage.decryptString(fs.readFileSync(this.file)));
    } catch {
      return {};
    }
  }

  /** Returns true if the data reached the disk. */
  save() {
    if (!safeStorage.isEncryptionAvailable()) return false;
    fs.writeFileSync(this.file, safeStorage.encryptString(JSON.stringify(this.data)), { mode: 0o600 });
    return true;
  }

  get(name) {
    return this.memory.has(name) ? this.memory.get(name) : this.data[name];
  }

  /** Persists unless the value is secret and no real keychain is available. Returns true if persisted. */
  set(name, value, { secret = false } = {}) {
    if (secret && !this.strong && !this.allowWeakSecrets) {
      this.memory.set(name, value);
      delete this.data[name];
      this.save();
      return false;
    }
    this.memory.delete(name);
    this.data[name] = value;
    return this.save();
  }

  delete(name) {
    this.memory.delete(name);
    delete this.data[name];
    this.save();
  }
}

module.exports = { SecretStore };
