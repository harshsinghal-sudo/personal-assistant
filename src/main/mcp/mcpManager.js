// Owns the MCP servers listed in mcp.json, plus the built-in ones (Slack, and
// Google's Gmail, Calendar and Drive) once they are signed in: starts them on
// first use, keeps their tool lists, and runs tool calls for the assistant.
// Servers that are slow or broken are left out of a turn rather than holding it up.
// Servers that share a sign-in (spec.authName) share one token and one Settings row.

const fs = require("fs");
const { McpStdioClient, McpError } = require("./mcpStdioClient");
const { McpHttpClient } = require("./mcpHttpClient");
const { McpOAuth } = require("./mcpOAuth");
const { MCP_PRESETS, SLACK_SEND_SCOPES, SLACK_SEND_TOOLS } = require("./mcpPresets");
const { isReadTool, isToolOffered, presetSpec, readMcpConfig } = require("./mcpConfig");
const { describeServerError } = require("./serverErrors");

const START_TIMEOUT_MS = 20_000;
// How long a turn waits for servers before going ahead without the slow ones.
const LIST_WAIT_MS = 8_000;
// A server that failed to start isn't retried sooner than this.
const RETRY_AFTER_MS = 30_000;
const DEFAULT_MAX_CHARS = 20_000;
const MIN_MAX_CHARS = 1_000;
const MAX_MAX_CHARS = 100_000;
const MAX_DESCRIPTION_CHARS = 1_000;
const MAX_TOOL_NAME = 64;
// Control and format characters can hide text from the user while the model
// still reads it; tabs, newlines and the ZWNJ/ZWJ joiners stay.
const HIDDEN_CHARACTERS = /(?![\t\n‌‍])[\p{Cc}\p{Cf}]/gu;

const clean = (text) => String(text ?? "").replace(HIDDEN_CHARACTERS, "");

function clampMaxChars(value) {
  return Number.isFinite(value)
    ? Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, Math.floor(value)))
    : DEFAULT_MAX_CHARS;
}

