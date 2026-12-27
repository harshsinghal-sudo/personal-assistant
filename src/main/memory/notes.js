// What the assistant knows about the user (PRD Phase 3 → Memory, layer 1): lasting facts
// and preferences, one short sentence each, such as "Priya is my manager". They come from
// its remember tool, from what the user says in chat (memory/reflect.js), or are added by
// hand. The user sees every one on the Memory page and can delete it.
//
// Each fact says whether it's about work or personal life. That's the wall: personal
// facts help the assistant help the user, and never go into a prompt that writes a
// message to someone else.

const { looksSecret } = require("./redact");

const NOTE_MIN_CHARS = 2;
const NOTE_MAX_CHARS = 300;
const MAX_NOTES = 500;
/** About 1,500 tokens (PRD D14): every note goes into the prompt while they fit. */
const PROMPT_MAX_CHARS = 6_000;
/** A fact that was replaced is kept this long, so an Undo can bring it back. */
const KEEP_REPLACED_MS = 30 * 24 * 60 * 60 * 1000;

const KINDS = new Set(["person", "preference", "routine", "work", "life", "other"]);
const SOURCES = new Set(["said", "added", "suggested", "learned"]);

const STOPWORDS = new Set(
  "the and for with that this from what when where who how are was were will can you your our about into have has had not but all any its it's".split(
    " "
  )
);

const COLUMNS =
  "id, text, kind, area, source, chat_id AS chatId, expires_at AS expiresAt, created_at AS createdAt, MAX(created_at, updated_at) AS updatedAt";

function cleanText(value) {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

function words(text) {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}#@-]+/u)
      .filter((word) => word.length >= 3 && !STOPWORDS.has(word))
  );
}

class NotesStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  /** What's true now, newest first. */
  list({ area = null } = {}) {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM memories
         WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?) ${area ? "AND area = ?" : ""}
         ORDER BY created_at DESC, id DESC`
      )
      .all(this.now(), ...(area ? [area] : []));
  }

  get(id) {
    return this.db.prepare(`SELECT ${COLUMNS} FROM memories WHERE id = ? AND status = 'active'`).get(id) ?? null;
  }

  count() {
    return this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n;
  }

  /**
   * Saves a note. A note equal to one already kept (ignoring case) returns that one.
   * @param {string} text
   * @param {{ source?: "said" | "added" | "suggested" | "learned", chatId?: string | null, kind?: string,
   *   area?: "work" | "personal", expiresAt?: number | null, replaces?: number | null }} [options]
   *   replaces: the note this one makes out of date
   * @returns {{ ok: true, note: object, duplicate: boolean } | { ok: false, code: string, message: string }}
   */
  add(text, { source = "said", chatId = null, kind = "other", area = "work", expiresAt = null, replaces = null } = {}) {
    const clean = cleanText(text);
    if (clean.length < NOTE_MIN_CHARS) return { ok: false, code: "EMPTY", message: "The note is empty." };
    if (clean.length > NOTE_MAX_CHARS) {
      return { ok: false, code: "TOO_LONG", message: `Keep a note under ${NOTE_MAX_CHARS} characters.` };
    }
    if (looksSecret(clean)) {
      return {
        ok: false,
        code: "SECRET",
        message: "That looks like a password, key or card number. Notes never keep those.",
      };
    }
    const existing = this.db.prepare("SELECT id FROM memories WHERE status = 'active' AND lower(text) = lower(?)").get(clean);
    if (existing) return { ok: true, note: this.get(existing.id), duplicate: true };
    const old = Number.isInteger(replaces) ? this.get(replaces) : null;
    if (!old && this.count() >= MAX_NOTES) {
      return {
        ok: false,
        code: "FULL",
        message: `There are already ${MAX_NOTES} notes. Delete some on the Memory page first.`,
      };
    }
    const at = this.now();
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO memories (text, kind, area, source, chat_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        clean,
        KINDS.has(kind) ? kind : "other",
        area === "personal" ? "personal" : "work",
        SOURCES.has(source) ? source : "said",
        typeof chatId === "string" ? chatId : null,
        Number.isFinite(expiresAt) ? expiresAt : null,
        at,
        at
      );
    const id = Number(lastInsertRowid);
    if (old) this.db.prepare("UPDATE memories SET status = 'replaced', replaced_by = ?, updated_at = ? WHERE id = ?").run(id, at, old.id);
    return { ok: true, note: this.get(id), duplicate: false };
  }

  setArea(id, area) {
    if (area !== "work" && area !== "personal") return false;
    return this.db.prepare("UPDATE memories SET area = ? WHERE id = ? AND status = 'active'").run(area, id).changes > 0;
  }

  /** An older note is out of date since another one. Undo of that one brings it back. */
  replace(id, by) {
    if (id === by || !this.get(by)) return false;
    return this.db.prepare("UPDATE memories SET status = 'replaced', replaced_by = ?, updated_at = ? WHERE id = ? AND status = 'active'").run(by, this.now(), id).changes > 0;
  }

  /** Deletes a note, and the older versions it replaced. */
  remove(id) {
    if (!Number.isInteger(id)) return false;
    const removed = this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
    for (const older of this.db.prepare("SELECT id FROM memories WHERE replaced_by = ?").all(id)) this.remove(older.id);
    return removed;
  }

  /** Takes a note back as if it was never saved: the one it replaced is true again. */
  undo(id) {
    if (!Number.isInteger(id)) return false;
    this.db.prepare("UPDATE memories SET status = 'active', replaced_by = NULL, updated_at = ? WHERE replaced_by = ?").run(this.now(), id);
    return this.db.prepare("DELETE FROM memories WHERE id = ?").run(id).changes > 0;
  }

  /** Forgets notes past their date, and replaced ones after 30 days. */
  prune() {
    const now = this.now();
    this.db.prepare("DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now);
    this.db.prepare("DELETE FROM memories WHERE status = 'replaced' AND updated_at < ?").run(now - KEEP_REPLACED_MS);
  }

  clear() {
    return this.db.prepare("DELETE FROM memories").run().changes;
  }

  /**
   * The notes for one request's prompt: all of them while they fit, otherwise the ones
   * search found for it, then those sharing the most words with it, newest first among
   * equals (D14).
   * @param {string} [requestText]
   * @param {{ maxChars?: number, area?: "work" | "personal" | null, found?: number[] }} [options]
   */
  forPrompt(requestText = "", { maxChars = PROMPT_MAX_CHARS, area = null, found = [] } = {}) {
    const all = this.list({ area });
    const size = (note) => note.text.length + 12;
    const total = all.reduce((sum, note) => sum + size(note), 0);
    let picked = all;
    if (total > maxChars) {
      const wanted = words(requestText);
      const rank = new Map(found.map((id, index) => [id, found.length - index]));
      const scored = all.map((note, index) => {
        let score = (rank.get(note.id) ?? 0) * 10;
        for (const word of words(note.text)) if (wanted.has(word)) score++;
        return { note, score, index };
      });
      scored.sort((a, b) => b.score - a.score || a.index - b.index);
      picked = [];
      let used = 0;
      for (const { note } of scored) {
        if (used + size(note) > maxChars) continue;
        picked.push(note);
        used += size(note);
      }
    }
    if (picked.length) {
      this.db
        .prepare(`UPDATE memories SET last_used_at = ? WHERE id IN (${picked.map(() => "?").join(", ")})`)
        .run(this.now(), ...picked.map((note) => note.id));
    }
    return { notes: picked.map(({ id, text, area: where }) => ({ id, text, area: where })), left: all.length - picked.length };
  }
}

module.exports = { NotesStore, looksSecret, KINDS, NOTE_MAX_CHARS, MAX_NOTES, PROMPT_MAX_CHARS };
