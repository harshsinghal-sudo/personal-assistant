// The app's database: one SQLite file in its data folder (node:sqlite, built into
// Electron). This file holds the schema, and the chats with the assistant. A saved
// message holds what was said and the names of the tools used, never what a tool
// returned: mail and Slack text stay out of the file.

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const MAX_TITLE_CHARS = 80;
const MESSAGE_STATUSES = new Set(["done", "stopped", "error"]);

// Schema version 4. Memory, in layers (PRD Phase 3 → Memory):
//   memories  what it knows: facts, each with its kind, whether it's work or personal,
//             and what replaced it (memory/notes.js; version 2's notes, widened)
//   episodes  what happened: chats with the assistant and moments worth keeping
//             (memory/episodes.js)
//   matters   what the user is carrying: promises, things they wait on, to-dos
//             (memory/matters.js)
//   vectors, memory_words   the search over all three, by meaning and by word
//             (memory/search.js). Triggers keep both in step, so deleting a memory
//             anywhere deletes it from the search too.
// Importance (PRD Phase 3 → Importance):
//   signals   one row per item looked at: numbers only, never message text, and what
//             the user did about it
//   habits    how often the user answers a person or in a place
//   rules     what the user said to always show or always hold back
const MEMORY_AND_IMPORTANCE = `
  ALTER TABLE memories RENAME TO memories_v3;
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    area TEXT NOT NULL DEFAULT 'work' CHECK (area IN ('work', 'personal')),
    source TEXT NOT NULL CHECK (source IN ('said', 'added', 'suggested', 'learned')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'replaced')),
    replaced_by INTEGER,
    chat_id TEXT,
    expires_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0,
    last_used_at INTEGER
  );
  INSERT INTO memories (id, text, source, chat_id, created_at, updated_at, last_used_at)
    SELECT id, text, source, chat_id, created_at, created_at, last_used_at FROM memories_v3;
  -- Note numbers are never used twice: old replies point at them for Undo.
  DELETE FROM sqlite_sequence WHERE name = 'memories';
  UPDATE sqlite_sequence SET name = 'memories' WHERE name = 'memories_v3';
  DROP TABLE memories_v3;

  CREATE TABLE episodes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('chat', 'moment')),
    text TEXT NOT NULL,
    area TEXT NOT NULL DEFAULT 'work' CHECK (area IN ('work', 'personal')),
    importance REAL NOT NULL DEFAULT 0.5,
    chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
    message_id INTEGER,
    link TEXT,
    at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER
  );
  CREATE INDEX episodes_by_chat ON episodes (chat_id, message_id);
  CREATE INDEX episodes_by_time ON episodes (kind, at);

  CREATE TABLE matters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('promise', 'waiting', 'todo')),
    what TEXT NOT NULL,
    who TEXT,
    who_id TEXT,
    area TEXT NOT NULL DEFAULT 'work' CHECK (area IN ('work', 'personal')),
    due_at INTEGER,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
    source TEXT NOT NULL,
    link TEXT,
    ref TEXT,
    outcome TEXT,
    raised INTEGER NOT NULL DEFAULT 0,
    raised_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  );
  CREATE INDEX matters_by_status ON matters (status, due_at);

  CREATE TABLE vectors (
    owner TEXT NOT NULL CHECK (owner IN ('fact', 'episode', 'matter')),
    owner_id INTEGER NOT NULL,
    model TEXT NOT NULL,
    data BLOB NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner, owner_id)
  );
  -- rowid = id * 4, plus 0 for a fact, 1 for an episode, 2 for a matter.
  CREATE VIRTUAL TABLE memory_words USING fts5(text, tokenize = 'unicode61 remove_diacritics 2');

  INSERT INTO memory_words (rowid, text) SELECT id * 4, text FROM memories;

  CREATE TRIGGER memories_added AFTER INSERT ON memories WHEN new.status = 'active' BEGIN
    INSERT INTO memory_words (rowid, text) VALUES (new.id * 4, new.text);
  END;
  CREATE TRIGGER memories_changed AFTER UPDATE OF text, status ON memories BEGIN
    DELETE FROM memory_words WHERE rowid = old.id * 4;
    DELETE FROM vectors WHERE owner = 'fact' AND owner_id = old.id;
    INSERT INTO memory_words (rowid, text) SELECT new.id * 4, new.text WHERE new.status = 'active';
  END;
  CREATE TRIGGER memories_removed AFTER DELETE ON memories BEGIN
    DELETE FROM memory_words WHERE rowid = old.id * 4;
    DELETE FROM vectors WHERE owner = 'fact' AND owner_id = old.id;
  END;
  CREATE TRIGGER episodes_added AFTER INSERT ON episodes BEGIN
    INSERT INTO memory_words (rowid, text) VALUES (new.id * 4 + 1, new.text);
  END;
  CREATE TRIGGER episodes_removed AFTER DELETE ON episodes BEGIN
    DELETE FROM memory_words WHERE rowid = old.id * 4 + 1;
    DELETE FROM vectors WHERE owner = 'episode' AND owner_id = old.id;
  END;
  CREATE TRIGGER matters_added AFTER INSERT ON matters BEGIN
    INSERT INTO memory_words (rowid, text) VALUES (new.id * 4 + 2, new.what || ' ' || COALESCE(new.who, ''));
  END;
  CREATE TRIGGER matters_changed AFTER UPDATE OF what, who ON matters BEGIN
    DELETE FROM memory_words WHERE rowid = old.id * 4 + 2;
    DELETE FROM vectors WHERE owner = 'matter' AND owner_id = old.id;
    INSERT INTO memory_words (rowid, text) VALUES (new.id * 4 + 2, new.what || ' ' || COALESCE(new.who, ''));
  END;
  CREATE TRIGGER matters_removed AFTER DELETE ON matters BEGIN
    DELETE FROM memory_words WHERE rowid = old.id * 4 + 2;
    DELETE FROM vectors WHERE owner = 'matter' AND owner_id = old.id;
  END;

  CREATE TABLE signals (
    key TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    group_key TEXT,
    who_id TEXT,
    place_id TEXT,
    features TEXT NOT NULL,
    score REAL NOT NULL,
    lane TEXT NOT NULL,
    label REAL,
    label_from TEXT,
    at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    labelled_at INTEGER
  );
  CREATE INDEX signals_by_group ON signals (group_key, at);
  CREATE INDEX signals_unlabelled ON signals (label, at);
  CREATE TABLE habits (
    kind TEXT NOT NULL CHECK (kind IN ('person', 'place')),
    id TEXT NOT NULL,
    name TEXT,
    asked REAL NOT NULL DEFAULT 0,
    answered REAL NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (kind, id)
  );
  CREATE TABLE rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    effect TEXT NOT NULL CHECK (effect IN ('show', 'hide')),
    kind TEXT NOT NULL CHECK (kind IN ('person', 'place')),
    value TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (kind, value)
  );

  -- A brief now says whether it needs the user or can wait, how sure that is, why, and
  -- when it stops mattering. Open briefs from before ranking start in "can wait".
  ALTER TABLE briefs ADD COLUMN lane TEXT;
  ALTER TABLE briefs ADD COLUMN score REAL;
  ALTER TABLE briefs ADD COLUMN reasons TEXT;
  ALTER TABLE briefs ADD COLUMN expires_at INTEGER;
  ALTER TABLE briefs ADD COLUMN prepared_at INTEGER;
  UPDATE briefs SET lane = 'wait', reasons = '["From before I could rank"]'
    WHERE status IN ('open', 'preparing') AND source IN ('slack', 'gmail');
  -- Open calendar cards go: most are about meetings that are over, and the next look at
  -- the calendar brings back, ranked, the invitations still waiting for an answer.
  DELETE FROM briefs WHERE status IN ('open', 'preparing') AND source = 'calendar';

  PRAGMA user_version = 4;
`;

