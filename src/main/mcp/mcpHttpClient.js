// An MCP client for servers on the internet: JSON-RPC 2.0 over the Streamable
// HTTP transport (each message is a POST; the answer comes back as JSON or as
// an event stream). Same surface as McpStdioClient, so the manager treats both
// alike. The access token comes from getAccessToken, never from the renderer.

const { EventEmitter } = require("events");
const { McpError, PROTOCOL_VERSION } = require("./mcpStdioClient");

const CLIENT_INFO = { name: "slack-assistant", version: "1.0.0" };
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_TOOL_PAGES = 20;
const MAX_STREAM_BUFFER = 16 * 1024 * 1024;
// Long enough for Google's "turn this API on" link.
const ERROR_SNIPPET_CHARS = 600;

const unwrap = (message) => {
  if (message.error) {
    throw new McpError(
      String(message.error.message ?? "MCP error"),
      message.error.code,
      message.error.data
    );
  }
  return message.result;
};

const drain = (response) => response.body?.cancel?.().catch(() => {});

/**
 * What a refused request's body says, in words. Google's MCP servers answer 403
 * with a JSON-RPC body: a failed call carries its reason as an error result, and
 * tools/list carries the full tool list and no reason at all.
 */
function refusalDetail(text, url) {
  let json = null;
  try {
    json = JSON.parse(text.replace(/^data: /m, "").split("\n").find((line) => line.startsWith("{")) ?? text);
  } catch {
    json = null;
  }
  if (json?.jsonrpc === "2.0") {
    if (typeof json.error?.message === "string") return json.error.message;
    const said = (Array.isArray(json.result?.content) ? json.result.content : [])
      .filter((item) => item?.type === "text" && typeof item.text === "string")
      .map((item) => item.text)
      .join(" ");
    if (said) return said;
    if (Array.isArray(json.result?.tools)) {
      return `the server at ${new URL(url).host} listed its tools but refused this sign-in, without saying why`;
    }
  }
  return text;
}

class McpHttpClient extends EventEmitter {
  constructor({
    name,
    url,
    headers = {},
    getAccessToken = async () => null,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    fetchFn = globalThis.fetch,
    log = () => {},
  }) {
    super();
    this.name = name;
    this.url = url;
    this.headers = headers;
    this.getAccessToken = getAccessToken;
    this.requestTimeoutMs = requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.fetchFn = fetchFn;
    this.log = log;
    this.nextId = 1;
    this.sessionId = null;
    this.protocolVersion = null;
    this.startPromise = null;
    this.started = false;
    this.closed = false;
    this.serverInfo = null;
    this.instructions = null;
  }

  get alive() {
    return this.started && !this.closed;
  }

  start({ timeoutMs } = {}) {
    if (!this.startPromise) {
      this.startPromise = this._initialize({ timeoutMs }).catch((error) => {
        this.startPromise = null;
        throw error;
      });
    }
    return this.startPromise;
  }

