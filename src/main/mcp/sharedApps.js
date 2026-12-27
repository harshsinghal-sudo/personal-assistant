// The Slack app and Google Cloud client that come with this repo, so whoever clones it
// presses Connect instead of creating their own (PRD D30). They live in
// sharedApps.json, written by the owner with `npm run share-apps`. Everyone signs in
// with their own account: the file says which app is asking, never who.
//
// Slack: a client ID only. The app has PKCE turned on, which makes it a public client,
// so its secret isn't needed and must not be put here.
// Google: a Desktop app client's ID and secret. Google asks for that secret at sign-in,
// and says it isn't confidential in an installed app, but also never to put it in a
// public repo: this public copy ships with both left empty. Keep them that way.

const fs = require("node:fs");
const path = require("node:path");

const SHARED_APPS_FILE = path.join(__dirname, "sharedApps.json");

/** The sign-ins an app can be shared for, and whether each needs its secret. */
const SHAREABLE = {
  slack: { title: "Slack", needsSecret: false },
  google: { title: "Google Workspace", needsSecret: true },
};

const field = (value) => (typeof value === "string" && value.trim() && !/\s/.test(value.trim()) ? value.trim() : null);

/**
 * The apps ready to use, by sign-in name. One that isn't filled in is left out, and
 * Settings then asks for the user's own app, as before.
 * @returns {Record<string, { clientId: string, clientSecret: string | null }>}
 */
function readSharedApps(file = SHARED_APPS_FILE, log = () => {}) {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") log("sharedApps.json can't be read", { error: error.message });
    return {};
  }
  const apps = {};
  for (const [name, { needsSecret }] of Object.entries(SHAREABLE)) {
    const clientId = field(json?.[name]?.clientId);
    const clientSecret = needsSecret ? field(json?.[name]?.clientSecret) : null;
    if (!clientId || (needsSecret && !clientSecret)) continue;
    apps[name] = { clientId, clientSecret };
  }
  return apps;
}

module.exports = { SHAREABLE, SHARED_APPS_FILE, readSharedApps };