function titleFrom(text) {
  const line = String(text).replace(/\s+/g, " ").trim();
  if (!line) return "New chat";
  return line.length > MAX_TITLE_CHARS ? `${line.slice(0, MAX_TITLE_CHARS - 1)}…` : line;
}

class ChatStore {
  /** @param {string} file a path, or ":memory:" in tests */
  constructor(file, { now = Date.now } = {}) {
    this.now = now;
    if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") fs.chmodSync(file, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this._migrate();
  }

  _migrate() {
    const { user_version: version } = this.db.prepare("PRAGMA user_version").get();
    if (version < 1) {
      this.db.exec(`
        CREATE TABLE chats (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
          text TEXT NOT NULL,
          steps TEXT,
          status TEXT NOT NULL DEFAULT 'done',
          source TEXT, -- unused; older builds recorded whether a request was spoken
          created_at INTEGER NOT NULL
        );
        CREATE INDEX messages_by_chat ON messages (chat_id, id);
        PRAGMA user_version = 1;
      `);
    }
    // Version 2 (PRD v5.0, Step 4): what the assistant knows about the user.
    // profile:   About me, one JSON row (memory/profile.js)
    // memories:  notes it keeps, each one the user can delete (memory/notes.js)
    // directory: people and channels seen in Slack, names and ids only (memory/directory.js)
    if (version < 2) {
      this.db.exec(`
        CREATE TABLE profile (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          data TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          text TEXT NOT NULL,
          source TEXT NOT NULL CHECK (source IN ('said', 'added', 'suggested')),
          chat_id TEXT,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER
        );
        CREATE TABLE directory (
          workspace TEXT NOT NULL,
          slack_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('person', 'channel')),
          name TEXT NOT NULL,
          title TEXT,
          aliases TEXT,
          last_seen INTEGER NOT NULL,
          PRIMARY KEY (workspace, slack_id)
        );
        CREATE INDEX directory_by_seen ON directory (last_seen);
        PRAGMA user_version = 2;
      `);
    }
    // Version 3 (PRD Phase 2, Awake mode): what the watcher found and did.
    // briefs:      one row per item it looked at; the model's summary and draft, never
    //              the message text others wrote (D22). status "skipped" = seen only.
    // followups:   reminders and reply checks that come due later
    // actions:     every Go, sent or not
    // watch_state: cursors and the like, by key
    if (version < 3) {
      this.db.exec(`
        CREATE TABLE briefs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key TEXT NOT NULL UNIQUE,
          source TEXT NOT NULL,
          status TEXT NOT NULL,
          urgency TEXT,
          title TEXT NOT NULL DEFAULT '',
          summary TEXT NOT NULL DEFAULT '',
          why TEXT NOT NULL DEFAULT '',
          who TEXT,
          place TEXT,
          link TEXT,
          ref TEXT,
          proposal TEXT,
          event_at INTEGER,
          snooze_until INTEGER,
          outcome TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX briefs_by_status ON briefs (status, updated_at);
        CREATE TABLE followups (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL CHECK (kind IN ('remind', 'reply_check')),
          brief_id INTEGER,
          what TEXT NOT NULL,
          due_at INTEGER NOT NULL,
          ref TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          created_at INTEGER NOT NULL,
          done_at INTEGER
        );
        CREATE INDEX followups_by_due ON followups (status, due_at);
        CREATE TABLE actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          brief_id INTEGER,
          kind TEXT NOT NULL,
          target TEXT,
          text TEXT,
          status TEXT NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE watch_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        PRAGMA user_version = 3;
      `);
    }
    // Version 4 (PRD Phase 3, Importance and memory).
    if (version < 4) this._inTransaction(MEMORY_AND_IMPORTANCE);
  }

