// What happened (PRD Phase 3 → Memory, layer 3): the chats with the assistant, saved
// whole, and moments it decided were worth keeping, such as a decision and when it was
// made. This is what memory search looks through for "what did I decide about…".
//
// A moment holds the assistant's own words, or the user's. Never another person's
// message: those stay in Slack and Gmail, one link away (D22).

const { hideSecrets } = require("./redact");

const PIECE_CHARS = 1_400;
const QUESTION_CHARS = 700;
const MAX_PIECES = 4;
const MOMENT_MAX_CHARS = 400;
/** "ok", "thanks": not worth a place in memory. */
const MIN_QUESTION_CHARS = 9;
const FORGOTTEN_KEY = "memory:forgotten";

const COLUMNS = "id, kind, text, area, importance, chat_id AS chatId, message_id AS messageId, link, at";
const clean = (text) => String(text ?? "").replace(/\s+/g, " ").trim();

/** One exchange as pieces small enough that each is about one thing. */
function pieces(user, assistant) {
  const question = clean(user).slice(0, QUESTION_CHARS);
  const answer = String(assistant ?? "").trim();
  const out = [`You: ${question}\nAssistant: ${answer.slice(0, PIECE_CHARS)}`];
  for (let start = PIECE_CHARS; start < answer.length && out.length < MAX_PIECES; start += PIECE_CHARS) {
    out.push(`You: ${question.slice(0, 160)}\nAssistant (continued): ${answer.slice(start, start + PIECE_CHARS)}`);
  }
  return out;
}

class EpisodeStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  _add({ kind, text, area = "work", importance = 0.5, chatId = null, messageId = null, link = null, at = this.now() }) {
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO episodes (kind, text, area, importance, chat_id, message_id, link, at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(kind, text, area === "personal" ? "personal" : "work", Math.min(1, Math.max(0, importance)), chatId, messageId, link, at, this.now());
    return Number(lastInsertRowid);
  }

  /** Saves one question and its answer. Returns how many pieces it became. */
  addExchange({ chatId, messageId, user, assistant, at }) {
    if (clean(user).length < MIN_QUESTION_CHARS || !clean(assistant)) return 0;
    if (this.db.prepare("SELECT 1 FROM episodes WHERE chat_id = ? AND message_id = ?").get(chatId, messageId)) return 0;
    const list = pieces(hideSecrets(user), hideSecrets(assistant));
    for (const text of list) this._add({ kind: "chat", text, importance: 0.3, chatId, messageId, at });
    return list.length;
  }

  /** Saves something that happened, in one or two sentences. */
  addMoment({ text, area = "work", importance = 0.6, link = null, at, chatId = null }) {
    const body = hideSecrets(clean(text)).slice(0, MOMENT_MAX_CHARS);
    if (body.length < 8) return null;
    if (this.db.prepare("SELECT 1 FROM episodes WHERE kind = 'moment' AND lower(text) = lower(?)").get(body)) return null;
    // Not tied to its chat's life: a decision outlives the chat it was made in.
    void chatId;
    return this._add({ kind: "moment", text: body, area, importance, link, at });
  }

  /**
   * Chats from before this layer existed. Runs once; later calls find nothing new, and
   * chats from before the user had the past forgotten stay out.
   */
  backfill() {
    const from = Number(this.db.prepare("SELECT value FROM watch_state WHERE key = ?").get(FORGOTTEN_KEY)?.value) || 0;
    const rows = this.db
      .prepare(
        `SELECT a.id AS messageId, a.chat_id AS chatId, a.text AS assistant, a.created_at AS at,
                (SELECT u.text FROM messages u WHERE u.chat_id = a.chat_id AND u.id < a.id AND u.role = 'user' ORDER BY u.id DESC LIMIT 1) AS user
         FROM messages a
         WHERE a.role = 'assistant' AND a.status = 'done' AND a.created_at > ?
           AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.chat_id = a.chat_id AND e.message_id = a.id)`
      )
      .all(from);
    let added = 0;
    for (const row of rows) added += this.addExchange(row);
    return added;
  }

  moments(limit = 100) {
    return this.db.prepare(`SELECT ${COLUMNS} FROM episodes WHERE kind = 'moment' ORDER BY at DESC, id DESC LIMIT ?`).all(limit);
  }

  counts() {
    const row = this.db
      .prepare("SELECT COUNT(DISTINCT CASE WHEN kind = 'chat' THEN message_id END) AS chats, SUM(kind = 'moment') AS moments FROM episodes")
      .get();
    return { chats: row.chats ?? 0, moments: row.moments ?? 0 };
  }

  remove(id) {
    return this.db.prepare("DELETE FROM episodes WHERE id = ?").run(id).changes > 0;
  }

  clear() {
    this.db
      .prepare("INSERT INTO watch_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(FORGOTTEN_KEY, String(this.now()));
    return this.db.prepare("DELETE FROM episodes").run().changes;
  }
}

module.exports = { EpisodeStore, pieces };
