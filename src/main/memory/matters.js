// What the user is carrying (PRD Phase 3 → Memory, layer 2): promises they made, things
// they're waiting on, and to-dos. Read from their own messages and chats, or added by
// hand. It's what makes a message matter: one that moves something here outranks one
// that doesn't. On the For you page this is "On your plate".

const { hideSecrets } = require("./redact");
const { DAY, addWorkdays, deadlineIn } = require("../days");

const KINDS = new Set(["promise", "waiting", "todo"]);
const HOUR = 60 * 60 * 1000;
const WHAT_MAX_CHARS = 160;
const MAX_OPEN = 200;
/** A promise is raised this long before it's due. */
const RAISE_BEFORE_MS = 2 * HOUR;
/** Something waited on with no date is raised after this many work days with no answer. */
const WAIT_WORKDAYS = 2;
const RAISE_AGAIN_MS = 20 * HOUR;
const MAX_RAISES = 3;
/** Open and untouched this long with no date: no longer something being carried. */
const LET_GO_AFTER_MS = 21 * DAY;
const KEEP_CLOSED_MS = 60 * DAY;

const COLUMNS =
  "id, key, kind, what, who, who_id AS whoId, area, due_at AS dueAt, status, source, link, ref, outcome, raised, raised_at AS raisedAt, created_at AS createdAt, updated_at AS updatedAt, closed_at AS closedAt";

const cut = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

function row(entry) {
  if (!entry) return null;
  let ref = null;
  try {
    ref = entry.ref ? JSON.parse(entry.ref) : null;
  } catch {
    // An unreadable ref only loses the link back.
  }
  return { ...entry, ref };
}

/** Words that say nothing about what a thing is. */
const SMALL_WORDS = new Set("the and for with from that this you your they them their our her his has have had are was were will can not but get got send sent out all any who what when about into over".split(" "));

function wordSet(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= 3);
  const telling = words.filter((word) => !SMALL_WORDS.has(word));
  return new Set(telling.length ? telling : words);
}

const NOT_A_NAME = new Set("in by at on for to of the and or within until till after before from about around next last least than under over only jan feb mar apr may jun jul aug sep oct nov dec january february march april june july august september october november december".split(" "));

