// The people and channels the user deals with (PRD v5.0, Context → Directory). It fills
// itself from Slack tool results, keeping names, titles and ids only: never emails or
// message text. Each request gets the entries its words name, so "Priya" and
// "#kyc-ops" reach the model already resolved, and two people with one name show up
// as two, so the model asks which.

const MAX_ENTRIES = 5_000;
const MATCH_LIMIT = 12;
const NAME_MAX_CHARS = 80;

const USER_ID = "[UW][A-Z0-9]{6,}";
const CHANNEL_ID = "[CG][A-Z0-9]{6,}";

// First names that are also everyday words: a request has to use the whole name for these.
const COMMON_WORDS = new Set(
  "may will mark bill art grant hope joy sunny rich bob frank chase dawn faith summer june april august max ray rose sky gold".split(
    " "
  )
);

/** Slack's MCP answers with JSON whose "results" is the text; a cut-off answer won't parse. */
function unwrap(text) {
  if (typeof text !== "string") return "";
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const json = JSON.parse(trimmed);
    return Object.values(json)
      .filter((value) => typeof value === "string")
      .join("\n");
  } catch {
    return trimmed.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\u003c/gi, "<").replace(/\\u003e/gi, ">");
  }
}

function cleanName(value) {
  const name = String(value ?? "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!name || name.length > NAME_MAX_CHARS || name.includes("@")) return "";
  return name;
}

/**
 * Finds people and channels in a Slack tool result.
 * @param {string} text the tool's text, as the assistant received it
 * @returns {{ kind: "person" | "channel", id: string, name: string, title?: string }[]}
 */
function extractDirectoryEntries(text) {
  const body = unwrap(text);
  if (!body) return [];
  /** @type {Map<string, { kind: "person" | "channel", id: string, name: string, title?: string }>} */
  const found = new Map();
  const add = (kind, id, rawName, title) => {
    const name = kind === "channel" ? channelName(rawName) : cleanName(rawName);
    if (!name || !id) return;
    const existing = found.get(id);
    const cleanTitle = title ? cleanName(title) : "";
    if (existing) {
      if (!existing.title && cleanTitle) existing.title = cleanTitle;
      return;
    }
    found.set(id, { kind, id, name, ...(cleanTitle ? { title: cleanTitle } : {}) });
  };

  // Search results come in blocks: one user, channel or message each.
  for (const chunk of body.split(/\n-{3,}\s*\n|\n#{2,3} /)) {
    // Search results say "Name:"; a user's profile says "Real Name:" and "Display Name:".
    const name =
      chunk.match(/^Name: (.+)$/m)?.[1] ??
      chunk.match(/^Real Name: (.+)$/m)?.[1] ??
      chunk.match(/^Display Name: (.+)$/m)?.[1];
    if (!name) continue;
    const userId = chunk.match(new RegExp(`^User ID: (${USER_ID})\\s*$`, "m"))?.[1];
    if (userId) {
      add("person", userId, name, chunk.match(/^Title: (.+)$/m)?.[1]);
      continue;
    }
    const channelId = chunk.match(new RegExp(`/archives/(${CHANNEL_ID})\\b`))?.[1];
    if (channelId && name.trim().startsWith("#")) add("channel", channelId, name);
  }

  const patterns = [
    // Channel: #kyc-ops (ID: C0123)
    [new RegExp(`Channel: (#[\\w.-]+) \\(ID: (${CHANNEL_ID})\\)`, "g"), (m) => add("channel", m[2], m[1])],
    // From: Anjali Singh <anjali@…> (ID: U0123)
    [
      new RegExp(`From: ([^<(\\n]+?)\\s*(?:<[^>\\n]*>\\s*)?\\(ID: (${USER_ID})\\)`, "g"),
      (m) => add("person", m[2], m[1]),
    ],
    // <@U0123|Jai Rao>
    [new RegExp(`<@(${USER_ID})\\|([^>\\n]+)>`, "g"), (m) => add("person", m[1], m[2])],
    // Creator: Rohan Verma (<@U0123>)
    [new RegExp(`Creator: ([^(\\n]+?)\\s*\\(<@(${USER_ID})>?\\)`, "g"), (m) => add("person", m[2], m[1])],
    // <#C0123|kyc-ops>
    [new RegExp(`<#(${CHANNEL_ID})\\|([^>\\n]+)>`, "g"), (m) => add("channel", m[1], m[2])],
  ];
  for (const [pattern, onMatch] of patterns) {
    for (const match of body.matchAll(pattern)) onMatch(match);
  }
  return [...found.values()];
}

/** "#KYC-Ops", "kyc-ops" → "#kyc-ops" */
function channelName(value) {
  const name = String(value ?? "").trim().replace(/^#+/, "").toLowerCase();
  return /^[a-z0-9][a-z0-9._-]{0,79}$/.test(name) ? `#${name}` : "";
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether phrase appears in text as whole words (letters, digits and - as word characters). */
function hasPhrase(text, phrase) {
  if (!phrase) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}-])${escapeRegExp(phrase)}($|[^\\p{L}\\p{N}-])`, "u").test(text);
}

class DirectoryStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  /**
   * Adds or refreshes entries seen in one workspace's results.
   * @param {{ kind: string, id: string, name: string, title?: string }[]} entries
   * @param {string} workspace the tool server's name, e.g. "slack"
   * @returns {number} how many were written
   */
  upsert(entries, workspace) {
    if (!Array.isArray(entries) || entries.length === 0 || !workspace) return 0;
    const at = this.now();
    const statement = this.db.prepare(
      `INSERT INTO directory (workspace, slack_id, kind, name, title, last_seen)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (workspace, slack_id) DO UPDATE SET
         name = excluded.name,
         title = COALESCE(excluded.title, directory.title),
         last_seen = excluded.last_seen`
    );
    let written = 0;
    for (const entry of entries) {
      if (entry?.kind !== "person" && entry?.kind !== "channel") continue;
      const idPattern = entry.kind === "person" ? USER_ID : CHANNEL_ID;
      if (!new RegExp(`^${idPattern}$`).test(entry.id ?? "")) continue;
      const name = entry.kind === "channel" ? channelName(entry.name) : cleanName(entry.name);
      if (!name) continue;
      statement.run(workspace, entry.id, entry.kind, name, entry.title ? cleanName(entry.title) || null : null, at);
      written++;
    }
    this._prune();
    return written;
  }

  _prune() {
    const { n } = this.db.prepare("SELECT COUNT(*) AS n FROM directory").get();
    if (n <= MAX_ENTRIES) return;
    this.db
      .prepare(
        `DELETE FROM directory WHERE rowid IN
           (SELECT rowid FROM directory ORDER BY last_seen ASC LIMIT ?)`
      )
      .run(n - MAX_ENTRIES);
  }

  all() {
    return this.db
      .prepare(
        `SELECT workspace, slack_id AS id, kind, name, title, last_seen AS lastSeen
         FROM directory ORDER BY last_seen DESC`
      )
      .all();
  }

  has(workspace, id) {
    return Boolean(this.db.prepare("SELECT 1 FROM directory WHERE workspace = ? AND slack_id = ?").get(workspace, id));
  }

  stats() {
    const rows = this.db.prepare("SELECT kind, COUNT(*) AS n FROM directory GROUP BY kind").all();
    const counts = { people: 0, channels: 0 };
    for (const row of rows) counts[row.kind === "person" ? "people" : "channels"] = row.n;
    return counts;
  }

  clear() {
    this.db.prepare("DELETE FROM directory").run();
  }

  /**
   * The entries a request's words name: a whole name, a first name, or a channel
   * (with or without #). Whole-name matches come first, then the most recently seen.
   */
  match(text, { limit = MATCH_LIMIT } = {}) {
    const lower = String(text ?? "").toLowerCase();
    if (!lower.trim()) return [];
    const hits = [];
    for (const entry of this.all()) {
      const name = entry.name.toLowerCase();
      let strength = 0;
      if (entry.kind === "channel") {
        const bare = name.slice(1);
        if (lower.includes(name) || (bare.length >= 3 && hasPhrase(lower, bare))) strength = 2;
      } else if (hasPhrase(lower, name)) {
        strength = 2;
      } else {
        const first = name.split(" ")[0];
        if (first.length >= 3 && !COMMON_WORDS.has(first) && first !== name && hasPhrase(lower, first)) strength = 1;
      }
      if (strength) hits.push({ entry, strength });
    }
    // "Rahul Verma" named in full: other Rahuls are no longer candidates.
    const firstName = (entry) => entry.name.toLowerCase().split(" ")[0];
    const named = new Set(
      hits.filter((hit) => hit.strength === 2 && hit.entry.kind === "person").map((hit) => firstName(hit.entry))
    );
    const kept = hits.filter((hit) => hit.strength === 2 || !named.has(firstName(hit.entry)));
    kept.sort((a, b) => b.strength - a.strength || b.entry.lastSeen - a.entry.lastSeen);
    return kept.slice(0, limit).map(({ entry }) => entry);
  }
}

module.exports = { DirectoryStore, extractDirectoryEntries, channelName, unwrap, MAX_ENTRIES };
