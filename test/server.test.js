const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { CHANNELS } = require("../src/renderer/lib/channels.ts");
const { createServer } = require("../src/server/app");
const { backUp } = require("../src/server/backup");
const { readConfig, parsePeople } = require("../src/server/config");
const { createCipher, createSessions, deriveKey, hashPasscode, newPasscode, whosePasscode } = require("../src/server/keys");
const { PushDevices, encryptPush, loadPushKey, readSubscription } = require("../src/server/push");
const { SignIns } = require("../src/server/signIn");
const { ChatStore } = require("../src/main/store");

// Nothing here may reach the internet, or use a key from the shell it runs in.
delete process.env.OPENROUTER_API_KEY;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const { hostname } = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (hostname !== "127.0.0.1") throw new Error(`A test tried to reach ${hostname}`);
  return realFetch(input, init);
};

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "assistant-server-test-"));
const KEY = crypto.randomBytes(32);
const ANA = "aaaa-bbbb-cccc-dddd";
const BEN = "eeee-ffff-gggg-hhhh";
const PEOPLE = `ana:${hashPasscode(ANA)},ben:${hashPasscode(BEN)}`;

/** A built page to serve, without building the real one. */
function screens() {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><title>Assistant</title>");
  fs.writeFileSync(path.join(dir, "notes.txt"), "not a page");
  return dir;
}

/** The server on a free port, with nothing watching, so no test reaches the internet. */
async function start(t, { env = {}, fetchFn = async () => new Response("", { status: 201 }), now } = {}) {
  const dataRoot = tempDir();
  const config = readConfig({ ASSISTANT_KEY: KEY.toString("base64"), ASSISTANT_PEOPLE: PEOPLE, ASSISTANT_DATA: dataRoot, ...env });
  const app = createServer({ config, log: () => {}, version: "1.2.3", screens: screens(), fetchFn, now });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => app.stop());
  const { port } = app.server.address();
  const ask = (pathname, { method = "GET", body, cookie, headers = {} } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          port,
          host: "127.0.0.1",
          path: pathname,
          method,
          headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode, headers: res.headers, text, json: () => JSON.parse(text) });
          });
        }
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
    });
  const signIn = async (passcode) => {
    const res = await ask("/api/sign-in", { method: "POST", body: { passcode } });
    return res.headers["set-cookie"]?.[0].split(";")[0];
  };
  const call = async (cookie, channel, ...args) => (await ask("/api/call", { method: "POST", cookie, body: { channel, args } })).json();
  return { app, config, dataRoot, port, ask, signIn, call };
}

test("keys: what one person's key encrypts, another's can't read, and changes are noticed", () => {
  const ana = createCipher(deriveKey(KEY, "person:ana"));
  const ben = createCipher(deriveKey(KEY, "person:ben"));
  const blob = ana.encrypt("xoxp-secret ✓");
  assert.equal(ana.decrypt(blob), "xoxp-secret ✓");
  assert.equal(blob.includes("xoxp"), false);
  assert.notDeepEqual(ana.encrypt("same"), ana.encrypt("same"));
  assert.throws(() => ben.decrypt(blob));
  const changed = Buffer.from(blob);
  changed[changed.length - 1] ^= 1;
  assert.throws(() => ana.decrypt(changed));
  assert.throws(() => ana.decrypt(Buffer.from("short")));
});

test("passcodes: random, forgiving to type, and found only when right", () => {
  const passcode = newPasscode();
  assert.match(passcode, /^([0-9a-hjkmnp-tv-z]{4}-){3}[0-9a-hjkmnp-tv-z]{4}$/);
  assert.notEqual(passcode, newPasscode());
  const people = [{ id: "ana", passcodeHash: hashPasscode("k0m1-2x9d-hw4t-rb8n") }];
  for (const typed of ["k0m1-2x9d-hw4t-rb8n", " K0M12X9D HW4T RB8N ", "kOml-2x9d-hw4t-rb8n"]) assert.equal(whosePasscode(people, typed)?.id, "ana");
  for (const typed of ["", "k0m1", "k0m1-2x9d-hw4t-rb8p", null, {}]) assert.equal(whosePasscode(people, typed), null);
});

