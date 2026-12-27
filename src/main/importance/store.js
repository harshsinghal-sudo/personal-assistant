// What the importance engine keeps (PRD Phase 3 → Importance; schema version 4):
//   signals   one row per item ranked: its numbers, score and shelf, and what the user
//             did about it. Never the message, its words or a summary of it.
//   habits    how often the user answers each person, and in each place
//   rules     what they told it to always show or always hold back
// and the shifts it has learned to the weights, in watch_state.

const DAY = 24 * 60 * 60 * 1000;
const KEEP_SIGNALS_MS = 90 * DAY;
/** An old habit counts half as much after this long. */
const HABIT_HALF_LIFE_MS = 60 * DAY;
/** A person needs about this many messages before their own rate outweighs the usual one. */
const HABIT_PRIOR = 4;
const SHIFTS_KEY = "importance:shifts";
const THREADS_KEY = "importance:threads";
const MAX_THREADS = 400;

const parse = (text, fallback) => {
  try {
    return text ? JSON.parse(text) : fallback;
  } catch {
    return fallback;
  }
};

const SIGNAL_COLUMNS =
  "key, source, group_key AS groupKey, who_id AS whoId, place_id AS placeId, features, score, lane, label, label_from AS labelFrom, at, created_at AS createdAt, labelled_at AS labelledAt";
const toSignal = (row) => (row ? { ...row, features: parse(row.features, {}) } : null);

