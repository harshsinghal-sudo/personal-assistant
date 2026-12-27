// Internet tool servers: the Streamable HTTP client, sign-in and the manager,
// against a fake MCP server and a fake sign-in server on 127.0.0.1.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const { McpHttpClient } = require("../src/main/mcp/mcpHttpClient");
const {
  McpCredentialStore,
  McpOAuth,
  discoverAuthorization,
  parseTokenResponse,
} = require("../src/main/mcp/mcpOAuth");
const { isToolOffered, parseMcpConfig, presetSpec } = require("../src/main/mcp/mcpConfig");
const { McpManager } = require("../src/main/mcp/mcpManager");

const TOOLS = [
  {
    name: "search_threads",
    description: "Search mail",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: "send_message",
    description: "Send mail",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false },
  },
];

/** A fake MCP server (POST /mcp) plus its sign-in server, in one process. */
async function startFakeServer({ validTokens = ["good-token", "good-token-2"], registration = false } = {}) {
  const seen = { requests: [], cancelled: [], deleted: 0, tokenRequests: [], registrations: [] };
  let sessionCounter = 0;
  const sessions = new Set();
  const server = http.createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };

    if (url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return json(200, {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        ...(registration ? { scopes_supported: ["openid", "email"] } : {}),
      });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        revocation_endpoint: `${origin}/revoke`,
        ...(registration ? { registration_endpoint: `${origin}/register` } : {}),
      });
    }
    if (url.pathname === "/register" && registration) {
      const request = JSON.parse(body);
      seen.registrations.push(request);
      return json(201, { client_id: `registered-${seen.registrations.length}`, ...request });
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      seen.tokenRequests.push(Object.fromEntries(form));
      if (form.get("client_id") === "forgotten") return json(401, { error: "invalid_client" });
      if (form.get("grant_type") === "authorization_code" && form.get("code") === "the-code") {
        if (!form.get("code_verifier")) return json(400, { error: "invalid_request" });
        return json(200, { access_token: "good-token", refresh_token: "r1", expires_in: 3600 });
      }
      if (form.get("grant_type") === "refresh_token" && form.get("refresh_token") === "r1") {
        return json(200, { access_token: "good-token-2", refresh_token: "r2", expires_in: 3600 });
      }
      if (form.get("refresh_token") === "busy") return json(503, { error: "server_error" });
      return json(400, { error: "invalid_grant" });
    }
    if (url.pathname === "/revoke") {
      seen.revoked = new URLSearchParams(body).get("token");
      return json(200, {});
    }
    if (url.pathname !== "/mcp") return json(404, {});

    const auth = req.headers.authorization ?? "";
    if (!validTokens.some((token) => auth === `Bearer ${token}`)) {
      res.writeHead(401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      });
      return res.end();
    }
    if (req.method === "DELETE") {
      seen.deleted++;
      sessions.delete(req.headers["mcp-session-id"]);
      res.writeHead(200);
      return res.end();
    }
    const message = JSON.parse(body);
    seen.requests.push({
      method: message.method,
      session: req.headers["mcp-session-id"] ?? null,
      protocol: req.headers["mcp-protocol-version"] ?? null,
    });
    if (message.method === "initialize") {
      const id = `s${++sessionCounter}`;
      sessions.add(id);
      return json(
        200,
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          },
        },
        { "mcp-session-id": id }
      );
    }
    if (!sessions.has(req.headers["mcp-session-id"])) return json(404, {});
    if (message.method === "notifications/initialized") {
      res.writeHead(202);
      return res.end();
    }
    if (message.method === "notifications/cancelled") {
      seen.cancelled.push(message.params.requestId);
      res.writeHead(202);
      return res.end();
    }
    if (message.method === "tools/list") {
      // An event stream: a notification first, then the answer split over two writes.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: {} })}\n\n`
      );
      const answer = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });
      res.write(`id: 1\r\ndata: ${answer.slice(0, 20)}`);
      setTimeout(() => res.end(`${answer.slice(20)}\r\n\r\n`), 10);
      return undefined;
    }
    if (message.method === "tools/call") {
      if (message.params.name === "slow") return undefined; // never answers
      return json(200, {
        jsonrpc: "2.0",
        id: message.id,
        result: {
          content: [{ type: "text", text: `searched: ${message.params.arguments.query}` }],
        },
      });
    }
    return json(200, { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "nope" } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    url: `${origin}/mcp`,
    seen,
    expireSessions: () => sessions.clear(),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-auth-test-"));
  // Stands in for safeStorage: anything reversible that isn't plain text.
  const encrypt = (text) => Buffer.from(text, "utf8").map((byte) => byte ^ 0x5a);
  const decrypt = (blob) => ({
    value: Buffer.from(blob)
      .map((byte) => byte ^ 0x5a)
      .toString("utf8"),
  });
  return { dir, store: new McpCredentialStore({ dir, encrypt, decrypt }) };
}