  async _initialize({ timeoutMs, signal } = {}) {
    this.sessionId = null;
    this.protocolVersion = null;
    const result = await this.request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      { timeoutMs, signal }
    );
    this.protocolVersion =
      typeof result?.protocolVersion === "string" ? result.protocolVersion : PROTOCOL_VERSION;
    this.serverInfo = result?.serverInfo ?? null;
    this.instructions = typeof result?.instructions === "string" ? result.instructions : null;
    await this._notify("notifications/initialized");
    this.started = true;
    return result;
  }

  async _fetch(message, { signal, forceRefresh = false, method = "POST" } = {}) {
    const headers = {
      ...this.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) headers["mcp-protocol-version"] = this.protocolVersion;
    const token = await this.getAccessToken({ forceRefresh });
    if (token) headers.authorization = `Bearer ${token}`;
    return this.fetchFn(this.url, {
      method,
      headers,
      ...(message ? { body: JSON.stringify(message) } : {}),
      signal,
      // A redirect could carry the token to another host.
      redirect: "error",
    });
  }

  /** Fire and forget: notifications and answers to the server's own requests. */
  async _notify(method, params) {
    if (this.closed) return;
    try {
      const response = await this._fetch({
        jsonrpc: "2.0",
        method,
        ...(params !== undefined ? { params } : {}),
      });
      await drain(response);
    } catch {
      // A lost notification changes nothing the next request depends on.
    }
  }

  async _reply(message) {
    try {
      await drain(await this._fetch(message));
    } catch {
      // The server re-sends what it still needs.
    }
  }

  _onServerMessage(message) {
    if (!message || typeof message !== "object" || typeof message.method !== "string") return;
    if (message.id !== undefined) {
      // This client declares no capabilities, so only ping needs an answer.
      void this._reply(
        message.method === "ping"
          ? { jsonrpc: "2.0", id: message.id, result: {} }
          : { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
      );
      return;
    }
    if (message.method === "notifications/tools/list_changed") this.emit("toolsChanged");
  }

  async request(method, params, { timeoutMs, signal } = {}) {
    if (this.closed) throw new McpError(`"${this.name}" is closed`, "CLOSED");
    if (signal?.aborted) throw new McpError("Cancelled", "CANCELLED");
    const limit = timeoutMs ?? this.requestTimeoutMs;
    const id = this.nextId++;
    const message = { jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) };
    const controller = new AbortController();
    let reason = null;
    const timer = setTimeout(() => {
      reason = "timeout";
      controller.abort();
    }, limit);
    const onAbort = () => {
      reason = "cancelled";
      controller.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      return await this._exchange(message, controller.signal);
    } catch (error) {
      if (reason) {
        if (method !== "initialize") {
          void this._notify("notifications/cancelled", { requestId: id, reason });
        }
        throw reason === "timeout"
          ? new McpError(`${method} on "${this.name}" timed out after ${limit} ms`, "TIMEOUT")
          : new McpError("Cancelled", "CANCELLED");
      }
      if (error instanceof McpError) throw error;
      throw new McpError(`Couldn't reach "${this.name}": ${error.message}`, "NETWORK");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async _exchange(message, signal) {
    let response = await this._fetch(message, { signal });
    if (response.status === 401) {
      await drain(response);
      // The token may have just expired or been revoked: renew it once.
      response = await this._fetch(message, { signal, forceRefresh: true });
      if (response.status === 401) {
        await drain(response);
        throw new McpError(`"${this.name}" needs you to sign in`, "AUTH_REQUIRED");
      }
    }
    if (response.status === 404 && this.sessionId && message.method !== "initialize") {
      // The server ended the session: start a new one and send this once more.
      await drain(response);
      await this._initialize({ signal });
      response = await this._fetch(message, { signal });
    }
    if (!response.ok) {
      const text = refusalDetail((await response.text().catch(() => "")).trim(), this.url);
      const detail = text ? `: ${text.slice(0, ERROR_SNIPPET_CHARS)}` : "";
      throw new McpError(
        `"${this.name}" answered HTTP ${response.status}${detail}`,
        response.status === 403 ? "FORBIDDEN" : "HTTP_ERROR"
      );
    }
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId && message.method === "initialize") this.sessionId = sessionId;
    const type = response.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) return this._readStream(response, message.id);
    const json = await response.json();
    for (const item of Array.isArray(json) ? json : [json]) {
      if (item?.id === message.id && item.method === undefined) return unwrap(item);
      this._onServerMessage(item);
    }
    throw new McpError(`"${this.name}" sent no answer`, "NO_RESPONSE");
  }

  /** Reads an event stream until the answer to `id` arrives; other messages are handled as they come. */
  async _readStream(response, id) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let data = [];
    const dispatch = () => {
      if (data.length === 0) return undefined;
      const payload = data.join("\n");
      data = [];
      let parsed;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return undefined;
      }
      for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
        if (item?.id === id && item.method === undefined) return { item };
        this._onServerMessage(item);
      }
      return undefined;
    };
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
        if (buffer.length > MAX_STREAM_BUFFER) {
          throw new McpError(`"${this.name}" sent an oversized message`, "TOO_LARGE");
        }
        let newline;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line === "") {
            const found = dispatch();
            if (found) return unwrap(found.item);
          } else if (line.startsWith("data:")) {
            data.push(line.slice(5).replace(/^ /, ""));
          }
          // event:, id:, retry: and comments carry nothing this client uses.
        }
      }
      const found = dispatch();
      if (found) return unwrap(found.item);
    } finally {
      reader.cancel().catch(() => {});
    }
    throw new McpError(`"${this.name}" closed the stream without answering`, "NO_RESPONSE");
  }

  async listTools() {
    const tools = [];
    let cursor;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await this.request("tools/list", cursor ? { cursor } : {});
      if (Array.isArray(result?.tools)) tools.push(...result.tools);
      cursor = typeof result?.nextCursor === "string" ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  callTool(name, args, options) {
    return this.request("tools/call", { name, arguments: args ?? {} }, options);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.sessionId) return;
    // Ends the session on the server; best effort, never waited on.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3_000);
    timer.unref?.();
    this._fetch(null, { method: "DELETE", signal: controller.signal })
      .then(drain)
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  }
}

module.exports = { McpHttpClient, refusalDetail };
