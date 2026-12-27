// The web server: the screens, a sign-in with a passcode, and one address for the screens'
// calls. Everything but the sign-in page and /health needs a signed-in device, and each
// device reaches only its own person's assistant.

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const zlib = require("node:zlib");

const { isLoopback } = require("./config");
const { whosePasscode, createSessions, createCipher, deriveKey } = require("./keys");
const { Person } = require("./person");
const { loadPushKey } = require("./push");
const { SignIns, CALLBACK_PATH } = require("./signIn");

const RENDERER = path.join(__dirname, "..", "..", "dist", "renderer");
const MAX_BODY_BYTES = 256 * 1024;
const PING_MS = 25_000;
/** Wrong passcodes from one address before it stops listening to it for a while. */
const MAX_WRONG = 10;
const WRONG_WINDOW_MS = 10 * 60 * 1000;
const MAX_ADDRESSES = 1000;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Every built file, read once. Only what's in this list is ever served. */
function readScreens(dir) {
  const files = new Map();
  const walk = (folder, base) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const url = `${base}${entry.name}`;
      if (entry.isDirectory()) walk(path.join(folder, entry.name), `${url}/`);
      else if (TYPES[path.extname(entry.name)]) {
        const type = TYPES[path.extname(entry.name)];
        const body = fs.readFileSync(path.join(folder, entry.name));
        files.set(url, {
          type,
          body,
          zipped: type.startsWith("image/png") ? null : zlib.gzipSync(body, { level: 9 }),
          // Vite puts a hash of the content in these names.
          cache: url.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache",
        });
      }
    }
  };
  walk(dir, "/");
  if (!files.has("/index.html")) throw new Error("The screens aren't built. Run npm run build first.");
  files.set("/", files.get("/index.html"));
  return files;
}

async function readJson(req) {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "Send JSON.");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "That's too long.");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Said below.
  }
  throw new HttpError(400, "That isn't something I can read.");
}

