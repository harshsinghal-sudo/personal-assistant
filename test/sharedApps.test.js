const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { McpManager } = require("../src/main/mcp/mcpManager");
const { McpOAuth } = require("../src/main/mcp/mcpOAuth");
const { MCP_PRESETS, SIGN_INS } = require("../src/main/mcp/mcpPresets");
const { SHARED_APPS_FILE, readSharedApps } = require("../src/main/mcp/sharedApps");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "shared-apps-test-"));

const SHARED = {
  slack: { clientId: "111.222", clientSecret: null },
  google: { clientId: "shared.apps.googleusercontent.com", clientSecret: "shared-secret" },
};

function memoryStore() {
  const data = new Map();
  return {
    read: (name, kind) => data.get(`${name}.${kind}`) ?? null,
    write: (name, kind, value) => data.set(`${name}.${kind}`, value),
    remove: (name, kind) => data.delete(`${name}.${kind}`),
  };
}

function managerWith({ sharedApps = SHARED, config = null, store = memoryStore() } = {}) {
  const configPath = path.join(tempDir(), "mcp.json");
  if (config) fs.writeFileSync(configPath, JSON.stringify({ mcpServers: config }));
  return { manager: new McpManager({ configPath, authStore: store, sharedApps }), store };
}

const account = (manager, name) => manager.accounts().find((a) => a.name === name);

function sharedFile(content) {
  const file = path.join(tempDir(), "sharedApps.json");
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}

test("only apps that are filled in are shared, and Slack's secret never is", () => {
  assert.deepEqual(readSharedApps(sharedFile({ slack: { clientId: "" }, google: { clientId: "", clientSecret: "" } })), {});
  assert.deepEqual(readSharedApps(sharedFile({ slack: { clientId: " 1.2 ", clientSecret: "oops" }, google: { clientId: "g" } })), {
    slack: { clientId: "1.2", clientSecret: null },
  });
  assert.deepEqual(readSharedApps(sharedFile({ google: { clientId: "g", clientSecret: "s" }, other: { clientId: "x" } })), {
    google: { clientId: "g", clientSecret: "s" },
  });
  assert.deepEqual(readSharedApps(path.join(tempDir(), "missing.json")), {});
  const logged = [];
  assert.deepEqual(readSharedApps(sharedFile("{ nope"), (message) => logged.push(message)), {});
  assert.equal(logged.length, 1);
});

test("the repo's own file holds no Slack secret and no token", () => {
  const text = fs.readFileSync(SHARED_APPS_FILE, "utf8");
  assert.equal(JSON.parse(text).slack.clientSecret, undefined);
  assert.doesNotMatch(text, /xox[a-z]-|ya29\.|1\/\/|sk-or-/);
});

test("with shared apps, a fresh install can connect Slack and Google with nothing to set up", () => {
  const { manager } = managerWith();
  for (const name of ["slack", "google"]) {
    const row = account(manager, name);
    assert.equal(row.hasClient, true, name);
    assert.equal(row.sharedApp, true, name);
    assert.equal(row.hasSharedApp, true, name);
    assert.equal(row.signedIn, false, name);
    assert.doesNotMatch(JSON.stringify(row), /shared-secret/, "a window never gets the secret");
  }
});

test("without them, each still asks for the user's own app", () => {
  const { manager } = managerWith({ sharedApps: {} });
  for (const name of ["slack", "google"]) {
    const row = account(manager, name);
    assert.equal(row.hasClient, false, name);
    assert.equal(row.hasSharedApp, false, name);
  }
});

test("the user's own app wins, and clearing it goes back to the shared one", async () => {
  const { manager } = managerWith();
  await manager.setClient("slack", { clientId: "9.9", clientSecret: "mine" });
  let row = account(manager, "slack");
  assert.equal(row.sharedApp, false);
  assert.equal(row.hasSharedApp, true);
  assert.equal(row.hasClientSecret, true);
  assert.equal(account(manager, "google").sharedApp, true, "Google keeps the shared one");
  await manager.setClient("slack", { clientId: null });
  row = account(manager, "slack");
  assert.equal(row.sharedApp, true);
});