  /** All of it, or none of it: a failed step leaves the file as it was. */
  _inTransaction(sql) {
    this.db.exec("BEGIN");
    try {
      this.db.exec(sql);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  createChat(firstText) {
    const id = crypto.randomUUID();
    const at = this.now();
    this.db
      .prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)")
      .run(id, titleFrom(firstText), at, at);
    return id;
  }

  hasChat(id) {
    return Boolean(this.db.prepare("SELECT 1 FROM chats WHERE id = ?").get(id));
  }

  listChats(limit = 200) {
    return this.db
      .prepare(
        `SELECT c.id, c.title, c.updated_at AS updatedAt,
                (SELECT text FROM messages m WHERE m.chat_id = c.id AND m.role = 'assistant'
                 ORDER BY m.id DESC LIMIT 1) AS preview
         FROM chats c
         -- Same-millisecond updates: the chat with the latest message comes first.
         ORDER BY c.updated_at DESC,
                  (SELECT MAX(m.id) FROM messages m WHERE m.chat_id = c.id) DESC,
                  c.rowid DESC
         LIMIT ?`
      )
      .all(limit)
      .map((row) => ({ ...row, preview: row.preview ? row.preview.slice(0, 140) : "" }));
  }

  getChat(id) {
    const chat = this.db.prepare("SELECT id, title, updated_at AS updatedAt FROM chats WHERE id = ?").get(id);
    if (!chat) return null;
    const messages = this.db
      .prepare(
        `SELECT id, role, text, steps, status, created_at AS createdAt
         FROM messages WHERE chat_id = ? ORDER BY id`
      )
      .all(id)
      .map((row) => ({ ...row, steps: row.steps ? JSON.parse(row.steps) : [] }));
    return { ...chat, messages };
  }

  /** @returns {number} the message id */
  addMessage(chatId, { role, text, steps = [], status = "done" }) {
    if (!MESSAGE_STATUSES.has(status)) throw new Error(`Invalid status: ${status}`);
    const at = this.now();
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO messages (chat_id, role, text, steps, status, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(chatId, role, String(text), steps.length ? JSON.stringify(steps) : null, status, at);
    this.db.prepare("UPDATE chats SET updated_at = ? WHERE id = ?").run(at, chatId);
    return Number(lastInsertRowid);
  }

  /** Adds steps to a saved reply: what the assistant kept from it afterwards. */
  addSteps(messageId, steps) {
    const row = this.db.prepare("SELECT steps FROM messages WHERE id = ?").get(messageId);
    if (!row || !steps.length) return false;
    const all = [...(row.steps ? JSON.parse(row.steps) : []), ...steps];
    this.db.prepare("UPDATE messages SET steps = ? WHERE id = ?").run(JSON.stringify(all), messageId);
    return true;
  }

  renameChat(id, title) {
    this.db.prepare("UPDATE chats SET title = ? WHERE id = ?").run(titleFrom(title), id);
  }

  deleteChat(id) {
    this.db.prepare("DELETE FROM chats WHERE id = ?").run(id);
  }

  close() {
    this.db.close();
  }
}

module.exports = { ChatStore, titleFrom };
