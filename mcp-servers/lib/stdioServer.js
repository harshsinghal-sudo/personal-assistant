// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0) with no
// dependencies, for the small local tool servers in mcp-servers/. stdout carries
// protocol messages only, so log with console.error.
//
// Each tool: { name, description, inputSchema, annotations?, handler(args, { signal }) }.
// A handler returns a string (sent as text) or a full MCP result
// ({ content, isError?, structuredContent? }); throwing reports an error result.

const readline = require("readline");

const LATEST_PROTOCOL = "2025-06-18";

function toResult(value) {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (value && Array.isArray(value.content)) return value;
  return { content: [{ type: "text", text: JSON.stringify(value ?? null) }] };
}

function createStdioServer({ name, version = "1.0.0", instructions, tools }) {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const running = new Map();
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function callTool(id, params) {
    const tool = byName.get(params?.name);
    if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const value = await tool.handler(params.arguments ?? {}, { signal: controller.signal });
      if (!controller.signal.aborted) reply(id, toResult(value));
    } catch (error) {
      if (!controller.signal.aborted) {
        reply(id, {
          content: [{ type: "text", text: String(error?.message ?? error) }],
          isError: true,
        });
      }
    } finally {
      running.delete(id);
    }
  }

  function handle(message) {
    const { id, method, params } = message;
    switch (method) {
      case "initialize":
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? LATEST_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        });
      case "ping":
        return reply(id, {});
      case "tools/list":
        return reply(id, {
          tools: tools.map(({ handler: _handler, ...definition }) => definition),
        });
      case "tools/call":
        return void callTool(id, params);
      case "notifications/cancelled":
        return running.get(params?.requestId)?.abort();
      default:
        // Notifications (no id) need no answer; unknown requests get "method not found".
        if (id !== undefined) fail(id, -32601, `Method not found: ${method}`);
    }
  }

  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message && typeof message.method === "string") handle(message);
  });
  // The client closing stdin is the signal to stop.
  lines.on("close", () => process.exit(0));
}

module.exports = { createStdioServer };