/** What's numbered in a text: "PR 12", "invoice #4417". Dates and times don't name a thing. */
function numbered(text) {
  const found = new Map();
  for (const [, word, number] of String(text ?? "").toLowerCase().matchAll(/(\p{L}{2,})[\s#:.-]{1,3}(\d+)/gu)) {
    if (!NOT_A_NAME.has(word)) found.set(word, (found.get(word) ?? new Set()).add(number));
  }
  return found;
}

/** "Review PR 12" and "Review PR 13" share every word and are still two things. */
function otherNumber(a, b) {
  const right = numbered(b);
  return [...numbered(a)].some(([word, numbers]) => right.has(word) && ![...numbers].some((number) => right.get(word).has(number)));
}

/** How much two short texts share, 0 to 1. */
function overlap(a, b) {
  const left = wordSet(a);
  const right = wordSet(b);
  if (!left.size || !right.size || otherNumber(a, b)) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared++;
  return shared / Math.min(left.size, right.size);
}

const firstName = (name) => String(name ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";

class MatterStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number, timeZone?: () => string }} [options] */
  constructor(db, { now = Date.now, timeZone = () => undefined } = {}) {
    this.db = db;
    this.now = now;
    this.timeZone = timeZone;
  }

  /**
   * Adds something the user is carrying. The same thing said twice stays one.
   * @returns {{ id: number, created: boolean } | null}
   */
  add({ key = null, kind, what, who = null, whoId = null, area = "work", dueAt = null, source, link = null, ref = null, at = this.now() }) {
    let text = hideSecrets(cut(what, WHAT_MAX_CHARS));
    // Waiting for someone to send it: from here, it's something to get.
    if (kind === "waiting") text = text.replace(/^(?:send|share|give|provide|forward|receive)(?:\s+me)?\s+(?=\S)/i, "Get ");
    // A day left in the words would never bring it up in time.
    const deadline = deadlineIn(text, at);
    if (deadline) {
      text = deadline.rest;
      dueAt ??= deadline.at;
    }
    if (!KINDS.has(kind) || text.length < 3) return null;
    if (key) {
      const same = this.db.prepare("SELECT id FROM matters WHERE key = ?").get(key);
      if (same) return { id: same.id, created: false };
    }
    const open = this.open();
    const twin = open.find(
      (m) => m.kind === kind && (!who || !m.who || firstName(m.who) === firstName(who)) && overlap(m.what, text) >= 0.75
    );
    if (twin) {
      if (dueAt && dueAt !== twin.dueAt) this.update(twin.id, { dueAt });
      return { id: twin.id, created: false };
    }
    if (open.length >= MAX_OPEN) return null;
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO matters (key, kind, what, who, who_id, area, due_at, source, link, ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        key,
        kind,
        text,
        cut(who, 80) || null,
        whoId,
        area === "personal" ? "personal" : "work",
        Number.isFinite(dueAt) ? dueAt : null,
        source,
        link,
        ref ? JSON.stringify(ref) : null,
        at,
        this.now()
      );
    return { id: Number(lastInsertRowid), created: true };
  }

  get(id) {
    return row(this.db.prepare(`SELECT ${COLUMNS} FROM matters WHERE id = ?`).get(id));
  }

  /** What's open: the soonest due first, then the newest. */
  open({ area = null } = {}) {
    return this.db
      .prepare(
        `SELECT ${COLUMNS} FROM matters WHERE status = 'open' ${area ? "AND area = ?" : ""}
         ORDER BY due_at IS NULL, due_at, created_at DESC`
      )
      .all(...(area ? [area] : []))
      .map(row);
  }

  /** For the page: everything open, and what was closed in the last day. */
  list() {
    const recent = this.db
      .prepare(`SELECT ${COLUMNS} FROM matters WHERE status = 'done' AND closed_at >= ? ORDER BY closed_at DESC LIMIT 20`)
      .all(this.now() - DAY)
      .map(row);
    return [...this.open(), ...recent];
  }

  update(id, { what, dueAt } = {}) {
    const matter = this.get(id);
    if (!matter) return false;
    const text = what === undefined ? matter.what : hideSecrets(cut(what, WHAT_MAX_CHARS));
    if (text.length < 3) return false;
    const due = dueAt === undefined ? matter.dueAt : Number.isFinite(dueAt) ? dueAt : null;
    // A new date starts its reminders over.
    const moved = due !== matter.dueAt;
    this.db
      .prepare(`UPDATE matters SET what = ?, due_at = ?, updated_at = ?${moved ? ", raised = 0, raised_at = NULL" : ""} WHERE id = ?`)
      .run(text, due, this.now(), id);
    return true;
  }

  _close(id, status, outcome) {
    const at = this.now();
    return (
      this.db
        .prepare("UPDATE matters SET status = ?, outcome = ?, closed_at = ?, updated_at = ? WHERE id = ? AND status = 'open'")
        .run(status, outcome, at, at, id).changes > 0
    );
  }

  finish(id, outcome = "Done") {
    return this._close(id, "done", outcome);
  }

  /** It wasn't something they were carrying, or no longer is. */
  drop(id, outcome = "Removed") {
    return this._close(id, "dropped", outcome);
  }

  reopen(id) {
    return (
      this.db
        .prepare("UPDATE matters SET status = 'open', outcome = NULL, closed_at = NULL, updated_at = ? WHERE id = ? AND status <> 'open'")
        .run(this.now(), id).changes > 0
    );
  }

  /** What to bring up now: due soon or overdue, or waited on too long. Each at most 3 times. */
  toRaise() {
    const now = this.now();
    return this.open().filter((m) => {
      if (m.raised >= MAX_RAISES || (m.raisedAt && now - m.raisedAt < RAISE_AGAIN_MS)) return false;
      if (m.dueAt) return m.dueAt - (m.kind === "waiting" ? 0 : RAISE_BEFORE_MS) <= now;
      return m.kind === "waiting" && addWorkdays(m.createdAt, WAIT_WORKDAYS * (m.raised + 1), this.timeZone()) <= now;
    });
  }

  markRaised(id) {
    this.db.prepare("UPDATE matters SET raised = raised + 1, raised_at = ? WHERE id = ?").run(this.now(), id);
  }

  /** Lets go of old undated ones, and forgets closed ones after 60 days. */
  prune() {
    const now = this.now();
    for (const m of this.open()) {
      const quiet = now - Math.max(m.updatedAt, m.raisedAt ?? 0);
      if (m.source !== "added" && quiet > LET_GO_AFTER_MS && (!m.dueAt || m.dueAt < now - LET_GO_AFTER_MS)) {
        this._close(m.id, "dropped", "Nothing happened for 3 weeks");
      }
    }
    this.db.prepare("DELETE FROM matters WHERE status <> 'open' AND closed_at < ?").run(now - KEEP_CLOSED_MS);
  }

  counts() {
    return { open: this.db.prepare("SELECT COUNT(*) AS n FROM matters WHERE status = 'open'").get().n };
  }

  clear() {
    return this.db.prepare("DELETE FROM matters").run().changes;
  }
}

module.exports = { MatterStore, overlap, MAX_RAISES };
