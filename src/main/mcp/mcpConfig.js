// Reads mcp.json from the app's userData folder. Same shape as Claude Desktop's
// claude_desktop_config.json, plus two optional keys per server:
//   "allowTools": ["tool_a", "tool_b"]  tools offered to the assistant ("*" = all).
//                                       Without it, only tools that declare
//                                       themselves read-only (readOnlyHint) are offered.
//   "timeoutMs":  60000                 per-call timeout (default 30 s).
//
// A server is either local ("command", run over stdio) or on the internet
// ("url", Streamable HTTP, https only). An internet server may sign in:
//   "oauth": { "clientId": "...", "scopes": ["..."] }   endpoints are discovered
// and may send fixed headers ("headers"). An entry named after a built-in
// preset (slack, gmail, google-calendar, google-drive), or with "preset": "slack",
// and with neither command nor url, takes the preset's: that's how a second
// account of one service is added.

const fs = require("fs");
const { MCP_PRESETS, SIGN_INS } = require("./mcpPresets");
const { isAllowedEndpoint } = require("./mcpOAuth");

const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;

const CONFIG_TEMPLATE = `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`;

const isStringArray = (value) =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

const isStringRecord = (value) =>
  value !== null &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === "string");

function parseServer(name, raw, errors) {
  if (!SERVER_NAME.test(name)) {
    errors.push(`"${name}": names may use letters, digits, - and _ (up to 32)`);
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push(`"${name}": expected an object`);
    return null;
  }
  if (raw.allowTools !== undefined && !isStringArray(raw.allowTools)) {
    errors.push(`"${name}": "allowTools" must be a list of tool names`);
    return null;
  }
  const timeoutMs = Number.isFinite(raw.timeoutMs)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, raw.timeoutMs))
    : undefined;
  const common = {
    name,
    disabled: raw.disabled === true,
    allowTools: raw.allowTools ?? null,
    timeoutMs,
  };
  const hasCommand = typeof raw.command === "string" && raw.command.trim();
  const hasUrl = typeof raw.url === "string" && raw.url.trim();
  const preset = typeof raw.preset === "string" ? raw.preset : name;
  if (!hasCommand && !hasUrl && Object.hasOwn(MCP_PRESETS, preset)) {
    const title = typeof raw.title === "string" ? raw.title : undefined;
    return presetSpec(preset, common, raw.oauth?.clientId, title);
  }
  if (raw.preset !== undefined && !hasCommand && !hasUrl) {
    errors.push(`"${name}": unknown preset "${raw.preset}"`);
    return null;
  }
  if (hasUrl) return parseHttpServer(name, raw, common, errors);
  if (!hasCommand) {
    errors.push(`"${name}": give a "command" (local server) or a "url" (internet server)`);
    return null;
  }
  if (raw.args !== undefined && !isStringArray(raw.args)) {
    errors.push(`"${name}": "args" must be a list of strings`);
    return null;
  }
  if (raw.env !== undefined && !isStringRecord(raw.env)) {
    errors.push(`"${name}": "env" must map names to strings`);
    return null;
  }
  return {
    ...common,
    transport: "stdio",
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    command: raw.command,
    args: raw.args ?? [],
    env: raw.env ?? {},
    cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
  };
}

/**
 * A built-in server's spec. `common` carries the server's own name and what
 * mcp.json may change; a second account of a preset has its own name and title.
 * The built-in entry of a preset that shares a sign-in (Gmail, Calendar and Drive
 * share Google's) signs in under the shared name; a second account signs in alone.
 */
function presetSpec(presetName, common = { name: presetName, disabled: false, allowTools: null }, clientId, title) {
  const preset = MCP_PRESETS[presetName];
  const shared = preset.signIn && common.name === presetName ? SIGN_INS[preset.signIn] : null;
  const oauth = preset.oauth ?? SIGN_INS[preset.signIn].oauth;
  return {
    ...common,
    transport: "http",
    preset: presetName,
    title: title ?? preset.title,
    url: preset.url,
    headers: {},
    readTools: preset.readTools,
    writeTools: preset.writeTools ?? [],
    ...(shared ? { authName: preset.signIn, authTitle: shared.title } : {}),
    oauth: { ...oauth, ...(typeof clientId === "string" && clientId ? { clientId } : {}) },
  };
}