test("sessions: can't be made up, and end with time or a new passcode", () => {
  let time = 1_000_000;
  const sessions = createSessions(KEY, { now: () => time });
  const ana = { id: "ana", passcodeHash: "h1" };
  const ben = { id: "ben", passcodeHash: "h2" };
  const token = sessions.issue(ana);
  assert.equal(sessions.check(token, [ana, ben]), ana);
  assert.equal(sessions.check(token.replace("ana", "ben"), [ana, ben]), null);
  assert.equal(sessions.check(token.replace(/\.(\d)/, ".9$1"), [ana, ben]), null);
  assert.equal(sessions.check(token, [{ ...ana, passcodeHash: "new" }]), null);
  assert.equal(sessions.check(token, [ben]), null);
  assert.equal(createSessions(crypto.randomBytes(32), { now: () => time }).check(token, [ana]), null);
  for (const bad of [undefined, "", "ana", "ana..", "ana.x.y"]) assert.equal(sessions.check(bad, [ana]), null);
  time += 181 * 86_400_000;
  assert.equal(sessions.check(token, [ana]), null);
});

test("config: says what's missing, insists on https, and keeps data on Railway's volume", () => {
  const base = { ASSISTANT_KEY: KEY.toString("base64"), ASSISTANT_PEOPLE: PEOPLE };
  assert.throws(() => readConfig({}), /ASSISTANT_KEY/);
  assert.throws(() => readConfig({ ...base, ASSISTANT_KEY: "c2hvcnQ=" }), /ASSISTANT_KEY/);
  assert.throws(() => readConfig({ ...base, ASSISTANT_PEOPLE: "" }), /ASSISTANT_PEOPLE/);
  assert.throws(() => readConfig({ ...base, ASSISTANT_URL: "http://example.com" }), /https/);
  assert.throws(() => readConfig({ ...base, RAILWAY_ENVIRONMENT_ID: "e", RAILWAY_PUBLIC_DOMAIN: "a.up.railway.app" }), /volume/);
  assert.throws(() => readConfig({ ...base, RAILWAY_ENVIRONMENT_ID: "e", RAILWAY_VOLUME_MOUNT_PATH: "/data" }), /Generate Domain/);
  assert.throws(() => parsePeople(`ana:${hashPasscode(ANA)},ben:${hashPasscode(ANA)}`), /same passcode/);
  assert.throws(() => parsePeople(`../x:${hashPasscode(ANA)}`), /name/);

  const local = readConfig(base);
  assert.deepEqual([local.url.origin, local.host, local.url.secure], ["http://localhost:8787", "127.0.0.1", false]);

  const hosted = readConfig({ ...base, PORT: "3000", RAILWAY_PUBLIC_DOMAIN: "a.up.railway.app", RAILWAY_VOLUME_MOUNT_PATH: "/data", SLACK_CLIENT_ID: "1.2", SLACK_CLIENT_SECRET: "s" });
  assert.deepEqual([hosted.url.origin, hosted.host, hosted.port, hosted.dataRoot], ["https://a.up.railway.app", "0.0.0.0", 3000, "/data"]);
  // The repo's Google client is a desktop one: Google takes it back to this computer only.
  assert.deepEqual(hosted.connectApps, { slack: { clientId: "1.2", clientSecret: "s" } });
});

