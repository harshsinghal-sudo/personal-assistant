// Everything secret on the server comes from one key, ASSISTANT_KEY, which is set on the
// host and never written to disk. Each person's saved keys and sign-ins are encrypted with
// a key of their own derived from it, so one person's files are no use with another's.
// Passcodes are only ever stored as hashes.

const crypto = require("node:crypto");

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const VERSION = 1;

/** ASSISTANT_KEY as bytes, or null when it isn't 32 random bytes in base64. */
function parseMasterKey(value) {
  const bytes = Buffer.from(String(value ?? "").trim(), "base64");
  return bytes.length === KEY_BYTES ? bytes : null;
}

/** A separate key for one use: "person:jai", "sessions". */
function deriveKey(masterKey, purpose) {
  return Buffer.from(crypto.hkdfSync("sha256", masterKey, Buffer.alloc(0), `assistant:${purpose}`, KEY_BYTES));
}

/** AES-256-GCM: a version byte, the nonce, the tag, then the text. */
function createCipher(key) {
  return {
    encrypt(text) {
      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
      return Buffer.concat([Buffer.from([VERSION]), iv, cipher.getAuthTag(), body]);
    },
    /** Throws when the text was changed, or encrypted with another key. */
    decrypt(blob) {
      if (blob[0] !== VERSION || blob.length < 1 + IV_BYTES + TAG_BYTES) throw new Error("Not something this server encrypted");
      const iv = blob.subarray(1, 1 + IV_BYTES);
      const tag = blob.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(blob.subarray(1 + IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
    },
  };
}

// Passcodes -------------------------------------------------------------------------

// Letters and digits that can't be mistaken for each other. 16 of them are 80 random
// bits: far too many to guess, so a plain hash is enough.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const PASSCODE_CHARS = 16;

/** "k7mq-2x9d-hw4t-rb8n" */
function newPasscode() {
  const chars = Array.from({ length: PASSCODE_CHARS }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]);
  return chars.join("").replace(/(.{4})(?=.)/g, "$1-");
}

/** What was typed, forgiving capitals, spaces, dashes and look-alikes. */
function normalizePasscode(value) {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^0-9a-z]/g, "")
    .replace(/[il]/g, "1")
    .replace(/o/g, "0");
}

const hashPasscode = (value) => crypto.createHash("sha256").update(`assistant-passcode:${normalizePasscode(value)}`).digest("base64url");

const sameText = (a, b) => {
  const left = crypto.createHash("sha256").update(String(a)).digest();
  const right = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
};

/**
 * Whose passcode this is, or null.
 * @template {{ id: string, passcodeHash: string }} P
 * @param {P[]} people
 * @returns {P | null}
 */
function whosePasscode(people, value) {
  if (normalizePasscode(value).length !== PASSCODE_CHARS) return null;
  const hash = hashPasscode(value);
  let found = null;
  // Every person is compared, so the time taken says nothing.
  for (const person of people) if (sameText(person.passcodeHash, hash)) found = person;
  return found;
}

// Sessions --------------------------------------------------------------------------

const SESSION_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * What a signed-in device keeps, signed so it can't be made up. It carries no secret, and
 * needs no list on the server. A new passcode, or a new ASSISTANT_KEY, ends it.
 */
function createSessions(masterKey, { now = Date.now } = {}) {
  const key = deriveKey(masterKey, "sessions");
  const sign = (person, expires) =>
    crypto.createHmac("sha256", key).update(`${person.id}\n${expires}\n${person.passcodeHash}`).digest("base64url");
  return {
    maxAgeSeconds: Math.floor(SESSION_MS / 1000),
    issue(person) {
      const expires = now() + SESSION_MS;
      return `${person.id}.${expires}.${sign(person, expires)}`;
    },
    /** @template {{ id: string, passcodeHash: string }} P @param {P[]} people @returns {P | null} */
    check(token, people) {
      const [id, expires, signature] = String(token ?? "").split(".");
      const person = people.find((p) => p.id === id);
      if (!person || !signature || !/^\d+$/.test(expires) || Number(expires) <= now()) return null;
      return sameText(signature, sign(person, expires)) ? person : null;
    },
  };
}

module.exports = {
  parseMasterKey,
  deriveKey,
  createCipher,
  newPasscode,
  normalizePasscode,
  hashPasscode,
  whosePasscode,
  createSessions,
};