const OAUTH_STRING_KEYS = [
  "clientId",
  "clientSecret",
  "authorizationUrl",
  "tokenUrl",
  "revocationUrl",
  "redirectUri",
];

function parseHttpServer(name, raw, common, errors) {
  if (!isAllowedEndpoint(raw.url)) {
    errors.push(`"${name}": "url" must be https (or http on this computer)`);
    return null;
  }
  if (raw.headers !== undefined && !isStringRecord(raw.headers)) {
    errors.push(`"${name}": "headers" must map names to strings`);
    return null;
  }
  let oauth = null;
  if (raw.oauth !== undefined) {
    const value = raw.oauth;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      errors.push(`"${name}": "oauth" must be an object`);
      return null;
    }
    for (const key of OAUTH_STRING_KEYS) {
      if (value[key] !== undefined && typeof value[key] !== "string") {
        errors.push(`"${name}": "oauth.${key}" must be a string`);
        return null;
      }
    }
    for (const key of ["authorizationUrl", "tokenUrl", "revocationUrl"]) {
      if (value[key] && !isAllowedEndpoint(value[key])) {
        errors.push(`"${name}": "oauth.${key}" must be https`);
        return null;
      }
    }
    if (
      value.redirectUri &&
      !/^http:\/\/(localhost|127\.0\.0\.1):\d+(\/|$)/.test(value.redirectUri)
    ) {
      errors.push(`"${name}": "oauth.redirectUri" must be http://localhost:<port>/… or 127.0.0.1`);
      return null;
    }
    if (value.scopes !== undefined && !isStringArray(value.scopes)) {
      errors.push(`"${name}": "oauth.scopes" must be a list of strings`);
      return null;
    }
    oauth = {
      ...Object.fromEntries(
        OAUTH_STRING_KEYS.filter((key) => value[key]).map((key) => [key, value[key]])
      ),
      scopes: value.scopes ?? [],
      // MCP servers expect the resource indicator (RFC 8707) unless told otherwise.
      resourceParam: value.resourceParam !== false,
      ...(typeof value.scopeSeparator === "string" ? { scopeSeparator: value.scopeSeparator } : {}),
      ...(isStringRecord(value.extraAuthParams) ? { extraAuthParams: value.extraAuthParams } : {}),
    };
  }
  return {
    ...common,
    transport: "http",
    title: typeof raw.title === "string" ? raw.title : name,
    url: raw.url,
    headers: raw.headers ?? {},
    readTools: [],
    oauth,
  };
}

function parseMcpConfig(text) {
  const errors = [];
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { servers: [], errors: [`mcp.json is not valid JSON: ${error.message}`] };
  }
  const entries = json?.mcpServers;
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    return { servers: [], errors: ['mcp.json needs an "mcpServers" object'] };
  }
  const servers = Object.entries(entries)
    .map(([name, raw]) => parseServer(name, raw, errors))
    .filter(Boolean);
  return { servers, errors };
}

function readMcpConfig(configPath, fileSystem = fs) {
  let text;
  try {
    text = fileSystem.readFileSync(configPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { servers: [], errors: [], missing: true };
    return { servers: [], errors: [`Could not read mcp.json: ${error.message}`] };
  }
  return parseMcpConfig(text);
}

/**
 * Whether a tool only reads: it says so (readOnlyHint), or it's one of a preset's
 * known reads and doesn't say it writes. Reads run without an approval card.
 */
function isReadTool(tool, server) {
  const annotations = tool?.annotations ?? {};
  if (annotations.readOnlyHint === true) return true;
  return (
    Array.isArray(server.readTools) &&
    server.readTools.includes(tool?.name) &&
    annotations.readOnlyHint !== false &&
    annotations.destructiveHint !== true
  );
}

/**
 * Whether a server's tool is offered to the assistant: mcp.json's allowTools, else
 * its reads plus a preset's chosen writes (which ask first, as every write does).
 */
function isToolOffered(tool, server) {
  if (server.allowTools) {
    return server.allowTools.includes("*") || server.allowTools.includes(tool.name);
  }
  return isReadTool(tool, server) || (Array.isArray(server.writeTools) && server.writeTools.includes(tool.name));
}

module.exports = { CONFIG_TEMPLATE, isReadTool, isToolOffered, parseMcpConfig, presetSpec, readMcpConfig };
