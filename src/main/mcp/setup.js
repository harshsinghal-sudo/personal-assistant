// Builds the tool-server manager for one person's assistant: mcp.json in the data folder,
// encrypted sign-ins, and ${secret:name} in a server's env or headers filled from the
// saved secrets when the server starts (PRD P0-4).

const path = require("node:path");
const { McpManager } = require("./mcpManager");
const { McpCredentialStore } = require("./mcpOAuth");
const { McpHttpClient } = require("./mcpHttpClient");
const { McpStdioClient } = require("./mcpStdioClient");
const { readSharedApps } = require("./sharedApps");
const { resolveSecretRefs } = require("../secrets");

/**
 * @param {{
 *   dataDir: string,
 *   secrets: import("../secrets").SecretStore,
 *   encrypt: (text: string) => Buffer,
 *   decrypt: (blob: Buffer) => string,
 *   log: (message: string, meta?: object) => void,
 *   presetOptions?: () => { slackSend?: boolean },
 *   signIn?: { redirectUri: string, runFlow: Function, sharedApps: object } | null,
 *     on the server, sign-ins come back to its own address (src/server/signIn.js). Left
 *     out, they come back to this Mac, with the apps that come with the repo.
 * }} options
 */
function createToolManager({ dataDir, secrets, encrypt, decrypt, log, presetOptions, signIn = null }) {
  const createClient = (spec) => {
    const field = spec.transport === "http" ? "headers" : "env";
    const { values, missing } = resolveSecretRefs(spec[field], secrets);
    if (missing.length) {
      throw new Error(`Add the secret${missing.length > 1 ? "s" : ""} ${missing.join(", ")} in Settings`);
    }
    const options = { ...spec, [field]: values, log: (message, meta) => log(message, meta) };
    return spec.transport === "http" ? new McpHttpClient(options) : new McpStdioClient(options);
  };
  return new McpManager({
    configPath: path.join(dataDir, "mcp.json"),
    createClient,
    authStore: new McpCredentialStore({
      dir: path.join(dataDir, "mcp-auth"),
      encrypt,
      decrypt: (blob) => ({ value: decrypt(blob) }),
    }),
    log,
    logInfo: log,
    presetOptions,
    sharedApps: signIn ? signIn.sharedApps : readSharedApps(undefined, log),
    signIn,
  });
}

module.exports = { createToolManager };
