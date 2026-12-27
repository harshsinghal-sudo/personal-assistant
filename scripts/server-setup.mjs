// Adds a person to the server and prints their passcode, once.
//   npm run server:setup -- jai                 (add someone)
//   npm run server:setup -- jai --new-passcode  (their old one, and devices using it, stop working)
//   npm run server:setup -- jai --remove
//
// It writes .env.server, which stays out of git. Only a hash of the passcode is saved. To
// host the server, the same lines go into the host's variables (README, Host it).

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseArgs } from "node:util";

const require = createRequire(import.meta.url);
const { newPasscode, hashPasscode } = require("../src/server/keys.js");
const { PERSON_ID, MAX_PEOPLE } = require("../src/server/config.js");

const FILE = process.env.ASSISTANT_ENV_FILE || path.join(import.meta.dirname, "..", ".env.server");
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: { "new-passcode": { type: "boolean" }, remove: { type: "boolean" } },
});
const id = positionals[0]?.toLowerCase();

function stop(message) {
  console.error(message);
  process.exit(1);
}
if (!id || positionals.length !== 1) stop("Say who: npm run server:setup -- jai");
if (!PERSON_ID.test(id)) stop("Use small letters, digits and dashes for the name, starting with a letter.");

const lines = existsSync(FILE) ? readFileSync(FILE, "utf8").split("\n") : [];
const read = (name) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1).trim() ?? "";
const write = (name, value) => {
  const at = lines.findIndex((line) => line.startsWith(`${name}=`));
  if (at < 0) lines.push(`${name}=${value}`);
  else lines[at] = `${name}=${value}`;
};

const people = new Map(read("ASSISTANT_PEOPLE").split(",").filter(Boolean).map((entry) => entry.split(":")));
let passcode = null;
if (options.remove) {
  if (!people.delete(id)) stop(`${id} isn't on the server.`);
} else {
  if (people.has(id) && !options["new-passcode"]) stop(`${id} is already on the server. For a new passcode: npm run server:setup -- ${id} --new-passcode`);
  if (!people.has(id) && people.size >= MAX_PEOPLE) stop(`The server is made for up to ${MAX_PEOPLE} people.`);
  passcode = newPasscode();
  people.set(id, hashPasscode(passcode));
}

if (!read("ASSISTANT_KEY")) write("ASSISTANT_KEY", randomBytes(32).toString("base64"));
write("ASSISTANT_PEOPLE", [...people].map((entry) => entry.join(":")).join(","));
if (!read("TZ")) write("TZ", Intl.DateTimeFormat().resolvedOptions().timeZone);

const temp = `${FILE}.tmp`;
writeFileSync(temp, `${lines.filter((line, i) => line || i < lines.length - 1).join("\n").trim()}\n`, { mode: 0o600 });
renameSync(temp, FILE);

if (options.remove) console.log(`Removed ${id}. Their data stays in the data folder until you delete it.`);
else console.log(`${id}'s passcode, shown only now:\n\n  ${passcode}\n\nThey type it once on each device. Restart the server for it to count.`);
