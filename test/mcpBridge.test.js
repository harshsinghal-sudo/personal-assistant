const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { McpStdioClient } = require("../src/main/mcp/mcpStdioClient");
const { parseMcpConfig, isToolOffered } = require("../src/main/mcp/mcpConfig");
const {
  McpManager,
  formatToolResult,
  modelToolName,
  normalizeSchema,
} = require("../src/main/mcp/mcpManager");

const DEMO_SERVER = path.join(__dirname, "..", "mcp-servers", "demo", "server.js");

function demoClient() {
  return new McpStdioClient({ name: "demo", command: process.execPath, args: [DEMO_SERVER] });
}

function tempConfig(servers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-test-"));
  const configPath = path.join(dir, "mcp.json");
  fs.writeFileSync(configPath, JSON.stringify({ mcpServers: servers }));
  return configPath;
}

test("config: valid servers load and bad entries are reported", () => {
  const { servers, errors } = parseMcpConfig(
    JSON.stringify({
      mcpServers: {
        notes: { command: "node", args: ["server.js"], env: { TOKEN_FILE: "x" } },
        slack: { command: "node", allowTools: ["search"], timeoutMs: 999_999 },
        "bad name": { command: "node" },
        plainHttp: { url: "http://example.test/mcp" },
        badArgs: { command: "node", args: "server.js" },
        remote: { url: "https://example.test/mcp", oauth: { clientId: "abc" } },
      },
    })
  );
  assert.deepEqual(
    servers.map((server) => server.name),
    ["notes", "slack", "remote"]
  );
  assert.equal(servers[2].transport, "http");
  assert.equal(servers[2].oauth.clientId, "abc");
  assert.equal(servers[2].oauth.resourceParam, true);
  assert.equal(servers[1].timeoutMs, 300_000);
  assert.equal(errors.length, 3);
  assert.equal(parseMcpConfig("{").errors.length, 1);
});

test("config: only read-only tools are offered unless allowTools says otherwise", () => {
  const readOnly = { name: "search", annotations: { readOnlyHint: true } };
  const write = { name: "send" };
  assert.equal(isToolOffered(readOnly, { allowTools: null }), true);
  assert.equal(isToolOffered(write, { allowTools: null }), false);
  assert.equal(isToolOffered(write, { allowTools: ["send"] }), true);
  assert.equal(isToolOffered(readOnly, { allowTools: ["send"] }), false);
  assert.equal(isToolOffered(write, { allowTools: ["*"] }), true);
});

test("names: server__tool within 64 function-name characters, never colliding", () => {
  const taken = new Set();
  assert.equal(modelToolName("notes", "search", taken), "notes__search");
  assert.equal(modelToolName("notes", "search", taken), "notes__search_2");
  assert.equal(modelToolName("my.server", "read file", taken), "my_server__read_file");
  const long = modelToolName("s", "x".repeat(100), taken);
  assert.equal(long.length, 64);
  assert.match(long, /^[A-Za-z0-9_-]+$/);
});

test("results: text joined, hidden characters removed, long output cut", () => {
  const result = formatToolResult(
    {
      content: [
        { type: "text", text: "Hello‮evil​ world" },
        { type: "image", data: "...", mimeType: "image/png" },
        { type: "resource", resource: { uri: "x", text: "attached" } },
      ],
    },
    1_000
  );
  assert.equal(result.text, "Helloevil world\n\n[image content omitted]\n\nattached");
  assert.equal(result.truncated, false);
  assert.equal(result.isError, false);

  const long = formatToolResult({ content: [{ type: "text", text: "a".repeat(5_000) }] }, 1_000);
  assert.equal(long.text.length, 1_000);
  assert.equal(long.truncated, true);

  assert.equal(formatToolResult({ content: [], structuredContent: { n: 1 } }).text, '{"n":1}');
  assert.equal(formatToolResult({ isError: true, content: [] }).isError, true);
});

test("schemas: always an object schema, without $schema", () => {
  assert.deepEqual(normalizeSchema(undefined), { type: "object", properties: {} });
  assert.deepEqual(
    normalizeSchema({ $schema: "http://json-schema.org/draft-07/schema#", type: "object" }),
    { type: "object", properties: {} }
  );
});

test("client: initializes, lists and calls the demo server's tools", async () => {
  const client = demoClient();
  try {
    const init = await client.start();
    assert.equal(init.serverInfo.name, "assistant-demo");
    const tools = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ["get_current_time", "count_words", "save_note"]
    );
    const counted = await client.callTool("count_words", { text: "one two  three" });
    assert.equal(counted.content[0].text, "3 words, 14 characters");
    const failed = await client.callTool("count_words", {});
    assert.equal(failed.isError, true);
    await assert.rejects(client.callTool("missing", {}), /Unknown tool/);
  } finally {
    client.close();
  }
});

test("client: a server that can't start rejects instead of hanging", async () => {
  const client = new McpStdioClient({ name: "nope", command: "/no/such/mcp-server" });
  await assert.rejects(client.start({ timeoutMs: 5_000 }), /Could not start "nope"/);
});

test("client: an aborted call is cancelled", async () => {
  const client = demoClient();
  try {
    await client.start();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      client.callTool("count_words", { text: "x" }, { signal: controller.signal }),
      (error) => error.code === "CANCELLED"
    );
  } finally {
    client.close();
  }
});

test("manager: offers configured servers' tools and runs them by model name", async () => {
  const configPath = tempConfig({
    demo: { command: process.execPath, args: [DEMO_SERVER] },
    off: { command: process.execPath, args: [DEMO_SERVER], disabled: true },
    broken: { command: "/no/such/mcp-server" },
  });
  const logged = [];
  const manager = new McpManager({ configPath, logInfo: (message, meta) => logged.push(meta) });
  try {
    const list = await manager.listTools();
    // save_note changes something, so it isn't offered without allowTools.
    assert.deepEqual(
      list.tools.map((tool) => tool.name),
      ["demo__get_current_time", "demo__count_words"]
    );
    assert.equal(list.tools[0].readOnly, true);
    const statuses = Object.fromEntries(list.servers.map((server) => [server.name, server.status]));
    assert.deepEqual(statuses, { demo: "ready", broken: "error" });

    const result = await manager.callTool({
      name: "demo__count_words",
      args: { text: "a b" },
      callId: "1",
    });
    assert.deepEqual(result, {
      ok: true,
      server: "demo",
      tool: "count_words",
      isError: false,
      text: "2 words, 3 characters",
      truncated: false,
    });
    assert.equal((await manager.callTool({ name: "demo__missing" })).ok, false);

    // Each call is logged by name and outcome, without its arguments or result text.
    assert.deepEqual(
      logged.map(({ tool, outcome, chars }) => ({ tool, outcome, chars })),
      [
        { tool: "demo__count_words", outcome: "ok", chars: 21 },
        { tool: "demo__missing", outcome: "failed", chars: undefined },
      ]
    );
    assert.doesNotMatch(JSON.stringify(logged), /a b|2 words/);

    // A changed allowTools list takes effect without restarting the app.
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        mcpServers: {
          demo: { command: process.execPath, args: [DEMO_SERVER], allowTools: ["count_words"] },
        },
      })
    );
    const future = new Date(Date.now() + 5_000);
    fs.utimesSync(configPath, future, future);
    const reloaded = await manager.listTools();
    assert.deepEqual(
      reloaded.tools.map((tool) => tool.name),
      ["demo__count_words"]
    );
  } finally {
    manager.stopAll();
  }
});
