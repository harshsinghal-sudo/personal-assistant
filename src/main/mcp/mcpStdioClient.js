// A minimal MCP client over stdio: newline-delimited JSON-RPC 2.0 to a child
// process. Covers what the assistant needs (initialize, tools/list, tools/call,
// cancellation, ping) without the SDK's server-side dependencies.

const { spawn: defaultSpawn } = require("child_process");
const { EventEmitter } = require("events");

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "slack-assistant", version: "1.0.0" };
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_BUFFERED_CHARS = 16 * 1024 * 1024;
const STDERR_TAIL_CHARS = 2_000;
const MAX_TOOL_PAGES = 20;
// A GUI-launched app on macOS gets a short PATH, so `node` or `npx` may not resolve.
const EXTRA_PATH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

class McpError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = "McpError";
    this.code = code;
    this.data = data;
  }
}

function childEnv(extra) {
  const env = { ...process.env, ...extra };
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.platform !== "win32") {
    const dirs = (env.PATH ?? "").split(":").filter(Boolean);
    for (const dir of EXTRA_PATH_DIRS) if (!dirs.includes(dir)) dirs.push(dir);
    env.PATH = dirs.join(":");
  }
  return env;
}

class McpStdioClient extends EventEmitter {
  constructor({
    name,
    command,
    args = [],
    env = {},
    cwd,
    spawn = defaultSpawn,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    log = () => {},
  }) {
    super();
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.spawnFn = spawn;
    this.requestTimeoutMs = requestTimeoutMs;
    this.log = log;
    this.child = null;
    this.exited = false;
    this.exitError = null;
    this.startPromise = null;
    this.buffer = "";
    this.stderrTail = "";
    this.nextId = 1;
    this.pending = new Map();
    this.serverInfo = null;
    this.instructions = null;
  }

  get alive() {
    return this.child !== null && !this.exited;
  }

  start({ timeoutMs = 20_000 } = {}) {
    if (!this.startPromise) this.startPromise = this._start(timeoutMs);
    return this.startPromise;
  }

  async _start(timeoutMs) {
    let child;
    try {
      child = this.spawnFn(this.command, this.args, {
        cwd: this.cwd,
        env: childEnv(this.env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this._onExit(new McpError(`Could not start "${this.name}": ${error.message}`, "SPAWN"));
      throw this.exitError;
    }
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => this._onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    // An EPIPE after the server dies is reported through "exit".
    child.stdin.on("error", () => {});
    child.on("error", (error) =>
      this._onExit(new McpError(`Could not start "${this.name}": ${error.message}`, "SPAWN"))
    );
    child.on("exit", (code, signal) =>
      this._onExit(
        new McpError(`MCP server "${this.name}" exited (${signal ?? `code ${code}`})`, "EXITED")
      )
    );

    const result = await this.request(
      "initialize",
      { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
      { timeoutMs }
    );
    this.serverInfo = result?.serverInfo ?? null;
    this.instructions = typeof result?.instructions === "string" ? result.instructions : null;
    this.notify("notifications/initialized");
    return result;
  }

  _onExit(error) {
    if (this.exited) return;
    this.exited = true;
    const tail = this.stderrTail.trim();
    if (tail && !error.message.includes(tail)) error.message += `: ${tail.split("\n").pop()}`;
    this.exitError = error;
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
    this.emit("exit", error);
  }

  _onData(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFERED_CHARS) {
      this.log("MCP server sent an oversized message; stopping it", { server: this.name });
      this.buffer = "";
      this.close();
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        // Some servers print logs to stdout; only JSON-RPC lines count.
        continue;
      }
      this._onMessage(message);
    }
  }

  _onMessage(message) {
    if (!message || typeof message !== "object") return;
    const isResponse =
      message.id !== undefined && !message.method && ("result" in message || "error" in message);
    if (isResponse) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(
          new McpError(
            String(message.error.message ?? "MCP error"),
            message.error.code,
            message.error.data
          )
        );
      } else {
        pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== "string") return;
    if (message.id !== undefined) {
      // Requests from the server. This client declares no capabilities, so only ping applies.
      if (message.method === "ping") this._write({ jsonrpc: "2.0", id: message.id, result: {} });
      else
        this._write({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
      return;
    }
    if (message.method === "notifications/tools/list_changed") this.emit("toolsChanged");
  }

  _write(message) {
    if (!this.alive) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params) {
    this._write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  request(method, params, { timeoutMs = this.requestTimeoutMs, signal } = {}) {
    if (this.exited) return Promise.reject(this.exitError);
    if (signal?.aborted) return Promise.reject(new McpError("Cancelled", "CANCELLED"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pending.delete(id);
      };
      const cancel = (reason, error) => {
        cleanup();
        this.notify("notifications/cancelled", { requestId: id, reason });
        reject(error);
      };
      const timer = setTimeout(
        () =>
          cancel(
            "timeout",
            new McpError(`${method} on "${this.name}" timed out after ${timeoutMs} ms`, "TIMEOUT")
          ),
        timeoutMs
      );
      const onAbort = () => cancel("cancelled", new McpError("Cancelled", "CANCELLED"));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      this._write({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    });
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
    if (!this.child || this.exited) return;
    const child = this.child;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
    const term = setTimeout(() => {
      if (!this.exited) child.kill("SIGTERM");
    }, 1_000);
    const kill = setTimeout(() => {
      if (!this.exited) child.kill("SIGKILL");
    }, 3_000);
    term.unref?.();
    kill.unref?.();
  }
}

module.exports = { McpStdioClient, McpError, PROTOCOL_VERSION };