/** Plays the browser: checks the authorize URL, then hands back the code. */
function fakeBrowser(check = () => {}) {
  return async ({ buildAuthUrl, handleCallback }) => {
    const redirectUri = "http://127.0.0.1:49999";
    const url = new URL(buildAuthUrl(redirectUri, "state-1", "challenge-1"));
    check(url);
    return handleCallback("the-code", redirectUri, "verifier-1");
  };
}

test("http client: initializes, lists tools from an event stream and calls a tool", async () => {
  const fake = await startFakeServer();
  try {
    const client = new McpHttpClient({
      name: "fake",
      url: fake.url,
      getAccessToken: async () => "good-token",
    });
    await client.start();
    assert.equal(client.alive, true);
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["search_threads", "send_message"]
    );
    const result = await client.callTool("search_threads", { query: "invoice" });
    assert.equal(result.content[0].text, "searched: invoice");
    // The session and protocol version ride on every request after initialize.
    const afterInit = fake.seen.requests.filter((request) => request.method !== "initialize");
    assert.ok(afterInit.every((request) => request.session === "s1"));
    assert.ok(afterInit.every((request) => request.protocol === "2025-06-18"));
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.seen.deleted, 1);
  } finally {
    await fake.close();
  }
});

test("http client: a refused token is renewed once, then reported as needing sign-in", async () => {
  const fake = await startFakeServer();
  try {
    const asked = [];
    const renewing = new McpHttpClient({
      name: "fake",
      url: fake.url,
      getAccessToken: async ({ forceRefresh }) => {
        asked.push(forceRefresh);
        return forceRefresh ? "good-token" : "stale-token";
      },
    });
    await renewing.start();
    assert.deepEqual(asked.slice(0, 2), [false, true]);

    const refused = new McpHttpClient({
      name: "fake",
      url: fake.url,
      getAccessToken: async () => "bad",
    });
    await assert.rejects(refused.start(), (error) => error.code === "AUTH_REQUIRED");
  } finally {
    await fake.close();
  }
});

test("http client: a timeout cancels the request and an ended session restarts", async () => {
  const fake = await startFakeServer();
  try {
    const client = new McpHttpClient({
      name: "fake",
      url: fake.url,
      getAccessToken: async () => "good-token",
    });
    await client.start();
    await assert.rejects(
      client.callTool("slow", {}, { timeoutMs: 100 }),
      (error) => error.code === "TIMEOUT"
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fake.seen.cancelled.length, 1);

    fake.expireSessions();
    const result = await client.callTool("search_threads", { query: "again" });
    assert.equal(result.content[0].text, "searched: again");
    assert.equal(fake.seen.requests.filter((request) => request.method === "initialize").length, 2);
  } finally {
    await fake.close();
  }
});

test("sign-in: endpoints are discovered from the server", async () => {
  const fake = await startFakeServer();
  try {
    const endpoints = await discoverAuthorization(fake.url);
    assert.deepEqual(endpoints, {
      authorizationEndpoint: `${fake.origin}/authorize`,
      tokenEndpoint: `${fake.origin}/token`,
      revocationEndpoint: `${fake.origin}/revoke`,
    });
  } finally {
    await fake.close();
  }
});