test("the owner's saved copy of the shared app signs in the way everyone does", () => {
  const { manager, store } = managerWith();
  store.write("slack", "client", { clientId: SHARED.slack.clientId, clientSecret: "owner-secret" });
  const row = account(manager, "slack");
  assert.equal(row.sharedApp, true);
  assert.equal(row.hasClientSecret, false);
});

test("a second workspace, or a client in mcp.json, isn't given the shared app", () => {
  const { manager } = managerWith({ config: { "slack-other": { preset: "slack" }, slack: { oauth: { clientId: "5.5" } } } });
  const other = account(manager, "slack-other");
  assert.equal(other.hasClient, false);
  assert.equal(other.hasSharedApp, false);
  const slack = account(manager, "slack");
  assert.equal(slack.clientFromConfig, true);
  assert.equal(slack.sharedApp, false);
});

/** A provider's token endpoint that records what it was sent. */
async function tokenServer(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(new URLSearchParams(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, access_token: "token", refresh_token: "refresh", expires_in: 3600, scope: "a" }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return { requests, tokenUrl: `http://127.0.0.1:${server.address().port}/token` };
}

/** Signs in through a browser stand-in that approves at once. */
async function connect({ oauth, tokenUrl }) {
  let authUrl = null;
  let now = 1_000_000;
  const store = memoryStore();
  const auth = new McpOAuth({
    name: "x",
    serverUrl: "https://example.com/mcp",
    oauth: { ...oauth, tokenUrl },
    store,
    now: () => now,
    runFlow: async ({ buildAuthUrl, handleCallback }) => {
      authUrl = new URL(buildAuthUrl("http://localhost:3118/oauth/slack", "state", "challenge"));
      return handleCallback("the-code", "http://localhost:3118/oauth/slack", "the-verifier");
    },
  });
  await auth.signIn();
  return { auth, authUrl, later: (ms) => (now += ms) };
}

test("connecting Slack with the shared app uses PKCE and no secret, at sign-in and at renewal", async (t) => {
  const { requests, tokenUrl } = await tokenServer(t);
  const { auth, authUrl, later } = await connect({ oauth: { ...MCP_PRESETS.slack.oauth, sharedApp: SHARED.slack }, tokenUrl });
  assert.equal(authUrl.origin + authUrl.pathname, "https://slack.com/oauth/v2_user/authorize");
  assert.equal(authUrl.searchParams.get("client_id"), "111.222");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(requests[0].get("code_verifier"), "the-verifier");
  assert.equal(requests[0].has("client_secret"), false);
  later(3_600_000);
  assert.equal(await auth.getAccessToken(), "token");
  assert.equal(requests[1].get("grant_type"), "refresh_token");
  assert.equal(requests[1].get("client_id"), "111.222");
  assert.equal(requests[1].has("client_secret"), false);
});

test("connecting Google with the shared app sends the Desktop client's secret", async (t) => {
  const { requests, tokenUrl } = await tokenServer(t);
  await connect({ oauth: { ...SIGN_INS.google.oauth, sharedApp: SHARED.google }, tokenUrl });
  assert.equal(requests[0].get("client_id"), SHARED.google.clientId);
  assert.equal(requests[0].get("client_secret"), "shared-secret");
  assert.equal(requests[0].get("code_verifier"), "the-verifier");
});

test("when the shared app changes, the old sign-in ends and the user connects again", async (t) => {
  const { requests, tokenUrl } = await tokenServer(t);
  const { auth, later } = await connect({ oauth: { ...MCP_PRESETS.slack.oauth, sharedApp: SHARED.slack }, tokenUrl });
  auth.oauth.sharedApp = { clientId: "333.444", clientSecret: null };
  later(3_600_000);
  assert.equal(await auth.getAccessToken(), null);
  assert.equal(requests.length, 1);
});
