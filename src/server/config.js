// The server's settings, all from the environment, so nothing secret is in the repo:
//
//   ASSISTANT_KEY     encrypts everyone's saved keys and sign-ins (keys.js)
//   ASSISTANT_PEOPLE  who may use it: "jai:<passcode hash>,sam:<passcode hash>"
//   ASSISTANT_URL     its address; on Railway it's worked out from the service's domain
//   ASSISTANT_DATA    where data is kept; on Railway, the attached volume
//   TZ                the time zone dates are counted in, like Asia/Kolkata
//   SLACK_CLIENT_ID, SLACK_CLIENT_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
//                     the apps people connect through, so they only press Connect
//   OPENROUTER_API_KEY  one key for everybody (each person can save their own instead)
//
// `npm run server:setup -- jai` writes the first ones to .env.server.

const path = require("node:path");
const { parseMasterKey } = require("./keys");
const { readSharedApps } = require("../main/mcp/sharedApps");

const PERSON_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PASSCODE_HASH = /^[A-Za-z0-9_-]{43}$/;
/** Everyone's assistant runs in this one process. */
const MAX_PEOPLE = 5;
const DEFAULT_PORT = 8787;

class ConfigError extends Error {}

const isLoopback = (hostname) => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";

/** "jai:hash,sam:hash" → people, or throws in words the owner can act on. */
function parsePeople(value) {
  const people = String(value ?? "")
    .split(/[,;\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [id, passcodeHash] = entry.split(":").map((part) => part.trim());
      if (!PERSON_ID.test(id)) throw new ConfigError(`ASSISTANT_PEOPLE: "${id.slice(0, 40)}" isn't a name it can use. Use small letters, digits and dashes.`);
      if (!PASSCODE_HASH.test(passcodeHash ?? "")) throw new ConfigError(`ASSISTANT_PEOPLE: ${id} has no valid passcode hash. Make one with npm run server:setup -- ${id}`);
      return { id, passcodeHash };
    });
  if (!people.length) throw new ConfigError("ASSISTANT_PEOPLE is empty. Add someone with npm run server:setup -- <name>");
  if (people.length > MAX_PEOPLE) throw new ConfigError(`ASSISTANT_PEOPLE has ${people.length} people. This server is made for up to ${MAX_PEOPLE}.`);
  if (new Set(people.map((p) => p.id)).size !== people.length) throw new ConfigError("ASSISTANT_PEOPLE names someone twice.");
  // Two people with one passcode would open whichever came last.
  if (new Set(people.map((p) => p.passcodeHash)).size !== people.length) throw new ConfigError("ASSISTANT_PEOPLE has two people with the same passcode.");
  return people;
}

/** The address people open. Anything but this computer has to be https. */
function parseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError("ASSISTANT_URL isn't a web address.");
  }
  const local = isLoopback(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ConfigError("ASSISTANT_URL has to start with https://. Passcodes would cross the internet unprotected otherwise.");
  }
  return { origin: url.origin, host: url.host, secure: url.protocol === "https:", local };
}

/** The apps people connect through: from the environment, or on this computer the repo's own. */
function connectApps(env, local) {
  const apps = local ? readSharedApps() : {};
  for (const [name, prefix] of [["slack", "SLACK"], ["google", "GOOGLE"]]) {
    const clientId = env[`${prefix}_CLIENT_ID`]?.trim();
    if (clientId) apps[name] = { clientId, clientSecret: env[`${prefix}_CLIENT_SECRET`]?.trim() || null };
  }
  return apps;
}

/** @param {NodeJS.ProcessEnv} env */
function readConfig(env = process.env) {
  const masterKey = parseMasterKey(env.ASSISTANT_KEY);
  if (!masterKey) throw new ConfigError("ASSISTANT_KEY is missing or isn't 32 random bytes in base64. Make one with npm run server:setup -- <name>");
  const people = parsePeople(env.ASSISTANT_PEOPLE);
  const port = Number(env.PORT) || DEFAULT_PORT;
  const onRailway = Boolean(env.RAILWAY_ENVIRONMENT_ID || env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID);
  const address = env.ASSISTANT_URL?.trim() || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "");
  if (!address && onRailway) throw new ConfigError("This service has no address yet. In its Settings → Networking, press Generate Domain, then deploy again.");
  const url = parseUrl(address || `http://localhost:${port}`);
  const dataRoot = env.ASSISTANT_DATA?.trim() || env.RAILWAY_VOLUME_MOUNT_PATH;
  if (!dataRoot && onRailway) throw new ConfigError("Attach a volume to this service. Without one, everything would be lost at each deploy.");
  return {
    masterKey,
    people,
    port,
    // Only this computer can reach it, unless it's meant to be hosted.
    host: env.HOST?.trim() || (url.local ? "127.0.0.1" : "0.0.0.0"),
    url,
    dataRoot: path.resolve(dataRoot || path.join(__dirname, "..", "..", "server-data")),
    connectApps: connectApps(env, url.local),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

module.exports = { readConfig, parsePeople, isLoopback, ConfigError, PERSON_ID, MAX_PEOPLE };