test("server: without signing in there's only the page", async (t) => {
  const { ask } = await start(t);
  const page = await ask("/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /default-src 'self'.*frame-ancestors 'none'/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal((await ask("/health")).status, 200);
  for (const pathname of ["/api/session", "/api/events"]) assert.equal((await ask(pathname)).status, 401, pathname);
  for (const pathname of ["/api/call", "/api/push/on", "/api/push/test", "/api/sign-out"]) {
    assert.equal((await ask(pathname, { method: "POST", body: { channel: "chats:list", args: [] } })).status, 401, pathname);
  }
  for (const pathname of ["/notes.txt", "/../package.json", "/%2e%2e/package.json", "/assets/", "/settings.json"]) {
    assert.equal((await ask(pathname)).status, 404, pathname);
  }
  assert.equal((await ask("/api/session", { cookie: "assistant=ana.99999999999999.x" })).status, 401);
});

test("server: a passcode opens its own person's assistant, and only that", async (t) => {
  const { ask, signIn, call, dataRoot } = await start(t);
  assert.equal(await signIn("aaaa-bbbb-cccc-ddde"), undefined);
  const ana = await signIn(ANA);
  const ben = await signIn(BEN);
  assert.deepEqual((await ask("/api/session", { cookie: ana })).json().id, "ana");

  assert.equal((await call(ana, "apikey:set", "sk-or-anas-key")).result.ok, true);
  assert.equal((await call(ana, "notes:add", { text: "Priya is my manager", area: "work" })).result.ok, true);
  assert.equal((await call(ana, "memory:overview")).result.facts.length, 1);
  assert.equal((await call(ben, "memory:overview")).result.facts.length, 0);
  assert.equal((await call(ana, "app:state")).result.apiKeySource, "saved");
  assert.equal((await call(ben, "app:state")).result.apiKeySource, null);

  // On disk the key is unreadable, and the person's folder is theirs alone.
  assert.deepEqual(fs.readdirSync(path.join(dataRoot, "people")).sort(), ["ana", "ben"]);
  const saved = fs.readFileSync(path.join(dataRoot, "people", "ana", "app-keys.json"), "utf8");
  assert.equal(saved.includes("sk-or-anas-key"), false);
  assert.equal(saved.includes(Buffer.from("sk-or-anas-key").toString("base64")), false);

  const out = await ask("/api/sign-out", { method: "POST", cookie: ana, body: {} });
  assert.match(out.headers["set-cookie"][0], /^assistant=; .*Max-Age=0/);
});

test("server: the cookie is kept from scripts, other sites and plain http", async (t) => {
  const { ask } = await start(t, { env: { ASSISTANT_URL: "https://assistant.example" } });
  const res = await ask("/api/sign-in", { method: "POST", body: { passcode: ANA }, headers: { origin: "https://assistant.example" } });
  assert.match(res.headers["set-cookie"][0], /^__Host-assistant=ana\.\S+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  assert.match(res.headers["strict-transport-security"], /max-age/);
});

test("server: another site can't act as the user", async (t) => {
  const { ask, port } = await start(t, { env: { ASSISTANT_URL: "https://assistant.example" } });
  const cookie = (await ask("/api/sign-in", { method: "POST", body: { passcode: ANA } })).headers["set-cookie"][0].split(";")[0];
  const post = (headers, body = { channel: "chats:list", args: [] }) => ask("/api/call", { method: "POST", cookie, body, headers });
  assert.equal((await post({ origin: "https://assistant.example" })).status, 200);
  assert.equal((await post({ origin: "https://evil.example" })).status, 403);
  assert.equal((await post({ origin: "null" })).status, 403);
  // A page that got its own name to point here still has its own origin.
  assert.equal((await post({ origin: "https://evil.example", host: "evil.example" })).status, 403);
  assert.equal((await post({ origin: `http://127.0.0.1:${port}` })).status, 403);
  assert.equal((await post({ "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await post({ "content-type": "text/plain" })).status, 415);
});

test("server: guessing stops after ten tries, for that address only", async (t) => {
  let time = Date.now();
  const { ask } = await start(t, { env: { ASSISTANT_URL: "https://assistant.example" }, now: () => time });
  const attempt = async (passcode, ip) => (await ask("/api/sign-in", { method: "POST", body: { passcode }, headers: { "x-real-ip": ip } })).status;
  for (let i = 0; i < 10; i++) assert.equal(await attempt("aaaa-bbbb-cccc-ddde", "203.0.113.5"), 401);
  assert.equal(await attempt(ANA, "203.0.113.5"), 429);
  assert.equal(await attempt(ANA, "203.0.113.6"), 200);
  time += 11 * 60 * 1000;
  assert.equal(await attempt(ANA, "203.0.113.5"), 200);
});

test("server: only the screens' own calls are taken, and what's for the Mac isn't", async (t) => {
  const { ask, signIn } = await start(t);
  const cookie = await signIn(ANA);
  const status = async (body) => (await ask("/api/call", { method: "POST", cookie, body })).status;
  assert.equal(await status({ channel: "chats:list", args: [] }), 200);
  for (const channel of ["mcp-open-config", "shell:open-external", "window:open-main", "clipboard:write", "constructor", "__proto__", "nope"]) {
    assert.equal(await status({ channel, args: [] }), 404, channel);
  }
  assert.equal(await status({ channel: "chats:list" }), 400);
  assert.equal(await status("{"), 400);
  assert.equal(await status("[]"), 400);
  assert.equal(await status({ channel: "x", args: ["y".repeat(300_000)] }), 413);
});

test("web: every call the browser makes has the preload's name for it, and an answer", async (t) => {
  const preload = fs.readFileSync(path.join(__dirname, "..", "src", "preload", "preload.cjs"), "utf8");
  const inMac = Object.fromEntries([...preload.matchAll(/^ {2}(\w+): invoke\("([^"]+)"\)/gm)].map(([, name, channel]) => [name, channel]));
  const browserOnly = ["copyText", "openMain", "hidePanel", "openExternal", "mcpOpenConfig", "revealNotebookNote"];
  assert.deepEqual({ ...CHANNELS, ...Object.fromEntries(browserOnly.map((name) => [name, inMac[name]])) }, inMac);
  const { app } = await start(t);
  for (const channel of Object.values(CHANNELS)) assert.ok(app.people.get("ana").handlers.has(channel), channel);
});

test("server: notes and skills work there too, each person's their own", async (t) => {
  const { app, dataRoot, signIn, call } = await start(t);
  const [ana, ben] = [await signIn(ANA), await signIn(BEN)];
  const { skills } = (await call(ana, "skills:list")).result;
  assert.deepEqual(skills.map((skill) => skill.name), ["make-note", "save-skill", "summarize"]);
  const text = skills.find((skill) => skill.name === "summarize").text;
  assert.deepEqual((await call(ana, "skills:save", { name: "summarize", text: `${text}\n\nActions first.` })).result, { ok: true });
  const origin = async (cookie) => (await call(cookie, "skills:list")).result.skills.find((skill) => skill.name === "summarize").origin;
  assert.deepEqual([await origin(ana), await origin(ben)], ["changed", "built-in"]);
  assert.equal((await call(ana, "skills:remove", "summarize")).result, true);
  assert.equal(await origin(ana), "built-in");

  const note = app.people.get("ana").assistant.skills.notebook.add({ text: "The call is at 10.", title: "Call" });
  const file = path.join(dataRoot, "people", "ana", "notes", note.id);
  assert.ok(fs.existsSync(file));
  assert.equal((await call(ana, "notebook:list")).result[0].title, "Call");
  assert.deepEqual((await call(ben, "notebook:list")).result, []);
  assert.equal((await call(ben, "notebook:remove", note.id)).result, false);
  assert.equal((await call(ana, "notebook:remove", note.id)).result, true);
  assert.equal(fs.existsSync(file), false);
  // The image Railway builds has only the folders its Dockerfile names.
  const root = path.join(__dirname, "..");
  for (const folder of ["prompts", "skills"]) {
    assert.match(fs.readFileSync(path.join(root, "Dockerfile"), "utf8"), new RegExp(`^COPY ${folder} `, "m"));
    assert.match(fs.readFileSync(path.join(root, ".dockerignore"), "utf8"), new RegExp(`^!${folder}$`, "m"));
  }
});

test("server: the person's open browsers hear what changes, and nobody else's", async (t) => {
  const { port, signIn, call } = await start(t);
  const [ana, ben] = [await signIn(ANA), await signIn(BEN)];
  const listen = (cookie) =>
    new Promise((resolve) => {
      const heard = [];
      http.get({ port, host: "127.0.0.1", path: "/api/events", headers: { cookie } }, (res) => {
        assert.equal(res.headers["content-type"], "text/event-stream");
        res.on("data", (chunk) => heard.push(...[...String(chunk).matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data))));
        res.on("error", () => {});
        resolve(heard);
      });
    });
  const [toAna, toBen] = [await listen(ana), await listen(ben)];
  await call(ana, "notes:add", { text: "I leave by 7 on Tuesdays", area: "personal" });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(toAna, [{ channel: "memory:changed", payload: {} }]);
  assert.deepEqual(toBen, []);
});

test("server: what Go copies and opens, and the chat it opens, happen in that browser", async (t) => {
  const { app, signIn, call } = await start(t);
  const cookie = await signIn(ANA);
  const { awake } = app.people.get("ana").assistant;
  const original = awake.go;
  awake.go = async function go() {
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.copy("On it");
    this.open("https://example.slack.com/archives/C1/p1");
    this.open("javascript:alert(1)");
    return { ok: true, outcome: "Copied" };
  };
  t.after(() => (awake.go = original));
  const [first, second] = await Promise.all([call(cookie, "briefs:go", { id: 1, text: "On it" }), call(cookie, "chats:list")]);
  assert.deepEqual(first.effects, [
    { type: "copy", text: "On it" },
    { type: "open", url: "https://example.slack.com/archives/C1/p1" },
  ]);
  assert.deepEqual(second.effects, []);
});

/** A tool server's sign-in, as Slack or Google would run it. */
async function provider(t) {
  const seen = { tokens: [] };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const base = `http://127.0.0.1:${server.address().port}`;
    const json = (value, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) return json({ resource: `${base}/mcp`, authorization_servers: [base] });
    if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
      return json({ issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ["S256"] });
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    if (url.pathname === "/register") {
      seen.registered = JSON.parse(body);
      return json({ client_id: "registered-1" }, 201);
    }
    if (url.pathname === "/token") {
      seen.tokens.push(Object.fromEntries(new URLSearchParams(body)));
      return json({ access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 });
    }
    return json({ error: "nope" }, 401);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}

test("connecting an account: the browser goes there and comes back, and only its own person can finish", async (t) => {
  const { base, seen } = await provider(t);
  const { app, ask, signIn, call, dataRoot } = await start(t);
  fs.writeFileSync(
    path.join(dataRoot, "people", "ana", "mcp.json"),
    JSON.stringify({ mcpServers: { notes: { url: `${base}/mcp`, oauth: {} } } })
  );
  const [ana, ben] = [await signIn(ANA), await signIn(BEN)];

  const { result } = await call(ana, "mcp-sign-in", "notes");
  assert.equal(result.ok, true, JSON.stringify(result));
  const there = new URL(result.redirect);
  const state = there.searchParams.get("state");
  assert.equal(there.origin + there.pathname, `${base}/authorize`);
  assert.equal(there.searchParams.get("redirect_uri"), "http://localhost:8787/oauth/callback");
  assert.equal(there.searchParams.get("code_challenge_method"), "S256");
  assert.deepEqual(seen.registered.redirect_uris, ["http://localhost:8787/oauth/callback"]);

  // Someone else opens the link meant for Ana: nothing happens, and hers still works.
  const back = `/oauth/callback?code=c1&state=${state}`;
  assert.equal((await ask(back, { cookie: ben })).headers.location, "/#page=settings&code=oauth_state_mismatch");
  assert.equal((await ask(back)).headers.location, "/#page=settings");
  assert.equal(seen.tokens.length, 0);

  assert.equal((await ask(back, { cookie: ana })).headers.location, "/#page=settings&account=notes&code=ok");
  assert.equal(seen.tokens[0].code, "c1");
  assert.equal(crypto.createHash("sha256").update(seen.tokens[0].code_verifier).digest("base64url"), there.searchParams.get("code_challenge"));
  // Once used, the link is spent.
  assert.equal((await ask(back, { cookie: ana })).headers.location, "/#page=settings&code=oauth_state_mismatch");
  assert.equal(seen.tokens.length, 1);
  assert.equal((await call(ana, "mcp-accounts")).result.find((a) => a.name === "notes").signedIn, true);
  const files = fs.readdirSync(path.join(dataRoot, "people", "ana", "mcp-auth"));
  for (const file of files) assert.equal(fs.readFileSync(path.join(dataRoot, "people", "ana", "mcp-auth", file)).includes("rt-1"), false, file);
  assert.equal(app.people.get("ana").signIns.waiting.size, 0);
});

test("connecting an account: a refusal, a second try and a missing app each say so", async (t) => {
  const { base } = await provider(t);
  const { app, ask, signIn, call, dataRoot } = await start(t);
  fs.writeFileSync(
    path.join(dataRoot, "people", "ana", "mcp.json"),
    JSON.stringify({ mcpServers: { slack: { preset: "slack" }, notes: { url: `${base}/mcp`, oauth: {} } } })
  );
  const ana = await signIn(ANA);
  const stateOf = async () => new URL((await call(ana, "mcp-sign-in", "notes")).result.redirect).searchParams.get("state");
  const first = await stateOf();
  const second = await stateOf();
  assert.deepEqual([...app.people.get("ana").signIns.waiting.keys()], [second]);
  assert.match((await ask(`/oauth/callback?code=c&state=${first}`, { cookie: ana })).headers.location, /mismatch/);
  assert.equal(
    (await ask(`/oauth/callback?error=access_denied&state=${second}`, { cookie: ana })).headers.location,
    "/#page=settings&account=notes&code=oauth_denied&reason=access_denied"
  );
  const slack = (await call(ana, "mcp-accounts")).result.find((a) => a.preset === "slack");
  assert.equal(slack.redirectUri, "http://localhost:8787/oauth/callback");
  assert.equal((await call(ana, "mcp-sign-in", slack.name)).result.code, "NOT_CONFIGURED");
  assert.deepEqual((await call(ana, "mcp-sign-in", "../x")).result, { ok: false, code: "invalid" });
});

test("sign-ins give up when nobody comes back", async () => {
  const signIns = new SignIns({ origin: "https://assistant.example" });
  const flow = signIns.flowFor("ana", () => {});
  const options = { buildAuthUrl: () => "https://provider.example", handleCallback: async () => ({}) };
  await assert.rejects(flow({ ...options, timeoutMs: 5 }), { code: "oauth_timeout" });
  const controller = new AbortController();
  const waiting = flow({ ...options, timeoutMs: 1000, signal: controller.signal });
  controller.abort();
  await assert.rejects(waiting, { code: "oauth_cancelled" });
  assert.equal(signIns.waiting.size, 0);
});

test("push: encrypts exactly as the standard's own example (RFC 8291, appendix A)", () => {
  const out = encryptPush(
    "When I grow up, I want to be a watermelon",
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    { salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"), privateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url") }
  );
  assert.equal(
    out.toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
  );
});

/** What a browser would hand over when notifications are turned on. */
function browserSubscription(endpoint) {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey("base64url"), auth: crypto.randomBytes(16).toString("base64url") } };
}

test("push: only the browsers' own services count as an address", () => {
  assert.ok(readSubscription(browserSubscription("https://web.push.apple.com/abc")));
  assert.ok(readSubscription(browserSubscription("https://fcm.googleapis.com/fcm/send/abc")));
  for (const endpoint of [
    "http://web.push.apple.com/abc",
    "https://web.push.apple.com:8443/abc",
    "https://web.push.apple.com.evil.example/abc",
    "https://evilpush.apple.com/abc",
    "https://127.0.0.1/abc",
    "http://169.254.169.254/latest",
    "https://user@internal.example/abc",
    "nonsense",
  ]) {
    assert.equal(readSubscription(browserSubscription(endpoint)), null, endpoint);
  }
  assert.equal(readSubscription({ endpoint: "https://web.push.apple.com/abc", keys: { p256dh: "x", auth: "y" } }), null);
  assert.equal(readSubscription(null), null);
});

test("push: signs each notification, keeps devices encrypted, and drops ones that are gone", async () => {
  const dir = tempDir();
  const cipher = createCipher(KEY);
  const pushKey = loadPushKey(path.join(dir, "push-key.bin"), cipher);
  assert.equal(loadPushKey(path.join(dir, "push-key.bin"), cipher).publicKey, pushKey.publicKey);
  const sent = [];
  let status = 201;
  const options = {
    file: path.join(dir, "push.bin"),
    ...cipher,
    pushKey,
    contact: "https://assistant.example",
    fetchFn: async (url, init) => {
      sent.push({ url, ...init });
      return new Response("", { status });
    },
  };
  const devices = new PushDevices(options);
  const phone = browserSubscription("https://web.push.apple.com/phone");
  assert.equal(devices.add(phone), true);
  assert.equal(devices.add(phone), true);
  assert.equal(devices.add({ endpoint: "https://evil.example" }), false);
  assert.equal(await devices.send({ title: "Priya needs an answer", body: "Today", briefId: 7 }), 1);

  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(sent[0].headers.authorization);
  const [head, claims, signature] = token.split(".");
  assert.equal(key, pushKey.publicKey);
  const { aud, sub, exp } = JSON.parse(Buffer.from(claims, "base64url"));
  assert.deepEqual([aud, sub], ["https://web.push.apple.com", "https://assistant.example"]);
  assert.ok(exp * 1000 - Date.now() < 24 * 3_600_000);
  const point = Buffer.from(key, "base64url");
  const publicKey = crypto.createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } });
  assert.ok(crypto.verify("sha256", Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url")));
  assert.equal(sent[0].body.includes("Priya"), false);

  assert.equal(fs.readFileSync(options.file).includes("apple"), false);
  assert.equal(new PushDevices(options).devices.length, 1);
  status = 500;
  assert.equal(await devices.send({ title: "x" }), 0);
  assert.equal(devices.devices.length, 1);
  status = 410;
  await devices.send({ title: "x" });
  assert.equal(devices.devices.length, 0);
  assert.equal(new PushDevices(options).devices.length, 0);
});

test("push: an alert from awake mode reaches the person's own devices", async (t) => {
  const sent = [];
  const { app, ask, signIn } = await start(t, {
    fetchFn: async (url) => {
      sent.push(url);
      return new Response("", { status: 201 });
    },
  });
  const [ana, ben] = [await signIn(ANA), await signIn(BEN)];
  const on = (cookie, name) => ask("/api/push/on", { method: "POST", cookie, body: { subscription: browserSubscription(`https://web.push.apple.com/${name}`) } });
  assert.equal((await on(ana, "ana")).json().ok, true);
  assert.equal((await on(ben, "ben")).json().ok, true);
  app.people.get("ana").assistant.awake.notify({ title: "Call Priya", body: "At 4" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(sent, ["https://web.push.apple.com/ana"]);
  await ask("/api/push/off", { method: "POST", cookie: ana, body: { endpoint: "https://web.push.apple.com/ana" } });
  assert.equal((await ask("/api/push/test", { method: "POST", cookie: ana, body: {} })).json().ok, false);
});

test("backups: one a day, readable, and only the last few are kept", () => {
  const dir = path.join(tempDir(), "ana's data");
  const store = new ChatStore(path.join(dir, "assistant.db"));
  store.createChat("Plan the week");
  const day = 86_400_000;
  const start = Date.UTC(2026, 11, 20, 12);
  assert.equal(backUp(store.db, dir, { now: start }), true);
  assert.equal(backUp(store.db, dir, { now: start + 3_600_000 }), false);
  for (let i = 1; i <= 4; i++) backUp(store.db, dir, { now: start + i * day });
  store.close();
  const files = fs.readdirSync(path.join(dir, "backups")).sort();
  assert.deepEqual(files, ["assistant-2026-12-22.db", "assistant-2026-12-23.db", "assistant-2026-12-24.db"]);
  const copy = new ChatStore(path.join(dir, "backups", files[2]));
  assert.equal(copy.listChats()[0].title, "Plan the week");
  copy.close();
});

test("setup: adds people, keeps only a hash, and never shows a passcode twice", () => {
  const file = path.join(tempDir(), ".env.server");
  const script = path.join(__dirname, "..", "scripts", "server-setup.mjs");
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { env: { ...process.env, ASSISTANT_ENV_FILE: file }, encoding: "utf8" });
  const passcode = /\n {2}(\S+)\n/.exec(run("ana"))[1];
  const text = fs.readFileSync(file, "utf8");
  assert.equal(text.includes(passcode), false);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const env = () => Object.fromEntries(fs.readFileSync(file, "utf8").trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  const config = readConfig(env());
  assert.equal(whosePasscode(config.people, passcode).id, "ana");
  const key = env().ASSISTANT_KEY;

  const again = spawnSync(process.execPath, [script, "ana"], { env: { ...process.env, ASSISTANT_ENV_FILE: file }, encoding: "utf8" });
  assert.equal(again.status, 1);
  run("ben");
  const fresh = /\n {2}(\S+)\n/.exec(run("ana", "--new-passcode"))[1];
  const { people } = readConfig(env());
  assert.deepEqual(people.map((p) => p.id), ["ana", "ben"]);
  assert.equal(whosePasscode(people, passcode), null);
  assert.equal(whosePasscode(people, fresh).id, "ana");
  assert.equal(env().ASSISTANT_KEY, key);
  run("ben", "--remove");
  assert.deepEqual(readConfig(env()).people.map((p) => p.id), ["ana"]);
});