/** The name the model calls a tool by: server__tool, within function-name rules. */
function modelToolName(server, tool, taken) {
  const base = `${server}__${tool}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TOOL_NAME);
  let name = base;
  for (let n = 2; taken.has(name); n++) {
    const suffix = `_${n}`;
    name = base.slice(0, MAX_TOOL_NAME - suffix.length) + suffix;
  }
  taken.add(name);
  return name;
}

/** Function-calling APIs need an object schema; MCP servers may omit or extend it. */
function normalizeSchema(schema) {
  if (!schema || typeof schema !== "object" || schema.type !== "object") {
    return { type: "object", properties: {} };
  }
  const { $schema: _ignored, ...rest } = schema;
  return { ...rest, properties: rest.properties ?? {} };
}

/** An MCP tools/call result as text for the model, cut to maxChars. */
function formatToolResult(result, maxChars = DEFAULT_MAX_CHARS) {
  const parts = [];
  for (const item of Array.isArray(result?.content) ? result.content : []) {
    if (item?.type === "text" && typeof item.text === "string") parts.push(item.text);
    else if (item?.type === "resource" && typeof item.resource?.text === "string")
      parts.push(item.resource.text);
    else if (item?.type === "resource_link")
      parts.push(`[link: ${item.name ?? ""} ${item.uri ?? ""}]`.trim());
    else if (typeof item?.type === "string") parts.push(`[${item.type} content omitted]`);
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  let text = clean(parts.join("\n\n"));
  const limit = clampMaxChars(maxChars);
  const truncated = text.length > limit;
  if (truncated) text = text.slice(0, limit);
  return { isError: result?.isError === true, text, truncated };
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Without a credential store nothing is ever signed in.
const NO_STORE = { read: () => null, write: () => {}, remove: () => {} };

/** The name a server's sign-in is stored under: its own, or the one it shares. */
const authName = (spec) => spec.authName ?? spec.name;
const isShared = (spec) => authName(spec) !== spec.name;

/**
 * Gives a built-in server the app that comes with the repo to sign in with, unless
 * mcp.json names one. A second account of a preset is another workspace or company,
 * where that app doesn't work, so it isn't given one.
 */
function withSharedApp(spec, sharedApps) {
  const sharedApp = spec?.preset && spec.oauth && !spec.oauth.clientId ? sharedApps[authName(spec)] : null;
  return sharedApp ? { ...spec, oauth: { ...spec.oauth, sharedApp } } : spec;
}

/**
 * Applies the app's options to a built-in server: with slackSend, Slack's sign-in
 * also asks for chat:write and its send tools are offered (each still asks first).
 */
function withPresetOptions(spec, options) {
  if (spec?.preset !== "slack" || !options?.slackSend || !spec.oauth) return spec;
  const scopes = Array.isArray(spec.oauth.scopes) ? spec.oauth.scopes : [];
  return {
    ...spec,
    oauth: { ...spec.oauth, scopes: [...new Set([...scopes, ...SLACK_SEND_SCOPES])] },
    writeTools: [...new Set([...(spec.writeTools ?? []), ...SLACK_SEND_TOOLS])],
  };
}

/** On the server, every sign-in comes back to its address, whatever the preset says. */
function withRedirect(spec, redirectUri) {
  return redirectUri && spec?.oauth ? { ...spec, oauth: { ...spec.oauth, redirectUri } } : spec;
}

// Most to least urgent, for a shared sign-in's row: the worst of its servers.
const STATUS_ORDER = ["error", "needs_sign_in", "starting", "idle", "ready"];

class McpManager {
  constructor({
    configPath,
    createClient,
    authStore = NO_STORE,
    createAuth,
    log = () => {},
    logInfo = () => {},
    fileSystem = fs,
    now = Date.now,
    presetOptions = () => ({}),
    sharedApps = {},
    signIn = null,
  }) {
    this.configPath = configPath;
    /** { slackSend?: boolean }: changes the built-in Slack sign-in's scopes and tools. */
    this.presetOptions = presetOptions;
    /** The apps that come with the repo, by sign-in name (sharedApps.js). */
    this.sharedApps = sharedApps;
    /** Where sign-ins come back to when that isn't this Mac (setup.js). */
    this.signInAt = signIn;
    this.log = log;
    this.logInfo = logInfo;
    this.createClient =
      createClient ??
      ((spec) =>
        spec.transport === "http"
          ? new McpHttpClient({ ...spec, log: (msg, meta) => log(msg, meta) })
          : new McpStdioClient({ ...spec, log: (msg, meta) => log(msg, meta) }));
    this.authStore = authStore;
    this.createAuth =
      createAuth ??
      ((spec) =>
        new McpOAuth({
          name: authName(spec),
          title: spec.authTitle ?? spec.title,
          serverUrl: spec.url,
          oauth: spec.oauth,
          store: this.authStore,
          ...(signIn ? { runFlow: signIn.runFlow, redirectUri: signIn.redirectUri } : {}),
        }));
    this.fs = fileSystem;
    this.now = now;
    this.configLoaded = false;
    this.configMtime = null;
    this.configErrors = [];
    this.authVersion = 0;
    this.loadedAuthVersion = -1;
    this.knownSpecs = new Map();
    this.auths = new Map();
    this.servers = new Map();
    this.calls = new Map();
    this.toolIndex = new Map();
  }

  /**
   * The sign-in for a server that has one (same object while its settings stay the
   * same). Servers that share a sign-in get the same object.
   */
  _auth(spec) {
    if (spec?.transport !== "http" || !spec.oauth) return null;
    const name = authName(spec);
    const key = JSON.stringify([isShared(spec) ? null : spec.url, spec.oauth]);
    const cached = this.auths.get(name);
    if (cached?.key === key) return cached.auth;
    cached?.auth.cancelSignIn();
    const auth = this.createAuth(spec);
    this.auths.set(name, { key, auth });
    return auth;
  }

  _reloadConfig() {
    let mtime = null;
    try {
      mtime = this.fs.statSync(this.configPath).mtimeMs;
    } catch {
      mtime = null;
    }
    const optionsKey = JSON.stringify(this.presetOptions() ?? {});
    if (
      this.configLoaded &&
      mtime === this.configMtime &&
      this.authVersion === this.loadedAuthVersion &&
      optionsKey === this.loadedOptionsKey
    ) {
      return;
    }
    const configChanged = !this.configLoaded || mtime !== this.configMtime;
    this.configLoaded = true;
    this.configMtime = mtime;
    this.loadedAuthVersion = this.authVersion;
    this.loadedOptionsKey = optionsKey;
    const { servers: listed, errors } = readMcpConfig(this.configPath, this.fs);
    const adjust = (spec) =>
      withRedirect(withPresetOptions(withSharedApp(spec, this.sharedApps), JSON.parse(optionsKey)), this.signInAt?.redirectUri);
    const servers = listed.map(adjust);
    this.configErrors = errors;
    if (configChanged) for (const error of errors) this.log("mcp.json problem", { error });
    const known = new Map(servers.map((spec) => [spec.name, spec]));
    // A preset mcp.json doesn't name is used once it is signed in.
    const implicit = new Set();
    for (const name of Object.keys(MCP_PRESETS)) {
      if (known.has(name)) continue;
      known.set(name, adjust(presetSpec(name)));
      implicit.add(name);
    }
    this.knownSpecs = known;
    const next = new Map(
      [...known.values()]
        .filter((spec) => !spec.disabled)
        .filter((spec) => !implicit.has(spec.name) || this._auth(spec)?.hasTokens())
        .map((spec) => [spec.name, spec])
    );
    for (const [name, state] of this.servers) {
      const spec = next.get(name);
      if (!spec || JSON.stringify(spec) !== JSON.stringify(state.spec)) {
        state.client?.close();
        this.servers.delete(name);
      }
    }
    for (const [name, spec] of next) {
      if (!this.servers.has(name)) {
        this.servers.set(name, {
          spec,
          client: null,
          tools: null,
          starting: null,
          error: null,
          failedAt: 0,
        });
      }
    }
  }

  _ensureReady(state) {
    if (state.client?.alive && state.tools) return Promise.resolve(state);
    if (state.starting) return state.starting;
    if (state.failedAt && this.now() - state.failedAt < RETRY_AFTER_MS) {
      return Promise.reject(new Error(state.error ?? "MCP server unavailable"));
    }
    state.starting = (async () => {
      // Yield first: a failure before any await would otherwise run the finally
      // below before this promise is stored, and leave the server "starting".
      await null;
      try {
        if (!state.client?.alive) {
          state.client?.close();
          const client = this.createClient(this._clientOptions(state.spec));
          state.client = client;
          state.tools = null;
          client.on("toolsChanged", () => {
            if (state.client === client) state.tools = null;
          });
          client.on("exit", (error) => {
            if (state.client !== client) return;
            state.tools = null;
            state.error = error.message;
          });
          await client.start({ timeoutMs: START_TIMEOUT_MS });
        }
        state.tools = await state.client.listTools();
        state.error = null;
        state.needsSignIn = false;
        state.failedAt = 0;
        return state;
      } catch (error) {
        state.error = error.message;
        state.needsSignIn = error.code === "AUTH_REQUIRED";
        state.failedAt = this.now();
        state.client?.close();
        this.log("MCP server unavailable", { server: state.spec.name, error: error.message });
        throw error;
      } finally {
        state.starting = null;
      }
    })();
    return state.starting;
  }

  _clientOptions(spec) {
    if (spec.transport === "http") {
      const auth = this._auth(spec);
      if (auth && !auth.hasTokens()) {
        throw new McpError(`Sign in to ${spec.title ?? spec.name} first`, "AUTH_REQUIRED");
      }
      return {
        name: spec.name,
        transport: "http",
        url: spec.url,
        headers: spec.headers,
        requestTimeoutMs: spec.timeoutMs,
        getAccessToken: (options) => (auth ? auth.getAccessToken(options) : Promise.resolve(null)),
      };
    }
    const { name, command, args, env, cwd, timeoutMs } = spec;
    return { name, transport: "stdio", command, args, env, cwd, requestTimeoutMs: timeoutMs };
  }

  /** The tools offered to the assistant, from every server that's ready in time. */
  async listTools({ waitMs = LIST_WAIT_MS } = {}) {
    this._reloadConfig();
    const states = [...this.servers.values()];
    await Promise.all(
      states.map((state) => withTimeout(this._ensureReady(state), waitMs).catch(() => {}))
    );
    const tools = [];
    const taken = new Set();
    const index = new Map();
    for (const state of states) {
      if (!Array.isArray(state.tools)) continue;
      for (const tool of state.tools) {
        if (typeof tool?.name !== "string" || !isToolOffered(tool, state.spec)) continue;
        const name = modelToolName(state.spec.name, tool.name, taken);
        index.set(name, { server: state.spec.name, tool: tool.name });
        tools.push({
          name,
          server: state.spec.name,
          tool: tool.name,
          description: clean(tool.description ?? tool.title ?? tool.name).slice(
            0,
            MAX_DESCRIPTION_CHARS
          ),
          inputSchema: normalizeSchema(tool.inputSchema),
          title: state.spec.title ?? null,
          preset: state.spec.preset ?? null,
          readOnly: isReadTool(tool, state.spec),
        });
      }
    }
    this.toolIndex = index;
    return { tools, ...this.status() };
  }

  /** Runs one tool call and logs its outcome: names and timing only, never arguments or content. */
  async callTool(request) {
    const started = this.now();
    const result = await this._callTool(request);
    this.logInfo("MCP tool call", {
      tool: request.name,
      outcome: !result.ok ? "failed" : result.isError ? "tool_error" : "ok",
      ...(result.ok ? { chars: result.text.length, truncated: result.truncated } : {}),
      ...(result.ok ? {} : { error: result.error }),
      ms: this.now() - started,
    });
    return result;
  }

  async _callTool({ name, args, callId, maxChars }) {
    let entry = this.toolIndex.get(name);
    if (!entry) {
      await this.listTools();
      entry = this.toolIndex.get(name);
    }
    if (!entry) return { ok: false, error: `No tool named ${name} is available` };
    const state = this.servers.get(entry.server);
    if (!state) return { ok: false, error: `The ${entry.server} server was removed` };
    const controller = new AbortController();
    if (callId) this.calls.set(callId, controller);
    try {
      await this._ensureReady(state);
      const tool = state.tools.find((candidate) => candidate?.name === entry.tool);
      if (!tool || !isToolOffered(tool, state.spec)) {
        return { ok: false, error: `${entry.tool} is no longer offered by ${entry.server}` };
      }
      const result = await state.client.callTool(entry.tool, args ?? {}, {
        signal: controller.signal,
        timeoutMs: state.spec.timeoutMs,
      });
      return {
        ok: true,
        server: entry.server,
        tool: entry.tool,
        ...formatToolResult(result, maxChars),
        // For code that reads results (awake mode), never sent to the model as is.
        ...(result?.structuredContent !== undefined ? { structured: result.structuredContent } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        server: entry.server,
        tool: entry.tool,
        error: error.code === "CANCELLED" ? "cancelled" : clean(error.message),
      };
    } finally {
      if (callId) this.calls.delete(callId);
    }
  }

  cancel(callId) {
    this.calls.get(callId)?.abort();
  }

  /** Lets servers that failed try again now, instead of after RETRY_AFTER_MS. */
  retryFailed() {
    for (const state of this.servers.values()) state.failedAt = 0;
  }

  status() {
    return {
      configPath: this.configPath,
      configErrors: this.configErrors,
      servers: [...this.servers.values()].map((state) => ({
        name: state.spec.name,
        title: state.spec.title ?? state.spec.name,
        transport: state.spec.transport ?? "stdio",
        status: state.starting
          ? "starting"
          : state.client?.alive && state.tools
            ? "ready"
            : state.needsSignIn
              ? "needs_sign_in"
              : state.error
                ? "error"
                : "idle",
        error: describeServerError(state.error)?.message ?? null,
        fixUrl: describeServerError(state.error)?.fixUrl ?? null,
        toolCount: Array.isArray(state.tools) ? state.tools.length : 0,
        offeredCount: Array.isArray(state.tools)
          ? state.tools.filter((tool) => isToolOffered(tool, state.spec)).length
          : 0,
      })),
    };
  }

  /**
   * The servers that sign in (the presets, and mcp.json servers with "oauth"),
   * for Settings: never a token or a client secret, only whether one is saved.
   */
  accounts() {
    this._reloadConfig();
    const statuses = new Map(this.status().servers.map((server) => [server.name, server]));
    const accounts = [];
    const groups = new Map();
    for (const spec of this.knownSpecs.values()) {
      if (!this._auth(spec)) continue;
      if (!isShared(spec)) {
        accounts.push(this._account(spec, statuses));
        continue;
      }
      if (!groups.has(authName(spec))) {
        groups.set(authName(spec), []);
        // Holds the shared row's place in the list.
        accounts.push(authName(spec));
      }
      groups.get(authName(spec)).push(spec);
    }
    return accounts.map((entry) =>
      typeof entry === "string" ? this._sharedAccount(entry, groups.get(entry), statuses) : entry
    );
  }

  _toolsFor(spec, service = null) {
    const tools = this.servers.get(spec.name)?.tools;
    return (Array.isArray(tools) ? tools : [])
      .filter((tool) => typeof tool?.name === "string")
      .slice(0, 500)
      .map((tool) => ({
        name: tool.name,
        offered: isToolOffered(tool, spec),
        readOnly: isReadTool(tool, spec),
        ...(service ? { service } : {}),
      }));
  }

  /** One Settings row for the servers that share a sign-in (Google Workspace). */
  _sharedAccount(name, specs, statuses) {
    const first = specs[0];
    const auth = this._auth(first);
    const client = auth.client();
    const servers = specs.map((spec) => ({ spec, status: statuses.get(spec.name) }));
    const live = servers.filter(({ spec }) => !spec.disabled);
    const worst = live
      .map(({ status }) => status?.status ?? "idle")
      .sort((a, b) => STATUS_ORDER.indexOf(a) - STATUS_ORDER.indexOf(b))[0] ?? "idle";
    const failed = live.find(({ status }) => status?.status === worst && status?.error);
    return {
      name,
      title: first.authTitle ?? name,
      preset: name,
      url: first.url,
      disabled: live.length === 0,
      hasClient: Boolean(client),
      clientFromConfig: Boolean(first.oauth.clientId),
      sharedApp: client?.shared === true,
      hasSharedApp: Boolean(first.oauth.sharedApp),
      needsClientSecret: first.oauth.needsClientSecret === true,
      hasClientSecret: Boolean(client?.clientSecret),
      redirectUri: first.oauth.redirectUri ?? null,
      scopes: Array.isArray(first.oauth.scopes) ? first.oauth.scopes : [],
      selfRegister: false,
      services: live.map(({ spec, status }) => ({
        name: spec.name,
        title: spec.title ?? spec.name,
        status: status?.status ?? "idle",
        error: status?.error ?? null,
      })),
      tools: live.flatMap(({ spec }) => this._toolsFor(spec, spec.title ?? spec.name)),
      signedIn: auth.hasTokens(),
      signingIn: Boolean(auth.signInController),
      status: worst,
      error: failed ? `${failed.spec.title ?? failed.spec.name}: ${failed.status.error}` : null,
      fixUrl: failed?.status.fixUrl ?? null,
      toolCount: live.reduce((sum, { status }) => sum + (status?.toolCount ?? 0), 0),
      offeredCount: live.reduce((sum, { status }) => sum + (status?.offeredCount ?? 0), 0),
    };
  }

  /** The Settings row of a server with its own sign-in. */
  _account(spec, statuses) {
    const auth = this._auth(spec);
    const client = auth.client();
    const server = statuses.get(spec.name);
    return {
      name: spec.name,
      title: spec.title ?? spec.name,
      preset: spec.preset ?? null,
      url: spec.url,
      disabled: spec.disabled === true,
      hasClient: Boolean(client),
      clientFromConfig: Boolean(spec.oauth.clientId),
      // The app that comes with the repo: whether it's in use, and whether there is one.
      sharedApp: client?.shared === true,
      hasSharedApp: Boolean(spec.oauth.sharedApp),
      needsClientSecret: spec.oauth.needsClientSecret === true,
      hasClientSecret: Boolean(client?.clientSecret),
      redirectUri: spec.oauth.redirectUri ?? null,
      scopes: Array.isArray(spec.oauth.scopes) ? spec.oauth.scopes : [],
      // mcp.json servers usually let the app register itself; presets never do.
      selfRegister: !spec.preset && !spec.oauth.clientId,
      tools: this._toolsFor(spec),
      signedIn: auth.hasTokens(),
      signingIn: Boolean(auth.signInController),
      status: server?.status ?? "idle",
      error: server?.error ?? null,
      fixUrl: server?.fixUrl ?? null,
      toolCount: server?.toolCount ?? 0,
      offeredCount: server?.offeredCount ?? 0,
    };
  }

  /**
   * The scopes a sign-in was actually granted, from its saved token (null when not
   * signed in or the server didn't say). Awake mode checks chat:write before sending.
   */
  grantedScopes(name) {
    let spec;
    try {
      ({ spec } = this._knownAuth(name));
    } catch {
      return null;
    }
    const record = this.authStore.read(authName(spec), "tokens");
    return typeof record?.scope === "string" ? record.scope.split(/[\s,]+/).filter(Boolean) : null;
  }

  /** A sign-in by its Settings name: a server's own, or a shared one (google). */
  _knownAuth(name) {
    this._reloadConfig();
    const spec =
      this.knownSpecs.get(name) ?? [...this.knownSpecs.values()].find((candidate) => authName(candidate) === name);
    const auth = this._auth(spec);
    if (!auth) throw new McpError(`${name} has no sign-in`, "NO_SIGN_IN");
    return { spec, auth };
  }

  /**
   * Drops the connection and failure of every server that signs in under this
   * name, so their next use starts fresh.
   */
  _resetServer(name) {
    for (const [serverName, state] of this.servers) {
      if (serverName !== name && authName(state.spec) !== name) continue;
      state.client?.close();
      this.servers.delete(serverName);
    }
    this.authVersion++;
  }

  /** Saves the app a server signs in with; a new app needs a new sign-in. */
  async setClient(name, { clientId, clientSecret } = {}) {
    const { spec, auth } = this._knownAuth(name);
    if (spec.oauth.clientId) {
      throw new McpError(`${name}'s client is set in mcp.json`, "CLIENT_FROM_CONFIG");
    }
    const previous = auth.client();
    if (previous?.clientId !== clientId && auth.hasTokens()) await auth.signOut();
    auth.setClient({ clientId, clientSecret });
    this._resetServer(authName(spec));
  }

  async signIn(name) {
    const { spec, auth } = this._knownAuth(name);
    const result = await auth.signIn();
    this._resetServer(authName(spec));
    this.logInfo("MCP sign-in", { server: authName(spec), outcome: "ok" });
    return result;
  }

  cancelSignIn(name) {
    this.auths.get(name)?.auth.cancelSignIn();
  }

  async signOut(name) {
    const { spec, auth } = this._knownAuth(name);
    auth.cancelSignIn();
    await auth.signOut();
    this._resetServer(authName(spec));
  }

  /** Starts the configured servers in the background, so the first request doesn't wait. */
  warmUp() {
    this.listTools({ waitMs: START_TIMEOUT_MS }).catch(() => {});
  }

  stopAll() {
    for (const controller of this.calls.values()) controller.abort();
    this.calls.clear();
    for (const { auth } of this.auths.values()) auth.cancelSignIn();
    for (const state of this.servers.values()) state.client?.close();
    this.servers.clear();
    this.configLoaded = false;
  }
}

module.exports = { McpManager, formatToolResult, modelToolName, normalizeSchema };