test("sign-in: PKCE code exchange, encrypted storage, refresh and sign-out", async () => {
  const fake = await startFakeServer();
  const { dir, store } = tempStore();
  let clock = 1_000_000;
  try {
    const auth = new McpOAuth({
      name: "fake",
      serverUrl: fake.url,
      oauth: { scopes: ["mail.read", "mail.search"], resourceParam: true },
      store,
      now: () => clock,
      runFlow: fakeBrowser((url) => {
        assert.equal(url.origin + url.pathname, `${fake.origin}/authorize`);
        assert.equal(url.searchParams.get("client_id"), "client-1");
        assert.equal(url.searchParams.get("code_challenge"), "challenge-1");
        assert.equal(url.searchParams.get("code_challenge_method"), "S256");
        assert.equal(url.searchParams.get("scope"), "mail.read mail.search");
        assert.equal(url.searchParams.get("resource"), fake.url);
      }),
    });
    await assert.rejects(auth.signIn(), (error) => error.code === "NOT_CONFIGURED");
    auth.setClient({ clientId: "client-1", clientSecret: "secret-1" });
    await auth.signIn();
    const exchange = fake.seen.tokenRequests[0];
    assert.equal(exchange.code_verifier, "verifier-1");
    assert.equal(exchange.client_secret, "secret-1");

    // Nothing is stored as plain text, and the files are private.
    for (const file of fs.readdirSync(dir)) {
      const bytes = fs.readFileSync(path.join(dir, file), "utf8");
      assert.ok(!bytes.includes("good-token") && !bytes.includes("secret-1"));
      assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
    }

    assert.equal(await auth.getAccessToken(), "good-token");
    clock += 3_600_000; // expired: renewed with the refresh token
    assert.equal(await auth.getAccessToken(), "good-token-2");
    assert.equal(store.read("fake", "tokens").refreshToken, "r2");

    await auth.signOut();
    assert.equal(auth.hasTokens(), false);
    assert.equal(fake.seen.revoked, "r2");
  } finally {
    await fake.close();
  }
});

test("sign-in: a refused refresh ends the sign-in; a busy server doesn't", async () => {
  const fake = await startFakeServer();
  const { store } = tempStore();
  try {
    const auth = new McpOAuth({
      name: "fake",
      serverUrl: fake.url,
      oauth: { clientId: "client-1" },
      store,
    });
    const base = {
      accessToken: "old",
      expiresAt: 0,
      clientId: "client-1",
      tokenEndpoint: `${fake.origin}/token`,
    };
    store.write("fake", "tokens", { ...base, refreshToken: "busy" });
    await assert.rejects(auth.getAccessToken(), (error) => error.code === "TOKEN_UNAVAILABLE");
    assert.equal(auth.hasTokens(), true);

    store.write("fake", "tokens", { ...base, refreshToken: "revoked" });
    assert.equal(await auth.getAccessToken(), null);
    assert.equal(auth.hasTokens(), false);
  } finally {
    await fake.close();
  }
});

test("sign-in: Slack's token answers are read", () => {
  assert.deepEqual(
    parseTokenResponse(
      {
        ok: true,
        access_token: "xoxe.xoxp-1",
        refresh_token: "xoxe-1",
        expires_in: 43200,
        scope: "search:read.public",
      },
      0
    ),
    {
      accessToken: "xoxe.xoxp-1",
      refreshToken: "xoxe-1",
      expiresAt: 43_200_000,
      scope: "search:read.public",
    }
  );
  assert.equal(
    parseTokenResponse({ ok: true, authed_user: { access_token: "xoxp-2" } }, 0).accessToken,
    "xoxp-2"
  );
  assert.throws(
    () => parseTokenResponse({ ok: false, error: "invalid_code" }),
    (error) => error.code === "TOKEN_REFUSED" && error.providerError === "invalid_code"
  );
});

test("presets: Slack's named reads are offered, writes never", () => {
  const slack = presetSpec("slack");
  assert.equal(slack.url, "https://mcp.slack.com/mcp");
  assert.equal(isToolOffered({ name: "slack_search_public" }, slack), true);
  assert.equal(isToolOffered({ name: "slack_send_message" }, slack), false);
  assert.equal(
    isToolOffered({ name: "slack_read_channel", annotations: { destructiveHint: true } }, slack),
    false
  );
  // An mcp.json entry named after a preset inherits it.
  const { servers } = parseMcpConfig(
    JSON.stringify({ mcpServers: { slack: { timeoutMs: 5000 } } })
  );
  assert.equal(servers[0].url, "https://mcp.slack.com/mcp");
  assert.equal(servers[0].timeoutMs, 5000);
});