const cookieIn = (req, name) =>
  (req.headers.cookie ?? "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);

/**
 * @param {{
 *   config: ReturnType<typeof import("./config").readConfig>,
 *   log: (message: string, meta?: object) => void,
 *   version?: string, screens?: string, fetchFn?: typeof fetch, now?: () => number,
 * }} options
 */
function createServer({ config, log, version = "", screens = RENDERER, fetchFn = globalThis.fetch, now = Date.now }) {
  const files = readScreens(screens);
  const sessions = createSessions(config.masterKey, { now });
  const signIns = new SignIns({ origin: config.url.origin });
  const pushKey = loadPushKey(path.join(config.dataRoot, "push-key.bin"), createCipher(deriveKey(config.masterKey, "push")));
  const people = new Map(config.people.map(({ id }) => [id, new Person({ id, config, signIns, pushKey, version, log, fetchFn })]));
  // __Host- makes the browser refuse the cookie from anywhere but this exact address.
  const cookieName = config.url.secure ? "__Host-assistant" : "assistant";
  /** @type {Map<string, number[]>} when each address got it wrong */
  const wrong = new Map();

  const cookie = (value, maxAge) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${config.url.secure ? "; Secure" : ""}`;

  /** The person this device is signed in as, or null. */
  const whoIs = (req) => {
    const person = sessions.check(cookieIn(req, cookieName), config.people);
    return person ? (people.get(person.id) ?? null) : null;
  };

  const headers = (extra = {}) => ({
    "content-security-policy": CSP,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "noindex, nofollow",
    "cross-origin-opener-policy": "same-origin",
    ...(config.url.secure ? { "strict-transport-security": "max-age=31536000" } : {}),
    ...extra,
  });
  const json = (res, status, value, extra = {}) => {
    res.writeHead(status, headers({ "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }));
    res.end(JSON.stringify(value));
  };

  /** A change has to come from the server's own page, not from another site's. */
  const checkOrigin = (req) => {
    const site = req.headers["sec-fetch-site"];
    if (site && site !== "same-origin" && site !== "none") throw new HttpError(403, "Not allowed.");
    const { origin } = req.headers;
    if (!origin) return;
    let host = null;
    try {
      host = new URL(origin).host;
    } catch {
      host = null;
    }
    // On this computer, localhost and 127.0.0.1 are the same place.
    const own = host === config.url.host || (config.url.local && host === req.headers.host && isLoopback(new URL(origin).hostname));
    if (!own) throw new HttpError(403, "Not allowed.");
  };

  const signIn = async (req, res) => {
    // Behind the host's proxy, which sets this header itself; on this computer there's none.
    const address = String((!config.url.local && req.headers["x-real-ip"]) || req.socket.remoteAddress);
    const recent = (wrong.get(address) ?? []).filter((at) => now() - at < WRONG_WINDOW_MS);
    if (recent.length >= MAX_WRONG) throw new HttpError(429, "Too many wrong passcodes. Try again in 10 minutes.");
    const { passcode } = await readJson(req);
    const person = whosePasscode(config.people, passcode);
    if (!person) {
      wrong.delete(address);
      wrong.set(address, [...recent, now()]);
      if (wrong.size > MAX_ADDRESSES) wrong.delete(wrong.keys().next().value);
      log("Wrong passcode", { count: recent.length + 1 });
      throw new HttpError(401, "That passcode isn't right.");
    }
    wrong.delete(address);
    log(`[${person.id}] Signed in on a device`);
    json(res, 200, { id: person.id }, { "set-cookie": cookie(sessions.issue(person), sessions.maxAgeSeconds) });
  };

  /** Slack or Google sent the browser back. */
  const callback = async (person, url, res) => {
    const outcome = await signIns.finish(person.id, url.searchParams);
    const query = new URLSearchParams({ page: "settings" });
    if (outcome) {
      query.set("account", outcome.name);
      query.set("code", outcome.ok ? "ok" : outcome.code);
      if (outcome.providerError) query.set("reason", outcome.providerError);
    } else {
      query.set("code", "oauth_state_mismatch");
    }
    res.writeHead(303, headers({ location: `/#${query}`, "cache-control": "no-store" }));
    res.end();
  };

  const POSTS = {
    "/api/call": async (person, body) => {
      if (typeof body.channel !== "string" || !Array.isArray(body.args)) throw new HttpError(400, "That isn't something I can read.");
      const answer = await person.call(body.channel, body.args);
      if (!answer) throw new HttpError(404, "There's no such thing here.");
      return answer;
    },
    "/api/push/on": (person, body) => ({ ok: person.devices.add(body.subscription) }),
    "/api/push/off": (person, body) => {
      if (typeof body.endpoint === "string") person.devices.remove(body.endpoint);
      return { ok: true };
    },
    "/api/push/test": async (person) => ({
      ok: (await person.devices.send({ title: "Notifications are on", body: "This is where I'll tell you what can't wait." })) > 0,
    }),
  };

  const route = async (req, res) => {
    const url = URL.parse(req.url, config.url.origin);
    if (!url) throw new HttpError(400, "That isn't an address I know.");
    const { pathname } = url;

    if (req.method === "GET" || req.method === "HEAD") {
      if (pathname === "/health") return json(res, 200, { ok: true });
      const file = files.get(pathname);
      if (file) {
        const zip = file.zipped && /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
        res.writeHead(200, headers({ "content-type": file.type, "cache-control": file.cache, vary: "accept-encoding", ...(zip ? { "content-encoding": "gzip" } : {}) }));
        return res.end(req.method === "HEAD" ? undefined : zip ? file.zipped : file.body);
      }
      const person = whoIs(req);
      if (pathname === CALLBACK_PATH) {
        if (person) return callback(person, url, res);
        res.writeHead(303, headers({ location: "/#page=settings", "cache-control": "no-store" }));
        return res.end();
      }
      if (pathname === "/api/session") return person ? json(res, 200, { id: person.id, pushKey: pushKey.publicKey }) : json(res, 401, { error: "Not signed in." });
      if (pathname === "/api/events") {
        if (!person) throw new HttpError(401, "Not signed in.");
        res.writeHead(200, headers({ "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" }));
        res.write(": hello\n\n");
        return person.connect(res);
      }
      throw new HttpError(404, "There's no such page.");
    }

    if (req.method !== "POST") throw new HttpError(405, "Not allowed.");
    checkOrigin(req);
    if (pathname === "/api/sign-in") return signIn(req, res);
    const person = whoIs(req);
    if (!person) throw new HttpError(401, "Not signed in.");
    if (pathname === "/api/sign-out") return json(res, 200, { ok: true }, { "set-cookie": cookie("", 0) });
    const handler = POSTS[pathname];
    if (!handler) throw new HttpError(404, "There's no such thing here.");
    json(res, 200, await handler(person, await readJson(req)));
  };

  const server = http.createServer((req, res) => {
    route(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      // The address without its query: a sign-in's code would be in there.
      if (status === 500) log("Request failed", { path: String(req.url).split("?")[0], error: String(error?.message ?? error).slice(0, 300) });
      if (res.headersSent) return res.destroy();
      json(res, status, { error: status === 500 ? "Something went wrong. Try again." : error.message });
    });
  });
  // Longer than the proxy in front keeps an idle connection (60 s on Railway).
  server.keepAliveTimeout = 65_000;

  let pings = null;
  return {
    server,
    people,
    start() {
      for (const person of people.values()) person.start();
      pings = setInterval(() => {
        for (const person of people.values()) person.ping();
      }, PING_MS);
      pings.unref?.();
    },
    stop() {
      clearInterval(pings);
      for (const person of people.values()) person.stop();
      server.close();
      server.closeAllConnections();
    },
  };
}

module.exports = { createServer };
