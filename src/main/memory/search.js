// The search over everything the assistant remembers (PRD Phase 3 → Memory): facts,
// what happened, and what the user is carrying. It looks two ways at once, by meaning
// (vectors) and by word, and merges the two lists, so "who signs off the plan?" finds
// "Priya approves the roadmap" and an exact name or number is never missed.
//
// The vectors sit in the app's own database file and are compared one by one: 5,000 take
// about 13 ms, far more than one person's memory needs, so there's no database server.

const { fromBlob, similarity, toBlob } = require("./embeddings");
const { hideSecrets } = require("./redact");

const OWNERS = { fact: 0, episode: 1, matter: 2 };
const OWNER_BY_CODE = ["fact", "episode", "matter"];
/** Below this two texts are about different things (measured, see D26). */
const RELATED = 0.33;
/** Looking for something on purpose, the nearest few are shown when nothing is clearly
 * related: asked in quite other words, that finds 23 of 26 notes instead of 13 (D26). */
const NEAREST = 0.2;
const NEAREST_MAX = 3;
/** Above this two short facts say the same thing in other words. */
const SAME = 0.8;
const CANDIDATES = 30;
/** How much being on top of one list outweighs being further down it. */
const RANK_SMOOTHING = 60;
const RECENCY_HALF_LIFE_MS = 45 * 24 * 60 * 60 * 1000;
const FILL_BATCH = 64;
const QUERY_CHARS = 2_000;

const STOPWORDS = new Set(
  ("the and for with that this from what when where who how are was were will can you your our about into have has had not but all any its it's did does do is it to of in on at my me we he she they them then there which whom whose why " +
    "hai ka ki ke ko se me mein kya kab kaun kis kaise tha thi the ho").split(" ")
);

function searchWords(text) {
  return [
    ...new Set(
      String(text ?? "")
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 2 && !STOPWORDS.has(word))
    ),
  ].slice(0, 24);
}

const SELECT = {
  fact: "SELECT id, text, kind, area, NULL AS link, 0.6 AS importance, MAX(created_at, updated_at) AS at, chat_id AS chatId FROM memories WHERE id = ? AND status = 'active'",
  episode: "SELECT id, text, kind, area, link, importance, at, chat_id AS chatId FROM episodes WHERE id = ?",
  matter:
    "SELECT id, what || CASE WHEN who IS NULL THEN '' ELSE ' (' || who || ')' END AS text, kind || ':' || status AS kind, area, link, 0.7 AS importance, updated_at AS at, NULL AS chatId FROM matters WHERE id = ?",
};
const MISSING = `
  SELECT 'fact' AS owner, m.id, m.text FROM memories m
    WHERE m.status = 'active' AND NOT EXISTS (SELECT 1 FROM vectors v WHERE v.owner = 'fact' AND v.owner_id = m.id AND v.model = ?)
  UNION ALL
  SELECT 'episode', e.id, e.text FROM episodes e
    WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.owner = 'episode' AND v.owner_id = e.id AND v.model = ?)
  UNION ALL
  SELECT 'matter', t.id, t.what || ' ' || COALESCE(t.who, '') FROM matters t
    WHERE NOT EXISTS (SELECT 1 FROM vectors v WHERE v.owner = 'matter' AND v.owner_id = t.id AND v.model = ?)
  LIMIT ?`;

class MemorySearch {
  /**
   * @param {import("node:sqlite").DatabaseSync} db
   * @param {{ embedder?: { embed: Function, name: string } | null, now?: () => number, log?: Function }} [options]
   */
  constructor(db, { embedder = null, now = Date.now, log = () => {} } = {}) {
    this.db = db;
    this.embedder = embedder;
    this.now = now;
    this.log = log;
    /** @type {Map<string, Float32Array> | null} "fact:12" → its vector, read once */
    this.vectors = null;
    this.filling = null;
    /** Why search by meaning isn't working right now, or null. */
    this.problem = null;
  }

  _load() {
    if (this.vectors) return this.vectors;
    this.vectors = new Map();
    if (this.embedder) {
      for (const row of this.db.prepare("SELECT owner, owner_id, data FROM vectors WHERE model = ?").iterate(this.embedder.name)) {
        this.vectors.set(`${row.owner}:${row.owner_id}`, fromBlob(row.data));
      }
    }
    return this.vectors;
  }

  /** Gives every memory without a vector one. Safe to call often: one run at a time. */
  fill() {
    if (!this.embedder) return Promise.resolve(0);
    this.filling ??= this._fill().finally(() => {
      this.filling = null;
    });
    return this.filling;
  }

  async _fill() {
    const { name } = this.embedder;
    let done = 0;
    for (;;) {
      const rows = this.db.prepare(MISSING).all(name, name, name, FILL_BATCH);
      if (!rows.length) return done;
      let vectors;
      try {
        vectors = await this.embedder.embed(rows.map((row) => row.text));
        this.problem = null;
      } catch (error) {
        // Words still work; the rest get their vectors next time.
        this.problem = error.message;
        this.log("Memory: vectors not made", { code: error.code ?? null, waiting: rows.length });
        return done;
      }
      // The app quit while they were being made.
      if (!this.db.isOpen) return done;
      const known = this._load();
      const save = this.db.prepare(
        "INSERT INTO vectors (owner, owner_id, model, data, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (owner, owner_id) DO UPDATE SET model = excluded.model, data = excluded.data, created_at = excluded.created_at"
      );
      rows.forEach((row, i) => {
        // Deleted while its vector was being made: leave no trace of it.
        if (!this._row(row.owner, row.id)) return;
        save.run(row.owner, row.id, name, toBlob(vectors[i]), this.now());
        known.set(`${row.owner}:${row.id}`, vectors[i]);
      });
      done += rows.length;
      if (rows.length < FILL_BATCH) return done;
    }
  }

