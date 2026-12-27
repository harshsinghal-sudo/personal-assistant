// Notifications on a phone or computer whose browser asked for them (Web Push). Each one
// is encrypted for that browser alone (RFC 8291), so Apple's, Google's or Mozilla's push
// service passes it on without being able to read it, and signed with the server's own key
// (VAPID, RFC 8292).

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const RECORD_SIZE = 4096;
const MAX_PAYLOAD_BYTES = 3000;
const MAX_DEVICES = 10;
const TTL_SECONDS = 12 * 60 * 60;
const TOKEN_SECONDS = 12 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;

// The server posts to the address a browser gives it, so only the browsers' own push
// services count as one.
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /\.push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/];

const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const bytesOf = (text) => Buffer.from(String(text), "base64url");
const hkdf = (secret, salt, info, length) => Buffer.from(crypto.hkdfSync("sha256", secret, salt, info, length));

/** A browser's subscription, checked and trimmed to what's needed; null when it isn't one. */
function readSubscription(value) {
  let url;
  try {
    url = new URL(value?.endpoint);
  } catch {
    return null;
  }
  const { p256dh, auth } = value.keys ?? {};
  if (url.protocol !== "https:" || url.port || url.href.length > 1000 || !PUSH_HOSTS.some((host) => host.test(url.hostname))) return null;
  if (typeof p256dh !== "string" || typeof auth !== "string") return null;
  if (bytesOf(p256dh).length !== 65 || bytesOf(p256dh)[0] !== 4 || bytesOf(auth).length !== 16) return null;
  return { endpoint: url.href, keys: { p256dh, auth } };
}

/** The message as the browser expects it (RFC 8291, aes128gcm, one record). */
function encryptPush(text, { p256dh, auth }, { salt = crypto.randomBytes(16), privateKey = null } = {}) {
  const ecdh = crypto.createECDH("prime256v1");
  if (privateKey) ecdh.setPrivateKey(privateKey);
  else ecdh.generateKeys();
  const ours = ecdh.getPublicKey();
  const theirs = bytesOf(p256dh);
  const shared = ecdh.computeSecret(theirs);
  const input = hkdf(shared, bytesOf(auth), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32);
  const key = hkdf(input, salt, "Content-Encoding: aes128gcm\0", 16);
  const nonce = hkdf(input, salt, "Content-Encoding: nonce\0", 12);
  const cipher = crypto.createCipheriv("aes-128-gcm", key, nonce);
  // 2 marks the last record.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head, 0);
  head.writeUInt32BE(RECORD_SIZE, 16);
  head[20] = ours.length;
  return Buffer.concat([head, ours, body]);
}

/** The server's own push key, made once and kept encrypted in the data folder. */
function loadPushKey(file, { encrypt, decrypt }) {
  let jwk = null;
  try {
    jwk = JSON.parse(decrypt(fs.readFileSync(file)));
  } catch {
    jwk = null;
  }
  if (!jwk?.d) {
    jwk = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ format: "jwk" });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, encrypt(JSON.stringify(jwk)), { mode: 0o600 });
  }
  return {
    privateKey: crypto.createPrivateKey({ key: jwk, format: "jwk" }),
    publicKey: b64(Buffer.concat([Buffer.from([4]), bytesOf(jwk.x), bytesOf(jwk.y)])),
  };
}

/** Says who is sending, to that push service only, for the next hours. */
function vapidHeader({ endpoint, contact, pushKey, now = Date.now() }) {
  const part = (value) => b64(JSON.stringify(value));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + TOKEN_SECONDS, sub: contact };
  const signed = `${part({ typ: "JWT", alg: "ES256" })}.${part(claims)}`;
  const signature = crypto.sign("sha256", Buffer.from(signed), { key: pushKey.privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${signed}.${b64(signature)}, k=${pushKey.publicKey}`;
}

/** One person's devices that asked for notifications. */
class PushDevices {
  /**
   * @param {{
   *   file: string, encrypt: (text: string) => Buffer, decrypt: (blob: Buffer) => string,
   *   pushKey: { privateKey: object, publicKey: string }, contact: string,
   *   fetchFn?: typeof fetch, log?: (message: string, meta?: object) => void,
   * }} options contact: who a push service may ask about this server, its own address
   */
  constructor({ file, encrypt, decrypt, pushKey, contact, fetchFn = globalThis.fetch, log = () => {} }) {
    Object.assign(this, { file, encrypt, decrypt, pushKey, contact, fetchFn, log });
    try {
      this.devices = JSON.parse(decrypt(fs.readFileSync(file))).map(readSubscription).filter(Boolean);
    } catch {
      this.devices = [];
    }
  }

  _save() {
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, this.encrypt(JSON.stringify(this.devices)), { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  add(subscription) {
    const device = readSubscription(subscription);
    if (!device) return false;
    this.devices = [...this.devices.filter((d) => d.endpoint !== device.endpoint), device].slice(-MAX_DEVICES);
    this._save();
    return true;
  }

  remove(endpoint) {
    const left = this.devices.filter((d) => d.endpoint !== endpoint);
    if (left.length === this.devices.length) return;
    this.devices = left;
    this._save();
  }

  /** Sends to every device. @returns {Promise<number>} how many push services took it */
  async send({ title, body, briefId }) {
    const text = JSON.stringify({ title: String(title).slice(0, 200), body: String(body ?? "").slice(0, 400), ...(briefId ? { briefId } : {}) });
    if (Buffer.byteLength(text) > MAX_PAYLOAD_BYTES) return 0;
    const results = await Promise.all(this.devices.map((device) => this._sendTo(device, text)));
    return results.filter(Boolean).length;
  }

  async _sendTo(device, text) {
    const service = new URL(device.endpoint).hostname;
    try {
      const response = await this.fetchFn(device.endpoint, {
        method: "POST",
        headers: {
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: String(TTL_SECONDS),
          urgency: "high",
          authorization: vapidHeader({ endpoint: device.endpoint, contact: this.contact, pushKey: this.pushKey }),
        },
        body: encryptPush(text, device.keys),
        redirect: "error",
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      // The browser took its permission back, or the app was removed from the phone.
      if (response.status === 404 || response.status === 410) this.remove(device.endpoint);
      if (!response.ok) this.log("Push: not taken", { service, status: response.status });
      return response.ok;
    } catch (error) {
      this.log("Push: couldn't send", { service, error: String(error?.message ?? error).slice(0, 120) });
      return false;
    }
  }
}

module.exports = { PushDevices, loadPushKey, readSubscription, encryptPush, vapidHeader };