class ImportanceStore {
  /** @param {import("node:sqlite").DatabaseSync} db @param {{ now?: () => number }} [options] */
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }

  // Signals --------------------------------------------------------------------

  saveSignal({ key, source, groupKey = null, whoId = null, placeId = null, features, score, lane, at }) {
    this.db
      .prepare(
        `INSERT INTO signals (key, source, group_key, who_id, place_id, features, score, lane, at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET features = excluded.features, score = excluded.score, lane = excluded.lane`
      )
      .run(key, source, groupKey, whoId, placeId, JSON.stringify(features), score, lane, at, this.now());
  }

  signal(key) {
    return toSignal(this.db.prepare(`SELECT ${SIGNAL_COLUMNS} FROM signals WHERE key = ?`).get(key));
  }

  /** The conversation's items the user hasn't dealt with, up to a time. */
  waitingIn(groupKey, before = Infinity) {
    return this.db
      .prepare(`SELECT ${SIGNAL_COLUMNS} FROM signals WHERE group_key = ? AND label IS NULL AND at < ? ORDER BY at`)
      .all(groupKey, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER)
      .map(toSignal);
  }

  /** Items nobody touched for this long. */
  untouchedSince(before) {
    return this.db
      .prepare(`SELECT ${SIGNAL_COLUMNS} FROM signals WHERE label IS NULL AND created_at < ? LIMIT 500`)
      .all(before)
      .map(toSignal);
  }

  label(key, value, from) {
    this.db.prepare("UPDATE signals SET label = ?, label_from = ?, labelled_at = ? WHERE key = ?").run(value, from, this.now(), key);
  }

  /** Puts back the label a signal had. */
  unlabel({ key, label, labelFrom, labelledAt }) {
    this.db.prepare("UPDATE signals SET label = ?, label_from = ?, labelled_at = ? WHERE key = ?").run(label, labelFrom, labelledAt, key);
  }

  // Habits ---------------------------------------------------------------------

  /** The rows behind some people and places, as they are, for putHabits. */
  habitRows(list) {
    return list
      .filter(([, id]) => id)
      .map(([kind, id]) => ({ kind, id, row: this.db.prepare("SELECT name, asked, answered, updated_at FROM habits WHERE kind = ? AND id = ?").get(kind, id) ?? null }));
  }

  putHabits(rows) {
    for (const { kind, id, row } of rows) {
      if (!row) this.db.prepare("DELETE FROM habits WHERE kind = ? AND id = ?").run(kind, id);
      else
        this.db
          .prepare("UPDATE habits SET name = ?, asked = ?, answered = ?, updated_at = ? WHERE kind = ? AND id = ?")
          .run(row.name, row.asked, row.answered, row.updated_at, kind, id);
    }
  }

  /** Adds to how often the user was asked by, and answered, a person or place. */
  addHabit(kind, id, { name = null, asked = 0, answered = 0, at = this.now() }) {
    if (!id) return;
    const row = this.db.prepare("SELECT asked, answered, name, updated_at AS updatedAt FROM habits WHERE kind = ? AND id = ?").get(kind, id);
    const fade = row ? 0.5 ** (Math.max(0, at - row.updatedAt) / HABIT_HALF_LIFE_MS) : 0;
    const nextAsked = Math.max(0, (row?.asked ?? 0) * fade + asked);
    const nextAnswered = Math.min(nextAsked, Math.max(0, (row?.answered ?? 0) * fade + answered));
    this.db
      .prepare(
        `INSERT INTO habits (kind, id, name, asked, answered, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (kind, id) DO UPDATE SET asked = excluded.asked, answered = excluded.answered,
           name = COALESCE(excluded.name, habits.name), updated_at = MAX(habits.updated_at, excluded.updated_at)`
      )
      .run(kind, id, name ? String(name).slice(0, 80) : null, nextAsked, nextAnswered, at);
  }

  /** The share of what reaches the user that they answer, over everyone. */
  usualRate() {
    const row = this.db.prepare("SELECT SUM(asked) AS asked, SUM(answered) AS answered FROM habits WHERE kind = 'person'").get();
    return ((row.answered ?? 0) + 2) / ((row.asked ?? 0) + 4);
  }

  /** Everything asked of the user, over everyone. */
  totalAsked() {
    return this.db.prepare("SELECT SUM(asked) AS n FROM habits WHERE kind = 'person'").get().n ?? 0;
  }

  /** How often they answer this person or in this place; close to the usual rate until there's evidence. */
  rate(kind, id, usual = this.usualRate()) {
    const row = id ? this.db.prepare("SELECT asked, answered FROM habits WHERE kind = ? AND id = ?").get(kind, id) : null;
    if (!row) return usual;
    return (row.answered + usual * HABIT_PRIOR) / (row.asked + HABIT_PRIOR);
  }

  habits(kind, { least = 3, limit = 100 } = {}) {
    return this.db
      .prepare(
        `SELECT id, name, asked, answered, answered / asked AS rate, updated_at AS updatedAt FROM habits
         WHERE kind = ? AND asked >= ? ORDER BY asked DESC LIMIT ?`
      )
      .all(kind, least, limit);
  }

  // Rules ----------------------------------------------------------------------

  rules() {
    return this.db.prepare("SELECT id, effect, kind, value, name, created_at AS createdAt FROM rules ORDER BY name COLLATE NOCASE").all();
  }

  /** Always show, or hold back, a person or a place. A new rule replaces the old one. */
  setRule({ effect, kind, value, name }) {
    if (!["show", "hide"].includes(effect) || !["person", "place"].includes(kind) || !value || !name) return false;
    this.db
      .prepare(
        `INSERT INTO rules (effect, kind, value, name, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (kind, value) DO UPDATE SET effect = excluded.effect, name = excluded.name, created_at = excluded.created_at`
      )
      .run(effect, kind, String(value).slice(0, 200), String(name).slice(0, 80), this.now());
    return true;
  }

  removeRule(id) {
    return this.db.prepare("DELETE FROM rules WHERE id = ?").run(id).changes > 0;
  }

  /** The rule for an item. A person's own rule beats their channel's. */
  ruleFor(whoId, placeId) {
    const get = (kind, value) => (value ? this.db.prepare("SELECT effect, name, kind FROM rules WHERE kind = ? AND value = ?").get(kind, value) : null);
    return get("person", whoId) ?? get("place", placeId) ?? null;
  }

  // What was learned -------------------------------------------------------------

  _state(key, fallback) {
    return parse(this.db.prepare("SELECT value FROM watch_state WHERE key = ?").get(key)?.value, fallback);
  }

  _setState(key, value) {
    this.db
      .prepare("INSERT INTO watch_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }

  shifts() {
    return this._state(SHIFTS_KEY, {});
  }

  saveShifts(shifts) {
    this._setState(SHIFTS_KEY, shifts);
  }

  /** Threads the user wrote in lately: a new message there is likelier to be for them. */
  threads() {
    return new Set(this._state(THREADS_KEY, []));
  }

  addThreads(groups) {
    if (!groups.length) return;
    const all = [...this.threads()].filter((group) => !groups.includes(group)).concat([...new Set(groups)]);
    this._setState(THREADS_KEY, all.slice(-MAX_THREADS));
  }

  /** How well it's doing: of what it showed, how much was acted on; of what it held back, how much was answered anyway. */
  record(since) {
    const row = this.db
      .prepare(
        `SELECT SUM(lane IN ('now', 'needs')) AS shown,
                SUM(lane IN ('now', 'needs') AND label = 1) AS acted,
                SUM(lane IN ('wait', 'skip')) AS held,
                SUM(lane IN ('wait', 'skip') AND label = 1) AS missed
         FROM signals WHERE created_at >= ?`
      )
      .get(since);
    return { shown: row.shown ?? 0, acted: row.acted ?? 0, held: row.held ?? 0, missed: row.missed ?? 0 };
  }

  prune() {
    this.db.prepare("DELETE FROM signals WHERE created_at < ?").run(this.now() - KEEP_SIGNALS_MS);
    this.db.prepare("DELETE FROM habits WHERE updated_at < ?").run(this.now() - 4 * HABIT_HALF_LIFE_MS);
  }

  /** Forgets everything learned. Rules are the user's own words, so they go only when asked. */
  clear({ rules = false } = {}) {
    this.db.exec("DELETE FROM signals; DELETE FROM habits;");
    this.db.prepare("DELETE FROM watch_state WHERE key IN (?, ?)").run(SHIFTS_KEY, THREADS_KEY);
    if (rules) this.db.exec("DELETE FROM rules");
  }
}

module.exports = { ImportanceStore };