test("manager: an internet server needs sign-in, then offers its read-only tools", async () => {
  const fake = await startFakeServer();
  const { store } = tempStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-test-"));
  const configPath = path.join(dir, "mcp.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({ mcpServers: { mail: { url: fake.url, oauth: { scopes: ["mail.read"] } } } })
  );
  const manager = new McpManager({
    configPath,
    authStore: store,
    createAuth: (spec) =>
      new McpOAuth({
        name: spec.name,
        serverUrl: spec.url,
        oauth: spec.oauth,
        store,
        runFlow: fakeBrowser(),
      }),
  });
  try {
    let list = await manager.listTools({ waitMs: 2000 });
    assert.equal(list.tools.length, 0);
    assert.equal(list.servers.find((server) => server.name === "mail").status, "needs_sign_in");

    const before = manager.accounts();
    assert.deepEqual(before.map((account) => account.name).sort(), ["google", "mail", "slack"]);
    assert.equal(before.find((account) => account.name === "slack").hasClient, false);
    assert.ok(!JSON.stringify(before).includes("token"));

    await manager.setClient("mail", { clientId: "client-1" });
    await manager.signIn("mail");
    list = await manager.listTools({ waitMs: 2000 });
    assert.deepEqual(
      list.tools.map((tool) => tool.name),
      ["mail__search_threads"]
    );
    const result = await manager.callTool({ name: "mail__search_threads", args: { query: "q3" } });
    assert.equal(result.ok, true);
    assert.equal(result.text, "searched: q3");

    const account = manager.accounts().find((entry) => entry.name === "mail");
    assert.equal(account.signedIn, true);
    assert.equal(account.status, "ready");

    await manager.signOut("mail");
    list = await manager.listTools({ waitMs: 2000 });
    assert.equal(list.tools.length, 0);
  } finally {
    manager.stopAll();
    await fake.close();
  }
});

test("manager: a preset joins once signed in", async () => {
  const { store } = tempStore();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-test-"));
  const manager = new McpManager({
    configPath: path.join(dir, "mcp.json"),
    authStore: store,
    // Never reaches the network: the client only records what it was given.
    createClient: (options) => {
      const client = new (require("events").EventEmitter)();
      client.alive = true;
      client.options = options;
      client.start = async () => {};
      client.listTools = async () => [
        { name: "slack_search_public" },
        { name: "slack_send_message" },
      ];
      client.close = () => {};
      return client;
    },
  });
  try {
    assert.equal((await manager.listTools()).servers.length, 0);
    await manager.setClient("slack", { clientId: "123.456" });
    store.write("slack", "tokens", { accessToken: "xoxp", clientId: "123.456" });
    manager.authVersion++;
    const list = await manager.listTools();
    assert.deepEqual(
      list.tools.map((tool) => tool.name),
      ["slack__slack_search_public"]
    );
  } finally {
    manager.stopAll();
  }
});

test("sign-in: a server that lets apps register gets registered on first sign-in", async () => {
  const fake = await startFakeServer({ registration: true });
  const { store } = tempStore();
  try {
    let flow = null;
    const auth = new McpOAuth({
      name: "company",
      serverUrl: fake.url,
      oauth: { scopes: [], resourceParam: true },
      store,
      runFlow: async (options) => {
        flow = options;
        return fakeBrowser((url) => {
          assert.equal(url.searchParams.get("client_id"), "registered-1");
          assert.equal(url.searchParams.get("scope"), "openid email");
          assert.equal(url.searchParams.get("resource"), fake.url);
        })(options);
      },
    });
    assert.equal(auth.client(), null);
    await auth.signIn();

    const [registration] = fake.seen.registrations;
    assert.deepEqual(registration.redirect_uris, ["http://127.0.0.1:3119/oauth/callback"]);
    assert.equal(registration.token_endpoint_auth_method, "none");
    assert.deepEqual(registration.grant_types, ["authorization_code", "refresh_token"]);
    // The sign-in comes back to the address the registration named.
    assert.equal(flow.redirectHost, "127.0.0.1");
    assert.deepEqual(flow.ports, [3119]);
    assert.equal(flow.callbackPath, "/oauth/callback");

    const exchange = fake.seen.tokenRequests[0];
    assert.equal(exchange.client_id, "registered-1");
    assert.equal(exchange.client_secret, undefined);
    assert.equal(await auth.getAccessToken(), "good-token");

    // Signing in again reuses the registration.
    await auth.signIn();
    assert.equal(fake.seen.registrations.length, 1);
  } finally {
    await fake.close();
  }
});

test("sign-in: a registration the server forgot is dropped, so the next sign-in registers again", async () => {
  const fake = await startFakeServer({ registration: true });
  const { store } = tempStore();
  try {
    store.write("company", "client", {
      clientId: "forgotten",
      clientSecret: null,
      registered: true,
      redirectUri: "http://127.0.0.1:3119/oauth/callback",
    });
    const auth = new McpOAuth({ name: "company", serverUrl: fake.url, oauth: {}, store, runFlow: fakeBrowser() });
    await assert.rejects(auth.signIn(), /invalid_client/);
    assert.equal(auth.client(), null);
    await auth.signIn();
    assert.equal(auth.client().clientId, "registered-1");
  } finally {
    await fake.close();
  }
});
