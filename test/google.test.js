const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { McpManager } = require("../src/main/mcp/mcpManager");
const { isReadTool, isToolOffered, parseMcpConfig, presetSpec } = require("../src/main/mcp/mcpConfig");
const { MCP_PRESETS, SIGN_INS } = require("../src/main/mcp/mcpPresets");
const { McpOAuth } = require("../src/main/mcp/mcpOAuth");
const { describeServerError } = require("../src/main/mcp/serverErrors");
const { createTurnTools } = require("../src/main/brain/tools");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "google-test-"));

/** Tools like the ones Google's /mcp/v1self servers list, without hints. */
const TOOLS_BY_HOST = {
  "gmailmcp.googleapis.com": ["search_threads", "get_thread", "create_draft", "trash_thread", "label_thread"],
  "calendarmcp.googleapis.com": ["list_events", "suggest_time", "create_event", "update_event"],
  "drivemcp.googleapis.com": ["search_files", "read_file_content", "create_file", "trash_file"],
};

/** An in-memory credential store, as McpCredentialStore keeps it. */
function memoryStore() {
  const data = new Map();
  return {
    data,
    read: (name, kind) => data.get(`${name}.${kind}`) ?? null,
    write: (name, kind, value) => data.set(`${name}.${kind}`, value),
    remove: (name, kind) => data.delete(`${name}.${kind}`),
  };
}

/** A manager that never reaches the network: each client lists its host's tools. */
function googleManager({ configPath = path.join(tempDir(), "mcp.json") } = {}) {
  const store = memoryStore();
  const started = [];
  const manager = new McpManager({
    configPath,
    authStore: store,
    createClient: (options) => {
      const client = new EventEmitter();
      client.alive = true;
      client.start = async () => started.push(options.name);
      client.listTools = async () =>
        (TOOLS_BY_HOST[new URL(options.url).host] ?? []).map((name) => ({ name, inputSchema: { type: "object" } }));
      client.callTool = async (name) => ({ content: [{ type: "text", text: `${options.name}: ${name}` }] });
      client.close = () => {
        client.alive = false;
      };
      return client;
    },
  });
  return { manager, store, started };
}

test("Google's servers: self-mode endpoints, one shared sign-in, read scopes plus Gmail drafts", () => {
  for (const name of ["gmail", "google-calendar", "google-drive"]) {
    const preset = MCP_PRESETS[name];
    assert.match(preset.url, /^https:\/\/[a-z]+mcp\.googleapis\.com\/mcp\/v1self$/);
    assert.equal(preset.signIn, "google");
    const spec = presetSpec(name);
    assert.equal(spec.authName, "google");
    assert.equal(spec.authTitle, "Google Workspace");
    assert.deepEqual(spec.oauth.scopes, SIGN_INS.google.oauth.scopes);
  }
  const oauth = SIGN_INS.google.oauth;
  assert.equal(oauth.needsClientSecret, true);
  assert.equal(oauth.redirectUri, undefined, "a Desktop app client takes any 127.0.0.1 port");
  assert.equal(oauth.extraAuthParams.access_type, "offline");
  const scopes = oauth.scopes.map((scope) => scope.replace("https://www.googleapis.com/auth/", ""));
  assert.ok(scopes.includes("gmail.compose"), "drafts");
  for (const scope of scopes) {
    assert.ok(/readonly|freebusy|^gmail\.compose$/.test(scope), `${scope} is read-only or drafts`);
  }
});

test("Gmail reads run on their own, drafts ask first, and nothing else is offered", () => {
  const gmail = presetSpec("gmail");
  const offered = (name) => isToolOffered({ name }, gmail);
  assert.equal(offered("search_threads"), true);
  assert.equal(isReadTool({ name: "search_threads" }, gmail), true);
  assert.equal(offered("create_draft"), true);
  assert.equal(isReadTool({ name: "create_draft" }, gmail), false, "a draft shows an approval card");
  for (const name of ["send_message", "reply", "trash_thread", "label_thread", "create_filter"]) {
    assert.equal(offered(name), false, name);
  }
  // A read that says it writes is held back.
  assert.equal(isToolOffered({ name: "get_thread", annotations: { readOnlyHint: false } }, gmail), false);
  const calendar = presetSpec("google-calendar");
  assert.equal(isToolOffered({ name: "list_events" }, calendar), true);
  for (const name of ["create_event", "update_event", "delete_event"]) {
    assert.equal(isToolOffered({ name }, calendar), false, name);
  }
  const drive = presetSpec("google-drive");
  assert.equal(isToolOffered({ name: "read_file_content" }, drive), true);
  for (const name of ["create_file", "update_file", "trash_file", "share_file"]) {
    assert.equal(isToolOffered({ name }, drive), false, name);
  }
});

