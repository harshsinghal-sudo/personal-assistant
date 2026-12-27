// Named secrets (API keys, tokens), encrypted with Electron's safeStorage, which on
// macOS uses a key kept in the login keychain (PRD P0-4). Values stay in the main
// process: windows only ever see the names.

const fs = require("node:fs");
const path = require("node:path");

const SECRET_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SECRET_CHARS = 16 * 1024;
// How mcp.json refers to a secret: "env": { "SLACK_TOKEN": "${secret:slack}" }.
const SECRET_REF = /\$\{secret:([A-Za-z0-9_-]{1,64})\}/g;

const isSecretName = (value) => typeof value === "string" && SECRET_NAME.test(value);

class SecretStore {
  /**
   * @param {{ file: string, encrypt: (text: string) => Buffer, decrypt: (blob: Buffer) => string }} options
   */
  constructor({ file, encrypt, decrypt }) {
    this.file = file;
    this.encrypt = encrypt;
    this.decrypt = decrypt;
  }

  _read() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _write(entries) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  names() {
    return Object.keys(this._read()).filter(isSecretName).sort();
  }

  has(name) {
    return isSecretName(name) && typeof this._read()[name] === "string";
  }

  /** The value, or null when it's missing or can't be decrypted on this Mac. */
  get(name) {
    if (!isSecretName(name)) return null;
    const blob = this._read()[name];
    if (typeof blob !== "string") return null;
    try {
      return this.decrypt(Buffer.from(blob, "base64"));
    } catch {
      return null;
    }
  }

  set(name, value) {
    if (!isSecretName(name)) throw new Error("Secret names may use letters, digits, - and _");
    if (typeof value !== "string" || !value.trim() || value.length > MAX_SECRET_CHARS) {
      throw new Error("A secret must be non-empty text");
    }
    const entries = this._read();
    entries[name] = this.encrypt(value.trim()).toString("base64");
    this._write(entries);
  }

  remove(name) {
    const entries = this._read();
    if (!(name in entries)) return;
    delete entries[name];
    this._write(entries);
  }
}

/**
 * Fills ${secret:name} references in a string map (a server's env or headers).
 * @returns {{ values: Record<string, string>, missing: string[] }}
 */
function resolveSecretRefs(record, secrets) {
  const values = {};
  const missing = new Set();
  for (const [key, raw] of Object.entries(record ?? {})) {
    values[key] = String(raw).replace(SECRET_REF, (_match, name) => {
      const value = secrets.get(name);
      if (value === null) missing.add(name);
      return value ?? "";
    });
  }
  return { values, missing: [...missing] };
}

module.exports = { SecretStore, resolveSecretRefs, isSecretName };
