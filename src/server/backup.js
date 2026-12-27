// A copy of a person's database each day, next to it, the last few kept: a way back from a
// bad release or a damaged file. It's on the same volume, so it doesn't replace the host's
// own backups.

const fs = require("node:fs");
const path = require("node:path");

const KEEP = 3;
const NAME = /^assistant-\d{4}-\d{2}-\d{2}\.db$/;

/** Makes today's copy unless there is one. @returns {boolean} whether it made one */
function backUp(db, dataDir, { now = Date.now(), keep = KEEP } = {}) {
  const dir = path.join(dataDir, "backups");
  const file = path.join(dir, `assistant-${new Date(now).toISOString().slice(0, 10)}.db`);
  if (fs.existsSync(file)) return false;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Written aside first, so a copy cut short is never taken for a good one.
  const temp = path.join(dir, "unfinished.tmp");
  fs.rmSync(temp, { force: true });
  db.exec(`VACUUM INTO '${temp.replaceAll("'", "''")}'`);
  fs.chmodSync(temp, 0o600);
  fs.renameSync(temp, file);
  const old = fs.readdirSync(dir).filter((name) => NAME.test(name)).sort().slice(0, -keep);
  for (const name of old) fs.rmSync(path.join(dir, name), { force: true });
  return true;
}

module.exports = { backUp };