test("one Google sign-in brings Gmail, Calendar and Drive in, under one Settings row", async () => {
  const { manager, store } = googleManager();
  try {
    let accounts = manager.accounts();
    assert.deepEqual(accounts.map((account) => account.name), ["slack", "google"]);
    const google = accounts.find((account) => account.name === "google");
    assert.equal(google.title, "Google Workspace");
    assert.equal(google.preset, "google");
    assert.equal(google.needsClientSecret, true);
    assert.equal(google.signedIn, false);
    assert.equal((await manager.listTools({ waitMs: 1000 })).tools.length, 0);

    await manager.setClient("google", { clientId: "id.apps.googleusercontent.com", clientSecret: "secret" });
    assert.deepEqual(store.read("google", "client"), { clientId: "id.apps.googleusercontent.com", clientSecret: "secret" });
    store.write("google", "tokens", { accessToken: "ya29", refreshToken: "1//r", clientId: "id.apps.googleusercontent.com" });
    manager.authVersion++;

    const list = await manager.listTools({ waitMs: 1000 });
    assert.deepEqual(
      list.tools.map((tool) => `${tool.name}${tool.readOnly ? "" : " (asks)"}`),
      [
        "gmail__search_threads",
        "gmail__get_thread",
        "gmail__create_draft (asks)",
        "google-calendar__list_events",
        "google-calendar__suggest_time",
        "google-drive__search_files",
        "google-drive__read_file_content",
      ]
    );
    assert.deepEqual([...new Set(list.tools.map((tool) => tool.title))], ["Gmail", "Google Calendar", "Google Drive"]);
    const result = await manager.callTool({ name: "google-drive__search_files", args: { query: "kyc" } });
    assert.equal(result.text, "google-drive: search_files");

    accounts = manager.accounts();
    assert.equal(accounts.length, 2, "still one row for Google");
    const row = accounts.find((account) => account.name === "google");
    assert.equal(row.signedIn, true);
    assert.equal(row.status, "ready");
    assert.deepEqual(row.services.map((service) => service.title), ["Gmail", "Google Calendar", "Google Drive"]);
    assert.equal(row.offeredCount, 7);
    assert.deepEqual(row.tools.find((tool) => tool.name === "create_draft"), {
      name: "create_draft",
      offered: true,
      readOnly: false,
      service: "Gmail",
    });
    assert.ok(!JSON.stringify(accounts).includes("ya29"), "no token reaches Settings");

    await manager.signOut("google");
    assert.equal(store.read("google", "tokens"), null);
    assert.equal((await manager.listTools({ waitMs: 1000 })).tools.length, 0, "all three leave together");
  } finally {
    manager.stopAll();
  }
});

test("a Google service turned off in mcp.json leaves the others, and a second Gmail signs in alone", async () => {
  const configPath = path.join(tempDir(), "mcp.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        "google-drive": { disabled: true },
        "gmail-personal": { preset: "gmail", title: "Gmail (personal)" },
      },
    })
  );
  const { manager, store } = googleManager({ configPath });
  try {
    store.write("google", "client", { clientId: "work", clientSecret: "s" });
    store.write("google", "tokens", { accessToken: "a", clientId: "work" });
    manager.authVersion++;
    const titles = [...new Set((await manager.listTools({ waitMs: 1000 })).tools.map((tool) => tool.title))];
    assert.deepEqual(titles, ["Gmail", "Google Calendar"], "Drive is off; the personal Gmail isn't signed in");
    const accounts = manager.accounts();
    const google = accounts.find((account) => account.name === "google");
    assert.deepEqual(google.services.map((service) => service.name), ["gmail", "google-calendar"]);
    const personal = accounts.find((account) => account.name === "gmail-personal");
    assert.equal(personal.title, "Gmail (personal)");
    assert.equal(personal.signedIn, false, "its own sign-in, not Google Workspace's");
  } finally {
    manager.stopAll();
  }
});

