const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { McpManager } = require("../src/main/mcp/mcpManager");
const { isReadTool, parseMcpConfig } = require("../src/main/mcp/mcpConfig");
const { MCP_PRESETS } = require("../src/main/mcp/mcpPresets");
const { createTurnTools } = require("../src/main/brain/tools");

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "accounts-test-"));

// Slack's server may not mark its reads; these tools carry no hints.
const SLACK_TOOLS = [
  { name: "slack_search_public", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
  { name: "slack_read_thread", inputSchema: { type: "object" } },
  { name: "slack_send_message", inputSchema: { type: "object" } },
  { name: "slack_delete_message", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
];

/** A manager whose every sign-in server is signed in and lists SLACK_TOOLS. */
function signedInManager({ configPath = path.join(tempDir(), "mcp.json") } = {}) {
  const auths = new Map();
  const manager = new McpManager({
    configPath,
    createAuth: (spec) => {
      const auth = {
        signedOut: false,
        client: () => ({ clientId: "id", clientSecret: "secret" }),
        hasTokens: () => !auth.signedOut,
        getAccessToken: async () => "token",
        cancelSignIn() {},
        signOut: async () => {
          auth.signedOut = true;
        },
        setClient(value) {
          auth.client = () => (value.clientId ? value : null);
        },
        signInController: null,
      };
      auths.set(spec.name, auth);
      return auth;
    },
    createClient: () => ({
      alive: true,
      on() {},
      start: async () => ({}),
      listTools: async () => SLACK_TOOLS,
      close() {},
    }),
  });
  return { manager, auths };
}

test("a preset's known reads count as reads, unless the tool says it writes", () => {
  const slack = { readTools: MCP_PRESETS.slack.readTools };
  assert.equal(isReadTool({ name: "slack_search_public" }, slack), true);
  assert.equal(isReadTool({ name: "slack_search_public", annotations: { readOnlyHint: false } }, slack), false);
  assert.equal(isReadTool({ name: "slack_read_thread", annotations: { destructiveHint: true } }, slack), false);
  assert.equal(isReadTool({ name: "slack_send_message" }, slack), false);
  assert.equal(isReadTool({ name: "anything", annotations: { readOnlyHint: true } }, { readTools: [] }), true);
});

test("Slack signs in with a client ID and secret, at its fixed redirect URL", () => {
  const slack = MCP_PRESETS.slack.oauth;
  assert.equal(slack.needsClientSecret, true);
  assert.equal(slack.redirectUri, "http://localhost:3118/oauth/slack");
  assert.ok(slack.scopes.every((scope) => !/write/.test(scope)), "only read scopes");
  assert.deepEqual(Object.keys(MCP_PRESETS), ["slack", "gmail", "google-calendar", "google-drive"]);
});

test("mcp.json can add a second account of a preset by name", () => {
  const { servers, errors } = parseMcpConfig(
    JSON.stringify({
      mcpServers: {
        "slack-work": { preset: "slack", title: "Slack (work)" },
        odd: { preset: "nope" },
      },
    })
  );
  assert.equal(servers.length, 1);
  assert.equal(servers[0].name, "slack-work");
  assert.equal(servers[0].preset, "slack");
  assert.equal(servers[0].title, "Slack (work)");
  assert.equal(servers[0].url, MCP_PRESETS.slack.url);
  assert.match(errors[0], /unknown preset "nope"/);
});

/** A config file with a second Slack workspace, added in mcp.json. */
function secondWorkspaceConfig() {
  const configPath = path.join(tempDir(), "mcp.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { "slack-work": { preset: "slack", title: "Slack (work)" } } }));
  return configPath;
}

test("a second Slack workspace gets its own sign-in, tools and label", async () => {
  const { manager } = signedInManager({ configPath: secondWorkspaceConfig() });
  const accounts = manager.accounts();
  const work = accounts.find((a) => a.name === "slack-work");
  assert.equal(work.title, "Slack (work)");
  assert.equal(work.preset, "slack");
  assert.equal(work.needsClientSecret, true);
  assert.ok(accounts.find((a) => a.name === "slack").scopes.includes("search:read.public"));

  const { tools } = await manager.listTools();
  const names = tools.map((t) => t.name).sort();
  // Reads from each workspace; sending and deleting aren't offered.
  assert.deepEqual(names, [
    "slack-work__slack_read_thread",
    "slack-work__slack_search_public",
    "slack__slack_read_thread",
    "slack__slack_search_public",
  ]);
  const workSearch = tools.find((t) => t.name === "slack-work__slack_search_public");
  assert.equal(workSearch.readOnly, true);
  assert.equal(workSearch.title, "Slack (work)");
});

test("the model sees each account by its title", async () => {
  const { manager } = signedInManager({ configPath: secondWorkspaceConfig() });
  const { labels, groups } = await createTurnTools({ ask: async () => ({ state: "approved" }), manager });
  assert.ok(groups.includes("Slack"));
  assert.ok(groups.includes("Slack (work)"));
  assert.equal(labels["slack-work__slack_search_public"], "Slack (work) · slack_search_public");
});

// What Slack's server answers when the Slack app's MCP switch is off (slashes escaped, as Slack sends them).
const SLACK_MCP_OFF =
  '"slack" answered HTTP 400: {"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"App is not enabled for Slack MCP server access. Please enable it here: https:\\/\\/api.slack.com\\/apps\\/A0TESTAPP12\\/app-assistant"}}';

test("Slack's 'MCP access is off' answer becomes a plain message with the app's settings link", () => {
  const { describeServerError } = require("../src/main/mcp/serverErrors");
  const described = describeServerError(SLACK_MCP_OFF);
  assert.match(described.message, /turn on the Slack MCP Server/);
  assert.equal(described.fixUrl, "https://api.slack.com/apps/A0TESTAPP12/app-assistant");
  // A link that isn't an api.slack.com app page isn't passed on.
  const odd = describeServerError("App is not enabled for Slack MCP server access. https://evil.example/apps/X/y");
  assert.equal(odd.fixUrl, "https://api.slack.com/apps");
  assert.equal(describeServerError(null), null);
  assert.equal(describeServerError("x".repeat(500)).message.length, 300);
});

test("a signed-in account that fails is reported to the assistant, and Reload retries it at once", async () => {
  let slackOff = true;
  let starts = 0;
  const manager = new McpManager({
    configPath: path.join(tempDir(), "mcp.json"),
    createAuth: (spec) => ({
      client: () => ({ clientId: "id", clientSecret: "secret" }),
      hasTokens: () => spec.name === "slack",
      getAccessToken: async () => "token",
      cancelSignIn() {},
      signInController: null,
    }),
    createClient: () => {
      const client = {
        alive: true,
        on() {},
        start: async () => {
          starts++;
          if (slackOff) throw new Error(SLACK_MCP_OFF);
          return {};
        },
        listTools: async () => [{ name: "slack_search_public", inputSchema: { type: "object" } }],
        close() {
          client.alive = false;
        },
      };
      return client;
    },
  });

  const { groups, unavailable } = await createTurnTools({ ask: async () => ({}), manager });
  assert.deepEqual(groups, []);
  assert.equal(unavailable.length, 1);
  assert.equal(unavailable[0].label, "Slack");
  assert.match(unavailable[0].reason, /MCP access is off/);

  const slack = manager.accounts().find((a) => a.name === "slack");
  assert.equal(slack.status, "error");
  assert.equal(slack.fixUrl, "https://api.slack.com/apps/A0TESTAPP12/app-assistant");

  // Turned on in Slack: the next list waits out the backoff, Reload doesn't.
  slackOff = false;
  await manager.listTools({ waitMs: 1000 });
  assert.equal(starts, 1);
  manager.retryFailed();
  const after = await createTurnTools({ ask: async () => ({}), manager });
  assert.equal(starts, 2);
  assert.deepEqual(after.groups, ["Slack"]);
  assert.deepEqual(after.unavailable, []);
});

test("the prompt says a set-up tool isn't working, instead of 'not connected'", () => {
  const { buildSystemPrompt } = require("../src/main/brain/prompt");
  const prompt = buildSystemPrompt({ unavailableTools: [{ label: "Slack", reason: "its MCP access is off" }] });
  assert.match(prompt, /Set up but not working right now: Slack \(its MCP access is off\)/);
  assert.match(prompt, /Don't say it isn't connected/);
  assert.doesNotMatch(prompt, /come later/);
});

test("an mcp.json server with sign-in registers itself; presets don't; signed-in tools are listed", async () => {
  const configPath = path.join(tempDir(), "mcp.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: { company: { url: "https://mcp.example.com/mcp", title: "Company", oauth: {} } } }));
  const { manager } = signedInManager({ configPath });
  await manager.listTools();
  const accounts = manager.accounts();
  const company = accounts.find((a) => a.name === "company");
  assert.equal(company.title, "Company");
  assert.equal(company.selfRegister, true);
  assert.equal(accounts.find((a) => a.name === "slack").selfRegister, false);
  assert.deepEqual(
    company.tools.map((t) => [t.name, t.offered]),
    [["slack_search_public", false], ["slack_read_thread", false], ["slack_send_message", false], ["slack_delete_message", false]]
  );
  // Slack's preset names its reads, so the same tools are offered there.
  assert.equal(accounts.find((a) => a.name === "slack").tools.find((t) => t.name === "slack_search_public").offered, true);
});
