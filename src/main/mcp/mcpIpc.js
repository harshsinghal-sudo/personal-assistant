// Adapted from OpenWhispr (MIT, see THIRD_PARTY_NOTICES.md).
const fs = require("fs");
const path = require("path");
const { CONFIG_TEMPLATE } = require("./mcpConfig");

const isPlainObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_CLIENT_FIELD = 512;
const isServerName = (value) => typeof value === "string" && SERVER_NAME.test(value);
const isClientField = (value) =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.length <= MAX_CLIENT_FIELD && !/[\s]/.test(value.trim()));

// Codes Settings words for the user; anything else shows as a generic failure.
const SIGN_IN_CODES = new Set([
  "NOT_CONFIGURED",
  "NO_SIGN_IN",
  "CLIENT_FROM_CONFIG",
  "DISCOVERY_FAILED",
  "TOKEN_REFUSED",
  "TOKEN_INVALID",
  "TOKEN_UNAVAILABLE",
  "oauth_cancelled",
  "oauth_timeout",
  "oauth_denied",
  "oauth_state_mismatch",
  "ports_busy",
]);

function failure(error) {
  const code = SIGN_IN_CODES.has(error?.code) ? error.code : "failed";
  return {
    ok: false,
    code,
    ...(error?.providerError ? { providerError: String(error.providerError).slice(0, 64) } : {}),
  };
}

/**
 * Registers the mcp-* channels Settings uses. Windows can't list or call tools:
 * only the brain in this process does, so every call passes the approval gate.
 */
function registerMcpIpc({ ipcMain, manager, shell, log = () => {} }) {
  ipcMain.handle("mcp-status", () => manager.status());

  // Re-reads mcp.json and starts any new servers.
  ipcMain.handle("mcp-reload", async () => {
    manager.retryFailed();
    await manager.listTools({ waitMs: 8_000 }).catch(() => {});
    return manager.status();
  });

  // Settings → Tool servers: sign-in state only, never a token or a secret.
  ipcMain.handle("mcp-accounts", () => {
    try {
      return manager.accounts();
    } catch (error) {
      log("MCP accounts failed", { error: error.message });
      return [];
    }
  });

  ipcMain.handle("mcp-set-client", async (_event, request) => {
    if (
      !isPlainObject(request) ||
      !isServerName(request.name) ||
      !isClientField(request.clientId) ||
      !isClientField(request.clientSecret)
    ) {
      return { ok: false, code: "invalid" };
    }
    try {
      await manager.setClient(request.name, {
        clientId: request.clientId?.trim() || null,
        clientSecret: request.clientSecret?.trim() || null,
      });
      return { ok: true };
    } catch (error) {
      log("MCP client save failed", { server: request.name, error: error.message });
      return failure(error);
    }
  });

  ipcMain.handle("mcp-sign-in", async (_event, name) => {
    if (!isServerName(name)) return { ok: false, code: "invalid" };
    try {
      await manager.signIn(name);
      return { ok: true };
    } catch (error) {
      log("MCP sign-in failed", { server: name, code: error.code, error: error.message });
      return failure(error);
    }
  });

  ipcMain.handle("mcp-cancel-sign-in", (_event, name) => {
    if (isServerName(name)) manager.cancelSignIn(name);
  });

  ipcMain.handle("mcp-sign-out", async (_event, name) => {
    if (!isServerName(name)) return { ok: false, code: "invalid" };
    try {
      await manager.signOut(name);
      return { ok: true };
    } catch (error) {
      return failure(error);
    }
  });

  // Creates mcp.json if needed and opens it in the default editor.
  ipcMain.handle("mcp-open-config", async () => {
    const configPath = manager.configPath;
    try {
      if (!fs.existsSync(configPath)) {
        fs.mkdirSync(path.dirname(configPath), { recursive: true });
        fs.writeFileSync(configPath, CONFIG_TEMPLATE, { mode: 0o600 });
      }
      const error = await shell.openPath(configPath);
      return error ? { ok: false, error } : { ok: true, path: configPath };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });
}

module.exports = { registerMcpIpc, signInFailure: failure };