test("Google sign-in asks for offline access with PKCE, and sends the client secret", async () => {
  const store = memoryStore();
  let authUrl = null;
  let tokenBody = null;
  const auth = new McpOAuth({
    name: "google",
    title: "Google Workspace",
    serverUrl: MCP_PRESETS.gmail.url,
    oauth: SIGN_INS.google.oauth,
    store,
    fetchFn: async (url, init) => {
      tokenBody = new URLSearchParams(init.body);
      return new Response(JSON.stringify({ access_token: "ya29", refresh_token: "1//r", expires_in: 3599, scope: "s" }), {
        status: 200,
      });
    },
    runFlow: async ({ buildAuthUrl, handleCallback }) => {
      authUrl = new URL(buildAuthUrl("http://127.0.0.1:53123", "state", "challenge"));
      return handleCallback("code", "http://127.0.0.1:53123", "verifier");
    },
  });
  auth.setClient({ clientId: "id.apps.googleusercontent.com", clientSecret: "GOCSPX-x" });
  await auth.signIn();
  assert.equal(authUrl.origin + authUrl.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(authUrl.searchParams.get("access_type"), "offline");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:53123");
  assert.equal(authUrl.searchParams.get("resource"), null, "Google doesn't take a resource parameter");
  assert.ok(authUrl.searchParams.get("scope").split(" ").includes("https://www.googleapis.com/auth/drive.readonly"));
  assert.equal(tokenBody.get("client_secret"), "GOCSPX-x");
  assert.equal(tokenBody.get("code_verifier"), "verifier");
  assert.equal(store.read("google", "tokens").refreshToken, "1//r");
});

test("Google's 'API is off' answer becomes a plain message with the console link", () => {
  const error =
    '"gmail" answered HTTP 403: {"error":{"code":403,"message":"Gmail MCP API has not been used in project 123456 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=123456 then retry.","status":"PERMISSION_DENIED","details":[{"reason":"SERVICE_DISABLED"}]}}';
  const described = describeServerError(error);
  assert.match(described.message, /gmailmcp\.googleapis\.com is off in your Google Cloud project/);
  assert.equal(described.fixUrl, "https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=123456");
});

test("the model sees Gmail, Google Calendar and Google Drive as tool groups", async () => {
  const { manager, store } = googleManager();
  try {
    store.write("google", "client", { clientId: "id", clientSecret: "s" });
    store.write("google", "tokens", { accessToken: "a", clientId: "id" });
    manager.authVersion++;
    const { groups, labels } = await createTurnTools({ ask: async () => ({ state: "approved" }), manager });
    assert.deepEqual(groups, ["Gmail", "Google Calendar", "Google Drive"]);
    assert.equal(labels.gmail__create_draft, "Gmail · create_draft");
  } finally {
    manager.stopAll();
  }
});

test("mcp.json names the Google presets like any other", () => {
  const { servers, errors } = parseMcpConfig(JSON.stringify({ mcpServers: { gmail: { timeoutMs: 60000 } } }));
  assert.deepEqual(errors, []);
  assert.equal(servers[0].url, MCP_PRESETS.gmail.url);
  assert.equal(servers[0].authName, "google");
  assert.equal(servers[0].timeoutMs, 60000);
});

test("the prompt explains Gmail drafts, Calendar and Drive only when they're connected", () => {
  const { buildSystemPrompt } = require("../src/main/brain/prompt");
  const withGoogle = buildSystemPrompt({ toolGroups: ["Slack", "Gmail", "Google Calendar", "Google Drive"] });
  assert.match(withGoogle, /Connected tools: Slack, Gmail, Google Calendar, Google Drive\./);
  assert.match(withGoogle, /create a draft \(they approve it first\)/);
  assert.match(withGoogle, /Give times in the user's time zone/);
  assert.match(withGoogle, /You can't create, change or share files yet/);
  const slackOnly = buildSystemPrompt({ toolGroups: ["Slack"] });
  assert.doesNotMatch(slackOnly, /Gmail:/);
  assert.match(buildSystemPrompt(), /Slack and Google Workspace \(Gmail, Calendar, Drive\) are added in Settings/);
});

test("Google's 403s become plain words: a refused call gives its reason, a refused list says which API", () => {
  const { refusalDetail } = require("../src/main/mcp/mcpHttpClient");
  const url = "https://gmailmcp.googleapis.com/mcp/v1self";
  // tools/list: 403 with the full tool list and no reason.
  const list = refusalDetail(JSON.stringify({ id: 2, jsonrpc: "2.0", result: { tools: [{ name: "create_draft" }] } }), url);
  assert.equal(list, "the server at gmailmcp.googleapis.com listed its tools but refused this sign-in, without saying why");
  const described = describeServerError(`"gmail" answered HTTP 403: ${list}`);
  assert.match(described.message, /^Google refused this sign-in\. Usually that means the Gmail MCP API is off/);
  assert.equal(described.fixUrl, "https://console.cloud.google.com/apis/library/gmailmcp.googleapis.com");
  // tools/call: 403 with an error result that says why.
  const reason =
    "Gmail MCP API has not been used in project 992861992928 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=992861992928 then retry.";
  const call = refusalDetail(JSON.stringify({ id: 3, jsonrpc: "2.0", result: { isError: true, content: [{ type: "text", text: reason }] } }), url);
  assert.equal(call, reason);
  assert.equal(
    describeServerError(`"gmail" answered HTTP 403: ${call}`).fixUrl,
    "https://console.developers.google.com/apis/api/gmailmcp.googleapis.com/overview?project=992861992928"
  );
  // A JSON-RPC error and plain text pass through.
  assert.equal(refusalDetail(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "nope" } }), url), "nope");
  assert.equal(refusalDetail("Forbidden", url), "Forbidden");
});
