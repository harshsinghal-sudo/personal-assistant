// For the owner of the Slack app and Google Cloud client: puts the ones this Mac's
// Assistant signs in with into src/main/mcp/sharedApps.json, so everyone who uses the
// repo gets a Connect button instead of setup steps.
//   npm run share-apps               (both)
//   npm run share-apps -- slack      (one of them: slack, google)
//
// It copies the Slack client ID, and Google's client ID and secret (see sharedApps.js
// for why). Never a token, and never Slack's secret. Runs in Electron, because the
// saved copies are encrypted with this Mac's keychain. It changes only that file:
// look at it, then commit it yourself.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { app, safeStorage } = require("electron");
const { McpCredentialStore } = require("../src/main/mcp/mcpOAuth");
const { SHAREABLE, SHARED_APPS_FILE } = require("../src/main/mcp/sharedApps");

const only = process.argv.slice(2).filter((arg) => !arg.startsWith("-") && Object.hasOwn(SHAREABLE, arg));
const names = only.length ? only : Object.keys(SHAREABLE);

const dataDir = process.env.ASSISTANT_DATA_DIR || path.join(app.getPath("appData"), "voice-assistant");
// Electron's own files go to a throwaway folder: the Assistant may be running in its own.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "assistant-share-"));
app.setPath("userData", scratch);
// The keychain item is named after the app.
app.setName("Assistant");
app.dock?.hide();

function share() {
  const store = new McpCredentialStore({
    dir: path.join(dataDir, "mcp-auth"),
    encrypt: (text) => safeStorage.encryptString(text),
    decrypt: (blob) => ({ value: safeStorage.decryptString(blob) }),
  });
  const file = process.env.ASSISTANT_SHARED_APPS_FILE || SHARED_APPS_FILE;
  const shared = JSON.parse(fs.readFileSync(file, "utf8"));
  let missing = 0;
  for (const name of names) {
    const { title, needsSecret } = SHAREABLE[name];
    const client = store.read(name, "client");
    if (!client?.clientId || (needsSecret && !client.clientSecret)) {
      console.log(`${title}: nothing saved on this Mac. Add your app in Settings → Tool servers first.`);
      missing++;
      continue;
    }
    shared[name] = { clientId: client.clientId, ...(needsSecret ? { clientSecret: client.clientSecret } : {}) };
    console.log(`${title}: client ID ${client.clientId}${needsSecret ? ", and its client secret" : " (no secret)"}`);
  }
  if (missing < names.length) {
    fs.writeFileSync(file, `${JSON.stringify(shared, null, 2)}\n`);
    console.log(`\nWritten to ${path.relative(process.cwd(), file)}. Look at it, then commit it.`);
    if (shared.google?.clientSecret) console.log("It holds Google's client secret: keep this repo private.");
  }
  return missing ? 1 : 0;
}

app.whenReady().then(() => {
  let code = 1;
  try {
    code = share();
  } catch (error) {
    console.error(`Couldn't share the apps: ${error.message}`);
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  app.exit(code);
});