  _row(owner, id) {
    return this.db.prepare(SELECT[owner]).get(id) ?? null;
  }

  _byWord(query) {
    const words = searchWords(query);
    if (!words.length) return [];
    return this.db
      .prepare("SELECT rowid FROM memory_words WHERE memory_words MATCH ? ORDER BY bm25(memory_words) LIMIT ?")
      .all(words.map((word) => `"${word}"`).join(" OR "), CANDIDATES)
      .map((row) => ({ owner: OWNER_BY_CODE[row.rowid % 4], id: Math.floor(row.rowid / 4) }));
  }

  _byMeaning(vector, owners, least) {
    const hits = [];
    for (const [key, known] of this._load()) {
      const [owner, id] = key.split(":");
      if (!owners.has(owner)) continue;
      const alike = similarity(vector, known);
      if (alike >= least) hits.push({ owner, id: Number(id), alike });
    }
    return hits.sort((a, b) => b.alike - a.alike).slice(0, CANDIDATES);
  }

  /**
   * @param {string} query
   * @param {{ limit?: number, owners?: string[], area?: "work" | "personal" | null, chatId?: string | null,
   *   nearest?: boolean, timeoutMs?: number }} [options]
   *   area: only this one. chatId: a chat to leave out (it's already in the conversation).
   *   nearest: when nothing is clearly related, give the closest few, marked loose.
   * @returns {Promise<{ owner: string, id: number, text: string, kind: string, area: string, link: string | null,
   *   at: number, alike: number | null, loose: boolean }[]>} best first
   */
  async search(query, { limit = 6, owners = Object.keys(OWNERS), area = null, chatId = null, nearest = false, timeoutMs = 4_000 } = {}) {
    const text = hideSecrets(query).trim().slice(0, QUERY_CHARS);
    if (!text) return [];
    const wanted = new Set(owners);
    const rows = new Map();
    // Still there, and allowed in this search.
    const rowOf = (hit) => {
      const key = `${hit.owner}:${hit.id}`;
      if (!rows.has(key)) {
        const row = this._row(hit.owner, hit.id);
        if (!row) this.vectors?.delete(key);
        rows.set(key, row && (!area || row.area === area) && (!chatId || row.chatId !== chatId) ? row : null);
      }
      return rows.get(key);
    };
    let meaning = [];
    let loose = false;
    let meaningWorked = false;
    if (this.embedder && this._load().size) {
      try {
        const [vector] = await this.embedder.embed([text], { timeoutMs });
        const near = this._byMeaning(vector, wanted, nearest ? NEAREST : RELATED).filter(rowOf);
        meaning = near.filter((hit) => hit.alike >= RELATED);
        loose = !meaning.length && near.length > 0;
        if (loose) meaning = near.slice(0, NEAREST_MAX);
        meaningWorked = true;
        this.problem = null;
      } catch (error) {
        this.problem = error.message;
        this.log("Memory: search by word only", { code: error.code ?? null });
      }
    }
    const merged = new Map();
    const add = (list, weight) =>
      list.forEach((hit, rank) => {
        const key = `${hit.owner}:${hit.id}`;
        const entry = merged.get(key) ?? { ...hit, alike: null, loose, score: 0 };
        entry.score += weight / (RANK_SMOOTHING + rank);
        if (hit.alike === undefined) entry.loose = false;
        else entry.alike = hit.alike;
        merged.set(key, entry);
      });
    add(meaning, loose ? 0.25 : 1);
    // A shared word alone is weak evidence when search by meaning had its say.
    add(this._byWord(text).filter((hit) => wanted.has(hit.owner) && rowOf(hit)), meaningWorked ? 0.5 : 1);
    const now = this.now();
    const results = [...merged.values()].map((entry) => {
      const { chatId: from, importance, ...memory } = rowOf(entry);
      const recency = 0.5 ** (Math.max(0, now - memory.at) / RECENCY_HALF_LIFE_MS);
      const score = entry.score * (1 + 0.2 * recency + 0.2 * importance);
      return { owner: entry.owner, ...memory, chatId: from ?? null, alike: entry.alike, loose: entry.loose, score };
    });
    return results.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** The fact that already says this in other words, or null. */
  async sameFact(text) {
    if (!this.embedder || !this._load().size) return null;
    try {
      const [vector] = await this.embedder.embed([text], { timeoutMs: 4_000 });
      const best = this._byMeaning(vector, new Set(["fact"]), SAME).find((hit) => this._row("fact", hit.id));
      return best ? best.id : null;
    } catch {
      return null;
    }
  }

  stats() {
    const count = (sql) => this.db.prepare(sql).get().n;
    return {
      byMeaning: count("SELECT COUNT(*) AS n FROM vectors"),
      byWord: count("SELECT COUNT(*) AS n FROM memory_words"),
      problem: this.problem,
    };
  }
}

module.exports = { MemorySearch, searchWords, RELATED, SAME };
