// What awake mode keeps (PRD Phase 2, Awake mode → Stored; schema versions 3 and 4):
//   briefs      one row per item the watcher looked at. "skipped" rows are a key only,
//               so an item is never looked at twice. The rest hold the model's summary
//               and draft, never the message text others wrote (D22). lane says whether
//               it needs the user ("needs", "now") or can wait ("wait").
//   followups   reminders and reply checks that come due later
//   actions     every Go, whether it worked or not
//   watch_state cursors, by key

/** Statuses: preparing → open → done | dismissed; open ⇄ snoozed; skipped = seen only. */
const STATUSES = new Set(["skipped", "preparing", "open", "snoozed", "done", "dismissed"]);
const URGENCIES = new Set(["now", "today", "later", "fyi"]);
const LANES = new Set(["now", "needs", "wait"]);
const DAY = 24 * 60 * 60 * 1000;
/** Finished briefs are deleted after this; seen-only keys after twice as long. */
const KEEP_FINISHED_MS = 7 * DAY;
const KEEP_SKIPPED_MS = 14 * DAY;

const LIMITS = { title: 140, summary: 2_000, why: 300, who: 120, place: 120, link: 2_000, outcome: 300, text: 5_000, reason: 80 };
const MAX_OPTIONS = 3;

const cut = (value, max) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const json = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const parse = (text) => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function rowToBrief(row) {
  if (!row) return null;
  return {
    id: row.id,
    key: row.key,
    source: row.source,
    status: row.status,
    urgency: row.urgency ?? null,
    title: row.title,
    summary: row.summary,
    why: row.why,
    who: row.who ?? null,
    place: row.place ?? null,
    link: row.link ?? null,
    ref: parse(row.ref),
    proposal: parse(row.proposal),
    eventAt: row.event_at ?? null,
    snoozeUntil: row.snooze_until ?? null,
    outcome: row.outcome ?? null,
    lane: row.lane ?? null,
    score: row.score ?? null,
    reasons: parse(row.reasons) ?? [],
    expiresAt: row.expires_at ?? null,
    preparedAt: row.prepared_at ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Up to three ready answers to a decision, each with its button text and message. */
function cleanOptions(options) {
  if (!Array.isArray(options)) return [];
  return options
    .map((option) => ({ label: cut(option?.label, 40), text: cut(option?.text, LIMITS.text) }))
    .filter((option) => option.label && option.text)
    .slice(0, MAX_OPTIONS);
}

const cleanReasons = (reasons) =>
  Array.isArray(reasons) ? reasons.map((reason) => cut(reason, LIMITS.reason)).filter(Boolean).slice(0, 3) : [];

/** A proposal from the model or code, checked: only the kinds Go knows how to run. */
function cleanProposal(proposal) {
  if (!proposal || typeof proposal !== "object") return null;
  const kinds = new Set(["reply", "email_draft", "open", "none"]);
  if (!kinds.has(proposal.kind) || proposal.kind === "none") return null;
  const options = cleanOptions(proposal.options);
  return {
    kind: proposal.kind,
    label: cut(proposal.label, 40) || null,
    text: cut(proposal.text, LIMITS.text),
    url: typeof proposal.url === "string" && /^https:\/\//i.test(proposal.url) ? proposal.url.slice(0, LIMITS.link) : null,
    settles: proposal.settles !== false,
    expectReply: proposal.expectReply === true,
    ...(options.length ? { options } : {}),
  };
}

class BriefStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  has(key) {
    return Boolean(this.db.prepare("SELECT 1 FROM briefs WHERE key = ?").get(key));
  }

  /** Remembers an item that doesn't need the user: its key, nothing else. */
  markSeen(key, source, eventAt = null) {
    const at = this.now();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO briefs (key, source, status, event_at, created_at, updated_at)
         VALUES (?, ?, 'skipped', ?, ?, ?)`
      )
      .run(key, source, eventAt, at, at);
  }

  /**
   * Adds a brief, or returns the id of the one already under this key.
   * @returns {{ id: number, created: boolean }}
   */
  create({
    key,
    source,
    status = "preparing",
    urgency = null,
    title = "",
    summary = "",
    why = "",
    who = null,
    place = null,
    link = null,
    ref = null,
    proposal = null,
    eventAt = null,
    lane = null,
    score = null,
    reasons = [],
    expiresAt = null,
  }) {
    if (!STATUSES.has(status)) throw new Error(`Invalid status: ${status}`);
    const existing = this.db.prepare("SELECT id FROM briefs WHERE key = ?").get(key);
    if (existing) return { id: existing.id, created: false };
    const at = this.now();
    const { lastInsertRowid } = this.db
      .prepare(
        `INSERT INTO briefs (key, source, status, urgency, title, summary, why, who, place, link, ref, proposal, event_at,
                             lane, score, reasons, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        key,
        source,
        status,
        URGENCIES.has(urgency) ? urgency : null,
        cut(title, LIMITS.title),
        cut(summary, LIMITS.summary),
        cut(why, LIMITS.why),
        cut(who, LIMITS.who) || null,
        cut(place, LIMITS.place) || null,
        cut(link, LIMITS.link) || null,
        json(ref),
        json(cleanProposal(proposal)),
        eventAt,
        LANES.has(lane) ? lane : null,
        Number.isFinite(score) ? score : null,
        json(cleanReasons(reasons)),
        Number.isFinite(expiresAt) ? expiresAt : null,
        at,
        at
      );
    return { id: Number(lastInsertRowid), created: true };
  }

  /** Changes some fields of a brief. Unknown fields are ignored. */
  update(id, patch) {
    const columns = {
      status: (v) => {
        if (!STATUSES.has(v)) throw new Error(`Invalid status: ${v}`);
        return v;
      },
      urgency: (v) => (URGENCIES.has(v) ? v : null),
      title: (v) => cut(v, LIMITS.title),
      summary: (v) => cut(v, LIMITS.summary),
      why: (v) => cut(v, LIMITS.why),
      who: (v) => cut(v, LIMITS.who) || null,
      place: (v) => cut(v, LIMITS.place) || null,
      link: (v) => cut(v, LIMITS.link) || null,
      ref: (v) => json(v),
      proposal: (v) => json(cleanProposal(v)),
      snoozeUntil: (v) => (Number.isFinite(v) ? v : null),
      outcome: (v) => cut(v, LIMITS.outcome) || null,
      lane: (v) => (LANES.has(v) ? v : null),
      score: (v) => (Number.isFinite(v) ? v : null),
      reasons: (v) => json(cleanReasons(v)),
      expiresAt: (v) => (Number.isFinite(v) ? v : null),
      preparedAt: (v) => (Number.isFinite(v) ? v : null),
    };
    const names = { snoozeUntil: "snooze_until", expiresAt: "expires_at", preparedAt: "prepared_at" };
    const sets = [];
    const values = [];
    for (const [field, value] of Object.entries(patch ?? {})) {
      if (!(field in columns)) continue;
      sets.push(`${names[field] ?? field} = ?`);
      values.push(columns[field](value));
    }
    if (!sets.length) return false;
    sets.push("updated_at = ?");
    values.push(this.now());
    const { changes } = this.db.prepare(`UPDATE briefs SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return changes > 0;
  }

  get(id) {
    return rowToBrief(this.db.prepare("SELECT * FROM briefs WHERE id = ?").get(id));
  }

  byKey(key) {
    return rowToBrief(this.db.prepare("SELECT * FROM briefs WHERE key = ?").get(key));
  }

  /**
   * Briefs for the For you page: open and preparing ones, snoozed ones, and those
   * finished in the last day.
   */
  list({ finishedSince = this.now() - DAY } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM briefs
         WHERE status IN ('open', 'preparing', 'snoozed')
            OR (status IN ('done', 'dismissed') AND updated_at >= ?)
         ORDER BY updated_at DESC
         LIMIT 200`
      )
      .all(finishedSince)
      .map(rowToBrief);
  }

  /** Open briefs, newest first. shelf.js puts them in order. */
  open() {
    return this.db.prepare("SELECT * FROM briefs WHERE status = 'open' ORDER BY COALESCE(event_at, created_at) DESC").all().map(rowToBrief);
  }

  snooze(id, until) {
    return this.update(id, { status: "snoozed", snoozeUntil: until });
  }

  /** Snoozed briefs whose time has come go back to open. Returns them. */
  wakeSnoozed() {
    const due = this.db
      .prepare("SELECT id FROM briefs WHERE status = 'snoozed' AND snooze_until <= ?")
      .all(this.now())
      .map((row) => row.id);
    for (const id of due) this.update(id, { status: "open", snoozeUntil: null });
    return due.map((id) => this.get(id));
  }

  finish(id, outcome) {
    return this.update(id, { status: "done", outcome });
  }

  dismiss(id) {
    return this.update(id, { status: "dismissed", outcome: "Dismissed" });
  }

  /** It stopped mattering by itself: only its key stays, so it isn't looked at again. */
  expire(id) {
    return (
      this.db
        .prepare(
          `UPDATE briefs SET status = 'skipped', urgency = NULL, title = '', summary = '', why = '', who = NULL, place = NULL, link = NULL,
             ref = NULL, proposal = NULL, outcome = NULL, lane = NULL, score = NULL, reasons = NULL, expires_at = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(this.now(), id).changes > 0
    );
  }

  /** Open briefs whose time has passed: a meeting that's over, a line nobody needed. */
  expired() {
    return this.db
      .prepare("SELECT id FROM briefs WHERE status IN ('open', 'preparing') AND expires_at <= ?")
      .all(this.now())
      .map((row) => row.id);
  }

  /** Open or snoozed briefs from one source, for checks such as "you replied in Slack". */
  active(source) {
    return this.db
      .prepare("SELECT * FROM briefs WHERE source = ? AND status IN ('open', 'snoozed', 'preparing')")
      .all(source)
      .map(rowToBrief);
  }

  /** Deletes finished briefs after 7 days and seen-only keys after 14. */
  prune() {
    const now = this.now();
    this.db.prepare("DELETE FROM briefs WHERE status IN ('done', 'dismissed') AND updated_at < ?").run(now - KEEP_FINISHED_MS);
    this.db.prepare("DELETE FROM briefs WHERE status = 'skipped' AND updated_at < ?").run(now - KEEP_SKIPPED_MS);
    this.db.prepare("DELETE FROM followups WHERE status <> 'pending' AND COALESCE(done_at, created_at) < ?").run(now - KEEP_FINISHED_MS);
    this.db.prepare("DELETE FROM actions WHERE created_at < ?").run(now - 30 * DAY);
  }

  // Follow-ups -----------------------------------------------------------------

  addFollowup({ kind, briefId = null, what, dueAt, ref = null }) {
    if (kind !== "remind" && kind !== "reply_check") throw new Error(`Invalid follow-up: ${kind}`);
    const text = cut(what, 300);
    if (!text) throw new Error("Say what to follow up on");
    if (!Number.isFinite(dueAt)) throw new Error("A follow-up needs a time");
    const { lastInsertRowid } = this.db
      .prepare("INSERT INTO followups (kind, brief_id, what, due_at, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(kind, briefId, text, dueAt, json(ref), this.now());
    return Number(lastInsertRowid);
  }

  dueFollowups() {
    return this.db
      .prepare("SELECT * FROM followups WHERE status = 'pending' AND due_at <= ? ORDER BY due_at")
      .all(this.now())
      .map((row) => ({ id: row.id, kind: row.kind, briefId: row.brief_id, what: row.what, dueAt: row.due_at, ref: parse(row.ref) }));
  }

  pendingFollowups() {
    return this.db
      .prepare("SELECT * FROM followups WHERE status = 'pending' ORDER BY due_at")
      .all()
      .map((row) => ({ id: row.id, kind: row.kind, briefId: row.brief_id, what: row.what, dueAt: row.due_at, ref: parse(row.ref) }));
  }

  /** Tries a follow-up again later (its check couldn't run). */
  postponeFollowup(id, until) {
    this.db.prepare("UPDATE followups SET due_at = ? WHERE id = ? AND status = 'pending'").run(until, id);
  }

  finishFollowup(id, status = "done") {
    this.db.prepare("UPDATE followups SET status = ?, done_at = ? WHERE id = ?").run(status, this.now(), id);
  }

  /** Cancels a brief's pending follow-ups (it was handled another way). */
  cancelFollowupsFor(briefId) {
    this.db
      .prepare("UPDATE followups SET status = 'cancelled', done_at = ? WHERE brief_id = ? AND status = 'pending'")
      .run(this.now(), briefId);
  }

  // The action log -------------------------------------------------------------

  logAction({ briefId = null, kind, target = null, text = null, status, detail = null }) {
    this.db
      .prepare("INSERT INTO actions (brief_id, kind, target, text, status, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(briefId, kind, target, text ? String(text).slice(0, LIMITS.text) : null, status, detail ? String(detail).slice(0, 500) : null, this.now());
  }

  actions(limit = 50) {
    return this.db
      .prepare("SELECT id, brief_id AS briefId, kind, target, status, detail, created_at AS createdAt FROM actions ORDER BY id DESC LIMIT ?")
      .all(limit);
  }

  // Cursors and other small state ----------------------------------------------

  getState(key) {
    return parse(this.db.prepare("SELECT value FROM watch_state WHERE key = ?").get(key)?.value);
  }

  setState(key, value) {
    this.db
      .prepare("INSERT INTO watch_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }
}

module.exports = { BriefStore, cleanProposal, KEEP_FINISHED_MS, KEEP_SKIPPED_MS, URGENCIES };
